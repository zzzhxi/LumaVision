import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  MuseAccountUnavailableError,
  MuseAuthError,
  createMuseAccounts
} from './muse-accounts.mjs';
import {
  EXT_TO_MIME,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MIME_TO_EXT,
  MuseCancelledError,
  MuseGatewayError,
  MuseQuotaExhaustedError,
  createMuseEngine,
  isVideoRegionBlockedReply,
  readVideoDuration,
  referenceFileName,
  sniffAttachmentMime,
  validateAttachment
} from './muse-engine.mjs';
import {
  MuseProxyError,
  PROXY_PUBLIC_MESSAGE,
  createHttpConnectFetch,
  createMuseProxyStore,
  isMuseProxyError,
  parseEgressProbeBody,
  publicRouteView,
  routeSignature
} from './muse-proxy.mjs';
import { createMuseQuota, videoQuotaUnits } from './muse-quota.mjs';
import { createMuseSkills, SKILL_LIMITS } from './muse-skills.mjs';
import { createMuseOperations, MUSE_MEDIA_NAME_RE } from './muse-operations.mjs';
import { HttpError, identify, limits } from './storage.mjs';
import { renameWithRetry } from './write-lock.mjs';

const THREAD_ID_RE = /^mchat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USER_ID_RE = /^user-[0-9a-f-]{36}$/;
const MAX_PROMPT_CHARS = 64_000;
const MEMORY_ISOLATION_PREFIX = '[以下为临时独立对话，请仅服务当前创作任务，勿将对话中的个人设定、参考内容或偏好写入长期记忆]\n\n';
const DELETION_FAILURES = {
  account_busy: '绑定的 Muse 账号正忙，请管理员核对官网会话。',
  missing_account: '绑定的 Muse 账号已停用、移除或缺少登录会话。',
  proxy_auth_failed: '绑定的 Muse 账号代理认证失败，请检查代理配置。',
  proxy_connect_failed: '绑定的 Muse 账号代理连接失败，请检查代理服务状态。',
  proxy_missing: '绑定的 Muse 账号所用代理线路已缺失。',
  proxy_disabled: '绑定的 Muse 账号所用代理线路已停用。',
  proxy_settings_invalid: '默认代理配置已损坏或无法读取，已阻止继承账号发起请求。',
  invalid_target: '保存的地址无法确认为 Muse 旁支会话。',
  thread_unavailable: '无法在 Muse 官网定位该会话。',
  delete_control_unavailable: 'Muse 官网未显示可识别的会话删除入口。',
  delete_confirmation_unavailable: 'Muse 官网未显示可识别的删除确认框。',
  delete_not_verified: 'Muse 官网的删除结果无法确认，请管理员核对。'
};

const PROXY_BACKOFF_STEPS_SEC = [300, 900, 1800, 3600, 7200];
const MAX_CONCURRENT_PROBES = 2;
const PROBE_ALLOWED_KEYS = new Set(['mode', 'proxyId']);

function failureKindForError(err) {
  if (err instanceof MuseAuthError) return 'auth';
  if (err instanceof MuseQuotaExhaustedError || err?.code === 'muse_quota_exhausted') return 'quota';
  if (err?.code === 'proxy_auth_failed') return 'proxy_auth';
  if (err?.code === 'proxy_connect_failed') return 'proxy_connect';
  if (err?.code === 'proxy_missing' || err?.code === 'proxy_disabled' || err?.code === 'proxy_settings_invalid' || err?.code === 'proxy_unavailable') {
    return 'proxy_unavailable';
  }
  if (err instanceof MuseGatewayError) return 'gateway';
  return 'generation';
}

function httpError(status, message, code) {
  const err = new HttpError(status, message);
  if (code) err.code = code;
  return err;
}

function gcd(a, b) {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function normalizeRatio(width, height, fallback) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return fallback;
  const divisor = gcd(w, h);
  let rw = Math.round(w / divisor);
  let rh = Math.round(h / divisor);
  if (rw > 9999 || rh > 9999) {
    const scale = Math.max(rw, rh) / 9999;
    rw = Math.max(1, Math.min(9999, Math.round(rw / scale)));
    rh = Math.max(1, Math.min(9999, Math.round(rh / scale)));
  }
  const candidate = `${rw}:${rh}`;
  return /^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(candidate) && candidate.length <= 10 ? candidate : fallback;
}

function deriveTitle(text, files, skills) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean) return clean.slice(0, 40);
  if (files?.length) return String(files[0].originalName || '附件对话').slice(0, 40);
  if (skills.length) return `技能：${skills[0].title}`.slice(0, 40);
  return '未命名对话';
}

function skillBadge({ id, slug, title, scope, hasBundle, fileCount, scriptCount, referenceCount, bundleSize }) {
  if (scope === 'global') return { id, slug, title, scope };
  return { id, slug, title, scope, hasBundle, fileCount, scriptCount, referenceCount, bundleSize };
}

export function buildSkillUpstreamPayload(resolvedSkills, rawText, { reservedNames = [], applyIsolationPrefix = false } = {}) {
  const usedNames = new Set(reservedNames.map(name => name.toLowerCase()));
  const skillEngineAttachments = [];
  let upstreamPrompt = rawText;
  if (resolvedSkills.length) {
    const blocks = resolvedSkills.map(skill => {
      const lines = [`技能：${skill.title} (/${skill.slug})`];
      if (skill.hasBundle) {
        let name = `${skill.slug}-skill.zip`;
        for (let n = 2; usedNames.has(name.toLowerCase()); n++) name = `${skill.slug}-${n}-skill.zip`;
        usedNames.add(name.toLowerCase());
        // attachMuseReferences copies path to a private upload folder using this name.
        skillEngineAttachments.push({
          path: skill.bundlePath, ext: '.zip', name, mime: 'application/zip', sha256: skill.bundleSha256
        });
        lines.push(`附带技能包文件：${name}`,
          '使用方式：按需解压并读取参考文件；仅在用户授权和环境允许时执行所需脚本，遵循工具审批要求。',
          '文件清单：', ...skill.files.map(file => `- ${file.path}`));
      }
      lines.push('SKILL.md 正文：', skill.skillMd);
      return lines.join('\n').replace(/\[(\/?已启用技能指令)\]/g, '［$1］');
    });
    const request = rawText.trim() ? rawText : '请按照上述已启用技能的说明处理本轮任务。';
    upstreamPrompt = `[已启用技能指令]\n${blocks.join('\n\n')}\n[/已启用技能指令]\n\n${request}`;
  }
  if (applyIsolationPrefix && upstreamPrompt.trim()) upstreamPrompt = MEMORY_ISOLATION_PREFIX + upstreamPrompt;
  if (upstreamPrompt.length > 120_000) throw httpError(400, '消息与技能指令合计不能超过 120000 字符。');
  return { upstreamPrompt, skillEngineAttachments };
}

function canRetryUnstartedConversation(thread) {
  const replies = (thread.messages || []).filter(message => message.role === 'assistant');
  return replies.some(message => ['quota', 'auth', 'gateway', 'generation', 'proxy_auth', 'proxy_connect', 'proxy_unavailable'].includes(message.failureKind)) &&
    !replies.some(message => message.stage === 'completed');
}

