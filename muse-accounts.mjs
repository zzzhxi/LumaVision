import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from './storage.mjs';
import { renameWithRetry } from './write-lock.mjs';

const ESSENTIAL_COOKIES = ['hatch_sess'];
const VML_TTL = 2 * 86400;
const QUOTA_RUNTIME_COOLDOWN_SEC = 6 * 3600;
const QUOTA_PROBED_COOLDOWN_SEC = 12 * 3600;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
const ACCOUNT_ID_RE = /^macc_[0-9a-f]{12}$/;

function httpError(status, message, code) {
  const err = new HttpError(status, message);
  if (code) err.code = code;
  return err;
}

export class MuseAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MuseAuthError';
    this.code = 'muse_auth_error';
  }
}

export class MuseAccountUnavailableError extends HttpError {
  constructor(message = '该对话绑定的 Muse 账号已失效或不可用，请新开对话继续。') {
    super(409, message);
    this.name = 'MuseAccountUnavailableError';
    this.code = 'account_unavailable';
  }
}

const isPositiveInt = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;

function minExpiry(cookiesExp) {
  if (!cookiesExp || typeof cookiesExp !== 'object') return null;
  const essential = ESSENTIAL_COOKIES
    .map(name => Number(cookiesExp[name]))
    .filter(value => Number.isSafeInteger(value) && value > 0);
  if (essential.length) return Math.min(...essential);
  const all = Object.values(cookiesExp)
    .map(value => Number(value))
    .filter(value => Number.isSafeInteger(value) && value > 0);
  return all.length ? Math.min(...all) : null;
}

function accountExpiry(cookiesExp, baseTs) {
  const vml = cookiesExp?.hatch_vml;
  if (isPositiveInt(vml)) return Number(vml);
  if (isPositiveInt(baseTs)) return Number(baseTs) + VML_TTL;
  return minExpiry(cookiesExp);
}

function normalizeCookies(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim();
    const val = v === undefined || v === null ? '' : String(v).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function normalizeExpiries(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v);
    if (k && Number.isSafeInteger(n) && n > 0) out[String(k).trim()] = n;
  }
  return out;
}

function parsePctValue(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const val = Number(raw);
  if (!Number.isFinite(val) || val < 0 || val > 100) return null;
  return Number.isInteger(val) ? Math.trunc(val) : val;
}

export function normalizeQuota(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const weeklyUsedPct = parsePctValue(raw.weeklyUsedPct ?? raw.weekly_used_pct);
  if (weeklyUsedPct === null) return null;
  const extraUsedPct = parsePctValue(raw.extraUsedPct ?? raw.extra_used_pct);
  const rawChecked = raw.checkedAt ?? raw.checked_at;
  const checkedAt = isPositiveInt(rawChecked) ? Number(rawChecked) : null;
  const plan = typeof raw.plan === 'string' && raw.plan.trim() ? raw.plan.trim().slice(0, 80) : null;
  const rawReset = raw.weeklyReset ?? raw.weekly_reset;
  const weeklyReset = typeof rawReset === 'string' && rawReset.trim() ? rawReset.trim().slice(0, 80) : null;
  const rawExtraLeft = raw.extraLeft ?? raw.extra_left;
  const extraLeft = typeof rawExtraLeft === 'string' && rawExtraLeft.trim() ? rawExtraLeft.trim().slice(0, 80) : null;
  const rawExtraExp = raw.extraExpires ?? raw.extra_expires;
  const extraExpires = typeof rawExtraExp === 'string' && rawExtraExp.trim() ? rawExtraExp.trim().slice(0, 40) : null;
  const exhausted = weeklyUsedPct >= 100 && !(extraUsedPct !== null && extraUsedPct < 100);
  return {
    plan,
    weeklyUsedPct,
    weeklyReset,
    extraUsedPct,
    extraLeft,
    extraExpires,
    exhausted,
    checkedAt
  };
}

function getQuotaCooldownUntil(acc, nowSec) {
  let until = 0;
  if (isPositiveInt(acc.quota_exhausted_at)) {
    const end = Number(acc.quota_exhausted_at) + QUOTA_RUNTIME_COOLDOWN_SEC;
    if (end > nowSec) until = Math.max(until, end);
  }
  if (acc.quota?.exhausted && isPositiveInt(acc.quota.checkedAt)) {
    const end = Number(acc.quota.checkedAt) + QUOTA_PROBED_COOLDOWN_SEC;
    if (end > nowSec) until = Math.max(until, end);
  }
  return until > 0 ? until : null;
}

