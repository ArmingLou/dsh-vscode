// test/ws-tunnel.test.ts — WS 帧编解码 + WebSocket-over-HTTP 隧道集成测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  WsFrameParser,
  encodeWsFrame,
  encodeClosePayload,
  decodeClosePayload,
  WS_OPCODE_TEXT,
  WS_OPCODE_CONTINUATION,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  WS_OPCODE_CLOSE,
} from '../src/service/ws-frame';
import { DshProxy } from '../src/service/proxy';

const DSH_HTML = '<!doctype html><html><head><script>window.__DSH_BOOT__ = {}</script></head><body></body></html>';

interface FakeDsh {
  server: http.Server;
  port: number;
  token: string;
  requests: { url: string; headers: http.IncomingHttpHeaders }[];
  pongs: string[];
  /** 已建立（101 完成）的 mux socket 关闭次数 */
  upstreamClosedCount: number;
  /** 设置模拟「DSH 单 peer 单 mux」冲突：旧 socket 关闭后仍占位 N 毫秒 */
  setMuxConflictDelay(ms: number): void;
  /** 升级请求永不响应（用于测试 dial 超时） */
  setHangUpgrades(hang: boolean): void;
  close(): Promise<void>;
}

function serveFakeDsh(): Promise<FakeDsh> {
  return new Promise((resolve) => {
    const token = 'TOKEN123';
    const sessions = new Set<string>();
    const requests: FakeDsh['requests'] = [];
    const pongs: string[] = [];
    // 升级后的 socket 已脱离 http server 管理，closeAllConnections 不会关闭它们，需自行跟踪销毁
    const upgradeSockets = new Set<Duplex>();
    const activeByPath = new Map<string, Set<Duplex>>();
    let muxConflictDelayMs = 0;
    let hangUpgrades = false;
    let upstreamClosedCount = 0;

    const server = http.createServer((req, res) => {
      requests.push({ url: req.url ?? '', headers: req.headers });
      const url = new URL(req.url ?? '/', 'http://dsh.invalid');
      if (url.pathname === '/') {
        if (url.searchParams.get('token') === token) {
          const value = `SESSION-${sessions.size + 1}`;
          sessions.add(value);
          res.writeHead(303, {
            location: '/',
            'set-cookie': `dsh-auth-test=${value}; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict`,
          });
          res.end();
          return;
        }
        if (sessions.has(sessionValue(req.headers.cookie))) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(DSH_HTML);
          return;
        }
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('auth required');
        return;
      }
      if (sessions.has(sessionValue(req.headers.cookie))) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(401);
      res.end('unauthorized');
    });

    server.on('upgrade', (req, socket) => {
      const path = req.url ?? '/';
      requests.push({ url: path, headers: req.headers });
      upgradeSockets.add(socket);
      // 升级 socket 在隧道关闭时会收到 RST（ECONNRESET）；测试服务端吞掉，避免未处理 error
      socket.on('error', () => undefined);
      // 模拟 DSH 对 peer FIN 的收尾：allowHalfOpen=true 的对端发 end 后主动关闭自身
      socket.on('end', () => { try { socket.destroy(); } catch { /* ignore */ } });
      socket.on('close', () => {
        upgradeSockets.delete(socket);
        const set = activeByPath.get(path);
        if (set !== undefined && set.has(socket)) {
          const remove = (): void => {
            set.delete(socket);
          };
          if (muxConflictDelayMs > 0) setTimeout(remove, muxConflictDelayMs).unref?.();
          else remove();
        }
      });
      if (hangUpgrades) return; // 永不响应 → 触发 dial 超时
      if (!sessionValue(req.headers.cookie) || req.headers.origin !== undefined) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      // 模拟 DSH 单 peer 单 mux：同一 path 已有活跃 socket → 409
      const set = activeByPath.get(path) ?? new Set<Duplex>();
      activeByPath.set(path, set);
      if (set.size > 0) {
        socket.end('HTTP/1.1 409 Conflict\r\nContent-Type: text/plain\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      set.add(socket);
      socket.on('close', () => {
        upstreamClosedCount += 1;
      });
      const key = String(req.headers['sec-websocket-key'] ?? '');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
      );
      const parser = new WsFrameParser();
      socket.on('data', (chunk: Buffer) => {
        for (const frame of parser.push(chunk)) {
          if (frame.opcode === WS_OPCODE_TEXT) {
            socket.write(encodeWsFrame(WS_OPCODE_TEXT, frame.payload, { mask: false }));
          } else if (frame.opcode === WS_OPCODE_PING) {
            socket.write(encodeWsFrame(WS_OPCODE_PONG, frame.payload, { mask: false }));
          } else if (frame.opcode === WS_OPCODE_PONG) {
            pongs.push(frame.payload.toString('utf8'));
          } else if (frame.opcode === WS_OPCODE_CLOSE) {
            socket.write(encodeWsFrame(WS_OPCODE_CLOSE, frame.payload, { mask: false }));
            socket.end();
          }
        }
      });
      // 上游主动 ping：隧道应以 masked pong 回应
      socket.write(encodeWsFrame(WS_OPCODE_PING, Buffer.from('P', 'utf8'), { mask: false }));
    });

    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        token,
        requests,
        pongs,
        get upstreamClosedCount() { return upstreamClosedCount; },
        setMuxConflictDelay: (ms) => { muxConflictDelayMs = ms; },
        setHangUpgrades: (hang) => { hangUpgrades = hang; },
        close: () => new Promise((r) => {
          for (const socket of upgradeSockets) socket.destroy();
          upgradeSockets.clear();
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      });
    });
  });
}

