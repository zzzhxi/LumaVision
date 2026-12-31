import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { createMuseChat } from '../muse-chat.mjs';
import { createMuseProtocolEngine, readCookieWal } from '../muse-protocol-driver.mjs';
import {
  MuseCvmUnsupportedError,
  MuseGatewayError,
  MuseProtocolUnavailableError,
  MuseQuotaExhaustedError,
  MuseRateLimitError,
  readImageDimensions,
  readVideoDimensions,
  validateAttachment,
  validateDeliveredMedia
} from '../muse-media-utils.mjs';
import { QUOTA_EXHAUSTED_RE } from './lib/local-chat-fixture.mjs';
import { MuseAuthError } from '../muse-accounts.mjs';
import { MuseProxyError } from '../muse-proxy.mjs';

const TEST_TOKEN = 'protocol-test-token-0123456789abcdef0123456789';
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

function buildMp4WithDuration(seconds) {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x14,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d
  ]);
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd[8] = 0; // version 0
  mvhd.writeUInt32BE(1000, 20); // timescale
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 24); // duration
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);
  return Buffer.concat([ftyp, moov]);
}

async function waitForThreadIdle(chat, user, threadId, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { thread } = await chat.getThread(user, threadId);
    if (thread.status !== 'running') return thread;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for thread to become idle');
}

function makeFakeUser(id = `user-${randomUUID()}`, role = 'creator') {
  return { id, nickname: '测试用户', role };
}

async function startMockProtocolServer(handler) {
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
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

test('createMuseProtocolEngine rejects non-loopback URLs and weak tokens', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => createMuseProtocolEngine(root, { baseUrl: 'http://192.168.1.5:18421', token: TEST_TOKEN }));
  assert.throws(() => createMuseProtocolEngine(root, { baseUrl: 'https://127.0.0.1:18421', token: TEST_TOKEN }));
  assert.throws(() => createMuseProtocolEngine(root, { baseUrl: 'http://127.0.0.1:18421', token: 'short' }));
});

test('V3-01 & V3-02: two-step session persistence before send, orthogonal submissionState blocks resend, and restart recovery reconciles via sync', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-v301-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = makeFakeUser();
  let currentNow = Date.parse('2026-12-25T04:00:00Z');
  const now = () => currentNow;

  let createCalls = 0;
  let runTurnCalls = 0;
  let persistedBeforeRunTurn = null;
  let mode = 'submitted_cvm_error';
  let lastSessionId = null;
  let lastRequestNodeId = null;

  const driver = {
    driverKind: 'protocol',
    async createSession() {
      createCalls++;
      lastSessionId = `proto-sess-${createCalls}`;
      return {
        sessionId: lastSessionId,
        threadUrlHint: `https://muse.ai/thread/${lastSessionId}`,
        rotatedOps: null,
        expectedCookieRev: 0
      };
    },
    async runTurn({ sessionId, requestNodeId }) {
      runTurnCalls++;
      lastRequestNodeId = requestNodeId;
      // Verify V3-01: sessionId and musePendingTurns MUST already be persisted on disk before runTurn executes.
      const files = await readFile(join(root, 'muse-chat', 'threads', user.id, `${activeThreadId}.json`), 'utf8');
      persistedBeforeRunTurn = JSON.parse(files);

      if (mode === 'submitted_cvm_error') {
        const err = new MuseCvmUnsupportedError('CVM after submit');
        err.submissionState = 'submitted';
        err.promptSent = true;
        throw err;
      }
      if (mode === 'unknown_waf_error') {
        const err = new MuseProxyError('proxy_waf_blocked', 'WAF after write', { proxyId: null });
        err.submissionState = 'submission_unknown';
        err.promptSent = true;
        throw err;
      }
      if (mode === 'not_submitted_cvm_then_ok') {
        if (runTurnCalls === 1) {
          const err = new MuseCvmUnsupportedError('CVM before submit');
          err.submissionState = 'not_submitted';
          err.promptSent = false;
          throw err;
        }
        return {
          driver: 'protocol',
          sessionId,
          requestNodeId,
          text: '切换账号后成功完成',
          media: [],
          missing: 0,
          missingVideo: 0
        };
      }
      throw new Error('unexpected mode');
    },
    async syncThread({ sessionId, pendingRequests }) {
      assert.equal(sessionId, lastSessionId);
      assert.ok(pendingRequests.some(p => p.requestNodeId === lastRequestNodeId));
      return {
        driver: 'protocol',
        replies: [{
          requestNodeId: lastRequestNodeId,
          text: '重启后补拉成功',
          media: [],
          missing: 0,
          missingVideo: 0
        }]
      };
    },
    async close() {}
  };

  const chat = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver,
    now
  });
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({
    mode: 'single',
    label: 'Acc-1',
    cookieText: 'hatch_sess=sess_one_value'
  });
  await chat.accounts.importAccounts({
    mode: 'single',
    label: 'Acc-2',
    cookieText: 'hatch_sess=sess_two_value'
  });

  // Case 1: Submitted CVM error MUST NOT retry or switch account (V3-02), and sessionId must be on disk before runTurn (V3-01).
  const created1 = await chat.createThread(user, { title: '两步落盘测试' });
  let activeThreadId = created1.id;
  await chat.sendMessage(user, created1.id, { text: '你好' });
  const after1 = await waitForThreadIdle(chat, user, created1.id);

  assert.equal(persistedBeforeRunTurn.museProtocolSessionId, 'proto-sess-1');
  assert.equal(persistedBeforeRunTurn.musePendingTurns.length, 1);
  assert.equal(persistedBeforeRunTurn.musePendingTurns[0].submissionState, 'submitting');
  assert.equal(createCalls, 1);
  assert.equal(runTurnCalls, 1, 'submitted error must never retry with another account');
  assert.equal(after1.canSync, true);
  assert.equal(after1.pendingVerification, true);
  assert.equal(after1.museProtocolSessionId, undefined, 'private protocol session ID must not leak to creator view');

  // Verify Acc-1 was marked protocolCvmBlocked, and bound thread refuses to switch accounts.
  const listAfterCvm = await chat.accounts.list();
  const cvmBlockedAcc = listAfterCvm.accounts.find(a => a.protocolCvmBlocked);
  assert.ok(cvmBlockedAcc, 'account hitting CVM should be marked protocolCvmBlocked');

  // Simulate process restart while thread still has pending protocol turn (and even if status was running).
  const rawPath = join(root, 'muse-chat', 'threads', user.id, `${created1.id}.json`);
  const diskBeforeRestart = JSON.parse(await readFile(rawPath, 'utf8'));
  diskBeforeRestart.status = 'running';
  diskBeforeRestart.activeTurnId = diskBeforeRestart.messages.at(-1).turnId;
  diskBeforeRestart.messages.at(-1).stage = 'streaming';
  await writeFile(rawPath, JSON.stringify(diskBeforeRestart, null, 2));

  // Clear CVM block on Acc-1 via admin re-import/update or testAccount so sync can use bound account.
  await chat.accounts.recordOutcome(cvmBlockedAcc.id, { ok: true, clearProtocolCvmBlocked: true });
  await chat.close();

  const restartedChat = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver,
    now
  });
  await restartedChat.ready;
  const rawAfterRestart = JSON.parse(await readFile(rawPath, 'utf8'));
  assert.equal(rawAfterRestart.status, 'idle');
  assert.equal(rawAfterRestart.musePendingTurns.length, 1, 'restart must retain protocol pending turn for sync');
  assert.equal(rawAfterRestart.messages.at(-1).pendingVerification, true);

  const synced = await restartedChat.syncThread(user, created1.id);
  assert.equal(synced.synced, true);
  assert.equal(synced.added, 1);
  assert.equal(synced.thread.messages.at(-1).text, '重启后补拉成功');
  assert.equal(synced.thread.messages.at(-1).stage, 'completed');
  assert.equal(synced.thread.pendingVerification, false);

  // Case 2: New conversation hitting not_submitted CVM error SHOULD mark CVM and switch to Acc-2.
  createCalls = 0;
  runTurnCalls = 0;
  mode = 'not_submitted_cvm_then_ok';
  const created2 = await restartedChat.createThread(user, { title: '未提交CVM换号' });
  activeThreadId = created2.id;
  await restartedChat.sendMessage(user, created2.id, { text: '试探' });
  const after2 = await waitForThreadIdle(restartedChat, user, created2.id);
  assert.equal(runTurnCalls, 2);
  assert.equal(after2.messages.at(-1).stage, 'completed');
  assert.equal(after2.messages.at(-1).text, '切换账号后成功完成');

  // Case 3: Bound thread whose account is later marked CVM MUST NOT switch account and becomes account_unavailable.
  const boundAccountId = JSON.parse(await readFile(join(root, 'muse-chat', 'threads', user.id, `${created2.id}.json`), 'utf8')).accountId;
  await restartedChat.accounts.markProtocolCvmBlocked(boundAccountId, { note: 'CVM required' });
  await assert.rejects(
    () => restartedChat.sendMessage(user, created2.id, { text: '续聊' }),
    err => err.code === 'account_unavailable'
  );
  await restartedChat.close();
});

