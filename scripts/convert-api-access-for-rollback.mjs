import { randomUUID } from 'node:crypto';
import { copyFile, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLLBACK_SNAPSHOT_FILENAME, applyRollbackSnapshot, validateAccessLedger } from '../api-access.mjs';
import { renameWithRetry } from '../write-lock.mjs';

const DEFAULT_LIMITS = { imageDaily: 20, videoDaily: 5 };
const beijingDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;

function resolveEffectiveDefaults(defaults, date) {
  if (!isRecord(defaults)) return { ...DEFAULT_LIMITS };
  if (typeof defaults.effectiveDate === 'string' && date < defaults.effectiveDate) {
    return {
      imageDaily: isCount(defaults.previousImageDaily) ? defaults.previousImageDaily : DEFAULT_LIMITS.imageDaily,
      videoDaily: isCount(defaults.previousVideoDaily) ? defaults.previousVideoDaily : DEFAULT_LIMITS.videoDaily
    };
  }
  return {
    imageDaily: isCount(defaults.imageDaily) ? defaults.imageDaily : DEFAULT_LIMITS.imageDaily,
    videoDaily: isCount(defaults.videoDaily) ? defaults.videoDaily : DEFAULT_LIMITS.videoDaily
  };
}

export function snapshotPathForLedger(ledgerPath) {
  const abs = resolve(ledgerPath);
  if (basename(abs) === 'api-access.json') {
    return join(dirname(abs), ROLLBACK_SNAPSHOT_FILENAME);
  }
  return `${abs}.rollback-snapshot.json`;
}

/**
 * Convert a current api-access.json ledger so legacy 6facf9c can load it without
 * discarding any user activity, category limits, revisions, usage, or pending jobs.
 */
export function convertLedgerForLegacy(saved, {
  date = beijingDate.format(Date.now()),
  targetFile = 'api-access.json',
  batchId = randomUUID()
} = {}) {
  if (!isRecord(saved) || saved.version !== 2 || !isRecord(saved.users)) {
    throw new Error('每日额度账本格式不正确（仅支持 version 2）。');
  }
  validateAccessLedger(saved);
  if (saved.rollbackBatchId !== undefined || saved.rollbackSnapshot !== undefined ||
      Object.values(saved.users).some(account => account.rollbackBatchId !== undefined || account.limits?.inheritedDefaults !== undefined)) {
    throw new Error('账本尚未完成上次回滚恢复，不能重复转换。');
  }
  if (typeof batchId !== 'string' || !batchId.trim() || typeof targetFile !== 'string' || !targetFile.trim()) {
    throw new Error('转换批次和目标文件名不能为空。');
  }
  const effective = resolveEffectiveDefaults(saved.defaults, date);
  const next = structuredClone(saved);
  delete next.restoredBatchId;
  next.rollbackBatchId = batchId;
  const snapshotUsers = Object.create(null);
  let convertedUsers = 0;

  for (const [userId, account] of Object.entries(next.users)) {
    if (!isRecord(account)) continue;
    account.rollbackBatchId = batchId;
    const hasMeta = account.limits !== null || account.limitsRevision !== undefined || account.limitsVersioned !== undefined;
    if (hasMeta) {
      snapshotUsers[userId] = {
        limits: structuredClone(account.limits ?? null),
        ...(account.limitsRevision !== undefined ? { limitsRevision: account.limitsRevision } : {}),
        ...(account.limitsVersioned !== undefined ? { limitsVersioned: account.limitsVersioned } : {})
      };
    }
    if (!isRecord(account.limits)) continue;
    const inherited = {};
    let changed = false;
    if (account.limits.imageDaily === null) {
      account.limits.imageDaily = effective.imageDaily;
      inherited.imageDaily = true;
      changed = true;
    }
    if (account.limits.videoDaily === null) {
      account.limits.videoDaily = effective.videoDaily;
      inherited.videoDaily = true;
      changed = true;
    }
    if (changed) {
      account.limits.inheritedDefaults = inherited;
      convertedUsers++;
    }
  }
  const snapshot = {
    version: 2,
    batchId,
    targetFile,
    createdAt: Date.now(),
    defaults: saved.defaults ? structuredClone(saved.defaults) : null,
    users: snapshotUsers
  };
  return { ledger: next, snapshot, convertedUsers, effectiveDefaults: effective };
}

/**
 * Restore nullable personal defaults, category limits, and revision protection
 * after re-upgrading from a legacy rollback without overwriting legacy edits or jobs.
 */
