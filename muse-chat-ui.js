const appPath = new URL('./', import.meta.url).pathname;
const apiUrl = path => {
  const value = String(path || '');
  if (appPath !== '/' && value.startsWith(appPath)) return value;
  return `${appPath}${value.replace(/^\//, '')}`;
};
const mediaUrl = url => {
  const value = String(url || '');
  if (appPath !== '/' && value.startsWith(appPath)) return value;
  return value.startsWith('/') ? `${appPath}${value.slice(1)}` : value;
};

const MAX_FILES = 10;
const MAX_FILE_BYTES = 40 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_PROMPT_CHARS = 64_000;
const POLL_MS = 600;

const STAGE_LABELS = {
  queued: '排队中…',
  preparing: '准备浏览器与登录态…',
  sending: '正在向 Muse 发送内容…',
  waiting: 'Muse 正在生成回复…',
  downloading: '正在保存回复附件…',
  completed: '已完成',
  failed: '生成失败',
  cancelled: '已停止'
};
const RUN_LABELS = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已停止' };
const RUN_DATE = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });

const MC_ICONS = {
  plus: 'M12 5v14M5 12h14',
  x: 'm6 6 12 12M18 6 6 18',
  menu: 'M4 7h16M4 12h16M4 17h16',
  send: 'M22 2 11 13M22 2l-7 20-4-9-9-4z',
  stop: 'M6 6h12v12H6z',
  paperclip: 'm21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.1a2 2 0 0 1-2.8-2.8l8.4-8.4',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  edit: 'm15 4 5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  image: 'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM3 17l6-6 5 5 3-3 4 4M16 7h.01',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6',
  sliders: 'M4 7h7m4 0h5M4 17h3m4 0h9M11 4v6M7 14v6',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 7a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  check: 'm5 12 4 4L19 6',
  sparkles: 'm12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z'
};

function mcIcon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${MC_ICONS[name] || MC_ICONS.sparkles}"/></svg>`;
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function formatEpochSec(sec) {
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  const diffDays = Math.ceil((sec * 1000 - Date.now()) / 86400_000);
  const dateStr = d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  if (diffDays <= 0) return `${dateStr}（已过期）`;
  return `${dateStr}（${diffDays} 天后）`;
}

function safeHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function appendInlineNodes(parent, text) {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\(([^)\s]+)\))/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      const code = document.createElement('code');
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.append(strong);
    } else if (token.startsWith('[')) {
      const href = safeHttpUrl(match[3]);
      if (href) {
        const a = document.createElement('a');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = match[2];
        parent.append(a);
      } else {
        parent.append(document.createTextNode(token));
      }
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function renderInlineBlock(tag, text) {
  const el = document.createElement(tag);
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    appendInlineNodes(el, line);
    if (index < lines.length - 1) el.append(document.createElement('br'));
  });
  return el;
}

function renderSafeMarkdown(text, toast) {
  const frag = document.createDocumentFragment();
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return frag;

  const lines = normalized.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^```([^\s`]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] || '';
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const wrap = document.createElement('div');
      wrap.className = 'mc-code-block';
      const head = document.createElement('div');
      head.className = 'mc-code-head';
      const label = document.createElement('span');
      label.textContent = lang || 'code';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = '复制';
      const rawCode = codeLines.join('\n');
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(rawCode).then(() => toast?.('代码已复制'), () => toast?.('复制失败'));
      });
      head.append(label, copyBtn);
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = rawCode;
      pre.append(code);
      wrap.append(head, pre);
      frag.append(wrap);
      continue;
    }

    // Heading
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      const tag = heading[1].length === 1 ? 'h3' : heading[1].length === 2 ? 'h4' : 'h5';
      frag.append(renderInlineBlock(tag, heading[2]));
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const bq = document.createElement('blockquote');
      bq.append(renderInlineBlock('p', quoteLines.join('\n')));
      frag.append(bq);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(line)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^[-*+]\s+/.test(lines[i])) {
        ul.append(renderInlineBlock('li', lines[i].replace(/^[-*+]\s+/, '')));
        i++;
      }
      frag.append(ul);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        ol.append(renderInlineBlock('li', lines[i].replace(/^\d+\.\s+/, '')));
        i++;
      }
      frag.append(ol);
      continue;
    }

    // Paragraph until blank line or structural block start
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,3}\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^[-*+]\s+/.test(lines[i]) &&
      !/^\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    frag.append(renderInlineBlock('p', paraLines.join('\n')));
  }

  return frag;
}

