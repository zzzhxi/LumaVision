import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../server.mjs';
import { createApiAccess } from '../api-access.mjs';
import { HttpError } from '../storage.mjs';
import { legacySources, modelKey } from '../generation-sources.mjs';
import { skipBrowser, withBrowser } from './browser-fixture.mjs';

const parent = resolve('test-results');
await mkdir(parent, { recursive: true });
const picture = await readFile(new URL('../assets/aurora.jpg', import.meta.url));
const modelId = 'test-image-model-with-an-id-longer-than-forty-characters-2026';
const key = 'offline-key-sentinel';
const payload = overrides => ({ requestId: randomUUID(), title: '测试生成', prompt: 'A quiet sea.', negative: '文字', modelId, category: '自然风光', width: 1024, height: 1536, count: 1, ...overrides });

async function setup(t, { timeoutMs = 1000 } = {}) {
  const dir = await mkdtemp(join(parent, 'generation-test-'));
  const calls = [];
  let mode = 'base64', delay = null, policyBody = '', policyType = 'application/json';
  let inflightDelay = 0, maxInflight = 0;
  let epoch = 0, restartCallCount = 0;
  const inflightByEpoch = new Map();
  const bucket = (map, k, initial) => { if (!map.has(k)) map.set(k, initial); return map.get(k); };
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    const target = String(url);
    if (target.endsWith('/models')) {
      if (mode === 'auth') return Response.json({ error: { message: 'Bearer ' + key } }, { status: 401 });
      return Response.json({ data: [{ id: modelId }, { id: 'text-model' }] });
    }
    if (target.includes('/output')) {
      assert.equal(options.headers, undefined);
      return new Response(picture);
    }
    const started = epoch;
    const count = bucket(inflightByEpoch, started, 0) + 1;
    inflightByEpoch.set(started, count);
    if (started === epoch) maxInflight = Math.max(maxInflight, count);
    try {
      if (inflightDelay) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, inflightDelay);
          options.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(options.signal.reason || new DOMException('aborted', 'AbortError'));
          }, { once: true });
        });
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
    } finally {
      inflightByEpoch.set(started, Math.max(0, bucket(inflightByEpoch, started, 0) - 1));
    }
    if (mode === 'timeout') return new Promise((_, reject) => {
      const fail = () => reject(new DOMException('timeout', 'TimeoutError'));
      if (options.signal.aborted) fail(); else options.signal.addEventListener('abort', fail, { once: true });
    });
    if (mode === 'network') throw new Error('network failure ' + key);
    if (mode === 'gateway504') return new Response('gateway timeout', { status: 504 });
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
  const options = { storageRoot: dir, generationFetch: fetchImpl, generationTimeoutMs: timeoutMs, imagePollMs: 10, sendAuthCode: async () => ({ delivery: 'email' }) };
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
  async function waitFor(requestId, actor = 'member') {
    for (let index = 0; index < 400; index++) {
      const result = await api('/api/generation-tasks/' + requestId, { actor });
      if (result.status === 200 || result.body.job?.status === 'failed' || result.body.job?.status === 'submission_unknown') return result;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('任务未结束：' + requestId);
  }
  return { dir, calls, users, cookies, api, generate, addSource, waitFor, url, get app() { return app; }, mode(value) { mode = value; },
    policy(body, type) { policyBody = body; policyType = type; }, delay(value) { delay = value; },
    inflightDelay(value) { inflightDelay = value; }, maxInflight() { return maxInflight; },
    // 保留调用记录并记下重启基线：其他用例要判断重启前后是否重新派发。
    async restart(onStopped) { await stop(); epoch++; maxInflight = 0; restartCallCount = calls.length; await onStopped?.(); app = await createApp(options); await listen(); },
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

test('排队中的通用生图任务在重启后按任务快照续传，且停用来源后仍可完成', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const model = modelKey(source.id, modelId);
  let release;
  env.delay(new Promise(resolve => { release = resolve; }));
  const first = payload({ modelId: model });
  const queued = payload({ modelId: model });
  assert.equal((await env.generate(first, [], 'member')).status, 202);
  const queuedRes = await env.generate(queued, [], 'other');
  assert.equal(queuedRes.status, 202);
  assert.equal(queuedRes.body.job.status, 'queued');
  assert.equal((await env.api('/api/generation-tasks/' + queued.requestId, { actor: 'member' })).status, 404);
  assert.equal((await env.api('/api/generation-tasks/' + queued.requestId, { actor: null })).status, 401);
  // 停用并改写来源后重启，已排队任务仍使用提交时的连接快照完成。
  await env.api('/api/admin/generation-sources/' + source.id, { method: 'PUT', body: { enabled: false, baseUrl: 'http://127.0.0.1:19999/v1' } });
  await env.restart(() => { env.delay(null); release(); });
  const done = await env.waitFor(queued.requestId, 'other');
  assert.equal(done.status, 200);
  assert.equal(done.body.generation.sourceId, source.id);
  assert.equal(env.callsSinceRestart().some(call => call.url.startsWith('http://127.0.0.1:19999')), false);
});

test('GPT 跨来源与版本共享额度，Agnes 独立，客户端分类不可改写归属，旧账本可恢复', async t => {
  const env = await setup(t);
  const first = await env.addSource({ models: [{ id: 'gpt-2.6', category: 'GPT Image' }] });
  const second = await env.addSource({ models: [
    { id: 'gpt-2.0', category: 'GPT Image' }, { id: 'agnes', category: 'Agnes Image' },
    { id: 'hidden', category: '停用', enabled: false }
  ] });
  const path = '/api/admin/access/' + env.users.member.id;
  const body = { expectedRevision: 0, imageDaily: 1, videoDaily: 2, categoryLimits: [{ kind: 'image', category: 'Agnes Image', limit: 2 }] };
  assert.equal((await env.api(path, { method: 'PUT', body })).status, 200);
  const gpt = payload({ modelId: modelKey(first.id, 'gpt-2.6'), modelCategory: 'Agnes Image', category: '其他' });
  const oldVersion = payload({ modelId: modelKey(second.id, 'gpt-2.0') });
  assert.equal((await env.generate(gpt)).status, 202);
  assert.equal((await env.waitFor(gpt.requestId)).status, 200);
  const denied = await env.generate(oldVersion);
  assert.equal(denied.status, 429);
  assert.match(denied.body.error, /GPT Image.*额度不足/);
  const agnes = payload({ modelId: modelKey(second.id, 'agnes') });
  assert.equal((await env.generate(agnes)).status, 202);
  assert.equal((await env.waitFor(agnes.requestId)).status, 200);
  const quota = async () => (await env.api('/api/access', { actor: 'member' })).body;
  const before = await quota();
  assert.deepEqual(before.categories.map(row => [row.category, row.used, row.remaining]), [['GPT Image', 1, 0], ['Agnes Image', 1, 1]]);
  assert.equal(before.customLimits, undefined);
  assert.equal((await env.api(path)).body.categories.length, 3);
  assert.equal(env.calls.length, 2);
  const ledger = join(env.dir, 'api-access.json');
  await env.restart(async () => {
    const saved = JSON.parse(await readFile(ledger, 'utf8'));
    for (const job of Object.values(saved.users[env.users.member.id].jobs)) delete job.category;
    await writeFile(ledger, JSON.stringify(saved));
  });
  assert.deepEqual((await quota()).categories, before.categories);
  assert.equal((await quota()).hasUnclassified, false);
  assert.equal((await env.generate(oldVersion)).status, 429);
  assert.equal(env.callsSinceRestart().length, 0);
});

test('额度表单冲突保留编辑，重新读取后可连续保存，用户查询失败后可以切换账号', { skip: skipBrowser, timeout: 30000 }, async t => {
  const env = await setup(t);
  await env.app.auth.completeOnboarding(env.users.admin.id, { accountType: 'personal' });
  await env.addSource({ models: [{ id: 'gpt', category: 'GPT Image' }, { id: 'agnes', category: 'Agnes Image' }] });
  await withBrowser(env.dir, env.url(), env.cookies.admin, async (page, until) => {
    const wait = expression => until(() => page.js(expression).catch(() => false), expression);
    await page.send('Page.navigate', { url: env.url() + '/#admin/generation' });
    await wait(`!!document.querySelector('[data-action="admin-generation-access"]')`);
    await page.js(`document.querySelector('[data-action="admin-generation-access"]').click()`);
    await wait('document.querySelectorAll("[data-access-defaults] [data-limit-index]").length === 2');
    assert.match(await page.js('document.querySelector("#access-defaults-help").textContent'), /仅限制跟随该全局设置的用户/);
    const loadUser = id => page.js(`{
      const field = document.querySelector('[data-access-user-form] [name=userId]');
      field.value = '${id}';
      field.dispatchEvent(new Event('input'));
      document.querySelector('[data-access-user-load]').click();
    }`);
    await loadUser('user-' + randomUUID());
    await wait('!!document.querySelector("[data-access-user-form] .auth-error")');
    assert.equal(await page.js('document.querySelector("[data-access-user-form] [name=userId]").disabled'), false);
    await loadUser(env.users.member.id);
    await wait('document.querySelectorAll("[data-access-user-form] [data-limit-index]").length === 2');
    assert.equal(await page.js('!!document.querySelector("[data-access-user-form] .auth-error")'), false);
    for (const [selector, target, refresh] of [
      ['[data-access-defaults]', 'defaults', '[data-access-defaults-refresh]'],
      ['[data-access-user-form]', env.users.member.id, '[data-access-user-load]']
    ]) {
      const path = '/api/admin/access/' + target;
      const write = await env.api(path, { method: 'PUT', body: {
        expectedRevision: 0, imageDaily: 20, videoDaily: 5,
        categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 0 }]
      } });
      assert.equal(write.status, 200);
      const form = `document.querySelector('${selector}')`;
      const field = index => `${form}.querySelector('[data-limit-index="${index}"]')`;
      const submit = value => page.js(`${field(1)}.value = '${value}'; ${form}.requestSubmit()`);
      await submit(7);
      await wait(`${form}.querySelector('[role=status]').textContent.includes('重新读取')`);
      assert.equal(await page.js(`${field(1)}.value`), '7');
      await page.js(`document.querySelector('${refresh}').click()`);
      await wait(`${field(0)}.value === '0'`);
      for (const value of [7, 8]) {
        await submit(value);
        await wait(`${form}.querySelector('[role=status]').textContent.includes('已保存')`);
      }
      const latest = (await env.api(path)).body;
      assert.deepEqual((latest.customLimits ?? latest).categoryLimits.map(row => row.limit), [0, 8]);
    }
  });
});

