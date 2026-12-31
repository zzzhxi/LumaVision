import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server.mjs';
import { modelKey } from '../generation-sources.mjs';

const parent = resolve('test-results');
await mkdir(parent, { recursive: true });

const key = 'offline-video-key';
const sourcesPath = '/api/admin/generation-sources';

let videoOutcome = 'ok';
const videoFetch = async url => {
  if (String(url).endsWith('/videos')) {
    if (videoOutcome === 'fail400') return Response.json({ error: '上游拒绝' }, { status: 400 });
    if (videoOutcome === 'unknown500') return Response.json({ error: '上游异常' }, { status: 500 });
    return Response.json({ id: 'task_access' });
  }
  if (String(url).endsWith('/videos/task_access')) return Response.json({ status: 'completed', url: '/v1/media/result.webm' });
  if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'generic-video' }] });
  return new Response(await readFile(new URL('./fixtures/flower.webm', import.meta.url)));
};

async function setup(t) {
  videoOutcome = 'ok';
  const root = await mkdtemp(join(parent, 'generation-access-'));
  let app = await createApp({ storageRoot: root, videoPollMs: 10, imagePollMs: 10, videoFetch });
  const start = async () => { app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening'); };
  const stop = () => new Promise(done => { app.server.closeAllConnections?.(); app.server.close(done); });
  await start();
  t.after(async () => { await stop(); assert.ok(root.startsWith(parent + sep)); await rm(root, { recursive: true, force: true }); });
  const users = {}, cookies = {};
  for (const name of ['admin', 'member', 'other']) {
    users[name] = await app.auth.upsertByEmail(name + '@access.test', { nickname: name });
    cookies[name] = 'luma_session=' + (await app.auth.createSession(users[name].id)).token;
  }
  const base = () => 'http://127.0.0.1:' + app.server.address().port;
  const http = async (path, { actor = 'admin', method = 'GET', body, key } = {}) => {
    const form = body instanceof FormData;
    const response = await fetch(base() + path, { method,
      headers: { ...(actor ? { cookie: cookies[actor] } : {}), ...(key ? { authorization: 'Bearer ' + key } : {}),
        ...(body && !form ? { 'content-type': 'application/json' } : {}) },
      body: body && !form ? JSON.stringify(body) : body });
    return { status: response.status, body: await response.json() };
  };
  const addSource = async () => {
    const created = await http(sourcesPath, { method: 'POST', body: { name: '通用视频', kind: 'video', type: 'openai',
      baseUrl: 'http://generic.test/v1', apiKey: key, enabled: true,
      models: [{ id: 'generic-video', name: '通用视频模型', category: 'Kling' }] } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.source;
  };
  const submit = (input, actor) => {
    const form = new FormData();
    form.set('metadata', JSON.stringify(input));
    return http('/api/video-jobs', { actor, method: 'POST', body: form });
  };
  const metadata = (source, overrides = {}) => ({ requestId: randomUUID(), prompt: '海', ratio: '16:9', duration: 5,
    category: '自然', modelId: modelKey(source.id, source.models[0].id), ...overrides });
  return { root, users, http, addSource, submit, metadata, get app() { return app; },
    async restart() { await stop(); app = await createApp({ storageRoot: root, videoPollMs: 10, imagePollMs: 10, videoFetch }); await start(); } };
}

test('来源写入和旧配置接口在认证锁内复核管理员，排队时被降权不会修改配置', async t => {
  const env = await setup(t);
  const { auth } = env.app;
  const source = await env.addSource();
  const initial = (await env.http(sourcesPath)).body;
  const lock = auth.withAuthLock;
  const changeRole = role => auth.adminUpdateUser(env.users.admin.id, env.users.other.id, { role });
  let demotions = 0;
  auth.withAuthLock = async operation => {
    await changeRole('user');
    demotions++;
    return lock(operation);
  };
  for (const [method, path, body] of [
    ['POST', sourcesPath, { ...source, apiKey: key, name: '新来源' }],
    ['PUT', sourcesPath + '/' + source.id, { ...source, name: '修改来源' }],
    ['DELETE', sourcesPath + '/' + source.id, { confirm: true }],
    ['PUT', '/api/admin/generation-config', {}]
  ]) {
    await changeRole('admin');
    assert.equal((await env.http(path, { actor: 'other', method, body })).status, 403);
    assert.deepEqual((await env.http(sourcesPath)).body, initial);
  }
  assert.equal(demotions, 4);
});

test('个人 Key 已移除，额度由管理员接口设置并可恢复默认', async t => {
  const env = await setup(t);
  assert.equal((await env.http('/api/access', { actor: null })).status, 401);
  assert.equal((await env.http('/api/access', { actor: 'member' })).body.image.limit, 20);
  assert.equal((await env.http('/api/access/key', { actor: 'member', method: 'POST' })).status, 405);
  assert.equal((await env.http('/v1/models', { actor: null })).status, 404);
  assert.equal((await env.http('/api/admin/access/' + env.users.member.id, { actor: 'member', method: 'PUT', body: { imageDaily: 2, videoDaily: 1 } })).status, 403);
  assert.equal((await env.http('/api/admin/access/' + env.users.member.id, { method: 'PUT', body: { imageDaily: 2, videoDaily: 1 } })).status, 200);
  assert.deepEqual((await env.http('/api/admin/access/' + env.users.member.id, { method: 'DELETE' })).body.image, { limit: 20, used: 0, reserved: 0, remaining: 20 });
  const saved = JSON.parse(await readFile(join(env.root, 'api-access.json'), 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(JSON.stringify(saved).includes('keyHash'), false);
});

test('全局和个人额度分别校验版本，拒绝旧表单覆盖、清空或恢复其他页面的新设置', async t => {
  const env = await setup(t);
  const global = '/api/admin/access/defaults';
  const personal = '/api/admin/access/' + env.users.member.id;
  const put = (path, expectedRevision, category) => env.http(path, { method: 'PUT', body: {
    expectedRevision, imageDaily: 20, videoDaily: 5, categoryLimits: [{ kind: 'image', category, limit: 0 }]
  } });
  for (const path of [global, personal]) {
    const first = (await env.http(path)).body;
    const second = (await env.http(path)).body;
    const saved = await put(path, first.revision, 'GPT Image');
    assert.equal(saved.status, 200);
    const stale = await put(path, second.revision, 'Agnes Image');
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /重新读取/);
    assert.equal((await put(path, undefined, 'Agnes Image')).status, 400);
    const latest = (await env.http(path)).body;
    assert.equal(latest.revision, saved.body.revision);
    assert.deepEqual((latest.customLimits ?? latest).categoryLimits, [{ kind: 'image', category: 'GPT Image', limit: 0 }]);
  }
  const snapshot = (await env.http(personal)).body;
  await env.app.access.reserve(env.users.member.id, 'image', 1, 'revision-test', { category: 'Agnes Image' });
  await env.app.access.settle(env.users.member.id, 'image', 'revision-test', 1);
  await env.restart();
  const reset = expectedRevision => env.http(personal, { method: 'DELETE', body: { expectedRevision } });
  assert.equal((await reset(0)).status, 409);
  assert.equal((await reset(undefined)).status, 400);
  const restored = await reset(snapshot.revision);
  assert.equal(restored.status, 200);
  assert.equal(restored.body.customLimits, null);
  assert.equal(restored.body.image.used, 1);
  assert.equal((await put(personal, snapshot.revision, 'Agnes Image')).status, 409);
  assert.equal((await put(personal, restored.body.revision, 'Agnes Image')).status, 200);
  assert.equal((await env.http('/api/access', { actor: 'member' })).body.revision, undefined);
});

test('新版保存后拒绝旧页面无版本的默认值和恢复请求，未迁移用户仍兼容旧页面', async t => {
  const env = await setup(t);
  const global = '/api/admin/access/defaults';
  const personal = '/api/admin/access/' + env.users.member.id;
  const other = '/api/admin/access/' + env.users.other.id;
  const oldPut = path => env.http(path, { method: 'PUT', body: { imageDaily: 20, videoDaily: 5 } });
  const oldReset = path => env.http(path, { method: 'DELETE' });
  for (const path of [global, personal]) {
    assert.equal((await oldPut(path)).status, 200);
    const snapshot = (await env.http(path)).body;
    const body = path === global
      ? { imageDaily: 0, videoDaily: 1, categoryLimits: [] }
      : { imageDaily: null, videoDaily: null, categoryLimits: [{ kind: 'image', category: 'Agnes Image', limit: 3 }] };
    const saved = await env.http(path, { method: 'PUT', body: { ...body, expectedRevision: snapshot.revision } });
    assert.equal(saved.status, 200);
  }
  await env.restart();
  for (const path of [global, personal]) {
    const before = (await env.http(path)).body;
    assert.equal((await oldPut(path)).status, 400);
    assert.deepEqual((await env.http(path)).body, before);
  }
  const snapshot = (await env.http(personal)).body;
  const saved = await env.http(personal, { method: 'PUT', body: {
    expectedRevision: snapshot.revision, imageDaily: 2, videoDaily: 1, categoryLimits: []
  } });
  assert.equal(saved.status, 200);
  assert.equal((await oldReset(personal)).status, 400);
  assert.equal((await env.http(personal)).body.imageDaily, 2);
  const reset = await env.http(personal, { method: 'DELETE', body: { expectedRevision: saved.body.revision } });
  assert.equal(reset.status, 200);
  assert.equal((await oldPut(personal)).status, 400);
  assert.equal((await oldPut(other)).status, 200);
  assert.equal((await oldReset(other)).status, 200);
});

test('视频按来源模型分类独立限额，提交结果未知只占本分类且重启后保留', async t => {
  const env = await setup(t);
  const first = await env.addSource();
  const second = (await env.http(sourcesPath, { method: 'POST', body: {
    name: '第二视频来源', kind: 'video', baseUrl: 'http://generic.test/v1', apiKey: key, enabled: true,
    models: [{ id: 'other-video', category: 'Seedance' }]
  } })).body.source;
  const path = '/api/admin/access/' + env.users.member.id;
  const body = { expectedRevision: 0, imageDaily: null, videoDaily: 0, categoryLimits: [
    { kind: 'video', category: 'Kling', limit: 1 }, { kind: 'video', category: 'Seedance', limit: 2 }
  ] };
  assert.equal((await env.http(path, { method: 'PUT', body })).status, 200);
  videoOutcome = 'unknown500';
  const job = await env.submit(env.metadata(first, { category: 'Seedance' }), 'member');
  assert.equal(job.status, 202);
  for (let i = 0; i < 100; i++) {
    const state = await env.http('/api/video-jobs/' + job.body.job.id, { actor: 'member' });
    if (state.body.job.status === 'submission_unknown') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await env.restart();
  assert.equal((await env.submit(env.metadata(first), 'member')).status, 429);
  videoOutcome = 'ok';
  assert.equal((await env.submit(env.metadata(second), 'member')).status, 202);
  const status = async () => (await env.http('/api/access', { actor: 'member' })).body;
  for (let i = 0; i < 100 && !(await status()).video.used; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual((await status()).categories, [
    { kind: 'video', category: 'Kling', limit: 1, reserved: 1, used: 0, remaining: 0 },
    { kind: 'video', category: 'Seedance', limit: 2, reserved: 0, used: 1, remaining: 1 }
  ]);
});

test('网站视频使用每日额度，失败释放且待对账可人工释放；启用 Muse 对话后分类目录包含 Muse 分类', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  // 画廊筛选标签只返回后台已配置的模型分类；启用 Muse 对话后附加 Muse Image / Muse Video。
  const categories = await env.http('/api/generation/categories');
  assert.equal(categories.status, 200);
  assert.deepEqual(categories.body.video, ['Kling']);
  assert.deepEqual(categories.body.image, []);
  assert.equal((await env.http('/api/admin/muse-chat/config', { method: 'PUT', body: { enabled: true } })).status, 200);
  const withMuse = await env.http('/api/generation/categories');
  assert.deepEqual(withMuse.body.image, ['Muse Image']);
  assert.deepEqual(withMuse.body.video, ['Kling', 'Muse Video']);
  assert.deepEqual((await env.http('/api/generation/categories?scope=configured')).body, categories.body);
  await env.http('/api/admin/access/' + env.users.member.id, { method: 'PUT', body: { imageDaily: 5, videoDaily: 1 } });
  const submitted = await env.submit(env.metadata(source), 'member');
  assert.equal(submitted.status, 202);
  for (let index = 0; index < 100; index++) {
    const state = await env.http('/api/access', { actor: 'member' });
    if (state.body.video.used === 1) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await env.http('/api/access', { actor: 'member' })).body.video.used, 1);
  const limited = await env.submit(env.metadata(source, { prompt: '第二段' }), 'member');
  assert.equal(limited.status, 429);
  assert.match(limited.body.error, /额度不足/);
  await env.http('/api/admin/access/' + env.users.member.id, { method: 'PUT', body: { imageDaily: 5, videoDaily: 2 } });
  videoOutcome = 'fail400';
  const failed = await env.submit(env.metadata(source, { prompt: '失败视频' }), 'member');
  assert.equal(failed.status, 202);
  for (let index = 0; index < 100; index++) {
    const job = await env.http('/api/video-jobs/' + failed.body.job.id, { actor: 'member' });
    if (job.body.job.status === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await env.http('/api/access', { actor: 'member' })).body.video.reserved, 0);
  videoOutcome = 'unknown500';
  const unknown = await env.submit(env.metadata(source, { prompt: '待确认视频' }), 'member');
  assert.equal(unknown.status, 202);
  for (let index = 0; index < 100; index++) {
    const job = await env.http('/api/video-jobs/' + unknown.body.job.id, { actor: 'member' });
    if (job.body.job.status === 'submission_unknown') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await env.http('/api/access', { actor: 'member' })).body.video.reserved, 1);
  assert.equal((await env.http('/api/admin/access/release', { method: 'POST', body: { userId: env.users.member.id, jobId: unknown.body.job.id } })).status, 200);
  assert.equal((await env.http('/api/access', { actor: 'member' })).body.video.reserved, 0);
  videoOutcome = 'ok';
});

test('旧 muse2api 管理与生图路由已移除，同请求编号视频重放返回既有任务', async t => {
  const env = await setup(t);
  assert.equal((await env.http('/api/admin/muse/')).status, 404);
  assert.equal((await env.http('/api/generations/muse/' + randomUUID())).status, 404);
  const source = await env.addSource();
  const input = env.metadata(source);
  const form = new FormData(); form.set('metadata', JSON.stringify(input));
  const first = await env.http('/api/video-jobs', { method: 'POST', body: form });
  assert.equal(first.status, 202);
  const replay = await env.http('/api/video-jobs', { method: 'POST', body: form });
  assert.equal(replay.status, 202);
  assert.equal(replay.body.job.id, first.body.job.id);
});

test('总并发为 2 时两个不同用户的任务可同时派发，额度分别结算', async t => {
  const env = await setup(t);
  assert.equal((await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 2, perUser: 1 } })).status, 200);
  const source = await env.addSource();
  const [first, second] = await Promise.all([env.submit(env.metadata(source), 'member'), env.submit(env.metadata(source), 'other')]);
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  for (let index = 0; index < 100; index++) {
    const member = await env.http('/api/access', { actor: 'member' });
    const other = await env.http('/api/access', { actor: 'other' });
    if (member.body.video.used === 1 && other.body.video.used === 1) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await env.http('/api/access', { actor: 'member' })).body.video.used, 1);
  assert.equal((await env.http('/api/access', { actor: 'other' })).body.video.used, 1);
});

