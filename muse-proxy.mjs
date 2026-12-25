import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import tls from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { HttpError } from './storage.mjs';
import { renameWithRetry } from './write-lock.mjs';

export const PROXY_ERROR_CODES = new Set([
  'proxy_auth_failed',
  'proxy_connect_failed',
  'proxy_missing',
  'proxy_disabled',
  'proxy_settings_invalid',
  'proxy_egress_error',
  'proxy_waf_blocked',
  'proxy_unsupported_scheme'
]);

export const PROXY_PUBLIC_MESSAGE = 'Muse 服务线路暂时不可用，请稍后重试或联系管理员。';

const PROXY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const RESERVED_PROXY_IDS = new Set(['direct', 'inherit']);
const SETTINGS_ALLOWED_KEYS = new Set(['defaultMode', 'defaultProxyId', 'expectedRevision', 'reset']);
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const PROBE_MAX_BODY_BYTES = 16 * 1024;

export class MuseProxyError extends HttpError {
  constructor(code, message, { proxyId = null, status } = {}) {
    const resolvedStatus = status ?? (['proxy_missing', 'proxy_disabled', 'proxy_settings_invalid'].includes(code) ? 503 : 502);
    super(resolvedStatus, message || PROXY_PUBLIC_MESSAGE);
    this.name = 'MuseProxyError';
    this.code = code;
    this.proxyId = proxyId || null;
    this.publicMessage = PROXY_PUBLIC_MESSAGE;
  }
}

export function isMuseProxyError(err) {
  return Boolean(
    err instanceof MuseProxyError ||
    (err && typeof err.code === 'string' && PROXY_ERROR_CODES.has(err.code))
  );
}

function normalizeLoopbackHost(raw) {
  if (typeof raw !== 'string') return null;
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host === '127.0.0.1') return '127.0.0.1';
  if (host === '::1') return '::1';
  return null;
}

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  return false;
}

