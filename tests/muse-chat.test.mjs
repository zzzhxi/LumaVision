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
import { MuseCancelledError, MuseQuotaExhaustedError, attachMuseReferences, extractMuseReplyMedia, filterNewAttachments, museSideThreadUrl, parseMp4Duration, validateAttachment, waitForMuseReply } from '../muse-engine.mjs';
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

test('missing Chromium returns an operation failure and leaves the website available', async t => {
  const env = await setup(t);
  const previous = process.env.LUMA_MUSE_CHROMIUM;
  process.env.LUMA_MUSE_CHROMIUM = join(env.root, 'missing-chromium');
  t.after(() => {
    if (previous === undefined) delete process.env.LUMA_MUSE_CHROMIUM;
    else process.env.LUMA_MUSE_CHROMIUM = previous;
  });
  const imported = await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST', body: { mode: 'batch', batchText: 'A | hatch_sess=offline-fixture' }
  });
  assert.equal(imported.status, 201);
  const path = '/api/admin/muse-chat/accounts/' + imported.body.accounts[0].id + '/test';
  for (let i = 0; i < 2; i++) {
    const result = await env.http(path, { method: 'POST' });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, false);
    assert.match(result.body.note, /Chromium/);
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

test('one Muse turn per user even with two scheduler slots and two accounts', async t => {
  let release;
  const working = new Promise(resolve => { release = resolve; });
  const env = await setup(t, { async runTurn() { await working; return { text: 'done', media: [] }; } });
  t.after(release);
  assert.equal((await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } })).status, 200);
  assert.equal((await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 2, perUser: 2 } })).status, 200);
  assert.equal((await env.http('/api/admin/muse-chat/accounts', {
    method: 'POST', body: { mode: 'batch', batchText: 'A | hatch_sess=fixture-a\nB | hatch_sess=fixture-b' }
  })).status, 201);
  const actor = env.users.member;
  const [first, second] = await Promise.all([env.app.museChat.createThread(actor), env.app.museChat.createThread(actor)]);
  const send = id => env.http('/api/muse-chat/threads/' + id + '/messages', {
    actor: 'member', method: 'POST', body: { text: 'fixture' }
  });
  assert.equal((await send('mchat-' + randomUUID())).status, 404);
  const results = await Promise.all([send(first.id), send(second.id)]);
  assert.deepEqual(results.map(result => result.status).sort(), [202, 429]);
  assert.equal(results.find(result => result.status === 429).body.code, 'user_busy');
  release();
  for (const thread of [first, second]) await waitTurnIdle(env, thread.id);
  assert.equal((await send(second.id)).status, 202);
  await waitTurnIdle(env, second.id);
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

  // Raise scheduler perUser to 2 -> Muse Chat still enforces per-user cap = 1!
  await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 2, perUser: 2 } });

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
