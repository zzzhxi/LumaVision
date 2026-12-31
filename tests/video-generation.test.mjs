import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { createApiAccess } from '../api-access.mjs';
import { modelKey } from '../generation-sources.mjs';
import { skipBrowser, withBrowser } from './browser-fixture.mjs';

const key = 'offline-video-key';
const sourcesPath = '/api/admin/generation-sources';
const jobs = '/api/video-jobs';
const video = await readFile(new URL('./fixtures/flower.webm', import.meta.url));
const picture = await readFile(new URL('../assets/aurora.jpg', import.meta.url));
const metadata = (overrides = {}) => ({ requestId: randomUUID(), title: '测试视频', prompt: '一座安静的海岛', category: '自然风光', ratio: '4:3', duration: 5, ...overrides });

async function setup(t, handler, { waitMs = 2000 } = {}) {
  const storageRoot = await mkdtemp(join(tmpdir(), 'luma-video-test-'));
  const calls = [];
  const options = { storageRoot, videoPollMs: 15, videoWaitMs: waitMs, videoFetch: async (url, fetchOptions) => {
    calls.push(String(url));
    assert.equal(fetchOptions.headers.Authorization, 'Bearer ' + key);
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'muse-video' }, { id: 'generic-video' }] });
    return handler(String(url), fetchOptions);
  } };
  let app, base;
  async function start() {
    app = await createApp(options);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = 'http://127.0.0.1:' + app.server.address().port;
  }
  const stop = () => new Promise(done => { app.server.closeAllConnections?.(); app.server.close(done); });
  await start();
  t.after(async () => { await stop(); await rm(storageRoot, { recursive: true, force: true }); });
  const cookies = {}, users = {};
  for (const name of ['admin', 'member', 'other-admin']) {
    const user = await app.auth.upsertByEmail(name + '@video.test', { nickname: name });
    users[name] = user;
    if (name === 'other-admin') await app.auth.adminUpdateUser(users.admin.id, user.id, { role: 'admin' });
    cookies[name] = 'luma_session=' + (await app.auth.createSession(user.id)).token;
  }
  async function http(path, { actor = 'admin', method = 'GET', body, headers = {} } = {}) {
    const form = body instanceof FormData;
    return fetch(base + path, { method, headers: { ...(actor ? { cookie: cookies[actor] } : {}), ...(body && !form ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body && !form ? JSON.stringify(body) : body });
  }
  for (const user of Object.values(users)) {
    const response = await http('/api/admin/access/' + user.id, { method: 'PUT', body: { imageDaily: 100, videoDaily: 100 } });
    assert.equal(response.status, 200);
  }
  async function addSource(overrides = {}) {
    const response = await http(sourcesPath, { method: 'POST', body: { name: '通用视频', kind: 'video', type: 'openai',
      baseUrl: 'http://generic.test/v1', apiKey: key, enabled: true,
      models: [{ id: 'generic-video', name: '通用视频', category: 'Kling', minDuration: 5, maxDuration: 10 }], ...overrides } });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    return body.source;
  }
  async function submit(input, withReference = false, actor = 'admin') {
    const body = new FormData();
    body.set('metadata', JSON.stringify(input));
    if (withReference) body.append('files', new File([picture], 'reference.jpg', { type: 'image/jpeg' }));
    const response = await http(jobs, { method: 'POST', body, actor });
    return { status: response.status, ...(await response.json()) };
  }
  async function until(id, status, actor = 'admin') {
    let payload;
    for (let i = 0; i < 200; i++) {
      const response = await http(jobs + '/' + id, { actor });
      payload = await response.json();
      const { job } = payload;
      if (job.status === status) return job;
      if (['failed', 'submission_unknown'].includes(job.status)) assert.fail(JSON.stringify(job));
      await delay(15);
    }
    assert.fail('任务未进入 ' + status + ': ' + JSON.stringify(payload));
  }
  const modelId = source => modelKey(source.id, source.models[0].id);
  return { storageRoot, get app() { return app; }, http, submit, until, addSource, modelId, calls, users, cookies, async restart(downtime = 0) { await stop(); await delay(downtime); await start(); } };
}

test('恢复未派发视频只允许原任务的有效预占，失败历史不会挤掉活动任务', async t => {
  const env = await setup(t, async url => url.endsWith('/videos')
    ? Response.json({ id: 'reserved' }) : Response.json({ status: 'queued' }));
  const author = env.users.member;
  const directory = join(env.storageRoot, 'video-jobs');
  const save = async (status, created, quotaSettled = true) => {
    const id = 'video-' + randomUUID();
    const job = {
      ...metadata(), id, status, created, authorId: author.id, generationId: 'generation-' + randomUUID(),
      quotaEnforced: true, quotaSettled, quotaJobId: id, model: 'Kling', modelId: 'generic-video',
      sourceSnapshot: { baseUrl: 'http://generic.test/v1', type: 'openai', apiKey: key },
      references: [], progress: 0
    };
    await writeFile(join(directory, id + '.json'), JSON.stringify(job));
    return id;
  };
  const invalid = [];
  for (const state of ['released', 'settled', 'missing', 'missing-legacy']) {
    const id = await save('accepted', 1, state !== 'missing-legacy');
    if (!state.startsWith('missing')) {
      await env.app.access.reserve(author.id, 'video', 1, id, { category: 'Kling' });
      await env.app.access.settle(author.id, 'video', id, state === 'released' ? 0 : 1);
    }
    invalid.push(id);
  }
  for (let i = 0; i < 21; i++) await save('failed', i + 10);
  await env.restart();
  for (const id of invalid) {
    const job = await env.until(id, 'failed', 'member');
    assert.match(job.error, /预占/);
  }
  assert.equal(env.calls.length, 0);
  assert.equal((await env.app.access.pending(author.id)).length, 0);
  const valid = await save('accepted', 2);
  await env.app.access.reserve(author.id, 'video', 1, valid, { category: 'Kling' });
  await env.restart();
  await env.until(valid, 'queued', 'member');
  const { jobs: listed } = await (await env.http(jobs, { actor: 'member' })).json();
  assert.equal(listed.filter(job => job.status === 'failed').length, 20);
  assert.equal(listed.find(job => job.id === valid)?.status, 'queued');
  const second = await (await env.http(jobs + '?historyPage=2', { actor: 'member' })).json();
  assert.equal(second.historyPages, 2);
  assert.equal(second.historyPage, 2);
  assert.equal(second.jobs.find(job => job.id === valid)?.status, 'queued');
  assert.equal(second.jobs.filter(job => job.status === 'failed').length, 5);
  assert.equal(new Set([...listed, ...second.jobs].map(job => job.id)).size, 26);
  assert.equal((await env.http(jobs + '?historyPage=0')).status, 400);
  assert.deepEqual((await (await env.http(jobs)).json()).jobs, []);
  await env.restart();
  await env.until(valid, 'queued', 'member');
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
});

test('桌面和窄屏翻阅视频历史时保留活动进度，删除最后一项后回到有效页', { skip: skipBrowser }, async t => {
  const env = await setup(t, async url => url.endsWith('/videos')
    ? Response.json({ id: 'running' }) : Response.json({ status: 'queued' }), { waitMs: 60000 });
  await env.app.auth.completeOnboarding(env.users.member.id, { accountType: 'personal' });
  const source = await env.addSource();
  const { job } = await env.submit(metadata({ modelId: env.modelId(source) }), false, 'member');
  await env.until(job.id, 'queued', 'member');
  const directory = join(env.storageRoot, 'video-jobs');
  for (let i = 0; i < 21; i++) {
    const id = 'video-' + randomUUID();
    await writeFile(join(directory, id + '.json'), JSON.stringify({
      ...metadata(), id, authorId: env.users.member.id, created: job.created + i + 1, references: [],
      status: i === 0 ? 'submission_unknown' : 'failed'
    }));
  }
  await env.restart();
  const base = 'http://127.0.0.1:' + env.app.server.address().port;
  await withBrowser(env.storageRoot, base, env.cookies.member, async (page, until) => {
    const wait = expr => until(() => page.js(expr).catch(() => false), expr);
    const progress = `!!document.querySelector('[data-id="${job.id}"] progress')`;
    for (const width of [1280, 390]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: width < 500 });
      await page.send('Page.navigate', { url: base + '/?width=' + width + '#drafts' });
      await wait(`document.querySelector('[data-view="drafts"].active') && location.search === '?width=${width}'`);
      await page.js(`document.querySelector('[data-studio-tab="generations"]').click()`);
      await wait('document.querySelectorAll(".video-job.is-stopped").length === 20');
      assert.equal(await page.js(progress), true);
      await page.js(`document.querySelector('[data-action="video-history-next"]').click()`);
      await wait('document.querySelectorAll(".video-job.is-stopped").length === 1');
      assert.equal(await page.js(progress), true);
      assert.ok(await page.js('document.querySelector(".is-stopped").textContent.includes("提交结果待确认")'));
      assert.ok(await page.js('document.documentElement.scrollWidth <= innerWidth'));
      if (width === 1280) {
        await page.js(`document.querySelector('[data-action="video-history-prev"]').click()`);
        await wait('document.querySelectorAll(".video-job.is-stopped").length === 20');
      } else {
        await page.js('document.querySelector("[data-video-job-delete]").click()');
        await wait('document.querySelector("#confirm").open');
        await page.js('document.querySelector("#confirm button[type=submit]").click()');
        await wait('document.querySelector("#gallery-pager").hidden && document.querySelectorAll(".video-job.is-stopped").length === 20');
        assert.equal(await page.js(progress), true);
      }
    }
  });
});

