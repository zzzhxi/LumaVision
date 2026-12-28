import { lstat, open, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { HttpError, identify } from './storage.mjs';

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024;
export const MAX_ATTACHMENTS_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 120;
export const MAX_DELIVERED_MEDIA_BYTES = 200 * 1024 * 1024;
export const MAX_DELIVERED_VIDEO_SECONDS = 3600;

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

export class MuseRateLimitError extends Error {
  constructor(message = 'Muse 上游请求频率或并发受限，请稍后重试。') {
    super(message);
    this.name = 'MuseRateLimitError';
    this.code = 'muse_rate_limited';
  }
}

export class MuseCancelledError extends Error {
  constructor(message = '对话轮次已取消。') {
    super(message);
    this.name = 'MuseCancelledError';
    this.code = 'turn_cancelled';
  }
}

export class MuseGenerationError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'MuseGenerationError';
    this.code = 'muse_generation_error';
  }
}

export class MuseCvmUnsupportedError extends Error {
  constructor(message = '该 Muse 账号工作区要求机密虚拟机（CVM）验证，纯协议模式暂不支持。') {
    super(message);
    this.name = 'MuseCvmUnsupportedError';
    this.code = 'cvm_required';
  }
}

export class MuseProtocolUnavailableError extends Error {
  constructor(code = 'protocol_unreachable', message = '本地 Muse 协议服务暂不可用。') {
    super(message);
    this.name = 'MuseProtocolUnavailableError';
    this.code = code;
    this.submissionState = 'not_submitted';
    this.promptSent = false;
  }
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
  'audio/aacp': 'audio/aac',
  'audio/weba': 'audio/webm'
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
  const normDeclared = MIME_ALIASES[declaredMime] || declaredMime;
  const ext = extname(originalName || '').toLowerCase();
  const core = identify(head);
  if (core) {
    if (core.mime === 'video/webm' && (normDeclared === 'audio/webm' || ext === '.weba')) {
      return 'audio/webm';
    }
    return core.mime;
  }
  if (head.length < 4) return null;
  if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WAVE') {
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

function isValidDimension(w, h) {
  return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= 65535 && h <= 65535;
}

function ebmlReader(data) {
  function readVint(pos, end, keepMarker = false) {
    if (pos >= end || !data[pos]) throw new Error('invalid EBML vint');
    let width = 1;
    while (width <= 8 && !(data[pos] & (0x80 >> (width - 1)))) width++;
    if (width > 8 || pos + width > end) throw new Error('truncated EBML vint');
    let val = 0n;
    for (let i = 0; i < width; i++) val = (val << 8n) | BigInt(data[i + pos]);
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
  function readUint(start, end) {
    const len = end - start;
    if (len <= 0 || len > 8) return null;
    let v = 0n;
    for (let i = start; i < end; i++) v = (v << 8n) | BigInt(data[i]);
    const num = Number(v);
    return Number.isSafeInteger(num) ? num : null;
  }
  return { elements, readUint };
}

async function listMp4Boxes(fh, start, end, targetType = null) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    const hdr = await readRange(fh, pos, Math.min(16, end - pos));
    if (hdr.length < 8) break;
    let size = hdr.readUInt32BE(0);
    const kind = hdr.subarray(4, 8).toString('ascii');
    let headerLen = 8;
    if (size === 1) {
      if (hdr.length < 16) break;
      size = Number(hdr.readBigUInt64BE(8));
      headerLen = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (!Number.isFinite(size) || size < headerLen || pos + size > end) break;
    if (!targetType || kind === targetType) out.push({ kind, body: pos + headerLen, end: pos + size });
    pos += size;
  }
  return out;
}

async function parseImageDimensionsFromFh(fh, totalSize) {
  const empty = { width: null, height: null };
  try {
    const head = await readRange(fh, 0, Math.min(totalSize, 64 * 1024));
    if (head.length < 10) return empty;
    // PNG IHDR
    if (head.length >= 24 &&
        head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
        head.subarray(12, 16).toString('ascii') === 'IHDR') {
      const w = head.readUInt32BE(16);
      const h = head.readUInt32BE(20);
      return isValidDimension(w, h) ? { width: w, height: h } : empty;
    }
    // GIF Logical Screen Descriptor
    if (['GIF87a', 'GIF89a'].includes(head.subarray(0, 6).toString('ascii'))) {
      const w = head.readUInt16LE(6);
      const h = head.readUInt16LE(8);
      return isValidDimension(w, h) ? { width: w, height: h } : empty;
    }
    // WebP (VP8X / VP8L / VP8 )
    if (head.length >= 16 &&
        head.subarray(0, 4).toString('ascii') === 'RIFF' &&
        head.subarray(8, 12).toString('ascii') === 'WEBP') {
      let pos = 12;
      while (pos + 8 <= head.length) {
        const chunkId = head.subarray(pos, pos + 4).toString('ascii');
        const chunkSize = head.readUInt32LE(pos + 4);
        const dataOff = pos + 8;
        if (chunkId === 'VP8X' && chunkSize >= 10 && dataOff + 10 <= head.length) {
          const w = 1 + head.readUIntLE(dataOff + 4, 3);
          const h = 1 + head.readUIntLE(dataOff + 7, 3);
          return isValidDimension(w, h) ? { width: w, height: h } : empty;
        }
        if (chunkId === 'VP8L' && chunkSize >= 5 && dataOff + 5 <= head.length && head[dataOff] === 0x2f) {
          const bits = head.readUInt32LE(dataOff + 1);
          const w = (bits & 0x3fff) + 1;
          const h = ((bits >> 14) & 0x3fff) + 1;
          return isValidDimension(w, h) ? { width: w, height: h } : empty;
        }
        if (chunkId === 'VP8 ' && chunkSize >= 10 && dataOff + 10 <= head.length &&
            head[dataOff + 3] === 0x9d && head[dataOff + 4] === 0x01 && head[dataOff + 5] === 0x2a) {
          const w = head.readUInt16LE(dataOff + 6) & 0x3fff;
          const h = head.readUInt16LE(dataOff + 8) & 0x3fff;
          return isValidDimension(w, h) ? { width: w, height: h } : empty;
        }
        const step = 8 + chunkSize + (chunkSize & 1);
        if (step <= 8) break;
        pos += step;
      }
      return empty;
    }
    // JPEG SOF0/1/2/3
    if (head[0] === 0xff && head[1] === 0xd8) {
      let pos = 2;
      while (pos + 4 <= totalSize) {
        const prefix = await readRange(fh, pos, Math.min(2, totalSize - pos));
        if (prefix.length < 2) return empty;
        if (prefix[0] !== 0xff) return empty;
        let marker = prefix[1];
        pos += 2;
        while (marker === 0xff) {
          if (pos >= totalSize) return empty;
          const next = await readRange(fh, pos, 1);
          if (!next.length) return empty;
          marker = next[0];
          pos += 1;
        }
        if (marker === 0xd9 || marker === 0xda) return empty;
        if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        const lenBuf = await readRange(fh, pos, 2);
        if (lenBuf.length < 2) return empty;
        const segLen = lenBuf.readUInt16BE(0);
        if (segLen < 2 || pos + segLen > totalSize) return empty;
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
          if (segLen < 7) return empty;
          const sof = await readRange(fh, pos + 2, 5);
          if (sof.length < 5) return empty;
          const h = sof.readUInt16BE(1);
          const w = sof.readUInt16BE(3);
          return isValidDimension(w, h) ? { width: w, height: h } : empty;
        }
        pos += segLen;
      }
    }
  } catch {
    return empty;
  }
  return empty;
}

