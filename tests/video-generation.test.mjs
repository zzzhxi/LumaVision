import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';

const key = 'offline-video-key';
const adminConfig = '/api/admin/video-generation-config';
const jobs = '/api/video-jobs';
const video = await readFile(new URL('./fixtures/flower.webm', import.meta.url));
const picture = await readFile(new URL('../assets/aurora.jpg', import.meta.url));
const metadata = (overrides = {}) => ({ requestId: randomUUID(), title: '测试视频', prompt: '一座安静的海岛', category: '自然风光', ratio: '4:3', duration: 5, ...overrides });

async function setup(t, handler, { waitMs = 2000, segments = 0, recovery = false, continuation = false, ffmpeg,
  validKey = () => key } = {}) {
  const storageRoot = await mkdtemp(join(tmpdir(), 'luma-video-test-'));
  const calls = [];
  const options = { storageRoot, ffmpeg, videoPollMs: 15, videoWaitMs: waitMs, videoFetch: async (url, options) => {
    calls.push(String(url));
    if (options.headers.Authorization !== 'Bearer ' + validKey()) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'muse-video',
      ...(segments ? { video_segments_max: segments } : {}), ...(recovery ? { video_segment_recovery: true } : {}),
      ...(continuation ? { video_timeline_continuation: true } : {}) }] });
    return handler(String(url), options);
  } };
  let app, base;
  async function start() {
    app = await createApp(options);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = 'http://127.0.0.1:' + app.server.address().port;
  }
  const stop = () => new Promise(done => app.server.close(done));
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
  async function submit(input, withReference = false, actor = 'admin') {
    const body = new FormData();
    body.set('metadata', JSON.stringify(input));
    if (withReference) body.append('files', new File([picture], 'reference.jpg', { type: 'image/jpeg' }));
    const response = await http(jobs, { method: 'POST', body, actor });
    return { status: response.status, ...(await response.json()) };
  }
  async function until(id, status, actor = 'admin', attempts = 100) {
    for (let i = 0; i < attempts; i++) {
      const { job } = await (await http(jobs + '/' + id, { actor })).json();
      if (job.status === status) return job;
      if (['failed', 'submission_unknown'].includes(job.status)) assert.fail(JSON.stringify(job));
      await delay(15);
    }
    assert.fail('任务未进入 ' + status);
  }
  const configure = (body = { enabled: true, apiKey: key }) => http(adminConfig, { method: 'PUT', body });
  return { http, submit, until, configure, calls, async restart(downtime = 0) { await stop(); await delay(downtime); await start(); } };
}

const execute = promisify(execFile);
const ffmpegCandidates = process.env.LUMA_FFMPEG ? [process.env.LUMA_FFMPEG] : [
  fileURLToPath(new URL('../tools/media/ffmpeg.exe', import.meta.url)),
  'ffmpeg',
];
const ffmpeg = ffmpegCandidates.find(bin =>
  spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0);
const skipWithoutFfmpeg = ffmpeg ? false : 'FFmpeg unavailable; install it on PATH or set LUMA_FFMPEG';

test('旧引擎保持短视频，服务端拒绝无多段能力的长视频请求', async t => {
  const env = await setup(t, () => assert.fail('没有发起生成'));
  await env.configure();
  const config = await (await env.http('/api/generation/config')).json();
  assert.equal(config.videoAvailable, true);
  assert.deepEqual(config.videoDurations, [5, 6, 8, 10]);
  assert.equal((await env.submit(metadata({ duration: 60 }))).status, 503);
});

test('视频接受 8000 字符的中文提示词并完整转发，拒绝超出上限', async t => {
  let submitted;
  const env = await setup(t, (url, options) => {
    if (url.endsWith('/videos')) {
      submitted = JSON.parse(options.body).prompt;
      return Response.json({ id: 'test_prompt_limit' });
    }
    if (url.endsWith('/videos/test_prompt_limit')) return Response.json({ status: 'completed', url: '/v1/media/result.webm' });
    return new Response(video);
  });
  await env.configure();
  const prompt = '景'.repeat(8000);
  assert.equal((await env.submit(metadata({ prompt: prompt + '光' }))).status, 400);
  const response = await env.submit(metadata({ prompt }));
  assert.equal(response.status, 202);
  await env.until(response.job.id, 'succeeded');
  assert.equal(submitted, prompt);
  assert.equal((await (await env.http('/api/user/generations')).json()).generations[0].prompt, prompt);
});