test('V3-04 & P0-03: late video for turn A settles under independent settlementId on turn A acceptedDate without 409, preserves turn B order, and unmatched keeps pendingVerification', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-v304-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = makeFakeUser();

  // Start on 2026-12-24 (Asia/Shanghai)
  let currentNow = Date.parse('2026-12-24T06:00:00Z');
  const now = () => currentNow;

  const mediaTmpDir = join(root, 'mock-media');
  await mkdir(mediaTmpDir, { recursive: true });
  const imgBytes = PNG_1X1;
  const imgSha = createHash('sha256').update(imgBytes).digest('hex');
  const vidBytes = buildMp4WithDuration(15); // 15s -> 2 video quota units
  const vidSha = createHash('sha256').update(vidBytes).digest('hex');

  let turnCount = 0;
  let nodeA = null;
  let nodeB = null;
  let syncPhase = 'unmatched';

  const driver = {
    driverKind: 'protocol',
    async createSession() {
      return { sessionId: 'sess-ab', threadUrlHint: 'https://muse.ai/thread/sess-ab' };
    },
    async runTurn({ requestNodeId }) {
      turnCount++;
      if (turnCount === 1) {
        nodeA = requestNodeId;
        const p = join(mediaTmpDir, 'a-img.png');
        await writeFile(p, imgBytes);
        return {
          driver: 'protocol',
          sessionId: 'sess-ab',
          requestNodeId,
          text: 'A轮先出图',
          media: [{ tempPath: p, type: 'image', mime: 'image/png', name: 'a.png', sha256: imgSha }],
          missing: 0,
          missingVideo: 0
        };
      }
      nodeB = requestNodeId;
      return {
        driver: 'protocol',
        sessionId: 'sess-ab',
        requestNodeId,
        text: 'B轮纯文本回答',
        media: [],
        missing: 0,
        missingVideo: 0
      };
    },
    async syncThread() {
      if (syncPhase === 'unmatched') {
        const err = new Error('unmatched');
        err.code = 'unmatched';
        err.pendingVerification = true;
        throw err;
      }
      const pImg = join(mediaTmpDir, `sync-img-${randomUUID()}.png`);
      const pVid = join(mediaTmpDir, `sync-vid-${randomUUID()}.mp4`);
      await writeFile(pImg, imgBytes);
      await writeFile(pVid, vidBytes);
      return {
        driver: 'protocol',
        replies: [{
          requestNodeId: nodeA,
          text: 'A轮先出图\n\n迟到视频已生成',
          media: [
            { tempPath: pImg, type: 'image', mime: 'image/png', name: 'a.png', sha256: imgSha },
            { tempPath: pVid, type: 'video', mime: 'video/mp4', name: 'late.mp4', sha256: vidSha }
          ],
          missing: 0,
          missingVideo: 0
        }]
      };
    },
    async close() {}
  };

  const chat = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver,
    now
  });
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'single', label: 'Acc-AB', cookieText: 'hatch_sess=sess_ab' });

  const thread = await chat.createThread(user, { title: '跨轮迟到测试' });

  // Turn A on 2026-12-24 delivers 1 image and settles original turnId.
  await chat.sendMessage(user, thread.id, { text: '生成图和视频' });
  await waitForThreadIdle(chat, user, thread.id);

  const qDay1 = await chat.quota.status(user.id);
  assert.equal(qDay1.date, '2026-12-24');
  assert.equal(qDay1.image.used, 1);
  assert.equal(qDay1.video.used, 0);

  // Advance clock to 2026-12-25 (next Beijing day) and run Turn B.
  currentNow = Date.parse('2026-12-25T06:00:00Z');
  await chat.sendMessage(user, thread.id, { text: '继续聊点别的' });
  await waitForThreadIdle(chat, user, thread.id);

  // Sync returns unmatched -> pendingVerification: true, no corruption.
  const unmatchedRes = await chat.syncThread(user, thread.id);
  assert.equal(unmatchedRes.synced, false);
  assert.equal(unmatchedRes.pendingVerification, true);
  assert.equal(unmatchedRes.added, 0);

  // Sync now delivers late 15s video for Turn A (plus repeated Turn A image which must be deduped).
  syncPhase = 'deliver_late';
  const lateRes = await chat.syncThread(user, thread.id);
  assert.equal(lateRes.synced, true);
  assert.equal(lateRes.added, 1);
  assert.equal(lateRes.mediaCount, 1, 'already delivered image must be deduped, leaving only late video');

  const msgs = lateRes.thread.messages;
  assert.equal(msgs.length, 4, 'message count and turn B order must stay intact');
  assert.equal(msgs[1].role, 'assistant');
  assert.equal(msgs[1].attachments.length, 2);
  assert.equal(msgs[1].attachments[1].type, 'video');
  assert.equal(msgs[3].text, 'B轮纯文本回答');
  assert.equal(msgs[3].attachments.length, 0);

  // Quota check: 2026-12-25 video usage stays 0 because late video settled on Turn A's original acceptedDate (2026-12-24)
  // using an independent msync- settlementId (no 409 on Turn A's original turnId).
  const qDay2 = await chat.quota.status(user.id);
  assert.equal(qDay2.date, '2026-12-25');
  assert.equal(qDay2.video.used, 0);
  const lateRecord = qDay2.records.find(r => r.turnId.startsWith('msync-') && r.videos === 2);
  assert.ok(lateRecord, 'late batch should settle with independent msync- settlementId');
  assert.equal(lateRecord.acceptedDate, '2026-12-24');

  // Repeated sync is strictly idempotent: no extra attachments, no double billing.
  const repeatRes = await chat.syncThread(user, thread.id);
  assert.equal(repeatRes.added, 0);
  assert.equal(repeatRes.mediaCount, 0);
  const qAfterRepeat = await chat.quota.status(user.id);
  assert.equal(qAfterRepeat.records.filter(r => r.videos === 2).length, 1);

  await chat.close();
});