const VISUAL_SAMPLE_ENTRIES = new Set([
  'avc1', 'avc3', 'hvc1', 'hev1', 'mp4v', 'vp08', 'vp09', 'av01',
  'encv', 'dvh1', 'dvhe', 'apch', 'apcn', 'apcs', 'apco', 'jpeg', 'mjpg'
]);

async function parseMp4DimensionsFromFh(fh, totalSize) {
  const empty = { width: null, height: null };
  try {
    const [moov] = await listMp4Boxes(fh, 0, totalSize, 'moov');
    if (!moov) return empty;
    const traks = await listMp4Boxes(fh, moov.body, moov.end, 'trak');
    let fallback = null;
    for (const trak of traks) {
      let isVideo = false;
      const [mdia] = await listMp4Boxes(fh, trak.body, trak.end, 'mdia');
      if (mdia) {
        const [hdlr] = await listMp4Boxes(fh, mdia.body, mdia.end, 'hdlr');
        if (hdlr && hdlr.end - hdlr.body >= 12) {
          const hData = await readRange(fh, hdlr.body + 8, 4);
          if (hData.length === 4 && hData.toString('ascii') === 'vide') isVideo = true;
        }
      }
      let dims = null;
      const [tkhd] = await listMp4Boxes(fh, trak.body, trak.end, 'tkhd');
      if (tkhd) {
        const len = Math.min(96, tkhd.end - tkhd.body);
        const data = await readRange(fh, tkhd.body, len);
        if (data.length >= 84 && data[0] === 0) {
          const w = Math.round(data.readUInt32BE(76) / 65536);
          const h = Math.round(data.readUInt32BE(80) / 65536);
          if (isValidDimension(w, h)) dims = { width: w, height: h };
        } else if (data.length >= 96 && data[0] === 1) {
          const w = Math.round(data.readUInt32BE(88) / 65536);
          const h = Math.round(data.readUInt32BE(92) / 65536);
          if (isValidDimension(w, h)) dims = { width: w, height: h };
        }
      }
      if (!dims && mdia) {
        const [minf] = await listMp4Boxes(fh, mdia.body, mdia.end, 'minf');
        const [stbl] = minf ? await listMp4Boxes(fh, minf.body, minf.end, 'stbl') : [];
        const [stsd] = stbl ? await listMp4Boxes(fh, stbl.body, stbl.end, 'stsd') : [];
        if (stsd && stsd.end - stsd.body >= 8 + 36) {
          const entry = await readRange(fh, stsd.body + 8, 36);
          if (entry.length >= 36) {
            const format = entry.subarray(4, 8).toString('ascii');
            if (isVideo || VISUAL_SAMPLE_ENTRIES.has(format)) {
              const w = entry.readUInt16BE(32);
              const h = entry.readUInt16BE(34);
              if (isValidDimension(w, h)) dims = { width: w, height: h };
            }
          }
        }
      }
      if (dims && isVideo) return dims;
      if (dims && !fallback) fallback = dims;
    }
    return fallback || empty;
  } catch {
    return empty;
  }
}

