import { mkdir, readFile, writeFile, unlink, readdir, copyFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { renameWithRetry } from './write-lock.mjs';
import { HttpError, identify, limits } from './storage.mjs';
import { readBounded, redact, upstreamDetail } from './generation-service.mjs';
import { maxReferenceLimit, sourceConnection, videoModel } from './generation-sources.mjs';

const referenceLimit = 28 * 1024 ** 2;
const downloadWindow = 120_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const active = new Set(['accepted', 'submitting', 'queued', 'processing', 'saving']);
const assert = (valid, message, status = 400) => { if (!valid) throw new HttpError(status, message); };
const remove = path => unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });

async function writeJson(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await renameWithRetry(temp, path);
  } finally { await remove(temp); }
}

function field(value, max, label) {
  assert(typeof value === 'string' && value.trim() && value.trim().length <= max, label + '不正确。');
  return value.trim();
}

function mediaPath(value, snapshot) {
  assert(typeof value === 'string' && URL.canParse(value, snapshot.baseUrl), '视频来源未提供可读取的成片地址。', 502);
  const url = new URL(value, snapshot.baseUrl);
  const source = new URL(snapshot.baseUrl);
  assert(['http:', 'https:'].includes(url.protocol) && url.origin === source.origin && !url.username && !url.password && !url.search && !url.hash
    && /^\/v1\/media\/[A-Za-z0-9_-]+\.(mp4|webm)$/i.test(url.pathname),
  '视频来源返回的成片地址不受支持。', 502);
  return url.pathname.slice(3);
}

