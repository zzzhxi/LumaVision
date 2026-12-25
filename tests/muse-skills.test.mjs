import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildZipBuffer, parseZipBuffer, crc32, readZipEntryFromFile } from '../muse-skills-zip.mjs';
import { SKILL_LIMITS, createMuseSkills, normalizeSkillEntries, parseSkillDocument } from '../muse-skills.mjs';
import { once as skillServerOnce } from 'node:events';
import { createApp as createSkillApp } from '../server.mjs';
import { createMuseChat as createSkillChat, buildSkillUpstreamPayload } from '../muse-chat.mjs';
import { MuseQuotaExhaustedError } from '../muse-media-utils.mjs';
import { QUOTA_EXHAUSTED_RE, attachMuseReferences as attachSkillRefs } from './lib/local-chat-fixture.mjs';
import { createHash as skillHash, randomUUID as skillUUID } from 'node:crypto';
import { truncate as sizeSkillFixture } from 'node:fs/promises';
import { basename as skillBasename } from 'node:path';
import { skipBrowser as skipSkillsBrowser, withBrowser as withSkillsBrowser } from './browser-fixture.mjs';

function zipCentralOffset(buffer) {
  return buffer.readUInt32LE(buffer.length - 6);
}

test('技能 ZIP：CRC32、规范头、STORE/DEFLATE、空文件与中文路径确定性往返', async () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const files = [
    { path: 'SKILL.md', data: Buffer.from('a') },
    { path: 'references/文字.txt', data: Buffer.from('示例'.repeat(100)) },
    { path: 'scripts/__init__.py', data: Buffer.alloc(0) }
  ];
  const zip = await buildZipBuffer(files);
  assert.deepEqual(await buildZipBuffer([...files].reverse()), zip);
  const central = zipCentralOffset(zip);
  assert.equal(zip.readUInt16LE(central + 4), 0x031e);
  assert.equal(zip.readUInt16LE(central + 8), 0x0800);
  assert.equal(zip.readUInt32LE(central + 38) >>> 16, 0o100644);
  assert.equal(zip.readUInt16LE(central + 10), 0);
  assert.equal(zip.readUInt16LE(central + 46 + files[0].path.length + 10), 8);
  assert.deepEqual(await parseZipBuffer(zip), files);
  await assert.rejects(parseZipBuffer(zip, { maxFiles: 2 }), { status: 413 });
  await assert.rejects(parseZipBuffer(zip, { maxTotalUncompressedBytes: files[1].data.length }), { status: 413 });
});

test('技能 ZIP：流式描述符、独立本地扩展区、注释内伪签名和 Latin-1 回退', async () => {
  const files = [{ path: 'a', data: Buffer.from('测试'.repeat(100)) }];
  const zip = await buildZipBuffer(files);
  const central = zipCentralOffset(zip);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50);
  zip.copy(descriptor, 4, 14, 26);
  const extra = Buffer.from([0xfe, 0xca, 1, 0, 0]);
  zip.writeUInt16LE(extra.length, 28);
  zip.fill(0, 14, 26);
  zip.writeUInt16LE(8, 6);
  zip.writeUInt16LE(8, central + 8);
  zip.writeUInt32LE(central + extra.length + descriptor.length, zip.length - 6);
  const comment = Buffer.alloc(40);
  comment.writeUInt32LE(0x06054b50);
  zip.writeUInt16LE(comment.length, zip.length - 2);
  const streamed = Buffer.concat([zip.subarray(0, 31), extra, zip.subarray(31, central), descriptor, zip.subarray(central), comment]);
  assert.deepEqual(await parseZipBuffer(streamed), files);
  const latin = await buildZipBuffer(files);
  latin[30] = latin[central + 46] = 0xe9;
  await assert.rejects(parseZipBuffer(latin), { status: 400 });
  latin.writeUInt16LE(0, 6);
  latin.writeUInt16LE(0, central + 8);
  assert.equal((await parseZipBuffer(latin))[0].path, 'é');
});

test('技能 ZIP：按偏移预览只解压指定文件，路径精确匹配并限制大小', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'luma-zip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'bundle.zip');
  const data = Buffer.from('可预览的文本'.repeat(100));
  const zip = await buildZipBuffer([
    { path: 'a', data: Buffer.from('x') },
    { path: 'b', data },
    { path: 'c', data: Buffer.alloc(0) }
  ]);
  zip[31] ^= 1; // Unrelated entry now has an invalid CRC.
  await writeFile(file, zip);
  assert.deepEqual(await readZipEntryFromFile(file, 'b', { maxBytes: data.length }), data);
  assert.equal((await readZipEntryFromFile(file, 'c', { maxBytes: 0 })).length, 0);
  await assert.rejects(readZipEntryFromFile(file, 'B'), { status: 404 });
  await assert.rejects(readZipEntryFromFile(file, 'b', { maxBytes: data.length - 1 }), { status: 413 });
  await assert.rejects(readZipEntryFromFile(file, 'a'), { status: 400 });
});

test('技能 ZIP：拒绝路径穿越、符号链接、加密、损坏、分卷、ZIP64 与不支持的压缩方式', async () => {
  for (const path of ['../test', 'safe\\..\\test', '/test', 'C:\\test', '\\\\host\\test']) {
    const invalid = await buildZipBuffer([{ path, data: Buffer.from('x') }]);
    await assert.rejects(parseZipBuffer(invalid), { status: 400 });
  }
  const zip = await buildZipBuffer([{ path: 'a', data: Buffer.from('x') }]);
  const central = zipCentralOffset(zip);
  for (const mutate of [
    b => b.writeUInt32LE((0o120777 << 16) >>> 0, central + 38),
    b => { b.writeUInt16LE(1, 6); b.writeUInt16LE(1, central + 8); },
    b => { b.writeUInt16LE(12, 8); b.writeUInt16LE(12, central + 10); },
    b => { b[31] ^= 1; },
    b => { b[30] = b[central + 46] = 0; },
    b => b.writeUInt16LE(1, b.length - 18),
    b => b.writeUInt32LE(0xffffffff, central + 24),
    b => b.writeUInt32LE(0xffffffff, b.length - 6),
    b => b.writeUInt16LE(0xffff, 28),
    b => b.writeUInt16LE(0xffff, central + 28),
    b => b.writeUInt32LE(central, central + 42),
    b => b.writeUInt32LE(0, 14)
  ]) {
    const copy = Buffer.from(zip);
    mutate(copy);
    await assert.rejects(parseZipBuffer(copy), { status: 400 });
  }
  await assert.rejects(parseZipBuffer(zip.subarray(0, -1)), { status: 400 });
});

test('技能 ZIP：目录不占文件额度，原始条目和虚报解压长度仍受限', async () => {
  const zip = await buildZipBuffer([
    { path: 'a/', data: Buffer.alloc(0) },
    { path: 'a/b', data: Buffer.from('x') }
  ]);
  assert.equal((await parseZipBuffer(zip, { maxFiles: 1 })).length, 1);
  await assert.rejects(parseZipBuffer(zip, { maxRawEntries: 1 }), { status: 413 });
  const packed = await buildZipBuffer([{ path: 'x', data: Buffer.alloc(128 * 1024) }]);
  packed.writeUInt32LE(1, 22);
  packed.writeUInt32LE(1, zipCentralOffset(packed) + 24);
  await assert.rejects(parseZipBuffer(packed, { maxFileBytes: 1024 }), { status: 413 });
});

const skillEntry = (path, text = '') => ({ path, data: Buffer.from(text) });
const sampleSkill = [
  skillEntry('demo/skill.md', '---\nname: demo\ncategory: workflow\n---\n# 创作任务'),
  skillEntry('demo/scripts/__init__.py'),
  skillEntry('demo/references/参考.txt', '故事板'),
  skillEntry('demo/assets/image.bin', [0, 255])
];

async function skillRepo(t) {
  const root = await mkdtemp(join(tmpdir(), 'luma-skill-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = { id: 'user-' + skillUUID(), role: 'user' };
  const store = createMuseSkills(root);
  await store.ready;
  return { root, user, store, parent: join(root, 'muse-chat', 'skills', 'users', user.id) };
}

test('技能文件：先清除冗余和剥离顶层，再限制深度、字节、大小写冲突与危险路径', async t => {
  const { store, user } = await skillRepo(t);
  const deep = 'a/b/c/d/e/f/g/' + '字'.repeat(75);
  const entries = [...sampleSkill, skillEntry('demo/' + deep),
    ...Array.from({ length: 105 }, (_, i) => skillEntry('__MACOSX/' + i)), skillEntry('.git/config'), skillEntry('._test')];
  const skill = await store.createPersonal(user, { mode: 'zip', zipBuffer: await buildZipBuffer(entries) });
  assert.deepEqual([skill.fileCount, skill.scriptCount, skill.referenceCount, skill.assetCount], [5, 1, 1, 1]);
  assert.ok(skill.files.some(file => file.path === deep));
  assert.equal((await store.readPreviewFile(user, skill.id, 'scripts/__init__.py')).content, '');
  assert.equal((await store.readPreviewFile(user, skill.id, 'references/参考.txt')).content, '故事板');
  await assert.rejects(store.readPreviewFile(user, skill.id, 'assets/image.bin'), { status: 415 });
  await assert.rejects(store.readPreviewFile(user, skill.id, '../SKILL.md'), { status: 404 });
  const main = skillEntry('SKILL.md', 'test');
  for (const invalid of ['../bad', 'a/./b', 'a//b', 'C:\\bad', '/bad', 'a:1', 'x\u0001', 'x.', 'a /b', 'x ',
    'CON.txt', 'com1.zip', 'Lpt0', 'skill.MD', 'a/b/c/d/e/f/g/h/i', deep + '字']) {
    assert.throws(() => normalizeSkillEntries([main, skillEntry(invalid)]), { status: 400 }, invalid);
  }
  assert.throws(() => normalizeSkillEntries([main, skillEntry('Scripts'), skillEntry('scripts/run.py')]), { status: 400 });
  assert.throws(() => normalizeSkillEntries([skillEntry('a/skill.md', 'x'), skillEntry('b/file')]), { status: 400 });
  for (const data of [[0], [255], '  ']) {
    assert.throws(() => normalizeSkillEntries([skillEntry('SKILL.md', data)]), { status: 400 });
  }
  await assert.rejects(store.createPersonal(user, { skillMd: 'x'.repeat(32_000) }), { status: 413 });
  await assert.rejects(store.createPersonal(user, { mode: 'folder',
    entries: [main, ...Array.from({ length: 100 }, (_, i) => skillEntry('f' + i))] }), { status: 413 });
});

test('SKILL.md：标题与覆盖优先级、块标量、引号、单行 YAML 及非空正文', () => {
  const raw = "---\nname: '示例''标题'\nslug: My Test\ncategory: workflow\ndescription: >\n  第一行\n  第二行\n---\n# 默认";
  const doc = parseSkillDocument(raw);
  assert.equal(doc.title, "示例'标题");
  assert.equal(doc.slug, 'my-test');
  assert.equal(doc.description, '第一行 第二行');
  assert.equal(parseSkillDocument('# 默认').title, '默认');
  const custom = parseSkillDocument(raw, { title: '改"名\\\n---\r\nname: x', category: 'unknown', description: '覆盖' });
  assert.equal(custom.category, 'custom');
  assert.equal(custom.description, '覆盖');
  assert.equal(custom.title, '改"名\\ --- name: x');
  assert.deepEqual(parseSkillDocument(custom.skillMd), custom);
  assert.throws(() => parseSkillDocument('---\nname: t\n---\n '), { status: 400 });
  const extended = parseSkillDocument('---\nname: title\nlicense: MIT\nallowed-tools: None\nmetadata:\n  key: value\n---\nbody');
  assert.equal(extended.body, 'body');
  assert.doesNotMatch(extended.skillMd, /license:|allowed-tools:|metadata:/);
});

test('技能不可变修订：元数据重打包、过期提交 409、并发快照和删除、启动清扫', async t => {
  const { store, root, parent, user } = await skillRepo(t);
  const created = await store.createPersonal(user, { mode: 'folder', entries: sampleSkill });
  const dir = join(parent, created.id);
  const meta = async () => JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
  const first = await meta();
  assert.deepEqual((await readdir(join(dir, 'revisions', first.revId))).sort(), ['SKILL.md', 'bundle.zip']);
  const plan = await store.prepareSkillUpdate('personal', created.id, user, { title: '修改' });
  const stale = await store.prepareSkillUpdate('personal', created.id, user, { title: '竞争' });
  const turn = join(root, 'snapshot');
  const [captured, updated] = await Promise.all([
    store.snapshotForTurn(user, [created.id, created.id], turn), store.commitUpdatePersonal(user, created.id, plan)
  ]);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].skillMd, created.skillMd);
  assert.notEqual(updated.bundleSha256, first.bundleSha256);
  assert.equal(updated.category, 'workflow');
  assert.equal(updated.title, '修改');
  const next = await meta();
  assert.notEqual(next.revId, first.revId);
  assert.deepEqual(await readdir(join(dir, 'revisions')), [next.revId]);
  const zip = await readFile(join(dir, 'revisions', next.revId, 'bundle.zip'));
  const md = (await parseZipBuffer(zip)).find(entry => entry.path === 'SKILL.md').data;
  assert.equal(md.toString(), updated.skillMd);
  assert.equal(skillHash('sha256').update(md).digest('hex'), updated.files.find(f => f.path === 'SKILL.md').sha256);
  await assert.rejects(store.commitUpdatePersonal(user, created.id, stale), { status: 409 });
  const broken = join(parent, 'mskp-' + skillUUID());
  await mkdir(broken);
  await mkdir(join(dir, 'revisions', 'orphan'));
  const restarted = createMuseSkills(root);
  await restarted.ready;
  assert.deepEqual(await readdir(parent), [created.id]);
  assert.deepEqual(await readdir(join(dir, 'revisions')), [next.revId]);
  const [snap] = await Promise.all([restarted.snapshotForTurn(user, [created.id], join(root, 'second')),
    restarted.deletePersonal(user, created.id)]);
  assert.ok((await readFile(snap[0].bundlePath)).equals(zip));
  assert.equal(skillHash('sha256').update(await readFile(captured[0].bundlePath)).digest('hex'), first.bundleSha256);
  await assert.rejects(restarted.getSkill(user, created.id), { status: 404 });
});

