import { open } from 'node:fs/promises';
import { promisify } from 'node:util';
import { deflateRaw, inflateRaw } from 'node:zlib';
import { HttpError } from './storage.mjs';

const deflate = promisify(deflateRaw);
const inflate = promisify(inflateRaw);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buffer[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function check(condition, message = 'ZIP 文件损坏或格式不正确。', status = 400) {
  if (!condition) throw new HttpError(status, message);
}

const noZip64 = '不支持 ZIP64 技能包。';
const tooLarge = '技能包文件或解压后的总大小超出限制。';

// Read only the tail, central directory and requested entries. The same bounds
// checks apply to in-memory uploads and to individual previews from disk.
async function readDirectory(read, size, maxRawEntries = 500) {
  const start = Math.max(0, size - 65557);
  const tail = await read(start, size - start);
  let end = -1;
  for (let pos = tail.length - 22; pos >= 0; pos--) {
    if (tail.readUInt32LE(pos) !== 0x06054b50 || pos + 22 + tail.readUInt16LE(pos + 20) !== tail.length) continue;
    // A signature inside a binary comment can also match the remaining length.
    end = pos;
    if (tail.readUInt32LE(pos + 12) + tail.readUInt32LE(pos + 16) === start + pos) break;
  }
  check(end >= 0);
  const count = tail.readUInt16LE(end + 10);
  const length = tail.readUInt32LE(end + 12);
  const offset = tail.readUInt32LE(end + 16);
  check(count !== 0xffff && length !== 0xffffffff && offset !== 0xffffffff, noZip64);
  check(tail.readUInt32LE(end + 4) === 0 && tail.readUInt16LE(end + 8) === count, '不支持分卷 ZIP 文件。');
  check(count <= maxRawEntries, 'ZIP 内条目数量超出限制。', 413);
  // No trailing records (including ZIP64 EOCD or its locator) between the directory and EOCD.
  check(offset + length === start + end && length >= 46 * count);
  const dir = await read(offset, length);
  const entries = [];
  let pos = 0;
  for (let i = 0; i < count; i++) {
    check(pos + 46 <= length && dir.readUInt32LE(pos) === 0x02014b50);
    const flags = dir.readUInt16LE(pos + 8);
    const method = dir.readUInt16LE(pos + 10);
    const crc = dir.readUInt32LE(pos + 16);
    const packed = dir.readUInt32LE(pos + 20);
    const bytes = dir.readUInt32LE(pos + 24);
    const nameEnd = pos + 46 + dir.readUInt16LE(pos + 28);
    const extraEnd = nameEnd + dir.readUInt16LE(pos + 30);
    const next = extraEnd + dir.readUInt16LE(pos + 32);
    const type = (dir.readUInt32LE(pos + 38) >>> 16) & 0o170000;
    const local = dir.readUInt32LE(pos + 42);
    check(next <= length);
    check(dir.readUInt16LE(pos + 34) === 0, '不支持分卷 ZIP 文件。');
    check(![packed, bytes, local].includes(0xffffffff), noZip64);
    check(!(flags & 0x2041), '不支持加密 ZIP 文件。');
    check(type !== 0o120000, '技能包不能包含符号链接。');
    check(method === 0 || method === 8, 'ZIP 仅支持存储或 DEFLATE 压缩。');
    check(method !== 0 || bytes === packed);
    const unicode = checkExtra(dir.subarray(nameEnd, extraEnd));
    const name = dir.subarray(pos + 46, nameEnd);
    let path = decodePath(name, flags & 0x0800);
    // Legacy tools may pair a local-codepage name with its UTF-8 spelling.
    // Ignore stale Unicode Path fields if the original name has changed.
    if (!(flags & 0x0800) && unicode?.length >= 5 && unicode[0] === 1 && unicode.readUInt32LE(1) === crc32(name)) {
      path = decodePath(unicode.subarray(5), true);
    }
    entries.push({ name, path, flags, method, crc, packed, bytes, local, directory: type === 0o040000 || path.endsWith('/') });
    pos = next;
  }
  check(pos === length);
  // Directory order need not match physical order. Forbid overlapping payloads.
  const physical = [...entries].sort((a, b) => a.local - b.local);
  for (const [i, entry] of physical.entries()) {
    entry.end = physical[i + 1]?.local ?? offset;
    check(entry.local + 30 + entry.packed <= entry.end);
  }
  return entries.filter(entry => !entry.directory);
}

function decodePath(name, requireUtf8) {
  let path;
  try { path = utf8.decode(name); }
  catch {
    check(!requireUtf8, 'ZIP 文件名不是有效的 UTF-8。');
    path = name.toString('latin1');
  }
  check(path && !path.includes('\0') && !/^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(path),
    '技能包路径不安全。');
  return path;
}

function checkExtra(extra) {
  let unicode;
  for (let pos = 0; pos < extra.length;) {
    check(pos + 4 <= extra.length);
    const tag = extra.readUInt16LE(pos);
    check(tag !== 0x0001, noZip64);
    const next = pos + 4 + extra.readUInt16LE(pos + 2);
    check(next <= extra.length);
    if (tag === 0x7075) unicode = extra.subarray(pos + 4, next);
    pos = next;
  }
  return unicode;
}

async function readEntry(read, entry, limit) {
  const { local, packed, bytes, flags, method, crc, name } = entry;
  check(bytes <= limit, tooLarge, 413);
  const header = await read(local, 30);
  check(header.readUInt32LE(0) === 0x04034b50 && header.readUInt16LE(6) === flags && header.readUInt16LE(8) === method);
  // Streaming writers put the checksum and lengths in a trailing data descriptor.
  if (!(flags & 8)) {
    check(header.readUInt32LE(14) === crc && header.readUInt32LE(18) === packed && header.readUInt32LE(22) === bytes);
  }
  const nameLength = header.readUInt16LE(26);
  const variableLength = nameLength + header.readUInt16LE(28);
  const dataStart = local + 30 + variableLength;
  check(dataStart + packed <= entry.end);
  const variable = await read(local + 30, variableLength);
  check(variable.subarray(0, nameLength).equals(name));
  checkExtra(variable.subarray(nameLength));
  const compressed = await read(dataStart, packed);
  let data = compressed;
  if (method === 8) {
    try { data = await inflate(compressed, { maxOutputLength: limit + 1 }); }
    catch (error) {
      if (error.code === 'ERR_BUFFER_TOO_LARGE') throw new HttpError(413, tooLarge);
      throw new HttpError(400, 'ZIP 文件解压失败。');
    }
  }
  check(data.length <= limit, tooLarge, 413);
  check(data.length === bytes && crc32(data) === crc, 'ZIP 文件大小或 CRC 校验失败。');
  return data;
}

export async function parseZipBuffer(buffer, {
  maxRawEntries = 500, maxFiles = 500, maxFileBytes = 20 * 1024 ** 2, maxTotalUncompressedBytes = 40 * 1024 ** 2
} = {}) {
  check(Buffer.isBuffer(buffer));
  const read = (start, length) => buffer.subarray(start, start + length);
  const entries = await readDirectory(read, buffer.length, maxRawEntries);
  check(entries.length <= maxFiles, 'ZIP 内文件数量超出限制。', 413);
  const files = [];
  let remaining = maxTotalUncompressedBytes;
  for (const entry of entries) {
    const data = await readEntry(read, entry, Math.min(maxFileBytes, remaining));
    files.push({ path: entry.path, data });
    remaining -= data.length;
  }
  return files;
}

export async function readZipEntryFromFile(filePath, targetPath, { maxBytes = 256 * 1024 } = {}) {
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    async function readRange(start, length) {
      check(start + length <= size);
      const chunk = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await file.read(chunk, offset, length - offset, start + offset);
        check(bytesRead > 0);
        offset += bytesRead;
      }
      return chunk;
    }
    const entries = await readDirectory(readRange, size);
    const entry = entries.find(item => item.path === targetPath);
    check(entry, '技能包内没有该文件。', 404);
    return await readEntry(readRange, entry, maxBytes);
  } finally { await file.close(); }
}