test('调度并发上限支持 1–8 校验、重启保留与 4 路并行派发', async t => {
  const env = await setup(t);
  for (const invalid of [{ total: 0, perUser: 1 }, { total: 9, perUser: 1 }, { total: 4, perUser: 0 }, { total: 4, perUser: 9 }]) {
    assert.equal((await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: invalid })).status, 400);
  }
  const saved = await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 8, perUser: 8 } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { total: 8, perUser: 8 });
  const cfg4 = await env.http('/api/admin/generation-scheduler', { method: 'PUT', body: { total: 4, perUser: 4 } });
  assert.equal(cfg4.status, 200);
  assert.deepEqual(cfg4.body, { total: 4, perUser: 4 });
  await env.restart();
  const afterRestart = await env.http('/api/admin/generation-scheduler');
  assert.equal(afterRestart.status, 200);
  assert.deepEqual(afterRestart.body, { total: 4, perUser: 4 });

  // Verify scheduler holds 4 simultaneous leases and rejects the 5th with 429.
  const leases = [0, 1, 2, 3].map(i => env.app.scheduler.acquire('muse-chat', env.users.member.id, 'slot-' + i));
  assert.throws(() => env.app.scheduler.acquire('muse-chat', env.users.other.id, 'slot-4'), err => err.status === 429 && err.code === 'scheduler_busy');
  for (const release of leases) release();

  // Verify 4 video jobs accepted and settled under total=4, perUser=4.
  const source = await env.addSource();
  for (let i = 0; i < 4; i++) {
    assert.equal((await env.submit(env.metadata(source), 'member')).status, 202);
  }
  for (let index = 0; index < 100; index++) {
    const member = await env.http('/api/access', { actor: 'member' });
    if (member.body.video.used === 4) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await env.http('/api/access', { actor: 'member' })).body.video.used, 4);
});