test('桌面和窄屏额度面板按分类展示，支持保存全局与单用户设置', { skip: skipBrowser, timeout: 30000 }, async t => {
  const env = await setup(t);
  await env.app.auth.completeOnboarding(env.users.admin.id, { accountType: 'personal' });
  await env.addSource({ models: [
    { id: 'gpt-2.6', category: 'GPT Image' }, { id: 'gpt-2.0', category: 'GPT Image' },
    { id: 'agnes', category: 'Agnes Image' }
  ] });
  await withBrowser(env.dir, env.url(), env.cookies.admin, async (page, until) => {
    const wait = expression => until(() => page.js(expression).catch(() => false), expression);
    for (const width of [1280, 390]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
      await page.send('Page.navigate', { url: env.url() + '/?width=' + width + '#admin/generation' });
      await wait(`!!document.querySelector('[data-action="admin-generation-access"]')`);
      await page.js(`document.querySelector('[data-action="admin-generation-access"]').click()`);
      await wait('document.querySelectorAll("[data-access-defaults] [data-limit-index]").length === 2 && document.querySelectorAll(".access-quota tbody tr").length === 2');
      assert.match(await page.js('document.querySelector(".access-quota").innerText'), /GPT Image[\s\S]*Agnes Image/);
      await page.js(`document.querySelector('[data-access-defaults] [data-limit-index="0"]').value = '6';
        document.querySelector('[data-access-defaults]').requestSubmit()`);
      await wait('document.querySelector("[data-access-defaults] [role=status]").textContent.includes("已保存")');
      assert.equal((await env.api('/api/admin/access/defaults')).body.categoryLimits[0].limit, 6);
      assert.equal(await page.js(`(() => {
        const id = document.querySelector('[data-access-user-form] [name=userId]');
        id.value = '${env.users.member.id}';
        document.querySelector('[data-access-user-load]').click();
        return id.disabled;
      })()`), true);
      await wait('document.querySelectorAll("[data-access-user-form] [data-limit-index]").length === 2');
      assert.equal(await page.js('document.querySelector("[data-access-user-form] [name=userId]").disabled'), false);
      assert.ok(await page.js('document.querySelector("#generation-settings").scrollWidth <= document.querySelector("#generation-settings").clientWidth'));
      // 暂停响应回填，覆盖管理员在请求尚未结束时继续编辑的窗口。
      await page.js(`{
        const original = window.fetch;
        let failFirstSave = true;
        window.fetch = async (url, options) => {
          if (String(url).endsWith('/api/admin/access/${env.users.member.id}') && ['PUT', 'DELETE'].includes(options?.method)) {
            await new Promise(resolve => { window.resumeQuota = resolve; });
            if (options.method === 'PUT' && failFirstSave) {
              failFirstSave = false;
              return Response.json({ error: '模拟保存失败' }, { status: 503 });
            }
          }
          return original(url, options);
        };
      }`);
      const checkPending = async () => {
        await wait('typeof window.resumeQuota === "function"');
        assert.ok(await page.js('document.querySelector("[data-access-user-form] [name=userId]").disabled'));
        assert.equal(await page.js('document.querySelectorAll("[data-access-user-form] [data-limit-fields] input:disabled").length'), 4);
        await page.js('window.resumeQuota(); delete window.resumeQuota');
        await wait('document.querySelectorAll("[data-access-user-form] [data-limit-fields] input:enabled").length === 4');
        assert.equal(await page.js('document.querySelector("[data-access-user-form] [name=userId]").disabled'), false);
      };
      await page.js(`document.querySelector('[data-access-user-form] [data-limit-index="1"]').value = '7';
        document.querySelector('[data-access-user-form]').requestSubmit()`);
      await checkPending();
      await wait('document.querySelector("[data-access-user-form] [role=status]").textContent.includes("模拟保存失败")');
      assert.equal(await page.js(`document.querySelector('[data-access-user-form] [data-limit-index="1"]').value`), '7');
      await page.js(`document.querySelector('[data-access-reset]').click();
        document.querySelector('#confirm form').requestSubmit()`);
      await checkPending();
      await wait('document.querySelector("[data-access-user-form] [role=status]").textContent.includes("已恢复")');
      assert.equal(await page.js(`document.querySelector('[data-access-user-form] [data-limit-index="1"]').value`), '');
      await page.js(`document.querySelector('[data-access-user-form] [data-limit-index="1"]').value = '0';
        document.querySelector('[data-access-user-form]').requestSubmit()`);
      await checkPending();
      await wait('document.querySelector("[data-access-user-form] [role=status]").textContent.includes("已保存")');
      const quota = (await env.api('/api/access', { actor: 'member' })).body;
      assert.deepEqual(quota.categories.map(row => row.limit), [20, 0]);
      await page.js(`document.querySelector('[data-access-user-form] [name=userId]').dispatchEvent(new Event('input'))`);
      assert.equal(await page.js('document.querySelector("[data-access-user-form] [type=submit]").disabled'), true);
    }
  });
  await env.app.auth.completeOnboarding(env.users.member.id, { accountType: 'personal' });
  await env.app.access.reserve(env.users.member.id, 'image', 2, 'fixture', { category: 'GPT Image' });
  await withBrowser(env.dir, env.url(), env.cookies.member, async (page, until) => {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 850, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: env.url() + '/#profile' });
    await until(() => page.js(`!!document.querySelector('[data-action="generation-access"]')`).catch(() => false), '每日额度入口');
    await page.js(`document.querySelector('[data-action="generation-access"]').click()`);
    await until(() => page.js('document.querySelectorAll(".access-quota tbody tr").length === 2'), '个人额度表');
    assert.deepEqual(await page.js(`[...document.querySelectorAll('.access-quota tbody tr')].map(row =>
      [...row.querySelectorAll('td')].map(cell => cell.innerText))`), [['20', '0', '2', '18'], ['0', '0', '0', '0']]);
    assert.equal(await page.js('!!document.querySelector("[data-access-defaults]")'), false);
  });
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

