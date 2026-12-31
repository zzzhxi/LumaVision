import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withBrowser, skipBrowser } from './browser-fixture.mjs';
import { createApp } from '../server.mjs';
import { buildZipBuffer } from '../muse-skills-zip.mjs';

const parent = resolve('test-results');
await mkdir(parent, { recursive: true });

const TEST_TOKEN = 'stage2-e2e-token-0123456789abcdef0123456789';
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

function buildMp4Bytes(seconds = 6) {
  const ftyp = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd.writeUInt32BE(1000, 20);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 24);
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);
  const mdat = Buffer.alloc(16);
  mdat.writeUInt32BE(16, 0);
  mdat.write('mdat', 4, 'ascii');
  return Buffer.concat([ftyp, mdat, moov]);
}

async function startProtocolMock(handler) {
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

async function setupProtocolApp(t, { protocolUrl, proxyCatalogue = null, sessionFetch = null, proxyFetchFactory = null, existingRoot = null }) {
  const root = existingRoot || await mkdtemp(join(parent, 'muse-proto-e2e-'));
  const ipcRoot = join(root, 'muse-ipc');
  if (proxyCatalogue) {
    await mkdir(join(root, 'muse'), { recursive: true });
    await writeFile(join(root, 'muse', 'proxies.json'), JSON.stringify(proxyCatalogue, null, 2));
  }
  const app = await createApp({
    storageRoot: root,
    museProtocolUrl: protocolUrl,
    museProtocolToken: TEST_TOKEN,
    museSessionFetch: sessionFetch || (async () => new Response('fallback', { status: 502 })),
    museProxyOptions: proxyFetchFactory ? { proxyFetchFactory } : undefined
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');

  t.after(async () => {
    if (app.server.listening) {
      await new Promise(done => {
        app.server.closeAllConnections?.();
        app.server.close(done);
      });
    }
    await app.closeMuse();
    if (!existingRoot) {
      assert.ok(root.startsWith(parent + sep));
      await rm(root, { recursive: true, force: true });
    }
  });

  const users = {};
  const cookies = {};
  for (const name of ['admin', 'member']) {
    users[name] = await app.auth.upsertByEmail(`${name}@protoe2e.test`, { nickname: name });
    cookies[name] = 'luma_session=' + (await app.auth.createSession(users[name].id)).token;
  }
  await app.auth.requestCreator(users.member.id, { social: { x: 'https://x.com/proto_member' } }).catch(() => {});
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

  const waitThread = async (threadId, actor = 'member') => {
    for (let i = 0; i < 150; i++) {
      const r = await http(`/api/muse-chat/threads/${threadId}`, { actor });
      if (r.json?.thread?.status !== 'running') return r.json.thread;
      await delay(25);
    }
    throw new Error(`Thread ${threadId} did not finish`);
  };

  return { root, ipcRoot, app, users, cookies, base, http, waitThread };
}

test('Stage 2 E2E: text, multimodal delivery, reference+skill ZIP upload, save-generation, pre-turn catch-up, quota & operations', async t => {
  let ipcRootRef = null;
  const receivedTurns = [];
  let syncCalls = 0;
  let recentChecks = 0;
  let sessionSeq = 0;
  let firstTurnNodeId = null;

  const mockProto = await startProtocolMock(async (url, body, res) => {
    const turnDir = body.turnId ? join(ipcRootRef, body.turnId) : null;
    if (url === '/v1/sessions/create') {
      sessionSeq++;
      const sid = `00000000-0000-4000-8000-${String(sessionSeq).padStart(12, '0')}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', sessionId: sid, threadUrlHint: `https://muse.ai/thread/${sid}`, submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/turns/stream') {
      const stagedInputs = [];
      for (const att of body.attachments || []) {
        const bytes = await readFile(join(turnDir, 'input', att.file));
        stagedInputs.push({ name: att.name, mime: att.mime, size: bytes.length, bytes });
      }
      receivedTurns.push({ sessionId: body.sessionId, requestNodeId: body.requestNodeId, text: body.text, stagedInputs });

      // Turn 1: deliver image + video with reference image and global ZIP skill.
      if (receivedTurns.length === 1) {
        const imgFile = `media-${'1'.repeat(32)}`;
        const vidFile = `media-${'2'.repeat(32)}`;
        const vid = buildMp4Bytes(6);
        const generated = Buffer.concat([PNG_BYTES, Buffer.from('generated')]);
        await writeFile(join(turnDir, 'output', imgFile), generated);
        const echoFile = 'media-' + '4'.repeat(32);
        await writeFile(join(turnDir, 'output', echoFile), PNG_BYTES);
        const zipEcho = 'media-' + '5'.repeat(32);
        const zip = stagedInputs.find(i => i.mime === 'application/zip').bytes;
        await writeFile(join(turnDir, 'output', zipEcho), zip);
        await writeFile(join(turnDir, 'output', vidFile), vid);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
        res.end(JSON.stringify({
          type: 'complete',
          requestNodeId: body.requestNodeId,
          text: '已结合技能包和参考图完成图片与视频生成。',
          media: [
            { file: imgFile, kind: 'image', bytes: generated.length, sha256: createHash('sha256').update(generated).digest('hex') },
            { file: zipEcho, kind: 'document', bytes: zip.length, sha256: createHash('sha256').update(zip).digest('hex') },
            { file: echoFile, kind: 'image', bytes: PNG_BYTES.length, sha256: createHash('sha256').update(PNG_BYTES).digest('hex') },
            { file: vidFile, kind: 'video', bytes: vid.length, sha256: createHash('sha256').update(vid).digest('hex') }
          ],
          submissionState: 'submitted'
        }) + '\n');
        return;
      }

      // Turn 2: simulate disconnect after submission -> leaves turn 2 in musePendingTurns.
      if (receivedTurns.length === 2) {
        firstTurnNodeId = body.requestNodeId;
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

      // Turn 3: completes normally after pre-turn catch-up reconciled Turn 2.
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(JSON.stringify({
        type: 'complete',
        requestNodeId: body.requestNodeId,
        text: '第三轮纯文本回复完成。',
        media: [],
        submissionState: 'submitted'
      }) + '\n');
      return;
    }
    if (url === '/v1/turns/sync') {
      if (!firstTurnNodeId) {
        recentChecks++;
        assert.equal(body.pendingRequests[0].requestNodeId, receivedTurns[0].requestNodeId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'complete', replies: [] }));
        return;
      }
      syncCalls++;
      const imgFile = `media-${'3'.repeat(32)}`;
      // Use a distinct PNG byte payload (with extra trailing tEXt/comment bytes or valid PNG) so sha256 differs from Turn 1.
      const distinctImg = Buffer.concat([PNG_BYTES, Buffer.from('sync2')]);
      await writeFile(join(turnDir, 'output', imgFile), distinctImg);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        replies: [{
          requestNodeId: firstTurnNodeId,
          text: '第二轮延迟出图已通过发送前自动补拉恢复。',
          media: [{ file: imgFile, kind: 'image', bytes: distinctImg.length, sha256: createHash('sha256').update(distinctImg).digest('hex') }],
          submissionState: 'not_submitted'
        }],
        submissionState: 'not_submitted'
      }));
      return;
    }
    if (url === '/v1/accounts/quota') {
      await writeFile(join(turnDir, 'cookies.ndjson'), JSON.stringify({
        type: 'cookies',
        seq: 1,
        requestUrl: 'https://muse.ai/',
        setCookies: ['hatch_sess=sess_after_quota_rot; Path=/; Secure; HttpOnly'],
        expectedCookieRev: body.expectedCookieRev
      }) + '\n');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        remaining: 80,
        actionId: 'abcdef0123456789abcdef0123456789',
        quota: { planLabel: '免费版', planValue: '已使用 20%', planUsedPercent: 20 },
        submissionState: 'not_submitted'
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => mockProto.close());

  const env = await setupProtocolApp(t, { protocolUrl: mockProto.url });
  ipcRootRef = env.ipcRoot;

  // Enable Muse Chat + memoryIsolationGuard
  const cfg = await env.http('/api/admin/muse-chat/config', {
    method: 'PUT',
    body: { enabled: true, memoryIsolationGuard: true }
  });
  assert.equal(cfg.status, 200);

  // Import account and check quota via protocol fallback
  const imp = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'Stage2-Acc', cookieText: 'hatch_sess=sess_stage2_init' }
  });
  assert.equal(imp.status, 201);
  const aid = imp.json.accounts[0].id;

  const qRes = await env.http(`/api/admin/muse-chat/accounts/${aid}/quota`, { method: 'POST' });
  assert.equal(qRes.status, 200);
  assert.equal(qRes.json.ok, true);
  assert.equal(qRes.json.quota.weeklyUsedPct, 20);
  const rawAfterQ = await env.app.museChat.accounts.getInternal(aid);
  assert.equal(rawAfterQ.cookies.hatch_sess, 'sess_after_quota_rot');

  // Create global ZIP skill + personal text skill
  const skillZip = await buildZipBuffer([
    { path: 'SKILL.md', data: Buffer.from('---\nname: CineLook\ndescription: 电影级调色流程\n---\n按电影胶片质感出图。') },
    { path: 'references/palette.txt', data: Buffer.from('teal-and-orange') }
  ]);
  const globalForm = new FormData();
  globalForm.set('metadata', JSON.stringify({ mode: 'zip', title: '电影调色', slug: 'cinelook', category: 'style', enabled: true }));
  globalForm.append('files', new Blob([skillZip], { type: 'application/zip' }), 'cinelook.zip');
  const gSkill = await env.http('/api/admin/muse-chat/skills', { actor: 'admin', method: 'POST', body: globalForm });
  assert.equal(gSkill.status, 201, gSkill.text);
  const globalSkillId = gSkill.json.skill.id;

  const pSkill = await env.http('/api/muse-chat/skills', {
    actor: 'member',
    method: 'POST',
    body: { mode: 'text', title: '人物设定', slug: 'hero-char', category: 'character', skillMd: '---\nname: Hero\ndescription: 主角设定\n---\n主角穿深蓝风衣。' }
  });
  assert.equal(pSkill.status, 201, pSkill.text);
  const personalSkillId = pSkill.json.skill.id;

  // Create thread & send Turn 1 with reference PNG + both skills
  const created = await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '阶段2全链路' } });
  assert.equal(created.status, 201);
  const threadId = created.json.thread.id;

  const turn1Form = new FormData();
  turn1Form.set('metadata', JSON.stringify({ text: '请生成海报和宣传短片', skillIds: [globalSkillId, personalSkillId] }));
  turn1Form.append('files', new Blob([PNG_BYTES], { type: 'image/png' }), '参考图.png');
  const send1 = await env.http(`/api/muse-chat/threads/${threadId}/messages`, { actor: 'member', method: 'POST', body: turn1Form });
  assert.equal(send1.status, 202, send1.text);
  const after1 = await env.waitThread(threadId, 'member');

  // Verify isolation prefix + skills + reference image + ZIP bundle reached protocol input/
  assert.equal(receivedTurns.length, 1);
  assert.match(receivedTurns[0].text, /临时独立对话/);
  assert.match(receivedTurns[0].text, /电影调色/);
  assert.match(receivedTurns[0].text, /人物设定/);
  assert.equal(receivedTurns[0].stagedInputs.length, 2, 'reference PNG + global skill ZIP must both be staged');
  assert.ok(receivedTurns[0].stagedInputs.some(i => i.mime === 'image/png'));
  assert.ok(receivedTurns[0].stagedInputs.some(i => i.mime === 'application/zip' && i.name.endsWith('-skill.zip')));

  // Verify delivered image + video, Range access, and save-generation
  const assistant1 = after1.messages.at(-1);
  assert.equal(assistant1.stage, 'completed');
  assert.equal(assistant1.attachments.length, 2);
  const imgAtt = assistant1.attachments.find(a => a.type === 'image');
  const vidAtt = assistant1.attachments.find(a => a.type === 'video');
  assert.ok(imgAtt && vidAtt);
  const rangeRes = await fetch(`${env.base()}${vidAtt.url}`, {
    headers: { cookie: env.cookies.member, Range: 'bytes=0-15' }
  });
  assert.equal(rangeRes.status, 206);
  const savedGen = await env.http(`/api/muse-chat/threads/${threadId}/save-generation`, {
    actor: 'member',
    method: 'POST',
    body: { messageId: assistant1.id, attachmentId: vidAtt.id }
  });
  assert.equal(savedGen.status, 200, savedGen.text);
  assert.equal(savedGen.json.generation.model, 'Muse Video');

  // Turn 2: fails with pending_verification -> retained in musePendingTurns
  const send2 = await env.http(`/api/muse-chat/threads/${threadId}/messages`, {
    actor: 'member',
    method: 'POST',
    body: { text: '第二轮异步出图' }
  });
  assert.equal(send2.status, 202);
  const after2 = await env.waitThread(threadId, 'member');
  assert.equal(after2.pendingVerification, true);
  assert.equal(after2.messages.at(-1).stage, 'failed');

  // Turn 3: sending a follow-up automatically runs pre-turn catch-up to reconcile Turn 2 before sending Turn 3!
  const send3 = await env.http(`/api/muse-chat/threads/${threadId}/messages`, {
    actor: 'member',
    method: 'POST',
    body: { text: '第三轮继续对话' }
  });
  assert.equal(send3.status, 202);
  const after3 = await env.waitThread(threadId, 'member');
  assert.equal(recentChecks, 1, 'check for delayed files even after a completed reply');
  assert.equal(syncCalls, 1, 'pre-turn catch-up must run automatically before Turn 3');
  assert.equal(after3.pendingVerification, false);
  // Turn 2 assistant message (index 3) should now be completed with its recovered image!
  assert.equal(after3.messages[3].stage, 'completed');
  assert.equal(after3.messages[3].attachments.length, 1);
  assert.equal(after3.messages[5].text, '第三轮纯文本回复完成。');

  // Admin operations & media library reflect all delivered items (2 images + 1 video)
  const runsRes = await env.http('/api/admin/muse-chat/runs?pageSize=24');
  assert.equal(runsRes.status, 200);
  assert.ok(runsRes.json.items.filter(r => r.status === 'completed').length >= 3);
  const mediaRes = await env.http('/api/admin/muse-chat/media?pageSize=24');
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.json.items.length, 3);
  const bundle = receivedTurns[0].stagedInputs.find(i => i.mime === 'application/zip');
  const hash = createHash('sha256').update(bundle.bytes).digest('hex');
  assert.ok(!send1.text.includes(hash));
  assert.ok(!JSON.stringify(after3).includes(hash));
  await new Promise(resolve => env.app.server.close(resolve));
  await env.app.closeMuse();
  const restarted = await createApp({
    storageRoot: env.root, museProtocolUrl: mockProto.url, museProtocolToken: TEST_TOKEN
  });
  try {
    const { thread } = await restarted.museChat.getThread(env.users.member, threadId);
    assert.equal(thread.messages[1].attachments.length, 2);
    assert.ok(!JSON.stringify(thread).includes(hash));
  } finally {
    await new Promise(resolve => restarted.server.close(resolve));
    await restarted.closeMuse();
  }
});