test('技能启动清扫：只移除健康记录下遗留的发布临时文件', async t => {
  const { store, root, parent, user } = await skillRepo(t);
  const { id } = await store.createPersonal(user, { skillMd: '# 示例' });
  const base = join(parent, id);
  const stale = join(base, 'meta-' + skillUUID() + '.tmp');
  const other = join(base, 'meta-notes.tmp');
  await writeFile(stale, 'incomplete');
  await writeFile(other, 'keep');
  await createMuseSkills(root).ready;
  await assert.rejects(readFile(stale), { code: 'ENOENT' });
  assert.equal(await readFile(other, 'utf8'), 'keep');
  assert.equal((await store.getSkill(user, id)).title, '示例');
});

test('个人技能配额：并发数量上限、计量按净增量、注销后拒绝在途写入', async t => {
  const { root, parent, user, store } = await skillRepo(t);
  const payload = { skillMd: '配额' };
  const attempts = await Promise.allSettled(Array.from({ length: 31 }, () => store.createPersonal(user, payload)));
  const saved = attempts.filter(item => item.status === 'fulfilled').map(item => item.value);
  assert.equal(saved.length, SKILL_LIMITS.maxPersonalSkills);
  assert.equal(attempts.find(item => item.status === 'rejected').reason.status, 413);
  // Simulate an exactly full budget without allocating 100 MiB of temporary files.
  const metaPath = join(parent, saved[0].id, 'meta.json');
  const meta = JSON.parse(await readFile(metaPath, 'utf8'));
  meta.hasBundle = true;
  meta.bundleSize = SKILL_LIMITS.maxPersonalTotalBytes - saved.slice(1).reduce((n, item) => n + item.totalBytes, 0);
  await writeFile(metaPath, JSON.stringify(meta));
  await store.updatePersonal(user, saved[1].id, payload);
  await assert.rejects(store.updatePersonal(user, saved[1].id, { skillMd: '配额+1' }), { status: 413 });
  const inactive = createMuseSkills(root, { isActiveUser: async () => false });
  const prepared = await inactive.prepareSkillArtifact(payload);
  await inactive.deleteUserSkills(user.id);
  await assert.rejects(inactive.commitCreatePersonal(user, prepared), { status: 403 });
  await assert.rejects(stat(parent), { code: 'ENOENT' });
});

async function setupSkillHttp(t, driver) {
  const root = await mkdtemp(join(tmpdir(), 'luma-skills-http-'));
  const app = await createSkillApp({
    storageRoot: root,
    museChatDriver: driver,
    museSessionFetch: async () => Response.json({ status: 'assigned', vm_id: 'test', vm_state: 'RUNNING' })
  });
  app.server.listen(0, '127.0.0.1');
  await skillServerOnce(app.server, 'listening');
  t.after(async () => {
    await new Promise(resolve => {
      app.server.close(resolve);
      app.server.closeAllConnections();
    });
    await app.closeMuse();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const users = {}, cookies = {};
  for (const name of ['admin', 'member', 'other']) {
    users[name] = await app.auth.upsertByEmail(name + '@skills.test', { nickname: name });
    cookies[name] = 'luma_session=' + (await app.auth.createSession(users[name].id)).token;
  }
  await app.auth.requestCreator(users.member.id, { social: { x: 'https://x.com/member' } });
  await app.auth.reviewCreator(users.member.id, { decision: 'approve', actorId: users.admin.id });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const request = (path, { actor = 'member', method = 'GET', body, headers } = {}) => {
    const json = body !== undefined && !(body instanceof FormData);
    return fetch(base + path, {
      method,
      headers: {
        ...(actor ? { cookie: cookies[actor] } : {}),
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...headers
      },
      body: json ? JSON.stringify(body) : body
    });
  };
  return { app, root, users, cookies, base, request };
}

const mySkills = '/api/muse-chat/skills';
const sharedSkills = '/api/admin/muse-chat/skills';

function skillForm(metadata, contents = []) {
  const form = new FormData();
  form.append('metadata', JSON.stringify(metadata));
  contents.forEach((bytes, i) => form.append('files', new Blob([bytes]), metadata.mode === 'zip' ? 'skill.zip' : 'f-' + i + '.bin'));
  return form;
}

async function skillResponse(response, status = 200) {
  const res = await response;
  const data = await res.json();
  assert.equal(res.status, status, res.url + ': ' + (data.error || res.status));
  return data;
}

test('skill HTTP: login, same-origin, owner isolation and message payloads for JSON and multipart', async t => {
  const { request, app } = await setupSkillHttp(t);
  const post = { method: 'POST', body: { skillMd: '# 私人风格\n图案', scope: 'global', enabled: true } };
  await skillResponse(request(mySkills, { actor: null }), 401);
  await skillResponse(request(sharedSkills, { actor: null }), 401);
  await skillResponse(request(sharedSkills), 403);
  await skillResponse(request(sharedSkills, post), 403);
  for (const path of [mySkills, sharedSkills]) {
    await skillResponse(request(path, { ...post, actor: 'admin', headers: { origin: 'https://other.test' } }), 403);
  }

  const { skill } = await skillResponse(request(mySkills, post), 201);
  assert.equal(skill.scope, 'personal');
  assert.equal(skill.hasBundle, false);
  const url = mySkills + '/' + skill.id;
  assert.equal((await skillResponse(request(url))).skill.skillMd, skill.skillMd);
  const { skills, limits } = await skillResponse(request(mySkills));
  assert.equal(limits.maxSkillsPerTurn, 3);
  assert.equal(skills.length, 1);
  assert.ok(!('skillMd' in skills[0]));
  assert.deepEqual((await skillResponse(request(mySkills, { actor: 'other' }))).skills, []);
  for (const suffix of ['', '/file?path=SKILL.md', '/download', '/download?format=md']) {
    await skillResponse(request(url + suffix, { actor: 'other' }), 404);
  }
  await skillResponse(request(url, { actor: 'admin' }), 404);
  await skillResponse(request(url, { actor: 'other', method: 'PATCH', body: { title: '越权' } }), 404);
  await skillResponse(request(url, { actor: 'other', method: 'DELETE' }), 404);
  await app.museChat.saveConfig({ enabled: true });
  const { thread } = await skillResponse(request('/api/muse-chat/threads', { method: 'POST' }), 201);
  const invalid = { text: 'test', skillIds: [99] };
  for (const body of [invalid, skillForm(invalid)]) {
    const { error } = await skillResponse(request('/api/muse-chat/threads/' + thread.id + '/messages', { method: 'POST', body }), 400);
    assert.match(error, /技能/);
  }
  assert.deepEqual(await skillResponse(request(url, { method: 'DELETE' })), { deleted: skill.id });
  await skillResponse(request(url), 404);
});

test('skill HTTP: validate metadata and file alignment, preview by exact path, safe ZIP and Markdown downloads', async t => {
  const { request, app } = await setupSkillHttp(t);
  const folder = { mode: 'folder', filePaths: ['光影/SKILL.md', '光影/references/色彩.md', '光影/assets/a.bin'] };
  const malformed = [
    { mode: 'zip' }, { mode: 'other', skillMd: 'x' }, { enabled: 1, skillMd: 'x' }, { title: null, skillMd: 'x' },
    { skillMd: {} }, { mode: 'metadata' }, skillForm([]), skillForm('text'),
    skillForm({ mode: 'zip' }), skillForm({ mode: 'zip' }, ['x', 'y']), skillForm({ mode: 'text' }, ['x']),
    skillForm({ mode: 'folder', filePaths: [] }), skillForm(folder, ['x']),
    skillForm({ mode: 'folder', filePaths: [0] }, ['x']), skillForm({ mode: 'folder', filePaths: [' '] }, ['x']),
    skillForm({ ...folder, enabled: 'true' }, ['x', 'y', 'z']), skillForm({ ...folder, description: [] }, ['x', 'y', 'z'])
  ];
  for (const body of malformed) await skillResponse(request(mySkills, { method: 'POST', body }), 400);
  assert.equal(app.metrics().uploads.active, 0);
  const body = skillForm(folder, ['# 光影\n测试', '红蓝', Buffer.from([0, 255])]);
  const { skill } = await skillResponse(request(mySkills, { method: 'POST', body }), 201);
  const url = mySkills + '/' + skill.id;
  const preview = await request(url + '/file?path=' + encodeURIComponent('references/色彩.md'));
  assert.equal(preview.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await skillResponse(preview), { path: 'references/色彩.md', size: 6, content: '红蓝' });
  await skillResponse(request(url + '/file?path=assets/a.bin'), 415);
  await skillResponse(request(url + '/file?path=../SKILL.md'), 404);
  await skillResponse(request(url + '/download?format='), 400);
  await skillResponse(request(url + '/download?format=html'), 400);

  async function download(format, name, mime) {
    const path = url + '/download' + format;
    const response = await request(path);
    const data = Buffer.from(await response.arrayBuffer());
    const head = await request(path, { method: 'HEAD' });
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    for (const res of [response, head]) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), mime);
      assert.equal(Number(res.headers.get('content-length')), data.length);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
      const cd = res.headers.get('content-disposition');
      assert.match(cd, /^attachment; /);
      assert.ok(cd.endsWith("filename*=UTF-8''" + encodeURIComponent(name)));
    }
    return data;
  }
  const zip = await download('', skill.slug + '-skill.zip', 'application/zip');
  assert.equal(zip.length, skill.bundleSize);
  const range = await request(url + '/download', { headers: { range: 'bytes=0-3' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), zip.subarray(0, 4));
  assert.equal((await download('?format=md', skill.slug + '-SKILL.md', 'text/markdown; charset=utf-8')).toString(), skill.skillMd);
  const { skill: replaced } = await skillResponse(request(url, { method: 'PATCH', body: { skillMd: '替换纯文本' } }));
  assert.equal(replaced.hasBundle, false);
  const textZip = await download('?format=zip', replaced.slug + '-skill.zip', 'application/zip');
  assert.equal(textZip.readUInt32LE(0), 0x04034b50);
});