test('视频来源由管理员维护，参考图和特殊比例送往指定来源，成片私有且可投稿', async t => {
  let submission;
  const env = await setup(t, async (url, options) => {
    if (url.endsWith('/videos')) {
      submission = JSON.parse(options.body);
      return Response.json({ id: 'task_fixture', status: 'queued', progress: 10 });
    }
    if (url.endsWith('/videos/task_fixture')) return Response.json({ status: 'completed', url: '/v1/media/result.webm' });
    assert.equal(url, 'http://generic.test/v1/media/result.webm');
    return new Response(video);
  });
  assert.equal((await env.http(sourcesPath, { actor: 'member' })).status, 403);
  assert.equal((await env.http(sourcesPath, { actor: null })).status, 401);
  const source = await env.addSource();
  const admin = await (await env.http(sourcesPath)).json();
  assert.equal(admin.sources[0].hasApiKey, true);
  assert.equal(JSON.stringify(admin).includes(key), false);
  const options = await (await env.http('/api/generation/config', { actor: 'member' })).json();
  assert.equal(options.videoAvailable, true);
  assert.equal(options.videoModels[0].id, env.modelId(source));
  assert.equal(JSON.stringify(options).includes(key), false);
  assert.equal((await env.submit(metadata({ modelId: 'generic-video' }))).status, 400);
  const input = metadata({ modelId: env.modelId(source) });
  const accepted = await env.submit(input, true);
  assert.equal(accepted.status, 202);
  const done = await env.until(accepted.job.id, 'succeeded');
  assert.equal((await env.http(jobs + '/' + done.id, { method: 'DELETE' })).status, 409);
  assert.equal((await env.submit(input, true)).job.id, accepted.job.id);
  assert.equal((await env.submit({ ...input, duration: 10 }, true)).status, 409);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
  assert.equal(submission.model, 'generic-video');
  assert.equal(submission.size, '4:3');
  assert.equal(submission.duration, 5);
  assert.match(submission.extra, /4:3/);
  assert.match(submission.images[0], /^data:image\/jpeg;base64,/);

  const { generations: [record] } = await (await env.http('/api/user/generations')).json();
  assert.equal(record.id, done.generationId);
  assert.equal(record.type, 'video');
  assert.equal(record.provider, 'OpenAI-compatible');
  assert.equal(record.sourceId, source.id);
  assert.equal(record.modelId, 'generic-video');
  assert.equal(record.media[0].mime, 'video/webm');
  assert.equal((await env.http(record.media[0].url, { actor: 'member' })).status, 404);
  const range = await env.http(record.media[0].url, { headers: { Range: 'bytes=0-15' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), video.subarray(0, 16));

  const body = new FormData();
  body.set('metadata', JSON.stringify({ ...input, id: 'work-' + randomUUID(), revision: 0, type: 'video', model: 'Kling', intent: 'submit', generationId: record.id, media: [{ existing: record.media[0].id }] }));
  const result = await env.http('/api/works', { method: 'POST', body });
  assert.equal(result.status, 200, await result.clone().text());
  const { work } = await result.json();
  assert.equal(work.type, 'video');
  assert.equal(work.modelId, 'generic-video');
  assert.equal(work.generationId, record.id);
  assert.equal((await env.http('/api/generations/' + record.id, { method: 'DELETE' })).status, 409);
  body.set('metadata', JSON.stringify({ ...input, requestId: randomUUID(), id: work.id, revision: work.revision, type: 'video',
    model: 'Seedance', intent: 'submit', media: [{ existing: work.media[0].id }] }));
  const edit = await env.http('/api/works', { method: 'POST', body });
  assert.equal(edit.status, 200);
  assert.equal((await edit.json()).work.model, 'Kling');
});

test('通用视频来源使用同一异步协议，支持 1–60 秒自定义时长并按来源记录', async t => {
  let submission;
  const env = await setup(t, async (url, options) => {
    if (url.endsWith('/videos')) {
      submission = JSON.parse(options.body);
      return Response.json({ id: 'generic_task', status: 'queued' });
    }
    if (url.endsWith('/videos/generic_task')) return Response.json({ status: 'completed', url: '/v1/media/generic.webm' });
    assert.equal(url, 'http://generic.test/v1/media/generic.webm');
    return new Response(video);
  });
  const source = await env.addSource({ name: '通用视频', type: 'openai', baseUrl: 'http://generic.test/v1',
    models: [{ id: 'generic-video', name: '通用模型', category: 'Kling', minDuration: 3, maxDuration: 60, ratios: ['16:9', '4:3'] }] });
  const model = env.modelId(source);
  // 创作台时长选项完全来自模型的最短/最长配置，公开配置必须覆盖整个区间。
  const options = await (await env.http('/api/generation/config', { actor: 'member' })).json();
  const videoModel = options.videoModels.find(item => item.id === model);
  assert.equal(videoModel.minDuration, 3);
  assert.equal(videoModel.maxDuration, 60);
  assert.deepEqual(videoModel.durations, Array.from({ length: 58 }, (_, index) => index + 3));
  // 最短/最长之间的每一秒都可请求。
  assert.equal((await env.submit(metadata({ modelId: model, duration: 11 }))).status, 202);
  assert.equal((await env.submit(metadata({ modelId: model, ratio: '9:16' }))).status, 400);
  assert.equal((await env.submit(metadata({ modelId: model, duration: 61 }))).status, 400);
  const accepted = await env.submit(metadata({ modelId: model, duration: 60, ratio: '4:3' }));
  assert.equal(accepted.status, 202);
  const done = await env.until(accepted.job.id, 'succeeded');
  assert.equal(submission.model, 'generic-video');
  assert.equal(submission.duration, 60);
  const { generations: [record] } = await (await env.http('/api/user/generations')).json();
  assert.equal(record.provider, 'OpenAI-compatible');
  assert.equal(record.model, 'Kling');
  assert.equal(record.modelName, '通用模型');
  assert.equal(record.sourceId, source.id);
  assert.equal(record.sourceName, '通用视频');
  assert.equal(done.generationId, record.id);
});

test('重启后按任务连接快照续传，来源停用不影响已接收任务', async t => {
  let ready = false;
  const env = await setup(t, async url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'task_resume' });
    if (url.endsWith('/videos/task_resume')) return Response.json(ready ? { status: 'completed', result: { url: '/v1/media/result.webm' } } : { status: 'processing', progress: 15 });
    return new Response(video);
  });
  const source = await env.addSource();
  const { job } = await env.submit(metadata({ modelId: env.modelId(source), ratio: '9:16', duration: 8 }), false, 'member');
  assert.equal(job.ratio, '9:16');
  assert.equal(job.duration, 8);
  const processing = await env.until(job.id, 'processing', 'member');
  assert.equal(processing.progress, 15);
  assert.equal((await env.http(jobs + '/' + job.id, { actor: 'other-admin' })).status, 404);
  await env.http(sourcesPath + '/' + source.id, { method: 'PUT', body: { enabled: false, baseUrl: 'http://127.0.0.1:19999/v1' } });
  await env.restart();
  const { jobs: restoredJobs } = await (await env.http(jobs, { actor: 'member' })).json();
  const restored = restoredJobs.find(item => item.id === job.id);
  assert.equal(restored.id, job.id);
  assert.equal(restored.ratio, '9:16');
  assert.equal(restored.duration, 8);
  assert.equal(restored.model, 'Kling');
  assert.equal(restored.progress, 15);
  // 任务使用提交时的连接快照，不会转到停用或改址后的来源。
  assert.equal(env.calls.filter(url => url.startsWith('http://127.0.0.1:19999')).length, 0);
  ready = true;
  await env.until(job.id, 'succeeded', 'member');
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
  assert.deepEqual((await (await env.http(jobs, { actor: 'member' })).json()).jobs, []);
  assert.equal((await env.submit(metadata({ modelId: env.modelId(source) }), false, 'member')).status, 400);
});

