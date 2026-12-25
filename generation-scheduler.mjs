import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './storage.mjs';
import { renameWithRetry } from './write-lock.mjs';

const MAX_TOTAL = 8;
const MAX_PER_USER = 8;
const assert = (valid, message, status = 400, code) => {
  if (!valid) {
    const err = new HttpError(status, message);
    if (code) err.code = code;
    throw err;
  }
};
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

export function createGenerationScheduler(storageRoot) {
  const path = join(storageRoot, 'generation-scheduler.json');
  const running = new Set(), users = new Map();
  let config = { total: 1, perUser: 1 };
  let queue = Promise.resolve();
  const ready = (async () => {
    try {
      const saved = JSON.parse(await readFile(path, 'utf8'));
      if (integer(saved.total, 1, MAX_TOTAL)) config.total = saved.total;
      if (integer(saved.perUser, 1, MAX_PER_USER)) config.perUser = saved.perUser;
    } catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取生成调度配置。'); }
  })();
  function acquire(kind, userId, taskId) {
    assert(running.size < config.total, '生成服务繁忙，请等待当前任务完成。', 429, 'scheduler_busy');
    assert((users.get(userId) || 0) < config.perUser, '你已有生成任务进行中，请等待完成。', 429, 'user_busy');
    const slot = kind + ':' + taskId;
    assert(!running.has(slot), '生成任务已开始。', 409);
    running.add(slot);
    users.set(userId, (users.get(userId) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      running.delete(slot);
      const count = (users.get(userId) || 1) - 1;
      if (count) users.set(userId, count); else users.delete(userId);
    };
  }
  return {
    ready,
    settings() { return { ...config }; },
    restore(kind, taskId, userId) {
      if (running.size >= config.total || (users.get(userId) || 0) >= config.perUser) return null;
      const slot = kind + ':' + taskId;
      if (running.has(slot)) return () => {};
      running.add(slot);
      users.set(userId, (users.get(userId) || 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        running.delete(slot);
        const count = (users.get(userId) || 1) - 1;
        if (count) users.set(userId, count); else users.delete(userId);
      };
    },
    acquire,
    async save(input, actorId, verifyAdmin) {
      await ready;
      await verifyAdmin(actorId);
      assert(input && integer(input.total, 1, MAX_TOTAL) && integer(input.perUser, 1, MAX_PER_USER), '并发配置不正确。');
      const save = async () => {
        await mkdir(storageRoot, { recursive: true });
        const next = { total: input.total, perUser: input.perUser };
        const temp = path + '.' + randomUUID() + '.tmp';
        try { await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 }); await renameWithRetry(temp, path); }
        finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
        config = next;
        return { ...config };
      };
      const result = queue.then(save); queue = result.catch(() => {}); return result;
    }
  };
}
