import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../server.mjs';
import { HttpError } from '../storage.mjs';
import { legacySources, modelKey } from '../generation-sources.mjs';

const parent = resolve('test-results');
await mkdir(parent, { recursive: true });
const picture = await readFile(new URL('../assets/aurora.jpg', import.meta.url));
const modelId = 'test-image-model-with-an-id-longer-than-forty-characters-2026';
const key = 'offline-key-sentinel';
const museKey = 'offline-muse-key-sentinel';
const payload = overrides => ({ requestId: randomUUID(), title: '测试生成', prompt: 'A quiet sea.', negative: '文字', modelId, category: '自然风光', width: 1024, height: 1536, count: 1, ...overrides });

async function setup(t, { timeoutMs = 1000 } = {}) {
  const dir = await mkdtemp(join(parent, 'generation-test-'));
  const calls = [];
  let mode = 'base64', delay = null, policyBody = '', policyType = 'application/json', museComplete = true;
  let failMusePoll = false, failMuseDownload = false;
  let distinctIds = false, museSubmissions = 0, pollDelay = 0, maxInflight = 0, holdMuseSubmission = false;
  let epoch = 0, restartCallCount = 0;
  // 按发起时的实例编号分桶统计：旧实例在途的轮询不会混进新实例的并发窗口。
  const inflightByEpoch = new Map(), polledByEpoch = new Map();
  const bucket = (map, key, initial) => { if (!map.has(key)) map.set(key, initial); return map.get(key); };
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    const target = String(url);
    if (target === 'http://127.0.0.1:18610/v1/models') return Response.json({ data: [{ id: 'muse-image' }] });
    if (target.endsWith('/images/tasks')) {
      if (holdMuseSubmission) return new Promise((_, reject) => {
        const fail = () => reject(new DOMException('timeout', 'TimeoutError'));
        if (options.signal.aborted) fail(); else options.signal.addEventListener('abort', fail, { once: true });
      });
      return Response.json({ id: distinctIds ? 'muse-' + (++museSubmissions) : 'muse-fixture', status: 'queued' }, { status: 202 });
    }
    const task = /\/images\/tasks\/([^/?]+)$/.exec(target);
    if (task) {
      const started = epoch;
      // 真实 fetch 会在实例关闭时中止请求；桩必须同样响应，否则旧实例的轮询会算进新实例的窗口。
      if (options.signal?.aborted) throw options.signal.reason || new DOMException('aborted', 'AbortError');
      bucket(polledByEpoch, started, new Set()).add(task[1]);
      if (pollDelay) {
        const count = bucket(inflightByEpoch, started, 0) + 1;
        inflightByEpoch.set(started, count);
        if (started === epoch) maxInflight = Math.max(maxInflight, count);
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, pollDelay);
            options.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(options.signal.reason || new DOMException('aborted', 'AbortError'));
            }, { once: true });
          });
        } finally {
          inflightByEpoch.set(started, Math.max(0, bucket(inflightByEpoch, started, 0) - 1));
        }
      }
      if (failMusePoll) { failMusePoll = false; throw new Error('engine temporarily offline'); }
      return Response.json(museComplete ? { status: 'completed', data: [{ url: '/v1/media/' + task[1] + '.jpg' }] } : { status: 'processing' });
    }
    if (/\/v1\/media\/[^/?]+\.(jpg|jpeg|png|webp|gif)$/i.test(target)) {
      if (failMuseDownload) { failMuseDownload = false; return Response.json({ error: 'temporary download failure' }, { status: 503 }); }
      return new Response(picture);
    }
    if (target.endsWith('/models')) {
      if (mode === 'auth') return Response.json({ error: { message: 'Bearer ' + key } }, { status: 401 });
      return Response.json({ data: [{ id: modelId }, { id: 'text-model' }] });
    }
    if (target.includes('/output')) {
      assert.equal(options.headers, undefined);
      return new Response(picture);
    }
    if (delay) {
      // 真实 fetch 在实例关闭时中止请求；桩必须同样响应，否则旧实例会在测试结束后继续落盘。
      await Promise.race([
        delay,
        new Promise((_, reject) => {
          if (options.signal?.aborted) reject(options.signal.reason || new DOMException('aborted', 'AbortError'));
          else options.signal?.addEventListener('abort', () => reject(options.signal.reason || new DOMException('aborted', 'AbortError')), { once: true });
        })
      ]);
    }
    if (mode === 'timeout') return new Promise((_, reject) => {
      const fail = () => reject(new DOMException('timeout', 'TimeoutError'));
      if (options.signal.aborted) fail(); else options.signal.addEventListener('abort', fail, { once: true });
    });
    if (mode === 'network') throw new Error('network failure ' + key);
    if (mode === 'auth') return Response.json({ error: { message: key } }, { status: 401 });
    if (mode === 'rate') return Response.json({ error: { message: 'rate limit' } }, { status: 429 });
    if (mode === 'size') return Response.json({ error: { message: 'unsupported size ' + key } }, { status: 400 });
    if (mode === 'policy') return new Response(policyBody, { status: 400, headers: { 'Content-Type': policyType } });
    if (mode === 'json') return new Response('not-json');
    if (mode === 'empty') return Response.json({ data: [] });
    if (mode === 'invalid') return Response.json({ data: [{ b64_json: Buffer.from('not an image').toString('base64') }] });
    if (mode === 'url') return Response.json({ data: [{ url: 'http://image-service.test/output.jpg' }] });
    return Response.json({ data: [{ b64_json: picture.toString('base64') }] }, { headers: { 'x-request-id': 'provider-fixture-id' } });
  };
  const options = { storageRoot: dir, generationFetch: fetchImpl, generationTimeoutMs: timeoutMs, museImagePollMs: 10, sendAuthCode: async () => ({ delivery: 'email' }) };
  let app = await createApp(options);
  const listen = async () => { app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening'); };
  await listen();
  const stop = async () => { app.server.emit('close'); app.server.closeAllConnections(); await new Promise(done => app.server.close(done)); };
  t.after(async () => {
    await stop();
    // 关闭后后台写入仍可能落盘，等它们结束后再删除临时目录，避免 ENOENT 造成假失败。
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(dir.startsWith(parent + sep + 'generation-test-'));
    await rm(dir, { recursive: true, force: true });
  });
  const users = {}, cookies = {};
  for (const name of ['admin', 'member', 'other']) {
    users[name] = await app.auth.upsertByEmail(name + '@generation.test', { nickname: name });
    cookies[name] = 'luma_session=' + (await app.auth.createSession(users[name].id)).token;
  }
  const url = () => `http://127.0.0.1:${app.server.address().port}`;
  async function api(path, { actor = 'admin', method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(url() + path, { method, headers: { ...(actor ? { cookie: cookies[actor] } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  }
  async function generate(input, files = [], actor = 'member') {
    const form = new FormData(); form.set('metadata', JSON.stringify(input));
    for (const file of files) form.append('files', file);
    const response = await fetch(url() + '/api/generations', { method: 'POST', headers: actor ? { cookie: cookies[actor] } : {}, body: form });
    return { status: response.status, body: await response.json() };
  }
  async function addSource(overrides = {}) {
    const result = await api('/api/admin/generation-sources', { method: 'POST', body: { name: '通用生图', kind: 'image', type: 'openai',
      baseUrl: 'http://image-service.test/v1', apiKey: 'Bearer ' + key, enabled: true, models: [{ id: modelId, name: '测试图片模型', category: 'GPT Image' }], ...overrides } });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.source;
  }
  async function addMuseSource(overrides = {}) {
    const result = await api('/api/admin/generation-sources', { method: 'POST', body: { name: 'Muse 生图', kind: 'image', type: 'muse',
      baseUrl: 'http://127.0.0.1:18610/v1', apiKey: museKey, enabled: true, models: [{ id: 'muse-image', name: 'Muse Image', category: 'Muse Image' }], ...overrides } });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.source;
  }
  async function waitFor(requestId, actor = 'member') {
    for (let index = 0; index < 400; index++) {
      const result = await api('/api/generation-tasks/' + requestId, { actor });
      if (result.status === 200 || result.body.job?.status === 'failed' || result.body.job?.status === 'submission_unknown') return result;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('任务未结束：' + requestId);
  }
  return { dir, calls, users, cookies, api, generate, addSource, addMuseSource, waitFor, url, get app() { return app; }, mode(value) { mode = value; },
    policy(body, type) { policyBody = body; policyType = type; }, delay(value) { delay = value; }, museComplete(value) { museComplete = value; },
    failNextMuseReads() { failMusePoll = failMuseDownload = true; }, museDistinctIds() { distinctIds = true; }, musePollDelay(value) { pollDelay = value; },
    musePolled() { return new Set(polledByEpoch.get(epoch) || []); }, museMaxInflight() { return maxInflight; }, holdMuseSubmission(value) { holdMuseSubmission = value; },
    resetMuseTraffic() { epoch++; calls.length = 0; polledByEpoch.clear(); inflightByEpoch.clear(); maxInflight = 0; },
    // 保留调用记录并记下重启基线：其他用例要判断重启前后是否重新派发。
    async restart(onStopped) { await stop(); epoch++; maxInflight = 0; restartCallCount = calls.length; onStopped?.(); app = await createApp(options); await listen(); },
    callsSinceRestart() { return calls.slice(restartCallCount); } };
}

test('来源目录只允许管理员维护，公开目录不暴露地址和密钥，旧裸模型 ID 返回 400', async t => {
  const env = await setup(t);
  assert.equal((await env.api('/api/admin/generation-sources', { actor: null })).status, 401);
  assert.equal((await env.api('/api/admin/generation-sources', { actor: 'member' })).status, 403);
  assert.equal((await env.api('/api/admin/generation-sources', { actor: 'member', method: 'POST', body: {} })).status, 403);
  const source = await env.addSource();
  const admin = await env.api('/api/admin/generation-sources');
  assert.equal(admin.body.sources[0].hasApiKey, true);
  assert.equal(JSON.stringify(admin.body).includes(key), false);
  const publicCatalogue = await env.api('/api/generation/config', { actor: 'member' });
  assert.equal(publicCatalogue.body.models[0].id, modelKey(source.id, modelId));
  assert.equal(publicCatalogue.body.models[0].sourceName, '通用生图');
  assert.equal(JSON.stringify(publicCatalogue.body).includes(key), false);
  assert.equal(publicCatalogue.body.baseUrl, undefined);
  assert.equal((await env.generate(payload())).status, 400);
  assert.equal((await env.generate(payload({ modelId: '' }))).status, 400);
  assert.equal((await env.api('/api/admin/generation-sources', { method: 'POST', body: { name: '坏地址', kind: 'image', type: 'openai', baseUrl: 'file:///secret', apiKey: 'k', enabled: true, models: [] }, headers: { origin: 'http://foreign.test' } })).status, 403);
  assert.equal((await env.api('/api/admin/generation-source-test', { method: 'POST', body: { kind: 'image', baseUrl: 'http://image-service.test/v1', apiKey: key } })).status, 200);
});

test('两个来源启用相同真实模型 ID 时，请求准确到达指定 Base URL 并使用对应 Key、别称和分类', async t => {
  const env = await setup(t);
  const first = await env.addSource({ name: '厂家 A' });
  const second = await env.addSource({ name: '厂家 B', baseUrl: 'http://second-service.test/v1', apiKey: 'Bearer second-key',
    models: [{ id: modelId, name: 'B 别称', category: 'FLUX' }] });
  const result = await env.generate(payload({ modelId: modelKey(second.id, modelId) }));
  assert.equal(result.status, 202);
  const done = await env.waitFor(result.body.job.requestId);
  assert.equal(done.status, 200);
  const record = done.body.generation;
  assert.equal(record.modelId, modelId);
  assert.equal(record.model, 'FLUX');
  assert.equal(record.modelName, 'B 别称');
  assert.equal(record.sourceId, second.id);
  assert.equal(record.sourceName, '厂家 B');
  const call = env.calls.find(item => item.url === 'http://second-service.test/v1/images/generations');
  assert.equal(call.options.headers.Authorization, 'Bearer second-key');
  assert.equal(JSON.parse(call.options.body).model, modelId);
  assert.equal(env.calls.some(item => item.url.startsWith('http://image-service.test/v1/images')), false);
  assert.equal(first.id !== second.id, true);
});

test('服务端按模型能力重新校验数量、比例、自定义尺寸和参考图上限', async t => {
  const env = await setup(t);
  const source = await env.addSource({ models: [{ id: modelId, name: '受限模型', category: 'GPT Image', minCount: 2, maxCount: 3,
    ratios: ['1:1', '16:9'], customSize: false, references: true, maxReferences: 1 }] });
  const model = modelKey(source.id, modelId);
  assert.equal((await env.generate(payload({ modelId: model, count: 1 }))).status, 400);
  assert.equal((await env.generate(payload({ modelId: model, count: 4 }))).status, 400);
  assert.equal((await env.generate(payload({ modelId: model, count: 2, width: 1024, height: 768 }))).status, 400);
  assert.equal((await env.generate(payload({ modelId: model, count: 2, width: 1232, height: 1600 }))).status, 400);
  const reference = new File([picture], 'reference.jpg', { type: 'image/jpeg' });
  assert.equal((await env.generate(payload({ modelId: model, count: 2, width: 1024, height: 1024 }), [reference, reference])).status, 400);
  assert.equal(env.calls.filter(item => item.url.includes('/images/')).length, 0);
  const noReference = await env.addSource({ name: '无参考图', models: [{ id: modelId, name: '无参考图', category: 'GPT Image', references: false }] });
  assert.equal((await env.generate(payload({ modelId: modelKey(noReference.id, modelId) }), [reference])).status, 400);
});

test('Muse 生图异步接收参考图，重启后按任务快照续传并保存私有成图', async t => {
  const env = await setup(t);
  env.museComplete(false);
  const source = await env.addMuseSource();
  const input = payload({ modelId: modelKey(source.id, 'muse-image'), modelCategory: 'GPT Image', width: 1536, height: 864 });
  const reference = new File([picture], 'reference.jpg', { type: 'image/jpeg' });
  const result = await env.generate(input, [reference]);
  assert.equal(result.status, 202);
  const path = '/api/generation-tasks/' + input.requestId;
  assert.equal((await env.api(path, { actor: null })).status, 401);
  assert.equal((await env.api(path, { actor: 'other' })).status, 404);
  const replay = await env.generate(input, [reference]);
  assert.equal(replay.status, 202, JSON.stringify(replay.body));
  assert.equal((await env.generate({ ...input, prompt: 'changed' }, [reference])).status, 409);
  await env.api('/api/admin/generation-sources/' + source.id, { method: 'PUT', body: { enabled: false } });
  const now = Date.now;
  await env.restart(() => {
    t.mock.method(Date, 'now', () => now() + 16 * 60_000);
    env.failNextMuseReads();
  });
  const deadline = now() + 3000;
  let pending;
  do {
    pending = await env.api(path, { actor: 'member' });
    if (pending.status !== 202 || pending.body.job.status === 'processing') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (now() < deadline);
  assert.equal(pending.body.job?.status, 'processing', pending.body.job?.error);
  env.museComplete(true);
  const completed = await env.waitFor(input.requestId);
  assert.equal(completed.status, 200);
  const record = completed.body.generation;
  assert.equal(record.provider, 'Muse');
  assert.equal(record.model, 'Muse Image');
  assert.equal(record.sourceId, source.id);
  assert.equal(record.providerResultId, 'muse-fixture');
  assert.equal(record.authorId, env.users.member.id);
  const submissions = env.calls.filter(call => call.url.endsWith('/images/tasks'));
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].options.headers.Authorization, 'Bearer ' + museKey);
  assert.match(submissions[0].options.headers['Idempotency-Key'], /^generation-[0-9a-f-]{36}$/);
  const args = JSON.parse(submissions[0].options.body);
  assert.equal(args.aspect_ratio, '16:9');
  assert.equal(args.images[0], `data:image/jpeg;base64,${picture.toString('base64')}`);
  assert.equal((await fetch(env.url() + record.media[0].url, { headers: { cookie: env.cookies.admin } })).status, 404);
  assert.equal((await fetch(env.url() + record.media[0].url, { headers: { cookie: env.cookies.member, range: 'bytes=0-19' } })).status, 206);
});

test('普通生图统一为持久化异步任务，落盘后重启可续查且不重复扣费', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const input = payload({ modelId: modelKey(source.id, modelId), width: 1232, height: 1600 });
  const created = await env.generate(input);
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const done = await env.waitFor(input.requestId);
  assert.equal(done.status, 200);
  const record = done.body.generation;
  assert.equal(record.modelId, modelId);
  assert.equal(record.model, 'GPT Image');
  assert.equal(record.modelName, '测试图片模型');
  assert.equal(record.ratio, '77:100');
  assert.equal(record.sourceId, source.id);
  assert.equal(record.providerResultId, 'provider-fixture-id');
  assert.equal(record.negative, '文字');
  const args = JSON.parse(env.calls[0].options.body);
  assert.equal(args.model, modelId);
  assert.equal(args.size, '1232x1600');
  assert.match(args.prompt, /不希望出现：\n文字/);
  assert.equal((await fetch(env.url() + record.media[0].url)).status, 404);
  assert.equal((await fetch(env.url() + record.media[0].url, { headers: { cookie: env.cookies.other } })).status, 404);
  const range = await fetch(env.url() + record.media[0].url, { headers: { cookie: env.cookies.member, range: 'bytes=0-19' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), picture.subarray(0, 20));
  await env.restart();
  const replay = await env.generate(input);
  assert.equal(replay.body.generation.id, record.id);
  assert.equal(env.calls.filter(call => call.url.includes('/images/generations')).length, 1);
  assert.equal((await env.generate({ ...input, prompt: 'different' })).status, 409);
  const quota = (await env.api('/api/access', { actor: 'member' })).body;
  assert.equal(quota.image.used, 1);
  assert.equal(quota.image.reserved, 0);
});

test('提交结果未知的任务重启后保持待确认，不盲目重派且不可直接释放', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  let release;
  env.delay(new Promise(resolve => { release = resolve; }));
  const input = payload({ modelId: modelKey(source.id, modelId) });
  assert.equal((await env.generate(input)).status, 202);
  for (let index = 0; index < 200 && !env.calls.some(call => call.url.includes('/images/generations')); index++) await new Promise(resolve => setTimeout(resolve, 5));
  const submissions = env.calls.filter(call => call.url.includes('/images/generations')).length;
  // 上游已收到请求但尚未返回时中断进程：任务必须保持提交结果待确认，不得重新派发。
  await env.restart();
  release();
  const state = await env.waitFor(input.requestId);
  // 重启后不得重新派发上游请求；任务要么保持待确认，要么由原请求结果完成。
  assert.equal(env.calls.filter(call => call.url.includes('/images/generations')).length, submissions);
  assert.ok(state.body.job?.status === 'submission_unknown' || state.body.generation?.status === 'succeeded', JSON.stringify(state.body));
  const pending = (await env.api('/api/admin/access')).body.pending.find(job => job.userId === env.users.member.id);
  if (pending) {
    const release = await env.api('/api/admin/access/release', { method: 'POST', body: pending });
    assert.equal(release.status, 409, JSON.stringify(release.body));
  }
  const replay = await env.generate(input);
  assert.ok([200, 409].includes(replay.status), JSON.stringify(replay.body));
  assert.equal(env.calls.filter(call => call.url.includes('/images/generations')).length, submissions);
});

test('上游明确失败释放额度，待确认保留额度，错误信息不泄露密钥', async t => {
  const env = await setup(t, { timeoutMs: 30 });
  const source = await env.addSource();
  const model = modelKey(source.id, modelId);
  const policy = '非常抱歉，生成的图片可能违反了我们的内容政策。';
  env.mode('policy'); env.policy(JSON.stringify({ error: { message: policy } }), 'application/json');
  const rejected = await env.generate(payload({ modelId: model }));
  assert.equal(rejected.status, 202);
  const failed = await env.waitFor(rejected.body.job.requestId);
  assert.equal(failed.body.job.status, 'failed');
  assert.ok(failed.body.job.error.includes(policy));
  assert.equal(JSON.stringify(failed.body).includes(key), false);
  for (let index = 0; index < 100; index++) {
    const quota = (await env.api('/api/access', { actor: 'member' })).body;
    if (quota.image.reserved === 0) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const quota = (await env.api('/api/access', { actor: 'member' })).body;
  assert.equal(quota.image.reserved, 0);
  assert.equal(quota.image.used, 0);
  for (const [mode, status] of [['auth', 502], ['size', 400], ['rate', 429], ['network', 502], ['timeout', 504], ['json', 502], ['empty', 502], ['invalid', 502]]) {
    env.mode(mode);
    const input = payload({ modelId: model });
    const created = await env.generate(input);
    assert.equal(created.status, 202, mode);
    const result = await env.waitFor(input.requestId);
    assert.equal(result.body.job?.status, mode === 'network' || mode === 'timeout' ? 'submission_unknown' : 'failed', mode);
    assert.equal(JSON.stringify(result.body).includes(key), false);
    assert.equal((await env.generate(input)).status, 409);
  }
  assert.equal((await env.api('/api/user/generations', { actor: 'member' })).body.generations.length, 0);
  assert.deepEqual(await readdir(join(env.dir, 'generated-media')), []);
});

test('落盘失败不能伪造成功，也不会重放相同请求再次调用上游', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  env.app.generations.record = async () => { throw new HttpError(507, '生成结果保存失败。'); };
  const input = payload({ modelId: modelKey(source.id, modelId) });
  const created = await env.generate(input);
  assert.equal(created.status, 202);
  const failed = await env.waitFor(input.requestId);
  assert.equal(failed.body.job.status, 'failed');
  assert.equal((await env.generate(input)).status, 409);
  assert.equal(env.calls.filter(call => call.url.includes('/images/generations')).length, 1);
  assert.deepEqual(await readdir(join(env.dir, 'generations')), []);
});

test('总并发调低后重启，Muse 图片续传先取调度租约，未获租约的任务等前一个完成', async t => {
  const env = await setup(t);
  env.museComplete(false);
  env.musePollDelay(20);
  env.museDistinctIds();
  const scheduler = '/api/admin/generation-scheduler';
  assert.equal((await env.api(scheduler, { method: 'PUT', body: { total: 2, perUser: 1 } })).status, 200);
  const source = await env.addMuseSource();
  const model = modelKey(source.id, 'muse-image');
  const first = payload({ modelId: model, width: 1024, height: 1024 }), second = payload({ modelId: model, width: 1024, height: 1024 });
  assert.equal((await env.generate(first, [], 'member')).status, 202);
  assert.equal((await env.generate(second, [], 'other')).status, 202);
  assert.equal((await env.api(scheduler, { method: 'PUT', body: { total: 1, perUser: 1 } })).status, 200);
  await env.restart();
  for (let index = 0; index < 100 && env.musePolled().size === 0; index++) await new Promise(resolve => setTimeout(resolve, 10));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(env.musePolled().size, 1, '总并发为 1 时只应有一个任务续传');
  assert.ok(env.museMaxInflight() <= 1, '重启续传不得突破管理员设置的并发上限：' + env.museMaxInflight());
  env.museComplete(true);
  const [a, b] = await Promise.all([env.waitFor(first.requestId, 'member'), env.waitFor(second.requestId, 'other')]);
  assert.equal(a.body.generation.authorId, env.users.member.id);
  assert.equal(b.body.generation.authorId, env.users.other.id);
  assert.ok(env.museMaxInflight() >= 1 && env.museMaxInflight() <= 1, '两个任务先后续传，全程并发不超过 1');
  assert.equal(env.musePolled().size, 2);
  assert.equal(env.callsSinceRestart().filter(call => call.url.endsWith('/images/tasks')).length, 0, '续传不得重新提交上游任务');
});

test('来源被停用后停止接收新任务，已接收任务继续完成；删除来源需无活动任务且二次确认', async t => {
  const env = await setup(t);
  env.museComplete(false);
  const source = await env.addMuseSource();
  const model = modelKey(source.id, 'muse-image');
  const input = payload({ modelId: model, width: 1024, height: 1024 });
  assert.equal((await env.generate(input)).status, 202);
  await env.api('/api/admin/generation-sources/' + source.id, { method: 'PUT', body: { enabled: false } });
  assert.equal((await env.generate(payload({ modelId: model }))).status, 400);
  assert.equal((await env.api('/api/admin/generation-sources/' + source.id, { method: 'DELETE', body: {} })).status, 400);
  assert.equal((await env.api('/api/admin/generation-sources/' + source.id, { method: 'DELETE', body: { confirm: true } })).status, 409);
  env.museComplete(true);
  assert.equal((await env.waitFor(input.requestId)).status, 200);
  await env.api('/api/admin/generation-sources/' + source.id, { method: 'PUT', body: { models: [{ id: 'muse-image', name: 'Muse Image', category: 'Muse Image', enabled: false }] } });
  assert.equal((await env.api('/api/admin/generation-sources/' + source.id, { method: 'DELETE', body: { confirm: true } })).status, 200);
  assert.equal((await env.api('/api/admin/generation-sources')).body.sources.some(item => item.id === source.id), false);
});

test('旧配置与旧任务在迁移后仍可查询和续传，迁移不覆盖用户数据', async t => {
  const dir = await mkdtemp(join(parent, 'generation-legacy-'));
  t.after(async () => { assert.ok(dir.startsWith(parent + sep + 'generation-legacy-')); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'generation-config.json'), JSON.stringify({ baseUrl: 'http://image-service.test/v1', apiKey: key, models: [{ id: modelId, name: '旧模型' }], defaultModel: modelId,
    muse: { baseUrl: 'http://127.0.0.1:18610/v1', apiKey: museKey, enabled: true } }));
  await writeFile(join(dir, 'video-generation-config.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:18610/v1', apiKey: museKey, enabled: true }));
  const app = await createApp({ storageRoot: dir, generationFetch: async url => {
    if (String(url).includes('/images/tasks/')) return Response.json({ status: 'completed', data: [{ url: '/v1/media/legacy.jpg' }] });
    if (String(url).includes('/v1/media/')) return new Response(picture);
    return Response.json({ data: [{ id: modelId }] });
  }, museImagePollMs: 10, sendAuthCode: async () => ({ delivery: 'email' }) });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => { app.server.emit('close'); app.server.closeAllConnections(); app.server.close(); });
  const sources = JSON.parse(await readFile(join(dir, 'generation-sources.json'), 'utf8'));
  assert.equal(sources.sources.some(source => source.id === legacySources.museImage), true);
  assert.equal(sources.sources.some(source => source.id === legacySources.museVideo), true);
  assert.equal(sources.sources.find(source => source.id === legacySources.image).models[0].name, '旧模型');
  assert.equal(JSON.parse(await readFile(join(dir, 'generation-config.json'), 'utf8')).apiKey, key);
  assert.equal(JSON.parse(await readFile(join(dir, 'video-generation-config.json'), 'utf8')).apiKey, museKey);

  // 写入旧版 muse-image-job.json 并验证重启后仍可按旧任务续传完成。
  const member = await app.auth.upsertByEmail('legacy@generation.test', { nickname: 'legacy' });
  const cookie = 'luma_session=' + (await app.auth.createSession(member.id)).token;
  const legacyReqId = randomUUID();
  const hex = (await import('node:crypto')).createHash('sha256').update(member.id + ':' + legacyReqId).digest('hex').slice(0, 32);
  const legacyJobId = 'generation-' + [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  await writeFile(join(dir, 'muse-image-job.json'), JSON.stringify({
    id: legacyJobId, status: 'processing', upstreamId: 'legacy-muse-task',
    author: { id: member.id, nickname: member.nickname },
    record: { id: legacyJobId, requestId: legacyReqId, requestHash: 'a'.repeat(64),
      title: '旧任务', prompt: 'legacy sea', negative: '', category: '自然风光',
      model: 'Muse Image', modelName: 'Muse Image', modelId: 'muse-image', ratio: '1:1',
      width: 1024, height: 1024, count: 1, provider: 'Muse', providerResultId: 'legacy-muse-task' }
  }));
  app.server.emit('close'); app.server.closeAllConnections(); await new Promise(done => app.server.close(done));
  const reopened = await createApp({ storageRoot: dir, generationFetch: async url => {
    if (String(url).includes('/images/tasks/legacy-muse-task')) return Response.json({ status: 'completed', data: [{ url: '/v1/media/legacy.jpg' }] });
    if (String(url).includes('/v1/media/')) return new Response(picture);
    return Response.json({ data: [{ id: modelId }] });
  }, museImagePollMs: 10, sendAuthCode: async () => ({ delivery: 'email' }) });
  reopened.server.listen(0, '127.0.0.1');
  await once(reopened.server, 'listening');
  t.after(() => { reopened.server.emit('close'); reopened.server.closeAllConnections(); reopened.server.close(); });
  const base = `http://127.0.0.1:${reopened.server.address().port}`;
  let done;
  for (let i = 0; i < 100; i++) {
    const res = await fetch(base + '/api/generation-tasks/' + legacyReqId, { headers: { cookie } });
    if (res.status === 200) { done = await res.json(); break; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(done?.generation?.id, legacyJobId);
});

test('重启恢复待确认生图任务经多轮轮询不泄漏并发槽位，并发满载排队的生图任务随后自动派发', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const muse = await env.addMuseSource();
  const openAiModel = modelKey(source.id, modelId);
  const museModelKey = modelKey(muse.id, 'muse-image');

  // 制造一条 submission_unknown 任务并重启，等待多轮 resumeTimer 后确认槽位未泄漏。
  env.mode('network');
  const unknownReq = payload({ modelId: openAiModel });
  assert.equal((await env.generate(unknownReq)).status, 202);
  const unknownDone = await env.waitFor(unknownReq.requestId);
  assert.equal(unknownDone.body.job.status, 'submission_unknown');
  await env.restart();
  await new Promise(resolve => setTimeout(resolve, 80));

  env.mode('base64');
  env.museComplete(false);
  const first = payload({ modelId: museModelKey, width: 1024, height: 1024 });
  const second = payload({ modelId: openAiModel });
  assert.equal((await env.generate(first, [], 'member')).status, 202);
  // 并发为 1 时，第二个生图任务进入排队。
  const queued = await env.generate(second, [], 'other');
  assert.equal(queued.status, 202);
  assert.equal(queued.body.job.status, 'queued');

  env.museComplete(true);
  const [firstDone, secondDone] = await Promise.all([
    env.waitFor(first.requestId, 'member'),
    env.waitFor(second.requestId, 'other')
  ]);
  assert.equal(firstDone.status, 200);
  assert.equal(secondDone.status, 200);
});

test('图片来源测试连接返回完整能力字段可直接保存，额度不足 429 恢复后原请求编号可重试', async t => {
  const env = await setup(t);
  for (const type of ['openai', 'muse']) {
    const baseUrl = type === 'muse' ? 'http://127.0.0.1:18610/v1' : 'http://image-service.test/v1';
    const tested = await env.api('/api/admin/generation-source-test', {
      method: 'POST',
      body: { kind: 'image', type, baseUrl, apiKey: type === 'muse' ? museKey : key }
    });
    assert.equal(tested.status, 200);
    assert.ok(tested.body.models.length > 0);
    assert.ok(Number.isInteger(tested.body.models[0].minCount));
    assert.ok(Array.isArray(tested.body.models[0].ratios) && tested.body.models[0].ratios.length > 0);
    assert.ok(Number.isInteger(tested.body.models[0].maxReferences) && tested.body.models[0].maxReferences >= 1);
    const saved = await env.api('/api/admin/generation-sources', {
      method: 'POST',
      body: { name: '测试直存-' + type, kind: 'image', type, baseUrl, apiKey: type === 'muse' ? museKey : key, enabled: true, models: tested.body.models }
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
  }

  const sources = (await env.api('/api/admin/generation-sources')).body.sources;
  const openAiSource = sources.find(s => s.type === 'openai');
  await env.api('/api/admin/access/' + env.users.member.id, { method: 'PUT', body: { imageDaily: 0, videoDaily: 0 } });
  const input = payload({ modelId: modelKey(openAiSource.id, modelId) });
  assert.equal((await env.generate(input, [], 'member')).status, 429);
  await env.api('/api/admin/access/' + env.users.member.id, { method: 'PUT', body: { imageDaily: 5, videoDaily: 5 } });
  const retried = await env.generate(input, [], 'member');
  assert.equal(retried.status, 202, JSON.stringify(retried.body));
  assert.equal((await env.waitFor(input.requestId, 'member')).status, 200);

  // 存在 failed 终态任务时，停用模型后仍可删除来源。
  env.mode('size');
  const failedInput = payload({ modelId: modelKey(openAiSource.id, modelId) });
  assert.equal((await env.generate(failedInput, [], 'member')).status, 202);
  assert.equal((await env.waitFor(failedInput.requestId, 'member')).body.job.status, 'failed');
  await env.api('/api/admin/generation-sources/' + openAiSource.id, {
    method: 'PUT',
    body: { models: openAiSource.models.map(m => ({ ...m, enabled: false })) }
  });
  assert.equal((await env.api('/api/admin/generation-sources/' + openAiSource.id, { method: 'DELETE', body: { confirm: true } })).status, 200);
});

test('参考图使用 edits multipart、URL 图片下载不带认证头、投稿跨编辑保留 modelId 与自定义比例，并解析多种错误体', async t => {
  const env = await setup(t);
  const source = await env.addSource({ models: [{ id: modelId, name: '多形态模型', category: 'GPT Image', customSize: true }] });
  const model = modelKey(source.id, modelId);

  // CSRF 403 与伪造图片 415 边界。
  const csrf = await fetch(env.url() + '/api/generations', { method: 'POST', headers: { cookie: env.cookies.member, origin: 'http://foreign.test' } });
  assert.equal(csrf.status, 403);
  assert.equal((await env.generate(payload({ modelId: model }), [new File(['not-image'], 'fake.jpg', { type: 'image/jpeg' })])).status, 415);

  // 多形态上游错误体解析与 HTML 剥离。
  const policy = '内容政策拒绝提示语';
  for (const [body, type] of [
    [JSON.stringify({ error: { message: policy } }), 'application/json'],
    [JSON.stringify({ message: policy }), 'application/json'],
    [JSON.stringify({ detail: policy }), 'application/json'],
    [JSON.stringify({ error: { content: [{ type: 'text', text: policy }] } }), 'application/json'],
    [policy, 'text/plain']
  ]) {
    env.mode('policy'); env.policy(body, type);
    const created = await env.generate(payload({ modelId: model }));
    assert.equal(created.status, 202);
    const failed = await env.waitFor(created.body.job.requestId);
    assert.equal(failed.body.job.status, 'failed');
    assert.ok(failed.body.job.error.includes(policy));
  }
  env.mode('policy'); env.policy('<!DOCTYPE html><html><body>blocked</body></html>', 'text/html');
  const html = await env.generate(payload({ modelId: model }));
  assert.equal((await env.waitFor(html.body.job.requestId)).body.job.error, '生图服务拒绝请求（HTTP 400）。');

  // URL 图片下载不带认证头（由 setup 中 fetchImpl 断言 options.headers === undefined）。
  env.mode('url');
  const urlGen = await env.generate(payload({ modelId: model }));
  assert.equal((await env.waitFor(urlGen.body.job.requestId)).status, 200);

  // edits multipart 与投稿跨编辑保留 modelId 与自定义比例。
  env.mode('base64');
  await env.app.auth.completeOnboarding(env.users.member.id, { accountType: 'creator', social: { x: 'https://x.com/generation_edits' } });
  await env.app.auth.reviewCreator(env.users.member.id, { decision: 'approve' });
  const ref = new File([picture], 'reference.jpg', { type: 'image/jpeg' });
  const editReq = payload({ modelId: model, width: 1232, height: 1600 });
  assert.equal((await env.generate(editReq, [ref, ref])).status, 202);
  const record = (await env.waitFor(editReq.requestId)).body.generation;
  const editCall = env.calls.find(call => call.url.endsWith('/images/edits'));
  assert.ok(editCall);
  assert.equal(editCall.options.body.getAll('image[]').length, 2);
  const workMeta = { id: 'work-' + randomUUID(), revision: 0, requestId: randomUUID(), title: record.title, prompt: record.prompt,
    model: record.model, category: record.category, ratio: record.ratio, type: 'image', generationId: record.id,
    media: record.media.map(m => ({ existing: m.id })) };
  const form = new FormData(); form.set('metadata', JSON.stringify(workMeta));
  const posted = await fetch(env.url() + '/api/works', { method: 'POST', headers: { cookie: env.cookies.member }, body: form });
  assert.equal(posted.status, 200);
  const work = (await posted.json()).work;
  assert.equal(work.modelId, modelId);
  assert.equal(work.ratio, '77:100');
  const published = await env.app.store.review(work.id, { decision: 'approve', expectedRevision: work.revision });
  const edited = await env.app.store.save({ ...workMeta, requestId: randomUUID(), revision: published.revision,
    media: work.media.map(m => ({ existing: m.id })) }, [], env.users.member);
  assert.equal(edited.modelId, modelId);
  assert.equal(edited.ratio, '77:100');
});
