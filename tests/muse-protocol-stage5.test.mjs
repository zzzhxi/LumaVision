import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { skipBrowser, withBrowser } from './browser-fixture.mjs';
import { createLocalChatFixture } from './lib/local-chat-fixture.mjs';

const root = new URL('../', import.meta.url);
const source = name => readFile(new URL(name, root), 'utf8');

test('发布模块与服务单元不依赖测试目录、Chromium 或 CDP', async () => {
  for (const file of ['muse-engine.mjs', 'muse-cdp.mjs', 'deploy/lumavision-muse-protocol.dropin.conf']) {
    assert.equal(existsSync(new URL(file, root)), false, file);
  }
  const files = (await readdir(root)).filter(name => name.endsWith('.mjs') || name.endsWith('.js'));
  for (const file of files) {
    assert.doesNotMatch(await source(file), /(?:muse-(?:engine|cdp)\.mjs|tests\/|connectCdp|DevToolsActivePort|--remote-debugging-|findChromiumBinary|Page\.navigate|Runtime\.evaluate|LUMA_MUSE_(?:CHROMIUM|CDP_PORT|DRIVER)|测试浏览器通道|使用浏览器驱动)/, file);
  }
  const unit = await source('deploy/lumavision.service');
  for (const directive of ['Wants', 'After']) {
    assert.ok(unit.split('\n').some(line => line.startsWith(directive + '=') && line.includes('lumavision-muse-protocol.service')));
  }
  assert.doesNotMatch(unit, /^Requires=.*lumavision-muse-protocol/m);
  for (const file of ['lumavision.service', 'lumavision-muse-protocol.service', 'muse-protocol.env.example', 'lumavision.env.example']) {
    assert.doesNotMatch(await source('deploy/' + file), /chromium|cdp|LUMA_MUSE_DRIVER/i, file);
  }
  assert.throws(() => createLocalChatFixture('.', { museOrigin: 'https://example.invalid' }), /loopback/);
});

test('没有协议令牌时不发送、不计费、不启动账号维护，也不创建浏览器或 IPC 目录', async t => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'luma-no-protocol-'));
  let outboundCalls = 0;
  const app = await createApp({
    storageRoot,
    museProtocolToken: '',
    museSessionFetch: async () => {
      outboundCalls++;
      return new Response('should not be called', { status: 500 });
    }
  });
  t.after(async () => {
    await new Promise(resolve => app.server.close(resolve));
    await app.closeMuse();
    await rm(storageRoot, { recursive: true, force: true });
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const chat = app.museChat;
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  const imported = await chat.accounts.importAccounts({ mode: 'single', label: 'local', cookieText: 'hatch_sess=local-test' });
  const accId = imported.accounts[0].id;
  const accBefore = await chat.accounts.getPublic(accId);
  const user = await app.auth.upsertByEmail('local@stage5.test', { nickname: 'local' });
  const status = await chat.status(user);
  assert.equal(status.driverKind, 'protocol');
  assert.equal(status.available, false);
  assert.equal(status.protocolConfigured, false);
  assert.equal(status.protocolReachable, false);
  assert.equal(status.protocolAuthOk, false);
  assert.equal(status.unavailableReason, 'protocol_unconfigured');
  assert.equal(status.hasAccounts, true);
  assert.equal(chat.maintenanceStatus().autoKeepaliveEnabled, false);
  assert.equal(chat.maintenanceStatus().autoQuotaEnabled, false);
  const thread = await chat.createThread(user);
  await assert.rejects(chat.sendMessage(user, thread.id, { text: 'offline' }), { status: 503, code: 'protocol_unconfigured' });
  await assert.rejects(chat.syncThread(user, thread.id), { status: 503, code: 'protocol_unconfigured' });
  await assert.rejects(chat.keepaliveAccount(accId), { status: 503, code: 'protocol_unconfigured' });
  await assert.rejects(chat.keepaliveAll(), { status: 503, code: 'protocol_unconfigured' });
  await assert.rejects(chat.checkAccountQuota(accId), { status: 503, code: 'protocol_unconfigured' });
  await assert.rejects(chat.testAccount(accId), { status: 503, code: 'protocol_unconfigured' });
  await assert.rejects(chat.probeProxy({ mode: 'direct' }), { status: 503, code: 'protocol_unconfigured' });
  assert.equal(outboundCalls, 0);
  assert.equal((await chat.accounts.getPublic(accId)).note, accBefore.note);
  assert.deepEqual((await chat.status(user)).quota, status.quota);
  await t.test('协议未配置时禁用发送，管理员能看到维护暂停原因', { skip: skipBrowser }, async () => {
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const cookie = 'luma_session=' + (await app.auth.createSession(user.id)).token;
    await withBrowser(storageRoot, base, cookie, async (page, until) => {
      for (const [width, height] of [[1280, 850], [375, 812]]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
        await page.send('Page.navigate', { url: base + '/?size=' + width + '#muse-chat/' + thread.id });
        await until(() => page.js('location.search === "?size=' + width + '" && document.querySelector("[data-mc-banner]")?.textContent.includes("协议服务令牌") === true').catch(() => false), 'protocol warning missing');
        assert.equal(await page.js('document.querySelector("[data-mc-send]").disabled'), true);
        await page.js('document.querySelector("[data-mc-admin-accounts]").click()');
        await until(() => page.js('document.querySelector("[data-mc-pool-maintenance]")?.textContent.includes("已暂停") === true'), 'maintenance warning missing');
        assert.ok(await page.js('document.documentElement.scrollWidth <= innerWidth'));
      }
    });
  });
  for (const dir of ['muse/profile', 'muse/home', 'muse/downloads', 'muse-ipc']) {
    assert.equal(existsSync(join(storageRoot, dir)), false, dir);
  }
});

test('短或非法协议令牌在 allowUnconfigured 下优雅降级不崩启动', async t => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'luma-invalid-protocol-'));
  const app = await createApp({ storageRoot, museProtocolToken: 'too-short' });
  t.after(async () => {
    await new Promise(resolve => app.server.close(resolve));
    await app.closeMuse();
    await rm(storageRoot, { recursive: true, force: true });
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const chat = app.museChat;
  await chat.ready;
  await chat.saveConfig({ enabled: true });
  const imported = await chat.accounts.importAccounts({ mode: 'single', label: 'badtok', cookieText: 'hatch_sess=badtok-test' });
  const accId = imported.accounts[0].id;
  const user = await app.auth.upsertByEmail('badtok@stage5.test', { nickname: 'badtok' });
  const status = await chat.status(user);
  assert.equal(status.protocolConfigured, false);
  assert.equal(status.protocolReachable, false);
  assert.equal(status.protocolAuthOk, false);
  assert.equal(status.protocolMode, 'invalid_token');
  assert.equal(status.unavailableReason, 'protocol_invalid_token');
  assert.equal(status.available, false);
  const thread = await chat.createThread(user);
  await assert.rejects(chat.sendMessage(user, thread.id, { text: 'bad' }), { status: 503, code: 'protocol_invalid_token' });
  await assert.rejects(chat.keepaliveAccount(accId), { status: 503, code: 'protocol_invalid_token' });
  await assert.rejects(chat.testAccount(accId), { status: 503, code: 'protocol_invalid_token' });
  await assert.rejects(chat.checkAccountQuota(accId), { status: 503, code: 'protocol_invalid_token' });
  await assert.rejects(chat.probeProxy({ mode: 'direct' }), { status: 503, code: 'protocol_invalid_token' });
});