test('长视频只提交一次，按编号合成六段并私有保存', { skip: skipWithoutFfmpeg }, async t => {
  const fixtures = await mkdtemp(join(tmpdir(), 'luma-long-video-fixtures-'));
  t.after(() => rm(fixtures, { recursive: true, force: true }));
  const colors = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];
  const clips = [];
  for (const color of colors) {
    const path = join(fixtures, color + '.mp4');
    const inputs = color === 'orange' ? [] : ['-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000'];
    await execute(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'color=' + color + ':s=160x90:r=24', ...inputs, '-t', '10.05', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path]);
    clips.push(await readFile(path));
  }
  let payload;
  const env = await setup(t, async (url, options) => {
    if (url.endsWith('/videos')) {
      payload = JSON.parse(options.body);
      return Response.json({ id: 'batch', status: 'queued' });
    }
    if (url.endsWith('/videos/batch')) return Response.json({ status: 'completed', result: { clips:
      [6, 2, 4, 1, 5, 3].map(index => ({ index, url: '/v1/media/clip-' + index + '.mp4' })) } });
    return new Response(clips[Number(/clip-(\d)\.mp4$/.exec(url)[1]) - 1]);
  }, { ffmpeg, segments: 6 });
  await env.configure();
  assert.equal((await (await env.http('/api/generation/config')).json()).videoDurations.at(-1), 60);
  const input = metadata({ duration: 60, ratio: '16:9' });
  const accepted = await env.submit(input, true, 'member');
  assert.equal(accepted.status, 202);
  assert.equal((await env.submit(input, true, 'member')).job.id, accepted.job.id);
  let done;
  for (let i = 0; i < 240; i++) {
    const { job } = await (await env.http(jobs + '/' + accepted.job.id, { actor: 'member' })).json();
    if (job.status === 'succeeded') { done = job; break; }
    if (['failed', 'submission_unknown'].includes(job.status)) assert.fail(job.error);
    await delay(100);
  }
  assert.ok(done, '拼接任务完成');
  assert.equal(payload.duration, 10);
  assert.equal(payload.segmentCount, 6);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
  const { generations: [record] } = await (await env.http('/api/user/generations', { actor: 'member' })).json();
  assert.equal(record.id, done.generationId);
  assert.ok(record.actualDuration >= 59 && record.actualDuration <= 60);
  const media = record.media[0];
  assert.equal((await env.http(media.url, { actor: 'other-admin' })).status, 404);
  const range = await env.http(media.url, { actor: 'member', headers: { Range: 'bytes=0-11' } });
  assert.equal(range.status, 206);
  assert.equal(Buffer.from(await range.arrayBuffer()).subarray(4, 8).toString(), 'ftyp');
  assert.deepEqual(env.calls.filter(url => url.includes('/media/')).map(url => Number(/clip-(\d)/.exec(url)[1])), [1, 2, 3, 4, 5, 6]);
});

test('多段任务报告缺段、错误编号、真实时长不足和引擎中断', { skip: skipWithoutFfmpeg }, async t => {
  const cases = [
    { payload: { status: 'completed', result: { clips: [{ index: 1, url: '/v1/media/a.webm' }] } },
      status: 'failed', error: /数量不完整/ },
    { payload: { status: 'completed', result: { clips: [{ index: 1, url: '/v1/media/a.webm' }, { index: 1, url: '/v1/media/b.webm' }] } },
      status: 'failed', error: /编号重复/ },
    { payload: { status: 'completed', result: { clips: [{ index: 1, url: '/v1/media/a.webm' }, { index: 2, url: '/v1/media/b.webm' }] } },
      status: 'failed', error: /有效画面不足/ },
    { payload: { status: 'failed', error_code: 'interrupted', error: 'Muse 重启' },
      status: 'submission_unknown', error: /Muse 重启/ },
  ];
  for (const [index, scenario] of cases.entries()) {
    await t.test(scenario.error.source, async t => {
      const env = await setup(t, url => {
        if (url.endsWith('/videos')) return Response.json({ id: 'batch_' + index });
        if (url.endsWith('/videos/batch_' + index)) return Response.json(scenario.payload);
        return new Response(url.endsWith('/a.webm') ? video : Buffer.concat([video, Buffer.from([0])]));
      }, { ffmpeg, segments: 2 });
      await env.configure();
      const input = metadata({ duration: 20 });
      const initial = await env.submit(input);
      assert.equal(initial.status, 202);
      const job = await env.until(initial.job.id, scenario.status);
      assert.match(job.error, scenario.error);
      assert.equal((await env.submit(input)).job.status, scenario.status);
      assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
      assert.deepEqual((await (await env.http('/api/user/generations')).json()).generations, []);
    });
  }
});

