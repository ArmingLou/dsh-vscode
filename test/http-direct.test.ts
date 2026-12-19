// test/http-direct.test.ts — 直连 HTTP（绕过代理环境）单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { directHttpGet } from '../src/service/http-direct';

/** 启动本地 HTTP 服务器并返回 { server, port } */
async function serve(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const port = (server.address() as AddressInfo).port;
  return { server, port };
}

/** 占一个端口后立即释放，返回该「当前无人监听」的端口号 */
async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((res) => srv.close(() => res()));
  return port;
}

test('directHttpGet：空端口直连失败（ECONNREFUSED），不受全局 fetch 劫持影响', async () => {
  const port = await freePort();
  const originalFetch = globalThis.fetch;
  // 模拟 Bun 受 HTTP_PROXY 影响后的全局 fetch：任何请求都返回代理的 502
  globalThis.fetch = (async () => new Response('proxy bad gateway', { status: 502 })) as typeof fetch;
  try {
    await assert.rejects(
      () => directHttpGet(`http://127.0.0.1:${String(port)}/`, { timeoutMs: 1000 }),
      (err: unknown) => err instanceof Error && /ECONNREFUSED/.test(String((err as NodeJS.ErrnoException).code ?? err.message)),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('directHttpGet：200 响应体、Location 与多条 Set-Cookie', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'set-cookie': ['a=1; Path=/', 'dsh-auth-x=y; Path=/'],
      'location': './',
    });
    res.end('<html>__DSH_BOOT__</html>');
  });
  try {
    const res = await directHttpGet(`http://127.0.0.1:${String(port)}/`);
    assert.equal(res.status, 200);
    assert.equal(res.body, '<html>__DSH_BOOT__</html>');
    assert.equal(res.location, './');
    assert.deepEqual(res.setCookies, ['a=1; Path=/', 'dsh-auth-x=y; Path=/']);
  } finally {
    server.close();
  }
});

test('directHttpGet：不跟随重定向（返回原始 303 与 Location）', async () => {
  const { server, port } = await serve((req, res) => {
    if (req.url?.startsWith('/?token=')) {
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-1=2; Path=/' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('__DSH_BOOT__');
  });
  try {
    const res = await directHttpGet(`http://127.0.0.1:${String(port)}/?token=T`);
    assert.equal(res.status, 303);
    assert.equal(res.location, '/');
    assert.equal(res.body, '');
  } finally {
    server.close();
  }
});

test('directHttpGet：超时（连接挂起）会 reject 且不泄漏定时器', async () => {
  const srv = net.createServer(() => {
    /* 接受连接但永不响应 */
  });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  const port = (srv.address() as AddressInfo).port;
  const started = Date.now();
  try {
    await assert.rejects(
      () => directHttpGet(`http://127.0.0.1:${String(port)}/`, { timeoutMs: 150 }),
      /timeout/,
    );
    assert.ok(Date.now() - started < 2000, '应在超时附近返回');
  } finally {
    srv.close();
  }
});

test('directHttpGet：非法协议立即 reject', async () => {
  await assert.rejects(() => directHttpGet('ftp://127.0.0.1:1/'), /unsupported protocol/);
});

test('directHttpGet：响应体超过 maxBodyBytes 时截断并标记', async () => {
  const big = 'x'.repeat(4096);
  const { server, port } = await serve((_req, res) => {
    res.on('error', () => {
      /* 客户端截断后主动销毁连接，忽略写错误 */
    });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(big);
  });
  try {
    const res = await directHttpGet(`http://127.0.0.1:${String(port)}/`, { maxBodyBytes: 1024 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 1024);
    assert.equal(res.bodyTruncated, true);
  } finally {
    server.close();
  }
});

test('directHttpGet：Content-Length 截断（响应体少于声明）→ reject', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' });
    res.write('short');
    // 故意提前结束连接，模拟上游中断
    setImmediate(() => res.socket?.destroy());
  });
  try {
    await assert.rejects(() => directHttpGet(`http://127.0.0.1:${String(port)}/`, { timeoutMs: 2000 }));
  } finally {
    server.close();
  }
});

test('directHttpGet：子进程真实注入代理 env 后仍直连（代理命中 0）', async () => {
  // 进程内改 process.env 在 Bun 1.3.6 会因启动时快照而假通过；
  // 这里用 child_process.spawn 在启动前注入代理 env，确保验证的是真实运行时行为。
  const { server, port } = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('direct-ok');
  });
  const script = path.join(__dirname, 'support', 'direct-get-cli.js');
  const deadProxy = 'http://127.0.0.1:1';
  try {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [script, `http://127.0.0.1:${String(port)}/`], {
        env: {
          ...process.env,
          HTTP_PROXY: deadProxy,
          HTTPS_PROXY: deadProxy,
          ALL_PROXY: deadProxy,
          http_proxy: deadProxy,
          https_proxy: deadProxy,
          all_proxy: deadProxy,
          NO_PROXY: '',
          no_proxy: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`子进程超时：${stderr}`));
      }, 10000);
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`子进程退出码 ${String(code)}：${stderr}`));
        else resolve(stdout);
      });
    });
    const parsed = JSON.parse(out) as { status?: number; body?: string; error?: string };
    assert.equal(parsed.error, undefined, `不应走代理而失败：${String(parsed.error)}`);
    assert.equal(parsed.status, 200);
    assert.equal(parsed.body, 'direct-ok');
  } finally {
    server.close();
  }
});
