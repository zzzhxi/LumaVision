import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectCdp } from './muse-cdp.mjs';
import { MuseAuthError, isMuseAllowedCookieDomain, mapMuseSubscriptionObject } from './muse-accounts.mjs';
import { MuseProxyError, classifyChromiumProxyError } from './muse-proxy.mjs';
import { HttpError, identify } from './storage.mjs';

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024;
export const MAX_ATTACHMENTS_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 120;
const SMALL_EXTRACT_LIMIT = 10 * 1024 * 1024;

export class MuseGatewayError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MuseGatewayError';
    this.code = 'muse_gateway_error';
  }
}

export class MuseQuotaExhaustedError extends Error {
  constructor(message = '该 Muse 账号官网额度已用尽。') {
    super(message);
    this.name = 'MuseQuotaExhaustedError';
    this.code = 'muse_quota_exhausted';
  }
}

export class MuseCancelledError extends Error {
  constructor(message = '对话轮次已取消。') {
    super(message);
    this.name = 'MuseCancelledError';
    this.code = 'turn_cancelled';
  }
}

export const QUOTA_EXHAUSTED_RE = /额度不足|积分不足|out of credits|达到上限|token limit|weekly limit reached|usage limit reached/i;

export const MUSE_TRANSIENT_STATUS_WORDS = [
  '正在预热', '预热中', '空闲中', '已连接', '连接中', '正在连接', '仍在发送中', '发送中',
  '努力工作中', '工作中', '努力思考中', '检索中', '正在检索', '正在回复', '回复中',
  '正在分析', '分析中', '正在查询', '查询中', '正在处理', '处理中', '正在生成', '生成中',
  '正在准备', '准备中', '搜索中', '正在搜索', '正在搜索网页', '正在联网搜索',
  'Researching channels', 'Researching', 'Searching', '加载中', '待命中'
];

export function looksIncompleteReply(text, transientWords = MUSE_TRANSIENT_STATUS_WORDS) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  for (const word of transientWords || []) {
    const w = String(word || '').trim().toLowerCase();
    if (w && lower.endsWith(w)) return true;
  }
  if (/(?:[:：\-*•]|```[a-z0-9_-]*|\d+\.)$/.test(trimmed)) return true;
  if (trimmed.length < 40 && !/[.!?。！？…"')\]`]$/.test(trimmed)) return true;
  return false;
}

export class MuseGenerationError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'MuseGenerationError';
    this.code = 'muse_generation_error';
  }
}

function threadDeletionError(code) {
  const error = new MuseGenerationError('无法确认 Muse 官网会话删除。');
  error.code = code;
  return error;
}

export function museSideThreadUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== 'https://muse.ai' || url.username || url.password ||
    !/^\/thread\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(url.pathname)) {
    return null;
  }
  return new URL(url.pathname, url.origin);
}

// Executed inside the isolated Muse tab. Destructive controls are scoped to the
// active side-chat row, its menu, and the confirmation dialog opened by that menu.
function threadDeletionAction(path, step) {
  if (location.origin !== 'https://muse.ai') return null;
  const rowSelector = '[data-testid="hatch-side-chats-panel-content"] [data-testid="hatch-thread-row"]';
  const actionLabels = /^(?:更多对话操作|更多對話操作|More thread actions)$/i;
  const deleteLabels = /^(?:删除|刪除|删除(?:旁聊|对话|会话)|刪除(?:旁聊|對話|會話)|Delete(?: (?:side chat|chat|thread|conversation))?)$/i;
  const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
  const label = node => (node.getAttribute('aria-label') || node.innerText || '').trim();
  const dialogs = [...document.querySelectorAll('dialog[open],[role="alertdialog"],[role="dialog"]')].filter(visible);
  const atTarget = location.pathname === path;

  if (step === 'removed' || step === 'verified') {
    if (dialogs.length || document.readyState !== 'complete') return null;
    if (step === 'verified' && window.__lumaMuseDeletionBeforeNavigation) return null;
    const missing = atTarget && [...document.querySelectorAll('main h1,main h2,[role="alert"]')].some(node =>
      visible(node) && /^(?:找不到(?:此|该)?(?:旁聊|对话|会话)|(?:旁聊|对话|会话)不存在|(?:Chat|Thread|Conversation) (?:not found|no longer available))[。.!]?$/i.test(label(node)));
    if (missing) return true;
    return !atTarget && Boolean(document.querySelector('[data-hatch-composer-root] textarea, textarea')) &&
      (step === 'verified' || window.__lumaMuseDeletionRow?.isConnected === false);
  }

  if (!atTarget) return null;
  const selected = [...document.querySelectorAll(rowSelector)].filter(row =>
    row.getAttribute('aria-current') === 'page' || row.getAttribute('aria-selected') === 'true');
  const row = selected.length === 1 ? selected[0] : null;
  if (!row) return null;

  function point(node) {
    if (!node || !visible(node) || node.matches(':disabled,[aria-disabled="true"]')) return null;
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    return rect.width && rect.height && node.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  }

  if (step === 'row') {
    row.scrollIntoView({ block: 'nearest' });
    window.__lumaMuseDeletionRow = row;
    return point(row);
  }

  const triggers = [...row.querySelectorAll('button[aria-haspopup="menu"]')].filter(node => actionLabels.test(label(node)));
  const trigger = triggers.length === 1 ? triggers[0] : null;
  if (step === 'menu') return dialogs.length ? null : point(trigger);
  if (step === 'delete') {
    if (dialogs.length || trigger?.getAttribute('aria-expanded') !== 'true') return null;
    const menu = document.getElementById(trigger.getAttribute('aria-controls'));
    if (menu?.getAttribute('role') !== 'menu' || !visible(menu)) return null;
    const actions = [...menu.querySelectorAll('[role="menuitem"]')].filter(node => deleteLabels.test(label(node)));
    return actions.length === 1 ? point(actions[0]) : null;
  }

  if (dialogs.length !== 1) return null;
  const dialog = dialogs[0];
  const heading = dialog.getAttribute('aria-label') || document.getElementById(dialog.getAttribute('aria-labelledby'))?.innerText ||
    dialog.querySelector('h1,h2,h3')?.innerText || '';
  if (!/^(?:删除|刪除).*?(?:旁聊|对话|對話|会话|會話|聊天)|^Delete\b.*\b(?:chat|thread|conversation)\b/i.test(heading.trim())) return null;
  const actions = [...dialog.querySelectorAll('button')].filter(node => deleteLabels.test(label(node)));
  return actions.length === 1 ? point(actions[0]) : null;
}

/**
 * Parse Muse Settings -> Usage text across English, Simplified Chinese and Traditional Chinese.
 */
export function parseMuseQuotaText(txt) {
  const normalized = String(txt || '').normalize('NFKC');
  let lines = normalized.split(/\r?\n/).map(ln => ln.trim()).filter(Boolean);
  const usageIdx = lines.findIndex(ln => /^(?:usage|用量|使用量|使用情况|使用情況)$/i.test(ln));
  if (usageIdx >= 0) lines = lines.slice(usageIdx + 1);
  const langIdx = lines.findIndex(ln => /^(?:language|语言|語言)$/i.test(ln));
  if (langIdx >= 0) lines = lines.slice(0, langIdx);

  let extraAt = lines.findIndex(ln =>
    /^(?:(?:Additional|Extra|Bonus)\s+(?:tokens|credits|usage|quota)|(?:額外|额外)(?:的)?(?:使用)?(?:符元|符記|代幣|代币|令牌|憑證|凭证|詞元|词元|額度|额度|配額|配额|積分|积分|tokens))/i.test(ln)
  );
  if (extraAt < 0) extraAt = lines.length;

  let plan = null;
  for (const ln of lines.slice(0, extraAt)) {
    if (/[%:：]/.test(ln)) continue;
    if (/^(?:.{1,50}\s+plan|.{1,20}(?:計劃|计划|方案|套餐|版))$/i.test(ln)) {
      plan = ln;
      break;
    }
  }

  const weeklyText = lines.slice(0, extraAt).join('\n');
  let weeklyReset = null;
  const resetMatch =
    /Weekly limit resets? on ([^\n]+)/i.exec(weeklyText) ||
    /(?:每(?:週|周|星期)|週|周)(?:上限|限額|限额|額度|额度)(?:會|会|將|将)?(?:於|于|在)\s*([^\n]+?)\s*(?:重設|重置)/.exec(weeklyText) ||
    /(?:每(?:週|周|星期)|週|周)?(?:上限|限額|限额|額度|额度)?(?:重設|重置)(?:時間|时间|日期)?\s*[:：]\s*([^\n]+)/.exec(weeklyText) ||
    /Resets?\s*(?:on|at|in|:)\s*([^\n]+)/i.exec(weeklyText);
  if (resetMatch) weeklyReset = resetMatch[1].trim();

  function parsePct(line) {
    const m =
      /(\d+(?:\.\d+)?)\s*%\s*(?:used\b|已(?:使)?用)/i.exec(line) ||
      /已(?:使)?用\s*(\d+(?:\.\d+)?)\s*%/.exec(line);
    if (!m) return null;
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0 || val > 100) return null;
    return Number.isInteger(val) ? Math.trunc(val) : val;
  }

  let weeklyUsedPct = null;
  for (const ln of lines.slice(0, extraAt)) {
    const val = parsePct(ln);
    if (val !== null) {
      weeklyUsedPct = val;
      break;
    }
  }

  let extraUsedPct = null;
  let extraLeft = null;
  for (const ln of lines.slice(extraAt)) {
    const val = parsePct(ln);
    if (val !== null) {
      extraUsedPct = val;
      const left = /\(([^)]+)\)/.exec(ln);
      if (left) extraLeft = left[1].trim();
      break;
    }
  }

  const text = lines.join('\n');
  const extraExpires = /Never expires|永不過期|永不过期|從不過期|从不过期/i.test(text) ? 'never' : null;
  const found = typeof weeklyUsedPct === 'number';
  const exhausted = found && weeklyUsedPct >= 100 && !(typeof extraUsedPct === 'number' && extraUsedPct < 100);
  return {
    found,
    plan,
    weeklyUsedPct,
    weeklyReset,
    extraUsedPct,
    extraLeft,
    extraExpires,
    exhausted
  };
}

/**
 * Filter polled DOM attachments against pre-send baseline URLs.
 */
export function filterNewAttachments(atts, baselineSrcs = new Set()) {
  const seen = baselineSrcs instanceof Set ? baselineSrcs : new Set(baselineSrcs || []);
  return (atts || []).filter(a => {
    if (!a) return false;
    if (a.fileCard) return true;
    const isVid = (a.tid || '').toLowerCase().includes('video') || a.hasVideo;
    const checkSrc = isVid
      ? (a.vSrc || (/\.(mp4|webm|mov)$/i.test(a.src || '') ? a.src : ''))
      : (a.src || '');
    if (a.previewVideo) return Boolean(a.src && !seen.has(a.src));
    return Boolean(checkSrc && !seen.has(checkSrc));
  });
}

export const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/3gpp': '.3gp',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/aac': '.aac',
  'audio/opus': '.opus',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx'
};

export const EXT_TO_MIME = Object.fromEntries(
  Object.entries(MIME_TO_EXT).map(([mime, ext]) => [ext, mime])
);

const MIME_ALIASES = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'video/x-m4v': 'video/mp4',
  'video/mov': 'video/quicktime',
  'audio/mp3': 'audio/mpeg',
  'audio/x-mp3': 'audio/mpeg',
  'audio/mpeg3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-flac': 'audio/flac',
  'audio/x-aac': 'audio/aac',
  'audio/aacp': 'audio/aac'
};

const GENERIC_MIMES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/binary',
  'application/unknown'
]);

function httpError(status, message, code) {
  const err = new HttpError(status, message);
  if (code) err.code = code;
  return err;
}

export function sniffAttachmentMime(head, originalName = '', declaredMime = '') {
  const core = identify(head);
  if (core) return core.mime;
  if (head.length < 4) return null;
  if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WAVE') {
    return 'audio/wav';
  }
  if (head.length >= 12 && head.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = head.subarray(8, 12).toString('ascii');
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    if (['heic', 'heix', 'hevc', 'heim', 'heis'].includes(brand)) return 'image/heic';
    if (['mif1', 'msf1', 'heif'].includes(brand)) return 'image/heif';
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand.startsWith('3g')) return 'video/3gpp';
    return 'video/mp4';
  }
  if (head.subarray(0, 3).toString('ascii') === 'ID3' ||
      (head[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(head[1]))) {
    return 'audio/mpeg';
  }
  if (head[0] === 0xff && (head[1] === 0xf1 || head[1] === 0xf9)) {
    return 'audio/aac';
  }
  if (head.subarray(0, 4).toString('ascii') === 'OggS') {
    return head.subarray(0, 96).includes(Buffer.from('OpusHead')) ? 'audio/opus' : 'audio/ogg';
  }
  if (head.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'audio/flac';
  }
  if (head.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    return 'application/msword';
  }
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    const ext = extname(originalName || '').toLowerCase();
    const normDeclared = MIME_ALIASES[declaredMime] || declaredMime;
    if (ext === '.docx' || normDeclared === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    }
  }
  return null;
}

async function readRange(fh, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await fh.read(buf, 0, length, offset);
  return buf.subarray(0, bytesRead);
}

/**
 * Parse MP4/MOV/3GP moov/mvhd duration in seconds using box-skipping (<4 KiB RAM).
 */