test('V3-05 & P1-02: real HTTP protocol driver replays cookies.ndjson WAL on stream drop, orphan recovery, and rejects stale expectedCookieRev', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-wal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = makeFakeUser();
  const ipcRoot = join(root, 'muse-ipc');

  const mockServer = await startMockProtocolServer(async (url, body, res) => {
    const turnDir = join(ipcRoot, body.turnId);
    if (url === '/v1/sessions/create') {
      const walLine = JSON.stringify({
        type: 'cookies',
        seq: 1,
        requestUrl: 'https://muse.ai/api/session',
        setCookies: ['hatch_sess=sess_rot_1; Path=/; Secure; HttpOnly'],
        expectedCookieRev: body.expectedCookieRev,
        ts: Math.floor(Date.now() / 1000)
      });
      await writeFile(join(turnDir, 'cookies.ndjson'), `${walLine}\n`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        sessionId: 'sess-wal-1',
        threadUrlHint: 'https://muse.ai/thread/sess-wal-1',
        submissionState: 'not_submitted'
      }));
      return;
    }
    if (url === '/v1/turns/stream') {
      // Write two WAL entries, stream only seq=1, then abruptly drop connection so driver must replay seq=2 from WAL.
      const line1 = JSON.stringify({
        type: 'cookies',
        seq: 1,
        requestUrl: 'https://muse.ai/api/auth/check',
        setCookies: ['hatch_sess=sess_rot_2; Path=/; Secure; HttpOnly'],
        expectedCookieRev: body.expectedCookieRev,
        ts: Math.floor(Date.now() / 1000)
      });
      const line2 = JSON.stringify({
        type: 'cookies',
        seq: 2,
        requestUrl: 'https://muse.ai/api/hatch/vm/wake',
        setCookies: ['hatch_vml=vml_from_wal; Path=/api/hatch; Secure'],
        expectedCookieRev: body.expectedCookieRev,
        ts: Math.floor(Date.now() / 1000)
      });
      await writeFile(join(turnDir, 'cookies.ndjson'), `${line1}\n${line2}\n`);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${line1}\n`);
      res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
      res.end(); // Abrupt end without complete/error event
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => mockServer.close());

  const driver = createMuseProtocolEngine(root, { baseUrl: mockServer.baseUrl, token: TEST_TOKEN, ipcRoot });
  const chat = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver
  });
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  const imported = await chat.accounts.importAccounts({
    mode: 'single',
    label: 'WAL-Acc',
    cookieText: 'hatch_sess=sess_initial'
  });
  const aid = imported.accounts[0].id;

  const thread = await chat.createThread(user, { title: 'WAL断流测试' });
  await chat.sendMessage(user, thread.id, { text: '测试断流WAL' });
  await waitForThreadIdle(chat, user, thread.id);

  // Both seq=1 (streamed) and seq=2 (only in WAL before stream drop) must be persisted.
  const rawAcc = await chat.accounts.getInternal(aid);
  assert.equal(rawAcc.cookies.hatch_sess, 'sess_rot_2');
  assert.ok(rawAcc.cookie_entries.some(e => e.name === 'hatch_vml' && e.value === 'vml_from_wal' && e.path === '/api/hatch'));
  await chat.close();

  // Orphan directory recovery on startup: valid rev applies, stale expectedCookieRev is rejected.
  const orphan1 = `mturn-${randomUUID()}`;
  const orphan1Dir = join(ipcRoot, orphan1);
  await mkdir(join(orphan1Dir, 'input'), { recursive: true });
  await mkdir(join(orphan1Dir, 'output'), { recursive: true });
  await writeFile(join(orphan1Dir, 'meta.json'), JSON.stringify({ turnId: orphan1, accountId: aid, expectedCookieRev: rawAcc.cookie_rev }));
  await writeFile(join(orphan1Dir, 'cookies.ndjson'), JSON.stringify({
    type: 'cookies',
    seq: 1,
    requestUrl: 'https://muse.ai/api/session',
    setCookies: ['hatch_sess=sess_orphan_recovered; Path=/; Secure'],
    expectedCookieRev: rawAcc.cookie_rev
  }) + '\n');

  const chat2 = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver: createMuseProtocolEngine(root, { baseUrl: mockServer.baseUrl, token: TEST_TOKEN, ipcRoot })
  });
  await chat2.ready;
  const afterOrphan = await chat2.accounts.getInternal(aid);
  assert.equal(afterOrphan.cookies.hatch_sess, 'sess_orphan_recovered');

  // Admin updates cookies (advances cookie_rev) -> stale orphan WAL with old expectedCookieRev MUST NOT overwrite!
  const beforeUpdate = await chat2.accounts.getPublic(aid);
  await chat2.accounts.updateAccount(aid, {
    cookieText: 'hatch_sess=sess_admin_fresh',
    expectedRevision: beforeUpdate.revision
  });
  await chat2.close();

  const staleOrphan = `mturn-${randomUUID()}`;
  const staleDir = join(ipcRoot, staleOrphan);
  await mkdir(join(staleDir, 'input'), { recursive: true });
  await mkdir(join(staleDir, 'output'), { recursive: true });
  await writeFile(join(staleDir, 'meta.json'), JSON.stringify({ turnId: staleOrphan, accountId: aid, expectedCookieRev: 0 }));
  await writeFile(join(staleDir, 'cookies.ndjson'), JSON.stringify({
    type: 'cookies',
    seq: 1,
    requestUrl: 'https://muse.ai/api/session',
    setCookies: ['hatch_sess=sess_stale_should_not_win; Path=/; Secure'],
    expectedCookieRev: 0
  }) + '\n');

  const chat3 = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver: createMuseProtocolEngine(root, { baseUrl: mockServer.baseUrl, token: TEST_TOKEN, ipcRoot })
  });
  await chat3.ready;
  const afterStale = await chat3.accounts.getInternal(aid);
  assert.equal(afterStale.cookies.hatch_sess, 'sess_admin_fresh', 'stale expectedCookieRev WAL must never overwrite newer admin cookies');
  await chat3.close();
});

test('V3-03 & P1-03: protocol deleteThread verification/failure, upload/quota/egress over HTTP IPC, and delivered vs reference media ceilings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-del-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = makeFakeUser();
  const ipcRoot = join(root, 'muse-ipc');

  let deleteMode = 'ok';
  let uploadedFileSeen = null;
  const mockServer = await startMockProtocolServer(async (url, body, res) => {
    const turnDir = body.turnId ? join(ipcRoot, body.turnId) : null;
    if (url === '/v1/sessions/create') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        sessionId: 'sess-del-1',
        threadUrlHint: 'https://muse.ai/thread/sess-del-1',
        submissionState: 'not_submitted'
      }));
      return;
    }
    if (url === '/v1/turns/stream') {
      if (body.attachments?.length) {
        uploadedFileSeen = await readFile(join(turnDir, 'input', body.attachments[0].file));
      }
      const mediaFile = `media-${'a'.repeat(32)}`;
      const vid = buildMp4WithDuration(180); // 180s video (>120s ref limit, within 3600s delivery ceiling)
      await writeFile(join(turnDir, 'output', mediaFile), vid);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(JSON.stringify({
        type: 'complete',
        requestNodeId: body.requestNodeId,
        text: '协议生成180秒视频完成',
        media: [{ file: mediaFile, kind: 'video', bytes: vid.length, sha256: createHash('sha256').update(vid).digest('hex') }],
        submissionState: 'submitted'
      }) + '\n');
      return;
    }
    if (url === '/v1/sessions/delete') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (deleteMode === 'ok') {
        res.end(JSON.stringify({ type: 'complete', deleted: true, verified: true, sessionId: body.sessionId, submissionState: 'not_submitted' }));
      } else {
        res.end(JSON.stringify({ type: 'error', error: 'delete_not_verified', submissionState: 'not_submitted', pendingVerification: false }));
      }
      return;
    }
    if (url === '/v1/accounts/test') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', ok: true, submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/accounts/quota') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        remaining: 72,
        actionId: '0123456789abcdef0123456789abcdef',
        quota: { planLabel: '免费版', planValue: '已使用 28%', planUsedPercent: 28 },
        submissionState: 'not_submitted'
      }));
      return;
    }
    if (url === '/v1/egress/probe') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', status: 200, body: '{"ip":"198.51.100.8"}', submissionState: 'not_submitted' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => mockServer.close());

  // Media ceiling checks: 180s MP4 allowed by validateDeliveredMedia, rejected by validateAttachment (120s limit), symlink rejected.
  const longMp4 = join(root, 'long-180s.mp4');
  await writeFile(longMp4, buildMp4WithDuration(180));
  const deliveredMeta = await validateDeliveredMedia(longMp4, { expectedKind: 'video' });
  assert.equal(deliveredMeta.type, 'video');
  assert.equal(Math.round(deliveredMeta.duration), 180);
  await assert.rejects(() => validateAttachment(longMp4, 'video/mp4', 'long.mp4'), /120 秒/);

  const symPath = join(root, 'sym-video.mp4');
  await symlink(longMp4, symPath).catch(() => {});
  const symFailed = await validateDeliveredMedia(symPath, { expectedKind: 'video' }).then(() => false, () => true);
  assert.equal(symFailed, true);

  const driver = createMuseProtocolEngine(root, { baseUrl: mockServer.baseUrl, token: TEST_TOKEN, ipcRoot });
  const chat = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver
  });
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  const imp = await chat.accounts.importAccounts({ mode: 'single', label: 'Proto-Full', cookieText: 'hatch_sess=sess_full' });
  const aid = imp.accounts[0].id;

  const testRes = await chat.testAccount(aid);
  assert.equal(testRes.ok, true);
  const quotaRes = await driver.checkQuota({ account: await chat.accounts.getInternal(aid), route: { mode: 'direct', valid: true } });
  assert.equal(quotaRes.quota.weeklyUsedPct, 28);
  const probeRes = await driver.probeEgress({ route: { mode: 'direct', valid: true }, probeUrl: 'https://probe.example/ip' });
  assert.equal(probeRes.status, 200);

  // Send message with reference image -> receives 180s video -> deleteThread triggers protocol delete & completes.
  const refPath = join(root, 'ref.png');
  await writeFile(refPath, PNG_1X1);
  const thread = await chat.createThread(user, { title: '协议全链路' });
  await chat.sendMessage(user, thread.id, {
    text: '带参考图生成长视频',
    uploadedFiles: [{ tempPath: refPath, type: 'image/png', name: 'ref.png', size: PNG_1X1.length }]
  });
  const doneThread = await waitForThreadIdle(chat, user, thread.id);
  assert.ok(uploadedFileSeen?.equals(PNG_1X1), 'reference file must be staged into muse-ipc/<turnId>/input');
  assert.equal(doneThread.messages.at(-1).attachments.length, 1);
  assert.equal(Math.round(doneThread.messages.at(-1).attachments[0].duration), 180);

  await chat.deleteThread(user, thread.id);
  // Wait for async deletion job to finish.
  await new Promise(r => setTimeout(r, 80));
  const runsOk = chat.operations.listRuns('', 1, 20).items.find(r => r.kind === 'thread_delete');
  assert.equal(runsOk?.status, 'completed');

  // Verify unverified delete records failure cleanly.
  deleteMode = 'unverified';
  const thread2 = await chat.createThread(user, { title: '删除未确认' });
  await chat.sendMessage(user, thread2.id, { text: '测试删除失败' });
  await waitForThreadIdle(chat, user, thread2.id);
  await chat.deleteThread(user, thread2.id);
  await new Promise(r => setTimeout(r, 80));
  const runsFail = chat.operations.listRuns('failed', 1, 20).items.find(r => r.kind === 'thread_delete' && r.threadId === thread2.id);
  assert.equal(runsFail?.status, 'failed');
  assert.match(runsFail?.reason || '', /无法确认/);

  await chat.close();
});

test('readCookieWal tolerates trailing truncated line after crash', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'luma-wal-trunc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const valid = JSON.stringify({
    type: 'cookies',
    seq: 1,
    requestUrl: 'https://muse.ai/api/session',
    setCookies: ['hatch_sess=good_after_crash; Path=/; Secure'],
    expectedCookieRev: 3
  });
  await writeFile(join(dir, 'cookies.ndjson'), `${valid}\n{"type":"cookies","seq":2,"setCookies":["trun`);
  const wal = await readCookieWal(dir);
  assert.equal(wal.lastSeq, 1);
  assert.equal(wal.expectedCookieRev, 3);
  assert.equal(wal.ops.length, 1);
  assert.equal(wal.ops[0].entry.value, 'good_after_crash');
});

test('upstream rate_limited never marks accounts quotaExhausted, stops same-route sweep, and tightens QUOTA_EXHAUSTED_RE', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-ratelimit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = makeFakeUser();

  assert.equal(QUOTA_EXHAUSTED_RE.test('当前并发已达到上限'), false);
  assert.equal(QUOTA_EXHAUSTED_RE.test('请求频率达到上限，请稍后重试'), false);
  assert.equal(QUOTA_EXHAUSTED_RE.test('周额度已达到上限'), true);
  assert.equal(QUOTA_EXHAUSTED_RE.test('额度不足'), true);

  let createCalls = 0;
  const mockServer = await startMockProtocolServer(async (url, body, res) => {
    if (url === '/v1/sessions/create') {
      createCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: 'rate_limited', submissionState: 'not_submitted', pendingVerification: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => mockServer.close());

  const driver = createMuseProtocolEngine(root, { baseUrl: mockServer.baseUrl, token: TEST_TOKEN });
  const chat = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver
  });
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({
    mode: 'batch',
    batchText: 'RL1 | hatch_sess=rl_sess_1\nRL2 | hatch_sess=rl_sess_2\nRL3 | hatch_sess=rl_sess_3'
  });

  const thread = await chat.createThread(user, { title: '限流不标耗尽' });
  await chat.sendMessage(user, thread.id, { text: '测试限流' });
  const done = await waitForThreadIdle(chat, user, thread.id);

  assert.equal(createCalls, 1, 'rate_limited on direct route must not sweep all pool accounts');
  assert.equal(done.status, 'idle');
  assert.equal(done.messages.at(-1).stage, 'failed');
  assert.equal(done.messages.at(-1).failureKind, 'rate_limit');

  const pool = await chat.accounts.list();
  assert.equal(pool.stats.quotaExhausted, 0, 'rate_limited must never mark any account as quotaExhausted');
  assert.equal(pool.accounts.every(a => !a.quotaExhausted), true);

  // Also verify accounts.acquire distinguishes busy healthy accounts with quota from an all-exhausted pool.
  const acc1 = await chat.accounts.acquire({ driverKind: 'protocol' });
  const acc2 = await chat.accounts.acquire({ driverKind: 'protocol' });
  const remainingAcc = pool.accounts.find(a => a.id !== acc1.id && a.id !== acc2.id);
  await chat.accounts.markQuotaExhausted(remainingAcc.id);
  await assert.rejects(
    () => chat.accounts.acquire({ driverKind: 'protocol' }),
    err => err.status === 503 && err.code === 'no_available_account'
  );
  chat.accounts.release(acc1.id);
  chat.accounts.release(acc2.id);

  await chat.close();
});

test('remote deletion serializes bursts, retries transient pre-delete errors, never retries delete_not_verified, and attributes WAF/rate-limit clearly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-delqueue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = makeFakeUser();

  let inFlight = 0;
  let maxConcurrent = 0;
  const attemptsBySession = new Map();
  const modeBySession = new Map();

  const driver = {
    driverKind: 'protocol',
    async createSession() {
      const sid = randomUUID();
      return { sessionId: sid, threadUrlHint: `https://muse.ai/thread/${sid}` };
    },
    async deleteThread({ sessionId }) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const count = (attemptsBySession.get(sessionId) || 0) + 1;
      attemptsBySession.set(sessionId, count);
      await new Promise(r => setTimeout(r, 15));
      inFlight--;
      const mode = modeBySession.get(sessionId) || 'ok';
      if (mode === 'transient_then_ok' && count === 1) {
        const err = new MuseGatewayError('VM waking');
        err.code = 'vm_not_assigned';
        err.submissionState = 'not_submitted';
        throw err;
      }
      if (mode === 'rate_limit_always') {
        const err = new MuseRateLimitError();
        err.submissionState = 'not_submitted';
        throw err;
      }
      if (mode === 'waf') {
        const err = new MuseProxyError('proxy_waf_blocked', 'WAF');
        err.submissionState = 'not_submitted';
        throw err;
      }
      if (mode === 'unverified') {
        const err = new Error('unverified');
        err.code = 'delete_not_verified';
        err.submissionState = 'not_submitted';
        throw err;
      }
      return { deleted: true, verified: true, sessionId };
    },
    async close() {}
  };

  const chat = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver,
    deletionRetryDelaysMs: [15, 25],
    deletionSpacingMs: 5
  });
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  const imp = await chat.accounts.importAccounts({ mode: 'single', label: 'DelAcc', cookieText: 'hatch_sess=del_sess' });
  const aid = imp.accounts[0].id;

  const makeBoundThread = async mode => {
    const th = await chat.createThread(user, { title: `del-${mode}` });
    const sid = randomUUID();
    modeBySession.set(sid, mode);
    const p = join(root, 'muse-chat', 'threads', user.id, `${th.id}.json`);
    const raw = JSON.parse(await readFile(p, 'utf8'));
    raw.accountId = aid;
    raw.accountLabel = 'DelAcc';
    raw.museDriver = 'protocol';
    raw.museProtocolSessionId = sid;
    raw.museThreadUrl = `https://muse.ai/thread/${sid}`;
    await writeFile(p, JSON.stringify(raw));
    return { threadId: th.id, sid };
  };

  const t1 = await makeBoundThread('transient_then_ok');
  const t2 = await makeBoundThread('ok');
  const t3 = await makeBoundThread('rate_limit_always');
  const t4 = await makeBoundThread('waf');
  const t5 = await makeBoundThread('unverified');

  // Burst-delete all 5 threads belonging to the SAME account concurrently.
  await Promise.all([t1, t2, t3, t4, t5].map(item => chat.deleteThread(user, item.threadId)));

  const deadline = Date.now() + 4000;
  let items = [];
  while (Date.now() < deadline) {
    items = chat.operations.listRuns('', 1, 20).items.filter(r => r.kind === 'thread_delete');
    if (items.length === 5 && items.every(r => r.status !== 'running')) break;
    await new Promise(r => setTimeout(r, 20));
  }
  const byThread = new Map(items.map(r => [r.threadId, r]));
  assert.equal(maxConcurrent, 1, 'deletion queue must serialize burst deletions');
  assert.equal(byThread.get(t1.threadId)?.status, 'completed');
  assert.equal(attemptsBySession.get(t1.sid), 2, 'transient vm_not_assigned before delete must retry once and succeed');
  assert.equal(byThread.get(t2.threadId)?.status, 'completed', 'second deletion on same account must not fail with account_busy');
  assert.equal(byThread.get(t3.threadId)?.status, 'failed');
  assert.equal(attemptsBySession.get(t3.sid), 3, 'rate_limited before delete retries configured times');
  assert.match(byThread.get(t3.threadId)?.reason || '', /频率|并发受限/);
  assert.equal(byThread.get(t4.threadId)?.status, 'failed');
  assert.equal(attemptsBySession.get(t4.sid), 1, 'WAF challenge should not blindly retry');
  assert.match(byThread.get(t4.threadId)?.reason || '', /WAF/);
  assert.equal(byThread.get(t5.threadId)?.status, 'failed');
  assert.equal(attemptsBySession.get(t5.sid), 1, 'delete_not_verified must never retry');
  assert.match(byThread.get(t5.threadId)?.reason || '', /无法确认/);

  await chat.close();
});