test('skill HTTP: public guide is optional, revision-guarded and independent of the skill files', async t => {
  const { request, app, users, root } = await setupSkillHttp(t);
  const actor = 'admin';
  const skillMd = '---\nname: 分镜\ndescription: 一句简介\nusageGuide: 文件内字段\n---\n秘密正文';
  const create = body => request(sharedSkills, { actor, method: 'POST', body });
  const { skill } = await skillResponse(create(skillForm({ mode: 'folder', filePaths: ['SKILL.md', 'notes.txt'] },
    [skillMd, '私有参考'])), 201);
  const url = sharedSkills + '/' + skill.id;
  const patch = async (body, code = 200) => (await skillResponse(request(url, { actor, method: 'PATCH', body }), code)).skill;
  const listed = async () => (await skillResponse(request(mySkills))).skills.find(s => s.id === skill.id);
  assert.equal((await listed()).usageGuide, undefined);
  const usageGuide = '适用：分镜 🎬\n提供：故事\n示例：' + '雨'.repeat(320);
  const updated = await patch({ usageGuide: usageGuide.replaceAll('\n', '\r\n'), expectedRevision: skill.revision });
  assert.notEqual(updated.revision, skill.revision);
  assert.equal(updated.skillMd, skill.skillMd);
  assert.equal(updated.bundleSha256, skill.bundleSha256);
  assert.equal((await listed()).description, '一句简介');
  assert.equal((await listed()).usageGuide, usageGuide);
  await patch({ usageGuide: 'old', expectedRevision: skill.revision }, 409);
  await skillResponse(request(url, { method: 'PATCH', body: { usageGuide: 'member' } }), 403);
  await skillResponse(request(mySkills, { method: 'POST', body: { skillMd, usageGuide } }), 400);
  for (const bad of [null, {}, '长'.repeat(4001), '\0', '\ud800']) await patch({ usageGuide: bad }, 400);
  const disabled = await patch({ enabled: false, expectedRevision: updated.revision });
  assert.equal(disabled.usageGuide, usageGuide);
  assert.equal(await listed(), undefined);
  const replaced = await patch({ skillMd: '# New', expectedRevision: disabled.revision });
  assert.equal(replaced.usageGuide, usageGuide);
  assert.equal(replaced.enabled, false);
  const max = '字'.repeat(4000);
  const enabled = await patch({ enabled: true, usageGuide: max, expectedRevision: replaced.revision });
  assert.equal((await listed()).usageGuide, max);
  const [snapshot] = await app.museChat.skills.snapshotForTurn(users.member, [skill.id], join(root, 'test-turn'));
  assert.equal(snapshot.usageGuide, undefined);
  assert.doesNotMatch(snapshot.skillMd, /字/);
  await patch({ usageGuide: '', expectedRevision: enabled.revision });
  assert.equal((await listed()).usageGuide, undefined);
});

test('skill HTTP: prepare global ZIP updates outside the admin lock; disabled skills stay private until enabled', async t => {
  const { request, app } = await setupSkillHttp(t);
  const calls = [];
  const { auth, museChat: { skills } } = app;
  let locked = false;
  const withAuthLock = auth.withAuthLock.bind(auth);
  t.mock.method(auth, 'withAuthLock', operation => withAuthLock(async () => {
    locked = true;
    try { return await operation(); } finally { locked = false; }
  }));
  for (const method of ['prepareSkillArtifact', 'prepareSkillUpdate', 'commitCreateGlobal', 'commitUpdateGlobal', 'toggleGlobalEnabled']) {
    const original = skills[method].bind(skills);
    t.mock.method(skills, method, (...args) => {
      calls.push([method, locked, app.metrics().uploads.active]);
      return original(...args);
    });
  }

  const zip = await buildZipBuffer([
    { path: 'SKILL.md', data: Buffer.from('# 共享\n使用模板') },
    { path: 'scripts/example.py', data: Buffer.from('# inert fixture') }
  ]);
  const upload = () => skillForm({ mode: 'zip' }, [zip]);
  const { skill } = await skillResponse(request(sharedSkills, { actor: 'admin', method: 'POST', body: upload() }), 201);
  const url = mySkills + '/' + skill.id;
  const adminUrl = sharedSkills + '/' + skill.id;
  const patch = async body => (await skillResponse(request(adminUrl, { method: 'PATCH', actor: 'admin', body }))).skill;
  assert.equal(skill.scope, 'global');
  assert.equal(skill.enabled, true);
  assert.equal(skill.scriptCount, 1);
  assert.equal((await skillResponse(request(mySkills))).skills[0].id, skill.id);
  await skillResponse(request(url, { method: 'PATCH', body: { title: '越权' } }), 403);
  await skillResponse(request(url, { method: 'DELETE', actor: 'admin' }), 403);
  await skillResponse(request(adminUrl, { method: 'DELETE' }), 403);
  assert.equal((await patch({ enabled: false })).enabled, false);
  const edited = await patch({ title: '全站模板' });
  assert.equal(edited.enabled, false);
  assert.equal(edited.scriptCount, 1);
  assert.notEqual(edited.bundleSha256, skill.bundleSha256);
  assert.equal((await patch(upload())).enabled, false);
  assert.deepEqual(calls, [
    ['prepareSkillArtifact', false, 1], ['commitCreateGlobal', true, 1], ['toggleGlobalEnabled', true, 0],
    ['prepareSkillUpdate', false, 1], ['commitUpdateGlobal', true, 1],
    ['prepareSkillUpdate', false, 1], ['commitUpdateGlobal', true, 1]
  ]);
  assert.deepEqual((await skillResponse(request(mySkills))).skills, []);
  assert.equal((await skillResponse(request(sharedSkills, { actor: 'admin' }))).skills[0].enabled, false);
  assert.equal((await skillResponse(request(url, { actor: 'admin' }))).skill.enabled, false);
  for (const suffix of ['', '/file?path=SKILL.md', '/download']) await skillResponse(request(url + suffix), 404);
  await app.museChat.saveConfig({ enabled: true });
  for (const [actor, status] of [['member', 404], ['admin', 400]]) {
    const { thread } = await skillResponse(request('/api/muse-chat/threads', { actor, method: 'POST' }), 201);
    const messages = '/api/muse-chat/threads/' + thread.id + '/messages';
    const { error } = await skillResponse(request(messages, { actor, method: 'POST', body: { skillIds: [skill.id] } }), status);
    assert.match(error, actor === 'member' ? /不存在/ : /停用/);
  }
  assert.equal((await patch({ enabled: true })).enabled, true);
  await skillResponse(request(url), 404);
  assert.equal((await skillResponse(request(url, { actor: 'admin' }))).skill.id, skill.id);
  assert.deepEqual(await skillResponse(request(adminUrl, { method: 'DELETE', actor: 'admin' })), { deleted: skill.id });
  await skillResponse(request(url), 404);
});

test('skill HTTP: account deletion removes only its private files and rejects a prepared upload', async t => {
  const { root, users, request, app } = await setupSkillHttp(t);
  const { skills } = app.museChat;
  const upload = { method: 'POST', body: { skillMd: '不应复活' } };
  await skillResponse(request(mySkills, upload), 201);
  const { skill: other } = await skillResponse(request(mySkills, { ...upload, actor: 'other' }), 201);
  const privateDir = join(root, 'muse-chat', 'skills', 'users', users.member.id);
  const account = '/api/admin/users/' + users.member.id;
  const remove = confirmEmail => request(account, { actor: 'admin', method: 'DELETE', body: { confirmEmail } });
  await skillResponse(remove('wrong@skills.test'), 400);
  assert.ok((await stat(privateDir)).isDirectory());
  const pending = await skills.prepareSkillArtifact({ mode: 'text', skillMd: '未提交' });
  await skillResponse(remove(users.member.email));
  await assert.rejects(skills.commitCreatePersonal(users.member, pending), error => [403, 404].includes(error.status));
  await assert.rejects(stat(privateDir), { code: 'ENOENT' });
  await skillResponse(request(mySkills), 401);
  assert.equal((await skillResponse(request(mySkills, { actor: 'other' }))).skills[0].id, other.id);
});