async function parseWebmDimensionsFromFh(fh, totalSize) {
  const empty = { width: null, height: null };
  try {
    const sampleSize = Math.min(totalSize, 256 * 1024);
    const data = await readRange(fh, 0, sampleSize);
    const { elements, readUint } = ebmlReader(data);
    for (const [tag, body, end] of elements(0, data.length, true)) {
      if (tag !== 0x18538067) continue;
      for (const [sTag, sBody, sEnd] of elements(body, end, true)) {
        if (sTag !== 0x1654ae6b) continue;
        for (const [tTag, tBody, tEnd] of elements(sBody, sEnd, true)) {
          if (tTag !== 0xae) continue;
          for (const [eTag, eBody, eEnd] of elements(tBody, tEnd, true)) {
            if (eTag !== 0xe0) continue;
            let width = null;
            let height = null;
            for (const [vTag, vBody, vEnd] of elements(eBody, eEnd, true)) {
              if (vTag === 0xb0) width = readUint(vBody, vEnd);
              else if (vTag === 0xba) height = readUint(vBody, vEnd);
            }
            if (isValidDimension(width, height)) return { width, height };
          }
        }
      }
    }
  } catch {
    return empty;
  }
  return empty;
}

export async function readImageDimensions(filePath) {
  const empty = { width: null, height: null };
  const info = await stat(filePath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info?.size) return empty;
  const fh = await open(filePath, 'r');
  try {
    return await parseImageDimensionsFromFh(fh, info.size);
  } catch {
    return empty;
  } finally {
    await fh.close();
  }
}