test('Stage 2 E2E: CVM screening via testAccount, WAF proxy cooldown & route failover, egress probe, and protocol delete + restart recovery', async t => {
  let wafPhase = 'not_submitted_failover';
  let submitCount = 0;
  let deleteMode = 'ok';
  const deletedSessions = [];

  const mockProto = await startProtocolMock(async (url, body, res) => {
    const sessCookie = (body.cookies || []).find(c => c.name === 'hatch_sess')?.value || '';
    if (url === '/v1/accounts/test') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (sessCookie === 'sess_cvm_acc') {
        res.end(JSON.stringify({ type: 'error', error: 'cvm_required', submissionState: 'not_submitted', pendingVerification: false }));
      } else {
        res.end(JSON.stringify({ type: 'complete', ok: true, submissionState: 'not_submitted' }));
      }
      return;
    }
    if (url === '/v1/egress/probe') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', status: 200, body: '{"ip":"198.51.100.77"}', submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/sessions/create') {
      if (wafPhase === 'not_submitted_failover' && body.proxy === 'http://127.0.0.1:19101') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: 'waf_blocked', submissionState: 'not_submitted', pendingVerification: false }));
        return;
      }
      const sid = `11111111-1111-4111-8111-${randomUUID().slice(-12)}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', sessionId: sid, threadUrlHint: `https://muse.ai/thread/${sid}`, submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/turns/stream') {
      submitCount++;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (wafPhase === 'submitted_waf_no_retry') {
        res.end(JSON.stringify({ type: 'error', error: 'waf_blocked', submissionState: 'submitted', pendingVerification: false }) + '\n');
        return;
      }
      res.end(JSON.stringify({
        type: 'complete',
        requestNodeId: body.requestNodeId,
        text: `经代理 ${body.proxy || 'direct'} 完成`,
        media: [],
        submissionState: 'submitted'
      }) + '\n');
      return;
    }
    if (url === '/v1/sessions/delete') {
      deletedSessions.push(body.sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (deleteMode === 'ok') {
        res.end(JSON.stringify({ type: 'complete', deleted: true, verified: true, sessionId: body.sessionId, submissionState: 'not_submitted' }));
      } else {
        res.end(JSON.stringify({ type: 'error', error: 'delete_not_verified', submissionState: 'not_submitted', pendingVerification: false }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => mockProto.close());

  const proxyCatalogue = {
    version: 1,
    probeUrl: 'https://probe.example/ip',
    proxies: [
      { id: 'proxy-a', name: 'Route A', enabled: true, scheme: 'http', host: '127.0.0.1', port: 19101, version: 'v1' },
      { id: 'proxy-b', name: 'Route B', enabled: true, scheme: 'http', host: '127.0.0.1', port: 19102, version: 'v1' }
    ]
  };
  const proxyFetchFactory = () => async () => Response.json({ ip: '198.51.100.77' });

  const env = await setupProtocolApp(t, {
    protocolUrl: mockProto.url,
    proxyCatalogue,
    proxyFetchFactory
  });
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });

  // Verify dual-end egress probe (Node + Protocol Rust) agrees on exit IP
  const probeRes = await env.http('/api/admin/muse-chat/proxies/probe', {
    method: 'POST',
    body: { mode: 'proxy', proxyId: 'proxy-b' }
  });
  assert.equal(probeRes.status, 200, probeRes.text);
  assert.equal(probeRes.json.ok, true);
  assert.equal(probeRes.json.consistent, true);
  assert.equal(probeRes.json.protocol.ok, true);
  assert.equal(Object.hasOwn(probeRes.json, 'browser'), false);

  // Import 3 accounts: Acc-CVM (on proxy-b), Acc-WafA (on proxy-a), Acc-HealthyB (on proxy-b)
  const impCvm = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'Acc-CVM', cookieText: 'hatch_sess=sess_cvm_acc' }
  });
  const accCvmId = impCvm.json.accounts.find(a => a.label === 'Acc-CVM').id;
  const impA = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'Acc-WafA', cookieText: 'hatch_sess=sess_waf_a' }
  });
  const accAId = impA.json.accounts.find(a => a.label === 'Acc-WafA').id;
  const impB = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'Acc-HealthyB', cookieText: 'hatch_sess=sess_healthy_b' }
  });
  const accBId = impB.json.accounts.find(a => a.label === 'Acc-HealthyB').id;

  // Bind accounts to respective proxy routes
  const bindProxy = async (id, proxyId) => {
    const list = await env.http('/api/admin/muse-chat/accounts');
    const acc = list.json.accounts.find(a => a.id === id);
    const upd = await env.http(`/api/admin/muse-chat/accounts/${id}`, {
      method: 'PATCH',
      body: { proxyMode: 'proxy', proxyId, expectedRevision: acc.revision }
    });
    assert.equal(upd.status, 200, upd.text);
  };
  await bindProxy(accCvmId, 'proxy-b');
  await bindProxy(accAId, 'proxy-a');
  await bindProxy(accBId, 'proxy-b');

  // 1. Pre-screen Acc-CVM via admin testAccount -> sets protocolCvmBlocked = true
  const testCvm = await env.http(`/api/admin/muse-chat/accounts/${accCvmId}/test`, { method: 'POST' });
  assert.equal(testCvm.status, 200);
  assert.equal(testCvm.json.ok, false);
  assert.equal(testCvm.json.errorCode, 'cvm_required');
  assert.equal(testCvm.json.account.protocolCvmBlocked, true);

  // 2. New conversation: skips Acc-CVM, hits WAF on proxy-a (not_submitted), cools proxy-a and fails over to Acc-HealthyB on proxy-b!
  const t1 = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: 'WAF换路测试' } })).json.thread;
  await env.http(`/api/muse-chat/threads/${t1.id}/messages`, { actor: 'member', method: 'POST', body: { text: '你好' } });
  const done1 = await env.waitThread(t1.id, 'member');
  assert.equal(done1.messages.at(-1).stage, 'completed');
  assert.match(done1.messages.at(-1).text, /19102/);
  assert.equal(submitCount, 1);

  // 3. Submitted WAF error MUST NOT retry or switch route/account
  submitCount = 0;
  wafPhase = 'submitted_waf_no_retry';
  const t2 = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '已提交WAF不重试' } })).json.thread;
  await env.http(`/api/muse-chat/threads/${t2.id}/messages`, { actor: 'member', method: 'POST', body: { text: '不能重发' } });
  const done2 = await env.waitThread(t2.id, 'member');
  assert.equal(done2.messages.at(-1).stage, 'failed');
  assert.equal(submitCount, 1, 'submitted WAF must never resend on another account');

  // 4. Delete t1 via HTTP DELETE -> protocol delete succeeds and records completed in admin runs
  deleteMode = 'ok';
  const del1 = await env.http(`/api/muse-chat/threads/${t1.id}`, { actor: 'member', method: 'DELETE' });
  assert.equal(del1.status, 200);
  await delay(100);
  const runs1 = await env.http('/api/admin/muse-chat/runs?pageSize=24');
  const delRun1 = runs1.json.items.find(r => r.kind === 'thread_delete' && r.threadId === t1.id);
  assert.equal(delRun1?.status, 'completed');
  assert.equal(deletedSessions.length, 1);

  // 5. Delete t2 when protocol returns delete_not_verified -> records failed with clear Chinese reason
  deleteMode = 'unverified';
  const del2 = await env.http(`/api/muse-chat/threads/${t2.id}`, { actor: 'member', method: 'DELETE' });
  assert.equal(del2.status, 200);
  await delay(100);
  const runs2 = await env.http('/api/admin/muse-chat/runs?status=failed&pageSize=24');
  const delRun2 = runs2.json.items.find(r => r.kind === 'thread_delete' && r.threadId === t2.id);
  assert.equal(delRun2?.status, 'failed');
  assert.match(delRun2?.reason || '', /无法确认/);

  // 6. Re-importing a fresh session cookie on Acc-CVM clears protocolCvmBlocked
  const listBeforeReset = await env.http('/api/admin/muse-chat/accounts');
  const cvmAccNow = listBeforeReset.json.accounts.find(a => a.id === accCvmId);
  const updCvm = await env.http(`/api/admin/muse-chat/accounts/${accCvmId}`, {
    method: 'PATCH',
    body: { cookieText: 'hatch_sess=sess_cvm_fixed_new', expectedRevision: cvmAccNow.revision }
  });
  assert.equal(updCvm.status, 200);
  assert.equal(updCvm.json.account.protocolCvmBlocked, false);
});

