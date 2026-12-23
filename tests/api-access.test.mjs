import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createApiAccess } from '../api-access.mjs';
import { HttpError } from '../storage.mjs';

const adminId = 'admin';
const userId = 'alice';
const otherId = 'bob';
const hasStatus = status => error => error instanceof HttpError && error.status === status;

async function setup(t, categories = []) {
  const parent = resolve('test-results');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'api-access-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const users = new Map([
    [adminId, { id: adminId, nickname: '管理员', role: 'admin' }],
    [userId, { id: userId, nickname: 'Alice', role: 'user', email: 'alice@example.test' }],
    [otherId, { id: otherId, nickname: 'Bob', role: 'user' }]
  ]);
  const activeChecks = [];
  let timestamp = Date.parse('2026-12-04T15:59:59.999Z');
  const options = {
    categories: () => categories,
    now: () => timestamp,
    isActiveUser: async id => {
      activeChecks.push(id);
      return users.get(id) ?? null;
    }
  };
  const open = () => createApiAccess(root, options);
  const access = open();
  await access.ready;
  return { access, open, root, users, activeChecks, setTime: date => { timestamp = Date.parse(date); } };
}

test('分类预占隔离、部分结算、并发竞争和重启后仍绑定原分类', async t => {
  const gpt = { kind: 'image', category: 'GPT Image' };
  const agnes = { kind: 'image', category: 'Agnes Image' };
  const video = { ...gpt, kind: 'video' };
  const { access, open } = await setup(t, [gpt, gpt, agnes, video]);
  await access.setLimits(adminId, userId, { imageDaily: 2, videoDaily: 1 });
  const results = await Promise.allSettled([
    access.reserve(userId, 'image', 2, 'gpt26', gpt),
    access.reserve(userId, 'image', 1, 'gpt20', gpt),
    access.reserve(userId, 'image', 2, 'agnes', agnes),
    access.reserve(userId, 'video', 1, 'video', video)
  ]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  assert.equal(results[1].reason.status, 429);
  await assert.rejects(access.reserve(userId, 'image', 2, 'gpt26', agnes), hasStatus(409));
  const retry = { ...agnes, retryUnsent: true };
  await assert.rejects(access.reserve(userId, 'image', 2, 'gpt26', retry), hasStatus(409));
  await access.settle(userId, 'image', 'gpt26', 1);
  await assert.rejects(access.reserve(userId, 'image', 2, 'gpt26', retry), hasStatus(409));
  const resumed = open();
  const status = await resumed.status(userId);
  assert.deepEqual(status.categories, [
    { ...gpt, limit: 2, used: 1, reserved: 0, remaining: 1 },
    { ...agnes, limit: 2, used: 0, reserved: 2, remaining: 0 },
    { ...video, limit: 1, used: 0, reserved: 1, remaining: 0 }
  ]);
  assert.equal(status.image.used, 1);
  assert.equal(status.image.remaining, null);
  await resumed.release(userId, 'image', 'agnes');
  await assert.rejects(resumed.reserve(userId, 'image', 2, 'agnes', gpt), hasStatus(409));
  await assert.rejects(resumed.reserve(userId, 'image', 1, 'agnes', { ...gpt, retryUnsent: true }), hasStatus(409));
  await resumed.reserve(userId, 'image', 1, 'gpt20', gpt);
  assert.deepEqual((await resumed.status(userId)).categories.map(row => row.remaining), [0, 2, 0]);
});

test('分类全局额度次日生效，个人可单独覆盖一个分类、设零或恢复继承', async t => {
  const gpt = { kind: 'image', category: 'GPT Image' };
  const agnes = { kind: 'image', category: 'Agnes Image' };
  const { access, open, setTime } = await setup(t, [gpt, agnes]);
  const limits = { imageDaily: 5, videoDaily: 1, categoryLimits: [{ ...gpt, limit: 3 }] };
  const values = async service => (await service.status(userId)).categories.map(row => row.limit);
  await access.saveDefaults(adminId, { ...limits, expectedRevision: 0 });
  assert.deepEqual(await values(access), [20, 20]);
  assert.deepEqual((await access.settings(adminId)).categoryLimits, limits.categoryLimits);
  setTime('2026-12-04T16:00:00Z');
  const resumed = open();
  assert.deepEqual(await values(resumed), [3, 5]);
  const saved = await resumed.saveDefaults(adminId, { ...limits, expectedRevision: 1, categoryLimits: [{ ...gpt, limit: 7 }] });
  await resumed.saveDefaults(adminId, { ...limits, expectedRevision: saved.revision, categoryLimits: [{ ...gpt, limit: 0 }] });
  assert.deepEqual(await values(resumed), [3, 5]);
  await resumed.setLimits(adminId, userId, { expectedRevision: 0, imageDaily: null, videoDaily: null, categoryLimits: [{ ...agnes, limit: 0 }] });
  assert.deepEqual(await values(resumed), [3, 0]);
  await assert.rejects(resumed.reserve(userId, 'image', 1, 'blocked', agnes), hasStatus(429));
  await resumed.reserve(userId, 'image', 1, 'before-midnight', gpt);
  setTime('2026-12-05T16:00:00Z');
  const next = open();
  await next.settle(userId, 'image', 'before-midnight', 1);
  assert.deepEqual(await values(next), [0, 0]);
  assert.equal((await next.status(userId)).categories[0].used, 0);
  await next.resetLimits(adminId, userId, { expectedRevision: 1 });
  assert.deepEqual(await values(next), [0, 5]);
  await assert.rejects(next.reserve(userId, 'image', 1, 'blocked-gpt', gpt), hasStatus(429));
  await next.setLimits(adminId, otherId, { imageDaily: 2, videoDaily: 1 });
  await next.reserve(otherId, 'image', 2, 'personal-default', gpt);
  assert.equal((await next.status(otherId)).categories[0].remaining, 0);
  await next.reserve(adminId, 'image', 1, 'exempt', gpt);
  assert.equal((await next.status(adminId)).categories[0].remaining, null);
});

test('分类验证拒绝重复、无效上限和错误类型，无法归类的旧用量只保留到当天结束', async t => {
  const row = { kind: 'image', category: 'GPT Image', limit: 3 };
  const { access, setTime } = await setup(t, [row]);
  for (const categoryLimits of [null, {}, [row, row], [{ ...row, limit: -1 }], [{ ...row, limit: 1.5 }],
    [{ ...row, kind: 'text' }], [{ ...row, category: ' ' }], [{ ...row, category: 'x'.repeat(31) }]]) {
    await assert.rejects(access.saveDefaults(adminId, { expectedRevision: 0, imageDaily: 2, videoDaily: 3, categoryLimits }), hasStatus(400));
  }
  await access.reserve(userId, 'image', 20, 'legacy');
  await access.settle(userId, 'image', 'legacy', 20);
  assert.equal((await access.status(userId)).hasUnclassified, true);
  await assert.rejects(access.reserve(userId, 'image', 1, 'new', row), hasStatus(429));
  setTime('2026-12-04T16:00:00Z');
  assert.equal((await access.status(userId)).hasUnclassified, false);
  await access.reserve(userId, 'image', 1, 'new', row);
});

test('concurrent reservations share quota without exceeding the daily limit', async t => {
  const { access } = await setup(t);
  const defaults = await access.status(userId);
  assert.equal(defaults.imageDaily, 20);
  assert.equal(defaults.videoDaily, 5);
  assert.equal(defaults.exempt, false);
  await assert.rejects(access.setLimits(adminId, userId, null), hasStatus(400));
  await access.setLimits(adminId, userId, { imageDaily: 3, videoDaily: 1 });
  const [first, second] = await Promise.allSettled([
    access.reserve(userId, 'image', 2, 'first'),
    access.reserve(userId, 'image', 2, 'second')
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(first.value.created, true);
  assert.equal(second.status, 'rejected');
  assert.ok(hasStatus(429)(second.reason));
  await access.reserve(userId, 'image', 1, 'fits-but-pending');
  await assert.rejects(access.reserve(userId, 'image', 1, 'over-pending'), hasStatus(429));
  await access.reserve(userId, 'video', 1, 'video');
  await access.settle(userId, 'image', 'first', 2);
  await access.release(userId, 'image', 'fits-but-pending');
  await assert.rejects(access.reserve(userId, 'image', 2, 'over-limit'), hasStatus(429));
  assert.deepEqual((await access.status(userId)).image, { limit: 3, used: 2, reserved: 0, remaining: 1 });
  assert.deepEqual((await access.pending(userId)).map(job => job.jobId), ['video']);
  assert.equal(await access.lookupJob(userId, 'over-limit'), null);
});

test('partial settlement is applied exactly once and conflicting completion is rejected', async t => {
  const { access, setTime } = await setup(t);
  await access.reserve(userId, 'image', 4, 'partial');
  await assert.rejects(access.settle(userId, 'image', 'partial', 5), hasStatus(400));
  assert.equal((await access.lookupJob(userId, 'partial')).status, 'pending');
  const [first, retry] = await Promise.all([
    access.settle(userId, 'image', 'partial', 2),
    access.settle(userId, 'image', 'partial', 2)
  ]);
  assert.deepEqual(retry, first);
  assert.equal(first.status, 'settled');
  await assert.rejects(access.settle(userId, 'image', 'partial', 1), hasStatus(409));
  await assert.rejects(access.release(userId, 'image', 'partial'), hasStatus(409));
  assert.deepEqual((await access.status(userId)).image, { limit: 20, used: 2, reserved: 0, remaining: 18 });
  setTime('2026-12-04T16:00:01Z');
  await access.reserve(userId, 'image', 1, 'latest');
  await access.release(userId, 'image', 'latest');
  assert.deepEqual((await access.records(userId)).map(job => job.jobId), ['latest', 'partial']);
});

test('release and zero settlement restore quota even after a limit change', async t => {
  const { access } = await setup(t);
  await access.reserve(userId, 'video', 1, 'failed');
  await access.setLimits(adminId, userId, { imageDaily: 20, videoDaily: 0 });
  assert.equal((await access.status(userId)).video.remaining, 0);
  const released = await access.release(userId, 'video', 'failed');
  assert.equal(released.status, 'released');
  assert.deepEqual(await access.settle(userId, 'video', 'failed', 0), released);
  assert.deepEqual((await access.status(userId)).video, { limit: 0, used: 0, reserved: 0, remaining: 0 });
  await access.setLimits(adminId, userId, { imageDaily: 20, videoDaily: 1 });
  await access.reserve(userId, 'video', 1, 'replacement');
});

test('Beijing midnight opens a new allowance but an old pending job settles to the original date', async t => {
  const { access, setTime } = await setup(t);
  await access.setLimits(adminId, userId, { imageDaily: 2, videoDaily: 1 });
  await access.reserve(userId, 'image', 2, 'yesterday');
  assert.equal((await access.status(userId)).date, '2026-12-04');
  assert.equal((await access.status(userId)).image.remaining, 0);
  setTime('2026-12-04T16:00:00.000Z');
  const atMidnight = await access.status(userId);
  assert.equal(atMidnight.date, '2026-12-05');
  assert.deepEqual(atMidnight.image, { limit: 2, used: 0, reserved: 0, remaining: 2 });
  assert.deepEqual(atMidnight.pending.map(job => job.acceptedDate), ['2026-12-04']);
  assert.equal((await access.settle(userId, 'image', 'yesterday', 1)).acceptedDate, '2026-12-04');
  await access.reserve(userId, 'image', 2, 'today');
  assert.equal((await access.status(userId)).image.used, 0);
  assert.equal((await access.status(userId)).image.reserved, 2);
});

test('reopening restores active reservations, terminal jobs and limits', async t => {
  const { access, open, root } = await setup(t);
  await access.setLimits(adminId, userId, { imageDaily: 6, videoDaily: 2 });
  await access.reserve(userId, 'video', 1, 'saved-video');
  await access.settle(userId, 'video', 'saved-video', 1);
  await access.reserve(userId, 'image', 3, 'in-flight');
  const reopened = open();
  await reopened.ready;
  assert.deepEqual(await reopened.status(userId), await access.status(userId));
  const job = await reopened.lookupJob(userId, 'in-flight');
  assert.deepEqual(await reopened.pending(), [job]);
  assert.equal(job.status, 'pending');
  assert.equal(await reopened.lookupJob(otherId, 'in-flight'), null);
  await assert.rejects(reopened.reserve(otherId, 'image', 3, 'in-flight'), hasStatus(409));
  const firstSettlement = await reopened.settle(userId, 'image', 'in-flight', 2);
  const recoveredAgain = open();
  assert.deepEqual(await recoveredAgain.settle(userId, 'image', 'in-flight', 2), firstSettlement);
  assert.equal((await recoveredAgain.status(userId)).image.used, 2);
  const path = join(root, 'api-access.json');
  const content = await readFile(path, 'utf8');
  assert.equal(JSON.parse(content).version, 2);
  assert.deepEqual(JSON.parse(content).users[userId].limits, { imageDaily: 6, videoDaily: 2 });
  assert.equal(JSON.stringify(JSON.parse(content)).includes('keyHash'), false);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(root), ['api-access.json']);
});

test('only administrators manage limits and administrators bypass the daily cap', async t => {
  const { access, activeChecks, users } = await setup(t);
  await assert.rejects(access.resetLimits(otherId, userId), hasStatus(403));
  await assert.rejects(access.setLimits(otherId, userId, { imageDaily: 0, videoDaily: 0 }), hasStatus(403));
  await access.setLimits(adminId, userId, { imageDaily: 1, videoDaily: 0 });
  await assert.rejects(access.reserve(userId, 'video', 1, 'blocked'), hasStatus(429));
  assert.deepEqual(await access.resetLimits(adminId, userId), await access.status(userId));
  assert.equal((await access.status(userId)).videoDaily, 5);
  const user = users.get(userId);
  users.delete(userId);
  await assert.rejects(access.reserve(userId, 'image', 1, 'disabled'), hasStatus(403));
  users.set(userId, user);
  await access.setLimits(adminId, userId, { imageDaily: 0, videoDaily: 0 });
  const adminStatus = await access.status(adminId);
  assert.equal(adminStatus.exempt, true);
  assert.equal(adminStatus.image.remaining, null);
  await access.reserve(adminId, 'image', 9, 'admin-unbounded');
  await access.reserve(adminId, 'video', 4, 'admin-video');
  assert.equal((await access.lookupJob(adminId, 'admin-unbounded')).status, 'pending');
  assert.ok(activeChecks.includes(adminId));
});

test('global defaults apply from the next Beijing day and keep the current day unchanged', async t => {
  const { access, setTime, users } = await setup(t);
  assert.deepEqual(await access.settings(adminId),
    { revision: 0, imageDaily: 20, videoDaily: 5, effectiveDate: null, pendingImageDaily: null, pendingVideoDaily: null });
  const saved = await access.saveDefaults(adminId, { imageDaily: 8, videoDaily: 2 });
  assert.deepEqual(saved, { revision: 1, imageDaily: 8, videoDaily: 2, effectiveDate: '2026-12-05',
    currentImageDaily: 20, currentVideoDaily: 5 });
  assert.deepEqual(await access.settings(adminId),
    { revision: 1, imageDaily: 20, videoDaily: 5, effectiveDate: '2026-12-05', pendingImageDaily: 8, pendingVideoDaily: 2 });
  assert.deepEqual((await access.status(userId)).image, { limit: 20, used: 0, reserved: 0, remaining: 20 });
  await access.reserve(userId, 'image', 20, 'today-full');
  setTime('2026-12-04T16:00:00.000Z');
  assert.deepEqual((await access.status(userId)).image, { limit: 8, used: 0, reserved: 0, remaining: 8 });
  await assert.rejects(access.reserve(userId, 'image', 9, 'over-default'), hasStatus(429));
  await access.reserve(userId, 'image', 8, 'default-fits');
  await access.setLimits(adminId, userId, { imageDaily: 3, videoDaily: 1 });
  assert.deepEqual((await access.status(userId)).image, { limit: 3, used: 0, reserved: 8, remaining: 0 });
  await access.saveDefaults(adminId, { imageDaily: 4, videoDaily: 1 });
  assert.deepEqual((await access.settings(adminId)).effectiveDate, '2026-12-06');
  const other = users.get(otherId);
  assert.equal((await access.status(other.id)).imageDaily, 8);
  assert.equal((await access.status(other.id)).defaultImageDaily, 8);
});

test('a job ID cannot be rebound and exact reservation replays do not dispatch again', async t => {
  const { access } = await setup(t);
  const first = await access.reserve(userId, 'image', 1, 'bound');
  assert.deepEqual(await access.reserve(userId, 'image', 1, 'bound'), { ...first, created: false });
  await assert.rejects(access.reserve(userId, 'image', 2, 'bound'), hasStatus(409));
  await assert.rejects(access.reserve(userId, 'video', 1, 'bound'), hasStatus(409));
  await assert.rejects(access.reserve(otherId, 'image', 1, 'bound'), hasStatus(409));
  await assert.rejects(access.settle(otherId, 'image', 'bound', 1), hasStatus(404));
  await assert.rejects(access.settle(userId, 'video', 'bound', 1), hasStatus(409));
  const released = await access.release(userId, 'image', 'bound');
  assert.deepEqual(await access.reserve(userId, 'image', 1, 'bound'), { ...released, created: false });
});

test('a failed atomic write leaves reservations unchanged and the write queue can continue', async t => {
  const { access, root } = await setup(t);
  const path = join(root, 'api-access.json');
  await mkdir(path);
  await assert.rejects(access.reserve(userId, 'image', 1, 'retry'));
  assert.equal(await access.lookupJob(userId, 'retry'), null);
  assert.deepEqual(await readdir(root), ['api-access.json']);
  await rmdir(path);
  assert.equal((await access.reserve(userId, 'image', 1, 'retry')).created, true);
});

test('invalid persisted data does not silently reset quotas or get overwritten', async t => {
  const { open, root } = await setup(t);
  const path = join(root, 'api-access.json');
  const corrupt = '{"version":1,"users":[]}';
  await writeFile(path, corrupt);
  const broken = open();
  await assert.rejects(broken.ready, /账本格式不正确/);
  await assert.rejects(broken.reserve(userId, 'image', 1, 'new'));
  assert.equal(await readFile(path, 'utf8'), corrupt);
});

test('version 1 ledgers migrate to version 2 without Key hashes and keep quotas and jobs', async t => {
  const { open, root } = await setup(t);
  const path = join(root, 'api-access.json');
  await writeFile(path, JSON.stringify({ version: 1, users: { [userId]: {
    imageDaily: 7, videoDaily: 3, keyHash: 'a'.repeat(64),
    jobs: { saved: { jobId: 'saved', userId, kind: 'image', amount: 2, acceptedAt: 1,
      acceptedDate: '2026-12-04', status: 'settled', actual: 1, settledAt: 2 } }
  }, [otherId]: { imageDaily: 20, videoDaily: 5, keyHash: null, jobs: {} } } }));
  const migrated = open();
  await migrated.ready;
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(JSON.stringify(saved).includes('keyHash'), false);
  assert.deepEqual(saved.users[userId].limits, { imageDaily: 7, videoDaily: 3 });
  assert.equal(saved.users[otherId].limits, null);
  assert.deepEqual((await migrated.status(userId)).image, { limit: 7, used: 1, reserved: 0, remaining: 6 });
  assert.equal((await migrated.lookupJob(userId, 'saved')).actual, 1);
});

test('setLimits and resetLimits reject missing or inactive users with 404 without mutating state', async t => {
  const { access, root, users } = await setup(t);
  await assert.rejects(access.setLimits(adminId, 'user-missing', { imageDaily: 3, videoDaily: 1 }), hasStatus(404));
  await assert.rejects(access.resetLimits(adminId, 'user-missing'), hasStatus(404));
  const saved = JSON.parse(await readFile(join(root, 'api-access.json'), 'utf8').catch(() => '{"users":{}}'));
  assert.equal(saved.users['user-missing'], undefined);

  await access.setLimits(adminId, userId, { imageDaily: 9, videoDaily: 2 });
  const snapshot = users.get(userId);
  users.delete(userId);
  await assert.rejects(access.setLimits(adminId, userId, { imageDaily: 1, videoDaily: 0 }), hasStatus(404));
  await assert.rejects(access.resetLimits(adminId, userId), hasStatus(404));
  users.set(userId, snapshot);
  assert.equal((await access.status(userId)).imageDaily, 9);
});

test('rollback conversion lets legacy 6facf9c load nullable personal defaults and re-upgrades losslessly (P2-09)', async t => {
  const { execFileSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const { convertLedgerForLegacy } = await import('../scripts/convert-api-access-for-rollback.mjs');
  const { access, open, root } = await setup(t);
  const fixedNow = Date.parse('2026-12-04T15:59:59.999Z');
  const path = join(root, 'api-access.json');

  await access.setLimits(adminId, userId, {
    expectedRevision: 0,
    imageDaily: null,
    videoDaily: null,
    categoryLimits: [{ kind: 'image', category: 'Agnes Image', limit: 3 }]
  });
  await access.reserve(userId, 'image', 1, 'settled-job', { category: 'Agnes Image' });
  await access.settle(userId, 'image', 'settled-job', 1);
  await access.reserve(userId, 'image', 1, 'pending-job', { category: 'Agnes Image' });

  const modernRaw = JSON.parse(await readFile(path, 'utf8'));
  const { ledger: legacyLedger, convertedUsers, snapshot } = convertLedgerForLegacy(modernRaw, { date: '2026-12-03' });
  assert.equal(convertedUsers, 1);

  // Write converted copy into a separate dir and verify real 6facf9c api-access.mjs loads it.
  const legacyRoot = join(root, 'legacy');
  await mkdir(legacyRoot, { recursive: true });
  await writeFile(join(legacyRoot, 'api-access.json'), JSON.stringify(legacyLedger, null, 2));
  const oldCode = execFileSync('git', ['show', '6facf9c:api-access.mjs'], { encoding: 'utf8' });
  const oldModulePath = join(legacyRoot, 'old-api-access.mjs');
  const oldWriteLockUrl = pathToFileURL(join(process.cwd(), 'write-lock.mjs')).href;
  const oldStorageUrl = pathToFileURL(join(process.cwd(), 'storage.mjs')).href;
  await writeFile(
    oldModulePath,
    oldCode
      .replace('./write-lock.mjs', oldWriteLockUrl)
      .replace('./storage.mjs', oldStorageUrl)
  );
  const { createApiAccess: createOldAccess } = await import(pathToFileURL(oldModulePath).href);
  const oldAccess = createOldAccess(legacyRoot, {
    isActiveUser: async id => ({ id, role: id === adminId ? 'admin' : 'member' }),
    now: () => fixedNow
  });
  await oldAccess.ready;
  const oldStatus = await oldAccess.status(userId);
  assert.equal(oldStatus.image.used, 1);
  assert.equal(oldStatus.image.reserved, 1);
  assert.equal(oldStatus.imageDaily, 20);

  // Re-upgrade back to current version: nullable defaults, category limits, revisions, and jobs are all restored.
  await writeFile(path, JSON.stringify(legacyLedger, null, 2));
  const incomplete = open();
  await incomplete.ready;
  await assert.rejects(incomplete.reserve(userId, 'image', 1, 'missing-sidecar'), hasStatus(503));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), legacyLedger);
  await writeFile(join(root, 'api-access.rollback-snapshot.json'), JSON.stringify(snapshot));
  const reupgraded = open();
  await reupgraded.ready;
  const persisted = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(persisted.users[userId].limits.imageDaily, null);
  assert.equal(persisted.users[userId].limits.videoDaily, null);
  assert.equal(persisted.users[userId].limits.inheritedDefaults, undefined);
  assert.deepEqual(persisted.users[userId].limits.categoryLimits, [{ kind: 'image', category: 'Agnes Image', limit: 3 }]);
  assert.equal(persisted.users[userId].limitsRevision, 1);
  assert.equal((await reupgraded.lookupJob(userId, 'settled-job')).actual, 1);
  assert.equal((await reupgraded.lookupJob(userId, 'pending-job')).status, 'pending');
});

test('rollback re-upgrade preserves category limits, bumps revisions, and keeps legacy edits/jobs written by 6facf9c (P2-09)', async t => {
  const { execFileSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const { convertLedgerForLegacy } = await import('../scripts/convert-api-access-for-rollback.mjs');
  const { root, open, access } = await setup(t);
  const fixedNow = Date.parse('2026-12-04T15:59:59.999Z');
  const path = join(root, 'api-access.json');

  // Set versioned global defaults + category limit and personal nullable defaults + category limit.
  await access.ready;
  await access.saveDefaults(adminId, {
    imageDaily: 20,
    videoDaily: 5,
    expectedRevision: 0,
    categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 12 }]
  });
  await access.setLimits(adminId, userId, {
    imageDaily: null,
    videoDaily: null,
    expectedRevision: 0,
    categoryLimits: [{ kind: 'image', category: 'Agnes Image', limit: 3 }]
  });
  const resetUserId = otherId;
  await access.setLimits(adminId, resetUserId, {
    imageDaily: 9,
    videoDaily: 2,
    expectedRevision: 0,
    categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 4 }]
  });
  await access.reserve(userId, 'image', 1, 'pre-rollback-job', { category: 'Agnes Image' });

  const preRollback = JSON.parse(await readFile(path, 'utf8'));
  const { ledger: legacyLedger, snapshot: rollbackSnapshot } = convertLedgerForLegacy(preRollback, { date: '2026-12-22' });

  // Run real legacy 6facf9c code on its own storage directory and actually mutate defaults, limits, reset, and reserve.
  const legacyRoot = join(root, 'legacy-writeback');
  await mkdir(legacyRoot, { recursive: true });
  const legacyPath = join(legacyRoot, 'api-access.json');
  await writeFile(legacyPath, JSON.stringify(legacyLedger, null, 2));

  const oldCode = execFileSync('git', ['show', '6facf9c:api-access.mjs'], { encoding: 'utf8' });
  const oldModulePath = join(legacyRoot, 'old-api-access-writeback.mjs');
  await writeFile(
    oldModulePath,
    oldCode
      .replace('./write-lock.mjs', pathToFileURL(join(process.cwd(), 'write-lock.mjs')).href)
      .replace('./storage.mjs', pathToFileURL(join(process.cwd(), 'storage.mjs')).href)
  );
  const { createApiAccess: createOldAccess } = await import(pathToFileURL(oldModulePath).href);
  const oldAccess = createOldAccess(legacyRoot, {
    isActiveUser: async id => ({ id, role: id === adminId ? 'admin' : 'member' }),
    now: () => fixedNow + 60_000
  });
  await oldAccess.ready;
  await oldAccess.saveDefaults(adminId, { imageDaily: 15, videoDaily: 4 });
  await oldAccess.setLimits(adminId, userId, { imageDaily: 8, videoDaily: 2 });
  await oldAccess.resetLimits(adminId, resetUserId);
  await oldAccess.reserve(userId, 'image', 1, 'legacy-new-job');

  // Re-upgrade by reading the ACTUAL file written back by legacy 6facf9c together with the sidecar snapshot.
  const legacyWrittenRaw = await readFile(legacyPath, 'utf8');
  await writeFile(path, legacyWrittenRaw);
  await writeFile(join(root, 'api-access.rollback-snapshot.json'), JSON.stringify(rollbackSnapshot, null, 2));
  const reupgraded = open();
  await reupgraded.ready;

  const upgradedSettings = await reupgraded.settings(adminId);
  assert.equal(upgradedSettings.pendingImageDaily, 15);
  assert.equal(upgradedSettings.pendingVideoDaily, 4);
  assert.deepEqual(upgradedSettings.categoryLimits, [{ kind: 'image', category: 'GPT Image', limit: 12 }]);
  assert.equal(upgradedSettings.revision, 2);

  // Stale pre-rollback global and personal edits must be rejected with 409.
  await assert.rejects(
    reupgraded.saveDefaults(adminId, { imageDaily: 99, videoDaily: 99, expectedRevision: 1 }),
    err => err.status === 409
  );
  await assert.rejects(
    reupgraded.setLimits(adminId, userId, { imageDaily: 99, videoDaily: 99, expectedRevision: 1 }),
    err => err.status === 409
  );
  await assert.rejects(
    reupgraded.saveDefaults(adminId, { imageDaily: 99, videoDaily: 99 }),
    err => err.status === 400
  );

  // Legacy edits, restored categories, bumped revisions, resetLimits, and jobs are all intact.
  const persisted = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(persisted.rollbackSnapshot, undefined);
  assert.equal(persisted.users[userId].limits.imageDaily, 8);
  assert.equal(persisted.users[userId].limits.videoDaily, 2);
  assert.deepEqual(persisted.users[userId].limits.categoryLimits, [{ kind: 'image', category: 'Agnes Image', limit: 3 }]);
  assert.equal(persisted.users[userId].limitsRevision, 2);
  assert.equal(persisted.users[resetUserId].limits, null);
  assert.equal(persisted.users[resetUserId].limitsRevision, 2);
  assert.equal((await reupgraded.lookupJob(userId, 'pre-rollback-job')).category, 'Agnes Image');
  assert.equal((await reupgraded.lookupJob(userId, 'legacy-new-job')).status, 'pending');
});

