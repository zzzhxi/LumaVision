import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './storage.mjs';

export const legacySources = {
  image: '00000000-0000-4000-8000-000000000001',
  museImage: '00000000-0000-4000-8000-000000000002',
  museVideo: '00000000-0000-4000-8000-000000000003'
};

const sourceIdRule = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const defaultMuseBaseUrl = 'http://127.0.0.1:18610/v1';
const imageRatios = ['1:1', '9:16', '3:4', '4:3', '16:9'];
const videoRatios = ['16:9', '9:16', '1:1', '4:3', '3:4'];
// 参考图上限完全由管理员按模型配置，这里只保留一个防止误填的合理上界。
export const maxReferenceLimit = 20;
const assert = (valid, message, status = 400) => { if (!valid) throw new HttpError(status, message); };
const text = (value, max, label) => {
  assert(typeof value === 'string' && value.trim() && value.length <= max, label + '不正确。');
  return value.trim();
};
const optionalText = (value, max, label, fallback = '') => {
  if (value === undefined || value === null || value === '') return fallback;
  return text(value, max, label);
};
const integer = (value, min, max, label) => {
  assert(Number.isInteger(value) && value >= min && value <= max, label + '不正确。');
  return value;
};
const ratios = (value, allowed, label) => {
  assert(Array.isArray(value) && value.length && value.every(item => allowed.includes(item)), label + '不正确。');
  return [...new Set(value)];
};
const boolean = (value, fallback, label) => {
  if (value === undefined) return fallback;
  assert(typeof value === 'boolean', label + '不正确。');
  return value;
};

export const modelKey = (sourceId, modelId) => sourceId + ':' + encodeURIComponent(modelId);

export function splitModelKey(value) {
  const match = typeof value === 'string' && value.length <= 700 && /^([0-9a-f-]{36}):(.+)$/.exec(value);
  if (!match || !sourceIdRule.test(match[1])) return null;
  try {
    const modelId = decodeURIComponent(match[2]);
    return modelId && modelId.length <= 200 ? { sourceId: match[1], modelId } : null;
  } catch {
    return null;
  }
}

export function publicModel(source, model) {
  const result = {
    id: modelKey(source.id, model.id),
    sourceId: source.id,
    sourceName: source.name,
    modelId: model.id,
    name: model.name,
    category: model.category,
    type: source.kind,
    adapter: source.type,
    minCount: model.minCount,
    maxCount: model.maxCount,
    ratios: model.ratios,
    customSize: model.customSize,
    references: model.references,
    maxReferences: model.maxReferences
  };
  if (source.kind === 'video') {
    result.minDuration = model.minDuration;
    result.maxDuration = model.maxDuration;
    result.durations = model.durations;
  }
  return result;
}

export function imageModel(input = {}, muse = false) {
  const id = text(input.id || (muse ? 'muse-image' : ''), 200, '模型 ID');
  const minCount = muse ? 1 : integer(input.minCount ?? 1, 1, 4, '最小生成数量');
  const maxCount = muse ? 1 : integer(input.maxCount ?? 4, 1, 4, '最大生成数量');
  assert(minCount <= maxCount, '生成数量范围不正确。');
  const references = muse ? true : boolean(input.references, true, '参考图能力');
  return {
    id,
    name: text(input.name || (muse ? 'Muse Image' : id.slice(0, 40)), 40, '模型别称'),
    category: text(input.category || (muse ? 'Muse Image' : 'GPT Image'), 30, '模型分类'),
    enabled: boolean(input.enabled, true, '模型启用状态'),
    minCount,
    maxCount,
    ratios: muse ? [...imageRatios] : ratios(input.ratios || imageRatios, imageRatios, '图片比例'),
    customSize: muse ? false : boolean(input.customSize, true, '自定义尺寸能力'),
    references,
    maxReferences: references ? integer(input.maxReferences ?? 4, 1, maxReferenceLimit, '最大参考图数量') : 0
  };
}