test('协议模式桌面与窄屏同步后台会话和管理员健康状态', { skip: skipBrowser }, async t => {
  let release;
  const mock = await startProtocolMock(async (url, body, res) => {
    if (url === '/v1/sessions/create') {
      res.end(JSON.stringify({ type: 'complete', sessionId: randomUUID() }));
      return;
    }
    if (url === '/v1/turns/stream') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
      await new Promise(resolve => { release = resolve; res.once('close', resolve); });
      res.end(JSON.stringify({ type: 'complete', text: '后台生成完成', requestNodeId: body.requestNodeId, media: [] }) + '\n');
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => { release?.(); mock.close(); });
  const env = await setupProtocolApp(t, { protocolUrl: mock.url });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'single', label: 'review', cookieText: 'hatch_sess=review' });
  const user = env.users.member;
  const current = await chat.createThread(user);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    for (const [width, height] of [[1280, 850], [390, 850], [375, 812]]) {
      release = null;
      const bg = await chat.createThread(user);
      await chat.sendMessage(user, bg.id, { text: '后台任务' });
      await until(() => Boolean(release), 'stream missing');
      const status = await chat.status(user);
      assert.ok(status.activeThreads.some(item => item.id === bg.id));
      assert.equal((await chat.threadActivity(env.users.admin, [bg.id])).threads.length, 0);
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await page.send('Page.navigate', { url: env.base() + '/?size=' + width + '#muse-chat/' + current.id });
      const row = 'document.querySelector(\'[data-thread-id="' + bg.id + '"]\')';
      await until(() => page.js('!!' + row + '?.querySelector(".running")').catch(() => false), 'background badge missing');
      release();
      await until(() => page.js('!!' + row + ' && !' + row + '.querySelector(".running")'), 'background completion not refreshed');
      assert.ok(await page.js('document.documentElement.scrollWidth <= innerWidth'));
      assert.ok((await page.js('location.hash')).endsWith(current.id));
    }
  });
  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: env.base() + '/#muse-chat' });
    await until(() => page.js('!!document.querySelector("[data-mc-admin-accounts]")').catch(() => false), 'admin button missing');
    await page.js('document.querySelector("[data-mc-admin-accounts]").click()');
    await until(() => page.js('document.querySelector("[data-mc-pool-maintenance]")?.textContent.includes("协议服务 在线")'), 'protocol status missing');
    for (const [width, height] of [[1280, 850], [390, 850], [375, 812]]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      assert.ok(await page.js('!!document.querySelector("[data-acc-action=wake]")'));
      assert.ok(await page.js('document.documentElement.scrollWidth <= innerWidth'));
    }
  });
});

