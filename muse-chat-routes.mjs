import { readMultipart } from './multipart.mjs';
import { HttpError } from './storage.mjs';

const THREAD_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})$/;
const THREAD_MSG_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})\/messages$/;
const THREAD_CANCEL_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})\/cancel$/;
const THREAD_SAVE_GEN_RE = /^\/api\/muse-chat\/threads\/(mchat-[0-9a-f-]{36})\/save-generation$/;
const MEDIA_RE = /^\/api\/muse-chat\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5})$/;
const ADMIN_MEDIA_RE = /^\/api\/admin\/muse-chat\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5})$/;
const ADMIN_QUOTA_USER_RE = /^\/api\/admin\/muse-chat\/quota\/(user-[0-9a-f-]{36})$/;
const ADMIN_ACCOUNT_RE = /^\/api\/admin\/muse-chat\/accounts\/(macc_[0-9a-f]{12})$/;
const ADMIN_ACCOUNT_TEST_RE = /^\/api\/admin\/muse-chat\/accounts\/(macc_[0-9a-f]{12})\/test$/;
const ADMIN_ACCOUNT_KA_RE = /^\/api\/admin\/muse-chat\/accounts\/(macc_[0-9a-f]{12})\/keepalive$/;
const ADMIN_ACCOUNT_QUOTA_RE = /^\/api\/admin\/muse-chat\/accounts\/(macc_[0-9a-f]{12})\/quota$/;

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
    if (mutating) await auth.assertActiveAdmin(actor.id);
    const writeAsAdmin = operation => auth.withAuthLock(async () => {
      await auth.assertActiveAdmin(actor.id);
      return operation();
    });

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
        const accList = await museChat.accounts.list();
        sendJson(res, 200, {
          config: museChat.getConfig(),
          scheduler: scheduler.settings(),
          stats: accList.stats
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

    if (path === '/api/admin/muse-chat/accounts') {
      if (req.method === 'GET') {
        const list = await museChat.accounts.list();
        sendJson(res, 200, { ...list, maintenance: museChat.maintenanceStatus() });
        return;
      }
      if (req.method === 'POST') {
        const input = await readJson(req, 1024 * 1024);
        sendJson(res, 201, await writeAsAdmin(() => museChat.accounts.importAccounts(input)));
        return;
      }
    }

    if (path === '/api/admin/muse-chat/accounts/keepalive' && req.method === 'POST') {
      sendJson(res, 200, await museChat.accounts.keepaliveAll());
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
      sendJson(res, 200, await museChat.accounts.keepaliveOne(accKa[1]));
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
        const account = await writeAsAdmin(() => museChat.accounts.updateAccount(accDetail[1], input));
        sendJson(res, 200, { account });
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

  if (path === '/api/muse-chat/status' && req.method === 'GET') {
    sendJson(res, 200, await museChat.status(user));
    return;
  }

  if (path === '/api/muse-chat/threads') {
    if (req.method === 'GET') {
      sendJson(res, 200, { threads: await museChat.listThreads(user) });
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
    if (file.type !== 'image' && file.type !== 'video') {
      const name = String(file.name || mediaMatch[1]).toWellFormed();
      const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
      const utf8Name = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
      res.setHeader('Content-Disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${utf8Name}`);
    }
    await serveFile(req, res, file.path, file.size, file.mtimeMs, { mime: file.mime });
    return;
  }

  throw new HttpError(404, 'Muse 对话接口不存在。');
}