export function createVideoGeneration(storageRoot, generations, { fetchImpl = fetch, pollMs = 5000, waitMs = 15 * 60_000, access, scheduler, sources } = {}) {
  const directory = join(storageRoot, 'video-jobs');
  const jobs = new Map(), lifetime = new AbortController();
  let queue = Promise.resolve(), timer;
  const polling = new Map(), leases = new Map();
  const jobPath = job => join(directory, job.id + '.json');
  const refPath = (job, index) => join(directory, job.id + '-ref-' + index);
  const unknownMessage = '提交结果待确认，请先在来源服务检查是否已接收任务。';
  const current = () => [...jobs.values()].find(job => active.has(job.status));
  const view = job => ({ id: job.id, title: job.title, model: job.model, category: job.category, ratio: job.ratio, duration: job.duration,
    status: job.status, progress: job.progress, created: job.created,
    generationId: job.status === 'succeeded' ? job.generationId : null, error: job.error || null });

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

  const cleanupRetry = new Map();
  function releaseLease(id) {
    leases.get(id)?.();
    leases.delete(id);
  }

  async function settleTerminalQuota(job) {
    const reserved = await access.lookupJob(job.authorId, job.quotaJobId);
    if (reserved?.status === 'pending') {
      await access.settle(job.authorId, 'video', job.quotaJobId, job.status === 'succeeded' ? 1 : 0);
    }
  }

  async function cleanupTerminal(job) {
    if (jobs.get(job.id)?.status === 'deleted') return;
    const settleQuota = access && job.quotaJobId && job.status !== 'submission_unknown';
    // 两步互不阻塞，均可重放。只有全部完成后才清除恢复标记。
    const results = await Promise.allSettled([
      clearReferences(job),
      settleQuota ? settleTerminalQuota(job) : undefined
    ]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    await update(job, { cleanupPending: false, ...(settleQuota ? { quotaJobId: null, quotaSettled: true } : {}) });
    cleanupRetry.delete(job.id);
  }

  function retryCleanup(job) {
    return serial(() => cleanupTerminal(job)).catch(error => {
      cleanupRetry.set(job.id, Date.now() + Math.max(250, pollMs));
      console.error('视频任务清理待重试', job.id, error.code || error.name);
    });
  }

  async function finish(job, status, error = '') {
    const terminal = {
      ...job, status, error, progress: status === 'succeeded' ? 100 : job.progress,
      sourceSnapshot: job.sourceSnapshot ? { baseUrl: job.sourceSnapshot.baseUrl, type: job.sourceSnapshot.type } : undefined,
      cleanupPending: true,
      ...(access && job.quotaJobId && status !== 'submission_unknown' ? { quotaSettled: false } : {})
    };
    // 先让终态可以恢复，再释放执行槽。首次结算完成前不向轮询方宣告结束。
    await writeJson(jobPath(job), terminal);
    releaseLease(job.id);
    await retryCleanup(terminal);
    if (jobs.get(job.id) === job) jobs.set(job.id, terminal);
  }

  const ready = (async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const files = await readdir(directory);
    for (const name of files) {
      if (!/^video-[0-9a-f-]{36}\.json$/.test(name)) continue;
      let job = JSON.parse(await readFile(join(directory, name), 'utf8'));
      jobs.set(job.id, job);
      if (job.status === 'deleted') continue;
      const legacyMuse = !job.sourceSnapshot || job.sourceType === 'muse' || job.sourceSnapshot.type === 'muse';
      if (legacyMuse && (active.has(job.status) || job.status === 'submission_unknown')) {
        const record = job.generationId && await generations.get(job.generationId);
        if (record) {
          await finish(job, 'succeeded');
        } else if (job.status === 'accepted' && !job.upstreamId) {
          await finish(job, 'failed', '任务尚未派发，Muse 独立引擎已移除，请改用「Muse 对话」。');
        } else if (job.status !== 'submission_unknown') {
          const reason = job.upstreamId
            ? '旧 Muse 任务已提交。请在原引擎核对成片后处理站内预占额度。'
            : '旧 Muse 任务提交结果待确认。请在原引擎核对接收情况后处理站内预占额度。';
          await finish(job, 'submission_unknown', reason);
        }
        continue;
      }
      if (job.cleanupPending && !active.has(job.status)) {
        await retryCleanup(job);
        continue;
      }
      if (job.status === 'submitting') {
        await finish(job, 'submission_unknown', unknownMessage);
        continue;
      }
      else if (job.status !== 'accepted' && job.status !== 'deleted') await clearReferences(job);
      if (job.status !== 'deleted' && job.quotaEnforced === true && job.quotaSettled === false) {
        const record = await generations.get(job.generationId);
        if (record) { await finish(job, 'succeeded'); continue; }
        else if (!active.has(job.status) && job.status !== 'submission_unknown') await finish(job, job.status, job.error || '');
        else if (active.has(job.status) && access) job.quotaJobId ??= job.id;
      }
      if (['queued', 'processing', 'saving'].includes(job.status) && !leases.has(job.id) && scheduler) {
        const lease = scheduler.restore('video', job.id, job.authorId);
        if (lease) leases.set(job.id, lease);
      }
    }
    for (const name of files) {
      const staged = /^(video-[0-9a-f-]{36})(?:-ref-\d+|\.part|\.json\.[0-9a-f-]{36}\.tmp)$/.exec(name);
      if (staged && (/\.tmp$|\.part$/.test(name) || !jobs.has(staged[1]))) await remove(join(directory, name));
    }
  })();

  async function request(path, snapshot, timeout, payload) {
    const response = await fetchImpl(snapshot.baseUrl + path, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + snapshot.apiKey, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]), redirect: 'error'
    });
    return response;
  }

  async function json(path, snapshot, timeout, payload) {
    const response = await request(path, snapshot, timeout, payload);
    const bytes = await readBounded(response, 1024 ** 2, '视频来源');
    if (!response.ok) throw new HttpError(response.status, redact(upstreamDetail(bytes), snapshot.apiKey) || '视频来源请求失败（HTTP ' + response.status + '）。');
    try { return JSON.parse(bytes); }
    catch { throw new HttpError(502, '视频来源返回了无效的任务响应。'); }
  }

  async function saveMedia(job, snapshot) {
    const existing = await generations.get(job.generationId);
    if (existing) return;
    const response = await request(job.mediaPath, snapshot, Math.min(60_000, Math.max(1_000, job.downloadUntil - Date.now())));
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status, '视频成片下载失败（HTTP ' + response.status + '）。');
    }
    const reader = response.body?.getReader();
    assert(reader, '视频来源没有返回成片。', 502);
    const path = join(directory, job.id + '.part');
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
      await generations.recordVideo(job, { path, size, hash: hash.digest('hex') });
    } finally {
      await reader.cancel().catch(() => {});
      await handle?.close();
      await remove(path);
    }
  }

  async function advance(job, snapshot) {
    if (job.status === 'accepted') {
      const payload = { model: job.modelId, prompt: job.prompt, size: job.ratio, duration: job.duration };
      if (!['16:9', '9:16'].includes(job.ratio)) payload.extra = '画面宽高比为 ' + job.ratio;
      if (job.references.length) payload.images = await Promise.all(job.references.map(async (mime, index) =>
        'data:' + mime + ';base64,' + (await readFile(refPath(job, index))).toString('base64')));
      // A restored task file alone cannot authorize a new upstream submission.
      if (access || job.quotaEnforced) {
        const reserved = await access?.lookupJob(job.authorId, job.id);
        if (reserved?.status !== 'pending' || reserved.kind !== 'video' || reserved.amount !== 1 ||
            reserved.userId !== job.authorId || reserved.jobId !== job.id ||
            (job.quotaJobId && job.quotaJobId !== job.id) ||
            (reserved.category && reserved.category !== job.model)) {
          job.quotaJobId = null; // Never settle a different reservation during terminal cleanup.
          await finish(job, 'failed', '视频预占已结束或与任务不一致，请核对额度后重新生成。');
          return;
        }
        job.quotaJobId = job.id;
      }
      job = await update(job, { status: 'submitting', deadline: Date.now() + waitMs });
      try {
        const result = await json('/videos', snapshot, 60_000, payload);
        lifetime.signal.throwIfAborted();
        const id = result?.id || result?.task_id;
        assert(typeof id === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(id) && !id.includes(snapshot.apiKey), '视频来源未返回可查询的任务编号。', 502);
        job = await update(job, { status: 'queued', upstreamId: id, progress: 10, deadline: Date.now() + waitMs });
      } catch (error) {
        if (lifetime.signal.aborted) return;
        if (error instanceof HttpError && error.status < 500) await finish(job, 'failed', error.message);
        else await finish(job, 'submission_unknown', unknownMessage);
        return;
      }
      await clearReferences(job);
      return;
    }
    if (job.status === 'saving') {
      try { await saveMedia(job, snapshot); }
      catch (error) {
        if (lifetime.signal.aborted) return;
        const permanent = error instanceof HttpError && error.status < 500 && error.status !== 429;
        if (permanent || Date.now() >= job.downloadUntil) {
          await finish(job, 'failed', error instanceof HttpError ? redact(error.message, snapshot.apiKey) : '无法保存视频成片。');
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
      if (error instanceof HttpError && error.status < 500 && error.status !== 429) await finish(job, 'failed', error.message);
      else if (Date.now() >= job.deadline) await finish(job, 'failed', '等待视频生成超时，请先在来源服务查看任务状态。');
      return;
    }
    if (lifetime.signal.aborted) return;
    const status = data?.status;
    if (status === 'completed') {
      let path;
      try { path = mediaPath(data.url || data.result?.url || data.video?.url, snapshot); }
      catch (error) { await finish(job, 'failed', error.message); return; }
      await update(job, { status: 'saving', progress: 95, mediaPath: path, downloadUntil: Date.now() + downloadWindow });
    } else if (['failed', 'canceled', 'cancelled'].includes(status)) {
      await finish(job, 'failed', redact(upstreamDetail(Buffer.from(JSON.stringify(data.error || data.detail || ''))), snapshot.apiKey) || '视频生成失败。');
    } else if (Date.now() >= job.deadline) {
      await finish(job, 'failed', '等待视频生成超时，请先在来源服务查看任务状态。');
    } else if (status === 'processing') {
      const progress = Math.min(94, Math.max(job.progress, Number(data.progress) || 0));
      if (job.status !== status || job.progress !== progress) await update(job, { status, progress });
    }
  }

  async function tick() {
    if (lifetime.signal.aborted) return;
    for (const job of jobs.values()) {
      if (polling.has(job.id)) continue;
      if (!active.has(job.status)) {
        if (job.cleanupPending && !(cleanupRetry.get(job.id) > Date.now())) {
          polling.set(job.id, true);
          void retryCleanup(job).finally(() => polling.delete(job.id));
        }
        continue;
      }
      if ((job.status === 'accepted' || ['queued', 'processing', 'saving'].includes(job.status)) && !leases.has(job.id)) {
        if (scheduler) {
          try { leases.set(job.id, scheduler.acquire('video', job.authorId, job.id)); }
          catch { continue; }
        }
      }
      if (!scheduler || leases.has(job.id)) {
        polling.set(job.id, true);
        void advance(job, job.sourceSnapshot).catch(error => {
          if (lifetime.signal.aborted) return;
          console.error('Video job failed:', job.id, error.code || error.name);
          const currentJob = jobs.get(job.id);
          if (currentJob?.status === 'accepted') {
            return finish(currentJob, 'failed', '无法读取视频任务的参考图。')
              .catch(failure => console.error('Video job update failed:', job.id, failure.code || failure.name));
          }
          if (currentJob?.status === 'submitting') {
            return finish(currentJob, 'submission_unknown', unknownMessage)
              .catch(failure => console.error('Video job update failed:', job.id, failure.code || failure.name));
          }
        }).finally(() => polling.delete(job.id));
      }
    }
  }
  function listPage(authorId, requestedPage = 1) {
    const running = [], history = [];
    for (const job of jobs.values()) {
      if (job.authorId !== authorId || ['succeeded', 'deleted'].includes(job.status)) continue;
      (active.has(job.status) ? running : history).push(job);
    }
    const newest = (a, b) => b.created - a.created || b.id.localeCompare(a.id);
    const size = 20;
    const historyPages = Math.max(1, Math.ceil(history.length / size));
    const historyPage = Math.min(requestedPage, historyPages);
    const start = (historyPage - 1) * size;
    return {
      jobs: running.concat(history.sort(newest).slice(start, start + size)).sort(newest).map(view),
      historyPage, historyPages
    };
  }

  return {
    ready,
    async catalogue() { return sources.public('video'); },
    async adminSources() { return sources.admin('video'); },
    async saveSource(input, id) { return sources.save(input, id); },
    async removeSource(id) { assert(![...jobs.values()].some(job => job.sourceId === id && active.has(job.status)), '来源仍有活动任务，不能删除。', 409); return sources.remove(id); },
    async testSource(input) {
      const previous = input?.id ? await sources.get(input.id) : null;
      const candidate = sourceConnection({ ...input, kind: 'video' }, previous);
      assert(candidate.apiKey, '请先填写 API Key。');
      let data;
      try { data = await json('/models', candidate, 10_000); }
      catch (error) { throw new HttpError(502, error instanceof HttpError ? error.message : '无法连接视频来源。'); }
      assert(Array.isArray(data?.data), '模型列表格式不正确。', 502);
      return { models: data.data.filter(item => typeof item?.id === 'string' && item.id.trim() && item.id.length <= 200)
        .map(item => videoModel({ id: item.id, name: item.id.slice(0, 40), category: item.id.slice(0, 30) })) };
    },
    start() { timer = setInterval(() => void tick(), pollMs); timer.unref(); void tick(); },
    close() { clearInterval(timer); lifetime.abort(); },
    async submit(input, files, author) {
      assert(input && typeof input === 'object' && typeof input.requestId === 'string' && uuid.test(input.requestId), '请求编号不正确。');
      const ratio = input.ratio ?? '16:9', duration = input.duration ?? 5;
      assert(typeof input.modelId === 'string', '请从模型列表选择视频模型。');
      const selected = await sources.resolve(input.modelId, 'video');
      assert(selected, '视频模型不存在、已停用或不可用，请重新选择。');
      assert(selected.model.ratios.includes(ratio) && selected.model.durations.includes(duration), '视频画幅或时长不受支持。');
      assert(!files.length || selected.model.references && files.length <= selected.model.maxReferences, '视频参考图数量超出模型限制。');
      const params = { title: input.title ? field(input.title, 70, '创作名称') : '未命名创作', prompt: field(input.prompt, 2000, '提示词'),
        category: field(input.category, 30, '风格分类'), ratio, duration };
      // 参考图上限以模型配置为准，这里只保留上传总量与单张体积限制。
      assert(files.length <= maxReferenceLimit, `最多添加 ${maxReferenceLimit} 张参考图。`);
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
      const requestHash = createHash('sha256').update(JSON.stringify([
        params,
        selected.source.id,
        selected.model.id,
        files.map(file => file.hash)
      ])).digest('hex');
      return serial(async () => {
        const previous = [...jobs.values()].find(job => job.authorId === author.id && job.requestId === input.requestId);
        if (previous) {
          assert(previous.status !== 'deleted', '这条视频任务已删除，请先在来源服务核对原请求。', 409);
          assert(previous.requestHash === requestHash, '相同请求编号的参数不一致。', 409);
          return view(previous);
        }
        assert(!current() || scheduler, '已有视频任务进行中，请等待完成。', 429);
        const job = { id: 'video-' + randomUUID(), generationId: 'generation-' + randomUUID(), requestId: input.requestId, requestHash,
          ...(access ? { quotaEnforced: true, quotaSettled: false } : {}),
          authorId: author.id, author: author.nickname, model: selected.model.category,
          modelId: selected.model.id, modelAlias: selected.model.name,
          sourceId: selected.source.id, sourceName: selected.source.name,
          sourceType: selected.source.type, sourceSnapshot: { baseUrl: selected.source.baseUrl, apiKey: selected.source.apiKey, type: selected.source.type },
          capabilities: selected.model, ...params, references, status: 'accepted', progress: 0, created: Date.now() };
        try {
          if (access) {
            await access.reserve(author.id, 'video', 1, job.id, { category: job.model });
            job.quotaJobId = job.id;
            job.quotaSettled = true;
          }
          for (const [index, file] of files.entries()) await copyFile(file.tempPath, refPath(job, index));
          await update(job, job.quotaJobId ? { quotaJobId: job.quotaJobId, quotaSettled: true } : {});
        } catch (error) {
          await clearReferences(job);
          if (access) {
            const reserved = await access.lookupJob(author.id, job.id);
            if (reserved) await access.settle(author.id, 'video', job.id, 0);
          }
          throw error;
        }
        void tick();
        return view(job);
      });
    },
    listPage,
    list(authorId) { return listPage(authorId).jobs; },
    get(id, authorId) {
      return view(ownedJob(id, authorId));
    },
    remove(id, authorId) {
      return serial(async () => {
        const job = ownedJob(id, authorId);
        assert(job.status === 'failed' || job.status === 'submission_unknown', '只能删除失败或提交结果待确认的视频任务。', 409);
        if (access && job.quotaJobId && job.status === 'failed') {
          await access.settle(authorId, 'video', job.quotaJobId, 0);
          await update(job, { quotaJobId: null, quotaSettled: true });
        }
        leases.get(id)?.();
        leases.delete(id);
        await clearReferences(job);
        // 保留原请求编号，防止网络重试重复派发。
        const deleted = { id, authorId, requestId: job.requestId, status: 'deleted' };
        await writeJson(jobPath(job), deleted);
        jobs.set(id, deleted);
        cleanupRetry.delete(id);
        return { deleted: id };
      });
    }
  };
}