test('发送后切换仅清理原稿，切换失败继续轮询原对话，过期卡片移除操作', { skip: skipBrowser }, async t => {
  let release;
  const mock = await startProtocolMock(async (url, body, res) => {
    if (url === '/v1/sessions/create') return res.end(JSON.stringify({ type: 'complete', sessionId: randomUUID() }));
    if (url !== '/v1/turns/stream') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
    await new Promise(resolve => { release = resolve; res.once('close', resolve); });
    const networkApproval = { tool: 'network', target: 'GET https://example.invalid/test', sessionId: body.sessionId,
      requestNodeId: body.requestNodeId, expiresAt: Date.now() + 60000, snapshot: 'a'.repeat(64), call: 'b'.repeat(64) };
    res.end(JSON.stringify({ type: 'error', error: 'pending_network_review', networkApproval, submissionState: 'submitted' }) + '\n');
  });
  t.after(() => { release?.(); return mock.close(); });
  const env = await setupProtocolApp(t, { protocolUrl: mock.url });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'single', label: 'review', cookieText: 'hatch_sess=review' });
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    const wait = expr => until(() => page.js(expr).catch(() => false), expr);
    for (const [width, nextText] of [[1280, ''], [850, '发送原稿'], [390, '新内容']]) {
      release = null;
      const a = await chat.createThread(env.users.member);
      const b = await chat.createThread(env.users.member);
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: width < 500 });
      await page.send('Page.navigate', { url: env.base() + '/?width=' + width + '#muse-chat/' + a.id });
      await wait(`document.querySelector('[data-mc-select="${b.id}"]') && document.querySelector('[data-mc-send]')?.disabled === false`);
      await page.js(`{
        const original = window.fetch;
        window.fetch = async (url, options) => {
          if (window.failSwitch && String(url).endsWith('/${b.id}')) {
            window.failed = true;
            return Response.json({ error: '加载失败' }, { status: 503 });
          }
          const result = await original(url, options);
          if (String(url).endsWith('/${a.id}/messages')) {
            window.accepted = result.status;
            await new Promise(resolve => { window.resumeSend = resolve; });
          }
          return result;
        };
        window.edit = (text, name) => {
          const input = document.querySelector('[data-mc-input]');
          input.value = text;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          const dt = new DataTransfer();
          dt.items.add(new File(['example'], name, { type: 'text/plain' }));
          const field = document.querySelector('[data-mc-file-input]');
          field.files = dt.files;
          field.dispatchEvent(new Event('change', { bubbles: true }));
        };
        edit('发送原稿', 'original.txt');
        document.querySelector('[data-mc-send]').click();
      }`);
      await wait('window.accepted === 202');
      await until(() => !!release, 'missing stream');
      await page.js(`document.querySelector('[data-mc-select="${b.id}"]').click()`);
      await wait(`location.hash.endsWith('${b.id}')`);
      if (nextText) await page.js(`edit(${JSON.stringify(nextText)}, "new.txt")`);
      await page.js('resumeSend()');
      await wait('!document.querySelector("[data-mc-send]").disabled');
      assert.equal(await page.js('document.querySelector("[data-mc-input]").value'), nextText);
      const pending = await page.js('document.querySelector("[data-mc-pending]").textContent');
      assert.doesNotMatch(pending, /original\.txt/);
      if (nextText) assert.match(pending, /new\.txt/);
      await page.js(`document.querySelector('[data-mc-select="${a.id}"]').click()`);
      await wait('!!document.querySelector(".mc-progress")');
      await page.js(`window.failSwitch = true; document.querySelector('[data-mc-select="${b.id}"]').click()`);
      await wait('window.failed');
      release();
      await wait('!!document.querySelector("[data-mc-approval]")');
      assert.equal(await page.js('document.querySelectorAll("[data-mc-decision]").length'), 2);
      await page.js('Date.now = () => new Date().getTime() + 120000; document.dispatchEvent(new Event("visibilitychange"))');
      await wait('document.querySelector("[data-mc-network-review]")?.textContent.includes("已过期")');
      assert.equal(await page.js('document.querySelectorAll("[data-mc-decision]").length'), 0);
    }
  });
});