export async function readVideoDimensions(filePath, mime = '') {
  const empty = { width: null, height: null };
  const info = await stat(filePath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info?.size) return empty;
  const fh = await open(filePath, 'r');
  try {
    const isWebm = String(mime || '').toLowerCase() === 'video/webm' || extname(filePath).toLowerCase() === '.webm';
    return isWebm
      ? await parseWebmDimensionsFromFh(fh, info.size)
      : await parseMp4DimensionsFromFh(fh, info.size);
  } catch {
    return empty;
  } finally {
    await fh.close();
  }
}

/**
 * Parse WebM EBML Segment/Info duration in seconds from the initial header slice.
 */
export async function parseWebmDuration(fh, totalSize) {
  const sampleSize = Math.min(totalSize, 256 * 1024);
  const data = await readRange(fh, 0, sampleSize);
  const { elements, readUint } = ebmlReader(data);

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
            const parsedScale = readUint(iBody, iEnd);
            if (parsedScale !== null) scale = parsedScale;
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

/**
 * Validate a delivered generated media file from the protocol IPC output directory.
 * Rejects symlinks, enforces the 200 MiB / 3600 s delivery ceiling, sniffs magic bytes,
 * and maps protocol `kind` to LumaVision `type` (`image` | `video` | `audio`).
 */
export async function validateDeliveredMedia(filePath, { expectedKind = null, originalName = '' } = {}) {
  const linkInfo = await lstat(filePath).catch(() => null);
  if (!linkInfo || linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
    throw httpError(400, '交付媒体文件不存在或路径不安全。', 'invalid_delivered_media');
  }
  if (!linkInfo.size || linkInfo.size > MAX_DELIVERED_MEDIA_BYTES) {
    throw httpError(413, `交付媒体大小必须在 1 字节至 ${MAX_DELIVERED_MEDIA_BYTES / (1024 * 1024)} MiB 之间。`, 'media_limit');
  }
  const fh = await open(filePath, 'r');
  try {
    const head = await readRange(fh, 0, Math.min(512, linkInfo.size));
    const declaredHint = expectedKind === 'audio' ? 'audio/webm' : '';
    let sniffed = sniffAttachmentMime(head, originalName || filePath, declaredHint);
    if (expectedKind === 'audio' && sniffed === 'video/webm') {
      sniffed = 'audio/webm';
    }
    if (!sniffed || (!sniffed.startsWith('image/') && !sniffed.startsWith('video/') && !sniffed.startsWith('audio/'))) {
      throw httpError(415, '交付媒体签名不受支持。', 'invalid_delivered_media');
    }
    const type = sniffed.startsWith('video/') ? 'video'
      : sniffed.startsWith('audio/') ? 'audio' : 'image';
    if (expectedKind && expectedKind !== type) {
      throw httpError(415, '交付媒体类型与声明不一致。', 'invalid_delivered_media');
    }
    let duration = null;
    let width = null;
    let height = null;
    if (type === 'image') {
      ({ width, height } = await parseImageDimensionsFromFh(fh, linkInfo.size));
    } else if (type === 'video') {
      const isWebm = sniffed === 'video/webm';
      duration = isWebm
        ? await parseWebmDuration(fh, linkInfo.size)
        : await parseMp4Duration(fh, linkInfo.size);
      if (duration !== null && (!Number.isFinite(duration) || duration <= 0 || duration > MAX_DELIVERED_VIDEO_SECONDS)) {
        throw httpError(400, `交付视频时长超出 ${MAX_DELIVERED_VIDEO_SECONDS} 秒上限。`, 'media_limit');
      }
      ({ width, height } = isWebm
        ? await parseWebmDimensionsFromFh(fh, linkInfo.size)
        : await parseMp4DimensionsFromFh(fh, linkInfo.size));
    } else if (type === 'audio') {
      if (sniffed === 'audio/webm') {
        duration = await parseWebmDuration(fh, linkInfo.size);
      } else if (sniffed === 'audio/mp4') {
        duration = await parseMp4Duration(fh, linkInfo.size);
      }
      if (duration !== null && (!Number.isFinite(duration) || duration <= 0 || duration > MAX_DELIVERED_VIDEO_SECONDS)) {
        throw httpError(400, `交付音频时长超出 ${MAX_DELIVERED_VIDEO_SECONDS} 秒上限。`, 'media_limit');
      }
    }
    const ext = sniffed === 'audio/webm'
      ? '.webm'
      : (MIME_TO_EXT[sniffed] || (type === 'video' ? '.mp4' : type === 'audio' ? '.mp3' : '.png'));
    return {
      type,
      kind: type,
      mime: sniffed,
      ext,
      size: linkInfo.size,
      duration,
      width,
      height
    };
  } finally {
    await fh.close();
  }
}

const VIDEO_SUBJECT_RE = /(?:视频生成|生成视频|制作视频|视频创作|视频功能|video\s+generat\w*|generat(?:e|ing)\s+(?:a\s+)?videos?|creat(?:e|ing)\s+(?:a\s+)?videos?|muse\s+video)/i;
const REGION_BLOCKED_RE = /(?:(?:在)?(?:您|你)?(?:当前|所在)?(?:地区|区域|国家)暂?(?:不可用|不支持|无法使用|未开放)|受(?:所在)?地区限制|地区限制|(?:not|no\s+longer)\s+(?:yet\s+)?(?:available|supported)\s+in\s+your\s+(?:region|country|area|location)|unavailable\s+in\s+your\s+(?:region|country|area|location)|geo[- ]?restricted|regional\s+restrictions?)/i;
const META_DISCUSSION_RE = /(?:例如|比如|举例|意思是|for\s+example|if\s+you\s+see|means\s+that|when\s+a\s+user)/i;

export const VIDEO_LIMITS = {
  video_daily_limit: { state: 'daily_limit', note: 'Muse 视频日额度已用尽。' },
  video_weekly_limit: { state: 'weekly_limit', note: 'Muse 视频周额度已用尽。' },
  video_limit: { state: 'video_limit', note: 'Muse 视频额度已用尽。' },
  video_region_blocked: { state: 'region_blocked', note: 'Muse 视频生成受地区限制。' }
};

// A short assistant notice is a diagnostic only. Never change account availability from text.
export function videoLimitNotice(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600 || META_DISCUSSION_RE.test(trimmed) ||
      /[`“”「」"？?]|(?:^|\n)\s*>|翻译|解释|并未|尚未|没有达到|not (?:yet )?reached/i.test(trimmed)) return null;
  if (VIDEO_SUBJECT_RE.test(trimmed) && REGION_BLOCKED_RE.test(trimmed)) return VIDEO_LIMITS.video_region_blocked;
  // A negated limit must not overwrite the last observed video status.
  if (/(?:未|没(?:有)?|并非|不是)\s*(?:已(?:经)?\s*)?(?:用尽|用完|耗尽|不足|达到|超过|触及|达上限)/.test(trimmed) ||
      /(?:\bnot\b|n['’]t\b|\bnever\b)\s+(?:(?:yet|been|already|fully)\s+)*(?:reached|exhausted|exceeded|out of)\b/i.test(trimmed)) return null;
  const videoQuota = /视频(?:生成)?(?:数量|次数|额度|配额|上限)|video (?:generation )?(?:limit|quota|budget)/i;
  if (!/^(?:video_(?:weekly_|daily_)?(?:budget|quota)_exhausted)$/i.test(trimmed) &&
      !(videoQuota.test(trimmed) && /用尽|用完|耗尽|不足|(?:达到|达到过|已达|超过|触及).{0,18}上限|reached|exhausted|exceeded|out of/i.test(trimmed))) return null;
  if (/每周|本周|周额度|近\s*7\s*天|过去\s*7\s*天|weekly|7[ -]days?/i.test(trimmed)) return VIDEO_LIMITS.video_weekly_limit;
  if (/每日|每天|今日|今天|日额度|24\s*小时|daily|today|24[ -]hours?/i.test(trimmed)) return VIDEO_LIMITS.video_daily_limit;
  return VIDEO_LIMITS.video_limit;
}

export function isVideoRegionBlockedReply(text) {
  return videoLimitNotice(text)?.state === 'region_blocked';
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