test('总并发为 1 时重启续传多个排队生图任务，先取调度租约且全程并发不越界', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const model = modelKey(source.id, modelId);
  let release;
  env.delay(new Promise(resolve => { release = resolve; }));
  const blocker = payload({ modelId: model });
  const first = payload({ modelId: model });
  const second = payload({ modelId: model });
  assert.equal((await env.generate(blocker, [], 'admin')).status, 202);
  assert.equal((await env.generate(first, [], 'member')).status, 202);
  assert.equal((await env.generate(second, [], 'other')).status, 202);
  for (let i = 0; i < 100 && !env.calls.some(c => c.url.includes('/images/generations')); i++) await new Promise(r => setTimeout(r, 5));
  await env.restart(() => {
    env.delay(null);
    env.inflightDelay(30);
    release();
  });
  const [a, b] = await Promise.all([env.waitFor(first.requestId, 'member'), env.waitFor(second.requestId, 'other')]);
  assert.equal(a.body.generation.authorId, env.users.member.id);
  assert.equal(b.body.generation.authorId, env.users.other.id);
  assert.ok(env.maxInflight() <= 1, '重启续传不得突破管理员设置的并发上限：' + env.maxInflight());
  assert.equal(env.callsSinceRestart().filter(call => call.url.endsWith('/images/generations')).length, 2);
});