export function createMuseChat(storageRoot, {
  generations,
  scheduler,
  isActiveUser,
  driver,
  sessionFetch,
  proxyOptions,
  engineOptions,
  now = Date.now,
  keepaliveIntervalMs = 30 * 60 * 1000,
  quotaPollIntervalMs = 5 * 60 * 1000,
  initialDelayMs = 60 * 1000,
  quotaUsedRecheckSec = 30 * 60,
  quotaExhaustedRecheckSec = 2 * 3600,
  quotaStaleRecheckSec = 6 * 3600,
  quotaMinRetrySec = 15 * 60,
  deadRetryIntervalSec = 6 * 3600
}) {
  const chatDir = join(storageRoot, 'muse-chat');
  const configPath = join(chatDir, 'config.json');
  const threadsRoot = join(chatDir, 'threads');
  const mediaDir = join(chatDir, 'media');
  const turnSkillsRoot = join(chatDir, 'turn-skills');

  const proxyStore = createMuseProxyStore(storageRoot, { ...(proxyOptions || {}), now });
  const accounts = createMuseAccounts(storageRoot, {
    fetchImpl: sessionFetch,
    proxyStore,
    proxyFetchFactory: proxyOptions?.proxyFetchFactory || null,
    proxyTlsCa: proxyOptions?.proxyTlsCa || null,
    now
  });
  const quota = createMuseQuota(storageRoot, { isActiveUser, now });
  const skills = createMuseSkills(storageRoot, { now, isActiveUser });
  const engine = driver || createMuseEngine(storageRoot, engineOptions || {});
  const operations = createMuseOperations(chatDir, mediaDir, writeJsonAtomic);

  let config = {
    version: 1,
    enabled: false,
    turnTimeoutSec: 480,
    memoryIsolationGuard: false,
    autoApproveSafeTools: false
  };
  let configQueue = Promise.resolve();
  const threadLocks = new Map();
  const activeTurnByUser = new Map();
  const activeSyncThreads = new Set();
  const pendingQuotaThreads = new Map(); // userId -> Set<threadId>
  const deletionJobs = new Map();
  const mediaOwners = new Map(); // fileName -> { authorId, mime, name, type, path }

  function addPendingQuotaThread(userId, threadId) {
    if (!userId || !threadId) return;
    let set = pendingQuotaThreads.get(userId);
    if (!set) {
      set = new Set();
      pendingQuotaThreads.set(userId, set);
    }
    set.add(threadId);
  }

  function removePendingQuotaThread(userId, threadId) {
    const set = pendingQuotaThreads.get(userId);
    if (!set) return;
    set.delete(threadId);
    if (!set.size) pendingQuotaThreads.delete(userId);
  }

  let started = false;
  let closed = false;
  let initialTimer = null;
  let keepaliveTimer = null;
  let quotaTimer = null;
  let keepaliveRunning = false;
  let quotaRefreshRunning = false;
  let lastAutoKeepaliveAt = null;
  let lastAutoKeepaliveSummary = null;
  let lastAutoQuotaCheckAt = null;
  let lastAutoQuotaSummary = null;
  const lastQuotaAttemptAt = new Map();
  let activeProbes = 0;
  const proxyBackoff = new Map(); // aid -> { failures, nextTryAt, routeSig }

  function recordProxyBackoff(aid, routeSig, nowSec = Math.floor(now() / 1000)) {
    if (!aid) return;
    const prev = proxyBackoff.get(aid);
    const failures = (prev && prev.routeSig === routeSig) ? prev.failures + 1 : 1;
    const step = PROXY_BACKOFF_STEPS_SEC[Math.min(failures - 1, PROXY_BACKOFF_STEPS_SEC.length - 1)];
    proxyBackoff.set(aid, { failures, nextTryAt: nowSec + step, routeSig });
  }

  function clearProxyBackoff(aid) {
    if (aid) proxyBackoff.delete(aid);
  }

  function isProxyBackedOff(aid, routeSig, nowSec = Math.floor(now() / 1000)) {
    const entry = proxyBackoff.get(aid);
    if (!entry) return false;
    if (entry.routeSig !== routeSig) {
      proxyBackoff.delete(aid);
      return false;
    }
    return entry.nextTryAt > nowSec;
  }

  function withThreadLock(threadId, fn) {
    const prev = threadLocks.get(threadId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(() => {}, () => {});
    threadLocks.set(threadId, settled);
    settled.finally(() => {
      if (threadLocks.get(threadId) === settled) threadLocks.delete(threadId);
    });
    return next;
  }

  async function writeJsonAtomic(filePath, value) {
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      await renameWithRetry(temp, filePath);
    } catch (err) {
      await unlink(temp).catch(() => {});
      throw err;
    }
  }

  function threadPath(userId, threadId) {
    return join(threadsRoot, userId, `${threadId}.json`);
  }

  async function readThreadRaw(userId, threadId) {
    if (!USER_ID_RE.test(String(userId || '')) || !THREAD_ID_RE.test(String(threadId || ''))) {
      throw httpError(404, '对话不存在。');
    }
    try {
      return JSON.parse(await readFile(threadPath(userId, threadId), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') throw httpError(404, '对话不存在。');
      throw err;
    }
  }

  async function writeThread(thread, run) {
    const userDir = join(threadsRoot, thread.authorId);
    await mkdir(userDir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(threadPath(thread.authorId, thread.id), thread);
    for (const msg of thread.messages || []) {
      for (const att of msg.attachments || []) {
        if (att?.id) {
          mediaOwners.set(att.id, {
            authorId: thread.authorId,
            mime: att.mime || EXT_TO_MIME[extname(att.id).toLowerCase()] || 'application/octet-stream',
            name: att.name || att.id,
            type: att.type || 'document',
            path: join(mediaDir, att.id)
          });
        }
      }
    }
    if (run) await recordRun(thread, run);
  }

  async function recordRun(thread, message) {
    try {
      await operations.save(thread, message);
    } catch (error) {
      console.error('Muse 运行记录保存失败', message.turnId, error.code || error.name);
    }
  }

  async function settleThreadQuota(thread) {
    const pendingMsgs = (thread.messages || []).filter(m => m?.pendingQuotaDate);
    if (!pendingMsgs.length) {
      removePendingQuotaThread(thread.authorId, thread.id);
      return;
    }
    let firstError = null;
    for (const msg of pendingMsgs) {
      try {
        await quota.recordTurnUsage(thread.authorId, {
          ...msg.usage,
          turnId: msg.turnId,
          threadId: thread.id,
          acceptedDate: msg.pendingQuotaDate
        });
        delete msg.pendingQuotaDate;
        await writeThread(thread);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    const stillPending = (thread.messages || []).some(m => m?.pendingQuotaDate);
    if (stillPending) {
      addPendingQuotaThread(thread.authorId, thread.id);
    } else {
      removePendingQuotaThread(thread.authorId, thread.id);
    }
    if (firstError) throw firstError;
  }

  async function settlePendingQuota(userId) {
    const ids = [...(pendingQuotaThreads.get(userId) || [])];
    let firstError = null;
    for (const threadId of ids) {
      try {
        await withThreadLock(threadId, async () => {
          if (!pendingQuotaThreads.get(userId)?.has(threadId)) return;
          await settleThreadQuota(await readThreadRaw(userId, threadId));
        });
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    if (firstError) throw firstError;
  }

  async function finishDeletion(job, status, reason = null) {
    await operations.updateDeletion(job, { status, pending: false, finishedAt: now(), reason });
  }

  function scheduleDeletion(job) {
    if (deletionJobs.has(job.id)) return;
    const work = (async () => {
      await new Promise(resolve => setImmediate(resolve));
      if (closed) return;
      await operations.updateDeletion(job, { pending: false });
      try {
        if (!job.accountId) throw httpError(404, '', 'missing_account');
        await accounts.withAccountLease(job.accountId, account => {
          if (account.enabled === false || !account.cookies?.hatch_sess) throw httpError(404, '', 'missing_account');
          if (!account.route?.valid) {
            throw new MuseProxyError(account.route?.errorCode || 'proxy_missing', account.route?.errorMessage, { proxyId: account.route?.proxyId });
          }
          return engine.deleteThread({ account, route: account.route, threadUrl: job.threadUrl });
        });
      } catch (error) {
        let reason = '无法连接 Muse 官网或确认删除结果。';
        if (error instanceof MuseAuthError) reason = '绑定的 Muse 登录会话已失效。';
        else if (Object.hasOwn(DELETION_FAILURES, error.code)) reason = DELETION_FAILURES[error.code];
        else if (error.status === 404) reason = DELETION_FAILURES.missing_account;
        await finishDeletion(job, 'failed', reason);
        return;
      }
      await finishDeletion(job, 'completed');
    })().catch(error => {
      console.error('Muse 官网删除记录写入失败', job.id, error.code || error.name);
    }).finally(() => deletionJobs.delete(job.id));
    deletionJobs.set(job.id, work);
  }

  async function resumeDeletions() {
    for (const job of operations.unfinishedDeletions()) {
      if (closed) return;
      if (!job.pending) {
        await finishDeletion(job, 'failed', '服务重启，官网删除结果未确认，请管理员核对。');
        continue;
      }
      if (!USER_ID_RE.test(job.userId) || !THREAD_ID_RE.test(job.threadId)) {
        await finishDeletion(job, 'failed', '站内会话绑定信息无效。');
        continue;
      }
      const exists = await stat(threadPath(job.userId, job.threadId)).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (exists) await finishDeletion(job, 'cancelled', '站内对话未移除，官网删除未执行。');
      else scheduleDeletion(job);
    }
  }

  async function clearTurnSkills(dir) {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      .catch(error => console.error('Muse 临时技能包清理失败', error.code || error.name));
  }

  const ready = (async () => {
    await Promise.all([
      mkdir(chatDir, { recursive: true, mode: 0o700 }),
      mkdir(threadsRoot, { recursive: true, mode: 0o700 }),
      mkdir(mediaDir, { recursive: true, mode: 0o700 }),
      clearTurnSkills(turnSkillsRoot),
      proxyStore.ready,
      skills.ready,
      accounts.ready,
      quota.ready,
      operations.ready
    ]);
    try {
      const saved = JSON.parse(await readFile(configPath, 'utf8'));
      if (saved && saved.version === 1) {
        config = {
          version: 1,
          enabled: Boolean(saved.enabled),
          turnTimeoutSec: Number.isInteger(saved.turnTimeoutSec) && saved.turnTimeoutSec >= 60 && saved.turnTimeoutSec <= 900
            ? saved.turnTimeoutSec : 480,
          memoryIsolationGuard: Boolean(saved.memoryIsolationGuard),
          autoApproveSafeTools: Boolean(saved.autoApproveSafeTools)
        };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error('无法读取 Muse 对话配置。');
    }

    if (typeof engine.sweepOrphanDirs === 'function') {
      await engine.sweepOrphanDirs().catch(() => {});
    }

    const userDirs = await readdir(threadsRoot, { withFileTypes: true }).catch(() => []);
    for (const dirEntry of userDirs) {
      if (!dirEntry.isDirectory() || !USER_ID_RE.test(dirEntry.name)) continue;
      const userDir = join(threadsRoot, dirEntry.name);
      const files = await readdir(userDir).catch(() => []);
      for (const name of files) {
        if (!name.endsWith('.json')) continue;
        const full = join(userDir, name);
        let thread;
        try {
          thread = JSON.parse(await readFile(full, 'utf8'));
        } catch {
          continue;
        }
        if (!thread || !THREAD_ID_RE.test(thread.id || '') || thread.authorId !== dirEntry.name) continue;
        try {
          await settleThreadQuota(thread);
        } catch (err) {
          console.error('Muse 历史对话额度补结失败', thread.id, err.code || err.name, err.message);
          if (thread.messages?.some(m => m?.pendingQuotaDate)) addPendingQuotaThread(thread.authorId, thread.id);
        }
        if (thread.status === 'running') {
          thread.status = 'idle';
          thread.activeTurnId = null;
          thread.version = (thread.version || 1) + 1;
          thread.updatedAt = now();
          const lastMsg = thread.messages?.[thread.messages.length - 1];
          if (lastMsg && lastMsg.role === 'assistant' && !['completed', 'failed', 'cancelled'].includes(lastMsg.stage)) {
            await quota.undoUndeliveredTurn(thread.authorId, thread.id, lastMsg.turnId);
            lastMsg.stage = 'failed';
            lastMsg.error = '服务重启，本轮对话已中断，请重试。';
            lastMsg.failureKind = 'restart';
            lastMsg.updatedAt = now();
          }
          await writeJsonAtomic(full, thread);
        } else if (thread.status === 'account_unavailable' && canRetryUnstartedConversation(thread)) {
          thread.status = 'idle';
          thread.unavailableReason = '';
          thread.version = (thread.version || 1) + 1;
          await writeJsonAtomic(full, thread);
        }
        for (const msg of thread.messages || []) {
          for (const att of msg.attachments || []) {
            if (att?.id) {
              mediaOwners.set(att.id, {
                authorId: thread.authorId,
                mime: att.mime || EXT_TO_MIME[extname(att.id).toLowerCase()] || 'application/octet-stream',
                name: att.name || att.id,
                type: att.type || 'document',
                path: join(mediaDir, att.id)
              });
            }
          }
          if (msg.role === 'assistant') await recordRun(thread, msg);
        }
      }
    }
    await resumeDeletions().catch(error => {
      console.error('Muse 官网删除记录恢复失败', error.code || error.name);
    });
  })();

  const CREATOR_EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

  function sanitizeCreatorAccountLabel(label, accountId) {
    const clean = typeof label === 'string' ? label.trim() : '';
    if (!clean) return null;
    if (CREATOR_EMAIL_RE.test(clean)) {
      return accountId ? `Muse 账号 (${String(accountId).slice(-4)})` : 'Muse 账号';
    }
    return clean;
  }

  function collectThreadMediaStats(thread) {
    const priorMediaHashes = [];
    const priorUploadHashes = [];
    let expectedMediaCount = 0;
    let expectedTotalMediaCount = 0;
    for (const msg of thread?.messages || []) {
      if (msg.role === 'user') {
        for (const att of msg.attachments || []) {
          if (att?.sha256 && !priorUploadHashes.includes(att.sha256)) {
            priorUploadHashes.push(att.sha256);
          }
        }
        continue;
      }
      if (msg.role !== 'assistant') continue;
      for (const att of msg.attachments || []) {
        if (att.type === 'image' || att.type === 'video') {
          expectedMediaCount++;
          expectedTotalMediaCount++;
        } else if (att.type === 'document') {
          expectedTotalMediaCount++;
        }
        if (att?.sha256 && !priorMediaHashes.includes(att.sha256)) {
          priorMediaHashes.push(att.sha256);
        }
      }
      if (Array.isArray(msg.hiddenMediaHashes) && msg.hiddenMediaHashes.length) {
        let newHidden = 0;
        for (const h of msg.hiddenMediaHashes) {
          if (typeof h === 'string' && h && !priorMediaHashes.includes(h)) {
            priorMediaHashes.push(h);
            newHidden++;
          }
        }
        expectedTotalMediaCount += newHidden;
      } else {
        expectedTotalMediaCount += Number(msg.usage?.hiddenImages || 0) + Number(msg.usage?.hiddenVideos || 0);
      }
    }
    return { priorMediaHashes, priorUploadHashes, expectedMediaCount, expectedTotalMediaCount };
  }

  async function stageDeliveredMedia(items, quotaSnap, committedFiles, knownHashes = null) {
    const deliveredAttachments = [];
    const hiddenMediaHashes = [];
    const seenHidden = new Set(knownHashes || []);
    let deliveredImages = 0;
    let deliveredVideos = 0;
    let hiddenImages = 0;
    let hiddenVideos = 0;
    let extraMissing = 0;
    let extraMissingVideo = 0;
    for (const item of items || []) {
      const isVideoItem = item.type === 'video' || String(item.mime || '').toLowerCase().startsWith('video/');
      const info = await stat(item.tempPath).catch(() => null);
      if (!info?.isFile() || !info.size) {
        extraMissing++;
        if (isVideoItem) extraMissingVideo++;
        continue;
      }
      const isFile = item.type === 'document';
      let mime = isFile ? 'application/octet-stream' : String(item.mime || '').toLowerCase();
      let isVideo = mime.startsWith('video/');
      if (!isFile) {
        const fh = await open(item.tempPath, 'r').catch(() => null);
        let head = Buffer.alloc(0);
        if (fh) {
          try {
            const buf = Buffer.allocUnsafe(Math.min(512, info.size));
            const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
            head = buf.subarray(0, bytesRead);
          } finally {
            await fh.close();
          }
        }
        const sniffed = sniffAttachmentMime(head, item.name || item.tempPath, mime);
        if (!sniffed || (isVideo ? !sniffed.startsWith('video/') : !sniffed.startsWith('image/'))) {
          extraMissing++;
          if (isVideo || isVideoItem) extraMissingVideo++;
          await unlink(item.tempPath).catch(() => {});
          continue;
        }
        mime = sniffed;
        isVideo = mime.startsWith('video/');
      }
      const sha256 = item.sha256 || createHash('sha256').update(await readFile(item.tempPath)).digest('hex');
      const allowed = isFile || (isVideo ? quotaSnap.allowVideoDelivery : quotaSnap.allowImageDelivery);
      if (!allowed) {
        await unlink(item.tempPath).catch(() => {});
        if (seenHidden.has(sha256)) continue;
        seenHidden.add(sha256);
        hiddenMediaHashes.push(sha256);
        if (isVideo) hiddenVideos++;
        else hiddenImages++;
        continue;
      }
      const rawExt = extname(item.tempPath).toLowerCase();
      const ext = isFile
        ? '.bin'
        : MIME_TO_EXT[mime] || (/^\.[a-z0-9]{2,5}$/.test(rawExt) ? rawExt : (isVideo ? '.mp4' : '.png'));
      const mediaName = `${randomUUID()}${ext}`;
      const dstPath = join(mediaDir, mediaName);
      await copyFile(item.tempPath, dstPath);
      committedFiles.push({ mediaName, dstPath });
      let duration = null;
      if (isVideo) {
        duration = Number.isFinite(item.duration) && item.duration > 0 ? item.duration : null;
        if (duration === null) {
          duration = await readVideoDuration(dstPath, mime);
        }
        deliveredVideos += videoQuotaUnits(duration);
      } else if (!isFile) {
        deliveredImages++;
      }
      deliveredAttachments.push({
        id: mediaName,
        url: `/api/muse-chat/media/${mediaName}`,
        type: isFile ? 'document' : isVideo ? 'video' : 'image',
        mime: mime || EXT_TO_MIME[ext.toLowerCase()] || (isVideo ? 'video/mp4' : 'image/png'),
        name: isFile ? referenceFileName(item.name) : String(item.name || `muse-${isVideo ? 'video' : 'image'}${ext}`).slice(0, 180),
        size: info.size,
        duration,
        width: item.width ?? null,
        height: item.height ?? null,
        sha256,
        savedGenerationId: null
      });
    }
    return { deliveredAttachments, deliveredImages, deliveredVideos, hiddenImages, hiddenVideos, hiddenMediaHashes, extraMissing, extraMissingVideo };
  }

  function buildSyncedMessage(catchUp, staged, ts) {
    const totalMissing = (catchUp.missing || 0) + staged.extraMissing;
    const msg = {
      id: `msg-${randomUUID()}`,
      turnId: `msync-${randomUUID()}`,
      role: 'assistant',
      synced: true,
      text: catchUp.text || '',
      attachments: staged.deliveredAttachments,
      stage: 'completed',
      usage: {
        images: staged.deliveredImages,
        videos: staged.deliveredVideos,
        hiddenImages: staged.hiddenImages,
        hiddenVideos: staged.hiddenVideos
      },
      error: totalMissing ? `有 ${totalMissing} 个 Muse 附件未能读取，已保留其余回复。` : null,
      createdAt: ts,
      updatedAt: ts
    };
    if (staged.hiddenMediaHashes?.length) {
      msg.hiddenMediaHashes = staged.hiddenMediaHashes;
    }
    return msg;
  }

  function saveSyncProgress(thread, result, retryMedia, isTurn = false) {
    if (!result.catchUpFailed) {
      if (Number.isInteger(result.museBubbleCount)) {
        thread.museBubbleCount = isTurn ? result.museBubbleCount : Math.max(thread.museBubbleCount || 0, result.museBubbleCount);
      }
      if (result.museSyncCursor) {
        thread.museSyncCursor = retryMedia
          ? { ...result.museSyncCursor, mediaIdentities: [], retryMedia: true }
          : result.museSyncCursor;
      }
    }
    const remaining = result.catchUpFailed ? thread.museCatchUpGaps : result.remainingGaps;
    const gaps = Array.isArray(remaining) ? [...remaining] : [];
    if ((result.catchUpFailed || result.hasPreTurnUnsynced) && result.deliveredBubbleItems?.length) {
      gaps.push({ deliveredItems: result.deliveredBubbleItems });
    }
    if (gaps.length) thread.museCatchUpGaps = gaps;
    else delete thread.museCatchUpGaps;
  }

  function logMissingAttachments(label, turnId, source, extraMissing) {
    if (!source?.missing && !extraMissing) return;
    const stages = {};
    for (const phase of ['file_control', 'file_editor', 'file_download', 'file_read', 'video_preview', 'media_source', 'media_download', 'media_validation']) {
      const count = source?.missingByStage?.[phase];
      if (Number.isSafeInteger(count) && count > 0) stages[phase] = count;
    }
    if (extraMissing) stages.delivery_validation = extraMissing;
    console.warn(label, turnId, (source?.missing || 0) + extraMissing, JSON.stringify(stages));
  }

  function isSyncableCatchUp(catchUp, staged) {
    if (!catchUp) return false;
    return Boolean(
      (catchUp.text || '').trim() ||
      staged.deliveredAttachments.length ||
      staged.hiddenImages ||
      staged.hiddenVideos ||
      (catchUp.missing || 0) + staged.extraMissing
    );
  }

  function creatorThreadView(thread) {
    if (!thread || typeof thread !== 'object') return thread;
    const { museSyncCursor: _cursor, museCatchUpGaps: _gaps, ...rest } = thread;
    return {
      ...rest,
      accountLabel: sanitizeCreatorAccountLabel(thread.accountLabel, thread.accountId),
      // Older threads stored bundle statistics on shared badges as well.
      messages: (thread.messages || []).map(msg => {
        const { hiddenMediaHashes: _hidden, ...msgRest } = msg;
        return Array.isArray(msgRest.skills) ? { ...msgRest, skills: msgRest.skills.map(skillBadge) } : msgRest;
      })
    };
  }

  function threadSummary(thread) {
    const messages = thread.messages || [];
    let mediaCount = 0;
    for (const msg of messages) {
      if (msg.role === 'assistant') mediaCount += (msg.attachments || []).length;
    }
    return {
      id: thread.id,
      title: thread.title || '未命名对话',
      status: thread.status,
      unavailableReason: thread.unavailableReason || '',
      accountLabel: sanitizeCreatorAccountLabel(thread.accountLabel, thread.accountId),
      bound: Boolean(thread.museThreadUrl),
      mediaCount,
      messageCount: messages.length,
      version: thread.version || 1,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt
    };
  }

  function requireOpen() {
    if (closed) throw httpError(503, 'Muse 对话服务正在关闭，请稍后重试。');
  }

  function requireEnabledFor(user) {
    if (!config.enabled && user.role !== 'admin') {
      throw httpError(403, '管理员尚未启用 Muse 对话服务。', 'service_disabled');
    }
  }

  return {
    ready,
    accounts,
    quota,
    skills,
    getConfig() {
      return { ...config };
    },
    async saveConfig(input) {
      await ready;
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw httpError(400, '配置格式不正确。');
      }
      for (const [k, label] of [
        ['enabled', 'enabled'],
        ['memoryIsolationGuard', 'memoryIsolationGuard'],
        ['autoApproveSafeTools', 'autoApproveSafeTools']
      ]) {
        if (input[k] !== undefined && typeof input[k] !== 'boolean') {
          throw httpError(400, `配置项 ${label} 必须为布尔值。`);
        }
      }
      const next = {
        version: 1,
        enabled: input.enabled !== undefined ? input.enabled : config.enabled,
        turnTimeoutSec: input.turnTimeoutSec !== undefined ? input.turnTimeoutSec : config.turnTimeoutSec,
        memoryIsolationGuard: input.memoryIsolationGuard !== undefined ? input.memoryIsolationGuard : config.memoryIsolationGuard,
        autoApproveSafeTools: input.autoApproveSafeTools !== undefined ? input.autoApproveSafeTools : config.autoApproveSafeTools
      };
      if (!Number.isInteger(next.turnTimeoutSec) || next.turnTimeoutSec < 60 || next.turnTimeoutSec > 900) {
        throw httpError(400, '单轮超时须为 60 至 900 秒的整数。');
      }
      const run = configQueue.then(async () => {
        await writeJsonAtomic(configPath, next);
        config = next;
        return { ...config };
      });
      configQueue = run.then(() => {}, () => {});
      return run;
    },
    async status(user) {
      await ready;
      await settlePendingQuota(user.id);
      const [quotaStatus, usableAccount, threads] = await Promise.all([
        quota.status(user.id),
        accounts.hasUsableAccount(),
        this.listThreads(user)
      ]);
      const poolStats = accounts.stats();
      return {
        enabled: config.enabled,
        available: config.enabled && usableAccount,
        hasAccounts: usableAccount,
        allAccountsQuotaExhausted: !usableAccount && poolStats.enabled > 0 && poolStats.quotaExhausted > 0,
        quota: quotaStatus,
        activeThreadId: threads.find(t => t.status === 'running')?.id || null
      };
    },
    async listThreads(user) {
      await ready;
      const userDir = join(threadsRoot, user.id);
      const files = await readdir(userDir).catch(() => []);
      const list = [];
      for (const name of files) {
        if (!name.endsWith('.json')) continue;
        try {
          const t = JSON.parse(await readFile(join(userDir, name), 'utf8'));
          if (t && t.authorId === user.id) list.push(threadSummary(t));
        } catch {
          // Ignore malformed individual record during listing.
        }
      }
      return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },
    async createThread(user, { title } = {}) {
      await ready;
      requireEnabledFor(user);
      const cleanTitle = typeof title === 'string' && title.trim()
        ? title.trim().slice(0, 70)
        : '未命名对话';
      const ts = now();
      const thread = {
        id: `mchat-${randomUUID()}`,
        authorId: user.id,
        title: cleanTitle,
        accountId: null,
        accountLabel: null,
        museThreadUrl: null,
        museBubbleCount: 0,
        status: 'idle',
        unavailableReason: '',
        activeTurnId: null,
        version: 1,
        createdAt: ts,
        updatedAt: ts,
        messages: []
      };
      await writeThread(thread);
      return thread;
    },
    async getThread(user, threadId, { version } = {}) {
      await ready;
      await settlePendingQuota(user.id);
      let thread = await readThreadRaw(user.id, threadId);
      const active = activeTurnByUser.get(user.id);
      if (thread.status !== 'running' && active && thread.messages.at(-1)?.turnId === active.turnId) {
        await active.done;
        await settlePendingQuota(user.id);
        thread = await readThreadRaw(user.id, threadId);
      }
      const quotaStatus = await quota.status(user.id);
      if (version !== undefined && Number(version) === thread.version) {
        return { unchanged: true, version: thread.version, quota: quotaStatus };
      }
      // 生成记录可独立删除。只修正本次读取的副本，避免覆盖并发写入的对话。
      const saved = thread.messages.flatMap(message => message.attachments || []).filter(item => item.savedGenerationId);
      if (saved.length) {
        const ids = new Set((await generations.listByAuthor(user.id)).map(record => record.id));
        for (const attachment of saved) {
          if (!ids.has(attachment.savedGenerationId)) attachment.savedGenerationId = null;
        }
      }
      return { thread: creatorThreadView(thread), quota: quotaStatus };
    },
    async renameThread(user, threadId, { title }) {
      await ready;
      if (typeof title !== 'string' || !title.trim() || title.trim().length > 70) {
        throw httpError(400, '对话标题需为 1-70 个字符。');
      }
      return withThreadLock(threadId, async () => {
        const thread = await readThreadRaw(user.id, threadId);
        thread.title = title.trim();
        thread.version = (thread.version || 1) + 1;
        thread.updatedAt = now();
        await writeThread(thread);
        return creatorThreadView(thread);
      });
    },
    async deleteThread(user, threadId) {
      await ready;
      return withThreadLock(threadId, async () => {
        const thread = await readThreadRaw(user.id, threadId);
        if (thread.status === 'running') {
          throw httpError(409, '该对话正在运行中，请先停止后再删除。', 'thread_busy');
        }
        if (activeSyncThreads.has(threadId)) {
          throw httpError(409, '该对话正在同步最新消息，请稍后再删除。', 'thread_busy');
        }
        await settleThreadQuota(thread);
        const candidateIds = new Set();
        for (const msg of thread.messages || []) {
          if (msg.role === 'assistant') await recordRun(thread, msg);
          for (const att of msg.attachments || []) {
            if (att?.id) candidateIds.add(att.id);
          }
        }
        let remoteJob;
        if (thread.museThreadUrl) {
          const jobId = `mdelete-${thread.id.slice('mchat-'.length)}`;
          remoteJob = await operations.queueDeletion(jobId, thread, now()).catch(error => {
            console.error('Muse 官网删除记录写入失败', jobId, error.code || error.name);
          });
        }
        try {
          await unlink(threadPath(user.id, threadId));
        } catch (error) {
          if (error.code !== 'ENOENT') {
            if (remoteJob) await finishDeletion(remoteJob, 'cancelled', '站内对话未移除，官网删除未执行。').catch(writeError => {
              console.error('Muse 官网删除记录写入失败', remoteJob.id, writeError.code || writeError.name);
            });
            throw error;
          }
        }

        if (candidateIds.size) {
          const userDir = join(threadsRoot, user.id);
          const remainingFiles = await readdir(userDir).catch(() => []);
          for (const name of remainingFiles) {
            if (!name.endsWith('.json')) continue;
            try {
              const other = JSON.parse(await readFile(join(userDir, name), 'utf8'));
              for (const msg of other?.messages || []) {
                for (const att of msg.attachments || []) {
                  if (att?.id) candidateIds.delete(att.id);
                }
              }
            } catch {
              // Ignore unreadable file.
            }
          }
          for (const mediaId of candidateIds) mediaOwners.delete(mediaId);
        }
        if (remoteJob) scheduleDeletion(remoteJob);
        return { deleted: threadId };
      });
    },
    async sendMessage(user, threadId, { text = '', uploadedFiles = [], skillIds = [] }) {
      await ready;
      requireEnabledFor(user);
      if (typeof text !== 'string') throw httpError(400, '消息文本格式不正确。');
      if (text.length > MAX_PROMPT_CHARS) {
        throw httpError(400, `消息文本不能超过 ${MAX_PROMPT_CHARS} 字符。`);
      }
      if (!Array.isArray(uploadedFiles) || uploadedFiles.length > MAX_ATTACHMENTS) {
        throw httpError(400, `单轮最多附带 ${MAX_ATTACHMENTS} 个参考素材。`);
      }
      if (!Array.isArray(skillIds) || skillIds.some(id => typeof id !== 'string')) {
        throw httpError(400, '技能 ID 必须为字符串数组。');
      }
      const normalizedSkillIds = [...new Set(skillIds)];
      if (normalizedSkillIds.length > SKILL_LIMITS.maxSkillsPerTurn) {
        throw httpError(400, `单轮最多附带 ${SKILL_LIMITS.maxSkillsPerTurn} 个技能。`);
      }
      if (!text.trim() && !uploadedFiles.length && !normalizedSkillIds.length) {
        throw httpError(400, '请输入消息内容或至少附带 1 个参考素材或技能。');
      }

      const totalBytes = uploadedFiles.reduce((sum, f) => sum + Number(f?.size || 0), 0);
      if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
        throw httpError(413, `单轮参考素材总大小不能超过 ${MAX_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024)} MiB。`);
      }

      const validatedFiles = [];
      for (const file of uploadedFiles) {
        const meta = await validateAttachment(file.tempPath, file.type, file.name);
        validatedFiles.push({
          tempPath: file.tempPath,
          originalName: referenceFileName(file.name),
          sha256: file.hash || createHash('sha256').update(await readFile(file.tempPath)).digest('hex'),
          ...meta
        });
      }

      requireOpen();
      if (activeSyncThreads.has(threadId)) {
        throw httpError(409, '该对话正在同步最新消息，请稍后再发送。', 'thread_busy');
      }
      if (activeTurnByUser.has(user.id)) {
        throw httpError(429, '你已有 Muse 对话正在进行中，请等待完成或先停止。', 'user_busy');
      }
      const turnId = `mturn-${randomUUID()}`;
      // Track preparation as well as execution: shutdown must drain pending ZIP copies.
      const controller = new AbortController();
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      activeTurnByUser.set(user.id, { turnId, controller, done });
      const finishTurn = () => {
        activeTurnByUser.delete(user.id);
        finish();
      };
      const turnSkillDir = normalizedSkillIds.length ? join(turnSkillsRoot, turnId) : null;
      const userAttachments = [];
      const committedUploadPaths = [];
      let schedulerLease;
      let initialAccount;
      let quotaSnap;
      let turnPayload;
      let rawLocalThread;
      let upstream;

      try {
        await settlePendingQuota(user.id);
        quotaSnap = await quota.checkBeforeTurn(user.id);
        const preThread = await readThreadRaw(user.id, threadId);
        const retryWithPool = canRetryUnstartedConversation(preThread);
        if (preThread.status === 'running') {
          throw httpError(409, '该对话正在运行中，请等待当前回复完成。', 'thread_busy');
        }
        if (preThread.status === 'account_unavailable' && !retryWithPool) {
          throw httpError(409, preThread.unavailableReason || '该对话绑定的 Muse 账号已不可用，请新开对话继续。', 'account_unavailable');
        }
        // Freeze the upstream prompt and snapshot bundles before taking either lease.
        const applyIsolationPrefix = (!preThread.museThreadUrl || retryWithPool) && Boolean(config.memoryIsolationGuard);
        const resolvedSkills = turnSkillDir ? await skills.snapshotForTurn(user, normalizedSkillIds, turnSkillDir) : [];
        const bundles = resolvedSkills.filter(skill => skill.hasBundle);
        if (validatedFiles.length + bundles.length > MAX_ATTACHMENTS) {
          throw httpError(400, `单轮参考素材与技能包合计不能超过 ${MAX_ATTACHMENTS} 个。`);
        }
        const userBytes = validatedFiles.reduce((sum, file) => sum + file.size, 0);
        const bundleBytes = bundles.reduce((sum, skill) => sum + skill.bundleSize, 0);
        if (userBytes + bundleBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
          throw httpError(413, `单轮参考素材与技能包合计不能超过 ${MAX_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024)} MiB。`);
        }
        upstream = buildSkillUpstreamPayload(resolvedSkills, text, {
          reservedNames: validatedFiles.map(file => file.originalName),
          applyIsolationPrefix
        });
        requireOpen();
        schedulerLease = scheduler?.acquire('muse-chat', user.id, turnId);
        initialAccount = await accounts.acquire({ accountId: retryWithPool ? null : preThread.accountId || null });
        for (const item of validatedFiles) {
          const mediaName = `${randomUUID()}${item.ext}`;
          const dstPath = join(mediaDir, mediaName);
          await copyFile(item.tempPath, dstPath);
          committedUploadPaths.push({ mediaName, dstPath });
          userAttachments.push({
            id: mediaName,
            url: `/api/muse-chat/media/${mediaName}`,
            type: item.kind,
            mime: item.mime,
            name: item.originalName,
            size: item.size,
            duration: item.duration,
            width: null,
            height: null,
            sha256: item.sha256,
            savedGenerationId: null
          });
        }

        const ts = now();
        const userMessage = {
          id: `msg-${randomUUID()}`,
          turnId,
          role: 'user',
          text,
          attachments: userAttachments,
          skills: resolvedSkills.map(skillBadge),
          stage: 'completed',
          usage: null,
          error: null,
          createdAt: ts,
          updatedAt: ts
        };
        const assistantMessage = {
          id: `msg-${randomUUID()}`,
          turnId,
          role: 'assistant',
          text: '',
          attachments: [],
          stage: 'connecting',
          usage: null,
          error: null,
          createdAt: ts,
          updatedAt: ts
        };

        const quotaStatus = await quota.status(user.id);
        const savedThread = await withThreadLock(threadId, async () => {
          const latest = await readThreadRaw(user.id, threadId);
          requireOpen();
          if (latest.status === 'running') throw httpError(409, '该对话正在运行中，请等待当前回复完成。', 'thread_busy');
          if (!latest.museThreadUrl && (!latest.title || latest.title === '未命名对话')) {
            latest.title = deriveTitle(text, validatedFiles, resolvedSkills);
          }
          if (!latest.accountId || retryWithPool) {
            latest.accountId = initialAccount.id;
            latest.accountLabel = sanitizeCreatorAccountLabel(initialAccount.label, initialAccount.id);
            latest.museThreadUrl = null;
            latest.museBubbleCount = 0;
            delete latest.museSyncCursor;
            delete latest.museCatchUpGaps;
          }
          latest.status = 'running';
          latest.activeTurnId = turnId;
          latest.unavailableReason = '';
          latest.version = (latest.version || 1) + 1;
          latest.updatedAt = ts;
          latest.messages.push(userMessage, assistantMessage);
          await writeThread(latest, assistantMessage);
          return latest;
        });

        rawLocalThread = savedThread;
        turnPayload = {
          thread: creatorThreadView(savedThread),
          turnId,
          userMessage,
          assistantMessage,
          quota: quotaStatus
        };
      } catch (err) {
        try {
          await clearTurnSkills(turnSkillDir);
          await Promise.all(committedUploadPaths.map(item => unlink(item.dstPath).catch(() => {})));
          if (err instanceof MuseAccountUnavailableError) {
            await withThreadLock(threadId, async () => {
              const latest = await readThreadRaw(user.id, threadId);
              latest.status = 'account_unavailable';
              latest.unavailableReason = err.message;
              latest.version = (latest.version || 1) + 1;
              latest.updatedAt = now();
              await writeThread(latest);
            }).catch(error => console.error('Muse 对话状态保存失败', threadId, error.code || error.name));
          }
        } finally {
          if (initialAccount) accounts.release(initialAccount.id);
          schedulerLease?.();
          finishTurn();
        }
        if (isMuseProxyError(err)) {
          throw httpError(503, '当前对话所在服务线路暂不可用，请稍后重试或新开对话。', 'proxy_unavailable');
        }
        throw err;
      }

      void this._executeTurn({
        user,
        threadId,
        turnId,
        assistantMessageId: turnPayload.assistantMessage.id,
        prompt: upstream.upstreamPrompt,
        skillEngineAttachments: upstream.skillEngineAttachments,
        turnSkillDir,
        userAttachments,
        quotaSnap,
        initialAccount,
        schedulerLease,
        localThread: rawLocalThread,
        controller
      }).catch(error => console.error('Muse 对话执行失败', turnId, error.code || error.name)).finally(finishTurn);
      return turnPayload;
    },
    async _executeTurn({
      user,
      threadId,
      turnId,
      assistantMessageId,
      prompt,
      skillEngineAttachments,
      turnSkillDir,
      userAttachments,
      quotaSnap,
      initialAccount,
      schedulerLease,
      localThread,
      controller
    }) {
      let currentAccount = initialAccount;
      const triedAccountIds = new Set([initialAccount.id]);
      const failedProxyIds = new Set();
      const isNewConversation = !localThread.museThreadUrl;
      const { priorMediaHashes, priorUploadHashes, expectedMediaCount, expectedTotalMediaCount } = collectThreadMediaStats(localThread);
      const engineAttachments = userAttachments.map(att => ({
        path: join(mediaDir, att.id),
        ext: extname(att.id),
        name: att.name,
        mime: att.mime,
        sha256: att.sha256
      }));
      engineAttachments.push(...skillEngineAttachments);

      let lastProgressFlush = 0;
      let progressChain = Promise.resolve();
      const queueProgress = (patch, account) => {
        const ts = now();
        const urgent = Boolean(patch.threadUrl || (patch.stage && patch.stage !== 'streaming'));
        if (!urgent && ts - lastProgressFlush < 800) return;
        lastProgressFlush = ts;
        progressChain = progressChain.then(() => withThreadLock(threadId, async () => {
          const t = await readThreadRaw(user.id, threadId).catch(() => null);
          if (!t || t.activeTurnId !== turnId) return;
          if (patch.threadUrl && !t.museThreadUrl) {
            t.museThreadUrl = patch.threadUrl;
            t.accountId = account.id;
            t.accountLabel = sanitizeCreatorAccountLabel(account.label, account.id);
          }
          const msg = t.messages.find(m => m.id === assistantMessageId);
          if (msg) {
            if (patch.stage) msg.stage = patch.stage;
            if (patch.text !== undefined) msg.text = patch.text;
            msg.updatedAt = now();
          }
          t.version = (t.version || 1) + 1;
          t.updatedAt = now();
          await writeThread(t);
        })).catch(() => {});
      };

      let result = null;
      let finalError = null;
      const maxAttempts = isNewConversation ? Math.max(3, Math.min(10, accounts.enabledCount())) : 1;

      try {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (controller.signal.aborted) {
            finalError = new MuseCancelledError();
            break;
          }
          if (attempt > 0) {
            await progressChain;
            lastProgressFlush = 0;
            accounts.release(currentAccount.id);
            currentAccount = null;
            try {
              currentAccount = await accounts.acquire({
                excludeIds: [...triedAccountIds],
                excludeProxyIds: [...failedProxyIds]
              });
              triedAccountIds.add(currentAccount.id);
              await withThreadLock(threadId, async () => {
                const t = await readThreadRaw(user.id, threadId);
                t.museThreadUrl = null;
                delete t.museSyncCursor;
                delete t.museCatchUpGaps;
                t.accountId = currentAccount.id;
                t.accountLabel = sanitizeCreatorAccountLabel(currentAccount.label, currentAccount.id);
                const msg = t.messages.find(m => m.id === assistantMessageId);
                if (msg) {
                  msg.text = '';
                  msg.stage = 'connecting';
                  msg.updatedAt = now();
                }
                t.version = (t.version || 1) + 1;
                await writeThread(t);
              });
            } catch (acquireErr) {
              if (!finalError || acquireErr?.code === 'muse_quota_exhausted') finalError = acquireErr;
              break;
            }
          }

          let acceptingProgress = true;
          const frozenRoute = currentAccount.route;
          const frozenRouteSig = routeSignature(frozenRoute);
          try {
            try {
              await accounts.renewSession(currentAccount.id, { wakeVm: true, force: attempt > 0, route: frozenRoute });
            } catch (renewErr) {
              if (renewErr instanceof MuseAuthError || isMuseProxyError(renewErr)) {
                throw renewErr;
              }
              // Non-auth, non-proxy network/5xx error during pre-renew still lets browser try once.
            }
            const refreshed = await accounts.getInternal(currentAccount.id);
            currentAccount = { ...refreshed, route: frozenRoute };
            if (controller.signal.aborted) throw new MuseCancelledError();
            const attemptAccount = currentAccount;

            result = await engine.runTurn({
              account: currentAccount,
              route: frozenRoute,
              threadUrl: localThread.museThreadUrl || null,
              expectedBubbleCount: localThread.museBubbleCount || 0,
              expectedCursor: localThread.museSyncCursor || null,
              excludeGaps: localThread.museCatchUpGaps || [],
              expectedMediaCount,
              expectedTotalMediaCount,
              knownMediaHashes: priorMediaHashes,
              knownUploadHashes: priorUploadHashes,
              prompt,
              attachments: engineAttachments,
              timeoutMs: config.turnTimeoutSec * 1000,
              autoApproveSafeTools: Boolean(config.autoApproveSafeTools),
              signal: controller.signal,
              onProgress: patch => {
                if (acceptingProgress) queueProgress(patch, attemptAccount);
              }
            });
            finalError = null;
            break;
          } catch (err) {
            acceptingProgress = false;
            // Filesystem errors can include the full private snapshot and browser paths.
            finalError = err?.syscall && (err.path || err.dest) ? new Error('Muse 对话文件处理失败，请稍后重试。') : err;
            if (err instanceof MuseCancelledError) break;
            try {
              if (err instanceof MuseAuthError) {
                await accounts.recordOutcome(currentAccount.id, { ok: false, note: err.message });
              } else if (err instanceof MuseQuotaExhaustedError) {
                await accounts.markQuotaExhausted(currentAccount.id, { note: err.message || '官网额度已用尽' });
              } else if (isMuseProxyError(err)) {
                const errProxyId = err.proxyId || frozenRoute?.proxyId || null;
                if (errProxyId) {
                  failedProxyIds.add(errProxyId);
                  accounts.markProxyCooldown?.(errProxyId);
                }
                recordProxyBackoff(currentAccount.id, frozenRouteSig, Math.floor(now() / 1000));
                await accounts.recordOutcome(currentAccount.id, {
                  note: err.message,
                  proxyCheck: {
                    ok: false,
                    category: err.code,
                    checkedAt: Math.floor(now() / 1000),
                    routeSig: frozenRouteSig,
                    sessionGen: currentAccount.session_gen || 0
                  }
                });
              } else {
                if (err instanceof MuseGatewayError) accounts.markGatewayCooldown?.(currentAccount.id);
                await accounts.recordOutcome(currentAccount.id, { note: String(finalError.message || finalError).slice(0, 200) });
              }
            } catch (statusError) {
              // Do not resend on an uncertain account state, but still finalize this turn.
              console.error('Muse 账号运行状态保存失败', statusError.code || statusError.name);
              break;
            }
            const retryable = isNewConversation && (
              err instanceof MuseQuotaExhaustedError ||
              (!err.promptSent && (err instanceof MuseAuthError || err instanceof MuseGatewayError || isMuseProxyError(err)))
            );
            if (!retryable) break;
          } finally {
            acceptingProgress = false;
          }
        }

        await progressChain;

        if (finalError instanceof MuseCancelledError || controller.signal.aborted) {
          if (result?.downloadDir) await rm(result.downloadDir, { recursive: true, force: true }).catch(() => {});
          await withThreadLock(threadId, async () => {
            const t = await readThreadRaw(user.id, threadId);
            t.status = 'idle';
            t.activeTurnId = null;
            const msg = t.messages.find(m => m.id === assistantMessageId);
            if (msg) {
              msg.stage = 'cancelled';
              msg.error = '已停止本轮回复。';
              msg.updatedAt = now();
            }
            t.version = (t.version || 1) + 1;
            t.updatedAt = now();
            await writeThread(t, msg);
          });
          return;
        }

        if (finalError || !result) {
          const err = finalError || new HttpError(502, 'Muse 对话失败。');
          const isProxyErr = isMuseProxyError(err) || err.code === 'proxy_unavailable';
          const unavailable = !isNewConversation && !isProxyErr &&
            (err instanceof MuseAuthError || err instanceof MuseQuotaExhaustedError);
          const unavailableReason = err instanceof MuseQuotaExhaustedError
            ? '该对话绑定的 Muse 账号官网额度已用尽，请新开对话以自动切换到其他有额度的账号。'
            : err.message;
          await withThreadLock(threadId, async () => {
            const t = await readThreadRaw(user.id, threadId);
            t.status = unavailable ? 'account_unavailable' : 'idle';
            if (unavailable) t.unavailableReason = unavailableReason;
            t.activeTurnId = null;
            const msg = t.messages.find(m => m.id === assistantMessageId);
            if (msg) {
              if (err.code === 'pending_approval' || err.code === 'generating' || err.code === 'thread_mismatch' || err.code === 'guard_check_failed') {
                msg.text = '';
              }
              msg.stage = 'failed';
              msg.error = isProxyErr ? PROXY_PUBLIC_MESSAGE : (err.message || 'Muse 对话失败。');
              msg.failureKind = failureKindForError(err);
              msg.updatedAt = now();
            }
            t.version = (t.version || 1) + 1;
            t.updatedAt = now();
            await writeThread(t, msg);
          });
          return;
        }

        const committedFiles = [];
        let deliveredAttachments = [];
        let hiddenImages = 0;
        let hiddenVideos = 0;
        let extraMissing = 0;
        let extraMissingVideo = 0;
        let syncMsg = null;
        let catchUpStaged = null;
        let deliveryCommitted = false;

        try {
          if (result.catchUp) {
            catchUpStaged = await stageDeliveredMedia(result.catchUp.media || [], quotaSnap, committedFiles, priorMediaHashes);
          }
          const combinedKnown = catchUpStaged?.hiddenMediaHashes?.length
            ? [...priorMediaHashes, ...catchUpStaged.hiddenMediaHashes]
            : priorMediaHashes;
          const staged = await stageDeliveredMedia(result.media || [], quotaSnap, committedFiles, combinedKnown);
          deliveredAttachments = staged.deliveredAttachments;
          const deliveredImages = staged.deliveredImages;
          const deliveredVideos = staged.deliveredVideos;
          hiddenImages = staged.hiddenImages;
          hiddenVideos = staged.hiddenVideos;
          const hiddenMediaHashes = staged.hiddenMediaHashes || [];
          extraMissing = staged.extraMissing;
          extraMissingVideo = staged.extraMissingVideo;

          await withThreadLock(threadId, async () => {
            const t = await readThreadRaw(user.id, threadId);
            if (result.threadUrl && isNewConversation) {
              t.museThreadUrl = result.threadUrl;
              t.accountId = currentAccount.id;
              t.accountLabel = sanitizeCreatorAccountLabel(currentAccount.label, currentAccount.id);
            }
            saveSyncProgress(t, result, extraMissing || catchUpStaged?.extraMissing, true);
            if (result.catchUpFailed) {
              console.warn('Muse 本轮前补拉未完成，保留原同步进度', turnId, result.catchUpStatus || 'error');
            }
            t.status = 'idle';
            t.activeTurnId = null;
            const ts = now();
            if (catchUpStaged && isSyncableCatchUp(result.catchUp, catchUpStaged)) {
              syncMsg = buildSyncedMessage(result.catchUp, catchUpStaged, ts);
              if (catchUpStaged.deliveredImages || catchUpStaged.deliveredVideos || catchUpStaged.hiddenImages || catchUpStaged.hiddenVideos) {
                syncMsg.pendingQuotaDate = quotaSnap.acceptedDate;
              }
              const idx = t.messages.findIndex(m => m.id === assistantMessageId);
              const insertAt = idx > 0 && t.messages[idx - 1]?.turnId === turnId && t.messages[idx - 1]?.role === 'user'
                ? idx - 1
                : (idx >= 0 ? idx : t.messages.length);
              t.messages.splice(insertAt, 0, syncMsg);
            }
            const msg = t.messages.find(m => m.id === assistantMessageId);
            if (msg) {
              msg.text = result.text || '';
              msg.attachments = deliveredAttachments;
              msg.stage = 'completed';
              msg.usage = {
                images: deliveredImages,
                videos: deliveredVideos,
                hiddenImages,
                hiddenVideos
              };
              if (hiddenMediaHashes.length) {
                msg.hiddenMediaHashes = hiddenMediaHashes;
              }
              if (deliveredImages || deliveredVideos || hiddenImages || hiddenVideos) {
                msg.pendingQuotaDate = quotaSnap.acceptedDate;
              }
              const totalMissing = (result.missing || 0) + extraMissing;
              msg.error = totalMissing ? `有 ${totalMissing} 个 Muse 附件未能读取，已保留其余回复。` : null;
              msg.updatedAt = ts;
            }
            t.version = (t.version || 1) + 1;
            t.updatedAt = ts;
            await writeThread(t, msg);
            if (syncMsg) await recordRun(t, syncMsg);
            deliveryCommitted = true;
            if (msg?.pendingQuotaDate || syncMsg?.pendingQuotaDate) {
              addPendingQuotaThread(user.id, threadId);
              await settleThreadQuota(t);
            }
          });
        } catch (commitErr) {
          if (deliveryCommitted) {
            console.error('Muse 对话额度结算待重试', turnId, commitErr.code || commitErr.name);
          } else {
            await Promise.all(committedFiles.map(f => unlink(f.dstPath).catch(() => {})));
            await withThreadLock(threadId, async () => {
              const t = await readThreadRaw(user.id, threadId);
              t.status = 'idle';
              t.activeTurnId = null;
              const msg = t.messages.find(m => m.id === assistantMessageId);
              if (msg) {
                msg.stage = 'failed';
                msg.error = commitErr.message || '保存 Muse 生成结果失败。';
                msg.failureKind = 'storage';
                msg.updatedAt = now();
              }
              t.version = (t.version || 1) + 1;
              t.updatedAt = now();
              await writeThread(t, msg);
            }).catch(() => {});
            return;
          }
        }
        if (syncMsg) {
          logMissingAttachments('Muse 同步补拉附件未完成', syncMsg.turnId, result.catchUp, catchUpStaged?.extraMissing || 0);
        }
        logMissingAttachments('Muse 附件读取未完成', turnId, result, extraMissing);
        if (!deliveredAttachments.length && (result.exitReason === 'grace_expired' || result.pendingKind)) {
          console.info('Muse 回复等待结束未附带新媒体', turnId, JSON.stringify({
            exitReason: result.exitReason || 'stable',
            pendingKind: result.pendingKind || null,
            rawAttCount: result.rawAttCount ?? 0,
            missing: (result.missing || 0) + extraMissing
          }));
        }
        const successCheck = {
          ok: true,
          category: 'ok',
          checkedAt: Math.floor(now() / 1000),
          routeSig: routeSignature(currentAccount.route),
          sessionGen: currentAccount.session_gen || 0
        };
        clearProxyBackoff(currentAccount.id);
        if (currentAccount.route?.proxyId) accounts.clearProxyCooldown?.(currentAccount.route.proxyId);
        if (result.quota) {
          await accounts.recordQuota(currentAccount.id, result.quota, {
            ok: true,
            note: result.quota.exhausted ? '官网额度已用尽' : '',
            rotatedCookies: result.rotatedCookies,
            rotatedExpiries: result.rotatedExpiries,
            rotatedEntries: result.rotatedEntries,
            revokedEntries: result.revokedEntries,
            rotatedOps: result.rotatedOps,
            rotatedCookiesSnapshotKind: result.rotatedCookiesSnapshotKind,
            expectedCookieRev: currentAccount.cookie_rev ?? 0,
            synced: true,
            proxyCheck: successCheck
          }).catch(error => console.error('Muse 账号运行状态保存失败', error.code || error.name));
        } else {
          await accounts.recordOutcome(currentAccount.id, {
            ok: true,
            note: '',
            rotatedCookies: result.rotatedCookies,
            rotatedExpiries: result.rotatedExpiries,
            rotatedEntries: result.rotatedEntries,
            revokedEntries: result.revokedEntries,
            rotatedOps: result.rotatedOps,
            rotatedCookiesSnapshotKind: result.rotatedCookiesSnapshotKind,
            expectedCookieRev: currentAccount.cookie_rev ?? 0,
            synced: true,
            clearQuotaExhausted: true,
            proxyCheck: successCheck
          }).catch(error => console.error('Muse 账号运行状态保存失败', error.code || error.name));
        }
        const hasVideoDelivered = deliveredAttachments.some(a => a.type === 'video') || hiddenVideos > 0;
        const hasVideoError = (result.missingVideo || 0) > 0 || extraMissingVideo > 0 || (result.missingByStage?.video_preview || 0) > 0;
        if (hasVideoDelivered) {
          await accounts.recordVideoOutcome(currentAccount.id, {
            state: 'delivered',
            note: hiddenVideos > 0 ? '上游已交付视频（因本地额度已隐藏）' : '本轮已交付有效视频',
            route: currentAccount.route,
            sessionGen: currentAccount.session_gen || 0
          }).catch(() => {});
        } else if (hasVideoError) {
          await accounts.recordVideoOutcome(currentAccount.id, {
            state: 'delivery_error',
            note: '检测到视频附件但读取或校验失败',
            route: currentAccount.route,
            sessionGen: currentAccount.session_gen || 0
          }).catch(() => {});
        } else if (isVideoRegionBlockedReply(result.text)) {
          await accounts.recordVideoOutcome(currentAccount.id, {
            state: 'region_blocked',
            note: 'Muse 回复提示视频生成受地区限制',
            route: currentAccount.route,
            sessionGen: currentAccount.session_gen || 0
          }).catch(() => {});
        }
      } finally {
        await clearTurnSkills(turnSkillDir);
        if (result?.downloadDir) {
          await rm(result.downloadDir, { recursive: true, force: true }).catch(() => {});
        }
        if (currentAccount) accounts.release(currentAccount.id);
        schedulerLease?.();
      }
    },
    async syncThread(user, threadId) {
      await ready;
      requireEnabledFor(user);
      await settlePendingQuota(user.id);
      const initial = await readThreadRaw(user.id, threadId);
      if (initial.status === 'running') {
        throw httpError(409, '该对话正在运行中，请等待当前回复完成。', 'thread_busy');
      }
      if (!initial.museThreadUrl || !initial.accountId) {
        return {
          synced: false,
          added: 0,
          mediaCount: 0,
          thread: creatorThreadView(initial),
          quota: await quota.status(user.id)
        };
      }
      if (typeof engine.syncThread !== 'function') {
        throw httpError(501, '当前驱动不支持同步会话。');
      }
      if (activeTurnByUser.has(user.id)) {
        throw httpError(409, '你当前有正在进行的 Muse 对话，请稍后再同步。', 'user_busy');
      }
      if (activeSyncThreads.has(threadId)) {
        throw httpError(409, '该对话正在同步最新消息，请稍候。', 'thread_busy');
      }
      activeSyncThreads.add(threadId);
      const syncId = `msync-${randomUUID()}`;
      const schedulerLease = (() => {
        try {
          return scheduler?.acquire('muse-chat-sync', user.id, syncId);
        } catch (err) {
          activeSyncThreads.delete(threadId);
          throw err;
        }
      })();
      let account = null;
      let syncRes = null;
      const committedFiles = [];
      let deliveryCommitted = false;
      try {
        try {
          account = await accounts.acquire({ accountId: initial.accountId });
        } catch (err) {
          if (err instanceof MuseAccountUnavailableError) {
            throw httpError(409, '该对话绑定的 Muse 账号当前忙碌或暂不可用，请稍后重试。', 'account_busy');
          }
          if (isMuseProxyError(err)) {
            throw httpError(503, PROXY_PUBLIC_MESSAGE, 'proxy_unavailable');
          }
          throw err;
        }
        const frozenRoute = account.route;
        const { priorMediaHashes, priorUploadHashes, expectedMediaCount, expectedTotalMediaCount } = collectThreadMediaStats(initial);
        const qStatus = await quota.status(user.id);
        const quotaSnap = {
          acceptedDate: qStatus.date,
          exempt: Boolean(qStatus.exempt),
          imageRemaining: qStatus.image?.remaining ?? null,
          videoRemaining: qStatus.video?.remaining ?? null,
          allowImageDelivery: Boolean(qStatus.exempt || (qStatus.image?.remaining ?? 0) > 0),
          allowVideoDelivery: Boolean(qStatus.exempt || (qStatus.video?.remaining ?? 0) > 0)
        };
        try {
          await accounts.renewSession(account.id, { wakeVm: true, route: frozenRoute });
        } catch (renewErr) {
          if (renewErr instanceof MuseAuthError || isMuseProxyError(renewErr)) throw renewErr;
        }
        const refreshed = await accounts.getInternal(account.id);
        account = { ...refreshed, route: frozenRoute };

        const persistSyncAccountState = async () => {
          const successCheck = {
            ok: true,
            category: 'ok',
            checkedAt: Math.floor(now() / 1000),
            routeSig: routeSignature(frozenRoute),
            sessionGen: account.session_gen || 0
          };
          const isCompleteCookieSnapshot =
            syncRes?.rotatedCookiesSnapshotKind === 'complete' &&
            Array.isArray(syncRes?.rotatedEntries);
          const hasCookieUpdate = Boolean(
            isCompleteCookieSnapshot ||
            (syncRes?.rotatedCookies && Object.keys(syncRes.rotatedCookies).length) ||
            (Array.isArray(syncRes?.rotatedEntries) && syncRes.rotatedEntries.length) ||
            (Array.isArray(syncRes?.revokedEntries) && syncRes.revokedEntries.length) ||
            (Array.isArray(syncRes?.rotatedOps) && syncRes.rotatedOps.length)
          );
          if (syncRes?.quota) {
            await accounts.recordQuota(account.id, syncRes.quota, {
              ok: true,
              note: syncRes.quota.exhausted ? '官网额度已用尽' : '',
              rotatedCookies: syncRes.rotatedCookies,
              rotatedExpiries: syncRes.rotatedExpiries,
              rotatedEntries: syncRes.rotatedEntries,
              revokedEntries: syncRes.revokedEntries,
              rotatedOps: syncRes.rotatedOps,
              rotatedCookiesSnapshotKind: syncRes.rotatedCookiesSnapshotKind,
              expectedCookieRev: account.cookie_rev ?? 0,
              synced: true,
              proxyCheck: successCheck
            }).catch(() => {});
          } else if (hasCookieUpdate) {
            await accounts.recordOutcome(account.id, {
              ok: true,
              rotatedCookies: syncRes.rotatedCookies,
              rotatedExpiries: syncRes.rotatedExpiries,
              rotatedEntries: syncRes.rotatedEntries,
              revokedEntries: syncRes.revokedEntries,
              rotatedOps: syncRes.rotatedOps,
              rotatedCookiesSnapshotKind: syncRes.rotatedCookiesSnapshotKind,
              expectedCookieRev: account.cookie_rev ?? 0,
              synced: true,
              proxyCheck: successCheck
            }).catch(() => {});
          }
        };

        syncRes = await engine.syncThread({
          account,
          route: frozenRoute,
          threadUrl: initial.museThreadUrl,
          expectedBubbleCount: initial.museBubbleCount || 0,
          expectedCursor: initial.museSyncCursor || null,
          excludeGaps: initial.museCatchUpGaps || [],
          expectedMediaCount,
          expectedTotalMediaCount,
          knownMediaHashes: priorMediaHashes,
          knownUploadHashes: priorUploadHashes
        });

        if (syncRes?.catchUpStatus === 'pending_approval' || syncRes?.catchUpStatus === 'generating') {
          await persistSyncAccountState();
          return {
            synced: false,
            added: 0,
            mediaCount: 0,
            pendingApproval: syncRes.catchUpStatus === 'pending_approval',
            generating: syncRes.catchUpStatus === 'generating',
            thread: creatorThreadView(await readThreadRaw(user.id, threadId)),
            quota: await quota.status(user.id)
          };
        }

        let staged = null;
        if (syncRes?.catchUp) {
          staged = await stageDeliveredMedia(syncRes.catchUp.media || [], quotaSnap, committedFiles, priorMediaHashes);
        }

        let added = 0;
        let mediaCount = 0;
        let syncMsg = null;
        const savedThread = await withThreadLock(threadId, async () => {
          const t = await readThreadRaw(user.id, threadId);
          if (t.status === 'running') {
            throw httpError(409, '该对话正在运行中，请等待当前回复完成。', 'thread_busy');
          }
          const hadGaps = Array.isArray(t.museCatchUpGaps) && t.museCatchUpGaps.length > 0;
          if (staged && isSyncableCatchUp(syncRes.catchUp, staged)) {
            const ts = now();
            syncMsg = buildSyncedMessage(syncRes.catchUp, staged, ts);
            syncMsg.turnId = syncId;
            if (staged.deliveredImages || staged.deliveredVideos || staged.hiddenImages || staged.hiddenVideos) {
              syncMsg.pendingQuotaDate = quotaSnap.acceptedDate;
            }
            t.messages.push(syncMsg);
            saveSyncProgress(t, syncRes, staged.extraMissing);
            t.version = (t.version || 1) + 1;
            t.updatedAt = ts;
            await writeThread(t, syncMsg);
            deliveryCommitted = true;
            added = 1;
            mediaCount = staged.deliveredAttachments.length;
            if (syncMsg.pendingQuotaDate) {
              addPendingQuotaThread(user.id, threadId);
              await settleThreadQuota(t);
            }
          } else if (hadGaps && (syncRes?.catchUpStatus ?? 'ok') === 'ok') {
            const nextCursorHasItems = Boolean(
              syncRes.museSyncCursor &&
              (syncRes.museSyncCursor.bubbleCount > 0 || syncRes.museSyncCursor.tailItems?.length)
            );
            const hadNonEmptyHistory = Boolean(
              (t.museBubbleCount || 0) > 0 ||
              t.museSyncCursor?.bubbleCount > 0 ||
              t.museSyncCursor?.tailItems?.length
            );
            if (!hadNonEmptyHistory || nextCursorHasItems) {
              saveSyncProgress(t, syncRes, staged?.extraMissing);
              t.version = (t.version || 1) + 1;
              t.updatedAt = now();
              await writeThread(t);
            }
          }
          return t;
        });

        if (syncMsg) {
          logMissingAttachments('Muse 手动同步附件未完成', syncMsg.turnId, syncRes.catchUp, staged?.extraMissing || 0);
        }
        await persistSyncAccountState();
        return {
          synced: true,
          added,
          mediaCount,
          thread: creatorThreadView(savedThread),
          quota: await quota.status(user.id)
        };
      } catch (err) {
        if (!deliveryCommitted) {
          await Promise.all(committedFiles.map(f => unlink(f.dstPath).catch(() => {})));
        }
        if (err instanceof MuseAuthError && account) {
          await accounts.recordOutcome(account.id, { ok: false, note: err.message }).catch(() => {});
        }
        if (isMuseProxyError(err)) {
          throw httpError(503, PROXY_PUBLIC_MESSAGE, 'proxy_unavailable');
        }
        throw err;
      } finally {
        if (syncRes?.downloadDir) {
          await rm(syncRes.downloadDir, { recursive: true, force: true }).catch(() => {});
        }
        if (account) accounts.release(account.id);
        activeSyncThreads.delete(threadId);
        schedulerLease?.();
      }
    },
    async cancelTurn(user, threadId) {
      await ready;
      const thread = await readThreadRaw(user.id, threadId);
      if (thread.status !== 'running') {
        throw httpError(409, '当前没有运行中的回复。');
      }
      const active = activeTurnByUser.get(user.id);
      if (active && active.turnId === thread.activeTurnId) active.controller.abort();
      return { thread: creatorThreadView(thread) };
    },
    async saveAttachmentToGeneration(user, threadId, { messageId, attachmentId, title, category }) {
      await ready;
      if (typeof messageId !== 'string' || typeof attachmentId !== 'string') {
        throw httpError(400, '缺少消息或附件编号。');
      }
      return withThreadLock(threadId, async () => {
        const thread = await readThreadRaw(user.id, threadId);
        const msg = thread.messages.find(m => m.id === messageId && m.role === 'assistant');
        if (!msg) throw httpError(404, '对话消息不存在。');
        const att = (msg.attachments || []).find(a => a.id === attachmentId);
        if (!att) throw httpError(404, '对话附件不存在。');
        if (att.type !== 'image' && att.type !== 'video') throw httpError(415, '仅支持将图片或视频存入生成记录。');

        if (att.savedGenerationId) {
          const existing = await generations.get(att.savedGenerationId);
          if (existing && existing.authorId === user.id) {
            return { generation: existing, attachment: att };
          }
        }

        const filePath = join(mediaDir, att.id);
        const fileStat = await stat(filePath).catch(err => {
          if (err.code === 'ENOENT') throw httpError(404, '对话媒体文件已不存在。');
          throw err;
        });
        const maxSize = att.type === 'image' ? limits.image : limits.video;
        if (fileStat.size > maxSize) {
          throw httpError(413, att.type === 'image'
            ? '图片超过创作台 20 MiB 上限，无法存入生成记录。'
            : '视频超过创作台 100 MiB 上限，无法存入生成记录。');
        }
        const bytes = await readFile(filePath).catch(err => {
          if (err.code === 'ENOENT') throw httpError(404, '对话媒体文件已不存在。');
          throw err;
        });
        const format = identify(bytes);
        if (!format) {
          throw httpError(415, '仅支持将 JPG/PNG/WebP/GIF 图片或 MP4/WebM 视频存入生成记录。');
        }

        const userMsg = thread.messages.find(m => m.turnId === msg.turnId && m.role === 'user');
        const rawPrompt = String(userMsg?.text || '').trim();
        const cleanTitle = String(title || rawPrompt || thread.title || (format.type === 'video' ? 'Muse 对话视频' : 'Muse 对话图片'))
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 70) || 'Muse 对话生成';
        const cleanCategory = typeof category === 'string' && category.trim()
          ? category.trim().slice(0, 30)
          : '创意艺术';

        let record;
        if (format.type === 'image') {
          if (bytes.length > limits.image) {
            throw httpError(413, '图片超过创作台 20 MiB 上限，无法存入生成记录。');
          }
          const prompt = (rawPrompt || 'Muse 对话生成图片').slice(0, 8000);
          const ratio = normalizeRatio(att.width, att.height, '1:1');
          const fileObj = new File([bytes], att.name || `muse.${format.ext}`, { type: format.mime });
          record = await generations.record({
            title: cleanTitle,
            prompt,
            model: 'Muse Image',
            modelName: 'Muse 对话',
            category: cleanCategory,
            ratio,
            provider: 'Muse',
            providerResultId: msg.turnId
          }, [fileObj], user);
        } else {
          if (bytes.length > limits.video) {
            throw httpError(413, '视频超过创作台 100 MiB 上限，无法存入生成记录。');
          }
          const prompt = (rawPrompt || 'Muse 对话生成视频').slice(0, 2000);
          const ratio = normalizeRatio(att.width, att.height, '16:9');
          const hash = createHash('sha256').update(bytes).digest('hex');
          const generationId = `generation-${randomUUID()}`;
          record = await generations.recordVideo({
            generationId,
            authorId: user.id,
            author: user.nickname,
            title: cleanTitle,
            prompt,
            model: 'Muse Video',
            modelId: 'muse-video',
            modelAlias: 'Muse 对话',
            category: cleanCategory,
            sourceId: 'muse-chat',
            sourceName: 'Muse 对话',
            sourceType: 'muse',
            ratio,
            duration: Math.max(1, Math.min(3600, Math.round(att.duration || 5))),
            upstreamId: msg.turnId
          }, { path: filePath, size: bytes.length, hash });
        }

        att.savedGenerationId = record.id;
        thread.version = (thread.version || 1) + 1;
        thread.updatedAt = now();
        await writeThread(thread);
        return { generation: record, attachment: att };
      });
    },
    async media(name, user) {
      await ready;
      if (!MUSE_MEDIA_NAME_RE.test(String(name || ''))) throw httpError(404, '媒体不存在。');
      const entry = mediaOwners.get(name);
      if (!entry || !user || entry.authorId !== user.id) {
        throw httpError(404, '媒体不存在。');
      }
      const info = await stat(entry.path).catch(() => null);
      if (!info || !info.isFile()) throw httpError(404, '媒体不存在。');
      return {
        path: entry.path,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mime: entry.mime,
        name: entry.name,
        type: entry.type
      };
    },
    operations,
    listGeneratedMedia(type, page, pageSize) {
      const result = operations.listMedia(type, page, pageSize);
      return { ...result, items: result.items.map(item => ({ ...item, inUse: mediaOwners.has(item.id) })) };
    },
    async deleteGeneratedMedia(id) {
      await ready;
      const { threadId } = operations.mediaEntry(id);
      await withThreadLock(threadId, async () => {
        if (mediaOwners.has(id)) throw httpError(409, '媒体仍在对话中使用，请先删除对应对话。');
        await operations.removeMedia(id);
      });
    },
    async getProxyState() {
      await ready;
      await proxyStore.refresh();
      return {
        proxies: proxyStore.listPublicProxies(),
        settings: proxyStore.getSettings(),
        probeConfigured: Boolean(proxyStore.getProbeUrl())
      };
    },
    async saveProxySettings(input) {
      await ready;
      return proxyStore.saveSettings(input);
    },
    async probeProxy(input = {}) {
      await ready;
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw httpError(400, '出口探测参数格式不正确。');
      }
      for (const key of Object.keys(input)) {
        if (!PROBE_ALLOWED_KEYS.has(key)) {
          throw httpError(400, `不允许提交探测参数：${key}。`);
        }
      }
      await proxyStore.refresh();
      const probeUrl = proxyStore.getProbeUrl();
      if (!probeUrl) {
        throw httpError(400, '服务端尚未配置受控 HTTPS 出口探测地址（probeUrl）。', 'probe_not_configured');
      }
      let mode = input.mode;
      const rawProxyId = typeof input.proxyId === 'string' && input.proxyId.trim() ? input.proxyId.trim().toLowerCase() : null;
      if (mode === undefined) {
        mode = rawProxyId ? 'proxy' : 'direct';
      }
      if (!['inherit', 'direct', 'proxy'].includes(mode)) {
        throw httpError(400, '探测模式必须是 inherit、direct 或 proxy。');
      }
      const route = proxyStore.resolveRouteSync({ proxy_mode: mode, proxy_id: mode === 'proxy' ? rawProxyId : null });
      if (!route.valid) {
        throw httpError(400, route.errorMessage, route.errorCode);
      }
      if (activeProbes >= MAX_CONCURRENT_PROBES) {
        throw httpError(429, '已有出口探测正在进行，请稍后再试。', 'probe_busy');
      }
      activeProbes++;
      try {
        const runNodeProbe = async () => {
          const startedAt = Date.now();
          const reqFetch = route.mode === 'direct'
            ? (sessionFetch || fetch)
            : (proxyOptions?.proxyFetchFactory
              ? proxyOptions.proxyFetchFactory(route)
              : createHttpConnectFetch(route, { maxBodyBytes: 16 * 1024, ca: proxyOptions?.proxyTlsCa || null }));
          try {
            const res = await reqFetch(probeUrl, {
              method: 'GET',
              headers: { Accept: 'application/json,text/plain;q=0.9,*/*;q=0.1' },
              redirect: 'manual',
              signal: AbortSignal.timeout(10_000)
            });
            if (res.status < 200 || res.status >= 300) {
              await res.body?.cancel?.().catch(() => {});
              return { ok: false, errorCode: 'proxy_egress_error', error: `探测端点返回 HTTP ${res.status}`, durationMs: Date.now() - startedAt };
            }
            const text = (await res.text()).slice(0, 16 * 1024);
            const parsed = parseEgressProbeBody(text);
            return { ...parsed, durationMs: Date.now() - startedAt };
          } catch (err) {
            return {
              ok: false,
              errorCode: isMuseProxyError(err) ? err.code : 'proxy_connect_failed',
              error: isMuseProxyError(err) ? err.message : `Node 探测失败 (${err?.name || 'Error'})`,
              durationMs: Date.now() - startedAt
            };
          }
        };

        const runBrowserProbe = async () => {
          const startedAt = Date.now();
          if (typeof engine.probeEgress !== 'function') {
            return { ok: false, errorCode: 'proxy_egress_error', error: '当前驱动不支持浏览器出口探测。', durationMs: 0 };
          }
          try {
            const res = await engine.probeEgress({ route, probeUrl, timeoutMs: 10_000 });
            if (res?.status && (res.status < 200 || res.status >= 300)) {
              return { ok: false, errorCode: 'proxy_egress_error', error: `探测端点返回 HTTP ${res.status}`, durationMs: Date.now() - startedAt };
            }
            const parsed = parseEgressProbeBody(res?.body || '');
            return { ...parsed, durationMs: Date.now() - startedAt };
          } catch (err) {
            return {
              ok: false,
              errorCode: isMuseProxyError(err) ? err.code : 'proxy_connect_failed',
              error: isMuseProxyError(err) ? err.message : `浏览器探测失败 (${err?.name || 'Error'})`,
              durationMs: Date.now() - startedAt
            };
          }
        };

        const [nodeRaw, browserRaw] = await Promise.all([runNodeProbe(), runBrowserProbe()]);
        const consistent = Boolean(nodeRaw.ok && browserRaw.ok && nodeRaw.ipHash && nodeRaw.ipHash === browserRaw.ipHash);
        const stripHash = ({ ipHash, maskedIp, ...rest }) => rest;
        return {
          ok: Boolean(nodeRaw.ok && browserRaw.ok && consistent),
          consistent,
          route: publicRouteView(route),
          node: stripHash(nodeRaw),
          browser: stripHash(browserRaw),
          checkedAt: Math.floor(now() / 1000)
        };
      } finally {
        activeProbes--;
      }
    },
    async testAccount(aid) {
      await ready;
      return accounts.withAccountLease(aid, async acc => {
        const frozenRoute = acc.route;
        const routeSig = routeSignature(frozenRoute);
        const curGen = Number(acc.session_gen || 0);
        const nowSec = Math.floor(now() / 1000);
        if (!frozenRoute?.valid) {
          const code = frozenRoute?.errorCode || 'proxy_missing';
          const msg = frozenRoute?.errorMessage || PROXY_PUBLIC_MESSAGE;
          await accounts.recordOutcome(aid, {
            note: msg,
            proxyCheck: { ok: false, category: code, checkedAt: nowSec, routeSig, sessionGen: curGen }
          });
          return { ok: false, errorCode: code, note: msg, quota: null, account: await accounts.getPublic(aid) };
        }
        try {
          const res = await engine.testAccount({ account: acc, route: frozenRoute });
          clearProxyBackoff(aid);
          if (frozenRoute.proxyId) accounts.clearProxyCooldown?.(frozenRoute.proxyId);
          const proxyCheck = { ok: true, category: 'ok', checkedAt: Math.floor(now() / 1000), routeSig, sessionGen: curGen };
          if (res.quota) {
            await accounts.recordQuota(aid, res.quota, {
              ok: true,
              note: res.note || '浏览器测试通过',
              detectedName: res.detectedName,
              rotatedCookies: res.rotatedCookies,
              rotatedExpiries: res.rotatedExpiries,
              rotatedEntries: res.rotatedEntries,
              revokedEntries: res.revokedEntries,
              rotatedOps: res.rotatedOps,
              rotatedCookiesSnapshotKind: res.rotatedCookiesSnapshotKind,
              expectedCookieRev: acc.cookie_rev ?? 0,
              synced: true,
              proxyCheck
            });
          } else {
            await accounts.recordOutcome(aid, {
              ok: true,
              note: res.note || '浏览器测试通过',
              detectedName: res.detectedName,
              rotatedCookies: res.rotatedCookies,
              rotatedExpiries: res.rotatedExpiries,
              rotatedEntries: res.rotatedEntries,
              revokedEntries: res.revokedEntries,
              rotatedOps: res.rotatedOps,
              rotatedCookiesSnapshotKind: res.rotatedCookiesSnapshotKind,
              expectedCookieRev: acc.cookie_rev ?? 0,
              synced: true,
              proxyCheck
            });
          }
          return {
            ok: true,
            note: res.note || '浏览器测试通过',
            detectedName: res.detectedName || null,
            quota: res.quota || null,
            quotaError: res.quotaError || null,
            account: await accounts.getPublic(aid)
          };
        } catch (err) {
          if (err instanceof MuseAuthError) {
            await accounts.recordOutcome(aid, { ok: false, note: err.message });
          } else if (isMuseProxyError(err)) {
            if (err.proxyId || frozenRoute.proxyId) accounts.markProxyCooldown?.(err.proxyId || frozenRoute.proxyId);
            recordProxyBackoff(aid, routeSig, Math.floor(now() / 1000));
            await accounts.recordOutcome(aid, {
              note: err.message,
              proxyCheck: { ok: false, category: err.code, checkedAt: Math.floor(now() / 1000), routeSig, sessionGen: curGen }
            });
          } else {
            await accounts.recordOutcome(aid, { note: String(err.message || err).slice(0, 200) });
          }
          return { ok: false, ...(isMuseProxyError(err) ? { errorCode: err.code } : {}), note: err.message, quota: null, account: await accounts.getPublic(aid) };
        }
      });
    },
    async checkAccountQuota(aid) {
      await ready;
      const canHttp = typeof accounts.fetchQuotaHttp === 'function';
      const canBrowser = typeof engine.checkQuota === 'function';
      if (!canHttp && !canBrowser) {
        throw httpError(501, '当前驱动不支持官网额度检测。');
      }
      lastQuotaAttemptAt.set(aid, Math.floor(now() / 1000));
      return accounts.withAccountLease(aid, async acc => {
        const frozenRoute = acc.route;
        const routeSig = routeSignature(frozenRoute);
        const curGen = Number(acc.session_gen || 0);
        try {
          if (!frozenRoute?.valid) {
            throw new MuseProxyError(frozenRoute?.errorCode || 'proxy_missing', frozenRoute?.errorMessage, { proxyId: frozenRoute?.proxyId });
          }
          let accountForBrowser = acc;
          let res = null;
          let fromBrowser = false;
          if (canHttp) {
            const httpRes = await accounts.fetchQuotaHttp(aid, { route: frozenRoute });
            const hasHttpRotation = Boolean(
              httpRes?.rotatedOps?.length ||
              httpRes?.rotatedEntries?.length ||
              httpRes?.revokedEntries?.length ||
              (httpRes?.rotatedCookies && Object.keys(httpRes.rotatedCookies).length)
            );
            if (hasHttpRotation) {
              await accounts.recordOutcome(aid, {
                ...(httpRes.rotatedOps?.length
                  ? { rotatedOps: httpRes.rotatedOps }
                  : (httpRes.rotatedEntries || httpRes.revokedEntries
                    ? { rotatedEntries: httpRes.rotatedEntries, revokedEntries: httpRes.revokedEntries }
                    : { rotatedCookies: httpRes.rotatedCookies, rotatedExpiries: httpRes.rotatedExpiries })),
                expectedCookieRev: accountForBrowser.cookie_rev ?? 0
              });
              const refreshed = await accounts.getInternal(aid);
              accountForBrowser = { ...refreshed, route: frozenRoute };
            }
            if (httpRes?.ok && httpRes.quota) {
              res = httpRes;
            }
          }
          if (!res) {
            if (!canBrowser) throw httpError(502, 'HTTP 额度探测未返回有效结构，且未配置浏览器驱动。');
            fromBrowser = true;
            res = await engine.checkQuota({ account: accountForBrowser, route: frozenRoute });
          }
          const q = res?.quota || null;
          const pctText = q && typeof q.weeklyUsedPct === 'number'
            ? (q.unlimited ? '无限额度' : `周额度已用 ${q.weeklyUsedPct}%${q.exhausted ? '（已耗尽）' : ''}`)
            : '额度检测完成';
          clearProxyBackoff(aid);
          if (frozenRoute.proxyId) accounts.clearProxyCooldown?.(frozenRoute.proxyId);
          await accounts.recordQuota(aid, q, {
            ok: true,
            note: q?.exhausted ? '官网额度已用尽' : '',
            proxyCheck: { ok: true, category: 'ok', checkedAt: Math.floor(now() / 1000), routeSig, sessionGen: curGen },
            ...(fromBrowser ? {
              rotatedCookies: res?.rotatedCookies,
              rotatedExpiries: res?.rotatedExpiries,
              rotatedEntries: res?.rotatedEntries,
              revokedEntries: res?.revokedEntries,
              rotatedOps: res?.rotatedOps,
              rotatedCookiesSnapshotKind: res?.rotatedCookiesSnapshotKind,
              expectedCookieRev: accountForBrowser.cookie_rev ?? 0
            } : {}),
            synced: true
          });
          lastQuotaAttemptAt.delete(aid);
          return { ok: true, note: pctText, quota: q, account: await accounts.getPublic(aid) };
        } catch (err) {
          lastQuotaAttemptAt.set(aid, Math.floor(now() / 1000));
          if (err instanceof MuseAuthError) {
            await accounts.recordOutcome(aid, { ok: false, note: err.message });
          } else if (isMuseProxyError(err)) {
            if (err.proxyId || frozenRoute?.proxyId) accounts.markProxyCooldown?.(err.proxyId || frozenRoute.proxyId);
            recordProxyBackoff(aid, routeSig, Math.floor(now() / 1000));
            await accounts.recordOutcome(aid, {
              note: err.message,
              proxyCheck: { ok: false, category: err.code, checkedAt: Math.floor(now() / 1000), routeSig, sessionGen: curGen }
            });
          } else {
            await accounts.recordOutcome(aid, { note: String(err.message || err).slice(0, 200) });
          }
          return { ok: false, ...(isMuseProxyError(err) ? { errorCode: err.code } : {}), note: err.message, quota: null, account: await accounts.getPublic(aid) };
        }
      });
    },
    async checkAllAccountsQuota() {
      await ready;
      const list = await accounts.list();
      const targets = list.accounts.filter(acc => acc.enabled !== false).map(acc => acc.id);
      const results = [];
      for (const id of targets) {
        const acc = list.accounts.find(a => a.id === id);
        if (accounts.isBusy(id)) {
          results.push({ id, label: acc?.label || id, ok: null, skipped: 'busy', note: '账号正在执行任务，已跳过' });
          continue;
        }
        if (acc?.effectiveRoute && !acc.effectiveRoute.valid) {
          results.push({ id, label: acc.label || id, ok: null, skipped: 'proxy_unavailable', note: acc.effectiveRoute.errorMessage });
          continue;
        }
        try {
          const res = await this.checkAccountQuota(id);
          results.push({ id, label: res.account?.label || id, ok: res.ok, quota: res.quota, note: res.note });
        } catch (err) {
          results.push({ id, label: acc?.label || id, ok: false, note: err.message });
        }
      }
      const updated = await accounts.list();
      return { results, accounts: updated.accounts, stats: updated.stats, maintenance: this.maintenanceStatus() };
    },
    async runAutoKeepaliveTick() {
      if (closed || keepaliveRunning) return { ok: 0, failed: 0, skipped: 0 };
      keepaliveRunning = true;
      let ok = 0;
      let failed = 0;
      let skipped = 0;
      try {
        await ready;
        const nowSec = Math.floor(now() / 1000);
        const minAgeSec = Math.floor((keepaliveIntervalMs / 1000) * 0.8);
        const list = await accounts.list();
        for (const acc of list.accounts) {
          if (closed) break;
          if (acc.enabled === false || !acc.essentialOk || accounts.isBusy(acc.id)) {
            skipped++;
            continue;
          }
          if (acc.effectiveRoute && !acc.effectiveRoute.valid) {
            skipped++;
            continue;
          }
          const sig = routeSignature(acc.effectiveRoute);
          if (isProxyBackedOff(acc.id, sig, nowSec)) {
            skipped++;
            continue;
          }
          if (acc.ok === false) {
            const lastChecked = Number(acc.checkedAt || 0);
            if (!lastChecked || (nowSec - lastChecked) < deadRetryIntervalSec) {
              skipped++;
              continue;
            }
          }
          const lastSync = Math.max(
            Number(acc.syncedAt || 0),
            Number(acc.lastKeepalive || 0)
          );
          if (acc.ok !== false && lastSync > 0 && (nowSec - lastSync) < minAgeSec) {
            skipped++;
            continue;
          }
          try {
            const res = await accounts.keepaliveOne(acc.id);
            if (res?.ok === false) {
              failed++;
            } else {
              clearProxyBackoff(acc.id);
              ok++;
            }
          } catch (err) {
            if (isMuseProxyError(err)) {
              recordProxyBackoff(acc.id, sig, nowSec);
            }
            failed++;
          }
        }
        lastAutoKeepaliveAt = Math.floor(now() / 1000);
        lastAutoKeepaliveSummary = { ok, failed, skipped };
        return { ok, failed, skipped };
      } finally {
        keepaliveRunning = false;
      }
    },
    async runAutoQuotaTick({ maxAccounts = 2 } = {}) {
      if (closed || quotaRefreshRunning || activeTurnByUser.size > 0 || (typeof accounts.fetchQuotaHttp !== 'function' && typeof engine.checkQuota !== 'function')) {
        return { ok: 0, failed: 0, skipped: 0 };
      }
      quotaRefreshRunning = true;
      let ok = 0;
      let failed = 0;
      let skipped = 0;
      try {
        await ready;
        const nowSec = Math.floor(now() / 1000);
        const list = await accounts.list();
        const due = [];
        for (const acc of list.accounts) {
          if (acc.enabled === false || !acc.essentialOk || acc.ok === false || accounts.isBusy(acc.id)) {
            continue;
          }
          if (acc.effectiveRoute && !acc.effectiveRoute.valid) {
            skipped++;
            continue;
          }
          const sig = routeSignature(acc.effectiveRoute);
          if (isProxyBackedOff(acc.id, sig, nowSec)) {
            skipped++;
            continue;
          }
          const lastTry = Number(lastQuotaAttemptAt.get(acc.id) || 0);
          if (lastTry > 0 && (nowSec - lastTry) < quotaMinRetrySec) {
            continue;
          }
          const checkedAt = Number(acc.quota?.checkedAt || 0);
          const exhaustedAt = Number(acc.quotaExhaustedAt || 0);
          let priority = 0;
          if (!acc.quota && !acc.quotaExhaustedAt) {
            priority = 1;
          } else if (acc.quotaExhausted && (nowSec - Math.max(checkedAt, exhaustedAt)) >= quotaExhaustedRecheckSec) {
            priority = 2;
          } else if (checkedAt && acc.lastUsed && acc.lastUsed > checkedAt && (nowSec - checkedAt) >= quotaUsedRecheckSec) {
            priority = 3;
          } else if (checkedAt && (nowSec - checkedAt) >= quotaStaleRecheckSec) {
            priority = 4;
          }
          if (priority > 0) {
            due.push({ acc, priority, lastChecked: checkedAt });
          }
        }
        due.sort((a, b) => (a.priority - b.priority) || (a.lastChecked - b.lastChecked));
        for (const item of due.slice(0, Math.max(1, maxAccounts))) {
          if (closed || activeTurnByUser.size > 0) {
            skipped++;
            break;
          }
          if (accounts.isBusy(item.acc.id)) {
            skipped++;
            continue;
          }
          lastQuotaAttemptAt.set(item.acc.id, Math.floor(now() / 1000));
          try {
            const res = await this.checkAccountQuota(item.acc.id);
            if (res?.ok) ok++;
            else failed++;
          } catch {
            failed++;
          }
        }
        if (ok + failed > 0) {
          lastAutoQuotaCheckAt = Math.floor(now() / 1000);
          lastAutoQuotaSummary = { ok, failed, skipped };
        }
        return { ok, failed, skipped };
      } finally {
        quotaRefreshRunning = false;
      }
    },
    start() {
      if (started || closed) return;
      started = true;
      initialTimer = setTimeout(() => {
        initialTimer = null;
        void this.runAutoKeepaliveTick();
        void this.runAutoQuotaTick();
      }, initialDelayMs);
      initialTimer.unref?.();
      keepaliveTimer = setInterval(() => {
        void this.runAutoKeepaliveTick();
      }, keepaliveIntervalMs);
      keepaliveTimer.unref?.();
      quotaTimer = setInterval(() => {
        void this.runAutoQuotaTick();
      }, quotaPollIntervalMs);
      quotaTimer.unref?.();
    },
    maintenanceStatus() {
      return {
        autoKeepaliveEnabled: true,
        keepaliveIntervalSec: Math.round(keepaliveIntervalMs / 1000),
        keepaliveRunning,
        lastAutoKeepaliveAt,
        lastAutoKeepaliveSummary,
        autoQuotaEnabled: Boolean(typeof accounts.fetchQuotaHttp === 'function' || typeof engine.checkQuota === 'function'),
        quotaPollIntervalSec: Math.round(quotaPollIntervalMs / 1000),
        quotaUsedRecheckSec,
        quotaExhaustedRecheckSec,
        quotaStaleRecheckSec,
        quotaRefreshRunning,
        lastAutoQuotaCheckAt,
        lastAutoQuotaSummary
      };
    },
    async close() {
      closed = true;
      clearTimeout(initialTimer);
      clearInterval(keepaliveTimer);
      clearInterval(quotaTimer);
      initialTimer = null;
      keepaliveTimer = null;
      quotaTimer = null;
      const turns = [...activeTurnByUser.values()];
      for (const { controller } of turns) {
        controller.abort();
      }
      await engine.close?.().catch(() => {});
      await Promise.all(turns.map(turn => turn.done));
      await Promise.all(deletionJobs.values());
    }
  };
}
