import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';

const parent = resolve('test-results');
await mkdir(parent, { recursive: true });

const TEST_TOKEN = 'stage3-drill-token-0123456789abcdef0123456789';
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

async function startProtocolMock(t, handler, port = 0) {
  let closed = false;
  const server = createServer(async (req, res) => {
    if (req.url === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'mock' }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
      res.writeHead(401);
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    await handler(req.url, body, res, req);
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise(done => {
      server.closeAllConnections?.();
      server.close(done);
    });
  };
  t.after(close);
  return { port: addr.port, url: `http://127.0.0.1:${addr.port}`, close };
}

async function allocateUnusedPort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(done => probe.close(done));
  return port;
}

async function bootApp(t, { root, mode, protocolUrl = null, browserDriver = null }) {
  let closed = false;
  const app = await createApp({
    storageRoot: root,
    ...(mode === 'protocol'
      ? {
          museProtocolUrl: protocolUrl,
          museProtocolToken: TEST_TOKEN
        }
      : {
          museChatDriver: browserDriver
        }),
    museSessionFetch: async () => new Response('fallback', { status: 502 })
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');

  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise(done => {
      app.server.closeAllConnections?.();
      app.server.close(done);
    });
  };
  t.after(close);

  const users = {};
  const cookies = {};
  for (const name of ['admin', 'member']) {
    users[name] = await app.auth.upsertByEmail(`${name}@stage3.test`, { nickname: name });
    cookies[name] = 'luma_session=' + (await app.auth.createSession(users[name].id)).token;
  }
  await app.auth.requestCreator(users.member.id, { social: { x: 'https://x.com/stage3_member' } }).catch(() => {});
  await app.auth.reviewCreator(users.member.id, { decision: 'approve', actorId: users.admin.id }).catch(() => {});

  const base = () => `http://127.0.0.1:${app.server.address().port}`;
  const http = async (path, { actor = 'admin', method = 'GET', body, headers = {} } = {}) => {
    const isForm = body instanceof FormData;
    const res = await fetch(base() + path, {
      method,
      headers: {
        ...(actor ? { cookie: cookies[actor] } : {}),
        ...(body && !isForm ? { 'content-type': 'application/json' } : {}),
        ...headers
      },
      body: body && !isForm ? JSON.stringify(body) : body
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, headers: res.headers, text, json };
  };

  const sendMessage = (threadId, text, actor = 'member') => {
    const form = new FormData();
    form.set('metadata', JSON.stringify({ text }));
    return http(`/api/muse-chat/threads/${threadId}/messages`, { actor, method: 'POST', body: form });
  };

  const waitThread = async (threadId, actor = 'member') => {
    for (let i = 0; i < 150; i++) {
      const r = await http(`/api/muse-chat/threads/${threadId}`, { actor });
      if (r.json?.thread?.status !== 'running') return r.json.thread;
      await delay(25);
    }
    throw new Error(`Thread ${threadId} did not finish`);
  };

  return { app, users, cookies, http, sendMessage, waitThread, close };
}

test('Stage 3 Drill 1: legacy browser thread seamlessly continues, syncs, and deletes after switching to protocol', async t => {
  const root = await mkdtemp(join(parent, 'muse-s3-b2p-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  });

  const legacySessionId = '11111111-1111-4111-8111-111111111111';
  const legacyThreadUrl = `https://muse.ai/thread/${legacySessionId}`;
  const tmpMediaDir = join(root, 'tmp-browser-media');
  await mkdir(tmpMediaDir, { recursive: true });

  const browserDriver = {
    async runTurn({ onProgress }) {
      const p = join(tmpMediaDir, 'legacy.png');
      await writeFile(p, PNG_BYTES);
      onProgress?.({ stage: 'done' });
      return {
        text: '旧浏览器驱动生成的首轮回复。',
        threadUrl: legacyThreadUrl,
        media: [{ tempPath: p, type: 'image', mime: 'image/png', name: 'legacy.png', size: PNG_BYTES.length, duration: null }],
        promptSent: true,
        bubbleCount: 1,
        mediaCount: 1,
        totalMediaCount: 1
      };
    },
    async syncThread() { return { replies: [] }; },
    async deleteThread() { return { ok: true }; },
    async testAccount() { return { ok: true }; }
  };

  // Phase A: run under legacy browser driver and create a completed thread with saved media.
  let env = await bootApp(t, { root, mode: 'browser', browserDriver });
  const cfg = await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  assert.equal(cfg.status, 200, cfg.text);
  const acc = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 's3-b2p@test.local', cookieText: 'hatch_sess=legacy_sess_token' }
  });
  assert.equal(acc.status, 201, acc.text);

  const created = await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '浏览器遗留会话' } });
  assert.equal(created.status, 201, created.text);
  const threadId = created.json.thread.id;

  const send1 = await env.sendMessage(threadId, '浏览器首轮');
  assert.equal(send1.status, 202, send1.text);
  const afterTurn1 = await env.waitThread(threadId);
  assert.equal(afterTurn1.status, 'idle');
  const legacyMsg = afterTurn1.messages.find(m => m.role === 'assistant');
  assert.equal(legacyMsg.attachments.length, 1);
  const legacyAttachmentId = legacyMsg.attachments[0].id;

  // Verify raw thread on disk has legacy museThreadUrl and no museProtocolSessionId.
  const rawBefore = JSON.parse(await readFile(join(root, 'muse-chat', 'threads', env.users.member.id, `${threadId}.json`), 'utf8'));
  assert.equal(rawBefore.museThreadUrl, legacyThreadUrl);
  assert.equal(rawBefore.museProtocolSessionId ?? null, null);
  await env.close();

  // Phase B: restart same storageRoot under protocol driver.
  const protoCalls = { create: 0, stream: [], del: [] };
  const mockProto = await startProtocolMock(t, async (url, body, res) => {
    if (url === '/v1/sessions/create') {
      protoCalls.create++;
      res.writeHead(500);
      res.end();
      return;
    }
    if (url === '/v1/turns/sync') {
      const target = body.pendingRequests[0];
      assert.equal(body.sessionId, legacySessionId);
      if (target.legacyAnchor) assert.equal(target.legacyAnchor, createHash('sha256').update('浏览器首轮').digest('hex'));
      else assert.equal(target.requestNodeId, 'browser-node');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', replies: [{
        requestNodeId: target.requestNodeId, matchedNodeId: 'browser-node',
        text: '旧浏览器驱动生成的首轮回复。已取回迟到文字。', media: []
      }] }));
      return;
    }
    if (url === '/v1/turns/stream') {
      protoCalls.stream.push(body.sessionId);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(JSON.stringify({
        type: 'complete',
        requestNodeId: body.requestNodeId,
        text: '协议驱动已无缝续聊旧浏览器会话。',
        media: [],
        submissionState: 'submitted'
      }) + '\n');
      return;
    }
    if (url === '/v1/sessions/delete') {
      protoCalls.del.push(body.sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', deleted: true, verified: true, submissionState: 'submitted' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  env = await bootApp(t, { root, mode: 'protocol', protocolUrl: mockProto.url });

  // Legacy thread readable, canSync=true, private protocol IDs hidden, legacy media still downloadable.
  const loaded = await env.http(`/api/muse-chat/threads/${threadId}`, { actor: 'member' });
  assert.equal(loaded.status, 200);
  assert.equal(loaded.json.thread.canSync, true);
  assert.equal('museProtocolSessionId' in loaded.json.thread, false);
  const mediaRes = await env.http(`/api/muse-chat/media/${legacyAttachmentId}`, { actor: 'member' });
  assert.equal(mediaRes.status, 200);

  const synced = await env.http('/api/muse-chat/threads/' + threadId + '/sync', { actor: 'member', method: 'POST' });
  assert.equal(synced.status, 200);
  assert.equal(synced.json.added, 1);
  assert.match(synced.json.thread.messages.at(-1).text, /已取回迟到文字/);

  // Continuation under protocol uses extracted legacy UUID directly (no /v1/sessions/create!).
  const send2 = await env.sendMessage(threadId, '切到协议后续聊');
  assert.equal(send2.status, 202, send2.text);
  const afterTurn2 = await env.waitThread(threadId);
  assert.equal(afterTurn2.status, 'idle');
  assert.equal(protoCalls.create, 0, 'legacy thread must reuse existing UUID instead of creating new session');
  assert.deepEqual(protoCalls.stream, [legacySessionId]);
  assert.ok(afterTurn2.messages.some(m => m.text.includes('协议驱动已无缝续聊')));

  // Delete thread -> protocol remote deletion receives legacy UUID.
  const delRes = await env.http(`/api/muse-chat/threads/${threadId}`, { actor: 'member', method: 'DELETE' });
  assert.equal(delRes.status, 200);
  for (let i = 0; i < 60 && protoCalls.del.length === 0; i++) await delay(25);
  assert.deepEqual(protoCalls.del, [legacySessionId]);
});