test('停机超过查询期限时仍保存已完成的任务，并重试临时下载失败', async t => {
  let ready = false, downloads = 0;
  const env = await setup(t, async url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'task_long_restart' });
    if (url.endsWith('/videos/task_long_restart')) return Response.json(ready ? { status: 'completed', url: '/v1/media/result.webm' } : { status: 'processing' });
    if (++downloads === 1) return new Response('temporary', { status: 503 });
    return new Response(video);
  }, { waitMs: 400 });
  const source = await env.addSource();
  const { job } = await env.submit(metadata({ modelId: env.modelId(source) }));
  await env.until(job.id, 'processing');
  const restarting = env.restart(450);
  await delay(50);
  ready = true;
  await restarting;
  await env.until(job.id, 'succeeded');
  assert.equal(downloads, 2);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
});

test('派发中途重启保留待确认状态并拒绝重复派发', async t => {
  const env = await setup(t, async (url, options) => {
    assert.ok(url.endsWith('/videos'));
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  });
  // 通用来源不保证幂等重放，中断提交只能保持待确认。
  const source = await env.addSource({ name: '通用视频', type: 'openai', baseUrl: 'http://generic.test/v1',
    models: [{ id: 'generic-video', name: '通用模型', category: 'Kling' }] });
  const input = metadata({ modelId: env.modelId(source) });
  const { job } = await env.submit(input, true);
  await env.until(job.id, 'submitting');
  const path = jobs + '/' + job.id;
  assert.equal((await env.http(path, { method: 'DELETE' })).status, 409);
  await env.restart();
  const unknown = await env.until(job.id, 'submission_unknown');
  assert.match(unknown.error, /先在来源服务检查/);
  const replay = await env.submit(input, true);
  assert.equal(replay.job.id, job.id);
  for (const [actor, status] of [[null, 401], ['member', 404], ['other-admin', 404]]) {
    assert.equal((await env.http(path, { method: 'DELETE', actor })).status, status);
  }
  assert.equal((await env.http(path, { method: 'DELETE', headers: { origin: 'https://other.test' } })).status, 403);
  const removed = await env.http(path, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { deleted: job.id });
  assert.equal((await env.http(path)).status, 404);
  assert.deepEqual((await (await env.http(jobs)).json()).jobs, []);
  await env.restart();
  assert.equal((await env.http(path, { method: 'DELETE' })).status, 404);
  assert.deepEqual((await (await env.http(jobs)).json()).jobs, []);
  assert.equal((await env.submit(input, true)).status, 409);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
});