export function videoModel(input = {}, muse = false, previous = null) {
  const id = text(input.id || (muse ? 'muse-video' : ''), 200, '模型 ID');
  const references = boolean(input.references, true, '参考图能力');
  const defaultDurations = muse ? [5, 6, 8, 10] : [5];
  // 新配置只保存最短/最长秒数并展开为连续范围；旧配置的可选时长列表保持原样。
  const legacy = Array.isArray(input.durations) && input.durations.length ? [...new Set(input.durations)]
    : Array.isArray(previous?.durations) && previous.durations.length ? [...new Set(previous.durations)] : null;
  const explicitRange = input.minDuration !== undefined || input.maxDuration !== undefined;
  // 新配置有范围字段就按范围展开；旧配置只有 durations 时保留原列表。
  const ranged = explicitRange || Number.isInteger(previous?.minDuration) || Number.isInteger(previous?.maxDuration);
  const minDuration = integer(input.minDuration ?? (ranged ? previous?.minDuration : undefined) ?? (legacy ? Math.min(...legacy) : Math.min(...defaultDurations)),
    1, 60, '最短视频时长');
  const maxDuration = integer(input.maxDuration ?? (ranged ? previous?.maxDuration : undefined) ?? (legacy ? Math.max(...legacy) : Math.max(...defaultDurations)),
    1, 60, '最长视频时长');
  assert(minDuration <= maxDuration, '视频时长范围不正确。');
  const expanded = Array.from({ length: maxDuration - minDuration + 1 }, (_, index) => minDuration + index);
  // 明确提交的旧列表优先保留；只有范围字段时展开为连续秒数。
  const submittedList = Array.isArray(input.durations) && input.durations.length ? [...new Set(input.durations)] : null;
  const durations = submittedList ?? (ranged ? expanded : (legacy ?? defaultDurations));
  assert(durations.every(value => Number.isInteger(value) && value >= minDuration && value <= maxDuration), '视频时长范围不正确。');
  return {
    id,
    name: text(input.name || (muse ? 'Muse Video' : id.slice(0, 40)), 40, '模型别称'),
    category: text(input.category || 'Muse Video', 30, '模型分类'),
    enabled: boolean(input.enabled, true, '模型启用状态'),
    minCount: 1,
    maxCount: 1,
    ratios: ratios(input.ratios || videoRatios, videoRatios, '视频比例'),
    customSize: false,
    references,
    maxReferences: references ? integer(input.maxReferences ?? 4, 1, maxReferenceLimit, '最大参考图数量') : 0,
    minDuration,
    maxDuration,
    durations
  };
}