test('protocol mode updates live stage progress, delivers document files, stops pre-turn catch-up on rate_limited, and skips idle vm wake', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-enhancements-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = makeFakeUser();
  const ipcRoot = join(root, 'muse-ipc');

  const seenStages = [];
  let releaseStream = null;
  let streamGate = new Promise(resolve => { releaseStream = resolve; });
  let streamCalls = 0;
  let syncCalls = 0;
  let syncRateLimited = false;
  const keepaliveRequests = [];

  const mockServer = await startMockProtocolServer(async (url, body, res) => {
    const turnDir = body.turnId ? join(ipcRoot, body.turnId) : null;
    if (url === '/v1/accounts/keepalive') {
      keepaliveRequests.push({ wakeVm: body.wakeVm });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        ok: true,
        assigned: true,
        vmState: 'STOPPED',
        wakeOk: null,
        submissionState: 'not_submitted'
      }));
      return;
    }
    if (url === '/v1/sessions/create') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'complete',
        sessionId: 'sess-doc-1',
        threadUrlHint: 'https://muse.ai/thread/sess-doc-1',
        submissionState: 'not_submitted'
      }));
      return;
    }
    if (url === '/v1/turns/sync') {
      syncCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (syncRateLimited) {
        res.end(JSON.stringify({ type: 'error', error: 'rate_limited', submissionState: 'not_submitted', pendingVerification: false }));
        return;
      }
      res.end(JSON.stringify({ type: 'complete', replies: [], submissionState: 'not_submitted' }));
      return;
    }
    if (url === '/v1/turns/stream') {
      streamCalls++;
      const docName = `media-${'d'.repeat(32)}`;
      const pdfBytes = Buffer.from('%PDF-1.4\nprotocol document payload\n');
      await writeFile(join(turnDir, 'output', docName), pdfBytes);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'progress', stage: 'working', submissionState: 'submitted' }) + '\n');
      await streamGate;
      res.write(JSON.stringify({ type: 'progress', stage: 'downloading', submissionState: 'submitted' }) + '\n');
      res.end(JSON.stringify({
        type: 'complete',
        requestNodeId: body.requestNodeId,
        text: '报告已生成。',
        media: [{
          file: docName,
          kind: 'document',
          name: '测试报告.pdf',
          bytes: pdfBytes.length,
          sha256: createHash('sha256').update(pdfBytes).digest('hex')
        }],
        submissionState: 'submitted'
      }) + '\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => mockServer.close());

  const keepaliveUrls = [];
  const sessionFetch = async url => {
    keepaliveUrls.push(String(url));
    if (String(url).endsWith('/api/session')) {
      return new Response(JSON.stringify({ status: 'assigned', vm_id: 'vm-1', vm_state: 'STOPPED' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const driver = createMuseProtocolEngine(root, { baseUrl: mockServer.baseUrl, token: TEST_TOKEN, ipcRoot });
  const chat = createMuseChat(root, {
    generations: { listByAuthor: async () => [] },
    isActiveUser: async id => (id === user.id ? user : null),
    driver,
    sessionFetch
  });
  await chat.ready;
  assert.equal(chat.driverKind, 'protocol');
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'single', label: 'DocAcc', cookieText: 'hatch_sess=doc_sess' });

  // 1) Protocol idle keepalive goes through /v1/accounts/keepalive with wakeVm: false (skips waking sleeping VMs).
  const kaRes = await chat.runAutoKeepaliveTick();
  assert.equal(kaRes.ok, 1);
  assert.deepEqual(keepaliveRequests, [{ wakeVm: false }], 'protocol idle keepalive must skip vm/wake');
  assert.equal(keepaliveUrls.some(u => u.includes('/api/hatch/vm/wake')), false, 'protocol idle keepalive must skip vm/wake');

  // 2) Protocol progress updates assistant stage to 'working' while running, and delivers document without charging media quota.
  const thread = await chat.createThread(user, { title: '文档与进度' });
  await chat.sendMessage(user, thread.id, { text: '生成 PDF 报告' });
  for (let i = 0; i < 60; i++) {
    const snap = await chat.getThread(user, thread.id);
    const st = snap.thread.messages.at(-1)?.stage;
    if (st && !seenStages.includes(st)) seenStages.push(st);
    if (st === 'working') break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(seenStages.includes('working'), `expected working stage while running, saw ${JSON.stringify(seenStages)}`);
  releaseStream();

  const done = await waitForThreadIdle(chat, user, thread.id);
  const reply = done.messages.at(-1);
  assert.equal(reply.stage, 'completed');
  assert.equal(reply.attachments.length, 1);
  assert.equal(reply.attachments[0].type, 'document');
  assert.equal(reply.attachments[0].name, '测试报告.pdf');
  assert.equal(reply.usage.images, 0);
  assert.equal(reply.usage.videos, 0);

  // 3) Pre-turn catch-up hitting rate_limited aborts early without invoking turns/stream.
  const rawPath = join(root, 'muse-chat', 'threads', user.id, `${thread.id}.json`);
  const rawThread = JSON.parse(await readFile(rawPath, 'utf8'));
  rawThread.musePendingTurns = [{
    turnId: `mturn-${randomUUID()}`,
    assistantMessageId: reply.id,
    requestNodeId: `mnode-${randomUUID()}`,
    sessionId: 'sess-doc-1',
    acceptedDate: '2026-12-25',
    submissionState: 'submitted',
    createdAt: Date.now()
  }];
  await writeFile(rawPath, JSON.stringify(rawThread));
  syncRateLimited = true;
  streamGate = Promise.resolve();
  const beforeStreamCalls = streamCalls;
  await chat.sendMessage(user, thread.id, { text: '续聊遇限流' });
  const afterRl = await waitForThreadIdle(chat, user, thread.id);
  assert.equal(syncCalls, 1);
  assert.equal(streamCalls, beforeStreamCalls, 'rate_limited during pre-turn catch-up must abort before turns/stream');
  assert.equal(afterRl.messages.at(-1).failureKind, 'rate_limit');

  await chat.close();
});

async function protocolReviewFixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'luma-review-'));
  const user = makeFakeUser();
  const admin = makeFakeUser(undefined, 'admin');
  let clock = Date.parse('2026-12-24T15:55:00Z');
  const driver = {
    driverKind: 'protocol',
    async createSession() { return { sessionId: 'review-session' }; },
    async runTurn() { throw Object.assign(new Error('pending'), { code: 'pending_verification', submissionState: 'submitted' }); },
    async syncThread({ pendingRequests }) {
      return { replies: pendingRequests.map(p => ({ requestNodeId: p.requestNodeId, text: '已核对', media: [] })) };
    },
    ...overrides
  };
  const chat = createMuseChat(root, {
    generations: {}, isActiveUser: async id => [user, admin].find(a => a.id === id),
    now: () => clock, driver, deletionRetryDelaysMs: [1, 1]
  });
  t.after(async () => {
    await chat.close();
    await rm(root, { recursive: true, force: true });
  });
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  for (const label of ['review-a', 'review-b']) {
    await chat.accounts.importAccounts({ mode: 'single', label, cookieText: 'hatch_sess=' + label });
  }
  const { id } = await chat.createThread(user);
  const path = join(root, 'muse-chat', 'threads', user.id, id + '.json');
  return {
    chat, user, admin, id, driver, root, path, read: async () => JSON.parse(await readFile(path, 'utf8')),
    send: async () => {
      await chat.sendMessage(user, id, { text: '测试' });
      return waitForThreadIdle(chat, user, id);
    },
    advance: () => { clock += 600_000; },
    image: async () => {
      const tempPath = join(root, randomUUID() + '.png');
      await writeFile(tempPath, PNG_1X1);
      return { type: 'image', mime: 'image/png', tempPath, sha256: createHash('sha256').update(PNG_1X1).digest('hex') };
    }
  };
}

test('多轮补拉按会话和节点匹配联网审批，过期后仅保留同步提示', async t => {
  let preview;
  let decisions = 0;
  const pending = () => Object.assign(new Error('待审批'), {
    code: 'pending_network_review', submissionState: 'submitted', networkApproval: preview
  });
  const f = await protocolReviewFixture(t, {
    async runTurn({ sessionId, requestNodeId, onProgress }) {
      onProgress({ stage: 'working', submissionState: 'submitted', ackMessageId: randomUUID() });
      if (preview === undefined) {
        preview = null;
        return { sessionId, requestNodeId, text: '部分回复', missing: 1, media: [] };
      }
      preview = { sessionId, requestNodeId, tool: 'network', target: 'GET https://example.invalid/test',
        expiresAt: Date.parse('2026-12-24T16:00:00Z'), snapshot: 'a'.repeat(64), call: 'b'.repeat(64) };
      throw pending();
    },
    async syncThread({ pendingRequests }) {
      if (preview) throw pending();
      return { replies: pendingRequests.map(p => ({ requestNodeId: p.requestNodeId, text: '部分回复', missing: 1, media: [] })) };
    },
    async approval() { decisions++; return { decided: true }; }
  });
  await f.send();
  const second = await f.send();
  const card = second.messages.at(-1).approval;
  assert.equal(card.tool, 'network');
  const before = (await f.read()).musePendingTurns;
  assert.equal(before.length, 2);
  const sync = () => f.chat.syncThread(f.user, f.id);
  const result = await sync();
  assert.equal(result.pendingApproval, true);
  assert.deepEqual(result.thread.messages.at(-1).approval, card);
  assert.deepEqual((await f.read()).musePendingTurns[0], before[0]);
  preview = { ...preview, requestNodeId: randomUUID(), snapshot: 'c'.repeat(64) };
  assert.match((await sync()).approvalNotice, /无法唯一/);
  assert.deepEqual((await f.read()).musePendingTurns, before);
  f.advance();
  const { thread } = await f.chat.getThread(f.user, f.id, { version: result.thread.version });
  assert.equal(thread.pendingApproval, false);
  assert.equal(thread.messages.at(-1).approval, undefined);
  assert.equal(thread.messages.at(-1).networkReview.expired, true);
  assert.equal((await f.chat.listThreads(f.user))[0].pendingApproval, false);
  await assert.rejects(f.chat.decideApproval(f.user, f.id, { id: card.id, action: 'deny' }), { status: 409 });
  assert.equal(decisions, 0);
});

test('官网删除任务持久化失败保留原对话，恢复后可重新删除', async t => {
  let calls = 0;
  const f = await protocolReviewFixture(t, {
    async createSession() { return { sessionId: randomUUID() }; },
    async deleteThread() { calls++; return { deleted: true }; }
  });
  await f.send();
  const job = join(f.root, 'muse-chat', 'operations', 'mdelete-' + f.id.slice(6) + '.json');
  await mkdir(job);
  await assert.rejects(f.chat.deleteThread(f.user, f.id), { status: 503, code: 'deletion_queue_failed' });
  assert.equal((await f.chat.getThread(f.user, f.id)).thread.id, f.id);
  assert.equal(calls, 0);
  await rm(job, { recursive: true });
  assert.equal((await f.chat.deleteThread(f.user, f.id)).deleted, f.id);
  for (let i = 0; i < 100 && !calls; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls, 1);
});