test('旧 Muse 视频先核对成片，未派发才释放额度，已派发或结果未知保留待对账', async t => {
  const env = await setup(t, async () => Response.json({}));
  const author = env.users.member;
  const access = createApiAccess(env.storageRoot, { isActiveUser: async () => author });
  const directory = join(env.storageRoot, 'video-jobs');
  await mkdir(directory, { recursive: true });
  const staged = join(env.storageRoot, 'migrated.webm');
  await writeFile(staged, video);
  const fixtures = [
    { status: 'saving', upstreamId: 'finished', expected: 'succeeded' },
    { status: 'accepted', expected: 'failed' },
    { status: 'processing', upstreamId: 'still-running', expected: 'submission_unknown' },
    { status: 'submitting', expected: 'submission_unknown' }
  ];
  for (const fixture of fixtures) {
    const { expected, ...fields } = fixture;
    const id = 'video-' + randomUUID();
    const job = {
      id, generationId: 'generation-' + randomUUID(), requestId: randomUUID(),
      quotaEnforced: true, quotaSettled: true, quotaJobId: id,
      authorId: author.id, author: author.nickname,
      model: 'Muse Video', modelId: 'muse-video',
      sourceType: 'muse', sourceSnapshot: { baseUrl: 'http://127.0.0.1:18610/v1', apiKey: key, type: 'muse' },
      title: '遗留视频', prompt: 'sea', category: '自然风光', ratio: '16:9', duration: 5,
      references: [], progress: 20, created: Date.now(), ...fields
    };
    fixture.job = job;
    await access.reserve(author.id, 'video', 1, id);
    if (expected === 'succeeded') {
      await env.app.generations.recordVideo(job, { path: staged, size: video.length, hash: createHash('sha256').update(video).digest('hex') });
    }
    await writeFile(join(directory, id + '.json'), JSON.stringify(job));
  }

  for (let restart = 0; restart < 2; restart++) {
    await env.restart();
    for (const { expected, job } of fixtures) {
      const response = await env.http(jobs + '/' + job.id, { actor: 'member' });
      assert.equal(response.status, 200);
      const migrated = (await response.json()).job;
      assert.equal(migrated.status, expected);
      if (expected === 'succeeded') assert.equal(migrated.generationId, job.generationId);
      if (expected === 'submission_unknown') assert.match(migrated.error, /核对/);
      const saved = JSON.parse(await readFile(join(directory, job.id + '.json'), 'utf8'));
      assert.equal(saved.upstreamId, job.upstreamId);
    }
    const quota = (await (await env.http('/api/access', { actor: 'member' })).json()).video;
    assert.equal(quota.reserved, 2);
    assert.equal(quota.used, 1);
  }
  assert.equal(env.calls.some(url => url.includes('18610')), false);
});