async function skillChatFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'muse-skills-chat-'));
  const snapshots = join(root, 'muse-chat', 'turn-skills');
  await mkdir(join(snapshots, 'stale'), { recursive: true });
  const user = { id: 'user-' + skillUUID(), role: 'admin' };
  const calls = [];
  const scheduler = { acquire: t.mock.fn(() => () => {}) };
  const chat = createSkillChat(root, {
    scheduler,
    isActiveUser: async id => id === user.id ? user : null,
    sessionFetch: async () => Response.json({ status: 'assigned', vm_id: 'fixture', vm_state: 'RUNNING' }),
    driver: {
      async runTurn({ prompt, attachments, autoApproveSafeTools }) {
        const files = [];
        await attachSkillRefs({
          async send(method, params) {
            if (method === 'DOM.setFileInputFiles') files.push(...params.files);
            return { result: { result: { objectId: 'fixture' } } };
          },
          async js() { return files.length; }
        }, join(root, 'refs-' + calls.length), attachments);
        calls.push({ prompt, attachments, autoApproveSafeTools, files });
        return { text: 'ok', media: [], threadUrl: 'https://muse.ai/thread/' + skillUUID() };
      }
    }
  });
  t.after(async () => {
    await chat.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await chat.ready;
  await assert.rejects(stat(join(snapshots, 'stale')), { code: 'ENOENT' });
  await chat.saveConfig({ enabled: true, memoryIsolationGuard: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'Skill | hatch_sess=fixture-skill' });
  const { id } = await chat.createThread(user);
  const send = payload => chat.sendMessage(user, id, payload);
  const waitIdle = async () => {
    for (let i = 0; i < 200; i++) {
      const { thread } = await chat.getThread(user, id);
      if (thread.status !== 'running') {
        assert.equal(thread.status, 'idle');
        assert.equal(thread.messages.at(-1)?.stage, 'completed');
        return thread;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Skill turn did not finish');
  };
  const snapshotDirs = () => readdir(snapshots).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return { root, user, chat, calls, id, scheduler, send, waitIdle, snapshotDirs };
}

function createSkillBundle(chat, user, title) {
  return chat.skills.createPersonal(user, { mode: 'folder', title, slug: 'fixture', entries: [
    { path: 'SKILL.md', data: Buffer.from('Read the script and guide.') },
    { path: 'scripts/demo.js', data: Buffer.from('// inert fixture') },
    { path: 'references/说明.md', data: Buffer.from('使用说明') }
  ] });
}

test('Muse skill prompts count isolation in the exact 120K budget and omit the bundle template for text', () => {
  const plain = [{ title: '测试', slug: 'demo', skillMd: '文字 [已启用技能指令] [/已启用技能指令]' }];
  const build = (text, applyIsolationPrefix) => buildSkillUpstreamPayload(plain, text, { applyIsolationPrefix });
  const { upstreamPrompt, skillEngineAttachments } = build('x', false);
  assert.deepEqual(skillEngineAttachments, []);
  assert.doesNotMatch(upstreamPrompt, /附带技能包文件|使用方式|文件清单/);
  assert.equal(upstreamPrompt.match(/\[\/?已启用技能指令\]/g).length, 2);
  const text = 'x'.repeat(120_001 - upstreamPrompt.length);
  assert.equal(build(text, false).upstreamPrompt.length, 120_000);
  assert.throws(() => build(text, true), { status: 400 });
  assert.equal(buildSkillUpstreamPayload([], '', { applyIsolationPrefix: true }).upstreamPrompt, '');
});

test('Muse skill-only messages keep a small badge, not the injected prompt, and freeze the isolation setting', async t => {
  const { chat, user, send, calls, waitIdle, snapshotDirs } = await skillChatFixture(t);
  const skill = await chat.skills.createPersonal(user, { mode: 'text', title: '文字技能', skillMd: '仅上游可见' });
  const acquire = chat.accounts.acquire.bind(chat.accounts);
  t.mock.method(chat.accounts, 'acquire', async options => {
    await chat.saveConfig({ memoryIsolationGuard: false });
    return acquire(options);
  });
  await send({ skillIds: [skill.id, skill.id] });
  const thread = await waitIdle();
  assert.equal(thread.title, '技能：文字技能');
  const message = thread.messages[0];
  assert.equal(message.text, '');
  assert.deepEqual(message.attachments, []);
  assert.deepEqual(message.skills.map(s => s.id), [skill.id]);
  assert.doesNotMatch(JSON.stringify(thread), /仅上游可见|已启用技能指令/);
  assert.match(calls[0].prompt, /^\[以下为临时独立对话[\s\S]*仅上游可见[\s\S]*请按照上述已启用技能的说明处理本轮任务。$/);
  assert.equal(calls[0].autoApproveSafeTools, false);
  assert.deepEqual(calls[0].attachments, []);
  assert.deepEqual(await snapshotDirs(), []);
});

test('Muse skill ZIP snapshots survive deletion, reach CDP with unique names and never enter local media', async t => {
  const { root, chat, user, send, calls, waitIdle, snapshotDirs } = await skillChatFixture(t);
  const first = await createSkillBundle(chat, user, '技能一');
  const second = await createSkillBundle(chat, user, '技能二');
  const tempPath = join(root, 'user.zip');
  await writeFile(tempPath, await buildZipBuffer([{ path: 'user.txt', data: Buffer.from('fixture') }]));
  const upload = { tempPath, name: 'FIXTURE-SKILL.ZIP', type: 'application/zip', size: (await stat(tempPath)).size };
  const acquire = chat.accounts.acquire.bind(chat.accounts);
  t.mock.method(chat.accounts, 'acquire', async options => {
    await chat.skills.deletePersonal(user, first.id);
    return acquire(options);
  });
  await send({ text: '用我的素材', skillIds: [first.id, second.id], uploadedFiles: [upload] });
  const thread = await waitIdle();
  const { prompt, attachments, files } = calls[0];
  assert.deepEqual(files.map(path => skillBasename(path)), [upload.name, 'fixture-2-skill.zip', 'fixture-3-skill.zip']);
  assert.match(prompt, /fixture-2-skill\.zip[\s\S]*scripts\/demo\.js[\s\S]*fixture-3-skill\.zip/);
  assert.match(prompt, /references\/说明\.md/);
  assert.ok(prompt.endsWith('用我的素材'));
  for (const [i, skill] of [first, second].entries()) {
    const attachment = attachments[i + 1];
    assert.equal(attachment.ext, '.zip');
    assert.equal(attachment.mime, 'application/zip');
    assert.equal(attachment.sha256, skill.bundleSha256);
    assert.equal(skillHash('sha256').update(await readFile(files[i + 1])).digest('hex'), skill.bundleSha256);
    await assert.rejects(stat(attachment.path), { code: 'ENOENT' });
  }
  const message = thread.messages[0];
  assert.equal(message.text, '用我的素材');
  assert.deepEqual(message.attachments.map(att => att.name), [upload.name]);
  assert.deepEqual(message.skills.map(s => s.title), ['技能一', '技能二']);
  assert.doesNotMatch(JSON.stringify(message), /scripts\/|bundlePath|skillMd|revId/);
  assert.deepEqual(await snapshotDirs(), []);
});

test('Muse skill validation happens before either lease, cleans snapshots and does not poison the thread', async t => {
  const { chat, user, root, id, send, scheduler, snapshotDirs } = await skillChatFixture(t);
  const acquire = t.mock.method(chat.accounts, 'acquire');
  const bundle = await createSkillBundle(chat, user, '技能');
  const skillIds = [bundle.id];
  await assert.rejects(send({ skillIds: 'invalid' }), { status: 400 });
  await assert.rejects(send({ skillIds: [42] }), { status: 400 });
  await assert.rejects(send({ skillIds: Array.from({ length: 4 }, () => 'mskp-' + skillUUID()) }), { status: 400 });
  await assert.rejects(send({ skillIds: [bundle.id, 'mskp-' + skillUUID()] }), { status: 404 });
  await assert.rejects(send({ text: 'a'.repeat(64_001), skillIds }), { status: 400 });
  const longSkills = [];
  for (let i = 0; i < 2; i++) {
    const skill = await chat.skills.createPersonal(user, { mode: 'text', skillMd: 'a'.repeat(30_000) });
    longSkills.push(skill.id);
  }
  await assert.rejects(send({ text: 'a'.repeat(64_000), skillIds: [...skillIds, ...longSkills] }), { status: 400 });
  const tempPath = join(root, 'sparse.bin');
  await writeFile(tempPath, Buffer.from([0]));
  const upload = { tempPath, name: 'ref.bin', size: 1, hash: '0'.repeat(64) };
  await assert.rejects(send({ skillIds, uploadedFiles: Array(10).fill(upload) }), { status: 400 });
  upload.size = 25 * 1024 * 1024;
  await sizeSkillFixture(tempPath, upload.size);
  await assert.rejects(send({ skillIds, uploadedFiles: Array(4).fill(upload) }), { status: 413 });
  assert.equal(scheduler.acquire.mock.callCount(), 0);
  assert.equal(acquire.mock.callCount(), 0);
  assert.deepEqual(await snapshotDirs(), []);

  scheduler.acquire.mock.mockImplementationOnce(() => { throw new Error('scheduler busy'); });
  await assert.rejects(send({ skillIds }), /scheduler busy/);
  assert.deepEqual(await snapshotDirs(), []);
  acquire.mock.mockImplementationOnce(async () => { throw new Error('no lease'); });
  await assert.rejects(send({ skillIds }), /no lease/);
  assert.deepEqual(await snapshotDirs(), []);
  const { thread } = await chat.getThread(user, id);
  assert.equal(thread.status, 'idle');
  assert.deepEqual(thread.messages, []);
});

test('Chromium: full skill description and nested guide preview stay readable on desktop and mobile', {
  timeout: 45_000, skip: skipSkillsBrowser
}, async t => {
  const { app, root, cookies, base } = await setupSkillHttp(t);
  await app.museChat.saveConfig({ enabled: true });
  const description = '适用场景 '.repeat(50) + '视频🎬'.repeat(40) + 'ending';
  const guide = [
    '## 适用场景', '- 制作**连续长片**，使用 `resume_from_snapshot_id`。',
    '', '## 需要提供', '- **必填**：剧情', '- **可选**：',
    '  - 画幅比例（`16:9` / `9:16`）', '  - 参考图',
    '    1. 选择构图', '    2. 确认灯光', '', '示例：<i>纯文本</i> [参考](https://example.com/)',
    '`' + 'x'.repeat(250) + '`'
  ].join('\n');
  await withSkillsBrowser(root, base, cookies.admin, async (page, until) => {
    const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const click = selector => page.js(`${q(selector)}.click()`);
    const wait = expression => until(() => page.js(`Boolean(${expression})`).catch(() => false), expression);
    const form = q('[data-mc-skill-form]');
    const list = '[data-mc-skills-section] ';
    const excerpt = q(list + '.mc-skill-excerpt');
    const body = q(list + '.mc-guide-body');
    await page.send('Page.navigate', { url: base + '/#muse-chat' });
    await wait(q('[data-mc-open-cards]'));
    await click('[data-mc-open-cards]');
    await click('[data-mc-skill-tab=text]');
    await click('[data-mc-skill-form] [name=global]');
    assert.equal(await page.js(`${form}.elements.description.maxLength`), -1);
    await page.js(`{
      const fields = ${form}.elements;
      fields.skillMd.value = '# TestSkill\\n\\nprivate instructions';
      fields.description.value = ${JSON.stringify(description)};
      fields.usageGuide.value = ${JSON.stringify(guide)};
    }`);
    await click('.mc-guide-preview summary');
    await wait(q('.mc-guide-preview ul ul ol li'));
    const preview = await page.js(`${q('.mc-guide-preview .mc-guide-body')}.innerHTML`);
    await page.js(`${form}.requestSubmit()`);
    await wait(excerpt);
    assert.equal(await page.js(`${excerpt}.open`), false);
    assert.equal(await page.js(`${excerpt}.querySelector('summary').innerText.includes('ending')`), false);
    assert.equal(await page.js(`${body}.innerHTML`), preview);
    await click(list + '.mc-usage-guide summary');
    assert.deepEqual(await page.js(`Array.from(${body}.querySelectorAll('h5'), h => h.textContent)`), ['适用场景', '需要提供']);
    assert.equal(await page.js(`${body}.querySelector('ul li strong').textContent`), '连续长片');
    assert.equal(await page.js(`${body}.querySelector('ul ul code').textContent`), '16:9');
    assert.equal(await page.js(`${body}.querySelectorAll('ul ul ol li').length`), 2);
    assert.equal(await page.js(`Boolean(${body}.querySelector('i,a,img'))`), false);
    assert.match(await page.js(`${body}.textContent`), /<i>纯文本<\/i>/);
    for (const width of [1280, 390]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 680 });
      await page.js(`${excerpt}.querySelector('summary').focus()`);
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await wait(`${excerpt}.open`);
      const full = q(list + 'p.mc-skill-description');
      assert.equal(await page.js(`${full}.innerText`), description);
      assert.equal(await page.js(`${full}.scrollHeight <= ${full}.clientHeight + 1`), true);
      assert.equal(await page.js(`[${body}, ${full}, ${q('.mc-cards-dialog')}, ${q(list + '.mc-usage-guide')}]
        .every(el => el.scrollWidth <= el.clientWidth + 1)`), true);
      await click(list + '.mc-skill-excerpt summary');
      assert.equal(await page.js(`${excerpt}.open`), false);
    }
    await click('[data-mc-skill-edit]');
    await wait(q('[data-mc-skill-meta]'));
    assert.equal(await page.js(`${q('[data-mc-skill-meta]')}.elements.description.value`), description);
  });
});

test('Chromium: shared ZIP via /LumaVision/, personal folder, text, skill-only retry and isolation', {
  timeout: 45_000, skip: skipSkillsBrowser
}, async t => {
  const turns = [];
  const { app, root, users, cookies, base } = await setupSkillHttp(t, {
    async runTurn({ prompt, attachments }) {
      turns.push({ prompt, names: attachments.map(item => item.name) });
      return { text: 'Fixture reply', media: [] };
    }
  });
  const { museChat, server } = app;
  await museChat.saveConfig({ enabled: true });
  await museChat.accounts.importAccounts({ mode: 'batch', batchText: 'UI | hatch_sess=fixture' });
  const first = await museChat.createThread(users.member, { title: 'First' });
  const second = await museChat.createThread(users.member, { title: 'Second' });
  const zip = join(root, '测试包.zip');
  await writeFile(zip, await buildZipBuffer([
    { path: 'SKILL.md', data: Buffer.from('# SharedPack\n\nShared instructions') },
    { path: 'references/参考.txt', data: Buffer.from('preview <i>literal</i>') }
  ]));
  const folder = join(root, '我的包');
  await mkdir(join(folder, 'scripts'), { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), '# MyFolder\n\nFolder notes');
  await writeFile(join(folder, 'scripts', '占位.py'), '# inert fixture');

  // Simulate the shared-domain prefix on this ephemeral server only.
  const prefix = '/LumaVision/';
  const index = (await readFile(new URL('../index.html', import.meta.url), 'utf8'))
    .replaceAll(/(src|href)="\//g, '$1="' + prefix);
  const [handle] = server.listeners('request');
  const paths = [];
  let releaseList, blockList = false, rejectSend = true;
  server.off('request', handle);
  server.on('request', async (req, res) => {
    paths.push(req.url);
    if (req.url === prefix) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(index);
    }
    if (req.url.startsWith(prefix)) req.url = '/' + req.url.slice(prefix.length);
    if (blockList && req.method === 'GET' && req.url === '/api/muse-chat/skills') {
      blockList = false;
      await new Promise(resolve => { releaseList = resolve; });
    }
    if (rejectSend && req.method === 'POST' && req.url.endsWith('/messages')) {
      rejectSend = false;
      req.resume();
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'fixture rate limited' }));
    }
    return handle(req, res);
  });

  await withSkillsBrowser(root, base, cookies.admin, async (page, until) => {
    const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const click = selector => page.js(`${q(selector)}.click()`);
    const wait = expression => until(() => page.js(`Boolean(${expression})`).catch(() => false), expression);
    const present = selector => wait(q(selector));
    const type = value => page.js(`{
      const ta = ${q('[data-mc-input]')};
      ta.focus();
      ta.value = ${JSON.stringify(value)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }`);
    const upload = async (tab, path, count) => {
      await click('[data-mc-skill-tab=' + tab + ']');
      const selector = '[data-mc-skill-form] input[name=files]';
      const { result: { root: doc } } = await page.send('DOM.getDocument');
      const { result: { nodeId } } = await page.send('DOM.querySelector', { nodeId: doc.nodeId, selector });
      await page.send('DOM.setFileInputFiles', { nodeId, files: [path] });
      await wait(`${q(selector)}.files.length === ${count}`);
    };
    const viewport = (width, height) => page.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width < 680
    });
    const switchTo = async (actor, route) => {
      await page.send('Page.navigate', { url: 'about:blank' });
      await wait('location.href === "about:blank"');
      const [name, value] = cookies[actor].split('=');
      await page.send('Network.setCookie', { name, value, url: base, httpOnly: true });
      await page.send('Page.navigate', { url: base + route });
      await present('[data-mc-open-cards]');
    };
    const noOverflow = async () => {
      const widths = await page.js(`[document.documentElement, ...document.querySelectorAll(
        '.mc-cards-dialog, [data-mc-skill-upload], [data-mc-skills-section], [data-mc-skill-preview]'
      )].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.tagName, el.className, el.clientWidth, el.scrollWidth])`);
      assert.deepEqual(widths, []);
    };
    const list = q('[data-mc-skills-section]');
    const form = q('[data-mc-skill-form]');
    const preview = q('[data-mc-skill-preview] pre');
    const chip = '[data-mc-detach-skill]';
    await viewport(1200, 800);
    await page.send('Page.navigate', { url: base + prefix + '#muse-chat' });
    await present('[data-mc-open-cards]');
    await click('[data-mc-open-cards]');
    const picker = q('[data-mc-skill-form] input[name=files]');
    await page.js(`${picker}.dispatchEvent(new Event('change', { bubbles: true }))`);
    assert.equal(await page.js(`${q('.mc-skill-notice')}.hidden`), true);
    await upload('zip', zip, 1);
    const guide = '适合分镜 🎬\n需要提供：剧本\n示例：<i>雨夜</i>' + 'x'.repeat(320);
    assert.equal(await page.js(`${form}.elements.usageGuide.disabled`), true);
    await click('[data-mc-skill-form] [name=global]');
    assert.equal(await page.js(`${form}.elements.usageGuide.offsetHeight > 0`), true);
    await page.js(`${form}.elements.usageGuide.value = '初版说明'`);
    await click('[data-mc-skill-tab=text]');
    await click('[data-mc-skill-tab=zip]');
    const selection = await page.js(`{
      ${form}.requestSubmit();
      const input = ${picker};
      const late = new DataTransfer();
      late.items.add(new File(['late selection'], 'late.txt'));
      input.files = late.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      ${q('[data-mc-file-selection]')}.textContent;
    }`);
    assert.match(selection, /测试包\.zip/);
    await wait(`${list}.textContent.includes('SharedPack')`);
    const sharedId = await page.js(`${q('[data-mc-skill-edit]')}.dataset.mcSkillEdit`);
    assert.match(sharedId, /^mskg-/);
    await click('[data-mc-skill-edit]');
    await present('[data-mc-skill-meta]');
    const toggle = '[data-mc-skill-toggle="' + sharedId + '"]';
    const guideInput = q('[data-mc-skill-meta] [name=usageGuide]');
    assert.equal(await page.js(`${guideInput}.value`), '初版说明');
    await page.js(`${guideInput}.value = ${JSON.stringify(guide)}`);
    await page.js(`${q('[data-mc-skill-meta]')}.elements.title.value = 'UpdatedPack'`);
    await click(toggle);
    await wait(`${q(toggle)}.textContent === '启用'`);
    await click(toggle);
    await wait(`${q(toggle)}.textContent === '停用'`);
    await page.js(`${q('[data-mc-skill-meta]')}.requestSubmit()`);
    await wait(`${list}.textContent.includes('UpdatedPack')`);
    assert.equal(await page.js(`${q('.mc-usage-guide p')}.textContent`), guide);
    await click('[data-mc-skill-view]');
    const ref = '[data-mc-skill-file="references/参考.txt"]';
    await present(ref);
    await click(ref);
    await wait(`${preview}?.textContent === 'preview <i>literal</i>'`);
    assert.equal(await page.js(`Boolean(${preview}.querySelector('i'))`), false);
    const download = await page.js(`${q('[data-mc-skill-download]')}.href`);
    assert.ok(download.startsWith(base + prefix + 'api/muse-chat/skills/' + sharedId + '/download'));
    assert.equal(await page.js(`fetch(${JSON.stringify(download)}).then(r => r.status)`, { awaitPromise: true }), 200);
    await noOverflow();
    for (const path of ['muse-chat-ui.js', 'muse-chat.css', 'api/admin/muse-chat/skills',
      'api/admin/muse-chat/skills/' + sharedId, 'api/muse-chat/skills/' + sharedId + '/file?']) {
      assert.ok(paths.some(url => url.startsWith(prefix + path)), path);
    }

    const key = 'luma:muse-chat:context-cards:' + users.member.id;
    const cards = [{ id: 'cc-local', title: 'LocalCard', slug: 'localcard', content: 'old browser text' }];
    await page.js(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(cards))})`);
    // Resolve the initial library only after selectThread has advanced its sequence.
    await viewport(390, 844);
    blockList = true;
    await switchTo('member', '/#muse-chat/' + first.id);
    await present('.mc-thread-item.active [data-mc-select="' + first.id + '"]');
    await until(() => releaseList, 'mount did not fetch the library');
    releaseList();
    await until(async () => {
      await type('/sharedpack');
      return page.js(`${q('.mc-slash-opt')}?.textContent.includes('UpdatedPack') === true`);
    }, 'thread selection cancelled the library request');
    await click('.mc-slash-opt');
    await present(chip);
    await type('/sharedpack');
    await click('.mc-slash-opt');
    await wait(`${q('#toast')}.textContent.includes('已在本轮附带')`);
    assert.equal(await page.js('document.querySelectorAll("[data-mc-detach-skill]").length'), 1);
    assert.equal(await page.js(`${q('[data-mc-input]')}.value`), '');
    await click(chip);

    // A previously stored local card must not appear in the command menu or in the library.
    await type('/localcard');
    assert.equal(await page.js(`${q('[data-mc-slash-menu]')}.hidden`), true);
    await type('');

    // The library refresh must not replace either form or erase pending edits.
    releaseList = null;
    blockList = true;
    await click('[data-mc-open-cards]');
    await click('[data-mc-skill-tab=text]');
    assert.equal(await page.js(`Boolean(${q('[data-mc-cc-form],[data-mc-cc-attach]')})`), false);
    assert.doesNotMatch(await page.js(`${q('.mc-cards-dialog')}.textContent`), /LocalCard|记忆卡|旧卡/);
    await page.js(`${form}.elements.skillMd.value = '# OnlyText\\n\\nbody';`);
    await until(() => releaseList, 'dialog did not refresh the library');
    await museChat.skills.createPersonal(users.member, { skillMd: '# ArrivedDuringRefresh' });
    releaseList();
    await wait(`${list}.textContent.includes('ArrivedDuringRefresh')`);
    assert.doesNotMatch(await page.js(`${list}.textContent`), /undefined|Shared instructions|参考.txt/);
    for (const op of ['view', 'download', 'copy', 'edit', 'toggle', 'delete']) {
      const selector = '[data-mc-skill-' + op + '="' + sharedId + '"]';
      assert.equal(await page.js(`Boolean(${q(selector)})`), false);
    }
    assert.equal(await page.js(`Boolean(${form}.elements.usageGuide)`), false);
    const disclosure = q('.mc-usage-guide');
    assert.equal(await page.js(`${disclosure}.open`), false);
    await click('.mc-usage-guide summary');
    assert.equal(await page.js(`${disclosure}.open`), true);
    assert.equal(await page.js(`${q('.mc-usage-guide p')}.textContent`), guide);
    assert.equal(await page.js(`Boolean(${q('.mc-usage-guide i')})`), false);
    assert.equal(await page.js(`${disclosure}.scrollWidth <= ${disclosure}.clientWidth + 1`), true);
    await noOverflow();
    await click('.mc-usage-guide summary');
    assert.match(await page.js(`${form}.elements.skillMd.value`), /OnlyText/);
    await page.js(`${form}.requestSubmit()`);
    await wait(`${list}.textContent.includes('OnlyText')`);
    assert.equal((await museChat.skills.listForUser(users.member)).some(s => s.title === 'LocalCard'), false);
    assert.deepEqual(JSON.parse(await page.js(`localStorage.getItem(${JSON.stringify(key)})`)), cards);
    await upload('folder', folder, 2);
    await page.js(`${form}.requestSubmit()`);
    await wait(`${list}.textContent.includes('MyFolder')`);
    const personal = (await museChat.skills.listForUser(users.member)).find(skill => skill.title === 'MyFolder');
    assert.equal(personal.scriptCount, 1);
    const ownToggle = '[data-mc-skill-toggle="' + personal.id + '"]';
    const attach = '[data-mc-skill-attach="' + personal.id + '"]';
    assert.equal(await page.js(`Boolean(${q(toggle)})`), false);
    await click(ownToggle);
    await wait(`${q(attach)}.disabled`);
    await click(ownToggle);
    await wait(`!${q(attach)}.disabled`);
    await click('[data-mc-skill-view="' + personal.id + '"]');
    const script = '[data-mc-skill-file="scripts/占位.py"]';
    await present(script);
    await click(script);
    await wait(`${preview}?.textContent === '# inert fixture'`);
    await noOverflow();
    await click('[data-mc-skill-attach="' + personal.id + '"]');
    await click('[data-mc-skill-close]');
    await present(chip);
    await click('[data-mc-send]');
    await wait(`${q('#toast')}.textContent.includes('fixture rate limited')`);
    assert.equal(await page.js(`${q(chip)}.dataset.mcDetachSkill`), personal.id);
    await click('[data-mc-send]');
    await wait(`${q('.mc-msg.is-assistant')}?.textContent.includes('Fixture reply')`);
    await present('.is-assistant [data-mc-reuse-msg]');
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0].names, [personal.slug + '-skill.zip']);
    assert.match(turns[0].prompt, /Folder notes/);
    assert.equal(await page.js(`Boolean(${q(chip)})`), false);
    await present('.is-user .mc-msg-skill-badge');
    assert.doesNotMatch(await page.js(`${q('.is-user .mc-bubble')}.textContent`), /Folder notes/);
    await click('.is-user .mc-msg-skill-badge');
    await present(script);
    await click('[data-mc-skill-close]');
    for (const role of ['user', 'assistant']) {
      await type('discarded draft');
      await click('.is-' + role + ' [data-mc-reuse-msg]');
      assert.equal(await page.js(`${q('[data-mc-input]')}.value`), '');
      assert.equal(await page.js(`${q(chip)}.dataset.mcDetachSkill`), personal.id);
      if (role === 'user') await click(chip);
    }
    // A different tab disables the attached skill after this tab loaded it.
    await museChat.skills.updatePersonal(users.member, personal.id, { enabled: false });
    await type('keep my draft');
    await click('[data-mc-send]');
    await wait(`!${q(chip)}`);
    assert.equal(await page.js(`${q('[data-mc-input]')}.value`), 'keep my draft');
    await click('.is-user [data-mc-reuse-msg]');
    await wait(`${q('#toast')}.textContent.includes('无法重用')`);
    assert.equal(await page.js(`${q('[data-mc-input]')}.value`), 'keep my draft');
    assert.equal(turns.length, 1);
    await type('');
    await click('[data-mc-open-cards]');
    const removed = (await museChat.skills.listForUser(users.member)).find(s => s.title === 'OnlyText');
    await click('[data-mc-skill-attach="' + removed.id + '"]');
    await click('[data-mc-skill-attach="' + sharedId + '"]');
    await click('[data-mc-skill-close]');
    await museChat.skills.deletePersonal(users.member, removed.id);
    await click('[data-mc-send]');
    await wait(`document.querySelectorAll("${chip}").length === 1`);
    assert.equal(await page.js(`${q(chip)}.dataset.mcDetachSkill`), sharedId);
    assert.equal(turns.length, 1);
    await click('[data-mc-send]');
    await present('.is-user span.mc-msg-skill-badge');
    await wait(`!${q('[data-mc-send]')}.disabled`);
    assert.equal(turns.length, 2);
    assert.match(turns.at(-1).prompt, /Shared instructions/);
    assert.doesNotMatch(turns.at(-1).prompt, /适合分镜/);
    assert.equal(turns.at(-1).names.length, 1);
    await click('[data-mc-open-cards]');
    await click('[data-mc-skill-attach="' + sharedId + '"]');
    await click('[data-mc-skill-close]');
    await present(chip);
    await click('[data-mc-select="' + second.id + '"]');
    await present('.mc-thread-item.active [data-mc-select="' + second.id + '"]');
    assert.equal(await page.js(`Boolean(${q(chip)})`), false);
    await switchTo('other', '/#muse-chat');
    await click('[data-mc-open-cards]');
    await wait(`${list}.textContent.includes('UpdatedPack')`);
    assert.doesNotMatch(await page.js(`${q('.mc-cards-dialog')}.textContent`), /LocalCard|MyFolder|OnlyText|ArrivedDuringRefresh/);
    await noOverflow();
  });
});

test('技能 ZIP：注释中的同长度结束签名不遮蔽有效目录', async () => {
  const files = [skillEntry('SKILL.md', '# 示例')];
  const zip = await buildZipBuffer(files);
  const comment = Buffer.alloc(22);
  comment.writeUInt32LE(0x06054b50);
  zip.writeUInt16LE(comment.length, zip.length - 2);
  assert.deepEqual(await parseZipBuffer(Buffer.concat([zip, comment])), files);
});

test('技能 ZIP：旧工具写入的 Unicode Path 仅在原文件名校验通过时生效', async () => {
  const original = skillEntry('references/demo.txt', '示例');
  const zip = await buildZipBuffer([original]);
  const central = zipCentralOffset(zip);
  const name = Buffer.from('references/示例.txt');
  const extra = Buffer.alloc(9 + name.length);
  extra.writeUInt16LE(0x7075);
  extra.writeUInt16LE(extra.length - 4, 2);
  extra[4] = 1;
  extra.writeUInt32LE(crc32(Buffer.from(original.path)), 5);
  name.copy(extra, 9);
  zip.writeUInt16LE(0, 6);
  zip.writeUInt16LE(0, central + 8);
  zip.writeUInt16LE(extra.length, central + 30);
  zip.writeUInt32LE(zip.readUInt32LE(zip.length - 10) + extra.length, zip.length - 10);
  const archive = () => Buffer.concat([zip.subarray(0, -22), extra, zip.subarray(-22)]);
  assert.deepEqual(await parseZipBuffer(archive()), [{ path: name.toString(), data: original.data }]);
  extra[5] ^= 1;
  assert.deepEqual(await parseZipBuffer(archive()), [original]);
});

test('技能 ZIP：文件夹路径必须能无损转为 UTF-8', async () => {
  const files = [skillEntry('references/🌳.txt', '树')];
  assert.deepEqual(await parseZipBuffer(await buildZipBuffer(files)), files);
  await assert.rejects(buildZipBuffer([skillEntry('references/\ud800.txt')]), { status: 400 });
});

test('技能存储：单份损坏记录不阻断服务启动，保留原件与待恢复修订，计量失败不放行', async t => {
  const { store, parent, user, root } = await skillRepo(t);
  const good = await store.createPersonal(user, { skillMd: '# Good' });
  const broken = await store.createPersonal(user, { skillMd: '# Broken' });
  const path = join(parent, broken.id, 'meta.json');
  const revisions = join(parent, broken.id, 'revisions');
  const meta = JSON.parse(await readFile(path, 'utf8'));
  const spare = skillUUID();
  await mkdir(join(revisions, spare));
  await writeFile(join(revisions, spare, 'SKILL.md'), broken.skillMd.replaceAll('Broken', 'Change'));
  await writeFile(path, '{');
  const recovery = join(parent, broken.id, 'meta-' + skillUUID() + '.tmp');
  await writeFile(recovery, 'keep');
  const restarted = createMuseSkills(root);
  await restarted.ready;
  assert.deepEqual((await restarted.listForUser(user)).map(s => s.id), [good.id]);
  assert.equal(await readFile(path, 'utf8'), '{');
  await assert.rejects(store.getSkill(user, broken.id), { status: 404 });
  await assert.rejects(store.createPersonal(user, { skillMd: '# New' }), { status: 500 });
  for (const bad of [{ revId: skillUUID() }, { revId: spare }, { authorId: 'user-' + skillUUID() }, { scope: 'global' },
    { enabled: 'false' }, { revId: [meta.revId] }, { totalBytes: -1 }]) {
    await writeFile(path, JSON.stringify({ ...meta, ...bad }));
    await createMuseSkills(root).ready;
    assert.deepEqual((await readdir(revisions)).sort(), [meta.revId, spare].sort());
    assert.equal(await readFile(join(revisions, meta.revId, 'SKILL.md'), 'utf8'), broken.skillMd);
  }
  assert.equal(await readFile(recovery, 'utf8'), 'keep');
  await writeFile(path, JSON.stringify(meta));
  assert.equal((await store.getSkill(user, broken.id)).skillMd, broken.skillMd);
});

test('技能存储：同一存储根目录的仓库实例必须共享数量配额与修订锁', async t => {
  const { user, store, root } = await skillRepo(t);
  const another = createMuseSkills(root);
  await another.ready;
  const payload = { skillMd: 'store' };
  const saved = await Promise.all(Array.from({ length: SKILL_LIMITS.maxPersonalSkills - 1 },
    () => store.createPersonal(user, payload)));
  const pair = [store, another];
  const attempts = await Promise.allSettled(pair.map(repo => repo.createPersonal(user, payload)));
  assert.deepEqual(attempts.map(r => r.reason?.status || 201).sort(), [201, 413]);
  const id = saved[0].id;
  const updates = await Promise.all(pair.map((repo, i) => repo.prepareSkillUpdate('personal', id, user, { title: 'v' + i })));
  const writes = await Promise.allSettled(pair.map((repo, i) => repo.commitUpdatePersonal(user, id, updates[i])));
  assert.deepEqual(writes.map(r => r.reason?.status || 200).sort(), [200, 409]);
});

test('技能存储：下载开始后即使更新切换修订，读取的仍是选中版本', async t => {
  const { user, store } = await skillRepo(t);
  const skill = await store.createPersonal(user, { mode: 'folder', entries: sampleSkill });
  const file = await store.getDownloadPayload(user, skill.id, { format: 'zip', openFile: true });
  try {
    await store.updatePersonal(user, skill.id, { skillMd: '# replaced' });
    const bytes = file.handle ? await file.handle.readFile() : await readFile(file.path);
    assert.equal(skillHash('sha256').update(bytes).digest('hex'), skill.bundleSha256);
  } finally {
    await file.handle?.close();
  }
});

test('技能存储：拒绝 Unicode 归一化后的文件重名与文件目录冲突', () => {
  const main = skillEntry('SKILL.md', 'demo');
  for (const name of ['e\u0301', 'e\u0301/file']) {
    assert.throws(() => normalizeSkillEntries([main, skillEntry('É'), skillEntry(name)]), { status: 400 });
  }
});

test('技能存储：编辑页面提交过期修订号不能覆盖新包，旧列表不能删除新包，对话不带修订号', async t => {
  const { user, store, root } = await skillRepo(t);
  const { id } = await store.createPersonal(user, { skillMd: '# A' });
  const { revision } = await store.getSkill(user, id);
  await store.updatePersonal(user, id, { mode: 'folder', entries: sampleSkill, expectedRevision: revision });
  await assert.rejects(store.updatePersonal(user, id, { skillMd: '# stale', expectedRevision: revision }), { status: 409 });
  const current = await store.getSkill(user, id);
  assert.equal(current.hasBundle, true);
  assert.notEqual(current.revision, revision);
  await assert.rejects(store.deletePersonal(user, id, revision), { status: 409 });
  assert.equal((await store.listForUser(user))[0].revision, current.revision);
  assert.equal('revision' in (await store.snapshotForTurn(user, [id], join(root, 'turn')))[0], false);
  const admin = { ...user, role: 'admin' };
  const shared = await store.createGlobal(admin, { skillMd: '# B' });
  const { revision: expectedRevision } = await store.getSkill(admin, shared.id);
  assert.equal((await store.listGlobal())[0].revision, expectedRevision);
  await store.updateGlobal(admin, shared.id, { skillMd: '# C' });
  await assert.rejects(store.deleteGlobal(admin, shared.id, expectedRevision), { status: 409 });
  await assert.rejects(store.toggleGlobalEnabled(shared.id, false, expectedRevision), { status: 409 });
});

test('技能存储：单个修订目录损坏不会阻断其他技能或清除原件', async t => {
  const { store, parent, user, root } = await skillRepo(t);
  const good = await store.createPersonal(user, { skillMd: '# Healthy' });
  const id = 'mskp-' + skillUUID();
  const meta = JSON.parse(await readFile(join(parent, good.id, 'meta.json'), 'utf8'));
  const bad = join(parent, id);
  await mkdir(bad);
  await writeFile(join(bad, 'meta.json'), JSON.stringify({ ...meta, id }));
  await writeFile(join(bad, 'revisions'), 'preserve');
  const restarted = createMuseSkills(root);
  await restarted.ready;
  assert.equal((await restarted.getSkill(user, good.id)).skillMd, good.skillMd);
  assert.equal(await readFile(join(bad, 'revisions'), 'utf8'), 'preserve');
});

test('技能存储：启停不重打 ZIP，但旧页面及在途修改不可向已启用版本写入草稿', async t => {
  const { root, store, user } = await skillRepo(t);
  const admin = { ...user, role: 'admin' };
  const { id } = await store.createGlobal(admin, { mode: 'folder', entries: sampleSkill, enabled: false });
  const previous = await store.getSkill(admin, id);
  const edit = { skillMd: '# New draft', expectedRevision: previous.revision };
  const pending = await store.prepareSkillUpdate('global', id, admin, edit);
  await store.toggleGlobalEnabled(id, true, previous.revision);
  await assert.rejects(store.commitUpdateGlobal(admin, id, pending), { status: 409 });
  await assert.rejects(store.updateGlobal(admin, id, edit), { status: 409 });
  await assert.rejects(store.getSkill(user, id), { status: 404 });
  const current = await store.getSkill(admin, id);
  assert.notEqual(current.revision, previous.revision);
  assert.equal(current.bundleSha256, previous.bundleSha256);
  assert.equal(current.skillMd, previous.skillMd);
  const dir = join(root, 'muse-chat', 'skills', 'global', id, 'revisions');
  assert.deepEqual(await readdir(dir), [previous.revision]);
  await store.toggleGlobalEnabled(id, false, current.revision);
  await assert.rejects(store.getSkill(user, id), { status: 404 });
  await assert.rejects(store.updateGlobal(admin, id, edit), { status: 409 });
  const refreshed = await store.getSkill(admin, id);
  const saved = await store.updateGlobal(admin, id, { ...edit, expectedRevision: refreshed.revision });
  assert.equal(saved.enabled, false);
});

test('skill HTTP: members can invoke shared ZIP and text but only administrators can read the source', async t => {
  const calls = [];
  const { app, request } = await setupSkillHttp(t, {
    async runTurn({ prompt, attachments }) {
      calls.push({ prompt, files: attachments.length });
      return { text: 'ok', media: [] };
    }
  });
  const chat = app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'fixture | hatch_sess=fixture' });
  const ids = [];
  for (const body of [
    { mode: 'text', title: 'Text', skillMd: 'internal prose', usageGuide: 'UI guide' },
    skillForm({ mode: 'folder', title: 'Pack', usageGuide: 'UI guide', filePaths: ['SKILL.md', 'references/notes.txt'] },
      ['internal instructions', 'reference'])
  ]) {
    const { skill } = await skillResponse(request(sharedSkills, { actor: 'admin', method: 'POST', body }), 201);
    ids.push(skill.id);
    const url = mySkills + '/' + skill.id;
    const item = (await skillResponse(request(mySkills))).skills.find(s => s.id === skill.id);
    assert.equal(item.usageGuide, 'UI guide');
    const allowed = ['id', 'title', 'slug', 'description', 'usageGuide', 'category', 'scope', 'enabled', 'hasBundle', 'bundleSize'];
    assert.deepEqual(item, Object.fromEntries(allowed.map(key => [key, skill[key]])));
    for (const suffix of ['', '/file?path=SKILL.md', '/download', '/download?format=md']) {
      await skillResponse(request(url + suffix), 404);
      assert.equal((await request(url + suffix, { actor: 'admin' })).status, 200);
    }
    for (const suffix of ['/download', '/download?format=md']) {
      assert.equal((await request(url + suffix, { method: 'HEAD' })).status, 404);
      await skillResponse(request(url + suffix, { headers: { Range: 'bytes=0-8' } }), 404);
    }
  }
  const { thread } = await skillResponse(request('/api/muse-chat/threads', { method: 'POST' }), 201);
  const url = '/api/muse-chat/threads/' + thread.id;
  const response = await request(url + '/messages', { method: 'POST', body: { skillIds: ids } });
  assert.ok(response.ok);
  const sent = await response.json();
  assert.doesNotMatch(JSON.stringify(sent), /internal prose|internal instructions|notes\.txt|sha256|fileCount/i);
  for (let i = 0; i < 100 && !calls.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /internal prose/);
  assert.match(calls[0].prompt, /internal instructions/);
  assert.doesNotMatch(calls[0].prompt, /UI guide/);
  assert.equal(calls[0].files, 1);
  const history = await skillResponse(request(url));
  assert.deepEqual(history.thread.messages[0].skills.map(s => s.id), ids);
  assert.doesNotMatch(JSON.stringify(history), /internal prose|internal instructions|notes\.txt|sha256|fileCount/i);
});

test('skill HTTP: deleting a skill after download authorization does not interrupt the selected revision', async t => {
  const { request, app, users } = await setupSkillHttp(t);
  const { skills } = app.museChat;
  const download = skills.getDownloadPayload.bind(skills);
  t.mock.method(skills, 'getDownloadPayload', async (user, id, options) => {
    const result = await download(user, id, options);
    await skills.deletePersonal(users.member, id);
    return result;
  });
  const folder = { mode: 'folder', filePaths: ['SKILL.md', 'notes.txt'] };
  for (const format of ['zip', 'md']) {
    const body = skillForm(folder, ['# 下载\n' + '文本'.repeat(600), '说明']);
    const { skill } = await skillResponse(request(mySkills, { method: 'POST', body }), 201);
    const path = mySkills + '/' + skill.id;
    const response = await request(path + '/download?format=' + format);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (format === 'zip') assert.equal(skillHash('sha256').update(bytes).digest('hex'), skill.bundleSha256);
    else assert.equal(bytes.toString('utf8'), skill.skillMd);
    await skillResponse(request(path), 404);
  }
});

test('skill HTTP: a transient cleanup error after account deletion retries only that user', async t => {
  const { request, app, users, root } = await setupSkillHttp(t);
  const { skills } = app.museChat;
  const post = { method: 'POST', body: { skillMd: '私人技能' } };
  await skillResponse(request(mySkills, post), 201);
  await skillResponse(request(mySkills, { ...post, actor: 'other' }), 201);
  const calls = [];
  const cleanup = skills.deleteUserSkills.bind(skills);
  t.mock.method(skills, 'deleteUserSkills', async id => {
    calls.push(id);
    if (calls.length === 1) throw Object.assign(new Error('still open'), { code: 'EBUSY' });
    await cleanup(id);
  });
  const remove = confirmEmail => request('/api/admin/users/' + users.member.id, {
    actor: 'admin', method: 'DELETE', body: { confirmEmail }
  });
  await skillResponse(remove('wrong@skills.test'), 400);
  assert.deepEqual(calls, []);
  await skillResponse(remove(users.member.email));
  assert.deepEqual(calls, [users.member.id, users.member.id]);
  await assert.rejects(stat(join(root, 'muse-chat', 'skills', 'users', users.member.id)), { code: 'ENOENT' });
  assert.equal((await skillResponse(request(mySkills, { actor: 'other' }))).skills.length, 1);
});

test('skill HTTP: stale tabs cannot write, read or send under a different signed-in account', async t => {
  const { request, users } = await setupSkillHttp(t);
  const headers = { 'X-Muse-User-Id': users.member.id };
  const stale = { actor: 'other', headers };
  const folder = skillForm({ mode: 'folder', filePaths: ['SKILL.md'] }, ['私人技能']);
  for (const body of [{ skillMd: '私人技能' }, folder]) {
    await skillResponse(request(mySkills, { ...stale, method: 'POST', body }), 409);
  }
  for (const path of [mySkills, '/api/muse-chat/threads']) await skillResponse(request(path, stale), 409);
  await skillResponse(request('/api/muse-chat/threads', { ...stale, method: 'POST' }), 409);
  await skillResponse(request(sharedSkills, { actor: 'admin', headers }), 409);
  await skillResponse(request(sharedSkills, { actor: 'other', headers }), 403);
  await skillResponse(request(mySkills, { actor: null, headers }), 401);
  await skillResponse(request(mySkills, { headers }), 200);
  assert.deepEqual((await skillResponse(request(mySkills, { actor: 'other' }))).skills, []);
});

test('skill HTTP: reject stale edits to personal and global skills before replacing the current bundle', async t => {
  const { request } = await setupSkillHttp(t);
  for (const [path, actor] of [[mySkills, 'member'], [sharedSkills, 'admin']]) {
    const { skill } = await skillResponse(request(path, { actor, method: 'POST', body: { skillMd: '初稿' } }), 201);
    const url = path + '/' + skill.id;
    const patch = body => request(url, { actor, method: 'PATCH', body });
    const detail = () => skillResponse(request(mySkills + '/' + skill.id, { actor }));
    const expectedRevision = skill.revision;
    assert.ok(expectedRevision);
    const meta = { mode: 'folder', filePaths: ['SKILL.md', 'notes.txt'], expectedRevision };
    const { skill: updated } = await skillResponse(patch(skillForm(meta, ['新版', '说明'])));
    assert.ok(updated.revision);
    await skillResponse(patch({ skillMd: '过期正文', expectedRevision }), 409);
    await skillResponse(patch({ title: '过期标题', expectedRevision }), 409);
    await skillResponse(patch({ enabled: false, expectedRevision }), 409);
    await skillResponse(patch(skillForm(meta, ['过期正文', '过期说明'])), 409);
    await skillResponse(patch({ expectedRevision: 123, title: '无效版本' }), 400);
    await skillResponse(patch(skillForm({ ...meta, expectedRevision: 123 }, ['新的正文', '说明'])), 400);
    const remove = revision => request(url, { actor, method: 'DELETE', headers: { 'X-Muse-Skill-Revision': revision } });
    await skillResponse(remove(expectedRevision), 409);
    const { skill: current } = await detail();
    assert.notEqual(expectedRevision, updated.revision);
    assert.equal(current.enabled, true);
    assert.ok(current.hasBundle);
    assert.equal(current.bundleSha256, updated.bundleSha256);
    assert.equal(current.revision, updated.revision);
    const { skills } = await skillResponse(request(path, { actor }));
    assert.equal(skills[0].revision, current.revision);
    const { skill: disabled } = await skillResponse(patch({ enabled: false, expectedRevision: updated.revision }));
    assert.ok(disabled.revision);
    assert.notEqual(disabled.revision, updated.revision);
    await skillResponse(remove(updated.revision), 409);
    await skillResponse(remove(disabled.revision));
  }
});

test('skill HTTP: conflicting explicit JSON modes must not replace a bundle or change metadata', async t => {
  const { request } = await setupSkillHttp(t);
  const body = skillForm({ mode: 'folder', filePaths: ['SKILL.md', 'notes.txt'] }, ['# Bundle', '保留']);
  const { skill } = await skillResponse(request(mySkills, { method: 'POST', body }), 201);
  const url = mySkills + '/' + skill.id;
  for (const input of [{ mode: 'metadata', skillMd: '替换' }, { mode: 'text', title: '改名' }]) {
    await skillResponse(request(url, { method: 'PATCH', body: input }), 400);
  }
  const { skill: current } = await skillResponse(request(url));
  assert.equal(current.bundleSha256, skill.bundleSha256);
  assert.equal(current.revision, skill.revision);
});

test('skill HTTP: recheck administrator permissions at commit after preparing a folder', async t => {
  const { request, app, users } = await setupSkillHttp(t);
  const { skills } = app.museChat;
  const prepare = skills.prepareSkillArtifact.bind(skills);
  await app.auth.adminUpdateUser(users.admin.id, users.other.id, { role: 'admin' });
  t.mock.method(skills, 'prepareSkillArtifact', async payload => {
    const prepared = await prepare(payload);
    await app.auth.adminUpdateUser(users.admin.id, users.other.id, { role: 'user' });
    return prepared;
  });
  const body = skillForm({ mode: 'folder', filePaths: ['SKILL.md', 'notes.txt'] }, ['模板', '说明']);
  await skillResponse(request(sharedSkills, { actor: 'other', method: 'POST', body }), 403);
  assert.equal(app.metrics().uploads.active, 0);
  assert.deepEqual((await skillResponse(request(sharedSkills, { actor: 'admin' }))).skills, []);
});

test('skill HTTP: HEAD opens no revision handle and an invalid range releases its handle', async t => {
  const { request, app } = await setupSkillHttp(t);
  const { skills } = app.museChat;
  const download = skills.getDownloadPayload.bind(skills);
  let handle;
  t.mock.method(skills, 'getDownloadPayload', async (...args) => {
    const result = await download(...args);
    handle = result.handle;
    return result;
  });
  const body = skillForm({ mode: 'folder', filePaths: ['SKILL.md', 'notes.txt'] }, ['模板', '说明']);
  const { skill } = await skillResponse(request(mySkills, { method: 'POST', body }), 201);
  const path = mySkills + '/' + skill.id + '/download';
  assert.equal((await request(path, { method: 'HEAD' })).status, 200);
  assert.ok(!handle);
  const error = await request(path, { headers: { range: 'bytes=' + skill.bundleSize + '-' } });
  assert.equal(error.status, 416);
  assert.equal(error.headers.get('content-range'), 'bytes */' + skill.bundleSize);
  assert.equal(handle.fd, -1);
});

async function waitSkillCleanup({ snapshotDirs, chat, user, id }) {
  for (let i = 0; i < 200; i++) {
    if (!(await snapshotDirs()).length) return (await chat.getThread(user, id)).thread;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail('Skill snapshot not released');
}

test('Muse skills: shutdown during snapshot preparation drains the copy without dispatch or a lease', async t => {
  const fixture = await skillChatFixture(t);
  const { chat, user, send, calls, scheduler, snapshotDirs } = fixture;
  const skill = await createSkillBundle(chat, user, 'Shutdown');
  const snapshot = chat.skills.snapshotForTurn;
  let closing;
  t.mock.method(chat.skills, 'snapshotForTurn', async (...args) => {
    const result = await snapshot(...args);
    closing = chat.close();
    return result;
  });
  const error = await send({ skillIds: [skill.id] }).then(() => null, err => err);
  await closing;
  const dirs = await snapshotDirs();
  const thread = await waitSkillCleanup(fixture);
  assert.equal(error?.status, 503);
  assert.deepEqual(dirs, []);
  assert.deepEqual(thread.messages, []);
  assert.equal(scheduler.acquire.mock.callCount(), 0);
  assert.deepEqual(calls, []);
});

test('Muse skills: stop during account renewal does not pass private files to the driver', async t => {
  const fixture = await skillChatFixture(t);
  const { chat, user, id, send, calls } = fixture;
  const skill = await createSkillBundle(chat, user, 'Stop');
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  t.mock.method(chat.accounts, 'renewSession', () => gate);
  await send({ skillIds: [skill.id] });
  try {
    await chat.cancelTurn(user, id);
  } finally {
    resume();
  }
  const thread = await waitSkillCleanup(fixture);
  assert.equal(thread.messages.at(-1).stage, 'cancelled');
  assert.deepEqual(calls, []);
});

for (const failStatus of [false, true]) {
  test(`Muse skills: upload failure stays private and retryable (status write fails: ${failStatus})`, async t => {
    const fixture = await skillChatFixture(t);
    const { chat, user, send, calls, waitIdle } = fixture;
    const skill = await createSkillBundle(chat, user, 'Retry');
    const snapshot = chat.skills.snapshotForTurn;
    t.mock.method(chat.skills, 'snapshotForTurn').mock.mockImplementationOnce(async (...args) => {
      const result = await snapshot(...args);
      result[0].bundlePath += '.missing';
      return result;
    });
    if (failStatus) t.mock.method(chat.accounts, 'recordOutcome').mock.mockImplementationOnce(async () => {
      throw Object.assign(new Error('fixture status unavailable'), { code: 'EBUSY' });
    });
    await send({ skillIds: [skill.id] });
    const thread = await waitSkillCleanup(fixture);
    assert.equal(thread.status, 'idle');
    assert.equal(thread.activeTurnId, null);
    assert.equal(thread.messages.at(-1).stage, 'failed');
    assert.doesNotMatch(thread.messages.at(-1).error, /turn-skills|ENOENT|copyfile/i);
    assert.deepEqual(calls, []);
    await send({ skillIds: [skill.id] });
    await waitIdle();
    assert.equal(calls.length, 1);
  });
}

test('Chromium: ignored history must not crowd out a visible Muse quota notice', {
  skip: skipSkillsBrowser, timeout: 30_000
}, async t => {
  const { waitForMuseReply, POLL_STATE_JS } = await import('./lib/local-chat-fixture.mjs');
  const { root, base, cookies } = await setupSkillHttp(t);
  const poll = { baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 4_000 };
  await withSkillsBrowser(root, base, cookies.member, async page => {
    const state = async () => JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
    for (const label of ['x', 'A longer thread title']) {
      await page.js(`document.body.innerHTML = '<div role="alert">Out of credits</div><aside>' +
        Array.from({ length: 400 }, (_, i) => '<div><a href="/thread/' + i + '">' + ${JSON.stringify(label)} + '</a></div>').join('\\n  ') +
        '</aside>'`);
      const { tail, quotaContext } = await state();
      // Short labels reproduce separator inflation; long labels fill the raw tail even before filtering.
      assert.equal(QUOTA_EXHAUSTED_RE.test(tail), label === 'x');
      await assert.rejects(waitForMuseReply(page, poll), MuseQuotaExhaustedError);
      assert.equal(quotaContext, 'Out of credits');
    }
    await page.js(`document.querySelector('[role=alert]').innerHTML =
      '<textarea></textarea><strong>Out of</strong> <strong>credits</strong>'`);
    await assert.rejects(waitForMuseReply(page, poll), MuseQuotaExhaustedError);
    await page.js(`document.querySelector('[role=alert]').remove();
      document.querySelector('aside a').textContent = 'Out of credits'`);
    assert.doesNotMatch((await state()).quotaContext, QUOTA_EXHAUSTED_RE);
    // Visible, non-excluded content still consumes the window.
    for (const suffix of ['', '<textarea></textarea>']) {
      await page.js(`document.body.innerHTML = '<div>Out of credits</div><div>' + 'x'.repeat(1300) + '</div>' + ${JSON.stringify(suffix)}`);
      const { tail, quotaContext } = await state();
      assert.equal(tail.length, 1200);
      assert.equal(quotaContext, 'x'.repeat(1200));
    }
  });
});

test('Chromium: user skill prose must not mark Muse accounts exhausted or resend the turn', {
  skip: skipSkillsBrowser, timeout: 60_000
}, async t => {
  const { waitForMuseReply, POLL_STATE_JS } = await import('./lib/local-chat-fixture.mjs');
  const calls = [];
  const reply = '## Token limit\n\nTo estimate the token limit, count your inputs. You have not reached the token limit. ' +
    'If you hit the token limit, split the request into sections. 如果出现额度不足，请先检查配置。如果额度不足，建议先检查配置。';
  const poll = { baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 6500 };
  let page;
  const { root, app, base, cookies, users } = await setupSkillHttp(t, {
    async runTurn({ account, prompt, signal }) {
      calls.push(account.label);
      await page.js(`document.body.innerHTML = '<aside><a href="/thread/example">额度不足</a></aside><main><div class="hatch-chat-groupable-bubble chat-user-bubble"></div>' +
        '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg"></div></main>';
        document.querySelector('.hatch-agent-bubble-bg').textContent = ${JSON.stringify(reply)};
        document.querySelector('.chat-user-bubble').textContent = ${JSON.stringify(prompt)}`);
      try {
        const { lastText } = await waitForMuseReply(page, { ...poll, signal });
        return { text: lastText, media: [] };
      } catch (err) {
        err.promptSent = true;
        throw err;
      }
    }
  });
  const chat = app.museChat;
  await chat.saveConfig({ enabled: true });
  await chat.accounts.importAccounts({ mode: 'batch', batchText: 'A | hatch_sess=fixture-a\nB | hatch_sess=fixture-b' });
  const skill = await chat.skills.createPersonal(users.member, {
    mode: 'text', title: '摘要', skillMd: 'x'.repeat(1500) + ' Keep the summary under the token limit.'
  });
  await withSkillsBrowser(root, base, cookies.member, async browserPage => {
    page = browserPage;
    const { id } = await chat.createThread(users.member);
    await chat.sendMessage(users.member, id, { text: '请总结', skillIds: [skill.id] });
    let thread;
    for (let i = 0; i < 200; i++) {
      thread = (await chat.getThread(users.member, id)).thread;
      if (thread.status !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual({ calls: calls.length, exhausted: chat.accounts.stats().quotaExhausted,
      stage: thread.messages.at(-1).stage }, { calls: 1, exhausted: 0, stage: 'completed' });
    assert.equal(thread.messages.at(-1).text, reply);
    for (const notice of ['Token limit reached', 'You have exceeded the token limit.', 'Token limit', '额度不足',
      'You have reached your weekly limit.', 'Out of credits', 'Usage limit reached.', '您的账号额度不足，请稍后重试。']) {
      await page.js(`document.querySelector('.hatch-agent-bubble-bg').textContent = ${JSON.stringify(notice)}`);
      await assert.rejects(waitForMuseReply(page, poll), MuseQuotaExhaustedError);
    }
    await page.js("document.querySelector('.hatch-agent-bubble-bg').textContent = 'ok'; document.querySelector('.chat-user-bubble').textContent = '额度不足'");
    await page.js("document.body.insertAdjacentHTML('beforeend', '<div role=alert>额度不足</div>')");
    await assert.rejects(waitForMuseReply(page, poll), MuseQuotaExhaustedError);
    for (const html of ['You are out of <strong>credits</strong>', '<strong>Out of</strong> credits', '额度<strong>不足</strong>']) {
      await page.js(`document.querySelector('[role=alert]').innerHTML = '<textarea></textarea>' + ${JSON.stringify(html)}`);
      await assert.rejects(waitForMuseReply(page, poll), MuseQuotaExhaustedError, html);
    }
    for (const html of ['Out of <textarea></textarea>credits', '<div>Out of </div><div>credits</div>']) {
      await page.js(`document.querySelector('[role=alert]').innerHTML = ${JSON.stringify(html)}`);
      const state = JSON.parse(await page.js(`${POLL_STATE_JS}(0, 0, [], [])`));
      assert.doesNotMatch(state.quotaContext, QUOTA_EXHAUSTED_RE);
    }
  });
});

test('Muse skills: cancellation while locating the upload control never hands the ZIP to the page', async t => {
  const { root } = await skillChatFixture(t);
  const path = join(root, 'fixture.zip');
  await writeFile(path, await buildZipBuffer([skillEntry('SKILL.md', 'fixture')]));
  const controller = new AbortController();
  const methods = [];
  const page = {
    async send(method) {
      methods.push(method);
      controller.abort();
      return { result: { result: { objectId: 'input' } } };
    }
  };
  await assert.rejects(attachSkillRefs(page, join(root, 'cancelled'), [{ name: 'fixture.zip', path }], controller.signal),
    { name: 'MuseCancelledError' });
  assert.deepEqual(methods, ['Runtime.evaluate']);
});

test('Chromium: a stale skill editor cannot replace a newer bundle or create a personal skill under another login', {
  timeout: 45_000, skip: skipSkillsBrowser
}, async t => {
  const { app, root, users, cookies, base, request } = await setupSkillHttp(t);
  const { museChat, server } = app;
  await museChat.saveConfig({ enabled: true });
  const original = await museChat.skills.createPersonal(users.member, { skillMd: '# Original\n\nFirst revision' });
  await museChat.skills.createPersonal(users.other, { skillMd: '# OtherPrivateSkill' });
  const results = [];
  server.prependListener('request', (req, res) => {
    if (req.url.startsWith(mySkills)) res.on('finish', () => results.push(req.method + ':' + res.statusCode));
  });
  await withSkillsBrowser(root, base, cookies.member, async (page, until) => {
    const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const click = selector => page.js(`${q(selector)}.click()`);
    const wait = expression => until(() => page.js(`Boolean(${expression})`).catch(() => false), expression);
    const form = q('[data-mc-skill-form]');
    const notice = q('.mc-skill-notice');
    await page.send('Page.navigate', { url: base + '/' });
    await wait('location.origin === ' + JSON.stringify(base));
    await page.send('Page.navigate', { url: base + '/#muse-chat' });
    await wait(q('[data-mc-open-cards]'));
    await click('[data-mc-open-cards]');
    await wait(q('[data-mc-skill-edit]'));
    await click('[data-mc-skill-edit]');
    await wait(q('[data-mc-skill-meta]'));
    await click('[data-mc-skill-tab=text]');

    await page.js(`${form}.elements.skillMd.value += ' unsaved'`);
    await click('[data-mc-skill-tab=text]');
    await click('[data-mc-skill-tab=folder]');
    await click('[data-mc-skill-tab=text]');
    assert.match(await page.js(`${form}.elements.skillMd.value`), /unsaved/);

    // While a text editor is open, a second editor uploads a bundle.
    await skillResponse(request(mySkills + '/' + original.id, {
      method: 'PATCH', body: skillForm({ mode: 'folder', filePaths: ['SKILL.md', 'references/data.txt'] },
        ['# NewBundle\n\nReplacement', 'new data'])
    }));
    await page.js(`${form}.requestSubmit()`);
    await wait(`!${notice}.hidden`);
    assert.ok(results.includes('PATCH:409'));
    assert.equal((await museChat.skills.listForUser(users.member))[0].hasBundle, true);
    assert.match(await page.js(`${form}.elements.skillMd.value`), /First revision/);

    // The old list must not authorize deleting the replacement either.
    await click('[data-mc-skill-delete]');
    await wait(q('#confirm[open] button[type=submit]'));
    await click('#confirm[open] button[type=submit]');
    await wait(`!${notice}.hidden`);
    assert.ok(results.includes('DELETE:409'));
    assert.equal((await museChat.skills.listForUser(users.member))[0].hasBundle, true);

    // A refreshed row may be toggled, but its newer version must not rebase the old editor.
    await click('[data-mc-skill-refresh]');
    await wait(`${q('[data-mc-skills-section]')}.textContent.includes('NewBundle')`);
    await click('[data-mc-skill-toggle]');
    await wait(`${q('[data-mc-skill-toggle]')}.textContent === '启用'`);
    await page.js(`${form}.requestSubmit()`);
    await wait(`!${notice}.hidden`);
    assert.equal(results.filter(r => r === 'PATCH:409').length, 2);
    assert.equal((await museChat.skills.listForUser(users.member))[0].hasBundle, true);
    assert.match(await page.js(`${form}.elements.skillMd.value`), /unsaved/);

    // Change login without navigating this tab. The old user's unsaved draft must not cross accounts.
    await click('[data-mc-skill-exit]');
    await click('[data-mc-skill-tab=text]');
    await page.js(`${form}.elements.skillMd.value = 'Private draft'`);
    const [name, value] = cookies.other.split('=');
    await page.send('Network.setCookie', { name, value, url: base, httpOnly: true });
    await page.js(`${form}.requestSubmit()`);
    await wait(`${notice}.textContent.includes('账号')`);
    assert.ok(results.includes('POST:409'));
    assert.deepEqual((await museChat.skills.listForUser(users.other)).map(s => s.title), ['OtherPrivateSkill']);
    await click('[data-mc-skill-refresh]');
    await wait(`${q('#toast')}.textContent.includes('账号')`);
    assert.ok(results.includes('GET:409'));
    assert.doesNotMatch(await page.js(`${q('[data-mc-skills-section]')}.textContent`), /OtherPrivateSkill/);
  });
});