function sourceUrl(value, muse) {
  let url;
  try { url = new URL(text(value, 2000, 'Base URL')); }
  catch { throw new HttpError(400, 'Base URL 不正确。'); }
  assert(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash,
    'Base URL 只支持 HTTP/HTTPS，不含账号、查询或片段。');
  if (muse) {
    assert(['127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname.replace(/\/+$/, '') === '/v1',
      'Muse 来源必须是指向本机回环地址的 /v1 URL。');
  }
  return url.href.replace(/\/+$/, '');
}

function sourceKey(input, previous) {
  assert(input.apiKey === undefined || typeof input.apiKey === 'string', 'API Key 不正确。');
  const supplied = (input.apiKey || '').trim().replace(/^Bearer\s+/i, '').trim();
  const apiKey = input.clearKey === true ? '' : supplied || previous;
  assert(apiKey.length <= 4096 && /^[\x21-\x7e]*$/.test(apiKey), 'API Key 不正确。');
  return apiKey;
}

export function normalizeSource(input, previous = null) {
  assert(input && typeof input === 'object' && !Array.isArray(input), '来源配置不正确。');
  const kind = input.kind ?? previous?.kind;
  assert(kind === 'image' || kind === 'video', '来源类型不正确。');
  const type = input.type ?? previous?.type ?? 'openai';
  assert(type === 'openai' || type === 'muse', '来源适配器不正确。');
  const muse = type === 'muse';
  const rawModels = input.models ?? previous?.models ?? [];
  assert(Array.isArray(rawModels) && rawModels.every(item => item && typeof item === 'object' && !Array.isArray(item)), '模型配置不正确。');
  const models = rawModels.map(model => kind === 'image'
    ? imageModel(model, muse)
    : videoModel(model, muse, previous?.models?.find(item => item.id === model.id) || null));
  assert(new Set(models.map(model => model.id)).size === models.length, '同一来源内模型 ID 不能重复。');
  assert(models.length <= 50, '每个来源最多配置 50 个模型。');
  const enabled = boolean(input.enabled, previous?.enabled ?? false, '来源启用状态');
  const apiKey = sourceKey(input, previous?.apiKey || '');
  assert(!enabled || apiKey, '请先填写 API Key。');
  const defaultModel = optionalText(input.defaultModel ?? previous?.defaultModel, 200, '默认模型');
  const requestedDefault = models.find(item => item.id === defaultModel);
  assert(!defaultModel || requestedDefault, '默认模型必须存在。');
  return {
    id: previous?.id || input.id || randomUUID(),
    name: text(input.name ?? previous?.name, 50, '来源名称'),
    kind,
    type,
    baseUrl: sourceUrl(input.baseUrl ?? previous?.baseUrl, muse),
    apiKey,
    enabled,
    models,
    defaultModel: requestedDefault?.enabled ? defaultModel : models.find(model => model.enabled)?.id || ''
  };
}

export function sourceConnection(input, previous = null) {
  assert(input && typeof input === 'object' && !Array.isArray(input), '来源配置不正确。');
  const type = input.type ?? previous?.type ?? 'openai';
  assert(type === 'openai' || type === 'muse', '来源适配器不正确。');
  return {
    type,
    baseUrl: sourceUrl(input.baseUrl ?? previous?.baseUrl, type === 'muse'),
    apiKey: sourceKey(input, previous?.apiKey || '')
  };
}

export function createGenerationSources(storageRoot) {
  const path = join(storageRoot, 'generation-sources.json');
  let queue = Promise.resolve();
  const readJson = async name => {
    try { return JSON.parse(await readFile(join(storageRoot, name), 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  async function write(state) {
    await mkdir(storageRoot, { recursive: true, mode: 0o700 });
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
    } finally {
      await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  const ready = (async () => {
    let state = await readJson('generation-sources.json');
    if (state) {
      assert(state.version === 1 && Array.isArray(state.sources), '生成来源配置格式不正确。', 500);
      for (const source of state.sources) {
        assert(sourceIdRule.test(source.id) && new Set(source.models.map(model => model.id)).size === source.models.length,
          '生成来源配置格式不正确。', 500);
      }
      // 已落盘的视频模型补上最短/最长秒数，保留原有可选时长列表。
      let migrated = false;
      for (const source of state.sources) {
        if (source.kind !== 'video') continue;
        for (const model of source.models) {
          if (Number.isInteger(model.minDuration) && Number.isInteger(model.maxDuration)) continue;
          const list = Array.isArray(model.durations) && model.durations.length ? model.durations : [5];
          model.minDuration = Math.min(...list);
          model.maxDuration = Math.max(...list);
          migrated = true;
        }
      }
      if (migrated) await write(state);
      return state;
    }
    const [image, video] = await Promise.all([readJson('generation-config.json'), readJson('video-generation-config.json')]);
    const sources = [];
    if (image?.baseUrl && Array.isArray(image.models)) {
      sources.push(normalizeSource({
        id: legacySources.image,
        name: '通用生图',
        kind: 'image',
        type: 'openai',
        baseUrl: image.baseUrl,
        apiKey: image.apiKey,
        enabled: !!image.apiKey && image.models.length > 0,
        models: image.models.map(model => imageModel(model)),
        defaultModel: image.defaultModel
      }));
    }
    // 旧配置只写 Key 时沿用默认回环地址，与迁移前的管理页连接行为一致。
    if (image?.muse?.apiKey) {
      sources.push(normalizeSource({
        id: legacySources.museImage,
        name: 'Muse 生图',
        kind: 'image',
        type: 'muse',
        baseUrl: image.muse.baseUrl || defaultMuseBaseUrl,
        apiKey: image.muse.apiKey,
        enabled: !!image.muse.enabled,
        models: [imageModel({}, true)],
        defaultModel: 'muse-image'
      }));
    }
    if (video?.apiKey) {
      sources.push(normalizeSource({
        id: legacySources.museVideo,
        name: 'Muse 视频',
        kind: 'video',
        type: 'muse',
        baseUrl: video.baseUrl || defaultMuseBaseUrl,
        apiKey: video.apiKey,
        enabled: !!video.enabled,
        models: [{ id: 'muse-video', name: 'Muse Video', category: 'Muse Video' }],
        defaultModel: 'muse-video'
      }));
    }
    state = { version: 1, sources };
    await write(state);
    return state;
  })();

  async function mutate(operation) {
    const result = queue.then(async () => {
      const state = await ready;
      const next = operation(state.sources.map(source => ({ ...source, models: source.models.map(model => ({ ...model })) })));
      await write(next);
      state.sources = next.sources;
      return next;
    });
    queue = result.catch(() => {});
    return result;
  }

  return {
    ready,
    async all() { return (await ready).sources; },
    async get(id) { return (await ready).sources.find(source => source.id === id) || null; },
    async resolve(key, kind) {
      const parts = splitModelKey(key);
      if (!parts) return null;
      const source = await this.get(parts.sourceId);
      const model = source?.models.find(item => item.id === parts.modelId && item.enabled);
      return source?.kind === kind && source.enabled && model ? { source, model } : null;
    },
    public(kind) {
      return ready.then(state => {
        const models = state.sources
          .filter(source => source.kind === kind && source.enabled)
          .flatMap(source => source.models.filter(model => model.enabled).map(model => publicModel(source, model)));
        const preferred = state.sources
          .filter(source => source.kind === kind && source.enabled)
          .flatMap(source => source.defaultModel ? [modelKey(source.id, source.defaultModel)] : []);
        return { models, defaultModel: preferred.find(id => models.some(model => model.id === id)) || models[0]?.id || '', available: models.length > 0 };
      });
    },
    admin(kind) {
      return ready.then(state => state.sources
        .filter(source => !kind || source.kind === kind)
        .map(source => ({ ...source, apiKey: undefined, hasApiKey: !!source.apiKey })));
    },
    async save(input, id) {
      let saved;
      await mutate(sources => {
        const previous = id ? sources.find(source => source.id === id) : null;
        assert(!id || previous, '生成来源不存在。', 404);
        assert(!previous || input.kind === undefined || input.kind === previous.kind, '来源类型不可更改。');
        const source = normalizeSource(input, previous);
        if (!previous) {
          assert(sourceIdRule.test(source.id) && !sources.some(item => item.id === source.id), '来源 ID 不可复用。');
        }
        const next = previous ? sources.map(item => item.id === id ? source : item) : [...sources, source];
        saved = source;
        return { version: 1, sources: next };
      });
      return { ...saved, apiKey: undefined, hasApiKey: !!saved.apiKey };
    },
    async remove(id) {
      await mutate(sources => {
        const source = sources.find(item => item.id === id);
        assert(source, '生成来源不存在。', 404);
        assert(!source.models.some(model => model.enabled), '删除来源前请先停用全部模型。');
        return { version: 1, sources: sources.filter(item => item.id !== id) };
      });
    }
  };
}