test('待确认视频保留额度但释放执行槽，活跃任务拒绝人工释放', async t => {
  let fail = true;
  const env = await setup(t, async (url, options) => {
    if (fail) return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
    assert.ok(url.startsWith('http://generic.test/v1/'));
    if (url.endsWith('/videos')) return Response.json({ id: 'task_after_unknown' });
    if (url.endsWith('/videos/task_after_unknown')) return Response.json({ status: 'completed', url: '/v1/media/result.webm' });
    return new Response(video);
  });
  const source = await env.addSource({ name: '通用视频', type: 'openai', baseUrl: 'http://generic.test/v1',
    models: [{ id: 'generic-video', name: '通用模型', category: 'Kling' }] });
  const model = env.modelId(source);
  const first = await env.submit(metadata({ modelId: model }), false, 'member');
  await env.until(first.job.id, 'submitting', 'member');
  await env.restart();
  await env.until(first.job.id, 'submission_unknown', 'member');
  const access = await (await env.http('/api/access', { actor: 'member' })).json();
  assert.equal(access.video.reserved, 1);
  assert.equal((await env.http('/api/admin/access/release', { method: 'POST', body: { userId: access.userId, jobId: first.job.id } })).status, 200);
  fail = false;
  const second = await env.submit(metadata({ modelId: model, title: '后续任务' }), false, 'other-admin');
  assert.equal(second.status, 202);
  await env.until(second.job.id, 'succeeded', 'other-admin');
});

