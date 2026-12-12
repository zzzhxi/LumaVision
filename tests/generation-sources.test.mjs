import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createGenerationSources, legacySources, modelKey, splitModelKey, normalizeSource } from '../generation-sources.mjs';

const parent = resolve('test-results');
await mkdir(parent, { recursive: true });

async function setup(t, seed = {}) {
  const root = await mkdtemp(join(parent, 'generation-sources-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, value] of Object.entries(seed)) await writeFile(join(root, name), JSON.stringify(value, null, 2));
  const sources = createGenerationSources(root);
  await sources.ready;
  return { root, sources };
}

test('首次启动把旧通用生图配置迁入固定来源，忽略已移除的 Muse 引擎配置并保留旧文件', async t => {
  const image = { baseUrl: 'http://image.test/v1', apiKey: 'image-key', models: [{ id: 'shared', name: '共享模型', category: 'FLUX' }], defaultModel: 'shared',
    muse: { baseUrl: 'http://127.0.0.1:18610/v1', apiKey: 'muse-key', enabled: true } };
  const video = { baseUrl: 'http://127.0.0.1:18610/v1', apiKey: 'muse-key', enabled: true };
  const { root, sources } = await setup(t, { 'generation-config.json': image, 'video-generation-config.json': video });
  const all = await sources.all();
  assert.deepEqual(all.map(source => source.id), [legacySources.image]);
  const migrated = all[0];
  assert.equal(migrated.models[0].name, '共享模型');
  assert.equal(migrated.models[0].category, 'FLUX');
  assert.equal(migrated.models[0].maxCount, 4);
  assert.equal(JSON.parse(await readFile(join(root, 'generation-config.json'), 'utf8')).apiKey, 'image-key');
  assert.equal(JSON.parse(await readFile(join(root, 'video-generation-config.json'), 'utf8')).apiKey, 'muse-key');
  const admin = await sources.admin();
  assert.equal(JSON.stringify(admin).includes('image-key'), false);
  assert.equal(admin.every(source => source.hasApiKey === true), true);
});

test('已有的 generation-sources.json 在启动时自动剥离遗留 muse 来源并保留 openai 来源', async t => {
  const existing = {
    version: 1,
    sources: [
      { id: legacySources.image, name: '通用生图', kind: 'image', type: 'openai', baseUrl: 'http://image.test/v1', apiKey: 'k1', enabled: true,
        models: [{ id: 'gpt-img', name: 'GPT', category: 'GPT Image', enabled: true, minCount: 1, maxCount: 4, ratios: ['1:1'], customSize: true, references: true, maxReferences: 4 }],
        defaultModel: 'gpt-img' },
      { id: '00000000-0000-4000-8000-000000000002', name: 'Muse 生图', kind: 'image', type: 'muse', baseUrl: 'http://127.0.0.1:18610/v1', apiKey: 'k2', enabled: true,
        models: [{ id: 'muse-image', name: 'Muse Image', category: 'Muse Image', enabled: true }], defaultModel: 'muse-image' },
      { id: '00000000-0000-4000-8000-000000000003', name: 'Muse 视频', kind: 'video', type: 'muse', baseUrl: 'http://127.0.0.1:18610/v1', apiKey: 'k3', enabled: true,
        models: [{ id: 'muse-video', name: 'Muse Video', category: 'Muse Video', enabled: true }], defaultModel: 'muse-video' }
    ]
  };
  const { root, sources } = await setup(t, { 'generation-sources.json': existing });
  const all = await sources.all();
  assert.equal(all.length, 1);
  assert.equal(all[0].id, legacySources.image);
  const persisted = JSON.parse(await readFile(join(root, 'generation-sources.json'), 'utf8'));
  assert.equal(persisted.sources.length, 1);
});

test('两个来源可启用相同真实模型 ID，组合标识唯一且路由到各自来源', async t => {
  const { sources } = await setup(t);
  const first = await sources.save({ name: '厂家 A', kind: 'image', type: 'openai', baseUrl: 'http://a.test/v1', apiKey: 'key-a', enabled: true,
    models: [{ id: 'shared/model', name: 'A 别称', category: 'GPT Image' }] });
  const second = await sources.save({ name: '厂家 B', kind: 'image', type: 'openai', baseUrl: 'http://b.test/v1', apiKey: 'key-b', enabled: true,
    models: [{ id: 'shared/model', name: 'B 别称', category: 'FLUX' }] });
  assert.notEqual(first.id, second.id);
  const catalogue = await sources.public('image');
  assert.equal(catalogue.models.length, 2);
  assert.equal(new Set(catalogue.models.map(model => model.id)).size, 2);
  const selected = await sources.resolve(modelKey(second.id, 'shared/model'), 'image');
  assert.equal(selected.source.baseUrl, 'http://b.test/v1');
  assert.equal(selected.source.apiKey, 'key-b');
  assert.equal(selected.model.name, 'B 别称');
  assert.equal(await sources.resolve(modelKey(second.id, 'missing'), 'image'), null);
  assert.equal(await sources.resolve('shared/model', 'image'), null);
  assert.equal(await sources.resolve(modelKey(second.id, 'shared/model'), 'video'), null);
});

test('组合标识对特殊字符模型 ID 可逆且拒绝非法值', () => {
  const sourceId = legacySources.image;
  for (const modelId of ['a b', '模型/一', 'x:y?z#', '100%', 'a+b']) {
    const key = modelKey(sourceId, modelId);
    assert.deepEqual(splitModelKey(key), { sourceId, modelId });
  }
  for (const invalid of ['', 'model', 'not-a-uuid:model', sourceId + ':', sourceId + ':%E0%A4%A', sourceId + ':' + 'x'.repeat(201)]) {
    assert.equal(splitModelKey(invalid), null, invalid);
  }
});

test('留空 Key 保留旧值，清除 Key 与停用来源后不再解析，删除需先停用模型', async t => {
  const { sources } = await setup(t);
  const saved = await sources.save({ name: '来源', kind: 'image', type: 'openai', baseUrl: 'http://a.test/v1', apiKey: 'secret-key', enabled: true,
    models: [{ id: 'model', name: '模型', category: 'GPT Image' }] });
  const updated = await sources.save({ name: '来源', apiKey: '', models: [{ id: 'model', name: '模型', category: 'GPT Image' }] }, saved.id);
  assert.equal(updated.hasApiKey, true);
  assert.equal((await sources.get(saved.id)).apiKey, 'secret-key');
  const disabled = await sources.save({ enabled: false }, saved.id);
  assert.equal(disabled.enabled, false);
  assert.equal(await sources.resolve(modelKey(saved.id, 'model'), 'image'), null);
  await assert.rejects(sources.remove(saved.id), /停用全部模型/);
  await sources.save({ models: [{ id: 'model', name: '模型', category: 'GPT Image', enabled: false }] }, saved.id);
  await sources.remove(saved.id);
  assert.equal(await sources.get(saved.id), null);
  const cleared = await sources.save({ name: '来源二', kind: 'image', type: 'openai', baseUrl: 'http://a.test/v1', apiKey: 'key', enabled: true,
    models: [{ id: 'model', name: '模型', category: 'GPT Image' }] });
  await sources.save({ clearKey: true, enabled: false }, cleared.id);
  assert.equal((await sources.get(cleared.id)).apiKey, '');
});

test('来源校验拒绝非法地址、重复模型、越界能力与启用但缺少 Key', () => {
  const base = { name: '来源', kind: 'image', type: 'openai', baseUrl: 'http://a.test/v1', apiKey: 'key', enabled: true, models: [{ id: 'm', name: '模型', category: 'GPT Image' }] };
  // 参考图上限按模型配置保存，不再固定为 4。
  assert.equal(normalizeSource({ ...base, models: [{ id: 'm', name: '模型', category: 'GPT Image', maxReferences: 8 }] }).models[0].maxReferences, 8);
  assert.equal(normalizeSource({ ...base, kind: 'video', models: [{ id: 'm', name: '模型', category: 'Seedance', maxReferences: 8 }] }).models[0].maxReferences, 8);
  assert.throws(() => normalizeSource({ ...base, models: [{ id: 'm', name: '模型', category: 'GPT Image', maxReferences: 21 }] }), /最大参考图数量/);
  assert.throws(() => normalizeSource({ ...base, baseUrl: 'file:///secret' }), /Base URL/);
  assert.throws(() => normalizeSource({ ...base, baseUrl: 'http://user:pass@a.test/v1' }), /Base URL/);
  assert.throws(() => normalizeSource({ ...base, models: [{ id: 'm' }, { id: 'm' }] }), /不能重复/);
  assert.throws(() => normalizeSource({ ...base, models: [{ id: 'm', minCount: 3, maxCount: 2 }] }), /数量范围/);
  assert.throws(() => normalizeSource({ ...base, models: [{ id: 'm', ratios: ['2:1'] }] }), /图片比例/);
  assert.throws(() => normalizeSource({ ...base, apiKey: '', enabled: true }), /API Key/);
  assert.throws(() => normalizeSource({ ...base, type: 'muse', baseUrl: 'http://127.0.0.1:18610/v1' }), /来源适配器不正确/);
  assert.throws(() => normalizeSource({ ...base, kind: 'video', models: [{ id: 'm', minDuration: 61, maxDuration: 61 }] }), /最短视频时长/);
  // 通用视频来源允许配置到 60 秒，最短/最长会展开为连续可选时长。
  const ranged = normalizeSource({ ...base, kind: 'video', type: 'openai', baseUrl: 'http://video.test/v1',
    models: [{ id: 'm', minDuration: 5, maxDuration: 12 }] }).models[0];
  assert.equal(ranged.minDuration, 5);
  assert.equal(ranged.maxDuration, 12);
  assert.deepEqual(ranged.durations, [5, 6, 7, 8, 9, 10, 11, 12]);
  assert.throws(() => normalizeSource({ ...base, kind: 'video', type: 'openai', baseUrl: 'http://video.test/v1',
    models: [{ id: 'm', minDuration: 10, maxDuration: 8 }] }), /视频时长范围/);
  assert.throws(() => normalizeSource({ ...base, kind: 'video', models: [{ id: 'm', durations: [5, 5.5, '6'] }] }), /视频时长范围/);
  assert.throws(() => normalizeSource({ ...base, models: [null] }), /模型配置不正确/);
});

test('未改时长的来源编辑保留离散秒数，改范围才展开', async t => {
  const { root, sources } = await setup(t);
  const source = await sources.save({ name: '旧来源', kind: 'video', baseUrl: 'http://video.test/v1',
    models: [{ id: 'v', durations: [5, 10] }] });
  const edit = maxDuration => ({ name: '新名称', models: [{ id: 'v', minDuration: 5, maxDuration }] });
  await sources.save(edit(10), source.id);
  const reopened = createGenerationSources(root);
  assert.deepEqual((await reopened.get(source.id)).models[0].durations, [5, 10]);
  assert.deepEqual((await reopened.save(edit(8), source.id)).models[0].durations, [5, 6, 7, 8]);
});
