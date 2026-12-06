import { mkdir, readFile, writeFile, rename, unlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, identify, limits } from './storage.mjs';
import { imageModel, legacySources, modelKey, sourceConnection } from './generation-sources.mjs';

const defaultBaseUrl = 'http://127.0.0.1:38650/v1';
const defaultModelCategory = 'GPT Image';
const museModel = { id: 'muse-image', name: 'Muse Image', category: 'Muse Image', maxCount: 1 };
const defaultMuse = { baseUrl: 'http://127.0.0.1:18610/v1', apiKey: '', enabled: false };
const requestIdRule = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const jobNameRule = /^generation-[0-9a-f-]{36}\.json$/;
const assert = (ok, message, status = 400) => { if (!ok) throw new HttpError(status, message); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonError = error => ({ message: error.message, status: error.status });

function generationId(authorId, requestId) {
  assert(typeof requestId === 'string' && requestIdRule.test(requestId), '请求编号不正确。');
  const hex = hash(authorId + ':' + requestId).slice(0, 32);
  return 'generation-' + [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function requiredText(value, max, name) {
  assert(typeof value === 'string' && value.trim() && value.length <= max, name + '不正确。');
  return value.trim();
}

function serviceUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new HttpError(400, 'Base URL 不正确。'); }
  assert(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash,
    'Base URL 只支持不含账号、查询参数的 HTTP/HTTPS 地址。');
  return url.href.replace(/\/+$/, '');
}

function serviceKey(input, previous) {
  assert(input.apiKey === undefined || typeof input.apiKey === 'string', 'API Key 不正确。');
  const supplied = (input.apiKey || '').trim().replace(/^Bearer\s+/i, '').trim();
  const apiKey = input.clearKey === true ? '' : supplied || previous;
  assert(apiKey.length <= 4096 && !/[\r\n]/.test(apiKey), 'API Key 不正确。');
  return apiKey;
}

function normalizeMuse(input, previous) {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'Muse 生图配置不正确。');
  const baseUrl = serviceUrl(input.baseUrl ?? previous.baseUrl);
  const url = new URL(baseUrl);
  assert(['127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/v1', 'Muse 生图地址必须是指向本机的 /v1 URL。');
  assert(input.enabled === undefined || typeof input.enabled === 'boolean', 'Muse 生图启用状态不正确。');
  const apiKey = serviceKey(input, previous.apiKey);
  assert(!apiKey || /^[\x21-\x7e]+$/.test(apiKey), 'Muse 生图 API Key 不正确。');
  return { baseUrl, apiKey, enabled: input.enabled ?? previous.enabled };
}

function normalizeConfig(input, previous) {
  assert(input && typeof input === 'object', '生图配置不正确。');
  const baseUrl = serviceUrl(input.baseUrl ?? previous.baseUrl);
  const apiKey = serviceKey(input, previous.apiKey);
  const models = input.models ?? previous.models;
  assert(Array.isArray(models) && models.length <= 50, '最多启用 50 个模型。');
  const normalized = models.map(model => {
    const id = requiredText(model?.id, 200, '模型 ID');
    const name = requiredText(model.name || id.slice(0, 40), 40, '模型名称');
    const category = requiredText(model.category || defaultModelCategory, 30, '模型分类');
    return { id, name, category };
  });
  assert(new Set(normalized.map(model => model.id)).size === normalized.length, '模型 ID 不能重复。');
  const defaultModel = input.defaultModel ?? previous.defaultModel;
  assert(typeof defaultModel === 'string' && (!normalized.length ? !defaultModel : normalized.some(model => model.id === defaultModel)), '请选择已启用的默认模型。');
  const muse = input.muse === undefined ? previous.muse : normalizeMuse(input.muse, previous.muse);
  if (muse.enabled) {
    assert(muse.apiKey, '请先填写 Muse 生图 API Key。');
    assert(!normalized.some(model => model.id === museModel.id), '请先取消通用生图服务中已启用的 muse-image 模型。');
  }
  return { baseUrl, apiKey, models: normalized, defaultModel, muse };
}

async function removeFile(path) {
  await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

async function writePrivate(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try { await rename(temp, path); break; }
      catch (error) {
        if (!['EPERM', 'EBUSY'].includes(error.code) || attempt === 9) throw error;
        await delay(10 * (attempt + 1));
      }
    }
  } finally { await removeFile(temp); }
}

