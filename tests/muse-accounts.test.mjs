import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { connectCdp } from '../muse-cdp.mjs';
import {
  MuseAccountUnavailableError,
  MuseAuthError,
  createMuseAccounts,
  parseBatchCookieText,
  parseCookieText
} from '../muse-accounts.mjs';
import { parseMuseQuotaText } from '../muse-engine.mjs';
import { HttpError } from '../storage.mjs';

async function tempRoot(t, prefix) {
  const parent = resolve('test-results');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function serverFrame(opcode, payloadBytes, fin = true) {
  const buf = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(payloadBytes, 'utf8');
  const len = buf.length;
  let head;
  if (len < 126) {
    head = Buffer.from([(fin ? 0x80 : 0x00) | opcode, len]);
  } else {
    head = Buffer.allocUnsafe(4);
    head[0] = (fin ? 0x80 : 0x00) | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  }
  return Buffer.concat([head, buf]);
}

function decodeClientFrames(state, chunk) {
  state.buf = Buffer.concat([state.buf, chunk]);
  const frames = [];
  while (state.buf.length >= 2) {
    const b0 = state.buf[0];
    const b1 = state.buf[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (state.buf.length < 4) break;
      len = state.buf.readUInt16BE(2);
      offset = 4;
    }
    const maskLen = masked ? 4 : 0;
    if (state.buf.length < offset + maskLen + len) break;
    const raw = Buffer.from(state.buf.subarray(offset + maskLen, offset + maskLen + len));
    if (masked) {
      const key = state.buf.subarray(offset, offset + 4);
      for (let i = 0; i < len; i++) raw[i] ^= key[i & 3];
    }
    state.buf = state.buf.subarray(offset + maskLen + len);
    frames.push({ opcode, data: raw });
  }
  return frames;
}

test('muse-cdp connects over loopback RFC6455, handles fragmented frames, events and ping/pong', async t => {
  await assert.rejects(connectCdp('ws://example.com:9222/devtools/page/1'), /回环/);

  const server = createServer();
  let seenPong = false;
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const rx = { buf: Buffer.alloc(0) };
    socket.on('data', chunk => {
      for (const frame of decodeClientFrames(rx, chunk)) {
        if (frame.opcode === 0xA) {
          seenPong = true;
        } else if (frame.opcode === 0x1) {
          const msg = JSON.parse(frame.data.toString('utf8'));
          if (msg.method === 'Runtime.evaluate') {
            socket.write(serverFrame(0x9, 'hb'));
            const reply = JSON.stringify({ id: msg.id, result: { result: { value: 'hello-muse' } } });
            const mid = Math.floor(reply.length / 2);
            socket.write(serverFrame(0x1, reply.slice(0, mid), false));
            socket.write(serverFrame(0x0, reply.slice(mid), true));
            socket.write(serverFrame(0x1, JSON.stringify({ method: 'Browser.downloadProgress', params: { state: 'completed' } })));
          }
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;

  const cdp = await connectCdp(`ws://127.0.0.1:${port}/devtools/page/1`);
  t.after(() => cdp.close());
  const events = [];
  cdp.onEvent(ev => events.push(ev));
  const value = await cdp.js('"hi"');
  assert.equal(value, 'hello-muse');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(seenPong, true);
  assert.equal(events[0]?.method, 'Browser.downloadProgress');
});

test('cookie parsers and imports support single, batch, and muse2api JSON with dedup and redaction', async t => {
  assert.deepEqual(parseCookieText('hatch_sess=abc; hatch_vml=xyz; path=/'), { hatch_sess: 'abc', hatch_vml: 'xyz' });
  assert.deepEqual(parseBatchCookieText('# comment\nA1 | hatch_sess=s1\nhatch_sess=s2; foo=bar'), [
    { label: 'A1', cookies: { hatch_sess: 's1' } },
    { label: '', cookies: { hatch_sess: 's2', foo: 'bar' } }
  ]);

  const root = await tempRoot(t, 'muse-accounts-');
  let clock = 1796000000_000;
  const store = createMuseAccounts(root, { now: () => clock });
  await store.ready;

  await assert.rejects(
    store.importAccounts({ mode: 'single', cookieText: 'foo=bar' }),
    err => err instanceof HttpError && err.status === 400
  );

  const r1 = await store.importAccounts({
    mode: 'single',
    label: '主号',
    cookieText: 'hatch_sess=sess_a; hatch_vml=vml_a',
    expires: { hatch_vml: 1796500000 }
  });
  assert.equal(r1.added, 1);
  assert.equal(r1.accounts[0].expiresAt, 1796500000);
  assert.equal(r1.accounts[0].expiresEstimated, false);
  assert.equal(Object.hasOwn(r1.accounts[0], 'cookies'), false);

  // Importing same hatch_sess updates instead of duplicating.
  const r2 = await store.importAccounts({
    mode: 'single',
    label: '主号更新',
    cookieText: 'hatch_sess=sess_a; extra=1'
  });
  assert.equal(r2.added, 0);
  assert.equal(r2.updated, 1);
  assert.equal(r2.accounts.length, 1);
  assert.equal(r2.accounts[0].label, '主号更新');

  // Batch + muse2api JSON array (without hatch_vml -> 48h anchor estimate).
  const r3 = await store.importAccounts({
    mode: 'muse2api_json',
    accounts: [
      { id: '123456abcdef', label: '老号', cookies: { hatch_sess: 'sess_b' }, created_at: 1795000000, proxy: { server: 'http://secret:pw@1.2.3.4:8080' } },
      { id: 'bad', cookies: { foo: 'no_sess' } }
    ]
  });
  assert.equal(r3.added, 1);
  assert.equal(r3.skipped, 1);
  const imported = r3.accounts.find(a => a.id === 'macc_123456abcdef');
  assert.ok(imported);
  assert.equal(imported.expiresEstimated, true);
  assert.equal(imported.expiresAt, 1795000000 + 2 * 86400);
  assert.equal(Object.hasOwn(imported, 'proxy'), false);

  const rawText = await readFile(join(root, 'muse', 'accounts.json'), 'utf8');
  assert.doesNotMatch(rawText, /secret:pw/);
  if (process.platform !== 'win32') {
    const info = await stat(join(root, 'muse', 'accounts.json'));
    assert.equal(info.mode & 0o777, 0o600);
  }
});

test('LRU rotation, concurrency lease 409, and session cookie rotation persistence', async t => {
  const root = await tempRoot(t, 'muse-lease-');
  let clock = 1796000000_000;
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, cookie: init.headers.Cookie, redirect: init.redirect });
    if (url.endsWith('/api/session')) {
      if (init.headers.Cookie.includes('sess_dead')) {
        return new Response('unauthorized', { status: 401 });
      }
      if (init.headers.Cookie.includes('sess_unassigned')) {
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', 'hatch_sess=sess_rotated; Path=/; HttpOnly');
        headers.append('set-cookie', 'hatch_vml=vml_new; Max-Age=172800; Path=/');
        return new Response(JSON.stringify({ status: 'unassigned' }), { status: 200, headers });
      }
      if (init.headers.Cookie.includes('sess_403')) {
        return new Response('forbidden', { status: 403 });
      }
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', 'hatch_vml=vml_ok; Max-Age=172800; Path=/');
      return new Response(JSON.stringify({ status: 'assigned', vm_id: 'vm1', vm_state: 'RUNNING' }), { status: 200, headers });
    }
    return new Response('{}', { status: 200 });
  };

  const store = createMuseAccounts(root, { fetchImpl, now: () => clock });
  await store.ready;
  await store.importAccounts({
    mode: 'batch',
    batchText: 'A1 | hatch_sess=sess_1\nA2 | hatch_sess=sess_2\nA3 | hatch_sess=sess_unassigned\nA4 | hatch_sess=sess_403'
  });

  // LRU rotates across accounts.
  const first = await store.acquire();
  clock += 1000;
  const second = await store.acquire();
  assert.notEqual(first.id, second.id);

  // Busy account returns 409 account_busy on pinned acquire or edit/delete/test.
  await assert.rejects(
    store.acquire({ accountId: first.id }),
    err => err instanceof HttpError && err.status === 409 && err.code === 'account_busy'
  );
  await assert.rejects(
    store.updateAccount(first.id, { label: 'x' }),
    err => err instanceof HttpError && err.status === 409 && err.code === 'account_busy'
  );

  // keepaliveAll skips busy accounts without erroring.
  const ka = await store.keepaliveAll();
  assert.equal(ka.results.find(r => r.id === first.id)?.skipped, 'busy');
  store.release(first.id);
  store.release(second.id);

  // Non-assigned /api/session STILL persists rotated Set-Cookie!
  await store.importAccounts({ mode: 'single', label: 'A5', cookieText: 'hatch_sess=sess_unassigned' });
  const list = (await store.list()).accounts;
  const a5 = list.find(a => a.label === 'A5');
  const unassignedRes = await store.keepaliveOne(a5.id);
  assert.equal(unassignedRes.assigned, false);
  const savedAfter = JSON.parse(await readFile(join(root, 'muse', 'accounts.json'), 'utf8'));
  const rawA5 = savedAfter.accounts.find(a => a.id === a5.id);
  assert.equal(rawA5.cookies.hatch_sess, 'sess_rotated');
  assert.equal(fetchCalls[0].redirect, 'manual');

  // 403 does NOT mark account ok=false; 401 DOES mark ok=false and pinned acquire throws account_unavailable.
  const a4 = list.find(a => a.label === 'A4');
  await assert.rejects(store.keepaliveOne(a4.id), err => err.status === 502);
  assert.notEqual((await store.getPublic(a4.id)).ok, false);

  await store.updateAccount(a4.id, { cookieText: 'hatch_sess=sess_dead' });
  await assert.rejects(store.keepaliveOne(a4.id), err => err instanceof MuseAuthError);
  assert.equal((await store.getPublic(a4.id)).ok, false);
  await assert.rejects(store.acquire({ accountId: a4.id }), err => err instanceof MuseAccountUnavailableError && err.code === 'account_unavailable');
});

test('parseMuseQuotaText parses EN/ZH-CN/ZH-TW usage dialogs and exhaustion rules', () => {
  const en = parseMuseQuotaText(`Account\nUsage\nFree plan\nWeekly limit resets on Sep 30\n1% used\nAdditional tokens\nNever expires\n0% used (2B tokens left)\nLanguage\nEnglish`);
  assert.deepEqual(en, {
    found: true,
    plan: 'Free plan',
    weeklyUsedPct: 1,
    weeklyReset: 'Sep 30',
    extraUsedPct: 0,
    extraLeft: '2B tokens left',
    extraExpires: 'never',
    exhausted: false
  });

  const zhCn = parseMuseQuotaText(`用量\n免费计划\n每周额度将于 9月30日 重置\n已使用 100%\n语言`);
  assert.equal(zhCn.found, true);
  assert.equal(zhCn.plan, '免费计划');
  assert.equal(zhCn.weeklyUsedPct, 100);
  assert.equal(zhCn.weeklyReset, '9月30日');
  assert.equal(zhCn.exhausted, true);

  const zhTw = parseMuseQuotaText(`使用量\n免費方案\n每週限額將於 10月1日 重置\n100% 已使用\n額外代幣\n永不過期\n10% 已使用 (1000 left)\n語言`);
  assert.equal(zhTw.found, true);
  assert.equal(zhTw.weeklyUsedPct, 100);
  assert.equal(zhTw.extraUsedPct, 10);
  assert.equal(zhTw.extraLeft, '1000 left');
  assert.equal(zhTw.extraExpires, 'never');
  assert.equal(zhTw.exhausted, false);

  const planOnly = parseMuseQuotaText(`Usage\nFree plan\nLanguage`);
  assert.equal(planOnly.found, false);

  const liveZhCn = parseMuseQuotaText(
    `通用\n密码、安全、个人详情\n使用情况\n免费版\n周限额重置时间：12月10日\n已使用 4%\n额外的使用额度\n从不过期\n已使用 0%（剩余 10\u00a0亿个词元）\n升级\n语言`
  );
  assert.deepEqual(liveZhCn, {
    found: true,
    plan: '免费版',
    weeklyUsedPct: 4,
    weeklyReset: '12月10日',
    extraUsedPct: 0,
    extraLeft: '剩余 10 亿个词元',
    extraExpires: 'never',
    exhausted: false
  });
});

test('quota tracking skips exhausted accounts, enforces 503 when all exhausted, and recovers on cooldown or cookie reset', async t => {
  const root = await tempRoot(t, 'muse-quota-pool-');
  let clock = 1796000000_000;
  const store = createMuseAccounts(root, { now: () => clock });
  await store.ready;
  await store.importAccounts({
    mode: 'batch',
    batchText: 'Q1 | hatch_sess=sq1\nQ2 | hatch_sess=sq2'
  });

  const all = (await store.list()).accounts;
  const q1 = all.find(a => a.label === 'Q1');
  const q2 = all.find(a => a.label === 'Q2');

  // Active probe marks Q1 exhausted (100% weekly, no extra).
  await store.recordQuota(q1.id, { plan: 'Free plan', weeklyUsedPct: 100, weeklyReset: 'Sep 30' }, { ok: true, note: '周额度已用 100%' });
  assert.equal((await store.getPublic(q1.id)).quotaExhausted, true);
  assert.equal(store.stats().quotaExhausted, 1);

  // Unpinned acquire skips Q1 and picks Q2.
  const picked = await store.acquire();
  assert.equal(picked.id, q2.id);
  store.release(picked.id);

  // Pinned acquire on exhausted Q1 fails with account_unavailable.
  await assert.rejects(
    store.acquire({ accountId: q1.id }),
    err => err instanceof MuseAccountUnavailableError && err.code === 'account_unavailable'
  );

  // Runtime exhaustion on Q2 leaves no usable accounts -> 503 muse_quota_exhausted.
  await store.markQuotaExhausted(q2.id, { note: '官网额度不足' });
  assert.equal(await store.hasUsableAccount(), false);
  await assert.rejects(
    store.acquire(),
    err => err instanceof HttpError && err.status === 503 && err.code === 'muse_quota_exhausted'
  );

  // Advancing clock past 6h runtime cooldown re-enables Q2 while Q1 (12h probed cooldown) stays exhausted.
  clock += 6 * 3600 * 1000 + 5000;
  const afterRuntimeCooldown = await store.acquire();
  assert.equal(afterRuntimeCooldown.id, q2.id);
  store.release(afterRuntimeCooldown.id);

  // Replacing cookie on Q1 immediately clears probed exhaustion.
  await store.updateAccount(q1.id, { cookieText: 'hatch_sess=sq1_refreshed' });
  const q1AfterCookie = await store.getPublic(q1.id);
  assert.equal(q1AfterCookie.quotaExhausted, false);
  assert.equal(q1AfterCookie.quota, null);
});

test('账号统计写入失败后指定和自动选择都释放占用', async t => {
  const root = await tempRoot(t, 'muse-claim-');
  const store = createMuseAccounts(root);
  await store.importAccounts({ mode: 'single', label: 'A', cookieText: 'hatch_sess=fixture' });
  const account = await store.acquire();
  store.release(account.id);
  const path = join(root, 'muse', 'accounts.json');
  for (const accountId of [account.id, null]) {
    await rename(path, path + '.saved');
    await mkdir(path);
    await assert.rejects(store.acquire({ accountId }));
    await rename(path, path + '.' + (accountId || 'auto'));
    await rename(path + '.saved', path);
    assert.equal((await store.getPublic(account.id)).busy, false);
    assert.equal((await store.acquire({ accountId })).id, account.id);
    store.release(account.id);
  }
});

test('健康账号全忙时不降级选中已标记失效的空闲账号', async t => {
  const root = await tempRoot(t, 'muse-no-bad-fallback-');
  const store = createMuseAccounts(root);
  await store.importAccounts({ mode: 'batch', batchText: 'Healthy | hatch_sess=s1\nDead | hatch_sess=s2' });
  const list = (await store.list()).accounts;
  const healthy = list.find(a => a.label === 'Healthy');
  const dead = list.find(a => a.label === 'Dead');
  await store.recordOutcome(dead.id, { ok: false, note: '401' });

  const held = await store.acquire();
  assert.equal(held.id, healthy.id);
  await assert.rejects(
    store.acquire(),
    err => err instanceof HttpError && err.status === 503 && err.code === 'no_available_account'
  );
  store.release(held.id);
});
