import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SESSION_COOKIE } from '../auth.mjs';
import { connectCdp } from '../muse-cdp.mjs';
import { findChromiumBinary } from '../muse-engine.mjs';

const chromium = findChromiumBinary();
export const skipBrowser = existsSync(chromium) ? false : 'Chromium not installed';

export async function withBrowser(root, base, cookie, run) {
  async function until(check, message) {
    for (let i = 0; i < 80; i++) {
      const value = await check();
      if (value) return value;
      await delay(50);
    }
    assert.fail(message);
  }

  const profile = join(root, 'chromium-test-profile');
  const chromiumProcess = spawn(chromium, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  let browser;
  let page;
  try {
    await once(chromiumProcess, 'spawn');
    const portFile = join(profile, 'DevToolsActivePort');
    const endpoint = await until(() => readFile(portFile, 'utf8').catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
    }), 'Chromium did not start CDP');
    const [port, browserPath] = endpoint.trim().split(/\r?\n/);
    const wsOrigin = 'ws://127.0.0.1:' + port;
    browser = await connectCdp(wsOrigin + browserPath, { timeoutMs: 3000 });
    const { result: { targetId } } = await browser.send('Target.createTarget', { url: 'about:blank' });
    page = await connectCdp(wsOrigin + '/devtools/page/' + targetId, { timeoutMs: 3000 });
    await page.send('Network.enable');
    await page.send('Network.setCookie', { name: SESSION_COOKIE, value: cookie.slice(SESSION_COOKIE.length + 1), url: base, httpOnly: true });
    await run(page, until);
  } finally {
    page?.close();
    if (browser) {
      await browser.send('Browser.close', {}, 1000).catch(() => {});
      browser.close();
    }
    if (chromiumProcess.exitCode === null && chromiumProcess.signalCode === null && chromiumProcess.pid) {
      const exited = once(chromiumProcess, 'exit');
      if (!browser) chromiumProcess.kill();
      await Promise.race([exited, delay(1000)]);
      if (chromiumProcess.exitCode === null && chromiumProcess.signalCode === null) chromiumProcess.kill();
      await Promise.race([exited, delay(1000)]);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