test('Stage 3 Drill 2: protocol -> browser rollback clears stale musePendingTurns and preserves full thread usability', async t => {
  const root = await mkdtemp(join(parent, 'muse-s3-p2b-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  });

  const protoSessionId = '22222222-2222-4222-8222-222222222222';
  const protoThreadUrl = `https://muse.ai/thread/${protoSessionId}`;
  const ipcRoot = join(root, 'muse-ipc');
  let streamCount = 0;

  const mockProto = await startProtocolMock(t, async (url, body, res) => {
    const turnDir = body.turnId ? join(ipcRoot, body.turnId) : null;
    if (url === '/v1/sessions/create') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', sessionId: protoSessionId, threadUrlHint: protoThreadUrl, submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/turns/sync') {
      assert.equal(body.pendingRequests.length, 1);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', replies: [] }));
      return;
    }
    if (url === '/v1/turns/stream') {
      streamCount++;
      if (streamCount === 1) {
        const imgFile = `media-${'b'.repeat(32)}`;
        await writeFile(join(turnDir, 'output', imgFile), PNG_BYTES);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.end(JSON.stringify({
          type: 'complete',
          requestNodeId: body.requestNodeId,
          text: '协议首轮生成成功。',
          media: [{ file: imgFile, kind: 'image', bytes: PNG_BYTES.length, sha256: createHash('sha256').update(PNG_BYTES).digest('hex') }],
          submissionState: 'submitted'
        }) + '\n');
        return;
      }
      // Turn 2: disconnect after submission so musePendingTurns has a pending entry.
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
      res.end(JSON.stringify({
        type: 'error',
        error: 'pending_verification',
        submissionState: 'submitted',
        pendingVerification: true
      }) + '\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Phase A: run under protocol driver, leave a pending turn on disk.
  let env = await bootApp(t, { root, mode: 'protocol', protocolUrl: mockProto.url });
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const acc = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 's3-p2b@test.local', cookieText: 'hatch_sess=proto_sess_token' }
  });
  assert.equal(acc.status, 201, acc.text);
  const created = await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '协议回退演练' } });
  const threadId = created.json.thread.id;

  assert.equal((await env.sendMessage(threadId, '协议首轮')).status, 202);
  const t1 = await env.waitThread(threadId);
  assert.equal(t1.status, 'idle');

  assert.equal((await env.sendMessage(threadId, '协议次轮断流')).status, 202);
  const t2 = await env.waitThread(threadId);
  assert.equal(t2.pendingVerification, true);

  const threadPath = join(root, 'muse-chat', 'threads', env.users.member.id, `${threadId}.json`);
  const rawBeforeRollback = JSON.parse(await readFile(threadPath, 'utf8'));
  assert.equal(rawBeforeRollback.museDriver, 'protocol');
  assert.equal(rawBeforeRollback.musePendingTurns.length, 1);

  await env.close();
  await mockProto.close();

  // Phase B: roll back to browser driver on the same storageRoot.
  const browserCalls = { syncUrls: [], runUrls: [], delUrls: [] };
  const browserDriver = {
    async syncThread({ threadUrl }) {
      browserCalls.syncUrls.push(threadUrl);
      return {
        catchUpStatus: 'ok',
        catchUp: { text: '浏览器回退同步取回了第二轮回复。', media: [] },
        museBubbleCount: 2,
        museSyncCursor: { bubbleCount: 2, tailItems: [] }
      };
    },
    async runTurn({ threadUrl }) {
      browserCalls.runUrls.push(threadUrl);
      return {
        text: '浏览器回退后第三轮续聊成功。',
        threadUrl,
        media: [],
        promptSent: true,
        bubbleCount: 3,
        mediaCount: 1,
        totalMediaCount: 1
      };
    },
    async deleteThread({ threadUrl }) {
      browserCalls.delUrls.push(threadUrl);
      return { ok: true };
    },
    async testAccount() { return { ok: true }; }
  };

  env = await bootApp(t, { root, mode: 'browser', browserDriver });

  // Ambiguous DOM output cannot clear or bill multiple protocol turns.
  const ambiguous = structuredClone(rawBeforeRollback);
  ambiguous.musePendingTurns.push({ ...ambiguous.musePendingTurns[0], requestNodeId: 'extra-node', turnId: 'other-turn' });
  await writeFile(threadPath, JSON.stringify(ambiguous));
  const unresolved = await env.http('/api/muse-chat/threads/' + threadId + '/sync', { actor: 'member', method: 'POST' });
  assert.equal(unresolved.status, 200, unresolved.text);
  const check = JSON.parse(unresolved.text);
  assert.equal(check.pendingVerification, true);
  assert.equal(check.added, 0);
  const pending = JSON.parse(await readFile(threadPath, 'utf8'));
  assert.equal(pending.musePendingTurns.length, 2);
  assert.equal(pending.messages.length, ambiguous.messages.length);
  assert.deepEqual(pending.museSyncCursor, ambiguous.museSyncCursor);
  await writeFile(threadPath, JSON.stringify(rawBeforeRollback));
  assert.equal(browserCalls.syncUrls.pop(), protoThreadUrl);

  // Sync under browser clears stale musePendingTurns and switches museDriver to 'browser'.
  const syncRes = await env.http(`/api/muse-chat/threads/${threadId}/sync`, { actor: 'member', method: 'POST' });
  assert.equal(syncRes.status, 200, syncRes.text);
  assert.deepEqual(browserCalls.syncUrls, [protoThreadUrl]);
  const rawAfterSync = JSON.parse(await readFile(threadPath, 'utf8'));
  assert.equal(rawAfterSync.museDriver, 'browser');
  assert.equal(rawAfterSync.musePendingTurns, undefined);

  // Continuation under browser works on the protocol-created thread URL.
  const send3 = await env.sendMessage(threadId, '回退浏览器后继续聊');
  assert.equal(send3.status, 202, send3.text);
  const t3 = await env.waitThread(threadId);
  assert.equal(t3.status, 'idle');
  assert.deepEqual(browserCalls.runUrls, [protoThreadUrl]);
  assert.ok(t3.messages.some(m => m.text.includes('第三轮续聊成功')));

  // Delete under browser works cleanly.
  const delRes = await env.http(`/api/muse-chat/threads/${threadId}`, { actor: 'member', method: 'DELETE' });
  assert.equal(delRes.status, 200);
  for (let i = 0; i < 60 && browserCalls.delUrls.length === 0; i++) await delay(25);
  assert.deepEqual(browserCalls.delUrls, [protoThreadUrl]);
});

