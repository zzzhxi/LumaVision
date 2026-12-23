import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renameWithRetry } from './write-lock.mjs';
import { HttpError } from './storage.mjs';

const defaultLimits = { imageDaily: 20, videoDaily: 5 };
const recentLimit = 20;
const beijingDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const accountDefaults = { limits: null, jobs: {} };
const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isId = value => typeof value === 'string' && value.trim().length > 0;
const isKind = kind => kind === 'image' || kind === 'video';
const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const own = (record, key) => Object.hasOwn(record, key) ? record[key] : undefined;
const check = (condition, message, status = 400) => {
  if (!condition) throw new HttpError(status, message);
};
const validCategory = value => isId(value) && value === value.trim() && value.length <= 30;
const keyFor = (kind, category) => kind + ':' + category;

function validCategories(rows) {
  if (rows === undefined) return true;
  if (!Array.isArray(rows)) return false;
  const keys = new Set();
  for (const row of rows) {
    if (!isRecord(row) || !isKind(row.kind) || !validCategory(row.category) || !isCount(row.limit)) return false;
    const key = keyFor(row.kind, row.category);
    if (keys.has(key)) return false;
    keys.add(key);
  }
  return true;
}

function validLimits(value, personal = false) {
  const valid = count => isCount(count) || (personal && count === null);
  return isRecord(value) && valid(value.imageDaily) && valid(value.videoDaily) && validCategories(value.categoryLimits);
}

function readLimits(input, previous, personal = false) {
  check(validLimits(input, personal), '额度须为非负整数，模型分类须有效且不能重复。');
  // 兼容只更新原有两项默认值的客户端，显式传空数组才清除分类设置。
  const rows = input.categoryLimits ?? previous?.categoryLimits ?? [];
  const limits = { imageDaily: input.imageDaily, videoDaily: input.videoDaily };
  if (rows.length) limits.categoryLimits = rows.map(({ kind, category, limit }) => ({ kind, category, limit }));
  return limits;
}

// 仅额度设置参与版本比较，任务预占和结算不应使管理表单失效。
function validRevision(revision, versioned) {
  if (revision === undefined) return versioned === undefined;
  return isCount(revision) && typeof versioned === 'boolean';
}

function checkRevision(current, expected, required) {
  // 旧页面只能管理尚未通过新版保存的配置。首次版本化写入后，恢复默认也不能降级。
  if (expected === undefined && !required) return;
  check(isCount(expected), '请刷新页面并重新读取额度设置后再操作。');
  check(expected === current, '额度设置已被修改，请重新读取后再操作。当前输入尚未保存。', 409);
}

function limitFor(limits, kind, category) {
  return limits?.categoryLimits?.find(row => row.kind === kind && row.category === category)?.limit
    ?? limits?.[kind + 'Daily'];
}

function uniqueCategories(...lists) {
  const rows = new Map();
  for (const list of lists) {
    for (const { kind, category } of list ?? []) {
      if (category) rows.set(keyFor(kind, category), { kind, category });
    }
  }
  return [...rows.values()];
}

function totals(jobs, kind, date, limit, category, exempt = false) {
  let used = 0;
  let reserved = 0;
  for (const job of jobs) {
    if (job.kind !== kind || job.acceptedDate !== date) continue;
    // 无法还原分类的旧任务在当日仍占用同类型额度，避免升级时重复发放。
    if (category && job.category && job.category !== category) continue;
    if (job.status === 'pending') reserved += job.amount;
    else used += job.actual;
  }
  return { limit, used, reserved, remaining: exempt || limit === null ? null : Math.max(0, limit - used - reserved) };
}