test('重启后保留已校验的长视频片段，不重复下载或提交', { skip: skipWithoutFfmpeg }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'luma-long-video-resume-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const clips = [];
  for (const color of ['red', 'blue']) {
    const path = join(directory, color + '.mp4');
    await execute(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=160x90:r=24',
      '-t', '10', '-c:v', 'libx264', path]);
    clips.push(await readFile(path));
  }
  let allowSecond = false, requestedSecond;
  const second = new Promise(resolve => { requestedSecond = resolve; });
  const env = await setup(t, url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'resume_batch' });
    if (url.endsWith('/videos/resume_batch')) return Response.json({ status: 'completed', result: { clips: [
      { index: 1, url: '/v1/media/resume-first.mp4' }, { index: 2, url: '/v1/media/resume-second.mp4' }
    ] } });
    if (url.endsWith('/resume-first.mp4')) return new Response(clips[0]);
    requestedSecond();
    return allowSecond ? new Response(clips[1]) : new Response(null, { status: 503 });
  }, { ffmpeg, segments: 2 });
  await env.configure();
  const { job } = await env.submit(metadata({ duration: 20, ratio: '1:1' }));
  assert.ok(job);
  await Promise.race([second, delay(2000).then(() => assert.fail('没有下载第二段'))]);
  await env.restart();
  allowSecond = true;
  assert.ok((await env.until(job.id, 'succeeded', 'admin', 1000)).generationId);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
  assert.equal(env.calls.filter(url => url.endsWith('/resume-first.mp4')).length, 1);
});