test('Stage 3 Drill 3: missing/slow-start protocol daemon leaves main site healthy and recovers without restarting Node', async t => {
  const root = await mkdtemp(join(parent, 'muse-s3-down-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  });

  const reservedPort = await allocateUnusedPort();
  const env = await bootApp(t, { root, mode: 'protocol', protocolUrl: `http://127.0.0.1:${reservedPort}` });

  // Main site endpoints stay 200 healthy while protocol service is not running.
  assert.equal((await env.http('/api/auth/me', { actor: 'member' })).status, 200);
  assert.equal((await env.http('/api/works', { actor: 'member' })).status, 200);

  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const acc = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 's3-down@test.local', cookieText: 'hatch_sess=down_test_sess' }
  });
  assert.equal(acc.status, 201, acc.text);
  const created = await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '守护进程未就绪演练' } });
  const threadId = created.json.thread.id;

  // Turn while daemon is down fails cleanly without crashing Node or creating false pendingVerification.
  const sendDown = await env.sendMessage(threadId, '服务未启动时发送');
  assert.equal(sendDown.status, 202, sendDown.text);
  const failedThread = await env.waitThread(threadId);
  assert.equal(failedThread.status, 'idle');
  const lastMsg = failedThread.messages.at(-1);
  assert.equal(lastMsg?.role, 'assistant');
  assert.equal(lastMsg?.stage, 'failed');
  assert.ok(lastMsg?.error, 'failed assistant message should record connection error');
  assert.equal(failedThread.pendingVerification, false);

  // Main site still 200 healthy after Muse protocol failure.
  assert.equal((await env.http('/api/works', { actor: 'member' })).status, 200);

  // Now bring up protocol service on the exact same port WITHOUT restarting Node.
  const recoveredSid = '33333333-3333-4333-8333-333333333333';
  await startProtocolMock(t, async (url, body, res) => {
    if (url === '/v1/sessions/create') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', sessionId: recoveredSid, threadUrlHint: `https://muse.ai/thread/${recoveredSid}`, submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/turns/stream') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(JSON.stringify({
        type: 'complete',
        requestNodeId: body.requestNodeId,
        text: '协议守护进程就绪后无需重启主站即可恢复对话。',
        media: [],
        submissionState: 'submitted'
      }) + '\n');
      return;
    }
    res.writeHead(404);
    res.end();
  }, reservedPort);

  const sendUp = await env.sendMessage(threadId, '服务就绪后重试');
  assert.equal(sendUp.status, 202, sendUp.text);
  const okThread = await env.waitThread(threadId);
  assert.equal(okThread.status, 'idle');
  assert.ok(okThread.messages.some(m => m.text.includes('无需重启主站即可恢复')));
});