test('作者可删除已明确失败的视频任务', async t => {
  const env = await setup(t, async () => Response.json({ error: '离线测试拒绝' }, { status: 400 }));
  const source = await env.addSource();
  const { job } = await env.submit(metadata({ modelId: env.modelId(source) }), false, 'member');
  await env.until(job.id, 'failed', 'member');
  assert.equal((await env.http(jobs + '/' + job.id, { method: 'DELETE', actor: 'member' })).status, 200);
  assert.deepEqual((await (await env.http(jobs, { actor: 'member' })).json()).jobs, []);
});

test('五种画幅均发送给来源，上游中断与无效成片显示失败且不泄露密钥', async t => {
  const payloads = [];
  let invalidMedia = null;
  const env = await setup(t, async (url, options) => {
    if (url.endsWith('/videos')) {
      payloads.push(JSON.parse(options.body));
      return Response.json({ id: 'task_aspect_ratio' });
    }
    if (url.endsWith('/videos/task_aspect_ratio')) return Response.json(invalidMedia
      ? { status: 'completed', url: '/v1/media/invalid.mp4' } : { status: 'failed', error: '服务重启中断了任务 ' + key });
    return new Response('not a valid video', invalidMedia === 'size' ? { headers: { 'Content-Length': String(100 * 1024 ** 2 + 1) } } : {});
  });
  const source = await env.addSource();
  const model = env.modelId(source);
  for (const [ratio, duration] of [['16:9', 5], ['9:16', 6], ['1:1', 8], ['4:3', 10], ['3:4', 5]]) {
    const { job } = await env.submit(metadata({ modelId: model, ratio, duration }));
    const failed = await env.until(job.id, 'failed');
    assert.match(failed.error, /服务重启中断了任务/);
    assert.equal(failed.error.includes(key), false);
    const payload = payloads.at(-1);
    assert.equal(payload.size, ratio);
    assert.equal(payload.duration, duration);
    if (['1:1', '4:3', '3:4'].includes(ratio)) assert.ok(payload.extra.includes(ratio));
    else assert.equal(payload.extra, undefined);
  }
  for (const [mode, message] of [['format', /有效的 MP4 或 WebM/], ['size', /超过 100 MiB/]]) {
    invalidMedia = mode;
    const { job } = await env.submit(metadata({ modelId: model }));
    assert.match((await env.until(job.id, 'failed')).error, message);
  }
  assert.deepEqual((await (await env.http('/api/user/generations')).json()).generations, []);
});

