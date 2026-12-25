// Loopback-only CDP for local UI tests. Never import from the application.
import { existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';

const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost';
}

function encodeFrame(opcode, payloadBytes) {
  const payload = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(payloadBytes || '');
  const len = payload.length;
  const mask = randomBytes(4);
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen = 4;
  else if (len > 65535) headerLen = 10;

  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(frame, headerLen);
  const bodyOffset = headerLen + 4;
  for (let i = 0; i < len; i++) {
    frame[bodyOffset + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

/**
 * Connect to a local Chromium DevTools WebSocket endpoint using RFC 6455 over node:net.
 */
export function connectCdp(wsUrl, { timeoutMs = 90_000 } = {}) {
  let url;
  try {
    url = new URL(wsUrl);
  } catch {
    return Promise.reject(new Error('CDP WebSocket 地址格式不正确。'));
  }
  if (url.protocol !== 'ws:' || !isLoopbackHost(url.hostname)) {
    return Promise.reject(new Error('仅允许连接本机回环 CDP WebSocket。'));
  }
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const port = Number(url.port || 80);
  const path = (url.pathname || '/') + (url.search || '');
  const key = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');

  return new Promise((resolveConnect, rejectConnect) => {
    const socket = createConnection({ host: host === 'localhost' ? '127.0.0.1' : host, port });
    socket.setNoDelay(true);

    let settled = false;
    let handshaked = false;
    let closed = false;
    let nextId = 0;
    let recvBuffer = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];
    let fragBytes = 0;

    const pending = new Map();
    const eventListeners = new Set();
    const closeListeners = new Set();

    const failAll = err => {
      if (closed) return;
      closed = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
      socket.destroy();
      for (const listener of closeListeners) {
        try {
          listener(err);
        } catch {
          // Ignore close listener errors.
        }
      }
      closeListeners.clear();
    };

    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        const err = new Error('连接 CDP WebSocket 超时。');
        socket.destroy();
        rejectConnect(err);
      }
    }, Math.min(timeoutMs, 15_000));

    function sendFrame(opcode, data) {
      if (closed || socket.destroyed) return;
      socket.write(encodeFrame(opcode, data));
    }

    function handleMessage(opcode, payload) {
      if (opcode === 0x8) {
        sendFrame(0x8, payload.subarray(0, 2));
        failAll(new Error('CDP 连接已关闭。'));
        return;
      }
      if (opcode === 0x9) {
        sendFrame(0xA, payload);
        return;
      }
      if (opcode === 0xA) return;
      if (opcode !== 0x1 && opcode !== 0x2) return;

      let msg;
      try {
        msg = JSON.parse(payload.toString('utf8'));
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg);
        }
      } else if (msg.method) {
        for (const listener of eventListeners) {
          try {
            listener(msg);
          } catch {
            // Listener failures must not break the CDP transport loop.
          }
        }
      }
    }

    function drainFrames() {
      while (recvBuffer.length >= 2) {
        const b0 = recvBuffer[0];
        const b1 = recvBuffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;

        if (len === 126) {
          if (recvBuffer.length < 4) return;
          len = recvBuffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (recvBuffer.length < 10) return;
          const bigLen = recvBuffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_FRAME_BYTES)) {
            failAll(new Error('CDP 返回帧超出 32 MiB 上限。'));
            return;
          }
          len = Number(bigLen);
          offset = 10;
        }
        if (len > MAX_FRAME_BYTES) {
          failAll(new Error('CDP 返回帧超出 32 MiB 上限。'));
          return;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuffer.length < offset + maskLen + len) return;

        let payload = recvBuffer.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const maskKey = recvBuffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }
        recvBuffer = recvBuffer.subarray(offset + maskLen + len);

        if (opcode >= 0x8) {
          handleMessage(opcode, payload);
          continue;
        }
        if (opcode !== 0x0) {
          if (fragOpcode !== 0) {
            failAll(new Error('CDP WebSocket 分片帧序列异常。'));
            return;
          }
          if (fin) {
            handleMessage(opcode, payload);
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
            fragBytes = payload.length;
          }
        } else {
          if (fragOpcode === 0) {
            failAll(new Error('CDP WebSocket 收到未开始的续传帧。'));
            return;
          }
          fragBytes += payload.length;
          if (fragBytes > MAX_FRAME_BYTES) {
            failAll(new Error('CDP 分片消息超出 32 MiB 上限。'));
            return;
          }
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks, fragBytes);
            const completeOpcode = fragOpcode;
            fragOpcode = 0;
            fragChunks = [];
            fragBytes = 0;
            handleMessage(completeOpcode, full);
          }
        }
      }
    }

    socket.on('connect', () => {
      const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
        `Host: ${hostHeader}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });

    socket.on('data', chunk => {
      if (closed) return;
      recvBuffer = Buffer.concat([recvBuffer, chunk]);
      if (!handshaked) {
        const endIdx = recvBuffer.indexOf('\r\n\r\n');
        if (endIdx < 0) {
          if (recvBuffer.length > 16384) {
            clearTimeout(connectTimer);
            if (!settled) {
              settled = true;
              socket.destroy();
              rejectConnect(new Error('CDP 握手响应头过大。'));
            }
          }
          return;
        }
        const head = recvBuffer.subarray(0, endIdx).toString('utf8');
        recvBuffer = recvBuffer.subarray(endIdx + 4);
        const lines = head.split('\r\n');
        const statusOk = /^HTTP\/1\.1 101\b/i.test(lines[0] || '');
        const acceptLine = lines.find(line => /^sec-websocket-accept:/i.test(line));
        const acceptVal = acceptLine ? acceptLine.split(':', 2)[1].trim() : '';
        clearTimeout(connectTimer);
        if (!statusOk || acceptVal !== expectedAccept) {
          if (!settled) {
            settled = true;
            socket.destroy();
            rejectConnect(new Error('CDP WebSocket 握手校验失败。'));
          }
          return;
        }
        handshaked = true;
        if (!settled) {
          settled = true;
          const client = {
            get closed() {
              return closed;
            },
            onClose(listener) {
              if (closed) {
                listener();
                return () => {};
              }
              closeListeners.add(listener);
              return () => closeListeners.delete(listener);
            },
            send(method, params = {}, callTimeout = timeoutMs) {
              if (closed) return Promise.reject(new Error('CDP 连接已关闭。'));
              const id = ++nextId;
              return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                  pending.delete(id);
                  reject(new Error(`CDP ${method} 超时`));
                }, callTimeout);
                pending.set(id, { method, resolve, reject, timer });
                try {
                  sendFrame(0x1, Buffer.from(JSON.stringify({ id, method, params }), 'utf8'));
                } catch (err) {
                  pending.delete(id);
                  clearTimeout(timer);
                  reject(err);
                }
              });
            },
            async js(expression, { awaitPromise = false, timeoutMs: callTimeout = timeoutMs } = {}) {
              const res = await client.send('Runtime.evaluate', {
                expression,
                returnByValue: true,
                awaitPromise
              }, callTimeout);
              if (res?.result?.exceptionDetails) {
                const desc = res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || 'Runtime.evaluate 异常';
                throw new Error(desc);
              }
              const obj = res?.result?.result;
              if (obj?.type === 'undefined') return undefined;
              if (obj && Object.hasOwn(obj, 'value')) return obj.value;
              return obj;
            },
            onEvent(listener) {
              eventListeners.add(listener);
              return () => eventListeners.delete(listener);
            },
            close() {
              if (closed) return;
              try {
                sendFrame(0x8, Buffer.from([0x03, 0xe8]));
              } catch {
                // Ignore write error while tearing down.
              }
              failAll(new Error('CDP 连接已关闭。'));
            }
          };
          resolveConnect(client);
        }
      }
      if (handshaked && recvBuffer.length) {
        drainFrames();
      }
    });

    socket.on('error', err => {
      clearTimeout(connectTimer);
      if (!settled) {
        settled = true;
        rejectConnect(err);
      } else {
        failAll(err);
      }
    });

    socket.on('close', () => {
      clearTimeout(connectTimer);
      if (!settled) {
        settled = true;
        rejectConnect(new Error('CDP WebSocket 在握手完成前断开。'));
      } else {
        failAll(new Error('CDP 连接已断开。'));
      }
    });
  });
}

export function findChromiumBinary() {
  const envPath = (process.env.LUMA_TEST_CHROMIUM || '').trim();
  if (envPath) return envPath;
  const candidates = process.platform === 'win32'
    ? [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ]
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/snap/bin/chromium'];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'chrome.exe' : 'chromium';
}