test('Stage 3 Drill 4: full restart recovers pending turns, pending protocol deletions, and orphan WAL cookies', async t => {
  const root = await mkdtemp(join(parent, 'muse-s3-restart-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  });

  const ipcRoot = join(root, 'muse-ipc');
  let allowDelete = false;
  let seq = 0;
  let pendingNodeId = null;
  const deletedSessions = [];
  const syncedSessions = [];

  const mockProto = await startProtocolMock(t, async (url, body, res) => {
    if (url === '/v1/sessions/create') {
      seq++;
      const sid = `44444444-4444-4444-8444-${String(seq).padStart(12, '0')}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', sessionId: sid, threadUrlHint: `https://muse.ai/thread/${sid}`, submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/turns/stream') {
      if (body.text.includes('触发挂起')) {
        pendingNodeId = body.requestNodeId;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
        res.end(JSON.stringify({
          type: 'error',
          error: 'pending_verification',
          submissionState: 'submitted',
          pendingVerification: true
        }) + '\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(JSON.stringify({
        type: 'complete',
        requestNodeId: body.requestNodeId,
        text: '正常完成。',
        media: [],
        submissionState: 'submitted'
      }) + '\n');
      return;
    }
    if (url === '/v1/turns/sync') {
      if (!pendingNodeId) {
        assert.equal(body.pendingRequests.length, 1);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'complete', replies: [] }));
        return;
      }
      syncedSessions.push(body.sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        replies: [{
          requestNodeId: pendingNodeId,
          text: '重启后补拉取回的挂起回复。',
          media: [],
          submissionState: 'not_submitted'
        }],
        submissionState: 'not_submitted'
      }));
      return;
    }
    if (url === '/v1/sessions/delete') {
      if (!allowDelete) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: 'gateway_error', submissionState: 'submission_unknown' }));
        return;
      }
      deletedSessions.push(body.sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', deleted: true, verified: true, submissionState: 'submitted' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Phase A: create Thread A (pending turn) and prepare two unfinished protocol deletions across restart:
  // (1) queued pending=true -> MUST execute /v1/sessions/delete after restart;
  // (2) in-flight pending=false -> MUST NOT re-send, marked failed for admin verification.
  let env = await bootApp(t, { root, mode: 'protocol', protocolUrl: mockProto.url });
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const accRes = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 's3-restart@test.local', cookieText: 'hatch_sess=before_restart_cookie' }
  });
  assert.equal(accRes.status, 201, accRes.text);
  const accountId = accRes.json.accounts[0].id;

  const threadA = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '重启挂起会话A' } })).json.thread.id;
  assert.equal((await env.sendMessage(threadA, '首轮正常')).status, 202);
  await env.waitThread(threadA);
  assert.equal((await env.sendMessage(threadA, '次轮触发挂起')).status, 202);
  const afterA2 = await env.waitThread(threadA);
  assert.equal(afterA2.pendingVerification, true);

  const memberId = env.users.member.id;
  await env.close();

  const opsDir = join(root, 'muse-chat', 'operations');
  await mkdir(opsDir, { recursive: true });
  const queuedDelId = `mdelete-${randomUUID()}`;
  const queuedSessionId = '55555555-5555-4555-8555-555555555551';
  await writeFile(join(opsDir, `${queuedDelId}.json`), JSON.stringify({
    id: queuedDelId,
    kind: 'thread_delete',
    driver: 'protocol',
    userId: memberId,
    threadId: `mchat-${randomUUID()}`,
    threadUrl: `https://muse.ai/thread/${queuedSessionId}`,
    remoteThreadId: queuedSessionId,
    protocolSessionId: queuedSessionId,
    accountId,
    accountLabel: 's3-restart@test.local',
    startedAt: Date.now() - 5000,
    finishedAt: null,
    status: 'running',
    pending: true,
    reason: null,
    media: []
  }));

  const inflightDelId = `mdelete-${randomUUID()}`;
  const inflightSessionId = '55555555-5555-4555-8555-555555555552';
  await writeFile(join(opsDir, `${inflightDelId}.json`), JSON.stringify({
    id: inflightDelId,
    kind: 'thread_delete',
    driver: 'protocol',
    userId: memberId,
    threadId: `mchat-${randomUUID()}`,
    threadUrl: `https://muse.ai/thread/${inflightSessionId}`,
    remoteThreadId: inflightSessionId,
    protocolSessionId: inflightSessionId,
    accountId,
    accountLabel: 's3-restart@test.local',
    startedAt: Date.now() - 4000,
    finishedAt: null,
    status: 'running',
    pending: false,
    reason: null,
    media: []
  }));

  // Stage an orphan IPC turn directory with unflushed WAL cookies (simulating crash before drain).
  const orphanId = `mturn-${randomUUID()}`;
  const orphanDir = join(ipcRoot, orphanId);
  await mkdir(join(orphanDir, 'output'), { recursive: true });
  await writeFile(join(orphanDir, 'meta.json'), JSON.stringify({
    turnId: orphanId,
    accountId,
    expectedCookieRev: 0,
    createdAt: Date.now() - 10_000
  }));
  await writeFile(join(orphanDir, 'cookies.ndjson'), JSON.stringify({
    type: 'cookies',
    seq: 1,
    requestUrl: 'https://muse.ai/',
    setCookies: ['hatch_sess=orphan_wal_cookie_after_crash; Path=/; Secure; HttpOnly'],
    expectedCookieRev: 0
  }) + '\n');

  // Phase B: allow remote deletion and restart Node app on the same storageRoot.
  allowDelete = true;
  env = await bootApp(t, { root, mode: 'protocol', protocolUrl: mockProto.url });

  // Trigger startup recovery & verify orphan WAL cookie was replayed and orphan dir cleaned.
  const aAfterRestart = await env.http(`/api/muse-chat/threads/${threadA}`, { actor: 'member' });
  assert.equal(aAfterRestart.status, 200);
  assert.equal(aAfterRestart.json.thread.pendingVerification, true, 'pending protocol turn must survive full restart');
  assert.equal(aAfterRestart.json.thread.canSync, true);

  await assert.rejects(() => access(orphanDir), /ENOENT/);
  const accAfter = await env.app.museChat.accounts.getInternal(accountId);
  assert.equal(accAfter.cookies.hatch_sess, 'orphan_wal_cookie_after_crash');

  // Sync Thread A after restart recovers the delayed reply cleanly.
  const syncA = await env.http(`/api/muse-chat/threads/${threadA}/sync`, { actor: 'member', method: 'POST' });
  assert.equal(syncA.status, 200, syncA.text);
  assert.ok(syncA.json.thread.messages.some(m => m.text.includes('重启后补拉取回的挂起回复')));
  assert.equal(syncA.json.thread.pendingVerification, false);
  assert.equal(syncedSessions.length, 1);

  // Queued deletion ran after restart; in-flight deletion was NOT re-sent and marked failed for admin check.
  for (let i = 0; i < 80 && deletedSessions.length === 0; i++) await delay(25);
  assert.deepEqual(deletedSessions, [queuedSessionId]);
  const runsRes = await env.http('/api/admin/muse-chat/runs?pageSize=24', { actor: 'admin' });
  assert.equal(runsRes.status, 200);
  const queuedRun = runsRes.json.items.find(r => r.id === queuedDelId);
  const inflightRun = runsRes.json.items.find(r => r.id === inflightDelId);
  assert.equal(queuedRun?.status, 'completed');
  assert.equal(inflightRun?.status, 'failed');
  assert.match(inflightRun?.reason || '', /未确认/);
});