test('人工审批仅推送给会话所有人，桌面与窄屏确认一次后同步原轮次', { skip: skipBrowser }, async t => {
  let sent;
  let release;
  const actions = [];
  let network = false;
  let networkApproval;
  let inspections = 0;
  const mock = await startProtocolMock(async (url, body, res) => {
    if (url === '/v1/sessions/create') return res.end(JSON.stringify({ type: 'complete', sessionId: randomUUID() }));
    if (url === '/v1/turns/stream') {
      sent = body;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
      await new Promise(resolve => { release = resolve; res.once('close', resolve); });
      networkApproval = network ? { tool: 'network', target: 'POST https://example.invalid/api',
        sessionId: body.sessionId, requestNodeId: body.requestNodeId, expiresAt: Date.now() + 600000,
        snapshot: 'a'.repeat(64), call: 'b'.repeat(64) } : undefined;
      return res.end(JSON.stringify({ type: 'error', error: network ? 'pending_network_review' : 'pending_approval', networkApproval, submissionState: 'submitted' }) + '\n');
    }
    if (url.startsWith('/v1/approvals/')) {
      assert.equal(body.sessionId, sent.sessionId);
      assert.equal(body.requestNodeId, sent.requestNodeId);
      if (url === '/v1/approvals/inspect') {
        inspections++;
        return res.end(JSON.stringify({ tool: 'read_file', target: 'workspace/<img>' + 'a'.repeat(160),
          snapshot: 'a'.repeat(64), call: 'b'.repeat(64) }));
      }
      assert.equal(url, '/v1/approvals/decide');
      assert.equal(body.approvalSnapshot, 'a'.repeat(64));
      actions.push(body.approvalAction);
      networkApproval = undefined;
      return res.end(JSON.stringify({ decided: true }));
    }
    if (url === '/v1/turns/sync') {
      if (networkApproval) return res.end(JSON.stringify({ type: 'error', error: 'pending_network_review', networkApproval }));
      return res.end(JSON.stringify({ replies: [{ requestNodeId: sent.requestNodeId, text: '原轮次已核对', media: [] }] }));
    }
    res.writeHead(404).end();
  });
  t.after(() => { release?.(); return mock.close(); });
  const env = await setupProtocolApp(t, { protocolUrl: mock.url });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'single', label: 'review', cookieText: 'hatch_sess=review' });
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    for (const [width, action, isNetwork] of [[1280, 'allow_once'], [375, 'deny'], [1280, 'deny', true], [375, 'allow_once', true]]) {
      network = Boolean(isNetwork);
      release = null;
      const thread = await chat.createThread(env.users.member);
      await chat.sendMessage(env.users.member, thread.id, { text: '工具权限测试' });
      await until(() => Boolean(release), 'stream missing');
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: width < 500 });
      await page.send('Page.navigate', { url: env.base() + '/?size=' + width + '#muse-chat/' + thread.id });
      await until(() => page.js('!!document.querySelector(".mc-progress")').catch(() => false), 'missing in-flight turn');
      await page.js('window.alerts=[]; window.Notification=class {static permission="granted"; constructor(title,opts){alerts.push([title,opts.body])}}; Object.defineProperty(document,"hidden",{value:true, configurable:true});');
      await page.js('if(document.querySelector("[data-mc-notify-toggle]").getAttribute("aria-pressed")==="false")document.querySelector("[data-mc-notify-toggle]").click()');
      release();
      const done = await env.waitThread(thread.id);
      assert.equal(done.pendingApproval, true, done.messages.at(-1).error);
      const card = done.messages.at(-1).approval;
      if (network) {
        assert.deepEqual(Object.keys(card).sort(), ['expiresAt', 'id', 'target', 'tool']);
        assert.equal(card.target, 'POST https://example.invalid/api');
      } else {
        assert.deepEqual(Object.keys(card).sort(), ['id', 'target', 'tool']);
      }
      assert.doesNotMatch(JSON.stringify(done), /"snapshot"|b{64}|approval_id/);
      await until(() => page.js('!!document.querySelector("[data-mc-approval]")'), 'approval push missing');
      assert.equal(await page.js('alerts[0]?.[0]'), 'Muse 工具请求待审批');
      if (network) {
        assert.ok(await page.js('document.querySelector("[data-mc-approval]").textContent.includes("拒绝本任务") && document.querySelector("[data-mc-approval]").textContent.includes("有效至")'));
        assert.ok(await page.js('!JSON.stringify(alerts).includes("example.invalid")'));
      }
      assert.ok(await page.js('document.title.includes("待审批") && !document.querySelector("[data-mc-approval] img")'));
      assert.ok(await page.js('document.documentElement.scrollWidth <= innerWidth && document.querySelector("[data-mc-approval]").getBoundingClientRect().right <= innerWidth'));
      await page.js('Object.defineProperty(document,"hidden",{value:false}); document.dispatchEvent(new Event("visibilitychange"))');
      assert.ok(await page.js('!document.title.includes("待审批")'));
      const path = '/api/muse-chat/threads/' + thread.id + '/approval';
      if (network) {
        const sync = await env.http('/api/muse-chat/threads/' + thread.id + '/sync', { actor: 'member', method: 'POST', body: {} });
        assert.deepEqual(sync.json.thread.messages.at(-1).approval, card);
      }
      const body = { id: card.id, action };
      assert.equal((await env.http(path, { method: 'POST', body })).status, 404);
      assert.equal((await env.http(path, { actor: 'member', method: 'POST', body: { ...body, action: 'always' } })).status, 400);
      await page.js('const b=document.querySelector("[data-mc-decision=' + action + ']"); b.click(); b.click()');
      await until(() => page.js('document.body.textContent.includes("原轮次已核对") && !document.querySelector("[data-mc-approval]")'), 'decision did not sync');
      assert.equal((await env.http(path, { actor: 'member', method: 'POST', body })).status, 409);
    }
  });
  assert.equal(inspections, 2);
  assert.deepEqual(actions, ['allow_once', 'deny', 'deny', 'allow_once']);
});