test('视频同步及发送前补拉修正原轮次交付状态，不覆盖新结果或重复计费', async t => {
  for (const mode of ['manual', 'automatic', 'newer']) {
    let first = true;
    const f = await protocolReviewFixture(t, {
      async runTurn({ sessionId, requestNodeId }) {
        const missing = first ? 1 : 0;
        first = false;
        return { sessionId, requestNodeId, text: '回复', media: [], missing, missingVideo: missing };
      },
      async syncThread({ pendingRequests }) {
        const tempPath = join(f.root, randomUUID() + '.webm');
        const bytes = await readFile(new URL('./fixtures/flower.webm', import.meta.url));
        await writeFile(tempPath, bytes);
        const media = [{ tempPath, type: 'video', mime: 'video/webm', sha256: createHash('sha256').update(bytes).digest('hex') }];
        return { replies: [{ requestNodeId: pendingRequests[0].requestNodeId, text: '回复', media }] };
      }
    });
    await f.send();
    const { accountId } = await f.read();
    const status = async () => (await f.chat.accounts.getPublic(accountId)).videoStatus.state;
    assert.equal(await status(), 'delivery_error');
    if (mode === 'newer') await f.chat.accounts.recordVideoOutcome(accountId, { state: 'weekly_limit' });
    if (mode === 'automatic') await f.send();
    else assert.equal((await f.chat.syncThread(f.user, f.id)).mediaCount, 1);
    assert.equal(await status(), mode === 'newer' ? 'weekly_limit' : 'delivered');
    assert.equal((await f.chat.getThread(f.user, f.id)).quota.video.used, 1);
    if (mode === 'manual') {
      await f.chat.accounts.recordVideoOutcome(accountId, { state: 'weekly_limit' });
      const replay = await f.chat.syncThread(f.user, f.id);
      assert.equal(replay.mediaCount, 0);
      assert.equal(replay.quota.video.used, 1);
      assert.equal(await status(), 'weekly_limit');
    }
  }
});

test('视频限额与地区错误只更新视频状态，保留账号、文字对话与原有会话', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-video-status-'));
  const user = makeFakeUser();
  let error = 'video_weekly_limit';
  let sessions = 0;
  let sends = 0;
  const server = await startMockProtocolServer(async (url, body, res) => {
    if (url === '/v1/sessions/create') {
      sessions++;
      return res.end(JSON.stringify({ sessionId: 'video-session' }));
    }
    if (url === '/v1/turns/sync') {
      return res.end(JSON.stringify({ replies: body.pendingRequests.map(p => ({ requestNodeId: p.requestNodeId, text: '同步完成', media: [] })) }));
    }
    if (url === '/v1/turns/stream') {
      sends++;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      return res.end(JSON.stringify(error
        ? { type: 'error', error, submissionState: 'submitted' }
        : { type: 'complete', text: '文字回复正常', media: [], submissionState: 'submitted' }) + '\n');
    }
    res.writeHead(404);
    res.end();
  });
  const chat = createMuseChat(root, {
    generations: {}, isActiveUser: async id => id === user.id ? user : null,
    driver: createMuseProtocolEngine(root, { baseUrl: server.baseUrl, token: TEST_TOKEN })
  });
  t.after(async () => {
    await chat.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'single', label: 'video', cookieText: 'hatch_sess=video-test' });
  const thread = await chat.createThread(user);
  for (const [code, state] of [['video_weekly_limit', 'weekly_limit'], ['video_daily_limit', 'daily_limit'],
    ['video_limit', 'video_limit'], ['video_region_blocked', 'region_blocked'], [null, 'region_blocked']]) {
    error = code;
    await chat.sendMessage(user, thread.id, { text: '测试' });
    const done = await waitForThreadIdle(chat, user, thread.id);
    const account = (await chat.accounts.list()).accounts[0];
    assert.equal(done.status, 'idle');
    assert.equal(account.quotaExhausted, false);
    assert.equal(account.videoStatus.state, state);
    if (code) assert.match(done.messages.at(-1).error, /视频/);
    else assert.equal(done.messages.at(-1).text, '文字回复正常');
  }
  assert.equal(sessions, 1);
  assert.equal(sends, 5);
});

test('视频正文提示不影响正常交付，不从引用、提问和普通额度说明推断视频状态', async t => {
  let text;
  const f = await protocolReviewFixture(t, {
    async runTurn() { return { text, media: [], submissionState: 'submitted' }; }
  });
  for (const [reply, state] of [
    ['例如“每周视频生成数量已达到上限”。', 'unverified'],
    ['你的视频额度已用尽吗？', 'unverified'],
    ['本周账号额度已用完。', 'unverified'],
    ['你的视频额度未用尽。', 'unverified'],
    ['Your daily video limit has not been reached.', 'unverified'],
    ['你今天的视频额度还没有用完。', 'unverified'],
    ["You haven't exceeded your weekly video quota.", 'unverified'],
    ['你已达到每周视频生成数量上限。', 'weekly_limit'],
    ['Your daily video quota is not yet exhausted.', 'weekly_limit'],
    ['你今天的视频配额还没耗尽。', 'weekly_limit'],
    ["You've reached your daily video generation limit.", 'daily_limit'],
    ['视频生成在您当前地区暂不可用。', 'region_blocked']
  ]) {
    text = reply;
    const done = await f.send();
    assert.equal(done.messages.at(-1).text, text);
    const account = await f.chat.accounts.getPublic((await f.read()).accountId);
    assert.equal(account.videoStatus.state, state, text);
    assert.equal(account.quotaExhausted, false);
  }
});

test('首轮待核对继续绑定原账号，旧审批阻止新提交，ACK 跨轮保留', async t => {
  let sessions = 0;
  let sent = 0;
  const f = await protocolReviewFixture(t, {
    async createSession() { return { sessionId: 'review-' + ++sessions }; },
    async runTurn({ onProgress }) {
      sent++;
      onProgress({ stage: 'working', submissionState: 'submitted', ackMessageId: 'ack-only' });
      throw Object.assign(new Error('断流'), { code: 'pending_verification', submissionState: 'submission_unknown' });
    }
  });
  const first = await f.send();
  const seen = [];
  f.driver.syncThread = async ({ pendingRequests, account }) => {
    seen.push([account.id, pendingRequests[0]?.ackMessageId]);
    throw Object.assign(new Error('待审批'), { code: 'pending_approval' });
  };
  const second = await f.send();
  assert.deepEqual(seen, [[first.accountId, 'ack-only']]);
  assert.equal(sessions, 1);
  assert.equal(sent, 1);
  assert.equal(second.accountId, first.accountId);
  assert.equal(second.pendingVerification, true);
  assert.equal((await f.read()).musePendingTurns.length, 1);
  assert.equal('ackMessageId' in second.messages[1], false);
});

for (const automatic of [true, false]) {
  test((automatic ? '自动补拉' : '手动同步') + '结算写入失败仍保留原件，重试只结算一次', async t => {
    const f = await protocolReviewFixture(t);
    await f.send();
    f.driver.syncThread = async ({ pendingRequests }) => ({
      replies: [{ requestNodeId: pendingRequests[0].requestNodeId, text: '已完成', media: [await f.image()] }]
    });
    const original = f.chat.quota.recordTurnUsage;
    let attempts = 0;
    f.chat.quota.recordTurnUsage = async (...args) => {
      if (++attempts === 1) throw new Error('test ledger failure');
      return original(...args);
    };
    if (automatic) await f.send();
    else await assert.rejects(f.chat.syncThread(f.user, f.id));
    assert.ok(attempts >= 1);
    f.chat.quota.recordTurnUsage = original;
    const saved = (await f.read()).messages[1];
    assert.equal(saved.attachments.length, 1);
    const media = await f.chat.media(saved.attachments[0].id, f.user);
    assert.deepEqual(await readFile(media.path), PNG_1X1);
    await assert.rejects(f.chat.media(saved.attachments[0].id, f.admin), { status: 404 });
    const retry = await f.chat.syncThread(f.user, f.id);
    assert.equal(retry.added, 0);
    assert.equal(retry.quota.image.used, 1);
    assert.equal((await f.read()).messages[1].pendingQuotaDate, undefined);
  });
}

test('跨北京午夜以受理时的零额度隐藏补拉图片，保留缺失附件并去重', async t => {
  const f = await protocolReviewFixture(t);
  await f.chat.quota.setLimits(f.admin.id, f.user.id, { imageDaily: 0, videoDaily: 2 });
  await f.send();
  f.advance();
  await f.chat.quota.setLimits(f.admin.id, f.user.id, { imageDaily: 3, videoDaily: 2 });
  let missing = 1;
  f.driver.syncThread = async ({ pendingRequests }) => ({
    replies: [{ requestNodeId: pendingRequests[0].requestNodeId, text: missing ? '' : '已完成的回复',
      missingVideo: missing, media: missing ? [] : [await f.image()] }]
  });
  const partial = await f.chat.syncThread(f.user, f.id);
  assert.equal(partial.thread.pendingVerification, true);
  assert.equal(partial.added, 0);
  assert.notEqual(partial.thread.messages.at(-1).stage, 'completed');
  missing = 0;
  const result = await f.chat.syncThread(f.user, f.id);
  assert.equal(result.thread.pendingVerification, false);
  assert.equal(result.thread.messages.at(-1).attachments.length, 0);
  assert.equal(result.thread.messages.at(-1).usage.hiddenImages, 1);
  assert.equal(result.quota.image.used, 0);
  assert.equal(result.quota.records.find(r => r.hiddenImages)?.acceptedDate, '2026-12-24');
  f.driver.syncThread = async ({ pendingRequests }) => ({
    replies: [{ requestNodeId: pendingRequests[0].requestNodeId, text: '已完成的回复', media: [] }]
  });
  for (let i = 0; i < 2; i++) assert.equal((await f.chat.syncThread(f.user, f.id)).added, 0);
});

test('未提交消息不补拉，超过 32 轮分批恢复并保留单轮未匹配', async t => {
  const f = await protocolReviewFixture(t, {
    async runTurn() { throw Object.assign(new Error('upload'), { submissionState: 'not_submitted' }); }
  });
  await f.send();
  const raw = await f.read();
  raw.museProtocolSessionId = 'review-session';
  raw.museThreadUrl = 'https://muse.ai/thread/review-session';
  raw.musePendingTurns = [];
  for (let i = 0; i < 35; i++) {
    const turnId = 'mturn-' + randomUUID();
    const id = 'msg-' + randomUUID();
    const requestNodeId = 'node-' + i;
    raw.messages.push({ id, turnId, role: 'assistant', requestNodeId, stage: 'failed', text: '', attachments: [] });
    raw.musePendingTurns.push({ turnId, assistantMessageId: id, requestNodeId, sessionId: 'review-session', submissionState: 'submitted' });
  }
  await writeFile(f.path, JSON.stringify(raw));
  const counts = [];
  f.driver.syncThread = async ({ pendingRequests }) => {
    counts.push(pendingRequests.length);
    return { replies: pendingRequests.map(({ requestNodeId }) => requestNodeId === 'node-1'
      ? { requestNodeId, error: 'unmatched' } : { requestNodeId, text: 'done' }) };
  };
  const res = await f.chat.syncThread(f.user, f.id);
  assert.deepEqual(counts, [32, 3]);
  assert.equal(res.added, 34);
  assert.deepEqual((await f.read()).musePendingTurns.map(p => p.requestNodeId), ['node-1']);
});