test('部分完成保留作者私有片段，重启后不能补生成', { skip: skipWithoutFfmpeg }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'luma-video-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const clips = [];
  for (const color of ['red', 'green', 'blue']) {
    const path = join(directory, color + '.mp4');
    await execute(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=160x90:r=24',
      '-t', '10', '-c:v', 'libx264', path]);
    clips.push(await readFile(path));
  }
  const submissions = [];
  let downloads = 0;
  const item = index => ({ index, url: '/v1/media/recover-' + index + '.mp4' });
  const env = await setup(t, (url, options) => {
    if (url.endsWith('/videos')) {
      submissions.push(JSON.parse(options.body));
      return Response.json({ id: 'round_' + submissions.length });
    }
    if (url.endsWith('/videos/round_1')) return Response.json({ status: 'partial', result: { clips: [item(2)],
      missing: [{ index: 1, reason: 'generation_failed' }, { index: 3, reason: 'generation_failed' }] } });
    const index = Number(/recover-(\d)\.mp4$/.exec(url)[1]);
    if (index === 2 && ++downloads === 1) return new Response(null, { status: 503 });
    return new Response(clips[index - 1]);
  }, { ffmpeg, segments: 6, recovery: true });
  await env.configure();
  const input = metadata({ duration: 30, ratio: '16:9' });
  const { job: created } = await env.submit(input, true, 'member');
  const partial = await env.until(created.id, 'partial', 'member');
  assert.deepEqual(partial.missing, [{ index: 1, reason: 'generation_failed' }, { index: 3, reason: 'generation_failed' }]);
  assert.equal(partial.clips.length, 1);
  assert.equal(partial.clips[0].index, 2);
  assert.equal(partial.canRetry, false);
  assert.equal(submissions.length, 1);
  assert.equal(downloads, 2);
  await env.restart();
  const url = partial.clips[0].url;
  assert.equal((await env.http(url, { actor: 'other-admin' })).status, 404);
  const range = await env.http(url, { actor: 'member', headers: { Range: 'bytes=0-11' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-type'), 'video/mp4');
  assert.equal(Buffer.from(await range.arrayBuffer()).subarray(4, 8).toString(), 'ftyp');
  assert.deepEqual((await (await env.http('/api/user/generations', { actor: 'member' })).json()).generations, []);

  const retry = jobs + '/' + created.id + '/retry', body = { requestId: randomUUID() };
  assert.equal((await env.http(retry, { actor: 'other-admin', method: 'POST', body })).status, 404);
  const repeated = await Promise.all([1, 2].map(() => env.http(retry, { actor: 'member', method: 'POST', body })));
  assert.deepEqual(repeated.map(response => response.status), [409, 409]);
  assert.equal(submissions.length, 1);
  assert.equal(downloads, 2);
  assert.equal((await env.http(url, { actor: 'member' })).status, 200);
});

test('同对话失败时保留原回复和片段，重启后不派发补片', { skip: skipWithoutFfmpeg }, async t => {
  const reply = '这段按原样做不出来。\n\n可以改为全覆盖的服装。';
  const env = await setup(t, (url, options) => {
    if (url.endsWith('/videos')) {
      assert.equal(JSON.parse(options.body).queueTimeout, 2);
      return Response.json({ id: 'continuity', continuation: { phase: 'queued' } });
    }
    if (url.endsWith('/videos/continuity')) return Response.json({ status: 'partial', muse_reply: reply,
      continuation: { phase: 'terminal', resumable: true },
      result: { clips: [{ index: 1, url: '/v1/media/continued-1.webm' }],
        missing: [{ index: 2, reason: 'generation_failed' }, { index: 3, reason: 'not_attempted' }] } });
    if (url.endsWith('/continued-1.webm')) return new Response(video);
    assert.fail('Unexpected request ' + url);
  }, { ffmpeg, segments: 6, recovery: true, continuation: true });
  await env.configure();
  const { job: started } = await env.submit(metadata({ duration: 30 }), true, 'member');
  const original = await env.until(started.id, 'partial', 'member');
  await env.restart();
  const persisted = await env.until(started.id, 'partial', 'member');
  assert.equal(persisted.continuation, true);
  assert.equal(persisted.canRetry, false);
  assert.equal(persisted.museReply, reply);
  assert.deepEqual(persisted.clips, original.clips);
  const retry = jobs + '/' + started.id + '/retry', body = { requestId: randomUUID() };
  assert.equal((await env.http(retry, { actor: 'member', method: 'POST', body })).status, 409);
  assert.equal(env.calls.some(url => url.endsWith('/resume')), false);
  assert.equal(env.calls.filter(url => url.endsWith('/continued-1.webm')).length, 1);
  assert.equal((await env.http(persisted.clips[0].url, { actor: 'member', headers: { Range: 'bytes=0-11' } })).status, 206);
});


test('同对话任务按引擎阶段等待，重启和轮询断连期间保持单任务限制', { skip: skipWithoutFfmpeg }, async t => {
  let phase = 'queued', queuedUntil, disconnected = false, outcome = null, submissions = 0;
  const env = await setup(t, (url, options) => {
    if (url.endsWith('/videos')) {
      submissions++;
      assert.equal(JSON.parse(options.body).queueTimeout, 1);
      queuedUntil = Date.now() + 90_000;
      return Response.json({ id: 'queued-continuity', continuation: { phase: 'queued', deadline: queuedUntil } });
    }
    assert.ok(url.endsWith('/videos/queued-continuity'));
    if (disconnected) throw new Error('engine restarting');
    return Response.json(outcome || { status: phase === 'queued' ? 'queued' : 'processing', progress: 20,
      continuation: { phase, deadline: queuedUntil } });
  }, { ffmpeg, segments: 6, recovery: true, continuation: true, waitMs: 25 });
  await env.configure();
  const { job: created } = await env.submit(metadata({ duration: 20 }));
  await env.until(created.id, 'queued');
  const originalClock = Date.now;
  Date.now = () => originalClock() + 45_000;
  try {
    await delay(80);
    assert.equal((await env.submit(metadata())).status, 429);
    phase = 'executing';
    await env.until(created.id, 'processing');
    disconnected = true;
    await env.restart();
    await delay(60);
    assert.equal((await env.submit(metadata())).status, 429);
    assert.equal(submissions, 1);
    disconnected = false;
    outcome = { status: 'failed', error: '原 Muse 对话已无法打开。', continuation: { phase: 'terminal', resumable: false },
      result: { clips: [], missing: [{ index: 1, reason: 'thread_unavailable' }, { index: 2, reason: 'not_attempted' }] } };
    for (let attempt = 0; attempt < 100; attempt++) {
      const { job } = await (await env.http(jobs + '/' + created.id)).json();
      if (job.status === 'failed') {
        assert.match(job.error, /原 Muse 对话/);
        assert.deepEqual(job.missing, outcome.result.missing);
        return;
      }
      await delay(20);
    }
    assert.fail('未同步引擎终态');
  } finally { Date.now = originalClock; }
});

test('长视频首次提交丢失响应时，Node 进程重启后按预分配的引擎编号继续查询', { skip: skipWithoutFfmpeg }, async t => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'luma-video-process-'));
  const calls = [];
  let upstreamId, outcome = false;
  const upstream = createServer(async (request, response) => {
    const send = (data, status = 200) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    calls.push(request.url);
    if (request.url === '/v1/models') return send({ data: [{ id: 'muse-video', video_segments_max: 6, video_timeline_continuation: true }] });
    if (request.url === '/v1/videos') {
      const parts = [];
      for await (const bytes of request) parts.push(bytes);
      upstreamId = JSON.parse(Buffer.concat(parts)).clientTaskId;
      return response.destroy();
    }
    if (upstreamId && request.url === '/v1/videos/' + upstreamId) {
      return outcome
        ? send({ status: 'failed', continuation: { phase: 'terminal', resumable: false },
            result: { clips: [], missing: [{ index: 1, reason: 'generation_failed' }, { index: 2, reason: 'not_attempted' }] } })
        : send({ status: 'processing', progress: 20, continuation: { phase: 'executing' } });
    }
    return send({ error: 'missing task' }, 404);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  t.after(async () => {
    await stop();
    await new Promise(done => upstream.close(done));
    await rm(storageRoot, { recursive: true, force: true });
  });
  async function launch(seed) {
    const script = `import { once } from 'node:events';
      import { createApp } from ${JSON.stringify(new URL('../server.mjs', import.meta.url).href)};
      const app = await createApp({ storageRoot: process.env.TEST_STORE, ffmpeg: process.env.TEST_FFMPEG, videoPollMs: 50 });
      let cookie;
      if (process.env.TEST_SEED === 'yes') {
        const user = await app.auth.upsertByEmail('video-process@fixture.test', { nickname: 'process' });
        cookie = 'luma' + '_session=' + (await app.auth.createSession(user.id)).token;
      }
      app.server.listen(0, '127.0.0.1');
      await once(app.server, 'listening');
      process.send({ port: app.server.address().port, cookie });`;
    child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TEST_STORE: storageRoot, TEST_FFMPEG: ffmpeg, TEST_SEED: seed ? 'yes' : 'no' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    return Promise.race([once(child, 'message').then(([value]) => value),
      once(child, 'exit').then(([code]) => { throw new Error('LumaVision test process exited ' + code); })]);
  }
  const first = await launch(true);
  let base = 'http://127.0.0.1:' + first.port;
  const http = (path, init = {}) => fetch(base + path, { ...init, headers: { ...init.headers, cookie: first.cookie } });
  const configured = await http(adminConfig, { method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, apiKey: key, baseUrl: `http://127.0.0.1:${upstream.address().port}/v1` }) });
  assert.equal(configured.status, 200);
  const form = new FormData();
  form.set('metadata', JSON.stringify(metadata({ duration: 20 })));
  const started = await http(jobs, { method: 'POST', body: form });
  assert.equal(started.status, 202);
  const { job: original } = await started.json();
  for (let attempt = 0; attempt < 100 && !upstreamId; attempt++) await delay(20);
  assert.match(upstreamId, /^task_[0-9a-f]{32}$/);
  await stop();
  const second = await launch(false);
  base = 'http://127.0.0.1:' + second.port;
  for (let attempt = 0; attempt < 100; attempt++) {
    const { job } = await (await http(jobs + '/' + original.id)).json();
    if (job.status === 'processing') { outcome = true; break; }
    await delay(20);
  }
  assert.equal(outcome, true);
  assert.equal(calls.filter(path => path === '/v1/videos').length, 1);
  assert.ok(calls.includes('/v1/videos/' + upstreamId));
});