test('rollback preserves already-effective zero category cap across cross-day legacy edit, same-dir export, and first-time legacy user limits (P2-09/N-04/N-05)', async t => {
  const { execFileSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const { convertLedgerForLegacy } = await import('../scripts/convert-api-access-for-rollback.mjs');
  const categories = [
    { kind: 'image', category: 'GPT Image' },
    { kind: 'image', category: 'Agnes Image' }
  ];
  const { root, open, access, setTime, users } = await setup(t, categories);
  const carolId = 'carol';
  const daveId = 'dave';
  users.set(carolId, { id: carolId, nickname: 'Carol', role: 'user' });
  users.set(daveId, { id: daveId, nickname: 'Dave', role: 'user' });

  const path = join(root, 'api-access.json');
  const day1Iso = '2026-12-04T15:59:59.999Z'; // Beijing 2026-12-04 23:59:59.999
  const day2Iso = '2026-12-04T16:10:00.000Z'; // Beijing 2026-12-05 00:10:00
  const day3Iso = '2026-12-05T16:10:00.000Z'; // Beijing 2026-12-06 00:10:00
  const day2 = Date.parse(day2Iso);

  // Day 1: set GPT Image category limit to 0 (effective on Day 2) and record an existing user so rollback pairing survives legacy writeback.
  setTime(day1Iso);
  await access.setLimits(adminId, otherId, { imageDaily: 18, videoDaily: 4, expectedRevision: 0 });
  await access.saveDefaults(adminId, {
    imageDaily: 20,
    videoDaily: 5,
    expectedRevision: 0,
    categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 0 }]
  });

  // N-04: exporting a compatible copy in the SAME directory must NOT regress original ledger revisions on restart.
  const compatOut = join(root, 'api-access.compat.json');
  execFileSync(process.execPath, [
    resolve('scripts/convert-api-access-for-rollback.mjs'),
    '--input', path,
    '--output', compatOut,
    '--date', '2026-12-04'
  ], { encoding: 'utf8' });
  await assert.rejects(stat(join(root, 'api-access.rollback-snapshot.json')), { code: 'ENOENT' });
  await stat(`${compatOut}.rollback-snapshot.json`);

  // Advance original ledger from revision 1 -> 4 without touching legacy.
  await access.saveDefaults(adminId, {
    imageDaily: 20,
    videoDaily: 5,
    expectedRevision: 1,
    categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 0 }]
  });
  await access.saveDefaults(adminId, {
    imageDaily: 20,
    videoDaily: 5,
    expectedRevision: 2,
    categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 0 }]
  });
  await access.saveDefaults(adminId, {
    imageDaily: 20,
    videoDaily: 5,
    expectedRevision: 3,
    categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 0 }]
  });
  const restartedAfterCompat = open();
  await restartedAfterCompat.ready;
  assert.equal((await restartedAfterCompat.settings(adminId)).revision, 4);
  await assert.rejects(
    restartedAfterCompat.saveDefaults(adminId, { imageDaily: 21, videoDaily: 5, expectedRevision: 2 }),
    hasStatus(409)
  );

  // Even if an old revision-1 sidecar snapshot is manually dropped beside the revision-4 ledger, revision MUST NOT regress.
  const compatSnapRaw = await readFile(`${compatOut}.rollback-snapshot.json`, 'utf8');
  const staleSnap = JSON.parse(compatSnapRaw);
  staleSnap.targetFile = 'api-access.json';
  await writeFile(join(root, 'api-access.rollback-snapshot.json'), JSON.stringify(staleSnap));
  const restartedWithStaleSnap = open();
  await restartedWithStaleSnap.ready;
  assert.equal((await restartedWithStaleSnap.settings(adminId)).revision, 4);
  await assert.rejects(
    restartedWithStaleSnap.saveDefaults(adminId, { imageDaily: 22, videoDaily: 5, expectedRevision: 2 }),
    hasStatus(409)
  );
  await rm(join(root, 'api-access.rollback-snapshot.json'), { force: true });

  // Day 2: cross Beijing midnight; verify GPT Image limit 0 is already effective and blocks reservation.
  setTime(day2Iso);
  const day2Before = await restartedWithStaleSnap.status(userId);
  const gptBefore = day2Before.categories.find(c => c.kind === 'image' && c.category === 'GPT Image');
  assert.equal(gptBefore.limit, 0);
  await assert.rejects(
    restartedWithStaleSnap.reserve(userId, 'image', 1, 'blocked-before-rollback', { category: 'GPT Image' }),
    hasStatus(429)
  );

  // Rollback on Day 2 to REAL 6facf9c:
  // - edit global defaults on Day 2 (moves effectiveDate to Day 3)
  // - N-05: configure personal limits for carol (who had no limits before rollback)
  // - N-05 control: dave only reserves a job (no personal limits configured)
  const preRollback = JSON.parse(await readFile(path, 'utf8'));
  const { ledger: legacyLedger, snapshot: rollbackSnapshot } = convertLedgerForLegacy(preRollback, { date: '2026-12-05' });
  const legacyRoot = join(root, 'legacy-r3');
  await mkdir(legacyRoot, { recursive: true });
  const legacyPath = join(legacyRoot, 'api-access.json');
  await writeFile(legacyPath, JSON.stringify(legacyLedger, null, 2));

  const oldCode = execFileSync('git', ['show', '6facf9c:api-access.mjs'], { encoding: 'utf8' });
  const oldModulePath = join(legacyRoot, 'old-api-access-r3.mjs');
  await writeFile(
    oldModulePath,
    oldCode
      .replace('./write-lock.mjs', pathToFileURL(join(process.cwd(), 'write-lock.mjs')).href)
      .replace('./storage.mjs', pathToFileURL(join(process.cwd(), 'storage.mjs')).href)
  );
  const { createApiAccess: createOldAccess } = await import(pathToFileURL(oldModulePath).href);
  const oldAccess = createOldAccess(legacyRoot, {
    isActiveUser: async id => users.get(id) ?? null,
    now: () => day2 + 60_000
  });
  await oldAccess.ready;
  await oldAccess.saveDefaults(adminId, { imageDaily: 25, videoDaily: 6 });
  await oldAccess.setLimits(adminId, carolId, { imageDaily: 7, videoDaily: 1 });
  await oldAccess.reserve(daveId, 'image', 1, 'legacy-dave-job');

  // Re-upgrade on Day 2.
  await writeFile(path, await readFile(legacyPath, 'utf8'));
  await writeFile(join(root, 'api-access.rollback-snapshot.json'), JSON.stringify(rollbackSnapshot, null, 2));
  const reupgraded = open();
  await reupgraded.ready;

  // P2-09: On Day 2 after re-upgrade, GPT Image MUST remain 0 (not 20!) and reject reservations.
  const day2After = await reupgraded.status(userId);
  const gptAfterDay2 = day2After.categories.find(c => c.kind === 'image' && c.category === 'GPT Image');
  assert.equal(gptAfterDay2.limit, 0, 'effective GPT Image cap of 0 must NOT revert to 20 on Day 2');
  assert.equal(gptAfterDay2.remaining, 0);
  await assert.rejects(
    reupgraded.reserve(userId, 'image', 1, 'blocked-after-reupgrade-day2', { category: 'GPT Image' }),
    hasStatus(429)
  );

  // Day 3: cross Beijing midnight again; GPT Image stays 0 while generic image default becomes 25.
  setTime(day3Iso);
  const day3After = await reupgraded.status(userId);
  const gptAfterDay3 = day3After.categories.find(c => c.kind === 'image' && c.category === 'GPT Image');
  const agnesAfterDay3 = day3After.categories.find(c => c.kind === 'image' && c.category === 'Agnes Image');
  assert.equal(gptAfterDay3.limit, 0);
  assert.equal(agnesAfterDay3.limit, 25);
  await assert.rejects(
    reupgraded.reserve(userId, 'image', 1, 'blocked-after-reupgrade-day3', { category: 'GPT Image' }),
    hasStatus(429)
  );

  // N-05: carol (first-time personal limits configured in legacy) rejects expectedRevision: 0 with 409.
  await assert.rejects(
    reupgraded.setLimits(adminId, carolId, { imageDaily: 99, videoDaily: 99, expectedRevision: 0 }),
    hasStatus(409)
  );
  const carolStatus = await reupgraded.status(carolId);
  assert.equal(carolStatus.imageDaily, 7);
  assert.equal(carolStatus.videoDaily, 1);

  // N-05 control: dave (only job activity in legacy, no personal limits) still has revision 0.
  const daveUpdated = await reupgraded.setLimits(adminId, daveId, { imageDaily: 11, videoDaily: 3, expectedRevision: 0 });
  assert.equal(daveUpdated.imageDaily, 11);
  assert.equal((await reupgraded.lookupJob(daveId, 'legacy-dave-job')).status, 'pending');
});