test('来源被停用后停止接收新任务，已接收任务继续完成；删除来源需无活动任务且二次确认', async t => {
  const env = await setup(t);
  let release;
  env.delay(new Promise(resolve => { release = resolve; }));
  const source = await env.addSource();
  const model = modelKey(source.id, modelId);
  const input = payload({ modelId: model, width: 1024, height: 1024 });
  assert.equal((await env.generate(input)).status, 202);
  for (let i = 0; i < 100 && !env.calls.some(c => c.url.includes('/images/generations')); i++) await new Promise(r => setTimeout(r, 5));
  await env.api('/api/admin/generation-sources/' + source.id, { method: 'PUT', body: { enabled: false } });
  assert.equal((await env.generate(payload({ modelId: model }))).status, 400);
  assert.equal((await env.api('/api/admin/generation-sources/' + source.id, { method: 'DELETE', body: {} })).status, 400);
  assert.equal((await env.api('/api/admin/generation-sources/' + source.id, { method: 'DELETE', body: { confirm: true } })).status, 409);
  env.delay(null);
  release();
  assert.equal((await env.waitFor(input.requestId)).status, 200);
  await env.api('/api/admin/generation-sources/' + source.id, { method: 'PUT', body: { models: [{ id: modelId, name: '测试图片模型', category: 'GPT Image', enabled: false }] } });
  assert.equal((await env.api('/api/admin/generation-sources/' + source.id, { method: 'DELETE', body: { confirm: true } })).status, 200);
  assert.equal((await env.api('/api/admin/generation-sources')).body.sources.some(item => item.id === source.id), false);
});