test('人工审批跨重启保留，决定回执丢失后禁止重放，官网审核与查询失败分开提示', async t => {
  let decisions = 0;
  let cause = 'pending_approval';
  let node;
  const mock = await startProtocolMock(async (url, body, res) => {
    const finish = payload => res.end(JSON.stringify(payload) + '\n');
    if (url === '/v1/sessions/create') return finish({ type: 'complete', sessionId: randomUUID() });
    if (url === '/v1/turns/stream') {
      node = body.requestNodeId;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      return finish({ type: 'error', error: cause, submissionState: 'submitted' });
    }
    if (url === '/v1/turns/sync') {
      if (!cause) return finish({ replies: [{ requestNodeId: node, text: '补回结果', media: [] }] });
      return finish({ type: 'error', error: cause });
    }
    if (url === '/v1/approvals/inspect') {
      if (cause === 'pending_review') return finish({ type: 'error', error: cause });
      return finish({ tool: 'search_web', target: '示例查询', snapshot: 'a'.repeat(64), call: 'b'.repeat(64) });
    }
    if (url === '/v1/approvals/decide') {
      decisions++;
      res.destroy();
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => mock.close());
  let env = await setupProtocolApp(t, { protocolUrl: mock.url });
  await env.app.museChat.saveConfig({ enabled: true });
  await env.app.museChat.accounts.importAccounts({ mode: 'single', label: 'review', cookieText: 'hatch_sess=review' });
  const thread = await env.app.museChat.createThread(env.users.member);
  const base = '/api/muse-chat/threads/' + thread.id;
  const post = (suffix, body) => env.http(base + suffix, { actor: 'member', method: 'POST', body });
  const restart = async () => {
    await new Promise(done => env.app.server.close(done));
    await env.app.closeMuse();
    env = await setupProtocolApp(t, { protocolUrl: mock.url, existingRoot: env.root });
  };
  await post('/messages', { text: '确认授权' });
  const { id } = (await env.waitThread(thread.id)).messages.at(-1).approval;
  const input = { id, action: 'allow_once' };
  await restart();
  assert.equal((await env.waitThread(thread.id)).messages.at(-1).approval.id, id);
  const foreign = await env.http(base + '/approval', {
    actor: 'member', method: 'POST', body: input, headers: { Origin: 'https://other.invalid' }
  });
  assert.equal(foreign.status, 403);
  assert.equal(decisions, 0);
  assert.equal((await post('/approval', input)).status, 502);
  await restart();
  assert.equal((await post('/approval', input)).status, 409);
  assert.equal((await post('/sync')).json.pendingApproval, false);
  assert.equal(decisions, 1);
  for (const [code, message] of [['pending_review', /官网/], ['approval_query_failed', /暂时无法查询/], ['approval_unrecognized', /无法核实/]]) {
    cause = code;
    const result = (await post('/sync')).json;
    assert.equal(result.pendingApproval, false);
    assert.equal(result.thread.upstreamReview, code === 'pending_review');
    assert.equal(result.thread.messages.at(-1).approval, undefined);
    assert.match(result.approvalNotice, message);
  }
  cause = null;
  const done = (await post('/sync')).json;
  assert.equal(done.thread.pendingVerification, false);
  assert.equal(done.thread.messages.at(-1).text, '补回结果');
  assert.equal(decisions, 1);
});

test('联网审批只通知原会话并跳转官网，超时后同步原轮次，不产生授权决定', { skip: skipBrowser }, async t => {
  let submitted, release, pending;
  let decisions = 0;
  const mock = await startProtocolMock(async (url, body, res) => {
    const finish = value => res.end(JSON.stringify(value) + '\n');
    if (url === '/v1/sessions/create') return finish({ type: 'complete', sessionId: randomUUID() });
    if (url === '/v1/turns/stream') {
      submitted = body;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
      await new Promise(resolve => { release = resolve; res.once('close', resolve); });
      return finish({ type: 'error', error: 'pending_network_review', submissionState: 'submitted' });
    }
    if (url === '/v1/turns/sync') {
      assert.equal(body.sessionId, submitted.sessionId);
      if (pending) return finish({ type: 'error', error: 'pending_network_review' });
      return finish({ replies: [{ requestNodeId: submitted.requestNodeId, text: '联网请求已超时', media: [] }] });
    }
    if (url === '/v1/approvals/inspect') return finish({ type: 'error', error: 'pending_network_review' });
    if (url.startsWith('/v1/approvals/')) decisions++;
    res.writeHead(404).end();
  });
  t.after(() => { release?.(); return mock.close(); });
  const env = await setupProtocolApp(t, { protocolUrl: mock.url });
  const chat = env.app.museChat;
  await chat.accounts.importAccounts({ mode: 'single', label: 'network', cookieText: 'hatch_sess=network' });
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    for (const width of [1280, 375]) {
      await chat.saveConfig({ enabled: true, autoApproveSafeTools: width === 375 });
      release = null;
      pending = true;
      const thread = await chat.createThread(env.users.member);
      await chat.sendMessage(env.users.member, thread.id, { text: '联网请求测试' });
      await until(() => Boolean(release), 'missing stream');
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: width < 500 });
      await page.send('Page.navigate', { url: env.base() + '/?size=' + width + '#muse-chat/' + thread.id });
      await until(() => page.js('!!document.querySelector(".mc-progress")').catch(() => false), 'missing turn');
      await page.js('window.alerts=[]; window.Notification=class {static permission="granted"; constructor(title,opts){alerts.push([title,opts.body])}}; Object.defineProperty(document,"hidden",{value:true, configurable:true});');
      await page.js('if(document.querySelector("[data-mc-notify-toggle]").getAttribute("aria-pressed")==="false")document.querySelector("[data-mc-notify-toggle]").click()');
      release();
      const done = await env.waitThread(thread.id);
      assert.equal(done.upstreamReview, true, done.messages.at(-1).error);
      assert.equal(done.pendingApproval, false);
      assert.equal((await chat.threadActivity(env.users.admin, [thread.id])).threads.length, 0);
      await until(() => page.js('!!document.querySelector("[data-mc-network-review] a")'), 'network review missing');
      assert.equal(await page.js('alerts[0]?.[0]'), 'Muse 官网有审核任务');
      assert.equal(await page.js('document.querySelector("[data-mc-network-review] a").href'), 'https://muse.ai/thread/' + submitted.sessionId);
      assert.ok(await page.js('!document.querySelector("[data-mc-decision]") && document.documentElement.scrollWidth <= innerWidth'));
      const check = await env.http('/api/muse-chat/threads/' + thread.id + '/sync', { actor: 'member', method: 'POST', body: {} });
      assert.equal(check.json.thread.upstreamReview, true);
      assert.match(check.json.approvalNotice, /联网授权/);
      pending = false;
      await page.js('document.querySelector("[data-mc-network-review] button").click()');
      await until(() => page.js('document.body.textContent.includes("联网请求已超时") && !document.querySelector("[data-mc-network-review]")'), 'review still visible');
    }
  });
  assert.equal(decisions, 0);
});