test('取回原续拍任务期间可校正失效密钥，保护原任务和单任务位置', { skip: skipWithoutFfmpeg }, async t => {
  let engineKey = key;
  const env = await setup(t, url => url.endsWith('/videos')
    ? Response.json({ id: 'existing-continuation', continuation: { phase: 'queued' } })
    : Response.json({ status: 'processing', continuation: { phase: 'executing' } }),
  { ffmpeg, segments: 6, continuation: true, validKey: () => engineKey });
  await env.configure();
  const { job } = await env.submit(metadata({ duration: 20 }));
  await env.until(job.id, 'processing');
  assert.equal((await env.configure({ apiKey: 'another-key' })).status, 409);
  engineKey = 'rotated-offline-key';
  const before = env.calls.length;
  for (let i = 0; i < 50 && env.calls.length < before + 2; i++) await delay(15);
  assert.equal((await env.configure({ apiKey: 'wrong-key' })).status, 409);
  assert.equal((await env.configure({ apiKey: engineKey, baseUrl: 'http://127.0.0.1:19000/v1' })).status, 409);
  assert.equal((await env.configure({ apiKey: engineKey })).status, 200);
  assert.equal((await env.submit(metadata())).status, 429);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
});

test('引擎已校验的片段下载失败后，从原任务重新取回且不重新派发', { skip: skipWithoutFfmpeg }, async t => {
  const item = index => ({ index, url: '/v1/media/refetch-' + index + '.webm' });
  let mediaReady = false;
  const env = await setup(t, url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'refetch-batch', continuation: { phase: 'queued' } });
    if (url.endsWith('/videos/refetch-batch')) return Response.json({ status: 'partial', continuation: { phase: 'terminal', resumable: false },
      result: { clips: [item(1), item(2)], missing: [{ index: 3, reason: 'content_rejected' }] } });
    if (url.endsWith('/refetch-1.webm')) return new Response(video);
    if (url.endsWith('/refetch-2.webm')) return mediaReady ? new Response(Buffer.concat([video, Buffer.from([0])]))
      : new Response(null, { status: 404 });
    assert.fail('Unexpected request ' + url);
  }, { ffmpeg, segments: 6, continuation: true });
  await env.configure();
  const { job: started } = await env.submit(metadata({ duration: 30 }));
  const partial = await env.until(started.id, 'partial');
  assert.deepEqual(partial.clips.map(clip => clip.index), [1]);
  assert.equal(partial.canRetry, true);
  assert.equal(partial.refetch, true);
  mediaReady = true;
  const body = { requestId: randomUUID() };
  assert.equal((await env.http(jobs + '/' + started.id + '/retry', { method: 'POST', body })).status, 202);
  const recovered = await env.until(started.id, 'partial');
  assert.deepEqual(recovered.clips.map(clip => clip.index), [1, 2]);
  assert.deepEqual(recovered.missing, [{ index: 3, reason: 'content_rejected' }]);
  assert.equal(recovered.canRetry, false);
  assert.equal(env.calls.filter(url => url.endsWith('/videos') || url.endsWith('/resume')).length, 1);
  assert.equal(env.calls.filter(url => url.endsWith('/refetch-1.webm')).length, 1);
});

