import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createApiAccess } from '../api-access.mjs';
import { createMuseQuota, videoQuotaUnits } from '../muse-quota.mjs';
import { HttpError } from '../storage.mjs';

const adminId = 'user-00000000-0000-4000-8000-000000000001';
const aliceId = 'user-00000000-0000-4000-8000-000000000002';

async function setup(t) {
  const parent = resolve('test-results');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'muse-quota-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const users = new Map([
    [adminId, { id: adminId, nickname: 'Admin', role: 'admin' }],
    [aliceId, { id: aliceId, nickname: 'Alice', role: 'user' }]
  ]);
  let ts = Date.parse('2026-12-08T15:59:59.000Z'); // 23:59:59 Asia/Shanghai
  const opts = { now: () => ts, isActiveUser: async id => users.get(id) ?? null };
  const quota = createMuseQuota(root, opts);
  const studioAccess = createApiAccess(root, opts);
  await Promise.all([quota.ready, studioAccess.ready]);
  return {
    quota,
    studioAccess,
    root,
    setTime: iso => { ts = Date.parse(iso); }
  };
}

test('muse quota is isolated from studio api-access and resets at Beijing midnight', async t => {
  const { quota, studioAccess, setTime } = await setup(t);
  await studioAccess.setLimits(adminId, aliceId, { imageDaily: 1, videoDaily: 1 });
  await studioAccess.reserve(aliceId, 'image', 1, 'studio-job-1');
  await studioAccess.settle(aliceId, 'image', 'studio-job-1', 1);

  const st = await quota.status(aliceId);
  assert.deepEqual(st.image, { limit: 20, used: 0, remaining: 20 });
  assert.deepEqual(st.video, { limit: 5, used: 0, remaining: 5 });

  // Cross-midnight completion settles under acceptedDate.
  const gate = await quota.checkBeforeTurn(aliceId);
  assert.equal(gate.acceptedDate, '2026-12-08');
  setTime('2026-12-08T16:00:05.000Z'); // 2026-12-09 00:00:05 Asia/Shanghai
  await quota.recordTurnUsage(aliceId, {
    turnId: 'mturn-1',
    threadId: 'mchat-1',
    acceptedDate: gate.acceptedDate,
    images: 3,
    videos: 1
  });
  const nextDay = await quota.status(aliceId);
  assert.equal(nextDay.date, '2026-12-09');
  assert.equal(nextDay.image.used, 0);
  assert.equal(nextDay.video.used, 0);
});

test('R1-01 Option 1: overage delivery clamps remaining to 0, zero category blocks future delivery, both zero returns 429', async t => {
  const { quota, root } = await setup(t);
  await quota.setLimits(adminId, aliceId, { imageDaily: 2, videoDaily: 1 });

  // Start with image remaining=2 -> 1 turn returns 5 images: deliver all 5, clamp remaining to 0.
  const g1 = await quota.checkBeforeTurn(aliceId);
  assert.equal(g1.allowImageDelivery, true);
  assert.equal(g1.allowVideoDelivery, true);
  await quota.recordTurnUsage(aliceId, {
    turnId: 'mturn-overage',
    threadId: 'mchat-1',
    acceptedDate: g1.acceptedDate,
    images: 5,
    videos: 0
  });
  const afterOver = await quota.status(aliceId);
  assert.deepEqual(afterOver.image, { limit: 2, used: 5, remaining: 0 });
  assert.deepEqual(afterOver.video, { limit: 1, used: 0, remaining: 1 });

  // Next turn: imageRemaining=0, videoRemaining=1 -> send allowed, allowImageDelivery=false.
  const g2 = await quota.checkBeforeTurn(aliceId);
  assert.equal(g2.allowImageDelivery, false);
  assert.equal(g2.allowVideoDelivery, true);
  await quota.recordTurnUsage(aliceId, {
    turnId: 'mturn-vid',
    threadId: 'mchat-1',
    acceptedDate: g2.acceptedDate,
    images: 0,
    videos: 1,
    hiddenImages: 2
  });

  // Both now 0 -> checkBeforeTurn throws 429 quota_exhausted.
  await assert.rejects(
    quota.checkBeforeTurn(aliceId),
    err => err instanceof HttpError && err.status === 429 && err.code === 'quota_exhausted'
  );

  // Pure text turn (0,0,0,0) does not write to quota.json.
  const beforeTxt = await readFile(join(root, 'muse-chat', 'quota.json'), 'utf8');
  await quota.recordTurnUsage(aliceId, {
    turnId: 'mturn-text',
    threadId: 'mchat-1',
    acceptedDate: g2.acceptedDate,
    images: 0,
    videos: 0
  });
  const afterTxt = await readFile(join(root, 'muse-chat', 'quota.json'), 'utf8');
  assert.equal(afterTxt, beforeTxt);
});

test('global defaults apply next Beijing day, per-user reset works, and admin is exempt', async t => {
  const { quota, setTime } = await setup(t);
  const saved = await quota.saveDefaults(adminId, { imageDaily: 8, videoDaily: 2 });
  assert.equal(saved.effectiveDate, '2026-12-09');
  assert.equal((await quota.status(aliceId)).imageDaily, 20);

  setTime('2026-12-08T16:00:01.000Z');
  assert.equal((await quota.status(aliceId)).imageDaily, 8);
  assert.equal((await quota.status(aliceId)).videoDaily, 2);

  await quota.setLimits(adminId, aliceId, { imageDaily: 0, videoDaily: 0 });
  await assert.rejects(quota.checkBeforeTurn(aliceId), err => err.status === 429);
  await quota.resetLimits(adminId, aliceId);
  assert.equal((await quota.status(aliceId)).imageDaily, 8);

  const adminGate = await quota.checkBeforeTurn(adminId);
  assert.equal(adminGate.exempt, true);
  assert.equal(adminGate.allowImageDelivery, true);
  assert.equal(adminGate.allowVideoDelivery, true);
});

test('videoQuotaUnits bills 1 unit per 10 seconds with 0.5s tolerance', () => {
  assert.equal(videoQuotaUnits(null), 1);
  assert.equal(videoQuotaUnits(undefined), 1);
  assert.equal(videoQuotaUnits(0), 1);
  assert.equal(videoQuotaUnits(-1), 1);
  assert.equal(videoQuotaUnits(2), 1);
  assert.equal(videoQuotaUnits(10), 1);
  assert.equal(videoQuotaUnits(10.04), 1);
  assert.equal(videoQuotaUnits(10.5), 1);
  assert.equal(videoQuotaUnits(10.51), 2);
  assert.equal(videoQuotaUnits(20), 2);
  assert.equal(videoQuotaUnits(20.5), 2);
  assert.equal(videoQuotaUnits(20.6), 3);
  assert.equal(videoQuotaUnits(59.8), 6);
  assert.equal(videoQuotaUnits(60), 6);
  assert.equal(videoQuotaUnits(60.5), 6);
  assert.equal(videoQuotaUnits(60.6), 7);
  assert.equal(videoQuotaUnits(Infinity), 1);
  assert.equal(videoQuotaUnits(Number.MAX_SAFE_INTEGER), 1);
  assert.equal(videoQuotaUnits(86401), 1);
});
