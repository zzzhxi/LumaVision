import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { connectCdp } from './lib/test-cdp.mjs';
import {
  MuseAccountUnavailableError,
  MuseAuthError,
  createMuseAccounts,
  parseBatchCookieText,
  parseCookieText
} from '../muse-accounts.mjs';
import { parseMuseQuotaText } from './lib/local-chat-fixture.mjs';
import { HttpError } from '../storage.mjs';

async function tempRoot(t, prefix) {
  const parent = resolve('test-results');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('review-6 P1-01: re-import ranks quota samples and exhaustion events separately across restarts', async t => {
  const now = 1_890_000_000;
  const sample = (pct, age, checkAge = age, eventAge) => ({
    cookies: { hatch_sess: 'quota-order' },
    checked_at: now - checkAge,
    quota: { weeklyUsedPct: pct, checkedAt: now - age, weeklyResetAt: now + 3600 },
    quota_exhausted_at: eventAge && now - eventAge
  });
  const cases = [
    [sample(100, 60), sample(15, 120), 100, true],
    [sample(100, 60), sample(15, 120, 5), 100, true],
    [sample(100, 60), sample(15, -3600, 5), 100, true],
    [sample(15, 60, 5), sample(100, 30), 100, true],
    [sample(100, 60), sample(15, 5), 15, false],
    [sample(15, 60, 5), sample(25, 120, 120, 30), 15, true],
    [sample(15, 60, 5, 30), sample(20, 40), 20, true],
    [sample(15, 60, 5, 30), sample(20, 10, 5, 45), 20, false],
    [sample(100, 60), sample(15, 60, 5), 100, true]
  ];
  for (const [first, incoming, pct, blocked] of cases) {
    await t.test(`${first.quota.weeklyUsedPct}% -> ${incoming.quota.weeklyUsedPct}% at ${incoming.quota.checkedAt}, account ${incoming.checked_at}`, async t => {
      const root = await tempRoot(t, 'muse-quota-order-');
      const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
      const store = openStore();
      const seed = await store.importAccounts({ mode: 'muse2api_json', accounts: [first] });
      const accountId = seed.accounts[0].id;
      await store.importAccounts({ mode: 'muse2api_json', accounts: [incoming] });
      const restored = openStore();
      const account = await restored.getPublic(accountId);
      assert.equal(account.quota.weeklyUsedPct, pct);
      assert.equal(account.quotaExhausted, blocked);
      for (const options of [{ accountId }, {}]) {
        if (blocked) {
          await assert.rejects(() => restored.acquire(options), err =>
            options.accountId ? err instanceof MuseAccountUnavailableError : err.code === 'muse_quota_exhausted');
        } else {
          const picked = await restored.acquire(options);
          assert.equal(picked.id, accountId);
          restored.release(picked.id);
        }
      }
    });
  }
});

test('review-6 NEW-04: import response excludes its temporary claim and preserves real leases', async t => {
  const store = createMuseAccounts(await tempRoot(t, 'muse-import-stats-'));
  const input = { mode: 'single', cookieText: 'hatch_sess=idle-session' };
  const idleId = (await store.importAccounts(input)).accounts[0].id;
  const idle = await store.importAccounts(input);
  assert.equal(idle.stats.busy, 0);
  assert.equal(idle.accounts[0].busy, false);
  const both = await store.importAccounts({ mode: 'single', cookieText: 'hatch_sess=leased-session' });
  const accountId = both.accounts.find(a => a.id !== idleId).id;
  await store.acquire({ accountId });
  try {
    const result = await store.importAccounts(input);
    assert.equal(result.stats.busy, 1);
    assert.equal(result.accounts.find(a => a.id === accountId).busy, true);
    assert.equal(result.accounts.find(a => a.id === idleId).busy, false);
    assert.equal((await store.list()).stats.busy, 1);
  } finally {
    store.release(accountId);
  }
});

test('review-6 P1-01: an ordinary check cannot turn an undated quota into recovery after restart', async t => {
  const root = await tempRoot(t, 'muse-undated-');
  let now = 1_890_000_000;
  const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
  const store = openStore();
  const seed = await store.importAccounts({ mode: 'muse2api_json', accounts: [{
    cookies: { hatch_sess: 'undated' }, quota: { weeklyUsedPct: 15 }
  }] });
  const id = seed.accounts[0].id;
  await store.markQuotaExhausted(id);
  now += 20;
  await store.recordOutcome(id, { ok: true });
  const restored = openStore();
  await restored.importAccounts({ mode: 'single', cookieText: 'hatch_sess=undated' });
  assert.equal((await restored.getPublic(id)).quotaExhausted, true);
  await restored.importAccounts({ mode: 'muse2api_json', accounts: [{
    cookies: { hatch_sess: 'undated' }, checked_at: now - 5, quota: { weeklyUsedPct: 10 }
  }] });
  assert.equal((await restored.getPublic(id)).quotaExhausted, false);
  assert.equal((await restored.getPublic(id)).quota.checkedAt, now - 5);
});

test('review-7 P1-01: an expired quota cannot hide an undated new cycle in either import order', async t => {
  const start = 1_890_000_000;
  const old = { weeklyUsedPct: 100, checkedAt: start - 86400, weeklyResetAt: start - 23 * 3600 };
  const next = { weeklyUsedPct: 100, weeklyResetAt: start + 3600 };
  for (const [name, samples, blocked] of [
    ['old only', [old], false],
    ['undated only', [next], true],
    ['undated first', [next, old], true],
    ['old first', [old, next], true],
    ['timestamped next cycle', [old, { ...next, checkedAt: start - 60 }], true]
  ]) {
    await t.test(name, async t => {
      const root = await tempRoot(t, 'muse-cycle-');
      let now = start;
      const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
      let store = openStore();
      const importSample = quota => store.importAccounts({ mode: 'muse2api_json', accounts: [
        { cookies: { hatch_sess: 'quota-cycle' }, quota }
      ] });
      for (const sample of samples) await importSample(sample);
      store = openStore();
      const [account] = (await store.list()).accounts;
      assert.equal(account.quota.weeklyResetAt, blocked ? next.weeklyResetAt : old.weeklyResetAt);
      for (const options of [{ accountId: account.id }, {}]) {
        if (blocked) {
          await assert.rejects(() => store.acquire(options), err =>
            options.accountId ? err instanceof MuseAccountUnavailableError : err.code === 'muse_quota_exhausted');
        } else {
          const picked = await store.acquire(options);
          assert.equal(picked.id, account.id);
          store.release(picked.id);
        }
      }
      if (!blocked) return;
      now += 90;
      await importSample(next);
      assert.equal((await store.getPublic(account.id)).quotaCooldownUntil, next.weeklyResetAt + 60);
      await importSample({ weeklyUsedPct: 12, checkedAt: now });
      assert.equal((await store.getPublic(account.id)).quotaExhausted, false);
      await importSample({ weeklyUsedPct: 100, weeklyResetAt: old.weeklyResetAt });
      store = openStore();
      const recovered = await store.getPublic(account.id);
      assert.equal(recovered.quota.weeklyUsedPct, 12);
      assert.equal(recovered.quota.checkedAt, now);
      assert.equal(recovered.quotaExhausted, false);
    });
  }
});

test('review-7 P1-01: replaying an undated exhausted sample cannot restart an expired cooldown', async t => {
  const root = await tempRoot(t, 'muse-replay-');
  const start = 1_890_000_000;
  let now = start;
  const input = { mode: 'muse2api_json', accounts: [
    { cookies: { hatch_sess: 'quota-replay' }, quota: { weeklyUsedPct: 100 } }
  ] };
  for (const elapsed of [0, 3600, 13 * 3600, 48 * 3600]) {
    now = start + elapsed;
    const store = createMuseAccounts(root, { now: () => now * 1000 });
    const [account] = (await store.importAccounts(input)).accounts;
    assert.equal(account.quotaCooldownUntil, elapsed < 12 * 3600 ? start + 12 * 3600 : null);
  }
});

test('review-7 P1-01: missing reset dates cannot prove an undated sample belongs to a dated expired cycle', async t => {
  const root = await tempRoot(t, 'muse-ambiguous-cycle-');
  let now = 1_890_000_000;
  const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
  const sample = checkedAt => ({ mode: 'muse2api_json', accounts: [
    { cookies: { hatch_sess: 'ambiguous-cycle' }, quota: { weeklyUsedPct: 100, checkedAt } }
  ] });
  const store = openStore();
  const [old] = (await store.importAccounts(sample(now - 86400))).accounts;
  assert.equal(old.quotaExhausted, false);
  await store.importAccounts(sample());
  const restored = openStore();
  await assert.rejects(() => restored.acquire(), err => err.code === 'muse_quota_exhausted');
  now += 13 * 3600;
  const [replayed] = (await restored.importAccounts(sample())).accounts;
  assert.equal(replayed.quotaExhausted, false);
});

test('review-8 P1-01: old runtime exhaustion events cannot date or cancel a new quota sample', async t => {
  const start = 1_890_000_000;
  const current = { quota: { weeklyUsedPct: 100, checkedAt: start - 60, weeklyResetAt: start + 3600 } };
  const later = (days, checkedAt) => ({
    quota: { weeklyUsedPct: 100, weeklyResetAt: start + 7200, checkedAt },
    quota_exhausted_at: days && start - days * 86400
  });
  for (const [name, records] of [
    ['current only', [current]],
    ['no event', [current, later()]],
    ['13 days', [current, later(13)]],
    ['14 days', [current, later(14)]],
    ['30 days', [current, later(30)]],
    ['reverse order', [later(30), current]],
    ['explicit sample', [current, later(30, start - 5)]]
  ]) {
    await t.test(name, async t => {
      const root = await tempRoot(t, 'muse-event-age-');
      let now = start;
      const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
      let store = openStore();
      const add = (record, id = 'cycle') => store.importAccounts({ mode: 'muse2api_json', accounts: [
        { ...record, cookies: { hatch_sess: id } }
      ] });
      for (const record of records) await add(record);
      store = openStore();
      const [account] = (await store.list()).accounts;
      const deadline = start + (records.length === 1 ? 3600 : 7200) + 60;
      assert.equal(account.quotaCooldownUntil, deadline);
      await assert.rejects(() => store.acquire({ accountId: account.id }), MuseAccountUnavailableError);
      await assert.rejects(() => store.acquire(), err => err.code === 'muse_quota_exhausted');
      now += 90;
      for (const record of records) await add(record);
      store = openStore();
      const replay = await store.getPublic(account.id);
      assert.equal(replay.quotaCooldownUntil, deadline);
      assert.equal(replay.quota.checkedAt, account.quota.checkedAt);
      const event = records.find(record => record.quota_exhausted_at)?.quota_exhausted_at;
      assert.equal(replay.quotaExhaustedAt, event ?? null);
      if (event) assert.notEqual(replay.quota.checkedAt, event);

      for (const record of records) await add(record, 'recovered');
      now += 10;
      await add({ quota: { weeklyUsedPct: 12, checkedAt: now } }, 'recovered');
      store = openStore();
      const recovered = await store.acquire();
      assert.notEqual(recovered.id, account.id);
      store.release(recovered.id);
      now = deadline + 1;
      store = openStore();
      const picked = await store.acquire({ accountId: account.id });
      assert.equal(picked.id, account.id);
      store.release(picked.id);
    });
  }
});

test('review-8 P1-01: restart repairs a legacy estimate derived from a stale exhaustion event only once', async t => {
  const { writeFile } = await import('node:fs/promises');
  const root = await tempRoot(t, 'muse-event-legacy-');
  const start = 1_890_000_000;
  let now = start;
  const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
  const file = join(root, 'muse', 'accounts.json');
  const event = start - 30 * 86400;
  const seed = openStore();
  await seed.importAccounts({ mode: 'single', cookieText: 'hatch_sess=legacy-estimate' });
  const data = JSON.parse(await readFile(file, 'utf8'));
  const record = data.accounts[0];
  record.quota_exhausted_at = event;
  record.quota = { weeklyUsedPct: 100, weeklyResetAt: start + 7200, checkedAt: event, checkedAtEstimated: true };
  await writeFile(file, JSON.stringify(data));
  for (const elapsed of [0, 90, 7261]) {
    now = start + elapsed;
    const account = await openStore().getPublic(record.id);
    assert.equal(account.quotaCooldownUntil, elapsed < 7260 ? start + 7260 : null);
    assert.equal(account.quotaExhaustedAt, event);
    assert.equal(account.quota.checkedAt, start);
  }
});

test('review-9 P1-01: an estimated timestamp never hides an active measured cycle', async t => {
  const start = 1_890_000_000;
  const measured = { quota: { weeklyUsedPct: 100, checkedAt: start - 60, weeklyResetAt: start + 3600 } };
  for (const [name, offset, event, reverse, estimated] of [
    ['expired first with old event', -3600, true, false],
    ['stale reset before the trust window', -172800, false, false],
    ['saved estimate first', -3600, false, false, true],
    ['saved estimate last', -3600, false, true, true],
    ['expired first without event', -3600, false, false],
    ['expired last', -3600, true, true],
    ['shorter active estimate first', 600, false, false],
    ['shorter active estimate last', 600, false, true]
  ]) {
    await t.test(name, async t => {
      const root = await tempRoot(t, 'muse-estimate-order-');
      let now = start;
      const open = () => createMuseAccounts(root, { now: () => now * 1000 });
      const undated = {
        quota: { weeklyUsedPct: 100, weeklyResetAt: start + offset },
        quota_exhausted_at: event ? start - 30 * 86400 : null
      };
      if (estimated) Object.assign(undated.quota, { checkedAt: start, checkedAtEstimated: true });
      const records = reverse ? [measured, undated] : [undated, measured];
      const add = (store, record) => store.importAccounts({ mode: 'muse2api_json',
        accounts: [{ ...record, cookies: { hatch_sess: 'cycle' } }] });
      for (const elapsed of [0, 90, 700]) {
        now = start + elapsed;
        const store = open();
        await add(store, records[0]);
        now += 2;
        await add(store, records[1]);
        const restored = open();
        const [account] = (await restored.list()).accounts;
        assert.equal(account.quotaCooldownUntil, start + 3660);
        assert.equal(account.quota.checkedAt, start - 60);
        await assert.rejects(() => restored.acquire({ accountId: account.id }), MuseAccountUnavailableError);
        await assert.rejects(() => restored.acquire(), err => err.code === 'muse_quota_exhausted');
      }
      now = start + 3660;
      const restored = open();
      const picked = await restored.acquire();
      restored.release(picked.id);
    });
  }
});

test('review-9 P1-01: replays after recovery or expiry do not reinstate an estimated cooldown', async t => {
  const start = 1_890_000_000;
  for (const reset of [undefined, start + 7200]) {
    await t.test(reset ? 'known reset' : 'no reset', async t => {
      const root = await tempRoot(t, 'muse-recovered-');
      let now = start;
      const open = () => createMuseAccounts(root, { now: () => now * 1000 });
      const add = quota => open().importAccounts({ mode: 'muse2api_json',
        accounts: [{ cookies: { hatch_sess: 'recover' }, quota }] });
      const estimated = { weeklyUsedPct: 100, weeklyResetAt: reset };
      const [first] = (await add(estimated)).accounts;
      assert.equal(first.quotaExhausted, true);
      now += 120;
      await add({ weeklyUsedPct: 10, checkedAt: now });
      now++;
      await add(estimated);
      const recovered = await open().getPublic(first.id);
      assert.equal(recovered.quotaExhausted, false);
      assert.equal(recovered.quota.weeklyUsedPct, 10);
      await add({ weeklyUsedPct: 100, weeklyResetAt: start + 86400 });
      assert.equal((await open().getPublic(first.id)).quotaCooldownUntil, start + 86460);
      now += 86400;
      await add({ weeklyUsedPct: 100, checkedAt: start - 86400 });
      await add(estimated);
      assert.equal((await open().getPublic(first.id)).quotaExhausted, false);
      await add({ weeklyUsedPct: 100, checkedAt: now });
      assert.equal((await open().getPublic(first.id)).quotaCooldownUntil, now + 12 * 3600);
    });
  }
});

test('review-9 P1-01: stale reset and an already anchored undated replay are different evidence', async t => {
  const start = 1_890_000_000;
  for (const [first, blocked] of [
    [{ weeklyResetAt: start - 2 * 86400 }, true],
    [{ checkedAt: start - 48000, checkedAtEstimated: true }, false]
  ]) {
    const root = await tempRoot(t, 'muse-stale-estimate-');
    const open = () => createMuseAccounts(root, { now: () => start * 1000 });
    const add = quota => open().importAccounts({ mode: 'muse2api_json',
      accounts: [{ cookies: { hatch_sess: 'stale' }, quota: { weeklyUsedPct: 100, ...quota } }] });
    const [account] = (await add(first)).accounts;
    assert.equal(account.quotaExhausted, false);
    await add({});
    const restored = open();
    assert.equal((await restored.getPublic(account.id)).quotaExhausted, blocked);
    if (blocked) {
      await assert.rejects(() => restored.acquire(), err => err.code === 'muse_quota_exhausted');
    } else {
      const picked = await restored.acquire();
      restored.release(picked.id);
    }
  }
});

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

test('test CDP fixture connects over loopback RFC6455, handles fragmented frames, events and ping/pong', async t => {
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
            const result = msg.params.expression === 'void 0' ? { type: 'undefined' } : { value: 'hello-muse' };
            const reply = JSON.stringify({ id: msg.id, result: { result } });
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
  assert.equal(await cdp.js('void 0'), undefined);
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


test('parseCookieInput supports JSON, Netscape cookies.txt, whitelist, noise filtering and extension/cookie.js', async () => {
  const vm = await import('node:vm');
  const { readFile } = await import('node:fs/promises');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const mod = await import('../muse-accounts.mjs');
  const nowSec = Math.floor(Date.now() / 1000);
  const futureExp = nowSec + 86400 * 10;
  const pastExp = nowSec - 600;
  const jwtPayload = Buffer.from(JSON.stringify({ email: 'creator@gmail.com' })).toString('base64url');
  const fakeJwt = `eyJhbGciOiJub25lIn0.${jwtPayload}.sig`;

  assert.equal(mod.isMuseAllowedCookieDomain('.muse.ai'), true);
  assert.equal(mod.isMuseAllowedCookieDomain('app.muse.ai'), true);
  assert.equal(mod.isMuseAllowedCookieDomain('evil.com'), false);

  const jsonInput = JSON.stringify([
    { name: 'hatch_sess', value: 'sess-valid', domain: '.muse.ai', path: '/', httpOnly: true, secure: true, sameSite: 'lax', expirationDate: futureExp },
    { name: '_ga', value: 'GA1.2.1', domain: '.muse.ai', path: '/', expirationDate: nowSec + 3600 },
    { name: 'stale', value: 'old', domain: '.muse.ai', path: '/', expirationDate: pastExp },
    { name: 'leak', value: 'x', domain: '.evil.com', path: '/', expirationDate: futureExp },
    { name: 'id_token', value: fakeJwt, domain: 'muse.ai', path: '/', expirationDate: futureExp }
  ]);
  const parsed = mod.parseCookieInput(jsonInput);
  assert.equal(mod.summarizeCookieExpiry(parsed.expiries, parsed.meta), futureExp);
  assert.equal(parsed.cookies.hatch_sess, 'sess-valid');
  assert.equal(parsed.cookies.stale, undefined);
  assert.equal(parsed.cookies.leak, undefined);
  assert.equal(mod.extractEmailHintFromCookies(parsed.cookies), 'creator@gmail.com');
  assert.equal(mod.extractEmailHintFromCookies({ bad: 'noreply@gmail.com', ex: 'test@example.com' }), null);

  const netscape = [
    '# Netscape HTTP Cookie File',
    `#HttpOnly_.muse.ai\tTRUE\t/\tTRUE\t${futureExp}\thatch_sess\tnetscape-sess`,
    `.facebook.com\tTRUE\t/\tTRUE\t${futureExp}\twd\t1200x800`,
    `.evil.org\tTRUE\t/\tTRUE\thack\tnope`
  ].join('\n');
  const netParsed = mod.parseCookieInput(netscape);
  assert.equal(netParsed.cookies.hatch_sess, 'netscape-sess');
  assert.equal(netParsed.cookies.hack, undefined);
  assert.equal(mod.summarizeCookieExpiry(netParsed.expiries, netParsed.meta), futureExp);

  // Verify extension/cookie.js exportJson & summarize().json interop with parseCookieInput
  const extPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'cookie.js');
  const extSrc = await readFile(extPath, 'utf8');
  const ctx = vm.createContext({ URL, encodeURIComponent, decodeURIComponent, JSON });
  ctx.globalThis = ctx;
  vm.runInContext(extSrc, ctx);
  const extCookies = [
    { name: 'hatch_sess', value: 'ext-sess', domain: '.muse.ai', path: '/', httpOnly: true, secure: true, sameSite: 'lax', hostOnly: false, session: false, expirationDate: futureExp },
    { name: 'other', value: 'skip', domain: 'example.com', path: '/' }
  ];
  const sum = ctx.MuseCookie.summarize(extCookies);
  assert.ok(sum.json);
  const reparsed = mod.parseCookieInput(sum.json);
  assert.equal(reparsed.cookies.hatch_sess, 'ext-sess');
  assert.equal(reparsed.meta.hatch_sess.sameSite, 'Lax');
});

test('renewSessionHttp separates 403 checkpointRequired from generic 403 and fetchQuotaHttp falls back cleanly', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createMuseAccounts, MuseAuthError } = await import('../muse-accounts.mjs');
  const root = await mkdtemp(join(tmpdir(), 'muse-acc-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let renewMode = 'generic-403';
  let quotaMode = 'stale-action';
  const freshActionId = 'a'.repeat(40);
  const futureResetAt = Math.floor(Date.now() / 1000) + 7200;

  const mockFetch = async (url, init = {}) => {
    const sUrl = String(url);
    const headersMap = init.headers || {};
    const actionHeader = headersMap['next-action'] || headersMap['Next-Action'];
    if (sUrl.includes('/api/session')) {
      if (renewMode === 'generic-403') return new Response('rate limited', { status: 403 });
      return new Response(JSON.stringify({ type: 'checkpointRequired' }), { status: 403 });
    }
    if (sUrl === 'https://muse.ai/' && init.method === 'POST') {
      if (quotaMode === 'non-rsc') return new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      if (quotaMode === 'stale-action' && actionHeader !== freshActionId) {
        return new Response('action not found', { status: 404 });
      }
      const rscLine = JSON.stringify({
        subscription: {
          tier: { name: 'Pro' },
          statusSubtitle: '3 days',
          usage: {
            state: 'ACTIVE',
            quotaStatus: 'OK',
            percentUsed: 42,
            resetsAt: futureResetAt
          }
        }
      });
      return new Response(`0:["$@1"]\n1:${rscLine}\n`, {
        status: 200,
        headers: { 'content-type': 'text/x-component' }
      });
    }
    if (sUrl === 'https://muse.ai/' && (!init.method || init.method === 'GET')) {
      return new Response('<script src="/_next/static/chunks/app-quota.js"></script>', { status: 200 });
    }
    if (sUrl.endsWith('/_next/static/chunks/app-quota.js')) {
      return new Response(`createServerReference("${freshActionId}",callServer,void 0,findSourceMapURL,"fetchSubscriptionAction")`, { status: 200 });
    }
    return new Response('', { status: 404 });
  };

  const accounts = createMuseAccounts(root, { fetchImpl: mockFetch });
  await accounts.ready;
  const imported = await accounts.importAccounts({
    mode: 'single',
    label: 'HttpAcc',
    cookieText: 'hatch_sess=http-sess-1'
  });
  const accId = imported.accounts[0].id;

  await assert.rejects(
    () => accounts.renewSession(accId),
    err => err?.status === 502 && err?.code === 'muse_upstream_error'
  );
  assert.equal((await accounts.list()).accounts[0].ok, null);

  renewMode = 'checkpoint';
  await assert.rejects(() => accounts.renewSession(accId), MuseAuthError);
  assert.equal((await accounts.list()).accounts[0].ok, false);

  const qRes = await accounts.fetchQuotaHttp(accId);
  assert.equal(qRes.ok, true);
  assert.equal(qRes.fallback, undefined);
  assert.equal(qRes.quota.source, 'http');
  assert.equal(qRes.quota.weeklyUsedPct, 42);
  assert.equal(qRes.quota.weeklyResetAt, futureResetAt);

  quotaMode = 'non-rsc';
  const qFallback = await accounts.fetchQuotaHttp(accId);
  assert.equal(qFallback.fallback, true);
});

test('account acquire tiers, weeklyResetAt cooldown and gateway cooldown isolation', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createMuseAccounts, evaluateAccountQuota } = await import('../muse-accounts.mjs');
  const root = await mkdtemp(join(tmpdir(), 'muse-acc-tier-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(evaluateAccountQuota({ quota: { unlimited: true } }).tier, 0);
  assert.equal(evaluateAccountQuota({ quota: { weeklyUsedPct: 30 } }).tier, 1);
  assert.equal(evaluateAccountQuota({ quota: { weeklyUsedPct: 100, extraUsedPct: 10, extraLeft: '$5' } }).tier, 2);
  assert.equal(evaluateAccountQuota({}).tier, 3);
  assert.equal(evaluateAccountQuota({ quota: { weeklyUsedPct: 90 } }).tier, 4);
  assert.equal(evaluateAccountQuota({ quota: { weeklyUsedPct: 100, exhausted: true } }).tier, 9);

  const accounts = createMuseAccounts(root, { fetchImpl: async () => new Response('', { status: 404 }) });
  await accounts.ready;
  await accounts.importAccounts({
    mode: 'batch',
    batchText: [
      'A_LOW | hatch_sess=s1',
      'A_UNKNOWN | hatch_sess=s2',
      'A_EXTRA | hatch_sess=s3',
      'A_HEALTHY | hatch_sess=s4',
      'A_UNLIMITED | hatch_sess=s5'
    ].join('\n')
  });
  const byLabel = new Map((await accounts.list()).accounts.map(a => [a.label, a.id]));
  const futureReset = Math.floor(Date.now() / 1000) + 86400;
  await accounts.recordQuota(byLabel.get('A_LOW'), { weeklyUsedPct: 90 }, { ok: true });
  await accounts.recordOutcome(byLabel.get('A_UNKNOWN'), { ok: true, note: 'no quota yet' });
  await accounts.recordQuota(byLabel.get('A_EXTRA'), { weeklyUsedPct: 100, extraUsedPct: 10, extraLeft: '$5' }, { ok: true });
  await accounts.recordQuota(byLabel.get('A_HEALTHY'), { weeklyUsedPct: 30 }, { ok: true });
  await accounts.recordQuota(byLabel.get('A_UNLIMITED'), { unlimited: true }, { ok: true });

  // Exact weeklyResetAt cooldown check on exhausted account
  await accounts.recordQuota(byLabel.get('A_LOW'), { weeklyUsedPct: 100, weeklyResetAt: futureReset }, { ok: true });
  const lowAcc = (await accounts.list()).accounts.find(a => a.id === byLabel.get('A_LOW'));
  assert.equal(lowAcc.quotaCooldownUntil, futureReset + 60);

  // First acquire prefers Tier 0 (A_UNLIMITED)
  const first = await accounts.acquire();
  assert.equal(first.label, 'A_UNLIMITED');
  await accounts.release(first.id);

  // Gateway cooldown temporarily skips A_UNLIMITED in favor of Tier 1 (A_HEALTHY)
  await accounts.markGatewayCooldown(first.id, 120);
  const second = await accounts.acquire();
  assert.equal(second.label, 'A_HEALTHY');
  await accounts.release(second.id);
});


test('P0-01 & P1-09: Netscape 0-expiry session cookies, domain/path cookie isolation, and blank-label email privacy (P0-02)', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const mod = await import('../muse-accounts.mjs');
  const root = await mkdtemp(join(tmpdir(), 'muse-scope-privacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const futureExp = Math.floor(Date.now() / 1000) + 86400;
  const pastExp = Math.floor(Date.now() / 1000) - 600;
  const netscapeZero = [
    '# Netscape HTTP Cookie File',
    '#HttpOnly_.muse.ai\tTRUE\t/\tTRUE\t0\thatch_sess\tsess-session-zero',
    `.muse.ai\tTRUE\t/\tTRUE\t${pastExp}\tdead_tok\told`,
    `.facebook.com\tTRUE\t/\tTRUE\t0\tfb_sess\tfb-leak`
  ].join('\n');
  const parsedNet = mod.parseCookieInput(netscapeZero);
  assert.equal(parsedNet.cookies.hatch_sess, 'sess-session-zero');
  assert.equal(parsedNet.cookies.dead_tok, undefined);
  assert.equal(parsedNet.expiries.hatch_sess, undefined);
  assert.equal(parsedNet.entries.some(e => e.name === 'hatch_sess' && e.expires === undefined), true);

  const jwtPayload = Buffer.from(JSON.stringify({ email: 'secret_owner@gmail.com' })).toString('base64url');
  const fakeJwt = `eyJhbGciOiJub25lIn0.${jwtPayload}.sig`;
  const multiJson = JSON.stringify([
    { name: 'hatch_sess', value: 'sess-main', domain: '.muse.ai', path: '/', httpOnly: true, secure: true, expirationDate: futureExp },
    { name: 'id_token', value: fakeJwt, domain: 'muse.ai', path: '/', hostOnly: true, secure: true, expirationDate: futureExp },
    { name: 'sub_tok', value: 'only-other', domain: 'muse.ai', path: '/other', hostOnly: true, secure: true, expirationDate: futureExp },
    { name: 'fb_tok', value: 'fb-only', domain: '.facebook.com', path: '/', secure: true, expirationDate: futureExp },
    { name: 'dup_key', value: 'fb-val', domain: '.facebook.com', path: '/', secure: true, expirationDate: futureExp },
    { name: 'dup_key', value: 'other-val', domain: 'muse.ai', path: '/other', hostOnly: true, secure: true, expirationDate: futureExp },
    { name: 'dup_key', value: 'root-val', domain: '.muse.ai', path: '/', secure: true, expirationDate: futureExp }
  ]);

  const seenHeaders = [];
  const accounts = mod.createMuseAccounts(root, {
    fetchImpl: async (url, init = {}) => {
      seenHeaders.push({ url: String(url), cookie: init.headers?.Cookie || '' });
      if (String(url).includes('/api/session')) {
        return new Response(JSON.stringify({ status: 'assigned', vm_state: 'RUNNING' }), { status: 200 });
      }
      return new Response('<html></html>', { status: 200 });
    }
  });
  await accounts.ready;

  // Blank label must NOT fall back to extracted JWT email
  const imp = await accounts.importAccounts({ mode: 'single', label: '', cookieText: multiJson });
  const pubAcc = imp.accounts[0];
  assert.doesNotMatch(pubAcc.label, /secret_owner@gmail\.com/);
  assert.equal(pubAcc.detectedName, 'secret_owner@gmail.com');

  const rawAcc = await accounts.getInternal(pubAcc.id);
  assert.equal(rawAcc.cookie_entries.filter(e => e.name === 'dup_key').length, 3);

  const sessionCookies = mod.selectCookiesForUrl(rawAcc, 'https://muse.ai/api/session').map(e => `${e.name}=${e.value}`);
  assert.ok(sessionCookies.includes('hatch_sess=sess-main'));
  assert.ok(sessionCookies.includes('dup_key=root-val'));
  assert.ok(!sessionCookies.some(x => x.includes('fb-only') || x.includes('fb-val') || x.includes('only-other') || x.includes('other-val')));

  const otherCookies = mod.selectCookiesForUrl(rawAcc, 'https://muse.ai/other/page').map(e => `${e.name}=${e.value}`);
  assert.ok(otherCookies.includes('sub_tok=only-other'));
  assert.ok(otherCookies.includes('dup_key=other-val'));

  await accounts.renewSession(pubAcc.id);
  await accounts.fetchQuotaHttp(pubAcc.id);
  assert.ok(seenHeaders.length >= 2);
  for (const h of seenHeaders) {
    assert.match(h.cookie, /hatch_sess=sess-main/);
    assert.doesNotMatch(h.cookie, /fb-only|only-other|other-val|fb-val/);
  }
});

test('P1-01 & P1-02: weeklyResetAt exact boundary recovery and multi-account vs single-account gateway cooldown', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createMuseAccounts } = await import('../muse-accounts.mjs');
  const root = await mkdtemp(join(tmpdir(), 'muse-reset-clock-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let fakeNowMs = 1_800_000_000_000; // fixed baseline epoch ms
  const accounts = createMuseAccounts(root, {
    fetchImpl: async () => new Response('', { status: 404 }),
    now: () => fakeNowMs
  });
  await accounts.ready;
  const imp = await accounts.importAccounts({ mode: 'single', label: 'ResetTest', cookieText: 'hatch_sess=reset-1' });
  const aid = imp.accounts[0].id;
  const t0 = Math.floor(fakeNowMs / 1000);
  const resetAt = t0 + 3600; // 1 hour later (< 6h runtime fallback)

  await accounts.recordQuota(aid, { weeklyUsedPct: 100, weeklyResetAt: resetAt }, { ok: true });
  let pub = await accounts.getPublic(aid);
  assert.equal(pub.quotaCooldownUntil, resetAt + 60);
  assert.equal(pub.quotaExhausted, true);
  await assert.rejects(() => accounts.acquire(), err => err?.code === 'muse_quota_exhausted');

  // Exactly at resetAt: still in 60s buffer
  fakeNowMs = resetAt * 1000;
  pub = await accounts.getPublic(aid);
  assert.equal(pub.quotaCooldownUntil, resetAt + 60);
  assert.equal(pub.quotaExhausted, true);

  // 1 second after 60s buffer: must recover without falling back to checkedAt + 12h
  fakeNowMs = (resetAt + 61) * 1000;
  pub = await accounts.getPublic(aid);
  assert.equal(pub.quotaCooldownUntil, null);
  assert.equal(pub.quotaExhausted, false);
  const acqAfterReset = await accounts.acquire();
  assert.equal(acqAfterReset.id, aid);
  await accounts.release(aid);

  // Single-account pool + bound thread remain usable during gateway cooldown (deprioritization policy)
  accounts.markGatewayCooldown(aid, 120);
  const singleAuto = await accounts.acquire();
  assert.equal(singleAuto.id, aid);
  await accounts.release(aid);
  const boundPick = await accounts.acquire({ accountId: aid });
  assert.equal(boundPick.id, aid);
  await accounts.release(aid);
});

test('P2-02: extension popup copyText fallback updates textarea before execCommand when switching JSON to header', async () => {
  const vm = await import('node:vm');
  const { readFile } = await import('node:fs/promises');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const baseDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension');
  const cookieSrc = await readFile(join(baseDir, 'cookie.js'), 'utf8');
  const popupSrc = await readFile(join(baseDir, 'popup.js'), 'utf8');

  const elements = new Map();
  const makeEl = id => {
    const handlers = {};
    const el = {
      id,
      value: '',
      textContent: '',
      className: '',
      disabled: false,
      focus() {},
      select() {},
      addEventListener(ev, fn) { (handlers[ev] ||= []).push(fn); },
      async click() { for (const fn of handlers.click || []) await fn(); }
    };
    elements.set(`#${id}`, el);
    return el;
  };
  const outEl = makeEl('out');
  const copyBtn = makeEl('copy');
  const copyJsonBtn = makeEl('copy-json');
  makeEl('reload');
  makeEl('state');
  makeEl('meta');

  let copiedViaExec = null;
  const ctx = vm.createContext({
    URL, encodeURIComponent, decodeURIComponent, JSON, setTimeout,
    document: {
      getElementById: id => elements.get(`#${id}`) || null,
      execCommand: cmd => {
        if (cmd === 'copy') { copiedViaExec = outEl.value; return true; }
        return false;
      }
    },
    navigator: {
      clipboard: { writeText: async () => { throw new Error('blocked'); } }
    },
    chrome: {
      tabs: { query: async () => [{ id: 1 }] },
      cookies: {
        getAllCookieStores: async () => [{ id: 's1', tabIds: [1] }],
        getAll: async () => [{ name: 'hatch_sess', value: 'ext-v1', domain: '.muse.ai', path: '/', secure: true, httpOnly: true, expirationDate: Math.floor(Date.now() / 1000) + 86400 }]
      }
    }
  });
  ctx.globalThis = ctx;
  vm.runInContext(cookieSrc, ctx);
  vm.runInContext(popupSrc, ctx);
  await new Promise(r => setTimeout(r, 20));

  await copyJsonBtn.click();
  assert.ok(copiedViaExec.startsWith('['));
  await copyBtn.click();
  assert.equal(copiedViaExec, 'hatch_sess=ext-v1');
  assert.equal(outEl.value, 'hatch_sess=ext-v1');
});


test('recheck P0-01 & P1-01: full cookie lifecycle fidelity and runtime exhaustion / >14d reset cooldown', async t => {
  const vm = await import('node:vm');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const mod = await import('../muse-accounts.mjs');
  const root = await mkdtemp(join(tmpdir(), 'muse-recheck-acc-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. P0-01 extension export -> import -> rename/toggle -> single-line rotation -> revocation -> restart
  const extPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'cookie.js');
  const extSrc = await readFile(extPath, 'utf8');
  const ctx = vm.createContext({ URL, encodeURIComponent, decodeURIComponent, JSON });
  ctx.globalThis = ctx;
  vm.runInContext(extSrc, ctx);
  const futureExp = Math.floor(Date.now() / 1000) + 86400;
  const sum = ctx.MuseCookie.summarize([
    { name: 'hatch_sess', value: 's-root', domain: '.muse.ai', path: '/', httpOnly: true, secure: true, hostOnly: false, expirationDate: futureExp },
    { name: 'hatch_vml', value: 'vml-api', domain: 'muse.ai', path: '/api', httpOnly: true, secure: true, hostOnly: true, expirationDate: futureExp },
    { name: 'hatch_vml', value: 'vml-root', domain: '.muse.ai', path: '/', httpOnly: false, secure: true, hostOnly: false, expirationDate: futureExp },
    { name: 'fb_leak', value: 'skip', domain: '.facebook.com', path: '/', secure: true, expirationDate: futureExp }
  ]);
  const exportedArr = JSON.parse(sum.json);
  assert.equal(exportedArr.filter(c => c.name === 'hatch_vml').length, 2);

  let mode = 'idle';
  const sentCookies = [];
  const fetchMock = async (url, init = {}) => {
    sentCookies.push({ url: String(url), cookie: init.headers?.Cookie || '' });
    if (String(url).includes('/api/session')) {
      const headers = new Headers();
      if (mode === 'rotate-revoke') {
        headers.append('set-cookie', 'hatch_sess=sess-new; Domain=muse.ai; Path=/; HttpOnly; Secure');
        headers.append('set-cookie', 'hatch_gw=; Max-Age=0; Domain=muse.ai; Path=/');
      }
      return new Response(JSON.stringify({ status: 'assigned', vm_state: 'RUNNING' }), { status: 200, headers });
    }
    return new Response('<html></html>', { status: 200 });
  };

  let accounts = mod.createMuseAccounts(root, { fetchImpl: fetchMock });
  await accounts.ready;
  const aid1 = (await accounts.importAccounts({ mode: 'single', label: 'DualPath', cookieText: sum.json })).accounts[0].id;
  await accounts.updateAccount(aid1, { label: 'RenamedOnly' });
  await accounts.updateAccount(aid1, { enabled: false });
  await accounts.updateAccount(aid1, { enabled: true });

  const afterEdit = await accounts.getInternal(aid1);
  assert.equal(afterEdit.cookie_entries.filter(e => e.name === 'hatch_vml').length, 2);
  const rootPair = mod.selectCookiesForUrl(afterEdit, 'https://muse.ai/').map(e => `${e.name}=${e.value}`);
  const apiPair = mod.selectCookiesForUrl(afterEdit, 'https://muse.ai/api/session').map(e => `${e.name}=${e.value}`);
  assert.ok(rootPair.includes('hatch_vml=vml-root'));
  assert.ok(!rootPair.includes('hatch_vml=vml-api'));
  assert.ok(apiPair.includes('hatch_vml=vml-api') && apiPair.includes('hatch_vml=vml-root'));

  // Single-line import + rotation with Domain=muse.ai + Max-Age=0 revocation
  const aid2 = (await accounts.importAccounts({ mode: 'single', label: 'SingleLine', cookieText: 'hatch_sess=sess-old; hatch_gw=gw-old' })).accounts.find(a => a.label === 'SingleLine').id;
  assert.notEqual(aid2, aid1);
  assert.equal((await accounts.getInternal(aid2)).cookies.hatch_gw, 'gw-old');
  mode = 'rotate-revoke';
  sentCookies.length = 0;
  await accounts.renewSession(aid2, { force: true });
  sentCookies.length = 0;
  await accounts.fetchQuotaHttp(aid2);
  assert.equal(sentCookies.length >= 1, true);
  for (const req of sentCookies) {
    assert.match(req.cookie, /hatch_sess=sess-new/);
    assert.doesNotMatch(req.cookie, /sess-old/);
    assert.doesNotMatch(req.cookie, /hatch_gw/);
  }
  // Reload from disk verifies persistence of entries & revocation
  accounts = mod.createMuseAccounts(root, { fetchImpl: fetchMock });
  await accounts.ready;
  const reloaded2 = await accounts.getInternal(aid2);
  assert.equal(reloaded2.cookies.hatch_sess, 'sess-new');
  assert.equal(reloaded2.cookies.hatch_gw, undefined);
  assert.equal(reloaded2.cookie_entries.filter(e => e.name === 'hatch_sess').length, 1);

  // 2. P1-01 uncovered runtime exhaustion & >14d abnormal reset scenarios
  const clkRoot = await mkdtemp(join(tmpdir(), 'muse-recheck-p101-'));
  t.after(() => rm(clkRoot, { recursive: true, force: true }));
  let fakeNowMs = 1_800_000_000_000;
  const clkAcc = mod.createMuseAccounts(clkRoot, { fetchImpl: async () => new Response('', { status: 404 }), now: () => fakeNowMs });
  await clkAcc.ready;
  const aRuntime = (await clkAcc.importAccounts({ mode: 'single', label: 'RT', cookieText: 'hatch_sess=rt-1' })).accounts.find(a => a.label === 'RT').id;
  const aAbnormal = (await clkAcc.importAccounts({ mode: 'single', label: 'ABN', cookieText: 'hatch_sess=abn-1' })).accounts.find(a => a.label === 'ABN').id;

  const t0 = Math.floor(fakeNowMs / 1000);
  // Scenario A: probed 20% with 1h resetAt, then runtime exhausted at t0+60
  await clkAcc.recordQuota(aRuntime, { weeklyUsedPct: 20, weeklyResetAt: t0 + 3600 }, { ok: true });
  fakeNowMs = (t0 + 60) * 1000;
  await clkAcc.markQuotaExhausted(aRuntime, { note: 'runtime depleted' });
  let pubRt = await clkAcc.getPublic(aRuntime);
  assert.equal(pubRt.quotaExhausted, true);
  assert.equal(pubRt.quotaCooldownUntil, t0 + 3660);

  // Scenario B: probed 100% with 21d resetAt (> 14d trusted window) must STILL cool down using fallback
  await clkAcc.recordQuota(aAbnormal, { weeklyUsedPct: 100, weeklyResetAt: t0 + 21 * 86400 }, { ok: true });
  const pubAbn = await clkAcc.getPublic(aAbnormal);
  assert.equal(pubAbn.quotaExhausted, true);
  assert.ok(pubAbn.quotaCooldownUntil > t0 + 60);

  // Both exhausted -> acquire rejects; advance past aRuntime's resetAt+60 -> aRuntime recovers!
  await assert.rejects(() => clkAcc.acquire(), err => err?.code === 'muse_quota_exhausted');
  fakeNowMs = (t0 + 3661) * 1000;
  pubRt = await clkAcc.getPublic(aRuntime);
  assert.equal(pubRt.quotaExhausted, false);
  const picked = await clkAcc.acquire();
  assert.equal(picked.id, aRuntime);
  await clkAcc.release(aRuntime);
});

test('review-3 P0-01, P1-03 & P1-01: extension path separation, RFC6265 HTTP Set-Cookie, discovery GET cookies, browser snapshotKind & un-timestamped legacy cooldown', async t => {
  const { readFile, writeFile } = await import('node:fs/promises');
  const { default: vm } = await import('node:vm');
  const mod = await import('../muse-accounts.mjs');
  const root = await tempRoot(t, 'muse-review3-');

  // P0-01a: extension single-line filters to target path /api/session & flags multi-path
  const cookieJs = await readFile(new URL('../extension/cookie.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ URL, encodeURIComponent, decodeURIComponent, JSON });
  ctx.globalThis = ctx;
  vm.runInContext(cookieJs, ctx);
  const futureExp = Math.floor(Date.now() / 1000) + 86400;
  const multiSum = ctx.MuseCookie.summarize([
    { name: 'hatch_sess', value: 'wrong-other', domain: 'muse.ai', path: '/other', httpOnly: true, secure: true, hostOnly: true, expirationDate: futureExp },
    { name: 'hatch_sess', value: 'right-root', domain: '.muse.ai', path: '/', httpOnly: true, secure: true, hostOnly: false, expirationDate: futureExp },
    { name: 'hatch_vml', value: 'vml-api', domain: 'muse.ai', path: '/api', httpOnly: true, secure: true, hostOnly: true, expirationDate: futureExp },
    { name: 'hatch_vml', value: 'vml-root', domain: '.muse.ai', path: '/', httpOnly: false, secure: true, hostOnly: false, expirationDate: futureExp }
  ]);
  assert.equal(multiSum.hasMultiPathSameName, true);
  assert.match(multiSum.header, /hatch_sess=right-root/);
  assert.doesNotMatch(multiSum.header, /wrong-other/);
  assert.match(multiSum.header, /hatch_vml=vml-api/);
  assert.equal(JSON.parse(multiSum.json).length, 4);

  // P0-01b + P1-03: RFC6265 default-path (/api), Expires=past + Max-Age=3600 precedence, ordered set->revoke, and discovery GET Set-Cookie
  const discoveredId = '0123456789abcdef0123456789abcdef01234567';
  const reqLog = [];
  let r3NowMs = 1_850_000_000_000;
  const subPayload = '1:{"subscription":{"tier":{"name":"Pro"},"usage":{"percentUsed":12,"resetsAt":1850086400}}}\n';
  const fetchMock = async (url, init = {}) => {
    const s = String(url);
    reqLog.push({ url: s, method: init.method || 'GET', action: init.headers?.['next-action'] || '', cookie: init.headers?.Cookie || '' });
    const h = new Headers();
    if (s.includes('/api/session')) {
      // No Path attr -> RFC6265 default-path for /api/session is /api!
      h.append('set-cookie', 'hatch_vml=api-only-vml; Secure; HttpOnly');
      // Expired Expires overridden by positive Max-Age=3600!
      h.append('set-cookie', 'hatch_sess=keep-maxage; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=3600; HttpOnly; Secure');
      // Ordered ops within same response: set then revoke -> must NOT restore!
      h.append('set-cookie', 'temp_tok=abc; Path=/; Secure');
      h.append('set-cookie', 'temp_tok=; Max-Age=0; Path=/');
      return new Response(JSON.stringify({ status: 'assigned', vm_state: 'RUNNING' }), { status: 200, headers: h });
    }
    if (init.method === 'POST' && init.headers?.['next-action'] === discoveredId) {
      return new Response(subPayload, { status: 200, headers: h });
    }
    if (s === 'https://muse.ai/' && (!init.method || init.method === 'GET')) {
      h.append('set-cookie', 'home_rot=from-home; Path=/; Secure');
      return new Response('<html><script src="/_next/static/chunk-r3.js"></script></html>', { status: 200, headers: h });
    }
    if (s.includes('/_next/static/chunk-r3.js')) {
      h.append('set-cookie', 'js_rot=from-js; Path=/; Secure');
      return new Response(`createServerReference("${discoveredId}",a,b,c,"fetchSubscriptionAction")`, { status: 200, headers: h });
    }
    if (init.method === 'POST') {
      return new Response('', { status: 500, headers: h });
    }
    return new Response('', { status: 404 });
  };

  let accs = mod.createMuseAccounts(root, { fetchImpl: fetchMock, now: () => r3NowMs });
  await accs.ready;
  const aid = (await accs.importAccounts({ mode: 'single', label: 'RFC', cookieText: 'hatch_sess=init; hatch_gw=gw-init' })).accounts[0].id;
  await accs.renewSession(aid, { force: true });
  let cur = await accs.getInternal(aid);
  assert.equal(cur.cookies.hatch_sess, 'keep-maxage');
  assert.equal(cur.cookies.temp_tok, undefined);
  assert.equal(mod.selectCookiesForUrl(cur, 'https://muse.ai/').some(c => c.value === 'api-only-vml'), false);
  assert.equal(mod.selectCookiesForUrl(cur, 'https://muse.ai/api/session').some(c => c.value === 'api-only-vml'), true);

  // Trigger discoverSubActionIdHttp via fetchQuotaHttp & apply rotatedOps via recordOutcome
  reqLog.length = 0;
  const qRes = await accs.fetchQuotaHttp(aid);
  assert.equal(qRes.ok, true);
  assert.ok(Array.isArray(qRes.rotatedOps) && qRes.rotatedOps.length >= 2);
  await accs.recordOutcome(aid, { ok: true, rotatedOps: qRes.rotatedOps });
  const finalPost = reqLog.filter(r => r.method === 'POST' && r.action === discoveredId).at(-1);
  assert.match(finalPost.cookie, /home_rot=from-home/);
  assert.match(finalPost.cookie, /js_rot=from-js/);

  // P1-03 snapshotKind: partial keeps omitted cookie, failed leaves intact, complete prunes removed cookie
  await accs.recordOutcome(aid, {
    ok: true,
    rotatedEntries: [{ name: 'hatch_sess', value: 'keep-maxage', domain: 'muse.ai', path: '/', hostOnly: true }],
    rotatedCookiesSnapshotKind: 'partial'
  });
  assert.equal((await accs.getInternal(aid)).cookies.hatch_gw, 'gw-init');
  await accs.recordOutcome(aid, {
    ok: true,
    rotatedEntries: [],
    rotatedCookiesSnapshotKind: 'failed'
  });
  assert.equal((await accs.getInternal(aid)).cookies.hatch_sess, 'keep-maxage');
  await accs.recordOutcome(aid, {
    ok: true,
    rotatedEntries: [{ name: 'hatch_sess', value: 'keep-maxage', domain: 'muse.ai', path: '/', hostOnly: true }],
    rotatedCookiesSnapshotKind: 'complete'
  });
  assert.equal((await accs.getInternal(aid)).cookies.hatch_gw, undefined);

  // P1-01: Legacy exhausted account missing BOTH quota.checkedAt AND weeklyResetAt & even checked_at/created_at must anchor cleanly and expire after 12h + across restarts
  const legRoot = await tempRoot(t, 'muse-r3-p101-');
  await mkdir(join(legRoot, 'muse'), { recursive: true });
  const tStart = 1_860_000_000;
  await writeFile(join(legRoot, 'muse', 'accounts.json'), JSON.stringify({
    version: 1,
    accounts: [{
      id: 'macc_111122223333',
      label: 'LegacyExhaustedNoTs',
      enabled: true,
      ok: true,
      cookies: { hatch_sess: 'leg-sess' },
      cookies_exp: {},
      cookie_meta: {},
      quota: { plan: 'Pro', weeklyUsedPct: 100, exhausted: true }
    }]
  }));
  let legNowMs = tStart * 1000;
  let legAcc = mod.createMuseAccounts(legRoot, { fetchImpl: async () => new Response('', { status: 404 }), now: () => legNowMs });
  await legAcc.ready;
  let legPub = await legAcc.getPublic('macc_111122223333');
  assert.equal(legPub.quotaExhausted, true);
  assert.equal(legPub.quotaCooldownUntil, tStart + 12 * 3600);

  // Advance 48h and restart instance -> anchor must NOT slide forever!
  legNowMs = (tStart + 48 * 3600) * 1000;
  legAcc = mod.createMuseAccounts(legRoot, { fetchImpl: async () => new Response('', { status: 404 }), now: () => legNowMs });
  await legAcc.ready;
  legPub = await legAcc.getPublic('macc_111122223333');
  assert.equal(legPub.quotaExhausted, false);
  const acquiredLeg = await legAcc.acquire();
  assert.equal(acquiredLeg.id, 'macc_111122223333');
  await legAcc.release('macc_111122223333');
});

test('review-4 P0-01, P1-01 & P1-03: restricted-scope JSON warning, 30d old exhausted import cooldown & busy/cookie_rev snapshot protection', async t => {
  const { readFile } = await import('node:fs/promises');
  const { default: vm } = await import('node:vm');
  const mod = await import('../muse-accounts.mjs');

  // P0-01: uniquely named /api cookie still flags hasRestrictedScope & recommendJson
  const cookieJs = await readFile(new URL('../extension/cookie.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ URL, encodeURIComponent, decodeURIComponent, JSON });
  ctx.globalThis = ctx;
  vm.runInContext(cookieJs, ctx);
  const futureExp = Math.floor(Date.now() / 1000) + 86400;
  const restrictedSum = ctx.MuseCookie.summarize([
    { name: 'hatch_sess', value: 's-root', domain: 'muse.ai', path: '/', httpOnly: true, secure: true, hostOnly: true, expirationDate: futureExp },
    { name: 'api_gate', value: 'only-api', domain: 'muse.ai', path: '/api', httpOnly: true, secure: true, hostOnly: true, expirationDate: futureExp }
  ]);
  assert.equal(restrictedSum.hasMultiPathSameName, false);
  assert.equal(restrictedSum.hasRestrictedScope, true);
  assert.equal(restrictedSum.recommendJson, true);
  const plainSum = ctx.MuseCookie.summarize([
    { name: 'hatch_sess', value: 's-root', domain: 'muse.ai', path: '/', httpOnly: true, secure: true, hostOnly: true, expirationDate: futureExp }
  ]);
  assert.equal(plainSum.recommendJson, false);

  // P1-01: 30-day-old account with weeklyResetAt=now+3600 and missing quota.checkedAt must NOT skip cooldown
  const p1Root = await tempRoot(t, 'muse-r4-p101-');
  let nowMs = 1_880_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  let p1Accs = mod.createMuseAccounts(p1Root, { fetchImpl: async () => new Response('', { status: 404 }), now: () => nowMs });
  await p1Accs.ready;
  const imp = await p1Accs.importAccounts({
    mode: 'muse2api_json',
    accounts: [
      {
        label: 'OldWithCheckedAt',
        created_at: nowSec - 30 * 86400,
        checked_at: nowSec - 60,
        cookies: { hatch_sess: 'old-checked-sess' },
        quota: { plan: 'Pro', weeklyUsedPct: 100, weeklyResetAt: nowSec + 3600 }
      },
      {
        label: 'OldNoCheckedAt',
        created_at: nowSec - 30 * 86400,
        cookies: { hatch_sess: 'old-no-checked-sess' },
        quota: { plan: 'Pro', weeklyUsedPct: 100, weeklyResetAt: nowSec + 3600 }
      }
    ]
  });
  const idWithChecked = imp.accounts.find(a => a.label === 'OldWithCheckedAt').id;
  const idNoChecked = imp.accounts.find(a => a.label === 'OldNoCheckedAt').id;
  assert.equal((await p1Accs.getPublic(idWithChecked)).quotaExhausted, true);
  assert.equal((await p1Accs.getPublic(idNoChecked)).quotaExhausted, true);
  await assert.rejects(() => p1Accs.acquire({ accountId: idWithChecked }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => p1Accs.acquire({ accountId: idNoChecked }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => p1Accs.acquire(), err => err?.code === 'muse_quota_exhausted');

    // Persist across restart & recover at resetAt + 61
  p1Accs = mod.createMuseAccounts(p1Root, { fetchImpl: async () => new Response('', { status: 404 }), now: () => nowMs });
  await p1Accs.ready;
  await assert.rejects(() => p1Accs.acquire(), err => err?.code === 'muse_quota_exhausted');
  nowMs = (nowSec + 3661) * 1000;
  const recovered = await p1Accs.acquire();
  assert.ok([idWithChecked, idNoChecked].includes(recovered.id));
  await p1Accs.release(recovered.id);

  // P1-03: busy import guard (409) & cookie_rev stale complete snapshot vs normal revoke/failed/restart
  const p3Root = await tempRoot(t, 'muse-r4-p103-');
  let p3Accs = mod.createMuseAccounts(p3Root, { fetchImpl: async () => new Response('', { status: 404 }) });
  await p3Accs.ready;
  const baseImp = await p3Accs.importAccounts({ mode: 'single', label: 'BusyTarget', cookieText: 'hatch_sess=busy-sess; hatch_gw=gw-1' });
  const aid = baseImp.accounts[0].id;
  const leased = await p3Accs.acquire({ accountId: aid });
  const staleRev = leased.cookie_rev;

  await assert.rejects(
    () => p3Accs.importAccounts({ mode: 'single', label: 'BusyTarget', cookieText: 'hatch_sess=busy-sess; admin_added=1' }),
    err => err?.status === 409 && err?.code === 'account_busy'
  );
  await assert.rejects(
    () => p3Accs.importAccounts({ mode: 'batch', batchText: 'BusyTarget | hatch_sess=busy-sess; admin_added=1' }),
    err => err?.status === 409 && err?.code === 'account_busy'
  );
  p3Accs.release(aid);

  // Now admin re-imports (increments cookie_rev and adds admin_added=from-admin)
  await p3Accs.importAccounts({ mode: 'single', label: 'BusyTarget', cookieText: 'hatch_sess=busy-sess; admin_added=from-admin' });
  const afterReimport = await p3Accs.getInternal(aid);
  assert.equal(afterReimport.cookie_rev, staleRev + 1);
  assert.equal(afterReimport.cookies.admin_added, 'from-admin');

  // Stale complete snapshot carrying staleRev must NOT erase admin_added!
  await p3Accs.recordOutcome(aid, {
    ok: true,
    rotatedEntries: [{ name: 'hatch_sess', value: 'busy-sess', domain: 'muse.ai', path: '/', hostOnly: true }],
    rotatedCookiesSnapshotKind: 'complete',
    expectedCookieRev: staleRev
  });
  assert.equal((await p3Accs.getInternal(aid)).cookies.admin_added, 'from-admin');

  // Matching cookie_rev complete snapshot prunes legitimately removed cookies; failed preserves all; restart persists
  await p3Accs.recordOutcome(aid, {
    ok: true,
    rotatedEntries: [
      { name: 'hatch_sess', value: 'busy-sess', domain: 'muse.ai', path: '/', hostOnly: true },
      { name: 'admin_added', value: 'from-admin', domain: 'muse.ai', path: '/', hostOnly: true }
    ],
    rotatedCookiesSnapshotKind: 'complete',
    expectedCookieRev: afterReimport.cookie_rev
  });
  assert.equal((await p3Accs.getInternal(aid)).cookies.hatch_gw, undefined);
  assert.equal((await p3Accs.getInternal(aid)).cookies.admin_added, 'from-admin');

  await p3Accs.recordOutcome(aid, {
    ok: true,
    rotatedEntries: [],
    rotatedCookiesSnapshotKind: 'failed',
    expectedCookieRev: afterReimport.cookie_rev
  });
  p3Accs = mod.createMuseAccounts(p3Root, { fetchImpl: async () => new Response('', { status: 404 }) });
  await p3Accs.ready;
  assert.equal((await p3Accs.getInternal(aid)).cookies.admin_added, 'from-admin');
});

test('review-5 P1-01, P1-03 & ms checked_at: re-importing exhausted session preserves cooldown, import-first write race & millisecond timestamps', async t => {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const mod = await import('../muse-accounts.mjs');

  // 1. P1-01: Re-importing the same exhausted session (muse2api_json with/without checked_at, single & batch) must NOT wipe exhaustion
  const r5P1Root = await tempRoot(t, 'muse-r5-p101-');
  let nowMs = 1_890_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const mkStore = root => mod.createMuseAccounts(root, { fetchImpl: async () => new Response('', { status: 404 }), now: () => nowMs });
  let store = mkStore(r5P1Root);
  await store.ready;

  const payload = {
    mode: 'muse2api_json',
    accounts: [
      {
        label: 'ExhaustedNoChecked',
        created_at: nowSec - 30 * 86400,
        cookies: { hatch_sess: 'r5-ex-no-ts' },
        quota: { plan: 'Pro', weeklyUsedPct: 100, weeklyResetAt: nowSec + 3600 }
      },
      {
        label: 'ExhaustedWithChecked',
        created_at: nowSec - 30 * 86400,
        checked_at: nowSec - 60,
        cookies: { hatch_sess: 'r5-ex-with-ts' },
        quota: { plan: 'Pro', weeklyUsedPct: 100, weeklyResetAt: nowSec + 3600, checkedAt: nowSec - 60 }
      }
    ]
  };

  const firstImp = await store.importAccounts(payload);
  assert.equal(firstImp.added, 2);
  const idNoTs = firstImp.accounts.find(a => a.label === 'ExhaustedNoChecked').id;
  const idWithTs = firstImp.accounts.find(a => a.label === 'ExhaustedWithChecked').id;
  await assert.rejects(() => store.acquire({ accountId: idNoTs }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => store.acquire({ accountId: idWithTs }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => store.acquire(), err => err?.code === 'muse_quota_exhausted');

  // Re-import the EXACT same muse2api_json payload -> updated: 2, quota MUST remain exhausted
  const secondImp = await store.importAccounts(payload);
  assert.equal(secondImp.updated, 2);
  assert.equal((await store.getPublic(idNoTs)).quotaExhausted, true);
  assert.equal((await store.getPublic(idWithTs)).quotaExhausted, true);
  assert.ok((await store.getPublic(idNoTs)).quota?.exhausted);
  assert.ok((await store.getPublic(idWithTs)).quota?.exhausted);

  // Re-import same session via single & batch without quota fields -> still keeps active exhaustion
  await store.importAccounts({ mode: 'single', label: 'ExhaustedNoChecked', cookieText: 'hatch_sess=r5-ex-no-ts; extra_c=1' });
  await store.importAccounts({ mode: 'batch', batchText: 'ExhaustedWithChecked | hatch_sess=r5-ex-with-ts; extra_b=1' });
  assert.equal((await store.getPublic(idNoTs)).quotaExhausted, true);
  assert.equal((await store.getPublic(idWithTs)).quotaExhausted, true);

  // Restart and verify both bound and automatic dispatch remain blocked
  store = mkStore(r5P1Root);
  await store.ready;
  assert.equal((await store.getPublic(idNoTs)).quotaExhausted, true);
  assert.equal((await store.getPublic(idWithTs)).quotaExhausted, true);
  await assert.rejects(() => store.acquire({ accountId: idNoTs }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => store.acquire({ accountId: idWithTs }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => store.acquire(), err => err?.code === 'muse_quota_exhausted');

  // Re-import with a strictly newer trusted quota check showing recovered usage -> merges by timestamp and dispatches
  await store.importAccounts({
    mode: 'muse2api_json',
    accounts: [{
      label: 'ExhaustedWithChecked',
      checked_at: nowSec - 5,
      cookies: { hatch_sess: 'r5-ex-with-ts' },
      quota: { plan: 'Pro', weeklyUsedPct: 15, checkedAt: nowSec - 5 }
    }]
  });
  assert.equal((await store.getPublic(idWithTs)).quotaExhausted, false);
  const picked = await store.acquire();
  assert.equal(picked.id, idWithTs);
  store.release(picked.id);

  // Genuinely replacing hatch_sess via updateAccount clears old session exhaustion
  await store.updateAccount(idNoTs, { cookieText: 'hatch_sess=r5-brand-new-session' });
  assert.equal((await store.getPublic(idNoTs)).quotaExhausted, false);

  // 2. P1-03: Import starts FIRST (before disk write settles) vs concurrent lease & queued stale snapshot (rev 0)
  const r5P3Root = await tempRoot(t, 'muse-r5-p103-');
  let p3 = mkStore(r5P3Root);
  await p3.ready;
  const seed = await p3.importAccounts({ mode: 'single', label: 'RaceAcc', cookieText: 'hatch_sess=race-sess; old_only=1' });
  const raceId = seed.accounts[0].id;
  const snapBefore = await p3.getInternal(raceId);
  assert.equal(snapBefore.cookie_rev, 0);

  // Queue importAccounts AND immediately attempt withAccountLease + stale recordQuota(expectedCookieRev: 0) before import finishes writing
  const pImport = p3.importAccounts({ mode: 'single', label: 'RaceAcc', cookieText: 'hatch_sess=race-sess; imported_new=keep-me' });
  const pLeaseDuringImport = p3.withAccountLease(raceId, async () => 'unexpected').then(
    () => ({ status: 200 }),
    err => ({ status: err?.status, code: err?.code })
  );
  const pStaleWriteQueued = p3.recordQuota(raceId, { plan: 'Pro', weeklyUsedPct: 30 }, {
    ok: true,
    rotatedEntries: [{ name: 'hatch_sess', value: 'race-sess', domain: 'muse.ai', path: '/', hostOnly: true }],
    rotatedCookiesSnapshotKind: 'complete',
    expectedCookieRev: 0
  });

  const [impDone, leaseDuring] = await Promise.all([pImport, pLeaseDuringImport, pStaleWriteQueued]);
  assert.equal(impDone.updated, 1);
  assert.equal(leaseDuring.status, 409);
  assert.equal(leaseDuring.code, 'account_busy');

  const memAfter = await p3.getInternal(raceId);
  assert.equal(memAfter.cookie_rev, 1);
  assert.equal(memAfter.cookies.imported_new, 'keep-me');
  assert.equal(memAfter.quota?.weeklyUsedPct, 30);

  const diskJson = JSON.parse(await readFile(join(r5P3Root, 'muse', 'accounts.json'), 'utf8'));
  const diskAcc = diskJson.accounts.find(a => a.id === raceId);
  assert.equal(diskAcc.cookie_rev, 1);
  assert.equal(diskAcc.cookies.imported_new, 'keep-me');

  // Restart & verify new cookie survived on disk
  p3 = mkStore(r5P3Root);
  await p3.ready;
  const restarted = await p3.getInternal(raceId);
  assert.equal(restarted.cookie_rev, 1);
  assert.equal(restarted.cookies.imported_new, 'keep-me');

  // 3. Extra compatibility: millisecond checked_at / quota.checkedAt normalizes to seconds & recovers after 48h
  const msRoot = await tempRoot(t, 'muse-r5-msts-');
  let msClock = 1_895_000_000_000;
  let msAccs = mod.createMuseAccounts(msRoot, { fetchImpl: async () => new Response('', { status: 404 }), now: () => msClock });
  await msAccs.ready;
  const msImp = await msAccs.importAccounts({
    mode: 'muse2api_json',
    accounts: [{
      label: 'LegacyMsChecked',
      checked_at: msClock - 60_000,
      cookies: { hatch_sess: 'ms-checked-sess' },
      quota: { plan: 'Pro', weeklyUsedPct: 100, checkedAt: msClock - 60_000 }
    }]
  });
  const msId = msImp.accounts[0].id;
  const msPub0 = await msAccs.getPublic(msId);
  assert.equal(msPub0.checkedAt, Math.floor((msClock - 60_000) / 1000));
  assert.equal(msPub0.quotaExhausted, true);

  msClock += 48 * 3600 * 1000;
  msAccs = mod.createMuseAccounts(msRoot, { fetchImpl: async () => new Response('', { status: 404 }), now: () => msClock });
  await msAccs.ready;
  assert.equal((await msAccs.getPublic(msId)).quotaExhausted, false);
  const msLeased = await msAccs.acquire();
  assert.equal(msLeased.id, msId);
  msAccs.release(msId);
});

test('re-importing changed labels or enabled state invalidates stale account edits', async t => {
  const mod = await import('../muse-accounts.mjs');
  const nowMs = 1_896_000_000_000;

  // P2-08: Re-importing existing session with changed label/enabled bumps revision so stale edit returns 409.
  const accs3 = mod.createMuseAccounts(await tempRoot(t, 'muse-p208-'), { fetchImpl: async () => new Response('', { status: 404 }), now: () => nowMs });
  await accs3.ready;
  const imp3 = await accs3.importAccounts({
    mode: 'muse2api_json',
    accounts: [{ label: 'OriginalLabel', enabled: true, cookies: { hatch_sess: 'rev-test-sess' } }]
  });
  const revId = imp3.accounts[0].id;
  assert.equal(imp3.accounts[0].revision, 0);
  const reimp = await accs3.importAccounts({
    mode: 'muse2api_json',
    accounts: [{ label: 'UpdatedByImport', enabled: true, cookies: { hatch_sess: 'rev-test-sess' } }]
  });
  const updatedAcc = reimp.accounts.find(a => a.id === revId);
  assert.equal(updatedAcc.label, 'UpdatedByImport');
  assert.equal(updatedAcc.revision, 1);
  await assert.rejects(
    accs3.updateAccount(revId, { label: 'StaleEdit', expectedRevision: 0 }),
    err => err.status === 409 && err.code === 'revision_conflict'
  );
  assert.equal((await accs3.getPublic(revId)).label, 'UpdatedByImport');
});

test('cookie changes on import advance the account revision while identical imports and keepalive do not', async t => {
  const mod = await import('../muse-accounts.mjs');
  const nowMs = 1_896_100_000_000;

  // P2-08: Cookie-only re-import (same label & enabled) bumps revision; identical re-import & keepalive do not.
  const p208Root = await tempRoot(t, 'muse-p208-cookie-only-');
  let keepaliveCalled = false;
  const keepaliveFetch = async () => {
    keepaliveCalled = true;
    return new Response(JSON.stringify({ status: 'assigned', vm_state: 'RUNNING' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const accsRev = mod.createMuseAccounts(p208Root, { fetchImpl: keepaliveFetch, now: () => nowMs });
  await accsRev.ready;
  const impRev = await accsRev.importAccounts({
    mode: 'muse2api_json',
    accounts: [{ label: 'SameLabel', enabled: true, cookies: { hatch_sess: 'same-sess', cf_clearance: 'v1' } }]
  });
  const rid = impRev.accounts[0].id;
  assert.equal(impRev.accounts[0].revision, 0);

  // Identical re-import must NOT bump revision.
  const dupImp = await accsRev.importAccounts({
    mode: 'muse2api_json',
    accounts: [{ label: 'SameLabel', enabled: true, cookies: { hatch_sess: 'same-sess', cf_clearance: 'v1' } }]
  });
  assert.equal(dupImp.accounts.find(a => a.id === rid).revision, 0);

  // Normal keepalive must NOT bump revision.
  await accsRev.renewSession(rid, { wakeVm: false, force: true });
  assert.equal(keepaliveCalled, true);
  assert.equal((await accsRev.getPublic(rid)).revision, 0);

  // Changing ONLY one cookie value with identical label & enabled MUST bump revision -> stale edit 409.
  const cookieImp = await accsRev.importAccounts({
    mode: 'muse2api_json',
    accounts: [{ label: 'SameLabel', enabled: true, cookies: { hatch_sess: 'same-sess', cf_clearance: 'v2' } }]
  });
  assert.equal(cookieImp.accounts.find(a => a.id === rid).revision, 1);
  await assert.rejects(
    accsRev.updateAccount(rid, { label: 'StaleOverwrite', expectedRevision: 0 }),
    err => err.status === 409 && err.code === 'revision_conflict'
  );
  assert.equal((await accsRev.getInternal(rid)).cookies.cf_clearance, 'v2');
});

test('a failed proxy verification retains rotated cookies and propagates response body errors', async t => {
  const mod = await import('../muse-accounts.mjs');
  const { MuseProxyError } = await import('../muse-proxy.mjs');
  const root = await tempRoot(t, 'muse-review-fixes-');
  const nowMs = 1_896_000_000_000;

  // P2-06: Wake returns rotated cookie, verify throws MuseProxyError -> rotation must still persist.
  let wakeStage = 0;
  const fakeProxyFetch = async url => {
    const u = String(url);
    if (u.endsWith('/api/session') && wakeStage === 0) {
      wakeStage = 1;
      return new Response(JSON.stringify({ status: 'assigned', vm_id: 'vm-1', vm_state: 'STOPPED' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.endsWith('/api/hatch/vm/wake')) {
      wakeStage = 2;
      const h = new Headers();
      h.append('set-cookie', 'hatch_sess=rotated-after-wake; Path=/; HttpOnly; Secure; SameSite=Lax');
      return new Response('{}', { status: 200, headers: h });
    }
    if (u.endsWith('/api/session') && wakeStage === 2) {
      throw new MuseProxyError('proxy_connect_failed', 'verify connection dropped');
    }
    return new Response('', { status: 404 });
  };
  const accs1 = mod.createMuseAccounts(root, { fetchImpl: fakeProxyFetch, now: () => nowMs });
  await accs1.ready;
  const imp1 = await accs1.importAccounts({
    mode: 'muse2api_json',
    accounts: [{ label: 'WakeAcct', cookies: { hatch_sess: 'initial-wake-sess' } }]
  });
  const aid = imp1.accounts[0].id;
  await assert.rejects(accs1.renewSession(aid, { wakeVm: true, force: true }), err => err instanceof MuseProxyError);
  const accs1Reload = mod.createMuseAccounts(root, { fetchImpl: async () => new Response('', { status: 404 }), now: () => nowMs });
  await accs1Reload.ready;
  const reloaded = await accs1Reload.getInternal(aid);
  assert.equal(reloaded.cookies.hatch_sess, 'rotated-after-wake');

  // P2-07: MuseProxyError thrown when reading HTTP 200 body propagates instead of fallback: true.
  const bodyErrorFetch = async () => {
    const res = new Response('partial', { status: 200, headers: { 'content-type': 'text/x-component' } });
    Object.defineProperty(res, 'text', {
      value: async () => { throw new MuseProxyError('proxy_connect_failed', 'stream interrupted'); }
    });
    return res;
  };
  const accs2 = mod.createMuseAccounts(await tempRoot(t, 'muse-p207-'), { fetchImpl: bodyErrorFetch, now: () => nowMs });
  await accs2.ready;
  const imp2 = await accs2.importAccounts({
    mode: 'muse2api_json',
    accounts: [{ label: 'BodyErrAcct', cookies: { hatch_sess: 'body-err-sess' } }]
  });
  await assert.rejects(accs2.fetchQuotaHttp(imp2.accounts[0].id), err => err instanceof MuseProxyError && err.code === 'proxy_connect_failed');
});

test('a 403 proxy response body failure preserves cookie rotation and records the failed route', async t => {
  const mod = await import('../muse-accounts.mjs');
  const { MuseProxyError } = await import('../muse-proxy.mjs');
  const nowMs = 1_896_100_000_000;

  // N-03: HTTP 403 body read throwing MuseProxyError preserves header rotation and records proxy failure.
  const n03Root = await tempRoot(t, 'muse-n03-403-');
  const fetch403Drop = async () => {
    const h = new Headers();
    h.append('set-cookie', 'hatch_sess=rotated-on-403; Path=/; HttpOnly; Secure; SameSite=Lax');
    const res = new Response('blocked', { status: 403, headers: h });
    Object.defineProperty(res, 'text', {
      value: async () => { throw new MuseProxyError('proxy_connect_failed', '403 body stream dropped'); }
    });
    return res;
  };
  const accs403 = mod.createMuseAccounts(n03Root, { fetchImpl: fetch403Drop, now: () => nowMs });
  await accs403.ready;
  const imp403 = await accs403.importAccounts({
    mode: 'muse2api_json',
    accounts: [{ label: 'Drop403', cookies: { hatch_sess: 'initial-403-sess' } }]
  });
  const aid403 = imp403.accounts[0].id;
  await assert.rejects(
    accs403.renewSession(aid403, { wakeVm: false, force: true }),
    err => err instanceof MuseProxyError && err.code === 'proxy_connect_failed'
  );
  const after403 = await accs403.getInternal(aid403);
  assert.equal(after403.cookies.hatch_sess, 'rotated-on-403');
  assert.equal(after403.proxy_check?.ok, false);
  assert.equal(after403.proxy_check?.category, 'proxy_connect_failed');
});

test('missing configured proxy settings block inherited routes until restoration or explicit reset', async t => {
  const { rm: rmFile, readFile: readFs, writeFile: writeFs, mkdir: mkDir } = await import('node:fs/promises');
  const { createMuseProxyStore } = await import('../muse-proxy.mjs');
  const nowMs = 1_896_100_000_000;

  // P1-04: First start is direct, losing an already-configured file blocks inheriting accounts in-process & across restart.
  const proxyRoot = await tempRoot(t, 'muse-p104-missing-');
  await mkDir(join(proxyRoot, 'muse'), { recursive: true });
  await writeFs(join(proxyRoot, 'muse', 'proxies.json'), JSON.stringify({
    version: 1,
    proxies: [{ id: 'us1', name: 'US 1', enabled: true, host: '127.0.0.1', port: 10808, version: '1' }]
  }));
  const ps1 = createMuseProxyStore(proxyRoot, { now: () => nowMs });
  await ps1.ready;
  assert.equal((await ps1.resolveAccountRoute({ proxy_mode: 'inherit' })).mode, 'direct');

  await ps1.saveSettings({ defaultMode: 'proxy', defaultProxyId: 'us1', expectedRevision: 0 });
  const settingsFile = join(proxyRoot, 'muse', 'proxy-settings.json');
  const savedBackup = await readFs(settingsFile, 'utf8');
  assert.equal((await ps1.resolveAccountRoute({ proxy_mode: 'inherit' })).mode, 'proxy');

  // Remove settings file in-process -> must block inheriting accounts, NOT revert to direct.
  await rmFile(settingsFile);
  await ps1.refresh();
  const inProcBlocked = await ps1.resolveAccountRoute({ proxy_mode: 'inherit' });
  assert.equal(inProcBlocked.valid, false);
  assert.equal(inProcBlocked.errorCode, 'proxy_settings_invalid');

  // Restart with file still missing -> must STILL block.
  const ps2 = createMuseProxyStore(proxyRoot, { now: () => nowMs });
  await ps2.ready;
  const restartBlocked = await ps2.resolveAccountRoute({ proxy_mode: 'inherit' });
  assert.equal(restartBlocked.valid, false);
  assert.equal(restartBlocked.errorCode, 'proxy_settings_invalid');

  // Non-reset save must be rejected; file restore must recover.
  await assert.rejects(
    ps2.saveSettings({ defaultMode: 'direct', expectedRevision: 0 }),
    err => err.code === 'proxy_settings_invalid'
  );
  await writeFs(settingsFile, savedBackup);
  await ps2.refresh();
  const recovered = await ps2.resolveAccountRoute({ proxy_mode: 'inherit' });
  assert.equal(recovered.valid, true);
  assert.equal(recovered.mode, 'proxy');
  assert.equal(recovered.proxyId, 'us1');

  // Remove again and perform explicit admin reset -> recovers with bumped revision.
  await rmFile(settingsFile);
  await ps2.refresh();
  assert.equal((await ps2.resolveAccountRoute({ proxy_mode: 'inherit' })).valid, false);
  const resetRes = await ps2.saveSettings({ defaultMode: 'direct', expectedRevision: 1, reset: true });
  assert.equal(resetRes.defaultMode, 'direct');
  assert.equal(resetRes.revision, 2);
  assert.equal((await ps2.resolveAccountRoute({ proxy_mode: 'inherit' })).mode, 'direct');
});

test('normalizeQuota positive extraLeft, discoverSubActionIdHttp sends no Cookie, renewSessionHttp handles WAF/429, and cookie sanitization', async t => {
  const { createMuseAccounts, normalizeQuota, parseCookieInput } = await import('../muse-accounts.mjs');
  const { isMuseProxyError } = await import('../muse-proxy.mjs');
  const { MuseQuotaExhaustedError, MuseRateLimitError } = await import('../muse-media-utils.mjs');

  // normalizeQuota: weeklyUsedPct=100 + positive extraLeft (and raw.exhausted !== true) -> NOT exhausted
  assert.equal(normalizeQuota({ weeklyUsedPct: 100, extraLeft: '$5.00' }).exhausted, false);
  assert.equal(normalizeQuota({ weeklyUsedPct: 100, extraLeft: '1,200 tokens' }).exhausted, false);
  assert.equal(normalizeQuota({ weeklyUsedPct: 100, extraLeft: '$5.00', exhausted: true }).exhausted, true);
  assert.equal(normalizeQuota({ weeklyUsedPct: 100, extraLeft: '$0.00' }).exhausted, true);
  assert.equal(normalizeQuota({ weeklyUsedPct: 100, extraUsedPct: 100, extraLeft: '$5.00' }).exhausted, false);
  assert.equal(normalizeQuota({ weeklyUsedPct: 100 }).exhausted, true);

  // Cookie import sanitization: drops control chars / ';' in value / bad names
  const sanitized = parseCookieInput(JSON.stringify([
    { name: 'hatch_sess', value: 'good-sess', domain: '.muse.ai', path: '/' },
    { name: 'bad;name', value: 'v', domain: '.muse.ai', path: '/' },
    { name: 'ctrl_val', value: 'a\r\nb', domain: '.muse.ai', path: '/' },
    { name: 'semi_val', value: 'a;b=c', domain: '.muse.ai', path: '/' }
  ]));
  assert.deepEqual(Object.keys(sanitized.cookies), ['hatch_sess']);

  // discoverSubActionIdHttp sends NO Cookie header for /_next/static/*.js
  const root = await tempRoot(t, 'muse-acc-hardening-');
  const seenStaticHeaders = [];
  let sessionMode = 'ok';
  const freshActionId = 'f'.repeat(40);
  const accs = createMuseAccounts(root, {
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/api/session')) {
        if (sessionMode === 'waf') {
          return new Response('cf challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
        }
        if (sessionMode === '429') {
          return new Response('too many requests', { status: 429 });
        }
        if (sessionMode === '429-quota') {
          return new Response('weekly limit reached', { status: 429 });
        }
        return Response.json({ status: 'assigned', vm_state: 'RUNNING' });
      }
      if (u === 'https://muse.ai/' && init.method === 'POST') {
        if (init.headers?.['next-action'] === freshActionId) {
          return new Response('1:{"subscription":{"usage":{"percentUsed":10}}}\n', { status: 200 });
        }
        return new Response('missing', { status: 404 });
      }
      if (u === 'https://muse.ai/' && (!init.method || init.method === 'GET')) {
        return new Response('<script src="/_next/static/chunks/pub.js"></script>', { status: 200 });
      }
      if (u.includes('/_next/static/chunks/pub.js')) {
        seenStaticHeaders.push(init.headers || {});
        return new Response(`createServerReference("${freshActionId}",a,b,c,"fetchSubscriptionAction")`, { status: 200 });
      }
      return new Response('', { status: 404 });
    }
  });
  await accs.ready;
  const aid = (await accs.importAccounts({ mode: 'single', label: 'H', cookieText: 'hatch_sess=h-sess' })).accounts[0].id;

  const qRes = await accs.fetchQuotaHttp(aid);
  assert.equal(qRes.ok, true);
  assert.equal(seenStaticHeaders.length, 1);
  assert.equal(seenStaticHeaders[0].Cookie, undefined);
  assert.equal(seenStaticHeaders[0].cookie, undefined);
  assert.equal(seenStaticHeaders[0].Accept, '*/*');
  assert.ok(seenStaticHeaders[0]['User-Agent']);

  sessionMode = 'waf';
  await assert.rejects(() => accs.renewSession(aid, { force: true }), err => isMuseProxyError(err) && err.code === 'proxy_waf_blocked');
  assert.equal((await accs.getPublic(aid)).ok, null);

  sessionMode = '429';
  await assert.rejects(() => accs.renewSession(aid, { force: true }), err => err instanceof MuseRateLimitError);
  assert.equal((await accs.getPublic(aid)).ok, null);

  sessionMode = '429-quota';
  await assert.rejects(() => accs.renewSession(aid, { force: true }), err => err instanceof MuseQuotaExhaustedError);
  assert.equal((await accs.getPublic(aid)).ok, null);
});
