import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from './storage.mjs';
import { renameWithRetry } from './write-lock.mjs';
import {
  MuseProxyError,
  createHttpConnectFetch,
  isMuseProxyError,
  publicRouteView,
  resolveDirectRoute,
  routeSignature
} from './muse-proxy.mjs';
import { MuseQuotaExhaustedError, MuseRateLimitError } from './muse-media-utils.mjs';

const COOKIE_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_BAD_VALUE_RE = /[\x00-\x1f\x7f;]/;
const HTTP_QUOTA_BODY_RE = /quota[_ ]?exhausted|out of credits|weekly limit reached|usage limit reached|额度不足|积分不足/i;

const ESSENTIAL_COOKIES = ['hatch_sess'];
const VML_TTL = 2 * 86400;
const QUOTA_RUNTIME_COOLDOWN_SEC = 6 * 3600;
const QUOTA_PROBED_COOLDOWN_SEC = 12 * 3600;
const GATEWAY_COOLDOWN_SEC = 120;
const PROXY_COOLDOWN_SEC = 60;
const VALID_PROXY_MODES = new Set(['inherit', 'direct', 'proxy']);
const VALID_VIDEO_STATES = new Set(['unverified', 'delivered', 'region_blocked', 'delivery_error', 'daily_limit', 'weekly_limit', 'video_limit']);
const FORBIDDEN_RAW_PROXY_KEYS = new Set(['proxyUrl', 'proxyServer', 'proxy_url', 'proxy_server', 'host', 'port', 'bypassList', 'probeUrl']);
const DEFAULT_MUSE_SUB_ACTION_ID = '40c985ea28ddf1a46e03882544f090568fddef8571';
const AUTH_INVALIDATION_RE = /"type"\s*:\s*"checkpointRequired"|"error"\s*:\s*"Authentication required"|"invalidation"/i;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
const ACCOUNT_ID_RE = /^macc_[0-9a-f]{12}$/;

export const MUSE_ALLOWED_COOKIE_DOMAINS = [
  'muse.ai',
  'metaaivm.com',
  'meta.ai',
  'meta.com',
  'metaaiusercontent.com',
  'ecto1usercontent.com',
  'meta-agents-apps.workers.dev',
  'facebook.com',
  'fbsbx.com',
  'fbcdn.net',
  'fb.com',
  'instagram.com',
  'cdninstagram.com',
  'appleid.apple.com',
  'idmsa.apple.com'
];

const NOISE_COOKIE_SUBSTRINGS = [
  '_ga', '_gid', '_fbp', '_fbc', 'amplitude', 'mixpanel', 'segment', 'intercom',
  'sentry', 'datadog', 'analytics', 'telemetry', 'csrf', 'xsrf', 'locale', 'theme', 'wd', 'dpr'
];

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

function hostMatchesDomain(host, domain) {
  const cleanHost = String(host || '').trim().replace(/^\.+/, '').toLowerCase();
  const cleanDomain = String(domain || '').trim().replace(/^\.+/, '').toLowerCase();
  if (!cleanHost || !cleanDomain) return false;
  return cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`);
}

export function isMuseAllowedCookieDomain(domain) {
  return MUSE_ALLOWED_COOKIE_DOMAINS.some(allowed => hostMatchesDomain(domain, allowed));
}

function isNoiseCookieName(name) {
  const lower = String(name || '').trim().toLowerCase();
  return NOISE_COOKIE_SUBSTRINGS.some(sub => lower === sub || lower.includes(sub));
}

function isAuthCookieName(name) {
  const lower = String(name || '').trim().toLowerCase();
  if (lower === 'hatch_sess' || lower === 'hatch_vml' || lower === 'hatch_gw') return true;
  const keywords = ['session', 'sess', 'token', 'auth', 'jwt', 'refresh', 'oauth', 'oidc', 'sso', 'login', 'credential', 'bearer'];
  if (keywords.some(kw => lower.includes(kw))) return true;
  return lower === 'sid' || lower === 'c_user' || lower === 'xs' || lower === 'datr' ||
    lower.endsWith('.sid') || lower.endsWith('_sid') || lower.endsWith('-sid') ||
    lower.startsWith('__secure-') || lower.startsWith('__host-');
}

export function summarizeCookieExpiry(cookiesExp, cookieMeta = null, nowSec = Math.floor(Date.now() / 1000)) {
  if (!cookiesExp || typeof cookiesExp !== 'object') return null;
  const items = [];
  for (const [name, rawExp] of Object.entries(cookiesExp)) {
    if (isNoiseCookieName(name)) continue;
    const exp = Number(rawExp);
    if (!Number.isSafeInteger(exp) || exp <= nowSec) continue;
    const meta = cookieMeta?.[name];
    items.push({
      name,
      exp,
      httpOnly: Boolean(meta?.httpOnly),
      auth: isAuthCookieName(name)
    });
  }
  if (!items.length) return null;
  const maxBy = pred => {
    let best = null;
    for (const item of items) {
      if (!pred(item)) continue;
      best = best === null ? item.exp : Math.max(best, item.exp);
    }
    return best;
  };
  return (
    maxBy(x => x.httpOnly && x.auth) ??
    maxBy(x => x.auth) ??
    maxBy(x => x.httpOnly) ??
    maxBy(() => true)
  );
}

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

function resolveAccountExpiry(cookiesExp, baseTs, cookieMeta = null, nowSec = Math.floor(Date.now() / 1000)) {
  const vml = cookiesExp?.hatch_vml;
  if (isPositiveInt(vml)) return { expiresAt: Number(vml), expiresEstimated: false };
  const summarized = summarizeCookieExpiry(cookiesExp, cookieMeta, nowSec);
  if (isPositiveInt(summarized)) return { expiresAt: summarized, expiresEstimated: false };
  if (isPositiveInt(baseTs)) return { expiresAt: Number(baseTs) + VML_TTL, expiresEstimated: true };
  return { expiresAt: minExpiry(cookiesExp), expiresEstimated: true };
}

function accountExpiry(cookiesExp, baseTs, cookieMeta = null, nowSec = Math.floor(Date.now() / 1000)) {
  return resolveAccountExpiry(cookiesExp, baseTs, cookieMeta, nowSec).expiresAt;
}

function isSafeCookiePair(name, value) {
  return typeof name === 'string' && COOKIE_NAME_TOKEN_RE.test(name) &&
    typeof value === 'string' && value.length > 0 && !COOKIE_BAD_VALUE_RE.test(value);
}

function normalizeCookies(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim();
    const val = v === undefined || v === null ? '' : String(v).trim();
    if (isSafeCookiePair(key, val)) out[key] = val;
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

function normalizeSameSite(raw) {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'lax') return 'Lax';
  if (v === 'strict') return 'Strict';
  if (v === 'none' || v === 'no_restriction') return 'None';
  return undefined;
}

function normalizeCookieMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (!name || !entry || typeof entry !== 'object') continue;
    const domain = typeof entry.domain === 'string' && entry.domain.trim() ? entry.domain.trim() : undefined;
    if (domain && !isMuseAllowedCookieDomain(domain)) continue;
    const path = typeof entry.path === 'string' && entry.path.startsWith('/') ? entry.path : '/';
    const sameSite = normalizeSameSite(entry.sameSite);
    const item = {
      ...(domain ? { domain } : {}),
      path,
      secure: entry.secure !== false,
      httpOnly: Boolean(entry.httpOnly),
      hostOnly: Boolean(entry.hostOnly),
      ...(sameSite ? { sameSite } : {})
    };
    if (isPositiveInt(entry.expires)) item.expires = Number(entry.expires);
    out[String(name).trim()] = item;
  }
  return out;
}

function bareCookieDomain(d) {
  return String(d || '').trim().replace(/^\.+/, '').toLowerCase();
}

function scoreFlatCandidate(entry) {
  const domScore = !entry.domain ? 1 : (hostMatchesDomain(entry.domain, 'muse.ai') ? 2 : 0);
  const pathScore = entry.path === '/' ? 1 : 0;
  return domScore * 10 + pathScore;
}

function deriveLegacyFromEntries(entries) {
  const cookies = {};
  const expiries = {};
  const meta = {};
  const rankMap = new Map();
  for (const item of entries || []) {
    if (!item?.name || !item?.value) continue;
    const rank = scoreFlatCandidate(item);
    const prev = rankMap.get(item.name) ?? -1;
    if (rank > prev) {
      rankMap.set(item.name, rank);
      cookies[item.name] = item.value;
      if (item.expires !== undefined && item.expires !== null) expiries[item.name] = item.expires;
      else delete expiries[item.name];
      if (item.domain || item.httpOnly || item.sameSite || item.expires != null || item.path !== '/' || item.hostOnly) {
        meta[item.name] = {
          ...(item.domain ? { domain: item.domain } : {}),
          path: item.path || '/',
          secure: item.secure !== false,
          httpOnly: Boolean(item.httpOnly),
          hostOnly: Boolean(item.hostOnly),
          ...(item.sameSite ? { sameSite: item.sameSite } : {}),
          ...(item.expires != null ? { expires: item.expires } : {})
        };
      } else {
        delete meta[item.name];
      }
    }
  }
  return { cookies, expiries, meta };
}

function normalizeCookieEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  const value = entry.value === undefined || entry.value === null ? '' : String(entry.value).trim();
  if (!isSafeCookiePair(name, value)) return null;
  let domain = typeof entry.domain === 'string' ? entry.domain.trim() : '';
  if (domain && !isMuseAllowedCookieDomain(domain)) return null;
  const hostOnly = Boolean(entry.hostOnly) || name.startsWith('__Host-');
  if (domain && hostOnly) domain = domain.replace(/^\.+/, '');
  const rawPath = typeof entry.path === 'string' && entry.path.startsWith('/') ? entry.path : '/';
  const path = name.startsWith('__Host-') ? '/' : rawPath;
  const secure = name.startsWith('__Host-') || name.startsWith('__Secure-') ? true : (entry.secure !== false);
  const sameSite = normalizeSameSite(entry.sameSite);
  const exp = normalizeEpochSec(entry.expires);
  return {
    name,
    value,
    ...(domain ? { domain } : {}),
    path,
    secure,
    httpOnly: Boolean(entry.httpOnly),
    hostOnly,
    ...(sameSite ? { sameSite } : {}),
    ...(exp !== null ? { expires: exp } : {})
  };
}

function canonicalizeCookieEntriesForCompare(acc) {
  const raw = Array.isArray(acc?.cookie_entries) && acc.cookie_entries.length
    ? acc.cookie_entries
    : entriesFromLegacy(acc?.cookies, acc?.cookie_meta, acc?.cookies_exp);
  return normalizeCookieEntries(raw)
    .map(e => ({
      name: e.name,
      value: e.value,
      domain: (e.domain || '').toLowerCase(),
      path: e.path || '/',
      secure: e.secure !== false,
      httpOnly: Boolean(e.httpOnly),
      hostOnly: Boolean(e.hostOnly),
      sameSite: e.sameSite || null,
      expires: e.expires ?? null
    }))
    .sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1
      : a.path < b.path ? -1 : a.path > b.path ? 1
        : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function canonicalizeMapForCompare(obj) {
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function editableAccountChanged(prev, next) {
  if ((prev.label || '') !== (next.label || '')) return true;
  if (Boolean(prev.enabled) !== Boolean(next.enabled)) return true;
  if ((prev.detected_name || null) !== (next.detected_name || null)) return true;
  if (JSON.stringify(canonicalizeCookieEntriesForCompare(prev)) !== JSON.stringify(canonicalizeCookieEntriesForCompare(next))) {
    return true;
  }
  if (JSON.stringify(canonicalizeMapForCompare(prev.cookies)) !== JSON.stringify(canonicalizeMapForCompare(next.cookies))) {
    return true;
  }
  if (JSON.stringify(canonicalizeMapForCompare(prev.cookies_exp)) !== JSON.stringify(canonicalizeMapForCompare(next.cookies_exp))) {
    return true;
  }
  return false;
}

function normalizeCookieEntries(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = normalizeCookieEntry(item);
    if (!clean) continue;
    const key = `${(clean.domain || '').toLowerCase()}|${clean.path}|${clean.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function entriesFromLegacy(cookies, cookieMeta, cookiesExp) {
  const out = [];
  for (const [name, value] of Object.entries(cookies || {})) {
    if (!name || !value) continue;
    const meta = cookieMeta?.[name];
    const clean = normalizeCookieEntry({
      name,
      value,
      domain: meta?.domain || '',
      path: meta?.path || '/',
      secure: meta?.secure !== false,
      httpOnly: Boolean(meta?.httpOnly),
      hostOnly: Boolean(meta?.hostOnly),
      sameSite: meta?.sameSite,
      expires: cookiesExp?.[name] ?? meta?.expires ?? null
    });
    if (clean) out.push(clean);
  }
  return out;
}

function matchCookiePath(reqPath, cookiePath) {
  const cp = cookiePath || '/';
  if (reqPath === cp) return true;
  if (!reqPath.startsWith(cp)) return false;
  return cp.endsWith('/') || reqPath[cp.length] === '/';
}

export function selectCookiesForUrl(source, targetUrl, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return [];
  }
  const reqHost = parsed.hostname.toLowerCase();
  const reqPath = parsed.pathname || '/';
  const isHttps = parsed.protocol === 'https:';

  let rawEntries;
  if (Array.isArray(source?.cookie_entries) && source.cookie_entries.length) {
    rawEntries = source.cookie_entries;
  } else if (source?.cookies && typeof source.cookies === 'object') {
    rawEntries = entriesFromLegacy(source.cookies, source.cookie_meta, source.cookies_exp);
  } else if (source && typeof source === 'object' && !Array.isArray(source)) {
    rawEntries = entriesFromLegacy(source, null, null);
  } else {
    rawEntries = [];
  }

  const matched = [];
  for (const entry of rawEntries) {
    if (!entry?.name || !entry?.value) continue;
    if (entry.expires !== undefined && entry.expires !== null) {
      const exp = Number(entry.expires);
      if (Number.isFinite(exp) && exp <= nowSec) continue;
    }
    if (entry.secure && !isHttps) continue;
    if (entry.domain) {
      const cleanDom = String(entry.domain).trim().replace(/^\.+/, '').toLowerCase();
      if (entry.hostOnly) {
        if (reqHost !== cleanDom) continue;
      } else if (reqHost !== cleanDom && !reqHost.endsWith(`.${cleanDom}`)) {
        continue;
      }
    } else if (reqHost !== 'muse.ai' && !reqHost.endsWith('.muse.ai')) {
      continue;
    }
    const cPath = entry.path || '/';
    if (!matchCookiePath(reqPath, cPath)) continue;
    matched.push(entry);
  }
  matched.sort((a, b) => (b.path || '/').length - (a.path || '/').length);
  return matched;
}

function normalizeEpochSec(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0 || raw > 1e14) return null;
    return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0 || n > 1e14) return null;
      return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1e14) {
      return Math.floor(parsed / 1000);
    }
  }
  return null;
}