export function redact(value, key) {
  return String(value || '').split(key || '\0').join('[已隐藏]').replace(/Bearer\s+[^\s"<>]+/gi, 'Bearer [已隐藏]').slice(0, 300);
}

export async function readBounded(response, max, service = '生图服务') {
  assert(Number(response.headers.get('content-length') || 0) <= max, service + '返回内容过大。', 502);
  const reader = response.body?.getReader();
  assert(reader, service + '没有返回内容。', 502);
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      assert(size <= max, service + '返回内容过大。', 502);
      chunks.push(Buffer.from(part.value));
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks);
}

function ratioFor(width, height) {
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a}`;
}

function messageFrom(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) { for (const item of value) { const text = messageFrom(item); if (text) return text; } return ''; }
  if (!value || typeof value !== 'object') return '';
  for (const key of ['message', 'msg', 'text', 'content', 'detail', 'description', 'reason', 'error']) {
    const text = messageFrom(value[key]);
    if (text) return text;
  }
  return '';
}

export function upstreamDetail(bytes) {
  const raw = bytes.toString('utf8').trim();
  if (!raw) return '';
  try { return messageFrom(JSON.parse(raw)); }
  catch {
    if (raw.startsWith('<')) return '';
    return raw.split('\n').map(line => line.trim()).find(Boolean) || '';
  }
}

export function createGenerationService(storageRoot, generations, {
  fetchImpl = fetch,
  timeoutMs = 240000,
  musePollMs = 3000,
  access,
  scheduler,
  sources
} = {}) {
  const path = join(storageRoot, 'generation-config.json');
  const legacyMusePath = join(storageRoot, 'muse-image-job.json');
  const taskDirectory = join(storageRoot, 'image-tasks');
  const legacyMuseDirectory = join(storageRoot, 'muse-image-jobs');
  const legacyImageDirectory = join(storageRoot, 'image-jobs');
  const lifetime = new AbortController();
  let config = { baseUrl: defaultBaseUrl, apiKey: '', models: [], defaultModel: '', muse: defaultMuse };
  let configQueue = Promise.resolve();
  let taskQueue = Promise.resolve();
  const jobs = new Map();
  const leases = new Map();
  const running = new Set();
  const writes = new Map();
  let resumeTimer = null;

  const taskPath = id => join(taskDirectory, id + '.json');
  const serialized = operation => {
    const result = configQueue.then(operation);
    configQueue = result.catch(() => {});
    return result;
  };
  const serializedTask = operation => {
    const result = taskQueue.then(operation);
    taskQueue = result.catch(() => {});
    return result;
  };

  async function persist(job) {
    const previous = writes.get(job.id) || Promise.resolve();
    const writing = previous.catch(() => {}).then(async () => {
      await mkdir(taskDirectory, { recursive: true, mode: 0o700 });
      const { acceptance, ...saved } = job;
      await writePrivate(taskPath(job.id), saved);
    });
    writes.set(job.id, writing);
    try { await writing; }
    finally { if (writes.get(job.id) === writing) writes.delete(job.id); }
  }

  function publicJob(job) {
    const status = job.error ? (job.status === 'submission_unknown' ? 'submission_unknown' : 'failed') : job.status;
    return { job: {
      id: job.id,
      requestId: job.record.requestId,
      status,
      ...(job.error ? { error: job.error.message } : {})
    } };
  }

  function releaseLease(job) {
    leases.get(job.id)?.();
    leases.delete(job.id);
  }

  function drainQueue() {
    for (const queued of [...jobs.values()]) void resume(queued);
  }

  function updateJob(job, fields) {
    Object.assign(job, fields);
    return persist(job);
  }

  async function upstream(url, options, key, max, signal) {
    let response, bytes;
    try {
      response = await fetchImpl(url, { ...options, redirect: 'error', signal });
      bytes = await readBounded(response, response.ok ? max : 65536);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const failure = new HttpError(signal.aborted ? 504 : 502, signal.aborted ? '生图服务请求超时，请先检查生成记录，避免重复生成。' : '无法连接生图服务，请检查服务地址和运行状态。');
      failure.retryable = true;
      throw failure;
    }
    if (!response.ok) {
      const detail = redact(upstreamDetail(bytes), key);
      const message = response.status === 401 || response.status === 403 ? '生图服务密钥无效或无权限，请联系管理员。'
        : response.status === 429 ? '生图服务请求受限，请稍后再试。' + (detail ? detail : '')
        : '生图服务拒绝请求（HTTP ' + response.status + '）' + (detail ? '：' + detail : '。');
      const failure = new HttpError(response.status === 401 || response.status === 403 || response.status >= 500 ? 502 : response.status, message);
      failure.retryable = response.status === 429 || response.status >= 500;
      failure.definitive = true;
      throw failure;
    }
    return { response, bytes };
  }

  function parseJson(bytes) {
    try { return JSON.parse(bytes.toString()); }
    catch { const error = new HttpError(502, '生图服务返回的 JSON 无法解析。'); error.definitive = true; throw error; }
  }

  function taskSignal(ms) {
    return AbortSignal.any([lifetime.signal, AbortSignal.timeout(ms)]);
  }

  function imageFile(image, index) {
    const format = identify(image);
    if (image.length > limits.image || format?.type !== 'image') {
      const error = new HttpError(502, '生成结果不是有效图片，或超过 20 MB。');
      error.definitive = true;
      throw error;
    }
    return new File([image], `生成图片-${index + 1}.${format.ext}`, { type: format.mime });
  }

  function restoreReferences(job) {
    return (job.references || []).map(reference => ({
      bytes: Buffer.from(reference.data, 'base64'),
      format: { mime: reference.mime, ext: reference.ext || 'jpg' }
    }));
  }

  async function saveRecord(job, files) {
    const record = await generations.record(job.record, files, job.author);
    if (access) await settleOnce(job, record.media.length);
    return record;
  }

  async function settleOnce(job, actual) {
    const reserved = await access.lookupJob(job.author.id, job.id);
    // 只结算仍在预占的任务；已结算或已释放的账本保持原状，避免重复结算冲突。
    if (reserved?.status === 'pending') await access.settle(job.author.id, 'image', job.id, actual);
  }

  async function completeFromRecord(job, record) {
    if (access) await settleOnce(job, record.media.length);
    job.status = 'completed';
    job.error = null;
    job.references = [];
    await persist(job);
    releaseLease(job);
    jobs.delete(job.id);
    drainQueue();
  }

  async function finish(job, error = null) {
    if (error) {
      job.error = error instanceof HttpError ? jsonError(error) : { message: '无法保存生成图片。', status: 500 };
      job.status = error.definitive ? 'failed' : 'submission_unknown';
      if (access && error.definitive) await settleOnce(job, 0);
      if (job.status === 'failed') job.references = [];
    } else {
      job.status = 'completed';
      job.error = null;
      job.references = [];
    }
    await persist(job);
    releaseLease(job);
    if (job.status === 'completed') jobs.delete(job.id);
    drainQueue();
  }

  async function runMuse(job) {
    const snapshot = job.sourceSnapshot;
    const headers = { Authorization: 'Bearer ' + snapshot.apiKey };
    const read = async (url, max, timeout) => {
      const retryUntil = Date.now() + 15 * 60_000;
      while (true) {
        try { return await upstream(url, { headers }, snapshot.apiKey, max, taskSignal(timeout)); }
        catch (error) {
          const remaining = retryUntil - Date.now();
          if (!error.retryable || remaining <= 0 || lifetime.signal.aborted) throw error;
          await delay(Math.min(musePollMs, remaining), undefined, { signal: lifetime.signal, ref: false });
        }
      }
    };
    while (true) {
      const { bytes } = await read(snapshot.baseUrl + '/images/tasks/' + job.upstreamId, 128 * 1024, 15000);
      const result = parseJson(bytes);
      if (result.status === 'completed') {
        const output = result.data?.[0]?.url || result.result?.url || result.url;
        const url = typeof output === 'string' && URL.canParse(output, snapshot.baseUrl) ? new URL(output, snapshot.baseUrl) : null;
        assert(url && ['http:', 'https:'].includes(url.protocol) && /^\/v1\/media\/[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp|gif)$/i.test(url.pathname),
          'Muse 未返回可读取的图片地址。', 502);
        const { bytes: image } = await read(new URL(url.pathname, snapshot.baseUrl), limits.image, 30000);
        lifetime.signal.throwIfAborted();
        await saveRecord(job, [imageFile(image, 0)]);
        return;
      }
      if (['failed', 'canceled', 'cancelled'].includes(result.status)) {
        const error = new HttpError(502, redact(messageFrom(result.error || result.detail), snapshot.apiKey) || 'Muse 生图失败。');
        error.definitive = true;
        throw error;
      }
      assert(['queued', 'processing'].includes(result.status), 'Muse 返回的图片任务状态不正确。', 502);
      job.status = result.status;
      await persist(job);
      await delay(musePollMs, undefined, { signal: lifetime.signal, ref: false });
    }
  }

  async function submitMuse(job) {
    const params = job.record;
    const references = restoreReferences(job);
    const ratio = params.ratio;
    job.status = 'submitting';
    await persist(job);
    const body = JSON.stringify({ model: job.modelId, prompt: params.prompt + (params.negative ? '\n\n不希望出现：\n' + params.negative : ''), n: 1,
      aspect_ratio: ratio, response_format: 'url',
      ...(references.length ? { images: references.map(reference => `data:${reference.format.mime};base64,${reference.bytes.toString('base64')}`) } : {}) });
    const { bytes } = await upstream(job.sourceSnapshot.baseUrl + '/images/tasks', { method: 'POST', body,
      headers: { Authorization: 'Bearer ' + job.sourceSnapshot.apiKey, 'Content-Type': 'application/json', 'Idempotency-Key': job.id } },
    job.sourceSnapshot.apiKey, 65536, taskSignal(45000));
    const { id: upstreamId } = parseJson(bytes);
    assert(typeof upstreamId === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(upstreamId), 'Muse 未返回可查询的图片任务编号。', 502);
    job.upstreamId = upstreamId;
    job.record.providerResultId = upstreamId.includes(job.sourceSnapshot.apiKey) ? null : upstreamId;
    job.status = 'queued';
    job.error = null;
    await persist(job);
  }

  async function runOpenAi(job) {
    const snapshot = job.sourceSnapshot;
    const params = job.record;
    const references = restoreReferences(job);
    const signal = taskSignal(timeoutMs);
    const text = params.prompt + (params.negative ? '\n\n不希望出现：\n' + params.negative : '');
    const args = { model: job.modelId, prompt: text, n: params.count, size: `${params.width}x${params.height}` };
    const headers = { Authorization: 'Bearer ' + snapshot.apiKey };
    let payload, endpoint;
    if (references.length) {
      payload = new FormData();
      for (const [key, value] of Object.entries(args)) payload.set(key, String(value));
      for (const [index, reference] of references.entries()) {
        payload.append('image[]', new File([reference.bytes], `reference-${index + 1}.${reference.format.ext}`, { type: reference.format.mime }));
      }
      endpoint = '/images/edits';
    } else {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(args);
      endpoint = '/images/generations';
    }
    const { response, bytes } = await upstream(snapshot.baseUrl + endpoint, { method: 'POST', headers, body: payload }, snapshot.apiKey,
      Math.ceil(params.count * limits.image * 4 / 3) + 65536, signal);
    const data = parseJson(bytes);
    if (!Array.isArray(data?.data) || data.data.length === 0 || data.data.length > params.count) {
      const error = new HttpError(502, '生图服务未返回有效图片，或返回数量超出请求。');
      error.definitive = true;
      throw error;
    }
    const files = [];
    for (const [index, output] of data.data.entries()) {
      let image;
      if (typeof output?.b64_json === 'string' && output.b64_json) {
        if (output.b64_json.length > Math.ceil(limits.image * 4 / 3) + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(output.b64_json)) {
          const error = new HttpError(502, '生成图片编码无效或过大。');
          error.definitive = true;
          throw error;
        }
        image = Buffer.from(output.b64_json, 'base64');
      } else if (typeof output?.url === 'string') {
        let url;
        try { url = new URL(output.url, snapshot.baseUrl + '/'); } catch {
          const error = new HttpError(502, '生成图片地址不正确。');
          error.definitive = true;
          throw error;
        }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
          const error = new HttpError(502, '生成图片地址不正确。');
          error.definitive = true;
          throw error;
        }
        ({ bytes: image } = await upstream(url, {}, snapshot.apiKey, limits.image, signal));
      } else {
        const error = new HttpError(502, '生图服务未返回可读取的图片。');
        error.definitive = true;
        throw error;
      }
      files.push(imageFile(image, index));
    }
    const upstreamId = data.id || response.headers.get('x-request-id');
    job.record.providerResultId = typeof upstreamId === 'string' && upstreamId.length <= 180 && !upstreamId.includes(snapshot.apiKey) ? upstreamId : null;
    await saveRecord(job, files);
  }

  async function execute(job) {
    if (running.has(job.id)) return;
    running.add(job.id);
    let dispatched = false;
    try {
      const record = await generations.get(job.id);
      if (record) {
        await completeFromRecord(job, record);
        return;
      }
      if (job.adapter === 'muse') {
        if (!job.upstreamId) await submitMuse(job);
        await runMuse(job);
      } else {
        job.status = 'submitting';
        await persist(job);
        await runOpenAi(job);
      }
      await finish(job);
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (!(error instanceof HttpError)) console.error('Image task failed:', job.id, error.stack || error);
      // 上游已受理或已返回图片后的失败属于明确失败；只有提交阶段结果未知才保持待确认。
      const settled = job.adapter === 'muse' ? Boolean(job.upstreamId) : Boolean(job.record.providerResultId || error.definitive);
      if (settled && !error.definitive) error.definitive = true;
      await finish(job, error);
    } finally { running.delete(job.id); }
  }

  function schedule(job) {
    if (lifetime.signal.aborted || running.has(job.id)) return;
    if (scheduler && !leases.has(job.id)) {
      try { leases.set(job.id, scheduler.acquire('image', job.author.id, job.id)); }
      catch { return; }
    }
    void execute(job);
  }

  async function resume(job) {
    if (lifetime.signal.aborted || running.has(job.id)) return;
    if (['completed', 'failed', 'submission_unknown'].includes(job.status)) return;
    if (job.error && !['queued', 'processing'].includes(job.status)) return;
    // 先取调度槽位再做任何上游或记录操作，避免多个续传任务同时越过并发上限。
    if (scheduler && !leases.has(job.id)) {
      try { leases.set(job.id, scheduler.acquire('image', job.author.id, job.id)); }
      catch { return; }
    }
    try {
      const record = await generations.get(job.id);
      if (record) {
        await completeFromRecord(job, record);
        return;
      }
      if (job.adapter === 'muse' && job.status === 'submitting' && !job.upstreamId) {
        job.error = { message: 'Muse 生图提交结果待确认，请先在 Muse 核对原请求，避免重复生成。', status: 409 };
        job.status = 'submission_unknown';
        await persist(job);
        releaseLease(job);
        drainQueue();
        return;
      }
      if (job.adapter === 'openai' && job.status === 'submitting') {
        job.error = { message: '普通生图提交结果待确认，请先核对生成记录，避免重复生成。', status: 409 };
        job.status = 'submission_unknown';
        await persist(job);
        releaseLease(job);
        drainQueue();
        return;
      }
      void execute(job);
    } catch (error) {
      releaseLease(job);
      throw error;
    }
  }

  async function readTask(file) {
    const job = JSON.parse(await readFile(file, 'utf8'));
    if (!job?.id || !job.record || !job.author?.id) return null;
    if (!job.sourceSnapshot) {
      const muse = job.record.modelId === museModel.id || job.record.provider === 'Muse';
      job.sourceId = muse ? legacySources.museImage : legacySources.image;
      job.sourceName = muse ? 'Muse 生图' : '通用生图';
      job.adapter = muse ? 'muse' : 'openai';
      job.modelId = job.modelId || job.record.modelId || museModel.id;
      job.sourceSnapshot = muse
        ? { baseUrl: config.muse.baseUrl, apiKey: config.muse.apiKey, type: 'muse' }
        : { baseUrl: config.baseUrl, apiKey: config.apiKey, type: 'openai' };
    }
    job.error = job.error || null;
    return job;
  }

  const ready = (async () => {
    try { config = normalizeConfig(JSON.parse(await readFile(path, 'utf8')), config); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取生图配置，请检查 generation-config.json。'); }
    const files = [
      ...(await readdir(taskDirectory).catch(error => { if (error.code !== 'ENOENT') throw error; return []; })).filter(name => jobNameRule.test(name)).map(name => join(taskDirectory, name)),
      ...(await readdir(legacyMuseDirectory).catch(error => { if (error.code !== 'ENOENT') throw error; return []; })).filter(name => jobNameRule.test(name)).map(name => join(legacyMuseDirectory, name))
    ];
    for (const file of files) {
      const job = await readTask(file);
      if (!job || job.status === 'completed' || job.status === 'failed') continue;
      if (jobs.has(job.id)) continue;
      const record = await generations.get(job.id);
      if (record) {
        await completeFromRecord(job, record);
        continue;
      }
      if (access && !(await access.lookupJob(job.author.id, job.id))) {
        try { await access.reserve(job.author.id, 'image', job.record.count || 1, job.id); }
        catch (error) { job.error = jsonError(error); job.status = 'failed'; await persist(job); continue; }
      }
      jobs.set(job.id, job);
    }
    try {
      const legacy = await readTask(legacyMusePath);
      if (legacy && !jobs.has(legacy.id) && legacy.status !== 'completed' && legacy.status !== 'failed') jobs.set(legacy.id, legacy);
    } catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取 Muse 生图任务，请检查 muse-image-job.json。'); }
    const markers = await readdir(legacyImageDirectory).catch(error => { if (error.code !== 'ENOENT') throw error; return []; });
    for (const name of markers.filter(item => jobNameRule.test(item))) {
      const saved = JSON.parse(await readFile(join(legacyImageDirectory, name), 'utf8'));
      const record = await generations.get(saved.id);
      if (record) {
        if (access) {
          const reserved = await access.lookupJob(record.authorId, saved.id);
          if (reserved?.status === 'pending') await access.settle(record.authorId, 'image', saved.id, record.media.length);
        }
        continue;
      }
      if (jobs.has(saved.id)) continue;
      const job = { id: saved.id, status: 'submission_unknown', adapter: 'openai', modelId: saved.modelId || '',
        sourceId: legacySources.image, sourceName: '通用生图', sourceSnapshot: { baseUrl: config.baseUrl, apiKey: config.apiKey, type: 'openai' },
        author: { id: saved.authorId, nickname: saved.author || '' }, record: { id: saved.id, requestId: saved.requestId || '', requestHash: saved.requestHash,
          count: saved.count || 1, width: saved.width || 1, height: saved.height || 1, prompt: saved.prompt || '', negative: '', title: '未命名创作',
          category: saved.category || defaultModelCategory, model: saved.model || defaultModelCategory, modelName: saved.modelName || '', ratio: '1:1',
          provider: 'OpenAI-compatible', providerResultId: null },
        references: [], error: { message: '上次生图结果待确认，请核对生成记录后再试。', status: 409 } };
      jobs.set(job.id, job);
      await persist(job);
    }
  })();

  function legacyPublicConfig(admin = false) {
    const muse = config.muse;
    if (admin) return { available: !!(config.apiKey && config.models.length), models: config.models, defaultModel: config.defaultModel,
      baseUrl: config.baseUrl, hasApiKey: !!config.apiKey, muse: { baseUrl: muse.baseUrl, enabled: muse.enabled, hasApiKey: !!muse.apiKey } };
    if (muse.enabled) {
      const models = config.apiKey ? [...config.models, museModel] : [museModel];
      return { available: true, models, defaultModel: config.apiKey && config.defaultModel || museModel.id };
    }
    return { available: !!(config.apiKey && config.models.length), models: config.models, defaultModel: config.defaultModel };
  }

  async function resolveModel(modelId) {
    if (sources) {
      const selected = await sources.resolve(modelId, 'image');
      assert(selected, '图片模型不存在、已停用或不可用，请从模型列表重新选择。');
      return { ...selected, snapshot: { baseUrl: selected.source.baseUrl, apiKey: selected.source.apiKey, type: selected.source.type } };
    }
    const useMuse = modelId === museModel.id && !config.models.some(model => model.id === modelId);
    if (useMuse) {
      assert(config.muse.enabled, '管理员尚未启用 Muse 生图。', 503);
      return { source: { id: legacySources.museImage, name: 'Muse 生图', type: 'muse' },
        model: { ...museModel, minCount: 1, ratios: ['1:1', '9:16', '3:4', '4:3', '16:9'], customSize: false, references: true, maxReferences: 4 },
        snapshot: { baseUrl: config.muse.baseUrl, apiKey: config.muse.apiKey, type: 'muse' } };
    }
    const model = config.models.find(item => item.id === modelId);
    assert(config.apiKey && config.models.length, '管理员尚未配置生图服务。', 503);
    assert(model, '该模型未启用，请重新选择。');
    return { source: { id: legacySources.image, name: '通用生图', type: 'openai' },
      model: { ...model, minCount: 1, maxCount: 4, ratios: ['1:1', '9:16', '3:4', '4:3', '16:9'], customSize: true, references: true, maxReferences: 4 },
      snapshot: { baseUrl: config.baseUrl, apiKey: config.apiKey, type: 'openai' } };
  }

  async function createTask(input, uploads, author) {
    await ready;
    assert(input && typeof input === 'object', '生成参数不正确。');
    const requestId = input.requestId;
    const id = generationId(author.id, requestId);
    const modelId = requiredText(input.modelId, 200, '模型 ID');
    const selected = await resolveModel(modelId);
    const requestedCategory = (input.modelCategory || '').trim();
    assert(input.modelCategory === undefined || typeof input.modelCategory === 'string' && requestedCategory.length <= 30, '模型分类不正确。');
    const title = input.title ? requiredText(input.title, 70, '创作名称') : '未命名创作';
    const prompt = requiredText(input.prompt, 8000, '提示词');
    assert(input.negative === undefined || typeof input.negative === 'string' && input.negative.length <= 2000, '负面提示词不正确。');
    const negative = (input.negative || '').trim();
    const category = requiredText(input.category, 30, '分类');
    assert(Number.isInteger(input.count) && input.count >= selected.model.minCount && input.count <= selected.model.maxCount,
      `生成数量必须为 ${selected.model.minCount}–${selected.model.maxCount} 张。`);
    assert(Number.isInteger(input.width) && input.width > 0 && input.width <= 9999 && Number.isInteger(input.height) && input.height > 0 && input.height <= 9999,
      '图片宽高必须为 1–9999 的正整数。');
    const ratio = ratioFor(input.width, input.height);
    assert(selected.model.customSize || selected.model.ratios.includes(ratio), '当前模型不支持该图片比例，请重新选择尺寸。');
    assert(Array.isArray(uploads) && uploads.length <= selected.model.maxReferences, `最多添加 ${selected.model.maxReferences} 张参考图。`);
    assert(!uploads.length || selected.model.references, '当前模型不支持参考图。');
    const references = [];
    for (const file of uploads) {
      assert(file.size > 0 && file.size <= limits.image, '参考图单张不能超过 20 MB。', 413);
      const bytes = file.tempPath ? await readFile(file.tempPath) : Buffer.from(await file.arrayBuffer());
      const format = identify(bytes);
      assert(format?.type === 'image' && (!file.type || file.type === format.mime || file.type === 'application/octet-stream'),
        '参考图必须是有效的 JPEG、PNG、WebP 或 GIF。', 415);
      references.push({ bytes, format, hash: hash(bytes) });
    }
    const params = { title, prompt, negative, category, sourceId: selected.source.id, modelId: selected.model.id, modelCategory: requestedCategory,
      width: input.width, height: input.height, count: input.count };
    const requestHash = hash(JSON.stringify({ ...params, references: references.map(file => file.hash) }));
    return serializedTask(async () => {
      const existing = await generations.get(id);
      if (existing) {
        assert(existing.authorId === author.id && existing.requestHash === requestHash, '相同请求编号的参数不一致。', 409);
        return { generation: existing };
      }
      const previous = jobs.get(id);
      const persisted = previous || await readTask(taskPath(id)).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (persisted) {
        assert(persisted.record.requestHash === requestHash, '相同请求编号的参数不一致。', 409);
        if (persisted.error && persisted.status !== 'submitting') {
          // 已结束或待确认的任务不得重放为新的派发，只提示原状态。
          throw new HttpError(409, persisted.status === 'submission_unknown'
            ? '上次生图结果待确认，请先核对生成记录后再试。'
            : persisted.error.message);
        }
        return publicJob(persisted);
      }
      const job = {
        id,
        status: 'queued',
        adapter: selected.source.type,
        sourceId: selected.source.id,
        sourceName: selected.source.name,
        sourceSnapshot: selected.snapshot,
        modelId: selected.model.id,
        author: { id: author.id, nickname: author.nickname },
        references: references.map(reference => ({ mime: reference.format.mime, ext: reference.format.ext, data: reference.bytes.toString('base64') })),
        record: { id, ...params, model: requestedCategory && requestedCategory === selected.model.category ? requestedCategory : selected.model.category,
          modelName: selected.model.name, sourceId: selected.source.id, sourceName: selected.source.name, ratio,
          provider: selected.source.type === 'muse' ? 'Muse' : 'OpenAI-compatible', providerResultId: null, requestId, requestHash },
        error: null
      };
      if (access) await access.reserve(author.id, 'image', input.count, id);
      try { await persist(job); }
      catch (error) {
        if (access) await settleOnce(job, 0).catch(() => {});
        throw error;
      }
      jobs.set(id, job);
      schedule(job);
      return publicJob(job);
    });
  }

  return {
    ready,
    async start() {
      await ready;
      if (lifetime.signal.aborted) return;
      resumeTimer = setInterval(() => { for (const job of [...jobs.values()]) void resume(job); }, musePollMs);
      resumeTimer.unref?.();
      for (const job of [...jobs.values()]) void resume(job);
    },
    close() { clearInterval(resumeTimer); lifetime.abort(); },
    async settings(admin = false) {
      await ready;
      if (sources && !admin) return sources.public('image');
      return legacyPublicConfig(admin);
    },
    async catalogue() { await ready; return sources ? sources.public('image') : legacyPublicConfig(false); },
    async adminSources() { return sources ? sources.admin('image') : []; },
    async saveSource(input, id) { return sources.save(input, id); },
    async removeSource(id) {
      assert(![...jobs.values()].some(job => job.sourceId === id && ['queued', 'submitting', 'processing'].includes(job.status)), '来源仍有活动任务，不能删除。', 409);
      return sources.remove(id);
    },
    async testSource(input) {
      const previous = input?.id ? await sources.get(input.id) : null;
      const candidate = sourceConnection(input, previous);
      assert(candidate.apiKey, '请先填写 API Key。');
      const { bytes } = await upstream(candidate.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + candidate.apiKey } },
        candidate.apiKey, 2 * 1024 ** 2, AbortSignal.timeout(15000));
      const data = parseJson(bytes);
      assert(Array.isArray(data?.data), '模型列表格式不正确。', 502);
      const muse = candidate.type === 'muse';
      return { models: data.data.filter(model => typeof model?.id === 'string' && model.id.trim() && model.id.length <= 200)
        .map(model => imageModel({ id: model.id, name: model.id.slice(0, 40), category: muse ? museModel.category : defaultModelCategory }, muse)) };
    },
    museAdminConnection() {
      if (sources) {
        const preferred = sources.all().then(all => all.find(source => source.id === legacySources.museImage) || all.find(source => source.kind === 'image' && source.type === 'muse' && source.enabled));
        return preferred.then(source => source?.apiKey ? { baseUrl: source.baseUrl, apiKey: source.apiKey, sourceId: source.id } : null);
      }
      return Promise.resolve(config.muse.apiKey ? { baseUrl: config.muse.baseUrl, apiKey: config.muse.apiKey } : null);
    },
    async taskStatus(requestId, author) {
      await ready;
      const id = generationId(author.id, requestId);
      const job = jobs.get(id);
      if (job) return publicJob(job);
      const generation = await generations.get(id);
      assert(generation?.authorId === author.id, '找不到生图任务。', 404);
      return { generation };
    },
    async museStatus(requestId, author) { return this.taskStatus(requestId, author); },
    async save(input) {
      await ready;
      if (sources) throw new HttpError(410, '请使用统一的生成来源管理接口。');
      return serialized(async () => {
        const next = normalizeConfig(input, config);
        assert(!jobs.size || next.muse.baseUrl === config.muse.baseUrl && next.muse.apiKey === config.muse.apiKey, 'Muse 生图任务进行中，请完成后再更改地址或密钥。', 409);
        await writePrivate(path, next);
        config = next;
        return legacyPublicConfig(true);
      });
    },
    async models(input) {
      await ready;
      if (sources) return this.testSource(input);
      if (input?.muse !== undefined) {
        const candidate = normalizeMuse(input.muse, config.muse);
        assert(candidate.apiKey, '请先填写 Muse 生图 API Key。');
        const { bytes } = await upstream(candidate.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + candidate.apiKey } }, candidate.apiKey, 65536, AbortSignal.timeout(10000));
        const data = parseJson(bytes);
        assert(Array.isArray(data?.data) && data.data.some(model => model?.id === museModel.id), 'Muse 模型列表中未找到 muse-image。', 502);
        return { model: museModel.id };
      }
      const candidate = normalizeConfig({ ...input, models: config.models, defaultModel: config.defaultModel }, config);
      assert(candidate.apiKey, '请先填写 API Key。');
      const { bytes } = await upstream(candidate.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + candidate.apiKey } }, candidate.apiKey, 2 * 1024 ** 2, AbortSignal.timeout(Math.min(timeoutMs, 15000)));
      const data = parseJson(bytes);
      assert(Array.isArray(data?.data), '模型列表格式不正确。', 502);
      return { models: data.data.filter(model => typeof model?.id === 'string' && model.id.trim() && model.id.length <= 200).map(model => ({ id: model.id, name: model.id.slice(0, 40), category: defaultModelCategory })) };
    },
    generate(input, uploads, author) { return createTask(input, uploads, author); }
  };
}