test('区分缺段超时和取回失败，只允许作者删除保留的片段', { skip: skipWithoutFfmpeg }, async t => {
  const input = metadata({ duration: 30 });
  const item = index => ({ index, url: '/v1/media/mix-' + index + '.webm' });
  const env = await setup(t, url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'mixed_failure' });
    if (url.endsWith('/videos/mixed_failure')) return Response.json({ status: 'partial', result: {
      clips: [item(1), item(3)], missing: [{ index: 2, reason: 'waiting_timeout' }],
    } });
    return url.endsWith('mix-1.webm') ? new Response(null, { status: 404 }) : new Response(video);
  }, { ffmpeg, segments: 6, recovery: true });
  await env.configure();
  const { job: created } = await env.submit(input, false, 'member');
  const partial = await env.until(created.id, 'partial', 'member');
  assert.deepEqual(partial.clips.map(clip => clip.index), [3]);
  assert.deepEqual(partial.missing, [{ index: 1, reason: 'download_failed' }, { index: 2, reason: 'waiting_timeout' }]);
  const url = partial.clips[0].url;
  assert.equal((await env.http(url, { actor: null })).status, 404);
  assert.equal((await env.http(jobs + '/' + created.id, { actor: 'other-admin', method: 'DELETE' })).status, 404);
  assert.equal((await env.http(jobs + '/' + created.id, { actor: 'member', method: 'DELETE' })).status, 200);
  assert.equal((await env.http(url, { actor: 'member' })).status, 404);
  assert.equal((await env.submit(input, false, 'member')).status, 409);
});

