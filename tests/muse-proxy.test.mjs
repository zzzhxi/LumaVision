import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createApp } from '../server.mjs';
import {
  MuseProxyError,
  createHttpConnectFetch,
  createMuseProxyStore,
  isMuseProxyError,
  maskIpAddress,
  parseEgressProbeBody,
  validateProbeUrl
} from '../muse-proxy.mjs';
import { createMuseAccounts } from '../muse-accounts.mjs';
import { createLocalChatFixture, classifyChromiumProxyError } from './lib/local-chat-fixture.mjs';
import { isVideoRegionBlockedReply } from '../muse-media-utils.mjs';
import { skipBrowser, withBrowser } from './browser-fixture.mjs';

const parent = resolve('test-results');
await mkdir(parent, { recursive: true });

// Minimal valid 1x1 PNG & MP4 fixture
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
function buildMp4Bytes(seconds = 5) {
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

// ---------- Pure-JS ASN.1 DER X.509 v3 self-signed cert generator (no openssl needed) ----------
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  let v = n;
  while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTlv = (tag, body) => {
  const buf = Buffer.isBuffer(body) ? body : Buffer.concat(body);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
};
const derSeq = (...items) => derTlv(0x30, items);
const derSet = (...items) => derTlv(0x31, items);
const derOid = oid => {
  const parts = oid.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let n = parts[i];
    const tmp = [n & 0x7f];
    while ((n >>= 7) > 0) tmp.unshift((n & 0x7f) | 0x80);
    out.push(...tmp);
  }
  return derTlv(0x06, Buffer.from(out));
};
const derInt = buf => {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTlv(0x02, b);
};
const derBitString = buf => derTlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
const derUtf8 = s => derTlv(0x0c, Buffer.from(s, 'utf8'));
const derUtcTime = d => {
  const pad = n => String(n).padStart(2, '0');
  const s = `${String(d.getUTCFullYear()).slice(-2)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return derTlv(0x17, Buffer.from(s, 'ascii'));
};
const derCtx = (num, body) => derTlv(0xa0 | num, body);
const derName = cn => derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn))));
function toPem(label, der) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

function createSelfSignedCert(cn = '127.0.0.1') {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const spkiSha256Base64 = createHash('sha256').update(spkiDer).digest('base64');
  const algId = derSeq(derOid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const sanEntries = [
    derTlv(0x82, Buffer.from('localhost', 'ascii')),
    derTlv(0x82, Buffer.from('muse.ai', 'ascii')),
    derTlv(0x87, Buffer.from([127, 0, 0, 1]))
  ];
  const extBasic = derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derTlv(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff]))));
  const extSan = derSeq(derOid('2.5.29.17'), derTlv(0x04, derSeq(...sanEntries)));
  const nowDate = new Date();
  const notBefore = new Date(nowDate.getTime() - 3600_000);
  const notAfter = new Date(nowDate.getTime() + 7 * 86400_000);
  const serial = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const tbs = derSeq(
    derCtx(0, derInt(Buffer.from([2]))), // v3
    derInt(serial),
    algId,
    derName(cn),
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    derName(cn),
    spkiDer,
    derCtx(3, derSeq(extBasic, extSan))
  );
  const signature = sign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, algId, derBitString(signature));
  return {
    certPem: toPem('CERTIFICATE', certDer),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    spkiSha256Base64
  };
}

const TEST_CERT = createSelfSignedCert('localhost');
const OTHER_CERT = createSelfSignedCert('other.example');

async function tempRoot(t, prefix) {
  const root = await mkdtemp(join(parent, prefix));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

async function createConnectProxy(t, { statusCode = 200, label = 'proxy', tagHeader = 'x-proxy-via', forceUpstreamPort = null, delayMs = 0 } = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    res.writeHead(405);
    res.end('CONNECT only');
  });
  server.on('connect', (req, clientSocket, head) => {
    hits.push({ target: req.url, at: Date.now() });
    if (statusCode !== 200) {
      clientSocket.write(`HTTP/1.1 ${statusCode} Proxy Error\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n`);
      clientSocket.end();
      return;
    }
    const [rawHost, rawPort] = String(req.url || '').split(':');
    const targetPort = forceUpstreamPort || Number(rawPort) || 443;
    const targetHost = (rawHost === 'muse.ai' || rawHost === 'probe.test') ? '127.0.0.1' : rawHost;
    const connectUpstream = () => {
      const upstream = net.connect(targetPort, targetHost, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => {
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
        clientSocket.destroy();
      });
      clientSocket.on('error', () => upstream.destroy());
      clientSocket.on('close', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
    };
    if (delayMs > 0) setTimeout(connectUpstream, delayMs);
    else connectUpstream();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => {
    server.closeAllConnections?.();
    server.close(done);
  }));
  return {
    label,
    tagHeader,
    port: server.address().port,
    hits,
    close: () => new Promise(done => {
      server.closeAllConnections?.();
      server.close(done);
    })
  };
}

async function createHttpsUpstream(t, { cert = TEST_CERT, handler } = {}) {
  const requests = [];
  const server = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      hasCookie: Boolean(req.headers.cookie)
    });
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => {
    server.closeAllConnections?.();
    server.close(done);
  }));
  return {
    port: server.address().port,
    requests
  };
}

async function writeCatalogue(root, proxies, probeUrl) {
  const dir = join(root, 'muse');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'proxies.json');
  await writeFile(file, JSON.stringify({ version: 1, probeUrl, proxies }, null, 2));
  return file;
}

// =========================================================================
// 1. Unit validators, IP masking, region classifier, Chromium classifier
// =========================================================================
test('proxy validators block unsafe probe URLs and mask IPs', () => {
  assert.equal(validateProbeUrl('http://example.com/ip'), null);
  assert.equal(validateProbeUrl('https://user:pass@example.com/ip'), null);
  assert.equal(validateProbeUrl('https://127.0.0.1/ip'), null);
  assert.equal(validateProbeUrl('https://169.254.169.254/latest/meta-data/'), null);
  assert.equal(validateProbeUrl('https://10.0.0.1/ip'), null);
  assert.equal(validateProbeUrl('https://172.16.5.4/ip'), null);
  assert.equal(validateProbeUrl('https://192.168.1.1/ip'), null);
  assert.equal(validateProbeUrl('https://[::1]/ip'), null);
  assert.equal(validateProbeUrl('https://[fe80::1]/ip'), null);
  assert.equal(validateProbeUrl('https://[fc00::1]/ip'), null);
  assert.equal(validateProbeUrl('https://[::ffff:127.0.0.1]/ip'), null);
  assert.equal(validateProbeUrl('https://probe.example.com/ip'), 'https://probe.example.com/ip');
  assert.equal(validateProbeUrl('https://127.0.0.1:8443/ip', { allowLoopbackProbe: true }), 'https://127.0.0.1:8443/ip');

  assert.equal(maskIpAddress('203.0.113.42'), '203.0.*.*');
  assert.equal(maskIpAddress('2001:db8:abcd::1'), '2001:db8::*');
  const parsed = parseEgressProbeBody(JSON.stringify({ ip: '203.0.113.42', country: 'US' }));
  assert.equal(parsed.ok, true);
  assert.ok(parsed.egressSummary.startsWith('203.0.*.* (#'));
  assert.ok(!parsed.egressSummary.includes('113.42'));
  assert.equal(parsed.region, 'US');

  assert.equal(classifyChromiumProxyError('net::ERR_PROXY_AUTHENTICATION_REQUIRED', { proxyId: 'px-a' }).code, 'proxy_auth_failed');
  assert.equal(classifyChromiumProxyError('net::ERR_TUNNEL_CONNECTION_FAILED', { proxyId: 'px-a' }).code, 'proxy_connect_failed');
  assert.equal(classifyChromiumProxyError('net::ERR_CONNECTION_REFUSED', { proxyId: 'px-a' }), null);

  assert.equal(isVideoRegionBlockedReply('视频生成在您当前地区暂不可用。'), true);
  assert.equal(isVideoRegionBlockedReply('Video generation is not available in your region.'), true);
  assert.equal(isVideoRegionBlockedReply('例如“视频生成在您当前地区不可用”是常见提示。'), false);
  assert.equal(isVideoRegionBlockedReply('> Video generation is not available in your region.'), false);
  assert.equal(isVideoRegionBlockedReply('视频生成在您当前地区不可用吗？'), false);
});

// =========================================================================
// 2. Node HTTP CONNECT adapter: cookies, gzip, maxBodyBytes, 407, 502, abort, TLS
// =========================================================================
test('createHttpConnectFetch handles Set-Cookie rotation, gzip, limits, 407, 502, abort, and TLS verification', async t => {
  const upstream = await createHttpsUpstream(t, {
    handler(req, res) {
      if (req.url === '/gzip-cookies') {
        const payload = gzipSync(Buffer.from(JSON.stringify({ ok: true, msg: 'hello-gz' })));
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'Set-Cookie': ['a=1; Path=/; HttpOnly', 'b=2; Path=/api; Secure']
        });
        res.end(payload);
        return;
      }
      if (req.url === '/big') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('x'.repeat(2048));
        return;
      }
      res.writeHead(200);
      res.end('ok');
    }
  });
  const okProxy = await createConnectProxy(t, { label: 'ok' });
  const authFailProxy = await createConnectProxy(t, { statusCode: 407, label: '407' });
  const badGwProxy = await createConnectProxy(t, { statusCode: 502, label: '502' });
  const slowProxy = await createConnectProxy(t, { delayMs: 800, label: 'slow' });

  const makeRoute = (id, port) => Object.freeze({
    mode: 'proxy', bindingMode: 'proxy', proxyId: id, proxyName: id, proxyVersion: '1',
    host: '127.0.0.1', port, server: `http://127.0.0.1:${port}`, valid: true, errorCode: null, errorMessage: null
  });

  // 1) gzip + multi Set-Cookie + case-insensitive get()
  const fetchOk = createHttpConnectFetch(makeRoute('ok', okProxy.port), { ca: TEST_CERT.certPem, maxBodyBytes: 1024 });
  const r1 = await fetchOk(`https://127.0.0.1:${upstream.port}/gzip-cookies`);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('content-type'), 'application/json');
  assert.deepEqual(r1.headers.getSetCookie(), ['a=1; Path=/; HttpOnly', 'b=2; Path=/api; Secure']);
  assert.deepEqual(await r1.json(), { ok: true, msg: 'hello-gz' });

  // 2) response maxBodyBytes enforcement
  const rBig = await fetchOk(`https://127.0.0.1:${upstream.port}/big`);
  await assert.rejects(() => rBig.text(), err => isMuseProxyError(err) && err.code === 'proxy_connect_failed');

  // 3) 407 & 502 -> MuseProxyError with ZERO direct hits to upstream
  const beforeHits = upstream.requests.length;
  const fetch407 = createHttpConnectFetch(makeRoute('p407', authFailProxy.port), { ca: TEST_CERT.certPem });
  await assert.rejects(() => fetch407(`https://127.0.0.1:${upstream.port}/never`), err =>
    isMuseProxyError(err) && err.code === 'proxy_auth_failed' && err.proxyId === 'p407');

  const fetch502 = createHttpConnectFetch(makeRoute('p502', badGwProxy.port), { ca: TEST_CERT.certPem });
  await assert.rejects(() => fetch502(`https://127.0.0.1:${upstream.port}/never`), err =>
    isMuseProxyError(err) && err.code === 'proxy_connect_failed' && err.proxyId === 'p502');
  assert.equal(upstream.requests.length, beforeHits);

  // 4) AbortSignal cancellation
  const fetchSlow = createHttpConnectFetch(makeRoute('slow', slowProxy.port), { ca: TEST_CERT.certPem });
  await assert.rejects(
    () => fetchSlow(`https://127.0.0.1:${upstream.port}/slow`, { signal: AbortSignal.timeout(80) }),
    err => err?.name === 'AbortError' || err?.name === 'TimeoutError'
  );
  assert.equal(upstream.requests.length, beforeHits);

  // 5) TLS cert verification rejects untrusted cert
  const fetchWrongCa = createHttpConnectFetch(makeRoute('ok', okProxy.port), { ca: OTHER_CERT.certPem });
  await assert.rejects(() => fetchWrongCa(`https://127.0.0.1:${upstream.port}/tls`), err =>
    isMuseProxyError(err) && err.code === 'proxy_connect_failed');
});