function normalizePastEpochSec(raw, nowSec = null) {
  const sec = normalizeEpochSec(raw);
  if (!isPositiveInt(sec)) return null;
  if (isPositiveInt(nowSec) && sec > nowSec + 300) return null;
  return sec;
}

function parsePctValue(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const val = Number(raw);
  if (!Number.isFinite(val) || val < 0 || val > 100) return null;
  return Number.isInteger(val) ? Math.trunc(val) : val;
}

function hasPositiveExtraLeft(extraLeft) {
  if (typeof extraLeft !== 'string') return false;
  const m = /(-?\d+(?:\.\d+)?)/.exec(extraLeft.replace(/,/g, ''));
  if (!m) return false;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0;
}

export function normalizeQuota(raw, nowSec = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const unlimited = Boolean(raw.unlimited);
  let weeklyUsedPct = parsePctValue(raw.weeklyUsedPct ?? raw.weekly_used_pct);
  if (weeklyUsedPct === null && unlimited) weeklyUsedPct = 0;
  if (weeklyUsedPct === null) return null;
  const extraUsedPct = parsePctValue(raw.extraUsedPct ?? raw.extra_used_pct);
  const rawChecked = raw.checkedAt ?? raw.checked_at;
  const checkedAt = normalizePastEpochSec(rawChecked, nowSec);
  const plan = typeof raw.plan === 'string' && raw.plan.trim() ? raw.plan.trim().slice(0, 80) : null;
  const rawReset = raw.weeklyReset ?? raw.weekly_reset;
  const weeklyReset = typeof rawReset === 'string' && rawReset.trim() ? rawReset.trim().slice(0, 80) : null;
  const weeklyResetAt = normalizeEpochSec(raw.weeklyResetAt ?? raw.weekly_reset_at);
  const rawExtraLeft = raw.extraLeft ?? raw.extra_left;
  const extraLeft = typeof rawExtraLeft === 'string' && rawExtraLeft.trim() ? rawExtraLeft.trim().slice(0, 80) : null;
  const rawExtraExp = raw.extraExpires ?? raw.extra_expires;
  const extraExpires = typeof rawExtraExp === 'string' && rawExtraExp.trim() ? rawExtraExp.trim().slice(0, 40) : null;
  const source = typeof raw.source === 'string' && ['http', 'turbopack', 'page'].includes(raw.source) ? raw.source : null;
  const hasExtraAvailable = (extraUsedPct !== null && extraUsedPct < 100) ||
    (hasPositiveExtraLeft(extraLeft) && raw.exhausted !== true);
  const exhausted = !unlimited && weeklyUsedPct >= 100 && !hasExtraAvailable;
  return {
    plan,
    weeklyUsedPct,
    weeklyReset,
    ...(weeklyResetAt ? { weeklyResetAt } : {}),
    extraUsedPct,
    extraLeft,
    extraExpires,
    ...(unlimited ? { unlimited: true } : {}),
    ...(source ? { source } : {}),
    exhausted,
    checkedAt
  };
}

export function evaluateAccountQuota(acc) {
  const q = acc?.quota;
  if (q?.unlimited) {
    return { depleted: false, tier: 0, effectiveUsedPct: typeof q.weeklyUsedPct === 'number' ? q.weeklyUsedPct : 0 };
  }
  if (!q || typeof q.weeklyUsedPct !== 'number') {
    return { depleted: false, tier: 3, effectiveUsedPct: 50 };
  }
  if (q.exhausted) {
    return { depleted: true, tier: 9, effectiveUsedPct: 100 };
  }
  const hasExtra = typeof q.extraUsedPct === 'number';
  if (q.weeklyUsedPct < 85) {
    return { depleted: false, tier: 1, effectiveUsedPct: q.weeklyUsedPct };
  }
  if (q.weeklyUsedPct >= 100 && hasExtra && q.extraUsedPct < 85) {
    return { depleted: false, tier: 2, effectiveUsedPct: q.extraUsedPct };
  }
  if (hasExtra && q.weeklyUsedPct >= 100) {
    return { depleted: false, tier: 4, effectiveUsedPct: q.extraUsedPct };
  }
  return { depleted: false, tier: 4, effectiveUsedPct: q.weeklyUsedPct };
}

function isTrustedResetAt(resetAt, refSec) {
  return isPositiveInt(resetAt) && resetAt > refSec - 86400 && resetAt <= refSec + 14 * 86400;
}

function getQuotaCooldownUntil(acc, nowSec) {
  let until = 0;
  const resetAt = Number(acc.quota?.weeklyResetAt || 0);
  if (acc.quota?.exhausted) {
    const anchorSec = normalizePastEpochSec(acc.quota.checkedAt, nowSec);
    const refSec = anchorSec || nowSec;
    if (isTrustedResetAt(resetAt, refSec) ||
        (acc.quota.checkedAtEstimated && resetAt > 0 && resetAt <= refSec)) {
      const resetDeadline = resetAt + 60;
      if (resetDeadline > nowSec) until = Math.max(until, resetDeadline);
    } else if (anchorSec > 0) {
      const end = anchorSec + QUOTA_PROBED_COOLDOWN_SEC;
      if (end > nowSec) until = Math.max(until, end);
    }
  }
  const exhaustedAt = normalizePastEpochSec(acc.quota_exhausted_at, nowSec);
  if (exhaustedAt) {
    if (isTrustedResetAt(resetAt, exhaustedAt) && resetAt > exhaustedAt) {
      const resetDeadline = resetAt + 60;
      if (resetDeadline > nowSec) until = Math.max(until, resetDeadline);
    } else {
      const end = exhaustedAt + QUOTA_RUNTIME_COOLDOWN_SEC;
      if (end > nowSec) until = Math.max(until, end);
    }
  }
  return until > 0 ? until : null;
}

function isAccountQuotaExhausted(acc, nowSec) {
  return getQuotaCooldownUntil(acc, nowSec) !== null;
}

const BAD_EMAIL_RE = /^(?:support|privacy|help|legal|press|noreply|no-reply|info|security|contact|abuse|feedback|sales|terms|hello|team|admin|postmaster|notifications)@/i;
const PROVIDER_EMAIL_RE = /@(?:[a-z0-9-]+\.)?(?:muse\.ai|meta\.com|facebook\.com)$/i;
const EMAIL_SCAN_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

function pushValidEmails(raw, out) {
  if (!raw || typeof raw !== 'string' || !raw.includes('@')) return;
  const matches = raw.match(EMAIL_SCAN_RE);
  if (!matches) return;
  for (const m of matches) {
    const clean = m.toLowerCase();
    if (!BAD_EMAIL_RE.test(clean) && !clean.endsWith('@example.com') && !clean.endsWith('@sentry.io') && !out.includes(clean)) {
      out.push(clean);
    }
  }
}

export function extractEmailHintFromCookies(cookies) {
  const candidates = [];
  for (const val of Object.values(cookies || {})) {
    const raw = String(val || '');
    pushValidEmails(raw, candidates);
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
      if (decoded !== raw) pushValidEmails(decoded, candidates);
    } catch {
      // Ignore malformed URI escapes.
    }
    const parts = decoded.split('.');
    const b64Candidates = parts.length >= 3 ? [parts[1], parts[2]] : [decoded];
    for (const seg of b64Candidates) {
      if (!seg || seg.length < 12 || seg.length > 8192) continue;
      try {
        const norm = seg.replace(/-/g, '+').replace(/_/g, '/');
        const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
        const text = Buffer.from(padded, 'base64').toString('utf8');
        if (text.includes('@')) pushValidEmails(text, candidates);
      } catch {
        // Ignore non-base64 segments.
      }
    }
  }
  return candidates.find(e => !PROVIDER_EMAIL_RE.test(e)) || candidates[0] || null;
}