test('Stage 3 Drill 5: local protocol unreachable or 401 does not cool down accounts, rotate pool, or write musePendingTurns', async t => {
  const root = await mkdtemp(join(parent, 'muse-s3-unavail-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  });

  // Case A: unreachable port
  const deadPort = await allocateUnusedPort();
  const envDown = await bootApp(t, { root, mode: 'protocol', protocolUrl: `http://127.0.0.1:${deadPort}` });
  await envDown.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const imp = await envDown.http('/api/admin/muse-chat/accounts', {
      method: 'POST',
      body: { mode: 'single', label: `unavail-${i}`, cookieText: `hatch_sess=unavail_tok_${i}` }
    });
    ids.push(imp.json.accounts.find(a => a.label === `unavail-${i}`).id);
  }
  const stDown = await envDown.http('/api/muse-chat/status', { actor: 'member' });
  assert.equal(stDown.status, 200);
  assert.equal(stDown.json.protocolReachable, false);
  assert.equal(stDown.json.protocolAuthOk, false);
  assert.equal(stDown.json.available, false);
  assert.equal(stDown.json.unavailableReason, 'protocol_unreachable');

  const t1 = (await envDown.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '不可达测试' } })).json.thread;
  assert.equal((await envDown.sendMessage(t1.id, '发送测试')).status, 202);
  const done1 = await envDown.waitThread(t1.id);
  assert.equal(done1.status, 'idle');
  assert.equal(done1.pendingVerification, false);
  assert.equal(done1.messages.at(-1).stage, 'failed');
  const raw1 = JSON.parse(await readFile(join(root, 'muse-chat', 'threads', envDown.users.member.id, `${t1.id}.json`), 'utf8'));
  assert.equal(raw1.musePendingTurns, undefined);
  for (const id of ids) {
    const acc = await envDown.app.museChat.accounts.getPublic(id);
    assert.notEqual(acc.ok, false, 'account must not be marked failed on local unreachable');
    assert.equal(acc.note, '');
  }
  await envDown.close();

  // Case B: 401 unauthorized on /v1/healthz and /v1/sessions/create
  let createCalls = 0;
  const unauthServer = createServer((req, res) => {
    if (req.url === '/v1/sessions/create') createCalls++;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: 'protocol_unauthorized' }));
  });
  unauthServer.listen(0, '127.0.0.1');
  await once(unauthServer, 'listening');
  t.after(() => new Promise(done => { unauthServer.closeAllConnections?.(); unauthServer.close(done); }));
  const unauthUrl = `http://127.0.0.1:${unauthServer.address().port}`;
  const envUnauth = await bootApp(t, { root, mode: 'protocol', protocolUrl: unauthUrl });
  const stUnauth = await envUnauth.http('/api/muse-chat/status', { actor: 'member' });
  assert.equal(stUnauth.json.protocolReachable, true);
  assert.equal(stUnauth.json.protocolAuthOk, false);
  assert.equal(stUnauth.json.unavailableReason, 'protocol_unauthorized');
  assert.equal(stUnauth.json.available, false);

  const cfgRes = await envUnauth.http('/api/admin/muse-chat/config', { actor: 'admin' });
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.json.protocol?.ok, false);
  assert.equal(cfgRes.json.protocol?.mode, 'unauthorized');

  assert.equal((await envUnauth.sendMessage(t1.id, '401 不应轮换')).status, 202);
  const done2 = await envUnauth.waitThread(t1.id);
  assert.equal(done2.status, 'idle');
  assert.equal(done2.pendingVerification, false);
  assert.equal(createCalls, 1, '401 protocol_unauthorized must not rotate across accounts');
  for (const id of ids) {
    const acc = await envUnauth.app.museChat.accounts.getPublic(id);
    assert.notEqual(acc.ok, false);
    assert.equal(acc.note, '');
  }
});

