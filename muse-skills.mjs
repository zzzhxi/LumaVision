import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { HttpError } from './storage.mjs';
import { renameWithRetry } from './write-lock.mjs';
import { buildZipBuffer, parseZipBuffer, readZipEntryFromFile } from './muse-skills-zip.mjs';

export const SKILL_LIMITS = Object.freeze({
  maxBundleZipBytes: 20 * 1024 * 1024,
  maxUncompressedBytes: 40 * 1024 * 1024,
  maxFilesPerSkill: 100,
  maxDescriptionChars: 4_000,
  maxUsageGuideChars: 4_000,
  maxSkillMdChars: 32_000,
  maxSkillMdBytes: 128 * 1024,
  maxPersonalSkills: 30,
  maxPersonalTotalBytes: 100 * 1024 * 1024,
  maxGlobalSkills: 100,
  maxSkillsPerTurn: 3,
  maxPreviewBytes: 256 * 1024,
  maxPathBytes: 240,
  maxPathDepth: 8
});

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const GLOBAL_SKILL_ID_RE = new RegExp('^mskg-' + UUID + '$');
export const PERSONAL_SKILL_ID_RE = new RegExp('^mskp-' + UUID + '$');
export const SKILL_ID_RE = new RegExp('^msk[gp]-' + UUID + '$');
const USER_ID_RE = new RegExp('^user-' + UUID + '$');
const REV_ID_RE = new RegExp('^' + UUID + '$');
const META_TEMP_RE = new RegExp('^meta-' + UUID + '\\.tmp$');
const IGNORED = /^(?:__MACOSX|\.git|node_modules|__pycache__|\.DS_Store|Thumbs\.db|\.Spotlight-V100|\.Trashes)$|^\._/i;
const CATEGORIES = new Set(['style', 'character', 'project', 'profile', 'workflow', 'custom']);
const decoder = new TextDecoder('utf-8', { fatal: true });
const sha256 = data => createHash('sha256').update(data).digest('hex');
const notFound = () => new HttpError(404, '技能不存在或已被删除。');
const conflict = () => new HttpError(409, '技能已被修改，请刷新后重试。');

function check(condition, message, status = 400) {
  if (!condition) throw new HttpError(status, message);
}

function decodeText(data) {
  if (data.includes(0)) return null;
  try { return decoder.decode(data); } catch { return null; }
}

function readSkillText(data) {
  check(data.length <= SKILL_LIMITS.maxSkillMdBytes, 'SKILL.md 超出 128 KiB 限制。', 413);
  const text = decodeText(data);
  check(text !== null, 'SKILL.md 必须是无 NUL 字符的 UTF-8 文本。');
  check(text.length <= SKILL_LIMITS.maxSkillMdChars, 'SKILL.md 最多 32,000 个字符。', 413);
  check(text.trim(), '技能 SKILL.md 正文不能为空。');
  return text;
}

export function normalizeSkillEntries(rawEntries) {
  const entries = [];
  let total = 0;
  for (const { path, data } of rawEntries) {
    check(typeof path === 'string' && Buffer.isBuffer(data), '技能文件格式不正确。');
    const parts = path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').split('/');
    if (parts.some(part => IGNORED.test(part))) continue;
    for (const part of parts) {
      check(part && !/[<>:"|?*\x00-\x1f\x7f]|[ .]$/.test(part) &&
        !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part), '技能包含不安全的文件路径。');
    }
    total += data.length;
    check(data.length <= SKILL_LIMITS.maxBundleZipBytes && total <= SKILL_LIMITS.maxUncompressedBytes,
      '技能包单文件不得超过 20 MiB，解压后合计不得超过 40 MiB。', 413);
    entries.push({ path: parts.join('/'), data });
    check(entries.length <= SKILL_LIMITS.maxFilesPerSkill, '每个技能最多包含 100 个文件。', 413);
  }
  if (!entries.some(entry => /^skill\.md$/i.test(entry.path))) {
    const prefix = entries[0]?.path.split('/')[0] + '/';
    check(entries.every(entry => entry.path.startsWith(prefix)) &&
      entries.some(entry => entry.path.slice(prefix.length).toLowerCase() === 'skill.md'),
      '技能包必须包含根级或唯一顶层目录内的 SKILL.md。');
    for (const entry of entries) entry.path = entry.path.slice(prefix.length);
  }
  const files = new Set();
  for (const entry of entries) {
    const key = entry.path.normalize('NFC').toLowerCase();
    check(entry.path.split('/').length <= SKILL_LIMITS.maxPathDepth &&
      Buffer.byteLength(entry.path) <= SKILL_LIMITS.maxPathBytes, '技能文件路径超出长度或深度限制。');
    check(!files.has(key), '技能文件名重复（不区分大小写）。');
    files.add(key);
    if (key === 'skill.md') {
      entry.path = 'SKILL.md';
      readSkillText(entry.data);
    }
  }
  for (const key of files) {
    for (let slash = key.indexOf('/'); slash >= 0; slash = key.indexOf('/', slash + 1)) {
      check(!files.has(key.slice(0, slash)), '技能包中文件与目录同名。');
    }
  }
  return entries;
}