export function createMuseChatUI({ session, escape, toast, confirmAction, icon, login, onGenerationSaved, onConfigChanged }) {
  const esc = typeof escape === 'function' ? escape : (s => String(s || ''));
  const navIcon = typeof icon === 'function' ? icon : mcIcon;

  let mounted = false;
  let hostEl = null;
  let mountSeq = 0;
  const referenceDownloads = new Set();
  function cancelReferenceDownloads() {
    for (const controller of referenceDownloads) controller.abort();
    referenceDownloads.clear();
  }
  let pollTimer = null;
  let statusData = null;
  let threads = [];
  let activeThread = null;
  let pendingFiles = []; // [{ id, file, url, type }]
  let sending = false;
  let renamingThreadId = null;
  let drawerOpen = false;
  let draftText = '';
  let lightboxDialog = null;

  async function apiJson(path, options = {}) {
    const epoch = session().epoch;
    const headers = options.body !== undefined ? { 'Content-Type': 'application/json', ...(options.headers || {}) } : (options.headers || {});
    const res = await fetch(apiUrl(path), {
      cache: 'no-store',
      ...options,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (session().epoch !== epoch) {
      const err = new Error('账号已切换，请重新操作。');
      err.status = 409;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(data.error || '请求失败，请稍后重试。');
      err.status = res.status;
      if (data.code) err.code = data.code;
      throw err;
    }
    return data;
  }

  async function apiForm(path, formData) {
    const epoch = session().epoch;
    const res = await fetch(apiUrl(path), {
      method: 'POST',
      cache: 'no-store',
      body: formData
    });
    const data = await res.json().catch(() => ({}));
    if (session().epoch !== epoch) {
      const err = new Error('账号已切换，请重新操作。');
      err.status = 409;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(data.error || '发送失败，请稍后重试。');
      err.status = res.status;
      if (data.code) err.code = data.code;
      throw err;
    }
    return data;
  }

  function clearPoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  function clearPendingFiles() {
    for (const item of pendingFiles) {
      if (item.url) URL.revokeObjectURL(item.url);
    }
    pendingFiles = [];
  }

  function closeLightbox() {
    if (lightboxDialog?.open) lightboxDialog.close();
    lightboxDialog?.remove();
    lightboxDialog = null;
  }

  function openLightbox(url, name) {
    if (!hostEl) return;
    closeLightbox();
    const dlg = document.createElement('dialog');
    dlg.className = 'mc-lightbox';
    dlg.setAttribute('closedby', 'any');
    dlg.innerHTML = `<div class="mc-lightbox-bar"><span>${esc(name || '图片预览')}</span><div class="mc-lightbox-actions"><a class="button soft" href="${esc(url)}" download="${esc(name || 'muse-image')}">${mcIcon('download')}下载原图</a><button type="button" class="icon-button" data-mc-lightbox-close aria-label="关闭预览">${mcIcon('x')}</button></div></div><div class="mc-lightbox-stage"><img src="${esc(url)}" alt="${esc(name || 'Muse 生成图片')}"></div>`;
    dlg.addEventListener('click', event => {
      if (event.target === dlg || event.target.closest('[data-mc-lightbox-close]')) {
        dlg.close();
      }
    });
    dlg.addEventListener('close', () => {
      dlg.remove();
      if (lightboxDialog === dlg) lightboxDialog = null;
    }, { once: true });
    hostEl.append(dlg);
    lightboxDialog = dlg;
    dlg.showModal();
  }

  function syncUrlHash(threadId) {
    const target = threadId ? `#muse-chat/${threadId}` : '#muse-chat';
    if (location.hash.startsWith('#muse-chat') && location.hash !== target) {
      history.replaceState(null, '', target);
    }
  }

  function upsertThreadSummary(thread) {
    if (!thread?.id) return;
    if (threads.some(item => item.id === thread.id && item.version > thread.version)) return;
    const mediaCount = (thread.messages || []).reduce(
      (sum, m) => sum + (m.role === 'assistant' ? (m.attachments || []).length : 0),
      0
    );
    const summary = {
      id: thread.id,
      title: thread.title || '未命名对话',
      status: thread.status,
      unavailableReason: thread.unavailableReason || '',
      accountLabel: thread.accountLabel || null,
      bound: Boolean(thread.museThreadUrl),
      mediaCount,
      messageCount: (thread.messages || []).length,
      version: thread.version || 1,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt
    };
    const rest = threads.filter(item => item.id !== thread.id);
    threads = [summary, ...rest].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function isQuotaBothZero() {
    const q = statusData?.quota;
    if (!q || q.exempt) return false;
    return (q.image?.remaining ?? 0) <= 0 && (q.video?.remaining ?? 0) <= 0;
  }

  function quotaWarningText() {
    const q = statusData?.quota;
    if (!q || q.exempt) return '';
    const imgLeft = q.image?.remaining ?? 0;
    const vidLeft = q.video?.remaining ?? 0;
    if (imgLeft <= 0 && vidLeft <= 0) {
      return '今日生图与视频额度均已用完，明日北京时间 0 点重置。';
    }
    if (imgLeft <= 0) {
      return '今日生图额度已用完，仍可生成视频或文字对话；若 Muse 本轮返回图片将不予展示。';
    }
    if (vidLeft <= 0) {
      return '今日视频额度已用完，仍可生成图片或文字对话；若 Muse 本轮返回视频将不予展示。';
    }
    return '';
  }

  function addFilesToPending(fileList) {
    const incoming = Array.from(fileList || []).filter(Boolean);
    if (!incoming.length) return 0;
    const before = pendingFiles.length;
    let totalBytes = pendingFiles.reduce((s, item) => s + item.file.size, 0);
    for (const file of incoming) {
      if (pendingFiles.length >= MAX_FILES) {
        toast(`单轮最多附带 ${MAX_FILES} 个参考素材。`);
        break;
      }
      if (file.size <= 0) {
        toast(`文件 ${file.name} 为空，已跳过。`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        toast(`${file.name} 超过单文件 40 MB 上限，已跳过。`);
        continue;
      }
      if (totalBytes + file.size > MAX_TOTAL_BYTES) {
        toast('参考素材总大小不能超过 100 MB。');
        break;
      }
      totalBytes += file.size;
      const mime = String(file.type || '').toLowerCase();
      const type = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'file';
      const url = (type === 'image' || type === 'video') ? URL.createObjectURL(file) : '';
      pendingFiles.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file, url, type });
    }
    renderPendingFiles();
    updateComposerControls();
    return pendingFiles.length - before;
  }

  function renderQuotaCard() {
    if (!hostEl) return;
    const el = hostEl.querySelector('[data-mc-quota]');
    if (!el) return;
    const q = statusData?.quota;
    if (!q) {
      el.innerHTML = '<div class="mc-quota-head"><span>今日 Muse 额度</span></div><p class="mc-quota-sub">正在读取…</p>';
      return;
    }
    if (q.exempt) {
      el.innerHTML = `<div class="mc-quota-head"><span>今日 Muse 额度</span><span class="mc-chip ok">管理员不限</span></div>
        <p class="mc-quota-sub">今日已产出：图片 ${esc(q.image?.used ?? 0)} 张 · 视频 ${esc(q.video?.used ?? 0)} 个</p>`;
      return;
    }
    const imgLimit = Math.max(0, Number(q.imageDaily || 0));
    const vidLimit = Math.max(0, Number(q.videoDaily || 0));
    const imgLeft = Math.max(0, Number(q.image?.remaining ?? 0));
    const vidLeft = Math.max(0, Number(q.video?.remaining ?? 0));
    const imgPct = imgLimit > 0 ? Math.min(100, Math.round((imgLeft / imgLimit) * 100)) : 0;
    const vidPct = vidLimit > 0 ? Math.min(100, Math.round((vidLeft / vidLimit) * 100)) : 0;
    el.innerHTML = `<div class="mc-quota-head"><span>今日 Muse 额度</span><span>0 点重置</span></div>
      <div class="mc-quota-row">
        <div class="mc-quota-label"><span>生图</span><strong class="${imgLeft === 0 ? 'is-zero' : ''}">${imgLeft} / ${imgLimit} 张</strong></div>
        <div class="mc-quota-bar"><span style="width:${imgPct}%"></span></div>
      </div>
      <div class="mc-quota-row">
        <div class="mc-quota-label"><span>视频</span><strong class="${vidLeft === 0 ? 'is-zero' : ''}">${vidLeft} / ${vidLimit} 个</strong></div>
        <div class="mc-quota-bar"><span style="width:${vidPct}%"></span></div>
      </div>
      <p class="mc-quota-sub">视频按每 10 秒折算 1 个额度</p>`;
  }

  function renderThreadList() {
    if (!hostEl) return;
    const listEl = hostEl.querySelector('[data-mc-threads]');
    if (!listEl) return;
    if (!threads.length) {
      listEl.innerHTML = '<div class="mc-thread-empty">还没有对话，发送消息或点击「新建对话」开始。</div>';
      return;
    }
    listEl.innerHTML = threads.map(item => {
      const active = activeThread?.id === item.id;
      const isRunning = item.status === 'running';
      const isUnavailable = item.status === 'account_unavailable';
      const badge = isRunning
        ? '<span class="mc-badge running">生成中</span>'
        : isUnavailable
          ? '<span class="mc-badge warn">账号不可用</span>'
          : (item.mediaCount > 0 ? `<span class="mc-badge">${item.mediaCount} 媒体</span>` : '');
      if (renamingThreadId === item.id) {
        return `<div class="mc-thread-item ${active ? 'active' : ''}" data-thread-id="${esc(item.id)}">
          <form class="mc-rename-form" data-mc-rename-form="${esc(item.id)}">
            <input name="title" maxlength="70" value="${esc(item.title)}" aria-label="对话标题" required>
            <button type="submit" class="icon-button" aria-label="保存标题">${mcIcon('check')}</button>
            <button type="button" class="icon-button" data-mc-rename-cancel aria-label="取消重命名">${mcIcon('x')}</button>
          </form>
        </div>`;
      }
      return `<div class="mc-thread-item ${active ? 'active' : ''}" data-thread-id="${esc(item.id)}">
        <button type="button" class="mc-thread-select" data-mc-select="${esc(item.id)}">
          <span class="mc-thread-title">${esc(item.title)}</span>
          <span class="mc-thread-meta"><span>${esc(item.accountLabel || '待分配账号')} · ${esc(formatTime(item.updatedAt))}</span>${badge}</span>
        </button>
        <div class="mc-thread-actions">
          <button type="button" class="icon-button" data-mc-rename="${esc(item.id)}" aria-label="重命名对话">${mcIcon('edit')}</button>
          <button type="button" class="icon-button" data-mc-delete="${esc(item.id)}" aria-label="删除对话" ${isRunning ? 'disabled' : ''}>${mcIcon('trash')}</button>
        </div>
      </div>`;
    }).join('');
    if (renamingThreadId) {
      const input = listEl.querySelector('.mc-rename-form input');
      if (input) { input.focus(); input.select(); }
    }
  }

  function renderHeader() {
    if (!hostEl) return;
    const el = hostEl.querySelector('[data-mc-header]');
    if (!el) return;
    const { user } = session();
    const title = activeThread?.title || '新建 Muse 对话';
    const accountChip = activeThread?.accountLabel
      ? `<span class="mc-chip">账号：${esc(activeThread.accountLabel)}</span>`
      : '<span class="mc-chip muted">首轮自动轮询账号池</span>';
    let stateChip = '';
    if (activeThread?.status === 'running') {
      const last = activeThread.messages?.[activeThread.messages.length - 1];
      const stageText = STAGE_LABELS[last?.stage] || '正在生成…';
      stateChip = `<span class="mc-chip running"><span class="mc-pulse"></span>${esc(stageText)}</span>`;
    } else if (activeThread?.status === 'account_unavailable') {
      stateChip = '<span class="mc-chip warn">原账号已不可用</span>';
    }
    const adminBtns = user?.role === 'admin'
      ? `<button type="button" class="button soft mc-head-btn" data-mc-admin-settings>${mcIcon('sliders')}<span>服务与额度</span></button>
         <button type="button" class="button soft mc-head-btn" data-mc-admin-accounts>${mcIcon('users')}<span>账号池</span></button>`
      : '';
    el.innerHTML = `<div class="mc-header-left">
        <button type="button" class="icon-button mc-drawer-toggle" data-mc-toggle-drawer aria-label="展开对话列表">${mcIcon('menu')}</button>
        <div class="mc-header-titles">
          <h3>${esc(title)}</h3>
          <div class="mc-header-chips">${accountChip}${stateChip}</div>
        </div>
      </div>
      <div class="mc-header-right">${adminBtns}</div>`;
  }

  function createAttachmentNode(msg, att, isAssistant) {
    const url = mediaUrl(att.url);
    const card = document.createElement('div');
    card.className = `mc-media-card is-${att.type || 'document'}`;

    if (att.type === 'image') {
      const imgBtn = document.createElement('button');
      imgBtn.type = 'button';
      imgBtn.className = 'mc-media-thumb';
      imgBtn.setAttribute('aria-label', `放大查看 ${att.name || '图片'}`);
      const img = document.createElement('img');
      img.src = url;
      img.alt = att.name || '图片';
      img.loading = 'lazy';
      imgBtn.append(img);
      imgBtn.addEventListener('click', () => openLightbox(url, att.name));
      card.append(imgBtn);
    } else if (att.type === 'video') {
      const video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.src = url;
      card.append(video);
    } else {
      const docLink = document.createElement('a');
      docLink.className = 'mc-doc-chip';
      docLink.href = url;
      docLink.download = att.name || '附件';
      docLink.innerHTML = mcIcon(isAssistant ? 'download' : 'file');
      const nameSpan = document.createElement('span');
      nameSpan.textContent = `${isAssistant ? '下载 ' : ''}${att.name || '附件'} (${formatBytes(att.size)})`;
      docLink.title = nameSpan.textContent;
      docLink.append(nameSpan);
      card.append(docLink);
    }

    if (isAssistant && (att.type === 'image' || att.type === 'video')) {
      const actions = document.createElement('div');
      actions.className = 'mc-media-actions';

      const dl = document.createElement('a');
      dl.className = 'button soft';
      dl.href = url;
      dl.download = att.name || `muse-${att.type}`;
      dl.innerHTML = `${mcIcon('download')}<span>下载</span>`;

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = att.savedGenerationId ? 'button soft is-saved' : 'button dark';
      saveBtn.disabled = Boolean(att.savedGenerationId);
      saveBtn.innerHTML = `${mcIcon(att.savedGenerationId ? 'check' : 'bookmark')}<span>${att.savedGenerationId ? '已存入记录' : '存入生成记录'}</span>`;
      saveBtn.addEventListener('click', async () => {
        if (!activeThread || saveBtn.disabled) return;
        saveBtn.disabled = true;
        try {
          const data = await apiJson(`api/muse-chat/threads/${activeThread.id}/save-generation`, {
            method: 'POST',
            body: { messageId: msg.id, attachmentId: att.id }
          });
          att.savedGenerationId = data.attachment?.savedGenerationId || data.generation?.id;
          saveBtn.className = 'button soft is-saved';
          saveBtn.innerHTML = `${mcIcon('check')}<span>已存入记录</span>`;
          toast('已存入生成记录，可在「创作台 -> 生成记录」查看或投稿。');
          onGenerationSaved?.(data.generation);
        } catch (err) {
          saveBtn.disabled = false;
          toast(err.message || '存入生成记录失败。');
        }
      });

      const refBtn = document.createElement('button');
      refBtn.type = 'button';
      refBtn.className = 'button soft';
      refBtn.innerHTML = `${mcIcon('image')}<span>作参考</span>`;
      refBtn.addEventListener('click', async () => {
        const controller = new AbortController();
        const epoch = session().epoch, seq = mountSeq, threadId = activeThread?.id;
        const current = () => mounted && !controller.signal.aborted && seq === mountSeq &&
          session().epoch === epoch && threadId === activeThread?.id;
        referenceDownloads.add(controller);
        refBtn.disabled = true;
        try {
          const resp = await fetch(url, { cache: 'no-store', signal: controller.signal });
          if (!resp.ok) throw new Error('读取媒体失败');
          const blob = await resp.blob();
          const file = new File([blob], att.name || `muse-ref.${att.type === 'video' ? 'mp4' : 'png'}`, {
            type: att.mime || blob.type || (att.type === 'video' ? 'video/mp4' : 'image/png')
          });
          if (current() && addFilesToPending([file])) toast('已添加到下一轮参考素材。');
        } catch (err) {
          if (current()) toast(err.message || '添加到参考素材失败。');
        } finally {
          referenceDownloads.delete(controller);
          refBtn.disabled = false;
        }
      });

      actions.append(dl, saveBtn, refBtn);
      card.append(actions);
    }

    return card;
  }

  function renderMessages({ preserveScroll = true } = {}) {
    if (!hostEl) return;
    const box = hostEl.querySelector('[data-mc-messages]');
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 90;
    box.replaceChildren();

    const msgs = activeThread?.messages || [];
    if (!msgs.length) {
      const empty = document.createElement('div');
      empty.className = 'mc-empty-chat';
      empty.innerHTML = `
        <div class="mc-empty-icon">${mcIcon('sparkles')}</div>
        <h4>直接与 Muse 对话创作</h4>
        <p>文字和参考素材原样送达 Muse，生成的图片、视频与文字说明原样回传。每个新对话自动轮询账号池，同一对话保持在同一线程内继续迭代。</p>
        <div class="mc-suggestions">
          <button type="button" data-mc-suggest="帮我生成一张电影感雨夜东京街头照片，35mm胶片质感，高画质，16:9。">雨夜东京胶片感生图</button>
          <button type="button" data-mc-suggest="生成一段 6 秒的镜头：清晨薄雾中的高山湖泊，微风拂过水面，自然光慢镜推进。">清晨高山湖泊视频</button>
          <button type="button" data-mc-suggest="先给我 3 个赛博茶室的视觉方案灵感，先用文字描述画面和光线细节。">先聊创意再出图</button>
        </div>`;
      box.append(empty);
      return;
    }

    for (const msg of msgs) {
      const row = document.createElement('article');
      row.className = `mc-msg is-${msg.role}`;

      const bubble = document.createElement('div');
      bubble.className = 'mc-bubble';

      if (msg.role === 'user') {
        if (msg.text) {
          const textEl = document.createElement('div');
          textEl.className = 'mc-user-text';
          textEl.textContent = msg.text;
          bubble.append(textEl);
        }
        if (msg.attachments?.length) {
          const grid = document.createElement('div');
          grid.className = 'mc-media-grid is-user';
          for (const att of msg.attachments) {
            grid.append(createAttachmentNode(msg, att, false));
          }
          bubble.append(grid);
        }
      } else {
        const isPending = msg.stage && !['completed', 'failed', 'cancelled'].includes(msg.stage);
        if (isPending) {
          const prog = document.createElement('div');
          prog.className = 'mc-progress';
          prog.innerHTML = `<span class="mc-pulse"></span><span>${esc(msg.progressText || STAGE_LABELS[msg.stage] || '正在处理…')}</span>`;
          bubble.append(prog);
        }
        if (msg.error) {
          const errBox = document.createElement('div');
          errBox.className = `mc-msg-error${msg.stage === 'cancelled' ? ' is-cancelled' : ''}`;
          errBox.textContent = msg.error;
          bubble.append(errBox);
        }
        if (msg.text) {
          const md = document.createElement('div');
          md.className = 'mc-markdown';
          md.append(renderSafeMarkdown(msg.text, toast));
          bubble.append(md);
        }
        if (msg.attachments?.length) {
          const grid = document.createElement('div');
          grid.className = 'mc-media-grid';
          for (const att of msg.attachments) {
            grid.append(createAttachmentNode(msg, att, true));
          }
          bubble.append(grid);
        }
        if (msg.stage === 'completed' && msg.usage) {
          const parts = [];
          if (msg.usage.images > 0) parts.push(`生图 ${msg.usage.images} 张`);
          if (msg.usage.videos > 0) {
            const videoAtts = (msg.attachments || []).filter(a => a.type === 'video');
            if (videoAtts.length > 0 && msg.usage.videos > videoAtts.length) {
              const allHaveDuration = videoAtts.every(a => Number.isFinite(a.duration) && a.duration > 0);
              if (allHaveDuration) {
                const totalSec = Math.round(videoAtts.reduce((sum, a) => sum + a.duration, 0));
                parts.push(`视频 ${msg.usage.videos} 个（${videoAtts.length} 段共 ${totalSec} 秒，每 10 秒计 1 个）`);
              } else {
                parts.push(`视频 ${msg.usage.videos} 个（${videoAtts.length} 段成片，每 10 秒计 1 个）`);
              }
            } else {
              parts.push(`视频 ${msg.usage.videos} 个`);
            }
          }
          const note = document.createElement('div');
          note.className = 'mc-usage-note';
          const hasFiles = msg.attachments?.some(att => att.type === 'document');
          note.textContent = parts.length ? `本轮消耗额度：${parts.join(' · ')}`
            : hasFiles ? '文件下载不扣图片或视频额度' : '纯文字回复（不扣额度）';
          bubble.append(note);

          const hiddenParts = [];
          if (msg.usage.hiddenImages > 0) hiddenParts.push(`${msg.usage.hiddenImages} 张图片`);
          if (msg.usage.hiddenVideos > 0) hiddenParts.push(`${msg.usage.hiddenVideos} 个视频`);
          if (hiddenParts.length) {
            const warn = document.createElement('div');
            warn.className = 'mc-hidden-warn';
            warn.textContent = `发送本轮时对应今日额度已为 0，已隐藏 ${hiddenParts.join(' 和 ')}。`;
            bubble.append(warn);
          }
        }
      }

      const meta = document.createElement('div');
      meta.className = 'mc-msg-time';
      meta.textContent = formatTime(msg.updatedAt || msg.createdAt);
      row.append(bubble, meta);
      box.append(row);
    }

    if (!preserveScroll || nearBottom) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function renderPendingFiles() {
    if (!hostEl) return;
    const strip = hostEl.querySelector('[data-mc-pending]');
    if (!strip) return;
    if (!pendingFiles.length) {
      strip.hidden = true;
      strip.replaceChildren();
      return;
    }
    strip.hidden = false;
    strip.replaceChildren();
    for (const item of pendingFiles) {
      const chip = document.createElement('div');
      chip.className = `mc-pending-item is-${item.type}`;
      if (item.type === 'image' && item.url) {
        const img = document.createElement('img');
        img.src = item.url;
        img.alt = item.file.name;
        chip.append(img);
      } else {
        const iconSpan = document.createElement('span');
        iconSpan.className = 'mc-pending-icon';
        iconSpan.innerHTML = mcIcon('file');
        chip.append(iconSpan);
      }
      const info = document.createElement('div');
      info.className = 'mc-pending-info';
      const nameEl = document.createElement('strong');
      nameEl.textContent = item.file.name;
      const sizeEl = document.createElement('span');
      sizeEl.textContent = formatBytes(item.file.size);
      info.append(nameEl, sizeEl);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'mc-pending-remove';
      rmBtn.setAttribute('aria-label', `移除 ${item.file.name}`);
      rmBtn.innerHTML = mcIcon('x');
      rmBtn.addEventListener('click', () => {
        if (item.url) URL.revokeObjectURL(item.url);
        pendingFiles = pendingFiles.filter(p => p.id !== item.id);
        renderPendingFiles();
        updateComposerControls();
      });

      chip.append(info, rmBtn);
      strip.append(chip);
    }
  }

  function updateComposerControls() {
    if (!hostEl) return;
    const bannerEl = hostEl.querySelector('[data-mc-banner]');
    const sendBtn = hostEl.querySelector('[data-mc-send]');
    const cancelBtn = hostEl.querySelector('[data-mc-cancel]');
    const attachBtn = hostEl.querySelector('[data-mc-attach]');
    const textarea = hostEl.querySelector('[data-mc-input]');
    const countEl = hostEl.querySelector('[data-mc-file-count]');

    const isRunning = activeThread?.status === 'running';
    const isUnavailable = activeThread?.status === 'account_unavailable';
    const bothZero = isQuotaBothZero();
    const { user } = session();
    const serviceBlocked = !statusData?.enabled && user?.role !== 'admin';
    const noAccount = !activeThread?.bound && statusData && !statusData.hasAccounts;

    if (bannerEl) {
      if (isUnavailable) {
        bannerEl.hidden = false;
        bannerEl.className = 'mc-banner warn';
        bannerEl.innerHTML = `<span>${esc(activeThread.unavailableReason || '该对话原绑定的 Muse 账号已不可用，无法继续在原上下文发送。')}</span><button type="button" class="button dark" data-mc-new-thread>新开对话继续</button>`;
      } else if (serviceBlocked) {
        bannerEl.hidden = false;
        bannerEl.className = 'mc-banner warn';
        bannerEl.innerHTML = '<span>管理员尚未开启 Muse 对话服务。</span>';
      } else if (noAccount) {
        bannerEl.hidden = false;
        bannerEl.className = 'mc-banner warn';
        if (statusData?.allAccountsQuotaExhausted) {
          bannerEl.innerHTML = `<span>账号池中可用 Muse 账号的官网额度均已耗尽，请${user?.role === 'admin' ? '点击右上方「账号池」补充账号或重新检测额度' : '稍后重试或联系管理员处理'}。</span>`;
        } else {
          bannerEl.innerHTML = `<span>账号池暂无可用 Muse 账号，请${user?.role === 'admin' ? '点击右上方「账号池」导入 Cookie' : '联系管理员添加账号'}。</span>`;
        }
      } else {
        const qWarn = quotaWarningText();
        if (qWarn) {
          bannerEl.hidden = false;
          bannerEl.className = `mc-banner ${bothZero ? 'warn' : 'info'}`;
          bannerEl.textContent = qWarn;
        } else {
          bannerEl.hidden = true;
          bannerEl.replaceChildren();
        }
      }
    }

    if (countEl) {
      countEl.textContent = pendingFiles.length ? `已附 ${pendingFiles.length}/${MAX_FILES} 个素材` : '格式以 Muse 支持为准，单文件 ≤40 MB，视频 ≤120 秒';
    }

    const blocked = isUnavailable || serviceBlocked || noAccount || bothZero;
    if (textarea) textarea.disabled = Boolean(isUnavailable || serviceBlocked);
    if (attachBtn) attachBtn.disabled = Boolean(isRunning || blocked || sending);
    if (sendBtn) {
      sendBtn.hidden = Boolean(isRunning);
      sendBtn.disabled = Boolean(sending || blocked || isRunning);
    }
    if (cancelBtn) {
      cancelBtn.hidden = !isRunning;
      cancelBtn.disabled = !isRunning;
    }
  }

  function schedulePoll() {
    clearPoll();
    if (!mounted || !activeThread || activeThread.status !== 'running') return;
    const pollThreadId = activeThread.id;
    const knownVersion = activeThread.version;
    const epoch = session().epoch;
    pollTimer = setTimeout(async () => {
      if (!mounted || activeThread?.id !== pollThreadId || session().epoch !== epoch) return;
      try {
        const data = await apiJson(`api/muse-chat/threads/${pollThreadId}?version=${knownVersion}`);
        if (!mounted || activeThread?.id !== pollThreadId || session().epoch !== epoch) return;
        if (data.quota && statusData) {
          statusData.quota = data.quota;
          renderQuotaCard();
        }
        if (data.thread) {
          activeThread = data.thread;
          upsertThreadSummary(activeThread);
          renderThreadList();
          renderHeader();
          renderMessages({ preserveScroll: true });
          updateComposerControls();
        }
      } catch {
        // Keep retrying during transient hiccups while active thread is running.
      }
      if (mounted && activeThread?.id === pollThreadId && activeThread.status === 'running') {
        schedulePoll();
      }
    }, POLL_MS);
  }

  async function selectThread(threadId, { resetScroll = false } = {}) {
    cancelReferenceDownloads();
    const seq = ++mountSeq;
    clearPoll();
    try {
      const data = await apiJson(`api/muse-chat/threads/${threadId}`);
      if (!mounted || seq !== mountSeq) return;
      activeThread = data.thread;
      if (data.quota && statusData) statusData.quota = data.quota;
      upsertThreadSummary(activeThread);
      drawerOpen = false;
      hostEl?.querySelector('.mc-shell')?.classList.remove('drawer-open');
      syncUrlHash(activeThread.id);
      renderQuotaCard();
      renderThreadList();
      renderHeader();
      renderMessages({ preserveScroll: !resetScroll });
      updateComposerControls();
      schedulePoll();
    } catch (err) {
      if (!mounted || seq !== mountSeq) return;
      toast(err.message || '加载对话失败。');
    }
  }

  async function createNewThread({ switchTo = true } = {}) {
    if (switchTo) cancelReferenceDownloads();
    const seq = switchTo ? ++mountSeq : mountSeq;
    try {
      const data = await apiJson('api/muse-chat/threads', { method: 'POST', body: {} });
      const created = data.thread;
      if (!mounted) return null;
      upsertThreadSummary(created);
      if (switchTo && seq === mountSeq) {
        activeThread = created;
        clearPoll();
        drawerOpen = false;
        hostEl?.querySelector('.mc-shell')?.classList.remove('drawer-open');
        syncUrlHash(created.id);
        renderThreadList();
        renderHeader();
        renderMessages({ preserveScroll: false });
        updateComposerControls();
        hostEl?.querySelector('[data-mc-input]')?.focus();
      } else {
        renderThreadList();
      }
      return created;
    } catch (err) {
      toast(err.message || '新建对话失败。');
      return null;
    }
  }

  async function handleSend() {
    if (sending || !hostEl) return;
    const textarea = hostEl.querySelector('[data-mc-input]');
    const text = textarea ? textarea.value : draftText;
    if (!text.trim() && !pendingFiles.length) {
      toast('请输入消息内容或至少附带 1 个参考素材。');
      textarea?.focus();
      return;
    }
    if (text.length > MAX_PROMPT_CHARS) {
      toast(`消息文本不能超过 ${MAX_PROMPT_CHARS} 字符。`);
      return;
    }

    sending = true;
    const filesSnapshot = pendingFiles.slice();
    let selection = mountSeq;
    updateComposerControls();
    try {
      let targetThread = activeThread;
      if (!targetThread) {
        const creation = createNewThread({ switchTo: true });
        selection = mountSeq;
        targetThread = await creation;
        if (!targetThread) return;
      }
      if (targetThread.status === 'running') {
        toast('上一轮回复尚未完成，请稍候或先停止。');
        return;
      }

      let resp;
      if (filesSnapshot.length) {
        const fd = new FormData();
        fd.append('metadata', JSON.stringify({ text }));
        for (const item of filesSnapshot) {
          fd.append('files', item.file, item.file.name);
        }
        resp = await apiForm(`api/muse-chat/threads/${targetThread.id}/messages`, fd);
      } else {
        resp = await apiJson(`api/muse-chat/threads/${targetThread.id}/messages`, {
          method: 'POST',
          body: { text }
        });
      }

      if (!mounted) return;
      upsertThreadSummary(resp.thread);
      renderThreadList();
      if (activeThread?.id !== targetThread.id) return;
      if (selection === mountSeq) {
        if (textarea?.value === text) {
          draftText = '';
          textarea.value = '';
          textarea.style.height = 'auto';
        }
        pendingFiles = pendingFiles.filter(item => {
          if (!filesSnapshot.includes(item)) return true;
          if (item.url) URL.revokeObjectURL(item.url);
          return false;
        });
        renderPendingFiles();
      }
      if (resp.quota && statusData) statusData.quota = resp.quota;
      if (resp.thread?.version >= activeThread.version) activeThread = resp.thread;
      renderQuotaCard();
      renderHeader();
      renderMessages({ preserveScroll: false });
      updateComposerControls();
      schedulePoll();
    } catch (err) {
      if (err.code === 'quota_exhausted' || err.status === 429) {
        void refreshStatusOnly();
      }
      toast(err.message || '发送失败，请重试。');
    } finally {
      sending = false;
      updateComposerControls();
    }
  }

  async function refreshStatusOnly() {
    try {
      const s = await apiJson('api/muse-chat/status');
      if (!mounted) return;
      statusData = s;
      renderQuotaCard();
      updateComposerControls();
    } catch {
      // Ignore refresh failures.
    }
  }

  async function handleCancel() {
    if (!activeThread || activeThread.status !== 'running') return;
    try {
      await apiJson(`api/muse-chat/threads/${activeThread.id}/cancel`, { method: 'POST', body: {} });
      toast('正在停止本轮生成…');
    } catch (err) {
      toast(err.message || '停止失败。');
    }
  }

  function renderShell() {
    if (!hostEl) return;
    hostEl.innerHTML = `<div class="mc-shell">
      <div class="mc-backdrop" data-mc-close-drawer></div>
      <aside class="mc-sidebar" aria-label="Muse 对话列表">
        <div class="mc-sidebar-top">
          <button type="button" class="button dark mc-new-btn" data-mc-new-thread>${mcIcon('plus')}<span>新建对话</span></button>
          <div class="mc-quota-card" data-mc-quota></div>
        </div>
        <div class="mc-thread-list" data-mc-threads></div>
      </aside>
      <section class="mc-main" aria-label="Muse 对话窗口">
        <header class="mc-header" data-mc-header></header>
        <div class="mc-messages" data-mc-messages></div>
        <div class="mc-banner" data-mc-banner hidden></div>
        <div class="mc-composer">
          <div class="mc-pending-files" data-mc-pending hidden></div>
          <div class="mc-composer-box">
            <textarea rows="2" maxlength="${MAX_PROMPT_CHARS}" placeholder="向 Muse 发送消息，也可以粘贴或拖入参考文件…（Enter 发送，Shift+Enter 换行）" data-mc-input></textarea>
            <div class="mc-composer-bar">
              <div class="mc-composer-left">
                <input type="file" hidden multiple data-mc-file-input>
                <button type="button" class="button soft mc-attach-btn" data-mc-attach>${mcIcon('paperclip')}<span>添加参考素材</span></button>
                <span class="mc-file-hint" data-mc-file-count></span>
              </div>
              <div class="mc-composer-right">
                <button type="button" class="button dark mc-send-btn" data-mc-send>${mcIcon('send')}<span>发送</span></button>
                <button type="button" class="button soft mc-cancel-btn" data-mc-cancel hidden>${mcIcon('stop')}<span>停止生成</span></button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>`;

    const shell = hostEl.querySelector('.mc-shell');
    const textarea = hostEl.querySelector('[data-mc-input]');
    const fileInput = hostEl.querySelector('[data-mc-file-input]');
    const composer = hostEl.querySelector('.mc-composer');

    if (textarea && draftText) textarea.value = draftText;

    textarea?.addEventListener('input', () => {
      draftText = textarea.value;
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(180, textarea.scrollHeight)}px`;
    });

    textarea?.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void handleSend();
      }
    });

    textarea?.addEventListener('paste', event => {
      const items = event.clipboardData?.items;
      if (!items) return;
      const files = [];
      for (const item of items) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length) addFilesToPending(files);
    });

    fileInput?.addEventListener('change', () => {
      if (fileInput.files?.length) addFilesToPending(fileInput.files);
      fileInput.value = '';
    });

    composer?.addEventListener('dragover', event => {
      event.preventDefault();
      composer.classList.add('is-dragover');
    });
    composer?.addEventListener('dragleave', event => {
      if (!composer.contains(event.relatedTarget)) composer.classList.remove('is-dragover');
    });
    composer?.addEventListener('drop', event => {
      event.preventDefault();
      composer.classList.remove('is-dragover');
      if (event.dataTransfer?.files?.length) addFilesToPending(event.dataTransfer.files);
    });

    shell?.addEventListener('click', async event => {
      const btn = event.target.closest('button');
      if (event.target.closest('[data-mc-close-drawer]')) {
        drawerOpen = false;
        shell.classList.remove('drawer-open');
        return;
      }
      if (!btn) return;
      if (btn.matches('[data-mc-toggle-drawer]')) {
        drawerOpen = !drawerOpen;
        shell.classList.toggle('drawer-open', drawerOpen);
        return;
      }
      if (btn.matches('[data-mc-new-thread]')) {
        void createNewThread({ switchTo: true });
        return;
      }
      if (btn.matches('[data-mc-attach]')) {
        fileInput?.click();
        return;
      }
      if (btn.matches('[data-mc-send]')) {
        void handleSend();
        return;
      }
      if (btn.matches('[data-mc-cancel]')) {
        void handleCancel();
        return;
      }
      if (btn.matches('[data-mc-admin-settings]')) {
        void openSettings();
        return;
      }
      if (btn.matches('[data-mc-admin-accounts]')) {
        void openAccounts();
        return;
      }
      if (btn.matches('[data-mc-suggest]') && textarea) {
        textarea.value = btn.dataset.mcSuggest || '';
        draftText = textarea.value;
        textarea.focus();
        return;
      }
      if (btn.dataset.mcSelect) {
        void selectThread(btn.dataset.mcSelect, { resetScroll: true });
        return;
      }
      if (btn.dataset.mcRename) {
        renamingThreadId = btn.dataset.mcRename;
        renderThreadList();
        return;
      }
      if (btn.matches('[data-mc-rename-cancel]')) {
        renamingThreadId = null;
        renderThreadList();
        return;
      }
      if (btn.dataset.mcDelete) {
        const targetId = btn.dataset.mcDelete;
        const ok = await confirmAction({
          title: '删除这段 Muse 对话？',
          description: '如需留用对话中生成的图片和视频，请先存入生成记录或下载保存。',
          label: '确认删除'
        });
        if (!ok || !mounted) return;
        try {
          await apiJson(`api/muse-chat/threads/${targetId}`, { method: 'DELETE' });
          threads = threads.filter(t => t.id !== targetId);
          if (activeThread?.id === targetId) {
            clearPoll();
            activeThread = null;
            if (threads.length) {
              await selectThread(threads[0].id, { resetScroll: true });
              return;
            }
            syncUrlHash(null);
            renderHeader();
            renderMessages({ preserveScroll: false });
            updateComposerControls();
          }
          renderThreadList();
          toast('对话已删除');
        } catch (err) {
          toast(err.message || '删除对话失败。');
        }
      }
    });

    shell?.addEventListener('submit', async event => {
      const form = event.target.closest('[data-mc-rename-form]');
      if (!form) return;
      event.preventDefault();
      const targetId = form.dataset.mcRenameForm;
      const newTitle = form.elements.title.value.trim();
      if (!newTitle) return;
      try {
        const data = await apiJson(`api/muse-chat/threads/${targetId}`, {
          method: 'PATCH',
          body: { title: newTitle }
        });
        renamingThreadId = null;
        if (activeThread?.id === targetId) activeThread = data.thread;
        upsertThreadSummary(data.thread);
        renderThreadList();
        renderHeader();
      } catch (err) {
        toast(err.message || '重命名失败。');
      }
    });

    renderQuotaCard();
    renderThreadList();
    renderHeader();
    renderMessages({ preserveScroll: false });
    renderPendingFiles();
    updateComposerControls();
  }

  async function mount(host, { threadId = null } = {}) {
    if (!host) return;
    hostEl = host;
    mounted = true;
    clearPoll();
    const seq = ++mountSeq;
    const { user, epoch } = session();

    if (!user) {
      hostEl.innerHTML = `<div class="page-wrap"><div class="page-empty">${navIcon('message-square')}<h3>登录后使用 Muse 对话</h3><p>直接向 Muse 发送文字与参考文件，生成记录会自动保存在你的私有对话空间中。</p><button type="button" class="button dark" data-mc-login>登录 / 注册</button></div></div>`;
      hostEl.querySelector('[data-mc-login]')?.addEventListener('click', () => login?.());
      return;
    }

    hostEl.innerHTML = '<div class="mc-loading"><p class="page-loading">正在加载 Muse 对话…</p></div>';
    try {
      const [s, listRes] = await Promise.all([
        apiJson('api/muse-chat/status'),
        apiJson('api/muse-chat/threads')
      ]);
      if (!mounted || seq !== mountSeq || session().epoch !== epoch) return;
      statusData = s;
      threads = Array.isArray(listRes.threads) ? listRes.threads : [];

      if (!s.enabled && user.role !== 'admin') {
        hostEl.innerHTML = `<div class="page-wrap"><div class="page-empty">${mcIcon('sliders')}<h3>Muse 对话暂未开启</h3><p>管理员尚未开放此功能，你可以先在画廊探索提示词灵感或前往创作台。</p></div></div>`;
        return;
      }

      const pickId = threadId && threads.some(t => t.id === threadId)
        ? threadId
        : (activeThread && threads.some(t => t.id === activeThread.id) ? activeThread.id : threads[0]?.id || null);

      activeThread = null;
      renderShell();
      if (pickId) {
        await selectThread(pickId, { resetScroll: true });
      } else {
        syncUrlHash(null);
      }
    } catch (err) {
      if (!mounted || seq !== mountSeq) return;
      hostEl.innerHTML = `<div class="page-wrap"><div class="page-empty"><h3>无法加载 Muse 对话</h3><p>${esc(err.message || '请稍后重试')}</p></div></div>`;
    }
  }

  function unmount() {
    mounted = false;
    cancelReferenceDownloads();
    mountSeq++;
    clearPoll();
    closeLightbox();
    renamingThreadId = null;
  }

  function dispose() {
    unmount();
    clearPendingFiles();
    statusData = null;
    threads = [];
    activeThread = null;
    draftText = '';
    hostEl = null;
  }

  async function openOperations(view) {
    const dialog = document.querySelector('#generation-settings');
    const { user, epoch } = session();
    if (!dialog || dialog.open || user?.role !== 'admin') return;
    const isMedia = view === 'media';
    const filterKey = isMedia ? 'type' : 'status';
    const filters = isMedia ? { image: '图片', video: '视频' } : RUN_LABELS;
    const title = isMedia ? 'Muse 媒体库' : 'Muse 运行记录';
    const endpoint = `api/admin/muse-chat/${view}`;
    let request = 0;
    let page = 1;
    dialog.classList.add('mc-admin-dialog');
    dialog.addEventListener('close', () => {
      dialog.classList.remove('mc-admin-dialog');
      dialog.replaceChildren();
    }, { once: true });
    dialog.innerHTML = `<div class="mini-form mc-admin-modal">
      <button type="button" class="icon-button close" data-close="generation-settings" aria-label="关闭">${navIcon('x')}</button>
      <h2 id="generation-settings-title">${title}</h2>
      <div class="mc-library-toolbar">
        <label class="field">${isMedia ? '媒体类型' : '运行状态'}<select data-mc-operation-filter>
          <option value="">全部</option>${Object.entries(filters).map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}
        </select></label>
        <label class="field">每页显示<select data-mc-page-size>
          <option value="6" selected>6 条</option>
          <option value="12">12 条</option>
          <option value="24">24 条</option>
          <option value="48">48 条</option>
        </select></label>
        <button type="button" class="button soft" data-mc-refresh>${mcIcon('refresh')}刷新</button>
      </div>
      <p class="generation-help" role="status" data-mc-operation-status></p>
      <ul class="${isMedia ? 'mc-library-media' : 'mc-library-runs'}" data-mc-operation-list></ul>
      <div class="mc-library-pager" aria-label="分页" role="group" hidden>
        <button type="button" class="button soft" data-mc-page="-1">上一页</button>
        <span data-mc-page-label></span>
        <button type="button" class="button soft" data-mc-page="1">下一页</button>
      </div>
    </div>`;

    const alive = () => dialog.open && dialog.contains(list) && session().epoch === epoch;
    const list = dialog.querySelector('[data-mc-operation-list]');
    const filter = dialog.querySelector('[data-mc-operation-filter]');
    const pageSizeSelect = dialog.querySelector('[data-mc-page-size]');
    const status = dialog.querySelector('[data-mc-operation-status]');
    const pager = dialog.querySelector('.mc-library-pager');
    const previous = pager.querySelector('[data-mc-page="-1"]');
    const next = pager.querySelector('[data-mc-page="1"]');

    function renderRun(item) {
      const spent = item.finishedAt == null ? '—' : `${Math.round(Math.max(0, item.finishedAt - item.startedAt) / 1000)} 秒`;
      const deletion = item.kind === 'thread_delete';
      const label = deletion ? `官网会话删除 · ${RUN_LABELS[item.status]}` : RUN_LABELS[item.status];
      return `<li class="mc-library-card">
        <div class="mc-library-heading"><strong>${esc(label)}</strong><time datetime="${new Date(item.startedAt).toISOString()}">${esc(RUN_DATE.format(item.startedAt))}</time></div>
        <dl><div><dt>用户 ID</dt><dd>${esc(item.userId)}</dd></div><div><dt>Muse 账号</dt><dd>${esc(item.accountLabel || '—')}</dd></div>
        <div><dt>耗时</dt><dd>${spent}</dd></div>${deletion ? `<div><dt>站内会话 ID</dt><dd>${esc(item.threadId)}</dd></div>
        ${item.remoteThreadId ? `<div><dt>官网会话 ID</dt><dd>${esc(item.remoteThreadId)}</dd></div>` : ''}`
          : `<div><dt>出件</dt><dd>${item.images} 张图${Number.isInteger(item.videoCount) ? ' / ' + item.videoCount + ' 段视频' : ''}</dd></div>
          <div><dt>视频额度</dt><dd>${item.videos} 个</dd></div>`}</dl>
        ${item.reason ? `<p class="mc-library-reason">${esc(item.reason)}</p>` : ''}
      </li>`;
    }

    function renderMedia(item) {
      const url = esc(apiUrl(`${endpoint}/${encodeURIComponent(item.id)}`));
      const name = esc(item.name || item.id);
      const preview = item.type === 'video'
        ? `<video src="${url}" controls preload="none" playsinline aria-label="${name}"></video>`
        : `<a href="${url}" target="_blank" rel="noopener"><img src="${url}" loading="lazy" alt="${name}"></a>`;
      return `<li class="mc-library-card">
        <div class="mc-library-preview">${preview}</div>
        <div class="mc-library-heading"><strong>${name}</strong><span>${formatBytes(item.size)}</span></div>
        <p class="mc-library-meta">${esc(item.userId)} · ${esc(RUN_DATE.format(item.startedAt))}</p>
        <div class="mc-library-actions"><a class="button soft" href="${url}" download="${name}">${mcIcon('download')}下载</a>
        ${item.inUse ? '<span>对话使用中</span>' : `<button class="button soft" type="button" data-mc-remove-media="${esc(item.id)}">删除文件</button>`}</div>
      </li>`;
    }

    async function load(requestedPage) {
      const seq = ++request;
      const params = new URLSearchParams({ page: requestedPage, pageSize: pageSizeSelect.value, [filterKey]: filter.value });
      status.textContent = '正在加载…';
      list.setAttribute('aria-busy', 'true');
      previous.disabled = next.disabled = true;
      try {
        const data = await apiJson(`${endpoint}?${params}`);
        if (!alive() || seq !== request) return;
        page = data.page;
        list.innerHTML = data.items.map(isMedia ? renderMedia : renderRun).join('');
        status.textContent = data.total ? `共 ${data.total} ${isMedia ? '个文件' : '条记录'}` : (isMedia ? '暂无生成媒体。' : '暂无运行记录。');
        pager.hidden = data.pages <= 1;
        pager.querySelector('[data-mc-page-label]').textContent = `第 ${page} / ${data.pages} 页`;
        previous.disabled = page <= 1;
        next.disabled = page >= data.pages;
      } catch (error) {
        if (!alive() || seq !== request) return;
        list.replaceChildren();
        pager.hidden = true;
        status.textContent = error.message;
      } finally {
        if (alive() && seq === request) list.removeAttribute('aria-busy');
      }
    }

    filter.addEventListener('change', () => void load(1));
    pageSizeSelect.addEventListener('change', () => void load(1));
    dialog.querySelector('[data-mc-refresh]').addEventListener('click', () => void load(page));
    previous.addEventListener('click', () => void load(page - 1));
    next.addEventListener('click', () => void load(page + 1));
    if (isMedia) list.addEventListener('click', async event => {
      const button = event.target.closest('[data-mc-remove-media]');
      if (!button) return;
      const ok = await confirmAction({
        title: '删除这个生成文件？',
        description: '服务器上保留的文件将被永久删除。创作台里已另存的生成记录仍可访问。',
        label: '确认删除'
      });
      if (!ok || !alive()) return;
      try {
        await apiJson(`${endpoint}/${encodeURIComponent(button.dataset.mcRemoveMedia)}`, { method: 'DELETE' });
        if (alive()) {
          toast('文件已删除');
          await load(page);
        }
      } catch (error) {
        if (alive()) toast(error.message);
      }
    });
    dialog.showModal();
    await load(1);
  }

  // ===== 管理员弹窗：服务与额度 =====
  async function openSettings() {
    const dialog = document.querySelector('#generation-settings');
    const { user, epoch } = session();
    if (!dialog || dialog.open || user?.role !== 'admin') return;

    dialog.classList.add('mc-admin-dialog');
    dialog.addEventListener('close', () => dialog.classList.remove('mc-admin-dialog'), { once: true });

    dialog.innerHTML = `<div class="mini-form mc-admin-modal">
      <button type="button" class="icon-button close" data-close="generation-settings" aria-label="关闭">${navIcon('x')}</button>
      <p class="eyebrow">MUSE CHAT ADMIN</p>
      <h2 id="generation-settings-title">Muse 对话服务与额度</h2>
      <p class="generation-help" data-mc-admin-summary>正在读取配置…</p>

      <form class="mc-admin-section" data-mc-cfg-form>
        <h3>服务开关与超时</h3>
        <label class="mc-switch"><input type="checkbox" name="enabled" disabled><span>向所有已登录用户启用「Muse 对话」入口</span></label>
        <div class="mc-admin-row">
          <label class="field">单轮生成超时（秒，60–900）<input type="number" name="turnTimeoutSec" min="60" max="900" step="1" required disabled></label>
          <button type="submit" class="button dark" disabled>保存服务设置</button>
        </div>
        <p class="auth-feedback" role="status" data-mc-cfg-status></p>
      </form>

      <form class="mc-admin-section" data-mc-quota-defaults-form>
        <h3>Muse 对话全局默认每日额度</h3>
        <p class="generation-help">独立于创作台额度，北京时间 0 点重置；纯文字对话不扣额度，视频按每 10 秒折算 1 个（含 0.5 秒容差）。保存后次日生效。</p>
        <div class="access-fields">
          <label class="field">每日生图上限（张）<input type="number" name="imageDaily" min="0" max="9007199254740991" step="1" required disabled></label>
          <label class="field">每日视频上限（个）<input type="number" name="videoDaily" min="0" max="9007199254740991" step="1" required disabled></label>
        </div>
        <div class="access-actions">
          <button type="submit" class="button dark" disabled>保存默认额度</button>
        </div>
        <p class="auth-feedback" role="status" data-mc-quota-defaults-status></p>
      </form>

      <form class="mc-admin-section" data-mc-user-quota-form>
        <h3>单用户 Muse 额度覆盖</h3>
        <div class="mc-user-lookup">
          <label class="field">用户 ID<input name="userId" placeholder="user-xxxxxxxx-xxxx-..." required pattern="user-[0-9a-f-]{36}"></label>
          <button type="button" class="button soft" data-mc-user-lookup>查询</button>
        </div>
        <div class="access-fields">
          <label class="field">生图上限（张）<input type="number" name="imageDaily" min="0" max="9007199254740991" step="1" required></label>
          <label class="field">视频上限（个）<input type="number" name="videoDaily" min="0" max="9007199254740991" step="1" required></label>
        </div>
        <div class="access-actions">
          <button type="submit" class="button dark">保存用户额度</button>
          <button type="button" class="button soft" data-mc-user-reset>恢复全局默认</button>
        </div>
        <p class="auth-feedback" role="status" data-mc-user-quota-status></p>
      </form>
    </div>`;
    dialog.showModal();

    const alive = () => dialog.isConnected && dialog.open && session().epoch === epoch;
    const q = sel => dialog.querySelector(sel);

    try {
      const [cfgRes, quotaRes] = await Promise.all([
        apiJson('api/admin/muse-chat/config'),
        apiJson('api/admin/muse-chat/quota/defaults')
      ]);
      if (!alive()) return;

      q('[data-mc-admin-summary]').textContent =
        `共享并发上限：总计 ${cfgRes.scheduler?.total ?? 1} / 单用户 ${cfgRes.scheduler?.perUser ?? 1}（在「通用生成服务 → 额度与并发管理」调节）· 账号池健康 ${cfgRes.stats?.healthy ?? 0} / 启用 ${cfgRes.stats?.enabled ?? 0}`;

      const cfgForm = q('[data-mc-cfg-form]');
      cfgForm.elements.enabled.checked = Boolean(cfgRes.config?.enabled);
      cfgForm.elements.turnTimeoutSec.value = cfgRes.config?.turnTimeoutSec ?? 480;
      cfgForm.elements.enabled.disabled = cfgForm.elements.turnTimeoutSec.disabled = cfgForm.querySelector('[type="submit"]').disabled = false;

      const defaultsForm = q('[data-mc-quota-defaults-form]');
      const showQuotaDefaults = d => {
        const hasPending = d.effectiveDate && d.pendingImageDaily !== null && d.pendingImageDaily !== undefined;
        defaultsForm.elements.imageDaily.value = hasPending ? d.pendingImageDaily : d.imageDaily;
        defaultsForm.elements.videoDaily.value = hasPending ? d.pendingVideoDaily : d.videoDaily;
        defaultsForm.elements.imageDaily.disabled = defaultsForm.elements.videoDaily.disabled = defaultsForm.querySelector('[type="submit"]').disabled = false;
        q('[data-mc-quota-defaults-status]').textContent = hasPending
          ? `待生效：${d.effectiveDate} 起生图 ${d.pendingImageDaily} 张、视频 ${d.pendingVideoDaily} 个；今日仍为生图 ${d.imageDaily} 张、视频 ${d.videoDaily} 个。`
          : `当前生效：生图 ${d.imageDaily} 张/天、视频 ${d.videoDaily} 个/天。`;
      };
      showQuotaDefaults(quotaRes);

      cfgForm.addEventListener('submit', async event => {
        event.preventDefault();
        const st = q('[data-mc-cfg-status]');
        const btn = cfgForm.querySelector('[type="submit"]');
        btn.disabled = true;
        st.textContent = '正在保存服务设置…';
        try {
          const saved = await apiJson('api/admin/muse-chat/config', {
            method: 'PUT',
            body: {
              enabled: cfgForm.elements.enabled.checked,
              turnTimeoutSec: cfgForm.elements.turnTimeoutSec.valueAsNumber
            }
          });
          if (!alive()) return;
          st.textContent = `已保存：Muse 对话已${saved.config.enabled ? '启用' : '停用'}，超时 ${saved.config.turnTimeoutSec} 秒。`;
          onConfigChanged?.();
          if (mounted) void refreshStatusOnly();
        } catch (err) {
          if (alive()) st.textContent = err.message || '保存失败。';
        } finally {
          if (alive()) btn.disabled = false;
        }
      });

      defaultsForm.addEventListener('submit', async event => {
        event.preventDefault();
        const st = q('[data-mc-quota-defaults-status]');
        const btn = defaultsForm.querySelector('[type="submit"]');
        btn.disabled = true;
        st.textContent = '正在保存默认额度…';
        try {
          const saved = await apiJson('api/admin/muse-chat/quota/defaults', {
            method: 'PUT',
            body: {
              imageDaily: defaultsForm.elements.imageDaily.valueAsNumber,
              videoDaily: defaultsForm.elements.videoDaily.valueAsNumber
            }
          });
          if (!alive()) return;
          showQuotaDefaults({
            imageDaily: saved.currentImageDaily,
            videoDaily: saved.currentVideoDaily,
            effectiveDate: saved.effectiveDate,
            pendingImageDaily: saved.imageDaily,
            pendingVideoDaily: saved.videoDaily
          });
          if (mounted) void refreshStatusOnly();
        } catch (err) {
          if (alive()) st.textContent = err.message || '保存失败。';
        } finally {
          if (alive()) btn.disabled = false;
        }
      });

      const userForm = q('[data-mc-user-quota-form]');
      const userStatus = q('[data-mc-user-quota-status]');
      q('[data-mc-user-lookup]').addEventListener('click', async () => {
        if (!userForm.elements.userId.reportValidity()) return;
        const uid = userForm.elements.userId.value.trim();
        userStatus.textContent = '正在查询用户额度…';
        try {
          const u = await apiJson(`api/admin/muse-chat/quota/${encodeURIComponent(uid)}`);
          if (!alive()) return;
          userForm.elements.imageDaily.value = u.imageDaily;
          userForm.elements.videoDaily.value = u.videoDaily;
          userStatus.textContent = u.exempt
            ? `管理员不限额度（今日已用生图 ${u.image?.used ?? 0} 张、视频 ${u.video?.used ?? 0} 个）。`
            : `${u.customLimits ? '自定义额度' : '跟随默认'}：今日生图已用 ${u.image?.used ?? 0}/${u.imageDaily}，视频已用 ${u.video?.used ?? 0}/${u.videoDaily}。`;
        } catch (err) {
          if (alive()) userStatus.textContent = err.message || '查询失败。';
        }
      });

      userForm.addEventListener('submit', async event => {
        event.preventDefault();
        const uid = userForm.elements.userId.value.trim();
        userStatus.textContent = '正在保存用户额度…';
        try {
          const u = await apiJson(`api/admin/muse-chat/quota/${encodeURIComponent(uid)}`, {
            method: 'PUT',
            body: {
              imageDaily: userForm.elements.imageDaily.valueAsNumber,
              videoDaily: userForm.elements.videoDaily.valueAsNumber
            }
          });
          if (!alive()) return;
          userStatus.textContent = `已保存 ${uid} 的 Muse 额度：生图 ${u.imageDaily} 张/天、视频 ${u.videoDaily} 个/天。`;
          if (uid === user.id && mounted) void refreshStatusOnly();
        } catch (err) {
          if (alive()) userStatus.textContent = err.message || '保存失败。';
        }
      });

      q('[data-mc-user-reset]').addEventListener('click', async () => {
        if (!userForm.elements.userId.reportValidity()) return;
        const uid = userForm.elements.userId.value.trim();
        userStatus.textContent = '正在恢复全局默认…';
        try {
          const u = await apiJson(`api/admin/muse-chat/quota/${encodeURIComponent(uid)}`, { method: 'DELETE' });
          if (!alive()) return;
          userForm.elements.imageDaily.value = u.imageDaily;
          userForm.elements.videoDaily.value = u.videoDaily;
          userStatus.textContent = `已将 ${uid} 恢复为跟随全局默认额度。`;
          if (uid === user.id && mounted) void refreshStatusOnly();
        } catch (err) {
          if (alive()) userStatus.textContent = err.message || '恢复失败。';
        }
      });
    } catch (err) {
      if (alive()) q('[data-mc-admin-summary]').textContent = err.message || '读取配置失败。';
    }
  }

  // ===== 管理员弹窗：Muse 账号池 =====
  async function openAccounts() {
    const dialog = document.querySelector('#generation-settings');
    const { user, epoch } = session();
    if (!dialog || dialog.open || user?.role !== 'admin') return;

    dialog.classList.add('mc-admin-dialog');
    dialog.addEventListener('close', () => dialog.classList.remove('mc-admin-dialog'), { once: true });

    dialog.innerHTML = `<div class="mini-form mc-admin-modal">
      <button type="button" class="icon-button close" data-close="generation-settings" aria-label="关闭">${navIcon('x')}</button>
      <p class="eyebrow">MUSE ACCOUNT POOL</p>
      <h2 id="generation-settings-title">Muse 账号池</h2>
      <div class="mc-pool-toolbar">
        <div class="mc-pool-stats" data-mc-pool-stats>正在读取账号池…</div>
        <div class="mc-pool-actions">
          <button type="button" class="button soft" data-mc-check-quota-all>${mcIcon('sparkles')}<span>检测全部额度</span></button>
          <button type="button" class="button soft" data-mc-keepalive-all>${mcIcon('refresh')}<span>全部保活</span></button>
        </div>
      </div>
      <div class="mc-pool-maintenance" data-mc-pool-maintenance></div>
      <p class="auth-feedback" role="status" data-mc-pool-feedback></p>

      <div class="mc-admin-section">
        <div class="mc-import-tabs" role="tablist">
          <button type="button" class="active" data-mc-import-tab="single">单条 Cookie</button>
          <button type="button" data-mc-import-tab="batch">批量文本</button>
          <button type="button" data-mc-import-tab="muse2api">导入 accounts.json</button>
        </div>

        <form class="mc-import-panel" data-mc-import-panel="single">
          <p class="generation-help">兼容本地浏览器扩展复制出的 Cookie 行（需包含 <code>hatch_sess</code>）。</p>
          <label class="field">账号标签（选填）<input name="label" maxlength="60" placeholder="例如：Muse-主号1"></label>
          <label class="field">Cookie 字符串<textarea name="cookieText" rows="3" placeholder="hatch_sess=...; hatch_vml=..." required></textarea></label>
          <button type="submit" class="button dark">导入单条账号</button>
        </form>

        <form class="mc-import-panel" data-mc-import-panel="batch" hidden>
          <p class="generation-help">每行一条，支持 <code>标签|Cookie字符串</code> 或纯 Cookie 字符串。</p>
          <label class="field">批量 Cookie<textarea name="batchText" rows="4" placeholder="一号|hatch_sess=...\n二号|hatch_sess=..." required></textarea></label>
          <button type="submit" class="button dark">批量导入</button>
        </form>

        <form class="mc-import-panel" data-mc-import-panel="muse2api" hidden>
          <p class="mc-warn-box">提示：如账号曾用于其他端，导入后请停止旧端调度，避免双端共用同一 Cookie 导致会话轮换失效。</p>
          <label class="field">选择 accounts.json 备份文件<input type="file" accept=".json,application/json" data-mc-json-file></label>
          <label class="field">或粘贴 accounts.json 内容<textarea name="payloadText" rows="4" placeholder='{"accounts":[...]}' required></textarea></label>
          <button type="submit" class="button dark">导入 JSON 账号</button>
        </form>
      </div>

      <div class="mc-account-list" data-mc-account-list></div>
    </div>`;
    dialog.showModal();

    const alive = () => dialog.isConnected && dialog.open && session().epoch === epoch;
    const q = sel => dialog.querySelector(sel);
    const feedbackEl = q('[data-mc-pool-feedback]');
    let poolAccounts = [];
    let lastMaintenance = null;

    function formatIntervalLabel(sec, fallback) {
      const n = Number(sec || 0);
      if (!n) return fallback;
      if (n % 3600 === 0) return `${n / 3600} 小时`;
      if (n >= 60) return `${Math.round(n / 60)} 分钟`;
      return `${n} 秒`;
    }

    function renderMaintenance(m) {
      const el = q('[data-mc-pool-maintenance]');
      if (!el) return;
      if (!m) {
        el.innerHTML = '';
        return;
      }
      const kaEvery = formatIntervalLabel(m.keepaliveIntervalSec, '30 分钟');
      const kaLast = m.lastAutoKeepaliveAt ? ` · 上次 ${esc(formatTime(m.lastAutoKeepaliveAt * 1000))}` : '';
      const qUsed = formatIntervalLabel(m.quotaUsedRecheckSec, '30 分钟');
      const qExhausted = formatIntervalLabel(m.quotaExhaustedRecheckSec, '2 小时');
      const qStale = formatIntervalLabel(m.quotaStaleRecheckSec, '6 小时');
      const qLast = m.lastAutoQuotaCheckAt ? ` · 上次 ${esc(formatTime(m.lastAutoQuotaCheckAt * 1000))}` : '';
      el.innerHTML =
        `<span>自动保活：每 ${esc(kaEvery)}（空闲账号${kaLast}）</span>` +
        `<span>自动刷新额度：按需空闲刷新（使用后 ${esc(qUsed)} / 耗尽后 ${esc(qExhausted)} / 空闲 ${esc(qStale)}${qLast}）</span>`;
    }

    function renderAccountQuota(acc) {
      const qInfo = acc.quota;
      if (qInfo && typeof qInfo.weeklyUsedPct === 'number') {
        const pct = Math.max(0, Math.min(100, Number(qInfo.weeklyUsedPct)));
        const full = pct >= 100 || acc.quotaExhausted;
        const metaParts = [];
        if (qInfo.weeklyReset) metaParts.push(`重置：${esc(qInfo.weeklyReset)}`);
        if (qInfo.checkedAt) metaParts.push(`检测于 ${esc(formatTime(qInfo.checkedAt * 1000))}`);
        const hasExtra = typeof qInfo.extraUsedPct === 'number' || Boolean(qInfo.extraLeft);
        const extraText = hasExtra
          ? `额外额度：已用 ${esc(qInfo.extraUsedPct ?? 0)}%${qInfo.extraLeft ? `（${esc(qInfo.extraLeft)}）` : ''}${qInfo.extraExpires === 'never' ? ' · 从不过期' : ''}`
          : '';
        return `<div class="mc-account-quota">
          <div class="mc-account-quota-head">
            <span>${esc(qInfo.plan || '官网额度')}</span>
            <strong>周额度已用 ${esc(pct)}%${acc.quotaExhausted ? '（已耗尽）' : ''}</strong>
          </div>
          <div class="mc-account-quota-bar"><span class="${full ? 'is-full' : ''}" style="width:${pct}%"></span></div>
          ${metaParts.length ? `<div class="mc-account-quota-meta">${metaParts.join(' · ')}</div>` : ''}
          ${extraText ? `<div class="mc-account-quota-extra">${extraText}</div>` : ''}
        </div>`;
      }
      if (acc.quotaExhausted) {
        return '<div class="mc-account-quota is-warn"><div class="mc-account-quota-meta">运行时检测到官网额度已用尽，已自动暂停分配（可点击「检测额度」刷新）</div></div>';
      }
      return '<div class="mc-account-quota is-muted"><div class="mc-account-quota-meta">官网额度：尚未检测</div></div>';
    }

    function renderPool(accounts, stats, maintenance) {
      poolAccounts = accounts || [];
      if (maintenance) lastMaintenance = maintenance;
      renderMaintenance(lastMaintenance);
      const s = stats || {};
      q('[data-mc-pool-stats]').innerHTML =
        `<span>总数 <strong>${s.total ?? 0}</strong></span>` +
        `<span>启用 <strong>${s.enabled ?? 0}</strong></span>` +
        `<span>健康 <strong>${s.healthy ?? 0}</strong></span>` +
        `<span>额度耗尽 <strong>${s.quotaExhausted ?? 0}</strong></span>` +
        `<span>异常 <strong>${s.error ?? 0}</strong></span>` +
        `<span>临期 <strong>${s.expiring ?? 0}</strong></span>` +
        `<span>占用中 <strong>${s.busy ?? 0}</strong></span>`;

      const listEl = q('[data-mc-account-list]');
      if (!poolAccounts.length) {
        listEl.innerHTML = '<div class="mc-thread-empty">账号池为空，请在上方导入至少一个 Muse Cookie。</div>';
        return;
      }
      listEl.innerHTML = poolAccounts.map(acc => {
        const chip = !acc.enabled
          ? '<span class="status-chip">已停用</span>'
          : acc.busy
            ? '<span class="status-chip pending">占用中</span>'
            : acc.ok === false
              ? '<span class="status-chip rejected">异常</span>'
              : acc.quotaExhausted
                ? '<span class="status-chip pending">额度耗尽</span>'
                : acc.ok === true
                  ? '<span class="status-chip published">健康</span>'
                  : '<span class="status-chip role">待检测</span>';
        const expText = `${formatEpochSec(acc.expiresAt)}${acc.expiresEstimated ? '（估算）' : ''}`;
        const showNote = acc.note && !(acc.quota && typeof acc.quota.weeklyUsedPct === 'number' && /^周额度已用\s+\d+(?:\.\d+)?%/.test(acc.note));
        return `<div class="mc-account-card" data-acc-id="${esc(acc.id)}">
          <div class="mc-account-head">
            <div><strong>${esc(acc.label)}</strong> <code>${esc(acc.id)}</code></div>
            ${chip}
          </div>
          <div class="mc-account-meta">
            <span>使用 ${esc(acc.useCount)} 次</span>
            <span>Cookie ${esc(acc.cookieCount)} 项</span>
            <span>预计过期：${esc(expText)}</span>
            ${acc.lastUsed ? `<span>最近使用：${esc(formatTime(acc.lastUsed * 1000))}</span>` : ''}
          </div>
          ${renderAccountQuota(acc)}
          ${showNote ? `<p class="mc-account-note">${esc(acc.note)}</p>` : ''}
          <div class="mc-account-actions">
            <button type="button" class="button soft" data-acc-action="test" data-id="${esc(acc.id)}">浏览器测试</button>
            <button type="button" class="button soft" data-acc-action="quota" data-id="${esc(acc.id)}">检测额度</button>
            <button type="button" class="button soft" data-acc-action="keepalive" data-id="${esc(acc.id)}">保活</button>
            <button type="button" class="button soft" data-acc-action="toggle" data-id="${esc(acc.id)}">${acc.enabled ? '停用' : '启用'}</button>
            <button type="button" class="button soft" data-acc-action="rename" data-id="${esc(acc.id)}">重命名</button>
            <button type="button" class="button soft" data-acc-action="cookie" data-id="${esc(acc.id)}">更新 Cookie</button>
            <button type="button" class="button soft" data-acc-action="delete" data-id="${esc(acc.id)}">删除</button>
          </div>
          <div class="mc-inline-edit" data-acc-inline="${esc(acc.id)}" hidden></div>
        </div>`;
      }).join('');
    }

    async function loadAccounts() {
      const res = await apiJson('api/admin/muse-chat/accounts');
      if (!alive()) return;
      renderPool(res.accounts, res.stats, res.maintenance);
      if (mounted) void refreshStatusOnly();
    }

    // Tabs
    dialog.querySelectorAll('[data-mc-import-tab]').forEach(tab => {
      tab.addEventListener('click', () => {
        const key = tab.dataset.mcImportTab;
        dialog.querySelectorAll('[data-mc-import-tab]').forEach(t => t.classList.toggle('active', t === tab));
        dialog.querySelectorAll('[data-mc-import-panel]').forEach(p => { p.hidden = p.dataset.mcImportPanel !== key; });
      });
    });

    q('[data-mc-json-file]')?.addEventListener('change', async event => {
      const file = event.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      q('[data-mc-import-panel="muse2api"]').elements.payloadText.value = text;
    });

    q('[data-mc-import-panel="single"]').addEventListener('submit', async event => {
      event.preventDefault();
      const f = event.target;
      feedbackEl.textContent = '正在导入单条 Cookie…';
      try {
        const res = await apiJson('api/admin/muse-chat/accounts', {
          method: 'POST',
          body: { mode: 'single', label: f.elements.label.value.trim(), cookieText: f.elements.cookieText.value }
        });
        if (!alive()) return;
        f.reset();
        renderPool(res.accounts, res.stats);
        feedbackEl.textContent = `导入完成：新增 ${res.added}，更新 ${res.updated}。`;
        if (mounted) void refreshStatusOnly();
      } catch (err) {
        if (alive()) feedbackEl.textContent = err.message || '导入失败。';
      }
    });

    q('[data-mc-import-panel="batch"]').addEventListener('submit', async event => {
      event.preventDefault();
      const f = event.target;
      feedbackEl.textContent = '正在批量导入…';
      try {
        const res = await apiJson('api/admin/muse-chat/accounts', {
          method: 'POST',
          body: { mode: 'batch', batchText: f.elements.batchText.value }
        });
        if (!alive()) return;
        f.reset();
        renderPool(res.accounts, res.stats);
        feedbackEl.textContent = `批量导入完成：新增 ${res.added}，更新 ${res.updated}，跳过 ${res.skipped}。`;
        if (mounted) void refreshStatusOnly();
      } catch (err) {
        if (alive()) feedbackEl.textContent = err.message || '导入失败。';
      }
    });

    q('[data-mc-import-panel="muse2api"]').addEventListener('submit', async event => {
      event.preventDefault();
      const f = event.target;
      feedbackEl.textContent = '正在解析并导入 accounts.json 账号…';
      try {
        const payload = JSON.parse(f.elements.payloadText.value);
        const res = await apiJson('api/admin/muse-chat/accounts', {
          method: 'POST',
          body: { mode: 'muse2api_json', payload }
        });
        if (!alive()) return;
        f.reset();
        renderPool(res.accounts, res.stats);
        feedbackEl.textContent = `已从 JSON 导入：新增 ${res.added}，更新 ${res.updated}，跳过 ${res.skipped}。请勿在多个端同时使用相同账号。`;
        if (mounted) void refreshStatusOnly();
      } catch (err) {
        if (alive()) feedbackEl.textContent = err.message || 'JSON 格式不正确或导入失败。';
      }
    });

    q('[data-mc-check-quota-all]').addEventListener('click', async () => {
      const btn = q('[data-mc-check-quota-all]');
      btn.disabled = true;
      feedbackEl.textContent = '正在检测已启用空闲账号的官网额度…';
      try {
        const res = await apiJson('api/admin/muse-chat/accounts/check-quota', { method: 'POST', body: {} });
        if (!alive()) return;
        await loadAccounts();
        const okCount = (res.results || []).filter(r => r.ok === true).length;
        feedbackEl.textContent = `全部额度检测完成：成功 ${okCount} / ${(res.results || []).length}。`;
      } catch (err) {
        if (alive()) feedbackEl.textContent = err.message || '额度检测失败。';
      } finally {
        if (alive()) btn.disabled = false;
      }
    });

    q('[data-mc-keepalive-all]').addEventListener('click', async () => {
      const btn = q('[data-mc-keepalive-all]');
      btn.disabled = true;
      feedbackEl.textContent = '正在对已启用空闲账号执行保活…';
      try {
        const res = await apiJson('api/admin/muse-chat/accounts/keepalive', { method: 'POST', body: {} });
        if (!alive()) return;
        await loadAccounts();
        const okCount = (res.results || []).filter(r => r.ok === true).length;
        feedbackEl.textContent = `全部保活完成：成功 ${okCount} / ${(res.results || []).length}。`;
      } catch (err) {
        if (alive()) feedbackEl.textContent = err.message || '保活失败。';
      } finally {
        if (alive()) btn.disabled = false;
      }
    });

    q('[data-mc-account-list]').addEventListener('click', async event => {
      const btn = event.target.closest('[data-acc-action]');
      if (!btn) return;
      const aid = btn.dataset.id;
      const action = btn.dataset.accAction;
      const acc = poolAccounts.find(item => item.id === aid);
      if (!acc) return;

      if (action === 'test') {
        btn.disabled = true;
        feedbackEl.textContent = `正在启动浏览器测试 ${acc.label}…`;
        try {
          const res = await apiJson(`api/admin/muse-chat/accounts/${aid}/test`, { method: 'POST', body: {} });
          if (!alive()) return;
          feedbackEl.textContent = `${acc.label}：${res.note || (res.ok ? '测试通过' : '测试失败')}`;
          await loadAccounts();
        } catch (err) {
          if (alive()) feedbackEl.textContent = err.message || '测试失败。';
        } finally {
          if (alive()) btn.disabled = false;
        }
        return;
      }

      if (action === 'quota') {
        btn.disabled = true;
        feedbackEl.textContent = `正在检测 ${acc.label} 的官网额度…`;
        try {
          const res = await apiJson(`api/admin/muse-chat/accounts/${aid}/quota`, { method: 'POST', body: {} });
          if (!alive()) return;
          feedbackEl.textContent = `${acc.label}：${res.note || (res.ok ? '额度检测完成' : '额度检测失败')}`;
          await loadAccounts();
        } catch (err) {
          if (alive()) feedbackEl.textContent = err.message || '额度检测失败。';
        } finally {
          if (alive()) btn.disabled = false;
        }
        return;
      }

      if (action === 'keepalive') {
        btn.disabled = true;
        feedbackEl.textContent = `正在保活 ${acc.label}…`;
        try {
          const res = await apiJson(`api/admin/muse-chat/accounts/${aid}/keepalive`, { method: 'POST', body: {} });
          if (!alive()) return;
          feedbackEl.textContent = `${acc.label} 保活成功（状态：${res.vmState || 'OK'}）。`;
          await loadAccounts();
        } catch (err) {
          if (alive()) feedbackEl.textContent = err.message || '保活失败。';
        } finally {
          if (alive()) btn.disabled = false;
        }
        return;
      }

      if (action === 'toggle') {
        btn.disabled = true;
        try {
          await apiJson(`api/admin/muse-chat/accounts/${aid}`, {
            method: 'PATCH',
            body: { enabled: !acc.enabled }
          });
          if (!alive()) return;
          feedbackEl.textContent = `${acc.label} 已${acc.enabled ? '停用' : '启用'}。`;
          await loadAccounts();
        } catch (err) {
          if (alive()) feedbackEl.textContent = err.message || '状态更新失败。';
        } finally {
          if (alive()) btn.disabled = false;
        }
        return;
      }

      if (action === 'delete') {
        const ok = await confirmAction({
          title: '删除这个 Muse 账号？',
          description: `将从账号池移除「${acc.label}」（${acc.id}），已绑定该账号的历史对话将继续只读保留记录。`,
          label: '确认删除'
        });
        if (!ok || !alive()) return;
        try {
          await apiJson(`api/admin/muse-chat/accounts/${aid}`, { method: 'DELETE' });
          if (!alive()) return;
          feedbackEl.textContent = `已删除 ${acc.label}。`;
          await loadAccounts();
        } catch (err) {
          if (alive()) feedbackEl.textContent = err.message || '删除失败。';
        }
        return;
      }

      const inlineHost = dialog.querySelector(`[data-acc-inline="${aid}"]`);
      if (!inlineHost) return;
      if (action === 'rename') {
        inlineHost.hidden = false;
        inlineHost.innerHTML = `<form class="mc-inline-form">
          <input name="label" maxlength="60" value="${esc(acc.label)}" required placeholder="新标签">
          <button type="submit" class="button dark">保存</button>
          <button type="button" class="button soft" data-mc-inline-cancel>取消</button>
        </form>`;
        inlineHost.querySelector('[data-mc-inline-cancel]').addEventListener('click', () => {
          inlineHost.hidden = true;
          inlineHost.replaceChildren();
        });
        inlineHost.querySelector('form').addEventListener('submit', async e => {
          e.preventDefault();
          try {
            await apiJson(`api/admin/muse-chat/accounts/${aid}`, {
              method: 'PATCH',
              body: { label: e.target.elements.label.value.trim() }
            });
            if (!alive()) return;
            feedbackEl.textContent = '标签已更新。';
            await loadAccounts();
          } catch (err) {
            if (alive()) feedbackEl.textContent = err.message || '更新失败。';
          }
        });
        return;
      }

      if (action === 'cookie') {
        inlineHost.hidden = false;
        inlineHost.innerHTML = `<form class="mc-inline-form is-col">
          <textarea name="cookieText" rows="3" required placeholder="粘贴新 Cookie（需包含 hatch_sess）"></textarea>
          <div class="access-actions">
            <button type="submit" class="button dark">更新 Cookie</button>
            <button type="button" class="button soft" data-mc-inline-cancel>取消</button>
          </div>
        </form>`;
        inlineHost.querySelector('[data-mc-inline-cancel]').addEventListener('click', () => {
          inlineHost.hidden = true;
          inlineHost.replaceChildren();
        });
        inlineHost.querySelector('form').addEventListener('submit', async e => {
          e.preventDefault();
          try {
            await apiJson(`api/admin/muse-chat/accounts/${aid}`, {
              method: 'PATCH',
              body: { cookieText: e.target.elements.cookieText.value }
            });
            if (!alive()) return;
            feedbackEl.textContent = `${acc.label} Cookie 已更新。`;
            await loadAccounts();
          } catch (err) {
            if (alive()) feedbackEl.textContent = err.message || '更新 Cookie 失败。';
          }
        });
      }
    });

    try {
      await loadAccounts();
    } catch (err) {
      if (alive()) feedbackEl.textContent = err.message || '读取账号池失败。';
    }
  }

  return { mount, unmount, dispose, openSettings, openAccounts, openOperations };
}