test('rollback rejects mismatched or unverified snapshots across legacy writeback and repeated restarts, and supports explicit batch restore (N-07)', async t => {
  const { execFileSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const { convertLedgerForLegacy, restoreLedgerFromLegacy } = await import('../scripts/convert-api-access-for-rollback.mjs');
  const categories = [{ kind: 'image', category: 'GPT Image' }];
  const day1Iso = '2026-12-04T15:59:59.999Z';
  const day2Iso = '2026-12-04T16:10:00.000Z';
  const day3Iso = '2026-12-05T16:10:00.000Z';
  const day2 = Date.parse(day2Iso);

  // Scenario 1: Two batches A (GPT:0) and B (GPT:14) on 0-user ledgers; 6facf9c writes back A dropping top-level batchId.
  const envA = await setup(t, categories);
  const envB = await setup(t, categories);
  envA.setTime(day1Iso);
  envB.setTime(day1Iso);
  await envA.access.saveDefaults(adminId, {
    imageDaily: 20, videoDaily: 5, expectedRevision: 0,
    categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 0 }]
  });
  await envB.access.saveDefaults(adminId, {
    imageDaily: 20, videoDaily: 5, expectedRevision: 0,
    categoryLimits: [{ kind: 'image', category: 'GPT Image', limit: 14 }]
  });
  envA.setTime(day2Iso);
  envB.setTime(day2Iso);

  const rawA = JSON.parse(await readFile(join(envA.root, 'api-access.json'), 'utf8'));
  const rawB = JSON.parse(await readFile(join(envB.root, 'api-access.json'), 'utf8'));
  const convA = convertLedgerForLegacy(rawA, { date: '2026-12-05', targetFile: 'api-access.json' });
  const convB = convertLedgerForLegacy(rawB, { date: '2026-12-05', targetFile: 'api-access.json' });

  // Run real 6facf9c writeback on A (drops top-level rollbackBatchId because 0 pre-rollback users exist).
  const legacyDir = join(envA.root, 'legacy-n07');
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, 'api-access.json'), JSON.stringify(convA.ledger, null, 2));
  const oldCode = execFileSync('git', ['show', '6facf9c:api-access.mjs'], { encoding: 'utf8' });
  const oldMod = join(legacyDir, 'old-api-access-n07.mjs');
  await writeFile(
    oldMod,
    oldCode
      .replace('./write-lock.mjs', pathToFileURL(join(process.cwd(), 'write-lock.mjs')).href)
      .replace('./storage.mjs', pathToFileURL(join(process.cwd(), 'storage.mjs')).href)
  );
  const { createApiAccess: createOldAccess } = await import(pathToFileURL(oldMod).href);
  const oldAccess = createOldAccess(legacyDir, {
    isActiveUser: async id => envA.users.get(id) ?? null,
    now: () => day2 + 60_000
  });
  await oldAccess.ready;
  await oldAccess.saveDefaults(adminId, { imageDaily: 25, videoDaily: 6 });

  const writtenA = JSON.parse(await readFile(join(legacyDir, 'api-access.json'), 'utf8'));
  assert.equal(writtenA.rollbackBatchId, undefined);

  // Pair legacy-written A with WRONG Snapshot B (GPT:14): startup MUST refuse silent merge (unverified_pairing).
  const testDir1 = join(envA.root, 'reupgrade-wrong-b');
  await mkdir(testDir1, { recursive: true });
  await writeFile(join(testDir1, 'api-access.json'), JSON.stringify(writtenA));
  await writeFile(join(testDir1, 'api-access.rollback-snapshot.json'), JSON.stringify(convB.snapshot));
  let ts = day2;
  const openDir1 = () => createApiAccess(testDir1, {
    categories: () => categories,
    now: () => ts,
    isActiveUser: async id => envA.users.get(id) ?? null
  });
  const boot1 = openDir1();
  await boot1.ready;
  const settingsAfterWrongB = await boot1.settings(adminId);
  assert.equal(settingsAfterWrongB.categoryLimits?.some(c => c.limit === 14), false, 'must NOT silently merge Snapshot B (limit 14)');
  assert.equal(settingsAfterWrongB.recoveryPending, true);
  await assert.rejects(boot1.reserve(userId, 'image', 1, 'wrong-snapshot', categories[0]), hasStatus(503));
  assert.equal(await readFile(join(testDir1, 'api-access.rollback-snapshot.json'), 'utf8'), JSON.stringify(convB.snapshot));
  await writeFile(join(testDir1, 'api-access.rollback-snapshot.json'), JSON.stringify(convA.snapshot));
  const unverified = openDir1();
  await assert.rejects(unverified.reserve(userId, 'image', 1, 'unverified', categories[0]), hasStatus(503));
  ts = Date.parse(day3Iso);
  await assert.rejects(unverified.reserve(userId, 'image', 1, 'unverified-tomorrow', categories[0]), hasStatus(503));
  ts = day2;
  assert.deepEqual(JSON.parse(await readFile(join(testDir1, 'api-access.json'), 'utf8')), writtenA);
  // Snapshot file remains untouched on disk.
  await stat(join(testDir1, 'api-access.rollback-snapshot.json'));

  // Explicit restore with the CORRECT Snapshot A and confirmedBatchId restores GPT:0 for Day 2 and Day 3.
  assert.throws(
    () => restoreLedgerFromLegacy(writtenA, convA.snapshot, { date: '2026-12-05', targetFile: 'api-access.json' }),
    /配对证据/
  );
  const restoredA = restoreLedgerFromLegacy(writtenA, convA.snapshot, {
    date: '2026-12-05',
    targetFile: 'api-access.json',
    confirmedBatchId: convA.snapshot.batchId
  });
  const verifiedDir = join(envA.root, 'reupgrade-verified-a');
  await mkdir(verifiedDir, { recursive: true });
  await writeFile(join(verifiedDir, 'api-access.json'), JSON.stringify(restoredA.ledger));
  const verified = createApiAccess(verifiedDir, {
    categories: () => categories,
    now: () => ts,
    isActiveUser: async id => envA.users.get(id) ?? null
  });
  await verified.ready;
  assert.equal((await verified.status(userId)).categories.find(c => c.category === 'GPT Image').limit, 0);
  await assert.rejects(verified.reserve(userId, 'image', 1, 'n07-day2-blocked', { category: 'GPT Image' }), hasStatus(429));
  ts = Date.parse(day3Iso);
  assert.equal((await verified.status(userId)).categories.find(c => c.category === 'GPT Image').limit, 0);

  // Scenario 2: Ledger still carries rollbackBatchId (batch A) while mismatched Snapshot B (user rev 9) sits beside it.
  // TWO consecutive startups MUST BOTH reject Snapshot B and keep original ledger + rollbackBatchId + personal revision 1!
  const env2 = await setup(t, categories);
  await env2.access.setLimits(adminId, userId, { imageDaily: 10, videoDaily: 2, expectedRevision: 0 });
  const raw2 = JSON.parse(await readFile(join(env2.root, 'api-access.json'), 'utf8'));
  const conv2 = convertLedgerForLegacy(raw2, { date: '2026-12-05', targetFile: 'api-access.json' });
  const wrongSnap = {
    version: 2,
    batchId: 'wrong-batch-id-999',
    targetFile: 'api-access.json',
    defaults: null,
    users: {
      [userId]: { limits: { imageDaily: 99, videoDaily: 99 }, limitsRevision: 8, limitsVersioned: true }
    }
  };
  const s2Dir = join(env2.root, 'double-boot-conflict');
  await mkdir(s2Dir, { recursive: true });
  await writeFile(join(s2Dir, 'api-access.json'), JSON.stringify(conv2.ledger));
  await writeFile(join(s2Dir, 'api-access.rollback-snapshot.json'), JSON.stringify(wrongSnap));
  const openS2 = () => createApiAccess(s2Dir, {
    categories: () => categories,
    now: () => day2,
    isActiveUser: async id => env2.users.get(id) ?? null
  });
  // First boot rejects wrongSnap and MUST NOT strip rollbackBatchId from disk.
  const s2Boot1 = openS2();
  await s2Boot1.ready;
  const afterBoot1 = JSON.parse(await readFile(join(s2Dir, 'api-access.json'), 'utf8'));
  assert.equal(afterBoot1.rollbackBatchId, conv2.snapshot.batchId);
  assert.equal(afterBoot1.users[userId].limitsRevision, 1);
  // Second boot STILL rejects wrongSnap and keeps revision 1 (not 9!).
  const s2Boot2 = openS2();
  await s2Boot2.ready;
  const afterBoot2 = JSON.parse(await readFile(join(s2Dir, 'api-access.json'), 'utf8'));
  assert.equal(afterBoot2.rollbackBatchId, conv2.snapshot.batchId);
  assert.equal(afterBoot2.users[userId].limitsRevision, 1);
  await stat(join(s2Dir, 'api-access.rollback-snapshot.json'));
});

