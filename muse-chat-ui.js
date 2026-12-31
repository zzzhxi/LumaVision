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
const MAX_SKILLS = 3;
const CATEGORY_LABELS = {
  style: '视觉风格', character: '角色设定', project: '项目背景',
  profile: '个人偏好', workflow: '工作流', custom: '自定义'
};
const SKILLS_PATH = 'api/muse-chat/skills';
const ADMIN_SKILLS_PATH = 'api/admin/muse-chat/skills';
const POLL_MS = 600;

const STAGE_LABELS = {
  connecting: '正在连接 Muse…',
  uploading: '正在上传参考文件…',
  working: 'Muse 正在处理任务…',
  streaming: 'Muse 正在回复…',
  downloading: '正在保存回复附件…',
  completed: '已完成',
  failed: '生成失败',
  cancelled: '已停止'
};
const RUN_LABELS = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已停止' };
const RUN_DATE = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });

const LS_QUICK_PROMPTS = 'luma:muse-chat:quick-prompts';
const LS_NOTIFY_ENABLED = 'luma:muse-chat:notify';

function userStorageKey(base, uid) {
  return uid ? `${base}:${uid}` : null;
}

const DEFAULT_QUICK_PROMPTS = [
  { id: 'qp-cinema', slug: 'cinema', label: '电影感 16:9 生图', content: '请生成一张电影感 16:9 画面，注重光影层次、构图纵深与胶片质感：' },
  { id: 'qp-video10', slug: 'video10', label: '转 10 秒运镜视频', content: '请基于当前内容生成一段 10 秒视频，慢速稳定推进镜头，动作自然连贯：' },
  { id: 'qp-prompt', slug: 'prompt', label: '拆解提示词', content: '请把刚才的画面拆解为可直接复用的中英文提示词（含主体、构图、光线、镜头与风格关键词）。' },
  { id: 'qp-scene', slug: 'scene', label: '保留主体换场景', content: '请保持原主体特征和外观一致性不变，将背景环境替换为：' }
];

function readLocalList(key, fallback) {
  if (!key) return fallback.map(item => ({ ...item }));
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback.map(item => ({ ...item }));
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return fallback.map(item => ({ ...item }));
    return parsed.filter(item => item && typeof item === 'object');
  } catch {
    return fallback.map(item => ({ ...item }));
  }
}

