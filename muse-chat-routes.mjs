import { readFile } from 'node:fs/promises';
import { GLOBAL_SKILL_ID_RE, SKILL_ID_RE, SKILL_LIMITS } from './muse-skills.mjs';
import { readMultipart } from './multipart.mjs';
import { HttpError } from './storage.mjs';

const THREAD_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})$/;
const THREAD_MSG_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})\/messages$/;
const THREAD_CANCEL_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})\/cancel$/;
const THREAD_SYNC_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})\/sync$/;
const THREAD_SAVE_GEN_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})\/save-generation$/;
const MEDIA_RE = /^\/api\/muse-chat\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5})$/;
const ADMIN_MEDIA_RE = /^\/api\/admin\/muse-chat\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5})$/;
const ADMIN_QUOTA_USER_RE = /^\/api\/admin\/muse-chat\/quota\/(user-[0-9a-f-]{36})$/;
const ADMIN_ACCOUNT_RE = /^\/api\/admin\/muse-chat\/accounts\/(macc_[0-9a-f]{12})$/;
const ADMIN_ACCOUNT_TEST_RE = /^\/api\/admin\/muse-chat\/accounts\/(macc_[0-9a-f]{12})\/test$/;
const ADMIN_ACCOUNT_KA_RE = /^\/api\/admin\/muse-chat\/accounts\/(macc_[0-9a-f]{12})\/keepalive$/;
const ADMIN_ACCOUNT_QUOTA_RE = /^\/api\/admin\/muse-chat\/accounts\/(macc_[0-9a-f]{12})\/quota$/;

const SKILL_DETAIL_RE = /^\/api\/muse-chat\/skills\/(msk[gp]-[0-9a-f-]{36})$/;
const SKILL_FILE_RE = /^\/api\/muse-chat\/skills\/(msk[gp]-[0-9a-f-]{36})\/file$/;
const SKILL_DOWNLOAD_RE = /^\/api\/muse-chat\/skills\/(msk[gp]-[0-9a-f-]{36})\/download$/;
const ADMIN_SKILL_DETAIL_RE = /^\/api\/admin\/muse-chat\/skills\/(mskg-[0-9a-f-]{36})$/;

const skillFields = ['title', 'slug', 'category', 'description', 'usageGuide'];

function skillMetadata(input, method) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, '技能信息格式不正确。');
  const fields = {};
  for (const key of skillFields) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'string') throw new HttpError(400, '技能信息必须是文本。');
    fields[key] = input[key];
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new HttpError(400, '技能启用状态不正确。');
    fields.enabled = input.enabled;
  }
  if (method === 'PATCH' && input.expectedRevision !== undefined) {
    if (typeof input.expectedRevision !== 'string') throw new HttpError(400, '技能版本格式不正确。');
    fields.expectedRevision = input.expectedRevision;
  }
  return fields;
}