function isBlockedProbeHost(rawHost) {
  let host = String(rawHost || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const ipVer = net.isIP(host);
  if (ipVer === 4) return isBlockedIpv4(host);
  if (ipVer === 6) {
    if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') {
      return true;
    }
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
    if (mapped) return isBlockedIpv4(mapped[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(v4);
    }
    const first = parseInt(host.split(':')[0] || '0', 16);
    if (Number.isFinite(first)) {
      // fe80::/10 link-local
      if (first >= 0xfe80 && first <= 0xfebf) return true;
      // fc00::/7 ULA
      if (first >= 0xfc00 && first <= 0xfdff) return true;
    }
  }
  return false;
}

export function validateProbeUrl(raw, { allowLoopbackProbe = false } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  if (!allowLoopbackProbe && isBlockedProbeHost(url.hostname)) return null;
  return url.href;
}

export function routeSignature(route) {
  if (!route) return 'direct||';
  return `${route.mode || 'direct'}|${route.proxyId || ''}|${route.proxyVersion || ''}`;
}

export function publicRouteView(route) {
  if (!route) {
    return {
      mode: 'direct',
      bindingMode: 'inherit',
      proxyId: null,
      proxyName: '原网络（直连）',
      proxyVersion: null,
      valid: true,
      errorCode: null,
      errorMessage: null
    };
  }
  return {
    mode: route.mode,
    bindingMode: route.bindingMode,
    proxyId: route.proxyId ?? null,
    proxyName: route.proxyName || '原网络（直连）',
    proxyVersion: route.proxyVersion ?? null,
    valid: Boolean(route.valid),
    errorCode: route.errorCode ?? null,
    errorMessage: route.errorMessage ?? null
  };
}

export function resolveDirectRoute(bindingMode = 'direct') {
  return Object.freeze({
    mode: 'direct',
    bindingMode: bindingMode === 'inherit' ? 'inherit' : 'direct',
    proxyId: null,
    proxyName: '原网络（直连）',
    proxyVersion: null,
    host: null,
    port: null,
    server: null,
    valid: true,
    errorCode: null,
    errorMessage: null
  });
}

export function resolveAccountRoute(binding, catalogue, settings, settingsError = null) {
  const rawMode = binding?.proxy_mode;
  const bindingMode = rawMode === 'direct' || rawMode === 'proxy' || rawMode === 'inherit' ? rawMode : 'inherit';

  if (bindingMode === 'direct') return resolveDirectRoute('direct');

  let targetId = null;
  if (bindingMode === 'inherit') {
    if (settingsError) {
      return Object.freeze({
        mode: 'proxy',
        bindingMode,
        proxyId: null,
        proxyName: '默认线路配置异常',
        proxyVersion: null,
        host: null,
        port: null,
        server: null,
        valid: false,
        errorCode: settingsError.code || 'proxy_settings_invalid',
        errorMessage: settingsError.message || '默认代理配置无法读取或格式异常，已阻止继承账号发起请求。'
      });
    }
    if (!settings || settings.defaultMode !== 'proxy') return resolveDirectRoute('inherit');
    targetId = settings.defaultProxyId || null;
  } else {
    targetId = typeof binding?.proxy_id === 'string' && binding.proxy_id.trim() ? binding.proxy_id.trim() : null;
  }

  const byId = catalogue?.byId;
  const entry = targetId && byId ? byId.get(targetId) : null;
  if (!entry) {
    return Object.freeze({
      mode: 'proxy',
      bindingMode,
      proxyId: targetId,
      proxyName: targetId || '未知线路',
      proxyVersion: null,
      host: null,
      port: null,
      server: null,
      valid: false,
      errorCode: 'proxy_missing',
      errorMessage: `代理线路「${targetId || '未知'}」已缺失`
    });
  }
  if (!entry.enabled) {
    return Object.freeze({
      mode: 'proxy',
      bindingMode,
      proxyId: entry.id,
      proxyName: entry.name,
      proxyVersion: entry.version,
      host: null,
      port: null,
      server: null,
      valid: false,
      errorCode: 'proxy_disabled',
      errorMessage: `代理线路「${entry.name}」已停用`
    });
  }
  const scheme = entry.scheme === 'socks5' ? 'socks5' : 'http';
  const serverHost = entry.host.includes(':') ? `[${entry.host}]` : entry.host;
  return Object.freeze({
    mode: 'proxy',
    bindingMode,
    proxyId: entry.id,
    proxyName: entry.name,
    proxyVersion: entry.version,
    scheme,
    host: entry.host,
    port: entry.port,
    server: `${scheme}://${serverHost}:${entry.port}`,
    ...(entry.username ? { username: entry.username, password: entry.password || '' } : {}),
    valid: true,
    errorCode: null,
    errorMessage: null
  });
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function normalizeProxyEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!PROXY_ID_RE.test(id) || RESERVED_PROXY_IDS.has(id)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
  if (!name) return null;
  const rawScheme = raw.scheme === undefined || raw.scheme === null || raw.scheme === ''
    ? 'http'
    : String(raw.scheme).trim().toLowerCase();
  if (rawScheme !== 'http' && rawScheme !== 'socks5') return null;
  const host = normalizeLoopbackHost(raw.host);
  if (!host) return null;
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let username = null;
  let password = null;
  if (raw.username !== undefined && raw.username !== null && raw.username !== '') {
    if (typeof raw.username !== 'string' || raw.username.length > 128 || CONTROL_CHAR_RE.test(raw.username)) {
      return null;
    }
    username = raw.username;
    if (raw.password !== undefined && raw.password !== null) {
      if (typeof raw.password !== 'string' || raw.password.length > 256 || CONTROL_CHAR_RE.test(raw.password)) {
        return null;
      }
      password = raw.password;
    } else {
      password = '';
    }
  } else if (raw.password !== undefined && raw.password !== null && raw.password !== '') {
    if (typeof raw.password !== 'string' || raw.password.length > 256 || CONTROL_CHAR_RE.test(raw.password)) {
      return null;
    }
  }
  const enabled = raw.enabled === true;
  const versionRaw = raw.version === undefined || raw.version === null ? '1' : String(raw.version).trim();
  const version = versionRaw && versionRaw.length <= 40 ? versionRaw : '1';
  return Object.freeze({
    id,
    name,
    enabled,
    scheme: rawScheme,
    host,
    port,
    version,
    ...(username !== null ? { username, password } : {})
  });
}

export function createMuseProxyStore(storageRoot, {
  cataloguePath,
  probeUrl: probeUrlOverride,
  allowLoopbackProbe = false,
  now = Date.now
} = {}) {
  const museDir = join(storageRoot, 'muse');
  const resolvedCataloguePath = cataloguePath || process.env.LUMA_MUSE_PROXIES_FILE || join(museDir, 'proxies.json');
  const settingsPath = join(museDir, 'proxy-settings.json');
  const settingsMarkerPath = join(museDir, 'proxy-settings.configured');
  const validatedOverrideProbe = probeUrlOverride !== undefined
    ? validateProbeUrl(probeUrlOverride, { allowLoopbackProbe })
    : undefined;

  let settings = {
    version: 1,
    defaultMode: 'direct',
    defaultProxyId: null,
    revision: 0,
    updatedAt: null
  };
  let settingsError = null;
  let settingsEverConfigured = false;
  let markerRevision = 0;
  let catalogueMtimeKey = '';
  let catalogue = {
    proxies: [],
    byId: new Map(),
    probeUrl: validatedOverrideProbe ?? null
  };
  let writeQueue = Promise.resolve();

  function serial(action) {
    const result = writeQueue.then(async () => {
      await ready;
      return action();
    });
    writeQueue = result.then(() => {}, () => {});
    return result;
  }

  async function readConfiguredMarker() {
    try {
      const raw = await readFile(settingsMarkerPath, 'utf8');
      settingsEverConfigured = true;
      try {
        const marker = JSON.parse(raw);
        if (marker?.version === 1 && Number.isSafeInteger(marker.lastRevision) && marker.lastRevision >= 0) {
          markerRevision = Math.max(markerRevision, marker.lastRevision);
          return marker;
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      return {}; // 旧版纯文本标记只能证明配置存在过。
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      settingsEverConfigured = true;
      throw error;
    }
  }

  async function writeAtomic(file, next) {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      await renameWithRetry(temp, file);
    } catch (error) {
      await unlink(temp).catch(cleanupError => {
        if (cleanupError.code !== 'ENOENT') throw cleanupError;
      });
      throw error;
    }
  }

  function routeKey(config) {
    return JSON.stringify([config.defaultMode, config.defaultProxyId]);
  }

  async function writeMarker(revision, route) {
    settingsEverConfigured = true;
    await mkdir(museDir, { recursive: true, mode: 0o700 });
    await writeAtomic(settingsMarkerPath, {
      version: 1, configuredAt: Math.floor(now() / 1000), lastRevision: revision, route
    });
    markerRevision = revision;
  }

  function blockInherited(message) {
    settings = { ...settings, revision: Math.max(settings.revision, markerRevision) };
    settingsError = { code: 'proxy_settings_invalid', message: message + '，已阻止继承账号发起请求，请修复或重置配置。' };
    return settings;
  }

  function nextRevision(unknownHistory = false) {
    const floor = Math.max(settings.revision, markerRevision, unknownHistory ? Date.now() : 0);
    if (!Number.isSafeInteger(floor + 1)) throw new HttpError(503, '默认代理配置版本超出范围。');
    return floor + 1;
  }

  async function saveSettingsFile(next) {
    // 标记先写，主文件失败也不会复用已分配的版本。
    try {
      await writeMarker(next.revision, routeKey(next));
      await writeAtomic(settingsPath, next);
    } catch {
      blockInherited('默认代理配置或版本标记写入失败');
      const error = new HttpError(503, settingsError.message);
      error.code = settingsError.code;
      error.settings = publicSettings();
      throw error;
    }
    settings = next;
    settingsError = null;
  }

  async function loadSettings() {
    let marker;
    try {
      marker = await readConfiguredMarker();
    } catch {
      return blockInherited('默认代理配置版本标记无法读取');
    }
    let parsed;
    try {
      const raw = await readFile(settingsPath, 'utf8');
      settingsEverConfigured = true;
      parsed = JSON.parse(raw);
      if (parsed?.version !== 1 || !['direct', 'proxy'].includes(parsed.defaultMode) ||
          (parsed.defaultMode === 'proxy' && (typeof parsed.defaultProxyId !== 'string' || !parsed.defaultProxyId.trim()))) {
        throw new Error('invalid_settings');
      }
    } catch (error) {
      if (error.code === 'ENOENT' && !settingsEverConfigured) return settings;
      if (!marker || marker.lastRevision === undefined) {
        try {
          await writeMarker(Math.max(settings.revision, markerRevision), settings.revision ? routeKey(settings) : null);
        } catch {
          return blockInherited('默认代理配置版本标记无法写入');
        }
      }
      return blockInherited(error.code === 'ENOENT' ? '默认代理配置文件已丢失' : '默认代理配置无法读取或已损坏');
    }

    const next = {
      version: 1,
      defaultMode: parsed.defaultMode,
      defaultProxyId: parsed.defaultMode === 'proxy' ? parsed.defaultProxyId.trim().toLowerCase() : null,
      revision: Number.isSafeInteger(parsed.revision) && parsed.revision > 0 ? parsed.revision : 0,
      updatedAt: Number.isSafeInteger(parsed.updatedAt) && parsed.updatedAt > 0 ? parsed.updatedAt : null
    };
    const route = routeKey(next);
    const known = Math.max(markerRevision, settings.revision);
    const changedRoute = (marker?.lastRevision === next.revision && marker.route !== route) ||
      (settings.revision === next.revision && !settingsError && routeKey(settings) !== route);
    try {
      if (!known || !next.revision || next.revision < known || changedRoute) {
        markerRevision = Math.max(known, next.revision);
        next.revision = nextRevision(!known);
        await saveSettingsFile(next);
      } else if (marker?.lastRevision !== next.revision || marker?.route !== route) {
        await writeMarker(next.revision, route);
      }
    } catch {
      return blockInherited('默认代理配置或版本标记无法持久化');
    }
    settings = next;
    settingsError = null;
    return settings;
  }

  async function loadCatalogue() {
    let info;
    try {
      info = await stat(resolvedCataloguePath);
    } catch (error) {
      if (error.code === 'ENOENT') {
        catalogueMtimeKey = '';
        catalogue = {
          proxies: [],
          byId: new Map(),
          probeUrl: validatedOverrideProbe ?? null
        };
        return catalogue;
      }
      console.warn('Muse 代理目录无法读取，当前视为空目录：', error.code || error.name);
      catalogue = {
        proxies: [],
        byId: new Map(),
        probeUrl: validatedOverrideProbe ?? null
      };
      return catalogue;
    }
    const key = `${info.mtimeMs}:${info.size}`;
    if (key === catalogueMtimeKey) return catalogue;

    try {
      const raw = await readFile(resolvedCataloguePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.proxies)) {
        console.warn('Muse 代理目录格式不正确，当前视为空目录。');
        catalogueMtimeKey = key;
        catalogue = {
          proxies: [],
          byId: new Map(),
          probeUrl: validatedOverrideProbe ?? null
        };
        return catalogue;
      }
      const proxies = [];
      const byId = new Map();
      for (const item of parsed.proxies) {
        const clean = normalizeProxyEntry(item);
        if (!clean || byId.has(clean.id)) continue;
        byId.set(clean.id, clean);
        proxies.push(clean);
      }
      const fileProbe = validateProbeUrl(parsed.probeUrl, { allowLoopbackProbe });
      catalogueMtimeKey = key;
      catalogue = {
        proxies,
        byId,
        probeUrl: validatedOverrideProbe !== undefined ? (validatedOverrideProbe ?? null) : fileProbe
      };
      return catalogue;
    } catch (error) {
      console.warn('Muse 代理目录解析失败，当前视为空目录：', error.code || error.name);
      catalogueMtimeKey = key;
      catalogue = {
        proxies: [],
        byId: new Map(),
        probeUrl: validatedOverrideProbe ?? null
      };
      return catalogue;
    }
  }

  function publicSettings() {
    return {
      defaultMode: settings.defaultMode,
      defaultProxyId: settings.defaultProxyId,
      revision: settings.revision,
      updatedAt: settings.updatedAt,
      ...(settingsError ? { error: { ...settingsError } } : {})
    };
  }

  const ready = (async () => {
    await mkdir(museDir, { recursive: true, mode: 0o700 });
    await loadSettings();
    await loadCatalogue();
  })();

  return {
    ready,
    async refresh() {
      return serial(async () => {
        await loadSettings();
        return loadCatalogue();
      });
    },
    getCatalogue() {
      return catalogue;
    },
    getProbeUrl() {
      return catalogue.probeUrl || null;
    },
    listPublicProxies() {
      return catalogue.proxies.map(({ id, name, enabled, version }) => ({ id, name, enabled, version }));
    },
    getSettings() {
      return publicSettings();
    },
    resolveRouteSync(binding) {
      return resolveAccountRoute(binding, catalogue, settings, settingsError);
    },
    async resolveAccountRoute(binding) {
      return serial(async () => {
        await loadSettings();
        const cat = await loadCatalogue();
        return resolveAccountRoute(binding, cat, settings, settingsError);
      });
    },
    async saveSettings(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new HttpError(400, '默认线路配置格式不正确。');
      }
      for (const key of Object.keys(input)) {
        if (!SETTINGS_ALLOWED_KEYS.has(key)) {
          throw new HttpError(400, `不支持的配置字段：${key}。`);
        }
      }
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
        throw new HttpError(400, '缺少或无效的配置版本（expectedRevision）。');
      }
      if (input.defaultMode !== 'direct' && input.defaultMode !== 'proxy') {
        throw new HttpError(400, '默认线路模式必须是 direct 或 proxy。');
      }
      if (input.reset !== undefined && typeof input.reset !== 'boolean') {
        throw new HttpError(400, '重置标记格式不正确。');
      }
      return serial(async () => {
        await loadSettings();
        if (settingsError && input.reset !== true) {
          const err = new HttpError(503, settingsError.message);
          err.code = settingsError.code;
          err.settings = publicSettings();
          throw err;
        }
        // 配置在重置确认期间已被修复时，也要让管理员重新核对线路。
        if (input.expectedRevision !== settings.revision || (input.reset === true && !settingsError)) {
          const err = new HttpError(409, '默认线路配置已被其他操作修改，请刷新后重试。');
          err.code = 'revision_conflict';
          err.settings = publicSettings();
          throw err;
        }
        const cat = await loadCatalogue();
        let nextProxyId = null;
        if (input.defaultMode === 'proxy') {
          const rawId = typeof input.defaultProxyId === 'string' ? input.defaultProxyId.trim().toLowerCase() : '';
          const entry = rawId ? cat.byId.get(rawId) : null;
          if (!entry) {
            throw new HttpError(400, '指定的默认代理线路不存在。');
          }
          if (!entry.enabled) {
            throw new HttpError(400, '指定的默认代理线路已停用，无法设为默认。');
          }
          nextProxyId = entry.id;
        }
        const next = {
          version: 1,
          defaultMode: input.defaultMode,
          defaultProxyId: nextProxyId,
          revision: nextRevision(settingsError && !settings.revision),
          updatedAt: Math.floor(now() / 1000)
        };
        await saveSettingsFile(next);
        return publicSettings();
      });
    }
  };
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function normalizeRequestHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (typeof rawHeaders.forEach === 'function') {
    rawHeaders.forEach((value, key) => { out[key] = value; });
  } else if (Array.isArray(rawHeaders)) {
    for (const [k, v] of rawHeaders) out[k] = v;
  } else if (typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined) out[k] = String(v);
    }
  }
  const hasAcceptEncoding = Object.keys(out).some(k => k.toLowerCase() === 'accept-encoding');
  if (!hasAcceptEncoding) out['Accept-Encoding'] = 'identity';
  for (const k of Object.keys(out)) {
    if (k.toLowerCase() === 'connection') delete out[k];
  }
  out.Connection = 'close';
  return out;
}