// The writer receives already normalized relative paths. Fixed timestamps,
// permissions and ordering keep identical packages byte-for-byte reproducible.
export async function buildZipBuffer(entries) {
  check(Array.isArray(entries) && entries.length < 0xffff, noZip64);
  for (const entry of entries) {
    check(typeof entry?.path === 'string' && entry.path && !entry.path.includes('\0') && Buffer.isBuffer(entry.data));
    check(entry.path.isWellFormed(), '技能文件名包含无效的 Unicode 字符。');
  }
  const local = [];
  const central = [];
  let offset = 0;
  for (const { path, data } of [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const name = Buffer.from(path);
    check(name.length <= 0xffff && data.length < 0xffffffff, tooLarge, 413);
    const compressed = await deflate(data);
    const payload = compressed.length < data.length ? compressed : data;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(payload === data ? 0 : 8, 8);
    header.writeUInt16LE(0x21, 12); // 1980-01-01 00:00:00
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x031e, 4);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    record.writeUInt32LE(offset, 42);
    local.push(header, name, payload);
    central.push(record, name);
    offset += header.length + name.length + payload.length;
    check(offset < 0xffffffff, noZip64);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  const length = central.reduce((n, chunk) => n + chunk.length, 0);
  check(length < 0xffffffff, noZip64);
  end.writeUInt32LE(length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}
