import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildZipBuffer, parseZipBuffer } from '../muse-skills-zip.mjs';
import { SKILL_LIMITS, createMuseSkills, parseSkillDocument, prepareSkillArtifact } from '../muse-skills.mjs';

const doc = description => '---\nname: demo\ndescription: ' + JSON.stringify(description) + '\n---\nprivate body';
const prefix = 'a'.repeat(228) + ' Use wheneve';
const full = prefix + 'r the user asks for a portrait. 🎬 参考「原图」和 "光影"。';

async function sources(skillMd) {
  const entries = [
    { path: 'SKILL.md', data: Buffer.from(skillMd) },
    { path: 'references/a.txt', data: Buffer.from('private reference') }
  ];
  return [{ mode: 'text', skillMd }, { mode: 'folder', entries }, { mode: 'zip', zipBuffer: await buildZipBuffer(entries) }];
}

test('技能简介：文本、文件夹、ZIP 在第 240 字符之后仍完整保留，规范化后二次导入不变', async () => {
  assert.equal(prefix.length, 240);
  for (const input of await sources(doc(full))) {
    const prepared = await prepareSkillArtifact(input);
    assert.equal(prepared.metadata.description, full);
    assert.equal(parseSkillDocument(prepared.skillMd).description, full);
    if (input.mode !== 'text') {
      const archive = await parseZipBuffer(prepared.bundleBuffer);
      assert.equal(archive.find(f => f.path === 'SKILL.md').data.toString(), prepared.skillMd);
      const again = await prepareSkillArtifact({ mode: 'zip', zipBuffer: prepared.bundleBuffer });
      assert.equal(again.metadata.description, full);
    }
  }
  const folded = '---\ndescription: >-\n  ' + prefix + '\n  接下来的内容\n---\nbody';
  assert.equal(parseSkillDocument(folded).description, prefix + ' 接下来的内容');
  for (const quote of ['', "'", '"']) {
    const wrapped = '---\ndescription: ' + quote + prefix + '\n  续行内容' + quote + '\nmetadata:\n  private: hidden\n---\nbody';
    assert.equal(parseSkillDocument(wrapped).description, prefix + ' 续行内容');
  }
  const read = value => parseSkillDocument('---\ndescription: ' + value + '\n---\nbody').description;
  assert.equal(read('"starts with \\"quoted\\"\n  and keeps going" # comment'), 'starts with "quoted" and keeps going');
  assert.equal(read("'it''s a ''quote''\n  and keeps going' # comment"), "it's a 'quote' and keeps going");
  assert.equal(read('\n  starts here\n  and continues'), 'starts here and continues');
  assert.equal(read('\n  private: hidden'), '');
  const adjacent = '---\ndescription: safe\n  private: hidden\n---\nbody';
  assert.equal(parseSkillDocument(adjacent).description, 'safe');
  assert.equal(parseSkillDocument(doc(full + '\u2028末尾')).description, full + ' 末尾');
});

test('技能简介：按 Unicode 码点计数，超长显式报错，不截断或放宽文档限制', async () => {
  assert.equal(SKILL_LIMITS.maxDescriptionChars, 4_000);
  const max = '🎞'.repeat(4_000);
  assert.equal(parseSkillDocument(doc(max)).description, max);
  for (const input of await sources(doc(max + '终'))) {
    await assert.rejects(prepareSkillArtifact(input), { status: 400, message: /技能简介.*4,000/ });
  }
  for (const invalid of ['\ud800', '\0']) {
    assert.throws(() => parseSkillDocument(doc(invalid)), { status: 400 });
    assert.throws(() => parseSkillDocument('body', { description: invalid }), { status: 400 });
  }
  assert.throws(() => parseSkillDocument('x'.repeat(31_990), { description: full }), { status: 413 });
});

test('技能简介：旧记录不自动补文；可回填或重传，保留使用说明及共享文件权限', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luma-skill-desc-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const admin = { id: 'user-' + randomUUID(), role: 'admin' };
  const member = { id: 'user-' + randomUUID(), role: 'user' };
  const store = createMuseSkills(root);
  const usageGuide = '## 示例\n- **公开说明**';
  const initial = await store.createGlobal(admin, { ...(await sources(doc(prefix)))[1], usageGuide });
  const restarted = createMuseSkills(root);
  const listed = async () => (await restarted.listForUser(member))[0];
  assert.equal((await listed()).description, prefix);
  const patch = (revision, changes) => restarted.updateGlobal(admin, initial.id, { expectedRevision: revision, ...changes });
  const edited = await patch(initial.revision, { description: full });
  assert.equal((await listed()).description, full);
  assert.equal(edited.usageGuide, usageGuide);
  await assert.rejects(patch(edited.revision, { description: '长'.repeat(4_001) }), { status: 400 });
  assert.equal((await restarted.getSkill(admin, initial.id)).revision, edited.revision);
  const replaced = await patch(edited.revision, (await sources(doc(full + '新版本')))[2]);
  const card = await listed();
  assert.equal(card.description, full + '新版本');
  assert.equal(card.usageGuide, usageGuide);
  assert.doesNotMatch(JSON.stringify(card), /private body|private reference|references\/a\.txt/);
  await assert.rejects(restarted.getSkill(member, initial.id), { status: 404 });
  await assert.rejects(restarted.getDownloadPayload(member, initial.id, { format: 'zip' }), { status: 404 });
  const [snapshot] = await restarted.snapshotForTurn(member, [initial.id], join(root, 'turn'));
  assert.equal(snapshot.usageGuide, undefined);
  assert.equal(snapshot.skillMd, replaced.skillMd);
  const archive = await parseZipBuffer(await readFile(snapshot.bundlePath));
  const main = archive.find(f => f.path === 'SKILL.md').data.toString();
  assert.equal(parseSkillDocument(main).description, card.description);
  assert.doesNotMatch(main, /公开说明/);
});
