import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { MuseAuthError, parseSetCookieHeaders } from './muse-accounts.mjs';
import {
  MAX_DELIVERED_MEDIA_BYTES,
  MuseCancelledError,
  MuseCvmUnsupportedError,
  MuseGatewayError,
  MuseGenerationError,
  MuseProtocolUnavailableError,
  MuseQuotaExhaustedError,
  MuseRateLimitError,
  VIDEO_LIMITS,
  museSideThreadUrl,
  referenceFileName,
  validateDeliveredMedia
} from './muse-media-utils.mjs';
import { MuseProxyError } from './muse-proxy.mjs';

const IPC_TURN_ID_RE = /^m(?:turn|sync|sess|del)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_MEDIA_FILE_RE = /^media-[0-9a-f]{32}$/;
const VALID_SUBMISSION_STATES = new Set(['not_submitted', 'submission_unknown', 'submitted']);
const PROTOCOL_TOKEN_RE = /^[\x21-\x7e]+$/;
const COOKIE_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_BAD_VALUE_RE = /[\x00-\x1f\x7f;]/;

function isLocalConnectError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.localConnectError === true) return true;
  const code = err.code || err.cause?.code || '';
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH';
}

function isMuseDomain(domain) {
  const clean = String(domain || 'muse.ai').trim().replace(/^\.+/, '').toLowerCase();
  return clean === 'muse.ai' || clean.endsWith('.muse.ai');
}

function shouldKeepProtocolCookie(name, value, domain) {
  if (!isMuseDomain(domain)) {
    if (!COOKIE_NAME_TOKEN_RE.test(name) || COOKIE_BAD_VALUE_RE.test(value)) {
      return false;
    }
  }
  return true;
}

function loopbackRequest(urlStr, { method = 'POST', headers = {}, body = null, signal, timeoutMs = 480_000, socketTimeoutMs, stream = false } = {}) {
  const url = new URL(urlStr);
  const hostname = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  const port = Number(url.port) || 80;
  const bodyBuf = body === null || body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
  const reqHeaders = { ...headers };
  if (bodyBuf && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
    reqHeaders['Content-Length'] = String(bodyBuf.length);
  }
  const effectiveTimeout = socketTimeoutMs ?? Math.max(30_000, (Number(timeoutMs) || 480_000) + 30_000);

  return new Promise((resolve, reject) => {
    let settled = false;
    let socketConnected = false;
    let requestWritten = false;
    let activeRes = null;

    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const makeAbortError = () => {
      if (signal?.reason instanceof Error) return signal.reason;
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      return err;
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      try { activeRes?.destroy(); } catch {}
      try { req.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => {
      const abortErr = makeAbortError();
      if (!settled) {
        fail(abortErr);
      } else {
        cleanupAbort();
        try { activeRes?.destroy(abortErr); } catch {}
        try { req.destroy(abortErr); } catch {}
      }
    };

    const req = http.request({
      hostname,
      port,
      path: `${url.pathname || '/'}${url.search || ''}`,
      method,
      headers: reqHeaders
    });

    req.on('socket', socket => {
      if (socket.connecting) {
        socket.once('connect', () => { socketConnected = true; });
      } else {
        socketConnected = true;
      }
    });

    req.setTimeout(effectiveTimeout, () => {
      const err = new Error('loopback request timeout');
      err.code = 'ETIMEDOUT';
      if (!socketConnected) err.localConnectError = true;
      req.destroy(err);
    });

    if (signal) {
      if (signal.aborted) {
        fail(makeAbortError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', err => {
      if (signal?.aborted) {
        fail(makeAbortError());
        return;
      }
      if (!socketConnected || (!requestWritten && isLocalConnectError(err))) {
        err.localConnectError = true;
      }
      fail(err);
    });

    req.on('response', res => {
      activeRes = res;
      settled = true;
      const status = res.statusCode || 0;
      const respHeaders = {
        get: name => {
          const v = res.headers[String(name).toLowerCase()];
          return Array.isArray(v) ? v.join(', ') : (v ?? null);
        }
      };

      if (stream) {
        const doneCleanup = () => cleanupAbort();
        res.once('end', doneCleanup);
        res.once('close', doneCleanup);
        res.once('error', doneCleanup);
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: respHeaders,
          body: res,
          async text() {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            return Buffer.concat(chunks).toString('utf8');
          },
          async json() {
            return JSON.parse(await this.text());
          }
        });
        return;
      }

      let bodyPromise = null;
      const readAll = () => {
        if (bodyPromise) return bodyPromise;
        bodyPromise = new Promise((resBuf, rejBuf) => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            cleanupAbort();
            resBuf(Buffer.concat(chunks));
          });
          res.on('error', err => {
            cleanupAbort();
            rejBuf(err);
          });
        });
        return bodyPromise;
      };
      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: respHeaders,
        body: null,
        async text() {
          return (await readAll()).toString('utf8');
        },
        async json() {
          return JSON.parse((await readAll()).toString('utf8'));
        }
      });
    });

    if (bodyBuf) {
      req.end(bodyBuf, () => { requestWritten = true; });
    } else {
      req.end(() => { requestWritten = true; });
    }
  });
}

function assertLoopbackUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || ''));
  } catch {
    throw new Error('LUMA_MUSE_PROTOCOL_URL 格式不正确，必须为本机回环 HTTP 地址。');
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('LUMA_MUSE_PROTOCOL_URL 只允许连接本机回环地址 (127.0.0.1 / localhost / [::1])。');
  }
  return url.origin;
}

