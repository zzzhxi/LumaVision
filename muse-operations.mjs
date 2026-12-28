import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { HttpError } from './storage.mjs';
import { EXT_TO_MIME, VIDEO_LIMITS, museSideThreadUrl } from './muse-media-utils.mjs';

export const MUSE_MEDIA_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5}$/;
const RUN_ID_RE = /^m(?:turn|sync)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DELETION_ID_RE = /^mdelete-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const terminal = new Set(['completed', 'failed', 'cancelled']);
const reasons = {
  ...Object.fromEntries(Object.entries(VIDEO_LIMITS).map(([code, value]) => [code, value.note])),
  auth: 'Muse 账号会话失效',
  quota: 'Muse 官网额度已用尽',
  rate_limit: 'Muse 上游请求频率或并发受限',
  cvm: 'Muse 账号要求 CVM 验证，纯协议模式不兼容',
  gateway: 'Muse 工作区连接失败或超时',
  proxy_auth: '代理线路认证失败',
  proxy_connect: '代理线路连接失败',
  proxy_unavailable: '代理线路缺失或已停用',
  storage: '生成结果保存失败',
  restart: '站点重启中断本轮对话',
  generation: 'Muse 对话未完成'
};

const DEFAULT_PAGE_SIZE = 24;
const MAX_PAGE_SIZE = 100;

function pageOf(items, page, pageSize = DEFAULT_PAGE_SIZE) {
  const size = Number.isSafeInteger(pageSize) && pageSize >= 1 ? Math.min(pageSize, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(page, pages);
  items.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
  return { items: items.slice((current - 1) * size, current * size), total: items.length, page: current, pages, pageSize: size };
}

export function createMuseOperations(chatDir, mediaDir, writeJsonAtomic) {
  const runDir = join(chatDir, 'operations');
  const runs = new Map();
  const media = new Map();

  function index(record) {
    for (const item of runs.get(record.id)?.media || []) media.delete(item.id);
    runs.set(record.id, record);
    for (const item of record.media) media.set(item.id, item);
  }

  async function writeRun(record) {
    await writeJsonAtomic(join(runDir, `${record.id}.json`), record);
    index(record);
  }

  const ready = (async () => {
    await Promise.all([
      mkdir(runDir, { recursive: true, mode: 0o700 }),
      mkdir(mediaDir, { recursive: true, mode: 0o700 })
    ]);
    const files = new Set(await readdir(mediaDir));
    for (const name of await readdir(runDir)) {
      const id = name.slice(0, -5);
      if (!name.endsWith('.json') || (!RUN_ID_RE.test(id) && !DELETION_ID_RE.test(id))) continue;
      try {
        const record = JSON.parse(await readFile(join(runDir, name), 'utf8'));
        if (record?.id !== id || !Array.isArray(record.media)) continue;
        record.media = record.media.filter(item => MUSE_MEDIA_NAME_RE.test(item?.id) && files.has(item.id));
        index(record);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        console.warn('Muse 运行记录无法读取', name);
      }
    }
  })();

  async function save(thread, message) {
    if (!message || !RUN_ID_RE.test(message.turnId)) return;
    await ready;
    const current = runs.get(message.turnId);
    const status = terminal.has(message.stage) ? message.stage : 'running';
    if (current?.status === status) return;

    const generatedMedia = [];
    for (const attachment of message.attachments || []) {
      const { id, type, name, size, duration } = attachment;
      if (!MUSE_MEDIA_NAME_RE.test(id) || (type !== 'image' && type !== 'video')) continue;
      try {
        await stat(join(mediaDir, id));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      generatedMedia.push({ id, type, name, size, duration, threadId: thread.id, startedAt: message.createdAt, userId: thread.authorId, turnId: message.turnId });
    }

    const record = {
      id: message.turnId,
      userId: thread.authorId,
      accountLabel: thread.accountLabel || null,
      startedAt: message.createdAt,
      finishedAt: status === 'running' ? null : message.updatedAt,
      status,
      reason: status === 'failed' ? (Object.hasOwn(reasons, message.failureKind) ? reasons[message.failureKind] : reasons.generation) : null,
      images: message.usage?.images ?? generatedMedia.filter(item => item.type === 'image').length,
      videoCount: generatedMedia.filter(item => item.type === 'video').length,
      videos: message.usage?.videos ?? generatedMedia.filter(item => item.type === 'video').length,
      media: generatedMedia
    };
    await writeRun(record);
  }

  return {
    ready,
    save,
    async queueDeletion(id, thread, startedAt) {
      const target = museSideThreadUrl(thread.museThreadUrl);
      const protocolSessionId = typeof thread.museProtocolSessionId === 'string' && thread.museProtocolSessionId.trim()
        ? thread.museProtocolSessionId.trim()
        : (target?.pathname.slice('/thread/'.length) ?? null);
      const driver = thread.museDriver || (thread.museProtocolSessionId ? 'protocol' : 'browser');
      const record = {
        id,
        kind: 'thread_delete',
        driver,
        userId: thread.authorId,
        threadId: thread.id,
        threadUrl: target?.href ?? (protocolSessionId ? `https://muse.ai/thread/${protocolSessionId}` : null),
        remoteThreadId: protocolSessionId,
        protocolSessionId,
        accountId: thread.accountId,
        accountLabel: thread.accountLabel || null,
        startedAt,
        finishedAt: null,
        status: 'running',
        pending: true,
        reason: null,
        media: []
      };
      await writeRun(record);
      return record;
    },
    async updateDeletion(record, changes) {
      await writeRun({ ...record, ...changes });
    },
    unfinishedDeletions() {
      return [...runs.values()].filter(record => record.kind === 'thread_delete' && record.status === 'running');
    },
    listRuns(status, page, pageSize) {
      const matches = [...runs.values()].filter(item => !status || item.status === status);
      return pageOf(matches.map(({ media: files, threadUrl, accountId, pending, verifyOnly, protocolSessionId, ...run }) => run), page, pageSize);
    },
    listMedia(type, page, pageSize) {
      return pageOf([...media.values()].filter(item => !type || item.type === type), page, pageSize);
    },
    mediaEntry(id) {
      const item = media.get(id);
      if (!item) throw new HttpError(404, '生成媒体不存在。');
      return item;
    },
    async file(id) {
      this.mediaEntry(id);
      const path = join(mediaDir, id);
      const info = await stat(path).catch(error => {
        if (error.code === 'ENOENT') throw new HttpError(404, '生成媒体不存在。');
        throw error;
      });
      return { path, size: info.size, mtimeMs: info.mtimeMs, mime: EXT_TO_MIME[extname(id)] || 'application/octet-stream' };
    },
    async removeMedia(id) {
      const item = this.mediaEntry(id);
      await unlink(join(mediaDir, id)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      const previous = runs.get(item.turnId);
      const record = { ...previous, media: previous.media.filter(entry => entry.id !== id) };
      await writeRun(record);
    }
  };
}
