// test/proxy.test.ts — 面板嵌入代理（DshProxy）的单元测试（本地假 dsh 服务器）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { DshProxy, ProxyExchangeError, DEFAULT_EXCHANGE_TIMEOUT_MS } from '../src/service/proxy';

const DSH_HTML = '<!doctype html><html><head><script>window.__DSH_BOOT__ = {}</script></head><body></body></html>';

interface FakeDsh {
  server: http.Server;
  port: number;
  token: string;
  /** 收到的请求记录（url + 关键头），供断言转发行为 */
  requests: { url: string; headers: http.IncomingHttpHeaders }[];
  /** 撤销全部已签发会话（模拟服务重启/令牌失效） */
  revokeSessions(): void;
  close(): Promise<void>;
}

/**
 * 模拟新版 dsh：GET /?token=X → 303 + Set-Cookie（dsh-auth-*）；之后所有请求
 * （首页与 API）都必须携带已签发的会话 Cookie，否则 401；API 额外校验 Host 为
 * 127.0.0.1:port 且无 Origin/sec-fetch-site 跨站特征（isTrustedApiRequest 语义）。
 */
function serveFakeDsh(): Promise<FakeDsh> {
  return new Promise((resolve) => {
    const token = 'TOKEN123';
    const sessions = new Set<string>();
    const requests: FakeDsh['requests'] = [];
    const server = http.createServer((req, res) => {
      requests.push({ url: req.url ?? '', headers: req.headers });
      const url = new URL(req.url ?? '/', 'http://dsh.invalid');
      if (url.pathname === '/') {
        // 令牌交换：有效令牌 → 303 + 签发会话 Cookie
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
        // 首页：需会话 Cookie
        if (sessions.has(sessionValue(req.headers.cookie))) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(DSH_HTML);
          return;
        }
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('dsh web authentication required');
        return;
      }
      // API 路由：需会话 Cookie + Host 围栏通过（origin/sec-fetch-site 已被代理剥离）
      if (sessions.has(sessionValue(req.headers.cookie))) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(401);
      res.end('unauthorized');
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        token,
        requests,
        revokeSessions: () => sessions.clear(),
        close: () => new Promise((r) => {
          server.closeAllConnections?.(); // 兜底：释放 keep-alive/升级残留连接，避免 close 等待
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

/** WebSocket 握手 accept 值（RFC 6455） */
function wsAccept(key: string): string {
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

/**
 * 最小 WS 回显服务端（挂在 fake dsh 的 upgrade 上）：校验会话 Cookie + Host + 无 Origin，
 * 接受升级后回显客户端文本帧（只处理 len<126 的掩码帧），正确响应 close 帧（opcode 8）。
 */
function attachWsEcho(server: http.Server, dsh: FakeDsh): void {
  server.on('upgrade', (req, socket, head) => {
    dsh.requests.push({ url: req.url ?? '', headers: req.headers });
    // 升级 socket 为 allowHalfOpen：对端 FIN（end）时主动关闭，避免测试收尾挂起
    socket.on('error', () => undefined);
    socket.on('end', () => { try { socket.destroy(); } catch { /* ignore */ } });
    // 鉴权：与 dsh 语义一致（会话 Cookie + Host 围栏 + 剥离 Origin）
    if (!sessionValue(req.headers.cookie) || req.headers.host !== `127.0.0.1:${dsh.port}` || req.headers.origin !== undefined) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 11\r\n\r\nunauthorized');
      return;
    }
    const key = String(req.headers['sec-websocket-key'] ?? '');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
    );
    if (head.length > 0) socket.write(head);
    echoFrames(socket);
  });
}

/** 最小 WS 帧回显：文本帧回显、close 帧回应并关闭；只处理单个帧（FIN=1, masked, len<126） */
function echoFrames(socket: Duplex): void {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const len = buffer[1] & 0x7f;
      if (len >= 126) return; // 测试只发小消息
      const masked = (buffer[1] & 0x80) !== 0;
      const maskLen = masked ? 4 : 0;
      if (buffer.length < 2 + maskLen + len) return;
      const mask = masked ? buffer.subarray(2, 6) : null;
      const payload = buffer.subarray(2 + maskLen, 2 + maskLen + len).map((b, i) => (mask ? b ^ mask[i % 4] : b));
      buffer = buffer.subarray(2 + maskLen + len);
      if (opcode === 0x8) {
        // close 帧：回应 close 并关闭（服务端帧无掩码）
        socket.write(Buffer.from([0x88, len, ...payload]));
        socket.end();
        return;
      }
      // 回显：服务端帧无掩码
      socket.write(Buffer.from([0x81, len, ...payload]));
    }
  });
}

test('启动后：无 Cookie 客户端经代理可访问首页（200 + DSH 标记）', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const res = await fetch(proxy.url, { redirect: 'manual' });
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes('__DSH_BOOT__'));
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('IPv6 [::1] 目标：令牌交换与转发成功（::1 不可用时跳过）', async (t) => {
  // 回归：target.host 为 '[::1]' 时，令牌交换（directHttpGet）与转发（http.request）
  // 的 hostname 都不能带方括号，否则 ENOTFOUND → start() 抛错 / 转发 502。
  let sessionIssued = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid');
    if (url.searchParams.get('token') === 'TOKEN123') {
      sessionIssued = true;
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-ipv6=S1; Path=/' });
      res.end();
      return;
    }
    if (sessionIssued && String(req.headers.cookie ?? '').includes('dsh-auth-ipv6=S1')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(DSH_HTML);
      return;
    }
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('dsh web authentication required');
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '::1', () => resolve());
    });
  } catch {
    t.skip('当前环境不支持 IPv6 ::1');
    return;
  }
  const port = (server.address() as AddressInfo).port;
  const proxy = new DshProxy({ target: { host: '[::1]', port }, token: 'TOKEN123' });
  try {
    await proxy.start();
    const res = await fetch(proxy.url);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes('__DSH_BOOT__'));
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    });
  }
});