test('删除断流后只读核对，绝不再次提交删除', async t => {
  const attempts = [];
  const f = await protocolReviewFixture(t, {
    supportsVerifyOnly: true,
    async deleteThread({ verifyOnly }) {
      attempts.push(verifyOnly);
      if (!verifyOnly) throw Object.assign(new Error('lost'), { code: 'gateway_error', submissionState: 'submission_unknown' });
      return { verified: true, deleted: true };
    }
  });
  await f.send();
  await f.chat.deleteThread(f.user, f.id);
  for (let i = 0; i < 60 && attempts.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(attempts, [false, true]);
});

test('WAL 重放尊重原始 Max-Age，协议本地繁忙不降权，订阅字段独立于文案', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-wal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nowSec = Math.floor(Date.now() / 1000);
  await writeFile(join(root, 'cookies.ndjson'), JSON.stringify({
    ts: nowSec - 3600, seq: 1, setCookies: ['hatch_sess=fixture; Max-Age=60; Path=/']
  }));
  assert.equal((await readCookieWal(root, { nowSec })).ops[0].type, 'revoke');
  const account = { id: 'test', cookies: { hatch_sess: 'fixture' } };
  const driver = createMuseProtocolEngine(root, {
    token: TEST_TOKEN,
    fetchImpl: async url => url.endsWith('/quota')
      ? Response.json({ type: 'complete', quota: { unlimited: true, weeklyResetAt: nowSec + 600, planValue: 'Unlimited' } })
      : new Response('', { status: 429 })
  });
  await assert.rejects(driver.createSession({ account }), { code: 'protocol_busy', submissionState: 'not_submitted' });
  const { quota } = await driver.checkQuota({ account });
  assert.equal(quota.unlimited, true);
  assert.equal(quota.weeklyResetAt, nowSec + 600);
});

test('无效驱动名在初始化存储前报错', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-invalid-driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const museDriverMode of ['protcol', 'browser']) {
    await assert.rejects(createApp({ storageRoot: root, museDriverMode }), /museDriverMode/);
  }
  assert.deepEqual(await readdir(root), []);
});

test('协议持久化失败保留 WAL，恢复失败不清场，成功后只回放一次', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-wal-recover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const account = { id: 'test', cookie_rev: 4, cookies: { hatch_sess: 'fixture' } };
  const driver = createMuseProtocolEngine(root, {
    token: TEST_TOKEN,
    fetchImpl: async (url, options) => {
      const { turnId } = JSON.parse(options.body);
      await writeFile(join(driver.ipcRoot, turnId, 'cookies.ndjson'), JSON.stringify({
        ts: Math.floor(Date.now() / 1000), seq: 1, expectedCookieRev: 4,
        setCookies: ['hatch_sess=rotated; Max-Age=900; Path=/']
      }));
      return Response.json({ type: 'complete', sessionId: 'fixture' });
    }
  });
  const fail = async () => { throw new Error('storage'); };
  await assert.rejects(driver.createSession({ account, onCookies: fail }), { code: 'cookie_persistence_failed' });
  assert.equal(driver.diagnostics().orphanCount, 1);
  await driver.sweepOrphanDirs({ onRecoveredCookies: fail });
  assert.equal(driver.diagnostics().recoveryFailures, 1);
  let calls = 0;
  const onRecoveredCookies = async ({ accountId, expectedCookieRev, rotatedOps }) => {
    assert.equal(accountId, account.id);
    assert.equal(expectedCookieRev, 4);
    assert.equal(rotatedOps.length, 1);
    calls++;
  };
  assert.equal((await driver.sweepOrphanDirs({ onRecoveredCookies })).recovered.length, 1);
  await driver.sweepOrphanDirs({ onRecoveredCookies });
  assert.equal(calls, 1);
  assert.equal(driver.diagnostics().orphanCount, 0);
});

test('补拉媒体标记不对用户公开，自动补拉复用，手动同步强制核对', async t => {
  const mediaKey = 'a'.repeat(64);
  const keys = [];
  const f = await protocolReviewFixture(t, {
    async runTurn() { return { text: '完成', mediaKey }; },
    async syncThread({ pendingRequests }) {
      keys.push(pendingRequests.map(p => p.knownMedia));
      return { replies: pendingRequests.map(p => ({ requestNodeId: p.requestNodeId, mediaKey, text: '完成' })) };
    }
  });
  await f.send();
  const second = await f.send();
  assert.ok(!JSON.stringify(second).includes(mediaKey));
  await f.chat.syncThread(f.user, f.id);
  assert.deepEqual(keys, [[mediaKey], [undefined, undefined]]);
});

test('取消已提交轮次保留核对资格，旧驱动不能重发不确定的删除', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let deletions = 0;
  const f = await protocolReviewFixture(t, {
    async runTurn({ signal, onProgress }) {
      onProgress({ stage: 'working', submissionState: 'submitted' });
      started();
      await once(signal, 'abort');
      throw Object.assign(new Error('cancelled'), { submissionState: 'submitted' });
    },
    async deleteThread() {
      deletions++;
      throw Object.assign(new Error('unknown'), { code: 'gateway_error', submissionState: 'submission_unknown' });
    }
  });
  const sent = f.send();
  await ready;
  await f.chat.cancelTurn(f.user, f.id);
  const result = await sent;
  assert.equal(result.messages.at(-1).stage, 'cancelled');
  assert.equal(result.pendingVerification, true);
  assert.equal((await f.chat.syncThread(f.user, f.id)).added, 1);
  await f.chat.deleteThread(f.user, f.id);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(deletions, 1);
});

test('拒绝 IPC 完成事件串轮，未知视频时长留待核对', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-ipc-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let wrong = true;
  const engine = createMuseProtocolEngine(root, {
    token: TEST_TOKEN,
    fetchImpl: async (url, options) => {
      const { turnId, requestNodeId } = JSON.parse(options.body);
      const file = 'media-' + 'a'.repeat(32);
      await writeFile(join(engine.ipcRoot, turnId, 'output', file), buildMp4WithDuration(0));
      return Response.json({
        type: 'complete', requestNodeId: wrong ? 'another' : requestNodeId, media: [{ file, kind: 'video' }]
      });
    }
  });
  const args = { account: { id: 'a', cookies: { hatch_sess: 'fixture' } }, requestNodeId: 'node', sessionId: 'sid', prompt: 'test' };
  await assert.rejects(engine.runTurn(args), { code: 'unmatched', submissionState: 'submitted' });
  wrong = false;
  const result = await engine.runTurn(args);
  assert.equal(result.media.length, 0);
  assert.equal(result.missingVideo, 1);
});

test('协议服务报告过期视频时保留同轮文字和缺失计数', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-expired-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engine = createMuseProtocolEngine(root, {
    token: TEST_TOKEN,
    fetchImpl: async () => Response.json({ type: 'complete', replies: [
      { requestNodeId: 'first', text: '第一轮已完成', missing: 1, missingVideo: 1, media: [] },
      { requestNodeId: 'second', text: '第二轮已完成', media: [] }
    ] })
  });
  const result = await engine.syncThread({
    account: { id: 'a', cookies: { hatch_sess: 'fixture' } }, sessionId: 'sid',
    pendingRequests: [{ requestNodeId: 'first' }, { requestNodeId: 'second' }]
  });
  assert.equal(result.replies[0].missing, 1);
  assert.equal(result.replies[0].missingVideo, 1);
  assert.equal(result.replies[0].text, '第一轮已完成');
  assert.equal(result.replies[1].missing, 0);
  assert.equal(result.replies[1].text, '第二轮已完成');
});

test('重复 ACK 不能按返回顺序认领回复，独立节点仍可同步', async t => {
  const f = await protocolReviewFixture(t, {
    async runTurn() { throw Object.assign(new Error('upload'), { submissionState: 'not_submitted' }); }
  });
  await f.send();
  const raw = await f.read();
  raw.museProtocolSessionId = 'review-session';
  raw.museThreadUrl = 'https://muse.ai/thread/review-session';
  raw.musePendingTurns = [];
  for (const requestNodeId of ['first', 'second', 'third']) {
    const id = 'msg-' + randomUUID();
    const turnId = 'mturn-' + randomUUID();
    raw.messages.push({ id, turnId, role: 'assistant', requestNodeId, stage: 'failed', text: '', attachments: [] });
    raw.musePendingTurns.push({
      turnId, assistantMessageId: id, requestNodeId, sessionId: 'review-session',
      submissionState: 'submitted', ackMessageId: requestNodeId === 'third' ? 'unique' : 'shared'
    });
  }
  await writeFile(f.path, JSON.stringify(raw));
  f.driver.syncThread = async ({ pendingRequests }) => ({
    replies: [...pendingRequests].reverse().map(({ requestNodeId, ackMessageId }) => ({
      requestNodeId, matchedNodeId: ackMessageId, text: '收到回复'
    }))
  });
  const result = await f.chat.syncThread(f.user, f.id);
  assert.equal(result.added, 1);
  const saved = await f.read();
  assert.deepEqual(saved.musePendingTurns.map(p => p.requestNodeId), ['first', 'second']);
  assert.deepEqual(saved.messages.slice(-3).map(m => m.text), ['', '', '收到回复']);
});