function buildCookieEntriesForProtocol(account) {
  if (Array.isArray(account?.cookie_entries) && account.cookie_entries.length) {
    return account.cookie_entries
      .filter(e => e && typeof e.name === 'string' && e.name && e.value !== undefined && e.value !== null && String(e.value) !== '' &&
        shouldKeepProtocolCookie(e.name, String(e.value), e.domain || 'muse.ai'))
      .map(e => ({
        name: e.name,
        value: String(e.value),
        domain: e.domain || 'muse.ai',
        path: e.path || '/',
        secure: e.secure !== false,
        hostOnly: Boolean(e.hostOnly),
        ...(Number.isSafeInteger(Number(e.expires)) && Number(e.expires) > 0 ? { expires: Number(e.expires) } : {})
      }));
  }
  const out = [];
  for (const [name, value] of Object.entries(account?.cookies || {})) {
    if (!name || !value) continue;
    const meta = account?.cookie_meta?.[name];
    const domain = meta?.domain || 'muse.ai';
    if (!shouldKeepProtocolCookie(name, String(value), domain)) continue;
    const exp = account?.cookies_exp?.[name] ?? meta?.expires;
    out.push({
      name,
      value: String(value),
      domain,
      path: meta?.path || '/',
      secure: meta?.secure !== false,
      hostOnly: meta ? Boolean(meta.hostOnly) : true,
      ...(Number.isSafeInteger(Number(exp)) && Number(exp) > 0 ? { expires: Number(exp) } : {})
    });
  }
  return out;
}

function routeToProxyUrl(route) {
  if (!route || route.mode === 'direct') return null;
  if (!route.valid) {
    throw new MuseProxyError(route.errorCode || 'proxy_missing', route.errorMessage, { proxyId: route.proxyId });
  }
  if (typeof route.proxyUrl === 'string' && route.proxyUrl.trim()) {
    return route.proxyUrl.trim();
  }
  const rawHost = route.host || '127.0.0.1';
  const bareHost = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const host = bareHost.includes(':') ? `[${bareHost}]` : bareHost;
  const port = route.port;
  if (!port) {
    throw new MuseProxyError('proxy_missing', '代理线路缺少端口配置。', { proxyId: route.proxyId });
  }
  const scheme = route.scheme === 'socks5' ? 'socks5' : 'http';
  const auth = route.username
    ? `${encodeURIComponent(route.username)}:${encodeURIComponent(route.password || '')}@`
    : '';
  return `${scheme}://${auth}${host}:${port}`;
}

function parseSetCookieBatch(rawList, requestUrl, nowSec) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const fakeHeaders = { getSetCookie: () => rawList };
  return parseSetCookieHeaders(fakeHeaders, { nowSec, requestUrl: requestUrl || 'https://muse.ai/' }).ops;
}

/**
 * Read and parse all unacknowledged Set-Cookie entries from `<turnDir>/cookies.ndjson`.
 */
export async function readCookieWal(turnDir, { afterSeq = 0, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const walPath = join(turnDir, 'cookies.ndjson');
  let raw;
  try {
    raw = await readFile(walPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { ops: [], lastSeq: afterSeq, expectedCookieRev: undefined };
    throw err;
  }
  const ops = [];
  let lastSeq = afterSeq;
  let expectedCookieRev;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // Ignore a trailing truncated line after an abrupt crash.
      continue;
    }
    const seq = Number(entry?.seq || 0);
    if (Number.isSafeInteger(entry?.expectedCookieRev)) {
      expectedCookieRev = entry.expectedCookieRev;
    }
    if (!Number.isSafeInteger(seq) || seq <= lastSeq) continue;
    lastSeq = seq;
    const ts = Number(entry.ts);
    const received = Number.isFinite(ts) && ts > 0 ? Math.min(nowSec, Math.floor(ts > 1e12 ? ts / 1000 : ts)) : nowSec;
    for (const op of parseSetCookieBatch(entry.setCookies, entry.requestUrl, received)) {
      if (op.type === 'set' && op.entry.expires != null && op.entry.expires <= nowSec) {
        const { name, domain, path, hostOnly } = op.entry;
        ops.push({ type: 'revoke', name, domain, path, hostOnly });
      } else ops.push(op);
    }
  }
  return { ops, lastSeq, expectedCookieRev };
}