test('rollback requires a valid paired snapshot, preserves settlements during recovery and validates before replacing either file', async t => {
  const { spawnSync } = await import('node:child_process');
  const { convertLedgerForLegacy, restoreLedgerFromLegacy } = await import('../scripts/convert-api-access-for-rollback.mjs');
  const category = { kind: 'image', category: 'GPT Image' };
  const { access, open, root, setTime } = await setup(t, [category]);
  await access.saveDefaults(adminId, {
    imageDaily: 20, videoDaily: 5, categoryLimits: [{ ...category, limit: 0 }], expectedRevision: 0
  });
  await access.reserve(userId, 'image', 2, 'already-sent', category);
  await access.reserve(userId, 'image', 1, 'unsent', category);
  setTime('2026-12-04T16:05:00Z');
  const file = join(root, 'api-access.json');
  const side = join(root, 'api-access.rollback-snapshot.json');
  const { ledger, snapshot } = convertLedgerForLegacy(JSON.parse(await readFile(file, 'utf8')));
  delete ledger.rollbackBatchId;
  ledger.defaults = { imageDaily: 25, videoDaily: 6, previousImageDaily: 20, previousVideoDaily: 5,
    effectiveDate: '2026-12-06', updatedAt: Date.parse('2026-12-04T16:05:00Z') };
  const original = JSON.stringify(ledger);
  await writeFile(file, original);
  const run = () => spawnSync(process.execPath, [
    resolve('scripts/convert-api-access-for-rollback.mjs'), '--input', file, '--in-place', '--restore',
    '--date', '2026-12-05', '--batch-id', snapshot.batchId
  ], { encoding: 'utf8', windowsHide: true });
  const missing = run();
  assert.equal(missing.status, 1);
  assert.equal(await readFile(file, 'utf8'), original);
  for (const patch of [{ batchId: undefined }, { batchId: '' }, { batchId: 12 }, { batchId: 'wrong' },
    { targetFile: undefined }, { targetFile: 'other.json' }, { version: 1 },
    { defaults: { ...snapshot.defaults, categoryLimits: [{ ...category, limit: 'x' }] } },
    { users: { alice: { limits: null, limitsRevision: -1, limitsVersioned: true } } }]) {
    const broken = JSON.stringify({ ...snapshot, ...patch });
    await writeFile(side, broken);
    const blocked = open();
    await blocked.ready;
    assert.equal((await blocked.status(userId)).recoveryPending, true);
    await assert.rejects(blocked.reserve(userId, 'image', 1, 'new', category), hasStatus(503));
    await assert.rejects(blocked.setLimits(adminId, userId, { imageDaily: 9, videoDaily: 1 }), hasStatus(503));
    assert.equal(run().status, 1);
    assert.equal(await readFile(file, 'utf8'), original);
    assert.equal(await readFile(side, 'utf8'), broken);
  }
  const pending = open();
  assert.equal((await pending.reserve(userId, 'image', 2, 'already-sent', category)).created, false);
  await pending.settle(userId, 'image', 'already-sent', 1);
  await pending.release(userId, 'image', 'unsent');
  await assert.rejects(open().reserve(userId, 'image', 1, 'unsent', { ...category, retryUnsent: true }), hasStatus(503));
  const current = JSON.parse(await readFile(file, 'utf8'));
  assert.throws(() => restoreLedgerFromLegacy(current, snapshot, { confirmedBatchId: 'wrong' }), /批次/);
  await writeFile(side, JSON.stringify(snapshot));
  const restored = run();
  assert.equal(restored.status, 0, restored.stderr);
  for (let i = 0; i < 2; i++) {
    const live = open();
    assert.equal((await live.status(userId)).recoveryPending, undefined);
    await assert.rejects(live.reserve(userId, 'image', 1, 'new', category), hasStatus(429));
    assert.equal((await live.lookupJob(userId, 'already-sent')).actual, 1);
    assert.equal((await live.lookupJob(userId, 'unsent')).status, 'released');
    setTime('2026-12-05T16:05:00Z');
  }
});

test('a lone snapshot or an unmarked legacy writeback cannot silently start a new quota cycle', async t => {
  const { spawnSync } = await import('node:child_process');
  const { convertLedgerForLegacy } = await import('../scripts/convert-api-access-for-rollback.mjs');
  const { root, open } = await setup(t);
  const file = join(root, 'api-access.json');
  const side = join(root, 'api-access.rollback-snapshot.json');
  const raw = { version: 2, defaults: null, users: {} };
  const { snapshot } = convertLedgerForLegacy(raw);
  await writeFile(side, JSON.stringify(snapshot));
  const orphan = open();
  await assert.rejects(orphan.reserve(userId, 'image', 1, 'orphan'), hasStatus(503));
  await assert.rejects(orphan.saveDefaults(adminId, { imageDaily: 1, videoDaily: 1 }), hasStatus(503));
  await assert.rejects(stat(file), { code: 'ENOENT' });
  await writeFile(file, JSON.stringify(raw));
  const run = spawnSync(process.execPath, [
    resolve('scripts/convert-api-access-for-rollback.mjs'), '--input', file, '--in-place'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /快照/);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(raw));
  assert.equal(await readFile(side, 'utf8'), JSON.stringify(snapshot));
});