test('协议驱动：allowUnconfigured 短/非法令牌降级、health 200/401/404/不可达、keepaliveAccount、syncThread 透传、IPv6 代理与第三方脏 Cookie 过滤', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-proto-contracts-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1) allowUnconfigured: empty, short, non-printable ASCII tokens all degrade cleanly without throwing.
  const emptyEng = createMuseProtocolEngine(root, { allowUnconfigured: true, token: '' });
  assert.equal(emptyEng.configured, false);
  assert.equal(emptyEng.configError, 'missing_token');
  assert.equal((await emptyEng.health()).mode, 'unconfigured');
  await assert.rejects(() => emptyEng.testAccount({}), err =>
    err instanceof MuseProtocolUnavailableError && err.code === 'protocol_unconfigured' && !(err instanceof MuseGatewayError));

  const shortEng = createMuseProtocolEngine(root, { allowUnconfigured: true, token: 'too-short' });
  assert.equal(shortEng.configured, false);
  assert.equal(shortEng.configError, 'invalid_token');
  assert.equal((await shortEng.health()).mode, 'invalid_token');

  const badAsciiEng = createMuseProtocolEngine(root, { allowUnconfigured: true, token: 'a'.repeat(32) + ' bad' });
  assert.equal(badAsciiEng.configured, false);
  assert.equal(badAsciiEng.configError, 'invalid_token');
  assert.equal((await badAsciiEng.health()).mode, 'invalid_token');

  // Strict mode (allowUnconfigured: false) still throws.
  assert.throws(() => createMuseProtocolEngine(root, { allowUnconfigured: false, token: 'a'.repeat(32) + '\n' }));

  // 2) health() 200, 401, 404 fallback to /healthz, and connection refused -> MuseProtocolUnavailableError.
  let healthMode = '200';
  let seenSyncBody = null;
  let seenKeepaliveBody = null;
  let seenCreateBody = null;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/healthz' && req.method === 'GET') {
      if (healthMode === '401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: 'protocol_unauthorized', submissionState: 'not_submitted' }));
        return;
      }
      if (healthMode === '404') {
        res.writeHead(404);
        res.end();
        return;
      }
      assert.equal(req.headers.authorization, `Bearer ${TEST_TOKEN}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'mock-v1', used: 1, max: 4, opsUsed: 0, opsMax: 16 }));
      return;
    }
    if (req.url === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'legacy' }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/v1/sessions/create') {
      seenCreateBody = body;
      res.writeHead(healthMode === '401' ? 401 : 200, { 'Content-Type': 'application/json' });
      res.end(healthMode === '401'
        ? JSON.stringify({ type: 'error', error: 'protocol_unauthorized', submissionState: 'not_submitted' })
        : JSON.stringify({ type: 'complete', sessionId: 'sess-ok', submissionState: 'not_submitted' }));
      return;
    }
    if (req.url === '/v1/accounts/keepalive') {
      seenKeepaliveBody = body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', ok: true, assigned: true, vmState: 'RUNNING', wakeOk: true, submissionState: 'not_submitted' }));
      return;
    }
    if (req.url === '/v1/turns/sync') {
      seenSyncBody = body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'complete', replies: [], submissionState: 'not_submitted' }));
      return;
    }
    if (req.url === '/v1/turns/stream') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: 'protocol_unauthorized', submissionState: 'not_submitted' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  // Uses native node:http loopbackRequest (no fetchImpl injected)
  const eng = createMuseProtocolEngine(root, { baseUrl: `http://127.0.0.1:${port}`, token: TEST_TOKEN });
  const h200 = await eng.health();
  assert.equal(h200.ok, true);
  assert.equal(h200.authChecked, true);
  assert.equal(h200.mode, 'mock-v1');

  healthMode = '404';
  const h404 = await eng.health();
  assert.equal(h404.ok, true);
  assert.equal(h404.authChecked, false);
  assert.equal(h404.mode, 'legacy');

  healthMode = '401';
  const h401 = await eng.health();
  assert.equal(h401.ok, false);
  assert.equal(h401.authChecked, true);
  assert.equal(h401.mode, 'unauthorized');
  await assert.rejects(
    () => eng.runTurn({ account: { id: 'a', cookies: { hatch_sess: 's' } }, sessionId: 's1', requestNodeId: 'n1', prompt: 'hi' }),
    err => err instanceof MuseProtocolUnavailableError && err.code === 'protocol_unauthorized' &&
      err.submissionState === 'not_submitted' && err.promptSent === false
  );

  // 3) IPv6 proxy formatting + dirty third-party cookie filtering + keepaliveAccount + syncThread timeoutMs & legacyAnchorFallbacks
  healthMode = '200';
  const account = {
    id: 'acc-1',
    cookie_rev: 2,
    cookie_entries: [
      { name: 'hatch_sess', value: 'valid-sess', domain: '.muse.ai', path: '/', secure: true },
      { name: 'bad;name', value: 'x', domain: '.facebook.com', path: '/', secure: true },
      { name: 'dirty_val', value: 'a;b\r\nc', domain: '.meta.com', path: '/', secure: true },
      { name: 'clean_third', value: 'ok', domain: '.facebook.com', path: '/', secure: true }
    ]
  };
  const ipv6Route = { mode: 'proxy', valid: true, scheme: 'socks5', host: '::1', port: 1080, username: 'u', password: 'p' };
  await eng.createSession({ account, route: ipv6Route, title: 'test' });
  assert.equal(seenCreateBody.proxy, 'socks5://u:p@[::1]:1080');
  assert.deepEqual(seenCreateBody.cookies.map(c => c.name), ['hatch_sess', 'clean_third']);

  const ka = await eng.keepaliveAccount({ account, route: ipv6Route, wakeVm: true });
  assert.equal(ka.ok, true);
  assert.equal(ka.assigned, true);
  assert.equal(ka.vmState, 'RUNNING');
  assert.equal(ka.wakeOk, true);
  assert.equal(seenKeepaliveBody.wakeVm, true);

  const fbHash = 'b'.repeat(64);
  await eng.syncThread({
    account,
    route: { mode: 'direct', valid: true },
    sessionId: 'sess-ok',
    timeoutMs: 360_000,
    pendingRequests: [{ requestNodeId: 'n1', legacyAnchorFallbacks: [fbHash] }]
  });
  assert.equal(seenSyncBody.timeoutMs, 360_000);
  assert.deepEqual(seenSyncBody.pendingRequests[0].legacyAnchorFallbacks, [fbHash]);

  // 4) ECONNREFUSED on loopback port (both native loopbackRequest and injected fetchImpl) -> MuseProtocolUnavailableError, never submission_unknown
  const deadEng = createMuseProtocolEngine(root, { baseUrl: 'http://127.0.0.1:1', token: TEST_TOKEN });
  await assert.rejects(() => deadEng.health(), err => err instanceof MuseProtocolUnavailableError && err.code === 'protocol_unreachable');
  await assert.rejects(
    () => deadEng.runTurn({ account, sessionId: 's1', requestNodeId: 'n1', prompt: 'hi' }),
    err => err instanceof MuseProtocolUnavailableError && err.code === 'protocol_unreachable' &&
      err.submissionState === 'not_submitted' && err.promptSent === false && !(err instanceof MuseGatewayError)
  );
  const causeErrEng = createMuseProtocolEngine(root, {
    baseUrl: 'http://127.0.0.1:18421',
    token: TEST_TOKEN,
    fetchImpl: async () => {
      const e = new TypeError('fetch failed');
      e.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      throw e;
    }
  });
  await assert.rejects(
    () => causeErrEng.runTurn({ account, sessionId: 's1', requestNodeId: 'n1', prompt: 'hi' }),
    err => err instanceof MuseProtocolUnavailableError && err.code === 'protocol_unreachable' &&
      err.submissionState === 'not_submitted' && err.promptSent === false
  );
});

test('WAL 持久化失败时不提前推进 lastSeq，且错误保留 rotatedOps 与 retainWal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-wal-seq-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const account = { id: 'a1', cookie_rev: 1, cookies: { hatch_sess: 's0' } };
  const eng = createMuseProtocolEngine(root, {
    token: TEST_TOKEN,
    fetchImpl: async (url, opts) => {
      const body = JSON.parse(opts.body);
      const turnDir = join(eng.ipcRoot, body.turnId);
      const line1 = JSON.stringify({
        type: 'cookies', seq: 1, requestUrl: 'https://muse.ai/api/session',
        setCookies: ['hatch_sess=s1; Path=/; Secure'], expectedCookieRev: 1
      });
      await writeFile(join(turnDir, 'cookies.ndjson'), `${line1}\n`);
      return new Response(`${line1}\n`, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    }
  });

  let callCount = 0;
  let caught = null;
  try {
    await eng.runTurn({
      account,
      sessionId: 'sess-1',
      requestNodeId: 'node-1',
      prompt: 'hi',
      onCookies: async () => {
        callCount++;
        throw new Error('disk full');
      }
    });
  } catch (err) {
    caught = err;
  }
  assert.equal(caught?.code, 'cookie_persistence_failed');
  assert.ok(Array.isArray(caught?.rotatedOps) && caught.rotatedOps.length === 1);
  assert.equal(eng.diagnostics().orphanCount, 1);
  assert.equal(callCount, 1, 'should not retry failing onCookies twice in the same runTurn catch');

  // Calling sweepOrphanDirs succeeds and replays seq=1 because WAL dir was retained.
  let replayed = 0;
  const swept = await eng.sweepOrphanDirs({
    onRecoveredCookies: async ({ rotatedOps }) => { replayed += rotatedOps.length; }
  });
  assert.equal(swept.recovered.length, 1);
  assert.equal(replayed, 1);
});

test('媒体工具：PNG/GIF/WebP/JPEG/MP4/WebM 宽高解析与音频魔数验证', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-media-dims-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // PNG 1x1
  const pngPath = join(root, 'a.png');
  await writeFile(pngPath, PNG_1X1);
  assert.deepEqual(await readImageDimensions(pngPath), { width: 1, height: 1 });
  const pngMeta = await validateDeliveredMedia(pngPath, { expectedKind: 'image' });
  assert.equal(pngMeta.width, 1);
  assert.equal(pngMeta.height, 1);

  // GIF 320x240
  const gifBuf = Buffer.from('GIF89a', 'ascii');
  const gifLsd = Buffer.alloc(4);
  gifLsd.writeUInt16LE(320, 0);
  gifLsd.writeUInt16LE(240, 2);
  const gifPath = join(root, 'a.gif');
  await writeFile(gifPath, Buffer.concat([gifBuf, gifLsd, Buffer.from([0, 0, 0, 0])]));
  assert.deepEqual(await readImageDimensions(gifPath), { width: 320, height: 240 });

  // WebP VP8L 64x48
  const vp8lPayload = Buffer.alloc(5);
  vp8lPayload[0] = 0x2f;
  vp8lPayload.writeUInt32LE((64 - 1) | ((48 - 1) << 14), 1);
  const webpHdr = Buffer.alloc(20);
  webpHdr.write('RIFF', 0, 'ascii');
  webpHdr.writeUInt32LE(4 + 8 + vp8lPayload.length + 1, 4);
  webpHdr.write('WEBP', 8, 'ascii');
  webpHdr.write('VP8L', 12, 'ascii');
  webpHdr.writeUInt32LE(vp8lPayload.length, 16);
  const webpPath = join(root, 'a.webp');
  await writeFile(webpPath, Buffer.concat([webpHdr, vp8lPayload, Buffer.from([0])]));
  assert.deepEqual(await readImageDimensions(webpPath), { width: 64, height: 48 });

  // JPEG SOF0 160x120
  const jpgBuf = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x78, 0x00, 0xa0, 0x01, 0x01, 0x11, 0x00, // SOF0: h=120, w=160
    0xff, 0xd9 // EOI
  ]);
  const jpgPath = join(root, 'a.jpg');
  await writeFile(jpgPath, jpgBuf);
  assert.deepEqual(await readImageDimensions(jpgPath), { width: 160, height: 120 });

  // MP4 with tkhd 1280x720
  const ftyp = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0); mvhd.write('mvhd', 4, 'ascii');
  mvhd.writeUInt32BE(1000, 20); mvhd.writeUInt32BE(5000, 24);
  const tkhd = Buffer.alloc(92);
  tkhd.writeUInt32BE(92, 0); tkhd.write('tkhd', 4, 'ascii');
  tkhd.writeUInt32BE(1280 << 16, 8 + 76);
  tkhd.writeUInt32BE(720 << 16, 8 + 80);
  const trak = Buffer.alloc(8 + tkhd.length);
  trak.writeUInt32BE(trak.length, 0); trak.write('trak', 4, 'ascii'); tkhd.copy(trak, 8);
  const moov = Buffer.alloc(8 + mvhd.length + trak.length);
  moov.writeUInt32BE(moov.length, 0); moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8); trak.copy(moov, 8 + mvhd.length);
  const mp4Path = join(root, 'v.mp4');
  await writeFile(mp4Path, Buffer.concat([ftyp, moov]));
  assert.deepEqual(await readVideoDimensions(mp4Path, 'video/mp4'), { width: 1280, height: 720 });
  const mp4Meta = await validateDeliveredMedia(mp4Path, { expectedKind: 'video' });
  assert.equal(mp4Meta.width, 1280);
  assert.equal(mp4Meta.height, 720);
  assert.equal(mp4Meta.duration, 5);

  // WebM EBML PixelWidth=640, PixelHeight=360
  const ebmlElem = (idBytes, payload) => {
    const len = payload.length;
    if (len >= 127) throw new Error('test helper only handles <127');
    return Buffer.concat([Buffer.from(idBytes), Buffer.from([0x80 | len]), payload]);
  };
  const pixW = ebmlElem([0xb0], Buffer.from([0x02, 0x80])); // 640
  const pixH = ebmlElem([0xba], Buffer.from([0x01, 0x68])); // 360
  const vidElem = ebmlElem([0xe0], Buffer.concat([pixW, pixH]));
  const trackEntry = ebmlElem([0xae], vidElem);
  const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], trackEntry);
  const docType = ebmlElem([0x42, 0x82], Buffer.from('webm', 'ascii'));
  const ebmlHdr = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], docType);
  const seg = ebmlElem([0x18, 0x53, 0x80, 0x67], tracks);
  const webmPath = join(root, 'v.webm');
  await writeFile(webmPath, Buffer.concat([ebmlHdr, seg]));
  assert.deepEqual(await readVideoDimensions(webmPath, 'video/webm'), { width: 640, height: 360 });

  // WebM audio delivered media
  const webmAudioMeta = await validateDeliveredMedia(webmPath, { expectedKind: 'audio', originalName: 'media-0123456789abcdef0123456789abcdef' });
  assert.equal(webmAudioMeta.type, 'audio');
  assert.equal(webmAudioMeta.mime, 'audio/webm');
  assert.equal(webmAudioMeta.ext, '.webm');

  // MP3 audio delivered media
  const mp3Path = join(root, 'sound.mp3');
  await writeFile(mp3Path, Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(16)]));
  const mp3Meta = await validateDeliveredMedia(mp3Path, { expectedKind: 'audio' });
  assert.equal(mp3Meta.type, 'audio');
  assert.equal(mp3Meta.mime, 'audio/mpeg');
  assert.equal(mp3Meta.ext, '.mp3');
  assert.equal(mp3Meta.width, null);
  assert.equal(mp3Meta.height, null);

  // Corrupt file returns { width: null, height: null } without throwing
  const badPath = join(root, 'bad.png');
  await writeFile(badPath, Buffer.from('not-an-image'));
  assert.deepEqual(await readImageDimensions(badPath), { width: null, height: null });
  assert.deepEqual(await readVideoDimensions(badPath, 'video/mp4'), { width: null, height: null });
});