function mapProtocolError(code, { submissionState, pendingVerification = false, route = null, fallbackState = 'submission_unknown' } = {}) {
  const resolvedState = VALID_SUBMISSION_STATES.has(submissionState) ? submissionState : fallbackState;
  const proxyId = route?.proxyId || null;
  let err;
  switch (code) {
    case 'protocol_unauthorized':
      err = new MuseProtocolUnavailableError('protocol_unauthorized', '本地 Muse 协议服务令牌不匹配。');
      err.pendingVerification = false;
      return err;
    case 'protocol_unreachable':
      err = new MuseProtocolUnavailableError('protocol_unreachable', '本地 Muse 协议服务暂不可用。');
      err.pendingVerification = false;
      return err;
    case 'invalid_cookie':
      err = new MuseAuthError('Muse Cookie 格式无效，请重新导入。');
      err.submissionState = 'not_submitted';
      err.promptSent = false;
      err.pendingVerification = false;
      return err;
    case 'auth_expired':
    case 'auth_required':
    case 'missing_session':
      err = new MuseAuthError('Muse 会话认证已失效或需要重新验证，请重新导入 Cookie。');
      break;
    case 'quota_exhausted':
      err = new MuseQuotaExhaustedError('该 Muse 账号官网额度已用尽。');
      break;
    case 'video_limit':
    case 'video_daily_limit':
    case 'video_weekly_limit':
    case 'video_region_blocked':
      err = new MuseGenerationError(VIDEO_LIMITS[code].note);
      err.code = code;
      break;
    case 'startup_not_ready':
      err = new MuseGenerationError('Muse 工作区仍在启动，请稍后重试。');
      err.code = code;
      break;
    case 'protocol_busy':
      err = new MuseGenerationError('本地 Muse 协议服务并发已满，请稍后重试。');
      err.code = 'protocol_busy';
      break;
    case 'rate_limited':
      err = new MuseRateLimitError('Muse 上游请求频率或并发受限，请稍后重试。');
      break;
    case 'cvm_required':
      err = new MuseCvmUnsupportedError('该 Muse 账号工作区要求机密虚拟机（CVM）验证，纯协议模式暂不支持。');
      break;
    case 'waf_blocked':
      err = new MuseProxyError('proxy_waf_blocked', 'Muse 出口触发访问挑战 (WAF)，请稍后重试或切换代理线路。', { proxyId });
      break;
    case 'proxy_error':
      err = new MuseProxyError('proxy_connect_failed', 'Muse 代理线路连接失败。', { proxyId });
      break;
    case 'cancelled':
      err = new MuseCancelledError();
      break;
    case 'pending_approval':
    case 'pending_review':
    case 'pending_network_review':
    case 'approval_query_failed':
    case 'approval_unrecognized':
    case 'approval_uncertain':
    case 'approval_changed':
      err = new MuseGenerationError({
        pending_approval: 'Muse 返回了待处理的授权请求，请同步核对该轮权限。',
        pending_network_review: 'Muse 正在等待联网授权，请及时到 Muse 官网核对。处理后或请求超时后，点击「同步」获取回复。',
        pending_review: 'Muse 上游有审核任务，请在官网核对后同步。',
        approval_query_failed: '暂时无法查询 Muse 审批状态，请稍后同步，勿重复发送。',
        approval_unrecognized: '无法核实 Muse 审批信息，已暂停处理。请同步或在官网核对。',
        approval_uncertain: 'Muse 未确认审批结果，请在官网核对后同步，勿重复操作。',
        approval_changed: 'Muse 审批请求已变化或失效，请重新同步。'
      }[code]);
      err.code = code;
      break;
    case 'pending_verification':
      err = new MuseGenerationError('Muse 本轮回复尚未确认完成，请稍后点击同步核对结果。');
      err.code = 'pending_verification';
      break;
    case 'unmatched':
      err = new MuseGenerationError('无法唯一确认该轮对话的上游归属，已保留待核对状态。');
      err.code = 'unmatched';
      break;
    case 'delete_not_verified':
      err = new MuseGenerationError('Muse 官网会话删除结果无法确认，请管理员核对。');
      err.code = 'delete_not_verified';
      break;
    case 'timeout':
      err = new MuseGatewayError('Muse 协议服务请求超时。');
      err.code = 'timeout';
      break;
    case 'media_limit':
    case 'invalid_media':
    case 'unsupported_media':
    case 'empty_media':
    case 'upload_limit':
      err = new MuseGenerationError(`Muse 媒体处理失败 (${code})。`);
      err.code = code;
      break;
    default:
      if (String(code || '').startsWith('ws_') || ['gateway_error', 'wake_rejected', 'vm_not_assigned', 'vm_disabled', 'vm_identity_mismatch', 'forbidden', 'forbidden_html'].includes(code)) {
        err = new MuseGatewayError(`Muse 云端工作区连接失败 (${code})。`);
        err.code = code || 'muse_gateway_error';
      } else {
        err = new MuseGenerationError(`Muse 协议执行失败 (${code || 'unknown'})。`);
        err.code = code || 'muse_generation_error';
      }
      break;
  }
  err.submissionState = resolvedState;
  err.promptSent = resolvedState !== 'not_submitted';
  err.pendingVerification = Boolean(pendingVerification || code === 'unmatched' || code === 'pending_verification' || ['pending_approval', 'pending_review', 'pending_network_review', 'approval_query_failed', 'approval_unrecognized', 'approval_uncertain'].includes(code));
  return err;
}

function mapRustQuotaDetail(payload, nowSec) {
  const detail = payload?.quota;
  if (!detail || typeof detail !== 'object') return null;
  const usedPct = typeof detail.planUsedPercent === 'number'
    ? detail.planUsedPercent
    : (typeof payload.remaining === 'number' ? Math.max(0, Math.min(100, 100 - payload.remaining)) : null);
  const unlimited = detail.unlimited ?? (detail.planValue === '无限额度');
  if (usedPct === null && !unlimited) return null;
  const extraUsedPct = typeof detail.extraUsedPercent === 'number' ? detail.extraUsedPercent : null;
  return {
    plan: detail.planLabel || null,
    weeklyUsedPct: detail.exhausted && !unlimited ? 100 : usedPct ?? 0,
    weeklyResetAt: detail.weeklyResetAt ?? null,
    exhausted: Boolean(detail.exhausted),
    weeklyReset: detail.planSubtext || null,
    extraUsedPct,
    extraLeft: detail.extraBalance != null ? String(detail.extraBalance) : detail.extraValue || null,
    extraExpires: detail.extraSubtext === '从不过期' ? 'never' : null,
    unlimited,
    source: 'http',
    checkedAt: nowSec
  };
}