test('单轮联网手动审批达10次上限后展示官网核对卡片，桌面与窄屏无溢出且处理后可同步完成', { skip: skipBrowser }, async t => {
  const hex = n => n.toString(16).padStart(64, '0');
  let submitted;
  let step = 1;
  let resolved = false;
  let decisions = 0;
  const makeNetworkApproval = (sessionId, requestNodeId, n) => ({
    tool: 'network',
    target: `POST https://mcp.example.invalid/rpc/${n}`,
    sessionId,
    requestNodeId,
    expiresAt: Date.now() + 600_000,
    snapshot: hex(n * 2 - 1),
    call: hex(n * 2)
  });
  const mock = await startProtocolMock(async (url, body, res) => {
    const finish = value => res.end(JSON.stringify(value) + '\n');
    if (url === '/v1/sessions/create') return finish({ type: 'complete', sessionId: randomUUID() });
    if (url === '/v1/turns/stream') {
      submitted = body;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      return finish({
        type: 'error',
        error: 'pending_network_review',
        networkApproval: makeNetworkApproval(body.sessionId, body.requestNodeId, step),
        submissionState: 'submitted'
      });
    }
    if (url === '/v1/approvals/decide') {
      decisions++;
      assert.equal(body.approvalSnapshot, hex(step * 2 - 1));
      step++;
      return finish({ decided: true });
    }
    if (url === '/v1/turns/sync') {
      if (resolved) {
        return finish({ replies: [{ requestNodeId: submitted.requestNodeId, text: '超限后官网核对完成', media: [] }] });
      }
      return finish({
        type: 'error',
        error: 'pending_network_review',
        networkApproval: makeNetworkApproval(submitted.sessionId, submitted.requestNodeId, step)
      });
    }
    res.writeHead(404).end();
  });
  t.after(() => mock.close());
  const env = await setupProtocolApp(t, { protocolUrl: mock.url });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'single', label: 'netcap', cookieText: 'hatch_sess=netcap' });
  const thread = await chat.createThread(env.users.member);
  const base = '/api/muse-chat/threads/' + thread.id;
  await env.http(base + '/messages', { actor: 'member', method: 'POST', body: { text: '远程 MCP 接入测试' } });
  let current = await env.waitThread(thread.id);
  for (let i = 1; i <= 10; i++) {
    const card = current.messages.at(-1).approval;
    assert.ok(card, `missing approval card #${i}`);
    const decideRes = await env.http(base + '/approval', {
      actor: 'member', method: 'POST', body: { id: card.id, action: 'allow_once' }
    });
    assert.equal(decideRes.status, 200);
    const syncRes = await env.http(base + '/sync', { actor: 'member', method: 'POST', body: {} });
    assert.equal(syncRes.status, 200);
    current = syncRes.json.thread;
    if (i === 10) {
      assert.equal(syncRes.json.pendingApproval, false);
      assert.equal(current.upstreamReview, true);
      assert.equal(current.messages.at(-1).networkReview?.limitReached, true);
      assert.match(syncRes.json.approvalNotice, /已达上限/);
    }
  }
  assert.equal(decisions, 10);

  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    for (const width of [1280, 375]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: width < 500 });
      await page.send('Page.navigate', { url: env.base() + '/?cap=' + width + '#muse-chat/' + thread.id });
      await until(() => page.js('!!document.querySelector("[data-mc-network-review] a")'), 'limit network review card missing');
      assert.ok(await page.js('document.querySelector("[data-mc-network-review]").textContent.includes("本轮手动审批已达上限")'));
      assert.equal(await page.js('document.querySelector("[data-mc-network-review] a").href'), 'https://muse.ai/thread/' + submitted.sessionId);
      assert.ok(await page.js('!document.querySelector("[data-mc-decision]") && document.documentElement.scrollWidth <= innerWidth'));
    }
    resolved = true;
    await page.js('document.querySelector("[data-mc-network-review] button").click()');
    await until(() => page.js('document.body.textContent.includes("超限后官网核对完成") && !document.querySelector("[data-mc-network-review]")'), 'sync after upstream approval failed');
  });
});