function sessionValue(cookie: string | undefined): string {
  if (!cookie) return '';
  const m = /dsh-auth-test=([^;]+)/.exec(cookie);
  return m ? m[1] : '';
}

function wsAccept(key: string): string {
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function openTunnel(base: string, path = '/api/remote.mux'): Promise<string> {
  const res = await fetch(`${base}/__dsh_vscode/ws/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { id: string };
  assert.ok(body.id);
  return body.id;
}

async function recvOnce(base: string, id: string): Promise<{ messages: string[]; closed?: boolean; clean?: boolean; code?: number }> {
  const res = await fetch(`${base}/__dsh_vscode/ws/recv?id=${encodeURIComponent(id)}`);
  return (await res.json()) as { messages: string[]; closed?: boolean; clean?: boolean; code?: number };
}

test('WS 帧编解码：masked 文本帧可被解析回原文', () => {
  const encoded = encodeWsFrame(WS_OPCODE_TEXT, Buffer.from('hello', 'utf8'), { mask: true });
  const parser = new WsFrameParser();
  const frames = parser.push(encoded);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].fin, true);
  assert.equal(frames[0].opcode, WS_OPCODE_TEXT);
  assert.equal(frames[0].masked, true);
  assert.equal(frames[0].payload.toString('utf8'), 'hello');
});

test('WS 帧编解码：分块输入与多帧粘包', () => {
  const a = encodeWsFrame(WS_OPCODE_TEXT, Buffer.from('first', 'utf8'), { mask: false });
  const b = encodeWsFrame(WS_OPCODE_TEXT, Buffer.from('second', 'utf8'), { mask: false });
  const parser = new WsFrameParser();
  assert.equal(parser.push(a.subarray(0, 3)).length, 0);
  const frames = parser.push(Buffer.concat([a.subarray(3), b]));
  assert.deepEqual(frames.map((f) => f.payload.toString('utf8')), ['first', 'second']);
});

test('WS 帧编解码：分片消息（text + continuation）', () => {
  const first = encodeWsFrame(WS_OPCODE_TEXT, Buffer.from('hel', 'utf8'), { fin: false, mask: true });
  const second = encodeWsFrame(WS_OPCODE_CONTINUATION, Buffer.from('lo', 'utf8'), { fin: true, mask: true });
  const parser = new WsFrameParser();
  const frames = parser.push(Buffer.concat([first, second]));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].fin, false);
  assert.equal(Buffer.concat(frames.map((f) => f.payload)).toString('utf8'), 'hello');
});

test('WS 帧编解码：close 负载编解码', () => {
  const payload = encodeClosePayload(4001, 'bye');
  const decoded = decodeClosePayload(payload);
  assert.equal(decoded.code, 4001);
  assert.equal(decoded.reason, 'bye');
  assert.deepEqual(decodeClosePayload(Buffer.alloc(0)), { code: 1005, reason: '' });
});

test('WS 帧编解码：拒绝 RSV 位、分片控制帧与非法 close 负载', () => {
  const parser1 = new WsFrameParser();
  assert.throws(() => parser1.push(Buffer.from([0x91, 0x00])), /RSV/);
  const parser2 = new WsFrameParser();
  assert.throws(() => parser2.push(Buffer.from([0x09, 0x00])), /control frame/);
  const parser3 = new WsFrameParser();
  // masked close frame with payload length 1
  assert.throws(() => parser3.push(Buffer.from([0x88, 0x81, 1, 2, 3, 4, 0x00])), /payload length 1/);
});

test('HTML 注入：ws-shim.js 在 restore.js 之前', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const body = await (await fetch(proxy.url)).text();
    const shimAt = body.indexOf('/__dsh_vscode/ws-shim.js');
    const restoreAt = body.indexOf('/__dsh_vscode/restore.js');
    assert.ok(shimAt >= 0 && restoreAt >= 0, '两个脚本标签都应注入');
    assert.ok(shimAt < restoreAt, 'ws-shim.js 必须先于 restore.js');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('HTML 注入：默认注入 auto 传输标记，且先于 ws-shim.js', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const body = await (await fetch(proxy.url)).text();
    const markerAt = body.indexOf('window.__DSH_WS_TRANSPORT__');
    const shimAt = body.indexOf('/__dsh_vscode/ws-shim.js');
    assert.ok(markerAt >= 0, '默认应注入传输模式标记');
    assert.ok(body.includes('window.__DSH_WS_TRANSPORT__="auto"'), '默认模式应为 auto');
    assert.ok(markerAt < shimAt, '模式标记必须先于 ws-shim.js');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('HTML 注入：dsh.wsTransport=tunnel/native 正确写入页面标记', async () => {
  for (const mode of ['tunnel', 'native'] as const) {
    const dsh = await serveFakeDsh();
    const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, wsTransport: mode });
    try {
      await proxy.start();
      const body = await (await fetch(proxy.url)).text();
      assert.ok(body.includes(`window.__DSH_WS_TRANSPORT__="${mode}"`), `模式 ${mode} 应写入页面标记`);
    } finally {
      await proxy.stop();
      await dsh.close();
    }
  }
});

test('虚拟路径：/__dsh_vscode/ws-shim.js 返回 WebSocket shim JS', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const port = new URL(proxy.url).port;
    const res = await fetch(`http://127.0.0.1:${port}/__dsh_vscode/ws-shim.js`);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type')?.includes('application/javascript'));
    const body = await res.text();
    assert.ok(body.includes('dsh_native_ws=1'), '应包含可禁用隧道的调试参数');
    assert.ok(body.includes('window.WebSocket = TunnelWebSocket'), '应替换 window.WebSocket');
    assert.ok(body.includes("addEventListener('pagehide'"), '应注册页面卸载清理');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道 open：非法 path 或错误方法被拒绝', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    for (const path of ['//evil.example/x', '/a\\b', '/a#b', '/api/\u0001']) {
      const bad = await fetch(`${base}/__dsh_vscode/ws/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      assert.equal(bad.status, 400, `path ${JSON.stringify(path)} 应被拒绝`);
    }
    const wrongMethod = await fetch(`${base}/__dsh_vscode/ws/open`);
    assert.equal(wrongMethod.status, 405);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道端到端：open → recv/send 回显 → 上游 ping/pong → close', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({
    target: { host: '127.0.0.1', port: dsh.port },
    token: dsh.token,
    wsHoldMs: 500,
  });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    const id = await openTunnel(base);

    // 上游连接后立即 ping：隧道应回 masked pong（可被上游解析为明文 P）
    await waitFor(() => dsh.pongs.includes('P'));
    assert.deepEqual(dsh.pongs, ['P'], '上游 ping 应收到 pong');

    // 先发起长轮询，再发消息：长轮询应立即被唤醒
    const recvPromise = fetch(`${base}/__dsh_vscode/ws/recv?id=${encodeURIComponent(id)}`);
    await sleep(30);
    const sendRes = await fetch(`${base}/__dsh_vscode/ws/send?id=${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'hello-tunnel' }),
    });
    assert.equal(sendRes.status, 200);
    const batch = (await (await recvPromise).json()) as { messages: string[] };
    assert.deepEqual(batch.messages, ['hello-tunnel']);

    const closeRes = await fetch(`${base}/__dsh_vscode/ws/close?id=${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 1000, reason: 'done' }),
    });
    assert.equal(closeRes.status, 200);
    const closed = await recvOnce(base, id);
    assert.equal(closed.closed, true);
    assert.equal(closed.code, 1000);
    assert.equal(closed.clean, true, '显式 close 应标记 clean（页面侧据此不报 error）');

    const upgradeReq = dsh.requests.find((r) => r.url === '/api/remote.mux');
    assert.ok(upgradeReq, 'upgrade 应转发到 dsh');
    assert.ok(upgradeReq.headers['cookie']?.includes('dsh-auth-test='));
    assert.equal(upgradeReq.headers['origin'], undefined);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道长轮询：无消息时按 holdMs 超时返回空批次', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({
    target: { host: '127.0.0.1', port: dsh.port },
    token: dsh.token,
    wsHoldMs: 80,
  });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    const id = await openTunnel(base);
    const started = Date.now();
    const batch = (await (
      await fetch(`${base}/__dsh_vscode/ws/recv?id=${encodeURIComponent(id)}`)
    ).json()) as { messages: string[]; closed?: boolean };
    const elapsed = Date.now() - started;
    assert.deepEqual(batch.messages, []);
    assert.equal(batch.closed, undefined, '超时空批次不应标记关闭');
    assert.ok(elapsed >= 60, `长轮询应挂起约 holdMs，实际 ${String(elapsed)}ms`);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道：未知会话 recv 返回 closed', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    const res = await fetch(`${base}/__dsh_vscode/ws/recv?id=missing`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as { closed: boolean };
    assert.equal(body.closed, true);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道：recv 被页面中止时自动关闭上游会话（避免 409 残留）', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, wsHoldMs: 5000 });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    const id = await openTunnel(base);
    assert.equal(dsh.upstreamClosedCount, 0);
    const controller = new AbortController();
    const pending = fetch(`${base}/__dsh_vscode/ws/recv?id=${encodeURIComponent(id)}`, { signal: controller.signal })
      .catch(() => undefined);
    await sleep(50);
    controller.abort();
    await pending;
    await waitFor(() => dsh.upstreamClosedCount >= 1, 2000);
    // 会话已被关闭：再次 recv 应返回 closed
    const after = await recvOnce(base, id);
    assert.equal(after.closed, true);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道：同一 path 重新 open 会先关旧会话并对上游 409 退避重试', async () => {
  const dsh = await serveFakeDsh();
  // 旧 socket 关闭后仍在服务端占用 250ms（模拟 DSH 单 peer 单 mux 的竞态窗口）
  dsh.setMuxConflictDelay(250);
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    const first = await openTunnel(base);
    // 第二次 open 同一 path：服务端先关闭旧会话，再重试 409，最终应成功
    const second = await openTunnel(base);
    assert.notEqual(first, second);
    const send = await fetch(`${base}/__dsh_vscode/ws/send?id=${encodeURIComponent(second)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'after-reopen' }),
    });
    assert.equal(send.status, 200);
    const batch = await recvOnce(base, second);
    assert.deepEqual(batch.messages, ['after-reopen']);
    assert.ok(dsh.upstreamClosedCount >= 1, '旧上游 socket 应被关闭');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道：dial 超时不永久挂起（自升级无响应时返回 502）', async () => {
  const dsh = await serveFakeDsh();
  dsh.setHangUpgrades(true);
  const proxy = new DshProxy({
    target: { host: '127.0.0.1', port: dsh.port },
    token: dsh.token,
    wsDialTimeoutMs: 300,
  });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    const started = Date.now();
    const res = await fetch(`${base}/__dsh_vscode/ws/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/api/remote.mux' }),
    });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 502);
    assert.ok(elapsed < 4000, `dial 应在超时后失败，实际 ${String(elapsed)}ms`);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道：超过 1MB 的文本帧可正常往返（上限提高到 8MB）', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, wsHoldMs: 2000 });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    const id = await openTunnel(base);
    const big = 'x'.repeat(2 * 1024 * 1024);
    const send = await fetch(`${base}/__dsh_vscode/ws/send?id=${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: big }),
    });
    assert.equal(send.status, 200);
    const batch = await recvOnce(base, id);
    assert.equal(batch.messages.length, 1);
    assert.equal(batch.messages[0].length, big.length);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道：超过 maxBodyBytes 返回 413 且会话仍可继续使用', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({
    target: { host: '127.0.0.1', port: dsh.port },
    token: dsh.token,
    wsHoldMs: 1000,
    wsMaxBodyBytes: 1024,
  });
  try {
    await proxy.start();
    const base = `http://127.0.0.1:${new URL(proxy.url).port}`;
    const id = await openTunnel(base);
    const tooBig = await fetch(`${base}/__dsh_vscode/ws/send?id=${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'y'.repeat(4096) }),
    });
    assert.equal(tooBig.status, 413);
    // 会话未被断开：后续小消息正常
    const ok = await fetch(`${base}/__dsh_vscode/ws/send?id=${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'small' }),
    });
    assert.equal(ok.status, 200);
    const batch = await recvOnce(base, id);
    assert.deepEqual(batch.messages, ['small']);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('隧道：send 读取 body 期间会话关闭 → 返回 410', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, wsHoldMs: 5000 });
  try {
    await proxy.start();
    const proxyPort = new URL(proxy.url).port;
    const base = `http://127.0.0.1:${proxyPort}`;
    const id = await openTunnel(base);

    const controller = new AbortController();
    const pendingRecv = fetch(`${base}/__dsh_vscode/ws/recv?id=${encodeURIComponent(id)}`, { signal: controller.signal })
      .catch(() => undefined);
    await sleep(40);

    // 发一个慢 body：先写一半，等 recv 中止关闭会话后再写完
    const sendResult = new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: proxyPort,
        path: `/__dsh_vscode/ws/send?id=${encodeURIComponent(id)}`,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.write('{"data":"');
      setTimeout(() => {
        controller.abort();
        setTimeout(() => req.end('late"}'), 50);
      }, 30);
    });

    const status = await sendResult;
    await pendingRecv;
    assert.equal(status, 410, '会话关闭后完成的 send 应返回 410');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('崩溃重启/多窗口：新代理不误关旧代理会话，旧进程消失后 409 重试自动恢复', async () => {
  const dsh = await serveFakeDsh();
  // A = 旧扩展宿主（崩溃前遗留的上游 mux 仍被 DSH 占用）
  const proxyA = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, wsHoldMs: 3000 });
  // B = 重启后的新扩展宿主（独立代理实例，互不共享会话表）
  const proxyB = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, wsHoldMs: 3000 });
  try {
    await proxyA.start();
    const baseA = `http://127.0.0.1:${new URL(proxyA.url).port}`;
    const idA = await openTunnel(baseA);
    // A 的 mux 处于活跃状态（模拟崩溃前仍占用 peer 的 mux）
    await fetch(`${baseA}/__dsh_vscode/ws/send?id=${encodeURIComponent(idA)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'alive-before-restart' }),
    });
    assert.deepEqual((await recvOnce(baseA, idA)).messages, ['alive-before-restart']);

    await proxyB.start();
    const baseB = `http://127.0.0.1:${new URL(proxyB.url).port}`;
    // B 首次 open 会因 A 仍占用同一 path 而收到 409；退避重试期间旧进程（A）消失
    const openB = openTunnel(baseB);
    await sleep(200);
    // B 不得误关 A 的会话：A 此刻仍能正常收发
    await fetch(`${baseA}/__dsh_vscode/ws/send?id=${encodeURIComponent(idA)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'still-alive' }),
    });
    assert.deepEqual((await recvOnce(baseA, idA)).messages, ['still-alive'], 'B 不应影响其他窗口的会话');
    // 模拟旧扩展宿主崩溃消失
    await proxyA.stop();
    // B 的 409 重试最终成功
    const idB = await openB;
    assert.ok(idB);
    await fetch(`${baseB}/__dsh_vscode/ws/send?id=${encodeURIComponent(idB)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'after-restart' }),
    });
    assert.deepEqual((await recvOnce(baseB, idB)).messages, ['after-restart']);
    assert.ok(dsh.upstreamClosedCount >= 1, '旧 mux 应在 A 消失后释放');
  } finally {
    await proxyA.stop();
    await proxyB.stop();
    await dsh.close();
  }
});