export function createMuseProtocolEngine(storageRoot, {
  baseUrl = process.env.LUMA_MUSE_PROTOCOL_URL || 'http://127.0.0.1:18421',
  allowUnconfigured = false,
  token = process.env.LUMA_MUSE_PROTOCOL_TOKEN || process.env.MUSE_PROTOCOL_TOKEN || '',
  ipcRoot = process.env.LUMA_MUSE_IPC_ROOT || join(storageRoot, 'muse-ipc'),
  groupShared = process.env.LUMA_MUSE_IPC_GROUP_SHARED === '1',
  fetchImpl,
  now = Date.now
} = {}) {
  const origin = assertLoopbackUrl(baseUrl);
  const useCustomFetch = fetchImpl !== undefined;
  const isEmptyToken = typeof token === 'string' ? token === '' : !token;
  const isValidToken = typeof token === 'string' && token.length >= 32 && PROTOCOL_TOKEN_RE.test(token);
  // The gallery may run without Muse. Never contact IPC without valid credentials.
  if (allowUnconfigured && !isValidToken) {
    const configError = isEmptyToken ? 'missing_token' : 'invalid_token';
    const message = isEmptyToken
      ? '尚未配置 Muse 协议服务令牌。'
      : 'Muse 协议服务令牌格式无效（至少需要 32 个可见 ASCII 字符）。';
    const unavailable = async () => {
      throw new MuseProtocolUnavailableError('protocol_unconfigured', message);
    };
    return {
      driverKind: 'protocol',
      configured: false,
      configError,
      health: async () => ({
        ok: false,
        mode: isEmptyToken ? 'unconfigured' : 'invalid_token',
        error: message
      }),
      testAccount: unavailable,
      probeEgress: unavailable
    };
  }
  if (!isValidToken) {
    throw new Error(isEmptyToken
      ? 'LUMA_MUSE_PROTOCOL_TOKEN 至少需要 32 个字符。'
      : 'LUMA_MUSE_PROTOCOL_TOKEN 至少需要 32 个可见 ASCII 字符。');
  }
  let cachedSubActionId = null;
  const diagnostics = { orphanCount: 0, recoveryFailures: 0, rateLimited: 0, waf: 0, cvm: 0, pending: 0 };
  function transport(url, opts) {
    if (useCustomFetch) return fetchImpl(url, opts);
    return loopbackRequest(url, opts);
  }
  function protocolError(code, options) {
    const key = { rate_limited: 'rateLimited', waf_blocked: 'waf', cvm_required: 'cvm',
      pending_approval: 'pending', pending_verification: 'pending', unmatched: 'pending' }[code];
    if (typeof diagnostics[key] === 'number') diagnostics[key]++;
    if (['gateway_error', 'timeout', 'protocol_busy', 'proxy_error'].includes(code)) {
      diagnostics.lastError = code;
      diagnostics.lastErrorAt = now();
    }
    return mapProtocolError(code, options);
  }

  async function prepareTurnDir(turnId, { accountId = null, expectedCookieRev = 0 } = {}) {
    if (!IPC_TURN_ID_RE.test(turnId)) {
      throw new Error(`非法协议操作编号: ${turnId}`);
    }
    const turnDir = join(ipcRoot, turnId);
    const inputDir = join(turnDir, 'input');
    const outputDir = join(turnDir, 'output');
    const dirMode = groupShared ? 0o770 : 0o700;
    await mkdir(ipcRoot, { recursive: true, mode: dirMode });
    await mkdir(inputDir, { recursive: true, mode: dirMode });
    await mkdir(outputDir, { recursive: true, mode: dirMode });
    if (groupShared && process.platform !== 'win32') {
      await chmod(ipcRoot, 0o2770).catch(() => {});
      await chmod(turnDir, 0o2770).catch(() => {});
      await chmod(inputDir, 0o2770).catch(() => {});
      await chmod(outputDir, 0o2770).catch(() => {});
    }
    await writeFile(
      join(turnDir, 'meta.json'),
      JSON.stringify({ turnId, accountId, expectedCookieRev, createdAt: now() }),
      { mode: 0o600 }
    );
    return { turnDir, inputDir, outputDir };
  }

  async function persistCookies(tracker, onCookies, update) {
    if (!onCookies) return;
    try {
      await onCookies(update);
    } catch (error) {
      if (!tracker.retainWal) diagnostics.orphanCount++;
      tracker.retainWal = true;
      throw Object.assign(new MuseGenerationError('Muse 登录状态保存失败，已保留恢复记录。'), {
        code: 'cookie_persistence_failed', cause: error
      });
    }
  }

  async function drainWal(turnDir, tracker, onCookies) {
    const nowSec = Math.floor(now() / 1000);
    const wal = await readCookieWal(turnDir, { afterSeq: tracker.lastSeq, nowSec }).catch(err => {
      tracker.retainWal = true;
      throw err;
    });
    if (wal.ops.length) {
      tracker.ops.push(...wal.ops);
      try {
        await persistCookies(tracker, onCookies, {
          rotatedOps: wal.ops,
          expectedCookieRev: wal.expectedCookieRev ?? tracker.expectedCookieRev
        });
      } catch (err) {
        tracker.retainWal = true;
        if (err && typeof err === 'object') {
          err.rotatedOps = tracker.ops.slice();
          err.expectedCookieRev = wal.expectedCookieRev ?? tracker.expectedCookieRev;
        }
        throw err;
      }
      tracker.lastSeq = wal.lastSeq;
    }
    return {
      rotatedOps: tracker.ops.length ? tracker.ops.slice() : null,
      expectedCookieRev: tracker.expectedCookieRev
    };
  }

  async function requestJson(routePath, body, { turnDir, tracker, onCookies, route, fallbackState = 'not_submitted', signal, timeoutMs } = {}) {
    let res;
    try {
      res = await transport(`${origin}/v1/${routePath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(body),
        signal,
        ...(timeoutMs ? { timeoutMs } : {})
      });
    } catch (err) {
      const drained = turnDir ? await drainWal(turnDir, tracker, onCookies) : null;
      const mapped = err?.name === 'AbortError' || signal?.aborted
        ? protocolError('cancelled', { submissionState: fallbackState, route, fallbackState })
        : isLocalConnectError(err)
          ? protocolError('protocol_unreachable', { submissionState: 'not_submitted', route, fallbackState: 'not_submitted' })
          : protocolError('gateway_error', { submissionState: fallbackState, route, fallbackState });
      if (drained?.rotatedOps) {
        mapped.rotatedOps = drained.rotatedOps;
        mapped.expectedCookieRev = drained.expectedCookieRev;
      }
      throw mapped;
    }

    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    const drained = turnDir ? await drainWal(turnDir, tracker, onCookies) : null;

    if (!res.ok || !payload || payload.type === 'error' || payload.error) {
      const errCode = res.status === 401 || payload?.error === 'protocol_unauthorized'
        ? 'protocol_unauthorized'
        : (payload?.error || (res.status === 429 ? 'protocol_busy' : 'gateway_error'));
      const err = protocolError(errCode, {
        submissionState: errCode === 'protocol_unauthorized' ? 'not_submitted' : payload?.submissionState,
        pendingVerification: errCode === 'protocol_unauthorized' ? false : payload?.pendingVerification,
        route,
        fallbackState: errCode === 'protocol_unauthorized' ? 'not_submitted' : fallbackState
      });
      if (err.code === 'pending_network_review') err.networkApproval = payload?.networkApproval;
      if (drained?.rotatedOps) {
        err.rotatedOps = drained.rotatedOps;
        err.expectedCookieRev = drained.expectedCookieRev;
      }
      throw err;
    }

    return {
      payload,
      rotatedOps: drained?.rotatedOps || null,
      expectedCookieRev: tracker?.expectedCookieRev
    };
  }

  async function validateOutputMediaList(outputDir, payload) {
    const rawMedia = payload.media;
    const validated = [];
    let missingVideo = Number.isSafeInteger(payload.missingVideo) && payload.missingVideo > 0 ? payload.missingVideo : 0;
    let missing = Math.max(missingVideo, Number.isSafeInteger(payload.missing) ? payload.missing : 0);
    for (const item of rawMedia || []) {
      const fileName = String(item?.file || '');
      const rawKind = String(item?.kind || '').toLowerCase();
      const isDocument = rawKind === 'document' || rawKind === 'file';
      const expectedKind = rawKind === 'video' ? 'video' : rawKind === 'image' ? 'image' : rawKind === 'audio' ? 'audio' : null;
      if (!SAFE_MEDIA_FILE_RE.test(fileName)) {
        missing++;
        if (expectedKind === 'video') missingVideo++;
        continue;
      }
      const fullPath = join(outputDir, fileName);
      try {
        if (isDocument) {
          const info = await lstat(fullPath);
          if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_DELIVERED_MEDIA_BYTES) {
            throw new Error('invalid document');
          }
          validated.push({
            tempPath: fullPath,
            type: 'document',
            mime: 'application/octet-stream',
            ext: '.bin',
            name: referenceFileName(item?.name || 'muse-file.bin'),
            size: info.size,
            duration: null,
            width: null,
            height: null,
            sha256: item.sha256 || null
          });
          continue;
        }
        if (!expectedKind) throw new Error('unknown media kind');
        const meta = await validateDeliveredMedia(fullPath, { expectedKind, originalName: item?.name || fileName });
        if (meta.type === 'video' && !meta.duration) throw new Error('invalid video duration');
        validated.push({
          tempPath: fullPath,
          type: meta.type,
          mime: meta.mime,
          ext: meta.ext,
          name: item?.name ? referenceFileName(item.name) : `muse-${meta.type}${meta.ext}`,
          size: meta.size,
          duration: meta.duration,
          width: meta.width ?? null,
          height: meta.height ?? null,
          sha256: item.sha256 || null
        });
      } catch {
        missing++;
        if (expectedKind === 'video') missingVideo++;
      }
    }
    return { media: validated, missing, missingVideo };
  }

  return {
    driverKind: 'protocol',
    supportsVerifyOnly: true,
    ipcRoot,
    diagnostics: () => ({ ...diagnostics }),
    async health() {
      let res;
      try {
        res = await transport(`${origin}/v1/healthz`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(2500),
          socketTimeoutMs: 2500
        });
      } catch {
        throw new MuseProtocolUnavailableError('protocol_unreachable', '无法连接本地 Muse 协议服务。');
      }
      if (res.status === 401) {
        return { ok: false, mode: 'unauthorized', authChecked: true, error: '协议服务令牌不匹配' };
      }
      if (res.status === 404) {
        let fb;
        try {
          fb = await transport(`${origin}/healthz`, {
            method: 'GET',
            signal: AbortSignal.timeout(2500),
            socketTimeoutMs: 2500
          });
        } catch {
          throw new MuseProtocolUnavailableError('protocol_unreachable', '无法连接本地 Muse 协议服务。');
        }
        if (!fb.ok) throw new MuseGatewayError(`协议服务健康检查失败 (HTTP ${fb.status})。`);
        const json = await fb.json();
        return { ...json, ok: true, authChecked: false };
      }
      if (!res.ok) throw new MuseGatewayError(`协议服务健康检查失败 (HTTP ${res.status})。`);
      const json = await res.json();
      return { ...json, authChecked: true };
    },
    async createSession({ account, route, title = '', turnId = `msess-${randomUUID()}`, signal, onCookies }) {
      const expectedCookieRev = account.cookie_rev ?? 0;
      const { turnDir } = await prepareTurnDir(turnId, { accountId: account.id, expectedCookieRev });
      const tracker = { lastSeq: 0, ops: [], expectedCookieRev };
      try {
        const { payload, rotatedOps } = await requestJson('sessions/create', {
          turnId,
          cookies: buildCookieEntriesForProtocol(account),
          expectedCookieRev,
          title: String(title || '').slice(0, 70),
          proxy: routeToProxyUrl(route)
        }, { turnDir, tracker, onCookies, route, fallbackState: 'not_submitted', signal });
        return {
          sessionId: payload.sessionId,
          threadUrlHint: payload.threadUrlHint || `https://muse.ai/thread/${payload.sessionId}`,
          rotatedOps,
          expectedCookieRev
        };
      } finally {
        if (!tracker.retainWal) await rm(turnDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async runTurn({
      account,
      route,
      sessionId,
      requestNodeId,
      turnId = `mturn-${randomUUID()}`,
      prompt = '',
      attachments = [],
      timeoutMs = 480_000,
      autoApproveSafeTools = false,
      extraDangerKeywords = [],
      signal,
      onProgress,
      onCookies
    }) {
      const expectedCookieRev = account.cookie_rev ?? 0;
      const { turnDir, inputDir, outputDir } = await prepareTurnDir(turnId, { accountId: account.id, expectedCookieRev });
      const tracker = { lastSeq: 0, ops: [], expectedCookieRev };
      let keepDirForCaller = false;
      let latestSubmissionState = 'not_submitted';
      let requestDispatched = false;

      try {
        const inputAttachments = [];
        for (const [i, att] of (attachments || []).entries()) {
          if (signal?.aborted) {
            throw protocolError('cancelled', { submissionState: 'not_submitted', route, fallbackState: 'not_submitted' });
          }
          const safeName = referenceFileName(att.name || `ref-${i}.bin`);
          const stagedFile = 'input-' + i + '.bin';
          const stagedPath = join(inputDir, stagedFile);
          await copyFile(att.path, stagedPath);
          if (groupShared && process.platform !== 'win32') {
            await chmod(stagedPath, 0o640).catch(() => {});
          }
          inputAttachments.push({
            file: stagedFile,
            name: safeName,
            mime: att.mime || ''
          });
        }

        const reqBody = {
          turnId,
          cookies: buildCookieEntriesForProtocol(account),
          expectedCookieRev,
          sessionId,
          requestNodeId,
          text: String(prompt || ''),
          attachments: inputAttachments,
          autoApproveSafeTools: Boolean(autoApproveSafeTools),
          extraDangerKeywords: Array.isArray(extraDangerKeywords) ? extraDangerKeywords : [],
          proxy: routeToProxyUrl(route),
          timeoutMs: Math.max(1000, Math.min(900_000, Math.trunc(Number(timeoutMs) || 480_000)))
        };

        requestDispatched = true;
        const clampedTurnTimeout = Math.max(1000, Math.min(900_000, Math.trunc(Number(timeoutMs) || 480_000)));
        const res = await transport(`${origin}/v1/turns/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify(reqBody),
          signal,
          timeoutMs: clampedTurnTimeout,
          stream: true
        });

        if (!res.ok) {
          let errPayload = null;
          try {
            errPayload = await res.json();
          } catch {
            errPayload = null;
          }
          const drained = await drainWal(turnDir, tracker, onCookies);
          const errCode = res.status === 401 || errPayload?.error === 'protocol_unauthorized'
            ? 'protocol_unauthorized'
            : (errPayload?.error || (res.status === 429 ? 'protocol_busy' : 'gateway_error'));
          const err = protocolError(errCode, {
            submissionState: errCode === 'protocol_unauthorized' ? 'not_submitted' : errPayload?.submissionState,
            pendingVerification: errCode === 'protocol_unauthorized' ? false : errPayload?.pendingVerification,
            route,
            fallbackState: res.status === 400 || res.status === 401 || res.status === 429 ? 'not_submitted' : 'submission_unknown'
          });
          if (drained?.rotatedOps) {
            err.rotatedOps = drained.rotatedOps;
            err.expectedCookieRev = drained.expectedCookieRev;
          }
          throw err;
        }

        // Stream NDJSON lines from Rust protocol service.
        let completeEvent = null;
        let errorEvent = null;
        const decoder = new TextDecoder();
        let buffer = '';
        const processLine = async rawLine => {
          const line = rawLine.trim();
          if (!line) return;
          const ev = JSON.parse(line);
          if (VALID_SUBMISSION_STATES.has(ev.submissionState)) {
            latestSubmissionState = ev.submissionState;
          }
          if (ev.type === 'cookies') {
            const seq = Number(ev.seq || 0);
            if (seq > tracker.lastSeq) {
              const ops = parseSetCookieBatch(ev.setCookies, ev.requestUrl, Math.floor(now() / 1000));
              if (ops.length) {
                tracker.ops.push(...ops);
                try {
                  await persistCookies(tracker, onCookies, { rotatedOps: ops, expectedCookieRev });
                } catch (err) {
                  tracker.retainWal = true;
                  if (err && typeof err === 'object') {
                    err.rotatedOps = tracker.ops.slice();
                    err.expectedCookieRev = expectedCookieRev;
                  }
                  throw err;
                }
              }
              tracker.lastSeq = seq;
            }
            return;
          }
          if (ev.type === 'progress') {
            onProgress?.({ stage: ev.stage || 'streaming', submissionState: latestSubmissionState, ackMessageId: ev.ackMessageId });
            return;
          }
          if (ev.type === 'complete') {
            completeEvent = ev;
            return;
          }
          if (ev.type === 'error') {
            errorEvent = ev;
          }
        };

        if (res.body) {
          for await (const chunk of res.body) {
            buffer += decoder.decode(chunk, { stream: true });
            let nl;
            while ((nl = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, nl);
              buffer = buffer.slice(nl + 1);
              await processLine(line);
            }
          }
          buffer += decoder.decode();
          if (buffer.trim()) await processLine(buffer);
        } else {
          const fullText = await res.text();
          for (const line of fullText.split(/\r?\n/)) {
            await processLine(line);
          }
        }

        const drained = await drainWal(turnDir, tracker, onCookies);

        if (errorEvent) {
          const err = protocolError(errorEvent.error, {
            submissionState: errorEvent.submissionState ?? latestSubmissionState,
            pendingVerification: errorEvent.pendingVerification,
            route,
            fallbackState: 'submission_unknown'
          });
          if (err.code === 'pending_network_review') err.networkApproval = errorEvent.networkApproval;
          if (drained.rotatedOps) {
            err.rotatedOps = drained.rotatedOps;
            err.expectedCookieRev = drained.expectedCookieRev;
          }
          throw err;
        }

        if (!completeEvent) {
          const fallback = latestSubmissionState === 'submitted' ? 'submitted' : 'submission_unknown';
          const err = protocolError('gateway_error', {
            submissionState: fallback,
            pendingVerification: true,
            route,
            fallbackState: fallback
          });
          if (drained.rotatedOps) {
            err.rotatedOps = drained.rotatedOps;
            err.expectedCookieRev = drained.expectedCookieRev;
          }
          throw err;
        }

        if ((completeEvent.requestNodeId && completeEvent.requestNodeId !== requestNodeId) ||
            (completeEvent.sessionId && completeEvent.sessionId !== sessionId)) {
          throw protocolError('unmatched', { submissionState: 'submitted', route });
        }
        const { media, missing, missingVideo } = await validateOutputMediaList(outputDir, completeEvent);
        keepDirForCaller = true;
        return {
          driver: 'protocol',
          sessionId,
          requestNodeId: completeEvent.requestNodeId || requestNodeId,
          ackMessageId: completeEvent.ackMessageId,
          mediaKey: completeEvent.mediaKey,
          threadUrl: `https://muse.ai/thread/${sessionId}`,
          submissionState: completeEvent.submissionState || 'submitted',
          text: completeEvent.text || '',
          media,
          missing,
          missingVideo,
          downloadDir: turnDir,
          rotatedOps: drained.rotatedOps,
          expectedCookieRev
        };
      } catch (err) {
        if (!keepDirForCaller) {
          const drained = err?.code === 'cookie_persistence_failed'
            ? { rotatedOps: err.rotatedOps || (tracker.ops.length ? tracker.ops.slice() : null), expectedCookieRev: tracker.expectedCookieRev }
            : await drainWal(turnDir, tracker, onCookies);
          if (err instanceof MuseProtocolUnavailableError) {
            err.submissionState = 'not_submitted';
            err.promptSent = false;
            if (drained?.rotatedOps && !err.rotatedOps) {
              err.rotatedOps = drained.rotatedOps;
              err.expectedCookieRev = drained.expectedCookieRev;
            }
            throw err;
          }
          if (isLocalConnectError(err)) {
            const unavailable = protocolError('protocol_unreachable', {
              submissionState: 'not_submitted',
              route,
              fallbackState: 'not_submitted'
            });
            if (drained?.rotatedOps) {
              unavailable.rotatedOps = drained.rotatedOps;
              unavailable.expectedCookieRev = drained.expectedCookieRev;
            }
            throw unavailable;
          }
          if (err?.name === 'AbortError' || signal?.aborted) {
            const fallback = requestDispatched
              ? (latestSubmissionState === 'submitted' ? 'submitted' : 'submission_unknown')
              : 'not_submitted';
            const cancelled = protocolError('cancelled', {
              submissionState: fallback,
              route,
              fallbackState: fallback
            });
            if (drained?.rotatedOps) {
              cancelled.rotatedOps = drained.rotatedOps;
              cancelled.expectedCookieRev = drained.expectedCookieRev;
            }
            throw cancelled;
          }
          if (err && typeof err === 'object') {
            if (!VALID_SUBMISSION_STATES.has(err.submissionState)) {
              const fallback = requestDispatched
                ? (latestSubmissionState === 'submitted' ? 'submitted' : 'submission_unknown')
                : 'not_submitted';
              err.submissionState = fallback;
              err.promptSent = fallback !== 'not_submitted';
            }
            if (drained?.rotatedOps && !err.rotatedOps) {
              err.rotatedOps = drained.rotatedOps;
              err.expectedCookieRev = drained.expectedCookieRev;
            }
          }
        }
        throw err;
      } finally {
        if (!keepDirForCaller) {
          if (!tracker.retainWal) await rm(turnDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
    async approval({ account, route, sessionId, requestNodeId, extraDangerKeywords = [], action, snapshot, onCookies }) {
      const turnId = 'msync-' + randomUUID();
      const expectedCookieRev = account.cookie_rev ?? 0;
      const { turnDir } = await prepareTurnDir(turnId, { accountId: account.id, expectedCookieRev });
      const tracker = { lastSeq: 0, ops: [], expectedCookieRev };
      try {
        const { payload } = await requestJson(action ? 'approvals/decide' : 'approvals/inspect', {
          turnId, sessionId, requestNodeId, expectedCookieRev, extraDangerKeywords,
          cookies: buildCookieEntriesForProtocol(account), proxy: routeToProxyUrl(route),
          approvalAction: action, approvalSnapshot: snapshot, timeoutMs: 35000
        }, { turnDir, tracker, onCookies, route, timeoutMs: 36000 });
        return payload;
      } finally {
        if (!tracker.retainWal) await rm(turnDir, { recursive: true, force: true });
      }
    },
    async syncThread({
      account,
      route,
      sessionId,
      pendingRequests = [],
      extraDangerKeywords = [],
      timeoutMs = 480_000,
      turnId = `msync-${randomUUID()}`,
      signal,
      onCookies
    }) {
      const expectedCookieRev = account.cookie_rev ?? 0;
      const { turnDir, outputDir } = await prepareTurnDir(turnId, { accountId: account.id, expectedCookieRev });
      const tracker = { lastSeq: 0, ops: [], expectedCookieRev };
      const clampedTimeoutMs = Math.max(1000, Math.min(900_000, Math.trunc(Number(timeoutMs) || 480_000)));
      let keepDirForCaller = false;
      try {
        const { payload, rotatedOps } = await requestJson('turns/sync', {
          turnId,
          cookies: buildCookieEntriesForProtocol(account),
          expectedCookieRev,
          sessionId,
          timeoutMs: clampedTimeoutMs,
          extraDangerKeywords,
          pendingRequests: pendingRequests.map(p => ({
            sessionId: p.sessionId || sessionId,
            requestNodeId: p.requestNodeId,
            ackMessageId: p.ackMessageId,
            legacyAnchor: p.legacyAnchor,
            ...(Array.isArray(p.legacyAnchorFallbacks) && p.legacyAnchorFallbacks.length
              ? { legacyAnchorFallbacks: p.legacyAnchorFallbacks }
              : {}),
            knownMedia: p.knownMedia
          })),
          proxy: routeToProxyUrl(route)
        }, { turnDir, tracker, onCookies, route, fallbackState: 'not_submitted', signal, timeoutMs: clampedTimeoutMs });

        const replies = [];
        for (const item of payload.replies || []) {
          const checked = await validateOutputMediaList(outputDir, item);
          replies.push({
            requestNodeId: item.requestNodeId,
            matchedNodeId: item.matchedNodeId,
            mediaKey: item.mediaKey,
            error: item.error,
            text: item.text || '',
            media: checked.media,
            missing: checked.missing,
            missingVideo: checked.missingVideo
          });
        }
        keepDirForCaller = true;
        return {
          driver: 'protocol',
          replies,
          downloadDir: turnDir,
          rotatedOps,
          expectedCookieRev
        };
      } finally {
        if (!keepDirForCaller) {
          if (!tracker.retainWal) await rm(turnDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
    async deleteThread({ account, route, sessionId, threadUrl, verifyOnly = false, turnId = `mdel-${randomUUID()}`, signal, onCookies }) {
      const targetId = sessionId || museSideThreadUrl(threadUrl)?.pathname.slice('/thread/'.length) || '';
      if (!targetId) {
        const err = new MuseGenerationError('缺少可删除的 Muse 协议会话编号。');
        err.code = 'invalid_target';
        throw err;
      }
      const expectedCookieRev = account.cookie_rev ?? 0;
      const { turnDir } = await prepareTurnDir(turnId, { accountId: account.id, expectedCookieRev });
      const tracker = { lastSeq: 0, ops: [], expectedCookieRev };
      try {
        const { payload, rotatedOps } = await requestJson(verifyOnly ? 'sessions/verify-delete' : 'sessions/delete', {
          turnId,
          cookies: buildCookieEntriesForProtocol(account),
          expectedCookieRev,
          sessionId: targetId,
          proxy: routeToProxyUrl(route)
        }, { turnDir, tracker, onCookies, route, fallbackState: 'submission_unknown', signal });
        if (!payload?.deleted || !payload?.verified || (payload.sessionId && payload.sessionId !== targetId)) {
          throw protocolError('delete_not_verified', { submissionState: 'submission_unknown', route });
        }
        return { deleted: true, verified: true, sessionId: targetId, rotatedOps, expectedCookieRev };
      } finally {
        if (!tracker.retainWal) await rm(turnDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async testAccount({ account, route, turnId = `msess-${randomUUID()}`, signal, onCookies }) {
      const expectedCookieRev = account.cookie_rev ?? 0;
      const { turnDir } = await prepareTurnDir(turnId, { accountId: account.id, expectedCookieRev });
      const tracker = { lastSeq: 0, ops: [], expectedCookieRev };
      try {
        const { rotatedOps } = await requestJson('accounts/test', {
          turnId,
          cookies: buildCookieEntriesForProtocol(account),
          expectedCookieRev,
          proxy: routeToProxyUrl(route)
        }, { turnDir, tracker, onCookies, route, fallbackState: 'not_submitted', signal });
        return {
          ok: true,
          note: '协议连接测试通过',
          rotatedOps,
          expectedCookieRev
        };
      } finally {
        if (!tracker.retainWal) await rm(turnDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async keepaliveAccount({ account, route, wakeVm = false, turnId = `msess-${randomUUID()}`, signal, onCookies }) {
      const expectedCookieRev = account.cookie_rev ?? 0;
      const { turnDir } = await prepareTurnDir(turnId, { accountId: account.id, expectedCookieRev });
      const tracker = { lastSeq: 0, ops: [], expectedCookieRev };
      try {
        const { payload, rotatedOps } = await requestJson('accounts/keepalive', {
          turnId,
          cookies: buildCookieEntriesForProtocol(account),
          expectedCookieRev,
          wakeVm: Boolean(wakeVm),
          proxy: routeToProxyUrl(route)
        }, { turnDir, tracker, onCookies, route, fallbackState: 'not_submitted', signal });
        return {
          ok: Boolean(payload.ok),
          assigned: payload.assigned !== false && Boolean(payload.ok),
          vmState: payload.vmState ?? null,
          wakeOk: payload.wakeOk ?? null,
          rotatedOps,
          expectedCookieRev
        };
      } finally {
        if (!tracker.retainWal) await rm(turnDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async checkQuota({ account, route, turnId = `msess-${randomUUID()}`, signal, onCookies }) {
      const expectedCookieRev = account.cookie_rev ?? 0;
      const { turnDir } = await prepareTurnDir(turnId, { accountId: account.id, expectedCookieRev });
      const tracker = { lastSeq: 0, ops: [], expectedCookieRev };
      try {
        const { payload, rotatedOps } = await requestJson('accounts/quota', {
          turnId,
          cookies: buildCookieEntriesForProtocol(account),
          expectedCookieRev,
          ...(cachedSubActionId ? { subscriptionActionId: cachedSubActionId } : {}),
          proxy: routeToProxyUrl(route)
        }, { turnDir, tracker, onCookies, route, fallbackState: 'not_submitted', signal });
        if (typeof payload.actionId === 'string' && payload.actionId.length >= 32) {
          cachedSubActionId = payload.actionId;
        }
        const quota = mapRustQuotaDetail(payload, Math.floor(now() / 1000));
        if (!quota) {
          throw new MuseGatewayError('协议额度查询未返回有效数据结构。');
        }
        return {
          ok: true,
          quota,
          rotatedOps,
          expectedCookieRev
        };
      } finally {
        if (!tracker.retainWal) await rm(turnDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async probeEgress({ route, probeUrl, timeoutMs = 10_000, signal }) {
      const { payload } = await requestJson('egress/probe', {
        probeUrl,
        proxy: routeToProxyUrl(route),
        timeoutMs: Math.max(1000, Math.min(60_000, Math.trunc(Number(timeoutMs) || 10_000)))
      }, { route, fallbackState: 'not_submitted', signal });
      return {
        status: payload.status,
        body: payload.body || ''
      };
    },
    async sweepOrphanDirs({ onRecoveredCookies } = {}) {
      const entries = await readdir(ipcRoot, { withFileTypes: true }).catch(err => {
        if (err.code === 'ENOENT') return [];
        throw err;
      });
      const recovered = [];
      diagnostics.orphanCount = 0;
      for (const entry of entries) {
        if (!entry.isDirectory() || !IPC_TURN_ID_RE.test(entry.name)) continue;
        const turnDir = join(ipcRoot, entry.name);
        let meta = null;
        try {
          meta = JSON.parse(await readFile(join(turnDir, 'meta.json'), 'utf8'));
        } catch {
          meta = null;
        }
        let wal;
        try {
          wal = await readCookieWal(turnDir, { afterSeq: 0, nowSec: Math.floor(now() / 1000) });
        } catch {
          diagnostics.recoveryFailures++;
          diagnostics.orphanCount++;
          continue;
        }
        let canRemove = !wal.ops.length;
        if (wal.ops.length && meta?.accountId && typeof onRecoveredCookies === 'function') {
          try {
            await onRecoveredCookies({
              accountId: meta.accountId,
              turnId: entry.name,
              rotatedOps: wal.ops,
              expectedCookieRev: wal.expectedCookieRev ?? meta.expectedCookieRev ?? 0
            });
            canRemove = true;
            recovered.push({ turnId: entry.name, accountId: meta.accountId, opsCount: wal.ops.length });
          } catch {
            // Retain the directory if WAL replay failed so a later restart can retry.
            diagnostics.recoveryFailures++;
            canRemove = false;
          }
        }
        if (!canRemove) diagnostics.orphanCount++;
        if (canRemove) {
          await rm(turnDir, { recursive: true, force: true }).catch(() => {});
        }
      }
      return { recovered };
    },
    async close() {}
  };
}