export function createHttpConnectFetch(route, { maxBodyBytes = DEFAULT_MAX_BODY_BYTES, ca = null } = {}) {
  return async function proxiedFetch(urlInput, init = {}) {
    if (!route || route.mode === 'direct') {
      throw new Error('createHttpConnectFetch requires a proxy route.');
    }
    if (!route.valid) {
      throw new MuseProxyError(route.errorCode || 'proxy_missing', route.errorMessage, { proxyId: route.proxyId });
    }
    if (route.scheme === 'socks5') {
      throw new MuseProxyError('proxy_unsupported_scheme', 'Node 直连仅支持 HTTP 代理，SOCKS5 请通过协议服务使用。', { proxyId: route.proxyId });
    }
    let url;
    try {
      url = new URL(urlInput);
    } catch {
      throw new MuseProxyError('proxy_connect_failed', '代理目标地址格式不正确。', { proxyId: route.proxyId });
    }
    if (url.protocol !== 'https:') {
      throw new MuseProxyError('proxy_connect_failed', '代理仅支持 HTTPS 目标地址。', { proxyId: route.proxyId });
    }

    const signal = init.signal || null;
    if (signal?.aborted) throw makeAbortError(signal);

    const hostname = url.hostname.startsWith('[') && url.hostname.endsWith(']')
      ? url.hostname.slice(1, -1)
      : url.hostname;
    const port = Number(url.port) || 443;
    const hostAuthority = hostname.includes(':') ? `[${hostname}]:${port}` : `${hostname}:${port}`;
    const method = String(init.method || 'GET').toUpperCase();
    const headers = normalizeRequestHeaders(init.headers);

    let bodyBuf = null;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') bodyBuf = Buffer.from(init.body, 'utf8');
      else if (Buffer.isBuffer(init.body)) bodyBuf = init.body;
      else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
      else bodyBuf = Buffer.from(String(init.body), 'utf8');
      const hasLen = Object.keys(headers).some(k => k.toLowerCase() === 'content-length');
      if (!hasLen) headers['Content-Length'] = String(bodyBuf.length);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let connectReq = null;
      let tunnelSocket = null;
      let tlsSocket = null;
      let targetReq = null;
      let activeRes = null;
      let responseReturned = false;

      const cleanupAbort = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      const destroyAll = () => {
        try { activeRes?.destroy(); } catch {}
        try { targetReq?.destroy(); } catch {}
        try { tlsSocket?.destroy(); } catch {}
        try { tunnelSocket?.destroy(); } catch {}
        try { connectReq?.destroy(); } catch {}
      };
      const fail = err => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        destroyAll();
        reject(err);
      };
      const onAbort = () => {
        const abortErr = makeAbortError(signal);
        if (!settled) {
          fail(abortErr);
        } else {
          cleanupAbort();
          destroyAll();
        }
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const connectHeaders = { Host: hostAuthority };
      if (route.username) {
        const creds = Buffer.from(`${route.username}:${route.password || ''}`, 'utf8').toString('base64');
        connectHeaders['Proxy-Authorization'] = `Basic ${creds}`;
      }
      connectReq = http.request({
        host: route.host,
        port: route.port,
        method: 'CONNECT',
        path: hostAuthority,
        headers: connectHeaders
      });

      connectReq.on('response', proxyRes => {
        const code = proxyRes.statusCode || 0;
        proxyRes.resume();
        if (code === 407) {
          fail(new MuseProxyError('proxy_auth_failed', '代理认证失败（HTTP 407），请检查代理服务配置。', { proxyId: route.proxyId }));
        } else {
          fail(new MuseProxyError('proxy_connect_failed', `代理隧道建立失败（HTTP ${code}）。`, { proxyId: route.proxyId }));
        }
      });

      connectReq.on('error', () => {
        if (signal?.aborted) {
          fail(makeAbortError(signal));
          return;
        }
        fail(new MuseProxyError('proxy_connect_failed', '代理连接失败，请检查本地代理进程与上游状态。', { proxyId: route.proxyId }));
      });

      connectReq.on('connect', (proxyRes, socket, head) => {
        tunnelSocket = socket;
        const status = proxyRes.statusCode || 0;
        if (signal?.aborted) {
          fail(makeAbortError(signal));
          return;
        }
        if (status === 407) {
          fail(new MuseProxyError('proxy_auth_failed', '代理认证失败（HTTP 407），请检查代理服务配置。', { proxyId: route.proxyId }));
          return;
        }
        if (status !== 200) {
          fail(new MuseProxyError('proxy_connect_failed', `代理隧道建立失败（HTTP ${status}）。`, { proxyId: route.proxyId }));
          return;
        }
        socket.on('error', () => {
          if (!responseReturned) {
            if (signal?.aborted) fail(makeAbortError(signal));
            else fail(new MuseProxyError('proxy_connect_failed', '代理隧道连接中断。', { proxyId: route.proxyId }));
          }
        });
        if (head && head.length) socket.unshift(head);

        try {
          tlsSocket = tls.connect({
            socket,
            ...(net.isIP(hostname) ? {} : { servername: hostname }),
            checkServerIdentity: (_host, cert) => tls.checkServerIdentity(hostname, cert),
            rejectUnauthorized: true,
            ...(ca ? { ca } : {})
          });
        } catch {
          fail(new MuseProxyError('proxy_connect_failed', '代理目标 TLS 握手初始化失败。', { proxyId: route.proxyId }));
          return;
        }

        tlsSocket.on('error', () => {
          if (!responseReturned) {
            if (signal?.aborted) fail(makeAbortError(signal));
            else fail(new MuseProxyError('proxy_connect_failed', '代理目标 TLS 握手或证书校验失败。', { proxyId: route.proxyId }));
          }
        });

        tlsSocket.once('secureConnect', () => {
          if (signal?.aborted) {
            fail(makeAbortError(signal));
            return;
          }
          targetReq = http.request({
            createConnection: () => tlsSocket,
            defaultPort: 443,
            hostname,
            port,
            path: `${url.pathname || '/'}${url.search || ''}`,
            method,
            headers
          });

          targetReq.on('error', err => {
            if (!responseReturned) {
              if (signal?.aborted) fail(makeAbortError(signal));
              else fail(new MuseProxyError('proxy_connect_failed', `经代理请求目标失败 (${err?.code || 'Error'})。`, { proxyId: route.proxyId }));
            }
          });

          targetReq.on('response', res => {
            activeRes = res;
            responseReturned = true;
            settled = true;

            const webHeaders = new Headers();
            const raw = res.rawHeaders || [];
            for (let i = 0; i < raw.length; i += 2) {
              try {
                webHeaders.append(raw[i], raw[i + 1]);
              } catch {
                // Skip invalid header lines from malformed responses.
              }
            }

            const statusCode = res.statusCode || 0;
            const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
            let decodedStream = res;
            if (encoding === 'gzip' || encoding === 'x-gzip') {
              decodedStream = res.pipe(createGunzip());
            } else if (encoding === 'br') {
              decodedStream = res.pipe(createBrotliDecompress());
            } else if (encoding === 'deflate') {
              decodedStream = res.pipe(createInflate());
            }

            let consumed = false;
            let cachedPromise = null;

            const cancelBody = async () => {
              consumed = true;
              cleanupAbort();
              try { decodedStream.destroy(); } catch {}
              try { res.destroy(); } catch {}
              try { tlsSocket?.destroy(); } catch {}
              try { tunnelSocket?.destroy(); } catch {}
            };

            const readBuffer = () => {
              if (cachedPromise) return cachedPromise;
              if (consumed) return Promise.reject(new Error('Body already consumed or cancelled.'));
              consumed = true;
              cachedPromise = new Promise((resBuf, rejBuf) => {
                if (signal?.aborted) {
                  void cancelBody();
                  rejBuf(makeAbortError(signal));
                  return;
                }
                const chunks = [];
                let total = 0;
                let done = false;
                const finishErr = err => {
                  if (done) return;
                  done = true;
                  cleanupAbort();
                  try { decodedStream.destroy(); } catch {}
                  try { res.destroy(); } catch {}
                  try { tlsSocket?.destroy(); } catch {}
                  try { tunnelSocket?.destroy(); } catch {}
                  rejBuf(err);
                };
                const onBodyAbort = () => finishErr(makeAbortError(signal));
                if (signal) signal.addEventListener('abort', onBodyAbort, { once: true });

                const onErr = err => {
                  if (signal) signal.removeEventListener('abort', onBodyAbort);
                  finishErr(new MuseProxyError('proxy_connect_failed', `经代理读取响应失败 (${err?.code || 'Error'})。`, { proxyId: route.proxyId }));
                };
                if (decodedStream !== res) res.on('error', onErr);
                decodedStream.on('error', onErr);
                decodedStream.on('data', chunk => {
                  total += chunk.length;
                  if (total > maxBodyBytes) {
                    if (signal) signal.removeEventListener('abort', onBodyAbort);
                    finishErr(new MuseProxyError('proxy_connect_failed', '代理响应体超出最大字节限制。', { proxyId: route.proxyId }));
                    return;
                  }
                  chunks.push(chunk);
                });
                decodedStream.on('end', () => {
                  if (done) return;
                  done = true;
                  if (signal) signal.removeEventListener('abort', onBodyAbort);
                  cleanupAbort();
                  try { tlsSocket?.destroy(); } catch {}
                  try { tunnelSocket?.destroy(); } catch {}
                  resBuf(Buffer.concat(chunks, total));
                });
              });
              return cachedPromise;
            };

            resolve({
              status: statusCode,
              statusText: res.statusMessage || '',
              ok: statusCode >= 200 && statusCode < 300,
              url: url.href,
              headers: webHeaders,
              body: { cancel: cancelBody },
              async arrayBuffer() {
                const buf = await readBuffer();
                return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
              },
              async text() {
                return (await readBuffer()).toString('utf8');
              },
              async json() {
                return JSON.parse((await readBuffer()).toString('utf8'));
              }
            });
          });

          if (bodyBuf) targetReq.write(bodyBuf);
          targetReq.end();
        });
      });

      connectReq.end();
    });
  };
}

