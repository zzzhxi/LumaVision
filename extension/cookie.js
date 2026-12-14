/* muse.ai Cookie 导出 —— 纯逻辑（无 DOM / 无 chrome API，方便单测）
 *
 * 目标：把 chrome.cookies 读到的 muse.ai Cookie 拼成平台「粘贴 Cookie」
 * 能直接识别的单行 Cookie 头：
 *
 *   hatch_sess=...; hatch_vml=...; hatch_gw=...; 其他项=...
 *
 * 平台侧（server/src/routes/accounts.js、上游 parse_cookie_text）按
 * `;` + 换行切分 `name=value`，只要求存在 hatch_sess；hatch_vml / hatch_gw
 * 缺失不阻塞导入，但放在最前面，避免复制时被截断。
 */
(() => {
  'use strict';

  const MUSE_DOMAIN = 'muse.ai';
  // 顺序即输出顺序：登录凭据 → 工作区令牌 → 网关缓存
  const CORE = ['hatch_sess', 'hatch_vml', 'hatch_gw'];

  const bareDomain = (d) => String(d || '').replace(/^\./, '').toLowerCase();

  function isMuseDomain(domain) {
    const d = bareDomain(domain);
    return d === MUSE_DOMAIN || d.endsWith('.' + MUSE_DOMAIN);
  }

  function matchesTargetUrl(c, targetUrl = 'https://muse.ai/api/session') {
    if (!c || typeof c.name !== 'string' || !c.name) return false;
    if (!isMuseDomain(c.domain)) return false;
    let url;
    try { url = new URL(targetUrl); } catch { return false; }
    const reqHost = bareDomain(url.hostname);
    const cookieDomain = bareDomain(c.domain);
    if (c.hostOnly) {
      if (reqHost !== cookieDomain) return false;
    } else if (reqHost !== cookieDomain && !reqHost.endsWith('.' + cookieDomain)) {
      return false;
    }
    if (c.secure && url.protocol !== 'https:') return false;
    const reqPath = url.pathname || '/';
    const cPath = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
    if (cPath !== '/' && reqPath !== cPath) {
      const prefix = cPath.endsWith('/') ? cPath : `${cPath}/`;
      if (!reqPath.startsWith(prefix)) return false;
    }
    return true;
  }

  // 单行 Cookie 头仅保留匹配目标路径的最具体条目（按 path 长度降序后再按 name 去重）
  function collect(list, targetUrl = 'https://muse.ai/api/session') {
    const matched = [];
    for (const c of Array.isArray(list) ? list : []) {
      if (!matchesTargetUrl(c, targetUrl)) continue;
      matched.push(c);
    }
    matched.sort((a, b) => {
      const pa = typeof a.path === 'string' && a.path.startsWith('/') ? a.path : '/';
      const pb = typeof b.path === 'string' && b.path.startsWith('/') ? b.path : '/';
      if (pb.length !== pa.length) return pb.length - pa.length;
      if (Boolean(a.hostOnly) !== Boolean(b.hostOnly)) return a.hostOnly ? -1 : 1;
      return bareDomain(b.domain).length - bareDomain(a.domain).length;
    });
    const byName = new Map();
    for (const c of matched) {
      if (!byName.has(c.name)) byName.set(c.name, c);
    }

    const core = [];
    const rest = [];
    for (const c of byName.values()) {
      (CORE.includes(c.name) ? core : rest).push(c);
    }
    core.sort((a, b) => CORE.indexOf(a.name) - CORE.indexOf(b.name));
    rest.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return core.concat(rest);
  }

  // 完整 JSON 导出保留同名的不同域名/路径/hostOnly 全部条目
  function collectEntries(list) {
    const byKey = new Map();
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c.name !== 'string' || !c.name) continue;
      if (!isMuseDomain(c.domain)) continue;
      const path = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
      const key = `${bareDomain(c.domain)}|${Boolean(c.hostOnly)}|${path}|${c.name}`;
      if (!byKey.has(key)) byKey.set(key, c);
    }

    const core = [];
    const rest = [];
    for (const c of byKey.values()) {
      (CORE.includes(c.name) ? core : rest).push(c);
    }
    core.sort((a, b) => (CORE.indexOf(a.name) - CORE.indexOf(b.name)) || ((b.path || '/').length - (a.path || '/').length));
    rest.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : ((b.path || '/').length - (a.path || '/').length)));
    return core.concat(rest);
  }

  function toPair(c) {
    return `${c.name}=${c.value == null ? '' : c.value}`;
  }

  function toJsonEntry(c) {
    const out = {
      name: c.name,
      value: c.value == null ? '' : String(c.value),
      domain: c.domain || '.muse.ai',
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly)
    };
    if (c.sameSite) out.sameSite = c.sameSite;
    if (c.hostOnly !== undefined) out.hostOnly = Boolean(c.hostOnly);
    if (c.session !== undefined) out.session = Boolean(c.session);
    if (Number.isFinite(Number(c.expirationDate)) && Number(c.expirationDate) > 0) {
      out.expirationDate = Math.floor(Number(c.expirationDate));
    }
    return out;
  }

  /** 单行 Cookie 头（不含 "Cookie:" 前缀，平台两种都认）。 */
  function header(list, targetUrl = 'https://muse.ai/api/session') {
    return collect(list, targetUrl).map(toPair).join('; ');
  }

  /** 带过期时间与安全属性的 JSON Cookie 数组（保留同名不同路径/域名）。 */
  function exportJson(list) {
    return JSON.stringify(collectEntries(list).map(toJsonEntry), null, 2);
  }

  /** popup 展示用摘要。 */
  function summarize(list, targetUrl = 'https://muse.ai/api/session') {
    const cookies = collect(list, targetUrl);
    const fullEntries = collectEntries(list);
    const seenNames = new Set();
    let hasMultiPathSameName = false;
    let hasRestrictedScope = false;
    for (const e of fullEntries) {
      if (seenNames.has(e.name)) hasMultiPathSameName = true;
      seenNames.add(e.name);
      const path = typeof e.path === 'string' && e.path.startsWith('/') ? e.path : '/';
      if (path !== '/' || bareDomain(e.domain) !== MUSE_DOMAIN) {
        hasRestrictedScope = true;
      }
    }
    return {
      cookies,
      entries: fullEntries,
      header: cookies.map(toPair).join('; '),
      json: JSON.stringify(fullEntries.map(toJsonEntry), null, 2),
      count: cookies.length,
      entryCount: fullEntries.length,
      hasMultiPathSameName,
      hasRestrictedScope,
      recommendJson: hasMultiPathSameName || hasRestrictedScope,
      names: cookies.map((c) => c.name),
      hasSession: cookies.some((c) => c.name === 'hatch_sess' && String(c.value == null ? '' : c.value).trim() !== ''),
    };
  }

  globalThis.MuseCookie = { collect, collectEntries, matchesTargetUrl, header, exportJson, summarize, isMuseDomain };
})();