// YAML emitters often wrap long scalars onto indented lines. Stop at the closing
// quote (not an escaped quote), or before an ambiguous comment, mapping or list.
function wrappedDescription(value, lines, start, end) {
  const parts = [value];
  for (let i = start; i < end && /^(?:[ \t]|$)/.test(lines[i]); i++) parts.push(lines[i].trim());
  const raw = parts.join('\n').trim();
  if (/^["']/.test(raw)) {
    const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:[ \t]+#[^\n]*)?(?:\n|$)/s.exec(raw);
    return quoted ? quoted[1].replace(/\n/g, ' ') : value;
  }
  const boundary = parts.findIndex((line, i) => i > 0 && /^(?:#|(?:-|[^:\s]+:)(?:\s|$))/.test(line));
  return (boundary < 0 ? parts : parts.slice(0, boundary)).join(' ').trim();
}

// Deliberately limited to the scalar frontmatter used by SKILL.md. No YAML tags or aliases.
function splitDocument(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const end = lines[0].trim() === '---' ? lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---') : -1;
  const fields = {};
  if (end < 0) return { fields, body: text.trim() };
  for (let i = 1; i < end; i++) {
    const match = /^(name|description|slug|category):\s*(.*)$/s.exec(lines[i]);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    if (key === 'description' && !/^[>|]/.test(value)) value = wrappedDescription(value, lines, i + 1, end);
    if (key === 'description' && /^[>|][+-]?$/.test(value)) {
      const block = [];
      while (i + 1 < end && /^(?:\s|$)/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(value[0] === '|' ? '\n' : ' ');
    } else if (value.startsWith('"') && value.endsWith('"')) {
      try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).replaceAll("''", "'");
    }
    fields[key] = value;
  }
  return { fields, body: lines.slice(end + 1).join('\n').trim() };
}

function singleLine(text, max) {
  const normalized = text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ').trim();
  return max === undefined ? normalized : [...normalized].slice(0, max).join('');
}

export function parseSkillDocument(rawMd, overrides = {}) {
  check(typeof rawMd === 'string' && rawMd.isWellFormed(), '请提供有效的 SKILL.md 文本。');
  const { fields, body } = splitDocument(readSkillText(Buffer.from(rawMd)));
  check(body, '技能 SKILL.md 正文不能为空。');
  const title = singleLine(overrides.title?.trim() || fields.name?.trim() ||
    /^#[ \t]+(.+)$/m.exec(body)?.[1] || '未命名技能', 48);
  const slug = (overrides.slug?.trim() || fields.slug || title).toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+/, '').slice(0, 28).replace(/-+$/, '') || 'skill';
  const category = CATEGORIES.has(overrides.category || fields.category) ? overrides.category || fields.category : 'custom';
  // This public field is also written into the canonical SKILL.md and ZIP. Never silently truncate it.
  const rawDescription = overrides.description ?? fields.description ?? '';
  check(typeof rawDescription === 'string' && rawDescription.isWellFormed() && !rawDescription.includes('\0'), '技能简介必须是有效文本。');
  const description = singleLine(rawDescription);
  check([...description].length <= SKILL_LIMITS.maxDescriptionChars, '技能简介最多 4,000 个字符，请缩短后重试。');
  const skillMd = ['---', 'name: ' + JSON.stringify(title), 'slug: ' + JSON.stringify(slug),
    'category: ' + category, 'description: ' + JSON.stringify(description), '---', '', body, ''].join('\n');
  readSkillText(Buffer.from(skillMd));
  return { title, slug, category, description, body, skillMd };
}

function describeFile({ path, data }) {
  const root = path.split('/')[0].toLowerCase();
  const kind = path === 'SKILL.md' ? 'skill' : root === 'scripts' ? 'script' :
    root === 'references' ? 'reference' : root === 'assets' ? 'asset' : 'other';
  return { path, kind, size: data.length, sha256: sha256(data),
    textPreviewable: data.length <= SKILL_LIMITS.maxPreviewBytes && decodeText(data) !== null };
}

// Public UI copy is administrator-authored, never parsed from or embedded in an artifact.
function normalizeUsageGuide(value) {
  if (value === undefined) return undefined;
  check(typeof value === 'string' && value.isWellFormed() && !value.includes('\0'), '使用说明必须是有效文本。');
  const text = value.replace(/\r\n?/g, '\n').trim();
  check(text.length <= SKILL_LIMITS.maxUsageGuideChars, '使用说明最多 4,000 个字符。');
  return text;
}

export async function prepareSkillArtifact(payload) {
  const usageGuide = normalizeUsageGuide(payload.usageGuide);
  const { mode = 'text', zipBuffer, enabled } = payload;
  check(enabled === undefined || typeof enabled === 'boolean', '启用状态必须为布尔值。');
  let raw;
  if (mode === 'zip') {
    check(Buffer.isBuffer(zipBuffer), '请上传技能 ZIP 包。');
    check(zipBuffer.length <= SKILL_LIMITS.maxBundleZipBytes, '技能 ZIP 包不得超过 20 MiB。', 413);
    raw = await parseZipBuffer(zipBuffer);
  } else if (mode === 'folder') {
    check(Array.isArray(payload.entries), '请上传技能文件夹。');
    raw = payload.entries;
  } else {
    check(mode === 'text' && typeof payload.skillMd === 'string' && payload.skillMd.isWellFormed(), '请提供有效的 SKILL.md 文本。');
    raw = [{ path: 'SKILL.md', data: Buffer.from(payload.skillMd) }];
  }

  const entries = normalizeSkillEntries(raw);
  const main = entries.find(entry => entry.path === 'SKILL.md');
  const { title, slug, category, description, skillMd } = parseSkillDocument(decoder.decode(main.data), payload);
  main.data = Buffer.from(skillMd);
  const files = entries.map(describeFile);
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  check(totalBytes <= SKILL_LIMITS.maxUncompressedBytes, '技能包解压后不得超过 40 MiB。', 413);
  const hasBundle = entries.length > 1;
  const bundleBuffer = hasBundle ? await buildZipBuffer(entries) : null;
  const bundleSize = bundleBuffer?.length || 0;
  check(bundleSize <= SKILL_LIMITS.maxBundleZipBytes, '规范化后的技能包超出 20 MiB 限制。', 413);
  const count = kind => files.filter(file => file.kind === kind).length;
  return {
    skillMd, bundleBuffer, enabled, usageGuide,
    metadata: { title, slug, category, description, hasBundle,
      bundleFile: hasBundle ? 'bundle.zip' : null, bundleSize, bundleSha256: hasBundle ? sha256(bundleBuffer) : null,
      fileCount: files.length, scriptCount: count('script'), referenceCount: count('reference'),
      assetCount: count('asset'), totalBytes, files }
  };
}

// Visibility and usage guide changes invalidate editors without rebuilding the immutable bundle.
function currentRevision(meta) {
  return meta?.stateId ?? meta?.revId;
}

function summary({ revId, stateId, ...visible }) {
  return visible;
}

function versioned(meta) {
  return { ...summary(meta), revision: currentRevision(meta) };
}

function checkRevision(meta, expected) {
  if (expected !== undefined && expected !== currentRevision(meta)) throw conflict();
}

export function assertReadableSkill(user, meta) {
  if ((meta.scope === 'personal' && meta.authorId !== user.id) ||
      (meta.scope === 'global' && user.role !== 'admin')) throw notFound();
}

async function directories(path) {
  try {
    return (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Missing metadata marks a deleted/unpublished skill. Never treat a damaged
// record the same way: startup cleanup must preserve all recovery candidates.
const INVALID_META = Symbol('invalid skill metadata');

async function readMeta(dir) {
  try {
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
    const parent = basename(dirname(dir));
    const global = parent === 'global';
    if (meta?.version !== 1 || meta.id !== basename(dir) ||
        !(global ? GLOBAL_SKILL_ID_RE : PERSONAL_SKILL_ID_RE).test(meta.id) ||
        meta.scope !== (global ? 'global' : 'personal') || (!global && meta.authorId !== parent) ||
        typeof meta.revId !== 'string' || !REV_ID_RE.test(meta.revId) ||
        (meta.stateId !== undefined && (typeof meta.stateId !== 'string' || !REV_ID_RE.test(meta.stateId))) ||
        typeof meta.title !== 'string' || typeof meta.slug !== 'string' || typeof meta.description !== 'string' ||
        (meta.usageGuide !== undefined && (!global || typeof meta.usageGuide !== 'string' ||
          meta.usageGuide.length > SKILL_LIMITS.maxUsageGuideChars)) ||
        !CATEGORIES.has(meta.category) || !Number.isFinite(meta.updatedAt) ||
        typeof meta.enabled !== 'boolean' || typeof meta.hasBundle !== 'boolean' ||
        !Number.isSafeInteger(meta.totalBytes) || meta.totalBytes <= 0 ||
        !Number.isSafeInteger(meta.bundleSize) || (meta.hasBundle ? meta.bundleSize <= 0 : meta.bundleSize !== 0) ||
        !Array.isArray(meta.files) || !meta.files.every(file => typeof file?.path === 'string') ||
        !meta.files.some(file => file.path === 'SKILL.md')) return INVALID_META;
    return meta;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError || error.code === 'EISDIR') return INVALID_META;
    throw error;
  }
}

async function matchesArtifact(path, size, digest) {
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size !== size) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex') === digest;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}

async function publish(dir, meta) {
  const temp = join(dir, 'meta-' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(meta), { flag: 'wx', mode: 0o600, flush: true });
    await renameWithRetry(temp, join(dir, 'meta.json'));
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function discard(path) {
  return rm(path, { recursive: true, force: true, maxRetries: 2 }).catch(error =>
    console.warn('技能目录清理失败', error.code || error.name));
}

// Instances sharing a storage root also share startup cleanup and write queues.
const locks = new Map();
function serialize(dir, fn) {
  const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const next = (locks.get(key) || Promise.resolve()).then(fn);
  const settled = next.catch(() => {});
  locks.set(key, settled);
  settled.then(() => { if (locks.get(key) === settled) locks.delete(key); });
  return next;
}

export function createMuseSkills(storageRoot, { now = Date.now, isActiveUser = async () => true } = {}) {
  const root = resolve(storageRoot, 'muse-chat', 'skills');
  const globalDir = join(root, 'global');
  const usersDir = join(root, 'users');
  const ready = initialize();

  async function cleanScope(dir, pattern) {
    for (const id of await directories(dir)) {
      if (!pattern.test(id)) continue;
      const base = join(dir, id);
      const meta = await readMeta(base);
      if (meta === INVALID_META) {
        console.warn('技能元数据损坏，已保留修订', id);
        continue;
      }
      if (!meta) {
        await discard(base);
        continue;
      }
      const revisions = join(base, 'revisions');
      let names;
      try {
        names = await directories(revisions);
      } catch (error) {
        if (error.code !== 'ENOTDIR') throw error;
        console.warn('技能修订目录损坏，已保留原件', id);
        continue;
      }
      if (!names.includes(meta.revId)) continue;
      const temps = (await readdir(base, { withFileTypes: true }))
        .filter(entry => entry.isFile() && META_TEMP_RE.test(entry.name));
      if (names.length < 2 && !temps.length) continue;
      // Only pay the hash cost when about to remove a potential recovery copy.
      const current = join(revisions, meta.revId);
      const md = meta.files.find(f => f.path === 'SKILL.md');
      if (!await matchesArtifact(join(current, 'SKILL.md'), md.size, md.sha256) ||
          (meta.hasBundle && !await matchesArtifact(join(current, 'bundle.zip'), meta.bundleSize, meta.bundleSha256))) {
        console.warn('技能修订校验失败，已保留修订', id);
        continue;
      }
      for (const entry of temps) {
        await unlink(join(base, entry.name)).catch(error => console.warn('技能元数据临时文件清理失败', error.code));
      }
      for (const name of names) {
        if (name !== meta.revId) await discard(join(revisions, name));
      }
    }
  }

  async function initialize() {
    await mkdir(globalDir, { recursive: true });
    await mkdir(usersDir, { recursive: true });
    await serialize(globalDir, () => cleanScope(globalDir, GLOBAL_SKILL_ID_RE));
    for (const id of await directories(usersDir)) {
      const dir = join(usersDir, id);
      if (USER_ID_RE.test(id)) await serialize(dir, () => cleanScope(dir, PERSONAL_SKILL_ID_RE));
    }
  }

  async function withScopeLock(dir, fn) {
    await ready;
    return serialize(dir, fn);
  }

  function scopeFor(user, global) {
    if (global) return { dir: globalDir, pattern: GLOBAL_SKILL_ID_RE };
    check(USER_ID_RE.test(user?.id), '无效用户。', 403);
    return { dir: join(usersDir, user.id), pattern: PERSONAL_SKILL_ID_RE };
  }

  async function readCurrent(user, id, forTurn = false) {
    if (!SKILL_ID_RE.test(id)) throw notFound();
    const global = GLOBAL_SKILL_ID_RE.test(id);
    const base = join(scopeFor(user, global).dir, id);
    const meta = await readMeta(base);
    if (!meta || meta === INVALID_META || meta.id !== id) throw notFound();
    // Only turn preparation may consume an enabled shared skill on a member's behalf.
    if (!(forTurn && global && meta.enabled)) assertReadableSkill(user, meta);
    if (forTurn) check(meta.enabled, '无法调用已停用的技能。');
    return { meta, base, rev: join(base, 'revisions', meta.revId) };
  }

  function withSkill(user, id, fn) {
    return withScopeLock(scopeFor(user, GLOBAL_SKILL_ID_RE.test(id)).dir, async () => fn(await readCurrent(user, id)));
  }

  async function list(scope, forQuota = false) {
    const ids = (await directories(scope.dir)).filter(id => scope.pattern.test(id));
    const metas = await Promise.all(ids.map(id => readMeta(join(scope.dir, id))));
    if (forQuota) {
      // Global quotas only need the count. Unknown personal sizes must not count as zero.
      check(scope.dir === globalDir || !metas.includes(INVALID_META), '个人技能容量暂时无法核实。', 500);
      return metas.filter(Boolean);
    }
    return metas.filter(m => m && m !== INVALID_META).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function listGlobal() {
    await ready;
    return (await list(scopeFor(null, true))).map(versioned);
  }

  async function listForUser(user) {
    const shared = await listGlobal();
    const mine = await list(scopeFor(user, false));
    // Only public selection/help text and the two fields required for attachment budgeting.
    const visible = user.role === 'admin' ? shared : shared.filter(item => item.enabled).map(
      ({ id, title, slug, description, category, scope, enabled, hasBundle, bundleSize, usageGuide }) =>
        ({ id, title, slug, description, category, scope, enabled, hasBundle, bundleSize,
          ...(usageGuide ? { usageGuide } : {}) })
    );
    return [...visible,
      ...mine.filter(meta => meta.authorId === user.id).map(versioned)];
  }

  const readMd = rev => readFile(join(rev, 'SKILL.md'), 'utf8');
  function getSkill(user, id) {
    return withSkill(user, id, async ({ meta, rev }) => ({
      ...versioned(meta), skillMd: await readMd(rev)
    }));
  }

  function checkWrite(global, user, id) {
    if (global) check(user.role === 'admin', '仅管理员可管理全站技能。', 403);
    const scope = scopeFor(user, global);
    if (id != null && !scope.pattern.test(id)) throw notFound();
    return scope;
  }

  // Revision files are immutable: CPU-heavy rewrites happen outside both locks.
  async function prepareSkillUpdate(scope, id, user, payload) {
    await ready;
    checkWrite(scope === 'global', user, id);
    const { meta, rev } = await readCurrent(user, id);
    checkRevision(meta, payload.expectedRevision);
    const expectedRevId = currentRevision(meta);
    const replacing = payload.skillMd !== undefined || ['folder', 'zip'].includes(payload.mode);
    if (!replacing && (payload.enabled !== undefined || payload.usageGuide !== undefined) &&
        ['title', 'description', 'category', 'slug'].every(key => payload[key] === undefined || payload[key] === meta[key])) {
      return { expectedRevId, stateOnly: true, enabled: payload.enabled, usageGuide: normalizeUsageGuide(payload.usageGuide) };
    }
    let input = payload;
    if (!replacing) {
      try {
        input = meta.hasBundle ?
          { ...payload, mode: 'zip', zipBuffer: await readFile(join(rev, 'bundle.zip')) } :
          { ...payload, mode: 'text', skillMd: await readMd(rev) };
      } catch (error) {
        if (error.code === 'ENOENT') throw conflict();
        throw error;
      }
    }
    return { ...await prepareSkillArtifact(input), expectedRevId };
  }

  async function setDisplayState({ meta, base, rev }, enabled, usageGuide = meta.usageGuide) {
    check(typeof enabled === 'boolean', '启用状态必须为布尔值。');
    const next = { ...meta, enabled, updatedAt: now() };
    if (usageGuide) next.usageGuide = usageGuide;
    else delete next.usageGuide;
    if (enabled !== meta.enabled || next.usageGuide !== meta.usageGuide) next.stateId = randomUUID();
    const skillMd = await readMd(rev);
    await publish(base, next);
    return { ...versioned(next), skillMd };
  }

  function toggleGlobalEnabled(id, enabled, expectedRevision) {
    if (!GLOBAL_SKILL_ID_RE.test(id)) throw notFound();
    return withSkill({ role: 'admin' }, id, item => {
      checkRevision(item.meta, expectedRevision);
      return setDisplayState(item, enabled);
    });
  }

  function commit(global, user, id, prepared) {
    const scope = checkWrite(global, user, id);
    return withScopeLock(scope.dir, async () => {
      if (!global) check(await isActiveUser(user.id), '账号不可用。', 403);
      const previous = id ? await readCurrent(user, id) : null;
      if (currentRevision(previous?.meta) !== prepared.expectedRevId) throw conflict();
      check(global || prepared.usageGuide === undefined, '只有全站共享技能可以填写公开使用说明。');
      if (prepared.stateOnly) {
        const enabled = prepared.enabled === undefined ? previous.meta.enabled : prepared.enabled;
        return setDisplayState(previous, enabled, prepared.usageGuide);
      }
      const usageGuide = prepared.usageGuide ?? previous?.meta.usageGuide;
      const { metadata, bundleBuffer, skillMd } = prepared;
      const all = global && id ? [] : await list(scope, true);
      const maxCount = global ? SKILL_LIMITS.maxGlobalSkills : SKILL_LIMITS.maxPersonalSkills;
      check(id || all.length < maxCount, '已达到技能数量上限（' + maxCount + '）。', 413);
      if (!global) {
        const bytes = m => m.hasBundle ? m.bundleSize : m.totalBytes;
        const used = all.reduce((n, m) => m.id === id ? n : n + bytes(m), 0);
        check(used + bytes(metadata) <= SKILL_LIMITS.maxPersonalTotalBytes, '个人技能总容量不得超过 100 MiB。', 413);
      }
      const timestamp = now();
      const meta = {
        version: 1, id: id || (global ? 'mskg-' : 'mskp-') + randomUUID(),
        scope: global ? 'global' : 'personal', authorId: previous?.meta.authorId ?? user.id,
        createdAt: previous?.meta.createdAt ?? timestamp, updatedAt: timestamp,
        enabled: prepared.enabled ?? previous?.meta.enabled ?? true,
        revId: randomUUID(), ...metadata, ...(usageGuide ? { usageGuide } : {})
      };
      const base = join(scope.dir, meta.id);
      const rev = join(base, 'revisions', meta.revId);
      const opts = { flag: 'wx', mode: 0o600, flush: true };
      try {
        await mkdir(rev, { recursive: true });
        await writeFile(join(rev, 'SKILL.md'), skillMd, opts);
        if (bundleBuffer) await writeFile(join(rev, 'bundle.zip'), bundleBuffer, opts);
        await publish(base, meta);
      } catch (error) {
        await discard(previous ? rev : base);
        throw error;
      }
      if (previous) await discard(previous.rev);
      return { ...versioned(meta), skillMd };
    });
  }

  function remove(global, user, id, expectedRevision) {
    const scope = checkWrite(global, user, id);
    return withScopeLock(scope.dir, async () => {
      const { base, meta } = await readCurrent(user, id);
      checkRevision(meta, expectedRevision);
      await unlink(join(base, 'meta.json'));
      await discard(base);
    });
  }

  function deleteUserSkills(userId) {
    const scope = scopeFor({ id: userId }, false);
    return withScopeLock(scope.dir, () => rm(scope.dir, { recursive: true, force: true, maxRetries: 2 }));
  }

  function readPreviewFile(user, id, path) {
    return withSkill(user, id, async ({ meta, rev }) => {
      const file = meta.files.find(item => item.path === path);
      check(file, '文件不存在。', 404);
      check(file.textPreviewable, '仅支持预览不超过 256 KiB 的 UTF-8 文本。', 415);
      const content = path === 'SKILL.md' ? await readMd(rev) :
        (await readZipEntryFromFile(join(rev, 'bundle.zip'), path, { maxBytes: SKILL_LIMITS.maxPreviewBytes })).toString('utf8');
      return { path, size: file.size, content };
    });
  }

  async function getDownloadPayload(user, id, { format = 'zip', openFile = false } = {}) {
    check(['zip', 'md'].includes(format), '下载格式仅支持 zip 或 md。');
    const zip = format === 'zip';
    const result = await withSkill(user, id, async ({ meta, rev }) => {
      const name = meta.slug + (zip ? '-skill.zip' : '-SKILL.md');
      const mime = zip ? 'application/zip' : 'text/markdown; charset=utf-8';
      if (zip && !meta.hasBundle) return { name, mime, data: await readFile(join(rev, 'SKILL.md')) };
      const path = join(rev, zip ? 'bundle.zip' : 'SKILL.md');
      const { size, mtimeMs } = await stat(path);
      // Open under the revision lock; the HTTP response owns the handle, not the lock.
      const file = { name, mime, path, size, mtimeMs };
      if (openFile) file.handle = await open(path, 'r');
      return file;
    });
    if (!result.data) return result;
    const buffer = await buildZipBuffer([{ path: 'SKILL.md', data: result.data }]);
    return { name: result.name, mime: result.mime, buffer, size: buffer.length };
  }

  async function snapshotForTurn(user, skillIds, turnSkillDir) {
    check(Array.isArray(skillIds) && skillIds.every(id => typeof id === 'string' && SKILL_ID_RE.test(id)), '技能编号不正确。');
    const ids = [...new Set(skillIds)];
    check(ids.length <= SKILL_LIMITS.maxSkillsPerTurn, '每轮最多附带 3 个技能。');
    async function capture() {
      const skills = [];
      for (const id of ids) {
        const { meta, rev } = await readCurrent(user, id, true);
        const bundlePath = meta.hasBundle ? join(turnSkillDir, id + '.zip') : null;
        if (bundlePath) {
          await mkdir(turnSkillDir, { recursive: true });
          await copyFile(join(rev, 'bundle.zip'), bundlePath);
        }
        const { usageGuide, ...snapshot } = summary(meta);
        skills.push({ ...snapshot, skillMd: await readMd(rev), bundlePath });
      }
      return skills;
    }
    // Always take shared before personal to avoid lock order inversion on mixed turns.
    const personal = ids.some(id => PERSONAL_SKILL_ID_RE.test(id)) ?
      () => withScopeLock(scopeFor(user, false).dir, capture) : capture;
    return ids.some(id => GLOBAL_SKILL_ID_RE.test(id)) ? withScopeLock(globalDir, personal) : personal();
  }

  return {
    ready, assertReadableSkill, listForUser, listGlobal, getSkill, prepareSkillArtifact, prepareSkillUpdate,
    commitCreatePersonal: (user, prepared) => commit(false, user, null, prepared),
    commitUpdatePersonal: (user, id, prepared) => commit(false, user, id, prepared),
    commitCreateGlobal: (user, prepared) => commit(true, user, null, prepared),
    commitUpdateGlobal: (user, id, prepared) => commit(true, user, id, prepared),
    createPersonal: async (user, payload) => commit(false, user, null, await prepareSkillArtifact(payload)),
    createGlobal: async (user, payload) => commit(true, user, null, await prepareSkillArtifact(payload)),
    updatePersonal: async (user, id, payload) => commit(false, user, id, await prepareSkillUpdate('personal', id, user, payload)),
    updateGlobal: async (user, id, payload) => commit(true, user, id, await prepareSkillUpdate('global', id, user, payload)),
    toggleGlobalEnabled, deletePersonal: (user, id, expectedRevision) => remove(false, user, id, expectedRevision),
    deleteGlobal: (user, id, expectedRevision) => remove(true, user, id, expectedRevision), deleteUserSkills,
    readPreviewFile, getDownloadPayload, snapshotForTurn
  };
}