test('转发：注入会话 Cookie、Host 改写为 dsh、剥离 Origin/sec-fetch-site', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    // 带跨站特征的请求（模拟 webview 场景）
    const res = await fetch(proxy.url + 'api/rpc', {
      method: 'POST',
      headers: { 'origin': 'http://127.0.0.1:' + new URL(proxy.url).port, 'sec-fetch-site': 'cross-site' },
      body: '{"x":1}',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    const forwarded = dsh.requests.find((r) => r.url === '/api/rpc');
    assert.ok(forwarded, '请求应转发到 dsh');
    assert.equal(forwarded.headers['host'], `127.0.0.1:${dsh.port}`, 'Host 应改写为 dsh 地址');
    assert.ok(forwarded.headers['cookie']?.includes('dsh-auth-test='), '应注入会话 Cookie');
    assert.equal(forwarded.headers['origin'], undefined, '应剥离 Origin（否则被 Host/Origin 围栏拒绝）');
    assert.equal(forwarded.headers['sec-fetch-site'], undefined, '应剥离 sec-fetch-site');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('会话失效（401）：自动重新交换并重试成功', async () => {
  const dsh = await serveFakeDsh();
  const logs: string[] = [];
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, log: (l) => logs.push(l) });
  try {
    await proxy.start();
    // 首次访问正常
    assert.equal((await fetch(proxy.url)).status, 200);
    // 服务端撤销全部会话（模拟 dsh 重启/令牌轮换）→ 代理应重新交换后重试
    dsh.revokeSessions();
    const res = await fetch(proxy.url);
    assert.equal(res.status, 200, '401 后应自动重新交换会话并重试成功');
    assert.ok((await res.text()).includes('__DSH_BOOT__'));
    assert.ok(logs.some((l) => l.includes('重新交换')));
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('响应剥离 Set-Cookie：webview 不接收、不误解', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const res = await fetch(proxy.url + 'api/rpc', { method: 'POST', body: '{}' });
    assert.equal(res.headers.get('set-cookie'), null);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('令牌错误：交换失败，start() 抛错（调用方回退直连）', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: 'WRONG-TOKEN' });
  try {
    await assert.rejects(() => proxy.start(), /token exchange failed/);
    assert.equal(proxy.listeningPort, 0);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('无令牌且无预置 Cookie：start() 抛错（无凭据可建会话）', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port } });
  try {
    await assert.rejects(() => proxy.start(), /token exchange failed/);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('预置会话 Cookie 启动：跳过令牌交换（令牌错误也不交换），直接以 Cookie 注入访问', async () => {
  const dsh = await serveFakeDsh();
  // 先手动完成一次令牌交换拿会话 Cookie（模拟上一窗口持久化的凭据）
  const ex = await fetch(`http://127.0.0.1:${dsh.port}/?token=${dsh.token}`, { redirect: 'manual' });
  const cookie = ex.headers.getSetCookie().find((c) => c.startsWith('dsh-auth-'))!.split(';')[0];
  // 故意给错误令牌：若 start() 仍尝试交换必然失败 → 证明预置 Cookie 跳过了交换
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: 'WRONG-TOKEN', initialCookie: cookie });
  try {
    await proxy.start();
    assert.equal(proxy.sessionCookie, cookie, '会话应为预置 Cookie');
    const res = await fetch(proxy.url);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes('__DSH_BOOT__'));
    const forwarded = dsh.requests.find((r) => r.url === '/');
    assert.ok(forwarded?.headers['cookie']?.includes('dsh-auth-test='), '应注入预置会话 Cookie');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('预置 Cookie 失效且无令牌：401 后降级 502，不发起无效交换（不死循环）', async () => {
  const dsh = await serveFakeDsh();
  const logs: string[] = [];
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, initialCookie: 'dsh-auth-test=STALE', log: (l) => logs.push(l) });
  try {
    await proxy.start();
    const res = await fetch(proxy.url);
    assert.equal(res.status, 502, '上游 401 且无法重新交换 → 降级 502');
    assert.ok(logs.some((l) => l.includes('无访问令牌')), '应记日志说明无法重新交换');
    // 请求有界：上游只收到 1 次转发（exchange 因无令牌直接短路，不发请求）
    assert.equal(dsh.requests.filter((r) => r.url === '/').length, 1);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('stop() 后端口关闭', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  await proxy.start();
  const url = proxy.url;
  assert.equal((await fetch(url)).status, 200);
  await proxy.stop();
  await assert.rejects(() => fetch(url), /fetch failed|ECONNREFUSED/);
  await dsh.close();
});

test('HTML 注入：text/html 首页被注入 restore.js script 标签', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const res = await fetch(proxy.url, { redirect: 'manual' });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('<script src="/__dsh_vscode/restore.js"></script>'), 'HTML 首页应包含 restore.js 注入标签');
    assert.ok(body.includes('__DSH_BOOT__'), '原始 DSH 内容应保留');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('虚拟路径：/__dsh_vscode/restore.js 返回 JS（含快照写入逻辑）', async () => {
  const dsh = await serveFakeDsh();
  const snapshot: Record<string, string> = { 'dsh.forge-viewed.v1.abc': 'true' };
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, storageSnapshotGetter: () => snapshot });
  try {
    await proxy.start();
    const proxyPort = new URL(proxy.url).port;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/__dsh_vscode/restore.js`);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type')?.includes('application/javascript'), '应为 JS MIME 类型');
    const body = await res.text();
    assert.ok(body.includes('dsh.forge-viewed.v1.'), '应包含 localStorage 键前缀');
    assert.ok(body.includes('dsh.forge-viewed.v1.abc'), '应包含快照中的键');
    assert.ok(body.includes('storageSync'), '应包含 postMessage storageSync 逻辑');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('虚拟路径：未知路径返回 404', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const proxyPort = new URL(proxy.url).port;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/__dsh_vscode/nonexistent.js`);
    assert.equal(res.status, 404);
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('无 storageSnapshotGetter 时 restore.js 生成空快照（IIFE 不写入任何键）', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const proxyPort = new URL(proxy.url).port;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/__dsh_vscode/restore.js`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('snapshot = {}'), '无快照时 IIFE 内 snapshot 应为空对象');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('restore.js 包含过期键清理逻辑（删除不在快照中的 dsh.forge-viewed.v1.* 键）', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, storageSnapshotGetter: () => ({ 'dsh.forge-viewed.v1.kept': '1' }) });
  try {
    await proxy.start();
    const proxyPort = new URL(proxy.url).port;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/__dsh_vscode/restore.js`);
    const body = await res.text();
    assert.ok(body.includes('removeItem'), '应包含清理过期键的 removeItem 调用');
    assert.ok(body.includes('!Object.prototype.hasOwnProperty.call(snapshot, ek)'), '应检查键不在快照中才删除');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('storageSnapshotGetter 每次请求取最新快照（getter 动态更新）', async () => {
  const dsh = await serveFakeDsh();
  let counter = 0;
  const getter = () => ({ ['dsh.forge-viewed.v1.key' + counter]: 'val' });
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token, storageSnapshotGetter: getter });
  try {
    await proxy.start();
    const proxyPort = new URL(proxy.url).port;
    const res1 = await fetch(`http://127.0.0.1:${proxyPort}/__dsh_vscode/restore.js`);
    const body1 = await res1.text();
    assert.ok(body1.includes('dsh.forge-viewed.v1.key0'), '第一次请求应包含 key0');
    counter = 1;
    const res2 = await fetch(`http://127.0.0.1:${proxyPort}/__dsh_vscode/restore.js`);
    const body2 = await res2.text();
    assert.ok(body2.includes('dsh.forge-viewed.v1.key1'), '第二次请求应包含 key1（getter 动态更新）');
    assert.ok(!body2.includes('dsh.forge-viewed.v1.key0'), '第二次请求不应包含旧 key0');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('非 HTML 响应不注入（JSON API 响应透传）', async () => {
  const dsh = await serveFakeDsh();
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const res = await fetch(proxy.url + 'api/rpc', { method: 'POST', body: '{}' });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(!body.includes('__dsh_vscode'), 'JSON 响应不应被注入');
    assert.deepEqual(JSON.parse(body), { ok: true });
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('WebSocket 升级转发：无 Cookie 客户端经代理握手成功并收发帧（DSH 实时通道场景）', async () => {
  const dsh = await serveFakeDsh();
  attachWsEcho(dsh.server, dsh);
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const wsUrl = `ws://127.0.0.1:${new URL(proxy.url).port}/api/remote.mux`;
    const ws = new WebSocket(wsUrl);
    const opened = await new Promise<boolean>((resolve, reject) => {
      ws.onopen = () => resolve(true);
      ws.onerror = () => reject(new Error('ws open failed'));
    });
    assert.equal(opened, true, '经代理的 WS 握手应成功');
    const echoed = new Promise<string>((resolve) => {
      ws.onmessage = (e) => resolve(String(e.data));
    });
    ws.send('ping-stream');
    assert.equal(await echoed, 'ping-stream', '帧应经代理双向透传');
    // 等待 close 握手完成（代理需正确透传 close 帧），再收尾
    ws.close();
    await new Promise<void>((resolve) => {
      ws.onclose = () => resolve();
      setTimeout(resolve, 3000); // 兜底：3 秒内未完成也继续
    });
    // 断言上游收到的 upgrade 请求：注入 Cookie、Host 改写、剥离 Origin
    const upgradeReq = dsh.requests.find((r) => r.url === '/api/remote.mux');
    assert.ok(upgradeReq, 'upgrade 应转发到 dsh');
    assert.ok(upgradeReq.headers['cookie']?.includes('dsh-auth-test='), '应注入会话 Cookie');
    assert.equal(upgradeReq.headers['host'], `127.0.0.1:${dsh.port}`, 'Host 应改写为 dsh 地址');
    assert.equal(upgradeReq.headers['origin'], undefined, '应剥离 Origin（否则 WS 升级被围栏拒绝）');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

/**
 * 最小 WS 冲突服务端：前 conflicts 次升级返回 409（模拟 DSH 单 peer 单 mux 仍有旧连接），
 * 之后正常 101 + 回显。返回 attempts 计数供断言代理是否真的重试。
 */
function attachWsConflictThenEcho(
  server: http.Server,
  dsh: FakeDsh,
  conflicts: number,
): { attempts: number } {
  const state = { attempts: 0 };
  server.on('upgrade', (req, socket) => {
    dsh.requests.push({ url: req.url ?? '', headers: req.headers });
    socket.on('error', () => undefined);
    socket.on('end', () => { try { socket.destroy(); } catch { /* ignore */ } });
    state.attempts += 1;
    if (
      !sessionValue(req.headers.cookie) ||
      req.headers.host !== `127.0.0.1:${dsh.port}` ||
      req.headers.origin !== undefined
    ) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    if (state.attempts <= conflicts) {
      socket.end('HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const key = String(req.headers['sec-websocket-key'] ?? '');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
    );
    echoFrames(socket);
  });
  return state;
}

test('原生 WS 升级 409：短暂冲突后自动退避重试成功（101 正常转发）', async () => {
  const dsh = await serveFakeDsh();
  const state = attachWsConflictThenEcho(dsh.server, dsh, 2);
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const wsUrl = `ws://127.0.0.1:${new URL(proxy.url).port}/api/remote.mux`;
    const ws = new WebSocket(wsUrl);
    const opened = await new Promise<boolean>((resolve, reject) => {
      ws.onopen = () => resolve(true);
      ws.onerror = () => reject(new Error('ws open failed'));
    });
    assert.equal(opened, true, '409 重试后应握手成功');
    assert.equal(state.attempts, 3, '原始 1 次 + 2 次重试 = 3 次升级');
    const echoed = new Promise<string>((resolve) => {
      ws.onmessage = (e) => resolve(String(e.data));
    });
    ws.send('after-409');
    assert.equal(await echoed, 'after-409', '成功升级后帧转发正常');
    ws.close();
    await new Promise<void>((resolve) => {
      ws.onclose = () => resolve();
      setTimeout(resolve, 3000);
    });
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('原生 WS 升级 409：重试用尽后返回 409（有限次数，不无限重试）', async () => {
  const dsh = await serveFakeDsh();
  const state = attachWsConflictThenEcho(dsh.server, dsh, Number.MAX_SAFE_INTEGER);
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const wsUrl = `ws://127.0.0.1:${new URL(proxy.url).port}/api/remote.mux`;
    const ws = new WebSocket(wsUrl);
    const failed = await new Promise<boolean>((resolve) => {
      ws.onopen = () => resolve(false);
      ws.onerror = () => resolve(true);
    });
    assert.equal(failed, true, '持续 409 时客户端应失败');
    assert.equal(state.attempts, 4, '原始 1 次 + 最多 3 次重试 = 4 次后停止');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

/** 以原始 http.request 发起 WS 升级（可指定 Origin），返回状态码（101 或错误响应码） */
function rawUpgradeStatus(port: number, origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const key = createHash('sha1').update(String(Math.random())).digest('base64').slice(0, 16);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/remote.mux',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': key,
        'sec-websocket-version': '13',
        ...(origin === undefined ? {} : { origin }),
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

test('原生 WS 升级 Origin 门禁：跨站 Origin 返回 403 且不转发上游', async () => {
  const dsh = await serveFakeDsh();
  attachWsEcho(dsh.server, dsh);
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const port = Number(new URL(proxy.url).port);
    const status = await rawUpgradeStatus(port, 'http://evil.example');
    assert.equal(status, 403, '跨站 Origin 应被拒绝');
    assert.equal(
      dsh.requests.filter((r) => r.url === '/api/remote.mux').length,
      0,
      '被拒绝的升级不应转发到 DSH',
    );
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('原生 WS 升级 Origin 门禁：本代理 Origin / 缺省 Origin 放行', async () => {
  const dsh = await serveFakeDsh();
  attachWsEcho(dsh.server, dsh);
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: dsh.port }, token: dsh.token });
  try {
    await proxy.start();
    const port = Number(new URL(proxy.url).port);
    assert.equal(await rawUpgradeStatus(port, `http://127.0.0.1:${port}`), 101, '同源 Origin 应放行');
    assert.equal(await rawUpgradeStatus(port, `http://localhost:${port}`), 101, 'localhost 同端口应放行');
    assert.equal(await rawUpgradeStatus(port), 101, '缺省 Origin（自连/非浏览器客户端）应放行');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

// —— T-C：exchange 超时/错误分类/可重试 + 预置 Cookie 快路径 ——

function serveScriptedExchange(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ port: number; close: () => Promise<void>; closedRequests: () => number }> {
  return new Promise((resolve) => {
    let closed = 0;
    const server = http.createServer((req, res) => {
      req.on('close', () => { closed += 1; });
      handler(req, res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        closedRequests: () => closed,
        close: () => new Promise((r) => {
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      });
    });
  });
}

test('exchange 超时：按 exchangeTimeoutMs 主动销毁请求并返回可重试 timeout 错误', async () => {
  const srv = await serveScriptedExchange(() => { /* 永不响应，触发超时 */ });
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: srv.port }, token: 'TOKEN123', exchangeTimeoutMs: 50 });
  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => proxy.start(),
      (err: unknown) => {
        assert.ok(err instanceof ProxyExchangeError);
        assert.equal(err.code, 'timeout');
        assert.equal(err.retryable, true);
        assert.match(err.message, /token exchange failed/);
        return true;
      },
    );
    assert.ok(Date.now() - startedAt < 2000, '应按配置的短超时快速失败');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(srv.closedRequests() >= 1, '超时后应销毁挂起的交换请求');
    assert.equal(proxy.exchangeError?.code, 'timeout');
  } finally {
    await proxy.stop();
    await srv.close();
  }
});

test('exchange 401：返回 unauthorized 可重试错误并可进行下一次交换', async () => {
  let calls = 0;
  const srv = await serveScriptedExchange((req, res) => {
    calls += 1;
    const url = new URL(req.url ?? '/', 'http://dsh.invalid');
    if (url.searchParams.get('token') === 'GOOD') {
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-test=S1; Path=/; HttpOnly; SameSite=Strict' });
      res.end();
      return;
    }
    res.writeHead(401);
    res.end('bad token');
  });
  try {
    const bad = new DshProxy({ target: { host: '127.0.0.1', port: srv.port }, token: 'BAD', exchangeTimeoutMs: 500 });
    await assert.rejects(() => bad.start(), (err: unknown) => {
      assert.ok(err instanceof ProxyExchangeError);
      assert.equal(err.code, 'unauthorized');
      assert.equal(err.status, 401);
      assert.equal(err.retryable, true);
      return true;
    });
    assert.equal(bad.exchangeError?.code, 'unauthorized');
    await bad.stop();
    assert.equal(calls, 1);
    const good = new DshProxy({ target: { host: '127.0.0.1', port: srv.port }, token: 'GOOD', exchangeTimeoutMs: 500 });
    await good.start();
    assert.equal(good.exchangeError, null, '成功后应清空最近交换错误');
    await good.stop();
  } finally {
    await srv.close();
  }
});

test('exchange 非 303：返回 http 可重试错误；303 缺会话 Cookie：返回 no_cookie', async () => {
  const bad = await serveScriptedExchange((_req, res) => {
    res.writeHead(500);
    res.end('boom');
  });
  try {
    const proxy = new DshProxy({ target: { host: '127.0.0.1', port: bad.port }, token: 'T', exchangeTimeoutMs: 500 });
    await assert.rejects(() => proxy.start(), (err: unknown) => {
      assert.ok(err instanceof ProxyExchangeError);
      assert.equal(err.code, 'http');
      assert.equal(err.status, 500);
      assert.equal(err.retryable, true);
      return true;
    });
    await proxy.stop();
  } finally {
    await bad.close();
  }
  const noCookie = await serveScriptedExchange((_req, res) => {
    res.writeHead(303, { location: '/' });
    res.end();
  });
  try {
    const proxy = new DshProxy({ target: { host: '127.0.0.1', port: noCookie.port }, token: 'T', exchangeTimeoutMs: 500 });
    await assert.rejects(() => proxy.start(), (err: unknown) => {
      assert.ok(err instanceof ProxyExchangeError);
      assert.equal(err.code, 'no_cookie');
      assert.equal(err.retryable, true);
      return true;
    });
    await proxy.stop();
  } finally {
    await noCookie.close();
  }
});

test('exchange 默认超时常量为 5000ms；预置 Cookie 快路径不发起任何交换请求', async () => {
  assert.equal(DEFAULT_EXCHANGE_TIMEOUT_MS, 5000);
  let hits = 0;
  const srv = await serveScriptedExchange(() => { hits += 1; });
  const proxy = new DshProxy({ target: { host: '127.0.0.1', port: srv.port }, token: '', initialCookie: 'dsh-auth-test=SESSION-1' });
  try {
    await proxy.start();
    assert.equal(hits, 0, '预置 Cookie 模式不得发起令牌交换');
    assert.equal(proxy.sessionCookie, 'dsh-auth-test=SESSION-1');
  } finally {
    await proxy.stop();
    await srv.close();
  }
});

test('预置 Cookie 真实语义：start 跳过交换直接成功；转发 401 自动用令牌刷新并通知 onCookieRefreshed', async () => {
  const dsh = await serveFakeDsh();
  // 预置一个已失效 Cookie（真实 dsh 重启后旧会话即失效）；token 仍有效
  const staleCookie = 'dsh-auth-test=STALE-SESSION';
  const refreshed: string[] = [];
  const proxy = new DshProxy({
    target: { host: '127.0.0.1', port: dsh.port },
    token: dsh.token,
    initialCookie: staleCookie,
    onCookieRefreshed: (c) => { refreshed.push(c); },
  });
  try {
    await proxy.start();
    assert.equal(proxy.sessionCookie, staleCookie, 'start(initialCookie) 应直接采用预置 Cookie，不发起交换');
    assert.equal(dsh.requests.filter((r) => r.url.includes('token=')).length, 0, 'start 不得发起令牌交换');
    assert.equal(refreshed.length, 0, 'start 未交换不应触发刷新回调');
    // 转发请求：上游对旧 Cookie 返回 401 → forward 内部 exchange 拿到新 Cookie 并重试成功
    const res = await fetch(proxy.url + 'api/rpc', { method: 'POST', body: '{}' });
    assert.equal(res.status, 200, '401 后应自动重新交换并重试成功');
    assert.notEqual(proxy.sessionCookie, staleCookie, '代理内存 Cookie 应刷新为新会话');
    assert.equal(refreshed.length, 1, '刷新成功后应通知一次 onCookieRefreshed');
    assert.equal(refreshed[0], proxy.sessionCookie, '回调应收到刷新后的 Cookie 值');
    assert.ok(refreshed[0].startsWith('dsh-auth-'));
    assert.equal(dsh.requests.filter((r) => r.url.includes('token=')).length, 1, '401 后应发起一次令牌交换');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});

test('onCookieRefreshed 抛出同步/异步异常：仅记日志、不影响 start 与转发', async () => {
  const dsh = await serveFakeDsh();
  const logs: string[] = [];
  let calls = 0;
  const proxy = new DshProxy({
    target: { host: '127.0.0.1', port: dsh.port },
    token: dsh.token,
    log: (l) => logs.push(l),
    onCookieRefreshed: () => {
      calls += 1;
      if (calls === 1) throw new Error('sync callback boom');
      return Promise.reject(new Error('async callback boom'));
    },
  });
  try {
    await proxy.start();
    const res = await fetch(proxy.url);
    assert.equal(res.status, 200, '回调异常不得阻断代理启动与转发');
    dsh.revokeSessions();
    const res2 = await fetch(proxy.url);
    assert.equal(res2.status, 200, '刷新回调异步拒绝也不得阻断 401 自愈转发');
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(logs.some((l) => l.includes('会话 Cookie 刷新回调失败')), '回调异常应记录日志而非抛出');
  } finally {
    await proxy.stop();
    await dsh.close();
  }
});
