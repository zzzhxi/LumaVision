import { mkdir, readFile, writeFile, unlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { renameWithRetry } from './write-lock.mjs';
import { HttpError, identify, limits } from './storage.mjs';
import { imageModel, legacySources, modelKeyLimit, sourceConnection } from './generation-sources.mjs';

const defaultBaseUrl = 'http://127.0.0.1:38650/v1';
const defaultModelCategory = 'GPT Image';
const requestIdRule = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const jobNameRule = /^generation-[0-9a-f-]{36}\.json$/;
const assert = (ok, message, status = 400) => { if (!ok) throw new HttpError(status, message); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonError = error => ({ message: error.message, status: error.status });
const stripSnapshotKey = snapshot => snapshot ? { baseUrl: snapshot.baseUrl, type: snapshot.type } : undefined;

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
  return { baseUrl, apiKey, models: normalized, defaultModel };
}

async function removeFile(path) {
  await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

async function writePrivate(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
    await renameWithRetry(temp, path);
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
  pollMs = 3000,
  access,
  scheduler,
  sources
} = {}) {
  const path = join(storageRoot, 'generation-config.json');
  const taskDirectory = join(storageRoot, 'image-tasks');
  const legacyImageDirectory = join(storageRoot, 'image-jobs');
  const lifetime = new AbortController();
  let config = { baseUrl: defaultBaseUrl, apiKey: '', models: [], defaultModel: '' };
  let configQueue = Promise.resolve();
  let taskQueue = Promise.resolve();
  const jobs = new Map();
  const leases = new Map();
  const running = new Set();
  const writes = new Map();
  let resumeTimer = null;
  const retryAt = new Map();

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
    for (const queued of jobs.values()) schedule(queued);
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
      failure.definitive = response.status < 500;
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

  async function settleOnce(job, actual) {
    const reserved = await access.lookupJob(job.author.id, job.id);
    // 只结算仍在预占的任务；已结算或已释放的账本保持原状，避免重复结算冲突。
    if (reserved?.status === 'pending') await access.settle(job.author.id, 'image', job.id, actual);
  }

  // 交付和结算分开。持久化待结算数量后即使用户删掉原图也不会重新派发或退款。
  async function finalize(job, outcome = job.outcome) {
    job.status = 'settling';
    job.outcome = outcome;
    job.error = null;
    job.references = [];
    await persist(job);
    if (access && outcome.actual !== null) await settleOnce(job, outcome.actual);
    const terminal = { ...job, status: outcome.status, error: outcome.error, sourceSnapshot: stripSnapshotKey(job.sourceSnapshot), outcome: undefined };
    await persist(terminal);
    Object.assign(job, terminal);
    if (job.status === 'completed') jobs.delete(job.id);
  }

  function completeFromRecord(job, record) {
    return finalize(job, { status: 'completed', actual: record.media.length, error: null });
  }

  function failTask(job, error) {
    return finalize(job, {
      status: error.definitive ? 'failed' : 'submission_unknown',
      actual: error.definitive ? 0 : null,
      error: error instanceof HttpError ? jsonError(error) : { message: '无法保存生成图片。', status: 500 }
    });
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
    return generations.record(job.record, files, job.author);
  }

  async function execute(job) {
    if (job.outcome) return finalize(job);
    const record = await generations.get(job.id);
    if (record) return completeFromRecord(job, record);
    if (job.status === 'submitting') {
      return failTask(job, new HttpError(409, '普通生图提交结果待确认，请先核对生成记录，避免重复生成。'));
    }
    if (access) {
      const reserved = await access.lookupJob(job.author.id, job.id);
      if (reserved?.status !== 'pending') {
        const error = new HttpError(409, '预占已结束，请使用新请求重新生成。');
        error.definitive = true;
        return failTask(job, error);
      }
    }
    await persist({ ...job, status: 'submitting' });
    job.status = 'submitting';
    let saved;
    try {
      saved = await runOpenAi(job);
    } catch (error) {
      if (lifetime.signal.aborted) return;
      // 原图可能已提交，清理或回读出错时先查凭证，绝不把已交付结果按失败结算。
      const committed = await generations.get(job.id);
      if (committed) return completeFromRecord(job, committed);
      if (job.record.providerResultId) error.definitive = true;
      return failTask(job, error);
    }
    return completeFromRecord(job, saved);
  }

  function schedule(job) {
    if (lifetime.signal.aborted || running.has(job.id) || retryAt.get(job.id) > Date.now()) return;
    if (['completed', 'failed', 'submission_unknown'].includes(job.status)) return;
    if (scheduler && !job.outcome) {
      try { leases.set(job.id, scheduler.acquire('image', job.author.id, job.id)); }
      catch { return; }
    }
    running.add(job.id);
    retryAt.delete(job.id);
    void execute(job).catch(error => {
      if (lifetime.signal.aborted) return;
      retryAt.set(job.id, Date.now() + Math.max(250, pollMs));
      console.error('生图任务存储待重试', job.id, error.code || error.name);
    }).finally(() => {
      running.delete(job.id);
      releaseLease(job);
      drainQueue();
    });
  }

  async function readTask(file) {
    const job = JSON.parse(await readFile(file, 'utf8'));
    if (!job?.id || !job.record || !job.author?.id) return null;
    if (!job.sourceSnapshot) {
      job.sourceId = job.sourceId || legacySources.image;
      job.sourceName = job.sourceName || '通用生图';
      job.adapter = job.adapter || 'openai';
      job.modelId = job.modelId || job.record.modelId || '';
      job.sourceSnapshot = { baseUrl: config.baseUrl, apiKey: config.apiKey, type: 'openai' };
    }
    job.error = job.error || null;
    return job;
  }

  const ready = (async () => {
    try { config = normalizeConfig(JSON.parse(await readFile(path, 'utf8')), config); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取生图配置，请检查 generation-config.json。'); }
    const files = (await readdir(taskDirectory).catch(error => { if (error.code !== 'ENOENT') throw error; return []; }))
      .filter(name => jobNameRule.test(name))
      .map(name => join(taskDirectory, name));
    for (const file of files) {
      const job = await readTask(file);
      if (!job) continue;
      if (job.status === 'completed' || job.status === 'failed') continue;
      if (job.outcome) { jobs.set(job.id, job); continue; }
      if (jobs.has(job.id)) continue;
      const record = await generations.get(job.id);
      if (record) {
        job.status = 'settling';
        job.outcome = { status: 'completed', actual: record.media.length, error: null };
        jobs.set(job.id, job);
        continue;
      }
      if (job.adapter === 'muse' || job.sourceSnapshot?.type === 'muse') {
        if (access) await settleOnce(job, 0);
        job.status = 'failed';
        job.error = { message: 'Muse 独立引擎已移除，请改用「Muse 对话」。', status: 410 };
        job.references = [];
        job.sourceSnapshot = stripSnapshotKey(job.sourceSnapshot);
        await persist(job);
        jobs.set(job.id, job);
        continue;
      }
      if (access && !(await access.lookupJob(job.author.id, job.id))) {
        try { await access.reserve(job.author.id, 'image', job.record.count || 1, job.id, { category: job.record.model }); }
        catch (error) { job.error = jsonError(error); job.status = 'failed'; job.sourceSnapshot = stripSnapshotKey(job.sourceSnapshot); await persist(job); continue; }
      }
      jobs.set(job.id, job);
    }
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
      const previous = await readTask(taskPath(saved.id)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (previous?.reconciliation || previous?.status === 'completed') continue;
      const job = { id: saved.id, status: 'submission_unknown', adapter: 'openai', modelId: saved.modelId || '',
        sourceId: legacySources.image, sourceName: '通用生图', sourceSnapshot: stripSnapshotKey({ baseUrl: config.baseUrl, type: 'openai' }),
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
    if (admin) return { available: !!(config.apiKey && config.models.length), models: config.models, defaultModel: config.defaultModel,
      baseUrl: config.baseUrl, hasApiKey: !!config.apiKey };
    return { available: !!(config.apiKey && config.models.length), models: config.models, defaultModel: config.defaultModel };
  }

  async function resolveModel(modelId) {
    if (sources) {
      const selected = await sources.resolve(modelId, 'image');
      assert(selected, '图片模型不存在、已停用或不可用，请从模型列表重新选择。');
      return { ...selected, snapshot: { baseUrl: selected.source.baseUrl, apiKey: selected.source.apiKey, type: selected.source.type } };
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
    const modelId = requiredText(input.modelId, sources ? modelKeyLimit : 200, '模型 ID');
    const selected = await resolveModel(modelId);
    const requestedCategory = typeof input.modelCategory === 'string' ? input.modelCategory.trim() : '';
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
        assert(persisted.status !== 'completed', '该生成记录已删除，请使用新请求重新生成。', 409);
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
        adapter: 'openai',
        sourceId: selected.source.id,
        sourceName: selected.source.name,
        sourceSnapshot: selected.snapshot,
        modelId: selected.model.id,
        author: { id: author.id, nickname: author.nickname },
        references: references.map(reference => ({ mime: reference.format.mime, ext: reference.format.ext, data: reference.bytes.toString('base64') })),
        record: { id, ...params, model: requestedCategory && requestedCategory === selected.model.category ? requestedCategory : selected.model.category,
          modelName: selected.model.name, sourceId: selected.source.id, sourceName: selected.source.name, ratio,
          provider: 'OpenAI-compatible', providerResultId: null, requestId, requestHash },
        error: null
      };
      if (access) {
        const reservation = await access.reserve(author.id, 'image', input.count, id, { retryUnsent: true, category: selected.model.category });
        assert(reservation.status === 'pending', '该请求已结算，请重新生成。', 409);
      }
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
    canReconcile(id) {
      return jobs.get(id)?.status === 'submission_unknown' && !running.has(id);
    },
    reconcile(id, userId, actorId, note) {
      return serializedTask(async () => {
        const job = jobs.get(id) || await readTask(taskPath(id)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        assert(job?.author.id === userId, '待对账任务不存在。', 404);
        if (job.reconciliation && !job.outcome) return job.reconciliation;
        assert(this.canReconcile(id), '仅可核对提交结果待确认的生图任务。', 409);
        const reserved = await access.lookupJob(userId, id);
        assert(reserved?.status === 'pending' && reserved.kind === 'image', '预占已结束。', 409);
        const record = await generations.get(id);
        const actual = record?.media.length || 0;
        job.reconciliation = { actorId, note, actual, confirmedAt: Date.now() };
        running.add(job.id);
        try {
          if (record) await completeFromRecord(job, record);
          else await finalize(job, { status: 'failed', actual, error: { status: 409, message: '管理员已核实任务结束，未交付图片，已释放预占。' } });
        } finally {
          running.delete(job.id);
          if (job.outcome) schedule(job);
        }
        return job.reconciliation;
      });
    },
    async start() {
      await ready;
      if (lifetime.signal.aborted) return;
      resumeTimer = setInterval(drainQueue, pollMs);
      resumeTimer.unref?.();
      drainQueue();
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
      return { models: data.data.filter(model => typeof model?.id === 'string' && model.id.trim() && model.id.length <= 200)
        .map(model => imageModel({ id: model.id, name: model.id.slice(0, 40), category: defaultModelCategory })) };
    },
    async taskStatus(requestId, author) {
      await ready;
      const id = generationId(author.id, requestId);
      const job = jobs.get(id);
      if (job) return publicJob(job);
      const task = await readTask(taskPath(id)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (task?.author.id === author.id && task.status === 'failed') return publicJob(task);
      const generation = await generations.get(id);
      assert(generation?.authorId === author.id, '找不到生图任务。', 404);
      return { generation };
    },
    async save(input) {
      await ready;
      if (sources) throw new HttpError(410, '请使用统一的生成来源管理接口。');
      return serialized(async () => {
        const next = normalizeConfig(input, config);
        await writePrivate(path, next);
        config = next;
        return legacyPublicConfig(true);
      });
    },
    async models(input) {
      await ready;
      if (sources) return this.testSource(input);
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