// =========================================================================
// 3. Concurrent isolation, frozen lease snapshot, vm/wake & fetchQuotaHttp
// =========================================================================
test('accounts isolate concurrent routes, freeze inherit snapshot mid-lease, and never swallow proxy errors', async t => {
  const root = await tempRoot(t, 'muse-proxy-accounts-');
  const routeCalls = [];
  await writeCatalogue(root, [
    { id: 'px-a', name: '线路 A', enabled: true, host: '127.0.0.1', port: 18081, version: '1' },
    { id: 'px-b', name: '线路 B', enabled: true, host: '127.0.0.1', port: 18082, version: '1' }
  ]);
  const proxyStore = createMuseProxyStore(root);
  await proxyStore.ready;
  await proxyStore.saveSettings({ defaultMode: 'proxy', defaultProxyId: 'px-a', expectedRevision: 0 });

  let failWakeProxy = false;
  let failQuotaProxy = false;
  let onSessionHook = null;

  const makeFetch = via => async (url, init) => {
    routeCalls.push({ via, url: String(url) });
    if (String(url).endsWith('/api/session')) {
      if (onSessionHook) {
        const fn = onSessionHook;
        onSessionHook = null;
        await fn();
      }
      return new Response(JSON.stringify({ status: 'assigned', vm_id: 'vm1', vm_state: 'STOPPED' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': 'hatch_vml=rotated-vml; Path=/; HttpOnly; Secure'
        }
      });
    }
    if (String(url).endsWith('/api/hatch/vm/wake')) {
      if (failWakeProxy) {
        throw new MuseProxyError('proxy_connect_failed', '模拟唤醒代理断连', { proxyId: via });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (init?.method === 'POST' && init?.headers?.['next-action']) {
      if (failQuotaProxy) {
        throw new MuseProxyError('proxy_auth_failed', '模拟查额 407', { proxyId: via });
      }
      return new Response('0:{"subscription":{"usage":{"percentUsed":12}}}\n', { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const accounts = createMuseAccounts(root, {
    fetchImpl: makeFetch('direct'),
    proxyStore,
    proxyFetchFactory: route => makeFetch(route.proxyId)
  });

  const imp = await accounts.importAccounts({
    mode: 'batch',
    batchText: 'A|hatch_sess=sess-a\nB|hatch_sess=sess-b\nC|hatch_sess=sess-c\nD|hatch_sess=sess-d'
  });
  const [accA, accB, accC, accD] = imp.accounts;

  await accounts.updateAccount(accA.id, { proxyMode: 'proxy', proxyId: 'px-a', expectedRevision: accA.revision });
  await accounts.updateAccount(accB.id, { proxyMode: 'proxy', proxyId: 'px-b', expectedRevision: accB.revision });
  await accounts.updateAccount(accC.id, { proxyMode: 'direct', expectedRevision: accC.revision });
  // accD stays inherit (currently px-a)

  // Routine protocol keepalive must not wake the workspace.
  routeCalls.length = 0;
  await accounts.keepaliveOne(accA.id);
  assert.ok(routeCalls.some(c => c.url.endsWith('/api/session')));
  assert.equal(routeCalls.some(c => c.url.endsWith('/api/hatch/vm/wake')), false);

  // Explicit concurrent wake requests across px-a, px-b, direct
  routeCalls.length = 0;
  await Promise.all([
    accounts.keepaliveOne(accA.id, { wakeVm: true }),
    accounts.keepaliveOne(accB.id, { wakeVm: true }),
    accounts.keepaliveOne(accC.id, { wakeVm: true })
  ]);
  assert.ok(routeCalls.filter(c => c.via === 'px-a').length >= 3);
  assert.ok(routeCalls.filter(c => c.via === 'px-b').length >= 3);
  assert.ok(routeCalls.filter(c => c.via === 'direct').length >= 3);

  // Mid-lease default proxy change must NOT cross-wire accD's frozen route
  routeCalls.length = 0;
  onSessionHook = async () => {
    await proxyStore.saveSettings({ defaultMode: 'proxy', defaultProxyId: 'px-b', expectedRevision: 1 });
  };
  await accounts.withAccountLease(accD.id, async snap => {
    assert.equal(snap.route.proxyId, 'px-a');
    await accounts.renewSession(accD.id, { wakeVm: true, force: true, route: snap.route });
    await accounts.fetchQuotaHttp(accD.id, { route: snap.route });
  });
  assert.ok(routeCalls.length >= 4);
  assert.ok(routeCalls.every(c => c.via === 'px-a'), `expected all px-a, got: ${JSON.stringify(routeCalls)}`);

  // vm/wake proxy error throws MuseProxyError, preserves rotated cookie, leaves ok=true
  failWakeProxy = true;
  await assert.rejects(() => accounts.keepaliveOne(accA.id, { wakeVm: true }), err => isMuseProxyError(err) && err.code === 'proxy_connect_failed');
  failWakeProxy = false;
  const afterWakeErr = await accounts.getInternal(accA.id);
  assert.equal(afterWakeErr.ok, true);
  assert.equal(afterWakeErr.cookies.hatch_vml, 'rotated-vml');

  // fetchQuotaHttp proxy error throws MuseProxyError instead of fallback
  failQuotaProxy = true;
  await assert.rejects(() => accounts.withAccountLease(accA.id, snap => accounts.fetchQuotaHttp(accA.id, { route: snap.route })), err =>
    isMuseProxyError(err) && err.code === 'proxy_auth_failed');
  failQuotaProxy = false;
});

// =========================================================================
// 4. Full chat app: dedup, bound recovery, no browser fallback, video status,
//    revisions, probe security, import ignore, rollback compatibility
// =========================================================================
test('muse-chat proxy orchestration, dedup, no browser fallback, video status, revisions, and probe security', async t => {
  const root = await tempRoot(t, 'muse-proxy-chat-');
  const probeUrl = 'https://probe.example.com/egress';
  const proxiesFile = await writeCatalogue(root, [
    { id: 'px-bad', name: '故障线路', enabled: true, host: '127.0.0.1', port: 19001, version: '1' },
    { id: 'px-good', name: '健康线路', enabled: true, host: '127.0.0.1', port: 19002, version: '1' },
    { id: 'px-off', name: '停用线路', enabled: false, host: '127.0.0.1', port: 19003, version: '1' }
  ], probeUrl);

  const triedAccounts = [];
  let browserQuotaCalls = 0;
  let driverTurnMode = 'normal';
  let probeDelayMs = 0;
  const mp4Path = join(root, 'sample.mp4');
  await writeFile(mp4Path, buildMp4Bytes(6));

  let httpQuotaCalls = 0;
  const driver = {
    async probeEgress({ route }) {
      if (probeDelayMs) await new Promise(r => setTimeout(r, probeDelayMs));
      const ip = route.proxyId === 'px-good' ? '198.51.100.10' : '203.0.113.20';
      return { status: 200, body: JSON.stringify({ ip, country: 'US' }) };
    },
    async checkQuota({ route }) {
      browserQuotaCalls++;
      if (route?.proxyId === 'px-bad') {
        throw new MuseProxyError('proxy_auth_failed', '模拟查额 407', { proxyId: 'px-bad' });
      }
      return { ok: true, quota: { weeklyUsedPct: 5, exhausted: false } };
    },
    async testAccount() {
      return { ok: true, note: '浏览器进入对话输入框正常', quota: { weeklyUsedPct: 10 } };
    },
    async runTurn({ account, route, prompt }) {
      triedAccounts.push({ id: account.id, proxyId: route?.proxyId ?? null });
      if (route?.proxyId === 'px-bad') {
        const err = new MuseProxyError('proxy_connect_failed', '模拟浏览器代理断开', { proxyId: 'px-bad' });
        err.promptSent = driverTurnMode === 'sent_proxy_fail';
        throw err;
      }
      if (driverTurnMode === 'video_delivered' || driverTurnMode === 'video_hidden') {
        const dlDir = join(root, 'dl-' + Date.now() + '-' + Math.random().toString(16).slice(2));
        await mkdir(dlDir, { recursive: true });
        const f = join(dlDir, 'v.mp4');
        await writeFile(f, buildMp4Bytes(6));
        return {
          threadUrl: 'https://muse.ai/thread/11111111-1111-4111-8111-111111111111',
          text: '已生成视频',
          museBubbleCount: 1,
          missing: 0,
          missingVideo: 0,
          missingByStage: {},
          media: [{ tempPath: f, type: 'video', mime: 'video/mp4', name: 'v.mp4', duration: 6 }],
          downloadDir: dlDir
        };
      }
      if (driverTurnMode === 'video_error') {
        return {
          threadUrl: 'https://muse.ai/thread/22222222-2222-4222-8222-222222222222',
          text: '视频附件异常',
          museBubbleCount: 1,
          missing: 1,
          missingVideo: 1,
          missingByStage: { video_preview: 1 },
          media: []
        };
      }
      if (driverTurnMode === 'region_blocked') {
        return {
          threadUrl: 'https://muse.ai/thread/33333333-3333-4333-8333-333333333333',
          text: '抱歉，视频生成在您当前地区暂不可用。',
          museBubbleCount: 1,
          missing: 0,
          missingVideo: 0,
          missingByStage: {},
          media: []
        };
      }
      return {
        threadUrl: 'https://muse.ai/thread/44444444-4444-4444-8444-444444444444',
        text: `ok:${prompt}`,
        museBubbleCount: 1,
        missing: 0,
        missingVideo: 0,
        missingByStage: {},
        media: []
      };
    }
  };

  const makeMockFetch = via => async (url, init) => {
    if (String(url) === probeUrl) {
      if (probeDelayMs) await new Promise(r => setTimeout(r, probeDelayMs));
      const ip = via === 'px-good' ? '198.51.100.10' : '203.0.113.20';
      return new Response(JSON.stringify({ ip, country: 'US' }), { status: 200 });
    }
    if (via === 'px-bad' && init?.method === 'POST' && init?.headers?.['next-action']) {
      httpQuotaCalls++;
      throw new MuseProxyError('proxy_auth_failed', '代理 407', { proxyId: 'px-bad' });
    }
    if (String(url).endsWith('/api/session')) {
      return Response.json({ status: 'assigned', vm_id: 'vm1', vm_state: 'RUNNING' });
    }
    return Response.json({ ok: true });
  };

  const app = await createApp({
    storageRoot: root,
    museChatDriver: driver,
    museSessionFetch: makeMockFetch('direct'),
    museProxyOptions: {
      cataloguePath: proxiesFile,
      proxyFetchFactory: route => makeMockFetch(route.proxyId)
    }
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => new Promise(done => {
    app.server.closeAllConnections?.();
    app.server.close(done);
  }));

  const admin = await app.auth.upsertByEmail('admin@proxy.test', { nickname: 'Admin' });
  const member = await app.auth.upsertByEmail('member@proxy.test', { nickname: 'Member' });
  const adminCookie = 'luma_session=' + (await app.auth.createSession(admin.id)).token;
  const memberCookie = 'luma_session=' + (await app.auth.createSession(member.id)).token;
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const httpReq = async (path, { cookie = adminCookie, method = 'GET', body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  // Enable muse-chat
  await httpReq('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } });

  // Non-admin rejected
  assert.equal((await httpReq('/api/admin/muse-chat/proxies', { cookie: memberCookie })).status, 403);
  assert.equal((await httpReq('/api/admin/muse-chat/proxies/probe', { cookie: memberCookie, method: 'POST', body: { mode: 'direct' } })).status, 403);

  // Probe rejects arbitrary URL / host / port
  assert.equal((await httpReq('/api/admin/muse-chat/proxies/probe', { method: 'POST', body: { mode: 'direct', probeUrl: 'https://evil.test' } })).status, 400);
  assert.equal((await httpReq('/api/admin/muse-chat/proxies/probe', { method: 'POST', body: { mode: 'proxy', proxyId: 'px-off' } })).status, 400);

  // Probe returns masked IP & zero host/port leakage
  const probeRes = await httpReq('/api/admin/muse-chat/proxies/probe', { method: 'POST', body: { mode: 'proxy', proxyId: 'px-good' } });
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.data.ok, true);
  assert.equal(probeRes.data.consistent, true);
  assert.ok(!JSON.stringify(probeRes.data).includes('198.51.100.10'));
  assert.ok(!JSON.stringify(probeRes.data).includes('19002'));

  // Probe concurrency throttle (>2 -> 429)
  probeDelayMs = 150;
  const pAll = await Promise.all([
    httpReq('/api/admin/muse-chat/proxies/probe', { method: 'POST', body: { mode: 'proxy', proxyId: 'px-good' } }),
    httpReq('/api/admin/muse-chat/proxies/probe', { method: 'POST', body: { mode: 'proxy', proxyId: 'px-good' } }),
    httpReq('/api/admin/muse-chat/proxies/probe', { method: 'POST', body: { mode: 'proxy', proxyId: 'px-good' } })
  ]);
  probeDelayMs = 0;
  assert.ok(pAll.some(r => r.status === 429));

  // Default proxy settings revision conflict (409)
  const ps1 = await httpReq('/api/admin/muse-chat/proxy-settings', { method: 'PUT', body: { defaultMode: 'proxy', defaultProxyId: 'px-good', expectedRevision: 0 } });
  assert.equal(ps1.status, 200);
  assert.equal(ps1.data.settings.revision, 1);
  const psConflict = await httpReq('/api/admin/muse-chat/proxy-settings', { method: 'PUT', body: { defaultMode: 'direct', defaultProxyId: null, expectedRevision: 0 } });
  assert.equal(psConflict.status, 409);
  assert.equal(psConflict.data.code, 'revision_conflict');

  // External JSON import ignores proxy fields; re-import keeps binding
  const imp = await httpReq('/api/admin/muse-chat/accounts', {
    method: 'POST',
    body: {
      mode: 'muse2api_json',
      accounts: [
        { label: 'B1', cookies: { hatch_sess: 'b1' }, proxy_mode: 'proxy', proxy_id: 'px-bad' },
        { label: 'B2', cookies: { hatch_sess: 'b2' } },
        { label: 'G1', cookies: { hatch_sess: 'g1' } }
      ]
    }
  });
  const [b1, b2, g1] = imp.data.accounts;
  assert.equal(b1.proxyMode, 'inherit'); // external proxy fields ignored!

  // Bind B1 & B2 to px-bad, G1 to px-good
  const upB1 = await httpReq(`/api/admin/muse-chat/accounts/${b1.id}`, { method: 'PATCH', body: { proxyMode: 'proxy', proxyId: 'px-bad', expectedRevision: 0 } });
  assert.equal(upB1.status, 200);
  await httpReq(`/api/admin/muse-chat/accounts/${b2.id}`, { method: 'PATCH', body: { proxyMode: 'proxy', proxyId: 'px-bad', expectedRevision: 0 } });
  await httpReq(`/api/admin/muse-chat/accounts/${g1.id}`, { method: 'PATCH', body: { proxyMode: 'proxy', proxyId: 'px-good', expectedRevision: 0 } });

  // Stale account PATCH returns 409 revision_conflict
  const stalePatch = await httpReq(`/api/admin/muse-chat/accounts/${b1.id}`, { method: 'PATCH', body: { proxyMode: 'direct', expectedRevision: 0 } });
  assert.equal(stalePatch.status, 409);
  assert.equal(stalePatch.data.code, 'revision_conflict');
  assert.equal(stalePatch.data.account.proxyId, 'px-bad');

  // Re-import same hatch_sess preserves proxy binding
  const reimp = await httpReq('/api/admin/muse-chat/accounts', { method: 'POST', body: { mode: 'single', cookieText: 'hatch_sess=b1' } });
  assert.equal(reimp.data.accounts.find(a => a.id === b1.id).proxyId, 'px-bad');

  // checkAccountQuota runs through protocol engine.checkQuota first and propagates 407 without falling back to Node HTTP
  browserQuotaCalls = 0;
  httpQuotaCalls = 0;
  const qRes = await httpReq(`/api/admin/muse-chat/accounts/${b1.id}/quota`, { method: 'POST', body: {} });
  assert.equal(qRes.data.ok, false);
  assert.equal(qRes.data.errorCode, 'proxy_auth_failed');
  assert.equal(browserQuotaCalls, 1);
  assert.equal(httpQuotaCalls, 0);
  assert.notEqual(qRes.data.account.ok, false); // proxy fault never marks cookie invalid

  // Bad-proxy dedup: B1 fails pre-send on px-bad -> B2 (also px-bad) is SKIPPED -> G1 succeeds
  triedAccounts.length = 0;
  await app.museChat.accounts.markProxyCooldown('px-good', 0); // ensure clean ordering
  // Disable G1 briefly isn't needed; make B1/B2 picked first by setting proxy_mode via order
  await app.museChat.accounts.clearProxyCooldown('px-bad');
  await app.museChat.accounts.recordOutcome(g1.id, { ok: true });
  // Make B1 oldest last_used -> picked first
  const th1 = await httpReq('/api/muse-chat/threads', { method: 'POST', body: { title: '去重测试' } });
  await httpReq(`/api/muse-chat/threads/${th1.data.thread.id}/messages`, { method: 'POST', body: { text: 'hello' } });
  for (let i = 0; i < 60; i++) {
    const tState = await httpReq(`/api/muse-chat/threads/${th1.data.thread.id}`);
    if (tState.data.thread?.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  const badAttempts = triedAccounts.filter(x => x.proxyId === 'px-bad');
  assert.ok(badAttempts.length <= 1, `expected at most 1 bad-proxy attempt, got ${JSON.stringify(triedAccounts)}`);
  assert.ok(triedAccounts.some(x => x.proxyId === 'px-good'));

  // Video status: region_blocked -> delivery_error -> delivered (and hiddenVideos -> delivered)
  driverTurnMode = 'region_blocked';
  const th2 = await httpReq('/api/muse-chat/threads', { method: 'POST', body: { title: '地区限制' } });
  await httpReq(`/api/muse-chat/threads/${th2.data.thread.id}/messages`, { method: 'POST', body: { text: 'make video' } });
  for (let i = 0; i < 60; i++) {
    const tState = await httpReq(`/api/muse-chat/threads/${th2.data.thread.id}`);
    if (tState.data.thread?.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal((await app.museChat.accounts.getPublic(g1.id)).videoStatus.state, 'region_blocked');

  driverTurnMode = 'video_error';
  await httpReq(`/api/muse-chat/threads/${th2.data.thread.id}/messages`, { method: 'POST', body: { text: 'make video 2' } });
  for (let i = 0; i < 60; i++) {
    const tState = await httpReq(`/api/muse-chat/threads/${th2.data.thread.id}`);
    if (tState.data.thread?.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal((await app.museChat.accounts.getPublic(g1.id)).videoStatus.state, 'delivery_error');

  driverTurnMode = 'video_delivered';
  await httpReq(`/api/muse-chat/threads/${th2.data.thread.id}/messages`, { method: 'POST', body: { text: 'make video 3' } });
  for (let i = 0; i < 60; i++) {
    const tState = await httpReq(`/api/muse-chat/threads/${th2.data.thread.id}`);
    if (tState.data.thread?.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal((await app.museChat.accounts.getPublic(g1.id)).videoStatus.state, 'delivered');

  // Bump proxy version -> videoStatus resets to unverified
  await writeCatalogue(root, [
    { id: 'px-bad', name: '故障线路', enabled: true, host: '127.0.0.1', port: 19001, version: '1' },
    { id: 'px-good', name: '健康线路', enabled: true, host: '127.0.0.1', port: 19002, version: '2' },
    { id: 'px-off', name: '停用线路', enabled: false, host: '127.0.0.1', port: 19003, version: '1' }
  ], probeUrl);
  const g1AfterBump = await app.museChat.accounts.getPublic(g1.id);
  // Note: g1 keeps bound proxy_version='1' so effective route version is '2' -> stale!
  assert.equal(g1AfterBump.videoStatus.state, 'unverified');

  // Rollback compatibility: accounts.json stays version 1, proxy-settings.json separate
  const accFile = JSON.parse(await readFile(join(root, 'muse', 'accounts.json'), 'utf8'));
  const psFile = JSON.parse(await readFile(join(root, 'muse', 'proxy-settings.json'), 'utf8'));
  assert.equal(accFile.version, 1);
  assert.equal(psFile.version, 1);
  assert.equal(psFile.defaultProxyId, 'px-good');

  // Remove px-good -> bound thread returns recoverable 503 (NOT account_unavailable) & keeps binding
  await writeCatalogue(root, [
    { id: 'px-bad', name: '故障线路', enabled: true, host: '127.0.0.1', port: 19001, version: '1' }
  ], probeUrl);
  const missingSend = await httpReq(`/api/muse-chat/threads/${th2.data.thread.id}/messages`, { method: 'POST', body: { text: 'should 503' } });
  assert.equal(missingSend.status, 503);
  assert.equal(missingSend.data.code, 'proxy_unavailable');
  const th2After = await httpReq(`/api/muse-chat/threads/${th2.data.thread.id}`);
  assert.notEqual(th2After.data.thread.status, 'account_unavailable');

  // Restore px-good -> auto keepalive & auto quota skip missing proxy accounts and back off on proxy failures
  await writeCatalogue(root, [
    { id: 'px-bad', name: '故障线路', enabled: true, host: '127.0.0.1', port: 19001, version: '1' },
    { id: 'px-good', name: '健康线路', enabled: true, host: '127.0.0.1', port: 19002, version: '2' }
  ], probeUrl);
  const kaMissing = await app.museChat.accounts.keepaliveAll();
  assert.equal(kaMissing.results.length, 3);

  // hiddenVideos > 0 -> videoStatus still becomes 'delivered' (use non-admin member since admins are quota-exempt)
  await app.museChat.quota.setLimits(admin.id, member.id, { imageDaily: 5, videoDaily: 0 });
  driverTurnMode = 'video_hidden';
  const thHidden = await httpReq('/api/muse-chat/threads', { cookie: memberCookie, method: 'POST', body: { title: '隐藏视频交付' } });
  await httpReq(`/api/muse-chat/threads/${thHidden.data.thread.id}/messages`, { cookie: memberCookie, method: 'POST', body: { text: 'make hidden video' } });
  for (let i = 0; i < 60; i++) {
    const tState = await httpReq(`/api/muse-chat/threads/${thHidden.data.thread.id}`, { cookie: memberCookie });
    if (tState.data.thread?.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  const hiddenThreadState = await httpReq(`/api/muse-chat/threads/${thHidden.data.thread.id}`, { cookie: memberCookie });
  assert.ok(hiddenThreadState.data.thread.messages.at(-1).usage.hiddenVideos > 0);
  assert.equal((await app.museChat.accounts.getPublic(g1.id)).videoStatus.state, 'delivered');

  // promptSent: true proxy failure MUST NOT retry another account
  const thSent = await httpReq('/api/muse-chat/threads', { method: 'POST', body: { title: '已发送不重试' } });
  await app.museChat.accounts.clearProxyCooldown('px-bad');
  await app.museChat.accounts.updateAccount(g1.id, { enabled: false, expectedRevision: (await app.museChat.accounts.getPublic(g1.id)).revision });
  driverTurnMode = 'sent_proxy_fail';
  triedAccounts.length = 0;
  await httpReq(`/api/muse-chat/threads/${thSent.data.thread.id}/messages`, { method: 'POST', body: { text: 'send once' } });
  for (let i = 0; i < 60; i++) {
    const tState = await httpReq(`/api/muse-chat/threads/${thSent.data.thread.id}`);
    if (tState.data.thread?.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(triedAccounts.length, 1, `expected single attempt when promptSent=true, got ${JSON.stringify(triedAccounts)}`);
  const sentLastMsg = (await httpReq(`/api/muse-chat/threads/${thSent.data.thread.id}`)).data.thread.messages.at(-1);
  assert.equal(sentLastMsg.failureKind, 'proxy_connect');
  assert.ok(!sentLastMsg.error.includes('px-bad'));

  // Auto keepalive & auto quota ticks skip missing/disabled proxy accounts and respect backoff
  await writeCatalogue(root, [
    { id: 'px-good', name: '健康线路', enabled: true, host: '127.0.0.1', port: 19002, version: '2' }
  ], probeUrl);
  const autoKa = await app.museChat.runAutoKeepaliveTick();
  assert.equal(autoKa.skipped, 3);
  assert.equal(autoKa.ok, 0);
  const autoQ = await app.museChat.runAutoQuotaTick();
  assert.equal(autoQ.skipped, 2);
  assert.equal(autoQ.ok, 0);
});

// =========================================================================
// 5. Real isolated Chromium proxy + instant error + zero direct hits
// =========================================================================
test('real Chromium uses per-context HTTP CONNECT proxy and fails fast on closed proxy', { skip: skipBrowser }, async t => {
  const root = await mkdtemp(join(parent, 'muse-proxy-chromium-'));
  const upstream = await createHttpsUpstream(t, {
    handler(req, res) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ip: '198.51.100.77', country: 'JP' }));
    }
  });
  const proxyA = await createConnectProxy(t, { label: 'A', forceUpstreamPort: upstream.port });
  const deadProxy = await createConnectProxy(t, { label: 'dead' });
  const deadPort = deadProxy.port;
  await deadProxy.close();

  const engine = createLocalChatFixture(root, {
    chromiumExtraArgs: [`--ignore-certificate-errors-spki-list=${TEST_CERT.spkiSha256Base64}`],
    testProxyBypassList: '<-loopback>'
  });
  t.after(async () => {
    await engine.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });

  const routeA = {
    mode: 'proxy', bindingMode: 'proxy', proxyId: 'px-a', proxyName: 'A', proxyVersion: '1',
    host: '127.0.0.1', port: proxyA.port, server: `http://127.0.0.1:${proxyA.port}`, valid: true
  };
  const routeDead = {
    mode: 'proxy', bindingMode: 'proxy', proxyId: 'px-dead', proxyName: 'Dead', proxyVersion: '1',
    host: '127.0.0.1', port: deadPort, server: `http://127.0.0.1:${deadPort}`, valid: true
  };

  // Node + Chromium both go through proxyA
  const nodeFetch = createHttpConnectFetch(routeA, { ca: TEST_CERT.certPem });
  const nodeRes = await nodeFetch(`https://127.0.0.1:${upstream.port}/ip`);
  const nodeParsed = parseEgressProbeBody(await nodeRes.text());
  const browserRes = await engine.probeEgress({ route: routeA, probeUrl: `https://127.0.0.1:${upstream.port}/ip`, timeoutMs: 10_000 });
  const browserParsed = parseEgressProbeBody(browserRes.body);
  assert.equal(nodeParsed.ok, true);
  assert.equal(browserParsed.ok, true);
  assert.equal(nodeParsed.ipHash, browserParsed.ipHash);
  assert.ok(proxyA.hits.length >= 2, `expected proxyA hits >= 2, got ${proxyA.hits.length}`);

  // Direct browser context (proxyServer: 'direct://') succeeds without hitting proxyA
  const proxyHitsBeforeDirect = proxyA.hits.length;
  const directRoute = {
    mode: 'direct', bindingMode: 'direct', proxyId: null, proxyName: '原网络（直连）', proxyVersion: null,
    host: null, port: null, server: null, valid: true
  };
  const directRes = await engine.probeEgress({ route: directRoute, probeUrl: `https://127.0.0.1:${upstream.port}/ip`, timeoutMs: 10_000 });
  assert.equal(parseEgressProbeBody(directRes.body).ok, true);
  assert.equal(proxyA.hits.length, proxyHitsBeforeDirect);

  // Dead proxy fails fast (< 3s) with ZERO direct hits to upstream
  const hitsBefore = upstream.requests.length;
  const started = Date.now();
  await assert.rejects(
    () => engine.probeEgress({ route: routeDead, probeUrl: `https://127.0.0.1:${upstream.port}/ip`, timeoutMs: 10_000 }),
    err => isMuseProxyError(err) && err.code === 'proxy_connect_failed'
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 4000, `expected fast failure (<4s), took ${elapsed}ms`);
  assert.equal(upstream.requests.length, hitsBefore);
});

// =========================================================================
// 6. Real Chromium UI regression: desktop & narrow + 409 preserves unsaved input
// =========================================================================
test('accounts modal proxy UI works on desktop and narrow viewports and preserves unsaved input on 409', { skip: skipBrowser }, async t => {
  const root = await tempRoot(t, 'muse-proxy-ui-');
  const probeUrl = 'https://probe.example.com/ip';
  const proxiesFile = await writeCatalogue(root, [
    { id: 'px-a', name: '东京节点', enabled: true, host: '127.0.0.1', port: 19101, version: '1' },
    { id: 'px-b', name: '新加坡节点', enabled: true, host: '127.0.0.1', port: 19102, version: '1' }
  ], probeUrl);
  const app = await createApp({
    storageRoot: root,
    museChatDriver: {
      async probeEgress() { return { status: 200, body: JSON.stringify({ ip: '203.0.113.55', country: 'JP' }) }; }
    },
    museSessionFetch: async url => {
      if (String(url) === probeUrl) return Response.json({ ip: '203.0.113.55', country: 'JP' });
      return Response.json({ status: 'assigned', vm_id: 'vm1', vm_state: 'RUNNING' });
    },
    museProxyOptions: {
      cataloguePath: proxiesFile,
      proxyFetchFactory: () => async () => Response.json({ ip: '203.0.113.55', country: 'JP' })
    }
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => new Promise(done => {
    app.server.closeAllConnections?.();
    app.server.close(done);
  }));
  const admin = await app.auth.upsertByEmail('admin@ui.test', { nickname: 'Admin' });
  const cookie = 'luma_session=' + (await app.auth.createSession(admin.id)).token;
  await app.museChat.accounts.importAccounts({ mode: 'single', label: '测试号', cookieText: 'hatch_sess=ui-1' });
  const aid = (await app.museChat.accounts.list()).accounts[0].id;
  const base = `http://127.0.0.1:${app.server.address().port}`;

  await withBrowser(root, base, cookie, async (page, until) => {
    for (const [w, h] of [[1280, 900], [390, 844]]) {
      await app.museChat.accounts.recordVideoOutcome(aid, { state: w === 1280 ? 'weekly_limit' : 'daily_limit' });
      assert.equal((await app.museChat.accounts.getPublic(aid)).videoStatus.state, w === 1280 ? 'weekly_limit' : 'daily_limit');
      await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
      // A hash-only navigation can retain the prior modal and its old route snapshot.
      await page.send('Page.navigate', { url: `${base}/?viewport=${w}#admin/muse` });
      await until(() => page.js(`location.search === '?viewport=${w}'`), 'new viewport page loaded');
      await until(() => page.js("Boolean(document.querySelector('[data-action=\"admin-muse-chat-accounts\"]'))"), 'admin button visible');
      await page.js("document.querySelector('[data-action=\"admin-muse-chat-accounts\"]').click()");
      await until(() => page.js("Boolean(document.querySelector('[data-mc-default-proxy]'))"), 'default proxy select visible');
      await until(() => page.js("Boolean(document.querySelector('[data-mc-default-proxy]:enabled option[value=px-a]'))"), 'default proxy catalogue loaded');
      await until(() => page.js("Boolean(document.querySelector('.mc-account-card .mc-account-route-info'))"), 'account card visible');
      await until(() => page.js(`document.querySelector('.mc-account-card .mc-account-route-info')?.innerText.includes('${w === 1280 ? '视频周额度已用尽' : '视频日额度已用尽'}')`), `video quota label visible at ${w}px`);

      // Ensure no horizontal overflow
      const overflow = await page.js('(() => { const d = document.querySelector("#generation-settings"); return d.scrollWidth > d.clientWidth + 2; })()');
      assert.equal(overflow, false, `horizontal overflow at ${w}x${h}`);

      if (w === 1280) {
        // Trigger 409 on default proxy save: bump revision out-of-band first
        const curRev = (await app.museChat.getProxyState()).settings.revision;
        await app.museChat.saveProxySettings({ defaultMode: 'proxy', defaultProxyId: 'px-b', expectedRevision: curRev });
        await page.js("const s = document.querySelector('[data-mc-default-proxy]'); s.value = 'px-a'; document.querySelector('[data-mc-save-default-proxy]').click();");
        await until(() => page.js("!document.querySelector('[data-mc-reload-default-proxy]').hidden"), '409 reload button visible');
        assert.equal(await page.js("document.querySelector('[data-mc-default-proxy]').value"), 'px-a');

        // Open inline route editor, select proxy px-a, run unsaved probe, then trigger 409
        await page.js(`document.querySelector('[data-acc-action="route"][data-id="${aid}"]').click()`);
        await until(() => page.js("Boolean(document.querySelector('.mc-route-inline'))"), 'inline route editor visible');
        await page.js(`(() => {
          const f = document.querySelector('.mc-route-inline');
          f.elements.proxyMode.value = 'proxy';
          f.elements.proxyMode.dispatchEvent(new Event('change'));
          f.elements.proxyId.value = 'px-a';
          f.querySelector('[data-mc-route-probe]').click();
        })()`);
        await until(() => page.js("document.querySelector('[data-mc-route-probe-result]')?.innerText.includes('双端出口一致')"), 'probe result shown');

        const accRev = (await app.museChat.accounts.getPublic(aid)).revision;
        await app.museChat.accounts.updateAccount(aid, { label: '并发改名', expectedRevision: accRev });
        await page.js("document.querySelector('[data-mc-route-save]').click()");
        await until(() => page.js("!document.querySelector('[data-mc-route-refresh]').hidden"), 'inline 409 refresh shown');
        assert.equal(await page.js("document.querySelector('.mc-route-inline').elements.proxyId.value"), 'px-a');
        await page.js("document.querySelector('[data-mc-route-refresh]').click()");
        await until(() => page.js("document.querySelector('[data-mc-account-list]').textContent.includes('并发改名')"), 'account row refreshed');
        assert.equal(await page.js("document.querySelector('[data-mc-default-proxy]').value"), 'px-a');
        await page.js("document.querySelector('[data-mc-reload-default-proxy]').click()");
        await until(() => page.js("document.querySelector('[data-mc-default-proxy]:enabled')?.value === 'px-b'"), 'explicit reload adopts latest proxy');
      }
      await page.js("document.querySelector('[data-close=\"generation-settings\"]')?.click()");
    }
  });
});

test('parseEgressProbeBody supports Cloudflare cdn-cgi/trace IPv4/IPv6 and rejects non-IP HTML', () => {
  const v4 = parseEgressProbeBody('fl=123f45\nh=www.cloudflare.com\nip=203.0.113.42\nts=1700000000.000\nloc=US\n');
  assert.equal(v4.ok, true);
  assert.equal(v4.maskedIp, '203.0.*.*');
  assert.equal(v4.region, 'US');
  assert.match(v4.egressSummary, /^203\.0\.\*\.\* \(#[0-9a-f]{8}\)$/);

  const v6 = parseEgressProbeBody('fl=99f1\nip=2001:49f0:d05c:1::42\nloc=US\ncolo=SJC\n');
  assert.equal(v6.ok, true);
  assert.equal(v6.maskedIp, '2001:49f0::*');
  assert.equal(v6.region, 'US');
  assert.notEqual(v6.ipHash, v4.ipHash);

  const html = parseEgressProbeBody('<!doctype html><html><title>error=1</title><body>ip=not-an-ip</body></html>');
  assert.equal(html.ok, false);
  assert.equal(html.errorCode, 'proxy_egress_error');
});

test('corrupted proxy-settings.json blocks inherit accounts without falling back to direct (P1-04)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'muse-proxy-corrupt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const museDir = join(root, 'muse');
  await mkdir(museDir, { recursive: true });
  await writeFile(join(museDir, 'proxies.json'), JSON.stringify({
    version: 1,
    proxies: [{ id: 'px-a', name: 'A 线路', enabled: true, host: '127.0.0.1', port: 10809, version: '1' }]
  }));

  const store1 = createMuseProxyStore(root);
  await store1.ready;
  await store1.saveSettings({ defaultMode: 'proxy', defaultProxyId: 'px-a', expectedRevision: 0 });
  const before = await store1.resolveAccountRoute({ proxy_mode: 'inherit' });
  assert.equal(before.valid, true);
  assert.equal(before.mode, 'proxy');
  assert.equal(before.proxyId, 'px-a');

  // Corrupt existing settings file and restart.
  await writeFile(join(museDir, 'proxy-settings.json'), '{broken-json');
  const store2 = createMuseProxyStore(root);
  await store2.ready;
  const inheritBroken = await store2.resolveAccountRoute({ proxy_mode: 'inherit' });
  assert.equal(inheritBroken.valid, false);
  assert.equal(inheritBroken.errorCode, 'proxy_settings_invalid');
  assert.equal(store2.resolveRouteSync({ proxy_mode: 'inherit' }).valid, false);
  assert.ok(store2.getSettings().error?.code === 'proxy_settings_invalid');

  // Explicit direct and explicit proxy bindings keep working.
  assert.equal((await store2.resolveAccountRoute({ proxy_mode: 'direct' })).mode, 'direct');
  assert.equal((await store2.resolveAccountRoute({ proxy_mode: 'direct' })).valid, true);
  assert.equal((await store2.resolveAccountRoute({ proxy_mode: 'proxy', proxy_id: 'px-a' })).valid, true);

  // Saving over corrupted file is blocked with 503.
  await assert.rejects(
    store2.saveSettings({ defaultMode: 'direct', defaultProxyId: null, expectedRevision: 0 }),
    err => err.status === 503 && err.code === 'proxy_settings_invalid'
  );

  // Repairing file and refreshing restores proxy route cleanly.
  await writeFile(join(museDir, 'proxy-settings.json'), JSON.stringify({
    version: 1,
    defaultMode: 'proxy',
    defaultProxyId: 'px-a',
    revision: 1,
    updatedAt: Math.floor(Date.now() / 1000)
  }));
  await store2.refresh();
  const recovered = await store2.resolveAccountRoute({ proxy_mode: 'inherit' });
  assert.equal(recovered.valid, true);
  assert.equal(recovered.mode, 'proxy');
  assert.equal(recovered.proxyId, 'px-a');
  assert.equal(store2.getSettings().error, undefined);
});

test('first-startup corrupted proxy-settings.json stays blocked after file removal and supports explicit UI reset (P1-04)', async t => {
  const root = await tempRoot(t, 'muse-proxy-first-corrupt-');
  const museDir = join(root, 'muse');
  await mkdir(museDir, { recursive: true });
  await writeFile(join(museDir, 'proxies.json'), JSON.stringify({
    version: 1,
    proxies: [{ id: 'px-a', name: 'A 线路', enabled: true, host: '127.0.0.1', port: 10809, version: '1' }]
  }));
  // Write corrupted proxy-settings.json BEFORE any marker exists (first startup).
  const settingsFile = join(museDir, 'proxy-settings.json');
  await writeFile(settingsFile, '{corrupt-on-first-boot');

  const store1 = createMuseProxyStore(root);
  await store1.ready;
  assert.equal((await store1.resolveAccountRoute({ proxy_mode: 'inherit' })).errorCode, 'proxy_settings_invalid');

  // Remove the corrupted file: runtime check AND fresh restart must BOTH remain blocked (no direct fallback!).
  await rm(settingsFile, { force: true });
  const afterRemoveRuntime = await store1.resolveAccountRoute({ proxy_mode: 'inherit' });
  assert.equal(afterRemoveRuntime.valid, false);
  assert.equal(afterRemoveRuntime.errorCode, 'proxy_settings_invalid');

  const store2 = createMuseProxyStore(root);
  await store2.ready;
  const afterRemoveRestart = await store2.resolveAccountRoute({ proxy_mode: 'inherit' });
  assert.equal(afterRemoveRestart.valid, false);
  assert.equal(afterRemoveRestart.errorCode, 'proxy_settings_invalid');

  // Saving without reset: true returns 503.
  await assert.rejects(
    store2.saveSettings({ defaultMode: 'direct', defaultProxyId: null, expectedRevision: 0 }),
    err => err.status === 503 && err.code === 'proxy_settings_invalid'
  );

  // Explicit reset: true restores valid settings cleanly.
  const resetRes = await store2.saveSettings({ defaultMode: 'direct', defaultProxyId: null, expectedRevision: 0, reset: true });
  assert.equal(resetRes.error, undefined);
  assert.equal(resetRes.defaultMode, 'direct');
  assert.equal((await store2.resolveAccountRoute({ proxy_mode: 'inherit' })).valid, true);
});

for (const width of [1280, 375]) {
  test(`admin accounts modal exposes explicit confirmed reset action when proxy-settings.json is broken (P1-04) at ${width}px`, { skip: skipBrowser }, async t => {
    const root = await tempRoot(t, 'muse-proxy-reset-ui-');
    const museDir = join(root, 'muse');
    await mkdir(museDir, { recursive: true });
    const proxiesFile = await writeCatalogue(root, [
      { id: 'px-a', name: '东京节点', enabled: true, host: '127.0.0.1', port: 19101, version: '1' }
    ]);
    await writeFile(join(museDir, 'proxy-settings.json'), '{broken-ui-settings');

    const app = await createApp({
      storageRoot: root,
      museChatDriver: {},
      museProxyOptions: { cataloguePath: proxiesFile }
    });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    t.after(() => new Promise(done => {
      app.server.closeAllConnections?.();
      app.server.close(done);
    }));
    const admin = await app.auth.upsertByEmail('admin@reset-ui.test', { nickname: 'Admin' });
    const cookie = 'luma_session=' + (await app.auth.createSession(admin.id)).token;
    const base = `http://127.0.0.1:${app.server.address().port}`;

    await withBrowser(root, base, cookie, async (page, until) => {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await page.send('Page.navigate', { url: `${base}/#admin/muse` });
      await until(() => page.js("Boolean(document.querySelector('[data-action=\"admin-muse-chat-accounts\"]'))"), 'admin button visible');
      await page.js("document.querySelector('[data-action=\"admin-muse-chat-accounts\"]').click()");
      await until(() => page.js("Boolean(document.querySelector('[data-mc-reset-default-proxy]'))"), 'reset button present');
      await until(() => page.js("!document.querySelector('[data-mc-reset-default-proxy]').hidden"), 'reset button visible when config broken');

      // Normal save gets 503 and keeps reset button visible.
      await page.js("document.querySelector('[data-mc-save-default-proxy]').click()");
      await until(() => page.js("(document.querySelector('[data-mc-pool-feedback]')?.textContent || '').includes('默认代理配置')"), '503 feedback shown');
      assert.equal(await page.js("document.querySelector('[data-mc-reset-default-proxy]').hidden"), false);

      // Click explicit reset -> confirmation dialog -> confirm -> settings recovered and reset button hidden.
      await page.js("document.querySelector('[data-mc-reset-default-proxy]').click()");
      await until(() => page.js("Boolean(document.querySelector('#confirm[open] button[type=\"submit\"]'))"), 'confirm dialog open');
      await page.js("document.querySelector('#confirm button[type=\"submit\"]').click()");
      await until(() => page.js("document.querySelector('[data-mc-reset-default-proxy]').hidden === true"), 'reset button hidden after recovery');
      const state = await app.museChat.getProxyState();
      assert.equal(state.settings.error, undefined);
      assert.equal(state.settings.defaultMode, 'direct');
    });
  });
}

test('missing proxy-settings.json after restart preserves monotonic revision on reset and rejects stale pre-loss edits (N-08)', async t => {
  const root = await tempRoot(t, 'muse-proxy-n08-rev-');
  const museDir = join(root, 'muse');
  await mkdir(museDir, { recursive: true });
  await writeFile(join(museDir, 'proxies.json'), JSON.stringify({
    version: 1,
    proxies: [{ id: 'px-a', name: 'A 线路', enabled: true, host: '127.0.0.1', port: 10809, version: '1' }]
  }));

  // 1. Initial save sets proxy px-a at revision 1.
  const store1 = createMuseProxyStore(root);
  await store1.ready;
  const saved1 = await store1.saveSettings({ defaultMode: 'proxy', defaultProxyId: 'px-a', expectedRevision: 0 });
  assert.equal(saved1.revision, 1);
  const staleTabRevision = saved1.revision; // Stale admin tab holds expectedRevision = 1

  // 2. Delete proxy-settings.json and restart.
  await rm(join(museDir, 'proxy-settings.json'), { force: true });
  const store2 = createMuseProxyStore(root);
  await store2.ready;
  assert.equal((await store2.resolveAccountRoute({ proxy_mode: 'inherit' })).errorCode, 'proxy_settings_invalid');
  const brokenSettings = store2.getSettings();
  assert.equal(brokenSettings.revision, 1, 'revision must NOT drop back to 0 across config loss and restart');

  // 3. Admin B explicitly resets to proxy px-a -> revision advances to 2 (never reuses 1!).
  const resetSaved = await store2.saveSettings({
    defaultMode: 'proxy',
    defaultProxyId: 'px-a',
    expectedRevision: brokenSettings.revision,
    reset: true
  });
  assert.equal(resetSaved.revision, 2);
  assert.equal(resetSaved.defaultMode, 'proxy');
  assert.equal(resetSaved.defaultProxyId, 'px-a');

  // 4. Stale Admin A tab (from before deletion/restart) submits expectedRevision: 1 to switch to direct -> MUST reject with 409!
  await assert.rejects(
    store2.saveSettings({ defaultMode: 'direct', defaultProxyId: null, expectedRevision: staleTabRevision }),
    err => err.status === 409 && err.code === 'revision_conflict'
  );
  const afterRejected = store2.getSettings();
  assert.equal(afterRejected.defaultMode, 'proxy');
  assert.equal(afterRejected.defaultProxyId, 'px-a');
  assert.equal(afterRejected.revision, 2);
});

test('proxy revisions survive backup restoration, lost markers and legacy resets', async t => {
  const root = await tempRoot(t, 'muse-proxy-restore-');
  const file = join(root, 'muse', 'proxy-settings.json');
  const marker = join(root, 'muse', 'proxy-settings.configured');
  await writeCatalogue(root, [{ id: 'px-a', name: 'A', enabled: true, host: '127.0.0.1', port: 10809 }]);
  const proxy = { defaultMode: 'proxy', defaultProxyId: 'px-a' };
  const stale = (store, expectedRevision) => assert.rejects(
    store.saveSettings({ defaultMode: 'direct', expectedRevision }), err => err.status === 409);
  const first = createMuseProxyStore(root);
  await first.saveSettings({ ...proxy, expectedRevision: 0 });
  const backup = await readFile(file);
  await first.saveSettings({ defaultMode: 'direct', expectedRevision: 1 });
  await writeFile(file, backup);
  const restored = createMuseProxyStore(root);
  await restored.ready;
  assert.equal(restored.getSettings().defaultMode, 'proxy');
  const rev = restored.getSettings().revision;
  assert.ok(rev > 2);
  await stale(restored, 2);
  await stale(restored, 1);
  const good = await readFile(file);
  await rm(file);
  await restored.refresh();
  assert.equal(restored.getSettings().error.code, 'proxy_settings_invalid');
  await writeFile(file, good);
  await assert.rejects(restored.saveSettings({ defaultMode: 'direct', expectedRevision: rev, reset: true }),
    err => err.status === 409);
  assert.equal(restored.getSettings().defaultMode, 'proxy');
  await writeFile(file, JSON.stringify({ version: 1, defaultMode: 'direct', revision: rev }));
  const changed = createMuseProxyStore(root);
  await stale(changed, rev);
  assert.ok(changed.getSettings().revision > rev);
  await rm(marker);
  await changed.refresh();
  const repaired = JSON.parse(await readFile(marker, 'utf8'));
  assert.equal(repaired.lastRevision, changed.getSettings().revision);
  await rm(file);
  const lost = createMuseProxyStore(root);
  assert.equal((await lost.resolveAccountRoute({ proxy_mode: 'inherit' })).valid, false);
  await writeFile(marker, 'configured');
  const legacy = createMuseProxyStore(root);
  await legacy.ready;
  const reset = await legacy.saveSettings({ ...proxy, reset: true, expectedRevision: legacy.getSettings().revision });
  assert.ok(reset.revision > repaired.lastRevision);
  await stale(createMuseProxyStore(root), 1);
  await stale(legacy, repaired.lastRevision);
  const prior = await readFile(file);
  await rm(marker);
  await mkdir(marker);
  await assert.rejects(legacy.saveSettings({ defaultMode: 'direct', expectedRevision: reset.revision, reset: true }),
    err => err.status === 503);
  assert.deepEqual(await readFile(file), prior);
  assert.equal((await legacy.resolveAccountRoute({ proxy_mode: 'inherit' })).valid, false);
  assert.equal((await legacy.resolveAccountRoute({ proxy_mode: 'direct' })).valid, true);
});

test('cold start from a proxy backup without a marker allocates a fresh persistent revision', async t => {
  const root = await tempRoot(t, 'muse-proxy-standalone-');
  const dir = join(root, 'muse');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'proxy-settings.json'), JSON.stringify({ version: 1, defaultMode: 'direct', revision: 2 }));
  const first = createMuseProxyStore(root);
  await assert.rejects(first.saveSettings({ defaultMode: 'direct', expectedRevision: 2 }), err => err.status === 409);
  const revision = first.getSettings().revision;
  assert.ok(revision > 2);
  const second = createMuseProxyStore(root);
  await second.ready;
  assert.equal(second.getSettings().revision, revision);
  assert.equal(second.getSettings().error, undefined);
});

test('proxy entry supports socks5 and HTTP Basic Auth without leaking credentials in public views', async t => {
  const root = await tempRoot(t, 'muse-proxy-auth-socks5-');
  const seenProxyAuth = [];
  const authProxy = http.createServer((req, res) => { res.writeHead(405); res.end(); });
  authProxy.on('connect', (req, clientSocket) => {
    seenProxyAuth.push(req.headers['proxy-authorization'] || null);
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    clientSocket.end();
  });
  authProxy.listen(0, '127.0.0.1');
  await once(authProxy, 'listening');
  t.after(() => new Promise(done => { authProxy.closeAllConnections?.(); authProxy.close(done); }));
  const authPort = authProxy.address().port;

  const file = await writeCatalogue(root, [
    { id: 'px-http-auth', name: 'HTTP认证', enabled: true, scheme: 'http', host: '127.0.0.1', port: authPort, username: 'alice', password: 'secret-password', version: '1' },
    { id: 'px-socks5', name: 'SOCKS5v6', enabled: true, scheme: 'socks5', host: '::1', port: 10808, username: 'bob', password: 'pw', version: '1' },
    { id: 'px-bad-user', name: '非法用户', enabled: true, scheme: 'http', host: '127.0.0.1', port: 10809, username: 'bad\r\nuser', password: 'pw', version: '1' }
  ]);
  const store = createMuseProxyStore(root, { cataloguePath: file });
  await store.ready;

  // Invalid username entry rejected; credentials omitted from public list & route view.
  const pubList = store.listPublicProxies();
  assert.equal(pubList.length, 2);
  assert.equal(JSON.stringify(pubList).includes('secret-password'), false);
  assert.equal(JSON.stringify(pubList).includes('alice'), false);

  const socksRoute = await store.resolveAccountRoute({ proxy_mode: 'proxy', proxy_id: 'px-socks5' });
  assert.equal(socksRoute.scheme, 'socks5');
  assert.equal(socksRoute.server, 'socks5://[::1]:10808');
  assert.equal(socksRoute.username, 'bob');
  const { publicRouteView } = await import('../muse-proxy.mjs');
  const pubView = publicRouteView(socksRoute);
  assert.equal(pubView.username, undefined);
  assert.equal(pubView.password, undefined);
  assert.equal(pubView.proxyUrl, undefined);

  // createHttpConnectFetch rejects SOCKS5 cleanly.
  const socksFetch = createHttpConnectFetch(socksRoute);
  await assert.rejects(
    () => socksFetch('https://example.com/'),
    err => isMuseProxyError(err) && err.code === 'proxy_unsupported_scheme'
  );

  // HTTP proxy sends Proxy-Authorization: Basic header.
  const httpRoute = await store.resolveAccountRoute({ proxy_mode: 'proxy', proxy_id: 'px-http-auth' });
  const httpFetch = createHttpConnectFetch(httpRoute);
  await assert.rejects(() => httpFetch('https://example.com/'), err => isMuseProxyError(err) && err.code === 'proxy_connect_failed');
  assert.equal(seenProxyAuth[0], `Basic ${Buffer.from('alice:secret-password').toString('base64')}`);
});