export function parseCookieInput(text, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const input = typeof text === 'string' ? text.trim() : '';
  const empty = { format: 'header', cookies: {}, expiries: {}, meta: {}, entries: [], emailHint: null, skippedOutOfScope: 0, skippedExpired: 0 };
  if (!input) return empty;

  let format = 'header';
  const rawEntries = [];

  if (input.startsWith('[') || input.startsWith('{')) {
    let parsed = null;
    try {
      parsed = JSON.parse(input);
    } catch {
      parsed = null;
    }
    if (Array.isArray(parsed) || (parsed && typeof parsed === 'object' && Array.isArray(parsed.cookies))) {
      format = 'json';
      const list = Array.isArray(parsed) ? parsed : parsed.cookies;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        const value = item.value === undefined || item.value === null ? '' : String(item.value).trim();
        if (!name || !value) continue;
        let domain = typeof item.domain === 'string' ? item.domain.trim() : '';
        if (!domain && typeof item.url === 'string') {
          try { domain = new URL(item.url).hostname; } catch { domain = ''; }
        }
        const path = typeof item.path === 'string' && item.path.startsWith('/') ? item.path : '/';
        const expires = normalizeEpochSec(item.expirationDate ?? item.expires ?? item.expiry);
        const hostOnly = Boolean(item.hostOnly) || name.startsWith('__Host-');
        rawEntries.push({
          name,
          value,
          domain: domain ? (hostOnly ? domain.replace(/^\.+/, '') : domain) : '',
          path: name.startsWith('__Host-') ? '/' : path,
          secure: Boolean(item.secure) || name.startsWith('__Host-') || name.startsWith('__Secure-'),
          httpOnly: Boolean(item.httpOnly),
          sameSite: normalizeSameSite(item.sameSite),
          hostOnly,
          expires
        });
      }
    } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      format = 'json_map';
      for (const [k, v] of Object.entries(normalizeCookies(parsed))) {
        rawEntries.push({ name: k, value: v, domain: '', path: '/', secure: true, httpOnly: false, hostOnly: k.startsWith('__Host-'), expires: null });
      }
    }
  }

  if (!rawEntries.length && input.includes('\t') && input.split(/\r?\n/).some(line => {
    const clean = line.replace(/^#HttpOnly_/i, '').trim();
    return clean && !clean.startsWith('#') && clean.split('\t').length >= 7;
  })) {
    format = 'netscape';
    for (const rawLine of input.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const isHttpOnly = /^#HttpOnly_/i.test(line);
      if (line.startsWith('#') && !isHttpOnly) continue;
      const body = isHttpOnly ? line.replace(/^#HttpOnly_/i, '') : line;
      const parts = body.split('\t');
      if (parts.length < 7) continue;
      const [domainRaw, includeSubRaw, pathRaw, secureRaw, expRaw, nameRaw, ...valRest] = parts;
      const name = nameRaw.trim();
      const value = valRest.join('\t').trim();
      if (!name || !value) continue;
      const includeSub = includeSubRaw.trim().toUpperCase() === 'TRUE';
      let domain = domainRaw.trim();
      const hostOnly = name.startsWith('__Host-') || (!includeSub && !domain.startsWith('.'));
      if (hostOnly) domain = domain.replace(/^\.+/, '');
      const expires = normalizeEpochSec(expRaw);
      rawEntries.push({
        name,
        value,
        domain,
        path: name.startsWith('__Host-') ? '/' : (pathRaw.trim() || '/'),
        secure: secureRaw.trim().toUpperCase() === 'TRUE' || name.startsWith('__Host-') || name.startsWith('__Secure-'),
        httpOnly: isHttpOnly,
        sameSite: 'Lax',
        hostOnly,
        expires
      });
    }
  }

  if (!rawEntries.length && format === 'header') {
    const cleaned = input.replace(/^cookie\s*:\s*/i, '');
    for (const part of cleaned.split(/[;\r\n]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key && val && !['path', 'domain', 'expires', 'max-age', 'samesite'].includes(key.toLowerCase())) {
        rawEntries.push({ name: key, value: val, domain: '', path: '/', secure: true, httpOnly: false, hostOnly: key.startsWith('__Host-'), expires: null });
      }
    }
  }

  const entries = [];
  let skippedOutOfScope = 0;
  let skippedExpired = 0;
  const seenKey = new Set();

  for (const item of rawEntries) {
    if (!isSafeCookiePair(item.name, item.value)) {
      continue;
    }
    if (item.domain && !isMuseAllowedCookieDomain(item.domain)) {
      skippedOutOfScope++;
      continue;
    }
    if (item.expires !== null && item.expires <= nowSec) {
      skippedExpired++;
      continue;
    }
    const dedupKey = `${item.domain.toLowerCase()}|${Boolean(item.hostOnly)}|${item.path}|${item.name}`;
    if (seenKey.has(dedupKey)) continue;
    seenKey.add(dedupKey);
    const entryObj = {
      name: item.name,
      value: item.value,
      ...(item.domain ? { domain: item.domain } : {}),
      path: item.path || '/',
      secure: item.secure !== false,
      httpOnly: Boolean(item.httpOnly),
      hostOnly: Boolean(item.hostOnly),
      ...(item.sameSite ? { sameSite: item.sameSite } : {}),
      ...(item.expires !== null ? { expires: item.expires } : {})
    };
    entries.push(entryObj);
  }

  const { cookies, expiries, meta } = deriveLegacyFromEntries(entries);

  return {
    format,
    cookies,
    expiries,
    meta,
    entries,
    emailHint: extractEmailHintFromCookies(cookies),
    skippedOutOfScope,
    skippedExpired
  };
}

export function parseCookieText(text) {
  return parseCookieInput(text).cookies;
}

export function mapMuseSubscriptionObject(obj, nowSec = Math.floor(Date.now() / 1000)) {
  if (!obj || typeof obj !== 'object') return null;
  const sub = obj.subscription && typeof obj.subscription === 'object' ? obj.subscription : obj;
  const usage = sub.usage && typeof sub.usage === 'object' ? sub.usage : null;
  if (!usage) return null;

  const stateStr = String(usage.state || '').trim().toUpperCase();
  const quotaStatus = String(usage.quotaStatus || usage.quota_status || '').trim().toUpperCase();
  const unlimited = stateStr === 'UNLIMITED';
  let weeklyUsedPct = parsePctValue(usage.percentUsed ?? usage.percent_used);
  if (weeklyUsedPct === null && unlimited) weeklyUsedPct = 0;
  if (weeklyUsedPct === null && quotaStatus === 'DEPLETED') weeklyUsedPct = 100;
  if (weeklyUsedPct === null) return null;

  const weeklyResetAt = normalizeEpochSec(usage.resetsAt ?? usage.resets_at);
  const rawFooter = sub.statusSubtitle || sub.usageRowFooter || usage.statusSubtitle || '';
  let weeklyReset = typeof rawFooter === 'string' && rawFooter.trim() ? rawFooter.trim().slice(0, 80) : null;
  if (!weeklyReset && weeklyResetAt) {
    weeklyReset = new Date(weeklyResetAt * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  }

  const tierName = sub.tier && typeof sub.tier === 'object' ? sub.tier.name : null;
  const subType = sub.subscriptionType || sub.subscription_type;
  const plan = typeof tierName === 'string' && tierName.trim()
    ? tierName.trim()
    : (typeof sub.usageRowLabel === 'string' && sub.usageRowLabel.trim()
      ? sub.usageRowLabel.trim()
      : (typeof subType === 'string' && subType.trim() ? subType.trim() : null));

  let extraUsedPct = null;
  const topupBal = Number(sub.topupBalance ?? sub.topup_balance ?? usage.topupBalance ?? usage.topup_balance);
  const topupTot = Number(sub.topupTotal ?? sub.topup_total ?? usage.topupTotal ?? usage.topup_total);
  if (Number.isFinite(topupTot) && topupTot > 0 && Number.isFinite(topupBal) && topupBal >= 0) {
    extraUsedPct = Math.max(0, Math.min(100, Math.round(((topupTot - topupBal) / topupTot) * 100)));
  }
  const extraLeftRaw = sub.topupRowValueLabel ?? usage.topupRowValueLabel ??
    (Number.isFinite(topupBal) && topupBal >= 0 ? String(topupBal) : null);
  const extraLeft = extraLeftRaw !== null && extraLeftRaw !== undefined && String(extraLeftRaw).trim()
    ? String(extraLeftRaw).trim().slice(0, 80)
    : null;

  return normalizeQuota({
    plan,
    weeklyUsedPct,
    weeklyReset,
    weeklyResetAt,
    extraUsedPct,
    extraLeft,
    unlimited,
    source: 'http',
    checkedAt: nowSec
  });
}

function findMuseSubInValue(val, depth, nowSec) {
  if (!val || depth > 12) return null;
  if (Array.isArray(val)) {
    for (const item of val) {
      const found = findMuseSubInValue(item, depth + 1, nowSec);
      if (found) return found;
    }
    return null;
  }
  if (typeof val === 'object') {
    const direct = mapMuseSubscriptionObject(val, nowSec);
    if (direct) return direct;
    for (const child of Object.values(val)) {
      const found = findMuseSubInValue(child, depth + 1, nowSec);
      if (found) return found;
    }
  }
  return null;
}

export function parseMuseSubscriptionRsc(body, nowSec = Math.floor(Date.now() / 1000)) {
  const text = typeof body === 'string' ? body : '';
  if (!text.trim()) return null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const start = trimmed.search(/[\[{]/);
    if (start < 0) continue;
    try {
      const parsed = JSON.parse(trimmed.slice(start));
      const found = findMuseSubInValue(parsed, 0, nowSec);
      if (found) return found;
    } catch {
      // Ignore non-JSON RSC flight lines.
    }
  }
  return null;
}

function extractMuseSubActionIdFromScript(js) {
  if (typeof js !== 'string') return null;
  const idx = js.indexOf('fetchSubscriptionAction');
  if (idx < 0) return null;
  const slice = js.slice(Math.max(0, idx - 220), idx);
  const refIdx = Math.max(0, slice.lastIndexOf('createServerReference'));
  const m = /"([0-9a-f]{32,64})"/i.exec(slice.slice(refIdx));
  return m ? m[1] : null;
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

function defaultCookiePathForUrl(requestUrl) {
  if (!requestUrl) return '/';
  try {
    const { pathname } = new URL(requestUrl, 'https://muse.ai/');
    if (!pathname || !pathname.startsWith('/') || pathname === '/') return '/';
    const slash = pathname.lastIndexOf('/');
    return slash > 0 ? pathname.slice(0, slash) : '/';
  } catch {
    return '/';
  }
}

export function parseSetCookieHeaders(headers, nowSecOrOpts = Math.floor(Date.now() / 1000), requestUrlArg = '') {
  const isOpts = nowSecOrOpts && typeof nowSecOrOpts === 'object';
  const nowSec = isOpts
    ? (Number.isFinite(Number(nowSecOrOpts.nowSec)) ? Math.floor(Number(nowSecOrOpts.nowSec)) : Math.floor(Date.now() / 1000))
    : (Number.isFinite(Number(nowSecOrOpts)) ? Math.floor(Number(nowSecOrOpts)) : Math.floor(Date.now() / 1000));
  const requestUrl = isOpts ? String(nowSecOrOpts.requestUrl || '') : String(requestUrlArg || '');
  const defaultPath = defaultCookiePathForUrl(requestUrl);
  const rawList = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [];
  const cookies = {};
  const expiries = {};
  let entries = [];
  let revoked = [];
  const ops = [];
  for (const line of rawList) {
    if (typeof line !== 'string') continue;
    const parts = line.split(';').map(item => item.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eq = parts[0].indexOf('=');
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq).trim();
    const value = parts[0].slice(eq + 1).trim();
    if (!name) continue;
    let domain = 'muse.ai';
    let hostOnly = true;
    let path = defaultPath;
    let httpOnly = false;
    let secure = true;
    let sameSite;
    let maxAgeSec = null;
    let hasMaxAge = false;
    let expiresSec = null;
    let hasExpires = false;
    let outOfScopeDomain = false;
    for (const attr of parts.slice(1)) {
      const idx = attr.indexOf('=');
      if (idx <= 0) {
        const flag = attr.toLowerCase();
        if (flag === 'httponly') httpOnly = true;
        else if (flag === 'secure') secure = true;
        continue;
      }
      const k = attr.slice(0, idx).trim().toLowerCase();
      const v = attr.slice(idx + 1).trim();
      if (k === 'max-age') {
        if (/^-?\d+$/.test(v)) {
          maxAgeSec = Number(v);
          hasMaxAge = true;
        }
      } else if (k === 'expires') {
        const ms = Date.parse(v);
        if (Number.isFinite(ms)) {
          expiresSec = Math.floor(ms / 1000);
          hasExpires = true;
        }
      } else if (k === 'domain' && v) {
        if (isMuseAllowedCookieDomain(v)) {
          domain = v.startsWith('.') ? v : `.${v}`;
          hostOnly = false;
        } else {
          outOfScopeDomain = true;
        }
      } else if (k === 'path' && v.startsWith('/')) {
        path = v;
      } else if (k === 'samesite') {
        sameSite = normalizeSameSite(v);
      }
    }
    if (outOfScopeDomain) continue;
    let exp = null;
    let expiredRevoked = false;
    if (hasMaxAge) {
      if (maxAgeSec <= 0) expiredRevoked = true;
      else exp = nowSec + Math.floor(maxAgeSec);
    } else if (hasExpires) {
      if (expiresSec <= nowSec) expiredRevoked = true;
      else exp = expiresSec;
    }
    if (!value || expiredRevoked) {
      const target = { name, domain, path, hostOnly };
      entries = entries.filter(e => !sameCookieTarget(e, target));
      revoked = revoked.filter(r => !sameCookieTarget(r, target));
      revoked.push(target);
      ops.push({ type: 'revoke', ...target });
      delete cookies[name];
      delete expiries[name];
      continue;
    }
    const entry = {
      name,
      value,
      domain,
      path,
      secure,
      httpOnly,
      hostOnly,
      ...(sameSite ? { sameSite } : {}),
      ...(exp !== null ? { expires: exp } : {})
    };
    revoked = revoked.filter(r => !sameCookieTarget(entry, r));
    entries = mergeRotatedEntries(entries, [entry], []);
    ops.push({ type: 'set', entry });
    cookies[name] = value;
    if (exp !== null) expiries[name] = exp;
  }
  return { cookies, expiries, entries, revoked, ops };
}

function sameCookieTarget(entry, target) {
  if (entry.name !== target.name) return false;
  if ((entry.path || '/') !== (target.path || '/')) return false;
  const eDom = bareCookieDomain(entry.domain);
  const tDom = bareCookieDomain(target.domain);
  if (!eDom && tDom === 'muse.ai') return true;
  if (eDom === tDom && !eDom) return true;
  if (eDom === tDom) {
    // Same bare domain & path: allow Domain=.muse.ai rotation to replace prior hostOnly/unspecified legacy entry, or exact match
    if (Boolean(entry.hostOnly) === Boolean(target.hostOnly)) return true;
    if (eDom === 'muse.ai') return true;
  }
  return false;
}

function mergeRotatedEntries(baseEntries, rotatedEntries, revokedEntries = []) {
  let next = Array.isArray(baseEntries) ? baseEntries.map(e => ({ ...e })) : [];
  for (const rev of revokedEntries || []) {
    if (!rev?.name) continue;
    next = next.filter(e => !sameCookieTarget(e, rev));
  }
  for (const rot of rotatedEntries || []) {
    if (!rot?.name || !rot?.value) continue;
    const clean = normalizeCookieEntry(rot);
    if (!clean) continue;
    const idx = next.findIndex(e => sameCookieTarget(e, clean));
    if (idx >= 0) {
      next = next.filter((e, i) => i === idx || !sameCookieTarget(e, clean));
      const newIdx = next.findIndex(e => sameCookieTarget(e, clean));
      next[newIdx] = clean;
    } else {
      next.push(clean);
    }
  }
  return next;
}

function applyCookieOps(baseEntries, ops = []) {
  let next = Array.isArray(baseEntries) ? baseEntries.map(e => ({ ...e })) : [];
  for (const op of ops || []) {
    if (!op || typeof op !== 'object') continue;
    if (op.type === 'revoke') {
      if (!op.name) continue;
      next = next.filter(e => !sameCookieTarget(e, op));
    } else if (op.type === 'set' && op.entry?.name && op.entry?.value) {
      const clean = normalizeCookieEntry(op.entry);
      if (!clean) continue;
      const idx = next.findIndex(e => sameCookieTarget(e, clean));
      if (idx >= 0) {
        next = next.filter((e, i) => i === idx || !sameCookieTarget(e, clean));
        const newIdx = next.findIndex(e => sameCookieTarget(e, clean));
        next[newIdx] = clean;
      } else {
        next.push(clean);
      }
    }
  }
  return next;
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

export function createMuseAccounts(storageRoot, { fetchImpl = fetch, proxyStore = null, proxyFetchFactory = null, proxyTlsCa = null, now = Date.now } = {}) {
  const museDir = join(storageRoot, 'muse');
  const filePath = join(museDir, 'accounts.json');
  const busy = new Set();
  const inFlightImportDigests = new Set();
  const lastHttpRenew = new Map();
  const gatewayCooldownUntil = new Map();
  const proxyCooldownUntil = new Map();
  let cachedSubActionId = DEFAULT_MUSE_SUB_ACTION_ID;
  let state = { version: 1, accounts: [] };
  let writeQueue = Promise.resolve();

  function resolveRouteSync(acc) {
    if (proxyStore) return proxyStore.resolveRouteSync(acc);
    return resolveDirectRoute(acc?.proxy_mode === 'direct' ? 'direct' : 'inherit');
  }

  async function refreshProxyStore() {
    if (proxyStore) await proxyStore.refresh();
  }

  function fetchForRoute(route) {
    if (!route || route.mode === 'direct') return fetchImpl;
    if (!route.valid) {
      throw new MuseProxyError(route.errorCode || 'proxy_missing', route.errorMessage, { proxyId: route.proxyId });
    }
    return proxyFetchFactory
      ? proxyFetchFactory(route)
      : createHttpConnectFetch(route, { ca: proxyTlsCa });
  }

  function normalizeProxyCheck(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const ok = typeof raw.ok === 'boolean' ? raw.ok : null;
    if (ok === null) return null;
    const category = typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim().slice(0, 40) : (ok ? 'ok' : 'error');
    const checkedAt = isPositiveInt(raw.checkedAt) ? Number(raw.checkedAt) : null;
    const routeSig = typeof raw.routeSig === 'string' ? raw.routeSig.slice(0, 160) : '';
    const sessionGen = Number.isSafeInteger(Number(raw.sessionGen)) && Number(raw.sessionGen) >= 0 ? Number(raw.sessionGen) : 0;
    return { ok, category, checkedAt, routeSig, sessionGen };
  }

  function normalizeVideoStatus(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!VALID_VIDEO_STATES.has(raw.state)) return null;
    const checkedAt = isPositiveInt(raw.checkedAt) ? Number(raw.checkedAt) : null;
    const routeSig = typeof raw.routeSig === 'string' ? raw.routeSig.slice(0, 160) : '';
    const sessionGen = Number.isSafeInteger(Number(raw.sessionGen)) && Number(raw.sessionGen) >= 0 ? Number(raw.sessionGen) : 0;
    const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 200) : '';
    const turnId = typeof raw.turnId === 'string' ? raw.turnId : null;
    return { state: raw.state, checkedAt, routeSig, sessionGen, note, turnId };
  }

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
    const nowSec = Math.floor(now() / 1000);
    let migratedLegacyQuota = false;
    state = {
      version: 1,
      accounts: parsed.accounts.map(acc => {
        const cookies = normalizeCookies(acc.cookies);
        const ce = normalizeExpiries(acc.cookies_exp);
        const cm = normalizeCookieMeta(acc.cookie_meta);
        const entries = Array.isArray(acc.cookie_entries) && acc.cookie_entries.length
          ? normalizeCookieEntries(acc.cookie_entries)
          : entriesFromLegacy(cookies, cm, ce);
        const createdAt = normalizePastEpochSec(acc.created_at, nowSec);
        const expiryAnchor = normalizePastEpochSec(acc.expiry_anchor, nowSec);
        const checkedAt = normalizePastEpochSec(acc.checked_at, nowSec);
        const exhaustedAt = normalizePastEpochSec(acc.quota_exhausted_at, nowSec);
        const syncedAt = normalizePastEpochSec(acc.synced_at, nowSec);
        const lastKeepalive = normalizePastEpochSec(acc.last_keepalive, nowSec);
        const rawLastUsed = Number(acc.last_used);
        const lastUsed = Number.isFinite(rawLastUsed) && rawLastUsed > 0 && rawLastUsed <= 1e14
          ? (rawLastUsed > 1e11 ? rawLastUsed / 1000 : rawLastUsed)
          : null;
        if (
          (acc.checked_at != null && checkedAt !== acc.checked_at) ||
          (acc.quota_exhausted_at != null && exhaustedAt !== acc.quota_exhausted_at) ||
          (acc.quota?.checkedAt != null && normalizePastEpochSec(acc.quota.checkedAt, nowSec) !== acc.quota.checkedAt)
        ) {
          migratedLegacyQuota = true;
        }
        const resolved = resolveAccountExpiry(ce, expiryAnchor || createdAt, cm, nowSec);
        const normalizedQuota = normalizeQuota(acc.quota, nowSec);
        // Only exhaustion needs a fallback cooldown anchor on reload.
        if (normalizedQuota?.exhausted && acc.quota.checkedAtEstimated === true) {
          normalizedQuota.checkedAtEstimated = true;
          // Older imports copied the runtime event into the sample timestamp.
          // Repair only conflicting estimates with a still-current reset date.
          const reset = normalizedQuota.weeklyResetAt;
          if (exhaustedAt && normalizedQuota.checkedAt === exhaustedAt &&
              reset + 60 > nowSec && isTrustedResetAt(reset, nowSec) && !isTrustedResetAt(reset, exhaustedAt)) {
            normalizedQuota.checkedAt = nowSec;
            migratedLegacyQuota = true;
          }
        }
        if (normalizedQuota?.exhausted && !normalizedQuota.checkedAt) {
          normalizedQuota.checkedAt = checkedAt ?? nowSec;
          if (!checkedAt) normalizedQuota.checkedAtEstimated = true;
          migratedLegacyQuota = true;
        }
        const proxyMode = VALID_PROXY_MODES.has(acc.proxy_mode) ? acc.proxy_mode : 'inherit';
        const proxyId = proxyMode === 'proxy' && typeof acc.proxy_id === 'string' && acc.proxy_id.trim()
          ? acc.proxy_id.trim().toLowerCase()
          : null;
        const proxyVersion = proxyMode === 'proxy' && typeof acc.proxy_version === 'string' && acc.proxy_version.trim()
          ? acc.proxy_version.trim().slice(0, 40)
          : null;
        return {
          ...acc,
          id: normalizeId(acc.id),
          cookie_rev: Number.isSafeInteger(Number(acc.cookie_rev)) && Number(acc.cookie_rev) >= 0 ? Number(acc.cookie_rev) : 0,
          revision: Number.isSafeInteger(Number(acc.revision)) && Number(acc.revision) >= 0 ? Number(acc.revision) : 0,
          session_gen: Number.isSafeInteger(Number(acc.session_gen)) && Number(acc.session_gen) >= 0 ? Number(acc.session_gen) : 0,
          proxy_mode: proxyMode,
          proxy_id: proxyId,
          proxy_version: proxyVersion,
          proxy_check: normalizeProxyCheck(acc.proxy_check),
          video_status: normalizeVideoStatus(acc.video_status),
          cookies,
          cookies_exp: ce,
          cookie_meta: cm,
          cookie_entries: entries,
          created_at: createdAt,
          expiry_anchor: expiryAnchor,
          checked_at: checkedAt,
          synced_at: syncedAt,
          last_keepalive: lastKeepalive,
          last_used: lastUsed,
          expires_at: resolved.expiresAt,
          detected_name: typeof acc.detected_name === 'string' && acc.detected_name.trim() ? acc.detected_name.trim().slice(0, 60) : null,
          protocol_cvm_blocked: Boolean(acc.protocol_cvm_blocked),
          protocol_cvm_note: typeof acc.protocol_cvm_note === 'string' && acc.protocol_cvm_note.trim() ? acc.protocol_cvm_note.trim().slice(0, 200) : '',
          quota: normalizedQuota,
          quota_exhausted_at: exhaustedAt
        };
      })
    };
    if (migratedLegacyQuota) {
      await saveState(state).catch(error => {
        console.warn('Muse 账号额度时间迁移未能写入，当前进程继续使用已修正的记录。', error.code || error.name);
      });
    }
  })();

  function publicAccount(acc) {
    const nowSec = Math.floor(now() / 1000);
    const ce = acc.cookies_exp || {};
    const cm = acc.cookie_meta || null;
    const resolved = resolveAccountExpiry(ce, null, cm, nowSec);
    const expiresAt = resolved.expiresAt ?? (acc.expires_at ?? null);
    const expiresEstimated = resolved.expiresAt !== null ? resolved.expiresEstimated : !isPositiveInt(ce.hatch_vml);
    const gwUntil = Number(gatewayCooldownUntil.get(acc.id) || 0);
    const route = resolveRouteSync(acc);
    const curSig = routeSignature(route);
    const curGen = Number(acc.session_gen || 0);
    const rawCheck = acc.proxy_check;
    const proxyCheck = rawCheck
      ? {
        ok: rawCheck.ok,
        category: rawCheck.category,
        checkedAt: rawCheck.checkedAt,
        stale: rawCheck.routeSig !== curSig || rawCheck.sessionGen !== curGen
      }
      : null;
    const rawVideo = acc.video_status;
    const videoFresh = Boolean(rawVideo && rawVideo.routeSig === curSig && rawVideo.sessionGen === curGen);
    const videoStatus = videoFresh
      ? { state: rawVideo.state, checkedAt: rawVideo.checkedAt, note: rawVideo.note || '', stale: false }
      : { state: 'unverified', checkedAt: null, note: '', stale: Boolean(rawVideo) };
    return {
      id: acc.id,
      label: acc.label || acc.id,
      detectedName: acc.detected_name || null,
      enabled: acc.enabled !== false,
      revision: Number(acc.revision || 0),
      proxyMode: acc.proxy_mode || 'inherit',
      proxyId: acc.proxy_id || null,
      proxyVersion: acc.proxy_version || null,
      effectiveRoute: publicRouteView(route),
      proxyCheck,
      videoStatus,
      createdAt: acc.created_at ?? null,
      lastUsed: acc.last_used ?? null,
      lastKeepalive: acc.last_keepalive ?? null,
      useCount: acc.use_count || 0,
      ok: acc.ok ?? null,
      note: acc.note || '',
      syncedAt: acc.synced_at ?? null,
      checkedAt: acc.checked_at ?? null,
      expiresAt,
      expiresEstimated,
      cookieCount: Object.keys(acc.cookies || {}).length,
      essentialOk: ESSENTIAL_COOKIES.every(name => Boolean(acc.cookies?.[name])),
      busy: busy.has(acc.id),
      quota: acc.quota ? { ...acc.quota } : null,
      quotaExhausted: isAccountQuotaExhausted(acc, nowSec),
      quotaExhaustedAt: acc.quota_exhausted_at ?? null,
      quotaCooldownUntil: getQuotaCooldownUntil(acc, nowSec),
      gatewayCooldownUntil: gwUntil > nowSec ? gwUntil : null,
      protocolCvmBlocked: Boolean(acc.protocol_cvm_blocked),
      protocolCvmNote: acc.protocol_cvm_note || ''
    };
  }

  function usable(acc, nowSec) {
    return acc.enabled !== false && Boolean(acc.cookies?.hatch_sess) &&
      !acc.protocol_cvm_blocked &&
      resolveRouteSync(acc).valid && acc.ok !== false && !isAccountQuotaExhausted(acc, nowSec);
  }

  function statsSnapshot() {
    const nowSec = Math.floor(now() / 1000);
    const list = state.accounts;
    const enabled = list.filter(a => a.enabled !== false);
    const proxyUnavailable = enabled.filter(a => !resolveRouteSync(a).valid).length;
    return {
      total: list.length,
      enabled: enabled.length,
      disabled: list.length - enabled.length,
      healthy: enabled.filter(a => a.ok === true && usable(a, nowSec)).length,
      usable: enabled.filter(a => usable(a, nowSec)).length,
      protocolBlocked: enabled.filter(a => a.protocol_cvm_blocked).length,
      proxyUnavailable,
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

  function mergeSameSessionQuota(existing, { incomingQuota, incomingCheckedAt, incomingQuotaExhaustedAt }, nowSec) {
    const previous = existing.quota;
    const incoming = incomingQuota ? { ...incomingQuota } : null;
    // Keep a bounded, private record of already applied undated imports. A replay
    // is not evidence of a new cycle after a measured recovery or expiry.
    const estimates = { ...existing.quota_estimates };
    function rememberEstimate(sample) {
      if (!sample?.checkedAtEstimated) return;
      if (isTrustedResetAt(sample.weeklyResetAt, sample.checkedAt)) {
        estimates.resetAt = Math.max(estimates.resetAt || 0, sample.weeklyResetAt);
      } else if (!sample.weeklyResetAt || sample.weeklyResetAt > sample.checkedAt) {
        // A long-expired reset never used the undated fallback.
        estimates.undated = true;
      }
    }
    rememberEstimate(previous);
    if (incoming?.exhausted && !incoming.checkedAt) {
      incoming.checkedAt = nowSec;
      incoming.checkedAtEstimated = true;
    }

    const previousTime = previous?.checkedAt || 0;
    const incomingTime = incoming?.checkedAt || 0;
    let useIncoming = incoming && (!previous || incomingTime > previousTime ||
      (incoming.exhausted && !previous.exhausted && incomingTime === previousTime));
    if (previous && incoming?.exhausted && (previous.checkedAtEstimated || incoming.checkedAtEstimated)) {
      // Import time anchors a fallback timeout. It cannot order real observations.
      const previousUntil = getQuotaCooldownUntil({ quota: previous }, nowSec);
      const incomingUntil = getQuotaCooldownUntil({ quota: incoming }, nowSec);
      const reset = incoming.weeklyResetAt;
      const dated = isTrustedResetAt(reset, incomingTime);
      const previousDated = isTrustedResetAt(previous.weeklyResetAt, previousTime);
      if (incoming.checkedAtEstimated && (dated ? reset <= estimates.resetAt : estimates.undated)) {
        useIncoming = false;
      } else if (!previousUntil || !incomingUntil) {
        useIncoming = Boolean(incomingUntil);
      } else if (dated && previous.checkedAtEstimated && !previousDated) {
        useIncoming = true;
      } else if (previousDated && incoming.checkedAtEstimated && !dated) {
        useIncoming = false;
      } else {
        useIncoming = incomingUntil > previousUntil ||
          (incomingUntil === previousUntil && !incoming.checkedAtEstimated);
      }
    }
    const quota = useIncoming ? incoming : previous ?? null;
    rememberEstimate(quota);

    // A runtime exhaustion is independent of the usage sample, even in the same import.
    const eventTime = Math.max(existing.quota_exhausted_at || 0, incomingQuotaExhaustedAt || 0);
    const recovered = quota && !quota.exhausted && quota.checkedAt > eventTime;
    const exhaustedAt = recovered ? null : eventTime || null;
    return {
      quota,
      quota_estimates: estimates,
      quota_exhausted_at: exhaustedAt,
      checked_at: Math.max(existing.checked_at || 0, incomingCheckedAt || 0) || null,
      keepExhaustedNote: isAccountQuotaExhausted(existing, nowSec) &&
        ((!useIncoming && previous?.exhausted) || (exhaustedAt && exhaustedAt === existing.quota_exhausted_at))
    };
  }

  function mergeAccountData(existing, {
    label, cookies, cookiesExp, cookieMeta, cookieEntries, detectedName, enabled,
    incomingQuota = null, incomingCheckedAt = null, incomingQuotaExhaustedAt = null,
    resetAnchor = false
  }) {
    const nowSec = Math.floor(now() / 1000);
    const hasCookieChange = cookieEntries !== undefined || cookies !== undefined || cookiesExp !== undefined || cookieMeta !== undefined;
    let nextEntries;
    let mergedCookies;
    let mergedExp;
    let mergedMeta;
    if (!hasCookieChange) {
      nextEntries = Array.isArray(existing.cookie_entries) && existing.cookie_entries.length
        ? existing.cookie_entries.map(e => ({ ...e }))
        : entriesFromLegacy(existing.cookies, existing.cookie_meta, existing.cookies_exp);
      mergedCookies = { ...(existing.cookies || {}) };
      mergedExp = { ...(existing.cookies_exp || {}) };
      mergedMeta = { ...(existing.cookie_meta || {}) };
    } else if (Array.isArray(cookieEntries) && cookieEntries.length) {
      nextEntries = normalizeCookieEntries(cookieEntries);
      const derived = deriveLegacyFromEntries(nextEntries);
      mergedCookies = derived.cookies;
      mergedExp = { ...derived.expiries, ...normalizeExpiries(cookiesExp) };
      mergedMeta = derived.meta;
    } else {
      mergedCookies = { ...existing.cookies, ...normalizeCookies(cookies) };
      mergedExp = { ...existing.cookies_exp, ...normalizeExpiries(cookiesExp) };
      mergedMeta = { ...(existing.cookie_meta || {}), ...normalizeCookieMeta(cookieMeta) };
      nextEntries = mergeRotatedEntries(
        Array.isArray(existing.cookie_entries) && existing.cookie_entries.length
          ? existing.cookie_entries
          : entriesFromLegacy(existing.cookies, existing.cookie_meta, existing.cookies_exp),
        entriesFromLegacy(cookies || {}, cookieMeta || existing.cookie_meta, cookiesExp || existing.cookies_exp)
      );
    }
    let anchor = existing.expiry_anchor ?? null;
    const realExp = isPositiveInt(mergedExp.hatch_vml) || isPositiveInt(summarizeCookieExpiry(mergedExp, mergedMeta, nowSec));
    if (realExp) anchor = null;
    else if (resetAnchor || !anchor) anchor = nowSec;
    if (resetAnchor) gatewayCooldownUntil.delete(existing.id);
    const resolvedDetected = existing.detected_name || (typeof detectedName === 'string' && detectedName.trim() ? detectedName.trim().slice(0, 60) : null);

    const prevDigest = existing.cookies?.hatch_sess ? sessDigest(existing.cookies) : '';
    const nextDigest = mergedCookies?.hatch_sess ? sessDigest(mergedCookies) : '';
    const sessionChanged = Boolean(prevDigest && nextDigest && prevDigest !== nextDigest);

    let nextQuota;
    let nextQuotaExhaustedAt;
    let nextEstimates = existing.quota_estimates;
    let nextCheckedAt;
    let nextNote;
    if (resetAnchor) {
      const mergedQ = mergeSameSessionQuota(sessionChanged ? {} : existing, {
        incomingQuota,
        incomingCheckedAt,
        incomingQuotaExhaustedAt
      }, nowSec);
      nextQuota = mergedQ.quota;
      nextEstimates = mergedQ.quota_estimates;
      nextQuotaExhaustedAt = mergedQ.quota_exhausted_at;
      nextCheckedAt = mergedQ.checked_at;
      nextNote = mergedQ.keepExhaustedNote
        ? (existing.note || '官网额度已用尽')
        : ((nextQuota?.exhausted || nextQuotaExhaustedAt) ? '官网额度已用尽' : '');
    } else {
      nextQuota = existing.quota ?? null;
      nextQuotaExhaustedAt = existing.quota_exhausted_at ?? null;
      nextCheckedAt = existing.checked_at ?? null;
      nextNote = existing.note;
    }

    return {
      ...existing,
      cookie_rev: hasCookieChange ? Number(existing.cookie_rev || 0) + 1 : Number(existing.cookie_rev || 0),
      session_gen: (resetAnchor && sessionChanged) ? Number(existing.session_gen || 0) + 1 : Number(existing.session_gen || 0),
      proxy_check: (resetAnchor && sessionChanged) ? null : existing.proxy_check ?? null,
      video_status: (resetAnchor && sessionChanged) ? null : existing.video_status ?? null,
      protocol_cvm_blocked: (resetAnchor && sessionChanged) ? false : Boolean(existing.protocol_cvm_blocked),
      protocol_cvm_note: (resetAnchor && sessionChanged) ? '' : (existing.protocol_cvm_note || ''),
      label: label !== undefined ? (String(label).trim().slice(0, 60) || existing.label) : existing.label,
      detected_name: resolvedDetected,
      enabled: enabled !== undefined ? Boolean(enabled) : existing.enabled,
      cookies: mergedCookies,
      cookies_exp: mergedExp,
      cookie_meta: mergedMeta,
      cookie_entries: nextEntries,
      expiry_anchor: anchor,
      expires_at: accountExpiry(mergedExp, anchor || existing.created_at, mergedMeta, nowSec),
      checked_at: nextCheckedAt,
      ok: resetAnchor ? null : existing.ok,
      note: nextNote,
      quota: nextQuota,
      quota_estimates: nextEstimates,
      quota_exhausted_at: nextQuotaExhaustedAt
    };
  }

  function buildMuseHeaders(cookieSource, targetUrl, extra = {}) {
    const nowSec = Math.floor(now() / 1000);
    const selected = selectCookiesForUrl(cookieSource, targetUrl, { nowSec });
    return {
      'User-Agent': USER_AGENT,
      Origin: 'https://muse.ai',
      Referer: 'https://muse.ai/thread/new',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      Cookie: selected.map(e => `${e.name}=${e.value}`).join('; '),
      ...extra
    };
  }

  async function readBoundedText(res, limit = 4096) {
    try {
      const txt = await res.text();
      return typeof txt === 'string' ? txt.slice(0, limit) : '';
    } catch (err) {
      if (isMuseProxyError(err)) throw err;
      return '';
    }
  }

  async function renewSessionHttp(acc, { wakeVm = true, force = false, route = null } = {}) {
    const frozenRoute = route || acc.route || resolveRouteSync(acc);
    if (!frozenRoute.valid) {
      throw new MuseProxyError(frozenRoute.errorCode || 'proxy_missing', frozenRoute.errorMessage, { proxyId: frozenRoute.proxyId });
    }
    const reqFetch = fetchForRoute(frozenRoute);
    const sig = routeSignature(frozenRoute);
    const curGen = Number(acc.session_gen || 0);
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
    let curEntries = Array.isArray(acc.cookie_entries) && acc.cookie_entries.length
      ? acc.cookie_entries.map(e => ({ ...e }))
      : entriesFromLegacy(curCookies, acc.cookie_meta, curExp);
    const cookieView = () => ({ cookies: curCookies, cookies_exp: curExp, cookie_meta: acc.cookie_meta, cookie_entries: curEntries });
    const buildHeaders = targetUrl => buildMuseHeaders(cookieView(), targetUrl);

    let res;
    try {
      res = await reqFetch('https://muse.ai/api/session', {
        method: 'GET',
        headers: buildHeaders('https://muse.ai/api/session'),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000)
      });
    } catch (err) {
      if (isMuseProxyError(err)) {
        if (err.proxyId) proxyCooldownUntil.set(err.proxyId, nowSec + PROXY_COOLDOWN_SEC);
        await updateFields(acc.id, {
          note: err.message,
          checked_at: nowSec,
          proxy_check: { ok: false, category: err.code, checkedAt: nowSec, routeSig: sig, sessionGen: curGen }
        });
        throw err;
      }
      const note = `/api/session 请求失败 (${err?.name || 'Error'})`;
      await updateFields(acc.id, { note, checked_at: nowSec });
      throw httpError(502, note, 'muse_network_error');
    }

    const rotated1 = parseSetCookieHeaders(res.headers, { nowSec, requestUrl: 'https://muse.ai/api/session' });
    let hasRotation = rotated1.ops.length > 0;
    const hadRotation1 = hasRotation;
    curEntries = applyCookieOps(curEntries, rotated1.ops);
    const synced1 = deriveLegacyFromEntries(curEntries);
    curCookies = synced1.cookies;
    curExp = synced1.expiries;

    const expectedRev = acc.cookie_rev ?? 0;
    if (res.status === 401 || (res.status >= 300 && res.status < 400 && /login|signin|auth/i.test(res.headers.get('location') || ''))) {
      await res.body?.cancel?.().catch(() => {});
      const msg = '会话认证失败 (/api/session HTTP 401)，请重新导入 Cookie。';
      await updateFields(acc.id, {
        cookie_entries: curEntries,
        expected_cookie_rev: expectedRev,
        ok: false,
        note: msg,
        checked_at: nowSec
      });
      throw new MuseAuthError(msg);
    }

    if (res.status !== 200) {
      if (res.status === 403 && String(res.headers?.get?.('cf-mitigated') || '').toLowerCase() === 'challenge') {
        await res.body?.cancel?.().catch(() => {});
        const wafErr = new MuseProxyError('proxy_waf_blocked', 'Muse 出口触发访问挑战 (WAF)，请稍后重试或切换代理线路。', { proxyId: frozenRoute.proxyId });
        if (frozenRoute.proxyId) proxyCooldownUntil.set(frozenRoute.proxyId, nowSec + PROXY_COOLDOWN_SEC);
        await updateFields(acc.id, {
          ...(hadRotation1 ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
          note: wafErr.message,
          checked_at: nowSec,
          proxy_check: { ok: false, category: wafErr.code, checkedAt: nowSec, routeSig: sig, sessionGen: curGen }
        });
        throw wafErr;
      }
      if (res.status === 429) {
        let rlBody = '';
        try {
          rlBody = await readBoundedText(res, 4096);
        } catch (err) {
          if (isMuseProxyError(err)) {
            if (err.proxyId) proxyCooldownUntil.set(err.proxyId, nowSec + PROXY_COOLDOWN_SEC);
            await updateFields(acc.id, {
              ...(hadRotation1 ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
              note: err.message,
              checked_at: nowSec,
              proxy_check: { ok: false, category: err.code, checkedAt: nowSec, routeSig: sig, sessionGen: curGen }
            });
            throw err;
          }
          throw err;
        }
        const isQuota = HTTP_QUOTA_BODY_RE.test(rlBody);
        const err = isQuota
          ? new MuseQuotaExhaustedError('该 Muse 账号官网额度已用尽。')
          : new MuseRateLimitError('Muse 上游请求频率或并发受限，请稍后重试。');
        await updateFields(acc.id, {
          ...(hadRotation1 ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
          note: `/api/session HTTP 429：${err.message}`,
          checked_at: nowSec
        });
        throw err;
      }
      let bodySnippet = '';
      if (res.status === 403) {
        try {
          bodySnippet = await readBoundedText(res, 4096);
        } catch (err) {
          if (isMuseProxyError(err)) {
            if (err.proxyId) proxyCooldownUntil.set(err.proxyId, nowSec + PROXY_COOLDOWN_SEC);
            await updateFields(acc.id, {
              ...(hadRotation1 ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
              note: err.message,
              checked_at: nowSec,
              proxy_check: { ok: false, category: err.code, checkedAt: nowSec, routeSig: sig, sessionGen: curGen }
            });
            throw err;
          }
          throw err;
        }
      } else {
        await res.body?.cancel?.().catch(() => {});
      }
      if (res.status === 403 && AUTH_INVALIDATION_RE.test(bodySnippet)) {
        const msg = '会话需重新验证 (/api/session HTTP 403 checkpointRequired)，请重新导入 Cookie。';
        await updateFields(acc.id, {
          cookie_entries: curEntries,
          expected_cookie_rev: expectedRev,
          ok: false,
          note: msg,
          checked_at: nowSec
        });
        throw new MuseAuthError(msg);
      }
      const hint = res.status === 403
        ? '/api/session HTTP 403：访问受限，未判定 Cookie 失效。'
        : `/api/session HTTP ${res.status}：上游未确认，保留原状态。`;
      await updateFields(acc.id, {
        ...(hadRotation1 ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
        note: hint,
        checked_at: nowSec
      });
      throw httpError(502, hint, 'muse_upstream_error');
    }

    let sj;
    try {
      sj = await res.json();
    } catch (err) {
      if (isMuseProxyError(err)) {
        if (err.proxyId) proxyCooldownUntil.set(err.proxyId, nowSec + PROXY_COOLDOWN_SEC);
        await updateFields(acc.id, {
          ...(hasRotation ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
          note: err.message,
          checked_at: nowSec,
          proxy_check: { ok: false, category: err.code, checkedAt: nowSec, routeSig: sig, sessionGen: curGen }
        });
        throw err;
      }
      const msg = '/api/session HTTP 200 返回非 JSON，未确认会话状态。';
      await updateFields(acc.id, {
        ...(hasRotation ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
        note: msg,
        checked_at: nowSec
      });
      throw httpError(502, msg, 'muse_upstream_error');
    }

    lastHttpRenew.set(acc.id, nowSec);

    if (!sj || typeof sj !== 'object' || sj.status !== 'assigned') {
      const note = `工作区未分配 (status=${sj?.status ?? 'unknown'})${hadRotation1 ? '，已保存轮换 Cookie' : ''}`;
      await updateFields(acc.id, {
        ...(hadRotation1 ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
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
        const wakeRes = await reqFetch('https://muse.ai/api/hatch/vm/wake', {
          method: 'POST',
          headers: { ...buildHeaders('https://muse.ai/api/hatch/vm/wake'), 'Content-Type': 'application/json' },
          body: JSON.stringify({ vm_id: vmId, retry_count: 0, connect_attempt_id: randomUUID() }),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000)
        });
        const rotWake = parseSetCookieHeaders(wakeRes.headers, { nowSec, requestUrl: 'https://muse.ai/api/hatch/vm/wake' });
        if (rotWake.ops.length > 0) hasRotation = true;
        curEntries = applyCookieOps(curEntries, rotWake.ops);
        const syncedWake = deriveLegacyFromEntries(curEntries);
        curCookies = syncedWake.cookies;
        curExp = syncedWake.expiries;
        await wakeRes.body?.cancel?.().catch(() => {});
        if (wakeRes.status === 200) {
          const verifyRes = await reqFetch('https://muse.ai/api/session', {
            method: 'GET',
            headers: buildHeaders('https://muse.ai/api/session'),
            redirect: 'manual',
            signal: AbortSignal.timeout(12_000)
          });
          const rotVerify = parseSetCookieHeaders(verifyRes.headers, { nowSec, requestUrl: 'https://muse.ai/api/session' });
          if (rotVerify.ops.length > 0) hasRotation = true;
          curEntries = applyCookieOps(curEntries, rotVerify.ops);
          const syncedVerify = deriveLegacyFromEntries(curEntries);
          curCookies = syncedVerify.cookies;
          curExp = syncedVerify.expiries;
          if (verifyRes.status === 200) {
            const vj = await verifyRes.json().catch(err => {
              if (isMuseProxyError(err)) throw err;
              return null;
            });
            if (vj?.status === 'assigned') {
              vmState = vj.vm_state || vmState;
              wakeOk = vmState === 'RUNNING';
            }
          } else {
            await verifyRes.body?.cancel?.().catch(() => {});
          }
        }
      } catch (wakeErr) {
        if (isMuseProxyError(wakeErr)) {
          if (wakeErr.proxyId) proxyCooldownUntil.set(wakeErr.proxyId, nowSec + PROXY_COOLDOWN_SEC);
          await updateFields(acc.id, {
            ...(hasRotation ? { cookie_entries: curEntries, expected_cookie_rev: expectedRev } : {}),
            note: wakeErr.message,
            checked_at: nowSec,
            proxy_check: { ok: false, category: wakeErr.code, checkedAt: nowSec, routeSig: sig, sessionGen: curGen }
          });
          throw wakeErr;
        }
        // Keepalive failure during VM wake does not discard valid session cookies.
      }
    }

    gatewayCooldownUntil.delete(acc.id);
    if (frozenRoute.proxyId) proxyCooldownUntil.delete(frozenRoute.proxyId);
    const note = `会话正常 (VM: ${vmState || 'RUNNING'})`;
    await updateFields(acc.id, {
      cookie_entries: curEntries,
      expected_cookie_rev: expectedRev,
      ok: true,
      synced_at: nowSec,
      last_keepalive: nowSec,
      checked_at: nowSec,
      note,
      proxy_check: { ok: true, category: 'ok', checkedAt: nowSec, routeSig: sig, sessionGen: curGen }
    });
    return { ok: true, assigned: true, wakeOk, vmState, note, account: publicAccount(findAccount(acc.id)) };
  }

  async function discoverSubActionIdHttp(cookieSource, { onResponseHeaders, reqFetch = fetchImpl } = {}) {
    const resolveSource = () => (typeof cookieSource === 'function' ? cookieSource() : cookieSource);
    try {
      const homeRes = await reqFetch('https://muse.ai/', {
        method: 'GET',
        headers: buildMuseHeaders(resolveSource(), 'https://muse.ai/', { Accept: 'text/html,*/*' }),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000)
      });
      onResponseHeaders?.(homeRes.headers, 'https://muse.ai/');
      if (homeRes.status !== 200) {
        await homeRes.body?.cancel?.().catch(() => {});
        return null;
      }
      const html = await homeRes.text();
      const paths = [];
      const re = /["'](\/_next\/static\/[^"']+\.js)["']/g;
      let m;
      while ((m = re.exec(html)) !== null) {
        if (!paths.includes(m[1])) {
          paths.push(m[1]);
          if (paths.length >= 256) break;
        }
      }
      paths.reverse();
      for (let i = 0; i < paths.length; i += 6) {
        const batch = paths.slice(i, i + 6);
        const results = await Promise.all(batch.map(async path => {
          const scriptUrl = `https://muse.ai${path}`;
          let jsRes;
          try {
            jsRes = await reqFetch(scriptUrl, {
              method: 'GET',
              headers: {
                'User-Agent': USER_AGENT,
                Accept: '*/*'
              },
              redirect: 'manual',
              signal: AbortSignal.timeout(10_000)
            });
          } catch (err) {
            if (isMuseProxyError(err)) throw err;
            return null;
          }
          if (jsRes) onResponseHeaders?.(jsRes.headers, scriptUrl);
          if (!jsRes || jsRes.status !== 200) {
            await jsRes?.body?.cancel?.().catch(() => {});
            return null;
          }
          const js = await jsRes.text();
          return extractMuseSubActionIdFromScript(js);
        }));
        const foundId = results.find(Boolean);
        if (foundId) return foundId;
      }
    } catch (err) {
      if (isMuseProxyError(err)) throw err;
      // Ignore non-proxy discovery failures; the protocol service also checks the subscription.
    }
    return null;
  }

  async function fetchQuotaHttp(acc, { route = null } = {}) {
    const frozenRoute = route || acc.route || resolveRouteSync(acc);
    if (!frozenRoute.valid) {
      throw new MuseProxyError(frozenRoute.errorCode || 'proxy_missing', frozenRoute.errorMessage, { proxyId: frozenRoute.proxyId });
    }
    const reqFetch = fetchForRoute(frozenRoute);
    const sig = routeSignature(frozenRoute);
    const curGen = Number(acc.session_gen || 0);
    const nowSec = Math.floor(now() / 1000);
    let curCookies = { ...(acc.cookies || {}) };
    let curExp = { ...(acc.cookies_exp || {}) };
    let curEntries = Array.isArray(acc.cookie_entries) && acc.cookie_entries.length
      ? acc.cookie_entries.map(e => ({ ...e }))
      : entriesFromLegacy(curCookies, acc.cookie_meta, curExp);
    const cookieView = () => ({ cookies: curCookies, cookies_exp: curExp, cookie_meta: acc.cookie_meta, cookie_entries: curEntries });
    let rotatedAny = false;
    let deltaEntries = [];
    let deltaRevoked = [];
    const deltaOps = [];

    const applyResponseHeaders = (headers, requestUrl) => {
      const rot = parseSetCookieHeaders(headers, { nowSec, requestUrl });
      if (rot.ops.length) {
        rotatedAny = true;
        deltaOps.push(...rot.ops);
        deltaEntries = applyCookieOps(deltaEntries, rot.ops);
        deltaRevoked.push(...rot.revoked);
        curEntries = applyCookieOps(curEntries, rot.ops);
        const synced = deriveLegacyFromEntries(curEntries);
        curCookies = synced.cookies;
        curExp = synced.expiries;
      }
      return rot;
    };

    const callAction = async actionId => {
      const res = await reqFetch('https://muse.ai/', {
        method: 'POST',
        headers: buildMuseHeaders(cookieView(), 'https://muse.ai/', {
          Accept: 'text/x-component',
          'Content-Type': 'text/plain;charset=UTF-8',
          'next-action': actionId
        }),
        body: '[{"includeAgreement":true}]',
        redirect: 'manual',
        signal: AbortSignal.timeout(12_000)
      });
      applyResponseHeaders(res.headers, 'https://muse.ai/');
      if (res.status === 401 || (res.status >= 300 && res.status < 400 && /login|signin|auth/i.test(res.headers.get('location') || ''))) {
        await res.body?.cancel?.().catch(() => {});
        throw new MuseAuthError('会话认证失败 (HTTP 401)，请重新导入 Cookie。');
      }
      const bodyText = await readBoundedText(res, 262_144);
      if (res.status === 403 && AUTH_INVALIDATION_RE.test(bodySnippetOrText(bodyText))) {
        throw new MuseAuthError('会话需重新验证 (HTTP 403 checkpointRequired)，请重新导入 Cookie。');
      }
      if (res.status !== 200) return null;
      return parseMuseSubscriptionRsc(bodyText, nowSec);
    };

    function bodySnippetOrText(text) {
      return typeof text === 'string' ? text.slice(0, 4096) : '';
    }

    try {
      let quota = await callAction(cachedSubActionId);
      if (!quota) {
        const discovered = await discoverSubActionIdHttp(cookieView, {
          onResponseHeaders: (headers, url) => applyResponseHeaders(headers, url),
          reqFetch
        });
        if (discovered && discovered !== cachedSubActionId) {
          cachedSubActionId = discovered;
          quota = await callAction(cachedSubActionId);
        } else if (discovered) {
          quota = await callAction(discovered);
        }
      }
      const rotationFields = {
        rotatedCookies: rotatedAny ? curCookies : null,
        rotatedExpiries: rotatedAny ? curExp : null,
        rotatedEntries: rotatedAny && deltaEntries.length ? deltaEntries : null,
        revokedEntries: rotatedAny && deltaRevoked.length ? deltaRevoked : null,
        rotatedOps: rotatedAny && deltaOps.length ? deltaOps : null
      };
      if (quota) {
        if (frozenRoute.proxyId) proxyCooldownUntil.delete(frozenRoute.proxyId);
        return {
          ok: true,
          quota,
          ...rotationFields
        };
      }
      return {
        ok: false,
        fallback: true,
        ...rotationFields
      };
    } catch (err) {
      if (err instanceof MuseAuthError) {
        await updateFields(acc.id, {
          ...(rotatedAny ? { cookie_entries: curEntries, expected_cookie_rev: acc.cookie_rev ?? 0 } : {}),
          ok: false,
          note: err.message,
          checked_at: nowSec
        });
        throw err;
      }
      if (isMuseProxyError(err)) {
        if (err.proxyId) proxyCooldownUntil.set(err.proxyId, nowSec + PROXY_COOLDOWN_SEC);
        await updateFields(acc.id, {
          ...(rotatedAny ? { cookie_entries: curEntries, expected_cookie_rev: acc.cookie_rev ?? 0 } : {}),
          note: err.message,
          checked_at: nowSec,
          proxy_check: { ok: false, category: err.code, checkedAt: nowSec, routeSig: sig, sessionGen: curGen }
        });
        throw err;
      }
      return {
        ok: false,
        fallback: true,
        error: err?.message || String(err),
        rotatedCookies: rotatedAny ? curCookies : null,
        rotatedExpiries: rotatedAny ? curExp : null,
        rotatedEntries: rotatedAny && deltaEntries.length ? deltaEntries : null,
        revokedEntries: rotatedAny && deltaRevoked.length ? deltaRevoked : null,
        rotatedOps: rotatedAny && deltaOps.length ? deltaOps : null
      };
    }
  }

  async function updateFieldsLocked(aid, rawPatch) {
    const idx = state.accounts.findIndex(item => item.id === aid);
    if (idx < 0) return null;
    const prev = state.accounts[idx];
    const patch = { ...rawPatch };
    const expectedCookieRev = patch.expected_cookie_rev;
    delete patch.expected_cookie_rev;
    if (expectedCookieRev !== undefined && Number(prev.cookie_rev || 0) !== Number(expectedCookieRev)) {
      delete patch.cookie_entries;
      delete patch.cookies;
      delete patch.cookies_exp;
      delete patch.cookie_meta;
    }
    const nextAcc = { ...prev, ...patch };
    if (patch.cookie_entries) {
      const ceEntries = normalizeCookieEntries(patch.cookie_entries);
      const derived = deriveLegacyFromEntries(ceEntries);
      nextAcc.cookie_entries = ceEntries;
      nextAcc.cookies = derived.cookies;
      nextAcc.cookies_exp = derived.expiries;
      nextAcc.cookie_meta = derived.meta;
      const nowSec = Math.floor(now() / 1000);
      const realExp = isPositiveInt(derived.expiries.hatch_vml) || isPositiveInt(summarizeCookieExpiry(derived.expiries, derived.meta, nowSec));
      if (realExp) nextAcc.expiry_anchor = null;
      else if (!nextAcc.expiry_anchor) nextAcc.expiry_anchor = nowSec;
      nextAcc.expires_at = accountExpiry(derived.expiries, nextAcc.expiry_anchor || nextAcc.created_at, derived.meta, nowSec);
    } else if (patch.cookies || patch.cookies_exp || patch.cookie_meta) {
      const ce = normalizeExpiries(patch.cookies_exp || prev.cookies_exp);
      const cm = normalizeCookieMeta(patch.cookie_meta || prev.cookie_meta);
      const prevEntries = Array.isArray(prev.cookie_entries) && prev.cookie_entries.length
        ? prev.cookie_entries
        : entriesFromLegacy(prev.cookies, cm, ce);
      const deltaEntries = Object.entries(patch.cookies || {}).filter(([, v]) => v).map(([name, value]) => {
        const existingRoot = prevEntries.find(e => e.name === name && (e.path || '/') === '/' && (!e.domain || bareCookieDomain(e.domain) === 'muse.ai'));
        return {
          name,
          value,
          domain: existingRoot?.domain || 'muse.ai',
          path: '/',
          secure: existingRoot ? existingRoot.secure !== false : true,
          httpOnly: Boolean(existingRoot?.httpOnly),
          hostOnly: existingRoot ? Boolean(existingRoot.hostOnly) : true,
          ...(existingRoot?.sameSite ? { sameSite: existingRoot.sameSite } : {}),
          ...(ce[name] ? { expires: ce[name] } : (existingRoot?.expires ? { expires: existingRoot.expires } : {}))
        };
      });
      nextAcc.cookie_entries = mergeRotatedEntries(prevEntries, deltaEntries);
      const derived = deriveLegacyFromEntries(nextAcc.cookie_entries);
      nextAcc.cookies = derived.cookies;
      nextAcc.cookies_exp = { ...ce, ...derived.expiries };
      nextAcc.cookie_meta = derived.meta;
      const nowSec = Math.floor(now() / 1000);
      const realExp = isPositiveInt(nextAcc.cookies_exp.hatch_vml) || isPositiveInt(summarizeCookieExpiry(nextAcc.cookies_exp, nextAcc.cookie_meta, nowSec));
      if (realExp) nextAcc.expiry_anchor = null;
      else if (!nextAcc.expiry_anchor) nextAcc.expiry_anchor = nowSec;
      nextAcc.expires_at = accountExpiry(nextAcc.cookies_exp, nextAcc.expiry_anchor || nextAcc.created_at, nextAcc.cookie_meta, nowSec);
    }
    const nextAccounts = state.accounts.slice();
    nextAccounts[idx] = nextAcc;
    await saveState({ version: 1, accounts: nextAccounts });
    return nextAcc;
  }

  function updateFields(aid, patch) {
    return serial(() => updateFieldsLocked(aid, patch));
  }

  async function claimAccount(account, route = null) {
    const frozenRoute = route || resolveRouteSync(account);
    busy.add(account.id);
    try {
      await updateFields(account.id, { last_used: now() / 1000, use_count: (account.use_count || 0) + 1 });
      const snap = getRawSnapshot(account.id);
      snap.route = frozenRoute;
      return snap;
    } catch (error) {
      busy.delete(account.id);
      throw error;
    }
  }

  function getRawSnapshot(aid) {
    const acc = findAccount(aid);
    return structuredClone(acc);
  }

  function buildCookieRotationPatch(acc, { rotatedCookies = null, rotatedExpiries = null, rotatedEntries = null, revokedEntries = null, rotatedOps = null, rotatedCookiesSnapshotKind = null, expectedCookieRev = undefined } = {}) {
    const patch = {};
    if (rotatedCookiesSnapshotKind === 'failed') return patch;
    if (expectedCookieRev !== undefined && Number(acc.cookie_rev || 0) !== Number(expectedCookieRev)) {
      return patch;
    }
    const baseEntries = Array.isArray(acc.cookie_entries) && acc.cookie_entries.length
      ? acc.cookie_entries
      : entriesFromLegacy(acc.cookies, acc.cookie_meta, acc.cookies_exp);
    if (Array.isArray(rotatedOps) && rotatedOps.length) {
      patch.cookie_entries = applyCookieOps(baseEntries, rotatedOps);
    } else if (rotatedCookiesSnapshotKind === 'complete' && Array.isArray(rotatedEntries)) {
      patch.cookie_entries = normalizeCookieEntries(rotatedEntries);
    } else if ((Array.isArray(rotatedEntries) && rotatedEntries.length) || (Array.isArray(revokedEntries) && revokedEntries.length)) {
      patch.cookie_entries = mergeRotatedEntries(baseEntries, rotatedEntries || [], revokedEntries || []);
    } else {
      if (rotatedCookies && Object.keys(rotatedCookies).length) {
        patch.cookies = { ...acc.cookies, ...normalizeCookies(rotatedCookies) };
      }
      if (rotatedExpiries && Object.keys(rotatedExpiries).length) {
        patch.cookies_exp = { ...acc.cookies_exp, ...normalizeExpiries(rotatedExpiries) };
      }
    }
    return patch;
  }

  function applyRecordResult(aid, { ok, note, rotatedCookies, rotatedExpiries, rotatedEntries, revokedEntries, rotatedOps, rotatedCookiesSnapshotKind, expectedCookieRev, synced, clearQuotaExhausted, clearProtocolCvmBlocked, detectedName, normalizedQuota, proxyCheck }) {
    return serial(async () => {
      const acc = state.accounts.find(a => a.id === aid);
      if (!acc) return null;
      const nowSec = Math.floor(now() / 1000);
      const patch = { checked_at: nowSec };
      if (normalizedQuota) {
        const nextQuota = { ...normalizedQuota };
        if (!nextQuota.checkedAt) nextQuota.checkedAt = nowSec;
        patch.quota = nextQuota;
        const hasFutureReset = isPositiveInt(nextQuota.weeklyResetAt) &&
          nextQuota.weeklyResetAt > nowSec &&
          nextQuota.weeklyResetAt <= nowSec + 14 * 86400;
        patch.quota_exhausted_at = (nextQuota.exhausted && !hasFutureReset) ? nowSec : null;
      }
      if (ok !== undefined) {
        patch.ok = ok;
        if (ok === true) gatewayCooldownUntil.delete(aid);
      }
      if (clearProtocolCvmBlocked) {
        patch.protocol_cvm_blocked = false;
        patch.protocol_cvm_note = '';
      }
      if (note !== undefined) patch.note = String(note).slice(0, 300);
      if (synced) patch.synced_at = nowSec;
      if (typeof detectedName === 'string' && detectedName.trim()) {
        patch.detected_name = detectedName.trim().slice(0, 60);
      }
      if (proxyCheck) {
        const cleanCheck = normalizeProxyCheck({ checkedAt: nowSec, ...proxyCheck });
        if (cleanCheck) patch.proxy_check = cleanCheck;
      }
      if (clearQuotaExhausted) {
        patch.quota_exhausted_at = null;
        if (acc.quota?.exhausted) {
          patch.quota = { ...acc.quota, exhausted: false };
        }
      }
      Object.assign(patch, buildCookieRotationPatch(acc, {
        rotatedCookies, rotatedExpiries, rotatedEntries, revokedEntries, rotatedOps, rotatedCookiesSnapshotKind, expectedCookieRev
      }));
      return updateFieldsLocked(aid, patch);
    });
  }

  return {
    ready,
    async list() {
      await ready;
      await refreshProxyStore();
      return {
        accounts: state.accounts.map(publicAccount),
        stats: statsSnapshot()
      };
    },
    async getPublic(aid) {
      await ready;
      await refreshProxyStore();
      return publicAccount(findAccount(aid));
    },
    async getInternal(aid) {
      await ready;
      return getRawSnapshot(aid);
    },
    async importAccounts(input) {
      await ready;
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw httpError(400, '导入参数格式不正确。');
      }
      const mode = input.mode || (input.batchText ? 'batch' : Array.isArray(input.accounts) ? 'muse2api_json' : 'single');
      const candidates = [];
      let skipped = 0;
      const nowSec = Math.floor(now() / 1000);

      if (mode === 'single') {
        let cookies = {};
        let expiries = normalizeExpiries(input.expires);
        let meta = {};
        let entries = [];
        let emailHint = null;
        if (input.cookies && typeof input.cookies === 'object') {
          cookies = normalizeCookies(input.cookies);
          entries = entriesFromLegacy(cookies, null, expiries);
          emailHint = extractEmailHintFromCookies(cookies);
        } else {
          const parsed = parseCookieInput(input.cookieText, { nowSec });
          cookies = parsed.cookies;
          expiries = { ...parsed.expiries, ...expiries };
          meta = parsed.meta;
          entries = parsed.entries;
          emailHint = parsed.emailHint;
        }
        if (!cookies.hatch_sess) throw httpError(400, '缺少必要的登录会话 Cookie（hatch_sess）。');
        const manualLabel = typeof input.label === 'string' ? input.label.trim().slice(0, 60) : '';
        candidates.push({
          label: manualLabel,
          detected_name: emailHint ? emailHint.slice(0, 60) : null,
          cookies,
          cookies_exp: expiries,
          cookie_meta: meta,
          cookie_entries: entries,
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
          candidates.push({
            label: item.label,
            detected_name: null,
            cookies: item.cookies,
            cookies_exp: {},
            cookie_meta: {},
            cookie_entries: entriesFromLegacy(item.cookies, null, null),
            enabled: true
          });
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
          const exp = normalizeExpiries(item.cookies_exp);
          const meta = normalizeCookieMeta(item.cookie_meta);
          const checkedAt = normalizePastEpochSec(item.checked_at, nowSec);
          const quota = normalizeQuota(item.quota, nowSec);
          if (quota?.exhausted && item.quota.checkedAtEstimated === true) quota.checkedAtEstimated = true;
          // Freeze the fallback on import only. An invalid supplied time cannot prove recovery.
          if (quota && item.quota.checkedAt == null && item.quota.checked_at == null) quota.checkedAt = checkedAt;
          candidates.push({
            preferredId: item.id,
            label: typeof item.label === 'string' ? item.label.trim().slice(0, 60) : '',
            detected_name: typeof item.detected_name === 'string' ? item.detected_name.trim().slice(0, 60) : null,
            cookies,
            cookies_exp: exp,
            cookie_meta: meta,
            cookie_entries: Array.isArray(item.cookie_entries) && item.cookie_entries.length
              ? normalizeCookieEntries(item.cookie_entries)
              : entriesFromLegacy(cookies, meta, exp),
            enabled: item.enabled !== false,
            expiry_anchor: normalizePastEpochSec(item.expiry_anchor, nowSec),
            created_at: normalizePastEpochSec(item.created_at, nowSec),
            checked_at: checkedAt,
            quota,
            quota_exhausted_at: normalizePastEpochSec(item.quota_exhausted_at, nowSec)
          });
        }
      } else {
        throw httpError(400, '不支持的导入模式。');
      }

      if (!candidates.length) throw httpError(400, '没有包含 hatch_sess 的有效账号可导入。');

      const batchDigests = Array.from(new Set(candidates.map(item => sessDigest(item.cookies))));
      for (const digest of batchDigests) {
        if (inFlightImportDigests.has(digest)) {
          throw httpError(409, '该账号正在执行对话或检测，请稍后再试。', 'account_busy');
        }
        const busyHit = state.accounts.find(acc => sessDigest(acc.cookies) === digest && busy.has(acc.id));
        if (busyHit) {
          throw httpError(409, '该账号正在执行对话或检测，请稍后再试。', 'account_busy');
        }
      }

      const claimedDigests = [];
      const claimedIds = new Set();
      let counts;
      try {
        for (const digest of batchDigests) {
          inFlightImportDigests.add(digest);
          claimedDigests.push(digest);
          for (const acc of state.accounts) {
            if (sessDigest(acc.cookies) === digest && !busy.has(acc.id)) {
              busy.add(acc.id);
              claimedIds.add(acc.id);
            }
          }
        }

        counts = await serial(async () => {
          const serialNowSec = Math.floor(now() / 1000);
          const nextAccounts = state.accounts.map(a => ({ ...a }));
          for (const digest of batchDigests) {
            for (const acc of nextAccounts) {
              if (sessDigest(acc.cookies) !== digest) continue;
              if (busy.has(acc.id) && !claimedIds.has(acc.id)) {
                throw httpError(409, '该账号正在执行对话或检测，请稍后再试。', 'account_busy');
              }
              if (!busy.has(acc.id)) {
                busy.add(acc.id);
                claimedIds.add(acc.id);
              }
            }
          }
          let added = 0;
          let updated = 0;

          for (const item of candidates) {
            const digest = sessDigest(item.cookies);
            const existingIdx = nextAccounts.findIndex(acc => sessDigest(acc.cookies) === digest);
            if (existingIdx >= 0) {
              const prev = nextAccounts[existingIdx];
              const merged = mergeAccountData(prev, {
                label: item.label || undefined,
                detectedName: item.detected_name || undefined,
                cookies: item.cookies,
                cookiesExp: item.cookies_exp,
                cookieMeta: item.cookie_meta,
                cookieEntries: item.cookie_entries,
                enabled: item.enabled,
                incomingQuota: item.quota ?? null,
                incomingCheckedAt: item.checked_at ?? null,
                incomingQuotaExhaustedAt: item.quota_exhausted_at ?? null,
                resetAnchor: true
              });
              if (editableAccountChanged(prev, merged)) {
                merged.revision = Number(prev.revision || 0) + 1;
              }
              nextAccounts[existingIdx] = merged;
              updated++;
            } else {
              let id = normalizeId(item.preferredId);
              while (nextAccounts.some(acc => acc.id === id)) id = normalizeId(null);
              const ce = item.cookies_exp || {};
              const cm = item.cookie_meta || {};
              const entries = Array.isArray(item.cookie_entries) && item.cookie_entries.length
                ? item.cookie_entries
                : entriesFromLegacy(item.cookies, cm, ce);
              const created = item.created_at || serialNowSec;
              const realExp = isPositiveInt(ce.hatch_vml) || isPositiveInt(summarizeCookieExpiry(ce, cm, serialNowSec));
              const anchor = realExp ? null : (item.expiry_anchor || created);
              const initial = mergeSameSessionQuota({}, {
                incomingQuota: item.quota,
                incomingCheckedAt: item.checked_at,
                incomingQuotaExhaustedAt: item.quota_exhausted_at
              }, serialNowSec);
              nextAccounts.push({
                id,
                cookie_rev: 0,
                revision: 0,
                session_gen: 0,
                proxy_mode: 'inherit',
                proxy_id: null,
                proxy_version: null,
                proxy_check: null,
                video_status: null,
                protocol_cvm_blocked: false,
                protocol_cvm_note: '',
                label: item.label || id,
                detected_name: item.detected_name || null,
                cookies: item.cookies,
                cookies_exp: ce,
                cookie_meta: cm,
                cookie_entries: entries,
                expiry_anchor: anchor,
                expires_at: accountExpiry(ce, anchor || created, cm, serialNowSec),
                enabled: item.enabled !== false,
                created_at: created,
                last_used: null,
                last_keepalive: null,
                use_count: 0,
                ok: null,
                note: (initial.quota?.exhausted || initial.quota_exhausted_at) ? '官网额度已用尽' : '',
                synced_at: null,
                checked_at: initial.checked_at,
                quota: initial.quota,
                quota_estimates: initial.quota_estimates,
                quota_exhausted_at: initial.quota_exhausted_at
              });
              added++;
            }
          }

          await saveState({ version: 1, accounts: nextAccounts });
          return { added, updated, skipped };
        });
      } finally {
        for (const id of claimedIds) busy.delete(id);
        for (const d of claimedDigests) inFlightImportDigests.delete(d);
      }
      return { ...counts, accounts: state.accounts.map(publicAccount), stats: statsSnapshot() };
    },
    async updateAccount(aid, input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw httpError(400, '账号更新参数不正确。');
      }
      for (const key of Object.keys(input)) {
        if (FORBIDDEN_RAW_PROXY_KEYS.has(key)) {
          throw httpError(400, `不允许提交原始代理配置字段：${key}。`);
        }
      }
      const hasProxyEdit = input.proxyMode !== undefined || input.proxyId !== undefined;
      if (hasProxyEdit && input.expectedRevision === undefined) {
        throw httpError(400, '缺少账号编辑版本（expectedRevision）。');
      }
      if (input.expectedRevision !== undefined && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)) {
        throw httpError(400, '账号编辑版本格式不正确。');
      }
      return this.withAccountLease(aid, () => serial(async () => {
        await refreshProxyStore();
        const idx = state.accounts.findIndex(item => item.id === aid);
        if (idx < 0) throw httpError(404, 'Muse 账号不存在。');
        const prev = state.accounts[idx];
        if (input.expectedRevision !== undefined && input.expectedRevision !== Number(prev.revision || 0)) {
          const err = httpError(409, '账号配置已被其他操作修改，请刷新后重试。', 'revision_conflict');
          err.account = publicAccount(prev);
          throw err;
        }
        const nowSec = Math.floor(now() / 1000);
        let cookiesPatch;
        let expPatch = input.expires;
        let metaPatch;
        let entriesPatch;
        let detectedPatch;
        let resetAnchor = false;
        if (input.cookieText !== undefined) {
          const parsed = parseCookieInput(input.cookieText, { nowSec });
          cookiesPatch = parsed.cookies;
          if (!cookiesPatch.hatch_sess) throw httpError(400, '新 Cookie 缺少必要的 hatch_sess。');
          if (Object.keys(parsed.expiries).length) {
            expPatch = { ...parsed.expiries, ...normalizeExpiries(input.expires) };
          }
          if (Object.keys(parsed.meta).length) {
            metaPatch = parsed.meta;
          }
          if (parsed.entries.length) {
            entriesPatch = parsed.entries;
          }
          if (parsed.emailHint) {
            detectedPatch = parsed.emailHint;
          }
          resetAnchor = true;
        }
        if (input.label !== undefined && (typeof input.label !== 'string' || !input.label.trim() || input.label.trim().length > 60)) {
          throw httpError(400, '账号标签需为 1-60 个字符。');
        }
        if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
          throw httpError(400, '账号启用状态不正确。');
        }

        let nextProxyMode = prev.proxy_mode || 'inherit';
        let nextProxyId = prev.proxy_id || null;
        let nextProxyVersion = prev.proxy_version || null;
        if (hasProxyEdit) {
          nextProxyMode = input.proxyMode !== undefined ? input.proxyMode : nextProxyMode;
          if (!VALID_PROXY_MODES.has(nextProxyMode)) {
            throw httpError(400, '代理模式必须是 inherit、direct 或 proxy。');
          }
          if (nextProxyMode === 'proxy') {
            if (!proxyStore) throw httpError(400, '当前环境未启用代理线路目录。');
            const rawId = typeof input.proxyId === 'string' ? input.proxyId.trim().toLowerCase() : '';
            const entry = rawId ? proxyStore.getCatalogue().byId.get(rawId) : null;
            if (!entry) throw httpError(400, '指定的代理线路不存在。');
            if (!entry.enabled) throw httpError(400, '指定的代理线路已停用，无法绑定。');
            nextProxyId = entry.id;
            nextProxyVersion = entry.version;
          } else {
            nextProxyId = null;
            nextProxyVersion = null;
          }
        }
        const routeChanged = nextProxyMode !== (prev.proxy_mode || 'inherit') ||
          nextProxyId !== (prev.proxy_id || null) ||
          nextProxyVersion !== (prev.proxy_version || null);

        const updatedAcc = mergeAccountData(prev, {
          label: input.label,
          detectedName: detectedPatch,
          cookies: cookiesPatch,
          cookiesExp: expPatch,
          cookieMeta: metaPatch,
          cookieEntries: entriesPatch,
          enabled: input.enabled,
          resetAnchor
        });
        updatedAcc.revision = Number(prev.revision || 0) + 1;
        updatedAcc.proxy_mode = nextProxyMode;
        updatedAcc.proxy_id = nextProxyId;
        updatedAcc.proxy_version = nextProxyVersion;
        if (routeChanged) {
          updatedAcc.proxy_check = null;
          updatedAcc.video_status = null;
          gatewayCooldownUntil.delete(aid);
        }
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
        gatewayCooldownUntil.delete(aid);
        const nextAccounts = state.accounts.filter(item => item.id !== aid);
        await saveState({ version: 1, accounts: nextAccounts });
        return { deleted: aid };
      }));
    },
    async withAccountLease(aid, fn) {
      await ready;
      await refreshProxyStore();
      findAccount(aid);
      if (busy.has(aid)) throw httpError(409, '该账号正在执行对话或检测，请稍后再试。', 'account_busy');
      busy.add(aid);
      try {
        const snap = getRawSnapshot(aid);
        snap.route = resolveRouteSync(snap);
        return await fn(snap);
      } finally {
        busy.delete(aid);
      }
    },
    async acquire({ accountId = null, excludeIds = [], excludeProxyIds = [] } = {}) {
      await ready;
      await refreshProxyStore();
      const excluded = new Set(excludeIds);
      const excludedProxies = new Set((excludeProxyIds || []).filter(Boolean));
      if (accountId) {
        if (!ACCOUNT_ID_RE.test(accountId)) throw new MuseAccountUnavailableError();
        const acc = state.accounts.find(item => item.id === accountId);
        if (!acc || acc.enabled === false || !acc.cookies?.hatch_sess || acc.ok === false) {
          throw new MuseAccountUnavailableError();
        }
        if (acc.protocol_cvm_blocked) {
          throw new MuseAccountUnavailableError(
            acc.protocol_cvm_note || '该对话绑定的 Muse 账号需要 CVM 验证，纯协议模式不可用，请新开对话继续。'
          );
        }
        const nowSec = Math.floor(now() / 1000);
        if (isAccountQuotaExhausted(acc, nowSec)) {
          throw new MuseAccountUnavailableError('该对话绑定的 Muse 账号官网额度已用尽，请新开对话以自动切换到其他可用账号。');
        }
        const route = resolveRouteSync(acc);
        if (!route.valid) {
          throw new MuseProxyError(route.errorCode || 'proxy_missing', route.errorMessage, { proxyId: route.proxyId });
        }
        if (busy.has(accountId)) {
          throw httpError(409, '该对话绑定的 Muse 账号正在处理其他任务，请稍后重试。', 'account_busy');
        }
        return claimAccount(acc, route);
      }

      const live = state.accounts.filter(acc => acc.enabled !== false && acc.cookies?.hatch_sess);
      if (!live.length) {
        throw httpError(503, '暂无可用 Muse 账号，请先在管理后台导入 Cookie。', 'no_available_account');
      }
      const compatible = live.filter(acc => !acc.protocol_cvm_blocked);
      if (!compatible.length) {
        throw httpError(503, '当前已启用的 Muse 账号均要求 CVM 验证，纯协议模式暂无兼容账号。', 'no_available_account');
      }
      const nowSec = Math.floor(now() / 1000);
      const liveWithRoute = compatible.map(acc => ({ acc, route: resolveRouteSync(acc) }));
      const routable = liveWithRoute.filter(item => item.route.valid);
      if (!routable.length) {
        throw httpError(503, '当前 Muse 服务线路暂不可用，请稍后重试。', 'proxy_unavailable');
      }
      const free = routable.filter(item =>
        !busy.has(item.acc.id) &&
        !excluded.has(item.acc.id) &&
        !(item.route.mode === 'proxy' && excludedProxies.has(item.route.proxyId))
      );
      if (!free.length) {
        throw httpError(503, '当前所有 Muse 账号均处于繁忙或已尝试状态，请稍后重试。', 'no_available_account');
      }
      const allHealthy = routable.filter(item => item.acc.ok !== false);
      const allHealthyWithQuota = allHealthy.filter(item => !isAccountQuotaExhausted(item.acc, nowSec));
      const healthy = free.filter(item => item.acc.ok !== false);
      const withQuota = healthy.filter(item => !isAccountQuotaExhausted(item.acc, nowSec));
      let candidates;
      if (withQuota.length) {
        candidates = withQuota.slice();
      } else if (allHealthyWithQuota.length) {
        throw httpError(
          503,
          '当前有额度的健康 Muse 账号均处于忙碌或已尝试状态，请稍后重试。',
          'no_available_account'
        );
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
        const freeWithQuota = free.filter(item => !isAccountQuotaExhausted(item.acc, nowSec));
        if (!freeWithQuota.length) {
          throw httpError(
            503,
            '当前所有可用 Muse 账号的官网额度均已耗尽，请补充账号、等待重置或在账号池重新检测额度。',
            'muse_quota_exhausted'
          );
        }
        candidates = freeWithQuota.slice();
      }
      // Multi-account pools deprioritize recently gateway-cooled accounts and cooled proxy routes.
      candidates.sort((x, y) => {
        const a = x.acc;
        const b = y.acc;
        const gwA = Number(gatewayCooldownUntil.get(a.id) || 0) > nowSec ? 1 : 0;
        const gwB = Number(gatewayCooldownUntil.get(b.id) || 0) > nowSec ? 1 : 0;
        const pxA = x.route.mode === 'proxy' && Number(proxyCooldownUntil.get(x.route.proxyId) || 0) > nowSec ? 1 : 0;
        const pxB = y.route.mode === 'proxy' && Number(proxyCooldownUntil.get(y.route.proxyId) || 0) > nowSec ? 1 : 0;
        const coolA = (gwA || pxA) ? 1 : 0;
        const coolB = (gwB || pxB) ? 1 : 0;
        if (coolA !== coolB) return coolA - coolB;
        const qa = evaluateAccountQuota(a);
        const qb = evaluateAccountQuota(b);
        if (qa.tier !== qb.tier) return qa.tier - qb.tier;
        const luDiff = (a.last_used || 0) - (b.last_used || 0);
        if (luDiff !== 0) return luDiff;
        const ucDiff = (a.use_count || 0) - (b.use_count || 0);
        if (ucDiff !== 0) return ucDiff;
        if (qa.tier === 4 && qb.tier === 4) return qa.effectiveUsedPct - qb.effectiveUsedPct;
        return 0;
      });
      return claimAccount(candidates[0].acc, candidates[0].route);
    },
    release(aid) {
      if (aid) busy.delete(aid);
    },
    markGatewayCooldown(aid, sec = GATEWAY_COOLDOWN_SEC) {
      if (!aid || !Number.isFinite(sec) || sec <= 0) return;
      gatewayCooldownUntil.set(aid, Math.floor(now() / 1000) + Math.trunc(sec));
    },
    markProxyCooldown(proxyId, sec = PROXY_COOLDOWN_SEC) {
      if (!proxyId || !Number.isFinite(sec) || sec <= 0) return;
      proxyCooldownUntil.set(proxyId, Math.floor(now() / 1000) + Math.trunc(sec));
    },
    clearProxyCooldown(proxyId) {
      if (proxyId) proxyCooldownUntil.delete(proxyId);
    },
    async renewSession(aid, opts = {}) {
      await ready;
      if (!opts.route) await refreshProxyStore();
      return renewSessionHttp(getRawSnapshot(aid), opts);
    },
    async fetchQuotaHttp(aid, opts = {}) {
      await ready;
      if (!opts.route) await refreshProxyStore();
      return fetchQuotaHttp(getRawSnapshot(aid), opts);
    },
    async keepaliveOne(aid, { wakeVm = false } = {}) {
      return this.withAccountLease(aid, acc => renewSessionHttp(acc, { wakeVm, force: true, route: acc.route }));
    },
    async keepaliveAll({ wakeVm = false } = {}) {
      await ready;
      await refreshProxyStore();
      const targets = state.accounts.filter(acc => acc.enabled !== false).map(acc => acc.id);
      const results = [];
      for (const id of targets) {
        if (busy.has(id)) {
          const acc = state.accounts.find(a => a.id === id);
          results.push({ id, label: acc?.label || id, ok: null, skipped: 'busy', note: '账号正在执行任务，已跳过' });
          continue;
        }
        const rawAcc = state.accounts.find(a => a.id === id);
        const route = rawAcc ? resolveRouteSync(rawAcc) : null;
        if (route && !route.valid) {
          results.push({ id, label: rawAcc?.label || id, ok: null, skipped: 'proxy_unavailable', note: route.errorMessage });
          continue;
        }
        try {
          const res = await this.withAccountLease(id, acc => renewSessionHttp(acc, { wakeVm, force: true, route: acc.route }));
          results.push({ id, label: res.account?.label || id, ok: res.ok, vmState: res.vmState, note: res.note });
        } catch (err) {
          const acc = state.accounts.find(a => a.id === id);
          results.push({ id, label: acc?.label || id, ok: false, errorCode: err.code || null, note: err.message });
        }
      }
      return { results, stats: statsSnapshot() };
    },
    async recordOutcome(aid, { ok, note = '', rotatedCookies = null, rotatedExpiries = null, rotatedEntries = null, revokedEntries = null, rotatedOps = null, rotatedCookiesSnapshotKind = null, expectedCookieRev = undefined, synced = false, clearQuotaExhausted = false, clearProtocolCvmBlocked = false, detectedName, proxyCheck } = {}) {
      return applyRecordResult(aid, {
        ok, note, rotatedCookies, rotatedExpiries, rotatedEntries, revokedEntries, rotatedOps, rotatedCookiesSnapshotKind, expectedCookieRev, synced, clearQuotaExhausted, clearProtocolCvmBlocked, detectedName, normalizedQuota: null, proxyCheck
      });
    },
    async markProtocolCvmBlocked(aid, { note = '该 Muse 账号要求 CVM 验证，纯协议模式不兼容。', rotatedOps = null, expectedCookieRev = undefined } = {}) {
      return serial(async () => {
        const acc = state.accounts.find(a => a.id === aid);
        if (!acc) return null;
        const nowSec = Math.floor(now() / 1000);
        const cleanNote = String(note || '该 Muse 账号要求 CVM 验证，纯协议模式不兼容。').slice(0, 200);
        const patch = {
          protocol_cvm_blocked: true,
          protocol_cvm_note: cleanNote,
          checked_at: nowSec,
          note: cleanNote
        };
        if (Array.isArray(rotatedOps) && rotatedOps.length) {
          Object.assign(patch, buildCookieRotationPatch(acc, { rotatedOps, expectedCookieRev }));
        }
        return updateFieldsLocked(aid, patch);
      });
    },
    async recordVideoOutcome(aid, { state: videoState, note = '', route = null, sessionGen = undefined, turnId = null, fromSync = false } = {}) {
      if (!VALID_VIDEO_STATES.has(videoState)) return null;
      return serial(async () => {
        const acc = state.accounts.find(a => a.id === aid);
        if (!acc) return null;
        const nowSec = Math.floor(now() / 1000);
        const resolvedRoute = route || resolveRouteSync(acc);
        const gen = sessionGen !== undefined ? Number(sessionGen) : Number(acc.session_gen || 0);
        // A delayed attachment may correct its original sample, never a newer turn's result.
        const previous = acc.video_status;
        if (fromSync && (!turnId || gen !== (acc.session_gen || 0) ||
            (previous && (previous.turnId !== turnId || previous.sessionGen !== gen ||
              previous.routeSig !== routeSignature(resolvedRoute))))) return null;
        return updateFieldsLocked(aid, {
          video_status: {
            state: videoState,
            turnId,
            checkedAt: nowSec,
            routeSig: routeSignature(resolvedRoute),
            sessionGen: gen,
            note: String(note || '').slice(0, 200)
          }
        });
      });
    },
    async markQuotaExhausted(aid, { note = '官网额度已用尽' } = {}) {
      return serial(async () => {
        const acc = state.accounts.find(a => a.id === aid);
        if (!acc) return null;
        const nowSec = Math.floor(now() / 1000);
        return updateFieldsLocked(aid, {
          quota_exhausted_at: nowSec,
          checked_at: nowSec,
          note: String(note || '官网额度已用尽').slice(0, 300)
        });
      });
    },
    async recordQuota(aid, quotaInput, { ok, note, rotatedCookies = null, rotatedExpiries = null, rotatedEntries = null, revokedEntries = null, rotatedOps = null, rotatedCookiesSnapshotKind = null, expectedCookieRev = undefined, synced = false, clearProtocolCvmBlocked = false, detectedName, proxyCheck } = {}) {
      const nowSec = Math.floor(now() / 1000);
      return applyRecordResult(aid, {
        ok, note, rotatedCookies, rotatedExpiries, rotatedEntries, revokedEntries, rotatedOps, rotatedCookiesSnapshotKind, expectedCookieRev, synced, clearQuotaExhausted: false, clearProtocolCvmBlocked, detectedName, normalizedQuota: normalizeQuota(quotaInput, nowSec), proxyCheck
      });
    },
    async hasUsableAccount() {
      await ready;
      await refreshProxyStore();
      const nowSec = Math.floor(now() / 1000);
      return state.accounts.some(acc => usable(acc, nowSec));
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