test('Stage 3 Drill 6: two-step session not_submitted cleanup, pending_approval failover, sweep-wal, keepalive, deletion retry, and image dimensions ratio', async t => {
  const root = await mkdtemp(join(parent, 'muse-s3-hardening-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  });

  const ipcRoot = join(root, 'muse-ipc');
  const widePng = Buffer.from(PNG_BYTES);
  widePng.writeUInt32BE(320, 16);
  widePng.writeUInt32BE(180, 20);

  let sessionSeq = 0;
  let scenario = 'not_submitted_cleanup';
  let deleteAttempts = 0;
  const deletedSessionIds = [];
  const createAttempts = [];
  let keepaliveOk = false;
  let pendingApprovalFailOnce = true;
  let pendingApprovalFailedSess = null;

  const mockProto = await startProtocolMock(t, async (url, body, res) => {
    if (url === '/v1/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'protocol', version: 'test-1.0', used: 0, max: 2, opsUsed: 0, opsMax: 2 }));
      return;
    }
    if (url === '/v1/sessions/create') {
      sessionSeq++;
      const sessVal = (body.cookies || []).find(c => c.name === 'hatch_sess')?.value || '';
      createAttempts.push(sessVal);
      const sid = `66666666-6666-4666-8666-${String(sessionSeq).padStart(12, '0')}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', sessionId: sid, threadUrlHint: `https://muse.ai/thread/${sid}`, submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/turns/stream') {
      const sessVal = (body.cookies || []).find(c => c.name === 'hatch_sess')?.value || '';
      if (scenario === 'not_submitted_cleanup') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.end(JSON.stringify({ type: 'error', error: 'muse_generation_error', submissionState: 'not_submitted' }) + '\n');
        return;
      }
      if (scenario === 'pending_approval_failover' && pendingApprovalFailOnce) {
        pendingApprovalFailOnce = false;
        pendingApprovalFailedSess = sessVal;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.end(JSON.stringify({ type: 'error', error: 'pending_approval', submissionState: 'not_submitted' }) + '\n');
        return;
      }
      const imgFile = `media-${'c'.repeat(32)}`;
      await writeFile(join(ipcRoot, body.turnId, 'output', imgFile), widePng);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(JSON.stringify({
        type: 'complete',
        requestNodeId: body.requestNodeId,
        text: `完成自 ${sessVal}`,
        media: [{
          file: imgFile,
          kind: 'image',
          width: 320,
          height: 180,
          bytes: widePng.length,
          sha256: createHash('sha256').update(widePng).digest('hex')
        }],
        submissionState: 'submitted'
      }) + '\n');
      return;
    }
    if (url === '/v1/sessions/delete') {
      deleteAttempts++;
      if (scenario === 'delete_retry' && deleteAttempts === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: 'protocol_busy', submissionState: 'not_submitted' }));
        return;
      }
      deletedSessionIds.push(body.sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', deleted: true, verified: true, sessionId: body.sessionId, submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/accounts/keepalive') {
      const turnDir = join(ipcRoot, body.turnId);
      await writeFile(join(turnDir, 'cookies.ndjson'), JSON.stringify({
        type: 'cookies',
        seq: 1,
        requestUrl: 'https://muse.ai/',
        setCookies: ['hatch_sess=acc_one_ka; Path=/; Secure; HttpOnly'],
        expectedCookieRev: body.expectedCookieRev
      }) + '\n');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        ok: keepaliveOk,
        assigned: keepaliveOk,
        vmState: keepaliveOk ? 'RUNNING' : null,
        note: keepaliveOk ? '会话正常 (VM: RUNNING)' : '保活未完成（工作区未分配）',
        submissionState: 'not_submitted'
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const env = await bootApp(t, { root, mode: 'protocol', protocolUrl: mockProto.url });
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const a1 = (await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'acc1', cookieText: 'hatch_sess=acc_one' }
  })).json.accounts.find(a => a.label === 'acc1').id;
  const a2 = (await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'acc2', cookieText: 'hatch_sess=acc_two' }
  })).json.accounts.find(a => a.label === 'acc2').id;

  // 1. Two-step createSession + runTurn not_submitted clears museProtocolSessionId & fires async delete
  const t1 = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '两步清理' } })).json.thread;
  assert.equal((await env.sendMessage(t1.id, '首轮未提交失败')).status, 202);
  const done1 = await env.waitThread(t1.id);
  assert.equal(done1.status, 'idle');
  const raw1 = JSON.parse(await readFile(join(root, 'muse-chat', 'threads', env.users.member.id, `${t1.id}.json`), 'utf8'));
  assert.equal(raw1.museProtocolSessionId, null);
  assert.equal(raw1.museThreadUrl, null);
  for (let i = 0; i < 40 && deletedSessionIds.length === 0; i++) await delay(25);
  assert.equal(deletedSessionIds.length, 1);

  // 2. pending_approval on new conversation short-cools first account and fails over to the other, plus writes 16:9 image dimensions
  scenario = 'pending_approval_failover';
  createAttempts.length = 0;
  assert.equal((await env.sendMessage(t1.id, '换号重试')).status, 202);
  const done2 = await env.waitThread(t1.id);
  assert.equal(done2.status, 'idle');
  const assistant2 = done2.messages.at(-1);
  assert.equal(assistant2.stage, 'completed');
  assert.equal(createAttempts.length, 2, 'must fail over to a second account');
  const failedAccId = pendingApprovalFailedSess === 'acc_one' ? a1 : a2;
  const succeededSess = pendingApprovalFailedSess === 'acc_one' ? 'acc_two' : 'acc_one';
  assert.match(assistant2.text, new RegExp(succeededSess));
  const failedAccAfter = await env.app.museChat.accounts.getPublic(failedAccId);
  assert.match(failedAccAfter.note || '', /待审批/);
  const imgAtt = assistant2.attachments[0];
  assert.equal(imgAtt.width, 320);
  assert.equal(imgAtt.height, 180);
  const savedGen = await env.http(`/api/muse-chat/threads/${t1.id}/save-generation`, {
    actor: 'member',
    method: 'POST',
    body: { messageId: assistant2.id, attachmentId: imgAtt.id }
  });
  assert.equal(savedGen.status, 200, savedGen.text);
  assert.equal(savedGen.json.generation.ratio, '16:9');

  // 3. Manual sweep-wal route recovers orphan WAL cookie dir
  const orphanId = `mturn-${randomUUID()}`;
  const orphanDir = join(ipcRoot, orphanId);
  await mkdir(join(orphanDir, 'output'), { recursive: true });
  await writeFile(join(orphanDir, 'meta.json'), JSON.stringify({ turnId: orphanId, accountId: a2, expectedCookieRev: 0, createdAt: Date.now() }));
  await writeFile(join(orphanDir, 'cookies.ndjson'), JSON.stringify({
    type: 'cookies',
    seq: 1,
    requestUrl: 'https://muse.ai/',
    setCookies: ['hatch_sess=acc_two_swept; Path=/; Secure; HttpOnly'],
    expectedCookieRev: 0
  }) + '\n');
  const sweepRes = await env.http('/api/admin/muse-chat/protocol/sweep-wal', { method: 'POST' });
  assert.equal(sweepRes.status, 200, sweepRes.text);
  assert.equal(sweepRes.json.ok, true);
  assert.equal(sweepRes.json.recovered.length, 1);
  assert.ok(sweepRes.json.protocol);
  assert.equal((await env.app.museChat.accounts.getInternal(a2)).cookies.hatch_sess, 'acc_two_swept');

  // 4. Rust keepalive route surfaces ok:false when VM unassigned, then persists rotatedOps on ok:true
  keepaliveOk = false;
  const kaFail = await env.http(`/api/admin/muse-chat/accounts/${a1}/keepalive`, { method: 'POST', body: { wakeVm: true } });
  assert.equal(kaFail.status, 200, kaFail.text);
  assert.equal(kaFail.json.ok, false);
  keepaliveOk = true;
  const kaAll = await env.http('/api/admin/muse-chat/accounts/keepalive', { method: 'POST' });
  assert.equal(kaAll.status, 200, kaAll.text);
  assert.equal(kaAll.json.results.length, 2);
  assert.equal((await env.app.museChat.accounts.getInternal(a1)).cookies.hatch_sess, 'acc_one_ka');

  // 5. Deletion retries on protocol_busy
  scenario = 'delete_retry';
  deleteAttempts = 0;
  deletedSessionIds.length = 0;
  const delRes = await env.http(`/api/muse-chat/threads/${t1.id}`, { actor: 'member', method: 'DELETE' });
  assert.equal(delRes.status, 200);
  for (let i = 0; i < 120 && deletedSessionIds.length === 0; i++) await delay(50);
  assert.equal(deleteAttempts >= 2, true, 'deletion must retry on protocol_busy');
  assert.equal(deletedSessionIds.length, 1);

  // 6. WAL persistence error in catch block must not leave thread.status stuck on 'running'
  const tWal = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: 'WAL失败防锁死' } })).json.thread;
  const origRecordOutcome = env.app.museChat.accounts.recordOutcome.bind(env.app.museChat.accounts);
  let failOnce = true;
  env.app.museChat.accounts.recordOutcome = async (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated wal write failure');
    }
    return origRecordOutcome(...args);
  };
  try {
    scenario = 'not_submitted_cleanup';
    assert.equal((await env.sendMessage(tWal.id, '触发WAL异常')).status, 202);
    const doneWal = await env.waitThread(tWal.id);
    assert.equal(doneWal.status, 'idle');
    assert.equal(doneWal.messages.at(-1).stage, 'failed');
  } finally {
    env.app.museChat.accounts.recordOutcome = origRecordOutcome;
  }
});