test('Muse 拒绝时保留已完成片段并停止补生成', { skip: skipWithoutFfmpeg }, async t => {
  for (const reason of ['content_rejected', 'model_refused', 'generation_failed']) await t.test(reason, async t => {
    const reply = '02 按原稿做不出来。\n\n服装说明'.repeat(25) + ` Bearer ${key}`;
    const env = await setup(t, url => {
      if (url.endsWith('/videos')) return Response.json({ id: 'review_result' });
      if (url.endsWith('/videos/review_result')) return Response.json({ status: 'partial', muse_reply: reply, result: {
        clips: [{ index: 1, url: '/v1/media/a.webm' }], missing: [{ index: 2, reason }, { index: 3, reason: 'not_attempted' }],
      } });
      return new Response(video);
    }, { ffmpeg, segments: 6, recovery: true });
    await env.configure();
    const { job: created } = await env.submit(metadata({ duration: 30 }));
    const job = await env.until(created.id, 'partial');
    assert.equal(job.clips[0].index, 1);
    assert.equal(job.missing[0].reason, reason);
    assert.equal(job.museReply, reply.replace(key, '[已隐藏]'));
    assert.equal(job.canRetry, false);
    assert.equal((await env.http(job.clips[0].url, { headers: { Range: 'bytes=0-11' } })).status, 206);
    assert.equal((await env.http(jobs + '/' + job.id + '/retry', { method: 'POST', body: { requestId: randomUUID() } })).status, 409);
    assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
  });
});