function isAccountQuotaExhausted(acc, nowSec) {
  return getQuotaCooldownUntil(acc, nowSec) !== null;
}

export function parseCookieText(text) {
  const input = typeof text === 'string' ? text.trim() : '';
  if (!input) return {};
  if (input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return normalizeCookies(parsed);
      }
    } catch {
      // Fall through to key=value header parsing.
    }
  }
  const out = {};
  for (const part of input.split(/[;\r\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key && val && !['path', 'domain', 'expires', 'max-age', 'samesite'].includes(key.toLowerCase())) {
      out[key] = val;
    }
  }
  return out;
}

export function parseBatchCookieText(text) {
  const input = typeof text === 'string' ? text : '';
  const entries = [];
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let label = '';
    let body = line;
    const pipe = line.indexOf('|');
    if (pipe >= 0) {
      const head = line.slice(0, pipe).trim();
      const tail = line.slice(pipe + 1).trim();
      if (!head.includes('=')) {
        label = head.slice(0, 60);
        body = tail;
      }
    }
    const cookies = parseCookieText(body);
    if (Object.keys(cookies).length) entries.push({ label, cookies });
  }
  return entries;
}

function parseSetCookieHeaders(headers) {
  const rawList = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [];
  const cookies = {};
  const expiries = {};
  for (const line of rawList) {
    if (typeof line !== 'string') continue;
    const parts = line.split(';').map(item => item.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eq = parts[0].indexOf('=');
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq).trim();
    const value = parts[0].slice(eq + 1).trim();
    if (!name || !value) continue;
    cookies[name] = value;
    for (const attr of parts.slice(1)) {
      const idx = attr.indexOf('=');
      if (idx <= 0) continue;
      const k = attr.slice(0, idx).trim().toLowerCase();
      const v = attr.slice(idx + 1).trim();
      if (k === 'max-age') {
        const sec = Number(v);
        if (Number.isFinite(sec) && sec > 0) expiries[name] = Math.floor(Date.now() / 1000) + Math.floor(sec);
      } else if (k === 'expires' && !expiries[name]) {
        const ms = Date.parse(v);
        if (Number.isFinite(ms) && ms > 0) expiries[name] = Math.floor(ms / 1000);
      }
    }
  }
  return { cookies, expiries };
}

function sessDigest(cookies) {
  const sess = cookies?.hatch_sess || '';
  return sess ? createHash('sha256').update(sess).digest('hex') : '';
}