function writeLocalList(key, list) {
  if (!key) return false;
  try {
    localStorage.setItem(key, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

function readLocalFlag(key, fallback = false) {
  if (!key) return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === '1';
  } catch {
    return fallback;
  }
}

function writeLocalFlag(key, value) {
  if (!key) return false;
  try {
    localStorage.setItem(key, value ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}

function slugifyPromptName(name) {
  const cleaned = String(name || '').trim().toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 28) || 'card';
}

function buildHandoffText(thread) {
  const title = thread?.title || '原对话';
  const entries = [];
  for (const msg of thread?.messages || []) {
    if (msg.role === 'user') {
      const attNote = msg.attachments?.length ? ` [附带 ${msg.attachments.length} 个参考素材]` : '';
      const skillNote = msg.skills?.length ? ` [调用技能：${msg.skills.map(s => s.title).join('、')}]` : '';
      const txt = `${String(msg.text || '').trim()}${attNote}${skillNote}`.trim();
      if (txt) entries.push(`用户：${txt}`);
    } else if (msg.role === 'assistant' && msg.stage === 'completed') {
      const imgs = (msg.attachments || []).filter(a => a.type === 'image').length;
      const vids = (msg.attachments || []).filter(a => a.type === 'video').length;
      const mediaParts = [];
      if (imgs) mediaParts.push(`${imgs} 张图片`);
      if (vids) mediaParts.push(`${vids} 段视频`);
      const mediaNote = mediaParts.length ? ` [已产出 ${mediaParts.join('、')}]` : '';
      const txt = `${String(msg.text || '').trim()}${mediaNote}`.trim();
      if (txt) entries.push(`Muse：${txt}`);
    }
  }
  const picked = [];
  let chars = 0;
  for (const item of entries.slice(-6).reverse()) {
    const clipped = item.length > 650 ? `${item.slice(0, 650)}…` : item;
    if (chars + clipped.length > 2400 && picked.length > 0) break;
    picked.unshift(clipped);
    chars += clipped.length;
  }
  const excerpt = picked.length ? picked.join('\n\n') : '（原对话暂无已完成的文字/媒体摘要）';
  return `【从「${title}」接力续聊】\n请基于以下最近对话上下文继续协助我：\n\n${excerpt}\n\n我接下来想继续：`;
}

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
  sparkles: 'm12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zm10 2-4.35-4.35',
  bell: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0',
  copy: 'M9 9h11v11H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  arrowRight: 'M5 12h14m-6-6 6 6-6 6',
  layers: 'm12 2 9 4.5-9 4.5-9-4.5zM3 12l9 4.5 9-4.5M3 17.5 12 22l9-4.5'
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

function appendInlineNodes(parent, text, allowLinks = true) {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[([^\]\n]+)\]\(([^)\s]+)\))/g;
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
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      const em = document.createElement('em');
      em.textContent = token.slice(1, -1);
      parent.append(em);
    } else if (token.startsWith('[')) {
      const href = allowLinks && safeHttpUrl(match[3]);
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

// The public usage guide is display-only. Parse a small Markdown subset into
// text nodes and semantic elements; do not turn pasted links or HTML into controls.
function renderUsageGuide(text) {
  const result = document.createDocumentFragment();
  const stack = [];
  let paragraph = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      paragraph = null;
      continue;
    }
    const item = /^(\s*)([-+*]|\d+[.)])\s+(.+)$/.exec(line);
    if (item) {
      paragraph = null;
      const indent = item[1].replaceAll('\t', '    ').length;
      const tag = /^\d/.test(item[2]) ? 'ol' : 'ul';
      while (stack.length && stack.at(-1).indent > indent) stack.pop();
      if (stack.at(-1)?.indent === indent && stack.at(-1).tag !== tag) stack.pop();
      // Bound the layout depth even for increasingly indented input.
      if (stack.at(-1)?.indent !== indent && stack.length < 4) {
        const list = document.createElement(tag);
        const start = parseInt(item[2], 10);
        if (tag === 'ol' && start > 1 && start < 1000) list.start = start;
        (stack.at(-1)?.list.lastElementChild || result).append(list);
        stack.push({ indent, tag, list });
      }
      const li = document.createElement('li');
      appendInlineNodes(li, item[3], false);
      stack.at(-1).list.append(li);
      continue;
    }
    if (stack.length && /^\s/.test(line)) {
      const last = stack.at(-1).list.lastElementChild;
      last.append('\n');
      appendInlineNodes(last, line.trimStart(), false);
      continue;
    }
    stack.length = 0;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const title = document.createElement(heading[1].length === 1 ? 'h4' : 'h5');
      appendInlineNodes(title, heading[2], false);
      result.append(title);
      paragraph = null;
    } else {
      if (!paragraph) {
        paragraph = document.createElement('p');
        result.append(paragraph);
      } else paragraph.append('\n');
      appendInlineNodes(paragraph, line, false);
    }
  }
  return result;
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
  let approvalTimer = null;
  let backgroundTimer = null;
  let backgroundBusy = false;
  let statusData = null;
  let threads = [];
  let activeThread = null;
  let pendingFiles = []; // [{ id, file, url, type }]
  let sending = false;
  let syncing = false;
  let renamingThreadId = null;
  let drawerOpen = false;
  let draftText = '';
  let lightboxDialog = null;
  let subDialog = null;
  let threadFilter = '';
  let msgSearchOpen = false;
  let msgSearchQuery = '';
  let msgSearchHits = [];
  let msgSearchIdx = -1;
  let renderedThreadId = null;
  const renderedMsgNodes = new Map();
  let activeStorageUid = null;
  let draftVersion = 0;
  let textVersion = 0;
  function updateDraftText(value) {
    draftText = value;
    textVersion++;
    draftVersion++;
  }
  let quickPrompts = DEFAULT_QUICK_PROMPTS.map(item => ({ ...item }));
  const attachedSkillIds = new Set();
  let serverSkills = [];
  let serverSkillsLoaded = false;
  let skillsLoadSeq = 0;
  let slashItems = [];
  let slashActiveIdx = 0;
  let notifyEnabled = false;

  function resetPersonalRuntimeState() {
    attachedSkillIds.clear();
    serverSkills = [];
    serverSkillsLoaded = false;
    skillsLoadSeq++;
    threadFilter = '';
    msgSearchOpen = false;
    msgSearchQuery = '';
    msgSearchHits = [];
    msgSearchIdx = -1;
    slashItems = [];
    slashActiveIdx = 0;
    updateDraftText('');
    clearPendingFiles();
  }

  function syncUserScopedState(uid) {
    const nextUid = uid || null;
    if (nextUid === activeStorageUid) return;
    resetPersonalRuntimeState();
    activeStorageUid = nextUid;
    quickPrompts = readLocalList(userStorageKey(LS_QUICK_PROMPTS, nextUid), DEFAULT_QUICK_PROMPTS);
    notifyEnabled = readLocalFlag(userStorageKey(LS_NOTIFY_ENABLED, nextUid), false);
  }

  let baseDocTitle = typeof document !== 'undefined' ? document.title : '';
  let hasUnreadTitle = false;

  function clearUnreadTitle() {
    if (!hasUnreadTitle || typeof document === 'undefined') return;
    hasUnreadTitle = false;
    document.title = baseDocTitle || document.title.replace(/^\[Muse 已完成\]\s*/, '');
  }

  function handleVisibilityRestore() {
    if (typeof document !== 'undefined' && !document.hidden) {
      clearUnreadTitle();
      if (mounted && activeThread?.pendingApproval) renderMessages();
    }
  }

  function notifyCompletionIfHidden(thread) {
    if (typeof document === 'undefined' || !document.hidden) return;
    const review = thread.pendingApproval || thread.upstreamReview;
    const ok = (thread.messages?.at(-1)?.stage || thread.lastStage) === 'completed';
    if (!hasUnreadTitle) baseDocTitle = document.title;
    if (!hasUnreadTitle || review) {
      const label = thread.pendingApproval ? '待审批' : thread.upstreamReview ? '待审核' : ok ? '已完成' : '状态更新';
      document.title = `[Muse ${label}] ${baseDocTitle}`;
      hasUnreadTitle = true;
    }
    if (!notifyEnabled || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const epoch = session().epoch;
      const n = new Notification(thread.pendingApproval ? 'Muse 工具请求待审批' : thread.upstreamReview ? 'Muse 官网有审核任务' : ok ? 'Muse 对话已完成' : 'Muse 对话状态更新', {
        body: review ? '请返回原对话查看详情。' : thread?.title || (ok ? '生成结果已就绪' : '请返回查看'),
        tag: `luma-muse-${thread?.id || 'chat'}`
      });
      n.onclick = () => {
        window.focus();
        if (mounted && epoch === session().epoch && review && thread.id !== activeThread?.id) {
          void selectThread(thread.id, { resetScroll: true });
        }
        clearUnreadTitle();
        n.close();
      };
    } catch {
      // Ignore environments blocking Notification constructor.
    }
  }

  // A login change in another tab replaces the cookie without advancing this
  // tab's epoch. Let the server reject the request before reading or writing.
  function accountHeaders(user) {
    return user?.id ? { 'X-Muse-User-Id': user.id } : {};
  }

  async function apiJson(path, options = {}) {
    const { epoch, user } = session();
    const headers = {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
      ...accountHeaders(user)
    };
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
      err.data = data;
      throw err;
    }
    return data;
  }

  async function apiForm(path, formData, method = 'POST') {
    const { epoch, user } = session();
    const res = await fetch(apiUrl(path), {
      method,
      cache: 'no-store',
      headers: accountHeaders(user),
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

  function closeSubDialog() {
    if (subDialog?.open) subDialog.close();
    subDialog?.remove();
    subDialog = null;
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
      pendingApproval: Boolean(thread.pendingApproval),
      upstreamReview: Boolean(thread.upstreamReview),
      bound: Boolean(thread.canSync ?? thread.museThreadUrl),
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

  function refreshSkillControls() {
    renderAttachedCards();
    renderQuickStrip();
    updateComposerControls();
  }

  function activeSkills(ids = attachedSkillIds) {
    return serverSkills.filter(skill => ids.has(skill.id) && skill.enabled !== false);
  }

  // Skill availability belongs to the account, not to a thread selection.
  async function loadServerSkills() {
    const epoch = session().epoch;
    const seq = ++skillsLoadSeq;
    const current = () => mounted && seq === skillsLoadSeq && session().epoch === epoch;
    try {
      const data = await apiJson(SKILLS_PATH);
      if (!current()) return;
      serverSkills = Array.isArray(data.skills) ? data.skills : [];
      serverSkillsLoaded = true;
      const available = new Set(activeSkills().map(s => s.id));
      for (const id of attachedSkillIds) {
        if (!available.has(id)) {
          attachedSkillIds.delete(id);
          draftVersion++;
        }
      }
      refreshSkillControls();
      if (hostEl?.querySelector('[data-mc-input]') === document.activeElement) updateSlashMenu();
    } catch (error) {
      if (!current()) return;
      toast(error.message || '技能库加载失败，请稍后刷新。');
    }
    subDialog?.dispatchEvent(new Event('skillsrefresh'));
  }

  function attachmentTotals(skills = activeSkills()) {
    const bundles = skills.filter(s => s.hasBundle);
    return {
      count: pendingFiles.length + bundles.length,
      bytes: pendingFiles.reduce((n, p) => n + p.file.size, 0) + bundles.reduce((n, s) => n + s.bundleSize, 0)
    };
  }

  function canAttachSkills(skills) {
    const { count, bytes } = attachmentTotals(skills);
    if (skills.length > MAX_SKILLS) toast(`每轮最多附带 ${MAX_SKILLS} 个技能。`);
    else if (count > MAX_FILES || bytes > MAX_TOTAL_BYTES) toast('参考素材和技能包合计最多 10 个附件、100 MB。');
    else return true;
    return false;
  }

  function attachSkill(id) {
    if (attachedSkillIds.has(id)) {
      toast('该技能已在本轮附带中');
      return true;
    }
    const skill = serverSkills.find(s => s.id === id && s.enabled !== false);
    if (!skill || !canAttachSkills([...activeSkills(), skill])) return false;
    attachedSkillIds.add(id);
    draftVersion++;
    refreshSkillControls();
    return true;
  }

  function detachSkill(id) {
    if (attachedSkillIds.delete(id)) draftVersion++;
    refreshSkillControls();
  }

  function addFilesToPending(fileList) {
    const incoming = Array.from(fileList || []).filter(Boolean);
    if (!incoming.length) return 0;
    const before = pendingFiles.length;
    const { count, bytes } = attachmentTotals();
    let totalBytes = bytes;
    for (const file of incoming) {
      if (count + pendingFiles.length - before >= MAX_FILES) {
        toast(`参考素材和技能包合计最多 ${MAX_FILES} 个附件。`);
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
        toast('参考素材和技能包总大小不能超过 100 MB。');
        break;
      }
      totalBytes += file.size;
      const mime = String(file.type || '').toLowerCase();
      const type = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'file';
      const url = (type === 'image' || type === 'video') ? URL.createObjectURL(file) : '';
      pendingFiles.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file, url, type });
    }
    if (pendingFiles.length > before) draftVersion++;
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

  function scheduleBackgroundPoll() {
    if (!mounted || backgroundTimer || backgroundBusy ||
        !threads.some(t => t.status === 'running' && t.id !== activeThread?.id)) return;
    const epoch = session().epoch;
    backgroundTimer = setTimeout(async () => {
      backgroundTimer = null;
      if (!mounted || session().epoch !== epoch) return;
      const pending = threads.filter(t => t.status === 'running' && t.id !== activeThread?.id);
      if (!pending.length) return;
      backgroundBusy = true;
      try {
        for (let i = 0; i < pending.length; i += 32) {
          const query = new URLSearchParams();
          for (const t of pending.slice(i, i + 32)) query.append('activity', t.id);
          const data = await apiJson('api/muse-chat/threads?' + query);
          if (!mounted || session().epoch !== epoch) return;
          let changed = false;
          for (const next of data.threads || []) {
            const prev = threads.find(t => t.id === next.id);
            if (!prev || prev.id === activeThread?.id || prev.version >= next.version) continue;
            if (prev.status === 'running' && next.status !== 'running') {
              notifyCompletionIfHidden(next);
              if (!document.hidden) toast(next.title + (next.pendingApproval ? ' 有工具请求待审批' : next.upstreamReview ? ' 有官网审核任务' : next.lastStage === 'completed' ? ' 已完成' : ' 的状态已更新'));
            }
            Object.assign(prev, next);
            changed = true;
          }
          if (changed) {
            threads.sort((a, b) => b.updatedAt - a.updatedAt);
            if (!renamingThreadId) renderThreadList();
            if (statusData && data.quota) statusData.quota = data.quota;
            renderQuotaCard();
            updateComposerControls();
          }
        }
      } catch {
        // A transient network failure leaves the same summaries scheduled for the next poll.
      } finally {
        backgroundBusy = false;
        scheduleBackgroundPoll();
      }
    }, POLL_MS * 2);
  }

  function renderThreadList() {
    scheduleBackgroundPoll();
    if (!hostEl) return;
    const listEl = hostEl.querySelector('[data-mc-threads]');
    if (!listEl) return;
    const kw = threadFilter.trim().toLowerCase();
    const visible = kw
      ? threads.filter(item =>
        String(item.title || '').toLowerCase().includes(kw) ||
        String(item.accountLabel || '').toLowerCase().includes(kw))
      : threads;
    if (!threads.length) {
      listEl.innerHTML = '<div class="mc-thread-empty">还没有对话，发送消息或点击「新建对话」开始。</div>';
      return;
    }
    if (!visible.length) {
      listEl.innerHTML = '<div class="mc-thread-empty">没有匹配关键词的对话。</div>';
      return;
    }
    listEl.innerHTML = visible.map(item => {
      const active = activeThread?.id === item.id;
      const isRunning = item.status === 'running';
      const isUnavailable = item.status === 'account_unavailable';
      const badge = isRunning
        ? '<span class="mc-badge running">生成中</span>'
        : item.pendingApproval || item.upstreamReview
          ? `<span class="mc-badge warn">${item.pendingApproval ? '待审批' : '官网审核'}</span>`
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
    } else if (activeThread?.pendingApproval || activeThread?.upstreamReview) {
      stateChip = `<span class="mc-chip warn">${activeThread.pendingApproval ? '待审批' : '官网审核'}</span>`;
    } else if (activeThread?.status === 'account_unavailable') {
      stateChip = '<span class="mc-chip warn">原账号已不可用</span>';
    }
    const hasMsgs = Boolean(activeThread?.messages?.length);
    const hasSyncTarget = Boolean(activeThread?.canSync ?? activeThread?.museThreadUrl);
    const canSync = Boolean(hasSyncTarget && activeThread?.status !== 'running' && statusData?.protocolConfigured !== false);
    const userBtns = [
      hasSyncTarget ? `<button type="button" class="button soft mc-head-btn" data-mc-sync ${!canSync || syncing ? 'disabled' : ''} title="从 Muse 同步最新消息与生成的图片/视频" aria-label="同步 Muse 最新消息">${mcIcon('refresh')}<span>${syncing ? '同步中…' : '同步'}</span></button>` : '',
      hasMsgs ? `<button type="button" class="button soft mc-head-btn" data-mc-handoff title="将最近上下文带到新对话">${mcIcon('arrowRight')}<span>续聊</span></button>` : '',
      hasMsgs ? `<button type="button" class="button soft mc-head-btn ${msgSearchOpen ? 'is-active' : ''}" data-mc-msg-search-toggle aria-pressed="${msgSearchOpen}">${mcIcon('search')}<span>查找</span></button>` : '',
      `<button type="button" class="button soft mc-head-btn ${notifyEnabled ? 'is-active' : ''}" data-mc-notify-toggle aria-pressed="${notifyEnabled}" title="后台有审批请求或对话结束时提醒">${mcIcon('bell')}<span>${notifyEnabled ? '通知已开' : '审批与完成通知'}</span></button>`
    ].filter(Boolean).join('');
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
      <div class="mc-header-right">${userBtns}${adminBtns}</div>`;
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
    } else if (att.type === 'audio') {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'metadata';
      audio.src = url;
      audio.style.width = '100%';
      audio.style.display = 'block';
      card.append(audio);
      const actions = document.createElement('div');
      actions.className = 'mc-media-actions';
      const dl = document.createElement('a');
      dl.className = 'button soft';
      dl.href = url;
      dl.download = att.name || 'muse-audio';
      dl.innerHTML = `${mcIcon('download')}<span></span>`;
      dl.querySelector('span').textContent = isAssistant ? '下载' : (att.name || '下载音频');
      if (att.name) dl.title = `${att.name} (${formatBytes(att.size)})`;
      actions.append(dl);
      card.append(actions);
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

  function messageFingerprint(msg, canReuse) {
    const atts = (msg.attachments || []).map(a => `${a.id}:${a.savedGenerationId || ''}:${a.type || ''}`).join(',');
    const u = msg.usage ? `${msg.usage.images || 0},${msg.usage.videos || 0},${msg.usage.hiddenImages || 0},${msg.usage.hiddenVideos || 0}` : '';
    return `${msg.role}|${msg.stage || ''}|${msg.updatedAt || msg.createdAt || ''}|${msg.text || ''}|${msg.error || ''}|${msg.approval?.id || ''}|${JSON.stringify(msg.networkReview || null)}|${u}|${atts}|${JSON.stringify(msg.skills || [])}|${canReuse ? 1 : 0}`;
  }

  function buildMessageNode(msg, canReuse) {
    const row = document.createElement('article');
    row.className = `mc-msg is-${msg.role}`;
    row.dataset.msgId = msg.id || '';

    const bubble = document.createElement('div');
    bubble.className = 'mc-bubble';

    if (msg.role === 'user') {
      if (msg.skills?.length) {
        const badges = document.createElement('div');
        badges.className = 'mc-msg-skills';
        for (const skill of msg.skills) {
          const canView = skill.scope !== 'global' || session().user?.role === 'admin';
          const badge = document.createElement(canView ? 'button' : 'span');
          badge.className = 'mc-msg-skill-badge';
          badge.textContent = skill.title;
          if (canView) {
            badge.type = 'button';
            badge.title = `查看技能 /${skill.slug}`;
            badge.addEventListener('click', () => openSkillLibrary({ previewId: skill.id }));
          }
          badges.append(badge);
        }
        bubble.append(badges);
      }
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
      if (msg.approval) {
        const { id, tool, target, expiresAt } = msg.approval;
        const network = tool === 'network';
        const card = document.createElement('section');
        card.className = 'mc-approval';
        card.dataset.mcApproval = id;
        card.setAttribute('aria-label', '工具权限确认');
        const labels = { network: '联网访问', read_file: '读取文件', view_file: '查看文件', list_files: '列出文件', web_search: '联网搜索', search_web: '联网搜索' };
        card.innerHTML = `<strong role="status">工具权限确认 · ${esc(labels[tool] || tool)}</strong>
          <code dir="auto">${esc(target)}</code>
          <p>${network ? `仅限本次访问，可能向该地址发送数据。请核对目标和用途。有效至 ${esc(new Date(expiresAt).toLocaleTimeString('zh-CN'))}，超时后请同步。` : '仅限本次调用。请确认请求符合你的意图。'}</p>
          <div><button type="button" class="button soft" data-mc-decision="deny">${network ? '拒绝本任务' : '拒绝'}</button>
          <button type="button" class="button primary" data-mc-decision="allow_once">仅允许本次</button></div>`;
        bubble.append(card);
      } else if (msg.networkReview) {
        const card = document.createElement('section');
        card.className = 'mc-approval';
        card.dataset.mcNetworkReview = '';
        const url = msg.networkReview.url;
        const link = /^https:\/\/muse\.ai\/thread\/[a-f0-9-]{36}$/i.test(url)
          ? `<a class="button primary" href="${esc(url)}" target="_blank" rel="noopener noreferrer">前往 Muse 审批</a>` : '';
        const hint = msg.networkReview.expired
          ? '本次联网审批已过期，请点「同步」核对最新状态。'
          : msg.networkReview.limitReached
          ? '本轮手动审批已达上限。请使用该会话绑定的 Muse 账号，在官网核对访问目标并决定是否允许。处理后或请求超时后，点「同步」获取回复。'
          : '请使用该会话绑定的 Muse 账号，在官网核对访问目标并决定是否允许。处理后或请求超时后，点「同步」获取回复。';
        card.innerHTML = `<strong role="status">${msg.networkReview.expired ? '联网审批已过期' : '联网访问待审批'}</strong>
          <p>${hint}</p>
          <div><button type="button" class="button soft" data-mc-sync>同步</button>${link}</div>`;
        bubble.append(card);
      } else if (msg.error) {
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
        const prefix = msg.synced ? '已从 Muse 同步 · ' : '';
        note.textContent = prefix + (parts.length ? `本轮消耗额度：${parts.join(' · ')}`
          : hasFiles ? '文件下载不扣图片或视频额度' : '纯文字回复（不扣额度）');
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

    const foot = document.createElement('div');
    foot.className = 'mc-msg-foot';
    const meta = document.createElement('div');
    meta.className = 'mc-msg-time';
    meta.textContent = formatTime(msg.updatedAt || msg.createdAt);
    foot.append(meta);

    if (msg.text || canReuse) {
      const actions = document.createElement('div');
      actions.className = 'mc-msg-actions';
      if (msg.text) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'mc-msg-act';
        copyBtn.dataset.mcCopyMsg = msg.id || '';
        copyBtn.textContent = '复制';
        actions.append(copyBtn);
      }
      if (canReuse) {
        const reuseBtn = document.createElement('button');
        reuseBtn.type = 'button';
        reuseBtn.className = 'mc-msg-act';
        reuseBtn.dataset.mcReuseMsg = msg.id || '';
        reuseBtn.textContent = '重新编辑';
        actions.append(reuseBtn);
      }
      foot.append(actions);
    }

    row.append(bubble, foot);
    return row;
  }

  function applyMsgSearchState({ scrollToCurrent = false } = {}) {
    if (!hostEl) return;
    const bar = hostEl.querySelector('[data-mc-msg-search]');
    const countEl = hostEl.querySelector('[data-mc-msg-search-count]');
    if (bar) bar.hidden = !msgSearchOpen;
    const q = msgSearchOpen ? msgSearchQuery.trim().toLowerCase() : '';
    const msgs = activeThread?.messages || [];
    msgSearchHits = [];
    if (q) {
      for (const msg of msgs) {
        const hay = `${msg.text || ''}\n${msg.error || ''}\n${(msg.attachments || []).map(a => a.name || '').join(' ')}\n${(msg.skills || []).map(s => `${s.title} /${s.slug}`).join(' ')}`.toLowerCase();
        if (hay.includes(q) && msg.id) msgSearchHits.push(msg.id);
      }
    }
    if (!msgSearchHits.length) msgSearchIdx = -1;
    else if (msgSearchIdx < 0 || msgSearchIdx >= msgSearchHits.length) msgSearchIdx = msgSearchHits.length - 1;

    const currentId = msgSearchIdx >= 0 ? msgSearchHits[msgSearchIdx] : null;
    for (const [id, entry] of renderedMsgNodes) {
      entry.el.classList.toggle('is-search-hit', Boolean(q && msgSearchHits.includes(id)));
      entry.el.classList.toggle('is-search-current', Boolean(currentId && id === currentId));
    }
    if (countEl) {
      countEl.textContent = q ? (msgSearchHits.length ? `${msgSearchIdx + 1} / ${msgSearchHits.length}` : '0 处匹配') : '';
    }
    if (scrollToCurrent && currentId) {
      renderedMsgNodes.get(currentId)?.el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  function scheduleApprovalExpiry(messages) {
    clearTimeout(approvalTimer);
    const now = Date.now();
    let next = Infinity;
    let changed = false;
    for (const msg of messages) {
      if (msg.approval?.tool !== 'network') continue;
      const { expiresAt } = msg.approval;
      if (Number.isSafeInteger(expiresAt) && expiresAt > now) {
        next = Math.min(next, expiresAt);
        continue;
      }
      delete msg.approval;
      msg.networkReview = { expired: true };
      changed = true;
    }
    if (changed) {
      activeThread.pendingApproval = messages.some(m => m.approval);
      upsertThreadSummary(activeThread);
      renderThreadList();
      renderHeader();
    }
    if (next !== Infinity) {
      approvalTimer = setTimeout(() => {
        if (mounted) renderMessages();
      }, Math.min(next - now, 2147483647));
    }
  }

  function renderMessages({ preserveScroll = true } = {}) {
    if (!hostEl) return;
    const box = hostEl.querySelector('[data-mc-messages]');
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 90;
    const msgs = activeThread?.messages || [];
    scheduleApprovalExpiry(msgs);

    if (!msgs.length) {
      renderedThreadId = activeThread?.id || null;
      renderedMsgNodes.clear();
      box.replaceChildren();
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
      applyMsgSearchState();
      return;
    }

    const curThreadId = activeThread?.id || null;
    if (renderedThreadId !== curThreadId || box.querySelector('.mc-empty-chat')) {
      box.replaceChildren();
      renderedMsgNodes.clear();
      renderedThreadId = curThreadId;
    }

    const activeIds = new Set(msgs.map((msg, idx) => msg.id || `idx-${idx}`));
    for (const [id, entry] of [...renderedMsgNodes.entries()]) {
      if (!activeIds.has(id)) {
        entry.el.remove();
        renderedMsgNodes.delete(id);
      }
    }

    const skillTurns = new Set(msgs.filter(m => m.role === 'user' && m.skills?.length && m.turnId).map(m => m.turnId));
    let cursor = box.firstElementChild;
    msgs.forEach((msg, idx) => {
      const id = msg.id || `idx-${idx}`;
      const isLastUser = msg.role === 'user' && (idx === msgs.length - 1 || idx === msgs.length - 2);
      const isFailedReply = msg.role === 'assistant' && ['failed', 'cancelled'].includes(msg.stage);
      const canReuse = Boolean(isLastUser || isFailedReply || msg.skills?.length || skillTurns.has(msg.turnId));
      const fp = messageFingerprint(msg, canReuse);
      const existing = renderedMsgNodes.get(id);
      let node;
      if (existing && existing.fp === fp && existing.el.isConnected) {
        node = existing.el;
      } else {
        node = buildMessageNode(msg, canReuse);
        if (existing && existing.el.isConnected) {
          existing.el.replaceWith(node);
          if (cursor === existing.el) cursor = node;
        }
        renderedMsgNodes.set(id, { fp, el: node });
      }
      if (node !== cursor) {
        box.insertBefore(node, cursor);
      } else {
        cursor = cursor.nextElementSibling;
      }
    });

    applyMsgSearchState();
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
      } else if (item.type === 'video' && item.url) {
        const vid = document.createElement('video');
        vid.src = item.url;
        vid.muted = true;
        vid.playsInline = true;
        vid.preload = 'metadata';
        chip.append(vid);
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
        draftVersion++;
        renderPendingFiles();
        updateComposerControls();
      });

      chip.append(info, rmBtn);
      strip.append(chip);
    }
  }

  function renderQuickStrip() {
    if (!hostEl) return;
    const strip = hostEl.querySelector('[data-mc-quick-strip]');
    if (!strip) return;
    const pills = quickPrompts.map(item =>
      `<button type="button" class="mc-quick-pill" data-mc-quick-id="${esc(item.id)}" title="单击填入，Shift+单击直接发送">${esc(item.label)}</button>`
    ).join('');
    const totalAttached = attachedSkillIds.size;
    const cardBtn = `<button type="button" class="mc-quick-pill is-card" data-mc-open-cards>${mcIcon('layers')} 技能${totalAttached ? ` (${totalAttached})` : ''}</button>`;
    const manageBtn = '<button type="button" class="mc-quick-pill is-manage" data-mc-open-quick>+ 管理</button>';
    strip.innerHTML = `${cardBtn}${pills}${manageBtn}`;
  }

  function renderAttachedCards() {
    if (!hostEl) return;
    const el = hostEl.querySelector('[data-mc-attached-cards]');
    if (!el) return;
    const skills = activeSkills();
    if (!skills.length) {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    el.hidden = false;
    el.innerHTML = skills.map(s => `<span class="mc-card-chip">
      <span>${s.scope === 'global' ? '全站' : '我的'} · ${esc(s.title)}</span>${s.hasBundle && s.fileCount ? `<small>ZIP·${s.fileCount}文件</small>` : ''}
      <button type="button" data-mc-detach-skill="${esc(s.id)}" aria-label="取消附带 ${esc(s.title)}">${mcIcon('x')}</button></span>`).join('');
  }

  function closeSlashMenu() {
    slashItems = [];
    slashActiveIdx = 0;
    const menu = hostEl?.querySelector('[data-mc-slash-menu]');
    const ta = hostEl?.querySelector('[data-mc-input]');
    if (menu) {
      menu.hidden = true;
      menu.replaceChildren();
    }
    if (ta) {
      ta.removeAttribute('aria-activedescendant');
      ta.setAttribute('aria-expanded', 'false');
    }
  }

  function updateSlashMenu() {
    if (!hostEl) return;
    const ta = hostEl.querySelector('[data-mc-input]');
    const menu = hostEl.querySelector('[data-mc-slash-menu]');
    if (!ta || !menu) return;
    const val = ta.value || '';
    if (!val.startsWith('/') || val.includes('\n') || val.includes(' ')) {
      closeSlashMenu();
      return;
    }
    const kw = val.slice(1).trim().toLowerCase();
    const candidates = [
      ...serverSkills.filter(s => s.enabled !== false).map(s => ({
        kind: 'skill', id: s.id, slug: s.slug, title: `${s.scope === 'global' ? '全站' : '我的'}技能 · ${s.title}`,
        summary: (s.fileCount ? `${s.fileCount} 个文件 · ` : '') + (s.description || CATEGORY_LABELS[s.category])
      })),
      ...quickPrompts.map(q => ({ kind: 'quick', slug: q.slug || q.label, title: q.label, content: q.content }))
    ].filter(item => !kw || item.slug.toLowerCase().includes(kw) || item.title.toLowerCase().includes(kw));

    if (!candidates.length) {
      closeSlashMenu();
      return;
    }
    // Keep exact commands reachable even if many slugs share the same prefix.
    if (kw) candidates.sort((a, b) => Number(b.slug.toLowerCase() === kw) - Number(a.slug.toLowerCase() === kw));
    slashItems = candidates.slice(0, 8);
    if (slashActiveIdx >= slashItems.length) slashActiveIdx = 0;
    menu.hidden = false;
    ta.setAttribute('aria-expanded', 'true');
    menu.innerHTML = slashItems.map((item, idx) => {
      const optId = `mc-slash-opt-${idx}`;
      const active = idx === slashActiveIdx;
      return `<button type="button" id="${optId}" role="option" aria-selected="${active}" class="mc-slash-opt${active ? ' is-active' : ''}" data-mc-slash-idx="${idx}"><code>/${esc(item.slug)}</code><strong>${esc(item.title)}</strong><span>${esc(item.kind === 'skill' ? [...item.summary].slice(0, 60).join('') : item.content.slice(0, 60))}</span></button>`;
    }).join('');
    ta.setAttribute('aria-activedescendant', `mc-slash-opt-${slashActiveIdx}`);
    menu.querySelector('.mc-slash-opt.is-active')?.scrollIntoView({ block: 'nearest' });
  }

  function applySlashChoice(idx) {
    const item = slashItems[idx];
    const ta = hostEl?.querySelector('[data-mc-input]');
    if (!item || !ta) return false;
    if (item.kind === 'skill' && !attachSkill(item.id)) return false;
    ta.value = item.kind === 'skill' ? '' : item.content;
    updateDraftText(ta.value);
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
    closeSlashMenu();
    ta.focus();
    return true;
  }

  function openQuickPromptManager() {
    if (!hostEl) return;
    closeSubDialog();
    const dlg = document.createElement('dialog');
    dlg.className = 'mc-lightbox mc-cards-dialog';
    dlg.setAttribute('closedby', 'any');

    const renderBody = () => {
      dlg.innerHTML = `<div class="mini-form mc-admin-modal" style="padding:18px;">
        <button type="button" class="icon-button close" data-mc-sub-close aria-label="关闭">${mcIcon('x')}</button>
        <h2>管理快捷提示词胶囊</h2>
        <p class="generation-help">在输入框上方一键填入；按住 <code>Shift</code> 点击胶囊可直接发送；输入 <code>/关键词</code> 也可快速匹配。</p>
        <div class="mc-cards-list">${quickPrompts.map(q => `
          <div class="mc-card-item">
            <div class="mc-card-item-head"><strong>${esc(q.label)}</strong><code>/${esc(q.slug || q.label)}</code></div>
            <p class="mc-card-item-body">${esc(q.content)}</p>
            <div class="mc-card-item-actions"><button type="button" class="button soft" data-mc-qp-del="${esc(q.id)}">删除</button></div>
          </div>`).join('') || '<p class="generation-help">暂无快捷胶囊。</p>'}
        </div>
        <form class="mc-admin-section" data-mc-qp-form>
          <h3>新增快捷指令</h3>
          <div class="mc-admin-row">
            <label class="field">胶囊名称<input name="label" maxlength="24" required placeholder="例如：竖屏海报"></label>
            <label class="field">斜杠简写（选填）<input name="slug" maxlength="24" placeholder="例如：poster"></label>
          </div>
          <label class="field">提示词模板内容<textarea name="content" rows="3" maxlength="4000" required placeholder="输入要填入的提示词内容…"></textarea></label>
          <div class="access-actions"><button type="submit" class="button dark">添加胶囊</button></div>
        </form>
      </div>`;
    };
    renderBody();
    dlg.addEventListener('click', event => {
      if (event.target === dlg || event.target.closest('[data-mc-sub-close]')) {
        dlg.close();
        return;
      }
      const del = event.target.closest('[data-mc-qp-del]');
      if (del) {
        const nextQp = quickPrompts.filter(q => q.id !== del.dataset.mcQpDel);
        if (!writeLocalList(userStorageKey(LS_QUICK_PROMPTS, activeStorageUid), nextQp)) {
          toast('删除失败：无法写入浏览器本地存储，请重试。');
          return;
        }
        quickPrompts = nextQp;
        renderQuickStrip();
        renderBody();
      }
    });
    dlg.addEventListener('submit', event => {
      const form = event.target.closest('[data-mc-qp-form]');
      if (!form) return;
      event.preventDefault();
      const label = form.elements.label.value.trim().slice(0, 24);
      const slug = slugifyPromptName(form.elements.slug.value.trim() || label);
      const content = form.elements.content.value.trim().slice(0, 4000);
      if (!label || !content) return;
      const nextQp = [...quickPrompts, { id: `qp-${Date.now()}`, slug, label, content }];
      if (!writeLocalList(userStorageKey(LS_QUICK_PROMPTS, activeStorageUid), nextQp)) {
        toast('保存快捷词条失败：浏览器本地存储不可用或空间已满，请重试。');
        return;
      }
      quickPrompts = nextQp;
      renderQuickStrip();
      renderBody();
      toast(`已保存快捷词条「${label}」`);
    });
    dlg.addEventListener('close', () => {
      dlg.remove();
      if (subDialog === dlg) subDialog = null;
    }, { once: true });
    hostEl.append(dlg);
    subDialog = dlg;
    dlg.showModal();
  }

  function ignoreSkillPath(path) {
    return path.split(/[\\/]/).some(name =>
      /^(?:__MACOSX|\.git|node_modules|__pycache__|\.DS_Store|Thumbs\.db|\.Spotlight-V100|\.Trashes)$/i.test(name) || name.startsWith('._'));
  }

  async function readDroppedFolder(entry, files) {
    const path = entry.fullPath.replace(/^\/+/, '');
    if (ignoreSkillPath(path)) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      files.push({ file, path });
      if (files.length > 100) throw new Error('技能包最多包含 100 个文件。');
      return;
    }
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await readDroppedFolder(child, files);
    }
  }

  function openSkillLibrary({ previewId } = {}) {
    if (!hostEl) return;
    closeSubDialog();
    const dlg = document.createElement('dialog');
    dlg.className = 'mc-lightbox mc-cards-dialog';
    dlg.setAttribute('closedby', 'any');
    dlg.setAttribute('aria-labelledby', 'mc-skills-title');
    const { user, epoch } = session();
    const isAdmin = user?.role === 'admin';
    const current = () => mounted && session().epoch === epoch && subDialog === dlg && dlg.open;
    const writePath = skill => `${skill.scope === 'global' ? ADMIN_SKILLS_PATH : SKILLS_PATH}/${skill.id}`;
    const categories = selected => Object.entries(CATEGORY_LABELS).map(([id, label]) =>
      `<option value="${id}"${selected === id ? ' selected' : ''}>${label}</option>`).join('');
    dlg.innerHTML = `<div class="mini-form mc-admin-modal">
      <header class="mc-skill-header">
        <h2 id="mc-skills-title">技能库</h2>
        <button type="button" class="icon-button" data-mc-sub-close data-mc-skill-close aria-label="关闭">${mcIcon('x')}</button>
      </header>
      <p class="generation-help">输入 / 选择技能，每轮最多 3 个。发送时会将说明和技能包交给 Muse，请勿上传密钥等敏感信息。</p>
      <p class="generation-help">导入时只保留 SKILL.md 头部的 name、slug、category 和 description，下载的副本也不含其他扩展字段。请保留原包。</p>
      <section data-mc-skill-upload></section>
      <section data-mc-skills-section></section>
      <section data-mc-skill-preview hidden></section>
      <output class="mc-skill-notice" hidden></output>
    </div>`;
    const upload = dlg.querySelector('[data-mc-skill-upload]');
    const listing = dlg.querySelector('[data-mc-skills-section]');
    const preview = dlg.querySelector('[data-mc-skill-preview]');
    const notice = dlg.querySelector('.mc-skill-notice');
    let editing = null;
    let mode = 'zip';
    let selectedFiles = [];
    const sourceDrafts = new Map();
    let previewSeq = 0;
    let selectionSeq = 0;
    let busy = false;

    function report(message) {
      notice.textContent = message;
      notice.hidden = !message;
    }

    function metadataFields(skill) {
      return `<div class="mc-skill-fields">
        <label class="field">标题<input name="title" maxlength="48" value="${esc(skill?.title || '')}" placeholder="从 SKILL.md 读取"></label>
        <label class="field">快捷指令<input name="slug" maxlength="28" value="${esc(skill?.slug || '')}" placeholder="如 storyboard"></label>
        <label class="field">分类<select name="category">${skill ? '' : '<option value="">自动识别</option>'}${categories(skill?.category)}</select></label>
        <label class="field mc-description-field">简介（最多 4,000 字符）
          <textarea name="description" rows="3" placeholder="用途或适用场景">${esc(skill?.description || '')}</textarea>
        </label>
      </div>`;
    }

    function guideField(skill) {
      return `<div class="mc-guide-field" ${skill ? '' : 'hidden'}>
        <label class="field">
          <span>使用说明（公开，选填）</span>
          <span class="generation-help">完整简介和使用说明均公开。说明最多 4,000 个字符，请勿填写私密指令或密钥。</span>
          <span class="generation-help">支持 Markdown：## 标题、**粗体**、&#96;行内代码&#96;、- 列表或 1. 编号。缩进两格可嵌套列表。</span>
          <textarea name="usageGuide" rows="6" ${skill ? '' : 'disabled'}
            placeholder="## 适用场景&#10;- 把故事拆成分镜&#10;## 需要提供&#10;- **必填**：剧情和目标时长&#10;- **可选**：&#10;  - 画幅比例，如 &#96;16:9&#96;">${esc(skill?.usageGuide || '')}</textarea>
        </label>
        <details class="mc-usage-guide mc-guide-preview">
          <summary>预览使用说明</summary>
          <div class="mc-guide-body mc-markdown"></div>
        </details>
      </div>`;
    }

    function renderSkillUploadPanel(skill = null) {
      editing = skill;
      sourceDrafts.clear();
      upload.innerHTML = `${skill ? `<form class="mc-admin-section" data-mc-skill-meta>
        <div class="mc-card-item-head"><h3>编辑「${esc(skill.title)}」</h3><button type="button" class="button soft" data-mc-skill-exit>退出编辑</button></div>
        ${metadataFields(skill)}
        ${skill.scope === 'global' && isAdmin ? guideField(skill) : ''}
        <div class="mc-card-item-actions"><button type="submit" class="button dark">保存元数据</button><span class="generation-help">保留正文和原有文件</span></div>
      </form>` : ''}
      <form class="mc-admin-section" data-mc-skill-form>
        <h3>${skill ? '替换内容' : '添加技能'}</h3>
        <div class="mc-skill-tabs" role="group" aria-label="技能来源">
          <button type="button" data-mc-skill-tab="zip">上传 ZIP 包</button>
          <button type="button" data-mc-skill-tab="folder">上传文件夹</button>
          <button type="button" data-mc-skill-tab="text">${skill ? '覆盖为纯文本' : '新建纯文本'}</button>
        </div>
        <div data-mc-skill-source></div>
        ${!skill && isAdmin ? '<label class="mc-skill-publish"><input type="checkbox" name="global">发布为全站共享技能（普通用户仅可调用，不能查看或下载技能原文件）</label>' : ''}
        ${!skill && isAdmin ? guideField() : ''}
        ${skill?.scope === 'global' ? '<p class="generation-help">替换后，SKILL.md 中的完整简介将公开显示。请先核对内容。</p>' : ''}
        <div class="mc-card-item-actions"><button type="submit" class="button dark">${skill ? '替换内容' : '保存技能'}</button></div>
      </form>`;
      const guide = upload.querySelector('[name=usageGuide]');
      if (guide) {
        const panel = upload.querySelector('.mc-guide-preview');
        const update = () => {
          if (!panel.open) return;
          const text = guide.value.trim();
          panel.querySelector('.mc-guide-body').replaceChildren(text.length > 4_000
            ? '使用说明超过 4,000 个字符，请精简后再预览。'
            : renderUsageGuide(text || '填写说明后即可预览。'));
        };
        panel.addEventListener('toggle', update);
        guide.addEventListener('input', update);
      }
      selectSource('zip');
    }

    function selectSource(nextMode) {
      const source = upload.querySelector('[data-mc-skill-source]');
      if (source.childElementCount) {
        if (mode === nextMode) return;
        // Keep inactive controls out of validation and FormData without losing unsaved input.
        sourceDrafts.set(mode, { nodes: [...source.children], files: selectedFiles });
      }
      mode = nextMode;
      const draft = sourceDrafts.get(mode);
      selectedFiles = draft?.files || [];
      selectionSeq++;
      for (const tab of upload.querySelectorAll('[data-mc-skill-tab]')) {
        tab.setAttribute('aria-pressed', String(tab.dataset.mcSkillTab === mode));
      }
      if (draft) {
        source.replaceChildren(...draft.nodes);
        sourceDrafts.delete(mode);
      } else if (mode === 'text') {
        source.innerHTML = `${editing?.hasBundle ? '<strong class="mc-skill-warning">保存纯文本将清除原有脚本与参考文件</strong>' : ''}
          ${editing ? '' : metadataFields()}
          <label class="field">SKILL.md<textarea name="skillMd" rows="5" required placeholder="粘贴技能说明，可包含 YAML 头部">${esc(editing?.skillMd || '')}</textarea></label>`;
      } else {
        source.innerHTML = `<label class="mc-skill-dropzone">
          <strong>选择或拖入${mode === 'zip' ? ' ZIP 包' : '技能文件夹'}</strong>
          <span>需包含 SKILL.md · 最多 100 个文件 · 压缩后不超过 20 MB</span>
          <input type="file" name="files" ${mode === 'zip' ? 'accept=".zip"' : 'webkitdirectory multiple'}>
          <span data-mc-file-selection aria-live="polite"></span>
        </label>`;
      }
    }

    function setFiles(files) {
      selectedFiles = [];
      const label = upload.querySelector('[data-mc-file-selection]');
      label.textContent = '';
      if (mode === 'zip' && (files.length !== 1 || !/\.zip$/i.test(files[0].file.name))) throw new Error('请选择一个 ZIP 包。');
      if (!files.length || files.length > 100) throw new Error('请选择包含 1 至 100 个有效文件的技能文件夹。');
      const total = files.reduce((n, f) => n + f.file.size, 0);
      if (files.some(f => f.file.size > 20 * 1024 * 1024) || total > 40 * 1024 * 1024) throw new Error('单文件最多 20 MB，技能文件总计最多 40 MB。');
      selectedFiles = files;
      label.textContent = `${mode === 'zip' ? files[0].file.name : files.length + ' 个文件'} · ${formatBytes(total)}`;
      report('');
    }

    upload.addEventListener('change', event => {
      if (event.target.name === 'global') {
        const field = event.target.form.elements.usageGuide;
        field.disabled = !event.target.checked;
        field.closest('.mc-guide-field').hidden = field.disabled;
        return;
      }
      if (busy || event.target.name !== 'files' || !event.target.files?.length) return;
      selectionSeq++;
      try {
        setFiles(Array.from(event.target.files, file => ({ file, path: file.webkitRelativePath || file.name }))
          .filter(item => mode === 'zip' || !ignoreSkillPath(item.path)));
      } catch (err) { report(err.message); }
    });
    upload.addEventListener('dragover', event => event.preventDefault());
    upload.addEventListener('drop', async event => {
      event.preventDefault();
      const input = upload.querySelector('[name="files"]');
      if (!input || busy) return;
      const seq = ++selectionSeq;
      input.value = '';
      selectedFiles = [];
      upload.querySelector('[data-mc-file-selection]').textContent = '';
      try {
        if (mode === 'zip') {
          setFiles(Array.from(event.dataTransfer.files, file => ({ file })));
        } else {
          const items = event.dataTransfer.items;
          const entry = items.length === 1 && items[0].webkitGetAsEntry?.();
          if (!entry?.isDirectory) throw new Error('请拖入一个文件夹，或点击选择文件夹。');
          const files = [];
          await readDroppedFolder(entry, files);
          if (current() && seq === selectionSeq) setFiles(files);
        }
      } catch (err) { if (current() && seq === selectionSeq) report(err.message); }
    });

    async function saveSkill(form) {
      const metaOnly = form.hasAttribute('data-mc-skill-meta');
      const fd = new FormData(form);
      const method = editing ? 'PATCH' : 'POST';
      const path = editing ? writePath(editing) : fd.has('global') ? ADMIN_SKILLS_PATH : SKILLS_PATH;
      const metadata = { expectedRevision: editing?.revision };
      if (fd.has('usageGuide') && (fd.has('global') || (metaOnly && editing?.scope === 'global'))) {
        metadata.usageGuide = fd.get('usageGuide').trim();
      }
      if (metaOnly || mode === 'text') {
        const body = { mode: metaOnly ? 'metadata' : 'text', ...metadata };
        for (const name of ['title', 'slug', 'category', 'description']) {
          const value = fd.get(name)?.trim();
          if (value || metaOnly) body[name] = value;
        }
        if (!metaOnly) body.skillMd = fd.get('skillMd');
        await apiJson(path, { method, body });
      } else {
        if (!selectedFiles.length) throw new Error('请先选择要上传的技能包。');
        const data = new FormData();
        metadata.mode = mode;
        if (mode === 'folder') metadata.filePaths = selectedFiles.map(item => item.path);
        data.append('metadata', JSON.stringify(metadata));
        selectedFiles.forEach(({ file }, i) => data.append('files', file, mode === 'zip' ? 'skill.zip' : `f-${i}.bin`));
        await apiForm(path, data, method);
      }
      if (current()) {
        clearPreview();
        renderSkillUploadPanel();
        report('已保存技能。');
      }
      if (mounted && session().epoch === epoch) await loadServerSkills();
    }

    function skillDescription(text) {
      if (!text) return '';
      const chars = [...text];
      const full = `<p class="mc-skill-description">${esc(text)}</p>`;
      if (chars.length <= 160) return full;
      // Prefer a word boundary for prose; unspaced languages still get an excerpt.
      const prefix = chars.slice(0, 160).join('');
      const boundary = prefix.lastIndexOf(' ');
      const brief = boundary > 100 ? prefix.slice(0, boundary) : prefix;
      return `<details class="mc-skill-excerpt">
        <summary><span class="mc-skill-description">${esc(brief.trimEnd())}…</span>
          <span class="mc-expand-label">展开简介</span><span class="mc-collapse-label">收起简介</span></summary>
        ${full}
      </details>`;
    }

    function renderServerSkillsSection() {
      const groups = [['personal', '我的技能'], ['global', '全站共享技能']];
      listing.innerHTML = groups.map(([scope, title]) => {
        const global = scope === 'global';
        const canView = !global || isAdmin;
        const group = serverSkills.filter(s => s.scope === scope);
        return `<h3>${title} <span class="mc-scope-tag is-${scope}">${group.length}</span></h3>
          <div class="mc-cards-list">${group.map(s => {
            const id = esc(s.id);
            const attached = attachedSkillIds.has(s.id);
            return `<article class="mc-card-item">
              <div class="mc-card-item-head"><strong>${esc(s.title)}</strong><code>/${esc(s.slug)}</code></div>
              ${skillDescription(s.description)}
              ${global && s.usageGuide ? `<details class="mc-usage-guide">
                <summary aria-label="使用说明：${esc(s.title)}">使用说明</summary>
                <div class="mc-guide-body mc-markdown">${esc(s.usageGuide)}</div>
              </details>` : ''}
              <div class="mc-skill-badges">
                <span class="mc-scope-tag is-${scope}">${global ? '全站' : '我的'}</span>
                ${!s.enabled ? '<strong class="mc-skill-warning">已停用</strong>' : ''}
                ${CATEGORY_LABELS[s.category]} · ${canView ? `${s.hasBundle ? `ZIP · ${s.fileCount} 文件 · ${s.scriptCount} 脚本 · ${s.referenceCount} 参考` : '纯文本'} · ${formatBytes(s.bundleSize || s.totalBytes)}` : '仅可调用'}
              </div>
              <div class="mc-card-item-actions">
                <button type="button" class="button ${attached ? 'dark' : 'soft'}" data-mc-skill-attach="${id}" aria-pressed="${attached}" ${!s.enabled ? 'disabled' : ''}>${attached ? '取消附带' : '本轮附带'}</button>
                ${canView ? `<button type="button" class="button soft" data-mc-skill-view="${id}">查看文件</button>
                <a class="button soft" data-mc-skill-download="${id}" href="${esc(apiUrl(`${SKILLS_PATH}/${s.id}/download`))}" download>下载 ZIP</a>
                ${!s.hasBundle ? `<button type="button" class="button soft" data-mc-skill-copy="${id}">复制 SKILL.md</button>` : ''}
                <button type="button" class="button soft" data-mc-skill-edit="${id}">编辑 / 重传更新</button>
                <button type="button" class="button soft" data-mc-skill-toggle="${id}">${s.enabled ? '停用' : '启用'}</button>
                <button type="button" class="button soft" data-mc-skill-delete="${id}">删除</button>` : ''}
              </div>
            </article>`;
          }).join('') || `<p class="generation-help">${serverSkillsLoaded ? '暂无技能。' : '技能库尚未加载。'}</p>`}</div>`;
      }).join('') + '<button type="button" class="button soft" data-mc-skill-refresh>刷新技能库</button>';
      for (const guide of listing.querySelectorAll('.mc-guide-body')) {
        guide.replaceChildren(renderUsageGuide(guide.textContent));
      }
    }

    function clearPreview() {
      previewSeq++;
      preview.hidden = true;
      preview.replaceChildren();
    }

    function fileTree(files) {
      const root = document.createElement('div');
      const folders = new Map();
      for (const file of files) {
        const parts = file.path.split('/');
        const name = parts.pop();
        let parent = root;
        let prefix = '';
        for (const part of parts) {
          prefix += part + '/';
          if (!folders.has(prefix)) {
            const folder = document.createElement('details');
            const summary = document.createElement('summary');
            summary.textContent = part + '/';
            folder.open = true;
            folder.append(summary);
            parent.append(folder);
            folders.set(prefix, folder);
          }
          parent = folders.get(prefix);
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.disabled = !file.textPreviewable;
        btn.dataset.mcSkillFile = file.path;
        btn.title = file.textPreviewable ? file.path : '二进制或大于 256 KB 的文件，请下载后查看';
        btn.textContent = name;
        parent.append(btn);
      }
      return root;
    }

    async function renderSkillPreviewPanel(id) {
      if (id.startsWith('mskg-') && !isAdmin) return;
      const seq = ++previewSeq;
      const { skill } = await apiJson(`${SKILLS_PATH}/${id}`);
      if (!current() || seq !== previewSeq) return;
      preview.hidden = false;
      preview.dataset.skillId = id;
      preview.innerHTML = `<div class="mc-card-item-head"><h3>${esc(skill.title)} · 文件预览</h3>
        <button type="button" class="button soft" data-mc-hide-preview>收起预览</button></div>
        <div class="mc-skill-preview"><div class="mc-skill-tree"></div>
          <div><strong data-mc-preview-path>SKILL.md</strong><pre role="region" aria-label="文件内容" tabindex="0"><code></code></pre></div>
        </div>`;
      preview.querySelector('.mc-skill-tree').append(fileTree(skill.files));
      preview.querySelector('code').textContent = skill.skillMd;
      preview.scrollIntoView({ block: 'nearest' });
    }

    async function readFile(path) {
      const seq = ++previewSeq;
      const data = await apiJson(`${SKILLS_PATH}/${preview.dataset.skillId}/file?path=${encodeURIComponent(path)}`);
      if (!current() || seq !== previewSeq) return;
      preview.querySelector('[data-mc-preview-path]').textContent = path;
      preview.querySelector('code').textContent = data.content;
      preview.querySelector('pre').scrollTop = 0;
    }

    async function runAction(action) {
      if (busy || !current()) return;
      busy = true;
      report('');
      try {
        await action();
      } catch (err) {
        if (current()) report(err.message || '操作失败，请稍后重试。');
      } finally {
        busy = false;
      }
    }

    async function manageSkill(btn) {
      const { mcSkillAttach, mcSkillView, mcSkillEdit, mcSkillToggle, mcSkillDelete, mcSkillCopy } = btn.dataset;
      const id = mcSkillAttach || mcSkillView || mcSkillEdit || mcSkillToggle || mcSkillDelete || mcSkillCopy;
      const skill = serverSkills.find(s => s.id === id);
      if (!skill || (skill.scope === 'global' && !isAdmin && !mcSkillAttach)) return;
      if (mcSkillAttach) {
        if (attachedSkillIds.has(id)) detachSkill(id);
        else if (!attachSkill(id)) {
          report('每轮限 3 个技能，参考素材和技能包合计最多 10 个附件、100 MB。');
          return;
        }
        renderServerSkillsSection();
      } else if (mcSkillView) {
        await renderSkillPreviewPanel(id);
      } else if (mcSkillEdit || mcSkillCopy) {
        const data = await apiJson(`${SKILLS_PATH}/${id}`);
        if (!current()) return;
        if (mcSkillEdit) {
          renderSkillUploadPanel(data.skill);
          upload.scrollIntoView({ block: 'start' });
          upload.querySelector('[name="title"]').focus({ preventScroll: true });
        } else {
          if (!navigator.clipboard) throw new Error('浏览器不支持复制，请在预览中手动复制。');
          await navigator.clipboard.writeText(data.skill.skillMd);
          report('已复制 SKILL.md。');
        }
      } else {
        if (mcSkillDelete) {
          const ok = await confirmAction({ title: `删除技能「${skill.title}」？`, description: '删除后无法恢复，历史消息中的徽章将保留。', label: '确认删除' });
          if (!ok || !current()) return;
          await apiJson(writePath(skill), {
            method: 'DELETE',
            headers: skill.revision ? { 'X-Muse-Skill-Revision': skill.revision } : {}
          });
        } else {
          const { skill: updated } = await apiJson(writePath(skill), {
            method: 'PATCH',
            body: { enabled: !skill.enabled, expectedRevision: skill.revision }
          });
          // A list refresh can be newer than the open draft. Only advance its own base revision.
          if (editing?.id === id && editing.revision === skill.revision && updated.revision) {
            editing.revision = updated.revision;
            editing.enabled = updated.enabled;
          }
        }
        if (!mounted || session().epoch !== epoch) return;
        if (mcSkillDelete || skill.enabled) detachSkill(id);
        if (mcSkillDelete && editing?.id === id) renderSkillUploadPanel();
        if (mcSkillDelete && preview.dataset.skillId === id) clearPreview();
        await loadServerSkills();
      }
    }

    dlg.addEventListener('skillsrefresh', renderServerSkillsSection);
    dlg.addEventListener('click', event => {
      const btn = event.target.closest('button');
      if (!btn || busy) return;
      const data = btn.dataset;
      if (data.mcSkillTab) selectSource(data.mcSkillTab);
      else if (btn.hasAttribute('data-mc-skill-exit')) renderSkillUploadPanel();
      else if (btn.hasAttribute('data-mc-skill-refresh')) void loadServerSkills();
      else if (btn.hasAttribute('data-mc-hide-preview')) clearPreview();
      else if (data.mcSkillFile) void runAction(() => readFile(data.mcSkillFile));
      else if (listing.contains(btn)) void runAction(() => manageSkill(btn));
    });
    dlg.addEventListener('submit', event => {
      if (!upload.contains(event.target)) return;
      event.preventDefault();
      void runAction(() => saveSkill(event.target));
    });

    renderSkillUploadPanel();
    renderServerSkillsSection();
    dlg.addEventListener('click', event => {
      if (event.target === dlg || event.target.closest('[data-mc-sub-close]')) {
        dlg.close();
        return;
      }
    });
    dlg.addEventListener('close', () => {
      dlg.remove();
      if (subDialog === dlg) subDialog = null;
    }, { once: true });
    hostEl.append(dlg);
    subDialog = dlg;
    dlg.showModal();
    void loadServerSkills();
    if (previewId) void runAction(() => renderSkillPreviewPanel(previewId));
  }

  async function handleHandoff() {
    if (!activeThread || !activeThread.messages?.length) return;
    const source = activeThread;
    const startThreadId = source.id;
    const startEpoch = session().epoch;
    const startUserId = session().user?.id || null;
    const startDraftVersion = draftVersion;
    const handoffText = buildHandoffText(source);
    const title = `续聊：${String(source.title || '未命名对话').slice(0, 60)}`.slice(0, 70);
    const created = await createNewThread({
      switchTo: true,
      title,
      shouldSwitch: () =>
        mounted &&
        session().epoch === startEpoch &&
        (session().user?.id || null) === startUserId &&
        activeThread?.id === startThreadId &&
        draftVersion === startDraftVersion
    });
    if (!created || !mounted) return;
    if (session().epoch !== startEpoch || (session().user?.id || null) !== startUserId) return;
    if (activeThread?.id !== created.id || draftVersion !== startDraftVersion) return;
    const ta = hostEl?.querySelector('[data-mc-input]');
    if (ta && !(ta.value || '').trim()) {
      ta.value = handoffText;
      updateDraftText(handoffText);
      closeSlashMenu();
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
      ta.focus();
      ta.setSelectionRange(handoffText.length, handoffText.length);
      toast('已新建对话并填入上下文摘要，补充下一句后发送即可。');
    }
  }

  async function handleDecision(btn) {
    const card = btn.closest('[data-mc-approval]');
    const id = card?.dataset.mcApproval;
    if (!id || sending || syncing || activeThread?.status !== 'idle') return;
    const approval = activeThread.messages.find(m => m.approval?.id === id)?.approval;
    if (!approval) return;
    if (approval.tool === 'network' && !(approval.expiresAt > Date.now())) {
      renderMessages();
      return;
    }
    const action = btn.dataset.mcDecision;
    const threadId = activeThread.id;
    const epoch = session().epoch;
    const current = () => mounted && session().epoch === epoch && activeThread?.id === threadId;
    syncing = true;
    card.querySelectorAll('button').forEach(button => { button.disabled = true; });
    renderHeader();
    updateComposerControls();
    try {
      const data = await apiJson(`api/muse-chat/threads/${threadId}/approval`, { method: 'POST', body: { id, action } });
      if (!mounted || session().epoch !== epoch) return;
      upsertThreadSummary(data.thread);
      renderThreadList();
      if (current()) {
        activeThread = data.thread;
        renderMessages();
        toast(action === 'deny' ? '已拒绝本次调用，正在同步' : '已允许本次调用，正在同步');
      }
    } catch (err) {
      if (current()) {
        toast(err.message || '决定未确认，请同步核对。');
        await selectThread(threadId);
      }
      return;
    } finally {
      syncing = false;
      if (mounted) {
        card.querySelectorAll('button').forEach(button => { button.disabled = false; });
        renderHeader();
        updateComposerControls();
      }
    }
    if (current()) await handleSync();
  }

  async function handleSync() {
    const hasSyncTarget = Boolean(activeThread?.canSync ?? activeThread?.museThreadUrl);
    if (statusData?.protocolConfigured === false || syncing || sending || !hasSyncTarget || activeThread.status === 'running') return;
    const threadId = activeThread.id;
    const startEpoch = session().epoch;
    syncing = true;
    renderHeader();
    updateComposerControls();
    try {
      const data = await apiJson(`api/muse-chat/threads/${threadId}/sync`, { method: 'POST' });
      if (!mounted || session().epoch !== startEpoch) return;
      if (data.quota && statusData) {
        statusData.quota = data.quota;
        renderQuotaCard();
      }
      if (data.thread) {
        upsertThreadSummary(data.thread);
        renderThreadList();
        if (activeThread?.id === threadId) {
          activeThread = data.thread;
          renderMessages({ preserveScroll: false });
        }
      }
      if (data.added > 0) {
        toast(data.mediaCount > 0 ? `已同步新消息（含 ${data.mediaCount} 个附件）` : '已同步 Muse 最新消息');
      } else if (data.pendingApproval || data.approvalNotice) {
        toast(data.approvalNotice || '请核对本轮工具授权请求');
      } else if (data.legacyUnmatched) {
        toast('旧对话没有唯一可核对的历史记录，请在 Muse 官网确认。');
      } else if (data.pendingVerification) {
        toast('Muse 回复状态尚待核对，已保留进度，请稍后再试');
      } else if (data.generating) {
        toast('Muse 仍在生成中，请稍后再同步');
      } else {
        toast('暂无新的 Muse 消息或附件');
      }
    } catch (err) {
      if (mounted && session().epoch === startEpoch) {
        toast(err?.message || '同步失败，请稍后重试。');
      }
    } finally {
      syncing = false;
      if (mounted) {
        renderHeader();
        updateComposerControls();
      }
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
    const reason = statusData?.unavailableReason || null;
    const isAdmin = user?.role === 'admin';
    const protocolReason = reason === 'protocol_unconfigured' || reason === 'protocol_invalid_token' || reason === 'protocol_unauthorized' || reason === 'protocol_unreachable'
      ? reason
      : (statusData?.protocolConfigured === false ? 'protocol_unconfigured' : null);
    const serviceBlocked = Boolean(protocolReason) || (!statusData?.enabled && !isAdmin);
    const accountReason = !activeThread?.bound && statusData && (
      ['no_accounts', 'all_cvm_blocked', 'all_proxy_unavailable', 'all_exhausted'].includes(reason)
        ? reason
        : (!statusData.hasAccounts ? (statusData.allAccountsQuotaExhausted ? 'all_exhausted' : 'no_accounts') : null)
    );
    const noAccount = Boolean(accountReason);

    if (bannerEl) {
      if (isUnavailable) {
        bannerEl.hidden = false;
        bannerEl.className = 'mc-banner warn';
        const hasContext = Boolean(activeThread?.messages?.length);
        bannerEl.innerHTML = `<span>${esc(activeThread.unavailableReason || '该对话原绑定的 Muse 账号已不可用，无法继续在原上下文发送。')}</span>` +
          `<div style="display:flex;gap:8px;flex-shrink:0;">` +
          (hasContext ? `<button type="button" class="button dark" data-mc-handoff>带上下文续聊</button>` : '') +
          `<button type="button" class="button ${hasContext ? 'soft' : 'dark'}" data-mc-new-thread>新开空白对话</button></div>`;
      } else if (protocolReason) {
        bannerEl.hidden = false;
        bannerEl.className = 'mc-banner warn';
        if (protocolReason === 'protocol_unconfigured') {
          bannerEl.textContent = isAdmin ? '尚未配置 Muse 协议服务令牌。' : 'Muse 对话暂不可用（协议服务令牌未配置），请联系管理员。';
        } else if (protocolReason === 'protocol_invalid_token') {
          bannerEl.textContent = isAdmin ? 'Muse 协议服务令牌格式无效，请检查服务环境配置。' : 'Muse 对话暂不可用（协议服务令牌配置异常），请联系管理员。';
        } else if (protocolReason === 'protocol_unauthorized') {
          bannerEl.textContent = isAdmin ? '本地协议服务令牌校验失败，请确认主站与协议服务使用同一令牌。' : 'Muse 对话暂不可用，请联系管理员检查协议服务令牌。';
        } else {
          bannerEl.textContent = isAdmin ? '无法连接本地协议服务，请检查协议服务进程与监听地址。' : '无法连接本地协议服务，请稍后重试或联系管理员。';
        }
      } else if (serviceBlocked) {
        bannerEl.hidden = false;
        bannerEl.className = 'mc-banner warn';
        bannerEl.textContent = '管理员尚未开启 Muse 对话服务。';
      } else if (noAccount) {
        bannerEl.hidden = false;
        bannerEl.className = 'mc-banner warn';
        if (accountReason === 'all_cvm_blocked') {
          bannerEl.textContent = isAdmin
            ? '当前账号均要求 CVM 验证，纯协议模式暂不支持，请在「账号池」导入兼容账号。'
            : '当前账号均要求 CVM 验证，纯协议模式暂不支持，请联系管理员处理。';
        } else if (accountReason === 'all_proxy_unavailable') {
          bannerEl.textContent = isAdmin
            ? '当前账号代理线路均不可用，请在「账号池」检查代理线路配置。'
            : '当前账号代理线路均不可用，请稍后重试或联系管理员处理。';
        } else if (accountReason === 'all_exhausted') {
          bannerEl.textContent = isAdmin
            ? '当前账号官网额度均已用尽，请点击右上方「账号池」补充账号或重新检测额度。'
            : '当前账号官网额度均已用尽，请稍后重试或联系管理员处理。';
        } else {
          bannerEl.textContent = isAdmin
            ? '暂无可用账号，请点击右上方「账号池」导入 Cookie。'
            : '暂无可用账号，请联系管理员导入 Cookie。';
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
    if (attachBtn) attachBtn.disabled = Boolean(isRunning || blocked || sending || syncing);
    if (sendBtn) {
      sendBtn.hidden = Boolean(isRunning);
      sendBtn.disabled = Boolean(sending || syncing || blocked || isRunning);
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
          const wasRunning = activeThread.status === 'running';
          const prevThreadId = activeThread?.id || null;
          activeThread = data.thread;
          if (prevThreadId !== activeThread?.id) {
            attachedSkillIds.clear();
            renderAttachedCards();
            renderQuickStrip();
          }
          upsertThreadSummary(activeThread);
          renderThreadList();
          renderHeader();
          renderMessages({ preserveScroll: true });
          updateComposerControls();
          if (wasRunning && activeThread.status !== 'running') {
            notifyCompletionIfHidden(activeThread);
          }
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
    try {
      const data = await apiJson(`api/muse-chat/threads/${threadId}`);
      if (!mounted || seq !== mountSeq) return;
      const prevThreadId = activeThread?.id || null;
      activeThread = data.thread;
      if (prevThreadId !== activeThread?.id) {
        attachedSkillIds.clear();
        renderAttachedCards();
        renderQuickStrip();
      }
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

  async function createNewThread({ switchTo = true, title, clearCards = true, shouldSwitch = null } = {}) {
    if (switchTo) cancelReferenceDownloads();
    const seq = switchTo ? ++mountSeq : mountSeq;
    try {
      const body = title ? { title } : {};
      const data = await apiJson('api/muse-chat/threads', { method: 'POST', body });
      const created = data.thread;
      if (!mounted) return null;
      upsertThreadSummary(created);
      const canSwitch = switchTo && seq === mountSeq && (!shouldSwitch || shouldSwitch());
      if (canSwitch) {
        activeThread = created;
        if (clearCards) {
          attachedSkillIds.clear();
          renderAttachedCards();
          renderQuickStrip();
        }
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
    if (statusData?.protocolConfigured === false || sending || syncing || !hostEl) return;
    const textarea = hostEl.querySelector('[data-mc-input]');
    const rawText = textarea ? textarea.value : draftText;
    const usedSkillIds = [...attachedSkillIds];
    if (!canAttachSkills(activeSkills())) return;
    if (!rawText.trim() && !pendingFiles.length && !usedSkillIds.length) {
      toast('请输入消息内容，或附带参考素材、技能。');
      textarea?.focus();
      return;
    }
    const text = rawText;
    if (text.length > MAX_PROMPT_CHARS) {
      toast(`消息文本不能超过 ${MAX_PROMPT_CHARS} 字符。`);
      return;
    }

    sending = true;
    const epoch = session().epoch;
    const sentTextVersion = textVersion;
    const filesSnapshot = pendingFiles.slice();
    let selection = mountSeq;
    updateComposerControls();
    try {
      let targetThread = activeThread;
      if (!targetThread) {
        const creation = createNewThread({ switchTo: true, clearCards: false });
        selection = mountSeq;
        targetThread = await creation;
        if (!targetThread || session().epoch !== epoch) return;
      }
      if (targetThread.status === 'running') {
        toast('上一轮回复尚未完成，请稍候或先停止。');
        return;
      }

      let resp;
      if (filesSnapshot.length) {
        const fd = new FormData();
        fd.append('metadata', JSON.stringify({ text, skillIds: usedSkillIds }));
        for (const item of filesSnapshot) {
          fd.append('files', item.file, item.file.name);
        }
        resp = await apiForm(`api/muse-chat/threads/${targetThread.id}/messages`, fd);
      } else {
        resp = await apiJson(`api/muse-chat/threads/${targetThread.id}/messages`, {
          method: 'POST',
          body: { text, skillIds: usedSkillIds }
        });
      }

      // The shared composer may now be showing another thread. Consume only the sent snapshot.
      if (session().epoch !== epoch) return;
      const input = mounted && hostEl?.querySelector('[data-mc-input]');
      if (sentTextVersion === textVersion && (input ? input.value : draftText) === rawText) {
        updateDraftText('');
        if (input) {
          input.value = '';
          input.style.height = 'auto';
          closeSlashMenu();
        }
      }
      pendingFiles = pendingFiles.filter(item => {
        if (!filesSnapshot.includes(item)) return true;
        if (item.url) URL.revokeObjectURL(item.url);
        return false;
      });
      if (!mounted) return;
      renderPendingFiles();
      upsertThreadSummary(resp.thread);
      renderThreadList();
      if (activeThread?.id !== targetThread.id) return;
      if (selection === mountSeq) {
        for (const sid of usedSkillIds) attachedSkillIds.delete(sid);
        renderAttachedCards();
        renderQuickStrip();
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
      } else if (mounted && usedSkillIds.length && (err.status === 400 || err.status === 404)) {
        void loadServerSkills();
      }
      toast(err.message || '发送失败，请重试。');
    } finally {
      sending = false;
      updateComposerControls();
    }
  }

  async function refreshStatusOnly() {
    const epoch = session().epoch;
    try {
      const s = await apiJson('api/muse-chat/status');
      if (!mounted || session().epoch !== epoch) return;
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
      toast('正在停止等待，上游结果仍可稍后同步。');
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
          <div class="mc-thread-search">
            <input type="search" value="${esc(threadFilter)}" placeholder="搜索对话标题或账号…" aria-label="搜索对话" data-mc-thread-search>
            <button type="button" class="mc-thread-search-clear" data-mc-thread-search-clear aria-label="清空搜索" ${threadFilter ? '' : 'hidden'}>${mcIcon('x')}</button>
          </div>
        </div>
        <div class="mc-thread-list" data-mc-threads></div>
      </aside>
      <section class="mc-main" aria-label="Muse 对话窗口">
        <header class="mc-header" data-mc-header></header>
        <div class="mc-msg-search" data-mc-msg-search ${msgSearchOpen ? '' : 'hidden'}>
          <input type="search" value="${esc(msgSearchQuery)}" placeholder="搜索当前对话中的消息内容…" aria-label="搜索当前对话" data-mc-msg-search-input>
          <span class="mc-msg-search-count" data-mc-msg-search-count></span>
          <button type="button" class="button soft" data-mc-msg-search-prev>上一处</button>
          <button type="button" class="button soft" data-mc-msg-search-next>下一处</button>
          <button type="button" class="icon-button" data-mc-msg-search-close aria-label="关闭搜索">${mcIcon('x')}</button>
        </div>
        <div class="mc-messages" data-mc-messages></div>
        <div class="mc-banner" data-mc-banner hidden></div>
        <div class="mc-composer">
          <div class="mc-slash-menu" id="mc-slash-listbox" role="listbox" aria-label="快捷指令模板" data-mc-slash-menu hidden></div>
          <div class="mc-quick-strip" data-mc-quick-strip></div>
          <div class="mc-attached-cards" data-mc-attached-cards hidden></div>
          <div class="mc-pending-files" data-mc-pending hidden></div>
          <div class="mc-composer-box">
            <textarea rows="2" maxlength="${MAX_PROMPT_CHARS}" placeholder="向 Muse 发送消息，输入 / 唤起快捷模板，也可粘贴或拖入参考文件…（Enter 发送，Shift+Enter 换行）" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="mc-slash-listbox" data-mc-input></textarea>
            <div class="mc-composer-bar">
              <div class="mc-composer-left">
                <input type="file" hidden multiple data-mc-file-input>
                <button type="button" class="button soft mc-attach-btn" data-mc-attach>${mcIcon('paperclip')}<span>添加参考素材</span></button>
                <span class="mc-file-hint" data-mc-file-count></span>
              </div>
              <div class="mc-composer-right">
                <button type="button" class="button dark mc-send-btn" data-mc-send>${mcIcon('send')}<span>发送</span></button>
                <button type="button" class="button soft mc-cancel-btn" data-mc-cancel hidden>${mcIcon('stop')}<span>停止等待</span></button>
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
    const threadSearchInput = hostEl.querySelector('[data-mc-thread-search]');
    const threadSearchClear = hostEl.querySelector('[data-mc-thread-search-clear]');
    const msgSearchInput = hostEl.querySelector('[data-mc-msg-search-input]');

    if (textarea && draftText) textarea.value = draftText;

    threadSearchInput?.addEventListener('input', () => {
      threadFilter = threadSearchInput.value;
      if (threadSearchClear) threadSearchClear.hidden = !threadFilter;
      renderThreadList();
    });

    msgSearchInput?.addEventListener('input', () => {
      msgSearchQuery = msgSearchInput.value;
      msgSearchIdx = -1;
      applyMsgSearchState({ scrollToCurrent: true });
    });
    msgSearchInput?.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (!msgSearchHits.length) return;
        msgSearchIdx = event.shiftKey
          ? (msgSearchIdx - 1 + msgSearchHits.length) % msgSearchHits.length
          : (msgSearchIdx + 1) % msgSearchHits.length;
        applyMsgSearchState({ scrollToCurrent: true });
      } else if (event.key === 'Escape') {
        msgSearchOpen = false;
        renderHeader();
        applyMsgSearchState();
      }
    });

    textarea?.addEventListener('input', () => {
      updateDraftText(textarea.value);
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(180, textarea.scrollHeight)}px`;
      updateSlashMenu();
    });

    textarea?.addEventListener('keydown', event => {
      if (slashItems.length) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          slashActiveIdx = (slashActiveIdx + 1) % slashItems.length;
          updateSlashMenu();
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          slashActiveIdx = (slashActiveIdx - 1 + slashItems.length) % slashItems.length;
          updateSlashMenu();
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          closeSlashMenu();
          return;
        }
        if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          applySlashChoice(slashActiveIdx);
          return;
        }
      }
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
      if (btn.matches('[data-mc-thread-search-clear]')) {
        threadFilter = '';
        if (threadSearchInput) threadSearchInput.value = '';
        btn.hidden = true;
        renderThreadList();
        return;
      }
      if (btn.matches('[data-mc-msg-search-toggle]')) {
        msgSearchOpen = !msgSearchOpen;
        renderHeader();
        applyMsgSearchState({ scrollToCurrent: msgSearchOpen });
        if (msgSearchOpen) hostEl.querySelector('[data-mc-msg-search-input]')?.focus();
        return;
      }
      if (btn.matches('[data-mc-msg-search-close]')) {
        msgSearchOpen = false;
        renderHeader();
        applyMsgSearchState();
        return;
      }
      if (btn.matches('[data-mc-msg-search-prev]')) {
        if (!msgSearchHits.length) return;
        msgSearchIdx = (msgSearchIdx - 1 + msgSearchHits.length) % msgSearchHits.length;
        applyMsgSearchState({ scrollToCurrent: true });
        return;
      }
      if (btn.matches('[data-mc-msg-search-next]')) {
        if (!msgSearchHits.length) return;
        msgSearchIdx = (msgSearchIdx + 1) % msgSearchHits.length;
        applyMsgSearchState({ scrollToCurrent: true });
        return;
      }
      if (btn.matches('[data-mc-notify-toggle]')) {
        if (notifyEnabled) {
          if (!writeLocalFlag(userStorageKey(LS_NOTIFY_ENABLED, activeStorageUid), false)) {
            toast('保存通知偏好失败，请检查浏览器本地存储。');
            return;
          }
          notifyEnabled = false;
          renderHeader();
          toast('已关闭审批与完成通知');
        } else if (typeof Notification === 'undefined') {
          toast('当前浏览器不支持桌面通知，仍会在标签页标题提示。');
        } else {
          const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission().catch(() => 'denied');
          const nextNotify = perm === 'granted';
          if (!writeLocalFlag(userStorageKey(LS_NOTIFY_ENABLED, activeStorageUid), nextNotify)) {
            toast('保存通知偏好失败，请检查浏览器本地存储。');
            return;
          }
          notifyEnabled = nextNotify;
          renderHeader();
          toast(notifyEnabled ? '已开启审批与完成桌面通知' : '未获得浏览器通知权限，将仅在标签页标题提示');
        }
        return;
      }
      if (btn.matches('[data-mc-decision]')) {
        void handleDecision(btn);
        return;
      }
      if (btn.matches('[data-mc-sync]')) {
        void handleSync();
        return;
      }
      if (btn.matches('[data-mc-handoff]')) {
        void handleHandoff();
        return;
      }
      if (btn.matches('[data-mc-open-cards]')) {
        openSkillLibrary();
        return;
      }
      if (btn.matches('[data-mc-open-quick]')) {
        openQuickPromptManager();
        return;
      }
      if (btn.dataset.mcDetachSkill) {
        detachSkill(btn.dataset.mcDetachSkill);
        return;
      }
      if (btn.dataset.mcSlashIdx !== undefined) {
        applySlashChoice(Number(btn.dataset.mcSlashIdx));
        return;
      }
      if (btn.dataset.mcQuickId && textarea) {
        const item = quickPrompts.find(q => q.id === btn.dataset.mcQuickId);
        if (!item) return;
        textarea.value = item.content;
        updateDraftText(item.content);
        closeSlashMenu();
        textarea.style.height = 'auto';
        taResize(textarea);
        textarea.focus();
        if (event.shiftKey) void handleSend();
        return;
      }
      if (btn.dataset.mcCopyMsg) {
        const m = activeThread?.messages?.find(item => item.id === btn.dataset.mcCopyMsg);
        if (m?.text) {
          navigator.clipboard?.writeText(m.text).then(() => toast('消息内容已复制'), () => toast('复制失败'));
        }
        return;
      }
      if (btn.dataset.mcReuseMsg && textarea) {
        const msgs = activeThread?.messages || [];
        const target = msgs.find(item => item.id === btn.dataset.mcReuseMsg);
        const userTurn = target?.role === 'user' ? target :
          target?.turnId && msgs.find(item => item.role === 'user' && item.turnId === target.turnId);
        const sourceText = userTurn?.text || '';
        const restoredSkillIds = (userTurn?.skills || []).map(s => s.id)
          .filter(id => serverSkills.some(s => s.id === id && s.enabled !== false)).slice(0, MAX_SKILLS);
        if (sourceText || restoredSkillIds.length) {
          if (!canAttachSkills(activeSkills(new Set(restoredSkillIds)))) return;
          attachedSkillIds.clear();
          for (const id of restoredSkillIds) attachedSkillIds.add(id);
          refreshSkillControls();
          textarea.value = sourceText;
          updateDraftText(sourceText);
          closeSlashMenu();
          taResize(textarea);
          textarea.focus();
          toast(restoredSkillIds.length < (userTurn?.skills?.length || 0)
            ? '已填入可用内容，部分技能已删除或停用。' : '已填入输入框，可修改后重新发送');
        } else if (userTurn?.skills?.length) {
          toast('原消息的技能已删除或停用，无法重用。');
        }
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
        updateDraftText(textarea.value);
        closeSlashMenu();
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
            attachedSkillIds.clear();
            refreshSkillControls();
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

    function taResize(ta) {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
    }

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
    renderQuickStrip();
    renderAttachedCards();
    renderPendingFiles();
    updateComposerControls();
  }

  async function mount(host, { threadId = null } = {}) {
    if (!host) return;
    hostEl = host;
    mounted = true;
    clearPoll();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityRestore);
      document.addEventListener('visibilitychange', handleVisibilityRestore);
      clearUnreadTitle();
    }
    const seq = ++mountSeq;
    const { user, epoch } = session();
    syncUserScopedState(user?.id || null);

    if (!user) {
      hostEl.innerHTML = `<div class="page-wrap"><div class="page-empty">${navIcon('message-square')}<h3>登录后使用 Muse 对话</h3><p>直接向 Muse 发送文字与参考文件，生成记录会自动保存在你的私有对话空间中。</p><button type="button" class="button dark" data-mc-login>登录 / 注册</button></div></div>`;
      hostEl.querySelector('[data-mc-login]')?.addEventListener('click', () => login?.());
      return;
    }

    hostEl.innerHTML = '<div class="mc-loading"><p class="page-loading">正在加载 Muse 对话…</p></div>';
    try {
      void loadServerSkills();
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
    clearTimeout(approvalTimer);
    clearTimeout(backgroundTimer);
    backgroundTimer = null;
    cancelReferenceDownloads();
    mountSeq++;
    clearPoll();
    closeLightbox();
    closeSubDialog();
    clearUnreadTitle();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityRestore);
    }
    renamingThreadId = null;
  }

  function dispose() {
    unmount();
    syncUserScopedState(null);
    statusData = null;
    threads = [];
    activeThread = null;
    renderedThreadId = null;
    renderedMsgNodes.clear();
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
  let quotaWriteSession;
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

      <section class="mc-admin-section" data-mc-protocol-section>
        <h3>协议服务状态</h3>
        <p class="generation-help" data-mc-protocol-status>正在检查协议服务…</p>
        <div class="access-actions">
          <button type="button" class="button soft" data-mc-sweep-wal disabled>恢复孤儿 WAL</button>
        </div>
        <p class="auth-feedback" role="status" data-mc-sweep-status></p>
      </section>

      <form class="mc-admin-section" data-mc-cfg-form>
        <h3>服务开关与超时</h3>
        <label class="mc-switch"><input type="checkbox" name="enabled" disabled><span>向所有已登录用户启用「Muse 对话」入口</span></label>
        <label class="mc-switch"><input type="checkbox" name="memoryIsolationGuard" disabled><span>新会话首轮注入隔离提示（避免公共号池跨用户引用记忆）</span></label>
        <label class="mc-switch"><input type="checkbox" name="autoApproveSafeTools" disabled><span>自动批准可识别的低风险单次工具授权（默认关闭；未知或高风险操作停止等待）</span></label>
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
          <label class="field">用户（邮箱、昵称或 ID）<input name="userId" placeholder="输入邮箱、昵称或 user-uuid" required></label>
          <button type="button" class="button soft" data-mc-user-lookup>查询</button>
        </div>
        <div class="mc-user-candidates" data-mc-user-candidates hidden></div>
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

    const panel = dialog.firstElementChild;
    const alive = () => panel.isConnected && dialog.open && dialog.contains(panel) && session().epoch === epoch;
    const q = sel => panel.querySelector(sel);
    if (quotaWriteSession?.epoch !== epoch || quotaWriteSession?.userId !== user.id) {
      quotaWriteSession = { epoch, userId: user.id, pending: new Map() };
    }
    const pendingWritesByUid = quotaWriteSession.pending;

    try {
      const [cfgRes, quotaRes] = await Promise.all([
        apiJson('api/admin/muse-chat/config'),
        apiJson('api/admin/muse-chat/quota/defaults')
      ]);
      if (!alive()) return;

      q('[data-mc-admin-summary]').textContent =
        `共享并发上限：总计 ${cfgRes.scheduler?.total ?? 1} / 单用户 ${cfgRes.scheduler?.perUser ?? 1}（在「通用生成服务 → 额度与并发管理」调节）· 账号池健康 ${cfgRes.stats?.healthy ?? 0} / 启用 ${cfgRes.stats?.enabled ?? 0}`;

      const renderProtocolBox = (proto, diag) => {
        const el = q('[data-mc-protocol-status]');
        if (!el) return;
        const p = proto || {};
        const d = diag || {};
        const parts = [];
        if (p.mode === 'unconfigured') {
          parts.push('状态：未配置协议服务令牌');
        } else {
          parts.push(`状态：${p.ok ? '在线' : '不可用'}`);
          if (p.mode) parts.push(`模式：${p.mode}`);
          if (p.version) parts.push(`版本：${p.version}`);
          if (p.authChecked === false) parts.push('令牌校验：未通过或未校验');
          else if (p.authChecked === true) parts.push('令牌校验：通过');
          parts.push(`会话槽位：${p.used ?? '—'}/${p.max ?? '—'}`);
          parts.push(`辅助槽位：${p.opsUsed ?? '—'}/${p.opsMax ?? '—'}`);
        }
        const orphanCount = d.orphanCount ?? p.orphanCount ?? 0;
        const recoveryFailures = d.recoveryFailures ?? p.recoveryFailures ?? 0;
        parts.push(`孤儿 WAL：${orphanCount}`);
        if (recoveryFailures) parts.push(`恢复失败：${recoveryFailures}`);
        if (p.error) parts.push(`错误：${p.error}`);
        el.textContent = parts.join(' · ');
      };
      renderProtocolBox(cfgRes.protocol, cfgRes.diagnostics || cfgRes.protocol);

      const sweepBtn = q('[data-mc-sweep-wal]');
      const sweepStatus = q('[data-mc-sweep-status]');
      sweepBtn.disabled = cfgRes.protocol?.mode === 'unconfigured';
      sweepBtn.addEventListener('click', async () => {
        sweepBtn.disabled = true;
        sweepStatus.textContent = '正在扫描并恢复孤儿 WAL…';
        try {
          const res = await apiJson('api/admin/muse-chat/protocol/sweep-wal', { method: 'POST', body: {} });
          if (!alive()) return;
          renderProtocolBox(res.protocol || cfgRes.protocol, res.diagnostics || res.protocol);
          const rec = res.recovered;
          const recText = Array.isArray(rec)
            ? `${rec.length}`
            : (typeof rec === 'number'
              ? `${rec}`
              : (rec && typeof rec === 'object' ? `${rec.recovered ?? rec.count ?? 0}` : '0'));
          const orphans = res.diagnostics?.orphanCount ?? res.protocol?.orphanCount ?? 0;
          sweepStatus.textContent = `已完成 WAL 恢复：已恢复 ${recText} 项，剩余孤儿 WAL ${orphans} 项。`;
        } catch (err) {
          if (alive()) sweepStatus.textContent = err.message || '恢复孤儿 WAL 失败。';
        } finally {
          if (alive()) sweepBtn.disabled = false;
        }
      });

      const cfgForm = q('[data-mc-cfg-form]');
      cfgForm.elements.enabled.checked = Boolean(cfgRes.config?.enabled);
      cfgForm.elements.memoryIsolationGuard.checked = Boolean(cfgRes.config?.memoryIsolationGuard);
      cfgForm.elements.autoApproveSafeTools.checked = Boolean(cfgRes.config?.autoApproveSafeTools);
      cfgForm.elements.turnTimeoutSec.value = cfgRes.config?.turnTimeoutSec ?? 480;
      cfgForm.elements.enabled.disabled =
        cfgForm.elements.memoryIsolationGuard.disabled =
        cfgForm.elements.autoApproveSafeTools.disabled =
        cfgForm.elements.turnTimeoutSec.disabled =
        cfgForm.querySelector('[type="submit"]').disabled = false;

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
              memoryIsolationGuard: cfgForm.elements.memoryIsolationGuard.checked,
              autoApproveSafeTools: cfgForm.elements.autoApproveSafeTools.checked,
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
      const candBox = q('[data-mc-user-candidates]');
      const saveUserBtn = userForm.querySelector('[type="submit"]');
      const resetUserBtn = q('[data-mc-user-reset]');
      const USER_ID_RE = /^user-[0-9a-f-]{36}$/;
      let quotaQuerySeq = 0;
      let lookupInFlight = false;
      let resolvedQuotaUid = '';
      const candidateWrites = new WeakMap();

      function isUidWriting(uid) {
        return pendingWritesByUid.has(uid);
      }

      function acquireUidWrite(uid) {
        let finish;
        pendingWritesByUid.set(uid, new Promise(resolve => { finish = resolve; }));
        return errorMessage => {
          pendingWritesByUid.delete(uid);
          finish(errorMessage);
        };
      }

      function syncQuotaActionButtons() {
        const curUid = userForm.elements.userId.value.trim();
        const readyToSave = !lookupInFlight &&
          Boolean(resolvedQuotaUid) &&
          curUid === resolvedQuotaUid &&
          !isUidWriting(resolvedQuotaUid);
        if (saveUserBtn) saveUserBtn.disabled = !readyToSave;
        if (resetUserBtn) resetUserBtn.disabled = !readyToSave;
      }
      syncQuotaActionButtons();

      userForm.elements.userId.addEventListener('input', () => {
        const curUid = userForm.elements.userId.value.trim();
        if (resolvedQuotaUid && curUid === resolvedQuotaUid && !lookupInFlight) {
          candBox.hidden = true;
          candBox.innerHTML = '';
          syncQuotaActionButtons();
          return;
        }
        quotaQuerySeq++;
        lookupInFlight = false;
        if (curUid !== resolvedQuotaUid) {
          resolvedQuotaUid = '';
          userForm.elements.imageDaily.value = '';
          userForm.elements.videoDaily.value = '';
          userStatus.textContent = curUid ? '目标用户已变更，请先点击「查询」加载该用户当前额度。' : '';
        }
        candBox.hidden = true;
        candBox.innerHTML = '';
        syncQuotaActionButtons();
      });

      async function fetchQuotaForUid(uid, pickedUser = null, reqSeq = quotaQuerySeq, lookupWrite = null) {
        const pending = pendingWritesByUid.get(uid);
        const u = await apiJson(`api/admin/muse-chat/quota/${encodeURIComponent(uid)}`);
        if (!alive() || reqSeq !== quotaQuerySeq) return;
        userForm.elements.userId.value = uid;
        resolvedQuotaUid = pending ? '' : uid;
        candBox.hidden = true;
        candBox.innerHTML = '';
        userForm.elements.imageDaily.value = u.imageDaily;
        userForm.elements.videoDaily.value = u.videoDaily;
        syncQuotaActionButtons();
        const who = pickedUser
          ? `${pickedUser.nickname || pickedUser.email || uid}（${pickedUser.email || uid}）：`
          : '';
        const writeNotice = pending ? '（有写入请求尚未结束，完成后才可继续保存或重置）' : '';
        userStatus.textContent = (u.exempt
          ? `${who}管理员不限额度（今日已用生图 ${u.image?.used ?? 0} 张、视频 ${u.video?.used ?? 0} 个）。`
          : `${who}${u.customLimits ? '自定义额度' : '跟随默认'}：今日生图已用 ${u.image?.used ?? 0}/${u.imageDaily}，视频已用 ${u.video?.used ?? 0}/${u.videoDaily}。`) + writeNotice;
        if (pending || lookupWrite) {
          // A reopened panel can see the pre-write snapshot. Only its own query may refresh it.
          const writeError = await (pending || lookupWrite);
          if (!alive() || reqSeq !== quotaQuerySeq) return;
          if (pending) await fetchQuotaForUid(uid, pickedUser, reqSeq);
          if (writeError && alive() && reqSeq === quotaQuerySeq && resolvedQuotaUid === uid) {
            userStatus.textContent = `${writeError} ${userStatus.textContent}`;
          }
        }
      }

      async function lookupUserAndQuota() {
        if (!userForm.elements.userId.reportValidity()) return;
        const reqSeq = ++quotaQuerySeq;
        lookupInFlight = true;
        resolvedQuotaUid = '';
        userForm.elements.imageDaily.value = '';
        userForm.elements.videoDaily.value = '';
        syncQuotaActionButtons();
        const query = userForm.elements.userId.value.trim();
        candBox.hidden = true;
        candBox.innerHTML = '';
        userStatus.textContent = '正在查询用户额度…';
        try {
          if (USER_ID_RE.test(query)) {
            await fetchQuotaForUid(query, null, reqSeq);
            return;
          }
          // A write may settle before the search resolves a nickname to a user ID.
          const writesAtLookup = new Map(pendingWritesByUid);
          const res = await apiJson(`api/admin/users?q=${encodeURIComponent(query)}&limit=8`);
          if (!alive() || reqSeq !== quotaQuerySeq) return;
          const users = Array.isArray(res?.users) ? res.users : [];
          if (!users.length) {
            userStatus.textContent = `未找到匹配“${query}”的用户，请尝试邮箱、昵称或完整 user-uuid。`;
            return;
          }
          if (users.length === 1) {
            await fetchQuotaForUid(users[0].id, users[0], reqSeq, writesAtLookup.get(users[0].id));
            return;
          }
          candBox.innerHTML = users
            .map(u => `<button type="button" class="mc-user-pick" data-pick-uid="${esc(u.id)}"><strong>${esc(u.nickname || '未命名')}</strong> <span>${esc(u.email || u.id)}</span> <code>${esc(u.id)}</code></button>`)
            .join('');
          for (const btn of candBox.querySelectorAll('[data-pick-uid]')) {
            const write = writesAtLookup.get(btn.dataset.pickUid);
            if (write) candidateWrites.set(btn, write);
          }
          candBox.hidden = false;
          userStatus.textContent = `找到 ${users.length} 个匹配用户，请选择一位后自动加载额度：`;
        } catch (err) {
          if (alive() && reqSeq === quotaQuerySeq) userStatus.textContent = err.message || '查询失败。';
        } finally {
          if (alive() && reqSeq === quotaQuerySeq) {
            lookupInFlight = false;
            syncQuotaActionButtons();
          }
        }
      }

      candBox.addEventListener('click', async event => {
        const btn = event.target.closest('[data-pick-uid]');
        if (!btn) return;
        const uid = btn.dataset.pickUid || '';
        if (!USER_ID_RE.test(uid)) return;
        const reqSeq = ++quotaQuerySeq;
        lookupInFlight = true;
        resolvedQuotaUid = '';
        userForm.elements.imageDaily.value = '';
        userForm.elements.videoDaily.value = '';
        syncQuotaActionButtons();
        userStatus.textContent = '正在查询用户额度…';
        try {
          await fetchQuotaForUid(uid, null, reqSeq, candidateWrites.get(btn));
        } catch (err) {
          if (alive() && reqSeq === quotaQuerySeq) userStatus.textContent = err.message || '查询失败。';
        } finally {
          if (alive() && reqSeq === quotaQuerySeq) {
            lookupInFlight = false;
            syncQuotaActionButtons();
          }
        }
      });

      q('[data-mc-user-lookup]').addEventListener('click', () => {
        void lookupUserAndQuota();
      });

      userForm.addEventListener('submit', async event => {
        event.preventDefault();
        const uid = userForm.elements.userId.value.trim();
        if (lookupInFlight || isUidWriting(uid)) return;
        if (!USER_ID_RE.test(uid) || uid !== resolvedQuotaUid) {
          await lookupUserAndQuota();
          return;
        }
        const release = acquireUidWrite(uid);
        let writeError = '';
        syncQuotaActionButtons();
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
          if (uid === user.id && mounted) void refreshStatusOnly();
          if (!lookupInFlight && userForm.elements.userId.value.trim() === uid) {
            resolvedQuotaUid = uid;
            userForm.elements.imageDaily.value = u.imageDaily;
            userForm.elements.videoDaily.value = u.videoDaily;
            userStatus.textContent = `已保存 ${uid} 的 Muse 额度：生图 ${u.imageDaily} 张/天、视频 ${u.videoDaily} 个/天。`;
          }
        } catch (err) {
          writeError = err.message || '保存失败。';
          if (alive() && !lookupInFlight && userForm.elements.userId.value.trim() === uid) {
            userStatus.textContent = writeError;
          }
        } finally {
          release(writeError);
          if (alive()) syncQuotaActionButtons();
        }
      });

      q('[data-mc-user-reset]').addEventListener('click', async () => {
        const uid = userForm.elements.userId.value.trim();
        if (lookupInFlight || isUidWriting(uid)) return;
        if (!userForm.elements.userId.reportValidity()) return;
        if (!USER_ID_RE.test(uid) || uid !== resolvedQuotaUid) {
          await lookupUserAndQuota();
          return;
        }
        const release = acquireUidWrite(uid);
        let writeError = '';
        syncQuotaActionButtons();
        userStatus.textContent = '正在恢复全局默认…';
        try {
          const u = await apiJson(`api/admin/muse-chat/quota/${encodeURIComponent(uid)}`, { method: 'DELETE' });
          if (!alive()) return;
          if (uid === user.id && mounted) void refreshStatusOnly();
          if (!lookupInFlight && userForm.elements.userId.value.trim() === uid) {
            resolvedQuotaUid = uid;
            userForm.elements.imageDaily.value = u.imageDaily;
            userForm.elements.videoDaily.value = u.videoDaily;
            userStatus.textContent = `已将 ${uid} 恢复为跟随全局默认额度。`;
          }
        } catch (err) {
          writeError = err.message || '恢复失败。';
          if (alive() && !lookupInFlight && userForm.elements.userId.value.trim() === uid) {
            userStatus.textContent = writeError;
          }
        } finally {
          release(writeError);
          if (alive()) syncQuotaActionButtons();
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
      <div class="mc-admin-section mc-proxy-default" data-mc-proxy-default>
        <div class="mc-proxy-default-head">
          <h3>Muse 专用默认线路</h3>
          <span class="mc-proxy-default-ver" data-mc-default-proxy-ver></span>
        </div>
        <div class="mc-proxy-default-row">
          <label class="field">
            <span>默认出口</span>
            <select data-mc-default-proxy disabled></select>
          </label>
          <div class="mc-proxy-default-actions">
            <button type="button" class="button dark" data-mc-save-default-proxy disabled>保存默认线路</button>
            <button type="button" class="button danger" data-mc-reset-default-proxy hidden>重置默认线路配置</button>
            <button type="button" class="button soft" data-mc-probe-default-proxy disabled>测试默认出口</button>
            <button type="button" class="button soft" data-mc-reload-default-proxy hidden>加载最新配置</button>
          </div>
        </div>
        <p class="mc-proxy-default-hint" data-mc-default-proxy-hint></p>
        <div class="mc-proxy-probe-result" data-mc-default-probe-result hidden></div>
      </div>
      <p class="auth-feedback" role="status" data-mc-pool-feedback></p>

      <div class="mc-admin-section">
        <div class="mc-import-tabs" role="tablist">
          <button type="button" class="active" data-mc-import-tab="single">单条 Cookie</button>
          <button type="button" data-mc-import-tab="batch">批量文本</button>
          <button type="button" data-mc-import-tab="muse2api">导入 accounts.json</button>
        </div>

        <form class="mc-import-panel" data-mc-import-panel="single">
          <p class="generation-help">支持扩展「复制完整 JSON」、标准 Cookie JSON 数组、Netscape <code>cookies.txt</code> 或原生 <code>Cookie</code> 字符串（需含 <code>hatch_sess</code>，自动过滤无关域与过期项）。</p>
          <label class="field">账号标签（选填）<input name="label" maxlength="60" placeholder="例如：Muse-主号1"></label>
          <label class="field">Cookie 数据<textarea name="cookieText" rows="3" placeholder="粘贴 Cookie JSON 数组 / cookies.txt / hatch_sess=..." required></textarea></label>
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
    let protocolHealth = null;
    let lastMaintenance = null;
    let proxyCatalogue = [];
    let proxySettings = { defaultMode: 'direct', defaultProxyId: null, revision: 0 };
    let probeConfigured = false;
    let defaultProxyBusy = false;
    let defaultProxyReady = false;
    let defaultProxyEdited = false;
    q('[data-mc-default-proxy]').addEventListener('change', () => { defaultProxyEdited = true; });

    const VIDEO_STATE_LABELS = {
      unverified: '未验证',
      delivered: '已交付',
      daily_limit: '视频日额度已用尽',
      weekly_limit: '视频周额度已用尽',
      video_limit: '视频额度已用尽',
      region_blocked: '收到地区限制提示',
      delivery_error: '交付异常'
    };

    function formatProxyCheck(check) {
      if (!check) return '未检测';
      const base = check.ok ? '正常' : (
        check.category === 'proxy_auth_failed' ? '认证失败'
          : check.category === 'proxy_connect_failed' ? '连接失败'
            : check.category === 'proxy_missing' ? '线路缺失'
              : check.category === 'proxy_disabled' ? '线路停用'
                : check.category === 'proxy_settings_invalid' ? '配置异常'
                  : '异常'
      );
      const timeText = check.checkedAt ? ` (${formatTime(check.checkedAt * 1000)})` : '';
      return `${base}${check.stale ? '·已过期' : ''}${timeText}`;
    }

    function formatDefaultProxyName() {
      if (proxySettings.defaultMode !== 'proxy') return '原网络（直连）';
      const hit = proxyCatalogue.find(p => p.id === proxySettings.defaultProxyId);
      if (!hit) return `${proxySettings.defaultProxyId || '未知'}（已缺失）`;
      return hit.enabled ? `${hit.name}` : `${hit.name}（已停用）`;
    }

    function renderProbeSummary(result) {
      const sideLine = (label, side) => {
        if (!side) return `<span><strong>${esc(label)}</strong>：无结果</span>`;
        if (!side.ok) {
          return `<span class="is-warn"><strong>${esc(label)}</strong>：失败 · ${esc(side.error || side.errorCode || '未知错误')}${side.durationMs != null ? ` (${esc(side.durationMs)}ms)` : ''}</span>`;
        }
        const region = side.region ? ` · ${esc(side.region)}` : '';
        return `<span><strong>${esc(label)}</strong>：${esc(side.egressSummary || '已连通')}${region}${side.durationMs != null ? ` (${esc(side.durationMs)}ms)` : ''}</span>`;
      };
      const matchBadge = result.ok
        ? '<span class="status-chip published">双端出口一致</span>'
        : result.node?.ok && result.protocol?.ok && !result.consistent
          ? '<span class="status-chip rejected">双端出口不一致</span>'
          : '<span class="status-chip rejected">探测失败</span>';
      return `<div class="mc-proxy-probe-head">
        <strong>${esc(result.route?.proxyName || '出口探测')}</strong>
        ${matchBadge}
      </div>
      <div class="mc-proxy-probe-lines">
        ${sideLine('Node', result.node)}
        ${sideLine('协议服务', result.protocol)}
      </div>`;
    }

    function renderDefaultProxyControl({ preserveSelection = false } = {}) {
      const select = q('[data-mc-default-proxy]');
      const verEl = q('[data-mc-default-proxy-ver]');
      const hintEl = q('[data-mc-default-proxy-hint]');
      const probeBtn = q('[data-mc-probe-default-proxy]');
      const resetBtn = q('[data-mc-reset-default-proxy]');
      if (!select) return;
      const prevVal = select.value;
      const currentSavedVal = proxySettings.defaultMode === 'proxy' ? (proxySettings.defaultProxyId || '') : '';
      const opts = ['<option value="">原网络（直连）</option>'];
      let savedFound = currentSavedVal === '';
      for (const p of proxyCatalogue) {
        if (p.id === currentSavedVal) savedFound = true;
        const suffix = p.enabled ? '' : '（已停用）';
        const disabledAttr = p.enabled ? '' : ' disabled';
        opts.push(`<option value="${esc(p.id)}"${disabledAttr}>${esc(p.name)}${suffix} [v${esc(p.version)}]</option>`);
      }
      if (!savedFound && currentSavedVal) {
        opts.push(`<option value="${esc(currentSavedVal)}" disabled>${esc(currentSavedVal)}（已缺失）</option>`);
      }
      select.innerHTML = opts.join('');
      const targetVal = preserveSelection ? prevVal : currentSavedVal;
      if ([...select.options].some(o => o.value === targetVal)) {
        select.value = targetVal;
      } else {
        select.value = currentSavedVal;
      }
      if (verEl) verEl.textContent = `版本 v${proxySettings.revision ?? 0}`;
      if (hintEl) {
        const errorNote = proxySettings.error?.message ? ` ${proxySettings.error.message}` : '';
        const missingNote = !errorNote && proxySettings.defaultMode === 'proxy' && !proxyCatalogue.some(p => p.id === proxySettings.defaultProxyId && p.enabled)
          ? ' 当前保存的默认线路已缺失或停用，跟随默认的账号将被阻断。'
          : '';
        hintEl.textContent = `仅影响选择「跟随默认」的 Muse 账号，不影响全站网络或通用生图/视频。${probeConfigured ? '' : ' 服务端暂未配置 probeUrl，无法运行出口探测。'}${errorNote}${missingNote}`;
      }
      if (probeBtn) probeBtn.disabled = defaultProxyBusy || !probeConfigured;
      if (resetBtn) {
        resetBtn.hidden = !proxySettings.error;
        resetBtn.disabled = defaultProxyBusy;
      }
    }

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
      const p = protocolHealth;
      if (p?.mode === 'unconfigured') {
        el.textContent = '尚未配置 Muse 协议服务令牌，自动保活和额度刷新已暂停。';
        return;
      }
      const health = p
        ? '<span>协议服务 ' + (p.ok ? '在线 ' + esc(p.mode || '') + ' ' + esc(p.version || '') : '不可用') +
          ' · 并发 ' + esc(p.used ?? '—') + '/' + esc(p.max ?? '—') + '</span>' +
          '<span>本次启动以来 · 限流 ' + esc(p.rateLimited ?? 0) + ' · WAF ' + esc(p.waf ?? 0) +
          ' · CVM ' + esc(p.cvm ?? 0) + ' · 待核对事件 ' + esc(p.pending ?? 0) +
          ' · 待恢复目录 ' + esc(p.orphanCount ?? 0) + ' · 恢复失败 ' + esc(p.recoveryFailures ?? 0) + '</span>' +
          (p.lastError ? '<span>最近连接错误 ' + esc(p.lastError) + ' · ' + esc(formatTime(p.lastErrorAt)) + '</span>' : '')
        : '';
      const kaEvery = formatIntervalLabel(m.keepaliveIntervalSec, '30 分钟');
      const kaLast = m.lastAutoKeepaliveAt ? ` · 上次 ${esc(formatTime(m.lastAutoKeepaliveAt * 1000))}` : '';
      const qUsed = formatIntervalLabel(m.quotaUsedRecheckSec, '30 分钟');
      const qExhausted = formatIntervalLabel(m.quotaExhaustedRecheckSec, '2 小时');
      const qStale = formatIntervalLabel(m.quotaStaleRecheckSec, '6 小时');
      const qLast = m.lastAutoQuotaCheckAt ? ` · 上次 ${esc(formatTime(m.lastAutoQuotaCheckAt * 1000))}` : '';
      el.innerHTML = health +
        `<span>自动保活：每 ${esc(kaEvery)}（空闲账号${kaLast}）</span>` +
        `<span>自动刷新额度：按需空闲刷新（使用后 ${esc(qUsed)} / 耗尽后 ${esc(qExhausted)} / 空闲 ${esc(qStale)}${qLast}）</span>`;
    }

    function renderAccountQuota(acc) {
      const qInfo = acc.quota;
      if (qInfo && (typeof qInfo.weeklyUsedPct === 'number' || qInfo.unlimited)) {
        const pct = typeof qInfo.weeklyUsedPct === 'number' ? Math.max(0, Math.min(100, Number(qInfo.weeklyUsedPct))) : 0;
        const full = !qInfo.unlimited && (pct >= 100 || acc.quotaExhausted);
        const metaParts = [];
        if (qInfo.weeklyReset) metaParts.push(`重置：${esc(qInfo.weeklyReset)}`);
        else if (qInfo.weeklyResetAt) metaParts.push(`重置时间：${esc(formatEpochSec(qInfo.weeklyResetAt))}`);
        if (qInfo.checkedAt) metaParts.push(`检测于 ${esc(formatTime(qInfo.checkedAt * 1000))}`);
        if (qInfo.source) metaParts.push(`来源：${esc(qInfo.source === 'http' ? 'HTTP 直连' : qInfo.source === 'turbopack' ? '页面数据' : qInfo.source)}`);
        const hasExtra = typeof qInfo.extraUsedPct === 'number' || Boolean(qInfo.extraLeft);
        const extraText = hasExtra
          ? `额外额度：已用 ${esc(qInfo.extraUsedPct ?? 0)}%${qInfo.extraLeft ? `（${esc(qInfo.extraLeft)}）` : ''}${qInfo.extraExpires === 'never' ? ' · 从不过期' : ''}`
          : '';
        const quotaHeadline = qInfo.unlimited
          ? (typeof qInfo.weeklyUsedPct === 'number' ? `无限额度（当前周用量 ${esc(pct)}%）` : '无限额度')
          : `周额度已用 ${esc(pct)}%${acc.quotaExhausted ? '（已耗尽）' : ''}`;
        return `<div class="mc-account-quota">
          <div class="mc-account-quota-head">
            <span>${esc(qInfo.plan || '官网额度')}</span>
            <strong>${quotaHeadline}</strong>
          </div>
          ${qInfo.unlimited && typeof qInfo.weeklyUsedPct !== 'number' ? '' : `<div class="mc-account-quota-bar"><span class="${full ? 'is-full' : ''}" style="width:${pct}%"></span></div>`}
          ${metaParts.length ? `<div class="mc-account-quota-meta">${metaParts.join(' · ')}</div>` : ''}
          ${extraText ? `<div class="mc-account-quota-extra">${extraText}</div>` : ''}
        </div>`;
      }
      if (acc.quotaExhausted) {
        return '<div class="mc-account-quota is-warn"><div class="mc-account-quota-meta">运行时检测到官网额度已用尽，已自动暂停分配（可点击「检测额度」刷新）</div></div>';
      }
      return '<div class="mc-account-quota is-muted"><div class="mc-account-quota-meta">官网额度：尚未检测</div></div>';
    }

    function renderPool(accounts, stats, maintenance, proxyState) {
      poolAccounts = accounts || [];
      if (maintenance) lastMaintenance = maintenance;
      if (proxyState) {
        if (Array.isArray(proxyState.proxies)) proxyCatalogue = proxyState.proxies;
        if (typeof proxyState.probeConfigured === 'boolean') probeConfigured = proxyState.probeConfigured;
        // Account refreshes must not silently rebase unsaved proxy choices onto a newer revision.
        if (proxyState.settings && (!defaultProxyEdited || proxyState.reload) &&
            (proxyState.reload || proxyState.settings.revision >= proxySettings.revision)) {
          proxySettings = proxyState.settings;
          defaultProxyEdited = false;
          defaultProxyReady = true;
          renderDefaultProxyControl();
          setDefaultProxyBusy(defaultProxyBusy);
        }
      }
      renderMaintenance(lastMaintenance);
      const s = stats || {};
      q('[data-mc-pool-stats]').innerHTML =
        `<span>总数 <strong>${s.total ?? 0}</strong></span>` +
        `<span>启用 <strong>${s.enabled ?? 0}</strong></span>` +
        '<span>协议可用 <strong>' + esc(s.usable ?? 0) + '</strong></span><span>CVM 不兼容 <strong>' + esc(s.protocolBlocked ?? 0) + '</strong></span>' +
        `<span>健康 <strong>${s.healthy ?? 0}</strong></span>` +
        `${s.proxyUnavailable ? `<span class="is-warn">线路不可用 <strong>${s.proxyUnavailable}</strong></span>` : ''}` +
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
            : acc.protocolCvmBlocked
              ? '<span class="status-chip rejected">不兼容</span>'
              : acc.ok === false
                ? '<span class="status-chip rejected">异常</span>'
                : acc.quotaExhausted
                  ? '<span class="status-chip pending">额度耗尽</span>'
                  : acc.ok === true
                    ? '<span class="status-chip published">健康</span>'
                    : '<span class="status-chip role">待检测</span>';
        const expText = `${formatEpochSec(acc.expiresAt)}${acc.expiresEstimated ? '（估算）' : ''}`;
        const showNote = acc.note && !(acc.quota && typeof acc.quota.weeklyUsedPct === 'number' && /^周额度已用\s+\d+(?:\.\d+)?%/.test(acc.note));
        const detectedHint = acc.detectedName && acc.detectedName !== acc.label
          ? ` <span class="mc-account-detected">(${esc(acc.detectedName)})</span>`
          : '';
        const gatewayCooldown = Number(acc.gatewayCooldownUntil || 0) > Math.floor(Date.now() / 1000)
          ? `<span>网关降权至 ${esc(formatTime(acc.gatewayCooldownUntil * 1000))}</span>`
          : '';
        const routeInfo = acc.effectiveRoute || { mode: 'direct', bindingMode: 'inherit', proxyName: '原网络（直连）', valid: true };
        const routeModeLabel = routeInfo.bindingMode === 'inherit'
          ? `跟随默认 · ${routeInfo.proxyName}`
          : routeInfo.bindingMode === 'direct'
            ? '原网络（直连）'
            : `${routeInfo.proxyName}`;
        const routeBadge = routeInfo.valid
          ? ''
          : ` <span class="status-chip rejected">${esc(routeInfo.errorCode === 'proxy_disabled' ? '线路停用' : routeInfo.errorCode === 'proxy_settings_invalid' ? '配置异常' : '线路缺失')}</span>`;
        const videoState = acc.videoStatus?.state || 'unverified';
        const videoLabel = VIDEO_STATE_LABELS[videoState] || '未验证';
        const videoChipClass = videoState === 'delivered'
          ? 'is-ok'
          : videoState !== 'unverified'
            ? 'is-warn'
            : '';
        const cvmBadge = acc.protocolCvmBlocked
          ? ` <span class="status-chip rejected" title="${esc(acc.protocolCvmNote || '该账号要求 CVM 验证，纯协议模式不可用')}">CVM 不兼容</span>`
          : '';
        return `<div class="mc-account-card" data-acc-id="${esc(acc.id)}">
          <div class="mc-account-head">
            <div><strong>${esc(acc.label)}</strong>${detectedHint} <code>${esc(acc.id)}</code>${cvmBadge}</div>
            ${chip}
          </div>
          <div class="mc-account-meta">
            <span>使用 ${esc(acc.useCount)} 次</span>
            <span>Cookie ${esc(acc.cookieCount)} 项</span>
            <span>预计过期：${esc(expText)}</span>
            ${acc.lastUsed ? `<span>最近使用：${esc(formatTime(acc.lastUsed * 1000))}</span>` : ''}
            ${gatewayCooldown}
          </div>
          <div class="mc-account-route${routeInfo.valid ? '' : ' is-invalid'}">
            <div class="mc-account-route-info">
              <span>线路：<strong>${esc(routeModeLabel)}</strong>${routeBadge}</span>
              <span>检测：${esc(formatProxyCheck(acc.proxyCheck))}</span>
              <span class="${videoChipClass}">视频：${esc(videoLabel)}</span>
            </div>
            <button type="button" class="button soft" data-acc-action="route" data-id="${esc(acc.id)}">设置线路</button>
          </div>
          ${renderAccountQuota(acc)}
          ${showNote ? `<p class="mc-account-note">${esc(acc.note)}</p>` : ''}
          <div class="mc-account-actions">
            <button type="button" class="button soft" data-acc-action="test" data-id="${esc(acc.id)}">协议测试</button>
            <button type="button" class="button soft" data-acc-action="quota" data-id="${esc(acc.id)}">检测额度</button>
            <button type="button" class="button soft" data-acc-action="keepalive" data-id="${esc(acc.id)}">保活</button>
            <button type="button" class="button soft" data-acc-action="wake" data-id="${esc(acc.id)}">唤醒工作区</button>
            <button type="button" class="button soft" data-acc-action="toggle" data-id="${esc(acc.id)}">${acc.enabled ? '停用' : '启用'}</button>
            <button type="button" class="button soft" data-acc-action="rename" data-id="${esc(acc.id)}">重命名</button>
            <button type="button" class="button soft" data-acc-action="cookie" data-id="${esc(acc.id)}">更新 Cookie</button>
            <button type="button" class="button soft" data-acc-action="delete" data-id="${esc(acc.id)}">删除</button>
          </div>
          <div class="mc-inline-edit" data-acc-inline="${esc(acc.id)}" hidden></div>
        </div>`;
      }).join('');
    }

    async function loadAccounts({ reload = false } = {}) {
      const res = await apiJson('api/admin/muse-chat/accounts');
      if (!alive()) return;
      protocolHealth = res.protocol;
      renderPool(res.accounts, res.stats, res.maintenance, {
        reload, proxies: res.proxies,
        settings: res.proxySettings,
        probeConfigured: res.probeConfigured
      });
      if (mounted) void refreshStatusOnly();
    }

    const setDefaultProxyBusy = busy => {
      defaultProxyBusy = busy;
      const sel = q('[data-mc-default-proxy]');
      const saveBtn = q('[data-mc-save-default-proxy]');
      const resetBtn = q('[data-mc-reset-default-proxy]');
      const probeBtn = q('[data-mc-probe-default-proxy]');
      if (sel) sel.disabled = busy || !defaultProxyReady;
      if (saveBtn) saveBtn.disabled = busy || !defaultProxyReady;
      q('[data-mc-reload-default-proxy]').disabled = busy;
      if (resetBtn) resetBtn.disabled = busy;
      if (probeBtn) probeBtn.disabled = busy || !probeConfigured;
    };

    const submitDefaultProxy = async ({ reset = false } = {}) => {
      const sel = q('[data-mc-default-proxy]');
      const reloadBtn = q('[data-mc-reload-default-proxy]');
      if (!sel || !defaultProxyReady || defaultProxyBusy) return;
      defaultProxyEdited = true;
      const chosenId = sel.value;
      const expectedRevision = proxySettings.revision ?? 0;
      if (reset) {
        const chosenLabel = sel.selectedOptions?.[0]?.textContent?.trim() || '原网络（直连）';
        const ok = await confirmAction({
          title: '确认重置 Muse 默认线路配置？',
          description: `当前默认代理配置文件异常或缺失。确认后将以所选出口「${chosenLabel}」重建配置文件，并恢复「跟随默认」账号的线路解析。`,
          label: '确认重置并保存'
        });
        if (!ok || !alive()) return;
      }
      const body = chosenId
        ? { defaultMode: 'proxy', defaultProxyId: chosenId, expectedRevision, ...(reset ? { reset: true } : {}) }
        : { defaultMode: 'direct', defaultProxyId: null, expectedRevision, ...(reset ? { reset: true } : {}) };
      setDefaultProxyBusy(true);
      feedbackEl.textContent = reset ? '正在重置并保存 Muse 默认线路…' : '正在保存 Muse 默认线路…';
      try {
        const res = await apiJson('api/admin/muse-chat/proxy-settings', { method: 'PUT', body });
        if (!alive()) return;
        proxySettings = res.settings;
        defaultProxyEdited = false;
        if (reloadBtn) reloadBtn.hidden = true;
        renderDefaultProxyControl();
        feedbackEl.textContent = reset
          ? `已重置并保存 Muse 默认线路（版本 v${proxySettings.revision}）。`
          : `已保存 Muse 默认线路（版本 v${proxySettings.revision}）。`;
        await loadAccounts();
      } catch (err) {
        if (!alive()) return;
        if (err.status === 409 && err.code === 'revision_conflict') {
          if (reloadBtn) reloadBtn.hidden = false;
          feedbackEl.textContent = err.message || '默认线路已被其他操作修改，已保留当前选择，请点击「加载最新配置」。';
        } else if (err.status === 503 && err.code === 'proxy_settings_invalid') {
          if (err.data?.settings) proxySettings = err.data.settings;
          else proxySettings = { ...proxySettings, error: { code: 'proxy_settings_invalid', message: err.message } };
          renderDefaultProxyControl({ preserveSelection: true });
          feedbackEl.textContent = err.message || '默认代理配置异常，请恢复配置文件或点击「重置默认线路配置」。';
        } else {
          feedbackEl.textContent = err.message || '保存默认线路失败。';
        }
      } finally {
        if (alive()) setDefaultProxyBusy(false);
      }
    };

    q('[data-mc-save-default-proxy]')?.addEventListener('click', () => submitDefaultProxy({ reset: false }));
    q('[data-mc-reset-default-proxy]')?.addEventListener('click', () => submitDefaultProxy({ reset: true }));

    q('[data-mc-reload-default-proxy]')?.addEventListener('click', async () => {
      const reloadBtn = q('[data-mc-reload-default-proxy]');
      if (defaultProxyBusy) return;
      setDefaultProxyBusy(true);
      try {
        await loadAccounts({ reload: true });
        if (!alive()) return;
        if (reloadBtn) reloadBtn.hidden = true;
        feedbackEl.textContent = '已加载最新默认线路配置。';
      } catch (err) {
        if (alive()) feedbackEl.textContent = err.message || '刷新失败。';
      } finally {
        if (alive()) setDefaultProxyBusy(false);
      }
    });

    q('[data-mc-probe-default-proxy]')?.addEventListener('click', async () => {
      const sel = q('[data-mc-default-proxy]');
      const outEl = q('[data-mc-default-probe-result]');
      if (!sel || !outEl || defaultProxyBusy) return;
      const chosenId = sel.value;
      const body = chosenId ? { mode: 'proxy', proxyId: chosenId } : { mode: 'direct' };
      setDefaultProxyBusy(true);
      outEl.hidden = false;
      outEl.textContent = '正在执行无 Cookie 双端出口探测…';
      try {
        const res = await apiJson('api/admin/muse-chat/proxies/probe', { method: 'POST', body });
        if (!alive()) return;
        outEl.innerHTML = renderProbeSummary(res);
      } catch (err) {
        if (!alive()) return;
        outEl.textContent = err.message || '出口探测失败。';
      } finally {
        if (alive()) setDefaultProxyBusy(false);
      }
    });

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
        feedbackEl.textContent = `正在进行协议连接测试 ${acc.label}…`;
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

      if (action === 'keepalive' || action === 'wake') {
        btn.disabled = true;
        feedbackEl.textContent = `正在${action === 'wake' ? '唤醒' : '保活'} ${acc.label}…`;
        try {
          const res = await apiJson('api/admin/muse-chat/accounts/' + aid + '/keepalive', { method: 'POST', body: action === 'wake' ? { wakeVm: true } : {} });
          if (!alive()) return;
          if (res?.ok === false) {
            feedbackEl.textContent = `${acc.label}：${res.note || '保活未完成（工作区未分配）'}`;
          } else {
            feedbackEl.textContent = `${acc.label} 保活成功（状态：${res.vmState || 'OK'}）。`;
          }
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
            body: { enabled: !acc.enabled, expectedRevision: acc.revision ?? 0 }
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
      if (action === 'route') {
        inlineHost.hidden = false;
        const initMode = acc.proxyMode || 'inherit';
        const initProxyId = acc.proxyId || '';
        const proxyOpts = proxyCatalogue.map(p => {
          const disabledAttr = p.enabled ? '' : ' disabled';
          const suffix = p.enabled ? '' : '（已停用）';
          return `<option value="${esc(p.id)}"${p.id === initProxyId ? ' selected' : ''}${disabledAttr}>${esc(p.name)}${suffix} [v${esc(p.version)}]</option>`;
        });
        if (initProxyId && !proxyCatalogue.some(p => p.id === initProxyId)) {
          proxyOpts.push(`<option value="${esc(initProxyId)}" selected disabled>${esc(initProxyId)}（已缺失）</option>`);
        }
        if (!proxyOpts.length) {
          proxyOpts.push('<option value="">暂无已登记代理线路</option>');
        }
        inlineHost.innerHTML = `<form class="mc-inline-form is-col mc-route-inline">
          <div class="mc-route-inline-grid">
            <label class="field">
              <span>线路模式</span>
              <select name="proxyMode">
                <option value="inherit"${initMode === 'inherit' ? ' selected' : ''}>跟随默认（${esc(formatDefaultProxyName())}）</option>
                <option value="direct"${initMode === 'direct' ? ' selected' : ''}>原网络（直连）</option>
                <option value="proxy"${initMode === 'proxy' ? ' selected' : ''}>指定线路</option>
              </select>
            </label>
            <label class="field">
              <span>代理线路</span>
              <select name="proxyId"${initMode === 'proxy' ? '' : ' disabled'}>${proxyOpts.join('')}</select>
            </label>
          </div>
          <div class="mc-route-inline-actions">
            <button type="submit" class="button dark" data-mc-route-save>保存线路</button>
            <button type="button" class="button soft" data-mc-route-probe${probeConfigured ? '' : ' disabled'}>测试未保存出口</button>
            <button type="button" class="button soft" data-mc-route-refresh hidden>刷新状态</button>
            <button type="button" class="button soft" data-mc-inline-cancel>取消</button>
          </div>
          <p class="auth-feedback" role="status" data-mc-route-feedback></p>
          <div class="mc-proxy-probe-result" data-mc-route-probe-result hidden></div>
        </form>`;
        const form = inlineHost.querySelector('form');
        const modeSel = form.elements.proxyMode;
        const proxySel = form.elements.proxyId;
        const saveBtn = form.querySelector('[data-mc-route-save]');
        const probeBtn = form.querySelector('[data-mc-route-probe]');
        const refreshBtn = form.querySelector('[data-mc-route-refresh]');
        const routeFeedback = form.querySelector('[data-mc-route-feedback]');
        const probeOut = form.querySelector('[data-mc-route-probe-result]');
        const syncDisabled = () => { proxySel.disabled = modeSel.value !== 'proxy'; };
        modeSel.addEventListener('change', syncDisabled);
        inlineHost.querySelector('[data-mc-inline-cancel]').addEventListener('click', () => {
          inlineHost.hidden = true;
          inlineHost.replaceChildren();
        });
        refreshBtn.addEventListener('click', async () => {
          try {
            await loadAccounts();
          } catch (err) {
            if (alive()) routeFeedback.textContent = err.message || '刷新失败。';
          }
        });
        probeBtn.addEventListener('click', async () => {
          const mode = modeSel.value;
          const body = mode === 'proxy' ? { mode, proxyId: proxySel.value || null } : { mode };
          probeBtn.disabled = true;
          saveBtn.disabled = true;
          probeOut.hidden = false;
          probeOut.textContent = '正在执行无 Cookie 双端出口探测…';
          try {
            const res = await apiJson('api/admin/muse-chat/proxies/probe', { method: 'POST', body });
            if (!alive()) return;
            probeOut.innerHTML = renderProbeSummary(res);
          } catch (err) {
            if (!alive()) return;
            probeOut.textContent = err.message || '出口探测失败。';
          } finally {
            if (alive()) {
              probeBtn.disabled = !probeConfigured;
              saveBtn.disabled = false;
            }
          }
        });
        form.addEventListener('submit', async e => {
          e.preventDefault();
          const mode = modeSel.value;
          const payload = {
            proxyMode: mode,
            proxyId: mode === 'proxy' ? (proxySel.value || null) : null,
            expectedRevision: acc.revision ?? 0
          };
          saveBtn.disabled = true;
          probeBtn.disabled = true;
          modeSel.disabled = true;
          proxySel.disabled = true;
          routeFeedback.textContent = '正在保存线路绑定…';
          try {
            await apiJson(`api/admin/muse-chat/accounts/${aid}`, { method: 'PATCH', body: payload });
            if (!alive()) return;
            feedbackEl.textContent = `${acc.label} 线路已更新。`;
            await loadAccounts();
          } catch (err) {
            if (!alive()) return;
            if (err.status === 409) {
              refreshBtn.hidden = false;
              routeFeedback.textContent = `${err.message || '配置发生冲突'}（已保留当前未保存选择）。`;
            } else {
              routeFeedback.textContent = err.message || '保存线路失败。';
            }
          } finally {
            if (alive() && form.isConnected) {
              saveBtn.disabled = false;
              probeBtn.disabled = !probeConfigured;
              modeSel.disabled = false;
              syncDisabled();
            }
          }
        });
        return;
      }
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
              body: { label: e.target.elements.label.value.trim(), expectedRevision: acc.revision ?? 0 }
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
              body: { cookieText: e.target.elements.cookieText.value, expectedRevision: acc.revision ?? 0 }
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