export function maskIpAddress(raw) {
  const ip = String(raw || '').trim();
  const ver = net.isIP(ip);
  if (ver === 4) {
    const parts = ip.split('.');
    return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (ver === 6) {
    const segs = ip.split(':').filter(Boolean);
    return `${segs.slice(0, 2).join(':') || '0'}::*`;
  }
  return null;
}

export function parseEgressProbeBody(rawText) {
  const text = String(rawText || '').slice(0, PROBE_MAX_BODY_BYTES).trim();
  if (!text) {
    return { ok: false, errorCode: 'proxy_egress_error', error: '探测响应为空。' };
  }
  let ip = '';
  let region = null;
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === 'object') {
        for (const key of ['ip', 'origin', 'query', 'address', 'clientIp']) {
          if (typeof obj[key] === 'string' && net.isIP(obj[key].trim().split(',')[0].trim())) {
            ip = obj[key].trim().split(',')[0].trim();
            break;
          }
        }
        const regRaw = obj.country || obj.country_code || obj.region || obj.loc || '';
        if (typeof regRaw === 'string' && regRaw.trim()) {
          region = regRaw.trim().slice(0, 40);
        }
      }
    } catch {
      // Fall through to plain text check.
    }
  }
  if (!ip) {
    const firstLine = text.split(/\r?\n/, 1)[0].trim();
    if (net.isIP(firstLine)) ip = firstLine;
  }
  if (!ip) {
    const kv = Object.create(null);
    for (const line of text.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      if (!key || Object.hasOwn(kv, key)) continue;
      kv[key] = line.slice(idx + 1).trim();
    }
    for (const key of ['ip', 'origin', 'query', 'address', 'clientip']) {
      const candidate = kv[key]?.split(',')[0].trim();
      if (candidate && net.isIP(candidate)) {
        ip = candidate;
        break;
      }
    }
    if (!region) {
      for (const key of ['country', 'country_code', 'region', 'loc']) {
        const regRaw = kv[key];
        if (regRaw) {
          region = regRaw.slice(0, 40);
          break;
        }
      }
    }
  }
  if (!ip) {
    return { ok: false, errorCode: 'proxy_egress_error', error: '探测响应中未包含可识别的出口 IP。' };
  }
  const maskedIp = maskIpAddress(ip);
  const ipHash = createHash('sha256').update(ip).digest('hex').slice(0, 8);
  return {
    ok: true,
    ipHash,
    maskedIp,
    egressSummary: `${maskedIp} (#${ipHash})`,
    region
  };
}