test('手动同步可为带 ACK 的旧轮次恢复审批，查询失败撤销卡片，过期决定不可重放', async t => {
  const blocked = () => Object.assign(new Error('待核对审批'), { code: 'pending_approval', submissionState: 'submitted' });
  let failure = null;
  let decisions = 0;
  const f = await protocolReviewFixture(t, {
    async runTurn({ onProgress }) {
      onProgress({ stage: 'working', submissionState: 'submitted', ackMessageId: 'ack-test' });
      throw blocked();
    },
    async syncThread() { throw failure || blocked(); },
    async approval({ action }) {
      if (action) {
        decisions++;
        throw Object.assign(new Error('stale'), { code: 'approval_changed' });
      }
      return { snapshot: 'a'.repeat(64), call: 'b'.repeat(64), tool: 'read_file', target: 'workspace/a.txt' };
    }
  });
  const first = await f.send();
  assert.ok(first.messages.at(-1).approval);
  const saved = await f.read();
  const turn = saved.musePendingTurns[0];
  delete turn.sessionGen;
  delete turn.automaticApproval;
  delete turn.approval;
  saved.messages.at(-1).error = 'Muse 正在等待工具权限确认，当前未自动批准。';
  await writeFile(f.path, JSON.stringify(saved));
  assert.match((await f.chat.getThread(f.user, f.id)).thread.messages.at(-1).error, /此前未能确认/);
  const sync = () => f.chat.syncThread(f.user, f.id);
  const old = (await sync()).thread.messages.at(-1).approval;
  assert.ok(old.id);
  for (const code of ['approval_query_failed', 'approval_unrecognized']) {
    failure = Object.assign(new Error('暂时无法核实'), { code });
    const next = await sync();
    assert.equal(next.pendingApproval, false);
    assert.equal(next.pendingVerification, true);
    assert.equal(next.thread.messages.at(-1).approval, undefined);
  }
  failure = null;
  const card = (await sync()).thread.messages.at(-1).approval;
  assert.notEqual(old.id, card.id);
  const decide = id => f.chat.decideApproval(f.user, f.id, { id, action: 'allow_once' });
  await assert.rejects(decide(old.id), { status: 409 });
  assert.equal(decisions, 0);
  await assert.rejects(decide(card.id), { status: 409 });
  assert.equal((await sync()).pendingApproval, false);
  await assert.rejects(decide(card.id), { status: 409 });
  assert.equal(decisions, 1);
});

test('审批卡片只在会话结束运行时与通知状态一起发布', async t => {
  const f = await protocolReviewFixture(t, {
    async runTurn() {
      throw Object.assign(new Error('待审批'), { code: 'pending_approval', submissionState: 'submitted' });
    },
    async approval() {
      return { snapshot: 'a'.repeat(64), call: 'b'.repeat(64), tool: 'read_file', target: 'workspace/a.txt' };
    }
  });
  const record = f.chat.accounts.recordOutcome;
  let observed;
  f.chat.accounts.recordOutcome = async (id, update) => {
    if (update.note?.includes('核对后决定')) {
      observed = (await f.chat.getThread(f.user, f.id)).thread;
    }
    return record(id, update);
  };
  const final = await f.send();
  assert.equal(observed.status, 'running');
  assert.equal(observed.pendingApproval, false);
  assert.equal(observed.messages.at(-1).approval, undefined);
  assert.equal(final.status, 'idle');
  assert.equal(final.pendingApproval, true);
  assert.equal(final.messages.at(-1).approval.tool, 'read_file');
});

test('单轮联网手动审批支持10次，超限后保留官网核对入口并明确提示，不再误报审批已变化', async t => {
  const sessionId = randomUUID();
  const hex = n => n.toString(16).padStart(64, '0');
  const expiresAt = Date.parse('2026-12-24T16:15:00Z');
  let step = 1;
  let requestNodeId = null;
  let resolved = false;
  let decidedCalls = 0;
  let inspectCalls = 0;
  const makeNetworkError = n => Object.assign(new Error('Muse 正在等待联网授权，请及时到 Muse 官网核对。'), {
    code: 'pending_network_review',
    submissionState: 'submitted',
    networkApproval: {
      tool: 'network',
      target: `POST https://mcp.example.invalid/step/${n}`,
      sessionId,
      requestNodeId,
      expiresAt,
      snapshot: hex(n * 2 - 1),
      call: hex(n * 2)
    }
  });
  const f = await protocolReviewFixture(t, {
    async createSession() { return { sessionId }; },
    async runTurn({ requestNodeId: nodeId, onProgress }) {
      requestNodeId = nodeId;
      onProgress({ stage: 'working', submissionState: 'submitted', ackMessageId: 'ack-net-cap' });
      throw makeNetworkError(step);
    },
    async syncThread({ pendingRequests }) {
      if (resolved) {
        return { replies: pendingRequests.map(p => ({ requestNodeId: p.requestNodeId, text: '官网审批后已完成', media: [] })) };
      }
      throw makeNetworkError(step);
    },
    async approval({ action, snapshot }) {
      if (!action) {
        inspectCalls++;
        throw new Error('unexpected inspect');
      }
      assert.equal(snapshot, hex(step * 2 - 1));
      decidedCalls++;
      return { decided: true };
    }
  });

  let thread = await f.send();
  assert.equal(thread.pendingApproval, true);
  assert.equal(thread.upstreamReview, false);

  for (let i = 1; i <= 10; i++) {
    const card = thread.messages.at(-1).approval;
    assert.ok(card, `missing approval card at step ${i}`);
    assert.equal(card.tool, 'network');
    assert.equal(card.target, `POST https://mcp.example.invalid/step/${i}`);
    const decided = await f.chat.decideApproval(f.user, f.id, { id: card.id, action: 'allow_once' });
    assert.equal(decided.decided, true);

    if (i === 2) {
      // 未达上限前若上游仍返回同一 call，保持防重放语义（approval_changed）
      const replay = await f.chat.syncThread(f.user, f.id);
      assert.equal(replay.pendingApproval, false);
      assert.match(replay.approvalNotice, /审批已变化或已处理/);
    }

    step = i + 1;
    const synced = await f.chat.syncThread(f.user, f.id);
    thread = synced.thread;
    if (i < 10) {
      assert.equal(synced.pendingApproval, true, `step ${i + 1} should still produce local approval card`);
      assert.equal(thread.upstreamReview, false);
      assert.equal(thread.messages.at(-1).networkReview, undefined);
    } else {
      assert.equal(synced.pendingApproval, false);
      assert.equal(thread.upstreamReview, true);
      assert.equal(thread.messages.at(-1).approval, undefined);
      assert.deepEqual(thread.messages.at(-1).networkReview, {
        url: `https://muse.ai/thread/${sessionId}`,
        limitReached: true
      });
      assert.match(synced.approvalNotice, /已达上限.*官网核对/);
      assert.doesNotMatch(synced.approvalNotice, /审批已变化或已处理/);
      assert.equal(thread.messages.at(-1).error, synced.approvalNotice);
    }
  }

  assert.equal(decidedCalls, 10);
  assert.equal(inspectCalls, 0);

  // 重复点击同步仍保持超限官网核对状态，不会回退为审批已变化
  const repeat = await f.chat.syncThread(f.user, f.id);
  assert.equal(repeat.pendingApproval, false);
  assert.equal(repeat.thread.upstreamReview, true);
  assert.deepEqual(repeat.thread.messages.at(-1).networkReview, {
    url: `https://muse.ai/thread/${sessionId}`,
    limitReached: true
  });
  assert.match(repeat.approvalNotice, /已达上限.*官网核对/);

  // 在官网处理完后再次同步，清除核对入口并补回回复
  resolved = true;
  const done = await f.chat.syncThread(f.user, f.id);
  assert.equal(done.synced, true);
  assert.equal(done.pendingVerification, false);
  assert.equal(done.thread.upstreamReview, false);
  assert.equal(done.thread.messages.at(-1).networkReview, undefined);
  assert.equal(done.thread.messages.at(-1).text, '官网审批后已完成');
});

test('普通工具手动审批达10次上限后不再查询上游，保留待核对状态并引导去官网处理', async t => {
  const hex = n => n.toString(16).padStart(64, '0');
  let step = 1;
  let resolved = false;
  let inspectCalls = 0;
  let decideCalls = 0;
  const blocked = () => Object.assign(new Error('待核对审批'), { code: 'pending_approval', submissionState: 'submitted' });
  const f = await protocolReviewFixture(t, {
    async runTurn({ onProgress }) {
      onProgress({ stage: 'working', submissionState: 'submitted', ackMessageId: 'ack-tool-cap' });
      throw blocked();
    },
    async syncThread({ pendingRequests }) {
      if (resolved) {
        return { replies: pendingRequests.map(p => ({ requestNodeId: p.requestNodeId, text: '工具审批后完成', media: [] })) };
      }
      throw blocked();
    },
    async approval({ action }) {
      if (action) {
        decideCalls++;
        return { decided: true };
      }
      inspectCalls++;
      return {
        snapshot: hex(step * 2 - 1),
        call: hex(step * 2),
        tool: 'read_file',
        target: `workspace/file-${step}.txt`
      };
    }
  });

  let thread = await f.send();
  for (let i = 1; i <= 10; i++) {
    const card = thread.messages.at(-1).approval;
    assert.ok(card, `missing tool approval card at step ${i}`);
    await f.chat.decideApproval(f.user, f.id, { id: card.id, action: 'allow_once' });
    step = i + 1;
    const synced = await f.chat.syncThread(f.user, f.id);
    thread = synced.thread;
    if (i < 10) {
      assert.equal(synced.pendingApproval, true);
      assert.equal(thread.upstreamReview, false);
    } else {
      assert.equal(synced.pendingApproval, false);
      assert.equal(thread.upstreamReview, true);
      assert.equal(thread.messages.at(-1).approval, undefined);
      assert.equal(thread.messages.at(-1).networkReview, undefined);
      assert.match(synced.approvalNotice, /已达上限.*官网核对/);
      assert.equal(thread.messages.at(-1).error, synced.approvalNotice);
    }
  }
  assert.equal(decideCalls, 10);
  assert.equal(inspectCalls, 10);

  resolved = true;
  const done = await f.chat.syncThread(f.user, f.id);
  assert.equal(done.synced, true);
  assert.equal(done.thread.upstreamReview, false);
  assert.equal(done.thread.messages.at(-1).text, '工具审批后完成');
});