// 账本版本 2 移除个人 API Key，并支持带生效日期的全局默认额度。
function upgrade(saved) {
  if (saved?.version === 2 && isRecord(saved.users)) {
    const next = { version: 2, defaults: saved.defaults ?? null, users: saved.users };
    for (const key of ['rollbackBatchId', 'rollbackSnapshot', 'restoredBatchId']) {
      if (Object.hasOwn(saved, key)) next[key] = saved[key];
    }
    return next;
  }
  if (saved?.version !== 1 || !isRecord(saved.users)) throw new Error('每日额度账本格式不正确。');
  const users = {};
  for (const [userId, account] of Object.entries(saved.users)) {
    if (!isRecord(account) || !isCount(account.imageDaily) || !isCount(account.videoDaily) || !isRecord(account.jobs)) {
      throw new Error('每日额度账本格式不正确。');
    }
    // v1 在创建 Key 时会把当时的默认值写进账号记录；等于旧默认值的记录应继续跟随全局默认。
    const limits = account.imageDaily === defaultLimits.imageDaily && account.videoDaily === defaultLimits.videoDaily
      ? null : { imageDaily: account.imageDaily, videoDaily: account.videoDaily };
    users[userId] = { limits, jobs: account.jobs };
  }
  return { version: 2, defaults: null, users };
}

function validDefaults(defaults) {
  return defaults === null || (validLimits(defaults) && isDate(defaults.effectiveDate) &&
    Number.isFinite(defaults.updatedAt) && isCount(defaults.previousImageDaily) &&
    isCount(defaults.previousVideoDaily) && validCategories(defaults.previousCategoryLimits) &&
    validRevision(defaults.revision, defaults.limitsVersioned));
}

// 在线迁移和离线转换必须对最终写入的全部规则与任务执行相同检查。
export function validateAccessLedger(saved) {
  const requireValid = condition => {
    if (!condition) throw new Error('每日额度账本格式不正确。');
  };
  requireValid(saved?.version === 2 && isRecord(saved.users) && validDefaults(saved.defaults ?? null));
  const jobOwners = new Map();
  for (const [userId, account] of Object.entries(saved.users)) {
    requireValid(isId(userId) && isRecord(account) && isRecord(account.jobs) && (account.limits === null || validLimits(account.limits, true)));
    const inherited = account.limits?.inheritedDefaults;
    if (inherited !== undefined) {
      requireValid(isRecord(inherited) && Object.keys(inherited).length > 0 && Object.entries(inherited).every(
        ([key, value]) => (key === 'imageDaily' || key === 'videoDaily') && value === true));
    }
    requireValid(validRevision(account.limitsRevision, account.limitsVersioned));
    for (const [jobId, job] of Object.entries(account.jobs)) {
      requireValid(isId(jobId) && job?.jobId === jobId && job.userId === userId && isKind(job.kind) &&
        isDate(job.acceptedDate) && Number.isFinite(job.acceptedAt) &&
        isCount(job.amount) && job.amount > 0 && !jobOwners.has(jobId));
      requireValid(job.status === 'pending' ? job.actual === null && job.settledAt === null :
        Number.isFinite(job.settledAt) && (job.status === 'released' ? job.actual === 0 :
          job.status === 'settled' && isCount(job.actual) && job.actual > 0 && job.actual <= job.amount));
      requireValid(job.category === undefined || validCategory(job.category));
      jobOwners.set(jobId, userId);
    }
  }
  return jobOwners;
}

function validSnapshot(snap) {
  return isRecord(snap) && snap.version === 2 && isId(snap.batchId) && isId(snap.targetFile) &&
    validDefaults(snap.defaults) && isRecord(snap.users) &&
    Object.entries(snap.users).every(([id, user]) => isId(id) && isRecord(user) && user.limits?.inheritedDefaults === undefined &&
      (user.limits === null || validLimits(user.limits, true)) &&
      validRevision(user.limitsRevision, user.limitsVersioned));
}

function hasRollbackMarkers(saved) {
  return Object.hasOwn(saved, 'rollbackBatchId') || Object.hasOwn(saved, 'rollbackSnapshot') ||
    Object.values(saved.users).some(account => Object.hasOwn(account, 'rollbackBatchId') ||
      account.limits?.inheritedDefaults !== undefined);
}

export const ROLLBACK_SNAPSHOT_FILENAME = 'api-access.rollback-snapshot.json';

