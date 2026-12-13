import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from './storage.mjs';
import { renameWithRetry } from './write-lock.mjs';

const DEFAULT_LIMITS = { imageDaily: 20, videoDaily: 5 };
const RECENT_LIMIT = 20;
const RETENTION_DAYS = 30;
const BEIJING_DATE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
export const VIDEO_QUOTA_UNIT_SECONDS = 10;
export const VIDEO_QUOTA_TOLERANCE_SECONDS = 0.5;

export function videoQuotaUnits(duration) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > 86400) return 1;
  if (duration <= VIDEO_QUOTA_UNIT_SECONDS + VIDEO_QUOTA_TOLERANCE_SECONDS) return 1;
  return Math.max(1, Math.ceil((duration - VIDEO_QUOTA_TOLERANCE_SECONDS) / VIDEO_QUOTA_UNIT_SECONDS));
}

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isId = value => typeof value === 'string' && value.trim().length > 0;
const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const validLimits = value => isRecord(value) && isCount(value.imageDaily) && isCount(value.videoDaily);
const own = (record, key) => (Object.hasOwn(record, key) ? record[key] : undefined);

function httpError(status, message, code) {
  const err = new HttpError(status, message);
  if (code) err.code = code;
  return err;
}

function check(condition, message, status = 400, code) {
  if (!condition) throw httpError(status, message, code);
}

function computeTotals(turns, kindField, date, limit) {
  let used = 0;
  for (const turn of turns) {
    if (turn.acceptedDate !== date) continue;
    used += Number(turn[kindField] || 0);
  }
  return { limit, used, remaining: Math.max(0, limit - used) };
}

function pruneOldTurns(turns, cutoffDate) {
  const out = {};
  for (const [id, turn] of Object.entries(turns || {})) {
    if (turn?.acceptedDate && turn.acceptedDate >= cutoffDate) out[id] = turn;
  }
  return out;
}

/**
 * Independent daily quota ledger for Muse Chat (`<storageRoot>/muse-chat/quota.json`).
 * Pure text turns cost 0; images settle by count and videos settle per 10 s (with 0.5 s tolerance).
 */