test('删除来源需要无活动任务、停用全部模型并二次确认', async t => {
  const env = await setup(t, async url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'task_delete' });
    if (url.endsWith('/videos/task_delete')) return Response.json({ status: 'processing' });
    return new Response(video);
  });
  const source = await env.addSource();
  const { job } = await env.submit(metadata({ modelId: env.modelId(source) }));
  for (let index = 0; index < 200; index++) {
    const current = (await (await env.http(jobs + '/' + job.id)).json()).job;
    if (current.status === 'processing') break;
    await delay(15);
  }
  assert.equal((await env.http(sourcesPath + '/' + source.id, { method: 'DELETE', body: {} })).status, 400);
  assert.equal((await env.http(sourcesPath + '/' + source.id, { method: 'DELETE', body: { confirm: true } })).status, 409);
  const removed = await env.http(sourcesPath + '/' + source.id, { method: 'PUT', body: { models: [{ id: 'generic-video', name: '通用视频', category: 'Kling', enabled: false }] } });
  assert.equal(removed.status, 200);
  assert.equal((await env.http(sourcesPath + '/' + source.id, { method: 'DELETE', body: { confirm: true } })).status, 409);
  assert.equal((await (await env.http(sourcesPath)).json()).sources.some(item => item.id === source.id), true);
  const finalJob = (await (await env.http(jobs + '/' + job.id)).json()).job;
  assert.equal(['accepted', 'submitting', 'queued', 'processing'].includes(finalJob.status), true);
});

test('作者删除待确认视频任务保留额度预占待管理员释放；测试连接长模型ID截断且换模型重放报409', async t => {
  const longId = 'generic-video-model-id-longer-than-thirty-chars';
  const env = await setup(t, async url => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: longId }] });
    if (url.endsWith('/videos')) return Response.json({ error: 'upstream 500' }, { status: 500 });
    return new Response(video);
  });
  // 测试连接对超过 30 字符的 OpenAI 视频模型 ID 自动截断分类，不再返回 400。
  const tested = await env.http('/api/admin/generation-source-test', {
    method: 'POST',
    body: { kind: 'video', type: 'openai', baseUrl: 'http://generic.test/v1', apiKey: key }
  });
  assert.equal(tested.status, 200);

  const source = await env.addSource({
    name: '通用视频',
    type: 'openai',
    baseUrl: 'http://generic.test/v1',
    models: [
      { id: 'generic-video', name: '模型一', category: 'Kling' },
      { id: 'generic-video-2', name: '模型二', category: 'Kling' }
    ]
  });
  const sharedReqId = randomUUID();
  const first = await env.submit(metadata({ requestId: sharedReqId, modelId: modelKey(source.id, 'generic-video') }), false, 'member');
  assert.equal(first.status, 202);
  // 同 requestId 更换模型应返回 409。
  const switched = await env.submit(metadata({ requestId: sharedReqId, modelId: modelKey(source.id, 'generic-video-2') }), false, 'member');
  assert.equal(switched.status, 409);

  await env.until(first.job.id, 'submission_unknown', 'member');
  assert.equal((await env.http(jobs + '/' + first.job.id, { method: 'DELETE', actor: 'member' })).status, 200);
  const accessBefore = await (await env.http('/api/access', { actor: 'member' })).json();
  assert.equal(accessBefore.video.reserved, 1);
  assert.equal((await env.http('/api/admin/access/release', {
    method: 'POST',
    body: { userId: accessBefore.userId, jobId: first.job.id }
  })).status, 200);
  const accessAfter = await (await env.http('/api/access', { actor: 'member' })).json();
  assert.equal(accessAfter.video.reserved, 0);
});

