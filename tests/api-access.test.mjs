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