export async function parseMp4Duration(fh, totalSize) {
  async function findBox(start, end, targetType) {
    let pos = start;
    while (pos + 8 <= end) {
      const hdr = await readRange(fh, pos, Math.min(16, end - pos));
      if (hdr.length < 8) return null;
      let size = hdr.readUInt32BE(0);
      const kind = hdr.subarray(4, 8).toString('ascii');
      let headerLen = 8;
      if (size === 1) {
        if (hdr.length < 16) return null;
        size = Number(hdr.readBigUInt64BE(8));
        headerLen = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (!Number.isFinite(size) || size < headerLen || pos + size > end) return null;
      if (kind === targetType) return { body: pos + headerLen, end: pos + size };
      pos += size;
    }
    return null;
  }

  const moov = await findBox(0, totalSize, 'moov');
  if (!moov) return null;
  const mvhd = await findBox(moov.body, moov.end, 'mvhd');
  if (!mvhd || mvhd.end - mvhd.body < 20) return null;
  const data = await readRange(fh, mvhd.body, Math.min(40, mvhd.end - mvhd.body));
  const version = data[0];
  if (version === 1) {
    if (data.length < 32) return null;
    const scale = data.readUInt32BE(20);
    const rawDuration = data.readBigUInt64BE(24);
    if (!scale || rawDuration === 0n || rawDuration === 0xffffffffffffffffn) return null;
    const seconds = Number(rawDuration) / scale;
    return Number.isFinite(seconds) && seconds > 0 && seconds <= 86400 ? seconds : null;
  }
  if (version !== 0) return null;
  const scale = data.readUInt32BE(12);
  const rawDuration = data.readUInt32BE(16);
  if (!scale || rawDuration === 0 || rawDuration === 0xffffffff) return null;
  const seconds = rawDuration / scale;
  return Number.isFinite(seconds) && seconds > 0 && seconds <= 86400 ? seconds : null;
}

/**
 * Parse WebM EBML Segment/Info duration in seconds from the initial header slice.
 */
export async function parseWebmDuration(fh, totalSize) {
  const sampleSize = Math.min(totalSize, 256 * 1024);
  const data = await readRange(fh, 0, sampleSize);

  function readVint(pos, end, keepMarker = false) {
    if (pos >= end || !data[pos]) throw new Error('invalid EBML vint');
    let width = 1;
    while (width <= 8 && !(data[pos] & (0x80 >> (width - 1)))) width++;
    if (width > 8 || pos + width > end) throw new Error('truncated EBML vint');
    let val = 0n;
    for (let i = 0; i < width; i++) val = (val << 8n) | BigInt(data[pos + i]);
    if (!keepMarker) {
      const mask = (1n << BigInt(7 * width)) - 1n;
      val &= mask;
      if (val === mask) val = null;
    }
    return [val === null ? null : Number(val), pos + width];
  }

  function* elements(start, end, allowTruncatedContainer = false) {
    let pos = start;
    while (pos < end) {
      const [tag, afterTag] = readVint(pos, end, true);
      const [size, body] = readVint(afterTag, end, false);
      let stop = size === null ? end : body + size;
      if (allowTruncatedContainer && stop > end) stop = end;
      if (stop > end || stop <= pos) throw new Error('invalid EBML size');
      yield [tag, body, stop];
      pos = stop;
    }
  }

  try {
    for (const [tag, body, end] of elements(0, data.length, true)) {
      if (tag !== 0x18538067) continue;
      for (const [sTag, sBody, sEnd] of elements(body, end, true)) {
        if (sTag !== 0x1549a966) continue;
        let scale = 1_000_000;
        let duration = null;
        for (const [iTag, iBody, iEnd] of elements(sBody, sEnd)) {
          const len = iEnd - iBody;
          if (iTag === 0x2ad7b1 && len > 0 && len <= 8) {
            let v = 0n;
            for (let i = iBody; i < iEnd; i++) v = (v << 8n) | BigInt(data[i]);
            scale = Number(v);
          } else if (iTag === 0x4489 && (len === 4 || len === 8)) {
            duration = len === 4 ? data.readFloatBE(iBody) : data.readDoubleBE(iBody);
          }
        }
        return duration !== null && scale ? (duration * scale) / 1e9 : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function readVideoDuration(filePath, mime = '') {
  const info = await stat(filePath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info?.size) return null;
  const fh = await open(filePath, 'r');
  try {
    const isWebm = String(mime || '').toLowerCase() === 'video/webm' || extname(filePath).toLowerCase() === '.webm';
    const duration = isWebm
      ? await parseWebmDuration(fh, info.size)
      : await parseMp4Duration(fh, info.size);
    return Number.isFinite(duration) && duration > 0 ? duration : null;
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

export async function validateAttachment(filePath, declaredMime = '', originalName = '') {
  const info = await stat(filePath);
  if (!info.size || info.size > MAX_ATTACHMENT_BYTES) {
    throw httpError(413, `单个参考素材大小必须在 1 字节至 ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB 之间。`);
  }
  const fh = await open(filePath, 'r');
  try {
    const head = await readRange(fh, 0, Math.min(512, info.size));
    const rawDeclared = String(declaredMime || '').split(';', 1)[0].trim().toLowerCase();
    const normDeclared = MIME_ALIASES[rawDeclared] || rawDeclared;
    const sniffed = sniffAttachmentMime(head, originalName, normDeclared);
    const suffix = extname(originalName).toLowerCase();
    const expected = EXT_TO_MIME[suffix] || ({ '.jpeg': 'image/jpeg', '.m4v': 'video/mp4' })[suffix];
    // Legacy Office formats share the same compound-file signature.
    const otherOffice = sniffed === 'application/msword' && ['.xls', '.ppt'].includes(suffix);
    if (!sniffed || otherOffice) {
      if (expected || Object.hasOwn(MIME_TO_EXT, normDeclared)) {
        throw httpError(415, '上传文件的内容与声明类型不匹配。');
      }
      // Opaque references stay private, download-only and outside the media library.
      return { mime: 'application/octet-stream', ext: '.bin', kind: 'document', size: info.size, duration: null };
    }
    if (!GENERIC_MIMES.has(normDeclared) && normDeclared !== sniffed) {
      throw httpError(415, '上传文件的内容与声明类型不匹配。');
    }
    const kind = sniffed.startsWith('image/') ? 'image'
      : sniffed.startsWith('video/') ? 'video'
        : sniffed.startsWith('audio/') ? 'audio' : 'document';
    let duration = null;
    if (kind === 'video') {
      duration = sniffed === 'video/webm'
        ? await parseWebmDuration(fh, info.size)
        : await parseMp4Duration(fh, info.size);
      if (duration === null || !Number.isFinite(duration) || duration <= 0) {
        throw httpError(400, '无法确认参考视频时长，请提供含有效时长的 MP4/MOV/WebM/3GP 文件。');
      }
      if (duration > MAX_VIDEO_SECONDS) {
        throw httpError(400, `参考视频时长 ${Math.round(duration)} 秒，超过 ${MAX_VIDEO_SECONDS} 秒限制。`);
      }
    }
    return { mime: sniffed, ext: MIME_TO_EXT[sniffed], kind, size: info.size, duration };
  } finally {
    await fh.close();
  }
}

export function findChromiumBinary() {
  const envPath = (process.env.LUMA_MUSE_CHROMIUM || process.env.MUSE2API_CHROMIUM || '').trim();
  if (envPath) return envPath;
  const candidates = process.platform === 'win32'
    ? [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ]
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/snap/bin/chromium'];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'chrome.exe' : 'chromium';
}

// Selectors anchored to upstream/muse2api/releases/f7f5be5fce4d4e3a4f7240a09ac95c02ed60ff46/engine.py
const COMPOSER_ROOTS_JS = `
  function __composerRoots() {
    var ov = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
    var legacy = ov ? (ov.closest('form') || ov.parentElement.parentElement.parentElement) : null;
    if (legacy) return [legacy];
    var ta = document.querySelector('textarea');
    if (!ta) return [];
    var form = ta.closest('form');
    if (form) return [form];
    var out = [], el = ta.parentElement;
    for (var i = 0; i < 4 && el && el !== document.body; i++) { out.push(el); el = el.parentElement; }
    return out;
  }
`;

const FILE_INPUT_JS = `(function(){${COMPOSER_ROOTS_JS}
  var inputs = Array.from(document.querySelectorAll('input[type="file"]'));
  var roots = __composerRoots();
  for (var r of roots) {
    var hit = inputs.find(function(x){ return r.contains(x); });
    if (hit) return hit;
  }
  return inputs.length === 1 ? inputs[0] : null;
})()`;

const ATTACHED_COUNT_JS = `(function(){${COMPOSER_ROOTS_JS}
  var rx = /^remove\\b|移除|删除附件|删除文件/i;
  var bubble = '[class*=chat-user-bubble], [class*="group/msg"], [class*=hatch-chat-groupable-bubble]';
  var roots = __composerRoots();
  for (var r of roots) {
    var n = Array.from(r.querySelectorAll('button[aria-label],[role=button][aria-label]')).filter(function(b){
      return rx.test(b.getAttribute('aria-label') || '') && !b.closest(bubble);
    }).length;
    if (n) return n;
  }
  return 0;
})()`;

const SEND_BUTTON_FN = `
  function __findSendButton(extraSelectors) {
    function visible(e) {
      return e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
    }
    var ta = document.activeElement;
    if (!ta || !ta.matches('textarea') || !visible(ta)) {
      ta = Array.from(document.querySelectorAll('textarea')).find(visible);
    }
    if (!ta) return null;
    if (Array.isArray(extraSelectors)) {
      for (var s of extraSelectors) {
        try {
          var custom = document.querySelector(s);
          if (custom && visible(custom) && !custom.closest('aside,nav,[role="navigation"],div[class*="chat-user-bubble"]')) return custom;
        } catch (e) {}
      }
    }
    var label = /^(?:send(?:\\s+message)?|发送(?:消息)?|發送(?:訊息)?|傳送(?:訊息)?|送出)$/i;
    var testId = /^(?:hatch-composer-send-button|composer-send-button|send-button)$/i;
    function isSend(b) {
      if (!visible(b) || b.closest('aside,nav,[role="navigation"],div[class*="chat-user-bubble"],div[class*="group/msg"],div[class*="hatch-chat-groupable-bubble"]')) return false;
      return label.test((b.getAttribute('aria-label') || '').trim())
        || testId.test((b.getAttribute('data-testid') || '').trim())
        || label.test((b.innerText || '').trim());
    }
    for (var r = ta.parentElement; r && r !== document.body; r = r.parentElement) {
      var b = Array.from(r.querySelectorAll('button,[role="button"]')).find(isSend);
      if (b) return b;
      if (r.matches('form,main,[role="main"]')) break;
    }
    return null;
  }
`;

const CLICK_SEND_JS = `(function(extraSelectors){${SEND_BUTTON_FN}
  var b = __findSendButton(extraSelectors);
  if (!b) return 'no-button';
  if (b.disabled || b.matches(':disabled') || b.getAttribute('aria-disabled') === 'true' || b.closest('[inert]')) return 'disabled';
  b.click();
  return 'clicked';
})`;

const SCROLL_BOTTOM_JS = `(function(){
  var cached = window.__lumaScrollEl;
  if (!cached || !cached.isConnected || cached.scrollHeight <= cached.clientHeight + 50) {
    var root = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
    var candidates = root ? root.querySelectorAll('div,section,main') : [];
    var best = null;
    for (var i = 0; i < candidates.length; i++) {
      var e = candidates[i];
      if (e.scrollHeight <= e.clientHeight + 100) continue;
      var oy = getComputedStyle(e).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && (!best || e.scrollHeight > best.scrollHeight)) best = e;
    }
    cached = best;
    window.__lumaScrollEl = cached;
  }
  if (cached) cached.scrollTop = cached.scrollHeight;
  var s = document.scrollingElement || document.body;
  if (s) s.scrollTop = s.scrollHeight;
  var el = document.querySelector('textarea');
  if (el) el.scrollIntoView({ block: 'end' });
  return 1;
})()`;

export const MARK_BASELINE_JS = `(function(){
  var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  var allBubbles = [].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'));
  var baseUserCount = 0;
  var baseAgentCount = 0;
  allBubbles.forEach(function(b){
    b.setAttribute('data-luma-baseline', '1');
    var cls = b.className || '';
    if (/chat-user-bubble/.test(cls)) baseUserCount++;
    if (/hatch-agent-bubble-bg/.test(cls)) baseAgentCount++;
  });
  var srcs = [];
  function collectMedia(el) {
    if (!el) return;
    var s = el.currentSrc || el.src || '';
    if (s) srcs.push(s);
  }
  document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').forEach(function(a){
    a.setAttribute('data-luma-baseline', '1');
    a.querySelectorAll('img,video').forEach(function(m){
      m.setAttribute('data-luma-baseline', '1');
      collectMedia(m);
    });
  });
  document.querySelectorAll('div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video').forEach(function(m){
    m.setAttribute('data-luma-baseline', '1');
    collectMedia(m);
  });
  return JSON.stringify({
    baseUserCount: baseUserCount,
    baseAgentCount: baseAgentCount,
    baselineSrcs: Array.from(new Set(srcs))
  });
})()`;

// Older bubbles can be unmounted as a long conversation scrolls. Anchor both
// text and media to the same newly submitted message while it remains mounted.
const TURN_SCOPE_JS = `
  var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  var userBs = [].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
    .filter(function(b){ return /chat-user-bubble/.test(b.className || ''); });
  var turnAnchor = userBs.at(-1);
  if (turnAnchor && !turnAnchor.hasAttribute('data-luma-baseline') &&
      (userBs.length > baseUserCount || turnAnchor.hasAttribute('data-luma-turn') ||
        userBs.some(function(b){ return b.hasAttribute('data-luma-baseline'); }))) {
    turnAnchor.setAttribute('data-luma-turn', '1');
  } else turnAnchor = null;
  function afterUser(el) {
    return turnAnchor ? Boolean(turnAnchor.compareDocumentPosition(el) & 4) : !baseUserCount;
  }
`;

// 当轮、补拉、游标和加载检查共用同一组附件。视频与封面属于同一个组件。
const MEDIA_SLOTS_JS = `
  function __museMediaSlots(container) {
    var players = Array.from(container.querySelectorAll('[data-hatch-video-wrapper]'));
    if (players.length) return players;
    if ((container.dataset.testid || '').includes('video')) return [container];
    var media = Array.from(container.querySelectorAll('img,video'));
    return media.length ? media : [container];
  }
`;

const FILE_CARDS_JS = `
  function fileCards(container) {
    var belongs = function(card) {
      return card.closest('[data-testid="hatch-chat-attachment-presentation-file"]') === container &&
        !card.closest('[data-luma-baseline],form,[class*=chat-user-bubble],[class*="group/msg"]');
    };
    var cards = Array.from(container.querySelectorAll('[data-testid^="hatch-chat-file-card-"]')).filter(belongs);
    return cards.length ? cards : Array.from(container.querySelectorAll('a[download],button[aria-label^="Download" i],button[aria-label^="下载"]')).filter(belongs);
  }
  function fileCardKey(card) {
    return card.dataset.testid || card.href || card.download || card.innerText || card.ariaLabel;
  }
  // A label is useful for finding a unique control, but is not an artifact identity.
  function fileCardIdentity(card) {
    var id = card.dataset.testid || '';
    var editor = /^hatch-chat-file-card-.+/.test(id);
    var direct = card.matches('a[download]') && !!card.getAttribute('href');
    if (!editor && !direct) return null;
    return JSON.stringify([card.tagName, id, card.href || '', card.download || '']);
  }
`;

export const ATTACHMENTS_JS = `(function(baseUserCount){
  ${MEDIA_SLOTS_JS}
  ${TURN_SCOPE_JS}
  ${FILE_CARDS_JS}
  var excludedSel = 'aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]';
  var list = []; var seen = new Set(); var files = new Map();
  function addEl(el, tid, previewIndex) {
    if (!el || seen.has(el)) return;
    seen.add(el);
    if (!scope.contains(el)) return;
    if (el.hasAttribute('data-luma-baseline') || el.closest('[data-luma-baseline="1"]')) return;
    if (el.closest(excludedSel)) return;
    if (!afterUser(el)) return;
    var v = el.querySelector('video') || (el.tagName === 'VIDEO' ? el : null);
    var img = el.querySelector('img') || (el.tagName === 'IMG' ? el : null);
    if ((v && v.hasAttribute('data-luma-baseline')) || (img && img.hasAttribute('data-luma-baseline'))) return;
    var isVid = (tid || '').toLowerCase().includes('video') || !!v;
    var primary = isVid && v && (v.currentSrc || v.src) ? v : (img || v);
    var src = primary ? (primary.currentSrc || primary.src || '') : '';
    var previewVideo = previewIndex !== undefined && !(v && (v.currentSrc || v.src));
    if (previewVideo && !src) src = el.getAttribute('data-hatch-video-poster') || '';
    if (previewVideo || (src && !seen.has(src))) {
      if (src) seen.add(src);
      list.push({
        tid: tid || el.getAttribute('data-testid') || (isVid ? 'video' : 'image'),
        previewVideo: previewVideo,
        previewIndex: previewIndex,
        hasVideo: !!v,
        hasImg: !!img,
        src: src,
        vSrc: v ? (v.currentSrc || v.src || '') : '',
        iSrc: img ? (img.currentSrc || img.src || '') : '',
        w: primary ? (primary.videoWidth || primary.naturalWidth || 0) : 0,
        h: primary ? (primary.videoHeight || primary.naturalHeight || 0) : 0,
        dur: v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null
      });
    }
  }
  var wrappers = Array.from(document.querySelectorAll('[data-hatch-video-wrapper]'));
  scope.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').forEach(function(a){
    var tid = a.getAttribute('data-testid');
    if (a.closest(excludedSel)) return;
    if (tid === 'hatch-chat-attachment-presentation-file') {
      if (!afterUser(a) || a.closest('[data-luma-baseline]')) return;
      fileCards(a).forEach(function(card){
        var key = fileCardKey(card);
        if (!key) return;
        var identity = fileCardIdentity(card);
        var prior = files.get(key);
        if (prior) {
          if (!identity || prior.fileIdentity !== identity) prior.fileAmbiguous = true;
          return;
        }
        // A direct file link and an inline player can present the same URL.
        if (seen.has(key)) return;
        seen.add(key);
        var descriptor = { tid: tid, fileCard: key, fileIdentity: identity };
        files.set(key, descriptor);
        list.push(descriptor);
      });
      return;
    }
    __museMediaSlots(a).forEach(function(slot) {
      addEl(slot, tid, slot.hasAttribute('data-hatch-video-wrapper') ? wrappers.indexOf(slot) : undefined);
    });
  });
  scope.querySelectorAll('div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video').forEach(function(m){
    if (m.closest('[data-testid^="hatch-chat-attachment-presentation-"],[data-hatch-video-wrapper]') || m.closest(excludedSel)) return;
    var s = m.currentSrc || m.src || '';
    if (s && !s.includes('avatar') && !s.includes('emoji')) addEl(m, 'agent-media');
  });
  return JSON.stringify(list);
})`;

const QUOTA_SETTINGS_JS = `(() => {
  const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const labels = ['Settings', '設定', '设置'];
  const b = [...document.querySelectorAll('[data-testid="hatch-dock-more"]')].find(visible)
    || [...document.querySelectorAll('button,[role=button]')].find(e =>
      visible(e) && labels.includes((e.getAttribute('aria-label') || '').trim()));
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
})()`;

const QUOTA_MENU_JS = `(() => {
  const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const labels = ['Settings', '設定', '设置'];
  const exact = e => labels.includes((e.textContent || '').trim());
  const b = [...document.querySelectorAll('[role=menuitem]')].find(e =>
    visible(e) && (exact(e) || [...e.querySelectorAll('span,div')].some(exact)))
    || [...document.querySelectorAll('[role=menu] button,[role=menu] span,[role=menu] div')]
      .find(e => visible(e) && exact(e));
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
})()`;

const QUOTA_DIALOG_JS = `(() => {
  const d = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')]
    .find(e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden');
  return d ? (d.innerText || '') : '';
})()`;

const DEFAULT_BLOCKED_URLS = [
  '*google-analytics.com*',
  '*googletagmanager.com*',
  '*/cdn-cgi/rum*',
  '*/otlp/*',
  '*/pixel/*'
];

export const MUSE_PAGE_INIT_JS = `(() => {
  try {
    if (window.__lumaMuseInitInstalled) return;
    window.__lumaMuseInitInstalled = true;

    // 1. Keep requestAnimationFrame active in headless/background tabs.
    var origRaf = window.requestAnimationFrame;
    var origCaf = window.cancelAnimationFrame;
    if (typeof origRaf === 'function') {
      var rafTimers = new Map();
      var nextHandle = 1;
      window.requestAnimationFrame = function(cb) {
        if (document.hidden) {
          var id = nextHandle++;
          var t = setTimeout(function() { rafTimers.delete(id); try { cb(performance.now()); } catch (e) {} }, 32);
          rafTimers.set(id, { t: t, orig: 0 });
          return id;
        }
        var id = nextHandle++;
        var settled = false;
        var origId = origRaf.call(window, function(ts) {
          if (settled) return;
          settled = true;
          clearTimeout(fallbackTimer);
          rafTimers.delete(id);
          cb(ts);
        });
        var fallbackTimer = setTimeout(function() {
          if (settled) return;
          settled = true;
          if (typeof origCaf === 'function') try { origCaf.call(window, origId); } catch (e) {}
          rafTimers.delete(id);
          try { cb(performance.now()); } catch (e) {}
        }, 64);
        rafTimers.set(id, { t: fallbackTimer, orig: origId });
        return id;
      };
      window.cancelAnimationFrame = function(id) {
        var entry = rafTimers.get(id);
        if (entry) {
          clearTimeout(entry.t);
          if (entry.orig && typeof origCaf === 'function') try { origCaf.call(window, entry.orig); } catch (e) {}
          rafTimers.delete(id);
        } else if (typeof origCaf === 'function') {
          origCaf.call(window, id);
        }
      };
    }

    // 2. Passive Turbopack chunk scanner for Server Action quota extraction.
    function scanTpChunk(chunk) {
      try {
        if (!Array.isArray(chunk)) return;
        for (var i = 0; i < chunk.length; i++) {
          var item = chunk[i];
          if (typeof item !== 'function') continue;
          var src = Function.prototype.toString.call(item);
          var mSub = /createServerReference\\)\\("([0-9a-f]{32,64})"[^)]*"fetchSubscriptionAction"\\)/.exec(src);
          if (mSub) {
            window.__lumaMuseSubActionId = mSub[1];
            if (i > 0 && (typeof chunk[i - 1] === 'number' || typeof chunk[i - 1] === 'string')) {
              window.__lumaMuseSubModId = chunk[i - 1];
            }
          }
          var mPre = /\\.A\\((\\d+)\\)\\.then\\(\\(\\{preloadHatchSettingsData\\b/.exec(src);
          if (mPre) window.__lumaMusePreloadModId = Number(mPre[1]);
        }
      } catch (e) {}
    }
    function wrapTpArray(arr) {
      if (!arr || arr.__lumaWrapped) return arr;
      try {
        arr.__lumaWrapped = true;
        for (var i = 0; i < arr.length; i++) scanTpChunk(arr[i]);
        var origPush = arr.push;
        if (typeof origPush === 'function') {
          arr.push = function() {
            for (var j = 0; j < arguments.length; j++) scanTpChunk(arguments[j]);
            return origPush.apply(this, arguments);
          };
        }
      } catch (e) {}
      return arr;
    }
    var tpVal = globalThis.TURBOPACK;
    if (tpVal) wrapTpArray(tpVal);
    try {
      Object.defineProperty(globalThis, 'TURBOPACK', {
        configurable: true,
        enumerable: true,
        get: function() { return tpVal; },
        set: function(v) { tpVal = wrapTpArray(v); }
      });
    } catch (e) {}

    // 3. Passive fetch observer for same-origin Muse core 401 / checkpoint 403 invalidation.
    var EXCLUDE_RE = /\\/(?:api\\/logout|api\\/auth\\/checkpoint\\/terminate|api\\/falco|api\\/metaconfig\\/exposure_sessionless|api\\/marketing\\/|_next\\/static|assets\\/|media\\/|preview|download)/i;
    var CORE_AUTH_PATH_RE = /^\\/(?:api\\/(?:session|auth|hatch|chat|thread|threads|account|user|subscription)(?:\\/|$)|thread\\/)/i;
    var INVALID_RE = /"type"\\s*:\\s*"checkpointRequired"|"error"\\s*:\\s*"Authentication required"|"invalidation"/i;
    var origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function(input, init) {
        var urlStr = '';
        try { urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : ''); } catch (e) {}
        var p = origFetch.apply(this, arguments);
        if (urlStr) {
          p.then(function(res) {
            try {
              if (!res) return;
              var parsed = new URL(urlStr, location.href);
              if (parsed.origin !== location.origin) return;
              if (parsed.hostname !== 'muse.ai' && !parsed.hostname.endsWith('.muse.ai')) return;
              var pathname = parsed.pathname || '/';
              if (EXCLUDE_RE.test(pathname)) return;
              if (res.status === 401 && CORE_AUTH_PATH_RE.test(pathname)) {
                window.__lumaAuthInvalid = 'http_401';
                return;
              }
              if (res.status === 403) {
                res.clone().text().then(function(t) {
                  if (INVALID_RE.test((t || '').slice(0, 4096))) window.__lumaAuthInvalid = 'http_403_checkpoint';
                }).catch(function(){});
              }
            } catch (e) {}
          }).catch(function(){});
        }
        return p;
      };
    }

    // 4. Scoped DOM mutation timestamp: only current-turn reply bubbles & attachment nodes reset stability.
    window.__lumaLastDomMutAt = Date.now();
    var REPLY_SEL = 'div[class*="hatch-chat-groupable-bubble"][class*="hatch-agent-bubble-bg"],[data-testid^="hatch-chat-attachment-presentation-"]';
    var isBeforeTurnAnchor = function(turnAnchor, el, mut) {
      var pos = turnAnchor.compareDocumentPosition(el);
      if (!(pos & 1)) return !(pos & 4);
      if (!mut) return false;
      if (mut.nextSibling) {
        var nPos = turnAnchor.compareDocumentPosition(mut.nextSibling);
        if (!(nPos & 1) && (mut.nextSibling === turnAnchor || !(nPos & 4))) return true;
      }
      if (mut.target && mut.target.nodeType === 1 && !mut.target.contains(turnAnchor)) {
        var tPos = turnAnchor.compareDocumentPosition(mut.target);
        if (!(tPos & 1) && !(tPos & 4)) return true;
      }
      return false;
    };
    var isIgnoredReplyNode = function(el, mut) {
      if (!el || el.nodeType !== 1) return true;
      if (el.hasAttribute('data-luma-baseline')) return true;
      if (el.closest && el.closest('[data-luma-baseline],form,[class*=chat-user-bubble],[class*="group/msg"]')) return true;
      var turnAnchor = document.querySelector('[data-luma-turn="1"]');
      if (turnAnchor && isBeforeTurnAnchor(turnAnchor, el, mut)) return true;
      return false;
    };
    var targetInReply = function(node, mut) {
      if (!node) return false;
      var el = node.nodeType === 1 ? node : node.parentElement;
      if (!el) return false;
      if (el.closest && el.closest('[data-luma-baseline]')) return false;
      var hit = el.closest ? el.closest(REPLY_SEL) : (el.matches && el.matches(REPLY_SEL) ? el : null);
      return Boolean(hit && !isIgnoredReplyNode(hit, mut));
    };
    var subtreeTouchesReply = function(node, mut) {
      if (targetInReply(node, mut)) return true;
      if (!node || node.nodeType !== 1 || !node.querySelectorAll) return false;
      var found = node.querySelectorAll(REPLY_SEL);
      for (var k = 0; k < found.length; k++) {
        if (!isIgnoredReplyNode(found[k], mut)) return true;
      }
      return false;
    };
    var listTouchesReply = function(nodes, mut) {
      if (!nodes || !nodes.length) return false;
      for (var j = 0; j < nodes.length; j++) {
        if (subtreeTouchesReply(nodes[j], mut)) return true;
      }
      return false;
    };
    var attachObserver = function() {
      try {
        var target = document.body || document.documentElement;
        if (!target || window.__lumaMutObserver) return;
        var mo = new MutationObserver(function(muts) {
          // Resolve adjacent removals backwards to the first sibling still in the document.
          var removedPositions = new Map();
          for (var i = muts.length - 1; i >= 0; i--) {
            var m = muts[i];
            var next = m.nextSibling;
            if (next && !next.isConnected) next = removedPositions.get(next)?.nextSibling;
            // Earlier text/child edits inside a detached subtree share its removal position.
            var removed = !m.target.isConnected && removedPositions.get(m.target.getRootNode());
            var position = removed || { target: m.target, nextSibling: next };
            for (var j = 0; j < m.removedNodes.length; j++) removedPositions.set(m.removedNodes[j], position);
            if (targetInReply(m.target, position) || listTouchesReply(m.addedNodes, position) || listTouchesReply(m.removedNodes, position)) {
              window.__lumaLastDomMutAt = Date.now();
              return;
            }
          }
        });
        mo.observe(target, { childList: true, subtree: true, characterData: true });
        window.__lumaMutObserver = mo;
      } catch (e) {}
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attachObserver, { once: true });
    else attachObserver();
  } catch (e) {}
})()`;

// The status panel has its own "Stop task" buttons, even during an idle chat.
const STOP_BUTTON_FN = `
  function __findStopButton(extraStopSelectors) {
    var baseSel = '[data-testid="hatch-composer-stop-button"],button[aria-label*="Stop" i],button[aria-label*="停止"]';
    var sel = Array.isArray(extraStopSelectors) && extraStopSelectors.length
      ? baseSel + ',' + extraStopSelectors.join(',') : baseSel;
    var buttons = [];
    try { buttons = document.querySelectorAll(sel); } catch (e) { buttons = document.querySelectorAll(baseSel); }
    var hit = [...buttons].find(function(b) {
      if (b.closest('[data-hatch-status-panel-card],aside,nav,[role="navigation"],[role="log"],[role="dialog"],[inert]')) return false;
      if (!b.getClientRects().length || getComputedStyle(b).visibility === 'hidden' || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      if (b.dataset.testid === 'hatch-composer-stop-button' || /^(?:stop(?: generation| generating| response)?|停止(?:生成|回复|回覆)?)$/i.test((b.ariaLabel || '').trim())) return true;
      return Array.isArray(extraStopSelectors) && extraStopSelectors.some(function(s){ try { return b.matches(s); } catch(e){ return false; } });
    });
    if (hit) return hit;
    var ta = document.querySelector('textarea');
    if (ta && !String(ta.value || '').trim()) {
      var roots = [];
      for (var r = ta.parentElement, k = 0; r && r !== document.body && k < 4; r = r.parentElement, k++) roots.push(r);
      for (var i = 0; i < roots.length; i++) {
        var btns = roots[i].querySelectorAll('button,[role="button"]');
        for (var j = 0; j < btns.length; j++) {
          var b = btns[j];
          if (b.closest('[data-hatch-status-panel-card],aside,nav,[role="navigation"],[role="log"],[role="dialog"],[inert]')) continue;
          if (!b.getClientRects().length || getComputedStyle(b).visibility === 'hidden' || b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
          var svg = b.querySelector('svg');
          if (!svg) continue;
          var rects = svg.querySelectorAll('rect');
          var others = svg.querySelectorAll('path,circle,polygon,line,polyline,ellipse');
          if (rects.length === 1 && others.length === 0) {
            var rr = rects[0].getBoundingClientRect();
            if (rr.width >= 6 && rr.width <= 20 && rr.height >= 6 && rr.height <= 20) return b;
          }
        }
      }
    }
    return null;
  }
`;
const STOP_BUTTON_JS = `(() => { ${STOP_BUTTON_FN} return __findStopButton(); })()`;

const APPROVAL_SCAN_FN = `
  var approvalScope = '[role="dialog"],[aria-modal="true"],[class*="permission" i],[class*="approval" i],[data-testid*="permission" i],[data-testid*="approval" i]';
  function approvalVisible(e) {
    return e && !e.closest('[hidden],[inert],[aria-hidden="true"]') && e.getClientRects().length > 0 &&
      getComputedStyle(e).visibility === 'visible' && (!e.checkVisibility || e.checkVisibility({ opacityProperty: true }));
  }
  function ownsApprovalButton(box, button) {
    for (var node = button; node && node !== box; node = node.parentElement) {
      if (node.matches('[role="dialog"],[aria-modal="true"],[data-tool-name],[data-tool-id],[data-tool]')) return false;
      if (!node.matches(approvalScope)) continue;
      // A toolbar may share the request's CSS prefix. Never cross a nested request.
      if (node.hasAttribute('aria-labelledby') || node.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]')) return false;
      var markers = [node.getAttribute('data-testid') || ''].concat(Array.from(node.classList));
      if (markers.some(function(marker) {
        if (!/permission|approval/i.test(marker)) return false;
        return /request|prompt|dialog|modal/i.test(marker) ||
          !/(?:permission|approval)[-_]?(?:actions?|buttons?|footer|toolbar)(?:$|[-_])/i.test(marker);
      })) return false;
    }
    return true;
  }
  function __classifyApprovalBox(box, extraDangerKeywords, context) {
    var settings = context.settings;
    var singleAllowRe = /^(?:allow\\s+once|允许本次)$/i;
    var explicitPermBtnRe = /^(?:allow\\s+once|allow\\s+for\\s+this\\s+chat|allow\\s+always|allow\\s+this\\s+tool|run\\s+once|允许本次|始终允许|授权运行)$/i;
    var anyApproveRe = /^(?:allow(?:\\s+once|\\s+for\\s+this\\s+chat|\\s+always)?|approve|accept|run\\s+once|allow\\s+this\\s+tool|允许本次|允许|始终允许|批准|授权运行)$/i;
    var baseDanger = /删除|注销|退出登录|支付|付款|购买|密码|凭证|导出全部|修改密码|rm\\s+-rf|delete|remove|logout|sign\\s*out|payment|billing|credit\\s*card|password|credential|token|secret|write_file|edit_file|exec|bash|shell/i;
    var invocationRe = /\\b(?:wants?\\s+to\\s+(?:run|execute|use|call|access|invoke)|permission\\s+(?:required|request|to\\s+(?:run|execute|use|call|access|invoke))|approve\\s+(?:this\\s+)?(?:tool|command|action)|allow\\s+[^\\n]{1,40}\\s+to\\s+(?:run|execute|use|call|access|invoke))\\b|(?:请求|是否允许[^\\n]{0,40}?)\\s*(?:执行|调用|运行|使用|访问|授权)/i;
    var callFieldRe = /^(?:tool\\s+(?:call|request|execution|permission|approval)(?:\\s+request)?|工具(?:调用|请求|权限|授权))\\s*[:：]\\s*(.+)$/i;
    var directCallRe = /^(?:(?:run|invoke|execute|call|use)\\s+|(?:允许|确认|需要)?\\s*(?:运行|调用|使用|执行)\\s*)[a-z][a-z0-9_.-]{1,40}(?:\\s*吗)?[?？]?$/i;
    var toolContextRe = /\\btool\\s+(?:call|use|permission|approval|request|execution)\\b|(?:^|\\n)\\s*(?:tool(?:\\s+(?:name|id))?|工具(?:名称|标识)?)\\s*[:：]|工具(?:权限|授权|调用|请求)/i;
    var preferencePromptRe = /^allow\\s+.{1,40}\\s+to\\s+(?:access|use)\\s+(?:your\\s+)?(?:notifications?|location|microphone|camera)\\??$/i;
    var SAFE_TOOL_ID_RE = /^(?:web_search|search_web|read_file|view_file|list_files)$/i;

    var hasAttrMarker = box.matches('[class*="permission" i],[class*="approval" i],[data-testid*="permission" i],[data-testid*="approval" i]');
    var txt = (box.innerText || '').trim();

    var btns = Array.from(box.querySelectorAll('button,[role="button"]')).filter(approvalVisible);
    var btnLabel = function(b) { return (b.innerText || b.getAttribute('aria-label') || '').trim(); };
    var appBtns = btns.filter(function(b){ return anyApproveRe.test(btnLabel(b)); });

    var TOOL_ID_RE = /^[a-z][a-z0-9_.-]{1,40}$/i;
    var lineFieldRe = /^(?:tool(?:\\s+(?:name|id))?|工具(?:名称|标识)?)\\s*[:：]\\s*(.+)$/i;
    var pushToolId = function(list, raw) {
      var clean = String(raw || '').trim().toLowerCase();
      if (TOOL_ID_RE.test(clean) && list.indexOf(clean) < 0) list.push(clean);
    };
    var structuredIds = [];
    var toolIds = [];
    var hasStructuredSlot = false;
    var hasUnresolvedTool = false;
    var inspectStructured = function(raw) {
      hasStructuredSlot = true;
      var clean = String(raw == null ? '' : raw).trim();
      var mfSlot = lineFieldRe.exec(clean);
      if (mfSlot) clean = mfSlot[1].trim();
      if (!clean) {
        hasUnresolvedTool = true;
        return;
      }
      if (TOOL_ID_RE.test(clean)) {
        pushToolId(structuredIds, clean);
        pushToolId(toolIds, clean);
      } else {
        hasUnresolvedTool = true;
      }
    };
    var TOOL_ATTRS = ['data-tool-name', 'data-tool-id', 'data-tool'];
    var inspectAttrsOn = function(el) {
      for (var ai = 0; ai < TOOL_ATTRS.length; ai++) {
        if (el.hasAttribute(TOOL_ATTRS[ai])) {
          inspectStructured(el.getAttribute(TOOL_ATTRS[ai]));
        }
      }
    };
    inspectAttrsOn(box);
    // Descendant metadata can contradict a request, never establish its identity.
    var requestIdentified = structuredIds.length === 1;
    var slotEls = box.querySelectorAll('[data-testid*="tool-name" i],[data-testid*="tool-id" i],[data-tool-name],[data-tool-id],[data-tool]');
    for (var s = 0; s < slotEls.length; s++) {
      var el = slotEls[s];
      if (!approvalVisible(el)) continue;
      inspectAttrsOn(el);
      if (el.matches('[data-testid*="tool-name" i],[data-testid*="tool-id" i]')) {
        inspectStructured(el.innerText);
      }
    }

    var hasExplicitPermBtn = appBtns.some(function(b){ return explicitPermBtnRe.test(btnLabel(b)); });
    var lines = txt.split(/\\r?\\n/).map(function(line) { return line.trim(); }).concat(context.headings);
    var hasInvocation = lines.some(function(line) {
      return invocationRe.test(line) || directCallRe.test(line) || callFieldRe.test(line) || lineFieldRe.test(line);
    });
    var hasToolSignal = hasInvocation || toolContextRe.test(txt);
    var requestScope = box.matches('[role="dialog"],[aria-modal="true"]') ||
      /(?:permission|approval)[-_]?(?:request|prompt|dialog|modal)|tool[-_]?(?:permission|approval)\\b/i.test(box.className + ' ' + box.getAttribute('data-testid'));
    var independentRequest = requestScope && !context.settingsTitle && hasStructuredSlot && btns.length > 0;
    if (settings && !independentRequest) {
      // Settings list tools and quote examples. Inspect only this scope's own
      // request text. Nested prompts and receipts get their own pass below.
      var ownLines = [context.title];
      for (var el of box.querySelectorAll('p,h1,h2,h3,h4,h5,h6,[role="heading"],div,span')) {
        if (el.closest(approvalScope) !== box || !approvalVisible(el) || el.querySelector(approvalScope)) continue;
        ownLines.push(el.innerText.trim());
      }
      var explicitCall = ownLines.some(function(line) {
        return directCallRe.test(line) || /^(?:tool\\s+(?:call|execution)|工具调用)\\s*[:：]/i.test(line) ||
          (invocationRe.test(line) && /^(?:(?:assistant|muse|ai|agent|plugin|model|system)\\s+wants?\\s+to|(?:助手|模型|Muse)?\\s*请求|是否允许|allow\\s+.+\\s+to\\s+|permission\\s+required)/i.test(line));
      });
      if (!explicitCall) return null;
    }
    if (!hasAttrMarker && !hasStructuredSlot && !hasExplicitPermBtn && !toolContextRe.test(txt) &&
        preferencePromptRe.test(context.title)) return null;

    // A receipt can include a timestamp and informational controls. Unknown actions
    // remain pending, including confirmation controls mounted after the status text.
    var detailsRe = /^(?:(?:show|view|hide)\\s+)?details$|^(?:查看|显示|隐藏)?详情$|^(?:close|关闭)$/i;
    var hasActions = btns.some(function(b) {
      return !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !detailsRe.test(btnLabel(b));
    });
    var receiptRe = /^(?:[a-z][a-z0-9_.-]{1,40}\\s+)?(?:(?:allowed|approved|denied|rejected)\\b|已(?:允许|批准|拒绝))/i;
    if (!hasActions && (lines.some(function(line) { return receiptRe.test(line); }) ||
        Array.from(box.querySelectorAll('[role="status"],span,p')).some(function(el) {
          return approvalVisible(el) && receiptRe.test(el.innerText.trim());
        }))) {
      context.receipt = true;
      return null;
    }

    // Waiting for an explicit call needs no exact tool identifier. Only the
    // separate identity checks below may authorize a single click.
    var markedRequest = hasAttrMarker && (hasStructuredSlot || hasToolSignal);
    var visibleCall = independentRequest || (hasToolSignal && hasStructuredSlot) || (hasInvocation && hasActions);
    if (!appBtns.length && !markedRequest && !visibleCall) return null;
    if (!(hasStructuredSlot || hasToolSignal || hasExplicitPermBtn || hasAttrMarker)) return null;

    // In a labelled field, "Tool execution" is the field name. Keep the
    // value, all other prose and accessible headings in the risk check.
    var riskText = lines.map(function(line) {
      var field = callFieldRe.exec(line);
      return field ? field[1] : line;
    }).join('\\n');
    var dangerous = baseDanger.test(riskText);
    if (!dangerous && Array.isArray(extraDangerKeywords)) {
      var lower = txt.toLowerCase() + ' ' + context.headings.join(' ').toLowerCase();
      dangerous = extraDangerKeywords.some(function(w){ return w && lower.includes(String(w).toLowerCase()); });
    }

    var lineHeadlineRe = /^(?:(?:assistant|muse|ai|agent|plugin|model|system|助手)\\s+wants?\\s+to\\s+(?:run|execute|use|call|access|invoke)\\s+|(?:助手|模型|Muse)?\\s*请求\\s*(?:执行|调用|运行|使用|访问)\\s*)([^\\s:：,;()]+?)(?:\\s+for\\s+this\\s+chat)?[.?!。？！]?$/i;
    // Unresolved headings can block delivery but cannot authorize a click.
    for (var heading of context.headings) {
      if (TOOL_ID_RE.test(heading)) pushToolId(toolIds, heading);
      else if (!lineHeadlineRe.test(heading) && !callFieldRe.test(heading) && !lineFieldRe.test(heading) &&
          !/^(?:tool (?:permission|approval|request)|permission (?:required|request)|approve (?:this )?tool(?: run)?|工具(?:权限|授权|请求))$/i.test(heading)) {
        hasUnresolvedTool = true;
      }
    }
    for (var line of lines) {
      if (!line) continue;
      if (TOOL_ID_RE.test(line) && line.includes('_')) pushToolId(toolIds, line);
      var mf = lineFieldRe.exec(line) || callFieldRe.exec(line);
      if (mf) {
        var fVal = mf[1].trim();
        if (TOOL_ID_RE.test(fVal)) pushToolId(toolIds, fVal);
        else hasUnresolvedTool = true;
        continue;
      }
      var mh = lineHeadlineRe.exec(line);
      if (mh) {
        if (TOOL_ID_RE.test(mh[1])) pushToolId(toolIds, mh[1]);
        else hasUnresolvedTool = true;
      } else if ((invocationRe.test(line) || directCallRe.test(line)) && !/^approve (?:this )?tool(?: run)?$/i.test(line)) {
        hasUnresolvedTool = true;
      }
    }

    var onceBtns = appBtns.filter(function(b){ return singleAllowRe.test(btnLabel(b)); });
    var singleBtn = onceBtns.length === 1 ? onceBtns[0] : null;
    var safeLowRisk = !dangerous && !settings &&
      !hasUnresolvedTool &&
      !!singleBtn &&
      requestIdentified &&
      !singleBtn.disabled && singleBtn.getAttribute('aria-disabled') !== 'true' &&
      ownsApprovalButton(box, singleBtn) &&
      !singleBtn.closest('aside,nav,[role="list"],[role="note"],[role="tooltip"]') &&
      structuredIds.length === 1 &&
      toolIds.length === 1 &&
      structuredIds[0] === toolIds[0] &&
      SAFE_TOOL_ID_RE.test(structuredIds[0]);
    return {
      detected: true,
      dangerous: dangerous,
      safeLowRisk: safeLowRisk,
      toolId: requestIdentified ? structuredIds[0] : '',
      callId: box.getAttribute('data-tool-call-id') || box.getAttribute('data-request-id') || '',
      label: appBtns.length ? btnLabel(appBtns[0]) : '',
      singleBtn: singleBtn
    };
  }
  function __firstApproval(extraDangerKeywords) {
    var scopes = Array.from(document.querySelectorAll(approvalScope)).filter(approvalVisible);
    var contexts = new Map();
    for (var box of scopes) {
      var parent = contexts.get(box.parentElement?.closest(approvalScope));
      if (parent?.receipt) {
        contexts.set(box, parent);
        continue;
      }
      var headings = Array.from(box.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]'))
        .filter(approvalVisible).map(function(el) { return el.innerText.trim(); });
      var label = box.getAttribute('aria-label')?.trim();
      if (label) headings.push(label);
      var title = headings[0] || (box.innerText || '').trim().split(/\\r?\\n/)[0];
      var settingsTitle = /\\b(?:settings|preferences)\\b|(?:权限|授权|工具|偏好|系统)设置/i.test(title);
      var context = { title, headings, settingsTitle, settings: settingsTitle || parent?.settings };
      contexts.set(box, context);
      var hit = __classifyApprovalBox(box, extraDangerKeywords, context);
      if (hit) return hit;
    }
    return null;
  }
  function __scanPendingApproval(extraDangerKeywords) {
    var hit = __firstApproval(extraDangerKeywords);
    if (!hit) return null;
    var { detected, dangerous, safeLowRisk, label, toolId, callId } = hit;
    return { detected, dangerous, safeLowRisk, label, toolId, callId };
  }
`;

export const APPROVE_SAFE_TOOL_JS = `(function(extraDangerKeywords, expected){ ${APPROVAL_SCAN_FN}
  var hit = __firstApproval(extraDangerKeywords);
  if (!hit) return 'none';
  if (hit.dangerous) return 'dangerous';
  if (!hit.safeLowRisk || !hit.singleBtn) return 'unknown';
  if (expected && (expected.toolId !== hit.toolId || expected.callId !== hit.callId)) return 'changed';
  hit.singleBtn.click();
  return 'approved';
})`;

// A skill can mention limits in an ordinary user bubble. Only on a possible match
// read the visible non-input subtrees; never remove a notice by matching its text.
const QUOTA_CONTEXT_JS = `(function(rendered, limit = Math.max(1200, rendered.length)) {
  if (!${QUOTA_EXHAUSTED_RE}.test(rendered)) return '';
  var ignore = '[class*="chat-user-bubble"],div[class*="hatch-chat-groupable-bubble"][class*="hatch-agent-bubble-bg"],' +
    'textarea,[contenteditable="true"],' +
    '[data-luma-baseline],:is(aside,nav,[role="navigation"]) a[href*="/thread/"]';
  if (!document.body.querySelector(ignore)) return rendered.slice(-limit);
  var pending = [document.body];
  var context = '';
  // Only spend window space on a separator between two actual pieces of text.
  var gap = '';
  function prepend(chunk) {
    if (!chunk) return;
    if (!/\\S/.test(chunk)) {
      if (chunk.includes('\\n')) gap = '\\n';
      else if (!gap) gap = ' ';
      return;
    }
    context = chunk + (context ? gap : '') + context;
    gap = '';
  }
  while (pending.length && context.length < limit) {
    var node = pending.pop();
    // Preserve actual spacing across inline markup, not across blocks or excluded messages.
    if (node === null || (node.nodeType === 1 && node.matches(ignore))) {
      gap = '\\n';
      continue;
    }
    if (node.nodeType === 3) {
      prepend(node.nodeValue.replace(/\\s+/g, ' '));
      continue;
    }
    if (node.nodeType !== 1) continue;
    var style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    var boundary = style.display !== 'inline' && style.display !== 'contents' || node.tagName === 'BR';
    if (boundary) gap = '\\n';
    if (node.querySelector(ignore)) {
      if (boundary) pending.push(null);
      for (var child of node.childNodes) pending.push(child);
    } else {
      prepend(node.innerText);
      if (boundary) gap = '\\n';
    }
  }
  return context.slice(-limit);
})`;

function replyQuotaExhausted(text) {
  if (!text || text.length > 600) return false;
  // Only a direct notice justifies switching accounts after dispatch. Explanations,
  // quoted examples and conditional advice can also contain the same keywords.
  const notice = text.trim().replace(/^(?:#+\s+|(?:error|错误)[:：]\s*)/i, '').replaceAll('**', '')
    .replace(/[,.!，。！]\s*(?:please (?:try again later|retry later)|请稍后(?:重试|再试))[.!。！]?$/i, '')
    .replace(/[.!。！]+$/, '');
  return /^(?:you(?:'ve| have) (?:reached|exceeded|exhausted|hit|used up) )?(?:(?:your|the) )?(?:token|weekly|usage) limit(?: (?:has been |is )?(?:reached|exceeded|exhausted|full))?$/i.test(notice) ||
    /^(?:you(?:'re| are) )?out of credits$/i.test(notice) ||
    /^(?:[您你]的?)?(?:当前)?(?:账[号户]的?)?(?:额度不足|积分不足|(?:额度|积分|用量|使用量)?已?达到上限)$/.test(notice);
}

const VIDEO_SUBJECT_RE = /(?:视频生成|生成视频|制作视频|视频创作|视频功能|video\s+generat\w*|generat(?:e|ing)\s+(?:a\s+)?videos?|creat(?:e|ing)\s+(?:a\s+)?videos?|muse\s+video)/i;
const REGION_BLOCKED_RE = /(?:(?:在)?(?:您|你)?(?:当前|所在)?(?:地区|区域|国家)暂?(?:不可用|不支持|无法使用|未开放)|受(?:所在)?地区限制|地区限制|(?:not|no\s+longer)\s+(?:yet\s+)?(?:available|supported)\s+in\s+your\s+(?:region|country|area|location)|unavailable\s+in\s+your\s+(?:region|country|area|location)|geo[- ]?restricted|regional\s+restrictions?)/i;
const META_DISCUSSION_RE = /(?:例如|比如|举例|意思是|for\s+example|if\s+you\s+see|means\s+that|when\s+a\s+user)/i;

export function isVideoRegionBlockedReply(text) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return false;
  if (trimmed.includes('```') || /(?:^|\n)\s*>/.test(trimmed)) return false;
  if (/[?？]\s*$/.test(trimmed)) return false;
  if (META_DISCUSSION_RE.test(trimmed)) return false;
  return VIDEO_SUBJECT_RE.test(trimmed) && REGION_BLOCKED_RE.test(trimmed);
}

const SERIALIZE_BUBBLE_JS = `
  function ser(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    var tag = node.tagName.toLowerCase();
    // Inline file controls do not produce a public URL. Keep a visible marker
    // in the sentence even when that file cannot be copied to this application.
    if (node.matches('[data-testid="hatch-chat-attachment-presentation-file"]')) return fileCards(node).length ? '【Muse 附件】' : '';
    if (node.matches('[data-testid^="hatch-chat-attachment-presentation-"]')) {
      if (node.querySelector('img,video,[data-hatch-video-wrapper]')) return '';
      var cardLink = node.querySelector('a[href]');
      if (!cardLink) return '';
      var cardHref = (cardLink.getAttribute('href') || '').trim();
      var cardLabel = (cardLink.textContent || cardLink.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 120);
      if (/^https?:/i.test(cardHref)) return '[' + (cardLabel || cardHref) + '](' + cardHref + ')';
      if (/^\\/(?!\\/)/.test(cardHref) || /^(?:blob|sandbox|file):/i.test(cardHref)) {
        return '【Muse 站内链接' + (cardLabel ? '：' + cardLabel : '') + '（需在 Muse 官网打开）】';
      }
      return '';
    }
    if (tag === 'button') {
      if (node.closest('[data-testid^="hatch-chat-attachment-presentation-"],[role=dialog],[aria-modal=true]')) return '';
      var btnLabel = (node.textContent || node.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
      if (!btnLabel) return '';
      if (/(?:copy|复制|like|dislike|赞|踩|retry|重试|regenerate|重新生成|allow|approve|deny|允许|拒绝|确认|cancel|取消|stop|停止|close|关闭|more|更多|share|分享|edit|编辑|delete|删除|feedback|反馈)/i.test(btnLabel)) {
        return '';
      }
      if (/\\.(?:mp4|webm|mov|png|jpe?g|webp|gif|pdf|zip)\\b|^(?:打开|查看|播放|预览|下载|点这里打开|点此打开|open|view|play|preview|download)(?:视频|影片|短片|图片|成片|文件|链接|原图|原片|\\s|$)/i.test(btnLabel)) {
        return '【Muse 站内按钮：' + btnLabel + '（需在 Muse 官网打开）】';
      }
      return '';
    }
    if (tag === 'svg' || tag === 'video' || tag === 'img') return '';
    if (node.closest('[data-testid^="hatch-chat-attachment-presentation-"]')) return '';
    if (tag === 'br') return '\\n';
    if (tag === 'pre') {
      var codeEl = node.querySelector('code');
      var lang = '';
      if (codeEl) {
        var cls = (codeEl.className || '').match(/language-([a-z0-9_-]+)/i);
        if (cls) lang = cls[1];
      }
      return '\\n\`\`\`' + lang + '\\n' + (codeEl ? codeEl.textContent : node.textContent).replace(/\\n+$/, '') + '\\n\`\`\`\\n';
    }
    if (tag === 'code') return '\`' + (node.textContent || '') + '\`';
    var inner = [].slice.call(node.childNodes).map(ser).join('');
    if (tag === 'a') {
      var href = (node.getAttribute('href') || '').trim();
      var label = inner.trim();
      if (/^https?:/i.test(href)) return '[' + (label || href) + '](' + href + ')';
      if (/^\\/(?!\\/)/.test(href) || /^(?:blob|sandbox|file):/i.test(href)) {
        return label ? label + '（仅在 Muse 官网可用）' : '【Muse 站内链接（仅在 Muse 官网可用）】';
      }
      if (node.hasAttribute('download') && !label) return '【Muse 附件链接（仅在 Muse 官网可用）】';
      return inner;
    }
    if (tag === 'strong' || tag === 'b') return inner.trim() ? '**' + inner.trim() + '**' : '';
    if (tag === 'em' || tag === 'i') return inner.trim() ? '*' + inner.trim() + '*' : '';
    if (tag === 'li') return '- ' + inner.trim() + '\\n';
    if (tag === 'h1') return inner.trim() ? '# ' + inner.trim() + '\\n\\n' : '';
    if (tag === 'h2') return inner.trim() ? '## ' + inner.trim() + '\\n\\n' : '';
    if (tag === 'h3' || tag === 'h4') return inner.trim() ? '### ' + inner.trim() + '\\n\\n' : '';
    if (tag === 'blockquote') {
      var bq = inner.trim();
      return bq ? bq.split('\\n').map(function(l){ return '> ' + l; }).join('\\n') + '\\n\\n' : '';
    }
    if (tag === 'p' || tag === 'div') {
      return inner.trim() ? inner.trim() + '\\n\\n' : '';
    }
    return inner;
  }
`;

const BUBBLE_CURSOR_FN = `
  ${MEDIA_SLOTS_JS}
  function __museStableMediaKey(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    if (s.length <= 160) return s;
    var h1 = 2166136261 >>> 0;
    var h2 = 5381 >>> 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = (((h2 << 5) + h2) ^ c) >>> 0;
    }
    return 'h:' + s.length + ':' + h1.toString(36) + ':' + h2.toString(36);
  }
  function __museAttIdentityKey(att) {
    if (!att) return '';
    if (att.fileIdentity) return __museStableMediaKey('file:' + att.fileIdentity);
    if (att.fileCard) return __museStableMediaKey('card:' + att.fileCard);
    var src = att.vSrc || att.src || att.iSrc || '';
    return src ? __museStableMediaKey('src:' + src) : '';
  }
  function __museCollectMediaIdentities(scopeEl, excludedSel, excludeTurn) {
    var sc = scopeEl || document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
    var ex = excludedSel || 'aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]';
    var keys = [];
    var seen = new Set();
    var addKey = function(k) {
      var clean = __museStableMediaKey(k);
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      if (keys.length < 200) keys.push(clean);
    };
    var recordEl = function(el, tid) {
      if (!el || !sc.contains(el) || el.closest(ex) || (excludeTurn && excludeTurn(el))) return;
      var v = el.querySelector('video') || (el.tagName === 'VIDEO' ? el : null);
      var img = el.querySelector('img') || (el.tagName === 'IMG' ? el : null);
      var isVid = (tid || '').toLowerCase().includes('video') || !!v;
      var primary = isVid && v && (v.currentSrc || v.src) ? v : (img || v);
      var src = primary ? (primary.currentSrc || primary.src || '') : '';
      if (!src && el.hasAttribute('data-hatch-video-wrapper')) src = el.getAttribute('data-hatch-video-poster') || '';
      if (src) addKey('src:' + src);
    };
    sc.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').forEach(function(a) {
      if (a.closest(ex) || (excludeTurn && excludeTurn(a))) return;
      var tid = a.getAttribute('data-testid');
      if (tid === 'hatch-chat-attachment-presentation-file') {
        if (typeof fileCards === 'function') {
          fileCards(a).forEach(function(card) {
            var id = typeof fileCardIdentity === 'function' ? fileCardIdentity(card) : null;
            var key = typeof fileCardKey === 'function' ? fileCardKey(card) : '';
            if (id) addKey('file:' + id);
            else if (key) addKey('card:' + key);
          });
        }
        return;
      }
      __museMediaSlots(a).forEach(function(slot){ recordEl(slot, tid); });
    });
    sc.querySelectorAll('div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video').forEach(function(m) {
      if (m.closest('[data-testid^="hatch-chat-attachment-presentation-"],[data-hatch-video-wrapper]') || m.closest(ex) || (excludeTurn && excludeTurn(m))) return;
      var s = m.currentSrc || m.src || '';
      if (s && !s.includes('avatar') && !s.includes('emoji')) addKey('src:' + s);
    });
    return keys;
  }
  function __museBubbleId(el) {
    if (!el) return '';
    var selfId = el.getAttribute('data-message-id') || el.getAttribute('data-msg-id') || '';
    if (selfId) return String(selfId).slice(0, 120);
    var wrap = el.closest('[data-message-id],[data-msg-id]');
    if (wrap) {
      var wrapId = wrap.getAttribute('data-message-id') || wrap.getAttribute('data-msg-id') || '';
      if (wrapId) return String(wrapId).slice(0, 120);
    }
    return '';
  }
  function __museBubbleText(el) {
    if (!el) return '';
    if (typeof ser === 'function') {
      var md = ser(el).replace(/\\n{3,}/g, '\\n\\n').trim();
      if (md) return md;
    }
    return (el.innerText || '').replace(/\\r\\n/g, '\\n').trim();
  }
  function __museBubbleFingerprint(el) {
    if (!el) return '';
    var raw = (el.innerText || '').replace(/\\s+/g, ' ').trim();
    var head = raw.slice(0, 120);
    var tail = raw.length > 120 ? raw.slice(-40) : '';
    var mediaCount = el.querySelectorAll('img,video,[data-hatch-video-wrapper],[data-testid^="hatch-chat-attachment-presentation-"]').length;
    return head + (tail ? '|' + tail : '') + '|len:' + raw.length + '|m:' + mediaCount;
  }
  function __museSnapshotItem(el) {
    var text = __museBubbleText(el);
    return {
      id: __museBubbleId(el),
      fp: __museBubbleFingerprint(el),
      text: text.slice(0, 16000),
      textLength: text.length,
      textKey: __museStableMediaKey(text),
      mediaKeys: __museCollectMediaIdentities(el)
    };
  }
  function __museItemChanged(el, prev, dom) {
    if (prev.fp && dom.fp !== prev.fp) return true;
    if (typeof prev.textKey === 'string' && prev.textKey !== __museStableMediaKey(__museBubbleText(el))) return true;
    if (Array.isArray(prev.mediaKeys)) {
      var keys = __museCollectMediaIdentities(el);
      if (keys.length !== prev.mediaKeys.length || keys.some(function(k, i){ return k !== prev.mediaKeys[i]; })) return true;
    }
    return false;
  }
  function __museBuildCursor(bs, scopeEl, excludedSel, match) {
    var tail = bs.slice(-5);
    var startIdx = bs.length - tail.length;
    var tailItems = tail.map(function(el, i) {
      return Object.assign(__museSnapshotItem(el), { index: startIdx + i });
    });
    // 只挂载了尾部时保留左侧已知锚点，避免重挂载后越过中间补入的消息。
    if (match && match.len > 0 && match.index + 1 === match.len && tailItems.length < 5) {
      var hidden = match.expectedItems.slice(0, match.expectedItems.length - match.len);
      tailItems = hidden.concat(tailItems).slice(-5);
    }
    return {
      bubbleCount: bs.length,
      tailItems: tailItems,
      tailIds: tailItems.map(function(it){ return it.id; }),
      tailFingerprints: tailItems.map(function(it){ return it.fp; }),
      mediaIdentities: __museCollectMediaIdentities(scopeEl, excludedSel)
    };
  }
  function __museNormalizeCursorItems(expectedCursor) {
    if (!expectedCursor || typeof expectedCursor !== 'object') return [];
    if (Array.isArray(expectedCursor.tailItems) && expectedCursor.tailItems.length) {
      return expectedCursor.tailItems.map(function(it) {
        return {
          id: typeof it?.id === 'string' ? it.id : '',
          fp: typeof it?.fp === 'string' ? it.fp : '',
          text: typeof it?.text === 'string' ? it.text : '',
          textLength: it?.textLength,
          textKey: it?.textKey,
          mediaKeys: it?.mediaKeys,
          index: Number.isFinite(Number(it?.index)) ? Number(it.index) : -1
        };
      });
    }
    var rawFps = Array.isArray(expectedCursor.tailFingerprints)
      ? expectedCursor.tailFingerprints.filter(function(s){ return typeof s === 'string'; })
      : [];
    var rawIds = Array.isArray(expectedCursor.tailIds) ? expectedCursor.tailIds : [];
    if (rawFps.length) {
      var alignIds = rawIds.length === rawFps.length;
      return rawFps.map(function(fp, i) {
        return { id: alignIds && typeof rawIds[i] === 'string' ? rawIds[i] : '', fp: fp, text: '', index: -1 };
      });
    }
    if (rawIds.length) {
      return rawIds.filter(Boolean).map(function(id){ return { id: String(id), fp: '', text: '', index: -1 }; });
    }
    return [];
  }
  function __museItemMatches(domItem, curItem, relaxedId) {
    if (!domItem || !curItem) return false;
    if (relaxedId) {
      if (curItem.id && domItem.id) return domItem.id === curItem.id;
      return Boolean(curItem.fp && domItem.fp === curItem.fp);
    }
    if (curItem.id) return domItem.id === curItem.id;
    if (!curItem.fp) return false;
    return !domItem.id && domItem.fp === curItem.fp;
  }
  function __museMatchCursorDetailed(bs, expectedCursor) {
    var expectedItems = __museNormalizeCursorItems(expectedCursor);
    if (!expectedItems.length || !bs.length) {
      return { index: -1, len: 0, expectedItems: expectedItems, domItems: [] };
    }
    var domItems = bs.map(function(el) {
      return { id: __museBubbleId(el), fp: __museBubbleFingerprint(el) };
    });
    var M = expectedItems.length;
    var N = domItems.length;
    var expectedEndIndex = Number.isFinite(Number(expectedCursor.bubbleCount))
      ? Number(expectedCursor.bubbleCount) - 1
      : -1;
    var maxLen = Math.min(M, N);
    for (var pass = 0; pass < 2; pass++) {
      var relaxedId = pass === 1;
      for (var len = maxLen; len >= 1; len--) {
        var suffix = expectedItems.slice(M - len);
        var candidates = [];
        for (var end = len - 1; end < N; end++) {
          var ok = true;
          for (var k = 0; k < len; k++) {
            if (!__museItemMatches(domItems[end - len + 1 + k], suffix[k], relaxedId)) {
              ok = false;
              break;
            }
          }
          if (ok) candidates.push(end);
        }
        if (!candidates.length) continue;
        var chosen = candidates[0];
        if (candidates.length > 1 && len === M && expectedEndIndex >= 0 && candidates.indexOf(expectedEndIndex) >= 0) {
          chosen = expectedEndIndex;
        }
        return { index: chosen, len: len, expectedItems: expectedItems, domItems: domItems };
      }
    }
    return { index: -1, len: 0, expectedItems: expectedItems, domItems: domItems };
  }
  function __museMatchCursorSuffix(bs, expectedCursor) {
    return __museMatchCursorDetailed(bs, expectedCursor).index;
  }
`;

export const READ_BUBBLE_CURSOR_JS = `(function(){
  ${FILE_CARDS_JS}
  ${SERIALIZE_BUBBLE_JS}
  ${BUBBLE_CURSOR_FN}
  var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  var excludedSel = 'aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]';
  var bs = [].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
    .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || '') && !b.closest('aside,nav,[role="navigation"],header,footer,form'); });
  return JSON.stringify(__museBuildCursor(bs, scope, excludedSel));
})()`;

export const COLLECT_UNSYNCED_JS = `(function(expectedBubbleCount, expectedTotalMediaCount, expectedCursor, extraStopSelectors, extraDangerKeywords, excludeGaps){
  ${FILE_CARDS_JS}
  ${SERIALIZE_BUBBLE_JS}
  ${STOP_BUTTON_FN}
  ${APPROVAL_SCAN_FN}
  ${BUBBLE_CURSOR_FN}
  var base = Math.max(0, Number(expectedBubbleCount) || 0);
  var generating = Boolean(__findStopButton(Array.isArray(extraStopSelectors) ? extraStopSelectors : []));
  var pendingApproval = __scanPendingApproval(Array.isArray(extraDangerKeywords) ? extraDangerKeywords : []);
  if (generating || (pendingApproval && pendingApproval.detected)) {
    return JSON.stringify({
      totalBubbles: base,
      newBubbleCount: 0,
      text: '',
      totalAttCount: 0,
      scanAllFallback: false,
      attachments: [],
      generating: generating,
      pendingApproval: pendingApproval && pendingApproval.detected ? pendingApproval : null,
      cursor: null,
      cursorMatched: true
    });
  }
  var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  var excludedSel = 'aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]';
  var bs = [].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
    .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || '') && !b.closest('aside,nav,[role="navigation"],header,footer,form'); });
  var totalBubbles = bs.length;
  var newBubbles = [];
  var insertedBubbleEls = new Set();
  var mutatedDeltas = [];
  var mutatedBubbleEls = new Set();
  var anchor = null;
  var matchedByCursor = false;
  var hasExpectedCursorItems = false;
  var hasExcludeGaps = Array.isArray(excludeGaps) && excludeGaps.length > 0;
  function __musePushDelta(el, previous) {
    mutatedBubbleEls.add(el);
    var text = __museBubbleText(el);
    var prefix = previous.text || '';
    var length = prefix.length;
    var matches = text.startsWith(prefix);
    if (typeof previous.textKey === 'string' && Number.isSafeInteger(previous.textLength)) {
      length = previous.textLength;
      matches = length <= text.length && __museStableMediaKey(text.slice(0, length)) === previous.textKey;
    }
    var delta = matches ? text.slice(length).trim() : text;
    if (delta) mutatedDeltas.push({ el: el, text: delta });
  }
  if (expectedCursor && typeof expectedCursor === 'object') {
    var detail = __museMatchCursorDetailed(bs, expectedCursor);
    hasExpectedCursorItems = detail.expectedItems.length > 0;
    if (detail.index >= 0) {
      var trailingBubbles = bs.slice(detail.index + 1);
      anchor = bs[detail.index];
      matchedByCursor = true;
      var suffixStart = detail.expectedItems.length - detail.len;
      var domStart = detail.index - detail.len + 1;
      for (var mk = 0; mk < detail.len; mk++) {
        var expItem = detail.expectedItems[suffixStart + mk];
        var domItem = detail.domItems[domStart + mk];
        if (__museItemChanged(bs[domStart + mk], expItem, domItem)) {
          __musePushDelta(bs[domStart + mk], expItem);
        }
      }
      // P2-03: Check earlier expected anchors before domStart for middle-inserted bubbles (e.g. [A, C] -> [A, B, C, D]).
      var insertedBubbles = [];
      var searchEnd = domStart;
      var earliestMatched = suffixStart;
      if (suffixStart > 0 && domStart > 0) {
        for (var ek = suffixStart - 1; ek >= 0 && searchEnd > 0; ek--) {
          var earlierExp = detail.expectedItems[ek];
          var foundPos = -1;
          for (var ep = 0; ep < 2 && foundPos < 0; ep++) {
            var erelaxed = ep === 1;
            for (var p = searchEnd - 1; p >= 0; p--) {
              if (__museItemMatches(detail.domItems[p], earlierExp, erelaxed)) {
                foundPos = p;
                break;
              }
            }
          }
          if (foundPos >= 0) {
            if (__museItemChanged(bs[foundPos], earlierExp, detail.domItems[foundPos])) {
              __musePushDelta(bs[foundPos], earlierExp);
            }
            for (var ib = foundPos + 1; ib < searchEnd; ib++) {
              insertedBubbles.push(bs[ib]);
              insertedBubbleEls.add(bs[ib]);
            }
            earliestMatched = ek;
            searchEnd = foundPos;
          }
        }
        if (insertedBubbles.length > 1) {
          insertedBubbles.sort(function(a, b){ return (a.compareDocumentPosition(b) & 4) ? -1 : 1; });
        }
      }
      // 有未归属的左侧内容时，先让滚动重试找回旧锚点。
      if (earliestMatched > 0 && searchEnd > 0) matchedByCursor = false;
      newBubbles = insertedBubbles.concat(trailingBubbles);
    }
  }
  if ((hasExpectedCursorItems || ((base > 0 || hasExcludeGaps) && totalBubbles === 0)) && !matchedByCursor) {
    return JSON.stringify({
      totalBubbles: totalBubbles,
      newBubbleCount: 0,
      rawNewBubbleCount: 0,
      text: '',
      totalAttCount: 0,
      scanAllFallback: false,
      generating: false,
      pendingApproval: null,
      cursor: null,
      cursorMatched: false,
      attachments: []
    });
  }
  if (!matchedByCursor) {
    newBubbles = totalBubbles > base ? bs.slice(base) : [];
    anchor = base > 0 && totalBubbles >= base ? bs[base - 1] : null;
  }
  var rawNewBubbleCount = newBubbles.length;
  var deliveredBubbles = newBubbles;
  var remainingGaps = hasExcludeGaps && !newBubbles.length ? excludeGaps : [];
  if (hasExcludeGaps && newBubbles.length) {
    var newDomItems = newBubbles.map(function(el) {
      return { id: __museBubbleId(el), fp: __museBubbleFingerprint(el) };
    });
    var excludedIndices = new Set();
    var searchFrom = 0;
    for (var gi = 0; gi < excludeGaps.length; gi++) {
      var gap = excludeGaps[gi];
      var items = Array.isArray(gap?.deliveredItems) ? gap.deliveredItems : [];
      if (!items.length) continue;
      var fullMatched = false;
      for (var pass = 0; pass < 2 && !fullMatched; pass++) {
        var relaxed = pass === 1;
        for (var pos = searchFrom; pos + items.length <= newDomItems.length; pos++) {
          var gapOk = true;
          for (var gk = 0; gk < items.length; gk++) {
            var d = newDomItems[pos + gk];
            var g = items[gk];
            if (excludedIndices.has(pos + gk) || !__museItemMatches(d, g, relaxed)) {
              gapOk = false;
              break;
            }
          }
          if (gapOk) {
            for (var gm = 0; gm < items.length; gm++) {
              var dg = newDomItems[pos + gm];
              var gg = items[gm];
              excludedIndices.add(pos + gm);
              if (__museItemChanged(newBubbles[pos + gm], gg, dg)) {
                __musePushDelta(newBubbles[pos + gm], gg);
              }
            }
            searchFrom = pos + items.length;
            fullMatched = true;
            break;
          }
        }
      }
      if (fullMatched) continue;
      var matchedGapIndices = new Set();
      var matchedDomPositions = [];
      for (var gk2 = 0; gk2 < items.length; gk2++) {
        var gItem = items[gk2];
        if (!gItem || !gItem.id) continue;
        for (var di = 0; di < newDomItems.length; di++) {
          if (excludedIndices.has(di)) continue;
          var dItem = newDomItems[di];
          if (dItem.id === gItem.id) {
            excludedIndices.add(di);
            matchedGapIndices.add(gk2);
            matchedDomPositions.push(di);
            if (__museItemChanged(newBubbles[di], gItem, dItem)) {
              __musePushDelta(newBubbles[di], gItem);
            }
            break;
          }
        }
      }
      var unmatchedGapItems = [];
      for (var gk3 = 0; gk3 < items.length; gk3++) {
        if (!matchedGapIndices.has(gk3) && items[gk3]?.fp && !items[gk3]?.id) {
          unmatchedGapItems.push(items[gk3]);
        }
      }
      if (unmatchedGapItems.length) {
        var sliceMatched = false;
        for (var slen = unmatchedGapItems.length; slen >= 1 && !sliceMatched; slen--) {
          for (var sStart = unmatchedGapItems.length - slen; sStart >= 0 && !sliceMatched; sStart--) {
            var sub = unmatchedGapItems.slice(sStart, sStart + slen);
            for (var dPos = newDomItems.length - slen; dPos >= searchFrom; dPos--) {
              var subOk = true;
              for (var sk = 0; sk < slen; sk++) {
                var dd = newDomItems[dPos + sk];
                var gg2 = sub[sk];
                var mOk = (!gg2.id && !dd.id && dd.fp === gg2.fp) || (gg2.fp && dd.fp === gg2.fp && (!gg2.id || !dd.id));
                if (excludedIndices.has(dPos + sk) || !mOk) {
                  subOk = false;
                  break;
                }
              }
              if (subOk) {
                for (var sm = 0; sm < slen; sm++) {
                  excludedIndices.add(dPos + sm);
                  matchedGapIndices.add(items.indexOf(sub[sm]));
                }
                matchedDomPositions.push(dPos + slen - 1);
                sliceMatched = true;
                break;
              }
            }
          }
        }
      }
      var remaining = items.filter(function(_, i){ return !matchedGapIndices.has(i); });
      if (remaining.length) remainingGaps.push({ deliveredItems: remaining });
      if (matchedDomPositions.length) {
        searchFrom = Math.max(searchFrom, Math.max.apply(null, matchedDomPositions) + 1);
      }
    }
    if (excludedIndices.size) {
      deliveredBubbles = newBubbles.filter(function(_, i){ return !excludedIndices.has(i); });
    }
  }
  function afterAnchor(el) {
    if (!anchor) return matchedByCursor ? true : base === 0;
    return Boolean(anchor.compareDocumentPosition(el) & 4);
  }
  function insideBubbleSet(el, set) {
    if (!set.size) return false;
    var cur = el;
    while (cur && cur !== scope) {
      if (set.has(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function insideMutatedBubble(el) {
    return insideBubbleSet(el, mutatedBubbleEls);
  }
  function insideInsertedBubble(el) {
    return insideBubbleSet(el, insertedBubbleEls);
  }
  var fileSelector = '[data-testid="hatch-chat-attachment-presentation-file"]';
  var files = Array.from(scope.querySelectorAll(fileSelector)).filter(function(el){
    return !fileCards(el).length && !el.closest(excludedSel) && (deliveredBubbles.length ? (afterAnchor(el) || insideInsertedBubble(el)) : insideMutatedBubble(el));
  });
  var orderedEntries = [];
  mutatedDeltas.forEach(function(m){
    if (m.text) orderedEntries.push({ el: m.el, text: m.text });
  });
  deliveredBubbles.concat(files).forEach(function(b){
    if (b.matches(fileSelector)) {
      var name = (b.innerText || '').trim().replace(/\\s+/g, ' ').slice(0,180);
      orderedEntries.push({ el: b, text: '【Muse 文件' + (name ? '：' + name : '') + '，未找到下载入口】' });
      return;
    }
    var md = ser(b).replace(/\\n{3,}/g, '\\n\\n').trim();
    var txt = md || (b.innerText || '').trim();
    if (txt) orderedEntries.push({ el: b, text: txt });
  });
  if (orderedEntries.length > 1) {
    orderedEntries.sort(function(a, b){
      if (a.el === b.el) return 0;
      return (a.el.compareDocumentPosition(b.el) & 4) ? -1 : 1;
    });
  }
  var text = orderedEntries.map(function(e){ return e.text; }).filter(Boolean).join('\\n\\n');

  var allAtts = [];
  var seen = new Set();
  var fileMap = new Map();
  var wrappers = Array.from(document.querySelectorAll('[data-hatch-video-wrapper]'));
  function pushMedia(el, tid, previewIndex) {
    if (!el || seen.has(el)) return;
    seen.add(el);
    if (!scope.contains(el) || el.closest(excludedSel)) return;
    var v = el.querySelector('video') || (el.tagName === 'VIDEO' ? el : null);
    var img = el.querySelector('img') || (el.tagName === 'IMG' ? el : null);
    var isVid = (tid || '').toLowerCase().includes('video') || !!v;
    var primary = isVid && v && (v.currentSrc || v.src) ? v : (img || v);
    var src = primary ? (primary.currentSrc || primary.src || '') : '';
    var previewVideo = previewIndex !== undefined && !(v && (v.currentSrc || v.src));
    if (previewVideo && !src) src = el.getAttribute('data-hatch-video-poster') || '';
    if (previewVideo || (src && !seen.has(src))) {
      if (src) seen.add(src);
      allAtts.push({
        tid: tid || el.getAttribute('data-testid') || (isVid ? 'video' : 'image'),
        previewVideo: previewVideo,
        previewIndex: previewIndex,
        hasVideo: !!v,
        hasImg: !!img,
        src: src,
        vSrc: v ? (v.currentSrc || v.src || '') : '',
        iSrc: img ? (img.currentSrc || img.src || '') : '',
        w: primary ? (primary.videoWidth || primary.naturalWidth || 0) : 0,
        h: primary ? (primary.videoHeight || primary.naturalHeight || 0) : 0,
        dur: v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null,
        afterAnchor: afterAnchor(el),
        inMutated: insideMutatedBubble(el),
        inInserted: insideInsertedBubble(el)
      });
    }
  }
  scope.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').forEach(function(a){
    var tid = a.getAttribute('data-testid');
    if (a.closest(excludedSel)) return;
    if (tid === 'hatch-chat-attachment-presentation-file') {
      fileCards(a).forEach(function(card){
        var key = fileCardKey(card);
        if (!key) return;
        var identity = fileCardIdentity(card);
        var prior = fileMap.get(key);
        if (prior) {
          if (!identity || prior.fileIdentity !== identity) prior.fileAmbiguous = true;
          return;
        }
        if (seen.has(key)) return;
        seen.add(key);
        var desc = { tid: tid, fileCard: key, fileIdentity: identity, afterAnchor: afterAnchor(a), inMutated: insideMutatedBubble(a), inInserted: insideInsertedBubble(a) };
        fileMap.set(key, desc);
        allAtts.push(desc);
      });
      return;
    }
    __museMediaSlots(a).forEach(function(slot) {
      pushMedia(slot, tid, slot.hasAttribute('data-hatch-video-wrapper') ? wrappers.indexOf(slot) : undefined);
    });
  });
  scope.querySelectorAll('div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video').forEach(function(m){
    if (m.closest('[data-testid^="hatch-chat-attachment-presentation-"],[data-hatch-video-wrapper]') || m.closest(excludedSel)) return;
    var s = m.currentSrc || m.src || '';
    if (s && !s.includes('avatar') && !s.includes('emoji')) pushMedia(m, 'agent-media');
  });

  var knownMediaIdSet = expectedCursor && Array.isArray(expectedCursor.mediaIdentities)
    ? new Set(expectedCursor.mediaIdentities)
    : null;
  var unseenByIdentity = knownMediaIdSet
    ? allAtts.filter(function(a){
        var k = __museAttIdentityKey(a);
        return Boolean(k && !knownMediaIdSet.has(k));
      })
    : [];
  var mutatedAtts = allAtts.filter(function(a){ return a.inMutated || a.inInserted; });
  var newAtts = [];
  var scanAllFallback = false;
  if (expectedCursor?.retryMedia) {
    newAtts = allAtts;
    scanAllFallback = rawNewBubbleCount === 0;
  } else if (rawNewBubbleCount > 0) {
    newAtts = allAtts.filter(function(a){ return a.afterAnchor || a.inMutated || a.inInserted; });
    if (unseenByIdentity.length) {
      var attSet = new Set(newAtts);
      unseenByIdentity.forEach(function(a){ if (!attSet.has(a)) { attSet.add(a); newAtts.push(a); } });
    }
  } else if (unseenByIdentity.length) {
    newAtts = unseenByIdentity;
    scanAllFallback = true;
  } else if (mutatedAtts.length) {
    newAtts = mutatedAtts;
    scanAllFallback = true;
  } else if (allAtts.length > Math.max(0, Number(expectedTotalMediaCount) || 0)) {
    newAtts = allAtts;
    scanAllFallback = true;
  }
  return JSON.stringify({
    totalBubbles: totalBubbles,
    newBubbleCount: deliveredBubbles.length + mutatedDeltas.length,
    rawNewBubbleCount: rawNewBubbleCount,
    text: text,
    totalAttCount: allAtts.length,
    scanAllFallback: scanAllFallback,
    hasUnseenMedia: unseenByIdentity.length > 0,
    generating: false,
    pendingApproval: null,
    cursorMatched: true,
    remainingGaps: remainingGaps,
    cursor: __museBuildCursor(bs, scope, excludedSel, detail),
    attachments: newAtts.map(function(a){
      var copy = Object.assign({}, a);
      delete copy.afterAnchor;
      delete copy.inMutated;
      delete copy.inInserted;
      return copy;
    })
  });
})`;

export const POLL_STATE_JS = `(function(baseAgentCount, baseUserCount, extraStopSelectors, extraDangerKeywords, preTurnCursor, preTurnBubbleCount){
  ${TURN_SCOPE_JS}
  ${FILE_CARDS_JS}
  ${STOP_BUTTON_FN}
  ${APPROVAL_SCAN_FN}
  ${SERIALIZE_BUBBLE_JS}
  ${BUBBLE_CURSOR_FN}
  var excludedSel = 'aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]';
  var bs = [].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
    .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || '') && !b.closest('aside,nav,[role="navigation"],header,footer,form'); });
  var turnAgentBs = turnAnchor ? bs.filter(afterUser) : bs.slice(baseAgentCount);
  turnAgentBs = turnAgentBs.filter(function(b){ return !b.hasAttribute('data-luma-baseline'); });
  var turnAgentSet = new Set(turnAgentBs);
  var preTurnBs = bs.filter(function(b){ return !turnAgentSet.has(b); });
  var hasPreTurnUnsynced = false;
  if (preTurnCursor && typeof preTurnCursor === 'object') {
    var preDetail = __museMatchCursorDetailed(preTurnBs, preTurnCursor);
    if (preDetail.expectedItems.length) {
      if (preDetail.index < 0 || preDetail.index < preTurnBs.length - 1) {
        hasPreTurnUnsynced = true;
      } else {
        var preExpectedMin = Math.min(preDetail.expectedItems.length, preTurnBs.length);
        if (preDetail.len < preExpectedMin) {
          hasPreTurnUnsynced = true;
        }
        var preSuffixStart = preDetail.expectedItems.length - preDetail.len;
        var preDomStart = preDetail.index - preDetail.len + 1;
        for (var pk = 0; pk < preDetail.len && !hasPreTurnUnsynced; pk++) {
          var pExp = preDetail.expectedItems[preSuffixStart + pk];
          var pDom = preDetail.domItems[preDomStart + pk];
          if (!pExp || !pDom) continue;
          if (pExp.id && pDom.id !== pExp.id) { hasPreTurnUnsynced = true; break; }
          if (__museItemChanged(preTurnBs[preDomStart + pk], pExp, pDom)) { hasPreTurnUnsynced = true; break; }
        }
      }
    } else if (Number.isFinite(Number(preTurnBubbleCount)) && preTurnBs.length > Math.max(0, Number(preTurnBubbleCount))) {
      hasPreTurnUnsynced = true;
    }
  } else if (preTurnBubbleCount !== null && preTurnBubbleCount !== undefined && Number.isFinite(Number(preTurnBubbleCount))) {
    if (preTurnBs.length > Math.max(0, Number(preTurnBubbleCount))) {
      hasPreTurnUnsynced = true;
    }
  }
  if (!hasPreTurnUnsynced && Array.isArray(preTurnCursor?.mediaIdentities)) {
    var knownPreMedia = new Set(preTurnCursor.mediaIdentities);
    var before = __museCollectMediaIdentities(scope, excludedSel, function(el) {
      return turnAgentSet.has(el.closest('div[class*="hatch-agent-bubble-bg"]')) || (turnAnchor && afterUser(el));
    });
    hasPreTurnUnsynced = before.some(function(k){ return !knownPreMedia.has(k); });
  }
  var turnItems = turnAgentBs.map(__museSnapshotItem);
  var newBubbles = turnAgentBs.slice();
  var fileSelector = '[data-testid="hatch-chat-attachment-presentation-file"]';
  var files = Array.from(scope.querySelectorAll(fileSelector)).filter(function(el){
    return !fileCards(el).length && afterUser(el) && !el.closest('[data-luma-baseline],aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]');
  });
  if (files.length) {
    newBubbles = newBubbles.concat(files).sort(function(a,b){ return (a.compareDocumentPosition(b) & 4) ? -1 : 1; });
  }
  var text = newBubbles.map(function(b){
    if (b.matches(fileSelector)) {
      var name = (b.innerText || '').trim().replace(/\\s+/g, ' ').slice(0,180);
      return '【Muse 文件' + (name ? '：' + name : '') + '，未找到下载入口】';
    }
    var md = ser(b).replace(/\\n{3,}/g, '\\n\\n').trim();
    return md || (b.innerText || '').trim();
  }).filter(Boolean).join('\\n\\n');
  var hasStop = !!__findStopButton(extraStopSelectors);
  // History can fill the raw tail. Gate on the already-rendered text, then limit filtered output.
  var rendered = document.body?.innerText || '';
  return JSON.stringify({
    totalBubbles: bs.length,
    turnBubbles: newBubbles.length,
    turnItems: turnItems,
    hasPreTurnUnsynced: hasPreTurnUnsynced,
    cursor: __museBuildCursor(bs, scope, excludedSel, preDetail),
    text: text,
    hasStop: hasStop,
    tail: rendered.slice(-1200),
    quotaContext: ${QUOTA_CONTEXT_JS}(rendered, 1200),
    path: location.pathname || '',
    href: location.href || '',
    authInvalid: window.__lumaAuthInvalid || null,
    lastDomMutAgeMs: typeof window.__lumaLastDomMutAt === 'number' ? Math.max(0, Date.now() - window.__lumaLastDomMutAt) : null,
    pendingApproval: __scanPendingApproval(extraDangerKeywords)
  });
})`;

function mediaStatusPending(text) {
  if (!text) return false;
  if (/(?:未|没(?:有)?|无法|不能|未能)[^，,。！？!?；;\n]{0,16}(?:生成|制作|提供|完成)|(?:生成|制作|渲染|处理)[^，,。！？!?；;\n]{0,12}(?:失败|未成功)/i.test(text)) {
    return false;
  }
  const first = text.trim();
  // A brief "here it is again" can precede the re-sent card. Apply the
  // existing bounded media grace, not a generic delay to all text replies.
  if (/(?:^|[，,。！!✅\s])(?:我(?:再|重新)?|再|重新)(?:发|发送)(?:你|您)?(?:一|这)次/i.test(first) ||
      /^(?:here it is(?: again)?[.!,:]?\s*)?(?:i (?:re[- ]?sent|sent it again|will (?:re[- ]?send|send it again)))[.!\s]*$/i.test(first) ||
      /(?:^|[，,。！!\s])(?:我(?:刚刚?|已经)?)?(?:(?:重新|再次)(?:导出|上传|发送|附上)|又(?:导出|上传|发送|附上))[^。！？!?\n]{0,90}(?:MP4|WEBM|MOV|视频|影片|短片|图片|附件|文件|封面|成片)/i.test(first)) return true;
  return /\.(?:webp|png|jpe?g|mp4|webm)|imagine_media|deliverable|generated\s+.*image|verified\s+generated|artifact|(?:^|[，,。！!\s])(?:已(?:经)?(?:成功)?生成完?(?:了|毕|成)?|生成(?:好了|完了|完毕|完成)|已完成|做好了)(?:[，。！!✅\s]|$)|(?:视频|影片|短片|成片|图片|图像|封面)[^。！？!?\n]{0,40}(?:已(?:经)?(?:成功)?生成完?(?:了|毕|成)?|生成(?:成功|好了|完了|完毕|完成)|已(?:经)?完成|做好了)|这是(?:[^。！？!?\n]{0,20})?(?:封面|成片|视频文件|动画)(?:文件)?[。！!\s]*$|\b(?:video|clip|image|picture|animation)\b[^.\n]{0,60}\b(?:generated|created|rendered|completed|ready)\b/i.test(text);
}

const PENDING_MEDIA_REFUSAL_RE = /(?:未|没(?:有)?|无法|不能|未能)[^，,。！？!?；;\n]{0,16}(?:生成|制作|提供|完成)|(?:生成|制作|渲染|处理)[^，,。！？!?；;\n]{0,12}(?:失败|未成功)/i;
const PENDING_MEDIA_BENIGN_NEG_ERR_RE = /(?:没有|未|无|暂未|暂无|并无|零)(?:出现|发生|收到|任何)?(?:报错|错误|出错|异常|失败)/gi;
const PENDING_MEDIA_CONDITIONAL_RE = /(?:如果|若|倘若|要是)[^。！？!?\n]{0,36}(?:地区限制|地区不可用|受限|不可用|失败|报错|拦下)/gi;
const PENDING_MEDIA_STOP_RE = /(?:不可用|不支持|暂不|暂未|出错|错误|报错|抱歉|对不起|受限|地区限制|额度不足|积分不足|已达到上限|请先|请提供|请问|请告诉|请确认|是否需要|要不要|可以帮您|可以帮你|您可以|你可以|可以给你|可以为您|可以为你|随时可以|如需|\b(?:cannot|can't|unable|unavailable|not\s+(?:yet\s+)?(?:available|supported)|failed|error|sorry|apologize|region|quota|credits?|would\s+you\s+like|please\s+(?:provide|clarify|confirm))\b)/i;
const IN_PROGRESS_ZH_ACTION_RE = /(?:正在|还在|仍在|马上|立刻|现在|接下来|这就|下面|直接|先|开始|已开始|已启动|已提交|提交|我来|为您|为你|帮你|帮您|给你|给您)(?:先|去|来|直接|为您|为你|帮你|帮您|给你|给您){0,2}(?:生成|制作|创作|渲染|绘制|处理|导出|调用|准备|检查|确认|启动|查看|运行|开做)|(?:在生成|在运行|跑了大约|先确认一下|先检查一下|先查看一下|马上开做|请稍[等候片刻])/;
const IN_PROGRESS_ZH_SUBJECT_RE = /(?:视频|影片|短片|短视频|成片|动画|图片|图像|插画|海报|配图|画面|封面|工具)/;
const IN_PROGRESS_INPUT_REF_RE = /(?:根据|按|按照|基于|依据|用|参考|把)[^，,。；;]{0,40}(?:分镜图?|脚本|文案|提示词|大纲|方案|设定图|参考表)/gi;
const IN_PROGRESS_TEXT_DELIVERABLE_RE = /(?:脚本|文案|(?<!图)分镜(?!图)|提示词|大纲|方案|教程|攻略|指南|代码|\b(?:prompt|script|storyboard|outline|code)\b)/i;
const IN_PROGRESS_SHORT_RE = /^(?:好的[，,。]?\s*)?(?:(?:正在|还在|在)(?:为您|为你|帮你|帮您)?(?:生成|制作|渲染|绘制|处理|运行)(?:中)?(?:[，,]\s*(?:还没结束|(?:请)?稍[等候片刻]+))?|generating(?:\s+now)?(?:\s*,\s*please\s+wait)?)[。！!.\s]*$/i;
const IN_PROGRESS_EN_ACTION_RE = /(?:^|[.!?]\s+)(?:generating|creating|rendering|checking|verifying)\b|\b(?:i(?:'m| am)\s+(?:currently\s+)?(?:generating|creating|rendering|making|producing|preparing|checking|verifying|calling|invoking|using)|currently\s+(?:generating|creating|rendering|making|producing|preparing|checking|verifying|calling|invoking|using)|i(?:'ll| will)\s+(?:generate|create|render|make|produce|prepare|check|verify|call|invoke|use)|let\s+me\s+(?:check|verify|confirm|generate|create|render|make)|starting\s+to\s+(?:generate|create|render|make)|working\s+on\s+(?:generating|creating|rendering|your))\b/i;
const IN_PROGRESS_EN_SUBJECT_RE = /\b(?:videos?|clips?|animations?|images?|pictures?|illustrations?|posters?|media|tools?)\b/i;

function stripBenignPendingClauses(segment) {
  return String(segment || '')
    .replace(PENDING_MEDIA_BENIGN_NEG_ERR_RE, '')
    .replace(PENDING_MEDIA_CONDITIONAL_RE, '');
}

function hasOutputTextDeliverable(segment) {
  return IN_PROGRESS_TEXT_DELIVERABLE_RE.test(String(segment || '').replace(IN_PROGRESS_INPUT_REF_RE, ''));
}

function mediaGenerationInProgress(segment) {
  if (!segment || segment.length > 180) return false;
  if (segment.includes('```') || /(?:^|\n)\s*(?:[-*•]|\d+\.|>|#)/.test(segment)) return false;
  if (/[?？]\s*$/.test(segment)) return false;
  if (hasOutputTextDeliverable(segment)) return false;
  if (segment.length <= 40 && IN_PROGRESS_SHORT_RE.test(segment)) return true;
  if (IN_PROGRESS_ZH_ACTION_RE.test(segment) && IN_PROGRESS_ZH_SUBJECT_RE.test(segment)) return true;
  if (IN_PROGRESS_ZH_ACTION_RE.test(segment) && /(?:在生成|还在生成|仍在生成|提交生成|已提交|马上开做|还没结束)/.test(segment)) return true;
  if (IN_PROGRESS_EN_ACTION_RE.test(segment) && IN_PROGRESS_EN_SUBJECT_RE.test(segment)) return true;
  return false;
}

export function classifyPendingMediaReply(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  const segments = trimmed.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
  const last = segments.at(-1) || '';
  if (!last) return null;
  const lastCheck = stripBenignPendingClauses(last);
  if (PENDING_MEDIA_REFUSAL_RE.test(lastCheck) || PENDING_MEDIA_STOP_RE.test(lastCheck)) {
    return null;
  }
  if (mediaStatusPending(trimmed)) return 'artifact_pending';
  if (mediaGenerationInProgress(last)) return 'in_progress';
  if (segments.length > 1 &&
      !last.includes('```') &&
      !/(?:^|\n)\s*(?:[-*•]|\d+\.|>|#)/.test(last) &&
      !/[?？]\s*$/.test(last) &&
      !hasOutputTextDeliverable(last) &&
      segments.slice(0, -1).some(seg => {
        const segCheck = stripBenignPendingClauses(seg);
        return !PENDING_MEDIA_REFUSAL_RE.test(segCheck) &&
          !PENDING_MEDIA_STOP_RE.test(segCheck) &&
          mediaGenerationInProgress(seg);
      })) {
    return 'in_progress';
  }
  return null;
}

export async function waitForMuseReply(page, {
  threadUrl, baselineSrcs, baseUserCount, baseAgentCount, timeoutMs, signal, onProgress,
  autoApproveSafeTools = false, transientStatusWords = MUSE_TRANSIENT_STATUS_WORDS,
  extraStopSelectors = [], extraDangerKeywords = [],
  preTurnCursor = null, preTurnBubbleCount = null,
  mediaGraceMs = 20_000, inProgressMediaGraceMs = 120_000
}) {
  const deadline = Date.now() + timeoutMs;
  const startAt = Date.now();
  let capturedThreadUrl = threadUrl || '';
  let lastText = '';
  let stableCount = 0;
  let lastSnapshotKey = '';
  let mediaGraceKind = null;
  let mediaGraceDeadline = 0;
  let lastGraceKind = null;
  let exitReason = 'stable';
  let resent = false;
  let finalAtts = null;
  let finalCursor = null;
  let finalTurnItems = [];
  let finalHasPreTurnUnsynced = false;
  let totalBubbles = baseAgentCount;
  let lastPendingApproval = null;
  const parseTargetUrl = raw => {
    if (!raw) return null;
    try {
      const u = new URL(raw);
      return { origin: u.origin, pathname: u.pathname.toLowerCase() };
    } catch {
      return null;
    }
  };
  let expectedTarget = parseTargetUrl(threadUrl);
  const assertMatchingThread = href => {
    if (!expectedTarget) return;
    let actual = null;
    try {
      actual = new URL(String(href || ''));
    } catch {
      actual = null;
    }
    if (!actual || actual.origin !== expectedTarget.origin || actual.pathname.toLowerCase() !== expectedTarget.pathname) {
      const err = new MuseGenerationError('Muse 会话页面与当前绑定对话不一致，已中止操作。');
      err.code = 'thread_mismatch';
      throw err;
    }
  };
  const approvalError = (msg, info) => {
    const err = new MuseGenerationError(msg);
    err.code = 'pending_approval';
    err.pendingApproval = info || null;
    return err;
  };
  let approvalFirstSeenAt = 0;
  let lastAutoApproveAt = 0;
  let autoApproveCount = 0;
  const approvedCalls = new Set();
  let approvedTool = null;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await page.js(`${STOP_BUTTON_JS}?.click()`).catch(() => {});
      await delay(500);
      throw new MuseCancelledError();
    }

    await delay(250);
    await page.js(SCROLL_BOTTOM_JS).catch(() => {});
    const state = await page.js(`${POLL_STATE_JS}(${baseAgentCount}, ${baseUserCount}, ${JSON.stringify(extraStopSelectors)}, ${JSON.stringify(extraDangerKeywords)}, ${JSON.stringify(preTurnCursor)}, ${JSON.stringify(preTurnBubbleCount)})`).catch(() => null);
    const attachments = await page.js(`${ATTACHMENTS_JS}(${baseUserCount})`).catch(() => null);
    if (!state || !attachments) {
      stableCount = 0;
      continue;
    }
    const st = JSON.parse(state);
    const atts = JSON.parse(attachments);
    if (st.authInvalid) {
      throw new MuseAuthError('会话已被 muse.ai 拒绝或需要重新验证，请重新导入 Cookie。');
    }
    totalBubbles = Number.isFinite(Number(st.totalBubbles)) ? Number(st.totalBubbles) : baseAgentCount;
    const turnBubbles = Number.isFinite(Number(st.turnBubbles)) ? Number(st.turnBubbles) : Math.max(0, totalBubbles - baseAgentCount);

    if (!capturedThreadUrl && /^\/thread\/(?!new(?:\/|$))[^/?#]+/.test(st.path || '')) {
      capturedThreadUrl = st.href.split('#')[0];
      if (!expectedTarget) expectedTarget = parseTargetUrl(capturedThreadUrl);
      onProgress?.({ threadUrl: capturedThreadUrl });
    }
    assertMatchingThread(st.href);

    const tail = st.tail || '';
    if (QUOTA_EXHAUSTED_RE.test(st.quotaContext ?? tail)) {
      throw new MuseQuotaExhaustedError();
    }
    if (st.pendingApproval?.detected) {
      lastPendingApproval = st.pendingApproval;
      stableCount = 0;
      lastSnapshotKey = '';
      if (st.pendingApproval.dangerous) {
        throw approvalError(`Muse 请求执行高危操作授权（${st.pendingApproval.label || '敏感权限'}），已安全拦截。`, st.pendingApproval);
      }
      if (autoApproveSafeTools) {
        // A slow acknowledgement must not turn "Allow once" into repeated clicks.
        // Without a call ID, require the prompt to disappear before approving the same tool again.
        const { toolId, callId } = st.pendingApproval;
        if (callId ? approvedCalls.has(callId) : approvedTool === toolId) continue;
        if (st.pendingApproval.safeLowRisk === false) {
          throw approvalError(`Muse 请求未识别的工具授权（${st.pendingApproval.label || '未知操作'}），已停止等待。`, st.pendingApproval);
        }
        if (autoApproveCount < 4 && Date.now() - lastAutoApproveAt >= 4000) {
          lastAutoApproveAt = Date.now();
          const expected = JSON.stringify({ toolId, callId });
          const res = await page.js(`${APPROVE_SAFE_TOOL_JS}(${JSON.stringify(extraDangerKeywords)}, ${expected})`).catch(() => {
            throw approvalError('无法确认工具授权结果，已停止自动批准。', st.pendingApproval);
          });
          if (res === 'approved') {
            autoApproveCount++;
            if (callId) approvedCalls.add(callId);
            approvedTool = toolId;
          }
          if (res === 'dangerous') {
            throw approvalError('Muse 请求执行高危操作授权，已安全拦截。', st.pendingApproval);
          }
          if (res === 'unknown') {
            throw approvalError('Muse 请求未识别或非单次工具授权，已停止等待。', st.pendingApproval);
          }
        }
      } else {
        if (!approvalFirstSeenAt) approvalFirstSeenAt = Date.now();
        if (Date.now() - approvalFirstSeenAt > 8000) {
          throw approvalError('Muse 正在等待工具权限确认，当前未开启安全自动允许。', st.pendingApproval);
        }
      }
      continue;
    } else {
      lastPendingApproval = null;
      approvalFirstSeenAt = 0;
      approvedTool = null;
    }

    const curText = st.text || '';
    // A file-only reply may lose its placeholder once the download control mounts.
    if (curText !== lastText && (curText || atts.some(a => a.fileCard))) {
      lastText = curText;
      onProgress?.({ stage: 'streaming', text: curText });
    }

    const elapsed = Date.now() - startAt;
    if (elapsed > 25_000 && turnBubbles === 0) {
      const taLen = Number(await page.js("(document.querySelector('textarea')||{value:''}).value.length").catch(() => 0));
      if (taLen > 0 && !resent) {
        resent = true;
        await page.js(`${CLICK_SEND_JS}(${JSON.stringify([])})`).catch(() => {});
      } else if (taLen > 0 && elapsed > 60_000) {
        throw new MuseGenerationError('提示词未成功发送至 Muse，请重试。');
      }
    }
    if (elapsed > 15_000 && turnBubbles === 0 && /Still sending|Delivery not confirmed|仍在发送|正在发送|未确认送达/i.test(tail)) {
      throw new MuseGatewayError('Muse 云端工作区响应超时 (Still sending)。');
    }

    const newAtts = filterNewAttachments(atts, baselineSrcs);
    const pendingVideo = atts.some(a =>
      (a.tid || '').toLowerCase().includes('video') && !a.vSrc && !baselineSrcs.has(a.src || '') && !newAtts.includes(a)
    );

    const snapKey = JSON.stringify([turnBubbles, curText, st.hasStop, pendingVideo, newAtts.map(a => a.fileCard ? [a.fileCard, a.fileIdentity, !!a.fileAmbiguous] : a.vSrc || a.src)]);
    const recentDomMut = typeof st.lastDomMutAgeMs === 'number' && st.lastDomMutAgeMs < 2500;
    if (snapKey === lastSnapshotKey && !recentDomMut) stableCount++;
    else { lastSnapshotKey = snapKey; stableCount = 0; }

    const activeSignal = curText || newAtts.length > 0;
    if (st.hasStop || pendingVideo || newAtts.length > 0) {
      mediaGraceKind = null;
      mediaGraceDeadline = 0;
    }
    if (activeSignal && !st.hasStop && !pendingVideo) {
      const pendingKind = !newAtts.length ? classifyPendingMediaReply(curText) : null;
      if (pendingKind) {
        if (pendingKind !== mediaGraceKind) {
          mediaGraceKind = pendingKind;
          lastGraceKind = pendingKind;
          mediaGraceDeadline = Date.now() + (pendingKind === 'in_progress' ? inProgressMediaGraceMs : mediaGraceMs);
        }
        if (Date.now() < mediaGraceDeadline) continue;
        exitReason = 'grace_expired';
      } else {
        mediaGraceKind = null;
        mediaGraceDeadline = 0;
      }
      const neededStable = !newAtts.length && looksIncompleteReply(curText, transientStatusWords) ? 18 : 10;
      if (stableCount >= neededStable && Date.now() < deadline) {
        // Never infer exhaustion from the partial first line of a streaming reply.
        if (!newAtts.length && replyQuotaExhausted(curText)) throw new MuseQuotaExhaustedError();
        finalAtts = newAtts;
        finalCursor = st.cursor || null;
        finalTurnItems = Array.isArray(st.turnItems) ? st.turnItems : [];
        finalHasPreTurnUnsynced = Boolean(st.hasPreTurnUnsynced);
        break;
      }
    }
  }

  if (signal?.aborted) throw new MuseCancelledError();
  if (!finalAtts) {
    if (lastPendingApproval?.detected) {
      onProgress?.({ stage: 'timed_out' });
      throw approvalError('等待 Muse 完整回复超时（正在等待工具权限确认）。', lastPendingApproval);
    }
    onProgress?.({ stage: 'timed_out', text: lastText });
    throw new MuseGenerationError('等待 Muse 完整回复超时。');
  }
  return {
    capturedThreadUrl,
    lastText,
    finalAtts,
    totalBubbles,
    cursor: finalCursor,
    turnItems: finalTurnItems,
    hasPreTurnUnsynced: finalHasPreTurnUnsynced,
    exitReason,
    pendingKind: lastGraceKind
  };
}

export function referenceFileName(value) {
  let name = String(value || '').split(/[\\/]/).at(-1)
    .replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[ .]+$/, '');
  if (!name) return 'reference.bin';
  const suffix = extname(name);
  const ext = Buffer.byteLength(suffix) <= 48 ? suffix : '';
  let stem = '';
  for (const char of name.slice(0, name.length - ext.length)) {
    if ((stem + char + ext).length > 179 || Buffer.byteLength(stem + char + ext) > 239) break;
    stem += char;
  }
  name = (stem + ext).replace(/[ .]+$/, '') || 'reference.bin';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? '_' + name : name;
}

export async function attachMuseReferences(page, refsDir, attachments, signal) {
  const files = [];
  for (const [i, att] of attachments.entries()) {
    if (signal?.aborted) throw new MuseCancelledError();
    // Separate directories preserve duplicate filenames without using a client path.
    const folder = join(refsDir, String(i));
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const dst = join(folder, referenceFileName(att.name));
    await copyFile(att.path, dst);
    files.push(dst);
  }
  const result = await page.send('Runtime.evaluate', { expression: FILE_INPUT_JS, returnByValue: false });
  const objectId = result?.result?.result?.objectId;
  if (!objectId) throw new MuseGenerationError('找不到 Muse 上传控件。');
  if (signal?.aborted) throw new MuseCancelledError();
  await page.send('DOM.setFileInputFiles', { files, objectId }, 60_000);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new MuseCancelledError();
    if (Number(await page.js(ATTACHED_COUNT_JS)) >= files.length) return;
    await delay(250);
  }
  throw new MuseGenerationError('Muse 未确认接收全部参考文件，请检查格式和大小。本轮消息未发送。');
}

export function buildCdpCookiesForAccount(account, nowSec = Math.floor(Date.now() / 1000)) {
  const params = [];
  const entries = Array.isArray(account?.cookie_entries) && account.cookie_entries.length
    ? account.cookie_entries
    : Object.entries(account?.cookies || {}).filter(([, v]) => v).map(([name, value]) => {
      const meta = account?.cookie_meta?.[name];
      const exp = account?.cookies_exp?.[name] ?? meta?.expires ?? null;
      return {
        name,
        value,
        domain: meta?.domain || '',
        path: meta?.path || '/',
        secure: meta?.secure !== false,
        httpOnly: Boolean(meta?.httpOnly),
        hostOnly: Boolean(meta?.hostOnly),
        ...(meta?.sameSite ? { sameSite: meta.sameSite } : {}),
        ...(exp !== null && exp !== undefined ? { expires: exp } : {})
      };
    });

  for (const entry of entries) {
    if (!entry?.name || !entry?.value) continue;
    let expires;
    if (entry.expires !== undefined && entry.expires !== null) {
      const expNum = Number(entry.expires);
      if (Number.isFinite(expNum) && expNum > 0) {
        if (expNum <= nowSec) continue;
        expires = Math.trunc(expNum);
      }
    }
    const path = typeof entry.path === 'string' && entry.path.startsWith('/') ? entry.path : '/';
    const secure = entry.secure !== false;
    const httpOnly = Boolean(entry.httpOnly);
    const sameSite = entry.sameSite;
    if (entry.domain) {
      const cleanDom = String(entry.domain).trim().replace(/^\.+/, '');
      if (!cleanDom) continue;
      if (entry.hostOnly) {
        params.push({
          name: entry.name,
          value: entry.value,
          url: `https://${cleanDom}${path}`,
          path,
          secure,
          httpOnly,
          ...(sameSite ? { sameSite } : {}),
          ...(expires !== undefined ? { expires } : {})
        });
      } else {
        params.push({
          name: entry.name,
          value: entry.value,
          domain: entry.domain,
          path,
          secure,
          httpOnly,
          ...(sameSite ? { sameSite } : {}),
          ...(expires !== undefined ? { expires } : {})
        });
      }
    } else {
      for (const domain of ['.muse.ai', 'muse.ai']) {
        params.push({
          name: entry.name,
          value: entry.value,
          domain,
          path: '/',
          secure: true,
          ...(expires !== undefined ? { expires } : {})
        });
      }
    }
  }
  return params;
}

export function createMuseEngine(storageRoot, {
  chromiumExtraArgs = [],
  testProxyBypassList = null,
  museOrigin = 'https://muse.ai'
} = {}) {
  const museDir = join(storageRoot, 'muse');
  const homeDir = join(museDir, 'home');
  const profileDir = join(museDir, 'profile');
  const downloadsDir = join(museDir, 'downloads');
  const overridesPath = join(museDir, 'adapter-overrides.json');
  const cleanOrigin = String(museOrigin || 'https://muse.ai').replace(/\/+$/, '');

  let spawnedProc = null;
  let browserCdp = null;
  let cachedCdpPort = '';
  let startPromise = null;
  let closing = false;
  const activeContexts = new Set();
  let cachedOverrides = { mtimeMs: -1, data: {} };

  async function loadAdapterOverrides() {
    try {
      const info = await stat(overridesPath);
      if (info.mtimeMs === cachedOverrides.mtimeMs) return cachedOverrides.data;
      const raw = JSON.parse(await readFile(overridesPath, 'utf8'));
      const strArr = v => Array.isArray(v) ? v.map(x => String(x || '').trim()).filter(Boolean).slice(0, 40) : [];
      const data = raw && typeof raw === 'object' ? {
        transientStatusWords: strArr(raw.transientStatusWords),
        extraDangerKeywords: strArr(raw.extraDangerKeywords),
        blockedUrlPatterns: strArr(raw.blockedUrlPatterns),
        stopButtonSelectors: strArr(raw.stopButtonSelectors),
        sendButtonSelectors: strArr(raw.sendButtonSelectors)
      } : {};
      cachedOverrides = { mtimeMs: info.mtimeMs, data };
      return data;
    } catch {
      return {};
    }
  }

  async function ensureBrowser() {
    if (closing) throw new MuseGenerationError('服务正在关闭，无法启动浏览器。');
    if (spawnedProc && spawnedProc.exitCode === null && browserCdp && !browserCdp.closed) return browserCdp;
    if (startPromise) return startPromise;

    startPromise = (async () => {
      await Promise.all([
        mkdir(homeDir, { recursive: true, mode: 0o700 }),
        mkdir(profileDir, { recursive: true, mode: 0o700 }),
        mkdir(downloadsDir, { recursive: true, mode: 0o700 })
      ]);
      for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        await unlink(join(profileDir, lockName)).catch(() => {});
      }
      const explicitPort = (process.env.LUMA_MUSE_CDP_PORT || '').trim();
      const debugPort = explicitPort ? Number(explicitPort) : 0;
      const activePortFile = join(profileDir, 'DevToolsActivePort');
      if (!explicitPort) await unlink(activePortFile).catch(() => {});

      const env = {
        ...process.env,
        HOME: homeDir,
        XDG_CONFIG_HOME: join(homeDir, '.config'),
        XDG_CACHE_HOME: join(homeDir, '.cache'),
        XDG_DATA_HOME: join(homeDir, '.local', 'share')
      };
      // Isolate Chromium from implicit process-level proxy env vars so "direct" matches Node fetch.
      for (const proxyEnv of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
        delete env[proxyEnv];
      }
      const binary = findChromiumBinary();
      const args = [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-background-networking',
        '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--no-first-run',
        '--no-default-browser-check',
        '--autoplay-policy=no-user-gesture-required',
        '--window-size=1440,2400',
        `--remote-debugging-port=${Number.isInteger(debugPort) ? debugPort : 0}`,
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${profileDir}`,
        ...(Array.isArray(chromiumExtraArgs) ? chromiumExtraArgs : []),
        'about:blank'
      ];
      const proc = spawn(binary, args, { env, stdio: 'ignore', windowsHide: true });
      spawnedProc = proc;
      const clearBrowser = () => {
        if (spawnedProc !== proc) return;
        browserCdp?.close();
        browserCdp = null;
        cachedCdpPort = '';
        spawnedProc = null;
      };
      proc.once('exit', clearBrowser);
      await new Promise((resolve, reject) => {
        proc.once('spawn', resolve);
        proc.on('error', error => {
          clearBrowser();
          reject(new MuseGenerationError('无头浏览器启动失败，请检查 Chromium 安装与环境权限。', { cause: error }));
        });
      });

      const deadline = Date.now() + 30_000;
      let wsUrl = '';
      while (Date.now() < deadline) {
        if (!spawnedProc || spawnedProc.exitCode !== null) {
          throw new MuseGenerationError('无头浏览器启动失败或意外退出，请检查 Chromium 安装与环境权限。');
        }
        if (explicitPort) {
          try {
            const info = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(1000) }).then(r => r.json());
            if (info?.webSocketDebuggerUrl) {
              wsUrl = info.webSocketDebuggerUrl;
              cachedCdpPort = String(debugPort);
              break;
            }
          } catch {
            // Keep polling until deadline.
          }
        } else {
          try {
            const raw = await readFile(activePortFile, 'utf8');
            const [portLine, pathLine] = raw.trim().split(/\r?\n/);
            if (portLine && pathLine) {
              cachedCdpPort = portLine.trim();
              wsUrl = `ws://127.0.0.1:${cachedCdpPort}${pathLine.trim()}`;
              break;
            }
          } catch {
            // Wait for DevToolsActivePort.
          }
        }
        await delay(200);
      }
      if (!wsUrl) throw new MuseGenerationError('等待 Chromium CDP 端口就绪超时。');
      if (closing) throw new MuseGenerationError('服务正在关闭，无法启动浏览器。');
      const client = await connectCdp(wsUrl, { timeoutMs: 120_000 });
      if (closing) {
        client.close();
        throw new MuseGenerationError('服务正在关闭，无法启动浏览器。');
      }
      client.onClose(() => {
        if (browserCdp === client) browserCdp = null;
        cachedCdpPort = '';
        if (!closing && spawnedProc === proc && proc.exitCode === null) proc.kill();
      });
      browserCdp = client;
      return browserCdp;
    })();

    try {
      return await startPromise;
    } catch (error) {
      const proc = spawnedProc;
      spawnedProc = null;
      proc?.kill();
      throw error;
    } finally {
      startPromise = null;
    }
  }

  async function openIsolatedPage(turnDownloadDir, overrides = {}, { route = null } = {}) {
    if (route?.mode === 'proxy' && !route.valid) {
      throw new MuseProxyError(route.errorCode || 'proxy_missing', route.errorMessage, { proxyId: route.proxyId });
    }
    const browser = await ensureBrowser();
    let cdpPort = cachedCdpPort || (process.env.LUMA_MUSE_CDP_PORT || '').trim();
    if (!cdpPort) {
      const raw = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
      cdpPort = raw.trim().split(/\r?\n/)[0].trim();
      cachedCdpPort = cdpPort;
    }
    const ctxParams = route?.mode === 'proxy'
      ? {
        proxyServer: route.server,
        ...(testProxyBypassList ? { proxyBypassList: testProxyBypassList } : {})
      }
      : { proxyServer: 'direct://' };
    const ctxRes = await browser.send('Target.createBrowserContext', ctxParams);
    const contextId = ctxRes?.result?.browserContextId;
    if (!contextId) throw new MuseGenerationError('Chromium 未能创建独立会话上下文。');
    activeContexts.add(contextId);
    let page = null;
    try {
      const targetRes = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId });
      const targetId = targetRes?.result?.targetId;
      if (!targetId) throw new MuseGenerationError('Chromium 未能创建独立标签页。');
      page = await connectCdp(`ws://127.0.0.1:${cdpPort}/devtools/page/${targetId}`, { timeoutMs: 120_000 });
      let pageProxyError = null;
      page.getProxyError = () => pageProxyError;
      await page.send('Network.enable');
      await page.send('Page.enable');
      await page.send('Runtime.enable');
      const blocked = [...DEFAULT_BLOCKED_URLS, ...(overrides.blockedUrlPatterns || [])];
      await page.send('Network.setBlockedURLs', { urls: blocked }).catch(() => {});
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: MUSE_PAGE_INIT_JS }).catch(() => {});
      page.onEvent(ev => {
        if (ev.method === 'Page.javascriptDialogOpening') {
          void page.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
        } else if (ev.method === 'Network.loadingFailed' && ev.params?.errorText && !pageProxyError) {
          const pe = classifyChromiumProxyError(ev.params.errorText, route);
          if (pe) pageProxyError = pe;
        }
      });
      if (turnDownloadDir) {
        await mkdir(turnDownloadDir, { recursive: true, mode: 0o700 });
        await page.send('Browser.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath: turnDownloadDir,
          browserContextId: contextId,
          eventsEnabled: true
        });
      }
      return { browser, contextId, page };
    } catch (err) {
      if (page) page.close();
      await browser.send('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {});
      activeContexts.delete(contextId);
      throw err;
    }
  }

  async function navigatePage(page, url, { route = null, timeoutMs = 20_000 } = {}) {
    const nav = await page.send('Page.navigate', { url }, timeoutMs);
    if (nav?.result?.errorText) {
      const pe = classifyChromiumProxyError(nav.result.errorText, route);
      if (pe) throw pe;
      throw new MuseGatewayError(`Muse 页面无法打开 (${nav.result.errorText})。`);
    }
    const lateProxyErr = page.getProxyError?.();
    if (lateProxyErr) throw lateProxyErr;
    return nav;
  }

  async function closeIsolatedPage(browser, contextId, page) {
    try {
      if (page) page.close();
    } catch {
      // Ignore close errors.
    }
    if (browser && contextId) {
      await browser.send('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {});
      activeContexts.delete(contextId);
    }
  }

  async function applyCookies(page, accountOrCookies, expiries, cookieMeta, cookieEntries) {
    const account = (accountOrCookies && typeof accountOrCookies === 'object' && accountOrCookies.cookies)
      ? accountOrCookies
      : { cookies: accountOrCookies, cookies_exp: expiries, cookie_meta: cookieMeta, cookie_entries: cookieEntries };
    await page.send('Network.clearBrowserCookies').catch(() => {});
    for (const param of buildCdpCookiesForAccount(account)) {
      await page.send('Network.setCookie', param).catch(() => {});
    }
  }

  async function readCookies(page) {
    try {
      let snapshotKind = 'complete';
      let msg = await page.send('Network.getAllCookies', {}, 15_000).catch(() => null);
      if (!Array.isArray(msg?.result?.cookies)) {
        snapshotKind = 'partial';
        msg = await page.send('Network.getCookies', { urls: ['https://muse.ai'] }, 15_000).catch(() => null);
      }
      if (!Array.isArray(msg?.result?.cookies)) {
        return { cookies: {}, expiries: {}, entries: [], snapshotKind: 'failed' };
      }
      const cookies = {};
      const expiries = {};
      const entries = [];
      const rankMap = new Map();
      const score = (dom, path) => {
        const bare = String(dom || '').replace(/^\.+/, '').toLowerCase();
        const dScore = bare === 'muse.ai' || bare.endsWith('.muse.ai') ? 2 : 0;
        const pScore = path === '/' ? 1 : 0;
        return dScore * 10 + pScore;
      };
      for (const c of msg.result.cookies) {
        if (!c?.name || !c?.value || !c?.domain || !isMuseAllowedCookieDomain(c.domain)) continue;
        const path = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
        const exp = Number.isFinite(c.expires) && c.expires > 0 ? Math.floor(c.expires) : null;
        const hostOnly = !String(c.domain).startsWith('.');
        const sameSite = typeof c.sameSite === 'string' && /^(?:Lax|Strict|None)$/i.test(c.sameSite)
          ? c.sameSite[0].toUpperCase() + c.sameSite.slice(1).toLowerCase()
          : undefined;
        entries.push({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path,
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          hostOnly,
          ...(sameSite ? { sameSite } : {}),
          ...(exp !== null ? { expires: exp } : {})
        });
        const r = score(c.domain, path);
        if (r > (rankMap.get(c.name) ?? -1)) {
          rankMap.set(c.name, r);
          cookies[c.name] = c.value;
          if (exp !== null) expiries[c.name] = exp;
          else delete expiries[c.name];
        }
      }
      return { cookies, expiries, entries, snapshotKind };
    } catch {
      return { cookies: {}, expiries: {}, entries: [], snapshotKind: 'failed' };
    }
  }

  async function waitWsReady(page, timeoutMs = 20_000, signal) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new MuseCancelledError();
      const proxyErr = page.getProxyError?.();
      if (proxyErr) throw proxyErr;
      const st = await page.js(`(function(){
        if (window.__lumaAuthInvalid) return 'auth-invalid';
        if (/^\\/(?:login|signin|sign-in|auth\\/login|passport)\\b/i.test(location.pathname || '')) return 'login-url';
        if (document.readyState !== 'complete') return 'loading';
        if (!document.querySelector('textarea')) return 'no-ta';
        var h = document.querySelector('[data-hatch-shell-hydration-state]');
        if (h && h.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') return 'hydrating';
        var b = document.body ? (document.body.innerText || '') : '';
        if (b.indexOf('Connecting...') !== -1) return 'connecting';
        if (document.querySelector('textarea').disabled) return 'input-disabled';
        return 'ready';
      })()`).catch(() => 'err');
      if (st === 'ready') return;
      if (st === 'auth-invalid' || st === 'login-url') {
        throw new MuseAuthError('会话已被 muse.ai 登出或需要验证，请重新导入 Cookie。');
      }
      await delay(150);
    }
    if (signal?.aborted) throw new MuseCancelledError();
    const body = await page.js("document.body ? document.body.innerText.slice(0, 1200) : ''").catch(() => '');
    const lower = String(body || '').toLowerCase();
    if (/log in|sign in|create an account|登录|use another account/.test(lower)) {
      throw new MuseAuthError('会话已被 muse.ai 登出，请重新导入 Cookie。');
    }
    if (lower.includes('connecting...')) {
      throw new MuseGatewayError('Muse 页面网关连接超时 (Connecting...)');
    }
    throw new MuseGatewayError('muse.ai 页面加载超时（未就绪聊天输入框）。');
  }

  async function clickPoint(page, x, y) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
  }

  async function waitAndClick(page, expr, errorMsg, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = await page.js(expr).catch(() => null);
      if (raw) {
        const pt = JSON.parse(raw);
        await clickPoint(page, pt.x, pt.y);
        return;
      }
      await delay(150);
    }
    throw new MuseGenerationError(errorMsg);
  }

  async function waitForDeletionAction(page, path, step, code, timeoutMs = 8000) {
    const expr = `(${threadDeletionAction.toString()})(${JSON.stringify(path)},${JSON.stringify(step)})`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await page.js(expr, { timeoutMs: 2000 }).catch(() => null);
      if (result) return result;
      await delay(180);
    }
    throw threadDeletionError(code);
  }

  async function readQuotaFromTurbopack(page, timeoutMs = 5000) {
    try {
      const raw = await page.js(`(async () => {
        try {
          var tpGlobal = globalThis.TURBOPACK;
          if (!tpGlobal) return null;
          if (!window.__lumaMuseTp && typeof tpGlobal.push === 'function') {
            try {
              tpGlobal.push(['__luma_init__', 999999991, function(ctx){ window.__lumaMuseTp = ctx; }]);
              tpGlobal.push(['__luma_run__', { otherChunks: [], runtimeModuleIds: [999999991] }]);
            } catch (e) {}
          }
          var tp = window.__lumaMuseTp;
          if (tp && window.__lumaMusePreloadModId && typeof tp.A === 'function') {
            await tp.A(window.__lumaMusePreloadModId).catch(function(){});
          }
          if (tp && window.__lumaMuseSubModId !== undefined && typeof tp.i === 'function') {
            var fn = tp.i(window.__lumaMuseSubModId);
            if (typeof fn === 'function') {
              return await fn({ includeAgreement: true });
            }
          }
          var aid = window.__lumaMuseSubActionId || '40e0249eeae158685b6a8d0c3b203f53dd4f2c7d63';
          if (tp && tp.c && typeof tp.c.values === 'function') {
            for (var mod of tp.c.values()) {
              var callServer = mod && mod.exports && mod.exports.callServer;
              if (typeof callServer === 'function') {
                return await callServer(aid, [{ includeAgreement: true }]);
              }
            }
          }
          return null;
        } catch (e) {
          return null;
        }
      })()`, { awaitPromise: true, timeoutMs }).catch(() => null);
      if (!raw || typeof raw !== 'object') return null;
      const mapped = mapMuseSubscriptionObject(raw, Math.floor(Date.now() / 1000));
      return mapped ? { ...mapped, source: 'turbopack' } : null;
    } catch {
      return null;
    }
  }

  async function readDetectedNameFromPage(page) {
    try {
      const name = await page.js(`(() => {
        var bad = /^(?:settings?|new|menu|close|more|help|language|设置|設定|新建|新对话|菜单|关闭|更多|语言|語言|发送|send)$/i;
        var btns = Array.from(document.querySelectorAll('[role="button"][aria-label], button[aria-label]'));
        for (var i = 0; i < btns.length; i++) {
          var b = btns[i];
          var r = b.getBoundingClientRect();
          if (!r.width || r.top > 120) continue;
          var label = (b.getAttribute('aria-label') || '').trim();
          if (!label || label.length > 48 || bad.test(label)) continue;
          if (b.querySelector('img,video,canvas') || r.left > window.innerWidth * 0.6) return label;
        }
        return null;
      })()`, { timeoutMs: 2000 }).catch(() => null);
      return typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : null;
    } catch {
      return null;
    }
  }

  async function readQuotaFromPage(page) {
    await waitAndClick(page, QUOTA_SETTINGS_JS, '找不到设置入口（Settings／設定／设置）');
    await waitAndClick(page, QUOTA_MENU_JS, '设置菜单未出现可识别的设置项');
    const deadline = Date.now() + 12_000;
    let firstFound = null;
    let firstFoundAt = 0;
    while (Date.now() < deadline) {
      const txt = await page.js(QUOTA_DIALOG_JS).catch(() => '');
      const parsed = parseMuseQuotaText(txt || '');
      if (parsed.found) {
        if (parsed.weeklyReset !== null || parsed.extraUsedPct !== null) {
          const { found: _found, ...rest } = parsed;
          return { ...rest, source: 'page', checkedAt: Math.floor(Date.now() / 1000) };
        }
        if (!firstFound) {
          firstFound = parsed;
          firstFoundAt = Date.now();
        } else if (Date.now() - firstFoundAt >= 600) {
          const { found: _found, ...rest } = parsed;
          return { ...rest, source: 'page', checkedAt: Math.floor(Date.now() / 1000) };
        }
        await delay(300);
        continue;
      }
      await delay(200);
    }
    if (firstFound) {
      const { found: _found, ...rest } = firstFound;
      return { ...rest, source: 'page', checkedAt: Math.floor(Date.now() / 1000) };
    }
    throw new MuseGenerationError('额度面板未读到有效用量；旧缓存未覆盖');
  }

  function parseExpectedThreadTarget(threadUrl) {
    let expected;
    try {
      expected = new URL(threadUrl);
    } catch {
      return null;
    }
    const allowedOrigin = new URL(cleanOrigin).origin;
    if (expected.origin !== allowedOrigin || expected.username || expected.password) return null;
    if (!/^\/thread\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(expected.pathname)) {
      return null;
    }
    return { origin: expected.origin, pathname: expected.pathname.toLowerCase() };
  }

  async function verifyBoundThreadUrl(page, threadUrl) {
    const expected = parseExpectedThreadTarget(threadUrl);
    if (!expected) {
      const err = new MuseGenerationError('绑定的 Muse 会话地址无效或不受信任，已中止操作。');
      err.code = 'thread_mismatch';
      throw err;
    }
    const currentHref = await page.js('location.href').catch(() => '');
    let actual = null;
    try {
      actual = new URL(String(currentHref || ''));
    } catch {
      actual = null;
    }
    if (!actual || actual.origin !== expected.origin || actual.pathname.toLowerCase() !== expected.pathname) {
      const err = new MuseGenerationError('Muse 会话页面与当前绑定对话不一致，已中止操作。');
      err.code = 'thread_mismatch';
      throw err;
    }
  }

  async function hydrateExistingThread(page, { expectedBubbleCount = 0, expectedMediaCount = 0, signal } = {}) {
    const hydrateDeadline = Date.now() + 12_000;
    let lastSnap = '';
    let stableCount = 0;
    while (Date.now() < hydrateDeadline) {
      if (signal?.aborted) throw new MuseCancelledError();
      await page.js(SCROLL_BOTTOM_JS).catch(() => {});
      const snapRaw = await page.js(`(function(){
        var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
        var agentBs = [].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
          .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || '') && !b.closest('aside,nav,[role="navigation"],header,footer,form'); }).length;
        var attContainers = [].slice.call(scope.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]'))
          .filter(function(a){ return a.dataset.testid !== 'hatch-chat-attachment-presentation-file'
            && !a.closest('aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]'); });
        ${MEDIA_SLOTS_JS}
        var slots = attContainers.flatMap(__museMediaSlots);
        var loadedAtts = slots.filter(function(a){
          var m = a.matches('img,video') ? a : a.querySelector('video,img');
          return Boolean(a.dataset.hatchVideoPoster || (m && (m.currentSrc || m.src)));
        }).length;
        return JSON.stringify([agentBs, slots.length, loadedAtts]);
      })()`).catch(() => '[0,0,0]');
      const [agentBs, attContainers, loadedAtts] = JSON.parse(snapRaw);
      if (snapRaw === lastSnap) stableCount++;
      else { lastSnap = snapRaw; stableCount = 0; }
      if (agentBs >= expectedBubbleCount && loadedAtts >= Math.max(expectedMediaCount, attContainers) && stableCount >= 4) break;
      await delay(250);
    }
  }

  const LIVE_GUARD_JS = `(function(extraStopSelectors, extraDangerKeywords){
    ${STOP_BUTTON_FN}
    ${APPROVAL_SCAN_FN}
    var generating = Boolean(__findStopButton(Array.isArray(extraStopSelectors) ? extraStopSelectors : []));
    var pendingApproval = __scanPendingApproval(Array.isArray(extraDangerKeywords) ? extraDangerKeywords : []);
    return JSON.stringify({
      generating: generating,
      pendingApproval: pendingApproval && pendingApproval.detected ? pendingApproval : null
    });
  })`;

  function guardError(status, pendingApproval = null, { sent = false } = {}) {
    const msg = status === 'pending_approval'
      ? (sent
          ? 'Muse 正在等待工具权限确认，已中止本次结果交付，请处理或同步后再试。'
          : 'Muse 上一轮回复正在等待工具权限确认，已暂停发送本轮消息，请处理或同步后再试。')
      : status === 'guard_check_failed'
        ? (sent
            ? '无法确认 Muse 最终审批或生成状态，已中止本次结果交付，请稍后同步查看。'
            : '无法确认 Muse 当前页面状态，已暂停发送本轮消息，请重试。')
        : (sent
            ? 'Muse 仍在生成中，已中止本次结果交付，请等待完成后再试。'
            : 'Muse 上一轮回复仍在生成中，已暂停发送本轮消息，请等待完成后再试。');
    const err = new MuseGenerationError(msg);
    err.code = status;
    err.promptSent = sent;
    err.pendingApproval = pendingApproval || null;
    return err;
  }

  function validGuardState(state) {
    return typeof state?.generating === 'boolean' && (state.pendingApproval === null ||
      (state.pendingApproval?.detected === true && !Array.isArray(state.pendingApproval)));
  }

  async function readLiveGuardState(page, extraStopSelectors = [], extraDangerKeywords = [], { retries = 2, retryDelayMs = 150 } = {}) {
    const expr = `${LIVE_GUARD_JS}(${JSON.stringify(extraStopSelectors || [])}, ${JSON.stringify(extraDangerKeywords || [])})`;
    let lastCode = 'guard_eval_failed';
    for (let attempt = 0; attempt <= retries; attempt++) {
      let raw;
      try {
        raw = await page.js(expr);
      } catch (err) {
        if (err instanceof MuseCancelledError) throw err;
        lastCode = 'guard_eval_failed';
        if (attempt < retries) await delay(retryDelayMs);
        continue;
      }
      if (typeof raw !== 'string' || !raw.trim()) {
        lastCode = 'guard_empty_response';
        if (attempt < retries) await delay(retryDelayMs);
        continue;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!validGuardState(parsed)) {
          lastCode = 'guard_bad_format';
          if (attempt < retries) await delay(retryDelayMs);
          continue;
        }
        return {
          ok: true,
          generating: parsed.generating,
          pendingApproval: parsed.pendingApproval?.detected ? parsed.pendingApproval : null
        };
      } catch {
        lastCode = 'guard_bad_json';
        if (attempt < retries) await delay(retryDelayMs);
      }
    }
    return { ok: false, errorCode: lastCode, generating: false, pendingApproval: null };
  }

  async function collectUnsyncedFromPage(page, {
    expectedBubbleCount = 0, expectedMediaCount = 0, expectedTotalMediaCount, expectedCursor = null,
    excludeGaps = [], knownHashSet, uploadHashes, turnDownloadDir, extraStopSelectors = [], extraDangerKeywords = [],
    verifyThread = null, signal
  }) {
    const totalKnownMedia = Number.isFinite(Number(expectedTotalMediaCount))
      ? Number(expectedTotalMediaCount)
      : expectedMediaCount;
    const args = [
      expectedBubbleCount,
      totalKnownMedia,
      expectedCursor || null,
      extraStopSelectors || [],
      extraDangerKeywords || [],
      Array.isArray(excludeGaps) ? excludeGaps : []
    ].map(v => JSON.stringify(v)).join(', ');
    // 补拉快照包含审批结果。无法读取时不能把它当成普通历史未匹配而继续发送。
    const evalCollect = async () => {
      try {
        const raw = await page.js(`${COLLECT_UNSYNCED_JS}(${args})`);
        const snapshot = JSON.parse(raw);
        if (validGuardState(snapshot)) return snapshot;
      } catch (err) {
        if (err instanceof MuseCancelledError) throw err;
      }
      throw guardError('guard_check_failed');
    };
    let snap = await evalCollect();
    // P2-03: If cursor anchor was unmounted or history is unexpectedly empty, try scrolling up to load overlapping history before failing.
    if (snap.cursorMatched === false) {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (signal?.aborted) throw new MuseCancelledError();
        await verifyThread?.();
        const scrolled = await page.js(`(function(){
          var sc = window.__lumaScrollEl || document.querySelector('[class*="chat-scroll"],[class*="hatch-chat-scroll"],main') || document.scrollingElement || document.body;
          if (!sc) return false;
          var prevTop = sc.scrollTop;
          sc.scrollTop = 0;
          sc.dispatchEvent(new Event('scroll', { bubbles: true }));
          if (document.scrollingElement && document.scrollingElement !== sc) {
            document.scrollingElement.scrollTop = 0;
            window.dispatchEvent(new Event('scroll'));
          }
          return prevTop > 0 || sc.scrollHeight > sc.clientHeight;
        })()`).catch(() => false);
        await delay(300);
        snap = await evalCollect();
        if (snap.cursorMatched !== false || snap.pendingApproval?.detected || snap.generating) break;
        if (!scrolled && attempt >= 1) break;
      }
      await page.js(SCROLL_BOTTOM_JS).catch(() => {});
      if (snap.cursorMatched === false) {
        return {
          status: 'error',
          catchUp: null,
          totalBubbles: expectedBubbleCount,
          cursor: null,
          errorCode: 'cursor_unmatched'
        };
      }
    }
    if (snap.pendingApproval?.detected) {
      return {
        status: 'pending_approval',
        pendingApproval: snap.pendingApproval,
        catchUp: null,
        totalBubbles: expectedBubbleCount,
        cursor: null
      };
    }
    if (snap.generating) {
      return {
        status: 'generating',
        catchUp: null,
        totalBubbles: expectedBubbleCount,
        cursor: null
      };
    }
    const guardFn = async () => {
      const live = await readLiveGuardState(page, extraStopSelectors, extraDangerKeywords);
      if (!live.ok) throw guardError('guard_check_failed', null, { sent: false });
      if (live.pendingApproval?.detected) throw guardError('pending_approval', live.pendingApproval);
      if (live.generating) throw guardError('generating', null);
    };
    const totalBubbles = Number.isFinite(Number(snap.totalBubbles)) ? Number(snap.totalBubbles) : expectedBubbleCount;
    const cursor = snap.cursor || null;
    const remainingGaps = Array.isArray(snap.remainingGaps) ? snap.remainingGaps : excludeGaps;
    const text = String(snap.text || '').trim();
    const candidateAtts = Array.isArray(snap.attachments) ? snap.attachments : [];
    if (!text && !candidateAtts.length) {
      await verifyThread?.();
      const postGuard = await readLiveGuardState(page, extraStopSelectors, extraDangerKeywords);
      if (!postGuard.ok) {
        throw guardError('guard_check_failed');
      }
      if (postGuard.pendingApproval?.detected) {
        return { status: 'pending_approval', pendingApproval: postGuard.pendingApproval, catchUp: null, totalBubbles: expectedBubbleCount, cursor: null };
      }
      if (postGuard.generating) {
        return { status: 'generating', catchUp: null, totalBubbles: expectedBubbleCount, cursor: null };
      }
      return { status: 'ok', catchUp: null, totalBubbles, cursor, remainingGaps };
    }
    let extracted;
    try {
      extracted = candidateAtts.length
        ? await extractMuseReplyMedia(page, candidateAtts, turnDownloadDir, {
            uploadHashes, knownHashSet, baseUserCount: 0, verifyThread, guardFn, signal
          })
        : { media: [], missing: 0, missingVideo: 0, missingByStage: {} };
      await verifyThread?.();
      await guardFn();
    } catch (err) {
      if (extracted?.media?.length) {
        await Promise.all(extracted.media.map(item => item?.tempPath ? unlink(item.tempPath).catch(() => {}) : null));
      }
      if (err instanceof MuseCancelledError || err?.code === 'thread_mismatch' || err?.code === 'guard_check_failed') throw err;
      if (err?.code === 'pending_approval' || err?.code === 'generating') {
        return {
          status: err.code,
          pendingApproval: err.pendingApproval || null,
          catchUp: null,
          totalBubbles: expectedBubbleCount,
          cursor: null
        };
      }
      return {
        status: 'error',
        catchUp: null,
        totalBubbles: expectedBubbleCount,
        cursor: null,
        errorCode: 'collect_media_failed'
      };
    }
    for (const item of extracted.media) {
      if (item?.sha256) knownHashSet.add(item.sha256);
    }
    const reportMissing = !snap.scanAllFallback || (snap.hasUnseenMedia && !expectedCursor?.retryMedia);
    if (cursor && extracted.missing) {
      cursor.mediaIdentities = [];
      cursor.retryMedia = true;
    }
    if (!text && !extracted.media.length && (!reportMissing || !extracted.missing)) {
      return { status: 'ok', catchUp: null, totalBubbles, cursor, remainingGaps };
    }
    return {
      status: 'ok',
      totalBubbles,
      cursor, remainingGaps,
      catchUp: {
        text,
        museBubbleCount: totalBubbles,
        media: extracted.media,
        missing: reportMissing ? extracted.missing : 0,
        missingVideo: reportMissing ? extracted.missingVideo : 0,
        missingByStage: reportMissing ? extracted.missingByStage : {},
        scannedAttCount: candidateAtts.length
      }
    };
  }

  return {
    async probeEgress({ route = null, probeUrl, timeoutMs = 10_000 } = {}) {
      if (route?.mode === 'proxy' && !route.valid) {
        throw new MuseProxyError(route.errorCode || 'proxy_missing', route.errorMessage, { proxyId: route.proxyId });
      }
      const { browser, contextId, page } = await openIsolatedPage(null, {}, { route });
      let docStatus = 0;
      const unlisten = page.onEvent(ev => {
        if (ev.method === 'Network.responseReceived' && ev.params?.type === 'Document' && !docStatus) {
          docStatus = Number(ev.params?.response?.status || 0);
        }
      });
      try {
        await navigatePage(page, probeUrl, { route, timeoutMs });
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const proxyErr = page.getProxyError?.();
          if (proxyErr) throw proxyErr;
          const state = await page.js('document.readyState', { timeoutMs: 2000 }).catch(() => '');
          if (state === 'complete') break;
          await delay(100);
        }
        const proxyErr = page.getProxyError?.();
        if (proxyErr) throw proxyErr;
        const body = await page.js('(document.body?.innerText || document.documentElement?.textContent || "").slice(0, 16384)', { timeoutMs: 3000 }).catch(() => '');
        return { status: docStatus, body: String(body || '') };
      } finally {
        unlisten();
        await closeIsolatedPage(browser, contextId, page);
      }
    },
    async deleteThread({ account, threadUrl, route = null }) {
      const target = museSideThreadUrl(threadUrl);
      if (!target) throw threadDeletionError('invalid_target');
      const frozenRoute = route ?? account?.route ?? null;
      const overrides = await loadAdapterOverrides();
      const { browser, contextId, page } = await openIsolatedPage(null, overrides, { route: frozenRoute });
      try {
        await applyCookies(page, account);
        await navigatePage(page, target.href, { route: frozenRoute, timeoutMs: 15_000 });
        await waitWsReady(page, 25_000);
        const path = target.pathname;
        const row = await waitForDeletionAction(page, path, 'row', 'thread_unavailable', 35_000);
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...row }, 4000);
        for (const [step, code] of [
          ['menu', 'delete_control_unavailable'],
          ['delete', 'delete_control_unavailable'],
          ['confirm', 'delete_confirmation_unavailable']
        ]) {
          const { x, y } = await waitForDeletionAction(page, path, step, code);
          await clickPoint(page, x, y);
        }
        await waitForDeletionAction(page, path, 'removed', 'delete_not_verified', 15_000);
        await page.js('window.__lumaMuseDeletionBeforeNavigation = true', { timeoutMs: 4000 });
        const verification = await page.send('Page.navigate', { url: target.href }, 15_000);
        if (verification.result?.errorText) {
          const pe = classifyChromiumProxyError(verification.result.errorText, frozenRoute);
          if (pe) throw pe;
          throw threadDeletionError('delete_not_verified');
        }
        await waitForDeletionAction(page, path, 'verified', 'delete_not_verified', 20_000);
      } finally {
        await closeIsolatedPage(browser, contextId, page);
      }
    },
    async testAccount({ account, route = null }) {
      const frozenRoute = route ?? account?.route ?? null;
      const overrides = await loadAdapterOverrides();
      const { browser, contextId, page } = await openIsolatedPage(null, overrides, { route: frozenRoute });
      try {
        await applyCookies(page, account);
        await navigatePage(page, `${cleanOrigin}/thread/new`, { route: frozenRoute });
        await waitWsReady(page, 25_000);
        const detectedName = await readDetectedNameFromPage(page);
        let quota = await readQuotaFromTurbopack(page);
        let quotaError = null;
        if (!quota) {
          try {
            quota = await readQuotaFromPage(page);
          } catch (err) {
            quotaError = err.message || String(err);
          }
        }
        const { cookies, expiries, entries, snapshotKind } = await readCookies(page);
        return {
          ok: true,
          note: quota
            ? `浏览器进入对话输入框正常（周额度已用 ${quota.weeklyUsedPct}%）`
            : '浏览器进入对话输入框正常',
          detectedName,
          quota,
          quotaError,
          rotatedCookies: cookies,
          rotatedExpiries: expiries,
          rotatedEntries: entries,
          rotatedCookiesSnapshotKind: snapshotKind
        };
      } finally {
        await closeIsolatedPage(browser, contextId, page);
      }
    },
    async checkQuota({ account, route = null }) {
      const frozenRoute = route ?? account?.route ?? null;
      const overrides = await loadAdapterOverrides();
      const { browser, contextId, page } = await openIsolatedPage(null, overrides, { route: frozenRoute });
      try {
        await applyCookies(page, account);
        await navigatePage(page, `${cleanOrigin}/thread/new`, { route: frozenRoute });
        await waitWsReady(page, 25_000);
        const quota = (await readQuotaFromTurbopack(page)) || (await readQuotaFromPage(page));
        const { cookies, expiries, entries, snapshotKind } = await readCookies(page);
        return {
          ok: true,
          quota,
          rotatedCookies: cookies,
          rotatedExpiries: expiries,
          rotatedEntries: entries,
          rotatedCookiesSnapshotKind: snapshotKind
        };
      } finally {
        await closeIsolatedPage(browser, contextId, page);
      }
    },
    async runTurn({
      account,
      route = null,
      threadUrl,
      expectedBubbleCount = 0,
      expectedCursor = null,
      excludeGaps = [],
      expectedMediaCount = 0,
      expectedTotalMediaCount,
      knownMediaHashes = [],
      knownUploadHashes = [],
      prompt,
      attachments = [],
      timeoutMs = 480_000,
      autoApproveSafeTools = false,
      signal,
      onProgress
    }) {
      const turnKey = randomUUID();
      const turnDownloadDir = join(downloadsDir, turnKey);
      const refsDir = join(profileDir, `refs-${turnKey}`);
      const frozenRoute = route ?? account?.route ?? null;
      const overrides = await loadAdapterOverrides();
      const { browser, contextId, page } = await openIsolatedPage(turnDownloadDir, overrides, { route: frozenRoute });
      let promptSent = false;

      try {
        await applyCookies(page, account);
        await navigatePage(page, threadUrl || `${cleanOrigin}/thread/new`, { route: frozenRoute });
        await waitWsReady(page, 30_000, signal);

        if (!threadUrl) {
          const preBody = await page.js(`${QUOTA_CONTEXT_JS}(document.body?.innerText || '')`).catch(() => '');
          if (QUOTA_EXHAUSTED_RE.test(String(preBody || ''))) {
            throw new MuseQuotaExhaustedError();
          }
        }

        if (threadUrl) {
          await verifyBoundThreadUrl(page, threadUrl);
          await hydrateExistingThread(page, { expectedBubbleCount, expectedMediaCount, signal });
          await verifyBoundThreadUrl(page, threadUrl);
        }

        if (signal?.aborted) throw new MuseCancelledError();
        await page.js(SCROLL_BOTTOM_JS).catch(() => {});

        const knownHashSet = new Set(threadUrl ? (knownMediaHashes || []).filter(Boolean) : []);
        const uploadHashes = new Set((knownUploadHashes || []).filter(Boolean));
        let catchUp = null;
        let catchUpFailed = false;
        let remainingGaps = excludeGaps;
        let catchUpStatus = 'ok';
        let postCatchUpCursor = expectedCursor || null;
        let postCatchUpBubbleCount = Number.isFinite(Number(expectedBubbleCount)) ? Number(expectedBubbleCount) : 0;
        let ranCatchUp = false;
        const extraStopSelectors = overrides.stopButtonSelectors || [];
        const extraDangerKeywords = overrides.extraDangerKeywords || [];
        const verifyBound = threadUrl ? () => verifyBoundThreadUrl(page, threadUrl) : null;
        if (threadUrl && (expectedBubbleCount > 0 || expectedCursor)) {
          ranCatchUp = true;
          const synced = await collectUnsyncedFromPage(page, {
            expectedBubbleCount, expectedMediaCount, expectedTotalMediaCount, expectedCursor,
            excludeGaps,
            knownHashSet, uploadHashes, turnDownloadDir,
            extraStopSelectors,
            extraDangerKeywords,
            verifyThread: verifyBound,
            signal
          });
          catchUpStatus = synced.status || 'ok';
          if (catchUpStatus === 'pending_approval' || catchUpStatus === 'generating') {
            throw guardError(catchUpStatus, synced.pendingApproval || null, { sent: false });
          }
          if (catchUpStatus !== 'ok') {
            catchUpFailed = true;
          } else {
            remainingGaps = synced.remainingGaps;
            catchUp = synced.catchUp;
            if (synced.cursor) postCatchUpCursor = synced.cursor;
            if (Number.isInteger(synced.totalBubbles)) postCatchUpBubbleCount = synced.totalBubbles;
          }
        }

        if (threadUrl) {
          await verifyBoundThreadUrl(page, threadUrl);
        }
        const preSendGuard = await readLiveGuardState(page, extraStopSelectors, extraDangerKeywords);
        if (!preSendGuard.ok) {
          throw guardError('guard_check_failed', null, { sent: false });
        }
        if (preSendGuard.pendingApproval?.detected) {
          throw guardError('pending_approval', preSendGuard.pendingApproval, { sent: false });
        }
        if (preSendGuard.generating) {
          throw guardError('generating', null, { sent: false });
        }

        const baseline = JSON.parse((await page.js(MARK_BASELINE_JS).catch(() => '{}')) || '{}');
        const baselineSrcs = new Set(Array.isArray(baseline.baselineSrcs) ? baseline.baselineSrcs : []);
        const baseUserCount = Number(baseline.baseUserCount || 0);
        const baseAgentCount = Number(baseline.baseAgentCount || 0);
        if (!ranCatchUp) {
          postCatchUpBubbleCount = baseAgentCount;
          if (baseAgentCount > 0) {
            const baseCursorRaw = await page.js(READ_BUBBLE_CURSOR_JS).catch(() => null);
            if (baseCursorRaw) {
              try { postCatchUpCursor = JSON.parse(baseCursorRaw); } catch {}
            }
          }
        }

        if (attachments.length) await attachMuseReferences(page, refsDir, attachments, signal);
        for (const att of attachments) if (att.sha256) uploadHashes.add(att.sha256);

        if (signal?.aborted) throw new MuseCancelledError();
        if (threadUrl) {
          await verifyBoundThreadUrl(page, threadUrl);
        }
        if (prompt) {
          await page.js(`(function(t){
            var ta = document.querySelector('textarea');
            if (!ta) return 0;
            ta.scrollIntoView({ block: 'center' });
            ta.focus();
            var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(ta, t);
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
            return ta.value.length;
          })(${JSON.stringify(prompt)})`);
        }
        let sent = 'no-button';
        const sendDeadline = Date.now() + 4000;
        const sendExpr = `${CLICK_SEND_JS}(${JSON.stringify(overrides.sendButtonSelectors || [])})`;
        while (Date.now() < sendDeadline) {
          if (signal?.aborted) throw new MuseCancelledError();
          if (threadUrl) await verifyBoundThreadUrl(page, threadUrl);
          const loopGuard = await readLiveGuardState(page, extraStopSelectors, extraDangerKeywords);
          if (!loopGuard.ok) {
            throw guardError('guard_check_failed', null, { sent: false });
          }
          if (loopGuard.pendingApproval?.detected) {
            throw guardError('pending_approval', loopGuard.pendingApproval, { sent: false });
          }
          if (loopGuard.generating) {
            throw guardError('generating', null, { sent: false });
          }
          sent = await page.js(sendExpr).catch(() => 'error');
          if (sent === 'clicked') break;
          await delay(100);
        }
        if (sent !== 'clicked') throw new MuseGenerationError('未能触发 Muse 发送按钮，请重试。');
        promptSent = true;
        onProgress?.({ stage: 'streaming' });

        const transientWords = overrides.transientStatusWords?.length ? overrides.transientStatusWords : MUSE_TRANSIENT_STATUS_WORDS;
        const {
          capturedThreadUrl,
          lastText,
          finalAtts,
          totalBubbles,
          cursor: replyCursor,
          turnItems,
          hasPreTurnUnsynced,
          exitReason,
          pendingKind
        } = await waitForMuseReply(page, {
          threadUrl,
          baselineSrcs,
          baseUserCount,
          baseAgentCount,
          timeoutMs,
          signal,
          onProgress,
          autoApproveSafeTools,
          transientStatusWords: transientWords,
          extraStopSelectors,
          extraDangerKeywords,
          preTurnCursor: catchUpFailed ? null : postCatchUpCursor,
          preTurnBubbleCount: catchUpFailed ? null : postCatchUpBubbleCount
        });

        const effectiveThreadUrl = threadUrl || capturedThreadUrl;
        const verifyEffective = effectiveThreadUrl ? () => verifyBoundThreadUrl(page, effectiveThreadUrl) : null;
        const postReplyGuard = async () => {
          const live = await readLiveGuardState(page, extraStopSelectors, extraDangerKeywords);
          if (!live.ok) throw guardError('guard_check_failed', null, { sent: true });
          if (live.pendingApproval?.detected) throw guardError('pending_approval', live.pendingApproval, { sent: true });
          if (live.generating) throw guardError('generating', null, { sent: true });
        };
        await verifyEffective?.();
        await postReplyGuard();

        onProgress?.({ stage: 'downloading', text: lastText });
        const { media, missing, missingVideo, missingByStage } = await extractMuseReplyMedia(page, finalAtts, turnDownloadDir, {
          uploadHashes, knownHashSet, baseUserCount, verifyThread: verifyEffective, guardFn: postReplyGuard, signal
        });

        await verifyEffective?.();
        await postReplyGuard();
        const quota = await readQuotaFromTurbopack(page, 2000).catch(() => null);
        const { cookies, expiries, entries, snapshotKind } = await readCookies(page);
        await verifyEffective?.();
        await postReplyGuard();
        const effectiveCursor = hasPreTurnUnsynced ? (postCatchUpCursor || null) : (replyCursor || null);
        const effectiveBubbleCount = hasPreTurnUnsynced ? postCatchUpBubbleCount : totalBubbles;
        if (effectiveCursor && (missing || postCatchUpCursor?.retryMedia)) {
          effectiveCursor.mediaIdentities = [];
          effectiveCursor.retryMedia = true;
        }
        return {
          threadUrl: capturedThreadUrl,
          text: lastText,
          museBubbleCount: effectiveBubbleCount,
          museSyncCursor: effectiveCursor,
          hasPreTurnUnsynced: Boolean(hasPreTurnUnsynced),
          deliveredBubbleItems: Array.isArray(turnItems) ? turnItems : [],
          exitReason,
          pendingKind,
          rawAttCount: finalAtts.length,
          catchUp,
          catchUpFailed,
          catchUpStatus, remainingGaps,
          missing,
          missingVideo,
          missingByStage,
          media,
          quota,
          rotatedCookies: cookies,
          rotatedExpiries: expiries,
          rotatedEntries: entries,
          rotatedCookiesSnapshotKind: snapshotKind,
          downloadDir: turnDownloadDir
        };
      } catch (err) {
        err.promptSent = promptSent;
        await rm(turnDownloadDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      } finally {
        await closeIsolatedPage(browser, contextId, page);
        await rm(refsDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async syncThread({
      account,
      route = null,
      threadUrl,
      expectedBubbleCount = 0,
      expectedCursor = null,
      excludeGaps = [],
      expectedMediaCount = 0,
      expectedTotalMediaCount,
      knownMediaHashes = [],
      knownUploadHashes = [],
      signal
    }) {
      if (!threadUrl) return { threadUrl: '', museBubbleCount: expectedBubbleCount, museSyncCursor: null, catchUp: null, catchUpStatus: 'ok' };
      if (!parseExpectedThreadTarget(threadUrl)) {
        const err = new MuseGenerationError('绑定的 Muse 会话地址无效或不受信任，已中止同步。');
        err.code = 'thread_mismatch';
        throw err;
      }
      const turnKey = randomUUID();
      const turnDownloadDir = join(downloadsDir, turnKey);
      const frozenRoute = route ?? account?.route ?? null;
      const overrides = await loadAdapterOverrides();
      const { browser, contextId, page } = await openIsolatedPage(turnDownloadDir, overrides, { route: frozenRoute });
      let keepDownloadDir = false;
      try {
        await applyCookies(page, account);
        await navigatePage(page, threadUrl, { route: frozenRoute });
        await waitWsReady(page, 30_000, signal);
        await verifyBoundThreadUrl(page, threadUrl);

        await hydrateExistingThread(page, { expectedBubbleCount, expectedMediaCount, signal });
        await verifyBoundThreadUrl(page, threadUrl);

        if (signal?.aborted) throw new MuseCancelledError();
        await page.js(SCROLL_BOTTOM_JS).catch(() => {});
        const knownHashSet = new Set((knownMediaHashes || []).filter(Boolean));
        const uploadHashes = new Set((knownUploadHashes || []).filter(Boolean));
        const extraStopSelectors = overrides.stopButtonSelectors || [];
        const extraDangerKeywords = overrides.extraDangerKeywords || [];
        const verifyBound = () => verifyBoundThreadUrl(page, threadUrl);
        let { status, catchUp, totalBubbles, cursor, pendingApproval, remainingGaps } = await collectUnsyncedFromPage(page, {
          expectedBubbleCount, expectedMediaCount, expectedTotalMediaCount, expectedCursor,
          excludeGaps,
          knownHashSet, uploadHashes, turnDownloadDir,
          extraStopSelectors,
          extraDangerKeywords,
          verifyThread: verifyBound,
          signal
        });
        if (status === 'error') {
          const err = new MuseGenerationError('同步 Muse 会话失败，已保留原同步进度。');
          err.code = 'sync_collect_failed';
          throw err;
        }
        await verifyBound();
        const quota = await readQuotaFromTurbopack(page, 2000).catch(() => null);
        const { cookies, expiries, entries, snapshotKind } = await readCookies(page);
        await verifyBound();
        if (status === 'ok') {
          const postGuard = await readLiveGuardState(page, extraStopSelectors, extraDangerKeywords);
          if (!postGuard.ok) {
            throw guardError('guard_check_failed', null, { sent: false });
          }
          if (postGuard.pendingApproval?.detected) {
            status = 'pending_approval';
            pendingApproval = postGuard.pendingApproval;
            catchUp = null;
            cursor = null;
          } else if (postGuard.generating) {
            status = 'generating';
            catchUp = null;
            cursor = null;
          }
        }
        keepDownloadDir = status === 'ok' && Boolean(catchUp?.media?.length);
        return {
          threadUrl,
          museBubbleCount: status === 'ok' ? totalBubbles : expectedBubbleCount,
          museSyncCursor: status === 'ok' ? cursor : null,
          catchUp: status === 'ok' ? catchUp : null,
          catchUpStatus: status,
          remainingGaps: status === 'ok' ? remainingGaps : excludeGaps,
          pendingApproval: pendingApproval || null,
          quota,
          rotatedCookies: cookies,
          rotatedExpiries: expiries,
          rotatedEntries: entries,
          rotatedCookiesSnapshotKind: snapshotKind,
          downloadDir: keepDownloadDir ? turnDownloadDir : null
        };
      } finally {
        if (!keepDownloadDir) {
          await rm(turnDownloadDir, { recursive: true, force: true }).catch(() => {});
        }
        await closeIsolatedPage(browser, contextId, page);
      }
    },
    async sweepOrphanDirs() {
      const dlEntries = await readdir(downloadsDir).catch(() => []);
      await Promise.all(dlEntries.map(name => rm(join(downloadsDir, name), { recursive: true, force: true })));
      const profEntries = await readdir(profileDir).catch(() => []);
      await Promise.all(
        profEntries
          .filter(name => name.startsWith('refs-'))
          .map(name => rm(join(profileDir, name), { recursive: true, force: true }))
      );
    },
    async close() {
      closing = true;
      const browser = browserCdp;
      if (browser) {
        for (const ctxId of [...activeContexts]) {
          await browser.send('Target.disposeBrowserContext', { browserContextId: ctxId }).catch(() => {});
          activeContexts.delete(ctxId);
        }
        browser.close();
        browserCdp = null;
        cachedCdpPort = '';
      }
      if (spawnedProc && spawnedProc.exitCode === null) {
        spawnedProc.kill('SIGTERM');
        await delay(500);
        if (spawnedProc && spawnedProc.exitCode === null) spawnedProc.kill('SIGKILL');
      }
      spawnedProc = null;
    }
  };
}

// A restored Muse thread can put the WebP poster into the player's video src.
// Switch within the viewer once, then verify the selected card before download.
async function reloadMuseVideoPreview(page) {
  return page.js(`(async () => {
    const dialog = document.querySelector('[role=dialog],[aria-modal=true]');
    const cards = () => Array.from(dialog.querySelectorAll('button[aria-label]'))
      .filter(b => /^(View |查看|檢視)/i.test(b.ariaLabel));
    if (!dialog) return null;
    const list = cards();
    const index = list.findIndex(b => b.ariaCurrent === 'true');
    if (index < 0) return null;
    const label = list[index].ariaLabel;
    const alternative = b => b.ariaLabel !== label && !b.disabled;
    let other = list.findLastIndex(b => alternative(b) && /\\.(mp4|mov|webm)$/i.test(b.ariaLabel));
    if (other < 0) other = list.findIndex(alternative);
    if (other < 0) return null;
    // Muse can list the same output twice. Resolve its selected thumbnail
    // before leaving it, or the viewer can jump back to the poster-only copy.
    const duplicate = list.some((b, i) => i !== index && b.ariaLabel === label);
    if (duplicate) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      list[index].click();
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    const refreshed = cards();
    if (refreshed[other]?.ariaLabel !== list[other].ariaLabel) return null;
    refreshed[other].click();
    for (let i = 0; i < 32; i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      const current = cards();
      if (current[index]?.ariaLabel !== label || current.length !== list.length) return null;
      if (current[other].ariaCurrent !== 'true') continue;
      const v = dialog.querySelector('video');
      if (duplicate && i < 23) continue;
      if (v && !v.readyState && i < 11) continue;
      const neighbor = v?.currentSrc || v?.src || '';
      current[index].click();
      return { index, label, neighbor };
    }
    return null;
  })()`, { awaitPromise: true, timeoutMs: 22_000 });
}

async function triggerMuseFileDownload(page, attachment, baseUserCount, signal, onEditorOpen) {
  if (attachment.fileAmbiguous) return false;
  if (signal?.aborted) throw new MuseCancelledError();
  const action = await page.js(`((baseUserCount, key, expectedIdentity) => {
    ${TURN_SCOPE_JS}
    ${FILE_CARDS_JS}
    if (document.querySelector('[data-testid="hatch-file-editor"]')) return null;
    const selector = '[data-testid="hatch-chat-attachment-presentation-file"]';
    const matches = [...new Set([...scope.querySelectorAll(selector)]
      .filter(el => afterUser(el) && !el.closest('[data-luma-baseline],form,[class*=chat-user-bubble],[class*="group/msg"]'))
      .flatMap(fileCards)
      .filter(card => fileCardKey(card) === key))];
    if (!matches.length) return null;
    const identity = fileCardIdentity(matches[0]);
    if ((expectedIdentity !== null && identity !== expectedIdentity) ||
        (matches.length > 1 && (!expectedIdentity || matches.some(card => fileCardIdentity(card) !== identity)))) return null;
    const operable = card => !card.disabled && !card.closest('[hidden],[inert],[aria-disabled="true"]');
    const card = matches.find(card => operable(card) && card.getClientRects().length && getComputedStyle(card).visibility === 'visible')
      || matches.find(card => operable(card) && card.matches('a[download]'));
    if (!card) return null;
    const editor = card.dataset.testid?.startsWith('hatch-chat-file-card-');
    if (card.href && !['blob:', 'data:'].includes(card.protocol) &&
        (!['http:', 'https:'].includes(card.protocol) || card.origin !== location.origin)) return null;
    card.click();
    return editor ? 'editor' : 'direct';
  })(${baseUserCount}, ${JSON.stringify(attachment.fileCard)}, ${JSON.stringify(attachment.fileIdentity ?? null)})`);
  if (action !== 'editor') return action === 'direct';
  onEditorOpen();

  const deadline = Date.now() + 12_000;
  let menuOpened = false;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new MuseCancelledError();
    const state = await page.js(`(() => {
      const editor = document.querySelector('[data-testid="hatch-file-editor"]');
      if (!editor) return null;
      const download = editor.querySelector('[data-testid="hatch-file-editor-unsupported-download"]')
        || document.querySelector('[data-testid="hatch-file-editor-download"]');
      if (download && !download.disabled && download.getClientRects().length) {
        download.click();
        return 'download';
      }
      const more = editor.querySelector('[data-testid="hatch-file-editor-more-actions"]');
      if (!${menuOpened} && more && !more.disabled) {
        more.focus();
        return document.activeElement === more ? 'menu' : null;
      }
      return null;
    })()`);
    if (state === 'download') return true;
    if (state === 'menu') {
      menuOpened = true;
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
    await delay(200);
  }
  return false;
}

export async function extractMuseReplyMedia(page, finalAtts, turnDownloadDir, {
  uploadHashes = new Set(), knownHashSet = new Set(), baseUserCount = 0, verifyThread = null, guardFn = null, signal
} = {}) {
  async function waitDownloadFile(beforeFiles, triggerFn, timeoutMs = 180_000) {
    const downloads = new Map();
    const localName = path => String(path || '').split(/[\\/]/).at(-1);
    const matchesFilename = (name, suggested) => {
      if (!suggested) return false;
      if (name === suggested) return true;
      const ext = extname(suggested);
      const stem = suggested.slice(0, suggested.length - ext.length);
      const suffix = name.slice(stem.length, name.length - ext.length);
      return name.startsWith(stem) && name.endsWith(ext) && /^ \(\d+\)$/.test(suffix);
    };
    const unlisten = page.onEvent(({ method, params }) => {
      if (!params?.guid) return;
      if (['Browser.downloadWillBegin', 'Page.downloadWillBegin'].includes(method)) {
        if (!downloads.has(params.guid)) {
          downloads.set(params.guid, { name: localName(params.suggestedFilename), state: 'inProgress' });
        }
      } else if (['Browser.downloadProgress', 'Page.downloadProgress'].includes(method)) {
        const item = downloads.get(params.guid);
        if (item) {
          item.state = params.state;
          if (params.filePath) item.pathName = localName(params.filePath);
        }
      }
    });
    try {
      const action = await triggerFn();
      if (action === false) return null;
      // For our own generated download anchor, match the exact UUID, allowing
      // Chromium to append a file extension from the content type.
      // HTTP responses (including redirected ones) can supply their own
      // Content-Disposition name. Let CDP match that server-selected filename.
      const expected = /^(?:blob|data):/i.test(action?.source || '') ? action.anchorName : null;
      const matchesAnchor = name => name === expected ||
        (name.startsWith(expected + '.') && /^\.[a-z0-9]{1,8}$/i.test(name.slice(expected.length)));
      const deadline = Date.now() + timeoutMs;
      let previous = '';
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new MuseCancelledError();
        await delay(400);
        const relevant = [...downloads.values()].filter(item => !expected ||
          matchesAnchor(item.name) || Boolean(item.pathName && matchesAnchor(item.pathName)));
        const completed = relevant.filter(item => item.state === 'completed');
        if (relevant.length && !completed.length && relevant.every(item => item.state === 'canceled')) return null;

        const files = [];
        for (const name of await readdir(turnDownloadDir).catch(() => [])) {
          if (beforeFiles.has(name) || /\.crdownload$/i.test(name) || /^\.(?:org\.chromium\.Chromium|com\.google\.Chrome)\./i.test(name)) continue;
          const isCompleted = completed.some(item => item.pathName ? name === item.pathName : matchesFilename(name, item.name));
          if (expected && !matchesAnchor(name) && !isCompleted) continue;
          if (relevant.length && !isCompleted) continue;
          const path = join(turnDownloadDir, name);
          const st = await stat(path).catch(() => null);
          if (!st?.isFile() || !st.size) continue;
          // Windows Chromium can place a browser package named downloads.htm
          // here. Do not mistake it for the result of a native file-card click.
          if (!expected && /^downloads\.htm$/i.test(name)) {
            const file = await open(path, 'r').catch(() => null);
            if (!file) continue;
            try {
              const header = Buffer.alloc(4);
              await file.read(header, 0, 4, 0);
              if (header.toString('ascii') === 'Cr24') continue;
            } catch { continue; }
            finally { await file.close(); }
          }
          files.push({ path, size: st.size, mtime: st.mtimeMs });
        }
        if (completed.length && files.length === 1) return files[0].path;
        // Some Chromium builds do not send download events on the page WebSocket.
        // Accept only one stable file, never guess among unrelated new entries.
        const snapshot = files.length ? JSON.stringify(files) : '';
        if (snapshot && snapshot === previous) return files.length === 1 ? files[0].path : null;
        previous = snapshot;
      }
      return null;
    } finally {
      unlisten();
    }
  }

  async function extractFile(att, setStage) {
    setStage('file_control');
    const before = new Set(await readdir(turnDownloadDir));
    let opened = false;
    try {
      const path = await waitDownloadFile(before, async () => {
        const triggered = await triggerMuseFileDownload(page, att, baseUserCount, signal, () => {
          opened = true;
          setStage('file_editor');
        });
        if (triggered) setStage('file_download');
        return triggered;
      });
      if (!path) return null;
      setStage('file_read');
      let name = referenceFileName(basename(path));
      // Muse sometimes suggests a bare download id. Its card id encodes the original path.
      const encoded = /^hatch-chat-file-card-((?:[0-9a-f]{2}){1,2048})$/i.exec(att.fileCard);
      if (encoded && (!extname(name) || /^(?:download|attachment)(?:\.txt|\.bin)$/i.test(name))) {
        const original = referenceFileName(Buffer.from(encoded[1], 'hex').toString('utf8'));
        if (extname(original)) name = original;
      }
      const hash = createHash('sha256');
      let head = Buffer.alloc(0);
      for await (const chunk of createReadStream(path, { signal })) {
        if (head.length < 512) head = Buffer.concat([head, chunk.subarray(0, 512 - head.length)]);
        hash.update(chunk);
      }
      // A file card can also contain an image or video. Keep normal media quota rules.
      const mime = sniffAttachmentMime(head);
      const isMedia = mime?.startsWith('video/') || mime?.startsWith('image/');
      const tempPath = join(turnDownloadDir, randomUUID() + (isMedia ? MIME_TO_EXT[mime] : '.bin'));
      await rename(path, tempPath);
      return {
        tempPath, name, type: isMedia ? mime.split('/')[0] : 'document',
        mime: isMedia ? mime : 'application/octet-stream', sha256: hash.digest('hex')
      };
    } finally {
      if (opened) {
        await page.js('document.querySelector(\'[data-testid="hatch-file-editor-close"]\')?.click()');
        for (let i = 0; i < 15 && await page.js('!!document.querySelector(\'[data-testid="hatch-file-editor"]\')'); i++) await delay(100);
      }
    }
  }

  async function extractSingleMedia(att, isVideo, setStage) {
    setStage(att.previewVideo ? 'video_preview' : 'media_source');
    let selectedSrc = (isVideo ? att.vSrc : null) || att.src || '';
    let outW = Number(att.w || 0) || null;
    let outH = Number(att.h || 0) || null;
    let domDuration = Number.isFinite(att.dur) && att.dur > 0 ? att.dur : null;
    let viewerOpened = false;
    let markedPreexistingDialogs = false;

    if (!isVideo && att.src && Math.max(outW || 0, outH || 0) < 1000) {
      const openedRaw = await page.js(`(function(src){
        var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
        var excludedSel = 'aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]';
        var allImgs = [...scope.querySelectorAll('img')].filter(function(m){
          return !m.closest(excludedSel) && (m.currentSrc || m.src || '') === src;
        });
        var img = allImgs.find(function(m){ return !m.closest('[data-luma-baseline="1"]') && !m.hasAttribute('data-luma-baseline'); }) || allImgs[0];
        if (!img) return JSON.stringify({ status: 'no-thumb' });
        var box = img.closest('[data-testid^="hatch-chat-attachment-presentation-"]');
        var b = img.closest('button,[role=button]');
        if (!b || !box || !box.contains(b)) return JSON.stringify({ status: 'no-btn' });
        var attrNames = ['data-attachment-id', 'data-media-id', 'data-asset-id', 'data-image-id', 'data-file-id'];
        var attrIds = [];
        [b, box, img].forEach(function(node){
          attrNames.forEach(function(k){
            var v = (node.getAttribute(k) || '').trim();
            if (v && attrIds.indexOf(v) < 0) attrIds.push(v);
          });
        });
        var controlsIds = [b.getAttribute('aria-controls'), b.getAttribute('aria-owns'), box.getAttribute('aria-controls')]
          .filter(Boolean)
          .flatMap(function(v){ return String(v).trim().split(/\\s+/); })
          .filter(Boolean);
        var hints = {
          controlsIds: Array.from(new Set(controlsIds)),
          attrIds: attrIds,
          alt: (img.getAttribute('alt') || b.getAttribute('aria-label') || '').trim(),
          src: src
        };
        document.querySelectorAll('[role="dialog"],[aria-modal="true"]').forEach(function(d){
          d.setAttribute('data-luma-preexisting-dialog', '1');
        });
        b.click();
        return JSON.stringify({ status: 'clicked', hints: hints });
      })(${JSON.stringify(att.src)})`).catch(() => '');
      const openedInfo = openedRaw ? (() => { try { return JSON.parse(openedRaw); } catch { return null; } })() : null;

      if (openedInfo?.status === 'clicked') {
        markedPreexistingDialogs = true;
        let best = null;
        let stable = 0;
        let ambiguousCount = 0;
        let sawAmbiguous = false;
        let firstUnmatchedAt = 0;
        const deadline = Date.now() + 18_000;
        while (Date.now() < deadline) {
          if (signal?.aborted) throw new MuseCancelledError();
          await verifyThread?.();
          await guardFn?.();
          await delay(450);
          await verifyThread?.();
          await guardFn?.();
          const raw = await page.js(`(function(src, minW, excluded, hints){
            var skip = new Set(excluded);
            var rawDialogs = Array.from(document.querySelectorAll('[role="dialog"]:not([data-luma-preexisting-dialog]),[aria-modal="true"]:not([data-luma-preexisting-dialog])'))
              .filter(function(d){
                if (d.closest('[hidden],[inert],[aria-hidden="true"],aside,nav,[role="navigation"],header,footer')) return false;
                if (!d.getClientRects().length || getComputedStyle(d).visibility === 'hidden') return false;
                return true;
              });
            var dialogs = rawDialogs.filter(function(d){
              return !rawDialogs.some(function(other){ return other !== d && other.contains(d); });
            });
            if (!dialogs.length) return JSON.stringify({ hasDialog: false, best: null, ambiguous: false, waitingForBound: false, sawUnmatchedDialog: false });
            function urlStem(u) {
              try {
                var p = new URL(u, location.href).pathname || '';
                var base = p.split('/').filter(Boolean).pop() || '';
                base = base.replace(/\\.[a-z0-9]{2,5}$/i, '').replace(/[_-]?(?:thumb|thumbnail|small|sm|preview|mini|w\\d+|h\\d+|\\d+x\\d+)$/i, '');
                return base.length >= 4 && !/^(?:image|img|photo|file|media|preview|asset|output)$/i.test(base) ? base.toLowerCase() : '';
              } catch (e) {
                return '';
              }
            }
            var genericAltRe = /^(?:image|img|photo|picture|preview|thumbnail|view|open|close|图片|图像|预览|缩略图|查看大图|查看)$/i;
            var hintAlt = hints && hints.alt && hints.alt.length >= 3 && !genericAltRe.test(hints.alt) ? hints.alt.toLowerCase() : '';
            var hintStem = hints && hints.src ? urlStem(hints.src) : '';
            var controlsIds = Array.isArray(hints?.controlsIds) ? hints.controlsIds : [];
            var attrIds = Array.isArray(hints?.attrIds) ? hints.attrIds : [];
            var attrNames = ['data-attachment-id', 'data-media-id', 'data-asset-id', 'data-image-id', 'data-file-id'];
            function imageIdentity(node, dialog) {
              var matched = false;
              for (var cur = node; cur; cur = cur.parentElement) {
                if (cur.matches('[aria-current="false"],[aria-selected="false"],[data-active="false"],[data-selected="false"]')) return -1;
                for (var ai = 0; ai < attrNames.length && attrIds.length; ai++) {
                  var v = (cur.getAttribute(attrNames[ai]) || '').trim();
                  if (!v) continue;
                  if (attrIds.indexOf(v) < 0) return -1;
                  if (cur !== dialog) matched = true;
                }
                if (cur === dialog) break;
              }
              return matched ? 1 : 0;
            }
            function nodeIsSelected(node, stopAt) {
              var cur = node;
              while (cur && cur !== stopAt) {
                if (cur.getAttribute) {
                  if (cur.getAttribute('aria-current') === 'true' ||
                      cur.getAttribute('aria-selected') === 'true' ||
                      cur.getAttribute('data-active') === 'true' ||
                      cur.getAttribute('data-selected') === 'true') {
                    return true;
                  }
                }
                cur = cur.parentElement;
              }
              return false;
            }
            function hasStrongMatch(dlg) {
              if (controlsIds.length && dlg.id && controlsIds.indexOf(dlg.id) >= 0) return true;
              if (attrIds.length) {
                for (var ai = 0; ai < attrNames.length; ai++) {
                  var k = attrNames[ai];
                  var selfVal = (dlg.getAttribute(k) || '').trim();
                  if (selfVal && attrIds.indexOf(selfVal) >= 0) return true;
                  var els = dlg.querySelectorAll('[' + k + ']');
                  for (var ei = 0; ei < els.length; ei++) {
                    var v = (els[ei].getAttribute(k) || '').trim();
                    if (v && attrIds.indexOf(v) >= 0) return true;
                  }
                }
              }
              return false;
            }
            function hasContentMatch(dlg) {
              var imgs = Array.from(dlg.querySelectorAll('img'));
              if (imgs.some(function(m){ return (m.currentSrc || m.src || '') === src; })) return true;
              if (hintStem && imgs.some(function(m){ return urlStem(m.currentSrc || m.src || '') === hintStem; })) return true;
              if (hintAlt) {
                var dlgLabel = (dlg.getAttribute('aria-label') || '').trim().toLowerCase();
                if (dlgLabel && dlgLabel.indexOf(hintAlt) >= 0) return true;
                if (imgs.some(function(m){
                  var a = (m.getAttribute('alt') || '').trim().toLowerCase();
                  return a && a === hintAlt;
                })) return true;
              }
              return false;
            }
            var hasExplicitBinding = controlsIds.length > 0 || attrIds.length > 0;
            var targetDialog = null;
            if (hasExplicitBinding) {
              var strongMatches = dialogs.filter(hasStrongMatch);
              if (strongMatches.length === 1) {
                targetDialog = strongMatches[0];
              } else if (strongMatches.length > 1) {
                return JSON.stringify({ hasDialog: true, best: null, ambiguous: true, waitingForBound: false, sawUnmatchedDialog: true });
              } else {
                // Explicit control/attachment binding exists, but the bound dialog is not mounted yet.
                return JSON.stringify({ hasDialog: false, best: null, ambiguous: false, waitingForBound: true, sawUnmatchedDialog: true });
              }
            } else if (dialogs.length === 1) {
              targetDialog = dialogs[0];
            } else {
              var contentMatches = dialogs.filter(hasContentMatch);
              if (contentMatches.length === 1) {
                targetDialog = contentMatches[0];
              } else {
                return JSON.stringify({ hasDialog: true, best: null, ambiguous: true, waitingForBound: false, sawUnmatchedDialog: true });
              }
            }
            var candidatesBySrc = new Map();
            targetDialog.querySelectorAll('img').forEach(function(m){
              var s = m.currentSrc || m.src || '';
              if (m.closest('[hidden],[inert],[aria-hidden="true"],[data-testid^="hatch-chat-attachment-presentation-"]')) return;
              var identity = imageIdentity(m, targetDialog);
              if (identity < 0) return;
              var ready = s && s !== src && !skip.has(s) && m.complete && m.naturalWidth > minW &&
                m.getClientRects().length && getComputedStyle(m).visibility !== 'hidden';
              var area = m.naturalWidth * m.naturalHeight;
              var info = {
                el: m,
                src: s,
                w: m.naturalWidth,
                h: m.naturalHeight,
                area: area,
                ready: Boolean(ready),
                attrMatch: identity > 0,
                selectedMatch: nodeIsSelected(m, targetDialog),
                stemMatch: Boolean(hintStem && urlStem(s) === hintStem),
                altMatch: Boolean(hintAlt && (m.getAttribute('alt') || '').trim().toLowerCase() === hintAlt)
              };
              // 不让加载较快的邻图抢占尚未就绪的目标位置。
              var key = ready ? s : m;
              var prev = candidatesBySrc.get(key);
              if (!prev || area > prev.area || (info.attrMatch && !prev.attrMatch) || (info.selectedMatch && !prev.selectedMatch)) {
                candidatesBySrc.set(key, info);
              }
            });
            var candidates = Array.from(candidatesBySrc.values());
            if (!candidates.length) {
              return JSON.stringify({ hasDialog: true, best: null, ambiguous: false, waitingForBound: false, sawUnmatchedDialog: false });
            }
            var chosen = null;
            if (candidates.length === 1) {
              chosen = candidates[0];
            } else {
              var byAttr = candidates.filter(function(c){ return c.attrMatch; });
              if (byAttr.length === 1) chosen = byAttr[0];
              if (!chosen) {
                var bySel = candidates.filter(function(c){ return c.selectedMatch; });
                if (bySel.length === 1) chosen = bySel[0];
              }
              if (!chosen) {
                var byAffinity = candidates.filter(function(c){ return c.stemMatch || c.altMatch; });
                if (byAffinity.length === 1) chosen = byAffinity[0];
              }
              if (!chosen) {
                return JSON.stringify({ hasDialog: true, best: null, ambiguous: true, waitingForBound: false, sawUnmatchedDialog: false });
              }
            }
            return JSON.stringify({
              hasDialog: true,
              best: chosen.ready ? { src: chosen.src, w: chosen.w, h: chosen.h, area: chosen.area } : null,
              ambiguous: false,
              waitingForBound: false,
              sawUnmatchedDialog: false
            });
          })(${JSON.stringify(att.src)}, ${outW || 0}, ${JSON.stringify([...viewerSrcSet])}, ${JSON.stringify(openedInfo.hints || null)})`).catch(() => '');
          const parsed = raw ? JSON.parse(raw) : null;
          if (parsed?.hasDialog) viewerOpened = true;
          if (parsed?.waitingForBound) {
            if (parsed.sawUnmatchedDialog && !firstUnmatchedAt) firstUnmatchedAt = Date.now();
            best = null;
            stable = 0;
            if (firstUnmatchedAt && Date.now() - firstUnmatchedAt >= 3500) {
              sawAmbiguous = true;
              break;
            }
            continue;
          }
          if (parsed?.ambiguous) {
            sawAmbiguous = true;
            ambiguousCount++;
            best = null;
            stable = 0;
            if (ambiguousCount >= 2) break;
            continue;
          }
          ambiguousCount = 0;
          const cur = parsed?.best || null;
          if (!cur) {
            best = null;
            stable = 0;
            if (viewerOpened && !firstUnmatchedAt) firstUnmatchedAt = Date.now();
            if (firstUnmatchedAt && Date.now() - firstUnmatchedAt >= 5000) break;
            continue;
          }
          firstUnmatchedAt = 0;
          if (best && cur.src === best.src) stable++;
          else { best = cur; stable = 0; }
          if (stable >= 2) break;
        }
        if (stable < 2 && (viewerOpened || sawAmbiguous || firstUnmatchedAt || openedInfo.hints?.controlsIds?.length || openedInfo.hints?.attrIds?.length)) {
          if (markedPreexistingDialogs) {
            await page.js('document.querySelectorAll("[data-luma-preexisting-dialog]").forEach(function(d){ d.removeAttribute("data-luma-preexisting-dialog"); })').catch(() => {});
          }
          if (viewerOpened) {
            await page.js(`(function(){
              var t = document.activeElement || document.body;
              t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
            })()`).catch(() => {});
          }
          return null;
        }
        if (best?.src) {
          selectedSrc = best.src;
          outW = best.w;
          outH = best.h;
          viewerSrcSet.add(best.src);
        }
      }
    }

    try {
      // Muse mounts the actual video only while this card's viewer is open.
      if (att.previewVideo) {
        viewerOpened = await page.js(`((index, poster) => {
          if (document.querySelector('[role=dialog],[aria-modal=true]')) return false;
          const scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
          const card = document.querySelectorAll('[data-hatch-video-wrapper]')[index];
          if (!card || !scope.contains(card) || card.closest('[data-luma-baseline],aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]')) return false;
          const img = card.querySelector('img');
          if ((img?.currentSrc || img?.src || card.dataset.hatchVideoPoster) !== poster) return false;
          card.click();
          return true;
        })(${att.previewIndex}, ${JSON.stringify(att.src)})`);
        if (!viewerOpened) return null;
        selectedSrc = '';
        let retry = null;
        let deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          if (signal?.aborted) throw new MuseCancelledError();
          const video = await page.js(`(retry => {
            const rawDialogs = Array.from(document.querySelectorAll('[role=dialog],[aria-modal=true]'))
              .filter(d => !d.closest('[hidden],[inert],[aria-hidden="true"],aside,nav,[role="navigation"],header,footer') && d.getClientRects().length > 0 && getComputedStyle(d).visibility !== 'hidden');
            const dialogs = rawDialogs.filter(d => !rawDialogs.some(other => other !== d && other.contains(d)));
            if (dialogs.length > 1) return { ambiguous: true };
            const dialog = dialogs[0] || null;
            const v = dialog?.querySelector('video');
            if (retry) {
              const selected = Array.from(dialog?.querySelectorAll('button[aria-label]') || [])
                .filter(b => /^(View |查看|檢視)/i.test(b.ariaLabel))[retry.index];
              if (selected?.ariaLabel !== retry.label || selected.ariaCurrent !== 'true' ||
                  !v || (v.currentSrc || v.src) === retry.neighbor) return null;
            }
            if (v?.error) return { failed: true };
            if (!v || !v.readyState || !v.videoWidth) return null;
            return { src: v.currentSrc || v.src, w: v.videoWidth, h: v.videoHeight, dur: v.duration };
          })(${JSON.stringify(retry)})`);
          if (video?.ambiguous) return null;
          if (video?.failed && !retry) {
            retry = await reloadMuseVideoPreview(page);
            if (!retry) return null;
            deadline = Date.now() + 45_000;
          }
          if (video?.src) {
            selectedSrc = video.src;
            outW = video.w;
            outH = video.h;
            domDuration = Number.isFinite(video.dur) && video.dur > 0 ? video.dur : null;
            break;
          }
          await delay(250);
        }
      }
      if (!selectedSrc) return null;
      await verifyThread?.();
      await guardFn?.();
      // Check blob size in-page before base64 encoding; large images & all videos use native Chromium downloads.
      if (!isVideo) {
        const probeRaw = await page.js(`(async function(src, maxBytes){
          try {
            var r = await fetch(src);
            if (!r.ok) return JSON.stringify({ ok: false });
            var b = await r.blob();
            if (b.size > maxBytes) return JSON.stringify({ ok: false, tooLarge: true });
            var ab = await b.arrayBuffer();
            var bytes = new Uint8Array(ab);
            var s = '';
            for (var i = 0; i < bytes.length; i += 65536) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 65536));
            return JSON.stringify({ ok: true, mime: b.type || '', b64: btoa(s) });
          } catch (e) {
            return JSON.stringify({ ok: false });
          }
        })(${JSON.stringify(selectedSrc)}, ${SMALL_EXTRACT_LIMIT})`, { awaitPromise: true, timeoutMs: 60_000 }).catch(() => '');

        const info = probeRaw ? JSON.parse(probeRaw) : null;
        if (info?.ok && info.b64) {
          const buf = Buffer.from(info.b64, 'base64');
          const sniffed = sniffAttachmentMime(buf.subarray(0, 512), selectedSrc, info.mime);
          if (!sniffed?.startsWith('image/')) return null;
          const sha256 = createHash('sha256').update(buf).digest('hex');
          const ext = MIME_TO_EXT[sniffed] || '.png';
          const tempPath = join(turnDownloadDir, `${randomUUID()}${ext}`);
          await writeFile(tempPath, buf, { mode: 0o600 });
          return { tempPath, mime: sniffed, name: `muse-image${ext}`, width: outW, height: outH, sha256 };
        }
      }

      setStage('media_download');
      const beforeFiles = new Set(await readdir(turnDownloadDir).catch(() => []));
      const anchorName = randomUUID();
      const downloadedPath = await waitDownloadFile(beforeFiles, async () => {
        const action = await page.js(`(function(src, fallbackSrc){
          var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
          var excludedSel = 'aside,nav,[role="navigation"],header,footer,form,[class*=chat-user-bubble],[class*="group/msg"]';
          var allMedia = [...scope.querySelectorAll('img,video')].filter(function(m){
            return !m.closest(excludedSel) && (m.currentSrc || m.src || '') === fallbackSrc;
          });
          var media = allMedia.find(function(m){ return !m.closest('[data-luma-baseline="1"]') && !m.hasAttribute('data-luma-baseline'); }) || allMedia[0];
          var node = media && media.closest('[data-testid^="hatch-chat-attachment-presentation-"]');
          if (node) {
            var wrap = node.closest('[class*="group/widget-presentation"]') || node;
            var btn = [...wrap.querySelectorAll('button,[role=button]')].find(function(x){
              return /下载|保存|download/i.test(x.getAttribute('aria-label') || '');
            });
            if (btn) { btn.click(); return 'button'; }
          }
          var a = document.createElement('a');
          a.href = src;
          a.download = '${anchorName}';
          document.body.appendChild(a);
          a.click();
          a.remove();
          return 'anchor';
        })(${JSON.stringify(selectedSrc)}, ${JSON.stringify(att.previewVideo ? selectedSrc : att.src || selectedSrc)})`);
        return action === 'anchor' ? { anchorName, source: selectedSrc } : action === 'button';
      });
      if (!downloadedPath) return null;
      setStage('media_validation');
      const hash = createHash('sha256');
      let head = Buffer.alloc(0);
      for await (const chunk of createReadStream(downloadedPath, { signal })) {
        if (head.length < 512) head = Buffer.concat([head, chunk.subarray(0, 512 - head.length)]);
        hash.update(chunk);
      }
      const sha256 = hash.digest('hex');
      const sniffed = sniffAttachmentMime(head, downloadedPath);
      if (!sniffed?.startsWith(isVideo ? 'video/' : 'image/')) return null;
      let duration = null;
      if (isVideo) {
        const fileDuration = await readVideoDuration(downloadedPath, sniffed);
        duration = fileDuration ?? domDuration;
      }
      return {
        tempPath: downloadedPath,
        mime: sniffed,
        name: `muse-${isVideo ? 'video' : 'image'}${MIME_TO_EXT[sniffed] || (isVideo ? '.mp4' : '.png')}`,
        width: outW,
        height: outH,
        duration,
        sha256
      };
    } finally {
      if (viewerOpened) {
        await page.js(`(function(){
          var t = document.activeElement || document.body;
          ['keydown','keyup'].forEach(function(k){
            t.dispatchEvent(new KeyboardEvent(k, { key:'Escape', code:'Escape', keyCode:27, which:27, bubbles:true, cancelable:true }));
          });
        })()`).catch(() => {});
        const closeDeadline = Date.now() + 3000;
        while (Date.now() < closeDeadline) {
          const open = await page.js("!!document.querySelector('[role=dialog]:not([data-luma-preexisting-dialog]),[aria-modal=true]:not([data-luma-preexisting-dialog])')").catch(() => false);
          if (!open) break;
          await delay(150);
        }
      }
      if (markedPreexistingDialogs) {
        await page.js(`document.querySelectorAll('[data-luma-preexisting-dialog]').forEach(function(d){ d.removeAttribute('data-luma-preexisting-dialog'); })`).catch(() => {});
      }
    }
  }

  const viewerSrcSet = new Set();
  const media = [];
  const deliveredMediaByHash = new Map();
  let missing = 0;
  let missingVideo = 0;
  const missingByStage = {};
  const isFatalExtractError = err => ['thread_mismatch', 'pending_approval', 'generating', 'guard_check_failed'].includes(err?.code);
  const cleanupExtracted = async () => {
    await Promise.all(media.map(item => item?.tempPath ? unlink(item.tempPath).catch(() => {}) : null));
  };
  for (const att of finalAtts) {
    if (signal?.aborted) {
      await cleanupExtracted();
      throw new MuseCancelledError();
    }
    try {
      await verifyThread?.();
      await guardFn?.();
    } catch (err) {
      await cleanupExtracted();
      throw err;
    }
    const isVideo = Boolean(att.previewVideo || att.hasVideo || att.vSrc || /\.(mp4|webm|mov)$/i.test(att.src || ''));
    let stage = 'media_source';
    const setStage = value => { stage = value; };
    let extracted;
    try {
      extracted = att.fileCard ? await extractFile(att, setStage) : await extractSingleMedia(att, isVideo, setStage);
    } catch (error) {
      if (signal?.aborted || error instanceof MuseCancelledError) {
        await cleanupExtracted();
        throw new MuseCancelledError();
      }
      if (isFatalExtractError(error)) {
        await cleanupExtracted();
        throw error;
      }
      // Keep the rest of the reply; do not retain the exception or any URL.
    }
    if (!extracted) {
      missing++;
      if (isVideo) missingVideo++;
      missingByStage[stage] = (missingByStage[stage] || 0) + 1;
      continue;
    }
    try {
      await verifyThread?.();
      await guardFn?.();
    } catch (err) {
      if (extracted?.tempPath) await unlink(extracted.tempPath).catch(() => {});
      await cleanupExtracted();
      throw err;
    }
    const isGenerationMedia = /^(?:image|video)\//.test(extracted.mime);
    if (uploadHashes.has(extracted.sha256) || knownHashSet.has(extracted.sha256)) {
      await unlink(extracted.tempPath);
      continue;
    }
    if (isGenerationMedia) {
      const prior = deliveredMediaByHash.get(extracted.sha256);
      if (prior) {
        // Keep one playable item, with any additional player metadata.
        prior.width ??= extracted.width;
        prior.height ??= extracted.height;
        prior.duration ??= extracted.duration;
        await unlink(extracted.tempPath).catch(() => {});
        continue;
      }
      deliveredMediaByHash.set(extracted.sha256, extracted);
    }
    media.push(extracted);
  }
  try {
    await verifyThread?.();
    await guardFn?.();
  } catch (err) {
    await cleanupExtracted();
    throw err;
  }
  return { media, missing, missingVideo, missingByStage };
}
