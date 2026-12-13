import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectCdp } from './muse-cdp.mjs';
import { MuseAuthError } from './muse-accounts.mjs';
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
  function __findSendButton() {
    function visible(e) {
      return e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
    }
    var ta = document.activeElement;
    if (!ta || !ta.matches('textarea') || !visible(ta)) {
      ta = Array.from(document.querySelectorAll('textarea')).find(visible);
    }
    if (!ta) return null;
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

const CLICK_SEND_JS = `(function(){${SEND_BUTTON_FN}
  var b = __findSendButton();
  if (!b) return 'no-button';
  if (b.disabled || b.matches(':disabled') || b.getAttribute('aria-disabled') === 'true' || b.closest('[inert]')) return 'disabled';
  b.click();
  return 'clicked';
})()`;

const SCROLL_BOTTOM_JS = `(function(){
  var els = [...document.querySelectorAll('*')].filter(function(e){
    var s = getComputedStyle(e);
    return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 100;
  });
  els.sort(function(a,b){ return b.scrollHeight - a.scrollHeight; });
  if (els[0]) els[0].scrollTop = els[0].scrollHeight;
  var s = document.scrollingElement || document.body;
  if (s) s.scrollTop = s.scrollHeight;
  var el = document.querySelector('textarea');
  if (el) el.scrollIntoView({ block: 'end' });
  return 1;
})()`;

const MARK_BASELINE_JS = `(function(){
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

const FILE_CARDS_JS = `
  function fileCards(container) {
    var cards = Array.from(container.querySelectorAll('[data-testid^="hatch-chat-file-card-"]'));
    return cards.length ? cards : Array.from(container.querySelectorAll('a[download],button[aria-label^="Download" i],button[aria-label^="下载"]'));
  }
  function fileCardKey(card) {
    return card.dataset.testid || card.href || card.download || card.innerText || card.ariaLabel;
  }
`;

const ATTACHMENTS_JS = `(function(baseUserCount){
  ${TURN_SCOPE_JS}
  ${FILE_CARDS_JS}
  var list = []; var seen = new Set();
  function addEl(el, tid, previewIndex) {
    if (!el || seen.has(el)) return;
    seen.add(el);
    if (el.hasAttribute('data-luma-baseline') || el.closest('[data-luma-baseline="1"]')) return;
    if (el.closest('form, [class*=chat-user-bubble], [class*="group/msg"]')) return;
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
  document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').forEach(function(a){
    var tid = a.getAttribute('data-testid');
    if (tid === 'hatch-chat-attachment-presentation-file') {
      if (!scope.contains(a) || !afterUser(a) || a.closest('[data-luma-baseline],form,[class*=chat-user-bubble],[class*="group/msg"]')) return;
      fileCards(a).forEach(function(card){
        var key = fileCardKey(card);
        if (!key || seen.has(key)) return;
        seen.add(key);
        list.push({ tid: tid, fileCard: key });
      });
      return;
    }
    var cards = a.querySelectorAll('[data-hatch-video-wrapper]');
    if (cards.length) {
      cards.forEach(function(card){ addEl(card, tid, wrappers.indexOf(card)); });
    } else addEl(a, tid);
  });
  document.querySelectorAll('div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video').forEach(function(m){
    if (m.closest('[data-testid="hatch-chat-attachment-presentation-file"],[data-hatch-video-wrapper]')) return;
    var s = m.currentSrc || m.src || '';
    if (s && !s.includes('avatar') && !s.includes('emoji')) addEl(m.parentElement || m, 'agent-media');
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

// The status panel has its own "Stop task" buttons, even during an idle chat.
const STOP_BUTTON_JS = `(() => {
  const buttons = document.querySelectorAll('[data-testid="hatch-composer-stop-button"],button[aria-label*="Stop" i],button[aria-label*="停止"]');
  return [...buttons].find(b => {
    if (b.closest('[data-hatch-status-panel-card],aside,nav,[role="navigation"],[role="log"],[role="dialog"],[inert]')) return false;
    if (!b.getClientRects().length || getComputedStyle(b).visibility === 'hidden' || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
    return b.dataset.testid === 'hatch-composer-stop-button'
      || /^(?:stop(?: generation| generating| response)?|停止(?:生成|回复|回覆)?)$/i.test((b.ariaLabel || '').trim());
  });
})()`;

const POLL_STATE_JS = `(function(baseAgentCount, baseUserCount){
  ${TURN_SCOPE_JS}
  ${FILE_CARDS_JS}
  var bs = [].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
    .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || ''); });
  function ser(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    var tag = node.tagName.toLowerCase();
    if (tag === 'button' || tag === 'svg' || tag === 'video' || tag === 'img') return '';
    if (node.closest && node.closest('[data-testid^="hatch-chat-attachment-presentation-"]')) return '';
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
      var href = node.getAttribute('href') || '';
      if (/^https?:/i.test(href)) return '[' + (inner.trim() || href) + '](' + href + ')';
      return inner;
    }
    if (tag === 'strong' || tag === 'b') return inner.trim() ? '**' + inner.trim() + '**' : '';
    if (tag === 'em' || tag === 'i') return inner.trim() ? '*' + inner.trim() + '*' : '';
    if (tag === 'li') return '- ' + inner.trim() + '\\n';
    if (tag === 'p' || tag === 'div' || tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'blockquote') {
      return inner.trim() ? inner.trim() + '\\n\\n' : '';
    }
    return inner;
  }
  var newBubbles = turnAnchor ? bs.filter(afterUser) : bs.slice(baseAgentCount);
  newBubbles = newBubbles.filter(function(b){ return !b.hasAttribute('data-luma-baseline'); });
  var fileSelector = '[data-testid="hatch-chat-attachment-presentation-file"]';
  var files = Array.from(scope.querySelectorAll(fileSelector)).filter(function(el){
    return !fileCards(el).length && afterUser(el) && !el.closest('[data-luma-baseline],form,[class*=chat-user-bubble],[class*="group/msg"]');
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
  var hasStop = !!${STOP_BUTTON_JS};
  var tail = document.body ? (document.body.innerText || '').slice(-1200) : '';
  return JSON.stringify({
    totalBubbles: bs.length,
    text: text,
    hasStop: hasStop,
    tail: tail,
    path: location.pathname || '',
    href: location.href || ''
  });
})`;

function mediaStatusPending(text) {
  if (!text) return false;
  if (/(?:未|没(?:有)?|无法|不能|未能)[^。！？!?\n]{0,16}(?:生成|制作|提供|完成)|(?:生成|制作|渲染|处理)[^。！？!?\n]{0,12}(?:失败|未成功)/i.test(text)) {
    return false;
  }
  return /\.(?:webp|png|jpe?g|mp4|webm)|imagine_media|deliverable|generated\s+.*image|verified\s+generated|artifact|^(?:已(?:经)?(?:成功)?生成|生成好了|生成完毕|已完成|做好了)(?:[，。！\s]|$)|(?:视频|影片|短片|图片|图像)[^。！？!?\n]{0,40}(?:已(?:经)?(?:成功)?生成|生成(?:成功|好了|完毕|完成)|已(?:经)?完成|做好了)|\b(?:video|clip|image|picture|animation)\b[^.\n]{0,60}\b(?:generated|created|rendered|completed|ready)\b/i.test(text);
}

function pickExt(mime, url, isVideo) {
  const m = String(mime || '').toLowerCase();
  for (const [key, ext] of [['mp4', '.mp4'], ['webm', '.webm'], ['png', '.png'], ['jpeg', '.jpg'], ['jpg', '.jpg'], ['webp', '.webp'], ['gif', '.gif']]) {
    if (m.includes(key)) return ext;
  }
  for (const ext of ['.mp4', '.webm', '.png', '.jpg', '.webp', '.gif']) {
    if (String(url || '').toLowerCase().includes(ext)) return ext;
  }
  return isVideo ? '.mp4' : '.png';
}

export async function waitForMuseReply(page, {
  threadUrl, baselineSrcs, baseUserCount, baseAgentCount, timeoutMs, signal, onProgress
}) {
  const deadline = Date.now() + timeoutMs;
  const startAt = Date.now();
  let capturedThreadUrl = threadUrl || '';
  let lastText = '';
  let stableCount = 0;
  let lastSnapshotKey = '';
  let mediaGraceDeadline = 0;
  let resent = false;
  let finalAtts = null;
  let totalBubbles = baseAgentCount;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await page.js(`${STOP_BUTTON_JS}?.click()`).catch(() => {});
      await delay(500);
      throw new MuseCancelledError();
    }

    await delay(250);
    await page.js(SCROLL_BOTTOM_JS).catch(() => {});
    const state = await page.js(`${POLL_STATE_JS}(${baseAgentCount}, ${baseUserCount})`).catch(() => null);
    const attachments = await page.js(`${ATTACHMENTS_JS}(${baseUserCount})`).catch(() => null);
    if (!state || !attachments) {
      stableCount = 0;
      continue;
    }
    const st = JSON.parse(state);
    const atts = JSON.parse(attachments);
    totalBubbles = Number(st.totalBubbles || baseAgentCount);

    if (!capturedThreadUrl && /^\/thread\/(?!new(?:\/|$))[^/?#]+/.test(st.path || '')) {
      capturedThreadUrl = st.href.split('#')[0];
      onProgress?.({ threadUrl: capturedThreadUrl });
    }

    const curText = st.text || '';
    // A file-only reply may lose its placeholder once the download control mounts.
    if (curText !== lastText && (curText || atts.some(a => a.fileCard))) {
      lastText = curText;
      onProgress?.({ stage: 'streaming', text: curText });
    }

    const tail = st.tail || '';
    if (QUOTA_EXHAUSTED_RE.test(tail) || QUOTA_EXHAUSTED_RE.test(curText)) {
      throw new MuseQuotaExhaustedError();
    }
    const elapsed = Date.now() - startAt;
    if (elapsed > 25_000 && totalBubbles === baseAgentCount) {
      const taLen = Number(await page.js("(document.querySelector('textarea')||{value:''}).value.length").catch(() => 0));
      if (taLen > 0 && !resent) {
        resent = true;
        await page.js(CLICK_SEND_JS).catch(() => {});
      } else if (taLen > 0 && elapsed > 60_000) {
        throw new MuseGenerationError('提示词未成功发送至 Muse，请重试。');
      }
    }
    if (elapsed > 30_000 && totalBubbles === baseAgentCount && /Still sending|Delivery not confirmed|正在发送|未确认送达/i.test(tail)) {
      throw new MuseGatewayError('Muse 云端工作区响应超时 (Still sending)。');
    }

    const newAtts = filterNewAttachments(atts, baselineSrcs);
    const pendingVideo = atts.some(a =>
      (a.tid || '').toLowerCase().includes('video') && !a.vSrc && !baselineSrcs.has(a.src || '') && !newAtts.includes(a)
    );

    const snapKey = JSON.stringify([totalBubbles, curText, st.hasStop, pendingVideo, newAtts.map(a => a.fileCard || a.vSrc || a.src)]);
    if (snapKey === lastSnapshotKey) stableCount++;
    else { lastSnapshotKey = snapKey; stableCount = 0; }

    const activeSignal = curText || newAtts.length > 0;
    if (activeSignal && !st.hasStop && !pendingVideo) {
      if (!newAtts.length && mediaStatusPending(curText)) {
        if (!mediaGraceDeadline) mediaGraceDeadline = Date.now() + 20_000;
        if (Date.now() < mediaGraceDeadline) continue;
      }
      if (stableCount >= 10 && Date.now() < deadline) {
        finalAtts = newAtts;
        break;
      }
    }
  }

  if (signal?.aborted) throw new MuseCancelledError();
  if (!finalAtts) {
    onProgress?.({ stage: 'timed_out', text: lastText });
    throw new MuseGenerationError('等待 Muse 完整回复超时。');
  }
  return { capturedThreadUrl, lastText, finalAtts, totalBubbles };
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
  await page.send('DOM.setFileInputFiles', { files, objectId }, 60_000);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new MuseCancelledError();
    if (Number(await page.js(ATTACHED_COUNT_JS)) >= files.length) return;
    await delay(250);
  }
  throw new MuseGenerationError('Muse 未确认接收全部参考文件，请检查格式和大小。本轮消息未发送。');
}

export function createMuseEngine(storageRoot) {
  const museDir = join(storageRoot, 'muse');
  const homeDir = join(museDir, 'home');
  const profileDir = join(museDir, 'profile');
  const downloadsDir = join(museDir, 'downloads');

  let spawnedProc = null;
  let browserCdp = null;
  let startPromise = null;
  let closing = false;
  const activeContexts = new Set();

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
      const binary = findChromiumBinary();
      const args = [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-background-networking',
        '--no-first-run',
        '--no-default-browser-check',
        '--autoplay-policy=no-user-gesture-required',
        '--window-size=1440,2400',
        `--remote-debugging-port=${Number.isInteger(debugPort) ? debugPort : 0}`,
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${profileDir}`,
        'about:blank'
      ];
      const proc = spawn(binary, args, { env, stdio: 'ignore', windowsHide: true });
      spawnedProc = proc;
      const clearBrowser = () => {
        if (spawnedProc !== proc) return;
        browserCdp?.close();
        browserCdp = null;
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
              wsUrl = `ws://127.0.0.1:${portLine.trim()}${pathLine.trim()}`;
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

  async function openIsolatedPage(turnDownloadDir) {
    const browser = await ensureBrowser();
    const explicitPort = (process.env.LUMA_MUSE_CDP_PORT || '').trim();
    let cdpPort = explicitPort;
    if (!cdpPort) {
      const raw = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
      cdpPort = raw.trim().split(/\r?\n/)[0].trim();
    }
    const ctxRes = await browser.send('Target.createBrowserContext');
    const contextId = ctxRes?.result?.browserContextId;
    if (!contextId) throw new MuseGenerationError('Chromium 未能创建独立会话上下文。');
    activeContexts.add(contextId);
    let page = null;
    try {
      const targetRes = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId });
      const targetId = targetRes?.result?.targetId;
      if (!targetId) throw new MuseGenerationError('Chromium 未能创建独立标签页。');
      page = await connectCdp(`ws://127.0.0.1:${cdpPort}/devtools/page/${targetId}`, { timeoutMs: 120_000 });
      await page.send('Network.enable');
      await page.send('Page.enable');
      await page.send('Runtime.enable');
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

  async function applyCookies(page, cookies, expiries) {
    await page.send('Network.clearBrowserCookies').catch(() => {});
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [name, value] of Object.entries(cookies || {})) {
      if (!value) continue;
      const exp = Number(expiries?.[name]);
      const expires = Number.isFinite(exp) && exp > nowSec + 3600 ? exp : nowSec + 7 * 86400;
      for (const domain of ['.muse.ai', 'muse.ai']) {
        await page.send('Network.setCookie', {
          name,
          value,
          domain,
          path: '/',
          secure: true,
          expires
        }).catch(() => {});
      }
    }
  }

  async function readCookies(page) {
    try {
      const msg = await page.send('Network.getCookies', { urls: ['https://muse.ai'] }, 15_000);
      const cookies = {};
      const expiries = {};
      for (const c of msg?.result?.cookies || []) {
        if (!c?.name || !c?.value) continue;
        cookies[c.name] = c.value;
        if (Number.isFinite(c.expires) && c.expires > 0) expiries[c.name] = Math.floor(c.expires);
      }
      return { cookies, expiries };
    } catch {
      return { cookies: {}, expiries: {} };
    }
  }

  async function waitWsReady(page, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const st = await page.js(`(function(){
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
      await delay(150);
    }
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
          return { ...rest, checkedAt: Math.floor(Date.now() / 1000) };
        }
        if (!firstFound) {
          firstFound = parsed;
          firstFoundAt = Date.now();
        } else if (Date.now() - firstFoundAt >= 600) {
          const { found: _found, ...rest } = parsed;
          return { ...rest, checkedAt: Math.floor(Date.now() / 1000) };
        }
        await delay(300);
        continue;
      }
      await delay(200);
    }
    if (firstFound) {
      const { found: _found, ...rest } = firstFound;
      return { ...rest, checkedAt: Math.floor(Date.now() / 1000) };
    }
    throw new MuseGenerationError('额度面板未读到有效用量；旧缓存未覆盖');
  }

  return {
    async deleteThread({ account, threadUrl }) {
      const target = museSideThreadUrl(threadUrl);
      if (!target) throw threadDeletionError('invalid_target');
      const { browser, contextId, page } = await openIsolatedPage();
      try {
        await applyCookies(page, account.cookies, account.cookies_exp);
        const navigation = await page.send('Page.navigate', { url: target.href }, 15_000);
        if (navigation.result?.errorText) throw new MuseGatewayError('Muse 官网会话页无法打开。');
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
        if (verification.result?.errorText) throw threadDeletionError('delete_not_verified');
        await waitForDeletionAction(page, path, 'verified', 'delete_not_verified', 20_000);
      } finally {
        await closeIsolatedPage(browser, contextId, page);
      }
    },
    async testAccount({ account }) {
      const turnDownloadDir = join(downloadsDir, `test-${randomUUID()}`);
      const { browser, contextId, page } = await openIsolatedPage(turnDownloadDir);
      try {
        await applyCookies(page, account.cookies, account.cookies_exp);
        await page.send('Page.navigate', { url: 'https://muse.ai/thread/new' });
        await waitWsReady(page, 25_000);
        let quota = null;
        let quotaError = null;
        try {
          quota = await readQuotaFromPage(page);
        } catch (err) {
          quotaError = err.message || String(err);
        }
        const { cookies, expiries } = await readCookies(page);
        return {
          ok: true,
          note: quota
            ? `浏览器进入对话输入框正常（周额度已用 ${quota.weeklyUsedPct}%）`
            : '浏览器进入对话输入框正常',
          quota,
          quotaError,
          rotatedCookies: cookies,
          rotatedExpiries: expiries
        };
      } finally {
        await closeIsolatedPage(browser, contextId, page);
        await rm(turnDownloadDir, { recursive: true, force: true });
      }
    },
    async checkQuota({ account }) {
      const turnDownloadDir = join(downloadsDir, `quota-${randomUUID()}`);
      const { browser, contextId, page } = await openIsolatedPage(turnDownloadDir);
      try {
        await applyCookies(page, account.cookies, account.cookies_exp);
        await page.send('Page.navigate', { url: 'https://muse.ai/thread/new' });
        await waitWsReady(page, 25_000);
        const quota = await readQuotaFromPage(page);
        const { cookies, expiries } = await readCookies(page);
        return { ok: true, quota, rotatedCookies: cookies, rotatedExpiries: expiries };
      } finally {
        await closeIsolatedPage(browser, contextId, page);
        await rm(turnDownloadDir, { recursive: true, force: true });
      }
    },
    async runTurn({
      account,
      threadUrl,
      expectedBubbleCount = 0,
      expectedMediaCount = 0,
      knownMediaHashes = [],
      prompt,
      attachments = [],
      timeoutMs = 480_000,
      signal,
      onProgress
    }) {
      const turnKey = randomUUID();
      const turnDownloadDir = join(downloadsDir, turnKey);
      const refsDir = join(profileDir, `refs-${turnKey}`);
      const { browser, contextId, page } = await openIsolatedPage(turnDownloadDir);
      let promptSent = false;

      try {
        await applyCookies(page, account.cookies, account.cookies_exp);
        await page.send('Page.navigate', { url: threadUrl || 'https://muse.ai/thread/new' });
        await waitWsReady(page, 30_000);

        if (!threadUrl) {
          const preBody = await page.js("document.body ? (document.body.innerText || '') : ''").catch(() => '');
          if (QUOTA_EXHAUSTED_RE.test(String(preBody || ''))) {
            throw new MuseQuotaExhaustedError();
          }
        }

        if (threadUrl) {
          const hydrateDeadline = Date.now() + 12_000;
          let lastSnap = '';
          let stableCount = 0;
          while (Date.now() < hydrateDeadline) {
            await page.js(SCROLL_BOTTOM_JS).catch(() => {});
            const snapRaw = await page.js(`(function(){
              var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
              var agentBs = [].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
                .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || ''); }).length;
              var attContainers = [].slice.call(document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]'))
                .filter(function(a){ return a.dataset.testid !== 'hatch-chat-attachment-presentation-file'
                  && !a.closest('form, [class*=chat-user-bubble], [class*="group/msg"]'); });
              var slots = attContainers.flatMap(function(a){
                var cards = Array.from(a.querySelectorAll('[data-hatch-video-wrapper]'));
                return cards.length ? cards : [a];
              });
              var loadedAtts = slots.filter(function(a){
                var m = a.querySelector('video,img');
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

        await page.js(SCROLL_BOTTOM_JS).catch(() => {});
        const baseline = JSON.parse((await page.js(MARK_BASELINE_JS).catch(() => '{}')) || '{}');
        const baselineSrcs = new Set(Array.isArray(baseline.baselineSrcs) ? baseline.baselineSrcs : []);
        const baseUserCount = Number(baseline.baseUserCount || 0);
        const baseAgentCount = Number(baseline.baseAgentCount || 0);
        const knownHashSet = new Set(threadUrl ? (knownMediaHashes || []).filter(Boolean) : []);

        const uploadHashes = new Set();
        if (attachments.length) await attachMuseReferences(page, refsDir, attachments, signal);
        for (const att of attachments) if (att.sha256) uploadHashes.add(att.sha256);

        if (signal?.aborted) throw new MuseCancelledError();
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
        while (Date.now() < sendDeadline) {
          sent = await page.js(CLICK_SEND_JS).catch(() => 'error');
          if (sent === 'clicked') break;
          await delay(100);
        }
        if (sent !== 'clicked') throw new MuseGenerationError('未能触发 Muse 发送按钮，请重试。');
        promptSent = true;
        onProgress?.({ stage: 'streaming' });

        const { capturedThreadUrl, lastText, finalAtts, totalBubbles } = await waitForMuseReply(page, {
          threadUrl, baselineSrcs, baseUserCount, baseAgentCount, timeoutMs, signal, onProgress
        });

        onProgress?.({ stage: 'downloading', text: lastText });
        const { media, missing } = await extractMuseReplyMedia(page, finalAtts, turnDownloadDir, {
          uploadHashes, knownHashSet, signal
        });

        const { cookies, expiries } = await readCookies(page);
        return {
          threadUrl: capturedThreadUrl,
          text: lastText,
          museBubbleCount: totalBubbles,
          missing,
          media,
          rotatedCookies: cookies,
          rotatedExpiries: expiries,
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

async function triggerMuseFileDownload(page, key, signal, onEditorOpen) {
  const action = await page.js(`(key => {
    ${FILE_CARDS_JS}
    if (document.querySelector('[data-testid="hatch-file-editor"]')) return null;
    const containers = [...document.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-file"]')];
    const matches = containers.filter(el => !el.closest('[data-luma-baseline],form,[class*=chat-user-bubble],[class*="group/msg"]'))
      .flatMap(fileCards).filter(card => fileCardKey(card) === key);
    if (matches.length !== 1) return null;
    const card = matches[0];
    const editor = card.dataset.testid?.startsWith('hatch-chat-file-card-');
    if (card.href && !['blob:', 'data:'].includes(card.protocol) && card.origin !== location.origin) return null;
    card.click();
    return editor ? 'editor' : 'direct';
  })(${JSON.stringify(key)})`);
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
  uploadHashes = new Set(), knownHashSet = new Set(), signal
} = {}) {
  async function waitDownloadFile(beforeFiles, triggerFn, timeoutMs = 180_000) {
    let completedGuid = null;
    let canceled = false;
    const activeDownloads = new Set();
    const unlisten = page.onEvent(ev => {
      if (['Browser.downloadWillBegin', 'Page.downloadWillBegin'].includes(ev.method) && ev.params?.guid) {
        activeDownloads.add(ev.params.guid);
      } else if (['Browser.downloadProgress', 'Page.downloadProgress'].includes(ev.method) && activeDownloads.has(ev.params?.guid)) {
        if (ev.params.state === 'completed') completedGuid = ev.params.guid;
        if (ev.params.state === 'canceled') canceled = true;
      }
    });
    try {
      if (await triggerFn() === false) return null;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new MuseCancelledError();
        await delay(400);
        if (canceled) return null;
        const files = (await readdir(turnDownloadDir).catch(() => []))
          .filter(name => !beforeFiles.has(name) && !name.endsWith('.crdownload'));
        if (files.length && (completedGuid || !activeDownloads.size)) {
          const picked = join(turnDownloadDir, files[files.length - 1]);
          const st = await stat(picked).catch(() => null);
          if (st?.isFile() && st.size > 0) return picked;
        }
      }
      return null;
    } finally {
      unlisten();
    }
  }

  async function extractFile(att) {
    const before = new Set(await readdir(turnDownloadDir));
    let opened = false;
    try {
      const path = await waitDownloadFile(before, () => triggerMuseFileDownload(page, att.fileCard, signal, () => { opened = true; }));
      if (!path) return null;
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

  async function extractSingleMedia(att, isVideo) {
    let selectedSrc = (isVideo ? att.vSrc : null) || att.src || '';
    let outW = Number(att.w || 0) || null;
    let outH = Number(att.h || 0) || null;
    let domDuration = Number.isFinite(att.dur) && att.dur > 0 ? att.dur : null;
    let viewerOpened = false;

    if (!isVideo && att.src && Math.max(outW || 0, outH || 0) < 1000) {
      const opened = await page.js(`(function(src){
        var allImgs = [...document.querySelectorAll('img')].filter(function(m){ return (m.currentSrc || m.src || '') === src; });
        var img = allImgs.find(function(m){ return !m.closest('[data-luma-baseline="1"]') && !m.hasAttribute('data-luma-baseline'); }) || allImgs[0];
        if (!img) return 'no-thumb';
        var box = img.closest('[data-testid^="hatch-chat-attachment-presentation-"]');
        var b = img.closest('button,[role=button]');
        if (!b || !box || !box.contains(b)) return 'no-btn';
        b.click();
        return 'clicked';
      })(${JSON.stringify(att.src)})`).catch(() => 'err');

      if (opened === 'clicked') {
        viewerOpened = true;
        let best = null;
        let stable = 0;
        const deadline = Date.now() + 18_000;
        while (Date.now() < deadline) {
          await delay(450);
          const raw = await page.js(`(function(src, minW, excluded){
            var skip = new Set(excluded);
            var best = null;
            document.querySelectorAll('img').forEach(function(m){
              var s = m.currentSrc || m.src || '';
              if (!s || s === src || skip.has(s) || !m.complete || !(m.naturalWidth > minW)) return;
              if (m.closest('[data-testid^="hatch-chat-attachment-presentation-"]')) return;
              var area = m.naturalWidth * m.naturalHeight;
              if (!best || area > best.area) best = { src: s, w: m.naturalWidth, h: m.naturalHeight, area: area };
            });
            return best ? JSON.stringify(best) : '';
          })(${JSON.stringify(att.src)}, ${outW || 0}, ${JSON.stringify([...viewerSrcSet])})`).catch(() => '');
          const cur = raw ? JSON.parse(raw) : null;
          if (!cur) continue;
          if (best && cur.src === best.src) stable++;
          else { best = cur; stable = 0; }
          if (stable >= 2) break;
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
          const card = document.querySelectorAll('[data-hatch-video-wrapper]')[index];
          if (!card || card.closest('[data-luma-baseline],form,[class*=chat-user-bubble]')) return false;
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
            const dialog = document.querySelector('[role=dialog],[aria-modal=true]');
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

      const beforeFiles = new Set(await readdir(turnDownloadDir).catch(() => []));
      const downloadedPath = await waitDownloadFile(beforeFiles, async () => {
        await page.js(`(function(src, fallbackSrc){
          var allMedia = [...document.querySelectorAll('img,video')].filter(function(m){ return (m.currentSrc || m.src || '') === fallbackSrc; });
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
          a.download = '${randomUUID()}';
          document.body.appendChild(a);
          a.click();
          a.remove();
          return 'anchor';
        })(${JSON.stringify(selectedSrc)}, ${JSON.stringify(att.previewVideo ? selectedSrc : att.src || selectedSrc)})`);
      });
      if (!downloadedPath) return null;
      const bytes = await readFile(downloadedPath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const head = bytes.subarray(0, 512);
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
          const open = await page.js("!!document.querySelector('[role=dialog],[aria-modal=true]')").catch(() => false);
          if (!open) break;
          await delay(150);
        }
      }
    }
  }

  const viewerSrcSet = new Set();
  const media = [];
  let missing = 0;
  for (const att of finalAtts) {
    if (signal?.aborted) throw new MuseCancelledError();
    const isVideo = Boolean(att.previewVideo || att.hasVideo || att.vSrc || /\.(mp4|webm|mov)$/i.test(att.src || ''));
    let extracted;
    if (att.fileCard) {
      try {
        extracted = await extractFile(att);
      } catch (error) {
        if (signal?.aborted || error instanceof MuseCancelledError) throw new MuseCancelledError();
        // Report this attachment as missing without discarding the rest of the turn.
        missing++;
        continue;
      }
    } else {
      try {
        extracted = await extractSingleMedia(att, isVideo);
      } catch (error) {
        if (signal?.aborted || error instanceof MuseCancelledError) throw new MuseCancelledError();
        missing++;
        continue;
      }
    }
    if (!extracted) {
      missing++;
      continue;
    }
    if (uploadHashes.has(extracted.sha256) || knownHashSet.has(extracted.sha256)) {
      await unlink(extracted.tempPath);
      continue;
    }
    media.push(extracted);
  }
  return { media, missing };
}