export function applyRollbackSnapshot(saved, externalSnapshot = null, {
  ledgerBatchId = null,
  ledgerFile = 'api-access.json',
  today = null,
  confirmedBatchId = null
} = {}) {
  let restoredUsers = 0;
  const snap = externalSnapshot ?? saved.rollbackSnapshot;
  if (!validSnapshot(snap)) {
    return { changed: false, restoredUsers: 0, ignored: true, reason: 'invalid_snapshot' };
  }
  if (!hasRollbackMarkers(saved) && saved.restoredBatchId === snap.batchId) {
    return { changed: false, restoredUsers: 0, ignored: true, reason: 'already_restored' };
  }
  const ledgerBatchIds = new Set();
  if (typeof ledgerBatchId === 'string' && ledgerBatchId) ledgerBatchIds.add(ledgerBatchId);
  if (typeof saved.rollbackBatchId === 'string' && saved.rollbackBatchId) ledgerBatchIds.add(saved.rollbackBatchId);
  for (const acc of Object.values(saved.users || {})) {
    if (isRecord(acc) && Object.hasOwn(acc, 'rollbackBatchId') && !isId(acc.rollbackBatchId)) {
      return { changed: false, restoredUsers: 0, ignored: true, reason: 'batch_mismatch' };
    }
    if (isRecord(acc) && typeof acc.rollbackBatchId === 'string' && acc.rollbackBatchId) {
      ledgerBatchIds.add(acc.rollbackBatchId);
    }
  }

  if (Object.hasOwn(saved, 'rollbackBatchId') && !isId(saved.rollbackBatchId)) {
    return { changed: false, restoredUsers: 0, ignored: true, reason: 'batch_mismatch' };
  }
  if (ledgerFile && snap.targetFile !== ledgerFile) {
    return { changed: false, restoredUsers: 0, ignored: true, reason: 'target_file_mismatch' };
  }
  if (confirmedBatchId !== null && confirmedBatchId !== snap.batchId) {
    return { changed: false, restoredUsers: 0, ignored: true, reason: 'batch_mismatch' };
  }
  if (ledgerBatchIds.size > 0) {
    if (ledgerBatchIds.size > 1 || !ledgerBatchIds.has(snap.batchId)) {
      return { changed: false, restoredUsers: 0, ignored: true, reason: 'batch_mismatch' };
    }
  }
  const snapDefRev = isRecord(snap.defaults) && isCount(snap.defaults.revision) ? snap.defaults.revision : 0;
  const curDefRev = isRecord(saved.defaults) && isCount(saved.defaults.revision) ? saved.defaults.revision : null;
  let hasHigherRevision = curDefRev !== null && curDefRev > snapDefRev;
  let hasLegacyMarker = Boolean(isRecord(saved.defaults) && saved.defaults.revision === undefined);
  for (const [uid, acc] of Object.entries(saved.users || {})) {
    if (!isRecord(acc)) continue;
    if (isRecord(acc.limits?.inheritedDefaults)) hasLegacyMarker = true;
    if (acc.limits !== null && acc.limitsRevision === undefined) hasLegacyMarker = true;
    const sUser = own(snap.users, uid);
    const sRev = sUser && isCount(sUser.limitsRevision) ? sUser.limitsRevision : 0;
    if (isCount(acc.limitsRevision) && acc.limitsRevision > sRev) hasHigherRevision = true;
  }
  if (hasHigherRevision && !hasLegacyMarker && !ledgerBatchIds.has(snap.batchId)) {
    return { changed: false, restoredUsers: 0, ignored: true, reason: 'stale_snapshot' };
  }

  if (!ledgerBatchIds.size && confirmedBatchId !== snap.batchId) {
    return { changed: false, restoredUsers: 0, ignored: true, reason: 'unverified_pairing' };
  }

  const snapDef = snap.defaults;
  const curDef = isRecord(saved.defaults) ? saved.defaults : null;
  if (!curDef && snapDef) {
    saved.defaults = structuredClone(snapDef);
  } else if (curDef) {
    const missingFields = Boolean(
      snapDef && (
        (snapDef.revision !== undefined && curDef.revision === undefined) ||
        (snapDef.limitsVersioned !== undefined && curDef.limitsVersioned === undefined) ||
        (snapDef.categoryLimits?.length && curDef.categoryLimits === undefined) ||
        (snapDef.previousCategoryLimits?.length && curDef.previousCategoryLimits === undefined)
      )
    );
    const alreadyNewer = Boolean(
      snapDef &&
      isCount(curDef.revision) &&
      isCount(snapDef.revision) &&
      curDef.revision > snapDef.revision &&
      !missingFields
    );
    const valueChanged = Boolean(
      snapDef && (
        curDef.updatedAt !== snapDef.updatedAt ||
        curDef.imageDaily !== snapDef.imageDaily ||
        curDef.videoDaily !== snapDef.videoDaily ||
        curDef.previousImageDaily !== snapDef.previousImageDaily ||
        curDef.previousVideoDaily !== snapDef.previousVideoDaily ||
        curDef.effectiveDate !== snapDef.effectiveDate
      )
    );
    const legacyEdited = !alreadyNewer && (!snapDef || valueChanged || missingFields);
    if (legacyEdited) {
      const nextDef = { ...curDef };
      if (curDef.categoryLimits === undefined && snapDef?.categoryLimits?.length) {
        nextDef.categoryLimits = structuredClone(snapDef.categoryLimits);
      }
      if (curDef.previousCategoryLimits === undefined && snapDef) {
        const snapAlreadyEffective = !snapDef.effectiveDate ||
          (isDate(curDef.effectiveDate) && curDef.effectiveDate > snapDef.effectiveDate) ||
          (isDate(today) && today >= snapDef.effectiveDate && isDate(curDef.effectiveDate) && today < curDef.effectiveDate);
        const activePrevCats = snapAlreadyEffective
          ? snapDef.categoryLimits
          : snapDef.previousCategoryLimits;
        if (activePrevCats?.length) {
          nextDef.previousCategoryLimits = structuredClone(activePrevCats);
        }
      }
      const baseRev = Math.max(snapDef?.revision ?? 0, curDef.revision ?? 0);
      nextDef.revision = baseRev + 1;
      nextDef.limitsVersioned = Boolean(snapDef?.limitsVersioned || curDef.limitsVersioned || !snapDef || valueChanged);
      saved.defaults = nextDef;
    }
  }

  const snapUsers = snap.users;
  for (const [userId, account] of Object.entries(saved.users)) {
    if (!isRecord(account)) continue;
    const snapUser = isRecord(own(snapUsers, userId)) ? snapUsers[userId] : null;
    if (isRecord(account.limits?.inheritedDefaults)) {
      const inherited = account.limits.inheritedDefaults;
      if (inherited.imageDaily === true) account.limits.imageDaily = null;
      if (inherited.videoDaily === true) account.limits.videoDaily = null;
      delete account.limits.inheritedDefaults;
      if (snapUser) {
        if (account.limits.categoryLimits === undefined && snapUser.limits?.categoryLimits?.length) {
          account.limits.categoryLimits = structuredClone(snapUser.limits.categoryLimits);
        }
        const maxRev = Math.max(account.limitsRevision ?? 0, snapUser.limitsRevision ?? 0);
        if (snapUser.limitsRevision !== undefined && account.limitsRevision !== maxRev) {
          account.limitsRevision = maxRev;
        }
        if (account.limitsRevision !== undefined) {
          account.limitsVersioned = Boolean(snapUser.limitsVersioned || account.limitsVersioned);
        }
      }
      restoredUsers++;
      continue;
    }
    if (!snapUser) {
      if (account.limits !== null && account.limitsRevision === undefined) {
        account.limitsRevision = 1;
        account.limitsVersioned = true;
        restoredUsers++;
      }
      continue;
    }
    if (isCount(account.limitsRevision) && isCount(snapUser.limitsRevision) && account.limitsRevision > snapUser.limitsRevision) {
      continue;
    }
    const prevLimits = snapUser.limits ?? null;
    const curLimits = account.limits ?? null;
    const sameNullness = (prevLimits === null) === (curLimits === null);
    const sameBase = sameNullness && (
      curLimits === null ||
      (curLimits.imageDaily === prevLimits.imageDaily && curLimits.videoDaily === prevLimits.videoDaily)
    );
    const lostCategories = Boolean(
      curLimits !== null &&
      prevLimits?.categoryLimits?.length &&
      curLimits.categoryLimits === undefined
    );
    if (!sameBase || lostCategories) {
      if (lostCategories) {
        curLimits.categoryLimits = structuredClone(prevLimits.categoryLimits);
      }
      const baseRev = Math.max(account.limitsRevision ?? 0, snapUser.limitsRevision ?? 0);
      account.limitsRevision = baseRev + 1;
      account.limitsVersioned = Boolean(snapUser.limitsVersioned || account.limitsVersioned || !sameBase);
      restoredUsers++;
    } else if (snapUser.limitsRevision !== undefined && account.limitsRevision === undefined) {
      account.limitsRevision = snapUser.limitsRevision;
      account.limitsVersioned = Boolean(snapUser.limitsVersioned);
      restoredUsers++;
    }
  }

  for (const account of Object.values(saved.users || {})) {
    if (isRecord(account) && Object.hasOwn(account, 'rollbackBatchId')) {
      delete account.rollbackBatchId;
    }
  }
  delete saved.rollbackSnapshot;
  delete saved.rollbackBatchId;
  validateAccessLedger(saved);
  saved.restoredBatchId = snap.batchId;
  return { changed: true, restoredUsers, ignored: false };
}