function normalizeId(raw) {
  if (typeof raw === 'string') {
    if (ACCOUNT_ID_RE.test(raw)) return raw;
    if (/^[0-9a-f]{12}$/.test(raw)) return `macc_${raw}`;
  }
  return `macc_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function createMuseAccounts(storageRoot, { fetchImpl = fetch, now = Date.now } = {}) {
  const museDir = join(storageRoot, 'muse');
  const filePath = join(museDir, 'accounts.json');
  const busy = new Set();
  const lastHttpRenew = new Map();
  let state = { version: 1, accounts: [] };
  let writeQueue = Promise.resolve();

  function serial(action) {
    const result = writeQueue.then(async () => {
      await ready;
      return action();
    });
    writeQueue = result.then(() => {}, () => {});
    return result;
  }

  async function saveState(next) {
    await mkdir(museDir, { recursive: true, mode: 0o700 });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      await renameWithRetry(temp, filePath);
    } catch (error) {
      await unlink(temp).catch(cleanupError => {
        if (cleanupError.code !== 'ENOENT') throw cleanupError;
      });
      throw error;
    }
    state = next;
  }

  const ready = (async () => {
    await mkdir(museDir, { recursive: true, mode: 0o700 });
    let raw;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.accounts)) {
      throw new Error('Muse 账号池文件格式不正确。');
    }
    state = {
      version: 1,
      accounts: parsed.accounts.map(acc => {
        const ce = normalizeExpiries(acc.cookies_exp);
        return {
          ...acc,
          id: normalizeId(acc.id),
          cookies: normalizeCookies(acc.cookies),
          cookies_exp: ce,
          expires_at: isPositiveInt(ce.hatch_vml)
            ? Number(ce.hatch_vml)
            : accountExpiry(ce, acc.expiry_anchor || acc.created_at),
          quota: normalizeQuota(acc.quota),
          quota_exhausted_at: isPositiveInt(acc.quota_exhausted_at) ? Number(acc.quota_exhausted_at) : null
        };
      })
    };
  })();

  function publicAccount(acc) {
    const nowSec = Math.floor(now() / 1000);
    const ce = acc.cookies_exp || {};
    const expiresAt = isPositiveInt(ce.hatch_vml) ? Number(ce.hatch_vml) : (acc.expires_at ?? null);
    return {
      id: acc.id,
      label: acc.label || acc.id,
      enabled: acc.enabled !== false,
      createdAt: acc.created_at ?? null,
      lastUsed: acc.last_used ?? null,
      lastKeepalive: acc.last_keepalive ?? null,
      useCount: acc.use_count || 0,
      ok: acc.ok ?? null,
      note: acc.note || '',
      syncedAt: acc.synced_at ?? null,
      checkedAt: acc.checked_at ?? null,
      expiresAt,
      expiresEstimated: !isPositiveInt(ce.hatch_vml),
      cookieCount: Object.keys(acc.cookies || {}).length,
      essentialOk: ESSENTIAL_COOKIES.every(name => Boolean(acc.cookies?.[name])),
      busy: busy.has(acc.id),
      quota: acc.quota ? { ...acc.quota } : null,
      quotaExhausted: isAccountQuotaExhausted(acc, nowSec),
      quotaExhaustedAt: acc.quota_exhausted_at ?? null,
      quotaCooldownUntil: getQuotaCooldownUntil(acc, nowSec)
    };
  }

  function statsSnapshot() {
    const nowSec = Math.floor(now() / 1000);
    const list = state.accounts;
    const enabled = list.filter(a => a.enabled !== false);
    return {
      total: list.length,
      enabled: enabled.length,
      disabled: list.length - enabled.length,
      healthy: enabled.filter(a => a.ok === true && !isAccountQuotaExhausted(a, nowSec)).length,
      quotaExhausted: enabled.filter(a => a.ok !== false && isAccountQuotaExhausted(a, nowSec)).length,
      error: enabled.filter(a => a.ok === false).length,
      expiring: enabled.filter(a => a.expires_at && a.expires_at - nowSec < 3 * 86400).length,
      expired: enabled.filter(a => a.expires_at && a.expires_at <= nowSec).length,
      busy: busy.size
    };
  }

  function findAccount(aid) {
    if (!ACCOUNT_ID_RE.test(String(aid || ''))) throw httpError(400, '账号 ID 不正确。');
    const acc = state.accounts.find(item => item.id === aid);
    if (!acc) throw httpError(404, 'Muse 账号不存在。');
    return acc;
  }

  function mergeAccountData(existing, { label, cookies, cookiesExp, enabled, resetAnchor = false }) {
    const nowSec = Math.floor(now() / 1000);
    const mergedCookies = { ...existing.cookies, ...normalizeCookies(cookies) };
    const mergedExp = { ...existing.cookies_exp, ...normalizeExpiries(cookiesExp) };
    let anchor = existing.expiry_anchor ?? null;
    if (isPositiveInt(mergedExp.hatch_vml)) anchor = null;
    else if (resetAnchor || !anchor) anchor = nowSec;
    return {
      ...existing,
      label: label !== undefined ? (String(label).trim().slice(0, 60) || existing.label) : existing.label,
      enabled: enabled !== undefined ? Boolean(enabled) : existing.enabled,
      cookies: mergedCookies,
      cookies_exp: mergedExp,
      expiry_anchor: anchor,
      expires_at: accountExpiry(mergedExp, anchor || existing.created_at),
      ok: resetAnchor ? null : existing.ok,
      note: resetAnchor ? '' : existing.note,
      quota: resetAnchor ? null : (existing.quota ?? null),
      quota_exhausted_at: resetAnchor ? null : (existing.quota_exhausted_at ?? null)
    };
  }

  async function renewSessionHttp(acc, { wakeVm = true, force = false } = {}) {
    const nowSec = Math.floor(now() / 1000);
    const lastSync = Math.max(
      Number(acc.synced_at || 0),
      Number(acc.last_keepalive || 0),
      Number(lastHttpRenew.get(acc.id) || 0)
    );
    if (!force && acc.ok === true && (nowSec - lastSync) < 600) {
      return { skipped: true, ok: true, vmState: 'CACHED', account: getRawSnapshot(acc.id) };
    }

    let curCookies = { ...(acc.cookies || {}) };
    let curExp = { ...(acc.cookies_exp || {}) };
    const buildHeaders = () => ({
      'User-Agent': USER_AGENT,
      Origin: 'https://muse.ai',
      Referer: 'https://muse.ai/thread/new',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      Cookie: Object.entries(curCookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ')
    });

    let res;
    try {
      res = await fetchImpl('https://muse.ai/api/session', {
        method: 'GET',
        headers: buildHeaders(),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000)
      });
    } catch (err) {
      const note = `/api/session 请求失败 (${err?.name || 'Error'})`;
      await updateFields(acc.id, { note, checked_at: nowSec });
      throw httpError(502, note, 'muse_network_error');
    }

    const rotated1 = parseSetCookieHeaders(res.headers);
    const hadRotation1 = Object.keys(rotated1.cookies).some(k => curCookies[k] !== rotated1.cookies[k]);
    curCookies = { ...curCookies, ...rotated1.cookies };
    curExp = { ...curExp, ...rotated1.expiries };

    if (res.status === 401 || (res.status >= 300 && res.status < 400 && /login|signin|auth/i.test(res.headers.get('location') || ''))) {
      await res.body?.cancel?.().catch(() => {});
      const msg = '会话认证失败 (/api/session HTTP 401)，请重新导入 Cookie。';
      await updateFields(acc.id, {
        cookies: curCookies,
        cookies_exp: curExp,
        ok: false,
        note: msg,
        checked_at: nowSec
      });
      throw new MuseAuthError(msg);
    }

    if (res.status !== 200) {
      await res.body?.cancel?.().catch(() => {});
      const hint = res.status === 403
        ? '/api/session HTTP 403：访问受限，未判定 Cookie 失效。'
        : `/api/session HTTP ${res.status}：上游未确认，保留原状态。`;
      await updateFields(acc.id, {
        ...(hadRotation1 ? { cookies: curCookies, cookies_exp: curExp } : {}),
        note: hint,
        checked_at: nowSec
      });
      throw httpError(502, hint, 'muse_upstream_error');
    }

    let sj;
    try {
      sj = await res.json();
    } catch {
      const msg = '/api/session HTTP 200 返回非 JSON，未确认会话状态。';
      await updateFields(acc.id, {
        ...(hadRotation1 ? { cookies: curCookies, cookies_exp: curExp } : {}),
        note: msg,
        checked_at: nowSec
      });
      throw httpError(502, msg, 'muse_upstream_error');
    }

    lastHttpRenew.set(acc.id, nowSec);

    if (!sj || typeof sj !== 'object' || sj.status !== 'assigned') {
      const note = `工作区未分配 (status=${sj?.status ?? 'unknown'})${hadRotation1 ? '，已保存轮换 Cookie' : ''}`;
      await updateFields(acc.id, {
        ...(Object.keys(rotated1.cookies).length ? { cookies: curCookies, cookies_exp: curExp } : {}),
        note,
        checked_at: nowSec
      });
      return { ok: false, assigned: false, vmState: sj?.vm_state || null, note, account: publicAccount(findAccount(acc.id)) };
    }

    let vmState = sj.vm_state || null;
    const vmId = sj.vm_id;
    let wakeOk = vmState === 'RUNNING';
    if (wakeVm && vmId && vmState !== 'DISABLED') {
      try {
        const wakeRes = await fetchImpl('https://muse.ai/api/hatch/vm/wake', {
          method: 'POST',
          headers: { ...buildHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ vm_id: vmId, retry_count: 0, connect_attempt_id: randomUUID() }),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000)
        });
        const rotWake = parseSetCookieHeaders(wakeRes.headers);
        curCookies = { ...curCookies, ...rotWake.cookies };
        curExp = { ...curExp, ...rotWake.expiries };
        await wakeRes.body?.cancel?.().catch(() => {});
        if (wakeRes.status === 200) {
          const verifyRes = await fetchImpl('https://muse.ai/api/session', {
            method: 'GET',
            headers: buildHeaders(),
            redirect: 'manual',
            signal: AbortSignal.timeout(12_000)
          });
          const rotVerify = parseSetCookieHeaders(verifyRes.headers);
          curCookies = { ...curCookies, ...rotVerify.cookies };
          curExp = { ...curExp, ...rotVerify.expiries };
          if (verifyRes.status === 200) {
            const vj = await verifyRes.json().catch(() => null);
            if (vj?.status === 'assigned') {
              vmState = vj.vm_state || vmState;
              wakeOk = vmState === 'RUNNING';
            }
          } else {
            await verifyRes.body?.cancel?.().catch(() => {});
          }
        }
      } catch {
        // Keepalive failure during VM wake does not discard valid session cookies.
      }
    }

    const note = `会话正常 (VM: ${vmState || 'RUNNING'})`;
    await updateFields(acc.id, {
      cookies: curCookies,
      cookies_exp: curExp,
      ok: true,
      synced_at: nowSec,
      last_keepalive: nowSec,
      checked_at: nowSec,
      note
    });
    return { ok: true, assigned: true, wakeOk, vmState, note, account: publicAccount(findAccount(acc.id)) };
  }

  function updateFields(aid, patch) {
    return serial(async () => {
      const idx = state.accounts.findIndex(item => item.id === aid);
      if (idx < 0) return null;
      const prev = state.accounts[idx];
      const nextAcc = { ...prev, ...patch };
      if (patch.cookies_exp) {
        const ce = normalizeExpiries(patch.cookies_exp);
        nextAcc.cookies_exp = ce;
        if (isPositiveInt(ce.hatch_vml)) nextAcc.expiry_anchor = null;
        else if (!nextAcc.expiry_anchor) nextAcc.expiry_anchor = Math.floor(now() / 1000);
        nextAcc.expires_at = accountExpiry(ce, nextAcc.expiry_anchor || nextAcc.created_at);
      }
      const nextAccounts = state.accounts.slice();
      nextAccounts[idx] = nextAcc;
      await saveState({ version: 1, accounts: nextAccounts });
      return nextAcc;
    });
  }

  async function claimAccount(account) {
    busy.add(account.id);
    try {
      await updateFields(account.id, { last_used: now() / 1000, use_count: (account.use_count || 0) + 1 });
      return getRawSnapshot(account.id);
    } catch (error) {
      busy.delete(account.id);
      throw error;
    }
  }

  function getRawSnapshot(aid) {
    const acc = findAccount(aid);
    return structuredClone(acc);
  }

  return {
    ready,
    async list() {
      await ready;
      return {
        accounts: state.accounts.map(publicAccount),
        stats: statsSnapshot()
      };
    },
    async getPublic(aid) {
      await ready;
      return publicAccount(findAccount(aid));
    },
    async getInternal(aid) {
      await ready;
      return getRawSnapshot(aid);
    },
    async importAccounts(input) {
      return serial(async () => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          throw httpError(400, '导入参数格式不正确。');
        }
        const mode = input.mode || (input.batchText ? 'batch' : Array.isArray(input.accounts) ? 'muse2api_json' : 'single');
        const candidates = [];
        let skipped = 0;

        if (mode === 'single') {
          const cookies = input.cookies && typeof input.cookies === 'object'
            ? normalizeCookies(input.cookies)
            : parseCookieText(input.cookieText);
          if (!cookies.hatch_sess) throw httpError(400, '缺少必要的登录会话 Cookie（hatch_sess）。');
          candidates.push({
            label: typeof input.label === 'string' ? input.label.trim().slice(0, 60) : '',
            cookies,
            cookies_exp: normalizeExpiries(input.expires),
            enabled: input.enabled !== false
          });
        } else if (mode === 'batch') {
          const parsed = parseBatchCookieText(input.batchText);
          if (!parsed.length) throw httpError(400, '未解析到有效的 Cookie 条目。');
          for (const item of parsed) {
            if (!item.cookies.hatch_sess) {
              skipped++;
              continue;
            }
            candidates.push({ label: item.label, cookies: item.cookies, cookies_exp: {}, enabled: true });
          }
        } else if (mode === 'muse2api_json') {
          const rawList = Array.isArray(input.accounts)
            ? input.accounts
            : Array.isArray(input.payload) ? input.payload : input.payload?.accounts;
          if (!Array.isArray(rawList) || !rawList.length) {
            throw httpError(400, '请提供有效的 muse2api accounts.json 数组。');
          }
          for (const item of rawList) {
            if (!item || typeof item !== 'object') {
              skipped++;
              continue;
            }
            const cookies = normalizeCookies(item.cookies);
            if (!cookies.hatch_sess) {
              skipped++;
              continue;
            }
            candidates.push({
              preferredId: item.id,
              label: typeof item.label === 'string' ? item.label.trim().slice(0, 60) : '',
              cookies,
              cookies_exp: normalizeExpiries(item.cookies_exp),
              enabled: item.enabled !== false,
              expiry_anchor: isPositiveInt(item.expiry_anchor) ? Number(item.expiry_anchor) : null,
              created_at: isPositiveInt(item.created_at) ? Number(item.created_at) : null,
              quota: normalizeQuota(item.quota),
              quota_exhausted_at: isPositiveInt(item.quota_exhausted_at) ? Number(item.quota_exhausted_at) : null
            });
          }
        } else {
          throw httpError(400, '不支持的导入模式。');
        }

        if (!candidates.length) throw httpError(400, '没有包含 hatch_sess 的有效账号可导入。');

        const nextAccounts = state.accounts.map(a => ({ ...a }));
        const nowSec = Math.floor(now() / 1000);
        let added = 0;
        let updated = 0;

        for (const item of candidates) {
          const digest = sessDigest(item.cookies);
          const existingIdx = nextAccounts.findIndex(acc => sessDigest(acc.cookies) === digest);
          if (existingIdx >= 0) {
            nextAccounts[existingIdx] = mergeAccountData(nextAccounts[existingIdx], {
              label: item.label || undefined,
              cookies: item.cookies,
              cookiesExp: item.cookies_exp,
              enabled: item.enabled,
              resetAnchor: true
            });
            updated++;
          } else {
            let id = normalizeId(item.preferredId);
            while (nextAccounts.some(acc => acc.id === id)) id = normalizeId(null);
            const ce = item.cookies_exp || {};
            const created = item.created_at || nowSec;
            const anchor = isPositiveInt(ce.hatch_vml) ? null : (item.expiry_anchor || created);
            nextAccounts.push({
              id,
              label: item.label || id,
              cookies: item.cookies,
              cookies_exp: ce,
              expiry_anchor: anchor,
              expires_at: accountExpiry(ce, anchor || created),
              enabled: item.enabled !== false,
              created_at: created,
              last_used: null,
              last_keepalive: null,
              use_count: 0,
              ok: null,
              note: '',
              synced_at: null,
              checked_at: null,
              quota: item.quota || null,
              quota_exhausted_at: item.quota_exhausted_at || null
            });
            added++;
          }
        }

        await saveState({ version: 1, accounts: nextAccounts });
        return {
          added,
          updated,
          skipped,
          accounts: nextAccounts.map(publicAccount),
          stats: statsSnapshot()
        };
      });
    },
    async updateAccount(aid, input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw httpError(400, '账号更新参数不正确。');
      }
      return this.withAccountLease(aid, () => serial(async () => {
        const idx = state.accounts.findIndex(item => item.id === aid);
        if (idx < 0) throw httpError(404, 'Muse 账号不存在。');
        const prev = state.accounts[idx];
        let cookiesPatch;
        let resetAnchor = false;
        if (input.cookieText !== undefined) {
          cookiesPatch = parseCookieText(input.cookieText);
          if (!cookiesPatch.hatch_sess) throw httpError(400, '新 Cookie 缺少必要的 hatch_sess。');
          resetAnchor = true;
        }
        if (input.label !== undefined && (typeof input.label !== 'string' || !input.label.trim() || input.label.trim().length > 60)) {
          throw httpError(400, '账号标签需为 1-60 个字符。');
        }
        if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
          throw httpError(400, '账号启用状态不正确。');
        }
        const updatedAcc = mergeAccountData(prev, {
          label: input.label,
          cookies: cookiesPatch,
          cookiesExp: input.expires,
          enabled: input.enabled,
          resetAnchor
        });
        const nextAccounts = state.accounts.slice();
        nextAccounts[idx] = updatedAcc;
        await saveState({ version: 1, accounts: nextAccounts });
        return publicAccount(updatedAcc);
      }));
    },
    async deleteAccount(aid) {
      return this.withAccountLease(aid, () => serial(async () => {
        const idx = state.accounts.findIndex(item => item.id === aid);
        if (idx < 0) throw httpError(404, 'Muse 账号不存在。');
        const nextAccounts = state.accounts.filter(item => item.id !== aid);
        await saveState({ version: 1, accounts: nextAccounts });
        return { deleted: aid };
      }));
    },
    async withAccountLease(aid, fn) {
      await ready;
      findAccount(aid);
      if (busy.has(aid)) throw httpError(409, '该账号正在执行对话或检测，请稍后再试。', 'account_busy');
      busy.add(aid);
      try {
        return await fn(getRawSnapshot(aid));
      } finally {
        busy.delete(aid);
      }
    },
    async acquire({ accountId = null, excludeIds = [] } = {}) {
      await ready;
      const excluded = new Set(excludeIds);
      if (accountId) {
        if (!ACCOUNT_ID_RE.test(accountId)) throw new MuseAccountUnavailableError();
        const acc = state.accounts.find(item => item.id === accountId);
        if (!acc || acc.enabled === false || !acc.cookies?.hatch_sess || acc.ok === false) {
          throw new MuseAccountUnavailableError();
        }
        const nowSec = Math.floor(now() / 1000);
        if (isAccountQuotaExhausted(acc, nowSec)) {
          throw new MuseAccountUnavailableError('该对话绑定的 Muse 账号官网额度已用尽，请新开对话以自动切换到其他可用账号。');
        }
        if (busy.has(accountId)) {
          throw httpError(409, '该对话绑定的 Muse 账号正在处理其他任务，请稍后重试。', 'account_busy');
        }
        return claimAccount(acc);
      }

      const live = state.accounts.filter(acc => acc.enabled !== false && acc.cookies?.hatch_sess);
      if (!live.length) {
        throw httpError(503, '暂无可用 Muse 账号，请先在管理后台导入 Cookie。', 'no_available_account');
      }
      const nowSec = Math.floor(now() / 1000);
      const free = live.filter(acc => !busy.has(acc.id) && !excluded.has(acc.id));
      if (!free.length) {
        throw httpError(503, '当前所有 Muse 账号均处于繁忙或已尝试状态，请稍后重试。', 'no_available_account');
      }
      const allHealthy = live.filter(acc => acc.ok !== false);
      const healthy = free.filter(acc => acc.ok !== false);
      const withQuota = healthy.filter(acc => !isAccountQuotaExhausted(acc, nowSec));
      let candidates;
      if (withQuota.length) {
        candidates = withQuota.slice();
      } else if (healthy.length) {
        throw httpError(
          503,
          '当前所有可用 Muse 账号的官网额度均已耗尽，请补充账号、等待重置或在账号池重新检测额度。',
          'muse_quota_exhausted'
        );
      } else if (allHealthy.length) {
        throw httpError(
          503,
          '当前健康 Muse 账号均处于忙碌或已尝试状态，请稍后重试。',
          'no_available_account'
        );
      } else {
        const freeWithQuota = free.filter(acc => !isAccountQuotaExhausted(acc, nowSec));
        if (!freeWithQuota.length) {
          throw httpError(
            503,
            '当前所有可用 Muse 账号的官网额度均已耗尽，请补充账号、等待重置或在账号池重新检测额度。',
            'muse_quota_exhausted'
          );
        }
        candidates = freeWithQuota.slice();
      }
      candidates.sort((a, b) => ((a.last_used || 0) - (b.last_used || 0)) || ((a.use_count || 0) - (b.use_count || 0)));
      return claimAccount(candidates[0]);
    },
    release(aid) {
      if (aid) busy.delete(aid);
    },
    async renewSession(aid, opts = {}) {
      await ready;
      return renewSessionHttp(getRawSnapshot(aid), opts);
    },
    async keepaliveOne(aid) {
      return this.withAccountLease(aid, acc => renewSessionHttp(acc, { wakeVm: true, force: true }));
    },
    async keepaliveAll() {
      await ready;
      const targets = state.accounts.filter(acc => acc.enabled !== false).map(acc => acc.id);
      const results = [];
      for (const id of targets) {
        if (busy.has(id)) {
          const acc = state.accounts.find(a => a.id === id);
          results.push({ id, label: acc?.label || id, ok: null, skipped: 'busy', note: '账号正在执行任务，已跳过' });
          continue;
        }
        try {
          const res = await this.withAccountLease(id, acc => renewSessionHttp(acc, { wakeVm: true, force: true }));
          results.push({ id, label: res.account?.label || id, ok: res.ok, vmState: res.vmState, note: res.note });
        } catch (err) {
          const acc = state.accounts.find(a => a.id === id);
          results.push({ id, label: acc?.label || id, ok: false, note: err.message });
        }
      }
      return { results, stats: statsSnapshot() };
    },
    async recordOutcome(aid, { ok, note = '', rotatedCookies = null, rotatedExpiries = null, synced = false, clearQuotaExhausted = false }) {
      await ready;
      const acc = state.accounts.find(a => a.id === aid);
      if (!acc) return null;
      const nowSec = Math.floor(now() / 1000);
      const patch = { checked_at: nowSec };
      if (ok !== undefined) patch.ok = ok;
      if (note !== undefined) patch.note = String(note).slice(0, 300);
      if (synced) patch.synced_at = nowSec;
      if (clearQuotaExhausted) {
        patch.quota_exhausted_at = null;
        if (acc.quota?.exhausted) {
          patch.quota = { ...acc.quota, exhausted: false };
        }
      }
      if (rotatedCookies && Object.keys(rotatedCookies).length) {
        patch.cookies = { ...acc.cookies, ...normalizeCookies(rotatedCookies) };
      }
      if (rotatedExpiries && Object.keys(rotatedExpiries).length) {
        patch.cookies_exp = { ...acc.cookies_exp, ...normalizeExpiries(rotatedExpiries) };
      }
      return updateFields(aid, patch);
    },
    async markQuotaExhausted(aid, { note = '官网额度已用尽' } = {}) {
      await ready;
      const acc = state.accounts.find(a => a.id === aid);
      if (!acc) return null;
      const nowSec = Math.floor(now() / 1000);
      return updateFields(aid, {
        quota_exhausted_at: nowSec,
        checked_at: nowSec,
        note: String(note || '官网额度已用尽').slice(0, 300)
      });
    },
    async recordQuota(aid, quotaInput, { ok, note, rotatedCookies = null, rotatedExpiries = null, synced = false } = {}) {
      await ready;
      const acc = state.accounts.find(a => a.id === aid);
      if (!acc) return null;
      const nowSec = Math.floor(now() / 1000);
      const normalized = normalizeQuota(quotaInput);
      const patch = { checked_at: nowSec };
      if (normalized) {
        if (!normalized.checkedAt) normalized.checkedAt = nowSec;
        patch.quota = normalized;
        patch.quota_exhausted_at = normalized.exhausted ? nowSec : null;
      }
      if (ok !== undefined) patch.ok = ok;
      if (note !== undefined) patch.note = String(note).slice(0, 300);
      if (synced) patch.synced_at = nowSec;
      if (rotatedCookies && Object.keys(rotatedCookies).length) {
        patch.cookies = { ...acc.cookies, ...normalizeCookies(rotatedCookies) };
      }
      if (rotatedExpiries && Object.keys(rotatedExpiries).length) {
        patch.cookies_exp = { ...acc.cookies_exp, ...normalizeExpiries(rotatedExpiries) };
      }
      return updateFields(aid, patch);
    },
    async hasUsableAccount() {
      await ready;
      const nowSec = Math.floor(now() / 1000);
      return state.accounts.some(acc =>
        acc.enabled !== false &&
        acc.cookies?.hatch_sess &&
        acc.ok !== false &&
        !isAccountQuotaExhausted(acc, nowSec)
      );
    },
    stats() {
      return statsSnapshot();
    },
    enabledCount() {
      return state.accounts.filter(acc => acc.enabled !== false && acc.cookies?.hatch_sess).length;
    },
    isBusy(aid) {
      return busy.has(aid);
    }
  };
}
