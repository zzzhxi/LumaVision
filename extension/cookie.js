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

  // chrome.cookies.getAll 已按路径长度降序、创建时间升序排列。
  // 平台每个名称只存一个值，因此保留同名项中 Chrome 排在首位的值。
  function collect(list) {
    const byName = new Map();
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c.name !== 'string' || !c.name) continue;
      if (!isMuseDomain(c.domain)) continue;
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

  function toPair(c) {
    return `${c.name}=${c.value == null ? '' : c.value}`;
  }

  /** 单行 Cookie 头（不含 "Cookie:" 前缀，平台两种都认）。 */
  function header(list) {
    return collect(list).map(toPair).join('; ');
  }

  /** popup 展示用摘要。 */
  function summarize(list) {
    const cookies = collect(list);
    return {
      cookies,
      header: cookies.map(toPair).join('; '),
      count: cookies.length,
      names: cookies.map((c) => c.name),
      hasSession: cookies.some((c) => c.name === 'hatch_sess' && String(c.value == null ? '' : c.value).trim() !== ''),
    };
  }

  globalThis.MuseCookie = { collect, header, summarize, isMuseDomain };
})();
