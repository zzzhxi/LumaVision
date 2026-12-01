import { mkdir, readFile, writeFile, rename, unlink, readdir, copyFile, open, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { HttpError, identify, limits } from './storage.mjs';
import { readBounded, redact, upstreamDetail } from './generation-service.mjs';
import { createVideoComposer } from './video-compose.mjs';

const model = 'muse-video', modelName = 'Muse Video';
const defaultBaseUrl = 'http://127.0.0.1:18610/v1';
const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4'];
const durations = [5, 6, 8, 10];
const longDurations = [20, 30, 40, 50, 60];
const referenceLimit = 28 * 1024 ** 2;
const downloadWindow = 120_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const active = new Set(['accepted', 'submitting', 'queued', 'processing', 'saving', 'combining']);
const removable = new Set(['failed', 'partial', 'timed_out', 'submission_unknown']);
const batchReasons = new Set(['generation_failed', 'waiting_timeout', 'download_failed', 'content_rejected', 'model_refused',
  'submission_unknown', 'not_attempted', 'thread_unavailable', 'queue_timeout']);
const canRefetch = job => job.continuation === true && Array.isArray(job.upstreamMissing) && Object.entries(job.clipIssues || {}).some(([index, reason]) =>
  reason === 'download_failed' && !job.upstreamMissing.includes(Number(index)));
const canRepair = job => removable.has(job.status) && canRefetch(job);
const assert = (valid, message, status = 400) => { if (!valid) throw new HttpError(status, message); };
const remove = path => unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
const segmentNumbers = job => Array.from({ length: job.duration / 10 }, (_, index) => index + 1);
const hasSavedClips = job => job.clipHashes?.some(Boolean);
const keepClips = job => active.has(job.status) || job.status === 'partial' ||
  (job.status === 'submission_unknown' && hasSavedClips(job));

async function writeJson(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally { await remove(temp); }
}

function normalizeSettings(input, current) {
  assert(input && typeof input === 'object', '视频配置不正确。');
  assert(input.baseUrl === undefined || typeof input.baseUrl === 'string', '视频服务地址不正确。');
  const baseUrl = (input.baseUrl ?? current.baseUrl).trim().replace(/\/+$/, '');
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  assert(url && ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', '[::1]'].includes(url.hostname)
    && url.pathname === '/v1' && !url.username && !url.password && !url.search && !url.hash,
  '视频服务地址必须是指向本机的 /v1 URL。');
  assert(input.apiKey === undefined || typeof input.apiKey === 'string', 'API Key 不正确。');
  assert(input.enabled === undefined || typeof input.enabled === 'boolean', '启用状态不正确。');
  const supplied = (input.apiKey || '').trim().replace(/^Bearer\s+/i, '').trim();
  const apiKey = input.clearKey === true ? '' : supplied || current.apiKey;
  assert(apiKey.length <= 4096 && /^[\x21-\x7e]*$/.test(apiKey), 'API Key 不正确。');
  return { baseUrl: url.origin + '/v1', apiKey, enabled: input.enabled ?? current.enabled };
}

function field(value, max, label) {
  assert(typeof value === 'string' && value.trim() && value.trim().length <= max, label + '不正确。');
  return value.trim();
}

function mediaPath(value) {
  assert(typeof value === 'string' && URL.canParse(value, defaultBaseUrl), 'Muse 未提供可读取的成片地址。', 502);
  const url = new URL(value, defaultBaseUrl);
  assert(['http:', 'https:'].includes(url.protocol) && /^\/v1\/media\/[A-Za-z0-9_-]+\.(mp4|webm)$/i.test(url.pathname),
    'Muse 返回的成片地址不受支持。', 502);
  return url.pathname.slice(3);
}

export function createVideoGeneration(storageRoot, generations, { fetchImpl = fetch, pollMs = 5000, waitMs = 15 * 60_000, ffmpeg } = {}) {
  const directory = join(storageRoot, 'video-jobs'), configPath = join(storageRoot, 'video-generation-config.json');
  const jobs = new Map(), lifetime = new AbortController();
  const composer = createVideoComposer(ffmpeg, lifetime.signal);
  let config = { baseUrl: defaultBaseUrl, apiKey: '', enabled: false };
  let queue = Promise.resolve(), advancing = false, timer;
  const jobPath = job => join(directory, job.id + '.json');
  const refPath = (job, index) => join(directory, job.id + '-ref-' + index);
  const clipPath = (job, index) => join(directory, job.id + '-clip-' + index);
  const outputPath = job => join(directory, job.id + '.part.mp4');
  const current = () => [...jobs.values()].find(job => active.has(job.status));
  const settings = () => ({ baseUrl: config.baseUrl, enabled: config.enabled, hasApiKey: !!config.apiKey, available: config.enabled && !!config.apiKey });
  const view = job => ({ id: job.id, title: job.title, model: job.model, category: job.category, ratio: job.ratio, duration: job.duration,
    status: job.status, progress: job.progress, created: job.created,
    generationId: job.status === 'succeeded' ? job.generationId : null, error: job.error || null,
    museReply: job.museReply || null,
    ...(job.duration > 10 ? {
      clips: keepClips(job) ? segmentNumbers(job).filter(index => job.clipHashes?.[index - 1] && job.clipFormats?.[index - 1])
        .map(index => ({ index, url: `/generation-media/${job.id}-clip-${index}` })) : [],
      missing: segmentNumbers(job).filter(index => job.clipIssues?.[index])
        .map(index => ({ index, reason: job.clipIssues[index] })),
      ...(job.continuation ? { continuation: true, phase: job.phase, dispatchDeadline: job.dispatchDeadline } : {}),
      canRetry: canRepair(job) && settings().available, ...(canRefetch(job) ? { refetch: true } : {}),
    } : {}) });

  function ownedJob(id, authorId) {
    const job = jobs.get(id);
    assert(job?.authorId === authorId && job.status !== 'deleted', '视频任务不存在。', 404);
    return job;
  }

  function serial(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  async function update(job, fields) {
    const next = { ...job, ...fields };
    await writeJson(jobPath(next), next);
    jobs.set(next.id, next);
    return next;
  }

  async function clearReferences(job) {
    await Promise.all(job.references.map((_, index) => remove(refPath(job, index))));
  }

  async function clearClips(job) {
    if (!job.clips) return;
    await Promise.all(job.clips.map((_, index) => remove(clipPath(job, index))));
    await remove(outputPath(job));
  }

  async function finish(job, status, error = '') {
    const next = await update(job, { status, error, progress: status === 'succeeded' ? 100 : job.progress });
    if (status !== 'partial') await clearReferences(next);
    if (!keepClips(next)) await clearClips(next);
  }

  const failAttempt = (job, error) => finish(job, (job.retryIndices || job.continuation) && hasSavedClips(job) ? 'partial' : 'failed', error);

  const ready = (async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try { config = normalizeSettings(JSON.parse(await readFile(configPath, 'utf8')), config); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取视频配置，请检查 video-generation-config.json。'); }
    const files = await readdir(directory);
    for (const name of files) {
      if (!/^video-[0-9a-f-]{36}\.json$/.test(name)) continue;
      const job = JSON.parse(await readFile(join(directory, name), 'utf8'));
      jobs.set(job.id, job);
      if (job.status === 'submitting' && !job.clientTaskId) await finish(job, 'submission_unknown', '提交结果待确认，请先在 Muse 检查是否已接收任务。');
      else if (job.status !== 'accepted' && job.status !== 'deleted' && job.status !== 'partial'
          && !(job.duration > 10 && active.has(job.status))) await clearReferences(job);
    }
    for (const name of files) {
      const staged = /^(video-[0-9a-f-]{36})(?:-ref-[0-3]|\.part|\.json\.[0-9a-f-]{36}\.tmp)$/.exec(name);
      const batch = /^(video-[0-9a-f-]{36})(?:-clip-[0-5](\.part)?|\.part\.mp4)$/.exec(name);
      if (staged && (/\.tmp$|\.part$/.test(name) || !jobs.has(staged[1]) || jobs.get(staged[1]).status === 'deleted')) {
        await remove(join(directory, name));
      }
      if (batch && (batch[2] || name.endsWith('.part.mp4') || !keepClips(jobs.get(batch[1]) || {}))) {
        await remove(join(directory, name));
      }
    }
  })();

  async function request(path, snapshot, timeout, payload) {
    return fetchImpl(snapshot.baseUrl + path, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + snapshot.apiKey, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]), redirect: 'error'
    });
  }

  async function json(path, snapshot, timeout, payload) {
    const response = await request(path, snapshot, timeout, payload);
    const bytes = await readBounded(response, 1024 ** 2, 'Muse');
    if (!response.ok) throw new HttpError(response.status, redact(upstreamDetail(bytes), snapshot.apiKey) || 'Muse 请求失败（HTTP ' + response.status + '）。');
    try { return JSON.parse(bytes); }
    catch { throw new HttpError(502, 'Muse 返回了无效的任务响应。'); }
  }

  async function noteAuthFailure(job, error) {
    if (!job.authBlocked && [401, 403].includes(error.status)) await update(job, { authBlocked: true });
  }

  async function videoCapabilities(snapshot) {
    if (!snapshot.enabled || !snapshot.apiKey) return {};
    try {
      const data = await json('/models', snapshot, 3000);
      const entry = Array.isArray(data?.data) && data.data.find(item => item?.id === model);
      const max = entry?.video_segments_max;
      if (Number.isInteger(max) && max >= 2 && await composer.available()) return { max, recovery: entry.video_segment_recovery === true,
        continuation: entry.video_timeline_continuation === true };
    } catch { return {}; }
    return {};
  }

  async function downloadMedia(media, path, snapshot, deadline) {
    const response = await request(media, snapshot, Math.min(60_000, Math.max(1_000, deadline - Date.now())));
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status, 'Muse 成片下载失败（HTTP ' + response.status + '）。');
    }
    const reader = response.body?.getReader();
    assert(reader, 'Muse 没有返回成片。', 502);
    let handle, size = 0;
    const hash = createHash('sha256');
    try {
      assert(Number(response.headers.get('content-length') || 0) <= limits.video, '生成视频超过 100 MiB。', 413);
      handle = await open(path, 'w', 0o600);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        assert(size <= limits.video, '生成视频超过 100 MiB。', 413);
        hash.update(value);
        await handle.writeFile(value);
      }
      await handle.close();
      handle = null;
      lifetime.signal.throwIfAborted();
      return { path, size, hash: hash.digest('hex') };
    } finally {
      await reader.cancel().catch(() => {});
      await handle?.close();
    }
  }

  async function saveMedia(job, snapshot) {
    if (await generations.get(job.generationId)) return;
    const path = join(directory, job.id + '.part');
    try {
      await generations.recordVideo(job, await downloadMedia(job.mediaPath, path, snapshot, job.downloadUntil));
    } finally { await remove(path); }
  }

  async function fileHash(path) {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    return hash.digest('hex');
  }

  async function detectClipFormat(path) {
    const handle = await open(path, 'r');
    const prefix = Buffer.alloc(256);
    try {
      const { bytesRead } = await handle.read(prefix);
      const format = identify(prefix.subarray(0, bytesRead));
      assert(format?.type === 'video', 'Muse 返回了无效的视频片段。', 422);
      return format.mime;
    } finally { await handle.close(); }
  }

  async function saveClips(job, snapshot) {
    const hashes = [...(job.clipHashes || [])], formats = [...(job.clipFormats || [])];
    const sources = [...job.clips], issues = { ...job.clipIssues };
    let retryPending = false;
    for (const [index, media] of job.clips.entries()) {
      if (!media) continue;
      const path = clipPath(job, index), partial = path + '.part';
      let hash;
      if (hashes[index]) {
        try { hash = await fileHash(path); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (!hash || hash !== hashes[index]) {
        const previous = hashes[index];
        hashes[index] = null;
        formats[index] = null;
        let file, format;
        try {
          try {
            file = await downloadMedia(media, partial, snapshot, job.downloadUntil);
            format = await detectClipFormat(partial);
            assert(!hashes.includes(file.hash), 'Muse 返回了重复视频片段。', 422);
          } catch (error) {
            if (lifetime.signal.aborted) return;
            const permanent = error instanceof HttpError && error.status < 500 && error.status !== 429;
            if (permanent || Date.now() >= job.downloadUntil) {
              issues[index + 1] = 'download_failed';
              sources[index] = null;
            } else retryPending = true;
            if (previous || !sources[index]) {
              job = await update(job, { clips: [...sources], clipHashes: [...hashes], clipFormats: [...formats], clipIssues: { ...issues } });
              await remove(path);
            }
            continue;
          }
          await rename(partial, path);
        } finally { await remove(partial); }
        hashes[index] = file.hash;
        formats[index] = format;
        delete issues[index + 1];
        job = await update(job, { clips: [...sources], clipHashes: [...hashes], clipFormats: [...formats], clipIssues: { ...issues } });
      } else if (!formats[index]) {
        formats[index] = await detectClipFormat(path);
        job = await update(job, { clipFormats: [...formats] });
      }
    }
    if (retryPending) return;
    if (segmentNumbers(job).every(index => hashes[index - 1])) {
      await update(job, { status: 'combining', progress: 98 });
    } else if (hashes.some(Boolean)) {
      const uncertain = job.continuation && Object.values(job.clipIssues).includes('submission_unknown');
      await finish(job, uncertain ? 'submission_unknown' : 'partial', job.error);
    } else {
      const reasons = Object.values(job.clipIssues || {});
      const timedOut = reasons.includes('waiting_timeout') || reasons.includes('queue_timeout');
      const uncertain = job.continuation && reasons.includes('submission_unknown');
      await finish(job, uncertain ? 'submission_unknown' : timedOut ? 'timed_out' : 'failed', job.error);
    }
  }

  async function receiveBatch(job, status, result, fields = {}) {
    const expected = (!job.continuation && job.retryIndices) || segmentNumbers(job);
    const clips = result?.clips, missing = result?.missing;
    assert(Array.isArray(clips) && (status === 'completed' ? clips.length === expected.length
      : Array.isArray(missing) && missing.length > 0 && clips.length + missing.length === expected.length),
    'Muse 返回的片段数量不完整。', 502);
    const sources = job.clips?.slice() || segmentNumbers(job).map(() => null);
    const issues = { ...job.clipIssues }, seen = new Set();
    for (const item of [...clips, ...(status === 'completed' ? [] : missing)]) {
      const index = item?.index;
      assert(expected.includes(index) && !seen.has(index), 'Muse 返回的片段编号重复或无效。', 502);
      seen.add(index);
      if (clips.includes(item)) {
        const path = mediaPath(item.url);
        assert(!sources.some((source, offset) => source === path && (!job.continuation || offset !== index - 1)),
          'Muse 返回了重复视频片段。', 502);
        if (job.continuation && job.clipHashes?.[index - 1]) {
          assert(sources[index - 1] === path, 'Muse 已校验片段的地址发生变化。', 502);
        }
        sources[index - 1] = path;
        delete issues[index];
      } else {
        assert(batchReasons.has(item.reason), 'Muse 返回的缺段状态不正确。', 502);
        issues[index] = item.reason;
      }
    }
    await update(job, { ...fields, status: 'saving', progress: 95, clips: sources, clipIssues: issues,
      ...(job.continuation ? { upstreamMissing: (missing || []).map(item => item.index) } : {}),
      downloadUntil: Date.now() + Math.max(1, clips.length) * 60_000 });
  }

  async function advance(job, snapshot) {
    if (job.status === 'accepted') {
      const payload = { model, prompt: job.prompt, size: job.ratio, duration: job.duration };
      const tracking = {};
      if (job.duration > 10) {
        payload.duration = 10;
        payload.segmentCount = job.duration / 10;
        payload.timeout = Math.max(1, Math.floor(waitMs / 1000));
        if (job.continuationSupported && !job.retryIndices) {
          payload.queueTimeout = Math.min(900, payload.timeout);
          tracking.clientTaskId = 'task_' + job.id.slice('video-'.length).replaceAll('-', '');
          tracking.queueDeadline = Date.now() + payload.queueTimeout * 1000;
          Object.assign(payload, tracking);
        }
        if (job.retryIndices) payload.segmentIndices = job.retryIndices;
      }
      if (!['16:9', '9:16'].includes(job.ratio)) payload.extra = '画面宽高比为 ' + job.ratio;
      if (job.references.length) payload.images = await Promise.all(job.references.map(async (mime, index) =>
        'data:' + mime + ';base64,' + (await readFile(refPath(job, index))).toString('base64')));
      job = await update(job, { status: 'submitting', deadline: Date.now() + waitMs, ...tracking });
      try {
        const result = await json('/videos', snapshot, 60_000, payload);
        lifetime.signal.throwIfAborted();
        const id = result?.id || result?.task_id;
        assert(typeof id === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(id) && !id.includes(snapshot.apiKey), 'Muse 未返回可查询的任务编号。', 502);
        job = await bindUpstream(job, id, result.continuation);
      } catch (error) {
        if (lifetime.signal.aborted) return;
        if (error instanceof HttpError && error.status < 500) await failAttempt(job, error.message);
        else if (!job.clientTaskId) await finish(job, 'submission_unknown', '提交结果待确认，请先在 Muse 检查是否已接收任务。');
        return;
      }
      if (job.duration <= 10) await clearReferences(job);
      return;
    }
    if (job.status === 'submitting') {
      try {
        const data = await json('/videos/' + job.clientTaskId, snapshot, 15_000);
        lifetime.signal.throwIfAborted();
        await bindUpstream(job, job.clientTaskId, data.continuation);
      } catch (error) {
        if (!lifetime.signal.aborted && error.status === 404 && Date.now() >= job.queueDeadline) {
          await finish(job, 'timed_out', 'Muse 排队时限内未接收该任务。');
        } else if (!lifetime.signal.aborted) await noteAuthFailure(job, error);
      }
      return;
    }
    if (job.status === 'saving') {
      try {
        if (job.clips) { await saveClips(job, snapshot); return; }
        await saveMedia(job, snapshot);
      }
      catch (error) {
        if (lifetime.signal.aborted) return;
        const permanent = error instanceof HttpError && error.status < 500 && error.status !== 429;
        if (permanent || Date.now() >= job.downloadUntil) {
          const message = error instanceof HttpError ? redact(error.message, snapshot.apiKey) : '无法保存 Muse 成片。';
          if (job.continuation) await failAttempt(job, message);
          else await finish(job, 'failed', message);
        }
        return;
      }
      if (!lifetime.signal.aborted) await finish(job, 'succeeded');
      return;
    }
    if (job.status === 'combining') {
      const path = outputPath(job);
      try {
        if (!await generations.get(job.generationId)) {
          const paths = job.clips.map((_, index) => clipPath(job, index));
          for (const [index, clip] of paths.entries()) {
            assert(await fileHash(clip) === job.clipHashes[index], '暂存片段校验失败。', 422);
          }
          const { size, duration } = await composer.compose(paths, path, job.ratio, job.duration);
          lifetime.signal.throwIfAborted();
          await generations.recordVideo(job, { path, size, hash: await fileHash(path), actualDuration: duration });
        }
      } catch (error) {
        if (!lifetime.signal.aborted) {
          const message = error instanceof HttpError ? error.message : '无法保存合成视频。';
          if (job.continuation) await failAttempt(job, message);
          else await finish(job, 'failed', message);
        }
        return;
      }
      if (!lifetime.signal.aborted) await finish(job, 'succeeded');
      return;
    }
    let data;
    try { data = await json('/videos/' + job.upstreamId, snapshot, 15_000); }
    catch (error) {
      if (lifetime.signal.aborted) return;
      if (job.continuation) {
        if (error.status === 404) await finish(job, 'submission_unknown', 'Muse 已找不到原视频任务，请核对原对话。');
        else await noteAuthFailure(job, error);
        return;
      }
      if (job.duration > 10 && (error.status === 404 || Date.now() >= job.deadline)) {
        await finish(job, 'submission_unknown', '无法确认 Muse 多段任务的结果，请先在 Muse 查看任务状态。');
      } else if (error instanceof HttpError && error.status < 500 && error.status !== 429) await failAttempt(job, error.message);
      else if (Date.now() >= job.deadline) await finish(job, 'failed', '等待 Muse 生成超时，请先在 Muse 查看任务状态。');
      return;
    }
    if (lifetime.signal.aborted) return;
    const status = data?.status;
    const continuation = job.continuation ? data?.continuation : undefined;
    if (job.resumeRequest && continuation?.requestId !== job.resumeRequest.requestId) {
      try { await json('/videos/' + job.upstreamId + '/resume', snapshot, 15_000, job.resumeRequest); }
      catch (error) {
        if (lifetime.signal.aborted) return;
        if (error instanceof HttpError && [400, 404, 409, 422].includes(error.status)) {
          await update(job, { status: 'partial', error: error.message, phase: 'terminal', resumeRequest: null,
            resumable: continuation?.resumable === true });
        } else await noteAuthFailure(job, error);
      }
      return;
    }
    const fields = continuation ? { phase: continuation.phase, dispatchDeadline: continuation.deadline,
      resumable: continuation.resumable === true, resumeRequest: null, authBlocked: false } : {};
    const upstreamError = () => redact(upstreamDetail(Buffer.from(JSON.stringify(data.error || data.detail || ''))), snapshot.apiKey);
    const museReply = typeof data.muse_reply === 'string' ? redact(data.muse_reply.trim(), snapshot.apiKey, 8000) : '';
    const batchResult = status === 'completed' || status === 'partial' || (status === 'failed' && Array.isArray(data.result?.missing));
    if (job.duration > 10 && batchResult) {
      try { await receiveBatch(job, status, data.result, { ...fields, error: upstreamError(), museReply }); }
      catch (error) {
        if (!(error instanceof HttpError)) throw error;
        await failAttempt(job, error.message);
      }
    } else if (status === 'completed') {
      let path;
      try { path = mediaPath(data.url || data.result?.url || data.video?.url); }
      catch (error) { await finish(job, 'failed', error.message); return; }
      await update(job, { status: 'saving', progress: 95, mediaPath: path, downloadUntil: Date.now() + downloadWindow });
    } else if (['failed', 'canceled', 'cancelled'].includes(status)) {
      const uncertain = job.duration > 10 && ['interrupted', 'submission_unknown'].includes(data.error_code);
      const error = upstreamError() || 'Muse 生成失败。';
      if (museReply) job = await update(job, { museReply });
      if (uncertain) await finish(job, 'submission_unknown', error);
      else await failAttempt(job, error);
    } else if (job.continuation) {
      const nextStatus = status === 'queued' ? 'queued' : 'processing';
      const progress = Math.min(94, Math.max(job.progress, Number(data.progress) || 0));
      if (job.status !== nextStatus || job.progress !== progress || job.resumeRequest || job.authBlocked || fields.phase !== job.phase
          || fields.dispatchDeadline !== job.dispatchDeadline) await update(job, { ...fields, status: nextStatus, progress });
    } else if (Date.now() >= job.deadline) {
      await finish(job, job.duration > 10 ? 'submission_unknown' : 'failed', '等待 Muse 生成超时，请先在 Muse 查看任务状态。');
    } else if (status === 'processing') {
      const progress = Math.min(94, Math.max(job.progress, Number(data.progress) || 0));
      if (job.status !== status || job.progress !== progress) await update(job, { status, progress });
    }
  }

  function bindUpstream(job, id, descriptor) {
    const pollGrace = job.duration > 10 ? 30_000 : 0;
    return update(job, { status: 'queued', upstreamId: id, progress: 10, deadline: Date.now() + waitMs + pollGrace, authBlocked: false,
      ...(job.duration > 10 && descriptor ? { continuation: true, phase: descriptor.phase, dispatchDeadline: descriptor.deadline } : {}) });
  }

  async function tick() {
    const job = current();
    if (!job || advancing || lifetime.signal.aborted) return;
    advancing = true;
    const snapshot = config;
    try { await advance(job, snapshot); }
    catch (error) {
      if (!lifetime.signal.aborted) {
        console.error('Video job storage failed:', job.id, error.code || error.name);
        if (jobs.get(job.id)?.status === 'accepted') await failAttempt(job, '无法读取视频任务的参考图。')
          .catch(failure => console.error('Video job update failed:', job.id, failure.code || failure.name));
        else if (jobs.get(job.id)?.status === 'submitting' && !jobs.get(job.id).clientTaskId) await finish(job, 'submission_unknown', '提交结果待确认，请先在 Muse 检查是否已接收任务。')
          .catch(failure => console.error('Video job update failed:', job.id, failure.code || failure.name));
      }
    } finally { advancing = false; }
  }

  return {
    museAdminConnection() { return config.apiKey ? { baseUrl: config.baseUrl, apiKey: config.apiKey } : null; },
    ready, settings,
    async durations() {
      const { max = 0 } = await videoCapabilities(config);
      return [...durations, ...longDurations.filter(seconds => seconds / 10 <= max)];
    },
    start() { timer = setInterval(() => void tick(), pollMs); timer.unref(); void tick(); },
    close() { clearInterval(timer); lifetime.abort(); },
    async configure(input) {
      return serial(async () => {
        const next = normalizeSettings(input, config);
        const running = current();
        if (running) {
          assert(next.baseUrl === config.baseUrl, '任务进行中，请稍后再修改视频服务地址。', 409);
          if (next.apiKey !== config.apiKey) {
            assert(running.authBlocked && next.apiKey, '任务进行中，请稍后再修改视频服务密钥。', 409);
            const data = await json('/models', next, 3500).catch(() => null);
            assert(Array.isArray(data?.data) && data.data.some(item => item?.id === model), '无法用新密钥连接原 Muse 视频服务。', 409);
          }
        }
        assert(!next.enabled || next.apiKey, '请先填写 API Key。');
        await writeJson(configPath, next);
        config = next;
        return settings();
      });
    },
    async test(input) {
      const snapshot = normalizeSettings(input, config);
      assert(snapshot.apiKey, '请先填写 API Key。');
      let data;
      try { data = await json('/models', snapshot, 10_000); }
      catch (error) { throw new HttpError(502, error instanceof HttpError ? error.message : '无法连接 Muse 视频服务。'); }
      assert(Array.isArray(data?.data) && data.data.some(item => item?.id === model), 'Muse 模型列表中未找到 muse-video。', 502);
      return { model };
    },
    async submit(input, files, author) {
      assert(input && typeof input === 'object' && typeof input.requestId === 'string' && uuid.test(input.requestId), '请求编号不正确。');
      const ratio = input.ratio ?? '16:9', duration = input.duration ?? 5;
      assert(ratios.includes(ratio) && (durations.includes(duration) || longDurations.includes(duration)),
        '视频画幅或时长不受支持。');
      const params = { title: input.title ? field(input.title, 70, '创作名称') : '未命名创作', prompt: field(input.prompt, 8000, '提示词'),
        category: field(input.category, 30, '风格分类'), ratio, duration };
      assert(files.length <= 4, '最多添加 4 张参考图。');
      assert(files.reduce((size, file) => size + file.size, 0) <= referenceLimit, '视频参考图合计不能超过 28 MiB。', 413);
      const references = [];
      for (const file of files) {
        assert(file.size > 0 && file.size <= limits.image, '视频参考图单张不能超过 20 MiB。', 413);
        const handle = await open(file.tempPath, 'r');
        const bytes = Buffer.alloc(Math.min(file.size, 256));
        try { await handle.read(bytes); } finally { await handle.close(); }
        const format = identify(bytes);
        assert(format?.type === 'image' && (!file.type || file.type === format.mime || file.type === 'application/octet-stream'), '参考图必须是有效的 JPEG、PNG、WebP 或 GIF。', 415);
        references.push(format.mime);
      }
      const requestHash = createHash('sha256').update(JSON.stringify([params, files.map(file => file.hash)])).digest('hex');
      return serial(async () => {
        const previous = [...jobs.values()].find(job => job.authorId === author.id && job.requestId === input.requestId);
        if (previous) {
          assert(previous.status !== 'deleted', '这条视频任务已删除，请先在 Muse 核对原请求。', 409);
          assert(previous.requestHash === requestHash, '相同请求编号的参数不一致。', 409);
          return view(previous);
        }
        assert(settings().available, '管理员尚未启用视频服务。', 503);
        assert(!current(), '已有视频任务进行中，请等待完成。', 429);
        const capabilities = duration > 10 ? await videoCapabilities(config) : {};
        if (duration > 10) assert(capabilities.max >= duration / 10, '当前 Muse 引擎或 FFmpeg 暂不支持所选长视频时长。', 503);
        const job = { id: 'video-' + randomUUID(), generationId: 'generation-' + randomUUID(), requestId: input.requestId, requestHash,
          authorId: author.id, author: author.nickname, model: modelName, modelId: model, ...params, references,
          status: 'accepted', progress: 0, created: Date.now(), ...(capabilities.continuation ? { continuationSupported: true } : {}) };
        try {
          for (const [index, file] of files.entries()) await copyFile(file.tempPath, refPath(job, index));
          await update(job, {});
        } catch (error) {
          await clearReferences(job);
          throw error;
        }
        void tick();
        return view(job);
      });
    },
    list(authorId) {
      return [...jobs.values()].filter(job => job.authorId === authorId && job.status !== 'succeeded' && job.status !== 'deleted')
        .sort((a, b) => b.created - a.created).slice(0, 20).map(view);
    },
    get(id, authorId) {
      return view(ownedJob(id, authorId));
    },
    retry(id, authorId, requestId) {
      return serial(async () => {
        const job = ownedJob(id, authorId);
        assert(typeof requestId === 'string' && uuid.test(requestId), '请求编号不正确。');
        if (job.retryRequests?.includes(requestId)) return view(job);
        assert(canRepair(job), '该视频任务没有可重新取回的片段。', 409);
        assert(!current(), '已有视频任务进行中，请等待完成。', 429);
        assert(settings().available, 'Muse 视频未启用。', 503);
        const next = await update(job, { status: 'queued', phase: 'recovering', dispatchDeadline: null,
          resumeRequest: null, progress: 0, retryRequests: [...(job.retryRequests || []), requestId] });
        void tick();
        return view(next);
      });
    },
    async clip(id, index, authorId) {
      const job = ownedJob(id, authorId), offset = index - 1;
      const mime = job.clipFormats?.[offset];
      assert(keepClips(job) && job.clipHashes?.[offset] && mime, '视频片段不存在。', 404);
      const path = clipPath(job, offset);
      const size = (await stat(path).catch(error => {
        if (error.code === 'ENOENT') throw new HttpError(404, '视频片段不存在。');
        throw error;
      })).size;
      return { path, mime, size };
    },
    remove(id, authorId) {
      return serial(async () => {
        const job = ownedJob(id, authorId);
        assert(removable.has(job.status), '只能删除已经结束且没有完整成片的视频任务。', 409);
        // 保留原请求编号，防止网络重试重复派发。
        const deleted = { id, authorId, requestId: job.requestId, status: 'deleted' };
        await writeJson(jobPath(job), deleted);
        jobs.set(id, deleted);
        await clearReferences(job);
        await clearClips(job);
        return { deleted: id };
      });
    }
  };
}
