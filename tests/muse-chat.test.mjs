import test from 'node:test';
import { skipBrowser, withBrowser } from './browser-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { createMuseChat } from '../muse-chat.mjs';
import { MuseAuthError } from '../muse-accounts.mjs';
import { MuseCancelledError, MuseGenerationError, MuseQuotaExhaustedError, museSideThreadUrl, parseMp4Duration, validateAttachment } from '../muse-media-utils.mjs';
import { attachMuseReferences, classifyPendingMediaReply, extractMuseReplyMedia, filterNewAttachments, waitForMuseReply } from './lib/local-chat-fixture.mjs';
import { HttpError } from '../storage.mjs';

const parent = resolve('test-results');
await mkdir(parent, { recursive: true });

// Minimal valid 1x1 PNG
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const WEBM_URL = new URL('./fixtures/flower.webm', import.meta.url);

function buildMp4DurationFixture(seconds) {
  const ftyp = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd.writeUInt32BE(1000, 20); // timescale
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 24); // duration
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);
  const mdat = Buffer.alloc(16);
  mdat.writeUInt32BE(16, 0);
  mdat.write('mdat', 4, 'ascii');
  return Buffer.concat([ftyp, mdat, moov]);
}

async function setup(t, driverImpl) {
  const root = await mkdtemp(join(parent, 'muse-chat-'));
  const sessionFetch = async url => {
    if (String(url).endsWith('/api/session')) {
      return Response.json({ status: 'assigned', vm_id: 'vm1', vm_state: 'RUNNING' });
    }
    return Response.json({ ok: true });
  };
  let app = await createApp({
    storageRoot: root,
    museChatDriver: driverImpl,
    museProtocolToken: '',
    museSessionFetch: sessionFetch
  });
  const start = async () => {
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
  };
  const stop = () => new Promise(done => {
    app.server.closeAllConnections?.();
    app.server.close(done);
  });
  await start();
  t.after(async () => {
    await stop();
    assert.ok(root.startsWith(parent + sep));
    await rm(root, { recursive: true, force: true });
  });

  const users = {};
  const cookies = {};
  for (const name of ['admin', 'member', 'other']) {
    users[name] = await app.auth.upsertByEmail(`${name}@musechat.test`, { nickname: name });
    cookies[name] = 'luma_session=' + (await app.auth.createSession(users[name].id)).token;
  }
  await app.auth.requestCreator(users.member.id, { social: { x: 'https://x.com/member' } });
  await app.auth.reviewCreator(users.member.id, { decision: 'approve', actorId: users.admin.id });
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
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, headers: res.headers, body: parsed };
  };

  return {
    root,
    users,
    http,
    base,
    cookies,
    get app() { return app; },
    async restart(nextDriver = driverImpl) {
      await stop();
      app = await createApp({
        storageRoot: root,
        museChatDriver: nextDriver,
        museProtocolToken: '',
        museSessionFetch: sessionFetch
      });
      await start();
    }
  };
}

async function waitTurnIdle(env, threadId, actor = 'member') {
  for (let i = 0; i < 60; i++) {
    const res = await env.http(`/api/muse-chat/threads/${threadId}`, { actor });
    if (res.body?.thread?.status !== 'running') return res.body;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for Muse turn');
}

test('Muse deletion accepts only a side-chat UUID at the official HTTPS origin', () => {
  const path = '/thread/' + randomUUID();
  assert.equal(museSideThreadUrl('https://muse.ai' + path + '?view=chat#copy').href, 'https://muse.ai' + path);
  assert.equal(museSideThreadUrl('https://muse.ai/thread/new'), null);
  assert.equal(museSideThreadUrl('https://muse.ai/'), null);
  assert.equal(museSideThreadUrl('https://muse.ai.invalid' + path), null);
  assert.equal(museSideThreadUrl('https://name@muse.ai' + path), null);
});

test('missing protocol credentials fail Muse operations and leave the website available', async t => {
  const env = await setup(t);
  assert.equal(env.app.museChat.driverKind, 'protocol');
  assert.equal((await env.app.museChat.protocolHealth()).mode, 'unconfigured');
  const imported = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST', body: { mode: 'batch', batchText: 'A | hatch_sess=offline-fixture' }
  });
  assert.equal(imported.status, 201);
  const path = '/api/admin/muse-chat/accounts/' + imported.body.accounts[0].id + '/test';
  const accId = imported.body.accounts[0].id;
  for (let i = 0; i < 2; i++) {
    const result = await env.http(path, { method: 'POST' });
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'protocol_unconfigured');
    assert.match(result.body.error, /协议服务令牌/);
    assert.equal((await env.app.museChat.accounts.getPublic(accId)).note, '');
    assert.equal((await env.http('/api/auth/me')).status, 200);
  }
});

test('Muse config, media deletion and account writes recheck admin authority inside the auth write lock', async t => {
  const env = await setup(t, {});
  const auth = env.app.auth;
  const lock = auth.withAuthLock.bind(auth);
  const check = auth.assertActiveAdmin.bind(auth);
  let active = true;
  t.mock.method(auth, 'assertActiveAdmin', async id => {
    if (active) return check(id);
    throw new HttpError(403, '此管理员已停用。');
  });
  t.mock.method(auth, 'withAuthLock', operation => lock(() => {
    active = false;
    return operation();
  }));
  const chat = env.app.museChat;
  const writes = [
    t.mock.method(chat, 'saveConfig'),
    t.mock.method(chat, 'deleteGeneratedMedia'),
    t.mock.method(chat.accounts, 'importAccounts'),
    t.mock.method(chat.accounts, 'updateAccount'),
    t.mock.method(chat.accounts, 'deleteAccount')
  ];
  const routes = [
    ['config', 'PUT', { enabled: true }],
    ['media/' + randomUUID() + '.png', 'DELETE'],
    ['accounts', 'POST', { mode: 'batch', batchText: 'A | hatch_sess=fixture-a' }],
    ['accounts/macc_123456789abc', 'PATCH', { label: 'fixture' }],
    ['accounts/macc_123456789abc', 'DELETE']
  ];
  for (const [path, method, body] of routes) {
    active = true;
    const response = await env.http('/api/admin/muse-chat/' + path, { method, body });
    assert.equal(response.status, 403, path);
    assert.equal(active, false, path);
  }
  for (const write of writes) assert.equal(write.mock.callCount(), 0);
  assert.equal(env.app.museChat.getConfig().enabled, false);
});

test('first-turn quota exhaustion keeps the old binding until the same thread can use a new account', async t => {
  const oldUrl = 'https://muse.ai/thread/' + randomUUID();
  const newUrl = 'https://muse.ai/thread/' + randomUUID();
  const turns = [];
  const env = await setup(t, { async runTurn({ account, threadUrl, onProgress }) {
    turns.push({ label: account.label, threadUrl });
    if (account.label === 'A1') {
      onProgress({ threadUrl: oldUrl });
      throw new MuseQuotaExhaustedError('fixture quota exhausted');
    }
    return { threadUrl: newUrl, text: 'fixture reply', media: [] };
  } });
  const user = env.users.member;
  await env.app.museChat.saveConfig({ enabled: true });
  const first = (await env.app.museChat.accounts.importAccounts({ mode: 'batch', batchText: 'A1 | hatch_sess=fixture-a' })).accounts[0];
  const thread = await env.app.museChat.createThread(user);
  const path = '/api/muse-chat/threads/' + thread.id;
  const send = () => env.http(path + '/messages', { actor: 'member', method: 'POST', body: { text: 'fixture' } });
  assert.equal((await send()).status, 202);
  const failed = (await waitTurnIdle(env, thread.id)).thread;
  assert.equal(failed.messages.at(-1).failureKind, 'quota');
  assert.equal((await send()).status, 503);
  const before = (await env.http(path, { actor: 'member' })).body.thread;
  assert.equal(before.accountId, first.id);
  assert.equal(before.museThreadUrl, oldUrl);

  // Older installations marked the same recoverable thread as unavailable.
  const oldThreadFile = join(env.root, 'muse-chat', 'threads', user.id, thread.id + '.json');
  await writeFile(oldThreadFile, JSON.stringify({ ...before, status: 'account_unavailable', unavailableReason: 'old fixture' }));
  await env.restart();
  const restored = (await env.http(path, { actor: 'member' })).body.thread;
  assert.equal(restored.status, 'idle');
  assert.equal(restored.museThreadUrl, oldUrl);
  await env.app.museChat.accounts.importAccounts({ mode: 'batch', batchText: 'A2 | hatch_sess=fixture-b' });
  assert.equal((await send()).status, 202);
  const completed = (await waitTurnIdle(env, thread.id)).thread;
  assert.equal(completed.messages.at(-1).stage, 'completed');
  assert.equal(completed.accountLabel, 'A2');
  assert.equal(completed.museThreadUrl, newUrl);
  assert.equal((await send()).status, 202);
  await waitTurnIdle(env, thread.id);
  assert.deepEqual(turns, [
    { label: 'A1', threadUrl: null },
    { label: 'A2', threadUrl: null },
    { label: 'A2', threadUrl: newUrl }
  ]);
});

test('Muse parallel turns follow scheduler perUser/total, isolate per-thread cancel, and preserve single-account mutex', async t => {
  const gates = new Map();
  let inflight = 0;
  let peakInflight = 0;
  const startedAccounts = [];
  const env = await setup(t, {
    async runTurn({ account, prompt, signal }) {
      inflight++;
      peakInflight = Math.max(peakInflight, inflight);
      startedAccounts.push(account.id);
      try {
        if (prompt.startsWith('HOLD:')) {
          const key = prompt.slice(5);
          await new Promise((resolve, reject) => {
            const onAbort = () => reject(new MuseCancelledError());
            if (signal?.aborted) return onAbort();
            signal?.addEventListener('abort', onAbort, { once: true });
            gates.set(key, () => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }
        return {
          text: `done:${prompt}:${account.id}`,
          threadUrl: `https://muse.ai/thread/t-${account.id}-${randomUUID()}`,
          media: []
        };
      } finally {
        inflight--;
      }
    }
  });
  const releaseAll = () => {
    for (const fn of gates.values()) fn();
    gates.clear();
  };
  t.after(releaseAll);
  const waitGate = async key => {
    for (let i = 0; i < 100; i++) {
      if (gates.has(key)) return;
      await delay(10);
    }
    throw new Error(`gate ${key} did not open`);
  };

  assert.equal((await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } })).status, 200);
  assert.equal((await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: {
      mode: 'batch',
      batchText: 'A | hatch_sess=fixture-a\nB | hatch_sess=fixture-b\nC | hatch_sess=fixture-c\nD | hatch_sess=fixture-d'
    }
  })).status, 201);

  const actor = env.users.member;
  const threads = await Promise.all([0, 1, 2, 3].map(() => env.app.museChat.createThread(actor)));
  const send = (id, text, who = 'member') => env.http('/api/muse-chat/threads/' + id + '/messages', {
    actor: who, method: 'POST', body: { text }
  });
  assert.equal((await send('mchat-' + randomUUID(), 'missing')).status, 404);

  // 1) perUser=1 still limits same user to 1 concurrent Muse turn even when total=4.
  assert.equal((await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 4, perUser: 1 } })).status, 200);
  const r1 = await Promise.all([send(threads[0].id, 'HOLD:p1a'), send(threads[1].id, 'HOLD:p1b')]);
  assert.deepEqual(r1.map(r => r.status).sort(), [202, 429]);
  assert.equal(r1.find(r => r.status === 429).body.code, 'user_busy');
  await waitGate(r1[0].status === 202 ? 'p1a' : 'p1b');
  releaseAll();
  for (const th of threads.slice(0, 2)) await waitTurnIdle(env, th.id);

  // 2) total=4, perUser=2 lets same user run 2 threads concurrently on 2 distinct accounts,
  //    rejects 3rd with 429 user_busy, rejects duplicate on running thread with 409 thread_busy,
  //    and cancelling one thread only aborts that thread.
  assert.equal((await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 4, perUser: 2 } })).status, 200);
  peakInflight = 0;
  startedAccounts.length = 0;
  const tA = await env.app.museChat.createThread(actor);
  const tB = await env.app.museChat.createThread(actor);
  const tC = await env.app.museChat.createThread(actor);
  const [resA, resB] = await Promise.all([send(tA.id, 'HOLD:p2a'), send(tB.id, 'HOLD:p2b')]);
  assert.equal(resA.status, 202);
  assert.equal(resB.status, 202);
  await Promise.all([waitGate('p2a'), waitGate('p2b')]);
  assert.equal(peakInflight, 2);
  assert.equal(new Set(startedAccounts).size, 2);

  const dupSameThread = await send(tA.id, 'dup');
  assert.equal(dupSameThread.status, 409);
  assert.equal(dupSameThread.body.code, 'thread_busy');

  const thirdUserTurn = await send(tC.id, 'third');
  assert.equal(thirdUserTurn.status, 429);
  assert.equal(thirdUserTurn.body.code, 'user_busy');

  assert.equal((await env.http(`/api/muse-chat/threads/${tA.id}/cancel`, { actor: 'member', method: 'POST', body: {} })).status, 200);
  const tAAfterCancel = await waitTurnIdle(env, tA.id);
  assert.equal(tAAfterCancel.thread.messages.at(-1).stage, 'cancelled');
  const tBStillRunning = await env.http(`/api/muse-chat/threads/${tB.id}`, { actor: 'member' });
  assert.equal(tBStillRunning.body.thread.status, 'running');
  gates.get('p2b')?.();
  const tBAfterDone = await waitTurnIdle(env, tB.id);
  assert.equal(tBAfterDone.thread.messages.at(-1).stage, 'completed');

  // 3) total=4, perUser=4 allows 4-way parallel turns across 4 distinct pool accounts.
  assert.equal((await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 4, perUser: 4 } })).status, 200);
  peakInflight = 0;
  startedAccounts.length = 0;
  const four = await Promise.all([0, 1, 2, 3].map(() => env.app.museChat.createThread(actor)));
  const res4 = await Promise.all(four.map((th, i) => send(th.id, `HOLD:p4_${i}`)));
  assert.deepEqual(res4.map(r => r.status), [202, 202, 202, 202]);
  await Promise.all([0, 1, 2, 3].map(i => waitGate(`p4_${i}`)));
  assert.equal(peakInflight, 4);
  assert.equal(new Set(startedAccounts).size, 4);
  releaseAll();
  for (const th of four) await waitTurnIdle(env, th.id);

  // 4) Single-account mutex still blocks two threads bound to the SAME Muse account (409 account_busy).
  const boundAccountId = (await env.http(`/api/muse-chat/threads/${four[0].id}`, { actor: 'member' })).body.thread.accountId;
  const allAccounts = (await env.http('/api/admin/muse-chat/accounts')).body.accounts;
  for (const acc of allAccounts) {
    if (acc.id !== boundAccountId) {
      assert.equal((await env.http(`/api/admin/muse-chat/accounts/${acc.id}`, { method: 'PATCH', body: { enabled: false } })).status, 200);
    }
  }
  const sameAccThread = await env.app.museChat.createThread(actor);
  assert.equal((await send(sameAccThread.id, 'bind-same')).status, 202);
  const sameBound = await waitTurnIdle(env, sameAccThread.id);
  assert.equal(sameBound.thread.accountId, boundAccountId);
  for (const acc of allAccounts) {
    if (acc.id !== boundAccountId) {
      assert.equal((await env.http(`/api/admin/muse-chat/accounts/${acc.id}`, { method: 'PATCH', body: { enabled: true } })).status, 200);
    }
  }
  assert.equal((await send(four[0].id, 'HOLD:same_acc')).status, 202);
  await waitGate('same_acc');
  const busySameAcc = await send(sameAccThread.id, 'blocked-same-acc');
  assert.equal(busySameAcc.status, 409);
  assert.equal(busySameAcc.body.code, 'account_busy');
  releaseAll();
  await waitTurnIdle(env, four[0].id);
});

test('reference PDFs retain UTF-8 and ASCII filenames and their original bytes', async t => {
  const env = await setup(t, { async runTurn() { return { text: 'done', media: [] }; } });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' });
  const thread = await chat.createThread(env.users.member);
  const body = new FormData();
  const contents = '%PDF-1.4\n%%EOF\n';
  const names = ['参考.pdf', 'reference.pdf'];
  body.append('metadata', JSON.stringify({ text: 'fixture' }));
  for (const name of names) body.append('files', new File([contents], name, { type: 'application/pdf' }));
  const accepted = await env.http('/api/muse-chat/threads/' + thread.id + '/messages', { actor: 'member', method: 'POST', body });
  assert.equal(accepted.status, 202);
  const attachments = accepted.body.userMessage.attachments;
  assert.equal(attachments.length, 2);
  for (const [i, attachment] of attachments.entries()) {
    const download = await env.http(attachment.url, { actor: 'member' });
    assert.equal(download.status, 200);
    const disposition = download.headers.get('content-disposition');
    assert.match(disposition, /^attachment; filename="[a-z_.]+";/i);
    assert.equal(decodeURIComponent(disposition.split("filename*=UTF-8''")[1]), names[i]);
    assert.equal(download.body, contents);
  }
  await waitTurnIdle(env, thread.id);
});

test('Muse accepts private file references without serving arbitrary content inline', async t => {
  let received;
  const env = await setup(t, { async runTurn({ attachments }) {
    received = await Promise.all(attachments.map(async a => [a.name, await readFile(a.path)]));
    return { text: 'done', media: [] };
  } });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' });
  const thread = await chat.createThread(env.users.member);
  const files = [
    ['分镜.md', 'text/markdown', '# 场景'],
    ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'PK\x03\x04sheet'],
    ['notes.zip', 'application/zip', 'PK\x03\x04archive'],
    ['diagram.svg', 'image/svg+xml', '<svg></svg>'],
    ['source.html', 'text/html', '<html>sample</html>'],
    ['no-extension', '', 'text']
  ];
  const body = new FormData();
  body.append('metadata', JSON.stringify({ text: '' }));
  for (const [name, type, data] of files) body.append('files', new File([data], name, { type }));
  const res = await env.http('/api/muse-chat/threads/' + thread.id + '/messages', { actor: 'member', method: 'POST', body });
  assert.equal(res.status, 202);
  await waitTurnIdle(env, thread.id);
  assert.deepEqual(received, files.map(([name, , data]) => [name, Buffer.from(data)]));
  await env.restart();
  assert.equal(env.app.museChat.listGeneratedMedia('', 1).total, 0);
  for (const [i, att] of res.body.userMessage.attachments.entries()) {
    assert.equal(att.type, 'document');
    const r = await env.http(att.url, { actor: 'member' });
    assert.equal(r.body, files[i][2]);
    assert.equal(r.headers.get('content-type'), 'application/octet-stream');
    assert.match(r.headers.get('content-disposition'), /^attachment;/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await env.http(att.url, { actor: 'other' })).status, 404);
  }
});

test('Muse file picker and browser handoff preserve mixed references at desktop and mobile widths', {
  timeout: 20_000, skip: skipBrowser
}, async t => {
  const env = await setup(t, { async runTurn() { return { text: 'ok', media: [] }; } });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' });
  const thread = await chat.createThread(env.users.member);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.navigate', { url: env.base() + '/#muse-chat/' + thread.id });
    await until(() => page.js('!!document.querySelector("[data-mc-file-input]")').catch(() => false), 'file picker missing');
    for (const width of [1280, 390]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: width < 500 });
      const state = await page.js(`(() => {
        const input = document.querySelector('[data-mc-file-input]');
        const dt = new DataTransfer();
        dt.items.add(new File(['text'], '参考.md', {type: 'text/markdown'}));
        input.files = dt.files;
        input.dispatchEvent(new Event('change'));
        const name = document.querySelector('.mc-pending-info strong').textContent;
        document.querySelector('.mc-pending-remove').click();
        return [input.accept, input.multiple, name, document.documentElement.scrollWidth <= innerWidth];
      })()`);
      assert.deepEqual(state, ['', true, '参考.md', true]);
    }
    await page.js(`document.body.innerHTML = '<form><textarea></textarea><input type="file" multiple></form>';
      document.querySelector('input').onchange = e => {
        for (const file of e.target.files) {
          const b = document.createElement('button');
          b.ariaLabel = 'Remove ' + file.name;
          e.target.form.append(b);
        }
      }`);
    const refs = [];
    for (const [i, name] of ['../参考.csv', '参考.csv', 'data.json'].entries()) {
      const path = join(env.root, i + '.bin');
      await writeFile(path, String(i));
      refs.push({ name, path });
    }
    await attachMuseReferences(page, join(env.root, 'refs'), refs);
    const got = await page.js('Promise.all([...document.querySelector("input").files].map(async f => [f.name, await f.text()]))', { awaitPromise: true });
    assert.deepEqual(got, [['参考.csv', '0'], ['参考.csv', '1'], ['data.json', '2']]);
  });
});

test('quota interruption preserves rotated cookies and restart reconciles media exactly once', async t => {
  const driver = { async runTurn() {
    const downloadDir = await mkdtemp(join(parent, 'muse-quota-delivery-'));
    const tempPath = join(downloadDir, 'image.png');
    await writeFile(tempPath, PNG_BYTES);
    return { media: [{ tempPath, mime: 'image/png' }], downloadDir, rotatedCookies: { hatch_sess: 'fixture-rotated' } };
  } };
  const env = await setup(t, driver);
  const user = env.users.member;
  await env.app.museChat.saveConfig({ enabled: true });
  const accounts = env.app.museChat.accounts;
  const account = (await accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' })).accounts[0];
  const thread = await env.app.museChat.createThread(user);
  const threadFile = id => join(env.root, 'muse-chat', 'threads', user.id, id + '.json');
  const quota = env.app.museChat.quota;
  const settle = quota.recordTurnUsage.bind(quota);
  let charged;
  const afterCharge = new Promise(resolve => { charged = resolve; });
  t.mock.method(quota, 'recordTurnUsage', async (...args) => {
    await settle(...args);
    charged();
    throw new Error('simulated interruption after quota write');
  });
  await env.app.museChat.sendMessage(user, thread.id, { text: 'fixture' });
  await afterCharge;
  for (let i = 0; i < 60 && accounts.isBusy(account.id); i++) await delay(20);
  assert.equal(accounts.isBusy(account.id), false);
  assert.equal((await accounts.getInternal(account.id)).cookies.hatch_sess, 'fixture-rotated');
  const saved = JSON.parse(await readFile(threadFile(thread.id), 'utf8'));
  assert.equal(saved.messages.at(-1).stage, 'completed');
  assert.ok(saved.messages.at(-1).pendingQuotaDate);
  assert.equal(saved.messages.at(-1).attachments.length, 1);

  // A pre-fix interrupted round could leave only a ledger entry on disk.
  const old = await env.app.museChat.createThread(user);
  const turnId = 'mturn-' + randomUUID();
  const acceptedDate = (await quota.checkBeforeTurn(user.id)).acceptedDate;
  await settle(user.id, { turnId, threadId: old.id, acceptedDate, images: 1 });
  await writeFile(threadFile(old.id), JSON.stringify({
    ...old, status: 'running', activeTurnId: turnId,
    messages: [{ id: 'msg-' + randomUUID(), turnId, role: 'assistant', stage: 'extracting', createdAt: Date.now(), attachments: [] }]
  }));

  for (let restart = 0; restart < 2; restart++) {
    await env.restart();
    const recovered = await env.app.museChat.getThread(user, thread.id);
    const reply = recovered.thread.messages.at(-1);
    assert.equal(reply.stage, 'completed');
    assert.equal(reply.pendingQuotaDate, undefined);
    assert.equal((await env.http(reply.attachments[0].url, { actor: 'member' })).status, 200);
    assert.equal(recovered.quota.image.used, 1);
    const interrupted = await env.app.museChat.getThread(user, old.id);
    assert.equal(interrupted.thread.messages.at(-1).stage, 'failed');
    assert.equal(interrupted.quota.image.used, 1);
    assert.equal((await env.app.museChat.accounts.getInternal(account.id)).cookies.hatch_sess, 'fixture-rotated');
  }
});

test('terminal polling waits for the account outcome and releases the next Muse turn', async t => {
  const env = await setup(t, { async runTurn() { return { text: 'Fixture reply', media: [] }; } });
  const chat = env.app.museChat;
  const user = env.users.member;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' });
  const thread = await chat.createThread(user);
  let entered;
  let release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const save = chat.accounts.recordOutcome.bind(chat.accounts);
  t.mock.method(chat.accounts, 'recordOutcome', async (...args) => {
    entered();
    await gate;
    return save(...args);
  });
  try {
    await chat.sendMessage(user, thread.id, { text: 'First turn' });
    await started;
    const polling = chat.getThread(user, thread.id);
    const pending = Symbol();
    assert.equal(await Promise.race([polling, delay(50, pending)]), pending);
    release();
    assert.equal((await polling).thread.status, 'idle');
    await chat.sendMessage(user, thread.id, { text: 'Next turn' });
    await waitTurnIdle(env, thread.id);
  } finally {
    release();
  }
});

test('Muse downloads only this turn’s file cards, including ZIP, menu and direct downloads', {
  timeout: 30_000, skip: skipBrowser
}, async t => {
  const root = await mkdtemp(join(parent, 'muse-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: root });
    await page.js(`(() => {
      document.body.innerHTML = '<main><div class="hatch-chat-groupable-bubble chat-user-bubble">new</div></main>';
      const main = document.querySelector('main');
      const add = (key, name, content) => {
        const box = document.createElement('div');
        box.dataset.testid = 'hatch-chat-attachment-presentation-file';
        const card = document.createElement('span');
        card.dataset.testid = 'hatch-chat-file-card-' + key;
        card.innerHTML = '<img alt="icon">下载文件';
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([content]));
        link.download = name;
        box.append(key === 'direct' ? link : card);
        main.append(box);
        card.onclick = () => {
          const editor = document.createElement('div');
          editor.dataset.testid = 'hatch-file-editor';
          const button = (type, fn) => {
            const b = document.createElement('button');
            b.dataset.testid = 'hatch-file-editor-' + type;
            b.textContent = type;
            b.onclick = fn;
            editor.append(b);
          };
          button('close', () => editor.remove());
          button('delete', () => { document.body.dataset.deleted = 'true'; });
          if (key === 'menu') button('more-actions', () => button('download', () => link.click()));
          else button('unsupported-download', () => link.click());
          main.append(editor);
        };
        return box;
      };
      add('old', 'old.zip', 'old').dataset.lumaBaseline = '1';
      add('user', 'sent.pdf', 'sent').className = 'chat-user-bubble';
      const archive = add('${Buffer.from('/temp/有声版.zip').toString('hex')}', 'download', 'PK\\x03\\x04zip');
      const card = archive.firstElementChild;
      archive.textContent = '有声版 ZIP';
      setTimeout(() => archive.replaceChildren(card), 700);
      add('menu', '记录.csv', 'a,b');
      add('direct', '记录.csv', 'c,d');
      add('video', '演示.mp4', '1234ftypisom');
    })()`);
    const reply = await waitForMuseReply(page, {
      baseUserCount: 0, baseAgentCount: 0, baselineSrcs: new Set(), timeoutMs: 6500
    });
    assert.equal(reply.lastText, '');
    assert.equal(reply.finalAtts.length, 4);
    const cards = [...reply.finalAtts];
    cards.splice(1, 0, { fileCard: 'removed' });
    const { media, missing } = await extractMuseReplyMedia(page, cards, root, { signal: AbortSignal.timeout(18000) });
    assert.equal(missing, 1);
    assert.deepEqual(media.map(m => m.name), ['有声版.zip', '记录.csv', '记录.csv', '演示.mp4']);
    assert.deepEqual(await Promise.all(media.map(m => readFile(m.tempPath, 'utf8'))), ['PK\x03\x04zip', 'a,b', 'c,d', '1234ftypisom']);
    assert.deepEqual(media.map(m => m.type), ['document', 'document', 'document', 'video']);
    assert.equal(media.at(-1).mime, 'video/mp4');
    for (const item of media) {
      assert.equal(item.sha256, createHash('sha256').update(await readFile(item.tempPath)).digest('hex'));
    }
    assert.equal(await page.js('!!document.querySelector("[data-testid=hatch-file-editor]") || !!document.body.dataset.deleted'), false);
  });
});

test('Muse extracts a repeated current-turn file link once and leaves an inline attachment marker', {
  timeout: 25_000, skip: skipBrowser
}, async t => {
  const root = await mkdtemp(join(parent, 'muse-duplicate-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: root });
    const build = await page.js(`(() => {
      document.body.innerHTML = '<main><div class="hatch-chat-groupable-bubble chat-user-bubble" data-luma-baseline>old</div><div id="old"></div><div class="hatch-chat-groupable-bubble chat-user-bubble">new</div><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg"><p>重新导出了 MP4。</p><p id="reply">也可以点这个链接打开：。</p></div></main>';
      window.clicked = [];
      const src = URL.createObjectURL(new Blob(['1234ftypisom']));
      const append = (key, target, label, other) => {
        const box = document.createElement('span');
        box.dataset.testid = 'hatch-chat-attachment-presentation-file';
        const a = document.createElement('a');
        a.href = src;
        a.download = 'clip.mp4';
        a.textContent = label;
        a.onclick = () => { window.clicked.push(key); };
        if (other) {
          a.download = 'other.mp4';
          a.textContent = 'another name';
        }
        box.append(a);
        if (target.id === 'reply') target.insertBefore(box, target.lastChild.splitText(target.lastChild.length - 1));
        else target.append(box);
        return box;
      };
      const main = document.querySelector('main');
      append('history', document.querySelector('#old'), 'old');
      append('inline', document.querySelector('#reply'), 'video');
      append('duplicate', main, 'duplicate');
      const ambiguous = append('ambiguous', main, 'other', true);
      ambiguous.remove();  // A conflicting control appears only between poll and extraction.
      window.insertConflict = () => main.append(ambiguous);
      window.insertSameVideo = (first, alias = false) => {
        const videoBox = document.createElement('div');
        videoBox.dataset.testid = 'hatch-chat-attachment-presentation-video';
        const v = document.createElement('video');
        v.src = alias ? URL.createObjectURL(new Blob(['1234ftypisom'])) : src;
        videoBox.append(v);
        if (first) main.insertBefore(videoBox, document.querySelector('.hatch-agent-bubble-bg'));
        else main.append(videoBox);
        window.removeSameVideo = () => videoBox.remove();
      };
      const ref = document.createElement('a');
      ref.textContent = '外部说明';
      ref.href = 'https://example.invalid/instructions';
      document.querySelector('#reply').append(' ', ref);
      return true;
    })()`);
    assert.equal(build, true);
    const reply = await waitForMuseReply(page, {
      baseUserCount: 1, baseAgentCount: 0, baselineSrcs: new Set(), timeoutMs: 7000
    });
    assert.equal(reply.finalAtts.length, 1);
    assert.match(reply.lastText, /链接打开：【Muse 附件】。 \[外部说明\]\(https:\/\/example\.invalid\/instructions\)/);
    const delivered = await extractMuseReplyMedia(page, reply.finalAtts, root, { baseUserCount: 1, signal: AbortSignal.timeout(6500) });
    assert.equal(delivered.missing, 0);
    assert.equal(delivered.media.length, 1);
    assert.equal(delivered.media[0].mime, 'video/mp4');
    assert.equal(await readFile(delivered.media[0].tempPath, 'utf8'), '1234ftypisom');
    assert.deepEqual(await page.js('window.clicked'), ['inline']);
    for (const first of [false, true]) {
      await page.js(`window.insertSameVideo(${first})`);
      const mixed = await waitForMuseReply(page, {
        baseUserCount: 1, baseAgentCount: 0, baselineSrcs: new Set(), timeoutMs: 6000
      });
      assert.equal(mixed.finalAtts.length, 1);
      await page.js('window.removeSameVideo()');
    }
    await page.js('window.insertSameVideo(false, true)');
    const aliases = await waitForMuseReply(page, {
      baseUserCount: 1, baseAgentCount: 0, baselineSrcs: new Set(), timeoutMs: 6000
    });
    assert.equal(aliases.finalAtts.length, 2);
    const uniqueMedia = await extractMuseReplyMedia(page, aliases.finalAtts, root, { baseUserCount: 1, signal: AbortSignal.timeout(9000) });
    assert.equal(uniqueMedia.media.length, 1);
    assert.equal(uniqueMedia.missing, 0);
    await page.js('window.removeSameVideo(); window.clicked = []; window.insertConflict()');
    const ambiguous = await extractMuseReplyMedia(page, reply.finalAtts, root, { baseUserCount: 1, signal: AbortSignal.timeout(4500) });
    assert.equal(ambiguous.missing, 1);
    assert.deepEqual(ambiguous.missingByStage, { file_control: 1 });
    assert.equal(ambiguous.media.length, 0);
    assert.deepEqual(await page.js('window.clicked'), []);
  });
});

test('Muse media download binds its generated anchor name, ignoring unrelated files and events', async t => {
  const root = await mkdtemp(join(parent, 'muse-expected-download-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = buildMp4DurationFixture(5);
  let onEvent;
  let pickedName;
  const page = {
    onEvent(fn) { onEvent = fn; return () => { onEvent = null; }; },
    async js(source) {
      const match = /a\.download = '([0-9a-f-]{36})'/.exec(source);
      assert.ok(match, 'expected controlled video anchor');
      pickedName = match[1] + '.mp4';
      // Simulate a background browser file arriving in the same polling batch.
      await writeFile(join(root, 'downloads.htm'), Buffer.from('Cr24 fixture browser package'));
      await writeFile(join(root, 'unrelated.mp4'), buildMp4DurationFixture(12));
      onEvent({ method: 'Page.downloadWillBegin', params: { guid: 'unrelated', suggestedFilename: 'unrelated.mp4' } });
      onEvent({ method: 'Page.downloadProgress', params: { guid: 'unrelated', state: 'completed' } });
      await writeFile(join(root, pickedName), bytes);
      return 'anchor';
    }
  };
  const { media, missing } = await extractMuseReplyMedia(page, [{ tid: 'video', src: 'blob:fixture', vSrc: 'blob:fixture' }], root, {
    signal: AbortSignal.timeout(7000)
  });
  assert.equal(missing, 0);
  assert.equal(media.length, 1);
  assert.equal(media[0].tempPath, join(root, pickedName));
  assert.deepEqual(await readFile(media[0].tempPath), bytes);
  assert.equal(media[0].duration, 5);
});

test('Muse native download correlates CDP filenames and ignores background packages without events', async t => {
  for (const withEvents of [false, true]) {
    const root = await mkdtemp(join(parent, 'muse-native-download-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bytes = buildMp4DurationFixture(5);
    const filename = '交付成片.mp4';
    let emit;
    const page = {
      onEvent(fn) { emit = fn; return () => { emit = null; }; },
      async js(source) {
        assert.ok(source.includes('const matches ='));
        await writeFile(join(root, 'downloads.htm'), Buffer.from('Cr24 fixture browser package'));
        await writeFile(join(root, filename), bytes);
        if (withEvents) {
          await writeFile(join(root, 'unrelated.mp4'), buildMp4DurationFixture(10));
          emit({ method: 'Browser.downloadWillBegin', params: { guid: 'native-artifact', suggestedFilename: filename } });
          emit({ method: 'Browser.downloadProgress', params: { guid: 'native-artifact', state: 'completed' } });
        }
        return 'direct';
      }
    };
    const out = await extractMuseReplyMedia(page, [{ fileCard: 'fixture-direct' }], root, { signal: AbortSignal.timeout(6500) });
    assert.equal(out.missing, 0, JSON.stringify(out.missingByStage));
    assert.equal(out.media.length, 1);
    assert.equal(out.media[0].name, filename);
    assert.equal(out.media[0].type, 'video');
    assert.deepEqual(await readFile(out.media[0].tempPath), bytes);
  }
});

test('Muse waits for a delayed attachment after a resend, but completes ordinary text promptly', {
  timeout: 28_000, skip: skipBrowser
}, async t => {
  const root = await mkdtemp(join(parent, 'muse-late-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { MUSE_PAGE_INIT_JS } = await import('./lib/local-chat-fixture.mjs');
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    await page.js(MUSE_PAGE_INIT_JS);
    const opts = { baseUserCount: 0, baseAgentCount: 0, baselineSrcs: new Set(), timeoutMs: 7000 };
    const setReply = text => page.js(`(text => {
      document.body.innerHTML = '<main><div class="hatch-chat-groupable-bubble chat-user-bubble">new</div><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg"></div></main>';
      document.querySelector('.hatch-agent-bubble-bg').textContent = text;
    })(${JSON.stringify(text)})`);
    await setReply('这是普通文字回复。');
    assert.deepEqual((await waitForMuseReply(page, opts)).finalAtts, []);
    await setReply('在这里，刚才那条可能没显示出来，我重新发一次。');
    await page.js(`setTimeout(() => {
      const box = document.createElement('span');
      box.dataset.testid = 'hatch-chat-attachment-presentation-file';
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['1234ftypisom']));
      a.download = 'delayed.mp4';
      a.textContent = 'delayed';
      box.append(a);
      document.querySelector('main').append(box);
    }, 6200)`);
    const reply = await waitForMuseReply(page, { ...opts, timeoutMs: 15500 });
    assert.match(reply.lastText, /重新发一次/);
    assert.equal(reply.finalAtts.length, 1);
  });
});

test('classifyPendingMediaReply distinguishes in-progress bubbles, artifact resends, and terminal replies', () => {
  assert.equal(classifyPendingMediaReply('清晨海面这段我来生成，先确认一下可用的视频工具。'), 'in_progress');
  assert.equal(classifyPendingMediaReply('正在为您生成这段海边日出短视频。'), 'in_progress');
  assert.equal(classifyPendingMediaReply('直接为你生成这段 5 秒海边日出视频。'), 'in_progress');
  assert.equal(classifyPendingMediaReply('好的，给你生成这段日出视频。'), 'in_progress');
  assert.equal(classifyPendingMediaReply('正在为您生成，请稍等。'), 'in_progress');
  assert.equal(classifyPendingMediaReply('好的，正在处理中。'), 'in_progress');
  assert.equal(classifyPendingMediaReply("I'm generating the video for you now."), 'in_progress');
  assert.equal(classifyPendingMediaReply('Let me check available video tools first.'), 'in_progress');
  assert.equal(classifyPendingMediaReply('在这里，刚才那条可能没显示出来，我重新发一次。'), 'artifact_pending');
  assert.equal(classifyPendingMediaReply('视频已经生成好了。'), 'artifact_pending');

  // Terminal / refusal / ordinary / structured replies must not hold the reply open.
  assert.equal(classifyPendingMediaReply('这是普通文字回复。'), null);
  assert.equal(classifyPendingMediaReply('清晨海面这段我来生成，先确认一下可用的视频工具。\n\n抱歉，视频生成服务在您当前地区暂不可用。'), null);
  assert.equal(classifyPendingMediaReply('您希望这段视频是什么风格和时长？'), null);
  assert.equal(classifyPendingMediaReply('正在为您准备视频工具，请先提供画面描述。'), null);
  assert.equal(classifyPendingMediaReply('我可以帮您生成视频和图片。'), null);
  assert.equal(classifyPendingMediaReply('我可以帮你生成视频和图片。'), null);
  assert.equal(classifyPendingMediaReply('直接为你生成这段视频的拍摄脚本。'), null);
  assert.equal(classifyPendingMediaReply('- 正在生成视频：示例步骤\n- 导出成片'), null);
  assert.equal(classifyPendingMediaReply('```js\n// generating video\n```'), null);
  assert.equal(classifyPendingMediaReply('无法为您生成该视频，请检查参数。'), null);
  assert.equal(classifyPendingMediaReply('根据这张 18 秒分镜，我来为你生成这支《黄昏便利店》短片 — 先确认生成方式，马上开做。'), 'in_progress');
  assert.equal(classifyPendingMediaReply('好，这次我已经把你补齐的 **12 格分镜图、女主参考表、紫禁城雪景设定图** 一起提交生成了。\n\n会严格按 12 格顺序走。\n\n生成结果一回来我就发你；如果服务还是被地区限制拦下，我也会直接告诉你，不会再让你白等。'), 'in_progress');
  assert.equal(classifyPendingMediaReply('在生成，还没结束。\n\n已经跑了大约 5 分钟，目前没有报错，也还没有成片返回。你不用一直等在这里，结果一出来我会直接把视频发到这个对话里。'), 'in_progress');
  assert.equal(classifyPendingMediaReply('已经完成了 ✅ 就是上面那支 18 秒成片，我再发一次方便你打开。'), 'artifact_pending');
  assert.equal(classifyPendingMediaReply('没有在运行了，已经生成完了。刚才那条可能没显示出来，我重新发你一次。\n\n这是封面。\n\n这是 45 秒成片，12 个镜头齐全，约 4.9 MB。\n\n这次能看到吗？'), 'artifact_pending');
  assert.equal(classifyPendingMediaReply('抱歉，刚才那组图可能没正常显示。我重新转成 JPG 再发一次。\n\n这是 12 格分镜图。'), 'artifact_pending');
});

test('Muse waits through an in-progress media bubble until the clip arrives, and exits promptly on refusal', {
  timeout: 30_000, skip: skipBrowser
}, async t => {
  const root = await mkdtemp(join(parent, 'muse-in-progress-bubble-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { MUSE_PAGE_INIT_JS } = await import('./lib/local-chat-fixture.mjs');
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    await page.js(MUSE_PAGE_INIT_JS);
    const setBubbles = texts => page.js(`(texts => {
      const main = document.createElement('main');
      const u = document.createElement('div');
      u.className = 'hatch-chat-groupable-bubble chat-user-bubble';
      u.textContent = '帮我生成一个海边日出短视频';
      main.append(u);
      for (const t of texts) {
        const b = document.createElement('div');
        b.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
        b.textContent = t;
        main.append(b);
      }
      document.body.innerHTML = '';
      document.body.append(main);
    })(${JSON.stringify(texts)})`);

    // 1. Intermediate Chinese bubble stays open past ordinary quiet window until 2nd bubble + mp4 appear.
    await setBubbles(['清晨海面这段我来生成，先确认一下可用的视频工具。']);
    await page.js(`setTimeout(() => {
      const main = document.querySelector('main');
      const b2 = document.createElement('div');
      b2.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
      b2.textContent = '海边日出短视频已完成。';
      main.append(b2);
      const box = document.createElement('span');
      box.dataset.testid = 'hatch-chat-attachment-presentation-file';
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['1234ftypisom']));
      a.download = 'sunrise.mp4';
      a.textContent = 'sunrise';
      box.append(a);
      main.append(box);
    }, 6200)`);
    const reply = await waitForMuseReply(page, {
      baseUserCount: 0, baseAgentCount: 0, baselineSrcs: new Set(), timeoutMs: 15_500
    });
    assert.match(reply.lastText, /先确认一下可用的视频工具/);
    assert.match(reply.lastText, /已完成/);
    assert.equal(reply.finalAtts.length, 1);

    // 2. If a refusal bubble follows an in-progress bubble, exit immediately on the normal stable window.
    await setBubbles(['正在为您生成这段海边日出短视频。']);
    await page.js(`setTimeout(() => {
      const b2 = document.createElement('div');
      b2.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
      b2.textContent = '抱歉，视频生成服务在您当前地区暂不可用。';
      document.querySelector('main').append(b2);
    }, 1000)`);
    const startedAt = Date.now();
    const refused = await waitForMuseReply(page, {
      baseUserCount: 0, baseAgentCount: 0, baselineSrcs: new Set(),
      timeoutMs: 12_000, inProgressMediaGraceMs: 120_000
    });
    const elapsedMs = Date.now() - startedAt;
    assert.match(refused.lastText, /暂不可用/);
    assert.equal(refused.finalAtts.length, 0);
    assert.ok(elapsedMs < 11_000, `expected refusal to finish promptly, took ${elapsedMs}ms`);
  });
});

test('Muse composer sends plain messages and stale client options cannot override quota failover', {
  timeout: 20_000, skip: skipBrowser
}, async t => {
  const turns = [];
  const env = await setup(t, { async runTurn(options) {
    turns.push({ id: options.account.id, prompt: options.prompt, hasFlag: Object.hasOwn(options, 'singleAttempt') });
    if (turns.length === 1) {
      const err = new MuseQuotaExhaustedError();
      err.promptSent = true;
      throw err;
    }
    return { text: 'Mock normal reply.', media: [] };
  } });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true, memoryIsolationGuard: false });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'Trial A | hatch_sess=trial-a\nTrial B | hatch_sess=trial-b' });
  const thread = await chat.createThread(env.users.member);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.navigate', { url: env.base() + '/#muse-chat/' + thread.id });
    await until(() => page.js('!document.querySelector("[data-mc-send]").disabled').catch(() => false), 'composer did not load');
    for (const width of [1280, 390]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: width < 500 });
      assert.equal(await page.js('!!document.querySelector("[data-mc-single-attempt]")'), false);
      assert.equal(await page.js('document.querySelector("[data-mc-send]").getClientRects().length > 0'), true);
    }
    await page.js(`(() => {
      const realFetch = window.fetch;
      window.sentMessages = [];
      window.fetch = (url, opts) => {
        if (opts?.method === 'POST' && String(url).endsWith('/messages')) {
          const message = JSON.parse(opts.body);
          window.sentMessages.push(message);
          // Simulate a previously loaded client at the HTTP boundary.
          opts = { ...opts, body: JSON.stringify({ ...message, singleAttempt: true }) };
        }
        return realFetch(url, opts);
      };
      document.querySelector("[data-mc-input]").value = "Normal turn";
      document.querySelector("[data-mc-send]").click();
    })()`);
    await until(() => turns.length > 0, 'message not sent');
    const done = await waitTurnIdle(env, thread.id);
    assert.equal(done.thread.messages.at(-1).stage, 'completed');
    assert.deepEqual(await page.js('window.sentMessages'), [{ text: 'Normal turn', skillIds: [] }]);
    assert.equal(turns.length, 2);
    assert.notEqual(turns[0].id, turns[1].id);
    assert.ok(turns.every(turn => turn.prompt === 'Normal turn' && !turn.hasFlag));
  });
});

test('Muse file replies use the owner download route after restart without changing media quotas', async t => {
  const bytes = Buffer.from('PK\x03\x04fixture');
  const env = await setup(t, { async runTurn() {
    const tempPath = join(env.root, 'result.zip');
    await writeFile(tempPath, bytes);
    return { text: '已打包', media: [{ type: 'document', tempPath, name: '../有声版.zip', mime: 'application/zip' }] };
  } });
  const chat = env.app.museChat;
  const user = env.users.member;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' });
  const thread = await chat.createThread(user);
  await chat.sendMessage(user, thread.id, { text: 'ZIP' });
  await waitTurnIdle(env, thread.id);
  await env.restart();
  const saved = await env.app.museChat.getThread(user, thread.id);
  const msg = saved.thread.messages.at(-1);
  const att = msg.attachments[0];
  assert.equal(att.name, '有声版.zip');
  assert.equal(att.type, 'document');
  assert.equal(saved.quota.image.used, 0);
  assert.equal(saved.quota.video.used, 0);
  assert.equal(env.app.museChat.listGeneratedMedia('', 1).total, 0);
  const response = await fetch(env.base() + att.url, { headers: { cookie: env.cookies.member, range: 'bytes=0-3' } });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(0, 4));
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(decodeURIComponent(response.headers.get('content-disposition').split("filename*=UTF-8''")[1]), att.name);
  assert.equal((await env.http(att.url, { actor: 'other' })).status, 404);
  await assert.rejects(env.app.museChat.saveAttachmentToGeneration(user, thread.id, {
    messageId: msg.id, attachmentId: att.id
  }), err => err.status === 415);
});

test('Muse reply download works at desktop and mobile widths in Chromium', {
  timeout: 20_000, skip: skipBrowser
}, async t => {
  const env = await setup(t, { async runTurn() {
    const tempPath = join(env.root, 'sample.bin');
    await writeFile(tempPath, 'first,second\n1,2');
    return { media: [{ type: 'document', tempPath, name: '测试数据.csv' }] };
  } });
  const chat = env.app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' });
  const thread = await chat.createThread(env.users.member);
  await chat.sendMessage(env.users.member, thread.id, { text: 'csv' });
  await waitTurnIdle(env, thread.id);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.navigate', { url: env.base() + '/#muse-chat/' + thread.id });
    await until(() => page.js('!!document.querySelector(".is-assistant a[download]")').catch(() => false), 'download missing');
    for (const width of [1280, 390]) {
      const folder = join(env.root, 'download-' + width);
      await mkdir(folder);
      await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder });
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: width < 500 });
      const state = await page.js(`(() => {
        const link = document.querySelector('.is-assistant a[download]');
        link.click();
        return [link.download, link.innerText.includes('下载'), document.documentElement.scrollWidth <= innerWidth,
          document.querySelector('.is-assistant .mc-usage-note').innerText];
      })()`);
      assert.deepEqual(state, ['测试数据.csv', true, true, '文件下载不扣图片或视频额度']);
      const body = await until(() => readFile(join(folder, '测试数据.csv'), 'utf8').catch(() => null), 'file was not saved');
      assert.equal(body, 'first,second\n1,2');
    }
  });
});

test('Muse reply ignores status panel tasks and saves each video behind a poster in Chromium', {
  timeout: 25_000,
  skip: skipBrowser
}, async t => {
  const root = await mkdtemp(join(parent, 'muse-preview-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: root });
    const bytes = await readFile(WEBM_URL);
    await page.js(`(() => {
      document.body.innerHTML = '<div data-hatch-status-panel-card><button aria-label="Stop task"></button></div>'
        + '<main><div class="hatch-chat-groupable-bubble chat-user-bubble" data-luma-baseline="1">old</div>'
        + '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-luma-baseline="1">旧回复</div>'
        + '<div data-testid="hatch-chat-attachment-presentation-video"><div data-hatch-video-wrapper="true"><img src="blob:old"></div></div>'
        + '<div class="hatch-chat-groupable-bubble chat-user-bubble">user</div>'
        + '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">预览</div>'
        + '<div data-testid="hatch-chat-attachment-presentation-video"></div>'
        + '<div data-testid="hatch-chat-attachment-presentation-file"><img src="data:image/png;base64,${PNG_BYTES.toString('base64')}">打包.zip</div>'
        + '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">完成</div>'
        + '<form><textarea></textarea><button hidden aria-label="Stop"></button></form></main>';
      const bytes = Uint8Array.from(atob('${bytes.toString('base64')}'), c => c.charCodeAt(0));
      for (let i = 0; i < 2; i++) {
        const card = document.createElement('div');
        card.setAttribute('role', 'button');
        card.dataset.hatchVideoWrapper = 'true';
        card.dataset.hatchVideoReady = 'false';
        card.dataset.hatchThreadMedia = 'video';
        const img = document.createElement('img');
        img.src = URL.createObjectURL(new Blob([Uint8Array.from(atob('${PNG_BYTES.toString('base64')}'), c => c.charCodeAt(0))], { type: 'image/png' }));
        card.dataset.hatchVideoPoster = img.src;
        card.append(img);
        card.onclick = () => {
          const dlg = document.createElement('dialog');
          const video = document.createElement('video');
          video.src = URL.createObjectURL(new Blob([bytes, new Uint8Array([i])], { type: 'video/webm' }));
          dlg.setAttribute('role', 'dialog');
          dlg.append(video);
          if (i === 1) {
            const original = video.src;
            video.src = img.src;
            const cards = ['View neighbor.mp4', 'View target.mp4'].map((label, index) => {
              const b = document.createElement('button');
              b.ariaLabel = label;
              b.ariaCurrent = String(index === 1);
              b.onclick = () => {
                for (const item of cards) item.ariaCurrent = String(item === b);
                video.src = index ? original : URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
              };
              dlg.append(b);
              return b;
            });
          }
          document.body.append(dlg);
          dlg.showModal();
          dlg.onkeydown = e => {
            if (e.key === 'Escape') {
              URL.revokeObjectURL(video.src);
              dlg.remove();
            }
          };
        };
        document.querySelectorAll('[data-testid$="-video"]')[1].append(card);
      }
    })()`);
    const reply = await waitForMuseReply(page, {
      // One earlier exchange has already scrolled out of the DOM.
      baseUserCount: 2, baseAgentCount: 2, baselineSrcs: new Set(), timeoutMs: 6000
    });
    assert.equal(reply.lastText, '预览\n\n【Muse 文件：打包.zip，未找到下载入口】\n\n完成');
    assert.equal(reply.finalAtts.length, 2);
    const { media, missing } = await extractMuseReplyMedia(page, reply.finalAtts, root);
    assert.equal(missing, 0);
    assert.equal(media.length, 2);
    for (const [i, item] of media.entries()) {
      assert.equal(item.mime, 'video/webm');
      assert.ok(item.duration > 0);
      assert.deepEqual(await readFile(item.tempPath), Buffer.concat([bytes, Buffer.from([i])]));
    }
    assert.equal(await page.js('document.querySelectorAll("dialog").length'), 0);
    await page.js(`document.querySelector('form button').hidden = false;
      document.querySelector('form button').onclick = e => { e.preventDefault(); window.cancelled = 'reply'; };
      document.querySelector('[aria-label="Stop task"]').onclick = () => { window.cancelled = 'task'; };`);
    const options = { baseUserCount: 2, baseAgentCount: 2, baselineSrcs: new Set(), timeoutMs: 3500 };
    await assert.rejects(waitForMuseReply(page, options), /等待 Muse 完整回复超时/);
    await assert.rejects(waitForMuseReply(page, { ...options, signal: AbortSignal.abort() }), MuseCancelledError);
    assert.equal(await page.js('window.cancelled'), 'reply');
  });
});

test('Muse reply keeps delivered video and charges only its duration when another preview expires', async t => {
  const bytes = buildMp4DurationFixture(14);
  const env = await setup(t, { async runTurn() {
    const downloadDir = await mkdtemp(join(parent, 'muse-partial-'));
    const page = { async js() { return false; } };
    const expired = { previewVideo: true, previewIndex: 1, src: 'blob:expired' };
    const result = await extractMuseReplyMedia(page, [expired], downloadDir);
    const tempPath = join(downloadDir, 'clip.mp4');
    await writeFile(tempPath, bytes);
    result.media.push({ tempPath, mime: 'video/mp4' });
    return { ...result, text: '两段成片', downloadDir };
  } });
  const chat = env.app.museChat;
  const user = env.users.member;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' });
  const thread = await chat.createThread(user);
  await chat.sendMessage(user, thread.id, { text: 'fixture' });
  const { thread: saved, quota } = await waitTurnIdle(env, thread.id);
  const reply = saved.messages.at(-1);
  assert.equal(reply.text, '两段成片');
  assert.equal(reply.stage, 'completed');
  assert.match(reply.error, /1 个 Muse 附件未能读取/);
  assert.equal(reply.attachments.length, 1);
  assert.equal(quota.image.used, 0);
  assert.equal(quota.video.used, 2);
  const url = reply.attachments[0].url;
  const range = await fetch(env.base() + url, { headers: { cookie: env.cookies.member, range: 'bytes=0-15' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(0, 16));
  assert.equal((await env.http(url, { actor: 'other' })).status, 404);
});

test('Muse reply timeout retains partial text while an upstream video is still pending', async () => {
  const text = 'The video is still rendering.';
  const video = { tid: 'hatch-chat-attachment-presentation-video', src: 'blob:placeholder' };
  let pending = true;
  const page = {
    async js(source) {
      if (source.startsWith('(function(baseAgentCount,')) {
        return JSON.stringify({ totalBubbles: 1, text, hasStop: false });
      }
      if (source.startsWith('(function(baseUserCount)')) return JSON.stringify(pending ? [video] : []);
      return '';
    }
  };
  const patches = [];
  const options = { baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, onProgress: patch => patches.push(patch) };
  await assert.rejects(waitForMuseReply(page, { ...options, timeoutMs: 350 }), /等待 Muse 完整回复超时/);
  assert.deepEqual(patches.at(-1), { stage: 'timed_out', text });
  pending = false;
  assert.deepEqual((await waitForMuseReply(page, { ...options, timeoutMs: 6500 })).finalAtts, []);
});


test('a delayed Muse send leaves the newly selected thread and its draft intact in Chromium', {
  timeout: 15_000,
  skip: skipBrowser
}, async t => {
  const env = await setup(t, { async runTurn() {
    const tempPath = join(env.root, 'reference.png');
    await writeFile(tempPath, PNG_BYTES);
    return { text: 'Fixture reply', media: [{ tempPath, mime: 'image/png' }] };
  } });
  const chat = env.app.museChat;
  const user = env.users.member;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a' });
  const first = await chat.createThread(user, { title: 'Fixture A' });
  const second = await chat.createThread(user, { title: 'Fixture B' });
  let release;
  let entered = false;
  const gate = new Promise(resolve => { release = resolve; });
  const send = chat.sendMessage.bind(chat);
  t.mock.method(chat, 'sendMessage', async (...args) => {
    entered = true;
    await gate;
    return send(...args);
  });
  try {
    await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
      await page.send('Page.navigate', { url: env.base() + '/' });
      await until(() => page.js('document.querySelector(\'[data-view="muse-chat"]\')?.hidden === false').catch(() => false),
        'signed-in navigation did not load');
      await page.js('location.hash = ' + JSON.stringify('#muse-chat/' + first.id));
      await until(() => page.js('Boolean(document.querySelector("[data-mc-input]")) && document.querySelector(".mc-main")?.innerText.includes("Fixture A")').catch(() => false),
        'initial thread did not render');
      await page.js('document.querySelector("[data-mc-input]").value="Send in A"; document.querySelector("[data-mc-send]").click()');
      await until(() => entered, 'send did not reach the server');
      await page.js('document.querySelector(' + JSON.stringify('[data-mc-select="' + second.id + '"]') + ').click()');
      await until(() => page.js('document.querySelector(".mc-main")?.innerText.includes("Fixture B")'),
        'the newly selected thread did not render');
      await page.js('const input = document.querySelector("[data-mc-input]"); input.value="Draft for B"; input.dispatchEvent(new Event("input", { bubbles: true }))');
      release();
      await waitTurnIdle(env, first.id);
      await until(() => page.js('!document.querySelector("[data-mc-send]").disabled'), 'send response was not handled');
      const current = await page.js('({ hash: location.hash, header: document.querySelector(".mc-main").innerText, draft: document.querySelector("[data-mc-input]").value })');
      assert.equal(current.hash, '#muse-chat/' + second.id);
      assert.match(current.header, /Fixture B/);
      assert.equal(current.draft, 'Draft for B');
      const select = id => page.js('document.querySelector(' + JSON.stringify('[data-mc-select="' + id + '"]') + ').click()');
      await select(first.id);
      await until(() => page.js('!!document.querySelector(".mc-media-actions button:last-child")'), 'missing media');
      await page.js(`window.originalFetch=window.fetch;
        window.fetch=async (url,options)=>{
          const res=await window.originalFetch(url,options);
          if(String(url).includes('/muse-chat/media/')) await new Promise(resolve=>window.resumeRef=resolve);
          return res;
        };
        document.querySelector('.mc-media-actions button:last-child').click()`);
      await until(() => page.js('!!window.resumeRef'), 'reference not requested');
      await select(second.id);
      await until(() => page.js('document.querySelector(".mc-main")?.innerText.includes("Fixture B")'), 'second thread');
      await page.js('window.fetch=window.originalFetch;window.resumeRef()');
      await delay(100);
      assert.equal(await page.js('document.querySelectorAll(".mc-pending-item").length'), 0);
    });
  } finally {
    release();
  }
});

test('deleting a Muse thread removes it locally first and records the bound account’s remote result', { timeout: 8000 }, async t => {
  const started = new Map();
  const gate = {};
  gate.promise = new Promise(resolve => { gate.release = resolve; });
  t.after(() => gate.release());
  let fixtureAccountId;
  let env;
  const pathFor = id => join(env.root, 'muse-chat', 'threads', env.users.member.id, `${id}.json`);
  const byRemoteUrl = new Map();
  const errors = new Set();
  const driver = {
    async deleteThread({ account, threadUrl }) {
      started.set(threadUrl, (started.get(threadUrl) || 0) + 1);
      assert.equal(account.id, fixtureAccountId);
      const id = byRemoteUrl.get(threadUrl);
      assert.ok(id);
      await assert.rejects(stat(pathFor(id)), { code: 'ENOENT' });
      await gate.promise;
      if (errors.has(threadUrl)) throw Object.assign(new Error('private diagnostic sentinel'), { code: 'delete_not_verified' });
    },
    async close() {}
  };
  env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const imported = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST', body: { mode: 'single', label: 'Deletion fixture', cookieText: ['hatch', 'sess'].join('_') + '=isolated-fixture' }
  });
  assert.equal(imported.status, 201);
  fixtureAccountId = (await env.app.museChat.accounts.list()).accounts[0].id;
  const create = async (bound = true) => {
    const thread = await env.app.museChat.createThread(env.users.member, {});
    if (!bound) return thread;
    Object.assign(thread, {
      museThreadUrl: 'https://muse.ai/thread/' + randomUUID(),
      accountId: fixtureAccountId,
      accountLabel: 'Deletion fixture'
    });
    await writeFile(pathFor(thread.id), JSON.stringify(thread));
    byRemoteUrl.set(thread.museThreadUrl, thread.id);
    return thread;
  };
  const route = thread => '/api/muse-chat/threads/' + thread.id;
  const deleteLocal = (thread, actor = 'member') => env.http(route(thread), { actor, method: 'DELETE' });
  const runs = async () => (await env.http('/api/admin/muse-chat/runs')).body.items;
  const waitRecord = async (id, status) => {
    for (let i = 0; i < 70; i++) {
      const item = (await runs()).find(run => run.threadId === id && run.status === status);
      if (item) return item;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`expected deletion record ${status}`);
  };
  const draft = await create(false);
  assert.equal((await deleteLocal(draft)).status, 200);
  assert.deepEqual(await runs(), []);

  const success = await create();
  assert.equal((await deleteLocal(success, 'other')).status, 404);
  const removed = await deleteLocal(success);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { deleted: success.id });
  assert.equal((await env.http(route(success), { actor: 'member' })).status, 404);
  await waitRecord(success.id, 'running');
  gate.release();
  await waitRecord(success.id, 'completed');
  assert.equal(started.get(success.museThreadUrl), 1);

  const failure = await create();
  errors.add(failure.museThreadUrl);
  assert.deepEqual((await deleteLocal(failure)).body, { deleted: failure.id });
  const failed = await waitRecord(failure.id, 'failed');
  assert.equal(failed.kind, 'thread_delete');
  assert.match(failed.reason, /删除结果无法确认/);
  assert.equal(failed.accountLabel, 'Deletion fixture');
  assert.equal(failed.remoteThreadId, new URL(failure.museThreadUrl).pathname.slice('/thread/'.length));
  assert.doesNotMatch(JSON.stringify(failed), /private diagnostic sentinel|https:\/\/muse\.ai/);
  assert.equal((await env.http(route(failure), { actor: 'member' })).status, 404);

  const pending = await create();
  const interrupted = await create();
  const kept = await create();
  const queue = thread => env.app.museChat.operations.queueDeletion(
    'mdelete-' + thread.id.slice('mchat-'.length), thread, Date.now()
  );
  await queue(pending);
  const interruptedRun = await queue(interrupted);
  await env.app.museChat.operations.updateDeletion(interruptedRun, { pending: false });
  await queue(kept);
  await rm(pathFor(pending.id));
  await rm(pathFor(interrupted.id));
  await env.restart();
  await waitRecord(pending.id, 'completed');
  assert.match((await waitRecord(interrupted.id, 'failed')).reason, /重启/);
  await waitRecord(kept.id, 'cancelled');
  assert.equal((await env.http(route(kept), { actor: 'member' })).status, 200);
  assert.equal(started.get(pending.museThreadUrl), 1);
  assert.equal(started.has(interrupted.museThreadUrl), false);
  assert.equal(started.has(kept.museThreadUrl), false);
});

test('validateAttachment checks magic bytes, rejects forged MIME/HTML, and streams MP4/WebM duration <= 120s', async t => {
  const root = await mkdtemp(join(parent, 'muse-att-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const htmlFile = join(root, 'bad.png');
  await writeFile(htmlFile, '<html><script>alert(1)</script></html>');
  await assert.rejects(validateAttachment(htmlFile, 'image/png', 'bad.png'), err => err.status === 415);
  await assert.rejects(validateAttachment(htmlFile, 'application/octet-stream', 'bad.png'), err => err.status === 415);

  const pdfFile = join(root, 'spec.pdf');
  await writeFile(pdfFile, '%PDF-1.7\n1 0 obj\n<<>>\nendobj');
  await assert.rejects(validateAttachment(pdfFile, 'image/png', 'spec.png'), err => err.status === 415);
  const okPdf = await validateAttachment(pdfFile, 'application/pdf', 'spec.pdf');
  assert.equal(okPdf.kind, 'document');
  assert.equal(okPdf.mime, 'application/pdf');

  const webmFile = join(root, 'clip.webm');
  await writeFile(webmFile, await readFile(WEBM_URL));
  const okWebm = await validateAttachment(webmFile, 'video/webm', 'clip.webm');
  assert.equal(okWebm.kind, 'video');
  assert.ok(okWebm.duration > 0 && okWebm.duration <= 120);

  const longMp4 = join(root, 'long.mp4');
  await writeFile(longMp4, buildMp4DurationFixture(180));
  const fh = await open(longMp4, 'r');
  try {
    assert.equal(await parseMp4Duration(fh, (await stat(longMp4)).size), 180);
  } finally {
    await fh.close();
  }
  await assert.rejects(validateAttachment(longMp4, 'video/mp4', 'long.mp4'), err => err.status === 400);
});

test('service gate, verbatim multi-turn pinned account, LRU rotation, pre-send failover and 409 busy', async t => {
  const calls = [];
  let failFirstWithAuth = true;
  let holdResolve = null;

  const driver = {
    async runTurn({ account, threadUrl, expectedBubbleCount, prompt, attachments, onProgress }) {
      calls.push({ accountId: account.id, label: account.label, threadUrl, expectedBubbleCount, prompt, attCount: attachments.length });
      if (failFirstWithAuth) {
        failFirstWithAuth = false;
        const err = new MuseAuthError('cookie 失效');
        err.promptSent = false;
        throw err;
      }
      if (prompt === 'HOLD_BUSY') {
        await new Promise(resolve => { holdResolve = resolve; });
      }
      const nextUrl = threadUrl || `https://muse.ai/thread/t-${account.id}`;
      onProgress?.({ threadUrl: nextUrl, stage: 'streaming', text: '生成中...' });
      const stageDir = await mkdtemp(join(parent, 'muse-stage-'));
      const imgPath = join(stageDir, 'out.png');
      await writeFile(imgPath, PNG_BYTES);
      return {
        threadUrl: nextUrl,
        text: `原样回复: ${prompt}`,
        museBubbleCount: (expectedBubbleCount || 0) + 1,
        media: [{ tempPath: imgPath, mime: 'image/png', name: 'out.png', width: 1024, height: 1024, sha256: createHash('sha256').update(PNG_BYTES).digest('hex') }],
        rotatedCookies: { hatch_sess: 'rotated_' + account.id },
        downloadDir: stageDir
      };
    },
    async testAccount() { return { ok: true, note: 'ok' }; },
    async close() {}
  };

  const env = await setup(t, driver);

  // Cross-origin write is 403.
  assert.equal((await env.http('/api/admin/muse-chat/config', {
    method: 'PUT',
    body: { enabled: true },
    headers: { origin: 'http://evil.test' }
  })).status, 403);

  // Disabled service blocks member (403) while admin can use it.
  assert.equal((await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).status, 403);
  assert.equal((await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } })).status, 200);

  // Import 2 accounts.
  const imp = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'batch', batchText: '一号 | hatch_sess=s1\n二号 | hatch_sess=s2' }
  });
  assert.equal(imp.status, 201);
  assert.equal(imp.body.added, 2);

  // Keep scheduler perUser=1 with total=2 so member is still capped at 1 concurrent turn.
  await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 2, perUser: 1 } });

  // Thread 1: Turn 1 fails pre-send on first account, fails over to second account, binds account + threadUrl.
  const t1 = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;
  const longPrompt = 'A'.repeat(40_000); // > 32,000 chars!
  const form1 = new FormData();
  form1.set('metadata', JSON.stringify({ text: longPrompt }));
  form1.append('files', new File([PNG_BYTES], 'ref.png', { type: 'image/png' }));
  const m1 = await env.http(`/api/muse-chat/threads/${t1.id}/messages`, { actor: 'member', method: 'POST', body: form1 });
  assert.equal(m1.status, 202);
  const done1 = await waitTurnIdle(env, t1.id, 'member');
  assert.equal(done1.thread.messages[1].stage, 'completed');
  assert.equal(done1.thread.messages[1].text, `原样回复: ${longPrompt}`);
  assert.equal(done1.thread.museThreadUrl, `https://muse.ai/thread/t-${done1.thread.accountId}`);
  const pinnedAccountId = done1.thread.accountId;

  // Version conditional polling returns unchanged: true when version matches.
  const pollUnchanged = await env.http(`/api/muse-chat/threads/${t1.id}?version=${done1.thread.version}`, { actor: 'member' });
  assert.equal(pollUnchanged.body.unchanged, true);

  // Thread 1 Turn 2: stays pinned to same accountId & threadUrl & passes expectedBubbleCount=1.
  await env.http(`/api/muse-chat/threads/${t1.id}/messages`, { actor: 'member', method: 'POST', body: { text: '继续第二轮' } });
  const done2 = await waitTurnIdle(env, t1.id, 'member');
  assert.equal(done2.thread.accountId, pinnedAccountId);
  assert.equal(calls[calls.length - 1].threadUrl, done1.thread.museThreadUrl);
  assert.equal(calls[calls.length - 1].expectedBubbleCount, 1);

  // Thread 2 (by other user) while Thread 1 is holding pinnedAccountId -> admin re-enables account 1 or checks 409 account_busy.
  // First mark failed account back ok for rotation test, then test busy & per-user cap.
  const accList = (await env.http('/api/admin/muse-chat/accounts')).body.accounts;
  const deadAcc = accList.find(a => a.id !== pinnedAccountId);
  await env.http(`/api/admin/muse-chat/accounts/${deadAcc.id}`, { method: 'PATCH', body: { cookieText: 'hatch_sess=s1_new' } });

  // Thread 2 picks the OTHER healthy account (LRU rotation).
  const t2 = (await env.http('/api/muse-chat/threads', { actor: 'other', method: 'POST', body: {} })).body.thread;
  await env.http(`/api/muse-chat/threads/${t2.id}/messages`, { actor: 'other', method: 'POST', body: { text: '新任务轮询' } });
  const t2Done = await waitTurnIdle(env, t2.id, 'other');
  assert.equal(t2Done.thread.accountId, deadAcc.id);

  // Hold pinnedAccountId busy on Thread 1 and verify:
  // 1) member cannot start another concurrent turn on Thread 3 (per-user fixed 1 -> 429 user_busy)
  // 2) deleting running Thread 1 -> 409 thread_busy
  await env.http(`/api/muse-chat/threads/${t1.id}/messages`, { actor: 'member', method: 'POST', body: { text: 'HOLD_BUSY' } });
  const t3 = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;
  const userBusyRes = await env.http(`/api/muse-chat/threads/${t3.id}/messages`, { actor: 'member', method: 'POST', body: { text: '并发拦截' } });
  assert.equal(userBusyRes.status, 429);
  assert.equal(userBusyRes.body.code, 'user_busy');

  const delRunning = await env.http(`/api/muse-chat/threads/${t1.id}`, { actor: 'member', method: 'DELETE' });
  assert.equal(delRunning.status, 409);

  holdResolve?.();
  await waitTurnIdle(env, t1.id, 'member');
});

test('media ownership, admin retention across deletion and restart, and save-generation to works', async t => {
  let cancelHold = null;
  const driver = {
    async runTurn({ prompt, signal, onProgress }) {
      if (prompt === 'WAIT_CANCEL') {
        onProgress?.({ threadUrl: 'https://muse.ai/thread/t-cancel', stage: 'streaming', text: '正在生成中' });
        await new Promise((resolve, reject) => {
          cancelHold = resolve;
          signal.addEventListener('abort', () => reject(new MuseCancelledError()), { once: true });
        });
      }
      const stageDir = await mkdtemp(join(parent, 'muse-stage-'));
      const imgPath = join(stageDir, 'pic.png');
      const vidPath = join(stageDir, 'vid.webm');
      await writeFile(imgPath, PNG_BYTES);
      await writeFile(vidPath, await readFile(WEBM_URL));
      return {
        threadUrl: 'https://muse.ai/thread/t-media',
        text: '图和视频已生成',
        museBubbleCount: 1,
        media: [
          { tempPath: imgPath, mime: 'image/png', name: 'pic.png', width: 1200, height: 800, sha256: 'h1' },
          { tempPath: vidPath, mime: 'video/webm', name: 'vid.webm', width: 640, height: 360, duration: 2, sha256: 'h2' }
        ],
        downloadDir: stageDir
      };
    },
    async testAccount() { return { ok: true, note: 'ok' }; },
    async close() {}
  };

  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  await env.http('/api/admin/muse-chat/accounts', { method: 'POST', body: { mode: 'single', label: 'M1', cookieText: 'hatch_sess=sm1' } });

  const thread = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;
  const form = new FormData();
  form.set('metadata', JSON.stringify({ text: '' })); // attachment-only turn
  form.append('files', new File([Buffer.from('%PDF-1.7\n')], 'doc.pdf', { type: 'application/pdf' }));
  await env.http(`/api/muse-chat/threads/${thread.id}/messages`, { actor: 'member', method: 'POST', body: form });
  const done = await waitTurnIdle(env, thread.id, 'member');

  const userPdfAtt = done.thread.messages[0].attachments[0];
  const imgAtt = done.thread.messages[1].attachments.find(a => a.type === 'image');
  const vidAtt = done.thread.messages[1].attachments.find(a => a.type === 'video');
  assert.ok(imgAtt && vidAtt);

  // Private media: owner OK (Range + CSP + attachment on PDF), admin/other get 404.
  const pdfRes = await fetch(env.base() + userPdfAtt.url, { headers: { cookie: env.cookies.member } });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.match(pdfRes.headers.get('content-disposition') || '', /^attachment;/);
  await pdfRes.body?.cancel();

  const vidRange = await fetch(env.base() + vidAtt.url, { headers: { cookie: env.cookies.member, range: 'bytes=0-15' } });
  assert.equal(vidRange.status, 206);
  assert.equal((await vidRange.arrayBuffer()).byteLength, 16);

  const adminRead = await fetch(env.base() + imgAtt.url, { headers: { cookie: env.cookies.admin } });
  assert.equal(adminRead.status, 404);
  await adminRead.body?.cancel();

  const library = '/api/admin/muse-chat/media';
  const runs = '/api/admin/muse-chat/runs';
  const imagePath = `${library}/${imgAtt.id}`;
  const videoPath = `${library}/${vidAtt.id}`;
  const originalPath = id => join(env.root, 'muse-chat', 'media', id);
  assert.equal((await env.http(library, { actor: null })).status, 401);
  assert.equal((await env.http(runs, { actor: 'member' })).status, 403);
  assert.equal((await env.http(imagePath, { actor: 'member' })).status, 403);
  assert.equal((await env.http(imagePath, { method: 'DELETE' })).status, 409);
  const listedMedia = await env.http(library + '?type=video');
  assert.deepEqual(listedMedia.body.items.map(item => item.id), [vidAtt.id]);
  assert.equal(listedMedia.body.items[0].inUse, true);
  const run = (await env.http(runs + '?status=completed')).body.items[0];
  assert.equal(run.accountLabel, 'M1');
  assert.equal(run.userId, env.users.member.id);
  assert.equal(run.images, 1);
  assert.equal(run.videos, 1);
  assert.equal(Object.hasOwn(run, 'text'), false);
  const adminRange = await fetch(env.base() + videoPath, { headers: { cookie: env.cookies.admin, range: 'bytes=0-15' } });
  assert.equal(adminRange.status, 206);
  assert.deepEqual(Buffer.from(await adminRange.arrayBuffer()), (await readFile(WEBM_URL)).subarray(0, 16));

  // Save image & video to Studio generations (idempotent + survives deletion for re-save + feeds /api/works!).
  const saveImg = await env.http(`/api/muse-chat/threads/${thread.id}/save-generation`, {
    actor: 'member',
    method: 'POST',
    body: { messageId: done.thread.messages[1].id, attachmentId: imgAtt.id }
  });
  assert.equal(saveImg.status, 200);
  assert.equal(saveImg.body.generation.model, 'Muse Image');
  assert.equal(saveImg.body.generation.ratio, '3:2');

  const saveImgAgain = await env.http(`/api/muse-chat/threads/${thread.id}/save-generation`, {
    actor: 'member',
    method: 'POST',
    body: { messageId: done.thread.messages[1].id, attachmentId: imgAtt.id }
  });
  assert.equal(saveImgAgain.body.generation.id, saveImg.body.generation.id);

  // Delete generation -> allow re-save.
  assert.equal((await env.http(`/api/generations/${saveImg.body.generation.id}`, { actor: 'member', method: 'DELETE' })).status, 200);
  const reloaded = await env.http(`/api/muse-chat/threads/${thread.id}`, { actor: 'member' });
  assert.equal(reloaded.body.thread.messages[1].attachments.find(item => item.id === imgAtt.id).savedGenerationId, null);
  const saveImgRe = await env.http(`/api/muse-chat/threads/${thread.id}/save-generation`, {
    actor: 'member',
    method: 'POST',
    body: { messageId: done.thread.messages[1].id, attachmentId: imgAtt.id }
  });
  assert.equal(saveImgRe.status, 200);
  assert.notEqual(saveImgRe.body.generation.id, saveImg.body.generation.id);

  const saveVid = await env.http(`/api/muse-chat/threads/${thread.id}/save-generation`, {
    actor: 'member',
    method: 'POST',
    body: { messageId: done.thread.messages[1].id, attachmentId: vidAtt.id }
  });
  assert.equal(saveVid.status, 200);
  assert.equal(saveVid.body.generation.model, 'Muse Video');
  assert.equal(saveVid.body.generation.modelName, 'Muse 对话');
  assert.equal(saveVid.body.generation.ratio, '16:9');

  // Submit saved generation to /api/works!
  const workForm = new FormData();
  workForm.set('metadata', JSON.stringify({
    id: 'work-' + randomUUID(),
    revision: 0,
    requestId: randomUUID(),
    title: 'Muse 对话作品',
    prompt: '投稿测试',
    category: '创意艺术',
    ratio: saveImgRe.body.generation.ratio,
    model: 'Muse Image',
    type: 'image',
    generationId: saveImgRe.body.generation.id,
    media: [{ existing: saveImgRe.body.generation.media[0].id }]
  }));
  const pubRes = await env.http('/api/works', { actor: 'member', method: 'POST', body: workForm });
  assert.equal(pubRes.status, 200, JSON.stringify(pubRes.body));

  // Cancel running turn charges 0.
  await env.http(`/api/muse-chat/threads/${thread.id}/messages`, { actor: 'member', method: 'POST', body: { text: 'WAIT_CANCEL' } });
  const cancelRes = await env.http(`/api/muse-chat/threads/${thread.id}/cancel`, { actor: 'member', method: 'POST' });
  assert.equal(cancelRes.status, 200);
  const afterCancel = await waitTurnIdle(env, thread.id, 'member');
  assert.equal(afterCancel.thread.messages.at(-1).stage, 'cancelled');
  assert.equal(afterCancel.quota.image.used, 1);
  assert.equal(afterCancel.quota.video.used, 1);

  // Upgrade recovery rebuilds the library from still-existing conversation results.
  await rm(join(env.root, 'muse-chat', 'operations', `${run.id}.json`));
  await env.restart(driver);
  assert.equal((await env.http(library)).body.total, 2);

  // Deleting a conversation preserves both kinds of files and revokes the old attachment URLs.
  const delRes = await env.http(`/api/muse-chat/threads/${thread.id}`, { actor: 'member', method: 'DELETE' });
  assert.equal(delRes.status, 200);
  const afterDelMedia = await fetch(env.base() + imgAtt.url, { headers: { cookie: env.cookies.member } });
  assert.equal(afterDelMedia.status, 404);
  await afterDelMedia.body?.cancel();
  assert.equal((await env.http(userPdfAtt.url, { actor: 'member', method: 'HEAD' })).status, 404);
  assert.deepEqual(await readFile(originalPath(userPdfAtt.id)), Buffer.from('%PDF-1.7\n'));
  assert.deepEqual(await readFile(originalPath(imgAtt.id)), PNG_BYTES);
  assert.equal((await env.http(imagePath, { method: 'HEAD' })).status, 200);
  assert.equal((await env.http(library + '?type=image')).body.items[0].inUse, false);

  // Restart recovery: dangling running thread on disk recovers to idle + failed.
  const tRec = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;
  const tFile = join(env.root, 'muse-chat', 'threads', env.users.member.id, `${tRec.id}.json`);
  const disk = JSON.parse(await readFile(tFile, 'utf8'));
  disk.status = 'running';
  disk.activeTurnId = 'mturn-' + randomUUID();
  disk.messages.push({ id: 'msg-dangling', turnId: disk.activeTurnId, role: 'assistant', text: '', attachments: [], stage: 'streaming', createdAt: Date.now() });
  await writeFile(tFile, JSON.stringify(disk));
  await env.restart(driver);
  const recovered = await env.http(`/api/muse-chat/threads/${tRec.id}`, { actor: 'member' });
  assert.equal(recovered.body.thread.status, 'idle');
  assert.equal(recovered.body.thread.messages.at(-1).stage, 'failed');
  assert.equal((await env.http(runs + '?status=failed')).body.items[0].reason, '站点重启中断本轮对话');
  assert.equal((await env.http(runs + '?status=cancelled')).body.total, 1);
  assert.equal((await env.http(videoPath, { method: 'HEAD' })).status, 200);
  assert.equal((await env.http(videoPath, { actor: 'member', method: 'DELETE' })).status, 403);
  assert.equal((await env.http(videoPath, { method: 'DELETE' })).status, 200);
  await assert.rejects(stat(originalPath(vidAtt.id)), { code: 'ENOENT' });
  assert.equal((await env.http(library + '?type=video')).body.total, 0);
  assert.equal((await env.http(runs + '?status=completed')).body.items[0].videos, 1);
  assert.equal((await env.http(saveVid.body.generation.media[0].url, { actor: 'member', method: 'HEAD' })).status, 200);
});

test('official quota probe, post-send quota exhaustion failover, and continuation media metadata', async t => {
  const runCalls = [];
  const deletionCalls = [];
  const sideUrls = { A1: 'https://muse.ai/thread/' + randomUUID(), A2: 'https://muse.ai/thread/' + randomUUID() };
  let lateProgress;
  const quotaByLabel = {
    A1: { plan: 'Free plan', weeklyUsedPct: 40, weeklyReset: 'Oct 1', extraUsedPct: null, extraLeft: null, extraExpires: null, exhausted: false },
    A2: { plan: 'Free plan', weeklyUsedPct: 10, weeklyReset: 'Oct 1', extraUsedPct: null, extraLeft: null, extraExpires: null, exhausted: false }
  };
  let failProbeFor = null;
  let exhaustAfterSendFor = new Set(['A1']);

  const driver = {
    async checkQuota({ account }) {
      if (failProbeFor === account.label) {
        throw new Error('面板临时未打开');
      }
      return {
        ok: true,
        quota: { ...quotaByLabel[account.label], checkedAt: Math.floor(Date.now() / 1000) },
        rotatedCookies: { hatch_sess: account.cookies.hatch_sess }
      };
    },
    async testAccount({ account }) {
      return { ok: true, note: 'ok', quota: { ...quotaByLabel[account.label], checkedAt: Math.floor(Date.now() / 1000) } };
    },
    async runTurn({ account, threadUrl, expectedBubbleCount, expectedMediaCount, knownMediaHashes, prompt, onProgress }) {
      runCalls.push({
        label: account.label,
        threadUrl,
        expectedBubbleCount,
        expectedMediaCount,
        knownMediaHashes
      });
      if (exhaustAfterSendFor.has(account.label)) {
        if (!threadUrl) {
          onProgress({ threadUrl: sideUrls[account.label] });
          lateProgress = () => onProgress({ threadUrl: sideUrls[account.label], text: '旧账号的迟到回复' });
        }
        const err = new MuseQuotaExhaustedError('官网提示额度不足');
        err.promptSent = true; // Must STILL fail over for new conversations!
        throw err;
      }
      lateProgress?.();
      onProgress({ threadUrl: threadUrl || sideUrls[account.label] });
      const stageDir = await mkdtemp(join(parent, 'muse-qfail-'));
      const imgPath = join(stageDir, 'gen.png');
      await writeFile(imgPath, PNG_BYTES);
      return {
        threadUrl: threadUrl || sideUrls[account.label],
        text: `完成: ${prompt}`,
        museBubbleCount: (expectedBubbleCount || 0) + 1,
        media: [{
          tempPath: imgPath,
          mime: 'image/png',
          name: 'gen.png',
          width: 512,
          height: 512,
          sha256: createHash('sha256').update(PNG_BYTES).digest('hex')
        }],
        downloadDir: stageDir
      };
    },
    async deleteThread({ account, threadUrl }) { deletionCalls.push({ label: account.label, threadUrl }); },
    async close() {}
  };

  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'batch', batchText: 'A1 | hatch_sess=qa1\nA2 | hatch_sess=qa2' }
  });

  // Admin check-all-quota updates both accounts; transient probe failure preserves prior quota cache.
  const checkAllRes = await env.http('/api/admin/muse-chat/accounts/check-quota', { method: 'POST', body: {} });
  assert.equal(checkAllRes.status, 200);
  assert.equal(checkAllRes.body.accounts.find(a => a.label === 'A1').quota.weeklyUsedPct, 40);

  failProbeFor = 'A1';
  const a1Id = checkAllRes.body.accounts.find(a => a.label === 'A1').id;
  const failedProbe = await env.http(`/api/admin/muse-chat/accounts/${a1Id}/quota`, { method: 'POST', body: {} });
  assert.equal(failedProbe.status, 200);
  assert.equal(failedProbe.body.ok, false);
  assert.equal(failedProbe.body.account.quota.weeklyUsedPct, 40);
  failProbeFor = null;

  // New conversation hits MuseQuotaExhaustedError AFTER promptSent=true on A1 -> automatically fails over to A2!
  const t1 = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;
  await env.http(`/api/muse-chat/threads/${t1.id}/messages`, { actor: 'member', method: 'POST', body: { text: '第一轮生图' } });
  const done1 = await waitTurnIdle(env, t1.id, 'member');
  assert.equal(done1.thread.messages[1].stage, 'completed');
  assert.equal(done1.thread.accountLabel, 'A2');
  assert.equal(done1.thread.museThreadUrl, sideUrls.A2);

  const afterFailoverPool = (await env.http('/api/admin/muse-chat/accounts')).body;
  assert.equal(afterFailoverPool.accounts.find(a => a.label === 'A1').quotaExhausted, true);
  assert.equal(afterFailoverPool.stats.quotaExhausted, 1);

  // Continuation turn passes expectedMediaCount=1 & knownMediaHashes=[sha256] and stays on A2.
  const imgHash = done1.thread.messages[1].attachments[0].sha256;
  await env.http(`/api/muse-chat/threads/${t1.id}/messages`, { actor: 'member', method: 'POST', body: { text: '第二轮续聊' } });
  const done2 = await waitTurnIdle(env, t1.id, 'member');
  assert.equal(done2.thread.messages[3].stage, 'completed');
  const lastCall = runCalls.at(-1);
  assert.equal(lastCall.label, 'A2');
  assert.equal(lastCall.threadUrl, sideUrls.A2);
  assert.equal(lastCall.expectedMediaCount, 1);
  assert.deepEqual(lastCall.knownMediaHashes, [imgHash]);

  // If A2 also runs out of quota on continuation, thread becomes account_unavailable and status shows allAccountsQuotaExhausted.
  exhaustAfterSendFor.add('A2');
  await env.http(`/api/muse-chat/threads/${t1.id}/messages`, { actor: 'member', method: 'POST', body: { text: '第三轮耗尽' } });
  const done3 = await waitTurnIdle(env, t1.id, 'member');
  assert.equal(done3.thread.status, 'account_unavailable');
  assert.match(done3.thread.unavailableReason, /新开对话/);

  const statusAfterAll = (await env.http('/api/muse-chat/status', { actor: 'member' })).body;
  assert.equal(statusAfterAll.hasAccounts, false);
  assert.equal(statusAfterAll.allAccountsQuotaExhausted, true);

  // Sending on a brand new thread when all accounts are exhausted returns 503 muse_quota_exhausted.
  const t2 = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;
  const blockedSend = await env.http(`/api/muse-chat/threads/${t2.id}/messages`, {
    actor: 'member',
    method: 'POST',
    body: { text: '全部耗尽测试' }
  });
  assert.equal(blockedSend.status, 503);
  assert.equal(blockedSend.body.code, 'muse_quota_exhausted');

  // Re-checking A1 quota with non-exhausted reading restores A1 for new threads.
  quotaByLabel.A1.weeklyUsedPct = 5;
  exhaustAfterSendFor.delete('A1');
  const recoveredA1 = await env.http(`/api/admin/muse-chat/accounts/${a1Id}/quota`, { method: 'POST', body: {} });
  assert.equal(recoveredA1.body.account.quotaExhausted, false);

  await env.http(`/api/muse-chat/threads/${t2.id}/messages`, { actor: 'member', method: 'POST', body: { text: '恢复后可用' } });
  const t2Done = await waitTurnIdle(env, t2.id, 'member');
  assert.equal(t2Done.thread.accountLabel, 'A1');
  assert.equal(t2Done.thread.messages[1].stage, 'completed');
  const removed = await env.http('/api/muse-chat/threads/' + t1.id, { actor: 'member', method: 'DELETE' });
  assert.equal(removed.status, 200);
  for (let i = 0; i < 60 && !deletionCalls.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(deletionCalls, [{ label: 'A2', threadUrl: sideUrls.A2 }]);

  // filterNewAttachments helper skips baselineSrcs for both images and videos.
  const filtered = filterNewAttachments([
    { tid: 'hatch-chat-attachment-presentation-image', hasImg: true, src: 'blob:old-img' },
    { tid: 'hatch-chat-attachment-presentation-video', hasVideo: true, src: 'blob:thumb', vSrc: 'https://cdn.muse.ai/old.mp4' },
    { tid: 'hatch-chat-attachment-presentation-image', hasImg: true, src: 'blob:new-img' }
  ], new Set(['blob:old-img', 'https://cdn.muse.ai/old.mp4']));
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].src, 'blob:new-img');
});

test('background auto-keepalive, on-demand idle quota refresh, and timer cleanup', async t => {
  const root = await mkdtemp(join(parent, 'muse-maint-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let clock = 1796000000_000;
  const sessionCalls = [];
  const quotaCalls = [];
  let holdTurnResolve = null;
  let quotaFailFor = null;

  const sessionFetch = async (url, init) => {
    if (String(url).endsWith('/api/session')) {
      sessionCalls.push(init.headers.Cookie);
      if (init.headers.Cookie.includes('sess_dead')) {
        return new Response('unauthorized', { status: 401 });
      }
      return Response.json({ status: 'assigned', vm_id: 'vm1', vm_state: 'RUNNING' });
    }
    return Response.json({ ok: true });
  };

  const driver = {
    async checkQuota({ account }) {
      quotaCalls.push(account.label);
      if (quotaFailFor === account.label) throw new Error('临时探测失败');
      return {
        ok: true,
        quota: {
          plan: '免费版',
          weeklyUsedPct: account.label === 'Exhausted' ? 100 : 15,
          weeklyReset: '12月10日',
          extraUsedPct: account.label === 'Exhausted' ? null : 0,
          extraLeft: account.label === 'Exhausted' ? null : '剩余 10 亿个词元',
          extraExpires: account.label === 'Exhausted' ? null : 'never',
          exhausted: account.label === 'Exhausted',
          checkedAt: Math.floor(clock / 1000)
        }
      };
    },
    async runTurn({ account, expectedBubbleCount }) {
      if (account.label === 'Hold') {
        await new Promise(resolve => { holdTurnResolve = resolve; });
      }
      return {
        threadUrl: `https://muse.ai/thread/m-${account.label}`,
        text: 'ok',
        museBubbleCount: (expectedBubbleCount || 0) + 1,
        media: []
      };
    },
    async close() {}
  };

  const chat = createMuseChat(root, {
    generations: null,
    scheduler: null,
    isActiveUser: async id => ({ id, role: 'admin', nickname: 'admin' }),
    driver,
    sessionFetch,
    now: () => clock,
    keepaliveIntervalMs: 1800_000, // 30m
    quotaPollIntervalMs: 300_000,  // 5m
    initialDelayMs: 60_000,
    quotaUsedRecheckSec: 1800,
    quotaExhaustedRecheckSec: 7200,
    quotaStaleRecheckSec: 21600,
    quotaMinRetrySec: 900
  });
  await chat.ready;

  await chat.accounts.importAccounts({
    mode: 'batch',
    batchText: [
      'Fresh | hatch_sess=sess_fresh',
      'Stale | hatch_sess=sess_stale',
      'Dead | hatch_sess=sess_dead',
      'Disabled | hatch_sess=sess_off',
      'Exhausted | hatch_sess=sess_exh'
    ].join('\n')
  });
  const list1 = (await chat.accounts.list()).accounts;
  const fresh = list1.find(a => a.label === 'Fresh');
  const stale = list1.find(a => a.label === 'Stale');
  const dead = list1.find(a => a.label === 'Dead');
  const disabled = list1.find(a => a.label === 'Disabled');
  const exhausted = list1.find(a => a.label === 'Exhausted');

  await chat.accounts.updateAccount(disabled.id, { enabled: false });
  await chat.accounts.recordOutcome(dead.id, { ok: false, note: '401' });
  await chat.accounts.recordOutcome(fresh.id, { ok: true, synced: true });
  await chat.accounts.recordQuota(exhausted.id, { plan: '免费版', weeklyUsedPct: 100 }, { ok: true, note: '满' });

  // Advance clock by 5 minutes: Fresh was recently synced (< 24m) so skipped; Stale & Exhausted get keepalived.
  clock += 300_000;
  sessionCalls.length = 0;
  const kaTick1 = await chat.runAutoKeepaliveTick();
  assert.equal(kaTick1.ok, 2);
  assert.equal(kaTick1.skipped, 3);
  assert.equal(sessionCalls.some(c => c.includes('sess_fresh')), false);
  assert.equal(sessionCalls.some(c => c.includes('sess_stale')), true);
  assert.equal(sessionCalls.some(c => c.includes('sess_off')), false);
  assert.equal(sessionCalls.some(c => c.includes('sess_dead')), false);
  assert.ok(chat.maintenanceStatus().lastAutoKeepaliveAt);

  // Quota tick 1: Fresh & Stale were never checked -> both probed (maxAccounts=2).
  quotaCalls.length = 0;
  const qTick1 = await chat.runAutoQuotaTick({ maxAccounts: 2 });
  assert.equal(qTick1.ok, 2);
  assert.deepEqual(quotaCalls.slice().sort(), ['Fresh', 'Stale']);
  assert.ok(chat.maintenanceStatus().lastAutoQuotaCheckAt);

  // Immediately running another quota tick skips all (freshly checked, exhausted < 2h).
  quotaCalls.length = 0;
  const qTick2 = await chat.runAutoQuotaTick({ maxAccounts: 2 });
  assert.equal(qTick2.ok, 0);
  assert.equal(quotaCalls.length, 0);

  // Simulate Fresh being used -> after 30m it becomes due for used-recheck!
  clock += 1000;
  await chat.accounts.acquire({ accountId: fresh.id });
  chat.accounts.release(fresh.id);
  clock += 1800_000 + 5000;
  quotaCalls.length = 0;
  const qTick3 = await chat.runAutoQuotaTick({ maxAccounts: 1 });
  assert.equal(qTick3.ok, 1);
  assert.deepEqual(quotaCalls, ['Fresh']);

  // Advance past 2h exhausted recheck -> Exhausted is probed; if probe fails, backoff blocks immediate retry for 15m.
  clock += 7200_000;
  quotaFailFor = 'Exhausted';
  quotaCalls.length = 0;
  const qTickFail = await chat.runAutoQuotaTick({ maxAccounts: 1 });
  assert.equal(qTickFail.failed, 1);
  quotaCalls.length = 0;
  const qTickBackoff = await chat.runAutoQuotaTick({ maxAccounts: 1 });
  assert.equal(quotaCalls.length, 0);

  // After 15m retry backoff and recovery, Exhausted is probed again.
  clock += 900_000 + 5000;
  quotaFailFor = null;
  quotaCalls.length = 0;
  const qTickRecover = await chat.runAutoQuotaTick({ maxAccounts: 1 });
  assert.equal(qTickRecover.ok, 1);
  assert.deepEqual(quotaCalls, ['Exhausted']);

  // Active turn blocks runAutoQuotaTick!
  await chat.accounts.importAccounts({ mode: 'single', label: 'Hold', cookieText: 'hatch_sess=sess_hold' });
  const adminUser = { id: 'user-' + randomUUID(), role: 'admin', nickname: 'admin' };
  const thread = (await chat.createThread(adminUser, {}));
  // Mark Hold as never-checked by sending on it, while holding runTurn open.
  await chat.sendMessage(adminUser, thread.id, { text: 'hold' });
  quotaCalls.length = 0;
  const qDuringTurn = await chat.runAutoQuotaTick({ maxAccounts: 2 });
  assert.equal(qDuringTurn.ok, 0);
  assert.equal(quotaCalls.length, 0);
  holdTurnResolve?.();
  for (let i = 0; i < 40; i++) {
    const cur = await chat.getThread(adminUser, thread.id);
    if (cur.thread.status !== 'running') break;
    await new Promise(r => setTimeout(r, 15));
  }

  // start() + close() cleanly clears timers; also verify GET /api/admin/muse-chat/accounts includes maintenance.
  chat.start();
  await chat.close();

  const env = await setup(t, driver);
  const poolRes = await env.http('/api/admin/muse-chat/accounts');
  assert.equal(poolRes.status, 200);
  assert.equal(poolRes.body.maintenance.autoKeepaliveEnabled, true);
  assert.equal(poolRes.body.maintenance.autoQuotaEnabled, true);
});

test('admin Muse runs and media endpoints paginate with configurable pageSize', async t => {
  let seq = 0;
  const driver = {
    async testAccount() { return { ok: true, note: 'ok' }; },
    async runTurn({ account, threadUrl }) {
      seq++;
      const stageDir = await mkdtemp(join(parent, 'muse-stage-'));
      const imgPath = join(stageDir, `p-${seq}.png`);
      await writeFile(imgPath, PNG_BYTES);
      return {
        threadUrl: threadUrl || `https://muse.ai/thread/t-${account.id}`,
        text: `reply-${seq}`,
        media: [{ tempPath: imgPath, mime: 'image/png', name: `out-${seq}.png`, width: 1024, height: 1024 }],
        downloadDir: stageDir
      };
    },
    async close() {}
  };
  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'PagerAcc', cookieText: 'hatch_sess=sess_pager' }
  });
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const thread = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;
  for (let i = 0; i < 5; i++) {
    await env.http(`/api/muse-chat/threads/${thread.id}/messages`, { actor: 'member', method: 'POST', body: { text: `turn-${i}` } });
    for (let j = 0; j < 40; j++) {
      const cur = await env.http(`/api/muse-chat/threads/${thread.id}`, { actor: 'member' });
      if (cur.body.thread.status !== 'running') break;
      await new Promise(r => setTimeout(r, 10));
    }
  }

  const runsDefault = await env.http('/api/admin/muse-chat/runs');
  assert.equal(runsDefault.status, 200);
  assert.equal(runsDefault.body.pageSize, 24);
  assert.equal(runsDefault.body.total, 5);
  assert.equal(runsDefault.body.pages, 1);

  const runsPage2 = await env.http('/api/admin/muse-chat/runs?page=2&pageSize=2');
  assert.equal(runsPage2.status, 200);
  assert.equal(runsPage2.body.page, 2);
  assert.equal(runsPage2.body.pageSize, 2);
  assert.equal(runsPage2.body.pages, 3);
  assert.equal(runsPage2.body.items.length, 2);

  const mediaPage3 = await env.http('/api/admin/muse-chat/media?page=3&pageSize=2');
  assert.equal(mediaPage3.status, 200);
  assert.equal(mediaPage3.body.page, 3);
  assert.equal(mediaPage3.body.pageSize, 2);
  assert.equal(mediaPage3.body.pages, 3);
  assert.equal(mediaPage3.body.items.length, 1);

  for (const bad of ['0', '-1', '101', 'abc']) {
    assert.equal((await env.http(`/api/admin/muse-chat/runs?pageSize=${bad}`)).status, 400);
    assert.equal((await env.http(`/api/admin/muse-chat/media?pageSize=${bad}`)).status, 400);
  }
});

test('Muse video quota bills stitched videos per 10s, allows in-flight overage, and saves >60s duration', async t => {
  const durations = [10.4, 60, 10];
  let idx = 0;
  const driver = {
    async testAccount() { return { ok: true, note: 'ok' }; },
    async runTurn({ account, threadUrl }) {
      const sec = durations[idx++] ?? 10;
      const stageDir = await mkdtemp(join(parent, 'muse-stage-'));
      const vidPath = join(stageDir, `stitched-${idx}.mp4`);
      await writeFile(vidPath, buildMp4DurationFixture(sec));
      return {
        threadUrl: threadUrl || `https://muse.ai/thread/t-${account.id}`,
        text: `video-${sec}s`,
        museBubbleCount: idx,
        media: [{ tempPath: vidPath, mime: 'video/mp4', name: `clip-${sec}s.mp4`, width: 1280, height: 720 }],
        downloadDir: stageDir
      };
    },
    async close() {}
  };

  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'StitchAcc', cookieText: 'hatch_sess=sess_stitch' }
  });

  const thread = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;

  // Turn 1: 10.4s video (within 10s + 0.5s tolerance) -> 1 quota unit, remaining 4/5.
  assert.equal((await env.http(`/api/muse-chat/threads/${thread.id}/messages`, {
    actor: 'member', method: 'POST', body: { text: 'turn 1' }
  })).status, 202);
  const done1 = await waitTurnIdle(env, thread.id, 'member');
  const msg1 = done1.thread.messages.at(-1);
  assert.equal(msg1.stage, 'completed');
  assert.equal(msg1.attachments.length, 1);
  assert.ok(Math.abs(msg1.attachments[0].duration - 10.4) < 0.01);
  assert.equal(msg1.usage.videos, 1);
  assert.deepEqual(done1.quota.video, { limit: 5, used: 1, remaining: 4 });

  // Turn 2: 60s stitched video -> Option B delivers it, charges 6 units (total 7/5, remaining clamped to 0).
  assert.equal((await env.http(`/api/muse-chat/threads/${thread.id}/messages`, {
    actor: 'member', method: 'POST', body: { text: 'turn 2' }
  })).status, 202);
  const done2 = await waitTurnIdle(env, thread.id, 'member');
  const msg2 = done2.thread.messages.at(-1);
  assert.equal(msg2.stage, 'completed');
  assert.equal(msg2.attachments.length, 1);
  assert.equal(msg2.attachments[0].duration, 60);
  assert.equal(msg2.usage.videos, 6);
  assert.deepEqual(done2.quota.video, { limit: 5, used: 7, remaining: 0 });

  const runs = await env.http('/api/admin/muse-chat/runs?status=completed');
  assert.equal(runs.status, 200);
  assert.equal(runs.body.items[0].videos, 6);
  assert.equal(runs.body.items[0].videoCount, 1);

  const savedGen = await env.http(`/api/muse-chat/threads/${thread.id}/save-generation`, {
    actor: 'member',
    method: 'POST',
    body: { messageId: msg2.id, attachmentId: msg2.attachments[0].id }
  });
  assert.equal(savedGen.status, 200);
  assert.equal(savedGen.body.generation.requestedDuration, 60);

  // Turn 3: video remaining is 0 (image remaining > 0) -> delivered video is hidden.
  assert.equal((await env.http(`/api/muse-chat/threads/${thread.id}/messages`, {
    actor: 'member', method: 'POST', body: { text: 'turn 3' }
  })).status, 202);
  const done3 = await waitTurnIdle(env, thread.id, 'member');
  const msg3 = done3.thread.messages.at(-1);
  assert.equal(msg3.stage, 'completed');
  assert.equal(msg3.attachments.length, 0);
  assert.equal(msg3.usage.videos, 0);
  assert.equal(msg3.usage.hiddenVideos, 1);
  assert.deepEqual(done3.quota.video, { limit: 5, used: 7, remaining: 0 });
});

test('parseMp4Duration filters unknown duration sentinels and malformed pendingQuotaDate does not block Muse startup', async t => {
  const root = await mkdtemp(join(parent, 'muse-mp4-sentinel-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const ftyp = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
  // v0 unknown duration sentinel (0xFFFFFFFF)
  const mvhdV0 = Buffer.alloc(108);
  mvhdV0.writeUInt32BE(108, 0);
  mvhdV0.write('mvhd', 4, 'ascii');
  mvhdV0.writeUInt32BE(1000, 20);
  mvhdV0.writeUInt32BE(0xffffffff, 24);
  const moovV0 = Buffer.alloc(8 + mvhdV0.length);
  moovV0.writeUInt32BE(moovV0.length, 0);
  moovV0.write('moov', 4, 'ascii');
  mvhdV0.copy(moovV0, 8);
  const v0File = join(root, 'sentinel-v0.mp4');
  await writeFile(v0File, Buffer.concat([ftyp, moovV0]));
  const fh0 = await open(v0File, 'r');
  try {
    assert.equal(await parseMp4Duration(fh0, (await fh0.stat()).size), null);
  } finally {
    await fh0.close();
  }

  // v1 unknown duration sentinel (0xFFFFFFFFFFFFFFFF) with scale=1
  const mvhdV1 = Buffer.alloc(120);
  mvhdV1.writeUInt32BE(120, 0);
  mvhdV1.write('mvhd', 4, 'ascii');
  mvhdV1[8] = 1; // version 1
  mvhdV1.writeUInt32BE(1, 28); // timescale=1
  mvhdV1.writeBigUInt64BE(0xffffffffffffffffn, 32); // 64-bit unknown duration
  const moovV1 = Buffer.alloc(8 + mvhdV1.length);
  moovV1.writeUInt32BE(moovV1.length, 0);
  moovV1.write('moov', 4, 'ascii');
  mvhdV1.copy(moovV1, 8);
  const v1File = join(root, 'sentinel-v1.mp4');
  await writeFile(v1File, Buffer.concat([ftyp, moovV1]));
  const fh1 = await open(v1File, 'r');
  try {
    assert.equal(await parseMp4Duration(fh1, (await fh1.stat()).size), null);
  } finally {
    await fh1.close();
  }

  // Existing thread with corrupt pendingQuotaDate must not reject createMuseChat().ready
  const userId = `user-${randomUUID()}`;
  const threadId = `mchat-${randomUUID()}`;
  const threadDir = join(root, 'muse-chat', 'threads', userId);
  await mkdir(threadDir, { recursive: true });
  await writeFile(join(threadDir, `${threadId}.json`), JSON.stringify({
    id: threadId,
    authorId: userId,
    title: '异常待结算',
    status: 'idle',
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [{
      id: `msg-${randomUUID()}`,
      turnId: `mturn-${randomUUID()}`,
      role: 'assistant',
      stage: 'completed',
      text: '',
      attachments: [],
      usage: { images: 0, videos: 1e30, hiddenImages: 0, hiddenVideos: 0 },
      pendingQuotaDate: '2026-12-12',
      createdAt: Date.now(),
      updatedAt: Date.now()
    }]
  }));
  const chat = createMuseChat(root, {
    isActiveUser: async id => (id === userId ? { id: userId, role: 'user', nickname: 'U' } : null)
  });
  await chat.ready;
  await chat.close();
});

test('Muse 校验伪造图片、支持大写后缀下载、删除对话清理非归档附件并允许首轮认证失败后换号重试', async t => {
  const jpgBytes = await readFile(new URL('../assets/aurora.jpg', import.meta.url));
  let phase = 1;
  const driver = {
    async runTurn({ account }) {
      const downloadDir = await mkdtemp(join(parent, 'muse-b2-'));
      if (phase === 1) {
        await rm(downloadDir, { recursive: true, force: true });
        throw new MuseAuthError('token expired');
      }
      if (phase === 2) {
        const fakeImg = join(downloadDir, 'fake.png');
        const upperJpg = join(downloadDir, 'PHOTO.JPG');
        const docFile = join(downloadDir, 'notes.bin');
        await writeFile(fakeImg, 'plain text pretending to be png');
        await writeFile(upperJpg, jpgBytes);
        await writeFile(docFile, 'assistant doc bytes');
        return {
          threadUrl: `https://muse.ai/thread/${randomUUID()}`,
          text: 'mixed media',
          museBubbleCount: 1,
          media: [
            { tempPath: fakeImg, mime: 'image/png', name: 'fake.png' },
            { tempPath: upperJpg, mime: 'image/jpeg', name: 'PHOTO.JPG' },
            { type: 'document', tempPath: docFile, name: 'notes.txt', mime: 'text/plain' }
          ],
          downloadDir
        };
      }
      await rm(downloadDir, { recursive: true, force: true });
      return { text: 'ok' };
    },
    async testAccount() { return { ok: true }; },
    async close() {}
  };

  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'A1', cookieText: 'hatch_sess=s1' }
  });

  // 首轮认证失败（无其他健康号），新对话尚未建立官网链接，后续导入新号应可重试。
  const thread = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: {} })).body.thread;
  const formRef = new FormData();
  formRef.set('metadata', JSON.stringify({ text: 'first' }));
  formRef.append('files', new File([Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj')], 'ref.pdf', { type: 'application/pdf' }));
  assert.equal((await env.http(`/api/muse-chat/threads/${thread.id}/messages`, {
    actor: 'member', method: 'POST', body: formRef
  })).status, 202);
  const failedTurn = await waitTurnIdle(env, thread.id, 'member');
  assert.equal(failedTurn.thread.messages.at(-1).stage, 'failed');

  await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'A2', cookieText: 'hatch_sess=s2' }
  });
  phase = 2;
  assert.equal((await env.http(`/api/muse-chat/threads/${thread.id}/messages`, {
    actor: 'member', method: 'POST', body: { text: 'retry after auth fail' }
  })).status, 202);
  const okTurn = await waitTurnIdle(env, thread.id, 'member');
  const reply = okTurn.thread.messages.at(-1);
  assert.equal(reply.stage, 'completed');
  // 伪造文本被拒绝且计入缺失；有效大写 .JPG 归一化为小写并入库；文档保留。
  assert.match(reply.error, /1 个 Muse 附件未能读取/);
  assert.equal(reply.usage.images, 1);
  assert.equal(okTurn.quota.image.used, 1);

  const imgAtt = reply.attachments.find(a => a.type === 'image');
  const docAtt = reply.attachments.find(a => a.type === 'document');
  const refAtt = okTurn.thread.messages[0].attachments[0];
  assert.ok(imgAtt.id.endsWith('.jpg'));
  assert.equal((await env.http(imgAtt.url, { actor: 'member' })).status, 200);
  const adminMedia = (await env.http('/api/admin/muse-chat/media')).body;
  assert.ok(adminMedia.items.some(item => item.id === imgAtt.id));

  // 删除对话后：吊销参考文件与助手文档的站内访问链接，运营归档图片仍在后台可查。
  assert.equal((await env.http(`/api/muse-chat/threads/${thread.id}`, { actor: 'member', method: 'DELETE' })).status, 200);
  assert.equal((await env.http(refAtt.url, { actor: 'member' })).status, 404);
  assert.equal((await env.http(docAtt.url, { actor: 'member' })).status, 404);
  assert.equal((await env.http(imgAtt.url, { actor: 'member' })).status, 404);
  assert.equal((await env.http(`/api/admin/muse-chat/media/${imgAtt.id}`, { method: 'HEAD' })).status, 200);
});


test('pendingQuotaThreads settles all multiple pending threads for the same user on startup', async t => {
  const env = await setup(t);
  const userId = env.users.member.id;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const dir = join(env.root, 'muse-chat', 'threads', userId);
  await mkdir(dir, { recursive: true });
  const tids = [`mchat-${randomUUID()}`, `mchat-${randomUUID()}`];
  for (const [idx, tid] of tids.entries()) {
    await writeFile(join(dir, `${tid}.json`), JSON.stringify({
      id: tid,
      authorId: userId,
      title: `待结算-${idx + 1}`,
      status: 'idle',
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [{
        id: `msg-${randomUUID()}`,
        turnId: `mturn-${randomUUID()}`,
        role: 'assistant',
        stage: 'completed',
        text: 'ok',
        attachments: [],
        usage: { images: 1, videos: 0, hiddenImages: 0, hiddenVideos: 0 },
        pendingQuotaDate: today,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }]
    }));
  }

  await env.restart();
  const qRes = await env.http(`/api/admin/muse-chat/quota/${userId}`);
  assert.equal(qRes.status, 200);
  assert.equal(qRes.body.image.used, 2);
  for (const tid of tids) {
    const saved = JSON.parse(await readFile(join(dir, `${tid}.json`), 'utf8'));
    assert.equal(saved.messages[0].pendingQuotaDate, undefined);
  }
});

test('memoryIsolationGuard prepends directive on first upstream turn only and checkAccountQuota prefers HTTP before driver fallback', async t => {
  const capturedPrompts = [];
  let firstThreadUrl = null;
  const driver = {
    async runTurn({ prompt }) {
      capturedPrompts.push(prompt);
      if (!firstThreadUrl) firstThreadUrl = 'https://muse.ai/thread/' + randomUUID();
      return { text: 'ok', media: [], threadUrl: firstThreadUrl };
    },
    async close() {}
  };
  const env = await setup(t, driver);
  const putCfg = await env.http('/api/admin/muse-chat/config', {
    method: 'PUT',
    body: { enabled: true, memoryIsolationGuard: true, autoApproveSafeTools: true }
  });
  assert.equal(putCfg.status, 200);
  assert.equal(putCfg.body.config.memoryIsolationGuard, true);
  assert.equal(putCfg.body.config.autoApproveSafeTools, true);
  await env.restart(driver);
  const afterRestart = await env.http('/api/admin/muse-chat/config');
  assert.equal(afterRestart.body.config.memoryIsolationGuard, true);
  assert.equal(afterRestart.body.config.autoApproveSafeTools, true);

  await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'batch', batchText: 'ISO | hatch_sess=iso-sess' }
  });
  const thread = await env.app.museChat.createThread(env.users.member, { title: '隔离测试' });

  await env.http(`/api/muse-chat/threads/${thread.id}/messages`, {
    actor: 'member', method: 'POST', body: { text: 'first prompt' }
  });
  const done1 = await waitTurnIdle(env, thread.id, 'member');
  assert.equal(done1.thread.messages[0].text, 'first prompt');
  assert.match(capturedPrompts[0], /^\[以下为临时独立对话/);
  assert.ok(capturedPrompts[0].endsWith('first prompt'));

  await env.http(`/api/muse-chat/threads/${thread.id}/messages`, {
    actor: 'member', method: 'POST', body: { text: 'second prompt' }
  });
  await waitTurnIdle(env, thread.id, 'member');
  assert.equal(capturedPrompts[1], 'second prompt');

  // Direct checkAccountQuota test: prefers driver.checkQuota; falls back to HTTP RSC when driver lacks checkQuota
  const { createMuseChat } = await import('../muse-chat.mjs');
  const qRoot = await mkdtemp(join(parent, 'muse-checkquota-'));
  t.after(() => rm(qRoot, { recursive: true, force: true }));
  let httpCalls = 0;
  let driverCalls = 0;
  const sessionFetch = async (url, init = {}) => {
    if (String(url) === 'https://muse.ai/' && init.method === 'POST') {
      httpCalls++;
      const payload = JSON.stringify({
        subscription: { tier: { name: 'Pro' }, usage: { state: 'ACTIVE', percentUsed: 33 } }
      });
      return new Response(`1:${payload}\n`, { status: 200, headers: { 'content-type': 'text/x-component' } });
    }
    return new Response('', { status: 404 });
  };
  const chat = createMuseChat(qRoot, {
    isActiveUser: async () => null,
    driver: {
      async checkQuota() {
        driverCalls++;
        return { quota: { plan: 'Pro', weeklyUsedPct: 77 } };
      },
      async close() {}
    },
    sessionFetch
  });
  t.after(() => chat.close());
  await chat.ready;
  const imp = await chat.accounts.importAccounts({ mode: 'single', label: 'QAcc', cookieText: 'hatch_sess=q-sess' });
  const aid = imp.accounts[0].id;

  const rDriver = await chat.checkAccountQuota(aid);
  assert.equal(rDriver.ok, true);
  assert.equal(rDriver.quota.weeklyUsedPct, 77);
  assert.equal(driverCalls, 1);
  assert.equal(httpCalls, 0);

  const chatFallback = createMuseChat(qRoot, {
    isActiveUser: async () => null,
    driver: { async close() {} },
    sessionFetch
  });
  t.after(() => chatFallback.close());
  await chatFallback.ready;
  const rHttp = await chatFallback.checkAccountQuota(aid);
  assert.equal(rHttp.ok, true);
  assert.equal(rHttp.quota.weeklyUsedPct, 33);
  assert.equal(httpCalls, 1);
});

test('waitForMuseReply enforces auth invalidation, tool approval safety, incomplete stability and abort signal', { timeout: 25_000 }, async () => {

  const makePage = stateGetter => {
    const calls = { approved: 0, stopped: false };
    return {
      calls,
      async js(expr) {
        const s = String(expr);
        if (s.includes('function(baseAgentCount,')) {
          return JSON.stringify(stateGetter(calls));
        }
        if (s.includes('function(baseUserCount)')) {
          return '[]';
        }
        if (s.includes('__findStopButton')) {
          calls.stopped = true;
          return null;
        }
        if (s.includes('extraDangerKeywords')) {
          calls.approved++;
          return 'approved';
        }
        return null;
      }
    };
  };

  // 1. authInvalid -> MuseAuthError
  await assert.rejects(() => waitForMuseReply(
    makePage(() => ({ path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 0, text: '', tail: '', hasStop: false, authInvalid: true })),
    { threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 5000 }
  ), MuseAuthError);

  // 2. Dangerous tool approval blocked even when autoApproveSafeTools=true
  await assert.rejects(() => waitForMuseReply(
    makePage(() => ({
      path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 1, text: 'Wait', tail: 'Wait', hasStop: true,
      pendingApproval: { detected: true, dangerous: true, label: 'Delete workspace' }
    })),
    { threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 5000, autoApproveSafeTools: true }
  ), MuseGenerationError);

  // 3. Safe tool auto-approved -> settles with final text
  let ticksSafe = 0;
  const safePage = makePage(c => {
    ticksSafe++;
    const needApproval = c.approved === 0;
    return {
      path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 1,
      text: needApproval ? '' : 'Clean answer.', tail: 'Clean answer.',
      hasStop: needApproval, lastDomMutAgeMs: 5000,
      pendingApproval: needApproval ? { detected: true, dangerous: false, label: 'Run search' } : { detected: false }
    };
  });
  const safeRes = await waitForMuseReply(safePage, {
    threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0,
    timeoutMs: 8000, autoApproveSafeTools: true
  });
  assert.equal(safePage.calls.approved, 1);
  assert.equal(safeRes.lastText, 'Clean answer.');

  // 4. Incomplete transient phrase ('Searching') waits beyond 10 ticks before settling at 18 ticks
  let ticksTransient = 0;
  const transRes = await waitForMuseReply(
    makePage(() => {
      ticksTransient++;
      return {
        path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 1,
        text: 'Searching', tail: 'Searching', hasStop: false, lastDomMutAgeMs: 5000
      };
    }),
    { threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 12_000 }
  );
  assert.ok(ticksTransient >= 18, `expected >= 18 ticks, got ${ticksTransient}`);
  assert.equal(transRes.lastText, 'Searching');

  // 5. AbortSignal stops and throws MuseCancelledError
  const ctrl = new AbortController();
  ctrl.abort();
  const abortPage = makePage(() => ({ path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 0, text: '', tail: '', hasStop: false }));
  await assert.rejects(() => waitForMuseReply(abortPage, {
    threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0,
    timeoutMs: 5000, signal: ctrl.signal
  }), MuseCancelledError);
  assert.equal(abortPage.calls.stopped, true);
});

test('Muse UI preserves message DOM across polls, supports creator P1 controls and responsive viewports', {
  timeout: 25_000,
  skip: skipBrowser
}, async t => {
  const env = await setup(t, {
    async runTurn({ prompt }) {
      return { text: `Reply: ${prompt}`, media: [] };
    }
  });
  await env.app.museChat.saveConfig({ enabled: true, memoryIsolationGuard: false, autoApproveSafeTools: false });
  await env.app.museChat.accounts.importAccounts({ mode: 'batch', batchText: 'UI | hatch_sess=ui-sess' });
  const first = await env.app.museChat.createThread(env.users.member, { title: 'Alpha Story' });
  const second = await env.app.museChat.createThread(env.users.member, { title: 'Beta Video' });

  await env.http(`/api/muse-chat/threads/${first.id}/messages`, {
    actor: 'member', method: 'POST', body: { text: 'Initial message' }
  });
  await waitTurnIdle(env, first.id, 'member');

  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat/${first.id}` });
    await until(() => page.js('document.querySelectorAll(".mc-msg").length >= 2 && !!document.querySelector("[data-mc-input]")').catch(() => false),
      'initial thread messages did not render');

    // Mark the completed assistant .mc-msg DOM node so we can assert incremental DOM reuse preserves its identity across new turns
    await page.js('window.__keptMsgNode = document.querySelectorAll(".mc-msg")[1]; window.__keptMsgNode.__keepTag = "yes";');
    await page.js('{ const ta = document.querySelector("[data-mc-input]"); ta.value = "Second check"; ta.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("[data-mc-send]").click(); }');
    await until(() => page.js('document.querySelector(".mc-messages")?.innerText.includes("Reply: Second check")').catch(() => false),
      'second reply did not render');
    const keptAlive = await page.js('document.querySelectorAll(".mc-msg")[1] === window.__keptMsgNode && window.__keptMsgNode.__keepTag === "yes"');
    assert.equal(keptAlive, true);

    // Sidebar thread search filter
    await page.js('{ const s = document.querySelector("[data-mc-thread-search]"); s.value = "Beta"; s.dispatchEvent(new Event("input", { bubbles: true })); }');
    await until(() => page.js('document.querySelectorAll("[data-mc-select]").length === 1 && document.querySelector("[data-mc-select]")?.innerText.includes("Beta Video")'),
      'thread search filter failed');
    await page.js('document.querySelector("[data-mc-thread-search-clear]").click()');
    await until(() => page.js('document.querySelectorAll("[data-mc-select]").length === 2'), 'thread search clear failed');

    // In-thread message search highlight
    await page.js('{ document.querySelector("[data-mc-msg-search-toggle]").click(); const ms = document.querySelector("[data-mc-msg-search-input]"); ms.value = "Reply:"; ms.dispatchEvent(new Event("input", { bubbles: true })); }');
    await until(() => page.js('document.querySelectorAll(".mc-msg.is-search-hit").length >= 1'), 'message search did not highlight matches');

    // Slash menu opens on '/'
    await page.js('{ const ta = document.querySelector("[data-mc-input]"); ta.value = "/"; ta.dispatchEvent(new Event("input", { bubbles: true })); }');
    await until(() => page.js('!document.querySelector("[data-mc-slash-menu]").hidden && document.querySelectorAll(".mc-slash-opt").length >= 1'),
      'slash menu did not open');
    await page.js('document.querySelector(".mc-slash-opt").click()');
    const slashFilled = await page.js('document.querySelector("[data-mc-input]").value.length > 1');
    assert.equal(slashFilled, true);

    // Handoff creates a new thread with summary in composer
    await page.js('document.querySelector("[data-mc-handoff]").click()');
    await until(() => page.js(`location.hash.startsWith("#muse-chat/mchat-") && location.hash !== ${JSON.stringify('#muse-chat/' + first.id)} && document.querySelector("[data-mc-input]").value.length > 0`),
      'handoff did not switch to new thread with context');

    // Desktop & narrow mobile viewport overflow check
    const desktopOk = await page.js('document.documentElement.scrollWidth <= window.innerWidth + 2');
    assert.equal(desktopOk, true);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await page.js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const mobileOk = await page.js('document.documentElement.scrollWidth <= window.innerWidth + 2');
    assert.equal(mobileOk, true);
  });
});


test('P0-01 CDP cookies preserve <1h expiry & session semantics, P0-02 masks email labels, and P0-04 rejects non-boolean config', async t => {
  const { buildCdpCookiesForAccount } = await import('./lib/local-chat-fixture.mjs');
  const nowSec = 1_800_000_000;
  const cdpParams = buildCdpCookiesForAccount({
    cookie_entries: [
      { name: 'short_tok', value: 's1', domain: '.muse.ai', path: '/', secure: true, httpOnly: true, expires: nowSec + 1800 },
      { name: 'sess_tok', value: 's2', domain: 'muse.ai', path: '/', hostOnly: true, secure: true },
      { name: 'expired_tok', value: 'dead', domain: '.muse.ai', path: '/', expires: nowSec - 10 }
    ]
  }, nowSec);
  assert.equal(cdpParams.length, 2);
  const shortCookie = cdpParams.find(c => c.name === 'short_tok');
  assert.equal(shortCookie.expires, nowSec + 1800);
  const sessCookie = cdpParams.find(c => c.name === 'sess_tok');
  assert.equal(Object.hasOwn(sessCookie, 'expires'), false);
  assert.equal(Object.hasOwn(sessCookie, 'domain'), false);
  assert.equal(sessCookie.url, 'https://muse.ai/');

  const env = await setup(t, { async runTurn() { return { text: 'ok', media: [] }; } });
  const bad1 = await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { autoApproveSafeTools: 'false' } });
  assert.equal(bad1.status, 400);
  const bad2 = await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { memoryIsolationGuard: 'false' } });
  assert.equal(bad2.status, 400);
  const bad3 = await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: 'false' } });
  assert.equal(bad3.status, 400);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });

  const jwtPayload = Buffer.from(JSON.stringify({ email: 'owner_secret@gmail.com' })).toString('base64url');
  const impRes = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: {
      mode: 'single',
      label: '',
      cookieText: `hatch_sess=sess-p02; id_token=eyJhbGciOiJub25lIn0.${jwtPayload}.sig`
    }
  });
  assert.equal(impRes.status, 201);
  assert.equal(impRes.body.accounts[0].detectedName, 'owner_secret@gmail.com');
  assert.doesNotMatch(impRes.body.accounts[0].label, /owner_secret@gmail\.com/);

  // Legacy thread saved on disk with email inside accountLabel must be masked for ordinary creators
  const dir = join(env.root, 'muse-chat', 'threads', env.users.member.id);
  await mkdir(dir, { recursive: true });
  const legacyTid = `mchat-${randomUUID()}`;
  await writeFile(join(dir, `${legacyTid}.json`), JSON.stringify({
    id: legacyTid,
    authorId: env.users.member.id,
    title: '历史邮箱标签对话',
    accountId: 'macc_12345678abcd',
    accountLabel: 'legacy_leak@gmail.com',
    museThreadUrl: 'https://muse.ai/thread/' + randomUUID(),
    status: 'idle',
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [{ role: 'user', skills: [{
      id: `mskg-${randomUUID()}`, scope: 'global', slug: 'shared', title: 'Shared',
      fileCount: 5, hasBundle: true, bundleSize: 200
    }] }]
  }));

  const listRes = await env.http('/api/muse-chat/threads', { actor: 'member' });
  assert.equal(listRes.status, 200);
  assert.doesNotMatch(JSON.stringify(listRes.body), /owner_secret@gmail\.com|legacy_leak@gmail\.com/);
  const detailRes = await env.http(`/api/muse-chat/threads/${legacyTid}`, { actor: 'member' });
  assert.equal(detailRes.status, 200);
  assert.doesNotMatch(detailRes.body.thread.accountLabel || '', /legacy_leak@gmail\.com/);
  const [badge] = detailRes.body.thread.messages[0].skills;
  assert.deepEqual(badge, { id: badge.id, title: 'Shared', slug: 'shared', scope: 'global' });

  const newThread = (await env.http('/api/muse-chat/threads', { actor: 'member', method: 'POST', body: { title: '匿名测试' } })).body.thread;
  await env.http(`/api/muse-chat/threads/${newThread.id}/messages`, { actor: 'member', method: 'POST', body: { text: 'hi' } });
  const done = await waitTurnIdle(env, newThread.id, 'member');
  assert.doesNotMatch(JSON.stringify(done.thread), /owner_secret@gmail\.com/);
});

test('P1-03 rotated cookies survive HTTP->browser fallback, P1-05 waits on pending approval, and P2-03 isolates pending settlement errors', { timeout: 20_000 }, async t => {
  // 1. P1-03: HTTP fallback persists rotated Set-Cookie; driver.checkQuota runs first when present and persists rotated cookies
  const { createMuseChat } = await import('../muse-chat.mjs');
  const qRoot = await mkdtemp(join(parent, 'muse-rot-fallback-'));
  t.after(() => rm(qRoot, { recursive: true, force: true }));
  let seenDriverCookie = null;
  let driverShouldFail = true;
  const sessionFetch = async () => new Response('<html>not-rsc</html>', {
    status: 200,
    headers: { 'set-cookie': 'hatch_sess=rotated-from-http; Path=/; HttpOnly' }
  });
  const chatHttpOnly = createMuseChat(qRoot, {
    isActiveUser: async () => null,
    driver: { async close() {} },
    sessionFetch
  });
  t.after(() => chatHttpOnly.close());
  await chatHttpOnly.ready;
  const aid = (await chatHttpOnly.accounts.importAccounts({ mode: 'single', label: 'RotAcc', cookieText: 'hatch_sess=old-http' })).accounts[0].id;
  const httpFailRes = await chatHttpOnly.checkAccountQuota(aid);
  assert.equal(httpFailRes.ok, false);
  assert.equal((await chatHttpOnly.accounts.getInternal(aid)).cookies.hatch_sess, 'rotated-from-http');
  await chatHttpOnly.close();

  const chat = createMuseChat(qRoot, {
    isActiveUser: async () => null,
    driver: {
      async checkQuota({ account }) {
        seenDriverCookie = account.cookies.hatch_sess;
        if (driverShouldFail) throw new Error('driver unreachable');
        return { quota: { plan: 'Pro', weeklyUsedPct: 12 }, rotatedCookies: { hatch_sess: 'rotated-from-browser' } };
      },
      async close() {}
    },
    sessionFetch
  });
  t.after(() => chat.close());
  await chat.ready;

  const failRes = await chat.checkAccountQuota(aid);
  assert.equal(failRes.ok, false);
  assert.equal(seenDriverCookie, 'rotated-from-http');
  assert.equal((await chat.accounts.getInternal(aid)).cookies.hatch_sess, 'rotated-from-http');

  driverShouldFail = false;
  const okRes = await chat.checkAccountQuota(aid);
  assert.equal(okRes.ok, true);
  assert.equal((await chat.accounts.getInternal(aid)).cookies.hatch_sess, 'rotated-from-browser');

  // 2. P1-05: pendingApproval stops early completion even with stable text and no stop button
  let approvalTicks = 0;
  await assert.rejects(() => waitForMuseReply(
    {
      async js(expr) {
        const s = String(expr);
        if (s.includes('function(baseAgentCount,')) {
          approvalTicks++;
          return JSON.stringify({
            path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 1,
            text: 'Partial text.', tail: 'Partial text.', hasStop: false, lastDomMutAgeMs: 5000,
            pendingApproval: { detected: true, dangerous: false, safeLowRisk: false, label: 'Confirm' }
          });
        }
        if (s.includes('function(baseUserCount)')) return '[]';
        return null;
      }
    },
    { threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 11_000, autoApproveSafeTools: false }
  ), err => err instanceof MuseGenerationError && /等待工具权限确认/.test(err.message));
  assert.ok(approvalTicks > 20, `expected > 20 ticks over 8s approval wait, got ${approvalTicks}`);

  // 3. P2-03: Thread A settlement failure does not block Thread B settlement
  const env = await setup(t);
  const uid = env.users.member.id;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const tDir = join(env.root, 'muse-chat', 'threads', uid);
  await mkdir(tDir, { recursive: true });
  const tidA = `mchat-00000000-0000-4000-8000-000000000001`;
  const tidB = `mchat-00000000-0000-4000-8000-000000000002`;
  const mkPending = (tid, images) => JSON.stringify({
    id: tid, authorId: uid, title: tid, status: 'idle', version: 1, createdAt: Date.now(), updatedAt: Date.now(),
    messages: [{ id: `msg-${randomUUID()}`, turnId: `mturn-${randomUUID()}`, role: 'assistant', stage: 'completed', text: 'ok', attachments: [], usage: { images, videos: 0, hiddenImages: 0, hiddenVideos: 0 }, pendingQuotaDate: today, createdAt: Date.now(), updatedAt: Date.now() }]
  });
  await writeFile(join(tDir, `${tidA}.json`), mkPending(tidA, 1e30));
  await writeFile(join(tDir, `${tidB}.json`), mkPending(tidB, 1));
  await env.restart();
  // Both initially failed or deferred during restart? Actually tidB has valid usage=1 so tidB settles on startup, tidA fails and stays pending; force-test status retry isolation when BOTH start failed on disk after restart:
  await writeFile(join(tDir, `${tidB}.json`), mkPending(tidB, 1e30));
  await env.restart();
  // Now both A & B are in pendingQuotaThreads; fix B on disk while leaving A broken!
  await writeFile(join(tDir, `${tidB}.json`), mkPending(tidB, 1));
  const s1 = await env.http('/api/muse-chat/status', { actor: 'member' });
  assert.equal(s1.status, 400);
  const qMid = await env.http(`/api/admin/muse-chat/quota/${uid}`);
  assert.equal(qMid.body.image.used, 2); // 1 from pre-restart B + 1 from fixed B
  await writeFile(join(tDir, `${tidA}.json`), mkPending(tidA, 1));
  const s2 = await env.http('/api/muse-chat/status', { actor: 'member' });
  assert.equal(s2.status, 200);
  assert.equal(s2.body.quota.image.used, 3);
});

test('P0-04, P1-04, P1-06: real Chromium DOM checks for approval safety, fetch auth scoping and MutationObserver scope', {
  timeout: 20_000,
  skip: skipBrowser
}, async t => {
  const { MUSE_PAGE_INIT_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.enable');
    await page.send('Fetch.enable', {
      patterns: [{ urlPattern: '*muse.ai*' }, { urlPattern: '*cdn.other.test*' }]
    });
    page.onEvent(({ method, params }) => {
      if (method !== 'Fetch.requestPaused') return;
      const ev = params;
      const url = ev.request?.url || '';
      let status = 200;
      let body = '';
      let headers = [{ name: 'Access-Control-Allow-Origin', value: '*' }];
      if (url === 'https://muse.ai/thread/new') {
        headers = [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }];
        body = '<!doctype html><html><body><aside id="side">S</aside><main id="main"><div class="hatch-agent-bubble-bg hatch-chat-groupable-bubble">Ready</div></main></body></html>';
      } else if (url.includes('cdn.other.test') || url.includes('/media/') || url.includes('/api/session')) {
        status = 401;
        body = '{"error":"Unauthorized"}';
      }
      void page.send('Fetch.fulfillRequest', {
        requestId: ev.requestId,
        responseCode: status,
        responseHeaders: headers,
        body: Buffer.from(body, 'utf8').toString('base64')
      }).catch(() => {});
    });

    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: MUSE_PAGE_INIT_JS });
    await page.send('Page.navigate', { url: 'https://muse.ai/thread/new' });
    await until(() => page.js('Boolean(window.__lumaMutObserver && document.querySelector("#main"))').catch(() => false),
      'muse.ai harness page did not initialize');

    // P1-06: sidebar and non-reply main sibling mutations must NOT advance __lumaLastDomMutAt; reply bubble mutation MUST
    const tBase = await page.js('window.__lumaLastDomMutAt = 1000; document.querySelector("#side").textContent = "tick"; document.querySelector("#main").insertAdjacentText("beforeend", "!"); new Promise(r => setTimeout(() => r(window.__lumaLastDomMutAt), 60))', { awaitPromise: true });
    assert.equal(tBase, 1000);
    const tMain = await page.js('document.querySelector(".hatch-agent-bubble-bg").insertAdjacentText("beforeend", "!"); new Promise(r => setTimeout(() => r(window.__lumaLastDomMutAt), 60))', { awaitPromise: true });
    assert.ok(tMain > 1000);

    // P1-04: cross-origin & /media/ 401 do NOT invalidate auth; /api/session 401 DOES
    await page.js('fetch("https://cdn.other.test/a.png").catch(()=>{}); fetch("/media/thumb.png").catch(()=>{}); new Promise(r => setTimeout(r, 80))', { awaitPromise: true });
    assert.equal(await page.js('window.__lumaAuthInvalid || null'), null);
    await page.js('fetch("/api/session").catch(()=>{}); new Promise(r => setTimeout(r, 80))', { awaitPromise: true });
    assert.equal(await page.js('window.__lumaAuthInvalid || null'), 'http_401');

    // P0-04: Settings dialog ignored, unknown tool stopped, low-risk web_search single-allow clicked
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d1 = document.createElement('div');
      d1.setAttribute('role', 'dialog');
      d1.innerHTML = '<p>系统设置 · 主题与语言</p><button id="s-ok">确认</button><button id="s-no">取消</button>';
      d1.onclick = e => { if (e.target.id === 's-ok') window.__clickedSettings = true; };
      document.body.append(d1);
    })()`);
    const st1 = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(st1.pendingApproval, null);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'none');
    assert.equal(await page.js('Boolean(window.__clickedSettings)'), false);

    await page.js(`(() => {
      document.body.innerHTML = '';
      const d2 = document.createElement('div');
      d2.setAttribute('role', 'dialog');
      d2.innerHTML = '<p>Plugin wants to run unknown_custom_tool</p><button>Allow</button><button>Reject</button>';
      document.body.append(d2);
    })()`);
    const st2 = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(st2.pendingApproval.detected, true);
    assert.equal(st2.pendingApproval.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');

    await page.js(`(() => {
      document.body.innerHTML = '';
      const d3 = document.createElement('div');
      d3.setAttribute('role', 'dialog');
      d3.setAttribute('data-tool-name', 'web_search');
      d3.innerHTML = '<p>Assistant wants to run web_search</p><button id="allow1">Allow once</button><button>Deny</button>';
      document.getElementById = document.getElementById;
      d3.querySelector('#allow1').addEventListener('click', () => { window.__approvedSafe = true; });
      document.body.append(d3);
    })()`);
    const st3 = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(st3.pendingApproval.safeLowRisk, true);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'approved');
    assert.equal(await page.js('Boolean(window.__approvedSafe)'), true);
  });
});

test('P0-03, P1-07, P1-08, P2-01: browser UI isolation across accounts, single-turn skill, handoff race & slash menu keyboard', {
  timeout: 25_000,
  skip: skipBrowser
}, async t => {
  const seenPrompts = [];
  const env = await setup(t, {
    async runTurn({ prompt }) {
      seenPrompts.push(prompt);
      return { text: `Echo: ${prompt}`, media: [] };
    }
  });
  await env.app.museChat.saveConfig({ enabled: true, memoryIsolationGuard: false, autoApproveSafeTools: false });
  await env.app.museChat.accounts.importAccounts({ mode: 'batch', batchText: 'UI2 | hatch_sess=ui2-sess' });
  const tA = await env.app.museChat.createThread(env.users.member, { title: 'Thread A' });
  const tB = await env.app.museChat.createThread(env.users.member, { title: 'Thread B' });
  await env.http(`/api/muse-chat/threads/${tA.id}/messages`, {
    actor: 'member', method: 'POST', body: { text: 'Context from A' }
  });
  await waitTurnIdle(env, tA.id, 'member');

  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat/${tA.id}` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-open-cards]"))').catch(() => false), 'UI did not mount');

    // P0-03 & P1-07: User A creates a private text skill for one turn only.
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-skill-form]"))'), 'skills missing');
    assert.equal(await page.js('Boolean(document.querySelector("[data-mc-cc-form],[data-mc-cc-attach]"))'), false);
    await page.js('document.querySelector("[data-mc-skill-tab=text]").click()');
    await page.js('{ const f = document.querySelector("[data-mc-skill-form]"); f.elements.title.value = "Member Secret Skill"; f.elements.skillMd.value = "Secret lore XYZ"; f.requestSubmit(); }');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-skill-attach]"))'), 'new skill did not render');
    await page.js('document.querySelector("[data-mc-skill-attach]").click(); document.querySelector("[data-mc-sub-close]").click();');

    // Turn 2 must NOT reuse a single-turn skill.
    await page.js('{ const ta = document.querySelector("[data-mc-input]"); ta.value = "Turn one"; ta.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("[data-mc-send]").click(); }');
    await until(() => page.js('document.querySelector(".mc-messages")?.innerText.includes("Turn one") && !document.querySelector("[data-mc-send]").disabled'), 'turn 1 failed');
    assert.match(seenPrompts.at(-1), /Secret lore XYZ[\s\S]*Turn one/);

    await page.js('{ const ta = document.querySelector("[data-mc-input]"); ta.value = "Turn two"; ta.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("[data-mc-send]").click(); }');
    await until(() => page.js('document.querySelector(".mc-messages")?.innerText.includes("Turn two") && !document.querySelector("[data-mc-send]").disabled'), 'turn 2 failed');
    assert.equal(seenPrompts.at(-1), 'Turn two');

    // P1-08: Delayed handoff on Thread A must not overwrite draft typed after switching to Thread B
    await page.js(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/muse-chat/threads') && opts?.method === 'POST' && !String(url).includes('/messages')) {
          await new Promise(resolve => { window.__releaseHandoff = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-handoff]').click();
    })()`);
    await until(() => page.js('typeof window.__releaseHandoff === "function"'), 'handoff request did not start');
    await page.js(`document.querySelector(${JSON.stringify('[data-mc-select="' + tB.id + '"]')}).click()`);
    await until(() => page.js(`location.hash === ${JSON.stringify('#muse-chat/' + tB.id)}`), 'did not switch to Thread B');
    await page.js('{ const ta = document.querySelector("[data-mc-input]"); ta.value = "Draft on B"; ta.dispatchEvent(new Event("input", { bubbles: true })); }');
    await page.js('window.fetch = window.__origFetch; window.__releaseHandoff();');
    await delay(120);
    assert.equal(await page.js('location.hash'), `#muse-chat/${tB.id}`);
    assert.equal(await page.js('document.querySelector("[data-mc-input]").value'), 'Draft on B');

    // P2-01: Narrow viewport 390x844 aria-controls, scroll-into-view & slash close on quick pill click
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert.equal(await page.js('document.querySelector("[data-mc-input]").getAttribute("aria-controls")'), 'mc-slash-listbox');
    await page.js('{ const ta = document.querySelector("[data-mc-input]"); ta.value = "/"; ta.dispatchEvent(new Event("input", { bubbles: true })); ta.focus(); }');
    await until(() => page.js('!document.querySelector("[data-mc-slash-menu]").hidden && document.querySelectorAll(".mc-slash-opt").length > 2'), 'slash menu did not show');
    for (let i = 0; i < 6; i++) {
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
    }
    const activeInView = await page.js(`(() => {
      const m = document.querySelector('[data-mc-slash-menu]').getBoundingClientRect();
      const a = document.querySelector('.mc-slash-opt.is-active').getBoundingClientRect();
      return a.bottom <= m.bottom + 2 && a.top >= m.top - 2;
    })()`);
    assert.equal(activeInView, true);

    await page.js('document.querySelector(".mc-quick-pill[data-mc-quick-id]").click()');
    assert.equal(await page.js('document.querySelector("[data-mc-slash-menu]").hidden'), true);

    // P0-03: Switch cookie in same browser to User B ('other') via about:blank reset and verify Member Secret Skill is invisible
    await page.send('Page.navigate', { url: 'about:blank' });
    await until(() => page.js('location.href === "about:blank"').catch(() => false), 'about:blank transition failed');
    const otherCookieVal = env.cookies.other.slice(env.cookies.other.indexOf('=') + 1);
    const cookieName = env.cookies.other.slice(0, env.cookies.other.indexOf('='));
    await page.send('Network.setCookie', { name: cookieName, value: otherCookieVal, url: env.base(), httpOnly: true });
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-open-cards]"))').catch(() => false), 'User B UI did not load');
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-skill-form]"))'), 'User B skill modal did not open');
    const seesSecret = await page.js('document.body.innerText.includes("Member Secret Skill")');
    assert.equal(seesSecret, false);
  });
});


test('recheck P0-02 cancelTurn masks historical email labels & P1-03 retains full cookie attributes across HTTP->browser fallback and restart', async t => {
  // 1. P0-02: cancelTurn must mask email in historical thread
  let releaseTurn;
  const turnGate = new Promise(r => { releaseTurn = r; });
  t.after(() => releaseTurn?.());
  const env = await setup(t, { async runTurn() { await turnGate; return { text: 'done', media: [] }; } });
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const accImp = await env.http('/api/admin/muse-chat/accounts', { method: 'POST', body: { mode: 'batch', batchText: 'Anon | hatch_sess=s-cancel' } });
  const liveAccId = accImp.body.accounts[0].id;

  const tid = `mchat-${randomUUID()}`;
  const dir = join(env.root, 'muse-chat', 'threads', env.users.member.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${tid}.json`), JSON.stringify({
    id: tid, authorId: env.users.member.id, title: '邮箱脱敏测试',
    accountId: liveAccId, accountLabel: 'legacy_owner@gmail.com',
    museThreadUrl: null, status: 'idle', version: 1, createdAt: Date.now(), updatedAt: Date.now(), messages: []
  }));
  const rList = await env.http('/api/muse-chat/threads', { actor: 'member' });
  const rGet = await env.http(`/api/muse-chat/threads/${tid}`, { actor: 'member' });
  const rRen = await env.http(`/api/muse-chat/threads/${tid}`, { actor: 'member', method: 'PATCH', body: { title: '重命名后' } });
  const rSend = await env.http(`/api/muse-chat/threads/${tid}/messages`, { actor: 'member', method: 'POST', body: { text: 'go' } });
  assert.equal(rSend.status, 202);
  const rCancel = await env.http(`/api/muse-chat/threads/${tid}/cancel`, { actor: 'member', method: 'POST' });
  assert.equal(rCancel.status, 200);
  for (const res of [rList, rGet, rRen, rSend, rCancel]) {
    assert.doesNotMatch(JSON.stringify(res.body), /legacy_owner@gmail\.com/);
  }
  releaseTurn();
  await waitTurnIdle(env, tid, 'member');

  // 2. P1-03: /api + HttpOnly attributes survive HTTP rotation -> browser fallback (fail & success) -> restart
  const { createMuseChat } = await import('../muse-chat.mjs');
  const { selectCookiesForUrl } = await import('../muse-accounts.mjs');
  const { buildCdpCookiesForAccount } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-p103-attrs-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let cdpSeen = [];
  let driverMode = 'fail';
  const sessionFetch = async () => new Response('<html>fallback</html>', {
    status: 200,
    headers: { 'set-cookie': 'api_only=api-v1; Domain=muse.ai; Path=/api; HttpOnly; Secure' }
  });
  const makeChat = (withQuota = true) => createMuseChat(root, {
    isActiveUser: async () => null,
    driver: {
      ...(withQuota ? {
        async checkQuota({ account }) {
          cdpSeen = buildCdpCookiesForAccount(account);
          if (driverMode === 'fail') throw new Error('driver down');
          return {
            quota: { plan: 'Pro', weeklyUsedPct: 25 },
            rotatedCookies: { hatch_sess: 'sess-b2', api_only: 'api-v2' },
            rotatedEntries: [
              { name: 'hatch_sess', value: 'sess-b2', domain: '.muse.ai', path: '/', httpOnly: true, secure: true },
              { name: 'api_only', value: 'api-v2', domain: 'muse.ai', path: '/api', httpOnly: true, hostOnly: true, secure: true }
            ]
          };
        }
      } : {}),
      async close() {}
    },
    sessionFetch
  });

  // Fallback HTTP path retains /api+HttpOnly entry on disk
  let chat = makeChat(false);
  await chat.ready;
  const aid = (await chat.accounts.importAccounts({ mode: 'single', label: 'AttrAcc', cookieText: 'hatch_sess=sess-init' })).accounts[0].id;
  await chat.checkAccountQuota(aid);
  await chat.close();

  chat = makeChat(true);
  await chat.ready;

  // Fail path: driver receives persisted /api+HttpOnly entry and retains it on disk
  await chat.checkAccountQuota(aid);
  const cdpApi = cdpSeen.find(c => c.name === 'api_only');
  assert.equal(cdpApi?.path, '/api');
  assert.equal(cdpApi?.httpOnly, true);

  let accSnap = await chat.accounts.getInternal(aid);
  assert.equal(selectCookiesForUrl(accSnap, 'https://muse.ai/').some(c => c.name === 'api_only'), false);
  assert.equal(selectCookiesForUrl(accSnap, 'https://muse.ai/api/session').find(c => c.name === 'api_only')?.value, 'api-v1');

  // Success path + restart: root excludes api_only, /api includes api-v2 with httpOnly
  driverMode = 'ok';
  await chat.checkAccountQuota(aid);
  await chat.close();
  chat = makeChat();
  await chat.ready;
  t.after(() => chat.close());
  accSnap = await chat.accounts.getInternal(aid);
  const rootAfter = selectCookiesForUrl(accSnap, 'https://muse.ai/');
  const apiAfter = selectCookiesForUrl(accSnap, 'https://muse.ai/api/session');
  assert.equal(rootAfter.some(c => c.name === 'api_only'), false);
  assert.equal(apiAfter.find(c => c.name === 'api_only')?.value, 'api-v2');
  assert.equal(apiAfter.find(c => c.name === 'api_only')?.httpOnly, true);
});

test('recheck P0-04, P1-05, P1-06: Chromium DOM prose vs tool identity, bare Allow, Allow once+Cancel & main-timer scope', {
  timeout: 20_000,
  skip: skipBrowser
}, async t => {
  const { MUSE_PAGE_INIT_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.enable');
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*muse.ai*' }] });
    page.onEvent(({ method, params }) => {
      if (method !== 'Fetch.requestPaused') return;
      void page.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from('<!doctype html><html><body><aside id="side"></aside><main id="main"><div id="main-timer">0</div><div class="hatch-agent-bubble-bg hatch-chat-groupable-bubble">Ready</div></main></body></html>', 'utf8').toString('base64')
      }).catch(() => {});
    });

    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: MUSE_PAGE_INIT_JS });
    await page.send('Page.navigate', { url: 'https://muse.ai/thread/new' });
    await until(() => page.js('Boolean(window.__lumaMutObserver && document.querySelector("#main-timer"))').catch(() => false), 'harness page did not mount');

    // P1-06: Unrelated timer inside <main> MUST NOT advance __lumaLastDomMutAt; reply bubble mutation MUST
    const tTimer = await page.js('window.__lumaLastDomMutAt = 1000; document.querySelector("#main-timer").textContent = "99"; new Promise(r => setTimeout(() => r(window.__lumaLastDomMutAt), 60))', { awaitPromise: true });
    assert.equal(tTimer, 1000);
    const tBubble = await page.js('document.querySelector(".hatch-agent-bubble-bg").textContent = "Ready..."; new Promise(r => setTimeout(() => r(window.__lumaLastDomMutAt), 60))', { awaitPromise: true });
    assert.ok(tBubble > 1000);

    // P0-04: Unknown tool mentioning "preview" or "web_search" in prose must still be rejected as unknown
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.innerHTML = '<p>Plugin wants to run <code>custom_script</code>. Description: preview search results safely like web_search.</p><button>Allow once</button><button>Cancel</button>';
      document.body.append(d);
    })()`);
    const stProse = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(stProse.pendingApproval?.detected, true);
    assert.equal(stProse.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');

    // P0-04: Explicit web_search with bare "Allow" (not "Allow once") -> detected but NOT auto-approved
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.innerHTML = '<p>Tool: web_search</p><button>Allow</button><button>Cancel</button>';
      document.body.append(d);
    })()`);
    const stBare = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(stBare.pendingApproval?.detected, true);
    assert.equal(stBare.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');

    // P1-05 & P0-04: Plain [role="dialog"] with explicit tool identity + "Allow once" + "Cancel" -> detected:true & approved ONLY for web_search
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.setAttribute('data-tool-name', 'web_search');
      d.innerHTML = '<p>Assistant wants to run web_search</p><button id="a1">Allow once</button><button>Cancel</button>';
      d.querySelector('#a1').addEventListener('click', () => { window.__okOnce = true; });
      document.body.append(d);
    })()`);
    const stOnce = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(stOnce.pendingApproval?.detected, true);
    assert.equal(stOnce.pendingApproval?.safeLowRisk, true);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'approved');
    assert.equal(await page.js('Boolean(window.__okOnce)'), true);
  });
});

test('recheck P0-03, P1-07, P1-08, NEW-01, NEW-02: quick prompt storage failures, first-send 429, in-thread handoff edit & admin query race', {
  timeout: 30_000,
  skip: skipBrowser
}, async t => {
  const env = await setup(t, { async runTurn({ prompt }) { return { text: `Echo: ${prompt}`, media: [] }; } });
  await env.app.museChat.saveConfig({ enabled: true, memoryIsolationGuard: false, autoApproveSafeTools: false });
  await env.app.museChat.accounts.importAccounts({ mode: 'batch', batchText: 'UI3 | hatch_sess=ui3-sess' });

  // Member Chromium tests: NEW-02, P0-03, P1-07, P1-08
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await env.app.museChat.skills.createPersonal(env.users.member, { skillMd: '# PrivateSkill' });
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-open-quick]"))').catch(() => false), 'UI did not mount');

    // NEW-02: a failed browser write must leave the quick template available for retry.
    await page.js(`(() => {
      document.querySelector('[data-mc-open-quick]').click();
      const form = document.querySelector('[data-mc-qp-form]');
      form.elements.label.value = 'MyShortcut';
      form.elements.content.value = 'Private template';
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
      try { form.requestSubmit(); } finally { Storage.prototype.setItem = save; }
    })()`);
    assert.equal(await page.js('document.querySelector("[data-mc-qp-form]").elements.label.value'), 'MyShortcut');
    await page.js('document.querySelector("[data-mc-qp-form]").requestSubmit()');
    assert.equal(await page.js('document.querySelector("[data-mc-quick-strip]").innerText.includes("MyShortcut")'), true);
    await page.js('document.querySelector("[data-mc-sub-close]").click()');
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-skill-attach]"))'), 'skill missing');

    // P1-07: the first POST /messages returns 429; the skill stays attached.
    await page.js(`(() => {
      Array.from(document.querySelectorAll('[data-mc-skill-attach]')).at(-1).click();
      document.querySelector('[data-mc-sub-close]').click();
      window.__origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).includes('/messages') && opts?.method === 'POST') {
          return new Response(JSON.stringify({ message: 'rate limit' }), { status: 429, headers: { 'content-type': 'application/json' } });
        }
        return window.__origFetch(url, opts);
      };
      const ta = document.querySelector('[data-mc-input]');
      ta.value = 'First failed turn';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-send]').click();
    })()`);
    await until(() => page.js('!document.querySelector("[data-mc-send]").disabled && location.hash.startsWith("#muse-chat/mchat-")'), '429 failure did not settle');
    assert.equal(await page.js('document.querySelectorAll(".mc-attached-cards .mc-card-chip").length'), 1);

    // Restore fetch, send actual turn so handoff button appears
    await page.js('window.fetch = window.__origFetch; document.querySelector("[data-mc-send]").click();');
    await until(() => page.js('document.querySelector(".mc-messages")?.innerText.includes("First failed turn") && Boolean(document.querySelector("[data-mc-handoff]"))'), 'turn did not finish');
    const aHash = await page.js('location.hash');

    // P1-08: Trigger handoff then edit inside Thread A while delayed -> must stay on Thread A with draft intact!
    await page.js(`(() => {
      window.fetch = async (url, opts) => {
        if (String(url).endsWith('/api/muse-chat/threads') && opts?.method === 'POST') {
          await new Promise(resolve => { window.__relHandoff = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-handoff]').click();
    })()`);
    await until(() => page.js('typeof window.__relHandoff === "function"'), 'handoff not started');
    await page.js('{ const ta = document.querySelector("[data-mc-input]"); ta.value = "Edited in A"; ta.dispatchEvent(new Event("input", { bubbles: true })); }');
    await page.js('window.fetch = window.__origFetch; window.__relHandoff();');
    await delay(120);
    assert.equal(await page.js('location.hash'), aHash);
    assert.equal(await page.js('document.querySelector("[data-mc-input]").value'), 'Edited in A');

    // P0-03: Switch to User B; private skills and quick templates stay isolated.
    await page.send('Page.navigate', { url: 'about:blank' });
    await until(() => page.js('location.href === "about:blank"').catch(() => false), 'about:blank failed');
    const otherCookieVal = env.cookies.other.slice(env.cookies.other.indexOf('=') + 1);
    const cookieName = env.cookies.other.slice(0, env.cookies.other.indexOf('='));
    await page.send('Network.setCookie', { name: cookieName, value: otherCookieVal, url: env.base(), httpOnly: true });
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-open-cards]"))').catch(() => false), 'User B failed to mount');
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-skill-form]"))'), 'User B modal failed');
    await until(() => page.js('document.querySelector("[data-mc-skills-section]").innerText.includes("暂无技能")'), 'skills did not load');
    assert.doesNotMatch(await page.js('document.body.innerText'), /PrivateSkill|MyShortcut/);
  });

  // NEW-01: Admin stale out-of-order user quota lookup must never hijack Save target
  const uidA = env.users.member.id;
  const uidB = env.users.other.id;
  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-admin-settings]"))').catch(() => false), 'admin view missing');
    await page.js('document.querySelector("[data-mc-admin-settings]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-user-quota-form]") && !document.querySelector("[data-mc-cfg-form] [type=submit]").disabled)'), 'settings dialog not ready');

    await page.js(`(() => {
      window.__savedTargets = [];
      window.__origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        const s = String(url);
        if (s.includes(${JSON.stringify(uidA)}) && (!opts?.method || opts.method === 'GET')) {
          await new Promise(resolve => { window.__relA = resolve; });
        }
        if (opts?.method === 'PUT' && s.includes('/api/admin/muse-chat/quota/')) {
          window.__savedTargets.push(s);
        }
        return window.__origFetch(url, opts);
      };
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidA)};
      document.querySelector('[data-mc-user-lookup]').click();
    })()`);
    await until(() => page.js('typeof window.__relA === "function"'), 'query A did not start');

    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidB)};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-user-lookup]').click();
    })()`);
    await until(() => page.js(`document.querySelector("[data-mc-user-quota-status]")?.innerText.includes("今日生图已用")`), 'query B did not populate');

    // Release stale A response and save -> must keep B and PUT B!
    await page.js('window.__relA();');
    await delay(80);
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form]").elements.userId.value'), uidB);
    await page.js('document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value = "99"; document.querySelector("[data-mc-user-quota-form]").requestSubmit();');
    await until(() => page.js('window.__savedTargets.length === 1'), 'PUT quota did not fire');
    assert.ok(await page.js(`window.__savedTargets[0].includes(${JSON.stringify(uidB)})`));
    assert.ok(!(await page.js(`window.__savedTargets[0].includes(${JSON.stringify(uidA)})`)));
  });
});

test('review-3 P0-04, P1-05, P1-06: inline code tag in prose, non-standard reject label & sibling replacement inside main', {
  timeout: 20_000,
  skip: skipBrowser
}, async t => {
  const { MUSE_PAGE_INIT_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.enable');
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*muse.ai*' }] });
    page.onEvent(({ method, params }) => {
      if (method !== 'Fetch.requestPaused') return;
      void page.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from('<!doctype html><html><body><main id="main"><div id="main-clock">12:00</div><div class="hatch-agent-bubble-bg hatch-chat-groupable-bubble">Done</div></main></body></html>', 'utf8').toString('base64')
      }).catch(() => {});
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: MUSE_PAGE_INIT_JS });
    await page.send('Page.navigate', { url: 'https://muse.ai/thread/new' });
    await until(() => page.js('Boolean(window.__lumaMutObserver && document.querySelector("#main-clock"))').catch(() => false), 'harness page did not mount');

    // P1-06: Replacing a sibling node inside <main> must NOT update __lumaLastDomMutAt
    const mutRes = await page.js(`(() => {
      window.__lumaLastDomMutAt = 1000;
      const rep = document.createElement('div');
      rep.id = 'main-clock-2';
      rep.textContent = '12:01';
      document.querySelector('#main-clock').replaceWith(rep);
      return new Promise(r => setTimeout(() => r(window.__lumaLastDomMutAt), 60));
    })()`, { awaitPromise: true });
    assert.equal(mutRes, 1000);

    // P0-04: Calendar dialog containing inline <code>web_search</code> in prose must NOT auto-approve
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.innerHTML = '<p>Calendar prompt: run <code>web_search</code> fallback check before modifying event?</p><button id="a1">Allow once</button><button>Deny</button>';
      d.querySelector('#a1').addEventListener('click', () => { window.__badClick = true; });
      document.body.append(d);
    })()`);
    const stInline = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(stInline.pendingApproval?.detected, true);
    assert.equal(stInline.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('Boolean(window.__badClick)'), false);

    // P1-05: Approval dialog with non-standard reject label "Not now" must still be detected!
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.innerHTML = '<p>Assistant wants to run calendar_lookup</p><button>Allow once</button><button>Not now</button>';
      document.body.append(d);
    })()`);
    const stNotNow = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(stNotNow.pendingApproval?.detected, true);
    assert.equal(stNotNow.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
  });
});

test('review-3 P1-08, NEW-01: file/skill attachment cancels handoff hijack & admin user quota resets stale fields', {
  timeout: 30_000,
  skip: skipBrowser
}, async t => {
  const env = await setup(t, { async runTurn({ prompt }) { return { text: `Echo: ${prompt}`, media: [] }; } });
  await env.app.museChat.saveConfig({ enabled: true, memoryIsolationGuard: false, autoApproveSafeTools: false });
  await env.app.museChat.accounts.importAccounts({ mode: 'batch', batchText: 'UI4 | hatch_sess=ui4-sess' });

  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await env.app.museChat.skills.createPersonal(env.users.member, { skillMd: '# ReviewSkill' });
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-open-cards]"))').catch(() => false), 'UI did not mount');
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-skill-attach]"))'), 'skill missing');
    // P1-08: Send turn to enable handoff, then attach pending file during delayed handoff -> stay on Thread A with file!
    await page.js(`(() => {
      document.querySelector('[data-mc-sub-close]').click();
      const ta = document.querySelector('[data-mc-input]');
      ta.value = 'Turn for P1-08';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-send]').click();
    })()`);
    await until(() => page.js('document.querySelector(".mc-messages")?.innerText.includes("Turn for P1-08") && Boolean(document.querySelector("[data-mc-handoff]"))'), 'turn did not finish');
    const threadAHash = await page.js('location.hash');

    await page.js(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).endsWith('/api/muse-chat/threads') && opts?.method === 'POST') {
          await new Promise(resolve => { window.__relHandoffFile = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-handoff]').click();
    })()`);
    await until(() => page.js('typeof window.__relHandoffFile === "function"'), 'handoff did not start');
    await page.js(`(() => {
      const inp = document.querySelector('[data-mc-file-input]');
      const dt = new DataTransfer();
      dt.items.add(new File(['hello'], 'ref.txt', { type: 'text/plain' }));
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await page.js('window.fetch = window.__origFetch; window.__relHandoffFile();');
    await delay(120);
    assert.equal(await page.js('location.hash'), threadAHash);
    assert.equal(await page.js('document.querySelectorAll(".mc-pending-files .mc-pending-item").length'), 1);

    // P1-08 second scenario: attach a skill during delayed handoff -> stay on Thread A!
    await page.js(`(() => {
      window.fetch = async (url, opts) => {
        if (String(url).endsWith('/api/muse-chat/threads') && opts?.method === 'POST') {
          await new Promise(resolve => { window.__relHandoffCard = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-handoff]').click();
    })()`);
    await until(() => page.js('typeof window.__relHandoffCard === "function"'), 'skill handoff did not start');
    await page.js(`(() => {
      document.querySelector('[data-mc-open-cards]').click();
    })()`);
    await until(() => page.js('Boolean(document.querySelector("[data-mc-skill-attach]"))'), 'card attach missing');
    await page.js('document.querySelector("[data-mc-skill-attach]").click(); document.querySelector("[data-mc-sub-close]").click();');
    await page.js('window.fetch = window.__origFetch; window.__relHandoffCard();');
    await delay(120);
    assert.equal(await page.js('location.hash'), threadAHash);
    assert.equal(await page.js('document.querySelectorAll(".mc-attached-cards .mc-card-chip").length'), 1);
  });

  // NEW-01: Load User B quota (37/11), type User A UUID without querying -> inputs cleared & Save/Reset disabled!
  const uidA = env.users.member.id;
  const uidB = env.users.other.id;
  const putB = await env.http(`/api/admin/muse-chat/quota/${uidB}`, {
    method: 'PUT',
    body: { imageDaily: 37, videoDaily: 11 }
  });
  assert.equal(putB.status, 200);
  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-admin-settings]"))').catch(() => false), 'admin view missing');
    await page.js('document.querySelector("[data-mc-admin-settings]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-user-quota-form]") && !document.querySelector("[data-mc-cfg-form] [type=submit]").disabled)'), 'settings not ready');

    // Initially Save & Reset MUST be disabled
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), true);
    assert.equal(await page.js('document.querySelector("[data-mc-user-reset]").disabled'), true);

    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidB)};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-user-lookup]').click();
    })()`);
    await until(() => page.js('document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === "37" && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), 'User B quota did not load');

    // Change userId to uidA without pressing 查询 -> inputs MUST clear and Save/Reset MUST disable!
    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidA)};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value'), '');
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form]").elements.videoDaily.value'), '');
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), true);
    assert.equal(await page.js('document.querySelector("[data-mc-user-reset]").disabled'), true);
  });
});

test('review-4 P0-04, P1-05 & P1-06: root tool attrs vs prose examples, approve-only buttons blocking completion & baseline bubble updates', {
  timeout: 30_000,
  skip: skipBrowser
}, async t => {
  const { MUSE_PAGE_INIT_JS, MARK_BASELINE_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS, waitForMuseReply } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.enable');
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*muse.ai*' }] });
    page.onEvent(({ method, params }) => {
      if (method !== 'Fetch.requestPaused') return;
      void page.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(
          '<!doctype html><html><body><main id="main"><div class="hatch-chat-groupable-bubble chat-user-bubble">Hi</div><div id="hist-bubble" class="hatch-agent-bubble-bg hatch-chat-groupable-bubble">Old answer</div></main></body></html>',
          'utf8'
        ).toString('base64')
      }).catch(() => {});
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: MUSE_PAGE_INIT_JS });
    await page.send('Page.navigate', { url: 'https://muse.ai/thread/new' });
    await until(() => page.js('Boolean(window.__lumaMutObserver && document.querySelector("#hist-bubble"))').catch(() => false), 'harness page did not mount');

    // P0-04: Root data-tool-name="calendar_lookup" + prose example "Assistant wants to run web_search" -> zero clicks!
    await page.js(`(() => {
      window.__clicks = 0;
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.setAttribute('data-tool-name', 'calendar_lookup');
      d.innerHTML = '<p>Description: for example, Assistant wants to run web_search.</p><button id="a1">Allow once</button><button>Deny</button>';
      d.querySelector('#a1').addEventListener('click', () => { window.__clicks++; });
      document.body.append(d);
    })()`);
    const stRootAttr = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(stRootAttr.pendingApproval?.detected, true);
    assert.equal(stRootAttr.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('window.__clicks'), 0);

    // P0-04: Conflicting root attr + standalone headline line -> zero clicks!
    await page.js(`(() => {
      const d = document.querySelector('[role="dialog"]');
      d.innerHTML = '<p>Assistant wants to run web_search</p><button id="a2">Allow once</button><button>Deny</button>';
      d.querySelector('#a2').addEventListener('click', () => { window.__clicks++; });
    })()`);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('window.__clicks'), 0);

    // P0-04: Pure prose example without structured slot -> zero clicks!
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.innerHTML = '<p>Description: Assistant wants to run web_search before proceeding.</p><button id="a3">Allow once</button><button>Deny</button>';
      d.querySelector('#a3').addEventListener('click', () => { window.__clicks++; });
      document.body.append(d);
    })()`);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('window.__clicks'), 0);

    // P1-05: Approve-only buttons ([Allow once] + [Allow always], no reject btn) still detected and blocks completion!
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.setAttribute('data-tool-name', 'web_search');
      d.innerHTML = '<p>Choose permission for this tool</p><button id="ao">Allow once</button><button>Allow always</button>';
      d.querySelector('#ao').addEventListener('click', () => { window.__clicks++; window.__approvedOnlyPair = true; d.remove(); });
      document.body.append(d);
    })()`);
    const stApproveOnly = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(stApproveOnly.pendingApproval?.detected, true);
    assert.equal(stApproveOnly.pendingApproval?.safeLowRisk, true);

    // Build DOM state with historical baseline bubble + new reply bubble for waitForMuseReply + P1-05 + P1-06 checks
    await page.js(`(() => {
      document.body.innerHTML = '<main id="main"><div class="hatch-chat-groupable-bubble chat-user-bubble">Hi</div><div id="hist-bubble" class="hatch-agent-bubble-bg hatch-chat-groupable-bubble">Old</div></main>';
    })()`);
    const baseline = JSON.parse(await page.js(MARK_BASELINE_JS));
    await page.js(`(() => {
      const m = document.querySelector('#main');
      const u = document.createElement('div');
      u.className = 'hatch-chat-groupable-bubble chat-user-bubble';
      u.textContent = 'Next';
      const cur = document.createElement('div');
      cur.id = 'cur-bubble';
      cur.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
      cur.textContent = 'Stable reply';
      m.append(u, cur);
    })()`);

    // P1-06: Baseline historical bubble mutations MUST NOT touch __lumaLastDomMutAt; current bubble MUST
    const tHist = await page.js('window.__lumaLastDomMutAt = 1000; document.querySelector("#hist-bubble").textContent = "Old ticked"; new Promise(r => setTimeout(() => r(window.__lumaLastDomMutAt), 60))', { awaitPromise: true });
    assert.equal(tHist, 1000);
    const tCur = await page.js('document.querySelector("#cur-bubble").textContent = "Stable reply."; new Promise(r => setTimeout(() => r(window.__lumaLastDomMutAt), 60))', { awaitPromise: true });
    assert.ok(tCur > 1000);

    // Run waitForMuseReply with historical bubble mutating every 250ms AND an approve-only dialog that manually closes at 700ms!
    await page.js(`(() => {
      const d = document.createElement('div');
      d.id = 'perm-dlg';
      d.setAttribute('role', 'dialog');
      d.setAttribute('data-tool-name', 'calendar_lookup');
      d.innerHTML = '<p>Approve tool run</p><button>Allow once</button><button>Allow always</button>';
      document.body.append(d);
      window.__histTick = 0;
      window.__histTimer = setInterval(() => {
        const hb = document.querySelector('#hist-bubble');
        if (hb) hb.textContent = 'Old tick ' + (++window.__histTick);
      }, 250);
      setTimeout(() => { document.querySelector('#perm-dlg')?.remove(); }, 700);
    })()`);

    const waitRes = await waitForMuseReply(page, {
      threadUrl: 'https://muse.ai/thread/new',
      baselineSrcs: new Set(baseline.baselineSrcs),
      baseUserCount: baseline.baseUserCount,
      baseAgentCount: baseline.baseAgentCount,
      timeoutMs: 12_000,
      autoApproveSafeTools: false
    });
    await page.js('clearInterval(window.__histTimer)');
    assert.equal(waitRes.lastText, 'Stable reply.');

    // Auto-approve path on approve-only web_search dialog clicks once & completes
    await page.js(`(() => {
      window.__clicks = 0;
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.setAttribute('data-tool-name', 'web_search');
      d.innerHTML = '<p>Approve tool run</p><button id="sao">Allow once</button><button>Allow always</button>';
      d.querySelector('#sao').addEventListener('click', () => { window.__clicks++; d.remove(); });
      document.body.append(d);
    })()`);
    const autoRes = await waitForMuseReply(page, {
      threadUrl: 'https://muse.ai/thread/new',
      baselineSrcs: new Set(baseline.baselineSrcs),
      baseUserCount: baseline.baseUserCount,
      baseAgentCount: baseline.baseAgentCount,
      timeoutMs: 12_000,
      autoApproveSafeTools: true
    });
    assert.equal(await page.js('window.__clicks'), 1);
    assert.equal(autoRes.lastText, 'Stable reply.');
  });
});

test('review-4 P1-03, P1-08 & NEW-03: busy import 409 during checkQuota, deleting attached vs unattached skill during handoff & admin reset/save serialization', {
  timeout: 35_000,
  skip: skipBrowser
}, async t => {
  let relCheckQuota;
  const env = await setup(t, {
    async checkQuota() {
      await new Promise(resolve => { relCheckQuota = resolve; });
      return {
        ok: true,
        quota: { plan: 'Pro', weeklyUsedPct: 25 },
        rotatedCookies: { hatch_sess: 'r4-sess' },
        rotatedEntries: [{ name: 'hatch_sess', value: 'r4-sess', domain: 'muse.ai', path: '/', hostOnly: true }],
        rotatedCookiesSnapshotKind: 'complete'
      };
    },
    async runTurn({ prompt }) {
      return { text: `Echo: ${prompt}`, media: [] };
    }
  });
  await env.app.museChat.saveConfig({ enabled: true, memoryIsolationGuard: false, autoApproveSafeTools: false });
  const imp = await env.app.museChat.accounts.importAccounts({ mode: 'batch', batchText: 'R4 | hatch_sess=r4-sess' });
  const aid = imp.accounts[0].id;

  // P1-03: Re-importing matching account while checkAccountQuota holds lease must return 409 account_busy!
  const checkPromise = env.app.museChat.checkAccountQuota(aid);
  for (let i = 0; i < 40 && !relCheckQuota; i++) await delay(10);
  assert.ok(relCheckQuota, 'checkQuota did not enter driver');
  const busyImport = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'single', label: 'R4', cookieText: 'hatch_sess=r4-sess; new_item=1' }
  });
  assert.equal(busyImport.status, 409);
  relCheckQuota();
  const checkDone = await checkPromise;
  assert.equal(checkDone.ok, true);

  // P1-08: Deleting an unattached skill allows handoff; deleting an attached one cancels it.
  for (const title of ['One', 'Two', 'Three']) {
    await env.app.museChat.skills.createPersonal(env.users.member, { title, skillMd: 'Handoff' });
  }
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-input]"))').catch(() => false), 'UI did not mount');

    await page.js(`(() => {
      const ta = document.querySelector('[data-mc-input]');
      ta.value = 'Turn for P1-08 r4';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-send]').click();
    })()`);
    await until(() => page.js('document.querySelector(".mc-messages")?.innerText.includes("Turn for P1-08 r4") && Boolean(document.querySelector("[data-mc-handoff]"))'), 'turn did not finish');
    const threadAHash = await page.js('location.hash');

    // Attach 2 cards, leave 3rd unattached; delete unattached 3rd during delayed handoff -> handoff STILL completes!
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('document.querySelectorAll("[data-mc-skill-attach]").length >= 3'), 'fixture skills missing');
    await page.js('document.querySelectorAll("[data-mc-skill-attach]")[0].click()');
    await page.js('document.querySelectorAll("[data-mc-skill-attach]")[1].click()');
    assert.equal(await page.js('document.querySelectorAll("[data-mc-detach-skill]").length'), 2);
    await page.js(`(() => {
      document.querySelector('[data-mc-sub-close]').click();
      window.__origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).endsWith('/api/muse-chat/threads') && opts?.method === 'POST') {
          await new Promise(resolve => { window.__relH1 = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-handoff]').click();
    })()`);
    await until(() => page.js('typeof window.__relH1 === "function"'), 'first handoff did not start');
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('document.querySelectorAll("[data-mc-skill-attach]").length === 3'), 'skills missing');
    const removed1 = await page.js('document.querySelectorAll("[data-mc-skill-attach]")[2].dataset.mcSkillAttach');
    await env.app.museChat.skills.deletePersonal(env.users.member, removed1);
    await page.js('document.querySelector("[data-mc-skill-refresh]").click()');
    await until(() => page.js('document.querySelectorAll("[data-mc-skill-attach]").length === 2'), 'skill delete not reflected');
    await page.js('document.querySelector("[data-mc-sub-close]").click(); window.fetch = window.__origFetch; window.__relH1();');
    await until(() => page.js(`location.hash !== ${JSON.stringify(threadAHash)} && location.hash.startsWith("#muse-chat/mchat-")`), 'deleting unattached skill should NOT cancel handoff');

    // Return to Thread A, attach 2 skills again, delete 1 attached skill during delayed handoff -> stay on Thread A with 1 skill & draft intact!
    await page.send('Page.navigate', { url: `${env.base()}/${threadAHash}` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-handoff]"))').catch(() => false), 'Thread A return failed');
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('document.querySelectorAll("[data-mc-skill-attach]").length >= 2'), 'Thread A cards missing');
    await page.js('document.querySelectorAll("[data-mc-skill-attach]")[0].click()');
    await page.js('document.querySelectorAll("[data-mc-skill-attach]")[1].click()');
    assert.equal(await page.js('document.querySelectorAll("[data-mc-detach-skill]").length'), 2);
    await page.js(`(() => {
      document.querySelector('[data-mc-sub-close]').click();
      const ta = document.querySelector('[data-mc-input]');
      ta.value = 'Draft on A';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      window.__origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).endsWith('/api/muse-chat/threads') && opts?.method === 'POST') {
          await new Promise(resolve => { window.__relH2 = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-handoff]').click();
    })()`);
    await until(() => page.js('typeof window.__relH2 === "function"'), 'second handoff did not start');
    await page.js('document.querySelector("[data-mc-open-cards]").click()');
    await until(() => page.js('document.querySelectorAll("[data-mc-skill-attach]").length === 2'), 'skills missing');
    const removed2 = await page.js('document.querySelectorAll("[data-mc-skill-attach]")[0].dataset.mcSkillAttach');
    await env.app.museChat.skills.deletePersonal(env.users.member, removed2);
    await page.js('document.querySelector("[data-mc-skill-refresh]").click()');
    await until(() => page.js('document.querySelectorAll("[data-mc-skill-attach]").length === 1'), 'skill delete not reflected');
    await page.js('document.querySelector("[data-mc-sub-close]").click(); window.fetch = window.__origFetch; window.__relH2();');
    await delay(120);
    assert.equal(await page.js('location.hash'), threadAHash);
    assert.equal(await page.js('document.querySelector("[data-mc-input]").value'), 'Draft on A');
    assert.equal(await page.js('document.querySelectorAll(".mc-attached-cards .mc-card-chip").length'), 1);
  });

  // NEW-03: Admin Reset vs Save serialization, server-confirmed field refresh, retry on failure & mid-write userId change
  const uidA = env.users.member.id;
  const uidB = env.users.other.id;
  const expectedDefImg = String((await env.http(`/api/admin/muse-chat/quota/${uidA}`)).body.imageDaily);
  await env.http(`/api/admin/muse-chat/quota/${uidB}`, { method: 'PUT', body: { imageDaily: 37, videoDaily: 11 } });
  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-admin-settings]"))').catch(() => false), 'admin view missing');
    await page.js('document.querySelector("[data-mc-admin-settings]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-user-quota-form]") && !document.querySelector("[data-mc-cfg-form] [type=submit]").disabled)'), 'settings not ready');

    // Lookup uidB (loads 37 / 11)
    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidB)};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-user-lookup]').click();
    })()`);
    await until(() => page.js('document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === "37" && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), 'uidB did not load');

    // Pause DELETE reset -> Save & Reset MUST disable while DELETE is in flight; on release inputs update to default (5/2)
    await page.js(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/admin/muse-chat/quota/') && opts?.method === 'DELETE') {
          await new Promise(resolve => { window.__relDel = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-user-reset]').click();
    })()`);
    await until(() => page.js('typeof window.__relDel === "function"'), 'DELETE reset did not start');
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), true);
    assert.equal(await page.js('document.querySelector("[data-mc-user-reset]").disabled'), true);
    await page.js('window.fetch = window.__origFetch; window.__relDel();');
    await until(() => page.js(`document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === ${JSON.stringify(expectedDefImg)} && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled`), 'DELETE reset did not refresh inputs');

    // Failed PUT returns 500 -> re-enables buttons so retry succeeds cleanly
    await page.js(`(() => {
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/admin/muse-chat/quota/') && opts?.method === 'PUT') {
          return new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } });
        }
        return window.__origFetch(url, opts);
      };
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.imageDaily.value = '42';
      f.requestSubmit();
    })()`);
    await until(() => page.js('!document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled && document.querySelector("[data-mc-user-quota-status]").innerText.includes("boom")'), 'failed PUT did not recover controls');
    await page.js('window.fetch = window.__origFetch; document.querySelector("[data-mc-user-quota-form]").requestSubmit();');
    await until(() => page.js('document.querySelector("[data-mc-user-quota-status]").innerText.includes("已保存") && document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === "42"'), 'retry PUT did not save');

    // Pause PUT while checking Reset is also disabled (Save-then-Reset ordering), then Reset refreshes back to default
    await page.js(`(() => {
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/admin/muse-chat/quota/') && opts?.method === 'PUT') {
          await new Promise(resolve => { window.__relPutOrder = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.imageDaily.value = '45';
      f.requestSubmit();
    })()`);
    await until(() => page.js('typeof window.__relPutOrder === "function"'), 'order PUT did not start');
    assert.equal(await page.js('document.querySelector("[data-mc-user-reset]").disabled'), true);
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), true);
    await page.js('window.fetch = window.__origFetch; window.__relPutOrder();');
    await until(() => page.js('document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === "45" && !document.querySelector("[data-mc-user-reset]").disabled'), 'ordered PUT did not finish');
    await page.js('document.querySelector("[data-mc-user-reset]").click();');
    await until(() => page.js(`document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === ${JSON.stringify(expectedDefImg)} && document.querySelector("[data-mc-user-quota-status]").innerText.includes("恢复")`), 'sequential reset after save did not refresh');

    // Pause PUT for uidB, switch input to uidA mid-write -> late PUT response must NOT overwrite cleared inputs or re-enable Save!
    await page.js(`(() => {
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/admin/muse-chat/quota/') && opts?.method === 'PUT') {
          await new Promise(resolve => { window.__relPut = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.imageDaily.value = '55';
      f.requestSubmit();
    })()`);
    await until(() => page.js('typeof window.__relPut === "function"'), 'paused PUT did not start');
    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidA)};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      window.fetch = window.__origFetch;
      window.__relPut();
    })()`);
    await delay(80);
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form]").elements.userId.value'), uidA);
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value'), '');
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), true);
    assert.equal(await page.js('document.querySelector("[data-mc-user-reset]").disabled'), true);
  });
});

test('review-5 P0-04, P1-05 & P1-06: conflicting tool attrs, standalone prose example, single Allow blocking delivery & historical bubble mount/unmount', {
  timeout: 45_000,
  skip: skipBrowser
}, async t => {
  const { MUSE_PAGE_INIT_JS, MARK_BASELINE_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS, waitForMuseReply } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.enable');
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*muse.ai*' }] });
    page.onEvent(({ method, params }) => {
      if (method !== 'Fetch.requestPaused') return;
      void page.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from('<!doctype html><html><body><main id="main"></main></body></html>', 'utf8').toString('base64')
      }).catch(() => {});
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: MUSE_PAGE_INIT_JS });
    await page.send('Page.navigate', { url: 'https://muse.ai/thread/new' });
    await until(() => page.js('Boolean(window.__lumaMutObserver)').catch(() => false), 'observer did not mount');

    // P0-04 Case 1: data-tool-name="web_search" + data-tool-id="calendar_lookup" -> conflict, 0 clicks
    await page.js(`(() => {
      window.__clicks = 0;
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.setAttribute('data-tool-name', 'web_search');
      d.setAttribute('data-tool-id', 'calendar_lookup');
      d.innerHTML = '<p>Approve tool request</p><button id="b1">Allow once</button><button>Deny</button>';
      d.querySelector('#b1').addEventListener('click', () => { window.__clicks++; });
      document.body.append(d);
    })()`);
    let st = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(st.pendingApproval?.detected, true);
    assert.equal(st.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('window.__clicks'), 0);

    // P0-04 Case 2: Swapped data-tool-name="calendar_lookup" + data-tool-id="web_search" -> conflict, 0 clicks
    await page.js(`(() => {
      const d = document.querySelector('[role="dialog"]');
      d.setAttribute('data-tool-name', 'calendar_lookup');
      d.setAttribute('data-tool-id', 'web_search');
    })()`);
    st = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(st.pendingApproval?.detected, true);
    assert.equal(st.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('window.__clicks'), 0);

    // P0-04 Case 3: No structured identity, standalone example line in description (and prose-only headline) -> 0 clicks
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.innerHTML = '<h3>Calendar integration</h3><p>Description: for example,</p><p>Assistant wants to run web_search</p><button id="b3">Allow once</button><button>Deny</button>';
      d.querySelector('#b3').addEventListener('click', () => { window.__clicks++; });
      document.body.append(d);
    })()`);
    st = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(st.pendingApproval?.detected, true);
    assert.equal(st.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('window.__clicks'), 0);

    await page.js(`(() => {
      const d = document.querySelector('[role="dialog"]');
      d.innerHTML = '<p>Assistant wants to run web_search</p><button id="b3b">Allow once</button><button>Deny</button>';
      d.querySelector('#b3b').addEventListener('click', () => { window.__clicks++; });
    })()`);
    st = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(st.pendingApproval?.detected, true);
    assert.equal(st.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('window.__clicks'), 0);

    // P0-04 Positive control: explicit consistent structured identity + Allow once -> approved & 1 click
    await page.js(`(() => {
      document.body.innerHTML = '';
      const d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.setAttribute('data-tool-name', 'web_search');
      d.setAttribute('data-tool-id', 'web_search');
      d.innerHTML = '<p>Assistant wants to run web_search</p><button id="bpos">Allow once</button><button>Deny</button>';
      d.querySelector('#bpos').addEventListener('click', () => { window.__clicks++; });
      document.body.append(d);
    })()`);
    st = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(st.pendingApproval?.detected, true);
    assert.equal(st.pendingApproval?.safeLowRisk, true);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'approved');
    assert.equal(await page.js('window.__clicks'), 1);

    // P1-05: Explicit tool request with ONLY a single plain "Allow" button -> detected, never auto-clicked, blocks early delivery!
    await page.js(`(() => {
      window.__allowClicks = 0;
      document.body.innerHTML = '<main id="main"><div class="hatch-chat-groupable-bubble chat-user-bubble">Query</div><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">Partial reply text...</div></main>';
      const d = document.createElement('div');
      d.id = 'single-allow-dlg';
      d.setAttribute('role', 'dialog');
      d.setAttribute('data-tool-name', 'web_search');
      d.innerHTML = '<p>Assistant wants to run web_search</p><button id="only-allow">Allow</button>';
      d.querySelector('#only-allow').addEventListener('click', () => { window.__allowClicks++; });
      document.body.append(d);
    })()`);
    const stSingleAllow = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(stSingleAllow.pendingApproval?.detected, true);
    assert.equal(stSingleAllow.pendingApproval?.safeLowRisk, false);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
    assert.equal(await page.js('window.__allowClicks'), 0);

    const t0 = Date.now();
    await assert.rejects(
      () => waitForMuseReply(page, {
        threadUrl: 'https://muse.ai/thread/new',
        baselineSrcs: new Set(),
        baseUserCount: 0,
        baseAgentCount: 0,
        timeoutMs: 12_000,
        autoApproveSafeTools: false
      }),
      err => /等待工具权限确认/.test(err?.message || '')
    );
    assert.ok(Date.now() - t0 >= 7800, 'must wait ~8s rather than delivering partial reply early');
    assert.equal(await page.js('Boolean(document.querySelector("#single-allow-dlg"))'), true);
    assert.equal(await page.js('window.__allowClicks'), 0);

    // P1-06: Historical bubbles repeatedly mounting & unmounting every 350ms must NOT delay completion; current bubble growth still resets timer
    await page.js(`(() => {
      document.body.innerHTML = '<main id="main"><div class="hatch-chat-groupable-bubble chat-user-bubble">Hi</div><div id="hist-bubble" class="hatch-agent-bubble-bg hatch-chat-groupable-bubble">Old answer</div></main>';
    })()`);
    const base = JSON.parse(await page.js(MARK_BASELINE_JS));
    await page.js(`(() => {
      const m = document.querySelector('#main');
      const u = document.createElement('div');
      u.id = 'turn-user';
      u.className = 'hatch-chat-groupable-bubble chat-user-bubble';
      u.textContent = 'Current question';
      const cur = document.createElement('div');
      cur.id = 'cur-bubble';
      cur.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
      cur.textContent = 'Final answer';
      m.append(u, cur);
    })()`);
    // Prime turnAnchor [data-luma-turn="1"] via one poll, then toggle both baseline & freshly re-rendered scrollback bubbles every 350ms
    await page.js(`${POLL_STATE_JS}(${base.baseAgentCount}, ${base.baseUserCount}, [], [])`);
    await page.js(`(() => {
      const m = document.querySelector('#main');
      const u = document.querySelector('#turn-user');
      let savedHist = document.querySelector('#hist-bubble');
      let mounted = true;
      window.__mountTimer = setInterval(() => {
        if (mounted) {
          savedHist.remove();
          document.querySelector('#scrollback-fresh')?.remove();
          mounted = false;
        } else {
          const fresh = document.createElement('div');
          fresh.id = 'scrollback-fresh';
          fresh.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
          fresh.textContent = 'Scrollback remounted';
          m.insertBefore(savedHist, u);
          m.insertBefore(fresh, u);
          mounted = true;
        }
      }, 350);
      // Also append to current reply once at 600ms to confirm current-turn changes DO reset stability and are captured
      setTimeout(() => {
        const cur = document.querySelector('#cur-bubble');
        if (cur) cur.textContent = 'Final answer complete.';
      }, 600);
    })()`);

    const tReplyStart = Date.now();
    const replyRes = await waitForMuseReply(page, {
      threadUrl: 'https://muse.ai/thread/new',
      baselineSrcs: new Set(base.baselineSrcs),
      baseUserCount: base.baseUserCount,
      baseAgentCount: base.baseAgentCount,
      timeoutMs: 7500,
      autoApproveSafeTools: false
    });
    await page.js('clearInterval(window.__mountTimer)');
    const replyElapsed = Date.now() - tReplyStart;
    assert.equal(replyRes.lastText, 'Final answer complete.');
    assert.ok(replyElapsed >= 3000 && replyElapsed < 6800, `unexpected completion time ${replyElapsed}ms`);
  });
});

test('review-5 P1-03 & NEW-03: import-first checkAccountQuota occupancy & admin user quota decoupled write lock (re-query, whitespace, switch-back, retry)', {
  timeout: 40_000,
  skip: skipBrowser
}, async t => {
  let seenBrowserCookieRev = null;
  let seenExtraInBrowser = null;
  const env = await setup(t, {
    async checkQuota({ account }) {
      seenBrowserCookieRev = account.cookie_rev;
      seenExtraInBrowser = account.cookies?.extra_svc ?? null;
      return {
        ok: true,
        quota: { plan: 'Pro', weeklyUsedPct: 18 },
        rotatedEntries: account.cookie_entries,
        rotatedCookiesSnapshotKind: 'complete'
      };
    },
    async runTurn({ prompt }) {
      return { text: `Echo: ${prompt}`, media: [] };
    }
  });
  await env.app.museChat.saveConfig({ enabled: true, memoryIsolationGuard: false, autoApproveSafeTools: false });

  // P1-03 service-level reverse order: import starts FIRST -> concurrent checkAccountQuota gets 409 account_busy; retry after import sees rev 1 & preserves new cookie
  const seeded = await env.app.museChat.accounts.importAccounts({ mode: 'single', label: 'SvcRace', cookieText: 'hatch_sess=r5-svc-sess' });
  const aid = seeded.accounts[0].id;
  const pImpFirst = env.app.museChat.accounts.importAccounts({ mode: 'single', label: 'SvcRace', cookieText: 'hatch_sess=r5-svc-sess; extra_svc=kept' });
  const pCheckSecond = env.app.museChat.checkAccountQuota(aid).then(
    res => ({ status: 200, res }),
    err => ({ status: err?.status, code: err?.code })
  );
  const [impRes, checkDuring] = await Promise.all([pImpFirst, pCheckSecond]);
  assert.equal(impRes.updated, 1);
  assert.equal(checkDuring.status, 409);
  assert.equal(checkDuring.code, 'account_busy');

  const checkAfter = await env.app.museChat.checkAccountQuota(aid);
  assert.equal(checkAfter.ok, true);
  assert.equal(seenBrowserCookieRev, 1);
  assert.equal(seenExtraInBrowser, 'kept');
  assert.equal((await env.app.museChat.accounts.getInternal(aid)).cookies.extra_svc, 'kept');

  // NEW-03: Decoupled write lock by normalized uid
  const uidA = env.users.member.id;
  const uidB = env.users.other.id;
  const defImgNum = (await env.http(`/api/admin/muse-chat/quota/${uidB}`)).body.imageDaily;
  const defImg = String(defImgNum);
  await env.http(`/api/admin/muse-chat/quota/${uidB}`, { method: 'PUT', body: { imageDaily: 37, videoDaily: 9 } });

  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-admin-settings]"))').catch(() => false), 'admin view missing');
    await page.js('document.querySelector("[data-mc-admin-settings]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-user-quota-form]") && !document.querySelector("[data-mc-cfg-form] [type=submit]").disabled)'), 'settings not ready');

    // Load uidB (37 / 9)
    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidB)};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-user-lookup]').click();
    })()`);
    await until(() => page.js('document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === "37" && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), 'uidB load failed');

    // 1) Re-query during in-flight DELETE reset: must NOT leave buttons permanently disabled once DELETE settles!
    await page.js(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/admin/muse-chat/quota/') && opts?.method === 'DELETE') {
          const res = await window.__origFetch(url, opts);
          await new Promise(resolve => { window.__relDelResp = resolve; });
          return res;
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-user-reset]').click();
    })()`);
    await until(() => page.js('typeof window.__relDelResp === "function"'), 'DELETE response pause not reached');
    // Click Lookup on the same uidB while DELETE response is waiting
    await page.js('document.querySelector("[data-mc-user-lookup]").click()');
    await until(() => page.js(`document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === ${JSON.stringify(defImg)}`), 'mid-write GET did not return');
    // Still disabled while DELETE has not settled
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), true);
    assert.equal(await page.js('document.querySelector("[data-mc-user-reset]").disabled'), true);
    // Release DELETE response -> BOTH buttons MUST re-enable and subsequent Save 37 MUST succeed!
    await page.js('window.fetch = window.__origFetch; window.__relDelResp();');
    await until(() => page.js('!document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled && !document.querySelector("[data-mc-user-reset]").disabled'), 'buttons remained locked after re-query + DELETE release');

    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.imageDaily.value = '37';
      f.requestSubmit();
    })()`);
    await until(() => page.js('document.querySelector("[data-mc-user-quota-status]").innerText.includes("已保存") && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), 'Save 37 after re-query failed');
    assert.equal((await env.http(`/api/admin/muse-chat/quota/${uidB}`)).body.imageDaily, 37);

    // 2) Whitespace-only edit while DELETE is paused before reaching server: must NOT unlock buttons or allow concurrent PUT!
    await page.js(`(() => {
      window.__putCount = 0;
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/admin/muse-chat/quota/') && opts?.method === 'DELETE') {
          await new Promise(resolve => { window.__relDelPre = resolve; });
        }
        if (String(url).includes('/api/admin/muse-chat/quota/') && opts?.method === 'PUT') {
          window.__putCount++;
        }
        return window.__origFetch(url, opts);
      };
      document.querySelector('[data-mc-user-reset]').click();
    })()`);
    await until(() => page.js('typeof window.__relDelPre === "function"'), 'pre-send DELETE pause not reached');
    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidB + ' ')};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      f.elements.imageDaily.value = '37';
      f.requestSubmit();
    })()`);
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), true);
    assert.equal(await page.js('document.querySelector("[data-mc-user-reset]").disabled'), true);
    assert.equal(await page.js('window.__putCount'), 0);
    await page.js('window.fetch = window.__origFetch; window.__relDelPre();');
    await until(() => page.js(`document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === ${JSON.stringify(defImg)} && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled && !document.querySelector("[data-mc-user-reset]").disabled`), 'DELETE after whitespace edit did not converge');
    assert.equal((await env.http(`/api/admin/muse-chat/quota/${uidB}`)).body.imageDaily, defImgNum);

    // 3) Switch user uidB -> uidA -> switch back to uidB while uidB PUT(48) is in flight
    await page.js(`(() => {
      window.fetch = async (url, opts) => {
        if (String(url).includes(${JSON.stringify(encodeURIComponent(uidB))}) && opts?.method === 'PUT') {
          await new Promise(resolve => { window.__relPutB = resolve; });
        }
        return window.__origFetch(url, opts);
      };
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.imageDaily.value = '48';
      f.requestSubmit();
    })()`);
    await until(() => page.js('typeof window.__relPutB === "function"'), 'uidB PUT did not pause');

    // Switch to uidA & query uidA -> uidA buttons are enabled!
    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidA)};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-user-lookup]').click();
    })()`);
    await until(() => page.js('!document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled && !document.querySelector("[data-mc-user-reset]").disabled'), 'uidA buttons should be enabled');

    // Switch back to uidB & query uidB while uidB PUT is STILL paused -> uidB buttons MUST remain disabled until PUT finishes!
    await page.js(`(() => {
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.userId.value = ${JSON.stringify(uidB)};
      f.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-user-lookup]').click();
    })()`);
    await until(() => page.js('document.querySelector("[data-mc-user-quota-status]").innerText.includes("写入请求尚未结束")'), 'uidB pending write notice missing on return');
    assert.equal(await page.js('document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled'), true);
    assert.equal(await page.js('document.querySelector("[data-mc-user-reset]").disabled'), true);

    await page.js('window.fetch = window.__origFetch; window.__relPutB();');
    await until(() => page.js('document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === "48" && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled && !document.querySelector("[data-mc-user-reset]").disabled'), 'uidB PUT did not finalize on return');
    assert.equal((await env.http(`/api/admin/muse-chat/quota/${uidB}`)).body.imageDaily, 48);

    // 4) Write failure (500) & retry -> server readback and both button states verified
    await page.js(`(() => {
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/admin/muse-chat/quota/') && opts?.method === 'PUT') {
          return new Response(JSON.stringify({ error: 'temporary_fail' }), { status: 500, headers: { 'content-type': 'application/json' } });
        }
        return window.__origFetch(url, opts);
      };
      const f = document.querySelector('[data-mc-user-quota-form]');
      f.elements.imageDaily.value = '52';
      f.requestSubmit();
    })()`);
    await until(() => page.js('document.querySelector("[data-mc-user-quota-status]").innerText.includes("temporary_fail") && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled && !document.querySelector("[data-mc-user-reset]").disabled'), 'failed PUT did not unlock buttons');

    await page.js('window.fetch = window.__origFetch; document.querySelector("[data-mc-user-quota-form]").requestSubmit();');
    await until(() => page.js('document.querySelector("[data-mc-user-quota-status]").innerText.includes("已保存") && document.querySelector("[data-mc-user-quota-form]").elements.imageDaily.value === "52" && !document.querySelector("[data-mc-user-quota-form] [type=submit]").disabled && !document.querySelector("[data-mc-user-reset]").disabled'), 'retry PUT did not save 52');
    assert.equal((await env.http(`/api/admin/muse-chat/quota/${uidB}`)).body.imageDaily, 52);
  });
});

test('review-6 NEW-04: the account pool shows zero busy immediately after re-import', {
  timeout: 20000, skip: skipBrowser
}, async t => {
  const env = await setup(t);
  await env.app.museChat.saveConfig({ enabled: true });
  const cookieText = 'hatch_sess=pool-display-test';
  await env.app.museChat.accounts.importAccounts({ mode: 'single', cookieText });
  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-admin-accounts]"))').catch(() => false), 'account pool missing');
    await page.js('document.querySelector("[data-mc-admin-accounts]").click()');
    await until(() => page.js('Boolean(document.querySelector("[data-mc-account-list] .status-chip"))'), 'initial account missing');
    for (const width of [1200, 390]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 500 });
      await page.js(`(() => {
        const form = document.querySelector('[data-mc-import-panel="single"]');
        form.elements.cookieText.value = ${JSON.stringify(cookieText)};
        form.requestSubmit();
      })()`);
      await until(() => page.js('document.querySelector("[data-mc-pool-feedback]").textContent.includes("更新 1")'), 're-import failed');
      assert.match(await page.js('document.querySelector("[data-mc-pool-stats]").textContent'), /占用中 0/);
      assert.equal(await page.js('document.querySelector("[data-mc-account-list] .status-chip").textContent'), '待检测');
    }
  });
});

test('review-6 NEW-03: reopening admin settings waits for the same user write and reads back the result', {
  timeout: 30000, skip: skipBrowser
}, async t => {
  const env = await setup(t);
  await env.app.museChat.saveConfig({ enabled: true });
  const uid = env.users.member.id;
  const path = `/api/admin/muse-chat/quota/${uid}`;
  const defaults = (await env.http(path)).body.imageDaily;
  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-admin-settings]"))').catch(() => false), 'admin view missing');
    const openAndQuery = async expected => {
      await page.js('document.querySelector("[data-mc-admin-settings]").click()');
      await until(() => page.js('document.querySelector("[data-mc-cfg-form] [type=submit]")?.disabled === false'), 'settings not ready');
      await page.js(`
        window.form = document.querySelector('[data-mc-user-quota-form]');
        window.saveBtn = form.querySelector('[type=submit]');
        window.resetBtn = document.querySelector('[data-mc-user-reset]');
        form.elements.userId.value = ${JSON.stringify(uid)};
        form.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-mc-user-lookup]').click();
      `);
      await until(() => page.js(`form.elements.imageDaily.valueAsNumber === ${expected}`), 'quota lookup failed');
    };
    for (const width of [1200, 390]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 500 });
      await env.http(path, { method: 'PUT', body: { imageDaily: 48, videoDaily: 9 } });
      await openAndQuery(48);
      await page.js(`
        window.original = window.fetch;
        window.puts = 0;
        window.releaseReset = null;
        window.fetch = async (url, opts) => {
          if (String(url).includes(${JSON.stringify(path)})) {
            if (opts?.method === 'DELETE') await new Promise(resolve => { window.releaseReset = resolve; });
            if (opts?.method === 'PUT') window.puts++;
          }
          return original(url, opts);
        };
        resetBtn.click();
      `);
      await until(() => page.js('Boolean(window.releaseReset)'), 'reset not started');
      await page.js('document.querySelector("#generation-settings").close()');
      await openAndQuery(48);
      const locked = await page.js('saveBtn.disabled && resetBtn.disabled');
      await page.js('form.elements.imageDaily.value = 37; form.requestSubmit()');
      const puts = await page.js('window.puts');
      await page.js('window.fetch = original; window.releaseReset()');
      assert.equal(locked, true);
      assert.equal(puts, 0);
      await until(() => page.js(`!saveBtn.disabled && !resetBtn.disabled && form.elements.imageDaily.valueAsNumber === ${defaults}`), 'reopened form stayed stale');
      assert.equal((await env.http(path)).body.imageDaily, defaults);
      await page.js('form.elements.imageDaily.value = 37; form.requestSubmit()');
      await until(() => page.js('!saveBtn.disabled && document.querySelector("[data-mc-user-quota-status]").textContent.includes("已保存")'), 'save after reset failed');
      assert.equal((await env.http(path)).body.imageDaily, 37);
      await page.js('document.querySelector("#generation-settings").close()');
    }
  });
});

test('review-6 authorization and adjacent history in an isolated document', { skip: skipBrowser, timeout: 35000 }, async t => {
  const { MUSE_PAGE_INIT_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async page => {
    await page.js(MUSE_PAGE_INIT_JS);
    const poll = async () => JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    const wait = () => waitForMuseReply(page, {
      baseAgentCount: 0, baseUserCount: 0, baselineSrcs: new Set(), timeoutMs: 11000, autoApproveSafeTools: false
    });
    await page.js(`
      document.body.innerHTML = '<main><div class="hatch-chat-groupable-bubble chat-user-bubble">Query</div><div id="reply" class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">Partial reply</div></main><div role="dialog"></div>';
      window.box = document.querySelector('[role="dialog"]');
      window.clicks = 0;
      box.onclick = () => window.clicks++;
    `);
    await t.test('P0-04 only the current request may identify a single Allow once action', async () => {
      const results = [];
      for (const extra of [
        '<div hidden data-tool-name="web_search"></div>',
        '<aside>Related tools <span data-tool-id="web_search">Search</span></aside>',
        '<div data-testid="tool-name">web_search</div>',
        '<div data-tool="web_search"><button>Allow once</button></div>'
      ]) {
        await page.js(`box.innerHTML = '<p>Calendar access</p>${extra}<button>Allow once</button><button>Deny</button>'`);
        results.push([(await poll()).pendingApproval?.safeLowRisk, await page.js(`${APPROVE_SAFE_TOOL_JS}([])`)]);
      }
      assert.equal(await page.js('window.clicks'), 0);
      assert.deepEqual(results, Array(4).fill([false, 'unknown']));
      await page.js(`box.dataset.toolName = 'web_search'; box.innerHTML = '<div data-testid="tool-permission"><button>Allow once</button></div>'`);
      assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
      await page.js(`box.innerHTML = '<button>Allow once</button><button>Allow once</button>'`);
      assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
      assert.equal(await page.js('window.clicks'), 0);
      await page.js(`box.innerHTML = '<p>Assistant wants to run web_search</p><button>Allow once</button><button>Deny</button>'`);
      assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'approved');
      assert.equal(await page.js('window.clicks'), 1);
    });
    await t.test('P1-05 unknown permission buttons block partial delivery, ordinary settings do not', async () => {
      await page.js(`delete box.dataset.toolName; box.innerHTML = '<p>Notification settings</p><button>Confirm</button><button>Cancel</button>'`);
      assert.equal((await poll()).pendingApproval, null);
      await page.js(`
        window.clicks = 0;
        box.dataset.testid = 'tool-permission';
        box.dataset.toolName = 'calendar_lookup';
        box.innerHTML = '<p>Assistant wants to run calendar_lookup</p><button>Confirm</button><button>Cancel</button>';
      `);
      await assert.rejects(wait, /等待工具权限确认/);
      assert.equal((await poll()).pendingApproval?.safeLowRisk, false);
      assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'unknown');
      assert.equal(await page.js('window.clicks'), 0);
    });
    await t.test('P1-06 rebuilding adjacent history does not mask current reply growth or delay completion', async () => {
      await page.js('box.remove()');
      await poll();
      await page.js(`(() => {
        const user = document.querySelector('.chat-user-bubble');
        const reply = document.querySelector('#reply');
        for (let i = 0; i < 3; i++) {
          const old = document.createElement('div');
          old.className = reply.className + ' history';
          old.textContent = 'Old';
          user.before(old);
        }
        window.rebuild = () => document.querySelectorAll('.history').forEach(el => el.replaceWith(el.cloneNode(true)));
      })()`);
      await page.js('window.__lumaLastDomMutAt = 1; window.rebuild()');
      assert.equal(await page.js('window.__lumaLastDomMutAt'), 1);
      await page.js(`(() => {
        const reply = document.querySelector('#reply');
        window.rebuild();
        reply.append(' growing');
        window.historyTimer = setInterval(window.rebuild, 350);
        setTimeout(() => reply.append(' complete.'), 800);
      })()`);
      try {
        assert.ok(await page.js('window.__lumaLastDomMutAt > 1'));
        const result = await wait();
        assert.equal(result.lastText, 'Partial reply growing complete.');
        assert.equal((await poll()).turnBubbles, 1);
      } finally {
        await page.js('clearInterval(window.historyTimer)');
      }
    });
  });
});

test('review-7 NEW-07: quota lookup reports failed writes across reopen without leaking errors to other users', {
  timeout: 30000, skip: skipBrowser
}, async t => {
  const env = await setup(t);
  await env.app.museChat.saveConfig({ enabled: true });
  const uid = env.users.member.id;
  const path = `/api/admin/muse-chat/quota/${uid}`;
  await env.http(path, { method: 'PUT', body: { imageDaily: 48, videoDaily: 9 } });
  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-admin-settings]"))').catch(() => false), 'admin view missing');
    const open = async () => {
      await page.js('document.querySelector("[data-mc-admin-settings]").click()');
      await until(() => page.js('document.querySelector("[data-mc-cfg-form] [type=submit]")?.disabled === false'), 'settings not ready');
      await page.js(`
        window.form = document.querySelector('[data-mc-user-quota-form]');
        window.feedback = document.querySelector('[data-mc-user-quota-status]');
        window.resetBtn = document.querySelector('[data-mc-user-reset]');
        window.saveBtn = form.querySelector('[type=submit]');
      `);
    };
    const query = async id => page.js(`
      form.elements.userId.value = ${JSON.stringify(id)};
      form.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-mc-user-lookup]').click();
    `);
    const ready = () => until(() => page.js('!saveBtn.disabled && !resetBtn.disabled'), 'buttons stayed disabled');
    for (const [width, reopen, method, switchUser] of [
      [1200, false, 'DELETE', false], [390, true, 'DELETE', false],
      [1200, true, 'PUT', false], [390, false, 'DELETE', true]
    ]) {
      await t.test(`${width} ${method} reopen=${reopen} switch=${switchUser}`, async () => {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 500 });
        await open();
        await query(uid);
        await ready();
        await page.js(`
          window.original = window.fetch;
          window.resume = null;
          window.fetch = async (url, opts) => {
            if (String(url).includes(${JSON.stringify(path)}) && opts?.method === '${method}') {
              await new Promise(resolve => { window.resume = resolve; });
              return Response.json({ error: 'quota_write_failed' }, { status: 500 });
            }
            return original(url, opts);
          };
          if ('${method}' === 'DELETE') resetBtn.click();
          else { form.elements.imageDaily.value = 37; form.requestSubmit(); }
        `);
        await until(() => page.js('Boolean(window.resume)'), 'write was not delayed');
        if (reopen) {
          await page.js('document.querySelector("#generation-settings").close()');
          await open();
        }
        await query(uid);
        await until(() => page.js('feedback.textContent.includes("写入请求尚未结束")'), 'pending lookup missing');
        if (switchUser) {
          await query(env.users.other.id);
          await ready();
        }
        await page.js('window.fetch = original; window.resume()');
        await ready();
        const actual = await env.http(path);
        assert.equal(actual.body.imageDaily, 48);
        const message = await page.js('feedback.textContent');
        const displayed = await page.js('form.elements.imageDaily.valueAsNumber');
        await page.js('document.querySelector("#generation-settings").close()');
        assert.equal(message.includes('quota_write_failed'), !switchUser, message);
        if (!switchUser) {
          assert.equal(displayed, 48);
          assert.match(message, /自定义额度/);
        }
      });
    }
  });
});

test('review-7 tool prompts, receipts, action bars and detached history', { skip: skipBrowser, timeout: 55000 }, async t => {
  const { MUSE_PAGE_INIT_JS, MARK_BASELINE_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async page => {
    await page.js(MUSE_PAGE_INIT_JS);
    await page.js(`document.body.innerHTML = '<main><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">Old answer</div></main>'`);
    const { baseUserCount, baseAgentCount } = JSON.parse(await page.js(MARK_BASELINE_JS));
    const wait = (autoApproveSafeTools = false) => waitForMuseReply(page, {
      baseAgentCount, baseUserCount, baselineSrcs: new Set(), timeoutMs: 11000, autoApproveSafeTools
    });
    const pending = async () => JSON.parse(await page.js(`${POLL_STATE_JS}(${baseAgentCount}, ${baseUserCount}, [], [])`)).pendingApproval;
    const approve = () => page.js(`${APPROVE_SAFE_TOOL_JS}([])`);
    await page.js(`
      document.querySelector('main').insertAdjacentHTML('beforeend', '<div id="query" class="hatch-chat-groupable-bubble chat-user-bubble">Query</div><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" id="current">Reply.</div>');
      window.box = document.createElement('section');
      document.body.append(box);
      window.clicks = 0;
      box.onclick = () => window.clicks++;
    `);

    await t.test('P1-05 a visible tool in the heading and unknown confirmation block partial delivery', async () => {
      await page.js(`
        box.setAttribute('role', 'dialog');
        box.innerHTML = '<h3>Assistant wants to run <span data-testid="tool-name">calendar_lookup</span></h3><button>Confirm</button><button>Cancel</button>';
      `);
      await assert.rejects(wait(), /等待工具权限确认/);
      assert.equal((await pending())?.safeLowRisk, false);
      assert.equal(await approve(), 'unknown');
      assert.equal(await page.js('window.clicks'), 0);
      await page.js(`box.innerHTML = '<h3>Assistant wants to run <span>calendar_lookup</span></h3><button>Confirm</button>'`);
      assert.equal((await pending())?.safeLowRisk, false);
      await page.js(`box.innerHTML = '<h3>Tool permission settings</h3><button>Confirm</button>'`);
      assert.equal(await pending(), null);
    });

    await t.test('NEW-05 a durable read-only receipt allows delivery but delayed controls still block', async () => {
      await page.js(`
        box.removeAttribute('role');
        box.className = 'tool-permission-status';
        box.dataset.toolName = 'web_search';
        box.textContent = 'Allowed once';
      `);
      assert.equal((await wait()).lastText, 'Reply.');
      assert.equal(await pending(), null);
      assert.equal(await approve(), 'none');
      await page.js(`box.textContent = 'web_search Allowed once'`);
      assert.equal(await pending(), null);
      await page.js(`
        box.className = 'tool-permission';
        box.textContent = 'Assistant wants to run web_search';
        setTimeout(() => box.insertAdjacentHTML('beforeend', '<button>Confirm</button><button>Cancel</button>'), 600);
      `);
      assert.equal((await pending())?.detected, true);
      await assert.rejects(wait(), /等待工具权限确认/);
      assert.equal(await page.js('window.clicks'), 0);
    });

    await t.test('NEW-06 action bar classes do not change permission ownership', async () => {
      await page.js(`
        box.setAttribute('role', 'dialog');
        box.className = '';
        box.dataset.toolName = 'web_search';
        box.innerHTML = '<h3>Assistant wants to run web_search</h3><div><button>Allow once</button><button>Deny</button></div>';
      `);
      const decisions = [];
      for (const cls of ['actions', 'permission-actions', 'approval-footer']) {
        await page.js(`box.lastElementChild.className = '${cls}'; window.clicks = 0`);
        decisions.push([await approve(), await page.js('window.clicks')]);
      }
      assert.deepEqual(decisions, Array(3).fill(['approved', 1]));
      for (const nested of ['role="dialog"', 'data-testid="tool-permission"', 'class="permission-request"', 'class="approval-footer" data-tool-id="calendar_lookup"', 'class="permission-actions" aria-labelledby="other-title"']) {
        await page.js(`box.innerHTML = '<div ${nested}><button>Allow once</button></div>'; window.clicks = 0`);
        assert.equal(await approve(), 'unknown');
        assert.equal(await page.js('window.clicks'), 0);
      }
      await page.js(`
        box.innerHTML = '<div class="permission-actions"><button>Allow once</button></div>';
        box.onclick = () => { window.clicks++; box.remove(); };
      `);
      assert.equal((await wait(true)).lastText, 'Reply.');
      assert.equal(await page.js('window.clicks'), 1);
    });

    await t.test('P1-06 edits to replaced history inherit removal position while live edits reset stability', async () => {
      await page.js(`
        box.remove();
        for (let i = 0; i < 2; i++) {
          const el = document.createElement('div');
          el.className = 'history hatch-chat-groupable-bubble hatch-agent-bubble-bg';
          el.textContent = 'Past';
          document.querySelector('#query').before(el);
        }
        window.tickHistory = mode => {
          const old = document.querySelectorAll('.history');
          if (mode !== 'replace') old[0].firstChild.data += '.';
          if (mode === 'both') old[1].textContent += '.';
          if (mode !== 'text') old.forEach(el => el.replaceWith(el.cloneNode(true)));
        };
      `);
      await pending();
      for (const mode of ['text', 'replace', 'both']) {
        await page.js(`window.__lumaLastDomMutAt = 1; window.tickHistory('${mode}')`);
        assert.equal(await page.js('window.__lumaLastDomMutAt'), 1, mode);
      }
      await page.js(`
        window.tickHistory('both');
        document.querySelector('#current').firstChild.data = 'Growing';
        window.timer = setInterval(() => window.tickHistory('both'), 350);
        setTimeout(() => document.querySelector('#current').append(' complete.'), 700);
      `);
      try {
        assert.ok(await page.js('window.__lumaLastDomMutAt > 1'));
        assert.equal((await wait()).lastText, 'Growing complete.');
      } finally {
        await page.js('clearInterval(window.timer)');
      }
    });
  });
});

test('review-8 NEW-07: nickname lookup keeps only the matching in-flight write outcome', {
  skip: skipBrowser, timeout: 25000
}, async t => {
  const env = await setup(t);
  await env.app.museChat.saveConfig({ enabled: true });
  const uid = env.users.member.id;
  const path = `/api/admin/muse-chat/quota/${uid}`;
  await env.http(path, { method: 'PUT', body: { imageDaily: 48, videoDaily: 9 } });
  await withBrowser(env.root, env.base(), env.cookies.admin, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat` });
    await until(() => page.js('Boolean(document.querySelector("[data-mc-admin-settings]"))').catch(() => false), 'admin view missing');
    await page.js('document.querySelector("[data-mc-admin-settings]").click()');
    await until(() => page.js('document.querySelector("[data-mc-cfg-form] [type=submit]")?.disabled === false'), 'settings not ready');
    await page.js(`
      window.form = document.querySelector('[data-mc-user-quota-form]');
      window.feedback = document.querySelector('[data-mc-user-quota-status]');
      window.resetBtn = document.querySelector('[data-mc-user-reset]');
      window.saveBtn = form.querySelector('[type=submit]');
      window.lookup = value => {
        form.elements.userId.value = value;
        form.elements.userId.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-mc-user-lookup]').click();
      };
      window.original = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).includes(${JSON.stringify(path)}) && ['DELETE', 'PUT'].includes(opts?.method)) {
          await new Promise(resolve => { window.finishWrite = resolve; });
          return Response.json({ error: 'nickname_write_failed' }, { status: 500 });
        }
        if (String(url).includes('/api/admin/users?')) {
          await new Promise(resolve => { window.finishSearch = resolve; });
        }
        return original(url, opts);
      };
    `);
    const ready = () => until(() => page.js('!saveBtn.disabled && !resetBtn.disabled'), 'buttons stayed disabled');
    for (const [width, action, first, nickname, query = nickname] of [
      [1200, 'DELETE', 'search', 'member'], [1200, 'DELETE', 'write', 'member'],
      [390, 'PUT', 'write', 'member'], [390, 'DELETE', 'write', 'other'],
      [390, 'DELETE', 'write', 'member', 'musechat.test'], [1200, 'DELETE', 'write', 'other', 'musechat.test']
    ]) {
      await t.test(`${action} ${first} first, ${query} resolved to ${nickname}`, async () => {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 500 });
        await page.js(`window.finishWrite = window.finishSearch = null; lookup(${JSON.stringify(uid)})`);
        await ready();
        assert.equal(await page.js('feedback.textContent.includes("nickname_write_failed")'), false);
        await page.js(action === 'DELETE' ? 'resetBtn.click()' : 'form.elements.imageDaily.value = 37; form.requestSubmit()');
        await until(() => page.js('Boolean(window.finishWrite)'), 'write did not pause');
        await page.js(`lookup('${query}')`);
        await until(() => page.js('Boolean(window.finishSearch)'), 'search did not pause');
        if (first === 'search') {
          await page.js('finishSearch()');
          await until(() => page.js('feedback.textContent.includes("写入请求尚未结束")'), 'pending lookup missing');
          await page.js('finishWrite()');
        } else {
          await page.js('finishWrite(); new Promise(resolve => setTimeout(resolve, 0))', { awaitPromise: true });
          await page.js('finishSearch()');
        }
        if (query !== nickname) {
          const selector = `[data-pick-uid="${env.users[nickname].id}"]`;
          await until(() => page.js(`Boolean(document.querySelector('${selector}'))`), 'candidate missing');
          await page.js(`document.querySelector('${selector}').click()`);
        }
        await ready();
        assert.equal(await page.js('form.elements.userId.value'), env.users[nickname].id);
        const message = await page.js('feedback.textContent');
        assert.equal(message.includes('nickname_write_failed'), nickname === 'member', message);
        if (nickname === 'member') {
          assert.equal(await page.js('form.elements.imageDaily.valueAsNumber'), 48);
          assert.match(message, /自定义额度/);
        }
        assert.equal((await env.http(path)).body.imageDaily, 48);
      });
    }
  });
});

test('review-8 P1-05 NEW-05 NEW-08: distinguish active tool calls, receipts and settings', {
  skip: skipBrowser, timeout: 75000
}, async t => {
  const { MUSE_PAGE_INIT_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async page => {
    await page.js(MUSE_PAGE_INIT_JS);
    await page.js(`
      document.body.innerHTML = '<main><div class="hatch-chat-groupable-bubble chat-user-bubble">Query</div><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">Reply.</div></main><section></section>';
      window.box = document.querySelector('section');
      window.clicks = 0;
      box.onclick = () => window.clicks++;
    `);
    const render = html => page.js(`box.innerHTML = ${JSON.stringify(html)}`);
    const pending = async () => JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`)).pendingApproval;
    const approve = () => page.js(`${APPROVE_SAFE_TOOL_JS}([])`);
    const wait = () => waitForMuseReply(page, {
      baseAgentCount: 0, baseUserCount: 0, baselineSrcs: new Set(), timeoutMs: 11500, autoApproveSafeTools: false
    });
    const controls = '<button>Confirm</button><button>Cancel</button>';
    for (const heading of [
      'Assistant wants to run <span>calendar_lookup</span> for this chat',
      '助手请求调用 <span>calendar_lookup</span>'
    ]) {
      await t.test(`P1-05 ${heading}`, async () => {
        await render(`<div role="dialog"><h3>${heading}</h3>${controls}</div>`);
        await assert.rejects(wait(), /等待工具权限确认/);
        assert.equal((await pending())?.safeLowRisk, false);
        assert.equal(await approve(), 'unknown');
        assert.equal(await page.js('window.clicks'), 0);
      });
    }

    const receipt = extra => `<div class="tool-permission-status" data-tool-name="web_search"><span>Allowed once</span> ${extra}</div>`;
    for (const extra of ['<time>14:32</time>', '<button>Details</button>']) {
      await t.test(`NEW-05 durable receipt with ${extra}`, async () => {
        await render(receipt(extra));
        assert.equal((await wait()).lastText, 'Reply.');
        assert.equal(await pending(), null);
        assert.equal(await approve(), 'none');
        assert.equal(await page.js('window.clicks'), 0);
      });
    }
    await t.test('NEW-05 delayed confirmation takes precedence over earlier receipt text', async () => {
      await render(receipt('<button>Details</button>'));
      await page.js(`setTimeout(() => box.firstElementChild.insertAdjacentHTML('beforeend', '${controls}'), 500)`);
      await assert.rejects(wait(), /等待工具权限确认/);
      assert.equal(await approve(), 'unknown');
      assert.equal(await page.js('window.clicks'), 0);
    });

    for (const tool of ['web_search', '<span data-testid="tool-name">web_search</span>']) {
      await t.test(`NEW-08 permission settings listing ${tool}`, async () => {
        await render(`<div role="dialog"><h3>Tool permission settings</h3><p>${tool}</p>${controls}</div>`);
        assert.equal((await wait()).lastText, 'Reply.');
        assert.equal(await pending(), null);
        assert.equal(await approve(), 'none');
        assert.equal(await page.js('window.clicks'), 0);
      });
    }
    await render(`<div role="dialog"><h3>Tool permission settings</h3><p>Assistant wants to run <span data-tool-name="calendar_lookup">calendar_lookup</span></p>${controls}</div>`);
    assert.equal((await pending())?.safeLowRisk, false);
    assert.equal(await approve(), 'unknown');
    for (const conflict of ['助手请求调用 calendar_lookup', 'Assistant wants to run calendar_lookup for this chat']) {
      await render(`<div role="dialog" data-tool-name="web_search"><h3>${conflict}</h3><button>Allow once</button></div>`);
      assert.equal((await pending())?.safeLowRisk, false);
      assert.equal(await approve(), 'unknown');
    }
    assert.equal(await page.js('window.clicks'), 0);
  });
});

test('review-9: pending calls, completed receipts and settings have separate delivery rules', {
  skip: skipBrowser, timeout: 50000
}, async t => {
  const { MUSE_PAGE_INIT_JS, POLL_STATE_JS, APPROVE_SAFE_TOOL_JS } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async page => {
    await page.js(MUSE_PAGE_INIT_JS);
    await page.js(`
      document.body.innerHTML = '<main><div class="hatch-chat-groupable-bubble chat-user-bubble">Query</div><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">Reply.</div></main><section></section>';
      window.box = document.querySelector('section');
      window.clicks = 0;
      box.onclick = () => window.clicks++;
    `);
    const controls = '<button>Confirm</button><button>Cancel</button>';
    const settings = body => `<div role="dialog"><h3>Tool permission settings</h3>${body}${controls}</div>`;
    const receipt = (heading, status) =>
      `<div class="tool-permission-status" data-tool-name="web_search"><h3>${heading}</h3>${status}</div>`;
    const check = async (html, pending) => {
      await page.js(`box.innerHTML = ${JSON.stringify(html)}; window.clicks = 0`);
      const state = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
      const action = await page.js(`${APPROVE_SAFE_TOOL_JS}([])`);
      assert.equal(await page.js('window.clicks'), 0, html);
      assert.equal(state.pendingApproval?.safeLowRisk ?? null, pending ? false : null, html);
      assert.equal(action, pending ? 'unknown' : 'none', html);
    };
    const wait = () => waitForMuseReply(page, {
      baseAgentCount: 0, baseUserCount: 0, baselineSrcs: new Set(), timeoutMs: 12000, autoApproveSafeTools: false
    });
    await t.test('P1-05 explicit questions and call headings hold delivery without a tool marker', async () => {
      await check('<div role="dialog"><h3>Allow Muse to access notifications?</h3>' + controls + '</div>', false);
      await check('<div role="dialog"><h3>Tool: calendar_lookup</h3>' + controls + '</div>', true);
      await check('<div role="dialog" aria-label="助手请求使用 calendar_lookup">' + controls + '</div>', true);
      for (const title of ['是否允许调用 calendar_lookup？', 'Tool call: calendar_lookup', 'Run calendar_lookup?', '允许使用 calendar_lookup 吗？', '是否允许使用 calendar_lookup？']) {
        await check(`<div role="dialog"><h3>${title}</h3>${controls}</div>`, true);
      }
      await assert.rejects(wait(), /等待工具权限确认/);
    });
    await t.test('P0-04 conflicting call text must not authorize a single click', async () => {
      await check('<div role="dialog" data-tool-name="web_search"><p>calendar_lookup</p><button>Allow once</button></div>', true);
      await check('<div role="dialog" aria-label="Tool call: calendar_lookup" data-tool-name="web_search"><button>Allow once</button></div>', true);
      for (const title of ['是否允许使用 calendar_lookup？', 'Tool call: calendar_lookup', 'Allow Muse to run calendar_lookup?', 'calendar_lookup', 'Tool permission: calendar_lookup']) {
        await check(`<div role="dialog" data-tool-name="web_search"><h3>${title}</h3><button>Allow once</button></div>`, true);
      }
    });
    await t.test('Tool execution labels retain checks on the actual action and configured keywords', async () => {
      const dialog = name => `<div role="dialog"><h3>Tool execution request: ${name}</h3>${controls}</div>`;
      await check(dialog('calendar_lookup'), true);
      assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}(["execution"])`), 'dangerous');
      for (const name of ['exec', 'delete_file', 'shell', 'web_search']) {
        const body = name === 'web_search' ? '<p>password</p>' : '';
        await page.js(`box.innerHTML = ${JSON.stringify(dialog(name).replace('</h3>', '</h3>' + body))}`);
        assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([])`), 'dangerous');
        assert.equal(await page.js('window.clicks'), 0);
      }
    });
    await t.test('NEW-05 receipts with historical titles stop blocking, current controls still win', async () => {
      const title = 'Assistant wants to run web_search';
      await check(receipt('助手请求调用 web_search', '<span>已允许</span>'), false);
      await check(receipt(title, '<div class="permission-row" data-tool-name="web_search">web_search</div><span>Allowed once</span>'), false);
      await check(receipt(title, '<span>Approved</span>') + '<div role="dialog"><h3>是否允许使用 calendar_lookup？</h3>' + controls + '</div>', true);
      await check(receipt(title, '<span>Approved</span><button>Close</button><button disabled>Allow once</button>'), false);
      await check(settings(receipt(title, '<span>Allowed once</span><button>Details</button>')), false);
      await check(receipt(title, '<span>Allowed once</span>' + controls), true);
      await check(receipt(title, '<span>Allowed once</span><time>14:32</time><button>Details</button>'), false);
      assert.equal((await wait()).lastText, 'Reply.');
    });
    await t.test('NEW-08 nested setting rows and explanations do not represent requests', async () => {
      await check(settings('<p>Tool permission: web_search</p>'), false);
      await check(settings('<div class="permission-row" data-tool-name="web_search"><button>Allow always</button></div>'), false);
      await check(settings('<div class="tool-permission" data-tool-name="calendar_lookup">' + controls + '</div>'), true);
      await check(settings('<p>Ask whenever Muse wants to run a tool.</p>'), false);
      await check(settings('<div class="permission-row"><span data-testid="tool-name">web_search</span></div>'), false);
      assert.equal((await wait()).lastText, 'Reply.');
      await check(settings('<div class="permission-request"><h4>助手请求调用 calendar_lookup</h4>' + controls + '</div>'), true);
      await check(settings('<div class="permission-request"><span data-testid="tool-name">calendar_lookup</span>' + controls + '</div>'), true);
      await check(settings('<div role="dialog" data-tool-name="calendar_lookup">' + controls + '</div>'), true);
      await check(settings('<p>Assistant wants to run <span data-tool-name="calendar_lookup">calendar_lookup</span></p>'), true);
    });
  });
});

test('review-10 NEW-09: slow tool confirmation is clicked once and a distinct call can proceed', {
  skip: skipBrowser, timeout: 35000
}, async t => {
  const { MUSE_PAGE_INIT_JS, APPROVE_SAFE_TOOL_JS } = await import('./lib/local-chat-fixture.mjs');
  const env = await setup(t);
  await withBrowser(env.root, env.base(), env.cookies.member, async page => {
    await page.js(MUSE_PAGE_INIT_JS);
    await page.js(`
      document.body.innerHTML = '<main><div class="hatch-chat-groupable-bubble chat-user-bubble">Query</div><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">Reply.</div></main><section></section>';
      window.box = document.querySelector('section');
      window.renderCall = id => {
        box.innerHTML = '<div role="dialog" data-tool-name="web_search"><h3>Assistant wants to run web_search</h3><button>Allow once</button></div>';
        if (id) box.firstChild.dataset.toolCallId = id;
      };
      window.clicks = [];
      window.renderCall('');
      box.onclick = () => {
        clicks.push('pending');
        if (clicks.length === 1) {
          setTimeout(() => renderCall(''), 600);
          setTimeout(() => box.replaceChildren(), 5100);
        }
      };
    `);
    const wait = () => waitForMuseReply(page, {
      baseAgentCount: 0, baseUserCount: 0, baselineSrcs: new Set(), timeoutMs: 15000, autoApproveSafeTools: true
    });
    assert.equal((await wait()).lastText, 'Reply.');
    assert.deepEqual(await page.js('clicks'), ['pending']);
    await page.js(`
      window.clicks = [];
      renderCall('first');
      box.onclick = () => {
        const id = box.firstChild.dataset.toolCallId;
        clicks.push(id);
        if (id === 'first') renderCall('second');
        else box.replaceChildren();
      };
    `);
    assert.equal(await page.js(`${APPROVE_SAFE_TOOL_JS}([], { toolId: 'web_search', callId: 'stale' })`), 'changed');
    assert.deepEqual(await page.js('clicks'), []);
    assert.equal((await wait()).lastText, 'Reply.');
    assert.deepEqual(await page.js('clicks'), ['first', 'second']);
  });
});

test('POLL_STATE_JS preserves inline link cards, relative links, and media buttons without leaking UI controls', {
  timeout: 25_000, skip: skipBrowser
}, async t => {
  const { POLL_STATE_JS } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-inline-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble chat-user-bubble" data-luma-baseline>old</div>
          <div class="hatch-chat-groupable-bubble chat-user-bubble">没看到</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">
            <p>点这个链接试试：<span data-testid="hatch-chat-attachment-presentation-link"><a href="https://example.invalid/video.mp4">成片链接</a></span></p>
            <p>站内链接：<a href="/library/clip-1"></a></p>
            <p>带文案站内链接：<a href="/library/clip-2">打开成片</a></p>
            <p>如果还是看不到，点这里打开：<button>打开视频</button><button>复制</button><button>Allow once</button></p>
          </div>
        </main>
      \`;
    `);
    const st = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 1, [], [])`));
    assert.match(st.text, /点这个链接试试：\[成片链接\]\(https:\/\/example\.invalid\/video\.mp4\)/);
    assert.match(st.text, /站内链接：【Muse 站内链接（仅在 Muse 官网可用）】/);
    assert.match(st.text, /带文案站内链接：打开成片（仅在 Muse 官网可用）/);
    assert.match(st.text, /如果还是看不到，点这里打开：【Muse 站内按钮：打开视频（需在 Muse 官网打开）】/);
    assert.doesNotMatch(st.text, /复制/);
    assert.doesNotMatch(st.text, /Allow once/);
  });
});

test('COLLECT_UNSYNCED_JS captures async bubbles and new media without re-scanning delivered items', {
  timeout: 25_000, skip: skipBrowser
}, async t => {
  const { COLLECT_UNSYNCED_JS } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-collect-unsynced-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble chat-user-bubble">生成短片</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">我来为你生成短片。</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">
            <p>生成好了。</p>
            <div data-testid="hatch-chat-attachment-presentation-image"><img src="data:image/png;base64,${PNG_BYTES.toString('base64')}"></div>
          </div>
        </main>
      \`;
    `);
    const snap = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(1, 0)`));
    assert.equal(snap.totalBubbles, 2);
    assert.equal(snap.newBubbleCount, 1);
    assert.equal(snap.text, '生成好了。');
    assert.equal(snap.attachments.length, 1);
    assert.equal(snap.scanAllFallback, false);

    // When bubble count is already synced and total media matches, nothing is returned.
    const empty = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 1)`));
    assert.equal(empty.newBubbleCount, 0);
    assert.equal(empty.text, '');
    assert.equal(empty.attachments.length, 0);

    // When a media card appears without adding a bubble, fallback returns it.
    const fallback = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0)`));
    assert.equal(fallback.scanAllFallback, true);
    assert.equal(fallback.attachments.length, 1);
  });
});

test('POST /api/muse-chat/threads/:id/sync and runTurn catchUp deliver missed async media with quota enforcement', async t => {
  const stageDir = await mkdtemp(join(parent, 'muse-sync-stage-'));
  t.after(() => rm(stageDir, { recursive: true, force: true }));
  const img1 = join(stageDir, 'async1.png');
  const img2 = join(stageDir, 'async2.png');
  await writeFile(img1, PNG_BYTES);
  await writeFile(img2, PNG_BYTES);
  const sha = createHash('sha256').update(PNG_BYTES).digest('hex');

  let syncCallCount = 0;
  let syncPayload = null;
  let catchUpPayload = null;
  const driver = {
    async runTurn({ expectedBubbleCount, threadUrl, prompt }) {
      const cu = catchUpPayload;
      catchUpPayload = null;
      return {
        threadUrl: threadUrl || 'https://muse.ai/thread/11111111-2222-3333-4444-555555555555',
        text: `reply:${prompt}`,
        museBubbleCount: (expectedBubbleCount || 0) + (cu ? 2 : 1),
        catchUp: cu,
        media: [],
        missing: 0,
        missingVideo: 0,
        missingByStage: {}
      };
    },
    async syncThread({ expectedBubbleCount, knownMediaHashes, knownUploadHashes }) {
      syncCallCount++;
      const payload = syncPayload;
      syncPayload = null;
      return {
        threadUrl: 'https://muse.ai/thread/11111111-2222-3333-4444-555555555555',
        museBubbleCount: payload?.museBubbleCount ?? expectedBubbleCount,
        catchUp: payload ? { ...payload, seenMedia: knownMediaHashes.length, seenUploads: knownUploadHashes.length } : null
      };
    },
    async close() {}
  };

  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const imported = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: { mode: 'batch', batchText: 'acct-sync | hatch_sess=sess-sync' }
  });
  assert.equal(imported.status, 201);
  await env.http(`/api/admin/muse-chat/quota/${env.users.member.id}`, {
    method: 'PUT',
    body: { imageDaily: 1, videoDaily: 1 }
  });

  const created = (await env.http('/api/muse-chat/threads', { method: 'POST', body: {}, actor: 'member' })).body.thread;
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, {
    method: 'POST',
    body: { text: '生成图' },
    actor: 'member'
  });
  let state = (await waitTurnIdle(env, created.id, 'member')).thread;
  assert.equal(state.museBubbleCount, 1);

  // Other users cannot sync someone else's thread.
  const denied = await env.http(`/api/muse-chat/threads/${created.id}/sync`, { method: 'POST', actor: 'other' });
  assert.equal(denied.status, 404);

  // Manual sync with nothing new returns added: 0.
  const emptySync = await env.http(`/api/muse-chat/threads/${created.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(emptySync.status, 200);
  assert.equal(emptySync.body.added, 0);
  assert.equal(syncCallCount, 1);

  // Manual sync delivers missed async text + image and consumes 1 image quota.
  syncPayload = {
    text: '异步图片好了。',
    museBubbleCount: 2,
    media: [{ tempPath: img1, mime: 'image/png', name: 'muse-image.png', width: 1, height: 1, sha256: sha }],
    missing: 0,
    missingVideo: 0,
    missingByStage: {}
  };
  const filledSync = await env.http(`/api/muse-chat/threads/${created.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(filledSync.status, 200);
  assert.equal(filledSync.body.added, 1);
  assert.equal(filledSync.body.mediaCount, 1);
  assert.equal(filledSync.body.thread.museBubbleCount, 2);
  const syncedMsg = filledSync.body.thread.messages.at(-1);
  assert.equal(syncedMsg.synced, true);
  assert.equal(syncedMsg.text, '异步图片好了。');
  assert.equal(syncedMsg.attachments.length, 1);
  assert.equal(filledSync.body.quota.image.remaining, 0);

  // Next send auto-inserts catchUp BEFORE the new user message, and enforces 0 remaining image quota (hiding image).
  catchUpPayload = {
    text: '第二张异步图片。',
    museBubbleCount: 3,
    media: [{ tempPath: img2, mime: 'image/png', name: 'muse-image-2.png', width: 1, height: 1, sha256: 'deadbeef' }],
    missing: 0,
    missingVideo: 0,
    missingByStage: {}
  };
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, {
    method: 'POST',
    body: { text: '进度' },
    actor: 'member'
  });
  state = (await waitTurnIdle(env, created.id, 'member')).thread;
  const roles = state.messages.map(m => `${m.role}${m.synced ? ':sync' : ''}`);
  assert.deepEqual(roles, ['user', 'assistant', 'assistant:sync', 'assistant:sync', 'user', 'assistant']);
  const hiddenCatchUp = state.messages[3];
  assert.equal(hiddenCatchUp.text, '第二张异步图片。');
  assert.equal(hiddenCatchUp.attachments.length, 0);
  assert.equal(hiddenCatchUp.usage.hiddenImages, 1);
});

test('catch-up quota settlement (P1-01), admin media indexing (P2-01), hidden hash dedup (P2-04), and failed catch-up cursor preservation (P2-05)', async t => {
  const stageDir = await mkdtemp(join(parent, 'muse-review-p101-'));
  t.after(() => rm(stageDir, { recursive: true, force: true }));
  const img1 = join(stageDir, 'c1.png');
  const img2 = join(stageDir, 'c2.png');
  const img3 = join(stageDir, 'c3.png');
  const b1 = Buffer.concat([PNG_BYTES, Buffer.from('img1')]);
  const b2 = Buffer.concat([PNG_BYTES, Buffer.from('img2')]);
  const b3 = Buffer.concat([PNG_BYTES, Buffer.from('img3')]);
  await writeFile(img1, b1);
  await writeFile(img2, b2);
  await writeFile(img3, b3);
  const h1 = createHash('sha256').update(b1).digest('hex');
  const h2 = createHash('sha256').update(b2).digest('hex');
  const h3 = createHash('sha256').update(b3).digest('hex');

  let catchUpPayload = null;
  let catchUpFailed = false;
  let lastRunTurnArgs = null;

  const driver = {
    async runTurn(args) {
      lastRunTurnArgs = args;
      const out = catchUpPayload;
      catchUpPayload = null;
      const failed = catchUpFailed;
      catchUpFailed = false;
      return {
        threadUrl: 'https://muse.ai/thread/11111111-2222-4333-8444-555555555555',
        text: '纯文字本轮回复',
        museBubbleCount: (args.expectedBubbleCount || 0) + 2,
        museSyncCursor: { bubbleCount: (args.expectedBubbleCount || 0) + 2, tailIds: [], tailFingerprints: ['fp-latest'] },
        catchUp: failed ? null : out,
        catchUpFailed: failed,
        catchUpStatus: failed ? 'error' : 'ok',
        media: [],
        missing: 0,
        missingVideo: 0,
        missingByStage: {},
        rotatedCookies: { hatch_sess: 'sess-p101' }
      };
    },
    async syncThread() {
      const out = catchUpPayload;
      catchUpPayload = null;
      return {
        threadUrl: 'https://muse.ai/thread/11111111-2222-4333-8444-555555555555',
        museBubbleCount: 2,
        museSyncCursor: { bubbleCount: 2, tailIds: [], tailFingerprints: ['fp-sync'] },
        catchUp: out,
        catchUpStatus: 'ok',
        rotatedCookies: { hatch_sess: 'sess-p101' }
      };
    },
    async close() {}
  };

  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  await env.http('/api/admin/muse-chat/accounts', { method: 'POST', body: { mode: 'batch', batchText: 'SyncPool | hatch_sess=sess-p101' } });
  await env.http(`/api/admin/muse-chat/quota/${env.users.member.id}`, { method: 'PUT', body: { imageDaily: 2, videoDaily: 2 } });

  const created = (await env.http('/api/muse-chat/threads', { method: 'POST', body: {}, actor: 'member' })).body.thread;
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, { method: 'POST', body: { text: '开始' }, actor: 'member' });
  await waitTurnIdle(env, created.id, 'member');

  // 1. Manual sync delivers img1 -> quota used 1, remaining 1.
  catchUpPayload = { text: '手动补拉图1', museBubbleCount: 2, media: [{ tempPath: img1, mime: 'image/png', name: 'c1.png', width: 1, height: 1, sha256: h1 }], missing: 0, missingVideo: 0, missingByStage: {} };
  const s1 = await env.http(`/api/muse-chat/threads/${created.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(s1.body.quota.image.used, 1);
  assert.equal(s1.body.quota.image.remaining, 1);

  // 2. Auto catch-up delivers img2 while current turn is plain text -> BOTH images must settle (used 2, remaining 0).
  catchUpPayload = { text: '自动补拉图2', museBubbleCount: 3, media: [{ tempPath: img2, mime: 'image/png', name: 'c2.png', width: 1, height: 1, sha256: h2 }], missing: 0, missingVideo: 0, missingByStage: {} };
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, { method: 'POST', body: { text: '继续' }, actor: 'member' });
  const after2 = await waitTurnIdle(env, created.id, 'member');
  assert.equal(after2.quota.image.used, 2);
  assert.equal(after2.quota.image.remaining, 0);

  // P2-01: Both msync- media files must appear in admin media library.
  const mediaList = await env.http('/api/admin/muse-chat/media?pageSize=24');
  assert.equal(mediaList.status, 200);
  assert.equal(mediaList.body.total, 2);

  // P2-04: Quota exhausted -> img3 is hidden and its hash is tracked privately (not exposed to creator).
  catchUpPayload = { text: '隐藏图3', museBubbleCount: 5, media: [{ tempPath: img3, mime: 'image/png', name: 'c3.png', width: 1, height: 1, sha256: h3 }], missing: 0, missingVideo: 0, missingByStage: {} };
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, { method: 'POST', body: { text: '再来' }, actor: 'member' });
  const after3 = await waitTurnIdle(env, created.id, 'member');
  const hiddenMsg = after3.thread.messages.find(m => m.text === '隐藏图3');
  assert.equal(hiddenMsg.usage.hiddenImages, 1);
  assert.equal(hiddenMsg.hiddenMediaHashes, undefined);
  assert.equal(after3.thread.museSyncCursor, undefined);

  // P2-05: When catchUpFailed=true in runTurn, bubble count and cursor must NOT advance.
  const bubbleBeforeFail = after3.thread.museBubbleCount;
  catchUpFailed = true;
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, { method: 'POST', body: { text: '失败补拉' }, actor: 'member' });
  const afterFail = await waitTurnIdle(env, created.id, 'member');
  assert.equal(afterFail.thread.museBubbleCount, bubbleBeforeFail);

  // Next turn receives h3 in knownMediaHashes (hidden media dedup).
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, { method: 'POST', body: { text: '检查去重' }, actor: 'member' });
  await waitTurnIdle(env, created.id, 'member');
  assert.ok(lastRunTurnArgs.knownMediaHashes.includes(h3));
});

test('Muse UI inserts late catch-up message in exact array order across poll while reusing DOM nodes (P2-02)', {
  timeout: 25_000, skip: skipBrowser
}, async t => {
  let releaseTurn2;
  let turnCount = 0;
  const driver = {
    async runTurn({ prompt, expectedBubbleCount, threadUrl }) {
      turnCount++;
      if (turnCount === 1) {
        return {
          threadUrl: threadUrl || 'https://muse.ai/thread/11111111-2222-3333-4444-555555555555',
          text: '第一轮回复',
          museBubbleCount: 1,
          media: []
        };
      }
      await new Promise(resolve => { releaseTurn2 = resolve; });
      return {
        threadUrl,
        text: `第二轮回复:${prompt}`,
        museBubbleCount: (expectedBubbleCount || 1) + 2,
        catchUp: { text: '第一轮补拉', museBubbleCount: 2, media: [], missing: 0, missingVideo: 0, missingByStage: {} },
        media: []
      };
    },
    async close() {}
  };
  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  await env.http('/api/admin/muse-chat/accounts', { method: 'POST', body: { mode: 'batch', batchText: 'OrderAcct | hatch_sess=sess-order' } });
  const created = (await env.http('/api/muse-chat/threads', { method: 'POST', body: {}, actor: 'member' })).body.thread;
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, { method: 'POST', body: { text: '第一轮提问' }, actor: 'member' });
  await waitTurnIdle(env, created.id, 'member');

  await withBrowser(env.root, env.base(), env.cookies.member, async (page, until) => {
    await page.send('Page.navigate', { url: `${env.base()}/#muse-chat/${created.id}` });
    await until(() => page.js('document.querySelectorAll(".mc-msg").length === 2').catch(() => false), 'turn 1 rendered');
    await page.js('window.__keptTurn1 = document.querySelectorAll(".mc-msg")[1];');
    await page.js('{ const ta = document.querySelector("[data-mc-input]"); ta.value = "第二轮提问"; ta.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("[data-mc-send]").click(); }');
    await until(() => page.js('document.querySelectorAll(".mc-msg").length === 4').catch(() => false), 'turn 2 placeholder rendered');
    await until(() => Boolean(releaseTurn2), 'turn 2 waiting');
    releaseTurn2();
    await until(() => page.js('document.querySelectorAll(".mc-msg").length === 5 && document.querySelector(".mc-messages").innerText.includes("第二轮回复:第二轮提问")').catch(() => false), 'catch-up + turn 2 rendered');
    const domOrder = JSON.parse(await page.js('JSON.stringify(Array.from(document.querySelectorAll(".mc-msg")).map(el => el.innerText.trim()))'));
    assert.ok(domOrder[0].includes('第一轮提问'));
    assert.ok(domOrder[1].includes('第一轮回复'));
    assert.ok(domOrder[2].includes('第一轮补拉'), `Expected catch-up at index 2, got: ${JSON.stringify(domOrder)}`);
    assert.ok(domOrder[3].includes('第二轮提问'));
    assert.ok(domOrder[4].includes('第二轮回复:第二轮提问'));
    assert.equal(await page.js('document.querySelectorAll(".mc-msg")[1] === window.__keptTurn1'), true);
  });
});

test('COLLECT_UNSYNCED_JS scopes media, blocks pending approval, and tracks cursor across unmount/remount (P1-02/P1-03/P2-03)', {
  timeout: 25_000, skip: skipBrowser
}, async t => {
  const { COLLECT_UNSYNCED_JS } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-review-dom-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    const imgData = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    // P1-02: Media in <aside> outside <main> must be excluded.
    await page.js(`
      document.body.innerHTML = \`
        <aside>
          <div data-testid="hatch-chat-attachment-presentation-image"><img src="${imgData}"></div>
        </aside>
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m1">第一条</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m2">第二条</div>
        </main>
      \`;
    `);
    const scoped = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0)`));
    assert.equal(scoped.totalAttCount, 0);
    assert.equal(scoped.attachments.length, 0);

    // P2-03: Unmount m1 and append m3 -> total bubbles still 2, cursor still captures m3!
    const cursor1 = scoped.cursor;
    await page.js(`
      document.querySelector('main').innerHTML = \`
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m2">第二条</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m3">第三条</div>
      \`;
    `);
    const unmounted = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify(cursor1)})`));
    assert.equal(unmounted.newBubbleCount, 1);
    assert.equal(unmounted.text, '第三条');

    // P2-03: Fingerprint fallback without data-message-id (unmount A, add C, remount A).
    await page.js(`
      document.querySelector('main').innerHTML = \`
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">好的</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">方案二</div>
      \`;
    `);
    const fpSnap0 = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`));
    await page.js(`
      document.querySelector('main').innerHTML = \`
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">方案二</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">好的</div>
      \`;
    `);
    const fpUnmounted = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify(fpSnap0.cursor)})`));
    assert.equal(fpUnmounted.newBubbleCount, 1);
    assert.equal(fpUnmounted.text, '好的');

    // P1-03: Pending approval dialog blocks delivery and keeps cursor unchanged.
    await page.js(`
      const dlg = document.createElement('div');
      dlg.setAttribute('role', 'dialog');
      dlg.innerHTML = '<h3>工具权限请求</h3><p>允许执行搜索工具吗？</p><button>Allow once</button><button>Deny</button>';
      document.body.appendChild(dlg);
    `);
    const blocked = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`));
    assert.equal(blocked.pendingApproval?.detected, true);
    assert.equal(blocked.text, '');
    assert.equal(blocked.attachments.length, 0);
    assert.equal(blocked.cursor, null);
  });
});

test('muse engine syncThread rejects cross-thread redirects (P1-02)', {
  timeout: 25_000, skip: skipBrowser
}, async t => {
  const { createLocalChatFixture } = await import('./lib/local-chat-fixture.mjs');
  const http = await import('node:http');
  const threadA = '/thread/11111111-1111-4111-8111-111111111111';
  const threadB = '/thread/22222222-2222-4222-8222-222222222222';
  const srv = http.createServer((req, res) => {
    if (req.url === threadA) {
      res.writeHead(302, { Location: threadB });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><main><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">B 的私密回复</div><textarea></textarea></main></body></html>');
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { srv.closeAllConnections?.(); srv.close(resolve); }));
  const port = srv.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const engRoot = await mkdtemp(join(parent, 'muse-redirect-eng-'));
  const engine = createLocalChatFixture(engRoot, { museOrigin: origin });
  t.after(async () => {
    await engine.close?.();
    await rm(engRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });
  await assert.rejects(
    engine.syncThread({
      account: { cookies: { hatch_sess: 'test' } },
      threadUrl: `${origin}${threadA}`,
      expectedBubbleCount: 0
    }),
    err => err.code === 'thread_mismatch'
  );
});

test('follow-up review DOM fixes: mixed IDs, duplicate text cursor, gap exclusion, viewer-only image preview, and post-send thread switch (P1-02/P2-03/P2-05)', {
  timeout: 30_000, skip: skipBrowser
}, async t => {
  const { COLLECT_UNSYNCED_JS, POLL_STATE_JS, extractMuseReplyMedia, waitForMuseReply } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-followup-dom-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    // P2-03: Mixed ID (A has ID, B does not) on unchanged page must return 0 new bubbles.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="a1">消息A</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">消息B</div>
        </main>
      \`;
    `);
    const mixedSnap = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`));
    const mixedResync = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify(mixedSnap.cursor)})`));
    assert.equal(mixedResync.newBubbleCount, 0);
    assert.equal(mixedResync.text, '');

    // P2-03: Two consecutive identical un-ID'd replies when only first was delivered -> must return second.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">ok</div>
        </main>
      \`;
    `);
    const dupSnap1 = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`));
    await page.js(`
      document.querySelector('main').innerHTML += '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">ok</div>';
    `);
    const dupResync = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(1, 0, ${JSON.stringify(dupSnap1.cursor)})`));
    assert.equal(dupResync.newBubbleCount, 1);
    assert.equal(dupResync.text, 'ok');

    // P2-03: Unloaded history + new identical un-ID'd reply -> must still return the new reply.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">H1</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">ok</div>
        </main>
      \`;
    `);
    const unloadSnap = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`));
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">ok</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">ok</div>
        </main>
      \`;
    `);
    const unloadResync = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify(unloadSnap.cursor)})`));
    assert.equal(unloadResync.newBubbleCount, 1);
    assert.equal(unloadResync.text, 'ok');

    // P2-05: Gap exclusion omits already-delivered turn while returning missed earlier gap & later message.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="old">旧消息</div>
        </main>
      \`;
    `);
    const oldCursor = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`)).cursor;
    await page.js(`
      document.querySelector('main').innerHTML = \`
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="old">旧消息</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="gap1">补拉遗漏</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="cur1">当轮已交付</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="later1">后续新消息</div>
      \`;
    `);
    const gapRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(1, 0, ${JSON.stringify(oldCursor)}, [], [], ${JSON.stringify([
      { deliveredItems: [{ id: 'cur1', fp: '' }] }
    ])})`));
    assert.equal(gapRes.newBubbleCount, 2);
    assert.equal(gapRes.text, '补拉遗漏\n\n后续新消息');

    // N-01: POLL_STATE_JS includes cursor from the same DOM snapshot as text.
    const pollSnap = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    assert.equal(pollSnap.cursor.bubbleCount, 4);
    assert.equal(pollSnap.turnItems.length, 4);

    // P1-02: Image preview must ignore larger sidebar image outside opened viewer dialog.
    const smallPng = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    const viewerPngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64');
    const viewerPng = `data:image/png;base64,${viewerPngBytes.toString('base64')}`;
    const bigSidebarPng = `data:image/png;base64,${Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGNg+M8AAAQAAQEC621XAAAAAElFTkSuQmCC', 'base64').toString('base64')}`;
    await page.js(`
      document.body.innerHTML = \`
        <aside><img id="sidebar-png" src="${bigSidebarPng}"></aside>
        <main>
          <div data-testid="hatch-chat-attachment-presentation-image">
            <button id="thumb-png-btn" type="button"><img src="${smallPng}"></button>
          </div>
        </main>
      \`;
      document.getElementById('thumb-png-btn').addEventListener('click', () => {
        const dlg = document.createElement('div');
        dlg.setAttribute('role', 'dialog');
        dlg.innerHTML = '<img id="viewer-png" src="${viewerPng}">';
        document.body.appendChild(dlg);
      });
    `);
    const dlDir = await mkdtemp(join(root, 'dl-'));
    const extracted = await extractMuseReplyMedia(page, [{
      tid: 'hatch-chat-attachment-presentation-image',
      hasImg: true,
      src: smallPng,
      w: 1,
      h: 1
    }], dlDir, { signal: AbortSignal.timeout(8000) });
    assert.equal(extracted.media.length, 1);
    const { readFile: rf } = await import('node:fs/promises');
    const gotBytes = await rf(extracted.media[0].tempPath);
    assert.ok(gotBytes.equals(viewerPngBytes), 'must select viewer dialog image (2x2), never larger sidebar image (4x4)');
    assert.equal(extracted.media[0].width, 2);

    // P1-02: waitForMuseReply aborts immediately if URL switches from bound thread A to B after send.
    const urlA = 'http://127.0.0.1/thread/11111111-1111-4111-8111-111111111111';
    const urlB = 'http://127.0.0.1/thread/22222222-2222-4222-8222-222222222222';
    let polls = 0;
    const switchPage = {
      async js(expr) {
        if (expr.includes('turnBubbles')) {
          polls++;
          return JSON.stringify({
            totalBubbles: 1,
            turnBubbles: 1,
            turnItems: [{ id: 'b1', fp: 'B' }],
            cursor: { bubbleCount: 1, tailItems: [{ id: 'b1', fp: 'B', index: 0 }] },
            text: polls === 1 ? 'A ok' : 'B secret',
            hasStop: false,
            tail: '',
            quotaContext: '',
            path: new URL(polls === 1 ? urlA : urlB).pathname,
            href: polls === 1 ? urlA : urlB,
            authInvalid: null,
            lastDomMutAgeMs: 5000,
            pendingApproval: null
          });
        }
        return '[]';
      }
    };
    await assert.rejects(
      waitForMuseReply(switchPage, {
        threadUrl: urlA,
        baselineSrcs: new Set(),
        baseUserCount: 0,
        baseAgentCount: 0,
        timeoutMs: 5000
      }),
      err => err.code === 'thread_mismatch'
    );
  });
});

test('follow-up review engine/service fixes: approval mid-collect & pre-send block (P1-03), cursor snapshot (N-01), sync early-return account updates (N-02), and gap recovery (P2-05)', {
  timeout: 30_000, skip: skipBrowser
}, async t => {
  const { createLocalChatFixture } = await import('./lib/local-chat-fixture.mjs');
  const http = await import('node:http');
  const threadA = '/thread/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const pngData = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
  let mode = 'approval_after_thumb';
  let sendClicks = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === '/send-hit') {
      sendClicks++;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (mode === 'approval_after_thumb') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m1">第一条</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m2">待审批文本</div>
        <div data-testid="hatch-chat-attachment-presentation-image">
          <button id="tbtn" type="button"><img src="${pngData}" style="width:200px;height:200px"></button>
        </div>
        <textarea></textarea>
      </main><script>
        document.getElementById('tbtn').addEventListener('click', () => {
          const dlg = document.createElement('div');
          dlg.setAttribute('role', 'dialog');
          dlg.innerHTML = '<h3>工具权限请求</h3><p>允许执行搜索工具吗？</p><button>Allow once</button><button>Deny</button>';
          document.body.appendChild(dlg);
        });
      </script></body></html>`);
      return;
    }
    if (mode === 'block_send') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m1">第一条</div>
        <textarea></textarea>
        <button id="send-btn" aria-label="Send" onclick="fetch('/send-hit')">Send</button>
      </main>
      <div role="dialog"><h3>工具权限请求</h3><p>允许执行搜索工具吗？</p><button>Allow once</button><button>Deny</button></div>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><body><main>
      <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m1">第一条</div>
      <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m2">第二条</div>
      <textarea></textarea>
    </main><script>
      setTimeout(() => {
        const d = document.createElement('div');
        d.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
        d.dataset.messageId = 'm3';
        d.textContent = '第三条延迟消息';
        document.querySelector('main').appendChild(d);
      }, 200);
    </script></body></html>`);
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { srv.closeAllConnections?.(); srv.close(resolve); }));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const engRoot = await mkdtemp(join(parent, 'muse-p103-eng-'));
  const engine = createLocalChatFixture(engRoot, { museOrigin: origin });
  t.after(async () => {
    await engine.close?.();
    await rm(engRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });

  // P1-03: Approval dialog appearing after thumbnail click aborts sync delivery and keeps cursor.
  const syncBlocked = await engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${origin}${threadA}`,
    expectedBubbleCount: 1,
    expectedMediaCount: 0
  });
  assert.equal(syncBlocked.catchUpStatus, 'pending_approval');
  assert.equal(syncBlocked.catchUp, null);
  assert.equal(syncBlocked.museSyncCursor, null);

  // P1-03: runTurn must NOT click send when catch-up detects pending_approval.
  mode = 'block_send';
  sendClicks = 0;
  await assert.rejects(
    engine.runTurn({
      account: { cookies: { hatch_sess: 'test' } },
      threadUrl: `${origin}${threadA}`,
      expectedBubbleCount: 1,
      prompt: '新一轮消息',
      timeoutMs: 5000
    }),
    err => err.code === 'pending_approval' && err.promptSent === false
  );
  assert.equal(sendClicks, 0);

  // N-01: Verify runTurn captures cursor at reply-stabilization snapshot using a simulated quota read
  // (a 3rd bubble inserted during the quota read MUST fire, NOT advance cursor, and be fetched once on next sync).
  mode = 'n01_cursor';
  let n01QuotaInjected = false;
  let n01Phase = 'turn';
  const n01Thread = '/thread/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const n01Srv = http.createServer((req, res) => {
    if (req.url === '/__n01_injected') {
      n01QuotaInjected = true;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (n01Phase === 'sync') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m1">第一条</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m2">第二条回复</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m3">额度读取期间新到</div>
        <textarea></textarea>
      </main></body></html>`);
      return;
    }
    res.end(`<!doctype html><html><body><main>
      <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m1">第一条</div>
      <textarea></textarea>
      <button id="send-btn" aria-label="Send" onclick="
        if (!window.__sent) {
          window.__sent = true;
          const r = document.createElement('div');
          r.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
          r.dataset.messageId = 'm2';
          r.textContent = '第二条回复';
          document.querySelector('main').appendChild(r);
        }
      ">Send</button>
    </main><script>
      Object.defineProperty(window, '__fixtureQuota', {
        configurable: true,
        get() {
          if (!window.__n01Added && window.__sent) {
            window.__n01Added = true;
            const d = document.createElement('div');
            d.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
            d.dataset.messageId = 'm3';
            d.textContent = '额度读取期间新到';
            document.querySelector('main').appendChild(d);
            fetch('/__n01_injected').catch(() => {});
          }
          return undefined;
        }
      });
    </script></body></html>`);
  });
  await new Promise(resolve => n01Srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { n01Srv.closeAllConnections?.(); n01Srv.close(resolve); }));
  const n01Origin = `http://127.0.0.1:${n01Srv.address().port}`;
  const n01EngRoot = await mkdtemp(join(parent, 'muse-n01-eng-'));
  const n01Engine = createLocalChatFixture(n01EngRoot, { museOrigin: n01Origin });
  t.after(async () => {
    await n01Engine.close?.();
    await rm(n01EngRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });
  const n01Turn = await n01Engine.runTurn({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${n01Origin}${n01Thread}`,
    expectedBubbleCount: 0,
    prompt: '测试游标快照',
    timeoutMs: 12_000
  });
  assert.equal(n01QuotaInjected, true, 'the simulated quota read hook MUST have actually fired');
  assert.equal(n01Turn.museBubbleCount, 2);
  assert.equal(n01Turn.museSyncCursor?.bubbleCount, 2, 'cursor must NOT advance to bubble 3 inserted during quota read');
  assert.equal(n01Turn.text.includes('额度读取期间新到'), false);
  // Subsequent sync fetches the late bubble once, and a second sync does not duplicate it.
  n01Phase = 'sync';
  const n01Sync1 = await n01Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${n01Origin}${n01Thread}`,
    expectedBubbleCount: n01Turn.museBubbleCount,
    expectedCursor: n01Turn.museSyncCursor
  });
  assert.equal(n01Sync1.catchUpStatus, 'ok');
  assert.equal(n01Sync1.catchUp?.text, '额度读取期间新到');
  const n01Sync2 = await n01Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${n01Origin}${n01Thread}`,
    expectedBubbleCount: n01Sync1.museBubbleCount,
    expectedCursor: n01Sync1.museSyncCursor
  });
  assert.equal(n01Sync2.catchUpStatus, 'ok');
  assert.equal(n01Sync2.catchUp, null);

  // N-02 & P2-05: muse-chat syncThread persists quota & rotatedCookies on pending_approval/generating early return,
  // and passes persisted excludeGaps from failed catch-up turn to the next sync then clears them.
  let syncCalls = 0;
  let lastExcludeGaps = null;
  const driver = {
    async runTurn() {
      return {
        threadUrl: `https://muse.ai${threadA}`,
        text: '当轮回复',
        museBubbleCount: 2,
        museSyncCursor: { bubbleCount: 2, tailItems: [{ id: 'cur1', fp: '', index: 1 }] },
        deliveredBubbleItems: [{ id: 'cur1', fp: '' }],
        catchUp: null,
        catchUpFailed: true,
        catchUpStatus: 'error',
        missing: 0,
        missingVideo: 0,
        media: [],
        quota: null,
        rotatedCookies: { hatch_sess: 'init-n02' },
        downloadDir: null
      };
    },
    async syncThread(params) {
      syncCalls++;
      lastExcludeGaps = params.excludeGaps;
      if (syncCalls === 1) {
        return {
          threadUrl: `https://muse.ai${threadA}`,
          museBubbleCount: 1,
          museSyncCursor: null,
          catchUp: null,
          catchUpStatus: 'pending_approval',
          quota: { weeklyUsedPct: 42, exhausted: false },
          rotatedCookies: { hatch_sess: 'rot-on-blocked-sync' },
          downloadDir: null
        };
      }
      if (syncCalls === 2) {
        return {
          threadUrl: `https://muse.ai${threadA}`,
          museBubbleCount: 1,
          museSyncCursor: null,
          catchUp: null,
          catchUpStatus: 'generating',
          quota: { weeklyUsedPct: 55, exhausted: false },
          rotatedCookies: { hatch_sess: 'rot-on-generating-sync' },
          downloadDir: null
        };
      }
      return {
        threadUrl: `https://muse.ai${threadA}`,
        museBubbleCount: 3,
        museSyncCursor: { bubbleCount: 3, tailItems: [{ id: 'later', fp: '', index: 2 }] },
        catchUp: { text: '补拉遗漏', museBubbleCount: 3, media: [], missing: 0 },
        catchUpStatus: 'ok',
        quota: null,
        rotatedCookies: {},
        downloadDir: null
      };
    },
    async close() {}
  };
  const env = await setup(t, driver);
  await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const impRes = await env.http('/api/admin/muse-chat/accounts', { method: 'POST', body: { mode: 'batch', batchText: 'N02Acct | hatch_sess=init-n02' } });
  const accId = impRes.body.accounts[0].id;
  const created = (await env.http('/api/muse-chat/threads', { method: 'POST', body: {}, actor: 'member' })).body.thread;
  await env.http(`/api/muse-chat/threads/${created.id}/messages`, { method: 'POST', body: { text: '第一轮' }, actor: 'member' });
  await waitTurnIdle(env, created.id, 'member');

  const readAcc = async () => {
    const raw = JSON.parse(await readFile(join(env.root, 'muse', 'accounts.json'), 'utf8'));
    return raw.accounts.find(a => a.id === accId);
  };
  // First sync: pending_approval WITH quota & rotatedCookies -> must persist both without adding messages.
  const blockedSync1 = await env.http(`/api/muse-chat/threads/${created.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(blockedSync1.body.pendingApproval, true);
  assert.equal(blockedSync1.body.added, 0);
  const acc1 = await readAcc();
  assert.equal(acc1.cookies.hatch_sess, 'rot-on-blocked-sync');
  assert.equal(acc1.quota?.weeklyUsedPct, 42);

  // Second sync: generating WITH quota & rotatedCookies -> must persist both without adding messages.
  const blockedSync2 = await env.http(`/api/muse-chat/threads/${created.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(blockedSync2.body.generating, true);
  assert.equal(blockedSync2.body.added, 0);
  const acc2 = await readAcc();
  assert.equal(acc2.cookies.hatch_sess, 'rot-on-generating-sync');
  assert.equal(acc2.quota?.weeklyUsedPct, 55);

  // Third sync (P2-05): receives persisted excludeGaps from failed catch-up turn and clears after success.
  const okSyncRes = await env.http(`/api/muse-chat/threads/${created.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(okSyncRes.body.added, 1);
  assert.deepEqual(lastExcludeGaps, [{ deliveredItems: [{ id: 'cur1', fp: '' }] }]);
  assert.equal(okSyncRes.body.thread.museCatchUpGaps, undefined);
  assert.equal(okSyncRes.body.thread.museSyncCursor, undefined);
});

test('round-3 DOM regressions: scoped media, multi-dialog preview, approval gating, cursor unmount/mutation, partial gap (P1-02/P1-03/P2-03/P2-05)', {
  timeout: 60_000, skip: skipBrowser
}, async t => {
  const { COLLECT_UNSYNCED_JS, ATTACHMENTS_JS, extractMuseReplyMedia, waitForMuseReply } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-r3-dom-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }));

  const makeSvgDataUrl = (w, h, color) =>
    `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${color}"/></svg>`).toString('base64')}`;

  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    // 1. P1-02: Dynamic sidebar attachment after <main> must be ignored by ATTACHMENTS_JS while main attachment is collected.
    const mainImg = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    const sideImg = makeSvgDataUrl(300, 300, '#ff0000');
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble chat-user-bubble">本轮提问</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">
            <div data-testid="hatch-chat-attachment-presentation-image"><img src="${mainImg}"></div>
          </div>
        </main>
        <aside>
          <div data-testid="hatch-chat-attachment-presentation-image"><img src="${sideImg}"></div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg"><img src="${sideImg}"></div>
        </aside>
      \`;
    `);
    const turnAtts = JSON.parse(await page.js(`${ATTACHMENTS_JS}(0)`));
    assert.equal(turnAtts.length, 1);
    assert.equal(turnAtts[0].src, mainImg);

    // 2. P1-02: Two simultaneous new dialogs (200px target vs 400px unrelated).
    const thumbImg = makeSvgDataUrl(64, 64, '#111111');
    const targetImg = makeSvgDataUrl(200, 200, '#00aa44');
    const decoyImg = makeSvgDataUrl(400, 400, '#cc0022');
    // 2a. Unbound multi-dialog -> ambiguous -> MUST NOT deliver decoy 400px image.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div data-testid="hatch-chat-attachment-presentation-image">
            <button id="thumb-ambig"><img src="${thumbImg}" width="64" height="64"></button>
          </div>
        </main>
      \`;
      document.getElementById('thumb-ambig').addEventListener('click', () => {
        const d1 = document.createElement('div');
        d1.setAttribute('role', 'dialog');
        d1.innerHTML = '<img src="${targetImg}" style="width:200px;height:200px">';
        const d2 = document.createElement('div');
        d2.setAttribute('role', 'dialog');
        d2.innerHTML = '<img src="${decoyImg}" style="width:400px;height:400px">';
        document.body.appendChild(d1);
        document.body.appendChild(d2);
      });
    `);
    const dlAmbig = await mkdtemp(join(root, 'dl-ambig-'));
    const ambigRes = await extractMuseReplyMedia(page, [{ tid: 'image', src: thumbImg, w: 64, h: 64 }], dlAmbig, {});
    assert.equal(ambigRes.media.length, 0, 'ambiguous multi-dialog preview must not deliver unrelated 400px image');
    assert.equal(ambigRes.missing, 1);

    // 2b. Bound multi-dialog (aria-controls -> target dialog) -> delivers 200px target image.
    const targetPng = PNG_BYTES.toString('base64');
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div data-testid="hatch-chat-attachment-presentation-image">
            <button id="thumb-bound" aria-controls="dlg-target"><img src="${thumbImg}" width="64" height="64"></button>
          </div>
        </main>
      \`;
      document.getElementById('thumb-bound').addEventListener('click', () => {
        const d1 = document.createElement('div');
        d1.id = 'dlg-target';
        d1.setAttribute('role', 'dialog');
        d1.innerHTML = '<img id="img-target" style="width:200px;height:200px">';
        const d2 = document.createElement('div');
        d2.id = 'dlg-decoy';
        d2.setAttribute('role', 'dialog');
        d2.innerHTML = '<img src="${decoyImg}" style="width:400px;height:400px">';
        document.body.appendChild(d1);
        document.body.appendChild(d2);
        // Generate real 200x200 PNG via canvas so sniffAttachmentMime accepts it.
        const c = document.createElement('canvas');
        c.width = 200; c.height = 200;
        c.getContext('2d').fillStyle = '#00aa44';
        c.getContext('2d').fillRect(0, 0, 200, 200);
        document.getElementById('img-target').src = c.toDataURL('image/png');
      });
    `);
    const dlBound = await mkdtemp(join(root, 'dl-bound-'));
    const boundRes = await extractMuseReplyMedia(page, [{ tid: 'image', src: thumbImg, w: 64, h: 64 }], dlBound, {});
    assert.equal(boundRes.media.length, 1);
    assert.equal(boundRes.media[0].width, 200);

    // 3. P1-03: Text + approval appearing together must NOT emit streaming or timed_out text.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble chat-user-bubble">执行查询</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="p1">待审批阶段文字</div>
          <div role="dialog" aria-modal="true">
            <p>Allow tool web_search to run?</p>
            <button>Allow once</button>
            <button>Deny</button>
          </div>
        </main>
      \`;
    `);
    const patches = [];
    await assert.rejects(
      waitForMuseReply(page, {
        baselineSrcs: new Set(),
        baseUserCount: 0,
        baseAgentCount: 0,
        timeoutMs: 900,
        autoApproveSafeTools: false,
        onProgress: patch => patches.push(patch)
      }),
      err => err.code === 'pending_approval'
    );
    assert.equal(patches.some(p => typeof p.text === 'string' && p.text.includes('待审批阶段文字')), false, 'must not emit pending text in streaming or timed_out');

    // 4. P2-03: Cursor unmatched ([A, B] -> [C, D]), ID gained, same-ID appended text, equal-count media swap.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="a">A</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="b">B</div>
        </main>
      \`;
    `);
    const curAB = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`)).cursor;
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="c">C</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="d">D</div>
        </main>
      \`;
    `);
    const unmatchedCD = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify(curAB)})`));
    assert.equal(unmatchedCD.cursorMatched, false);
    assert.equal(unmatchedCD.cursor, null);

    // 4b. Keyless old message gains ID after history unmount + new message arrives.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">旧消息一</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">旧消息二</div>
        </main>
      \`;
    `);
    const curKeyless = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`)).cursor;
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="srv-2">旧消息二</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="srv-3">获得ID后的新消息</div>
        </main>
      \`;
    `);
    const gainedIdRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify(curKeyless)})`));
    assert.equal(gainedIdRes.cursorMatched, true);
    assert.equal(gainedIdRes.text, '获得ID后的新消息');

    // 4c. Same-ID bubble appends text -> delta delivered once, then empty on next sync.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="m-edit">初始内容</div>
        </main>
      \`;
    `);
    const curBeforeEdit = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`)).cursor;
    await page.js(`
      document.querySelector('[data-message-id="m-edit"]').textContent = '初始内容\\n\\n追加的新段落';
    `);
    const editedRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(1, 0, ${JSON.stringify(curBeforeEdit)})`));
    assert.equal(editedRes.cursorMatched, true);
    assert.equal(editedRes.text, '追加的新段落');
    const afterEditRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(1, 0, ${JSON.stringify(editedRes.cursor)})`));
    assert.equal(afterEditRes.text, '');

    // 4d. Equal-count media swap (img1 unmounted, img2 added elsewhere, total media count stays 1).
    const swapImg1 = makeSvgDataUrl(100, 100, '#112233');
    const swapImg2 = makeSvgDataUrl(100, 100, '#445566');
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ms1">
            <p>第一条</p>
            <div data-testid="hatch-chat-attachment-presentation-image"><img src="${swapImg1}"></div>
          </div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ms2"><p>第二条</p></div>
        </main>
      \`;
    `);
    const curMedia1 = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`)).cursor;
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ms2">
            <p>第二条</p>
            <div data-testid="hatch-chat-attachment-presentation-image"><img src="${swapImg2}"></div>
          </div>
        </main>
      \`;
    `);
    const swapRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 1, ${JSON.stringify(curMedia1)})`));
    assert.equal(swapRes.attachments.length, 1);
    assert.equal(swapRes.attachments[0].src, swapImg2);

    // 5. P2-05: Partial unmount of delivered gap [C, D] -> C unmounted, page has [A, B, D, E] -> returns ONLY B and E.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ga">A</div>
        </main>
      \`;
    `);
    const curA = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(0, 0)`)).cursor;
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ga">A</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="gb">B</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="gd">D</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ge">E</div>
        </main>
      \`;
    `);
    const gapPartialRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(1, 0, ${JSON.stringify(curA)}, [], [], ${JSON.stringify([
      { deliveredItems: [{ id: 'gc', fp: 'C|len:1|m:0' }, { id: 'gd', fp: 'D|len:1|m:0' }] }
    ])})`));
    assert.equal(gapPartialRes.text, 'B\n\nE');
  });
});

test('round-3 engine & service regressions: late pre-turn reply, quota-time approval, scroll overlap, empty cookie snapshot (N-01/P1-03/P2-03/N-02)', {
  timeout: 90_000, skip: skipBrowser
}, async t => {
  const { default: http } = await import('node:http');
  const { createLocalChatFixture } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-r3-eng-'));
  let r3Engine;
  t.after(async () => {
    await r3Engine?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });

  // 6. N-01 (late pre-turn reply on click Send) + P1-03 (approval injected during the simulated quota read) + P2-03 (scroll-up history load).
  const r3Thread = '/thread/cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  let r3Mode = 'late_preturn_send';
  let r3QuotaApprovalInjected = false;
  let r3ShowApproval = false;
  const r3Srv = http.createServer((req, res) => {
    if (req.url === '/__r3_quota_approval') {
      r3QuotaApprovalInjected = true;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (r3Mode === 'late_preturn_send') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble chat-user-bubble">U1</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="a1">首轮回复</div>
        <textarea></textarea>
        <button id="send-btn" aria-label="Send" onclick="
          if (!window.__sent) {
            window.__sent = true;
            const m = document.querySelector('main');
            const late = document.createElement('div');
            late.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
            late.dataset.messageId = 'a-late';
            late.textContent = '发送瞬间迟到的旧回复';
            const u2 = document.createElement('div');
            u2.className = 'hatch-chat-groupable-bubble chat-user-bubble';
            u2.textContent = 'U2';
            const a2 = document.createElement('div');
            a2.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
            a2.dataset.messageId = 'a2';
            a2.textContent = '第二轮正常回复';
            m.insertBefore(late, document.querySelector('textarea'));
            m.insertBefore(u2, document.querySelector('textarea'));
            m.insertBefore(a2, document.querySelector('textarea'));
          }
        ">Send</button>
      </main></body></html>`);
      return;
    }
    if (r3Mode === 'late_preturn_sync') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble chat-user-bubble">U1</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="a1">首轮回复</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="a-late">发送瞬间迟到的旧回复</div>
        <div class="hatch-chat-groupable-bubble chat-user-bubble">U2</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="a2">第二轮正常回复</div>
        <textarea></textarea>
      </main></body></html>`);
      return;
    }
    if (r3Mode === 'approval_during_quota') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="q1">初始回复</div>
        <textarea></textarea>
        <button id="send-btn" aria-label="Send" onclick="
          if (!window.__sent) {
            window.__sent = true;
            const u = document.createElement('div');
            u.className = 'hatch-chat-groupable-bubble chat-user-bubble';
            u.textContent = '提问';
            const a = document.createElement('div');
            a.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
            a.dataset.messageId = 'q2';
            a.textContent = '额度期遇审批的回复';
            const m = document.querySelector('main');
            m.insertBefore(u, document.querySelector('textarea'));
            m.insertBefore(a, document.querySelector('textarea'));
          }
        ">Send</button>
      </main><script>
        Object.defineProperty(window, '__fixtureQuota', {
          configurable: true,
          get() {
            if (!window.__r3Appr && window.__sent) {
              window.__r3Appr = true;
              const d = document.createElement('div');
              d.setAttribute('role', 'dialog');
              d.setAttribute('aria-modal', 'true');
              d.innerHTML = '<p>Allow tool web_search to run?</p><button>Allow once</button><button>Deny</button>';
              document.body.appendChild(d);
              fetch('/__r3_quota_approval').catch(() => {});
            }
            return undefined;
          }
        });
      </script></body></html>`);
      return;
    }
    if (r3Mode === 'approval_cleared_sync') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="q1">初始回复</div>
        <div class="hatch-chat-groupable-bubble chat-user-bubble">提问</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="q2">额度期遇审批的回复</div>
        ${r3ShowApproval ? '<div role="dialog" aria-modal="true"><p>Allow tool web_search to run?</p><button>Allow once</button><button>Deny</button></div>' : ''}
        <textarea></textarea>
      </main></body></html>`);
      return;
    }
    // scroll_load_overlap
    res.end(`<!doctype html><html><body style="margin:0"><main class="hatch-chat-scroll" style="height:120px;overflow:auto">
      <div style="height:240px"></div>
      <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="sc">C</div>
      <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="sd">D</div>
    </main><textarea></textarea><script>
      const sc = document.querySelector('main');
      sc.scrollTop = sc.scrollHeight;
      sc.addEventListener('scroll', () => {
        if (sc.scrollTop === 0 && !window.__loadedOverlap) {
          window.__loadedOverlap = true;
          const b = document.createElement('div');
          b.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
          b.dataset.messageId = 'sb';
          b.textContent = 'B';
          sc.insertBefore(b, sc.querySelector('[data-message-id="sc"]'));
        }
      });
    </script></body></html>`);
  });
  await new Promise(resolve => r3Srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { r3Srv.closeAllConnections?.(); r3Srv.close(resolve); }));
  const r3Origin = `http://127.0.0.1:${r3Srv.address().port}`;
  const r3EngRoot = await mkdtemp(join(root, 'r3-eng-'));
  r3Engine = createLocalChatFixture(r3EngRoot, { museOrigin: r3Origin });

  // 6a. N-01: late pre-turn reply on click Send is NOT skipped by cursor; next sync fetches it once without duplicating A2.
  const initCursor = { bubbleCount: 1, tailItems: [{ id: 'a1', fp: '首轮回复|len:4|m:0', text: '首轮回复', index: 0 }] };
  const lateTurn = await r3Engine.runTurn({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r3Origin}${r3Thread}`,
    expectedBubbleCount: 1,
    expectedCursor: initCursor,
    prompt: '第二轮',
    timeoutMs: 12_000
  });
  assert.equal(lateTurn.text, '第二轮正常回复');
  assert.equal(lateTurn.hasPreTurnUnsynced, true);
  assert.equal(lateTurn.museBubbleCount, 1, 'cursor must stay before the late pre-turn reply');
  assert.equal(lateTurn.deliveredBubbleItems.length, 1);
  assert.equal(lateTurn.deliveredBubbleItems[0].id, 'a2');

  r3Mode = 'late_preturn_sync';
  const lateSync1 = await r3Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r3Origin}${r3Thread}`,
    expectedBubbleCount: lateTurn.museBubbleCount,
    expectedCursor: lateTurn.museSyncCursor,
    excludeGaps: [{ deliveredItems: lateTurn.deliveredBubbleItems }]
  });
  assert.equal(lateSync1.catchUpStatus, 'ok');
  assert.equal(lateSync1.catchUp?.text, '发送瞬间迟到的旧回复');
  const lateSync2 = await r3Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r3Origin}${r3Thread}`,
    expectedBubbleCount: lateSync1.museBubbleCount,
    expectedCursor: lateSync1.museSyncCursor
  });
  assert.equal(lateSync2.catchUpStatus, 'ok');
  assert.equal(lateSync2.catchUp, null);

  // 6b. P1-03: approval injected during the simulated quota read MUST block runTurn delivery; once cleared, sync delivers once.
  r3Mode = 'approval_during_quota';
  const q1Cursor = { bubbleCount: 1, tailItems: [{ id: 'q1', fp: '初始回复|len:4|m:0', text: '初始回复', index: 0 }] };
  await assert.rejects(
    r3Engine.runTurn({
      account: { cookies: { hatch_sess: 'test' } },
      threadUrl: `${r3Origin}${r3Thread}`,
      expectedBubbleCount: 1,
      expectedCursor: q1Cursor,
      prompt: '触发审批',
      timeoutMs: 12_000
    }),
    err => err.code === 'pending_approval'
  );
  assert.equal(r3QuotaApprovalInjected, true, 'Quota read approval injection MUST have fired');
  r3Mode = 'approval_cleared_sync';
  r3ShowApproval = false;
  const afterApprSync = await r3Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r3Origin}${r3Thread}`,
    expectedBubbleCount: 1,
    expectedCursor: q1Cursor
  });
  assert.equal(afterApprSync.catchUpStatus, 'ok');
  assert.equal(afterApprSync.catchUp?.text, '额度期遇审批的回复');

  // 6c. P2-03: syncThread scrolls up to load overlapping history when cursor anchor was unmounted.
  r3Mode = 'scroll_load_overlap';
  const curScroll = { bubbleCount: 2, tailItems: [{ id: 'sa', fp: 'A|len:1|m:0', text: 'A', index: 0 }, { id: 'sb', fp: 'B|len:1|m:0', text: 'B', index: 1 }] };
  const scrollSync = await r3Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r3Origin}${r3Thread}`,
    expectedBubbleCount: 2,
    expectedCursor: curScroll
  });
  assert.equal(scrollSync.catchUpStatus, 'ok');
  assert.equal(scrollSync.catchUp?.text, 'C\n\nD');
  await r3Engine.close?.();

  // 7. N-02: complete empty cookie snapshot WITHOUT quota reading clears stale cookies, while partial/failed preserve them.
  let n02Step = 0;
  const n02Driver = {
    async runTurn() {
      return {
        threadUrl: `https://muse.ai${r3Thread}`,
        text: '初始',
        museBubbleCount: 1,
        museSyncCursor: { bubbleCount: 1, tailItems: [{ id: 'n1', fp: '初始|len:2|m:0', index: 0 }] },
        deliveredBubbleItems: [{ id: 'n1', fp: '初始|len:2|m:0' }],
        catchUp: null,
        catchUpFailed: false,
        catchUpStatus: 'ok',
        missing: 0,
        missingVideo: 0,
        media: [],
        quota: null,
        rotatedCookies: { hatch_sess: 'alive-cookie' },
        downloadDir: null
      };
    },
    async syncThread() {
      n02Step++;
      if (n02Step === 1) {
        return {
          threadUrl: `https://muse.ai${r3Thread}`,
          museBubbleCount: 1,
          museSyncCursor: null,
          catchUp: null,
          catchUpStatus: 'pending_approval',
          quota: null,
          rotatedCookies: {},
          rotatedEntries: [],
          rotatedCookiesSnapshotKind: 'partial',
          downloadDir: null
        };
      }
      if (n02Step === 2) {
        return {
          threadUrl: `https://muse.ai${r3Thread}`,
          museBubbleCount: 1,
          museSyncCursor: null,
          catchUp: null,
          catchUpStatus: 'pending_approval',
          quota: null,
          rotatedCookies: {},
          rotatedEntries: [],
          rotatedCookiesSnapshotKind: 'failed',
          downloadDir: null
        };
      }
      return {
        threadUrl: `https://muse.ai${r3Thread}`,
        museBubbleCount: 1,
        museSyncCursor: null,
        catchUp: null,
        catchUpStatus: 'pending_approval',
        quota: null,
        rotatedCookies: {},
        rotatedEntries: [],
        rotatedCookiesSnapshotKind: 'complete',
        downloadDir: null
      };
    },
    async close() {}
  };
  const n02Env = await setup(t, n02Driver);
  await n02Env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
  const n02Imp = await n02Env.http('/api/admin/muse-chat/accounts', { method: 'POST', body: { mode: 'batch', batchText: 'EmptySnap | hatch_sess=alive-cookie' } });
  const n02AccId = n02Imp.body.accounts[0].id;
  const n02Thread = (await n02Env.http('/api/muse-chat/threads', { method: 'POST', body: {}, actor: 'member' })).body.thread;
  await n02Env.http(`/api/muse-chat/threads/${n02Thread.id}/messages`, { method: 'POST', body: { text: '开始' }, actor: 'member' });
  await waitTurnIdle(n02Env, n02Thread.id, 'member');
  const readN02Acc = async () => JSON.parse(await readFile(join(n02Env.root, 'muse', 'accounts.json'), 'utf8')).accounts.find(a => a.id === n02AccId);

  // partial empty snapshot -> preserves cookie
  await n02Env.http(`/api/muse-chat/threads/${n02Thread.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(Object.keys((await readN02Acc()).cookies || {}).length, 1);
  // failed empty snapshot -> preserves cookie
  await n02Env.http(`/api/muse-chat/threads/${n02Thread.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(Object.keys((await readN02Acc()).cookies || {}).length, 1);
  // complete empty snapshot WITHOUT quota -> clears stale cookie to 0!
  await n02Env.http(`/api/muse-chat/threads/${n02Thread.id}/sync`, { method: 'POST', actor: 'member' });
  assert.equal(Object.keys((await readN02Acc()).cookies || {}).length, 0);
  assert.equal(((await readN02Acc()).cookie_entries || []).length, 0);
});

test('round-4 regressions: bound viewer waiting & multi-image disambiguation, earlier-bubble mutation, text+deduped-media, guard fail-closed, empty/conflict cursor & gap delta (P1-02/N-01/N-06/P1-03/P2-03/P2-05)', {
  timeout: 120_000, skip: skipBrowser
}, async t => {
  const { default: http } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const { COLLECT_UNSYNCED_JS, extractMuseReplyMedia, createLocalChatFixture } = await import('./lib/local-chat-fixture.mjs');
  const domRoot = await mkdtemp(join(parent, 'muse-r4-dom-'));
  t.after(() => rm(domRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }));

  const makeSvgDataUrl = (w, h, color) =>
    `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${color}"/></svg>`).toString('base64')}`;

  await withBrowser(domRoot, 'http://127.0.0.1', 'luma_session=test', async page => {
    const thumbImg = makeSvgDataUrl(64, 64, '#111111');
    const decoyImg = makeSvgDataUrl(400, 400, '#cc0022');

    // 1a. P1-02: aria-controls points to unmounted dlg-target, only unrelated dlg-other (400px) appears -> MUST NOT deliver 400px!
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div data-testid="hatch-chat-attachment-presentation-image">
            <button id="thumb-unmounted" aria-controls="dlg-target-never"><img src="${thumbImg}" width="64" height="64"></button>
          </div>
        </main>
      \`;
      document.getElementById('thumb-unmounted').addEventListener('click', () => {
        const other = document.createElement('div');
        other.id = 'dlg-other';
        other.setAttribute('role', 'dialog');
        other.innerHTML = '<img id="other-img" style="width:400px;height:400px">';
        document.body.appendChild(other);
        const c = document.createElement('canvas');
        c.width = 400; c.height = 400;
        c.getContext('2d').fillStyle = '#cc0022';
        c.getContext('2d').fillRect(0, 0, 400, 400);
        document.getElementById('other-img').src = c.toDataURL('image/png');
      });
    `);
    const dlUnmounted = await mkdtemp(join(domRoot, 'dl-unmounted-'));
    const unmountedRes = await extractMuseReplyMedia(page, [{ tid: 'image', src: thumbImg, w: 64, h: 64 }], dlUnmounted, {});
    assert.equal(unmountedRes.media.length, 0, 'unrelated dialog must NOT be delivered while bound dialog is unmounted');
    assert.equal(unmountedRes.missing, 1);

    // 1b. P1-02: unrelated dialog appears first, bound dlg-target mounts after 700ms delay -> waits and delivers 200px target!
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div data-testid="hatch-chat-attachment-presentation-image">
            <button id="thumb-delayed" aria-controls="dlg-target-delayed"><img src="${thumbImg}" width="64" height="64"></button>
          </div>
        </main>
      \`;
      document.getElementById('thumb-delayed').addEventListener('click', () => {
        const other = document.createElement('div');
        other.id = 'dlg-other-early';
        other.setAttribute('role', 'dialog');
        other.innerHTML = '<img src="${decoyImg}" style="width:400px;height:400px">';
        document.body.appendChild(other);
        setTimeout(() => {
          const target = document.createElement('div');
          target.id = 'dlg-target-delayed';
          target.setAttribute('role', 'dialog');
          target.innerHTML = '<img id="delayed-img" style="width:200px;height:200px">';
          document.body.appendChild(target);
          const c = document.createElement('canvas');
          c.width = 200; c.height = 200;
          c.getContext('2d').fillStyle = '#00aa44';
          c.getContext('2d').fillRect(0, 0, 200, 200);
          document.getElementById('delayed-img').src = c.toDataURL('image/png');
        }, 700);
      });
    `);
    const dlDelayed = await mkdtemp(join(domRoot, 'dl-delayed-'));
    const delayedRes = await extractMuseReplyMedia(page, [{ tid: 'image', src: thumbImg, w: 64, h: 64 }], dlDelayed, {});
    assert.equal(delayedRes.media.length, 1);
    assert.equal(delayedRes.media[0].width, 200);

    // 1c. P1-02: Target dialog contains TWO images (200px target + 400px unrelated) with NO distinguishing identity -> MUST NOT deliver 400px!
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div data-testid="hatch-chat-attachment-presentation-image">
            <button id="thumb-multi-in-dlg" aria-controls="dlg-multi-ambig"><img src="${thumbImg}" width="64" height="64"></button>
          </div>
        </main>
      \`;
      document.getElementById('thumb-multi-in-dlg').addEventListener('click', () => {
        const target = document.createElement('div');
        target.id = 'dlg-multi-ambig';
        target.setAttribute('role', 'dialog');
        target.innerHTML = '<img id="m200" style="width:200px;height:200px"><img id="m400" style="width:400px;height:400px">';
        document.body.appendChild(target);
        const c1 = document.createElement('canvas'); c1.width = 200; c1.height = 200;
        c1.getContext('2d').fillStyle = '#00aa44'; c1.getContext('2d').fillRect(0, 0, 200, 200);
        const c2 = document.createElement('canvas'); c2.width = 400; c2.height = 400;
        c2.getContext('2d').fillStyle = '#cc0022'; c2.getContext('2d').fillRect(0, 0, 400, 400);
        document.getElementById('m200').src = c1.toDataURL('image/png');
        document.getElementById('m400').src = c2.toDataURL('image/png');
      });
    `);
    const dlMultiAmbig = await mkdtemp(join(domRoot, 'dl-multi-ambig-'));
    const multiAmbigRes = await extractMuseReplyMedia(page, [{ tid: 'image', src: thumbImg, w: 64, h: 64 }], dlMultiAmbig, {});
    assert.equal(multiAmbigRes.media.length, 0, 'multiple unmarked images inside target dialog must not pick largest 400px');
    assert.equal(multiAmbigRes.missing, 1);

    // 1d. P1-02: Target dialog contains TWO images where 200px target has aria-current="true" -> delivers 200px!
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div data-testid="hatch-chat-attachment-presentation-image">
            <button id="thumb-multi-sel" aria-controls="dlg-multi-sel"><img src="${thumbImg}" width="64" height="64"></button>
          </div>
        </main>
      \`;
      document.getElementById('thumb-multi-sel').addEventListener('click', () => {
        const target = document.createElement('div');
        target.id = 'dlg-multi-sel';
        target.setAttribute('role', 'dialog');
        target.innerHTML = '<div aria-current="true"><img id="ms200" style="width:200px;height:200px"></div><div><img id="ms400" style="width:400px;height:400px"></div>';
        document.body.appendChild(target);
        const c1 = document.createElement('canvas'); c1.width = 200; c1.height = 200;
        c1.getContext('2d').fillStyle = '#00aa44'; c1.getContext('2d').fillRect(0, 0, 200, 200);
        const c2 = document.createElement('canvas'); c2.width = 400; c2.height = 400;
        c2.getContext('2d').fillStyle = '#cc0022'; c2.getContext('2d').fillRect(0, 0, 400, 400);
        document.getElementById('ms200').src = c1.toDataURL('image/png');
        document.getElementById('ms400').src = c2.toDataURL('image/png');
      });
    `);
    const dlMultiSel = await mkdtemp(join(domRoot, 'dl-multi-sel-'));
    const multiSelRes = await extractMuseReplyMedia(page, [{ tid: 'image', src: thumbImg, w: 64, h: 64 }], dlMultiSel, {});
    assert.equal(multiSelRes.media.length, 1);
    assert.equal(multiSelRes.media[0].width, 200);

    // 2. P2-03: Empty history page with non-empty cursor -> cursorMatched: false, cursor: null.
    await page.js(`document.body.innerHTML = '<main><textarea></textarea></main>';`);
    const emptyHist = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify({
      bubbleCount: 2,
      tailItems: [{ id: 'x1', fp: 'A|len:1|m:0', text: 'A', index: 0 }]
    })})`));
    assert.equal(emptyHist.cursorMatched, false);
    assert.equal(emptyHist.cursor, null);

    // 3. P2-03: Different stable IDs with identical text ('ok') must NOT match as anchor.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="new-c">C</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="new-ok">ok</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="new-d">D</div>
        </main>
      \`;
    `);
    const conflictIdCursor = {
      bubbleCount: 2,
      tailItems: [
        { id: 'old-a', fp: 'A|len:1|m:0', text: 'A', index: 0 },
        { id: 'old-ok', fp: 'ok|len:2|m:0', text: 'ok', index: 1 }
      ]
    };
    const conflictIdRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify(conflictIdCursor)})`));
    assert.equal(conflictIdRes.cursorMatched, false, 'different stable IDs with same text must not falsely anchor');
    assert.equal(conflictIdRes.cursor, null);

    // 4. P2-03: Middle insertion [A, C] -> [A, B, C, D] delivers both B and D.
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ma">A</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="mb">B</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="mc">C</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="md">D</div>
        </main>
      \`;
    `);
    const curAC = {
      bubbleCount: 2,
      tailItems: [
        { id: 'ma', fp: 'A|len:1|m:0', text: 'A', index: 0 },
        { id: 'mc', fp: 'C|len:1|m:0', text: 'C', index: 1 }
      ]
    };
    const midInsertRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(2, 0, ${JSON.stringify(curAC)})`));
    assert.equal(midInsertRes.cursorMatched, true);
    assert.equal(midInsertRes.text, 'B\n\nD');

    // 5a. P2-05: Delivered gap has old-ok('ok'), visible has [A, new-ok('ok'), D] -> MUST return 'ok\n\nD' (not exclude new-ok!).
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="p5a">A</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="new-ok">ok</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="p5d">D</div>
        </main>
      \`;
    `);
    const curP5A = { bubbleCount: 1, tailItems: [{ id: 'p5a', fp: 'A|len:1|m:0', text: 'A', index: 0 }] };
    const p5DiffIdRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(1, 0, ${JSON.stringify(curP5A)}, [], [], ${JSON.stringify([
      { deliveredItems: [{ id: 'old-ok', fp: 'ok|len:2|m:0', text: 'ok' }] }
    ])})`));
    assert.equal(p5DiffIdRes.text, 'ok\n\nD');

    // 5b. P2-05: Delivered gap has C('ok'), visible has [A, C('ok extended'), D] -> MUST return ONLY delta 'extended\n\nD'!
    await page.js(`
      document.body.innerHTML = \`
        <main>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="p5a">A</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="p5c">ok extended</div>
          <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="p5d">D</div>
        </main>
      \`;
    `);
    const p5DeltaRes = JSON.parse(await page.js(`${COLLECT_UNSYNCED_JS}(1, 0, ${JSON.stringify(curP5A)}, [], [], ${JSON.stringify([
      { deliveredItems: [{ id: 'p5c', fp: 'ok|len:2|m:0', text: 'ok' }] }
    ])})`));
    assert.equal(p5DeltaRes.text, 'extended\n\nD');
  });

  // 6. Real engine tests for N-01 (earlier bubble mutation during send), N-06 (appended text + already-delivered image), and P1-03 (guard check failure).
  const r4Thread = '/thread/dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const knownPngDataUrl = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
  const knownPngSha = createHash('sha256').update(PNG_BYTES).digest('hex');
  let r4Mode = 'n01_earlier_edit_send';
  const r4Srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (r4Mode === 'n01_earlier_edit_send') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble chat-user-bubble">U1</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ea">start</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="eb">second</div>
        <textarea></textarea>
        <button id="send-btn" aria-label="Send" onclick="
          if (!window.__sent) {
            window.__sent = true;
            document.querySelector('[data-message-id=ea]').textContent = 'start plus';
            const m = document.querySelector('main');
            const t = document.querySelector('textarea');
            const u2 = document.createElement('div');
            u2.className = 'hatch-chat-groupable-bubble chat-user-bubble';
            u2.textContent = 'U2';
            const ec = document.createElement('div');
            ec.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
            ec.dataset.messageId = 'ec';
            ec.textContent = 'reply C';
            m.insertBefore(u2, t);
            m.insertBefore(ec, t);
          }
        ">Send</button>
      </main></body></html>`);
      return;
    }
    if (r4Mode === 'n01_earlier_edit_sync') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble chat-user-bubble">U1</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ea">start plus</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="eb">second</div>
        <div class="hatch-chat-groupable-bubble chat-user-bubble">U2</div>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="ec">reply C</div>
        <textarea></textarea>
      </main></body></html>`);
      return;
    }
    if (r4Mode === 'n06_text_and_known_img') {
      res.end(`<!doctype html><html><body><main>
        <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="n6">
          <p>start plus</p>
          <div data-testid="hatch-chat-attachment-presentation-image"><img src="${knownPngDataUrl}"></div>
        </div>
        <textarea></textarea>
      </main></body></html>`);
      return;
    }
    // p103_guard_eval_fail: inject approval + sabotage JSON.stringify during the quota read so final readLiveGuardState fails.
    res.end(`<!doctype html><html><body><main>
      <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="g1">首轮</div>
      <textarea></textarea>
      <button id="send-btn" aria-label="Send" onclick="
        if (!window.__sent) {
          window.__sent = true;
          const m = document.querySelector('main');
          const t = document.querySelector('textarea');
          const u = document.createElement('div');
          u.className = 'hatch-chat-groupable-bubble chat-user-bubble';
          u.textContent = 'U';
          const a = document.createElement('div');
          a.className = 'hatch-chat-groupable-bubble hatch-agent-bubble-bg';
          a.dataset.messageId = 'g2';
          a.textContent = '最终审批读取异常正文';
          m.insertBefore(u, t);
          m.insertBefore(a, t);
        }
      ">Send</button>
    </main><script>
      Object.defineProperty(window, '__fixtureQuota', {
        configurable: true,
        get() {
          if (!window.__sabotaged && window.__sent) {
            window.__sabotaged = true;
            const d = document.createElement('div');
            d.setAttribute('role', 'dialog');
            d.setAttribute('aria-modal', 'true');
            d.innerHTML = '<p>Allow tool web_search to run?</p><button>Allow once</button><button>Deny</button>';
            document.body.appendChild(d);
            JSON.stringify = () => { throw new Error('simulated_guard_dom_failure'); };
          }
          return undefined;
        }
      });
    </script></body></html>`);
  });
  await new Promise(resolve => r4Srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { r4Srv.closeAllConnections?.(); r4Srv.close(resolve); }));
  const r4Origin = `http://127.0.0.1:${r4Srv.address().port}`;
  const r4EngRoot = await mkdtemp(join(parent, 'muse-r4-eng-'));
  const r4Engine = createLocalChatFixture(r4EngRoot, { museOrigin: r4Origin });
  t.after(async () => {
    await r4Engine.close?.();
    await rm(r4EngRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });

  // 6a. N-01: Earlier bubble A mutates from 'start' -> 'start plus' during Send while B is unchanged.
  const curAB = {
    bubbleCount: 2,
    tailItems: [
      { id: 'ea', fp: 'start|len:5|m:0', text: 'start', index: 0 },
      { id: 'eb', fp: 'second|len:6|m:0', text: 'second', index: 1 }
    ]
  };
  const editTurn = await r4Engine.runTurn({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r4Origin}${r4Thread}`,
    expectedBubbleCount: 2,
    expectedCursor: curAB,
    prompt: '继续',
    timeoutMs: 12_000
  });
  assert.equal(editTurn.text, 'reply C');
  assert.equal(editTurn.hasPreTurnUnsynced, true, 'must detect mutation of earlier bubble A during Send');
  assert.equal(editTurn.museBubbleCount, 2);

  r4Mode = 'n01_earlier_edit_sync';
  const editSync1 = await r4Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r4Origin}${r4Thread}`,
    expectedBubbleCount: editTurn.museBubbleCount,
    expectedCursor: editTurn.museSyncCursor,
    excludeGaps: [{ deliveredItems: editTurn.deliveredBubbleItems }]
  });
  assert.equal(editSync1.catchUpStatus, 'ok');
  assert.equal(editSync1.catchUp?.text, 'plus');
  const editSync2 = await r4Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r4Origin}${r4Thread}`,
    expectedBubbleCount: editSync1.museBubbleCount,
    expectedCursor: editSync1.museSyncCursor
  });
  assert.equal(editSync2.catchUpStatus, 'ok');
  assert.equal(editSync2.catchUp, null);

  // 6b. N-06: Same-ID bubble with an already-delivered image appends text -> text 'plus' MUST be delivered while old image is deduplicated!
  r4Mode = 'n06_text_and_known_img';
  const n06Cursor = {
    bubbleCount: 1,
    tailItems: [{ id: 'n6', fp: 'start|len:5|m:2', text: 'start', index: 0 }],
    mediaIdentities: []
  };
  const n06Sync1 = await r4Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r4Origin}${r4Thread}`,
    expectedBubbleCount: 1,
    expectedCursor: n06Cursor,
    expectedMediaCount: 1,
    expectedTotalMediaCount: 1,
    knownMediaHashes: [knownPngSha]
  });
  assert.equal(n06Sync1.catchUpStatus, 'ok');
  assert.equal(n06Sync1.catchUp?.text, 'plus', 'appended text must NOT be dropped when existing image is deduplicated');
  assert.equal(n06Sync1.catchUp?.media?.length, 0);
  const n06Sync2 = await r4Engine.syncThread({
    account: { cookies: { hatch_sess: 'test' } },
    threadUrl: `${r4Origin}${r4Thread}`,
    expectedBubbleCount: n06Sync1.museBubbleCount,
    expectedCursor: n06Sync1.museSyncCursor,
    expectedMediaCount: 1,
    expectedTotalMediaCount: 1,
    knownMediaHashes: [knownPngSha]
  });
  assert.equal(n06Sync2.catchUpStatus, 'ok');
  assert.equal(n06Sync2.catchUp, null);

  // 6c. P1-03: Final guard read failure after the quota read MUST fail closed (guard_check_failed, promptSent: true) instead of delivering!
  r4Mode = 'p103_guard_eval_fail';
  await assert.rejects(
    r4Engine.runTurn({
      account: { cookies: { hatch_sess: 'test' } },
      threadUrl: `${r4Origin}${r4Thread}`,
      expectedBubbleCount: 1,
      expectedCursor: { bubbleCount: 1, tailItems: [{ id: 'g1', fp: '首轮|len:2|m:0', text: '首轮', index: 0 }] },
      prompt: '触发异常',
      timeoutMs: 12_000
    }),
    err => err.code === 'guard_check_failed' && err.promptSent === true
  );
});

test('round-5 viewer waits for the selected attachment even when only a decoy is ready', {
  timeout: 35_000, skip: skipBrowser
}, async t => {
  const root = await mkdtemp(join(parent, 'muse-image-identity-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    for (const wait of [0, 2800, -1]) {
      const thumb = await page.js(`(() => {
        const png = w => {
          const c = document.createElement('canvas');
          c.width = c.height = w;
          return c.toDataURL();
        };
        document.body.innerHTML = '<main><div data-testid="hatch-chat-attachment-presentation-image"><button aria-controls="viewer" data-attachment-id="one"><img></button></div></main>';
        document.querySelector('img').src = png(64);
        document.querySelector('button').onclick = () => {
          const dialog = document.createElement('div');
          dialog.id = 'viewer';
          dialog.setAttribute('role', 'dialog');
          dialog.innerHTML = '<div aria-current="true" data-attachment-id="one"><img></div><div aria-current="false" data-attachment-id="two"><img></div>';
          document.body.append(dialog);
          dialog.lastElementChild.firstChild.src = png(400);
          if (${wait} >= 0) setTimeout(() => dialog.querySelector('img').src = png(200), ${wait});
        };
        return png(64);
      })()`);
      const dir = await mkdtemp(join(root, 'media-'));
      const result = await extractMuseReplyMedia(page, [{ tid: 'image', src: thumb, w: 64, h: 64 }], dir);
      assert.deepEqual(result.media.map(item => item.width), wait < 0 ? [] : [200]);
      assert.equal(result.missing, wait < 0 ? 1 : 0);
    }
  });
});

test('round-5 serialized text, hidden anchors and outstanding deliveries survive repeated syncs', {
  timeout: 30_000, skip: skipBrowser
}, async t => {
  const { COLLECT_UNSYNCED_JS } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-window-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    const show = async (...entries) => {
      const html = entries.map(entry => {
        const [id, text] = typeof entry === 'string' ? [entry, entry] : entry;
        return `<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="${id}">${text}</div>`;
      }).join('');
      await page.js(`document.body.innerHTML = ${JSON.stringify('<main>' + html + '</main>')}; true`);
    };
    const read = async (cursor = null, gaps = []) => JSON.parse(await page.js(
      `${COLLECT_UNSYNCED_JS}(${cursor?.bubbleCount || 0}, 0, ${JSON.stringify(cursor)}, [], [], ${JSON.stringify(gaps)})`
    ));
    const long = '甲'.repeat(16001);
    await show(['a', '<a href="https://example.org/a">link</a>'], ['b', long]);
    const prior = await read();
    assert.equal(prior.cursor.tailItems[1].text.length, 16000);
    await show(['a', '<a href="https://example.org/b">link</a>'], ['b', long + ' plus']);
    const changed = await read(prior.cursor);
    assert.match(changed.text, /example\.org\/b/);
    assert.ok(changed.text.endsWith('plus') && !changed.text.includes('甲'));
    assert.equal((await read(changed.cursor)).text, '');
    await show(['', '<a href="https://example.org/a">same</a>']);
    const noId = await read();
    await show(['', '<a href="https://example.org/b">same</a>']);
    const updatedLink = await read(noId.cursor);
    assert.match(updatedLink.text, /example\.org\/b/);
    assert.equal((await read(updatedLink.cursor)).text, '');
    await show('A', 'C');
    const ac = (await read()).cursor;
    await show('B', 'C', 'D');
    const uncertain = await read(ac);
    assert.equal(uncertain.cursorMatched, false);
    assert.equal(uncertain.cursor, null);
    await show('C', 'D');
    const rightOnly = await read(ac);
    assert.equal(rightOnly.text, 'D');
    assert.equal((await read(rightOnly.cursor)).text, '');
    await show('A', 'B', 'C', 'D');
    const remounted = await read(rightOnly.cursor);
    assert.equal(remounted.text, 'B');
    assert.equal((await read(remounted.cursor)).text, '');
    const complete = await read(ac);
    assert.equal(complete.text, 'B\n\nD');
    assert.equal((await read(complete.cursor)).text, '');
    const deliveredItems = complete.cursor.tailItems.slice(2);
    await show('A');
    const a = (await read()).cursor;
    const gaps = [{ deliveredItems }];
    assert.deepEqual((await read(a, gaps)).remainingGaps, gaps);
    await show('A', 'B', 'D');
    const partial = await read(a, gaps);
    assert.equal(partial.text, 'B');
    assert.deepEqual(partial.remainingGaps, [{ deliveredItems: deliveredItems.slice(0, 1) }]);
    await show('A', 'B', ['C', 'C extended'], 'D', 'E');
    const restored = await read(partial.cursor, partial.remainingGaps);
    assert.equal(restored.text, 'extended\n\nE');
    assert.deepEqual(restored.remainingGaps, []);

    // Exercise the actual thread writer with a temporarily invisible delivery on send and on sync.
    const seen = [];
    const collect = async ({ expectedCursor, excludeGaps }) => {
      seen.push(excludeGaps.flatMap(g => g.deliveredItems.map(i => i.id)));
      const snap = await read(expectedCursor, excludeGaps);
      return {
        museSyncCursor: snap.cursor, museBubbleCount: snap.totalBubbles,
        remainingGaps: snap.remainingGaps, catchUpStatus: 'ok',
        catchUp: snap.text ? { text: snap.text, media: [] } : null
      };
    };
    const env = await setup(t, {
      async runTurn(input) {
        const text = input.prompt;
        const threadUrl = 'https://muse.ai/thread/11111111-2222-3333-8444-555555555555';
        const reply = { text, threadUrl, media: [], museSyncCursor: a, museBubbleCount: 1 };
        if (text === 'A') return reply;
        if (text === 'C') return { ...reply, hasPreTurnUnsynced: true, deliveredBubbleItems: [deliveredItems[0]] };
        return { ...reply, ...await collect(input) };
      },
      syncThread: collect
    });
    await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });
    await env.http('/api/admin/muse-chat/accounts', {
      method: 'POST', body: { mode: 'batch', batchText: 'acct-window | hatch_sess=test' }
    });
    const post = (path, body = {}) => env.http('/api/muse-chat/threads' + path, { method: 'POST', actor: 'member', body });
    const id = (await post('')).body.thread.id;
    const send = async text => {
      await post('/' + id + '/messages', { text });
      return (await waitTurnIdle(env, id, 'member')).thread;
    };
    await send('A');
    await send('C');
    await show('A', 'B');
    const sync = async () => (await post('/' + id + '/sync')).body;
    assert.equal((await sync()).added, 1);
    assert.equal((await sync()).added, 0);
    assert.equal((await send('reply')).museCatchUpGaps, undefined);
    await show('A', 'B', 'C', 'D');
    assert.equal((await sync()).added, 1);
    assert.equal((await sync()).added, 0);
    assert.deepEqual(seen, [['C'], ['C'], ['C'], ['C'], []]);
    const saved = await env.http('/api/muse-chat/threads/' + id, { actor: 'member' });
    assert.deepEqual(saved.body.thread.messages.filter(m => m.role === 'assistant').map(m => m.text),
      ['A', 'C', 'B', 'reply', 'D']);
  });
});

test('round-5 engine rejects incomplete approval checks and recovers same-count media replacements once', {
  timeout: 135_000, skip: skipBrowser
}, async t => {
  const { default: http } = await import('node:http');
  const { createLocalChatFixture } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-r5-engine-'));
  let mode = 'initial';
  let sends = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/sent') {
      sends++;
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body><main>
      <div class="hatch-chat-groupable-bubble chat-user-bubble">U1</div>
      <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="A">A<div data-testid="hatch-chat-attachment-presentation-image" id="photos"></div></div>
      <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="B">B</div>
      <textarea></textarea><button aria-label="Send" id="send">Send</button>
    </main><script>
      const mode = ${JSON.stringify(mode)};
      const png = width => {
        const c = document.createElement('canvas');
        c.width = c.height = width;
        return c.toDataURL();
      };
      const photos = document.querySelector('#photos');
      const first = new Image();
      first.src = png(mode === 'after' ? 128 : 64);
      photos.append(first);
      const appendReply = () => {
        first.src = png(128);
        document.querySelector('textarea').insertAdjacentHTML('beforebegin',
          '<div class="hatch-chat-groupable-bubble chat-user-bubble">U2</div>' +
          '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg" data-message-id="C">C</div>');
      };
      if (mode === 'after') appendReply();
      if (mode === 'pair') photos.insertAdjacentHTML('beforeend', '<img src="' + png(128) + '"><img src="' + png(64) + '">');
      document.querySelector('#send').onclick = () => {
        fetch('/sent');
        appendReply();
        if (mode === 'send-pair') {
          document.querySelector('[data-message-id=C]').insertAdjacentHTML('beforeend',
            '<div><img src="' + png(180) + '"><img src="' + png(200) + '"></div>');
        }
      };
      let failures = mode === 'before-send' ? 3 : 0;
      const stringify = JSON.stringify;
      JSON.stringify = function(obj, ...args) {
        if (obj && Object.hasOwn(obj, 'generating') && !Object.hasOwn(obj, 'totalBubbles')) {
          if (failures > 0) {
            failures--;
            throw new Error('test guard read failed');
          }
          if (mode === 'incomplete' && obj.pendingApproval?.detected) return stringify({ generating: false });
        }
        return stringify(obj, ...args);
      };
      if (mode === 'incomplete') Object.defineProperty(window, '__fixtureQuota', {
        get() {
          if (!document.querySelector('[role=dialog]')) document.body.insertAdjacentHTML('beforeend',
            '<div role="dialog"><p>Allow tool web_search to run?</p><button>Allow once</button><button>Deny</button></div>');
        }
      });
      if (mode === 'during-image' || mode === 'missing') {
        const button = document.createElement('button');
        photos.append(button);
        button.append(first);
        button.setAttribute('aria-controls', 'intended');
        button.onclick = () => {
          if (mode === 'during-image') failures = 3;
          document.body.insertAdjacentHTML('beforeend', '<div role="dialog" id="other">other</div>');
        };
      }
    </script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const museOrigin = 'http://127.0.0.1:' + server.address().port;
  const engine = createLocalChatFixture(root, { museOrigin });
  t.after(async () => {
    await engine.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });
  const input = { account: { cookies: { hatch_sess: 'test' } }, threadUrl: museOrigin + '/thread/' + randomUUID() };
  const sync = (options = {}) => engine.syncThread({ ...input, ...options });
  const guardFailure = err => err.code === 'guard_check_failed' && err.promptSent === false;
  for (mode of ['incomplete', 'during-image']) await assert.rejects(sync(), guardFailure);
  mode = 'before-send';
  await assert.rejects(engine.runTurn({ ...input, prompt: '暂停', expectedBubbleCount: 1, timeoutMs: 12000 }), guardFailure);
  assert.equal(sends, 0);
  mode = 'missing';
  const missing = await sync();
  assert.equal(missing.catchUp.missing, 1);
  assert.deepEqual(missing.museSyncCursor.mediaIdentities, []);
  mode = 'initial';
  const initial = await sync({ expectedBubbleCount: 2, expectedCursor: missing.museSyncCursor, expectedTotalMediaCount: 1 });
  assert.deepEqual(initial.catchUp.media.map(m => m.width), [64]);
  assert.equal(initial.catchUp.text, '');
  const options = {
    expectedCursor: initial.museSyncCursor, expectedBubbleCount: 2, expectedTotalMediaCount: 1,
    knownMediaHashes: initial.catchUp.media.map(m => m.sha256)
  };
  mode = 'send-pair';
  const turn = await engine.runTurn({ ...input, ...options, prompt: '继续', timeoutMs: 15000 });
  assert.equal(sends, 1);
  assert.equal(turn.text, 'C');
  assert.equal(turn.hasPreTurnUnsynced, true);
  assert.deepEqual(turn.media.map(m => m.width), [180, 200]);
  mode = 'after';
  const restored = await sync({ ...options, expectedCursor: turn.museSyncCursor, excludeGaps: [{ deliveredItems: turn.deliveredBubbleItems }] });
  assert.equal(restored.catchUp.text, '');
  assert.deepEqual(restored.catchUp.media.map(m => m.width), [128]);
  assert.deepEqual(restored.remainingGaps, []);
  const once = await sync({ expectedCursor: restored.museSyncCursor, expectedBubbleCount: 3,
    expectedTotalMediaCount: 2, knownMediaHashes: [...options.knownMediaHashes, restored.catchUp.media[0].sha256] });
  assert.equal(once.catchUp, null);
  mode = 'pair';
  const pair = await sync();
  assert.deepEqual(pair.catchUp.media.map(m => m.width), [64, 128]);
  assert.equal(pair.catchUp.missing, 0);
  assert.equal(pair.museSyncCursor.mediaIdentities.length, 2);
  assert.equal((await sync({ expectedCursor: pair.museSyncCursor, expectedBubbleCount: 2,
    expectedTotalMediaCount: 2, knownMediaHashes: pair.catchUp.media.map(m => m.sha256) })).catchUp, null);
});

test('round-6 live and catch-up media slots agree for standalone galleries, video posters and file cards', {
  timeout: 15_000, skip: skipBrowser
}, async t => {
  const { ATTACHMENTS_JS, COLLECT_UNSYNCED_JS } = await import('./lib/local-chat-fixture.mjs');
  const root = await mkdtemp(join(parent, 'muse-media-slots-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await withBrowser(root, 'http://127.0.0.1', 'luma_session=test', async page => {
    const photo = n => `<img src="data:image/png;base64,${n}">`;
    const card = (type, content) => `<div data-testid="hatch-chat-attachment-presentation-${type}">${content}</div>`;
    const bubble = html => `<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">${html}</div>`;
    for (const [html, count, kind] of [
      [card('image', photo('AA==') + photo('AQ==') + photo('AA==')), 2, 'image'],
      [bubble(card('image', photo('AA==')) + card('image', photo('AQ=='))), 2, 'image'],
      [bubble(card('video', '<video src="data:video/mp4;base64,AA=="></video>' + photo('AQ=='))), 1, 'video'],
      [bubble(card('video', '<div data-hatch-video-wrapper>' + photo('AQ==') + '</div>')), 1, 'preview'],
      [bubble(card('file', '<a href="https://example.org/file" download>' + photo('AQ==') + '</a>')), 1, 'file']
    ]) {
      await page.js(`document.body.innerHTML = ${JSON.stringify('<main>' + html + '</main>')}; true`);
      const live = JSON.parse(await page.js(ATTACHMENTS_JS + '(0)'));
      const sync = JSON.parse(await page.js(COLLECT_UNSYNCED_JS + '(0, 0)'));
      assert.equal(sync.cursor.mediaIdentities.length, count, kind);
      for (const list of [live, sync.attachments]) {
        assert.equal(list.length, count, kind);
        for (const item of list) {
          assert.equal(item.fileCard ? 'file' : item.previewVideo ? 'preview' : item.hasVideo ? 'video' : 'image', kind);
        }
      }
    }
  });
});