export function createApiAccess(storageRoot, { isActiveUser, now = Date.now, categories = () => [], recoverCategory }) {
  const path = join(storageRoot, 'api-access.json');
  const rollbackSnapshotPath = join(storageRoot, ROLLBACK_SNAPSHOT_FILENAME);
  let jobOwners = new Map();
  let recoveryPending = false;
  const requireRecovered = () => check(!recoveryPending, '每日额度账本待恢复，暂时无法提交新任务或修改额度，请联系管理员。', 503);
  let state = { version: 2, defaults: null, users: {} };
  let queue = Promise.resolve();

  const ready = (async () => {
    let raw;
    try { raw = await readFile(path, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try {
        await readFile(rollbackSnapshotPath);
      } catch (snapshotError) {
        if (snapshotError.code === 'ENOENT') return;
        throw snapshotError;
      }
      recoveryPending = true;
      console.warn('每日额度账本缺失但存在回滚快照，已暂停新预留。');
      return;
    }
    const original = JSON.parse(raw);
    let saved = upgrade(original);
    jobOwners = validateAccessLedger(saved);
    let migrated = original.version !== 2;
    let snapshot;
    let snapshotPresent = false;
    try {
      const snapRaw = await readFile(rollbackSnapshotPath, 'utf8');
      snapshotPresent = true;
      snapshot = JSON.parse(snapRaw);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    const today = beijingDate.format(now());
    const marked = hasRollbackMarkers(saved);
    let consumed = false;
    if (snapshotPresent || marked) {
      const next = structuredClone(saved);
      const result = snapshotPresent && !validSnapshot(snapshot)
        ? { ignored: true, reason: 'invalid_snapshot' }
        : applyRollbackSnapshot(next, snapshot, { today });
      if (result.ignored) {
        // 旧程序写回后会丢失顶层批次。拒绝合并时不能仅凭通用上限继续发放额度。
        recoveryPending = marked || (!isId(saved.restoredBatchId) && result.reason !== 'stale_snapshot');
        if (recoveryPending) console.warn('每日额度账本待恢复，已暂停新预留并保留恢复材料。', result.reason);
      } else {
        saved = next;
        consumed = snapshotPresent;
        migrated = true;
      }
    }
    for (const account of Object.values(saved.users)) {
      for (const job of Object.values(account.jobs)) {
        if (!job.category && recoverCategory && (job.acceptedDate === today || job.status === 'pending')) {
          const category = await recoverCategory(job);
          if (validCategory(category)) {
            job.category = category;
            migrated = true;
          }
        }
      }
    }
    state = saved;
    if (migrated && !recoveryPending) await saveState(saved);
    if (consumed) {
      await unlink(rollbackSnapshotPath).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  })();

  const accountFor = userId => own(state.users, userId) ?? accountDefaults;
  // 已保存的默认值在设定当日仍沿用旧默认，从次日北京时间 0 点起生效。
  function effectiveDefaults(date) {
    const saved = state.defaults;
    if (!saved) return defaultLimits;
    return date < saved.effectiveDate ? { imageDaily: saved.previousImageDaily, videoDaily: saved.previousVideoDaily,
      categoryLimits: saved.previousCategoryLimits } : saved;
  }

  function serial(action) {
    const result = queue.then(async () => {
      await ready;
      return action();
    });
    queue = result.then(() => {}, () => {});
    return result;
  }

  async function saveState(next) {
    await mkdir(storageRoot, { recursive: true });
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
      await renameWithRetry(temp, path);
    } catch (error) {
      if (error.code !== 'EEXIST') {
        await unlink(temp).catch(cleanupError => {
          if (cleanupError.code !== 'ENOENT') throw new AggregateError([error, cleanupError], '保存每日额度账本与清理临时文件失败。');
        });
      }
      throw error;
    }
    state = next;
  }

  async function activeAccount(userId) {
    const account = await isActiveUser(userId);
    return account?.id === userId ? account : null;
  }

  async function requireAdmin(adminId, userId) {
    check(isId(adminId) && isId(userId), '用户编号不正确。');
    check((await activeAccount(adminId))?.role === 'admin', '仅管理员可以管理每日额度。', 403);
  }

  async function statusFor(user, date, manage = false) {
    const catalogue = await categories(manage);
    const { limits, jobs, limitsRevision = 0 } = accountFor(user.id);
    const defaults = effectiveDefaults(date);
    const imageDaily = limits?.imageDaily ?? defaults.imageDaily;
    const videoDaily = limits?.videoDaily ?? defaults.videoDaily;
    const entries = Object.values(jobs);
    const today = entries.filter(job => job.acceptedDate === date);
    const exempt = user.role === 'admin';
    const rows = uniqueCategories(catalogue, today, manage ? limits?.categoryLimits : []).map(({ kind, category }) => {
      const defaultLimit = limitFor(defaults, kind, category);
      const limit = limitFor(limits, kind, category) ?? defaultLimit;
      return { kind, category, ...totals(today, kind, date, limit, category, exempt),
        ...(manage ? { defaultLimit } : {}) };
    });
    // 旧接口保留按类型的真实用量。多个分类时没有统一的上限或剩余值。
    const summary = (kind, fallback) => {
      const groups = rows.filter(row => row.kind === kind);
      const limit = groups.length > 1 ? null : groups[0]?.limit ?? fallback;
      return totals(today, kind, date, limit, undefined, exempt);
    };
    return {
      userId: user.id, date, imageDaily, videoDaily, exempt,
      ...(recoveryPending ? { recoveryPending: true } : {}),
      defaultImageDaily: defaults.imageDaily, defaultVideoDaily: defaults.videoDaily,
      image: summary('image', imageDaily), video: summary('video', videoDaily),
      categories: rows,
      hasUnclassified: today.some(job => !job.category && job.status !== 'released'),
      ...(manage ? { customLimits: structuredClone(limits), revision: limitsRevision } : {}),
      records: recentRecords(entries),
      pending: entries.filter(job => job.status === 'pending').map(job => ({ ...job }))
    };
  }

  function recentRecords(jobs) {
    return jobs.filter(job => job.status !== 'pending').sort((left, right) => right.settledAt - left.settledAt)
      .slice(0, recentLimit).map(job => ({ ...job }));
  }

  function validateJob(userId, kind, jobId) {
    check(isId(userId) && isId(jobId) && isKind(kind), '额度任务参数不正确。');
  }

  function settle(userId, kind, jobId, actual) {
    return serial(async () => {
      validateJob(userId, kind, jobId);
      check(isCount(actual), '实际生成数量不正确。');
      const account = accountFor(userId);
      const job = own(account.jobs, jobId);
      check(job, '额度任务不存在。', 404);
      check(job.kind === kind, '任务已绑定其他生成类型。', 409);
      if (job.status !== 'pending') {
        check(job.actual === actual, '额度任务已按其他数量结算。', 409);
        return { ...job };
      }
      check(actual <= job.amount, '实际生成数量不能超过预占数量。');
      const completed = { ...job, status: actual === 0 ? 'released' : 'settled', actual, settledAt: now() };
      await saveState({ ...state, users: { ...state.users, [userId]: { ...account, jobs: { ...account.jobs, [jobId]: completed } } } });
      return { ...completed };
    });
  }

  return {
    ready,
    async status(userId, { manage = false } = {}) {
      await ready;
      check(isId(userId), '用户编号不正确。');
      const user = await activeAccount(userId);
      check(user, '此账号不可用。', 403);
      return statusFor(user, beijingDate.format(now()), manage);
    },
    async settings(adminId) {
      await ready;
      check(isId(adminId), '用户编号不正确。');
      check((await activeAccount(adminId))?.role === 'admin', '仅管理员可以管理每日额度。', 403);
      const catalogue = await categories(true);
      const today = beijingDate.format(now());
      const defaults = effectiveDefaults(today);
      const saved = state.defaults;
      // 已保存但尚未到生效日的默认值单独返回，界面据此展示“待生效”的新值。
      const pending = saved && saved.effectiveDate > today ? saved : null;
      const rows = uniqueCategories(catalogue, defaults.categoryLimits, saved?.categoryLimits)
        .map(({ kind, category }) => ({ kind, category, limit: limitFor(defaults, kind, category) }));
      return { revision: saved?.revision ?? 0, imageDaily: defaults.imageDaily, videoDaily: defaults.videoDaily,
        ...(recoveryPending ? { recoveryPending: true } : {}),
        ...(rows.length ? { categories: rows, categoryLimits: structuredClone(saved?.categoryLimits ?? []) } : {}),
        effectiveDate: pending?.effectiveDate ?? null,
        pendingImageDaily: pending?.imageDaily ?? null, pendingVideoDaily: pending?.videoDaily ?? null };
    },
    saveDefaults(adminId, input) {
      return serial(async () => {
        const limits = readLimits(input, state.defaults);
        check((await activeAccount(adminId))?.role === 'admin', '仅管理员可以管理每日额度。', 403);
        const revision = state.defaults?.revision ?? 0;
        checkRevision(revision, input.expectedRevision, state.defaults?.limitsVersioned || input.categoryLimits !== undefined);
        requireRecovered();
        const updatedAt = now();
        const today = beijingDate.format(updatedAt);
        const current = effectiveDefaults(today);
        const nextDate = new Date(updatedAt + 86400000);
        const effectiveDate = beijingDate.format(nextDate);
        await saveState({ ...state, defaults: {
          ...limits, revision: revision + 1, limitsVersioned: input.expectedRevision !== undefined,
          previousImageDaily: current.imageDaily, previousVideoDaily: current.videoDaily,
          previousCategoryLimits: current.categoryLimits, effectiveDate, updatedAt
        } });
        // 返回刚保存的值，同时带上当前仍在生效的值，避免界面回显成旧额度。
        return { revision: revision + 1, imageDaily: input.imageDaily, videoDaily: input.videoDaily, effectiveDate,
          currentImageDaily: current.imageDaily, currentVideoDaily: current.videoDaily };
      });
    },
    setLimits(adminId, userId, limits) {
      return serial(async () => {
        await requireAdmin(adminId, userId);
        const user = await activeAccount(userId);
        check(user, '目标账号不存在或不可用。', 404);
        const account = accountFor(userId);
        const custom = readLimits(limits, account.limits, true);
        const revision = account.limitsRevision ?? 0;
        checkRevision(revision, limits.expectedRevision, account.limitsVersioned || limits.categoryLimits !== undefined);
        requireRecovered();
        const updated = { ...account, limits: custom, limitsRevision: revision + 1, limitsVersioned: limits.expectedRevision !== undefined };
        await saveState({ ...state, users: { ...state.users, [userId]: updated } });
        return statusFor(user, beijingDate.format(now()), true);
      });
    },
    resetLimits(adminId, userId, { manage = false, expectedRevision } = {}) {
      return serial(async () => {
        await requireAdmin(adminId, userId);
        const user = await activeAccount(userId);
        check(user, '目标账号不存在或不可用。', 404);
        const account = accountFor(userId);
        const revision = account.limitsRevision ?? 0;
        checkRevision(revision, expectedRevision, account.limitsVersioned || account.limits?.categoryLimits?.length);
        requireRecovered();
        if (account.limits !== null || (expectedRevision !== undefined && !account.limitsVersioned)) {
          const updated = { ...account, limits: null, limitsRevision: revision + 1, limitsVersioned: expectedRevision !== undefined };
          await saveState({ ...state, users: { ...state.users, [userId]: updated } });
        }
        return statusFor(user, beijingDate.format(now()), manage);
      });
    },
    reserve(userId, kind, amount, jobId, { retryUnsent = false, category } = {}) {
      return serial(async () => {
        validateJob(userId, kind, jobId);
        check(isCount(amount) && amount > 0, '预占数量必须为正整数。');
        check(category === undefined || validCategory(category), '模型分类不正确。');
        const account = accountFor(userId);
        if (jobOwners.has(jobId)) {
          const existing = own(account.jobs, jobId);
          check(existing?.kind === kind && existing.amount === amount, '任务编号已绑定其他额度请求。', 409);
          // 只有任务从未落盘且已回滚的请求才能重新核算，其他重试沿用原账本。
          if (!retryUnsent || existing.status !== 'released') {
            check(!existing.category || existing.category === category, '任务编号已绑定其他额度请求。', 409);
            return { ...existing, created: false };
          }
        }
        requireRecovered();
        const acceptedAt = now();
        const acceptedDate = beijingDate.format(acceptedAt);
        const user = await activeAccount(userId);
        check(user, '此账号不可用。', 403);
        if (user.role !== 'admin') {
          const entries = Object.values(account.jobs);
          const limit = limitFor(account.limits, kind, category) ?? limitFor(effectiveDefaults(acceptedDate), kind, category);
          const { remaining } = totals(entries, kind, acceptedDate, limit, category);
          check(amount <= remaining, `${category || '生成'} 今日额度不足，剩余 ${remaining} ${kind === 'image' ? '张' : '次'}。`, 429);
        }
        const job = { jobId, userId, kind, ...(category ? { category } : {}), amount, acceptedAt, acceptedDate,
          status: 'pending', actual: null, settledAt: null };
        await saveState({ ...state, users: { ...state.users, [userId]: { ...account, jobs: { ...account.jobs, [jobId]: job } } } });
        jobOwners.set(jobId, userId);
        return { ...job, created: true };
      });
    },
    settle,
    release(userId, kind, jobId) {
      return settle(userId, kind, jobId, 0);
    },
    async lookupJob(userId, jobId) {
      await ready;
      check(isId(userId) && isId(jobId), '额度任务参数不正确。');
      const job = own(accountFor(userId).jobs, jobId);
      return job ? { ...job } : null;
    },
    async records(userId) {
      await ready;
      check(isId(userId), '用户编号不正确。');
      return recentRecords(Object.values(accountFor(userId).jobs));
    },
    async pending(userId) {
      await ready;
      if (userId !== undefined) check(isId(userId), '用户编号不正确。');
      const accounts = userId === undefined ? Object.values(state.users) : [accountFor(userId)];
      return accounts.flatMap(account => Object.values(account.jobs).filter(job => job.status === 'pending').map(job => ({ ...job })));
    }
  };
}