test('管理员可配置视频，参考图和特殊比例送往 Muse，成片私有且可投稿', async t => {
  let submission;
  const env = await setup(t, async (url, options) => {
    if (url.endsWith('/videos')) {
      submission = JSON.parse(options.body);
      return Response.json({ id: 'task_fixture', status: 'queued', progress: 10 });
    }
    if (url.endsWith('/videos/task_fixture')) return Response.json({ status: 'completed', url: '/v1/media/result.webm' });
    assert.equal(url, 'http://127.0.0.1:18610/v1/media/result.webm');
    return new Response(video);
  });
  assert.equal((await env.http(adminConfig, { actor: 'member' })).status, 403);
  assert.equal((await (await env.http(adminConfig)).json()).baseUrl, 'http://127.0.0.1:18610/v1');
  assert.equal((await env.submit(metadata(), false, null)).status, 401);
  assert.equal((await env.http(jobs, { actor: null })).status, 401);
  assert.equal((await env.submit(metadata(), false, 'member')).status, 503);
  const creatorConfig = () => env.http('/api/generation/config', { actor: 'member' }).then(response => response.json());
  assert.equal((await creatorConfig()).videoAvailable, false);
  assert.equal((await env.configure({ baseUrl: 'http://example.com/v1' })).status, 400);
  const config = await env.configure();
  assert.equal(config.status, 200);
  assert.equal((await config.text()).includes(key), false);
  const options = await creatorConfig();
  assert.equal(options.videoAvailable, true);
  assert.equal(JSON.stringify(options).includes(key), false);
  assert.equal((await env.http('/api/admin/video-generation-test', { method: 'POST', body: {} })).status, 200);
  const input = metadata();
  const accepted = await env.submit(input, true);
  assert.equal(accepted.status, 202);
  const done = await env.until(accepted.job.id, 'succeeded');
  assert.equal((await env.http(jobs + '/' + done.id, { method: 'DELETE' })).status, 409);
  assert.equal((await env.submit(input, true)).job.id, accepted.job.id);
  assert.equal((await env.submit({ ...input, duration: 10 }, true)).status, 409);
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
  assert.equal(submission.model, 'muse-video');
  assert.equal(submission.size, '4:3');
  assert.equal(submission.duration, 5);
  assert.match(submission.extra, /4:3/);
  assert.match(submission.images[0], /^data:image\/jpeg;base64,/);

  const { generations: [record] } = await (await env.http('/api/user/generations')).json();
  assert.equal(record.id, done.generationId);
  assert.equal(record.type, 'video');
  assert.equal(record.media[0].mime, 'video/webm');
  assert.equal((await env.http(record.media[0].url, { actor: 'member' })).status, 404);
  const range = await env.http(record.media[0].url, { headers: { Range: 'bytes=0-15' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), video.subarray(0, 16));

  const body = new FormData();
  body.set('metadata', JSON.stringify({ ...input, id: 'work-' + randomUUID(), revision: 0, type: 'video', model: 'Muse Video', intent: 'submit', generationId: record.id, media: [{ existing: record.media[0].id }] }));
  const result = await env.http('/api/works', { method: 'POST', body });
  assert.equal(result.status, 200, await result.clone().text());
  const { work } = await result.json();
  assert.equal(work.type, 'video');
  assert.equal(work.modelId, 'muse-video');
  assert.equal(work.generationId, record.id);
  assert.equal((await env.http('/api/generations/' + record.id, { method: 'DELETE' })).status, 409);
  body.set('metadata', JSON.stringify({ ...input, requestId: randomUUID(), id: work.id, revision: work.revision, type: 'video',
    model: 'Kling', intent: 'submit', media: [{ existing: work.media[0].id }] }));
  const edit = await env.http('/api/works', { method: 'POST', body });
  assert.equal(edit.status, 200);
  assert.equal((await edit.json()).work.model, 'Muse Video');
});

test('重启后继续查询已接收的视频任务，关闭开关仍可保存成片', async t => {
  const legacyBase = 'http://127.0.0.1:8787/v1';
  let ready = false;
  const env = await setup(t, async url => {
    assert.ok(url.startsWith(legacyBase + '/'));
    if (url.endsWith('/videos')) return Response.json({ id: 'task_resume' });
    if (url.endsWith('/videos/task_resume')) return Response.json(ready ? { status: 'completed', result: { url: 'http://127.0.0.1:18610/v1/media/result.webm' } } : { status: 'processing', progress: 15 });
    return new Response(video);
  });
  await env.configure({ baseUrl: legacyBase, enabled: true, apiKey: key });
  const { job } = await env.submit(metadata({ ratio: '9:16', duration: 8 }), false, 'member');
  assert.equal(job.ratio, '9:16');
  assert.equal(job.duration, 8);
  const processing = await env.until(job.id, 'processing', 'member');
  assert.equal(processing.progress, 15);
  assert.equal((await env.http(jobs + '/' + job.id)).status, 404);
  assert.deepEqual((await (await env.http(jobs)).json()).jobs, []);
  assert.equal((await env.submit(metadata())).status, 429);
  assert.equal((await env.configure({ enabled: false })).status, 200);
  await env.restart();
  assert.equal((await (await env.http(adminConfig)).json()).baseUrl, legacyBase);
  const { jobs: [restored] } = await (await env.http(jobs, { actor: 'member' })).json();
  assert.equal(restored.id, job.id);
  assert.equal(restored.ratio, '9:16');
  assert.equal(restored.duration, 8);
  assert.equal(restored.model, 'Muse Video');
  assert.equal(restored.category, '自然风光');
  assert.equal(restored.created, job.created);
  assert.equal(restored.progress, 15);
  ready = true;
  await env.until(job.id, 'succeeded', 'member');
  assert.equal(env.calls.filter(url => url.endsWith('/videos')).length, 1);
  assert.equal((await env.submit(metadata())).status, 503);
});

test('停机超过查询期限时仍保存已完成的任务，并重试临时下载失败', async t => {
  let ready = false, downloads = 0;
  const env = await setup(t, async url => {
    if (url.endsWith('/videos')) return Response.json({ id: 'task_long_restart' });
    if (url.endsWith('/videos/task_long_restart')) return Response.json(ready ? { status: 'completed', url: '/v1/media/result.webm' } : { status: 'processing' });
    if (++downloads === 1) return new Response('temporary', { status: 503 });
    return new Response(video);
  }, { waitMs: 400 });
  await env.configure();
  const { job } = await env.submit(metadata());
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
  await env.configure();
  const input = metadata();
  const { job } = await env.submit(input, true);
  await env.until(job.id, 'submitting');
  const path = jobs + '/' + job.id;
  assert.equal((await env.http(path, { method: 'DELETE' })).status, 409);
  await env.restart();
  const unknown = await env.until(job.id, 'submission_unknown');
  assert.match(unknown.error, /先在 Muse 检查/);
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

test('作者可删除已明确失败的 Muse 视频任务', async t => {
  const env = await setup(t, async () => Response.json({ error: '离线测试拒绝' }, { status: 400 }));
  await env.configure();
  const { job } = await env.submit(metadata(), false, 'member');
  await env.until(job.id, 'failed', 'member');
  assert.equal((await env.http(jobs + '/' + job.id, { method: 'DELETE', actor: 'member' })).status, 200);
  assert.deepEqual((await (await env.http(jobs, { actor: 'member' })).json()).jobs, []);
});

test('五种画幅均发送给 Muse，上游中断与无效成片显示失败', async t => {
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
  await env.configure();
  for (const [ratio, duration] of [['16:9', 5], ['9:16', 6], ['1:1', 8], ['4:3', 10], ['3:4', 5]]) {
    const { job } = await env.submit(metadata({ ratio, duration }));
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
    const { job } = await env.submit(metadata());
    assert.match((await env.until(job.id, 'failed')).error, message);
  }
  assert.deepEqual((await (await env.http('/api/user/generations')).json()).generations, []);
});