export function restoreLedgerFromLegacy(saved, snapshot = null, {
  date = beijingDate.format(Date.now()),
  targetFile = 'api-access.json',
  confirmedBatchId = null
} = {}) {
  if (!isRecord(saved) || saved.version !== 2 || !isRecord(saved.users)) {
    throw new Error('每日额度账本格式不正确（仅支持 version 2）。');
  }
  validateAccessLedger(saved);
  if (!snapshot) throw new Error('缺少回滚快照，无法恢复额度账本。');
  const next = structuredClone(saved);
  const res = applyRollbackSnapshot(next, snapshot, {
    ledgerBatchId: typeof next.rollbackBatchId === 'string' ? next.rollbackBatchId : null,
    ledgerFile: targetFile,
    today: date,
    confirmedBatchId
  });
  if (res.ignored) {
    const detail = res.reason === 'unverified_pairing'
      ? '缺少可靠的账本-快照配对证据，请核对后显式传入 --batch-id <batchId> 指定恢复批次。'
      : res.reason === 'batch_mismatch'
        ? '账本与快照的转换批次不一致，已拒绝合并。'
        : `快照不适用于当前账本（${res.reason || 'ignored'}）。`;
    throw new Error(detail);
  }
  return { ledger: next, restoredUsers: res.restoredUsers };
}

async function writeJsonAtomic(filePath, value) {
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600, flush: true });
    await renameWithRetry(temp, filePath);
  } catch (error) {
    await unlink(temp).catch(cleanup => {
      if (cleanup.code !== 'ENOENT') throw cleanup;
    });
    throw error;
  }
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function checkExistingSnapshot(path, ledger) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  // 无用户的旧版写回可能丢失所有批次标记，不能再转换并覆盖唯一的恢复材料。
  if (!ledger?.restoredBatchId || JSON.parse(raw)?.batchId !== ledger.restoredBatchId) {
    throw new Error('存在尚未确认恢复的快照，请先核对账本和对应快照。');
  }
}

async function main() {
  const args = process.argv.slice(2);
  let inputPath = null;
  let outputPath = null;
  let snapshotOverride = null;
  let confirmedBatchId = null;
  let restore = false;
  let inPlace = false;
  let date = beijingDate.format(Date.now());

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['--input', '--output', '--snapshot', '--batch-id', '--date'].includes(arg) &&
        (!args[i + 1]?.trim() || args[i + 1].startsWith('--'))) throw new Error(`参数 ${arg} 缺少值。`);
    if (arg === '--input') inputPath = args[++i];
    else if (arg === '--output') outputPath = args[++i];
    else if (arg === '--snapshot') snapshotOverride = args[++i];
    else if (arg === '--batch-id') confirmedBatchId = args[++i];
    else if (arg === '--date') date = args[++i];
    else if (arg === '--restore') restore = true;
    else if (arg === '--in-place') inPlace = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if (!inputPath) {
    throw new Error('用法：node scripts/convert-api-access-for-rollback.mjs --input <api-access.json> (--output <out.json> | --in-place) [--restore] [--snapshot <snapshot.json>] [--batch-id <id>] [--date YYYY-MM-DD]');
  }
  if (inPlace && outputPath) throw new Error('--output 与 --in-place 不可同时使用。');
  if (!restore && (snapshotOverride || confirmedBatchId)) throw new Error('--snapshot 和 --batch-id 仅用于恢复。');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) throw new Error('日期格式不正确。');
  const absIn = resolve(inputPath);
  const absOut = inPlace ? absIn : (outputPath ? resolve(outputPath) : null);
  if (!absOut) throw new Error('必须指定 --output 或 --in-place。');
  if (!inPlace && samePath(absOut, absIn)) throw new Error('覆盖原文件请显式传入 --in-place（会自动生成备份）。');
  const inputSnapshot = snapshotPathForLedger(absIn);
  if (samePath(absOut, inputSnapshot)) throw new Error('不能使用快照文件作为输出账本。');

  const raw = JSON.parse(await readFile(absIn, 'utf8'));
  const targetFile = basename(absOut);
  const snapshotPath = snapshotPathForLedger(absOut);
  let result;
  if (restore) {
    const inSnapPath = snapshotOverride ? resolve(snapshotOverride) : inputSnapshot;
    if (samePath(inSnapPath, absOut)) throw new Error('不能使用快照文件作为输出账本。');
    const snapshot = JSON.parse(await readFile(inSnapPath, 'utf8'));
    result = restoreLedgerFromLegacy(raw, snapshot, { date, targetFile: basename(absIn), confirmedBatchId });
  } else {
    if (samePath(snapshotPath, absIn)) throw new Error('快照路径与输入账本冲突。');
    await checkExistingSnapshot(inputSnapshot, raw);
    if (!inPlace) await checkExistingSnapshot(snapshotPath);
    result = convertLedgerForLegacy(raw, { date, targetFile });
  }
  if (inPlace) {
    const backup = `${absIn}.bak-${Date.now()}`;
    await copyFile(absIn, backup);
    console.log(`已创建备份：${backup}`);
  }
  // 先持久化恢复材料，避免快照写入失败却替换了原账本。
  if (!restore) {
    await writeJsonAtomic(snapshotPath, result.snapshot);
  }
  await writeJsonAtomic(absOut, result.ledger);
  if (restore) {
    console.log(`已恢复 ${result.restoredUsers} 个账号的默认额度继承标记 -> ${absOut}`);
  } else {
    console.log(`已转换 ${result.convertedUsers} 个账号为旧版兼容格式（默认额度 ${result.effectiveDefaults.imageDaily}/${result.effectiveDefaults.videoDaily}，批次 ${result.snapshot.batchId}）-> ${absOut}（快照：${snapshotPath}）`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