test('旧配置在迁移后仅保留通用生图且忽略已移除的 Muse 任务并释放预占额度', async t => {
  const dir = await mkdtemp(join(parent, 'generation-legacy-'));
  t.after(async () => { assert.ok(dir.startsWith(parent + sep + 'generation-legacy-')); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'generation-config.json'), JSON.stringify({ baseUrl: 'http://image-service.test/v1', apiKey: key, models: [{ id: modelId, name: '旧模型' }], defaultModel: modelId,
    muse: { baseUrl: 'http://127.0.0.1:18610/v1', apiKey: 'legacy-muse-key', enabled: true } }));
  await writeFile(join(dir, 'video-generation-config.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:18610/v1', apiKey: 'legacy-muse-key', enabled: true }));
  const calls = [];
  const app = await createApp({ storageRoot: dir, generationFetch: async url => {
    calls.push(String(url));
    return Response.json({ data: [{ id: modelId }] });
  }, imagePollMs: 10, sendAuthCode: async () => ({ delivery: 'email' }) });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => { app.server.emit('close'); app.server.closeAllConnections(); app.server.close(); });
  const sources = JSON.parse(await readFile(join(dir, 'generation-sources.json'), 'utf8'));
  assert.equal(sources.sources.length, 1);
  assert.equal(sources.sources[0].id, legacySources.image);
  assert.equal(sources.sources[0].models[0].name, '旧模型');
  assert.equal(JSON.parse(await readFile(join(dir, 'generation-config.json'), 'utf8')).apiKey, key);
  assert.equal(JSON.parse(await readFile(join(dir, 'video-generation-config.json'), 'utf8')).apiKey, 'legacy-muse-key');

  // 写入遗留未完成的 adapter:'muse' 任务文件，验证重启后直接标记 failed 且释放额度，不向 18610 发请求。
  const member = await app.auth.upsertByEmail('legacy@generation.test', { nickname: 'legacy' });
  const cookie = 'luma_session=' + (await app.auth.createSession(member.id)).token;
  const legacyReqId = randomUUID();
  const hex = (await import('node:crypto')).createHash('sha256').update(member.id + ':' + legacyReqId).digest('hex').slice(0, 32);
  const legacyJobId = 'generation-' + [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  await mkdir(join(dir, 'image-tasks'), { recursive: true });
  await writeFile(join(dir, 'image-tasks', legacyJobId + '.json'), JSON.stringify({
    id: legacyJobId, status: 'processing', adapter: 'muse', upstreamId: 'legacy-muse-task',
    sourceSnapshot: { baseUrl: 'http://127.0.0.1:18610/v1', apiKey: 'legacy-muse-key', type: 'muse' },
    author: { id: member.id, nickname: member.nickname },
    record: { id: legacyJobId, requestId: legacyReqId, requestHash: 'a'.repeat(64),
      title: '旧任务', prompt: 'legacy sea', negative: '', category: '自然风光',
      model: 'Muse Image', modelName: 'Muse Image', modelId: 'muse-image', ratio: '1:1',
      width: 1024, height: 1024, count: 1, provider: 'Muse', providerResultId: 'legacy-muse-task' }
  }));
  app.server.emit('close'); app.server.closeAllConnections(); await new Promise(done => app.server.close(done));
  const preAccess = createApiAccess(dir, { isActiveUser: async () => member });
  await preAccess.reserve(member.id, 'image', 1, legacyJobId);
  assert.equal((await preAccess.status(member.id)).image.reserved, 1);
  const reopened = await createApp({ storageRoot: dir, generationFetch: async url => {
    calls.push(String(url));
    return Response.json({ data: [{ id: modelId }] });
  }, imagePollMs: 10, sendAuthCode: async () => ({ delivery: 'email' }) });
  reopened.server.listen(0, '127.0.0.1');
  await once(reopened.server, 'listening');
  t.after(() => { reopened.server.emit('close'); reopened.server.closeAllConnections(); reopened.server.close(); });
  const base = `http://127.0.0.1:${reopened.server.address().port}`;
  const res = await fetch(base + '/api/generation-tasks/' + legacyReqId, { headers: { cookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.job.status, 'failed');
  assert.match(body.job.error, /Muse 对话/);
  const accessRes = await (await fetch(base + '/api/access', { headers: { cookie } })).json();
  assert.equal(accessRes.image.reserved, 0);
  assert.equal(calls.some(url => url.includes('18610')), false);
});

test('重启恢复待确认生图任务经多轮轮询不泄漏并发槽位，并发满载排队的生图任务随后自动派发', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const openAiModel = modelKey(source.id, modelId);

  // 制造一条 submission_unknown 任务并重启，等待多轮 resumeTimer 后确认槽位未泄漏。
  env.mode('network');
  const unknownReq = payload({ modelId: openAiModel });
  assert.equal((await env.generate(unknownReq)).status, 202);
  const unknownDone = await env.waitFor(unknownReq.requestId);
  assert.equal(unknownDone.body.job.status, 'submission_unknown');
  await env.restart();
  await new Promise(resolve => setTimeout(resolve, 80));

  env.mode('base64');
  let release;
  env.delay(new Promise(resolve => { release = resolve; }));
  const first = payload({ modelId: openAiModel });
  const second = payload({ modelId: openAiModel });
  assert.equal((await env.generate(first, [], 'member')).status, 202);
  // 并发为 1 时，第二个生图任务进入排队。
  const queued = await env.generate(second, [], 'other');
  assert.equal(queued.status, 202);
  assert.equal(queued.body.job.status, 'queued');

  env.delay(null);
  release();
  const [firstDone, secondDone] = await Promise.all([
    env.waitFor(first.requestId, 'member'),
    env.waitFor(second.requestId, 'other')
  ]);
  assert.equal(firstDone.status, 200);
  assert.equal(secondDone.status, 200);
});