test('视频账本故障不占住调度槽，后台恢复后只结算一次', async t => {
  const env = await setup(t, async url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'task_retry' });
    if (url.endsWith('/task_retry')) return Response.json({ status: 'completed', url: '/v1/media/out.webm' });
    return new Response(video);
  });
  const source = await env.addSource({ models: [{ id: 'generic-video', maxReferences: 20 }] });
  const settle = env.app.access.settle;
  let blocked = true;
  env.app.access.settle = async (...args) => {
    if (blocked) throw new Error('模拟结算失败');
    return settle(...args);
  };
  const body = new FormData();
  body.set('metadata', JSON.stringify(metadata({ modelId: env.modelId(source) })));
  for (let i = 0; i < 13; i++) body.append('files', new File([picture], 'ref.jpg', { type: 'image/jpeg' }));
  const response = await env.http(jobs, { method: 'POST', body, actor: 'member' });
  assert.equal(response.status, 202);
  const { job } = await response.json();
  await env.until(job.id, 'succeeded', 'member');
  const userId = env.users.member.id;
  env.app.scheduler.acquire('image', userId, randomUUID())();
  assert.equal((await env.app.access.lookupJob(userId, job.id)).status, 'pending');
  blocked = false;
  for (let n = 0; n < 100 && (await env.app.access.pending(userId)).length; n++) await delay(15);
  assert.equal((await env.app.access.status(userId)).video.used, 1);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
});

test('视频参考图无法清理时照常结算，恢复后自动完成清理且不重派', async t => {
  let reference;
  const env = await setup(t, async url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'task_cleanup' });
    if (url.endsWith('/task_cleanup')) {
      const [reservation] = await env.app.access.pending(env.users.member.id);
      reference = join(env.storageRoot, 'video-jobs', reservation.jobId + '-ref-0');
      // 参考图在上游接收后已移除。用空目录模拟该位置无法执行 unlink。
      await mkdir(reference);
      return Response.json({ status: 'completed', url: '/v1/media/out.webm' });
    }
    return new Response(video);
  });
  const source = await env.addSource();
  const { job } = await env.submit(metadata({ modelId: env.modelId(source) }), true, 'member');
  await env.until(job.id, 'succeeded', 'member');
  const userId = env.users.member.id;
  env.app.scheduler.acquire('image', userId, randomUUID())();
  const saved = async () => JSON.parse(await readFile(join(env.storageRoot, 'video-jobs', job.id + '.json'), 'utf8'));
  assert.equal((await saved()).cleanupPending, true);
  assert.equal((await env.app.access.status(userId)).video.used, 1);
  await rmdir(reference);
  for (let n = 0; n < 100 && (await saved()).cleanupPending; n++) await delay(15);
  assert.equal((await saved()).cleanupPending, false);
  assert.equal((await env.app.access.status(userId)).video.used, 1);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
});

test('视频终态任务快照不保留明文密钥', async t => {
  const env = await setup(t, async url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'task_redact' });
    if (url.endsWith('/task_redact')) return Response.json({ status: 'completed', url: '/v1/media/out.webm' });
    return new Response(video);
  });
  const source = await env.addSource();
  const { job } = await env.submit(metadata({ modelId: env.modelId(source) }), false, 'member');
  await env.until(job.id, 'succeeded', 'member');
  const saved = await readFile(join(env.storageRoot, 'video-jobs', job.id + '.json'), 'utf8');
  assert.equal(saved.includes(key), false);
});