export function createMuseQuota(storageRoot, { isActiveUser, now = Date.now }) {
  const dir = join(storageRoot, 'muse-chat');
  const filePath = join(dir, 'quota.json');
  let state = { version: 1, defaults: null, users: {} };
  let queue = Promise.resolve();

  function serial(action) {
    const result = queue.then(async () => {
      await ready;
      return action();
    });
    queue = result.then(() => {}, () => {});
    return result;
  }

  async function saveState(next) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      await renameWithRetry(temp, filePath);
    } catch (error) {
      await unlink(temp).catch(cleanupError => {
        if (cleanupError.code !== 'ENOENT') throw cleanupError;
      });
      throw error;
    }
    state = next;
  }

  const ready = (async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let raw;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    const saved = JSON.parse(raw);
    if (!isRecord(saved) || saved.version !== 1 || !isRecord(saved.users)) {
      throw new Error('Muse 对话额度账本格式不正确。');
    }
    if (saved.defaults !== null && saved.defaults !== undefined) {
      if (!isRecord(saved.defaults) || !validLimits(saved.defaults) || !isDate(saved.defaults.effectiveDate) || !Number.isFinite(saved.defaults.updatedAt)) {
        throw new Error('Muse 对话全局默认额度格式不正确。');
      }
    }
    state = { version: 1, defaults: saved.defaults ?? null, users: saved.users };
  })();

  const accountFor = userId => own(state.users, userId) ?? { limits: null, turns: {} };

  function effectiveDefaults(date) {
    const saved = state.defaults;
    if (!saved) return DEFAULT_LIMITS;
    return date < saved.effectiveDate
      ? { imageDaily: saved.previousImageDaily, videoDaily: saved.previousVideoDaily }
      : saved;
  }

  async function activeAccount(userId) {
    const account = await isActiveUser(userId);
    return account?.id === userId ? account : null;
  }

  async function requireAdmin(adminId, userId) {
    check(isId(adminId) && isId(userId), '用户编号不正确。');
    check((await activeAccount(adminId))?.role === 'admin', '仅管理员可以管理 Muse 对话额度。', 403);
  }

  function recentRecords(turns) {
    return Object.values(turns)
      .sort((a, b) => (b.settledAt || 0) - (a.settledAt || 0))
      .slice(0, RECENT_LIMIT)
      .map(item => ({ ...item }));
  }

  function statusFor(user, date) {
    const { limits, turns } = accountFor(user.id);
    const defaults = effectiveDefaults(date);
    const imageDaily = limits?.imageDaily ?? defaults.imageDaily;
    const videoDaily = limits?.videoDaily ?? defaults.videoDaily;
    const entries = Object.values(turns || {});
    const exempt = user.role === 'admin';
    const imageStats = computeTotals(entries, 'images', date, imageDaily);
    const videoStats = computeTotals(entries, 'videos', date, videoDaily);
    return {
      userId: user.id,
      date,
      imageDaily,
      videoDaily,
      customLimits: Boolean(limits),
      exempt,
      defaultImageDaily: defaults.imageDaily,
      defaultVideoDaily: defaults.videoDaily,
      image: exempt ? { ...imageStats, remaining: null } : imageStats,
      video: exempt ? { ...videoStats, remaining: null } : videoStats,
      records: recentRecords(turns || {})
    };
  }

  return {
    ready,
    async status(userId) {
      await ready;
      check(isId(userId), '用户编号不正确。');
      const user = await activeAccount(userId);
      check(user, '此账号不可用。', 403);
      return statusFor(user, BEIJING_DATE.format(now()));
    },
    async settings(adminId) {
      await ready;
      check(isId(adminId), '用户编号不正确。');
      check((await activeAccount(adminId))?.role === 'admin', '仅管理员可以管理 Muse 对话额度。', 403);
      const today = BEIJING_DATE.format(now());
      const defaults = effectiveDefaults(today);
      const saved = state.defaults;
      const pending = saved && saved.effectiveDate > today ? saved : null;
      return {
        imageDaily: defaults.imageDaily,
        videoDaily: defaults.videoDaily,
        effectiveDate: pending?.effectiveDate ?? null,
        pendingImageDaily: pending?.imageDaily ?? null,
        pendingVideoDaily: pending?.videoDaily ?? null
      };
    },
    saveDefaults(adminId, input) {
      return serial(async () => {
        check(validLimits(input), '每日额度必须为非负整数。');
        check((await activeAccount(adminId))?.role === 'admin', '仅管理员可以管理 Muse 对话额度。', 403);
        const today = BEIJING_DATE.format(now());
        const current = effectiveDefaults(today);
        const effectiveDate = BEIJING_DATE.format(now() + 86400_000);
        await saveState({
          ...state,
          defaults: {
            imageDaily: input.imageDaily,
            videoDaily: input.videoDaily,
            previousImageDaily: current.imageDaily,
            previousVideoDaily: current.videoDaily,
            effectiveDate,
            updatedAt: now()
          }
        });
        return {
          imageDaily: input.imageDaily,
          videoDaily: input.videoDaily,
          effectiveDate,
          currentImageDaily: current.imageDaily,
          currentVideoDaily: current.videoDaily
        };
      });
    },
    setLimits(adminId, userId, limits) {
      return serial(async () => {
        check(validLimits(limits), '每日额度必须为非负整数。');
        await requireAdmin(adminId, userId);
        const user = await activeAccount(userId);
        check(user, '目标账号不存在或不可用。', 404);
        const account = accountFor(userId);
        await saveState({
          ...state,
          users: {
            ...state.users,
            [userId]: { ...account, limits: { imageDaily: limits.imageDaily, videoDaily: limits.videoDaily } }
          }
        });
        return statusFor(user, BEIJING_DATE.format(now()));
      });
    },
    resetLimits(adminId, userId) {
      return serial(async () => {
        await requireAdmin(adminId, userId);
        const user = await activeAccount(userId);
        check(user, '目标账号不存在或不可用。', 404);
        const account = accountFor(userId);
        if (account.limits !== null) {
          await saveState({
            ...state,
            users: { ...state.users, [userId]: { ...account, limits: null } }
          });
        }
        return statusFor(user, BEIJING_DATE.format(now()));
      });
    },
    async checkBeforeTurn(userId) {
      await ready;
      check(isId(userId), '用户编号不正确。');
      const user = await activeAccount(userId);
      check(user, '此账号不可用。', 403);
      const acceptedDate = BEIJING_DATE.format(now());
      if (user.role === 'admin') {
        return {
          acceptedDate,
          exempt: true,
          imageRemaining: null,
          videoRemaining: null,
          allowImageDelivery: true,
          allowVideoDelivery: true
        };
      }
      const snapshot = statusFor(user, acceptedDate);
      const imageRemaining = snapshot.image.remaining;
      const videoRemaining = snapshot.video.remaining;
      if (imageRemaining <= 0 && videoRemaining <= 0) {
        throw httpError(429, '今日 Muse 对话的图片与视频额度均已用完，明日北京时间 0 点重置。', 'quota_exhausted');
      }
      return {
        acceptedDate,
        exempt: false,
        imageRemaining,
        videoRemaining,
        allowImageDelivery: imageRemaining >= 1,
        allowVideoDelivery: videoRemaining >= 1
      };
    },
    undoUndeliveredTurn(userId, threadId, turnId) {
      return serial(async () => {
        const account = accountFor(userId);
        const turns = account.turns || {};
        if (own(turns, turnId)?.threadId !== threadId) return;
        const remaining = { ...turns };
        delete remaining[turnId];
        await saveState({
          ...state,
          users: { ...state.users, [userId]: { ...account, turns: remaining } }
        });
      });
    },
    recordTurnUsage(userId, { turnId, threadId, acceptedDate, images = 0, videos = 0, hiddenImages = 0, hiddenVideos = 0 }) {
      return serial(async () => {
        check(isId(userId) && isId(turnId) && isId(threadId) && isDate(acceptedDate), '额度结算参数不正确。');
        check(isCount(images) && isCount(videos) && isCount(hiddenImages) && isCount(hiddenVideos), '实际生成数量不正确。');
        const account = accountFor(userId);
        const existing = own(account.turns || {}, turnId);
        if (existing) {
          check(
            existing.images === images && existing.videos === videos &&
            existing.hiddenImages === hiddenImages && existing.hiddenVideos === hiddenVideos,
            '该对话轮次已按其他数量结算。',
            409
          );
          return { ...existing, created: false };
        }
        // Pure text turns with 0 media and 0 hidden items cost nothing and do not bloat quota.json.
        if (images === 0 && videos === 0 && hiddenImages === 0 && hiddenVideos === 0) {
          return {
            turnId,
            userId,
            threadId,
            acceptedDate,
            images: 0,
            videos: 0,
            hiddenImages: 0,
            hiddenVideos: 0,
            settledAt: now(),
            created: false
          };
        }
        const cutoffDate = BEIJING_DATE.format(now() - RETENTION_DAYS * 86400_000);
        const prunedTurns = pruneOldTurns(account.turns, cutoffDate);
        const record = {
          turnId,
          userId,
          threadId,
          acceptedDate,
          images,
          videos,
          hiddenImages,
          hiddenVideos,
          settledAt: now()
        };
        await saveState({
          ...state,
          users: {
            ...state.users,
            [userId]: { ...account, turns: { ...prunedTurns, [turnId]: record } }
          }
        });
        return { ...record, created: true };
      });
    }
  };
}