test('图片来源测试连接返回完整能力字段可直接保存，拒绝 muse 适配器，额度不足 429 恢复后原请求编号可重试', async t => {
  const env = await setup(t);
  const rejectedMuse = await env.api('/api/admin/generation-source-test', {
    method: 'POST',
    body: { kind: 'image', type: 'muse', baseUrl: 'http://127.0.0.1:18610/v1', apiKey: key }
  });
  assert.equal(rejectedMuse.status, 400);

  const baseUrl = 'http://image-service.test/v1';
  const tested = await env.api('/api/admin/generation-source-test', {
    method: 'POST',
    body: { kind: 'image', type: 'openai', baseUrl, apiKey: key }
  });
  assert.equal(tested.status, 200);
  assert.ok(tested.body.models.length > 0);
  assert.ok(Number.isInteger(tested.body.models[0].minCount));
  assert.ok(Array.isArray(tested.body.models[0].ratios) && tested.body.models[0].ratios.length > 0);
  assert.ok(Number.isInteger(tested.body.models[0].maxReferences) && tested.body.models[0].maxReferences >= 1);
  const saved = await env.api('/api/admin/generation-sources', {
    method: 'POST',
    body: { name: '测试直存-openai', kind: 'image', type: 'openai', baseUrl, apiKey: key, enabled: true, models: tested.body.models }
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));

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

test('生图暂时无法结算时保留交付记录，释放并发且重试或重启只扣一次', async t => {
  for (const restart of [false, true]) {
    const env = await setup(t);
    const source = await env.addSource();
    const input = payload({ modelId: modelKey(source.id, modelId) });
    if (restart) env.mode('url');
    const settle = env.app.access.settle;
    let blocked = true, attempts = 0;
    env.app.access.settle = async (...args) => {
      attempts++;
      if (blocked) throw new HttpError(503, '模拟账本暂不可写');
      return settle(...args);
    };
    const created = await env.generate(input);
    const id = created.body.job.id;
    for (let n = 0; n < 150 && attempts < 2; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(attempts >= 2);
    assert.equal((await env.app.generations.get(id)).status, 'succeeded');
    assert.equal((await env.app.access.lookupJob(env.users.member.id, id)).status, 'pending');
    env.app.scheduler.acquire('video', env.users.member.id, randomUUID())();
    if (restart) await env.restart();
    else blocked = false;
    assert.equal((await env.waitFor(input.requestId)).body.generation.id, id);
    const status = await env.app.access.status(env.users.member.id);
    assert.equal(status.image.used, 1);
    assert.equal(status.image.reserved, 0);
    assert.equal(env.calls.filter(call => call.url.endsWith('/images/generations')).length, 1);
  }
});

test('首次任务写入失败回滚，同请求重试须重新检查余额', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const input = payload({ modelId: modelKey(source.id, modelId) });
  const dir = join(env.dir, 'image-tasks');
  await writeFile(dir, '模拟目录不可用', { flag: 'wx' });
  assert.equal((await env.generate(input)).status, 500);
  await unlink(dir);
  assert.equal(env.calls.length, 0);
  const limits = imageDaily => env.app.access.setLimits(env.users.admin.id, env.users.member.id, { imageDaily, videoDaily: 1 });
  await limits(0);
  assert.equal((await env.generate(input)).status, 429);
  await limits(1);
  assert.equal((await env.generate(input)).status, 202);
  assert.ok((await env.waitFor(input.requestId)).body.generation);
  assert.equal((await env.app.access.status(env.users.member.id)).image.used, 1);
  assert.equal(env.calls.length, 1);
});

test('首次任务写入失败回滚后修改分类，同请求重试按新分类核算且只派发一次', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const input = payload({ modelId: modelKey(source.id, modelId), modelCategory: 'GPT Image' });
  const dir = join(env.dir, 'image-tasks');
  const { access } = env.app;
  const reserve = access.reserve;
  access.reserve = async (...args) => {
    const result = await reserve(...args);
    await writeFile(dir, '模拟预占成功后首次写入失败', { flag: 'wx' });
    return result;
  };
  assert.equal((await env.generate(input)).status, 500);
  access.reserve = reserve;
  await unlink(dir);
  const userId = env.users.member.id;
  const [rolledBack] = await access.records(userId);
  assert.equal(rolledBack.status, 'released');
  assert.equal(rolledBack.category, 'GPT Image');
  const category = 'Agnes Image';
  const updated = await env.api('/api/admin/generation-sources/' + source.id, {
    method: 'PUT', body: { models: [{ id: modelId, category }] }
  });
  assert.equal(updated.status, 200);
  const limits = (limit, expectedRevision) => access.setLimits(env.users.admin.id, userId, {
    expectedRevision, imageDaily: 10, videoDaily: 1, categoryLimits: [{ kind: 'image', category, limit }]
  });
  const disabled = await limits(0, 0);
  assert.equal((await env.generate(input)).status, 429);
  assert.deepEqual(await access.lookupJob(userId, rolledBack.jobId), rolledBack);
  assert.equal(env.calls.length, 0);
  await limits(1, disabled.revision);
  assert.equal((await env.generate(input)).status, 202);
  assert.equal((await env.waitFor(input.requestId)).body.generation.model, category);
  const settled = await access.lookupJob(userId, rolledBack.jobId);
  assert.equal(settled.category, category);
  assert.equal(settled.actual, 1);
  assert.equal(env.calls.length, 1);
});

test('未知生图只能由管理员核实，重复核对与重启不重复扣费或派发', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  env.mode('network');
  const input = payload({ modelId: modelKey(source.id, modelId) });
  const created = await env.generate(input);
  const path = '/api/admin/access/reconcile-image';
  const body = { userId: env.users.member.id, jobId: created.body.job.id, confirmed: true, note: '上游确认未接收' };
  assert.equal((await env.waitFor(input.requestId)).body.job.status, 'submission_unknown');
  assert.equal((await env.api('/api/admin/access')).body.pending[0].canReconcile, true);
  assert.equal((await env.api(path, { method: 'POST', actor: 'member', body })).status, 403);
  assert.equal((await env.api(path, { method: 'POST', body: { ...body, confirmed: false } })).status, 400);
  assert.equal((await env.api('/api/admin/access/release', { method: 'POST', body })).status, 409);
  const first = await env.api(path, { method: 'POST', body });
  assert.equal(first.status, 200);
  assert.equal(first.body.actual, 0);
  assert.equal(first.body.actorId, env.users.admin.id);
  await env.restart();
  assert.deepEqual(await env.api(path, { method: 'POST', body }), first);
  assert.equal((await env.generate(input)).status, 409);
  assert.equal((await env.app.access.pending()).length, 0);
  assert.equal(env.calls.length, 1);
});

