/* muse.ai Cookie 导出 —— popup
 *
 * 只做一件事：用 chrome.cookies 读出 muse.ai 的 Cookie（hatch_sess 等
 * HttpOnly 项网页 JS 读不到，扩展能读），拼成平台「粘贴 Cookie」
 * 可识别的单行 Cookie 头，复制到剪贴板。
 *
 * 不访问网络、不上传任何东西。
 */

const $ = (id) => document.getElementById(id);

const els = {
  state: $('state'),
  copy: $('copy'),
  copyJson: $('copy-json'),
  reload: $('reload'),
  out: $('out'),
  meta: $('meta'),
};

let latest = { header: '', json: '', count: 0, names: [], hasSession: false };

function setState(text, cls = '') {
  els.state.textContent = text;
  els.state.className = `state ${cls}`.trim();
}

function setMeta(text) {
  els.meta.textContent = text || '';
}

async function copyText(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // 剪贴板 API 被拦时退回 execCommand（popup 里通常可用）
    try {
      els.out.value = text;
      els.out.focus();
      els.out.select();
      return document.execCommand('copy');
    } catch (e2) {
      return false;
    }
  }
}

async function readMuseCookies() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const stores = await chrome.cookies.getAllCookieStores();
  const store = tab && stores.find((item) => item.tabIds.includes(tab.id));
  if (!store) {
    throw new Error('无法确认当前窗口的 Cookie 存储区。请在已登录 Muse 的窗口打开扩展。若使用无痕窗口，请确认已允许扩展在无痕模式运行。');
  }
  const list = await chrome.cookies.getAll({ domain: 'muse.ai', storeId: store.id });
  return MuseCookie.summarize(list);
}

async function refresh() {
  els.copy.disabled = true;
  if (els.copyJson) els.copyJson.disabled = true;
  els.out.value = '';
  latest = { header: '', json: '', count: 0, names: [], hasSession: false };
  setState('正在读取 muse.ai 的 Cookie…');
  setMeta('');

  let sum;
  try {
    sum = await readMuseCookies();
  } catch (e) {
    setState(`读取失败：${e?.message || e}`, 'err');
    return;
  }

  if (!sum.count) {
    setState('没读到 muse.ai 的 Cookie。请在当前窗口打开 https://muse.ai/ 登录，再点「重新读取」。', 'err');
    return;
  }

  setMeta(`共 ${sum.count} 条：${sum.names.join('、')}`);

  if (!sum.hasSession) {
    setState('没有读到登录会话 hatch_sess。请在当前窗口确认已登录 muse.ai，再点「重新读取」。', 'err');
    return;
  }

  latest = sum;
  els.out.value = sum.header;
  els.copy.disabled = false;
  if (els.copyJson) els.copyJson.disabled = false;

  setState(
    sum.hasMultiPathSameName
      ? `已读到 ${sum.count} 条主路径 Cookie（总条目 ${sum.entryCount} 条，含同名多路径/域 Cookie），请使用「复制完整 JSON」。`
      : (sum.hasRestrictedScope
        ? `已读到 ${sum.count} 条 Cookie（含受限路径或子域限制），单行粘贴会丢失限制，建议使用「复制完整 JSON」。`
        : `已读到 ${sum.count} 条 Cookie（含 hatch_sess），点「复制 Cookie」或「复制完整 JSON」。`),
    'ok'
  );
}

els.copy.addEventListener('click', async () => {
  if (!latest.header) return;
  els.out.value = latest.header;
  const ok = await copyText(latest.header);
  if (!ok) {
    setState('复制失败，请在下方文本框里全选（Ctrl+A）后手动复制。', 'err');
    return;
  }
  setState(`已复制 ${latest.count} 条 Cookie。到平台「粘贴 Cookie」里 Ctrl+V 即可。`, 'ok');
  const label = els.copy.textContent;
  els.copy.textContent = '已复制 ✓';
  setTimeout(() => { els.copy.textContent = label; }, 1500);
});

els.copyJson?.addEventListener('click', async () => {
  if (!latest.json) return;
  els.out.value = latest.json;
  const ok = await copyText(latest.json);
  if (!ok) {
    setState('复制 JSON 失败，请在下方文本框里全选（Ctrl+A）后手动复制。', 'err');
    return;
  }
  setState(`已复制完整 JSON（含真实过期时间与属性），到平台「单条 Cookie」里 Ctrl+V 即可。`, 'ok');
  const label = els.copyJson.textContent;
  els.copyJson.textContent = '已复制 ✓';
  setTimeout(() => { els.copyJson.textContent = label; }, 1500);
});

els.reload.addEventListener('click', () => refresh());

refresh();