async function readSkillPayload(req, { readJson, multipart, maxBytes }) {
  if (!multipart) {
    const input = await readJson(req, 262_144);
    const payload = skillMetadata(input, req.method);
    if (input.mode !== undefined && !['text', 'metadata'].includes(input.mode)) throw new HttpError(400, '技能上传模式不正确。');
    if (input.mode === 'metadata' && input.skillMd !== undefined) throw new HttpError(400, '编辑元数据时不能替换 SKILL.md。');
    if (input.mode === 'text' && input.skillMd === undefined) throw new HttpError(400, '纯文本模式必须提供 SKILL.md。');
    if (input.skillMd !== undefined) {
      if (typeof input.skillMd !== 'string') throw new HttpError(400, 'SKILL.md 必须是文本。');
      payload.mode = 'text';
      payload.skillMd = input.skillMd;
    } else {
      if (req.method === 'POST' || (payload.enabled === undefined && !skillFields.some(key => key in payload))) {
        throw new HttpError(400, '缺少技能内容。');
      }
      payload.mode = 'metadata';
    }
    return { payload, cleanup: async () => {} };
  }

  const { metadata, files, cleanup } = await readMultipart(req, {
    maxBytes,
    maxFiles: SKILL_LIMITS.maxFilesPerSkill,
    maxFileBytes: SKILL_LIMITS.maxBundleZipBytes,
    maxMetadataBytes: 262_144,
    maxMetadataChars: 131_072
  });
  try {
    const payload = skillMetadata(metadata, req.method);
    payload.mode = metadata.mode;
    if (payload.mode === 'zip') {
      if (files.length !== 1) throw new HttpError(400, '请选择一个 ZIP 技能包。');
      payload.zipBuffer = await readFile(files[0].tempPath);
    } else if (payload.mode === 'folder') {
      const paths = metadata.filePaths;
      if (!files.length || !Array.isArray(paths) || paths.length !== files.length ||
          paths.some(path => typeof path !== 'string' || !path.trim())) {
        throw new HttpError(400, '技能文件与相对路径不匹配。');
      }
      payload.entries = [];
      for (const [index, file] of files.entries()) {
        payload.entries.push({ path: paths[index], data: await readFile(file.tempPath) });
      }
    } else {
      throw new HttpError(400, '技能上传模式不正确。');
    }
    return { payload, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// Keep the upload reservation until decompression and repacking release the buffers.
async function withSkillPayload(req, { readJson, withUploadSlot }, operation) {
  const multipart = /^multipart\/form-data\b/i.test(req.headers['content-type'] || '');
  const maxBytes = 42 * 1024 * 1024;
  const run = async () => {
    const { payload, cleanup } = await readSkillPayload(req, { readJson, multipart, maxBytes });
    try {
      // A metadata-only edit can rebuild the entire existing ZIP. A toggle cannot.
      if (payload.mode === 'metadata' && skillFields.some(key => key in payload)) {
        return await withUploadSlot(maxBytes, () => operation(payload));
      }
      return await operation(payload);
    } finally {
      await cleanup();
    }
  };
  if (!multipart) return run();
  const reserved = Number(req.headers['content-length']) || maxBytes;
  if (!Number.isFinite(reserved) || reserved > maxBytes) throw new HttpError(413, '技能包上传内容过大。');
  return withUploadSlot(reserved, run);
}

function setDownloadName(res, filename) {
  const name = String(filename).toWellFormed();
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const utf8Name = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  res.setHeader('Content-Disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${utf8Name}`);
}

async function downloadSkill(req, res, { skills, user, id, serveFile }) {
  const params = new URL(req.url, 'http://localhost').searchParams;
  const format = params.get('format') ?? 'zip';
  if (!['zip', 'md'].includes(format)) throw new HttpError(400, '技能下载格式不正确。');
  const file = await skills.getDownloadPayload(user, id, { format, openFile: req.method !== 'HEAD' });
  let stream;
  try {
    if (res.destroyed) return;
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    setDownloadName(res, file.name);
    if (file.path) {
      // The repository opened the selected revision before releasing its lock.
      const openStream = file.handle && (options => {
        stream = file.handle.createReadStream(options);
        return stream;
      });
      await serveFile(req, res, file.path, file.size, file.mtimeMs, { mime: file.mime, openStream });
      return;
    }
    res.writeHead(200, {
      'Content-Type': file.mime,
      'Content-Length': file.buffer.length,
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(req.method === 'HEAD' ? undefined : file.buffer);
  } finally {
    // A stream auto-closes its handle; a 416 or an early disconnect opens no stream.
    if (file.handle && !stream) await file.handle.close();
  }
}

// The cookie authenticates the request. An optional tab identity can only reject it.
function checkMuseUser(req, user) {
  const expected = req.headers['x-muse-user-id'];
  if (expected !== undefined && expected !== user.id) {
    throw new HttpError(409, '登录账号已切换，请刷新页面后重试。');
  }
}

export async function serveMuseChat(req, res, {
  path,
  museChat,
  scheduler,
  auth,
  requireUser,
  requireAdmin,
  sameOrigin,
  readJson,
  sendJson,
  serveFile,
  withUploadSlot
}) {
  const isAdminRoute = path.startsWith('/api/admin/muse-chat');
  const mutating = !['GET', 'HEAD'].includes(req.method);

  if (isAdminRoute) {
    if (mutating) sameOrigin(req);
    const actor = await requireAdmin(req);
    checkMuseUser(req, actor);
    if (mutating) await auth.assertActiveAdmin(actor.id);
    const writeAsAdmin = operation => auth.withAuthLock(async () => {
      await auth.assertActiveAdmin(actor.id);
      return operation();
    });

    const globalId = ADMIN_SKILL_DETAIL_RE.exec(path)?.[1];
    if (path === '/api/admin/muse-chat/skills' || GLOBAL_SKILL_ID_RE.test(globalId)) {
      const skills = museChat.skills;
      if (!globalId && req.method === 'GET') {
        sendJson(res, 200, { skills: await skills.listGlobal(), limits: SKILL_LIMITS });
        return;
      }
      if (globalId && req.method === 'DELETE') {
        await writeAsAdmin(() => skills.deleteGlobal(actor, globalId, req.headers['x-muse-skill-revision']));
        sendJson(res, 200, { deleted: globalId });
        return;
      }
      if ((!globalId && req.method === 'POST') || (globalId && req.method === 'PATCH')) {
        const skill = await withSkillPayload(req, { readJson, withUploadSlot }, async payload => {
          // Never hold the shared authentication lock while processing a ZIP.
          if (!globalId) {
            const prepared = await skills.prepareSkillArtifact(payload);
            return writeAsAdmin(() => skills.commitCreateGlobal(actor, prepared));
          }
          if (payload.mode === 'metadata' && payload.enabled !== undefined && !skillFields.some(key => key in payload)) {
            return writeAsAdmin(() => skills.toggleGlobalEnabled(globalId, payload.enabled, payload.expectedRevision));
          }
          const prepared = await skills.prepareSkillUpdate('global', globalId, actor, payload);
          return writeAsAdmin(() => skills.commitUpdateGlobal(actor, globalId, prepared));
        });
        sendJson(res, globalId ? 200 : 201, { skill });
        return;
      }
    }

    if (req.method === 'GET' && (path === '/api/admin/muse-chat/runs' || path === '/api/admin/muse-chat/media')) {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const page = Number(params.get('page') ?? '1');
      if (!Number.isSafeInteger(page) || page < 1) throw new HttpError(400, '页码无效。');
      const rawPageSize = params.get('pageSize');
      const pageSize = rawPageSize === null ? undefined : Number(rawPageSize);
      if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100)) {
        throw new HttpError(400, '每页条数无效。');
      }
      const status = params.get('status') || '';
      const type = params.get('type') || '';
      if (status && !['running', 'completed', 'failed', 'cancelled'].includes(status)) throw new HttpError(400, '运行状态无效。');
      if (type && !['image', 'video'].includes(type)) throw new HttpError(400, '媒体类型无效。');
      res.setHeader('Cache-Control', 'private, no-store');
      const data = path.endsWith('/runs')
        ? museChat.operations.listRuns(status, page, pageSize)
        : museChat.listGeneratedMedia(type, page, pageSize);
      sendJson(res, 200, data);
      return;
    }

    const adminMedia = ADMIN_MEDIA_RE.exec(path);
    if (adminMedia) {
      const id = adminMedia[1];
      if (req.method === 'GET' || req.method === 'HEAD') {
        const file = await museChat.operations.file(id);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        await serveFile(req, res, file.path, file.size, file.mtimeMs, { mime: file.mime });
        return;
      }
      if (req.method === 'DELETE') {
        await writeAsAdmin(() => museChat.deleteGeneratedMedia(id));
        sendJson(res, 200, { deleted: id });
        return;
      }
    }

    if (path === '/api/admin/muse-chat/config') {
      if (req.method === 'GET') {
        const [accList, protocol] = await Promise.all([
          museChat.accounts.list(),
          museChat.protocolHealth()
        ]);
        sendJson(res, 200, {
          config: museChat.getConfig(),
          driverKind: museChat.driverKind,
          scheduler: scheduler.settings(),
          stats: accList.stats,
          protocol
        });
        return;
      }
      if (req.method === 'PUT') {
        const input = await readJson(req, 4096);
        const body = input && typeof input === 'object' && !Array.isArray(input) ? {
          ...(Object.hasOwn(input, 'enabled') ? { enabled: input.enabled } : {}),
          ...(Object.hasOwn(input, 'turnTimeoutSec') ? { turnTimeoutSec: input.turnTimeoutSec } : {}),
          ...(Object.hasOwn(input, 'memoryIsolationGuard') ? { memoryIsolationGuard: input.memoryIsolationGuard } : {}),
          ...(Object.hasOwn(input, 'autoApproveSafeTools') ? { autoApproveSafeTools: input.autoApproveSafeTools } : {})
        } : input;
        const saved = await writeAsAdmin(() => museChat.saveConfig(body));
        sendJson(res, 200, { config: saved });
        return;
      }
    }

    if (path === '/api/admin/muse-chat/quota/defaults') {
      if (req.method === 'GET') {
        sendJson(res, 200, await museChat.quota.settings(actor.id));
        return;
      }
      if (req.method === 'PUT') {
        const input = await readJson(req, 4096);
        sendJson(res, 200, await auth.withAuthLock(() => museChat.quota.saveDefaults(actor.id, input)));
        return;
      }
    }

    const quotaUser = ADMIN_QUOTA_USER_RE.exec(path);
    if (quotaUser) {
      if (req.method === 'GET') {
        sendJson(res, 200, await museChat.quota.status(quotaUser[1]));
        return;
      }
      if (req.method === 'PUT') {
        const input = await readJson(req, 4096);
        sendJson(res, 200, await auth.withAuthLock(() => museChat.quota.setLimits(actor.id, quotaUser[1], input)));
        return;
      }
      if (req.method === 'DELETE') {
        sendJson(res, 200, await auth.withAuthLock(() => museChat.quota.resetLimits(actor.id, quotaUser[1])));
        return;
      }
    }

    if (path === '/api/admin/muse-chat/proxies' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'private, no-store');
      sendJson(res, 200, await museChat.getProxyState());
      return;
    }

    if (path === '/api/admin/muse-chat/proxy-settings' && req.method === 'PUT') {
      const input = await readJson(req, 4096);
      try {
        const settings = await writeAsAdmin(() => museChat.saveProxySettings(input));
        sendJson(res, 200, { settings });
      } catch (err) {
        if (err?.code === 'revision_conflict') {
          sendJson(res, 409, { error: err.message, code: 'revision_conflict', settings: err.settings });
          return;
        }
        if (err?.code === 'proxy_settings_invalid') {
          sendJson(res, 503, { error: err.message, code: 'proxy_settings_invalid', settings: err.settings });
          return;
        }
        throw err;
      }
      return;
    }

    if (path === '/api/admin/muse-chat/proxies/probe' && req.method === 'POST') {
      const input = await readJson(req, 2048);
      res.setHeader('Cache-Control', 'private, no-store');
      sendJson(res, 200, await museChat.probeProxy(input));
      return;
    }

    if (path === '/api/admin/muse-chat/accounts') {
      if (req.method === 'GET') {
        const [list, proxyState, protocol] = await Promise.all([
          museChat.accounts.list(),
          museChat.getProxyState(),
          museChat.protocolHealth()
        ]);
        sendJson(res, 200, {
          ...list,
          protocol,
          driverKind: museChat.driverKind,
          maintenance: museChat.maintenanceStatus(),
          proxies: proxyState.proxies,
          proxySettings: proxyState.settings,
          probeConfigured: proxyState.probeConfigured
        });
        return;
      }
      if (req.method === 'POST') {
        const input = await readJson(req, 1024 * 1024);
        sendJson(res, 201, await writeAsAdmin(() => museChat.accounts.importAccounts(input)));
        return;
      }
    }

    if (path === '/api/admin/muse-chat/protocol/sweep-wal' && req.method === 'POST') {
      const [sweep, protocol] = await Promise.all([
        museChat.sweepProtocolWal(),
        museChat.protocolHealth()
      ]);
      sendJson(res, 200, { ...sweep, protocol });
      return;
    }

    if (path === '/api/admin/muse-chat/accounts/keepalive' && req.method === 'POST') {
      sendJson(res, 200, await museChat.keepaliveAll());
      return;
    }

    if (path === '/api/admin/muse-chat/accounts/check-quota' && req.method === 'POST') {
      sendJson(res, 200, await museChat.checkAllAccountsQuota());
      return;
    }

    const accTest = ADMIN_ACCOUNT_TEST_RE.exec(path);
    if (accTest && req.method === 'POST') {
      sendJson(res, 200, await museChat.testAccount(accTest[1]));
      return;
    }

    const accKa = ADMIN_ACCOUNT_KA_RE.exec(path);
    if (accKa && req.method === 'POST') {
      const body = Number(req.headers['content-length']) || req.headers['transfer-encoding'] ? await readJson(req, 1024) : {};
      sendJson(res, 200, await museChat.keepaliveAccount(accKa[1], body?.wakeVm === true ? { wakeVm: true } : {}));
      return;
    }

    const accQuota = ADMIN_ACCOUNT_QUOTA_RE.exec(path);
    if (accQuota && req.method === 'POST') {
      sendJson(res, 200, await museChat.checkAccountQuota(accQuota[1]));
      return;
    }

    const accDetail = ADMIN_ACCOUNT_RE.exec(path);
    if (accDetail) {
      if (req.method === 'PATCH') {
        const input = await readJson(req, 65536);
        try {
          const account = await writeAsAdmin(() => museChat.accounts.updateAccount(accDetail[1], input));
          sendJson(res, 200, { account });
        } catch (err) {
          if (err?.code === 'revision_conflict') {
            sendJson(res, 409, { error: err.message, code: 'revision_conflict', account: err.account });
            return;
          }
          throw err;
        }
        return;
      }
      if (req.method === 'DELETE') {
        sendJson(res, 200, await writeAsAdmin(() => museChat.accounts.deleteAccount(accDetail[1])));
        return;
      }
    }

    throw new HttpError(404, 'Muse 管理接口不存在。');
  }

  // ---- User routes ----
  if (mutating) sameOrigin(req);
  const user = await requireUser(req);
  checkMuseUser(req, user);

  if (path === '/api/muse-chat/skills' || path.startsWith('/api/muse-chat/skills/')) {
    const skills = museChat.skills;
    const id = SKILL_DETAIL_RE.exec(path)?.[1];
    if (path === '/api/muse-chat/skills') {
      if (req.method === 'GET') {
        sendJson(res, 200, { skills: await skills.listForUser(user), limits: SKILL_LIMITS });
        return;
      }
      if (req.method === 'POST') {
        const skill = await withSkillPayload(req, { readJson, withUploadSlot }, payload => skills.createPersonal(user, payload));
        sendJson(res, 201, { skill });
        return;
      }
    }
    if (SKILL_ID_RE.test(id)) {
      if (req.method === 'GET') {
        sendJson(res, 200, { skill: await skills.getSkill(user, id) });
        return;
      }
      if (GLOBAL_SKILL_ID_RE.test(id) && ['PATCH', 'DELETE'].includes(req.method)) {
        throw new HttpError(403, '全站共享技能仅管理员可修改或删除。');
      }
      if (req.method === 'PATCH') {
        const skill = await withSkillPayload(req, { readJson, withUploadSlot }, payload => skills.updatePersonal(user, id, payload));
        sendJson(res, 200, { skill });
        return;
      }
      if (req.method === 'DELETE') {
        await skills.deletePersonal(user, id, req.headers['x-muse-skill-revision']);
        sendJson(res, 200, { deleted: id });
        return;
      }
    }
    const fileId = SKILL_FILE_RE.exec(path)?.[1];
    if (req.method === 'GET' && SKILL_ID_RE.test(fileId)) {
      const relPath = new URL(req.url, 'http://localhost').searchParams.get('path');
      const { content, size } = await skills.readPreviewFile(user, fileId, relPath);
      const body = Buffer.from(JSON.stringify({ path: relPath, size, content }));
      res.writeHead(200, {
        'Cache-Control': 'private, no-store',
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(body);
      return;
    }
    const downloadId = SKILL_DOWNLOAD_RE.exec(path)?.[1];
    if (!mutating && SKILL_ID_RE.test(downloadId)) {
      await downloadSkill(req, res, { skills, user, id: downloadId, serveFile });
      return;
    }
  }

  if (path === '/api/muse-chat/status' && req.method === 'GET') {
    sendJson(res, 200, await museChat.status(user));
    return;
  }

  if (path === '/api/muse-chat/threads') {
    if (req.method === 'GET') {
      const ids = new URL(req.url, 'http://localhost').searchParams.getAll('activity');
      sendJson(res, 200, ids.length ? await museChat.threadActivity(user, ids) : { threads: await museChat.listThreads(user) });
      return;
    }
    if (req.method === 'POST') {
      const hasBody = Number(req.headers['content-length']) > 0 || Boolean(req.headers['transfer-encoding']);
      const input = hasBody ? await readJson(req, 4096) : {};
      sendJson(res, 201, { thread: await museChat.createThread(user, input) });
      return;
    }
  }

  const threadMatch = THREAD_RE.exec(path);
  if (threadMatch) {
    if (req.method === 'GET') {
      const versionParam = new URL(req.url, 'http://localhost').searchParams.get('version');
      const version = versionParam !== null ? Number(versionParam) : undefined;
      sendJson(res, 200, await museChat.getThread(user, threadMatch[1], {
        version: Number.isInteger(version) ? version : undefined
      }));
      return;
    }
    if (req.method === 'PATCH') {
      const input = await readJson(req, 4096);
      sendJson(res, 200, { thread: await museChat.renameThread(user, threadMatch[1], input) });
      return;
    }
    if (req.method === 'DELETE') {
      sendJson(res, 200, await museChat.deleteThread(user, threadMatch[1]));
      return;
    }
  }

  const msgMatch = THREAD_MSG_RE.exec(path);
  if (msgMatch && req.method === 'POST') {
    const contentType = String(req.headers['content-type'] || '');
    if (contentType.startsWith('multipart/form-data;')) {
      const maxTotal = 102 * 1024 * 1024;
      const reserved = Number(req.headers['content-length']) || maxTotal;
      if (reserved > maxTotal) throw new HttpError(413, '上传参考素材总大小超出限制。');
      const payload = await withUploadSlot(reserved, async () => {
        const upload = await readMultipart(req, {
          maxBytes: maxTotal,
          maxFiles: 10,
          maxFileBytes: 40 * 1024 * 1024,
          maxMetadataBytes: 262_144,
          maxMetadataChars: 131_072
        });
        return { upload };
      });
      try {
        const { metadata, files } = payload.upload;
        const result = await museChat.sendMessage(user, msgMatch[1], {
          text: metadata?.text ?? '',
          skillIds: metadata?.skillIds ?? [],
          uploadedFiles: files
        });
        sendJson(res, 202, result);
        return;
      } finally {
        await payload.upload.cleanup();
      }
    }
    const input = await readJson(req, 262_144);
    const result = await museChat.sendMessage(user, msgMatch[1], {
      text: input.text ?? '',
      skillIds: input?.skillIds ?? [],
      uploadedFiles: []
    });
    sendJson(res, 202, result);
    return;
  }

  const cancelMatch = THREAD_CANCEL_RE.exec(path);
  if (cancelMatch && req.method === 'POST') {
    sendJson(res, 200, await museChat.cancelTurn(user, cancelMatch[1]));
    return;
  }

  const approvalMatch = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})\/approval$/.exec(path);
  if (approvalMatch && req.method === 'POST') {
    const input = await readJson(req, 1024);
    sendJson(res, 200, await museChat.decideApproval(user, approvalMatch[1], input));
    return;
  }

  const syncMatch = THREAD_SYNC_RE.exec(path);
  if (syncMatch && req.method === 'POST') {
    sendJson(res, 200, await museChat.syncThread(user, syncMatch[1]));
    return;
  }

  const saveGenMatch = THREAD_SAVE_GEN_RE.exec(path);
  if (saveGenMatch && req.method === 'POST') {
    const input = await readJson(req, 4096);
    sendJson(res, 200, await museChat.saveAttachmentToGeneration(user, saveGenMatch[1], input));
    return;
  }

  const mediaMatch = MEDIA_RE.exec(path);
  if (mediaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const file = await museChat.media(mediaMatch[1], user);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    if (file.type !== 'image' && file.type !== 'video' && file.type !== 'audio') {
      setDownloadName(res, file.name || mediaMatch[1]);
    }
    await serveFile(req, res, file.path, file.size, file.mtimeMs, { mime: file.mime });
    return;
  }

  throw new HttpError(404, 'Muse 对话接口不存在。');
}