test('长组合标识和参考图数量按模型能力校验，作品附件限制独立', async t => {
  const env = await setup(t);
  const id = '图'.repeat(199) + '/';
  const source = await env.addSource({ models: [{ id, maxReferences: 20 }] });
  const files = Array.from({ length: 21 }, () => new File([picture], 'ref.jpg', { type: 'image/jpeg' }));
  for (const count of [12, 13, 20, 21]) {
    const input = payload({ modelId: modelKey(source.id, id) });
    const response = await env.generate(input, files.slice(0, count));
    assert.equal(response.status, count > 20 ? 400 : 202);
    if (count <= 20) {
      const done = await env.waitFor(input.requestId);
      assert.equal(done.body.generation.modelId, id);
      assert.equal(env.calls.at(-1).options.body.getAll('image[]').length, count);
    }
  }
});

test('活动生图不能人工结算，未知请求按核对时已保存的部分图片计费', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const input = payload({ modelId: modelKey(source.id, modelId), count: 2 });
  env.mode('network');
  let release;
  env.delay(new Promise(resolve => { release = resolve; }));
  const created = await env.generate(input);
  assert.equal(created.status, 202);
  const jobId = created.body.job.id, userId = env.users.member.id;
  const reconcile = () => env.api('/api/admin/access/reconcile-image', {
    method: 'POST', body: { userId, jobId, confirmed: true, note: '已核实来源任务结束' }
  });
  assert.equal((await reconcile()).status, 409);
  release();
  assert.equal((await env.waitFor(input.requestId)).body.job.status, 'submission_unknown');
  const task = JSON.parse(await readFile(join(env.dir, 'image-tasks', jobId + '.json'), 'utf8'));
  await env.app.generations.record(task.record, [new File([picture], 'one.jpg', { type: 'image/jpeg' })], task.author);
  const confirmed = await reconcile();
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.actual, 1);
  assert.deepEqual(await reconcile(), confirmed);
  assert.equal((await env.app.access.status(userId)).image.used, 1);
  assert.equal((await env.app.access.pending(userId)).length, 0);
  assert.equal(env.calls.length, 1);
});

test('终态生图任务剥离明文密钥；上游 504 进入待确认并保留额度', async t => {
  const env = await setup(t);
  const source = await env.addSource();
  const okInput = payload({ modelId: modelKey(source.id, modelId) });
  const okCreated = await env.generate(okInput);
  assert.equal(okCreated.status, 202);
  const okDone = await env.waitFor(okInput.requestId);
  assert.equal(okDone.body.generation.status, 'succeeded');
  const okSaved = await readFile(join(env.dir, 'image-tasks', okDone.body.generation.id + '.json'), 'utf8');
  assert.equal(okSaved.includes(key), false);

  env.mode('gateway504');
  const timeoutInput = payload({ modelId: modelKey(source.id, modelId) });
  const created504 = await env.generate(timeoutInput);
  assert.equal(created504.status, 202);
  const done504 = await env.waitFor(timeoutInput.requestId);
  assert.equal(done504.body.job.status, 'submission_unknown');
  const saved504 = await readFile(join(env.dir, 'image-tasks', created504.body.job.id + '.json'), 'utf8');
  assert.equal(saved504.includes(key), false);
  const access = (await env.api('/api/access', { actor: 'member' })).body;
  assert.equal(access.image.reserved, 1);
});
