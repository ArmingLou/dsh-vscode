// src/service/proxy.ts — 面板嵌入代理：让 VS Code webview（无 Cookie 环境）也能访问新版 dsh
// 纯模块：不依赖 vscode；HTTP 转发用 node:http，可单测。
//
// 背景（新版 dsh 0.1.2-alpha.2+ 的动态令牌鉴权）：
//   dsh 每次启动生成随机进程令牌，浏览器访问需先 GET /?token=X 完成 303 令牌交换，
//   拿到 HttpOnly + SameSite=Strict 会话 Cookie 后，所有请求（首页/API/RPC）都必须带它。
//   VS Code webview 的 iframe 是跨站子框架：SameSite=Strict Cookie 永远不会被回传，
//   且 webview 会话本身不持久化 Cookie —— 直接嵌入带令牌的 URL 会在 303 重定向后拿到 401。
// 方案：
//   扩展宿主内启动一个本地反向代理，代理自己完成令牌交换并持有会话 Cookie，
//   把 webview 的每个请求注入 Cookie 后转发给 dsh；同时剥离 Origin/sec-fetch-site
//   并改写 Host，通过 dsh 的 Host/Origin 围栏（isTrustedApiRequest）。
//   webview 只面对代理：无重定向、无 Set-Cookie、全程 200，完全不依赖浏览器 Cookie。

import { createServer, request as httpRequest, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WsTunnel, WsDialError, type WsDialResult } from './ws-tunnel';
import { directHttpGet, normalizeRequestHostname } from './http-direct';
import { WS_SHIM_JS, isWsTransport, type WsTransport } from './ws-shim';

/** 转发目标（dsh 服务地址） */
export interface DshProxyTarget {
  host: string;
  port: number;
}

/** 代理配置 */
export interface DshProxyOptions {
  target: DshProxyTarget;
  /**
   * 进程访问令牌（用于令牌交换，换取会话 Cookie）。
   * 复用已有会话（initialCookie）时可不传；缺失时无法重新交换（401 自愈降级）。
   */
  token?: string;
  /**
   * 预置会话 Cookie（name=value；复用外来实例场景）：提供时 start() 跳过令牌交换直接注入。
   * 来源为上层持久化的上次会话凭据（dsh 的 Cookie 由机器级持久 secret 签名，跨重启有效）。
   */
  initialCookie?: string;
  /**
   * 代理监听端口：>0 固定端口（EADDRINUSE 时自动回退随机端口），0=随机（旧行为）。
   * 固定端口让 iframe origin 在重连/重启后稳定，保留 localStorage 状态。
   */
  proxyPort?: number;
  /**
   * 持久化的 localStorage 快照 getter（返回 dsh.forge-viewed.v1.* 键值对）。
   * 代理在每次生成 restore.js 时调用 getter 取最新快照，
   * 避免启动时快照被固化导致已删除的标记在 iframe 重载后"复活"。
   */
  storageSnapshotGetter?: () => Record<string, string>;
  /**
   * WebSocket-over-HTTP 隧道参数（RSCode/WebKit 下绕开 mixed content 拦截）：
   * holdMs 为长轮询最长挂起时间，idleMs 为无活动会话回收时间。仅测试/调优用，默认可不传。
   */
  wsHoldMs?: number;
  wsIdleMs?: number;
  /** 隧道单个 HTTP 请求体上限（默认 8MB） */
  wsMaxBodyBytes?: number;
  /** 隧道 self-upgrade 连接超时毫秒（默认 8000；Bun 下 upgrade 可能不触发，必须有兜底） */
  wsDialTimeoutMs?: number;
  /**
   * 页面 WebSocket 传输方式（dsh.wsTransport）：auto（默认）/ native（强制原生）/ tunnel（强制隧道）。
   * 注入到页面 HTML 的 window.__DSH_WS_TRANSPORT__，由 ws-shim 据此决策；非法值回落 auto。
   */
  wsTransport?: WsTransport;
  /**
   * 令牌交换单次请求超时毫秒（默认 5000）。超时会主动销毁请求并返回可重试错误，
   * 由上层 ensureProxy 退避重试直至连接窗口截止。
   */
  exchangeTimeoutMs?: number;
  /**
   * 会话 Cookie 刷新通知（start 交换、setToken、转发 401 自动重新交换成功后调用）：
   * 上层管理器据此重新持久化最新 Cookie，避免持久化值停留在 initialCookie 旧值。
   * 回调异常仅记日志，不影响代理转发；回调不得反向调用代理重建以免循环。
   */
  onCookieRefreshed?: (cookie: string) => void | Promise<void>;
  log?: (line: string) => void;
}

/** 令牌交换默认超时（毫秒） */
export const DEFAULT_EXCHANGE_TIMEOUT_MS = 5000;

/** 令牌交换失败分类：均可由上层退避重试 */
export type ProxyExchangeErrorCode = 'no_token' | 'timeout' | 'unauthorized' | 'http' | 'no_cookie' | 'network';

/** 令牌交换的可重试错误（携带失败分类与 HTTP 状态，便于上层诊断与策略判断） */
export class ProxyExchangeError extends Error {
  readonly retryable = true;
  readonly code: ProxyExchangeErrorCode;
  readonly status?: number;

  constructor(code: ProxyExchangeErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'ProxyExchangeError';
    this.code = code;
    this.status = status;
  }
}

/** dsh 会话 Cookie 名的稳定前缀（dsh-client-connection 的 COOKIE_PREFIX） */
const DSH_COOKIE_PREFIX = 'dsh-auth-';

/** 不转发给上游的请求头（避免破坏 dsh 的 Host/Origin 围栏与 Node 的连接管理） */
const STRIP_REQUEST_HEADERS = new Set([
  'host', 'origin', 'cookie', 'connection', 'proxy-connection', 'upgrade',
  // transfer-encoding 必须剥离：req.pipe(upstream) 流出的是已解帧的 body，
  // 若原样转发 chunked 头，上游会收到「chunked 头 + 非 chunked 数据」的非法流；
  // Node 的 ClientRequest 会按 content-length（有则）或自身 chunked（无则）重新帧化。
  'transfer-encoding',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user',
  // accept-encoding 剥离：强制上游返回未压缩 HTML，以便代理注入 restore.js 脚本标签。
  // 代理是 localhost-to-localhost，压缩无网络收益；非 HTML 资源虽可压缩但影响极小。
  'accept-encoding',
]);

/** 代理虚拟路径前缀（/__dsh_vscode/*）：不走上游转发，由代理本地生成 */
const VIRTUAL_PATH_PREFIX = '/__dsh_vscode/';

/**
 * 原生 WS 升级遇到上游 409（已有 mux）的重试次数与基础退避（与隧道侧保持一致）。
 * 多窗口若共享同一 peer，后开窗口的 /api/remote.mux 会被上游拒绝为 409——旧连接释放
 * 存在短暂窗口，初试之外最多重试 3 次，退避 100/200/300ms（异步 setTimeout，不阻塞事件循环）。
 */
const UPGRADE_CONFLICT_RETRIES = 3;
const UPGRADE_CONFLICT_BACKOFF_MS = 150;
/** 单次原生 upgrade 尝试的上游超时（含 DSH 卡住/无响应） */
const UPGRADE_ATTEMPT_TIMEOUT_MS = 10_000;

/** 不原样回传的响应头（Node 自行管理连接/分块；Set-Cookie 对 webview 无意义且会误导） */
const STRIP_RESPONSE_HEADERS = new Set([
  'set-cookie', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding',
]);

/**
 * 反向代理（供面板 iframe 嵌入）。对外只暴露一个简单接口：
 * start() 完成令牌交换并监听本地端口；url 为面板嵌入地址；
 * 之后每个请求注入会话 Cookie 转发给 dsh，401 时自动重新交换后重试一次。
 */
export class DshProxy {
  private server: ReturnType<typeof createServer> | null = null;
  private port = 0;
  /** 当前会话 Cookie 头值（如 dsh-auth-xxx=yyy；由令牌交换获得） */
  private cookie: string | null = null;
  /**
   * 已升级的 WebSocket 双向管道 socket：upgrade 后已脱离 http server 的连接管理，
   * closeAllConnections 关不掉它们，stop() 前必须显式销毁，否则 server.close() 永久等待。
   */
  private upgradedSockets = new Set<Duplex>();
  /** WebSocket-over-HTTP 隧道（端口确定后创建；stop 时销毁） */
  private tunnel: WsTunnel | null = null;
  /** 最近一次令牌交换失败（诊断用；成功后清空） */
  private lastExchangeError: ProxyExchangeError | null = null;

  constructor(private opts: DshProxyOptions) {}

  /** 最近一次令牌交换失败详情（无失败时为 null） */
  get exchangeError(): ProxyExchangeError | null {
    return this.lastExchangeError;
  }

  /** 安全通知 Cookie 刷新：同步/异步回调异常一律吞掉并记日志，绝不反过来打断代理 */
  private notifyCookieRefreshed(cookie: string): void {
    const cb = this.opts.onCookieRefreshed;
    if (!cb) return;
    try {
      const result = cb(cookie);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((err) => {
          this.opts.log?.(`[proxy] 会话 Cookie 刷新回调失败: ${String(err)}`);
        });
      }
    } catch (err) {
      this.opts.log?.(`[proxy] 会话 Cookie 刷新回调失败: ${String(err)}`);
    }
  }

  /** 面板嵌入地址（无令牌；经本代理注入会话 Cookie） */
  get url(): string {
    return `http://127.0.0.1:${this.port}/`;
  }

  /** 当前监听的端口（未启动时为 0） */
  get listeningPort(): number {
    return this.port;
  }

  /** 当前会话 Cookie（name=value；未建立会话时为 null）——令牌交换成功后供上层持久化复用 */
  get sessionCookie(): string | null {
    return this.cookie;
  }

  /** 令牌交换（或采用预置 Cookie）+ 监听本地端口；交换失败抛错（调用方回退直连并记录日志） */
  async start(): Promise<void> {
    if (this.opts.initialCookie !== undefined) {
      // 预置会话（复用外来实例）：跳过令牌交换，直接以该 Cookie 注入
      this.cookie = this.opts.initialCookie;
    } else {
      const err = await this.exchangeAttempt();
      if (err) {
        this.lastExchangeError = err;
        this.opts.log?.(`[proxy] 令牌交换失败（可重试，${err.code}${err.status !== undefined ? ` HTTP ${err.status}` : ''}）：${err.message}`);
        throw err;
      }
      this.lastExchangeError = null;
    }
    const server = createServer((req, res) => void this.forward(req, res));
    // DSH 前端实时通道（Typert Remote 流）走 WebSocket 升级（/api/remote.mux）：
    // 必须转发 upgrade，否则 Node http server 会直接关闭 socket → 前端「连接异常」。
    server.on('upgrade', (req, socket, head) => void this.forwardUpgrade(req, socket, head));
    const desiredPort = this.opts.proxyPort ?? 0;
    if (desiredPort > 0) {
      // 先尝试固定端口；EADDRINUSE 时回退随机端口
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(desiredPort, '127.0.0.1', () => {
            server.removeListener('error', reject);
            this.server = server;
            this.port = (server.address() as AddressInfo).port;
            resolve();
          });
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EADDRINUSE') {
          this.opts.log?.(`[proxy] 固定端口 ${desiredPort} 已被占用，回退到随机端口`);
          await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
              server.removeListener('error', reject);
              this.server = server;
              this.port = (server.address() as AddressInfo).port;
              resolve();
            });
          });
        } else {
          throw err;
        }
      }
    } else {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          this.server = server;
          this.port = (server.address() as AddressInfo).port;
          resolve();
        });
      });
    }
    // 端口确定后创建隧道路由：上游连接走 self-upgrade，复用 forwardUpgrade 的 Cookie/401 重试逻辑。
    this.tunnel = new WsTunnel((path) => this.dialWsUpgrade(path), {
      log: this.opts.log,
      holdMs: this.opts.wsHoldMs,
      idleMs: this.opts.wsIdleMs,
      maxBodyBytes: this.opts.wsMaxBodyBytes,
      origin: `http://127.0.0.1:${this.port}`,
    });
  }

  /** 停止：立即断开既有连接（含 keep-alive 与已升级的 WebSocket），避免 close() 挂起等待 */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.cookie = null;
    // 只重置运行态端口，不清配置端口（opts.proxyPort 保留供下次 start 使用）
    this.port = 0;
    this.tunnel?.dispose();
    this.tunnel = null;
    for (const s of this.upgradedSockets) s.destroy();
    this.upgradedSockets.clear();
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** 令牌变更（重启后新进程新令牌）：重新交换会话 Cookie */
  async setToken(token: string): Promise<void> {
    this.opts.token = token;
    const err = await this.exchangeAttempt();
    if (err) {
      this.lastExchangeError = err;
      this.opts.log?.(`[proxy] 令牌重新交换失败（可重试，${err.code}${err.status !== undefined ? ` HTTP ${err.status}` : ''}）：${err.message}`);
      throw new ProxyExchangeError(err.code, 'dsh proxy: token re-exchange failed', err.status);
    }
    this.lastExchangeError = null;
  }

  /** 按配置读取交换超时（非法值回落默认 5000ms） */
  private exchangeTimeoutMs(): number {
    const configured = this.opts.exchangeTimeoutMs;
    if (configured !== undefined && Number.isFinite(configured) && configured > 0) return configured;
    return DEFAULT_EXCHANGE_TIMEOUT_MS;
  }

  /**
   * 令牌交换：GET /?token=X → 303 Location:/ + Set-Cookie: dsh-auth-*。
   * 该 303 只在令牌有效时发出；Set-Cookie 即会话凭据（HttpOnly，仅本代理持有）。
   * 成功返回 null；失败返回可重试错误（携带分类/HTTP 状态/最近错误），由上层退避重试。
   */
  private async exchangeAttempt(): Promise<ProxyExchangeError | null> {
    if (!this.opts.token) {
      this.opts.log?.('[proxy] 无访问令牌（复用外来实例会话），无法重新交换会话 Cookie');
      return new ProxyExchangeError('no_token', 'dsh proxy: token exchange failed (no token)');
    }
    const { host, port } = this.opts.target;
    const url = `http://${host}:${port}/?token=${encodeURIComponent(this.opts.token)}`;
    const timeoutMs = this.exchangeTimeoutMs();
    try {
      // 直连而非全局 fetch：RSCode(Bun) 的 fetch 受代理 env 影响，回环请求会被代理劫持。
      const res = await directHttpGet(url, { timeoutMs });
      if (res.status !== 303) {
        const code: ProxyExchangeErrorCode = res.status === 401 ? 'unauthorized' : 'http';
        return new ProxyExchangeError(code, `dsh proxy: token exchange failed (expected 303 + dsh-auth cookie, got HTTP ${res.status})`, res.status);
      }
      const session = res.setCookies.find((c) => c.startsWith(DSH_COOKIE_PREFIX));
      if (session === undefined) {
        return new ProxyExchangeError('no_cookie', 'dsh proxy: token exchange failed (missing dsh-auth cookie)', res.status);
      }
      const nextCookie = session.split(';')[0]; // name=value（去掉 Max-Age/Path 等属性）
      const changed = this.cookie !== nextCookie;
      this.cookie = nextCookie;
      if (changed) this.notifyCookieRefreshed(nextCookie);
      return null;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const isTimeout = /timeout/i.test(detail);
      return new ProxyExchangeError(
        isTimeout ? 'timeout' : 'network',
        `dsh proxy: token exchange failed (${isTimeout ? 'timeout' : 'network'}: ${detail})`,
      );
    }
  }

  /** 旧调用点兼容：仅返回是否交换成功 */
  private async exchange(): Promise<boolean> {
    const err = await this.exchangeAttempt();
    if (err) {
      this.lastExchangeError = err;
      this.opts.log?.(`[proxy] 令牌交换失败（可重试，${err.code}）：${err.message}`);
      return false;
    }
    this.lastExchangeError = null;
    return true;
  }

  /** 转发一个 webview 请求；返回是否成功写出响应（401 会话失效时返回 false） */
  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 虚拟路径拦截（restore.js / ws-shim.js / WS 隧道）：代理本地处理，不依赖上游会话
    if ((req.url ?? '/').startsWith(VIRTUAL_PATH_PREFIX)) {
      this.serveVirtualPath(req, res);
      return;
    }
    if (this.cookie === null) {
      res.writeHead(502);
      res.end('dsh proxy: no session cookie');
      return;
    }
    const makeOptions = (): RequestOptions => ({
      host: normalizeRequestHostname(this.opts.target.host),
      port: this.opts.target.port,
      path: req.url,
      method: req.method,
      headers: {
        ...forwardRequestHeaders(req.headers, this.opts.target),
        cookie: this.cookie!,
      },
    });
    if (await this.pipeOnce(req, res, makeOptions())) return;
    // 401（会话失效：服务重启/令牌变化）：重新交换后重试一次
    this.opts.log?.('[proxy] 上游返回 401，重新交换会话 Cookie 后重试');
    if (this.cookie !== null && (await this.exchange())) {
      if (await this.pipeOnce(req, res, makeOptions())) return;
    }
    if (!res.headersSent) {
      res.writeHead(502);
      res.end('dsh proxy: upstream request failed');
    }
  }

  /**
   * 转发 WebSocket 升级（DSH 前端实时通道：dsh-api-gateway 的 /api/remote.mux）。
   * 与 HTTP 转发同规则：注入会话 Cookie、剥离 Origin/sec-fetch-*、改写 Host，
   * 重建 connection: Upgrade + upgrade: websocket 头（原头已被剥离）。
   * 上游接受（101）→ 手写 101 响应 + Sec-WebSocket-Accept 回传 → 双向字节管道（含 head）；
   * 上游拒绝（401/403）→ 把上游的 HTTP 错误响应回传给 webview；401 时重新交换后重试一次。
   */
  private async forwardUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // 一旦进入 upgrade 分支，该 socket 已脱离 http server 连接管理（即使握手尚未完成）；
    // 必须立即登记并在 close 时移除，否则 stop() 时 closeAllConnections 关不到它，
    // 会让 server.close() 永久等待（例如自升级超时、上游无响应）。
    this.upgradedSockets.add(socket);
    socket.on('close', () => this.upgradedSockets.delete(socket));
    if (!this.isUpgradeOriginAllowed(req.headers.origin)) {
      // 与隧道端点一致：浏览器 Origin 必须是本代理 origin；缺省放行以支持自连/非浏览器客户端
      this.opts.log?.(`[proxy] WebSocket 升级 Origin 被拒绝: ${String(req.headers.origin)}`);
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (this.cookie === null) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      return;
    }
    const makeOptions = (): RequestOptions => ({
      host: normalizeRequestHostname(this.opts.target.host),
      port: this.opts.target.port,
      path: req.url,
      method: 'GET',
      headers: {
        ...forwardRequestHeaders(req.headers, this.opts.target),
        cookie: this.cookie!,
        connection: 'Upgrade',
        upgrade: 'websocket',
      },
    });
    type UpgradeOutcome =
      | { kind: 'done' }
      | { kind: 'retry'; status: number; body: Buffer };
    const attempt = (): Promise<UpgradeOutcome> =>
      new Promise((resolve) => {
        const upstream = httpRequest(makeOptions());
        let settled = false;
        let timer: NodeJS.Timeout | null = null;
        const finish = (outcome: UpgradeOutcome): void => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          resolve(outcome);
        };
        // 单次尝试超时：上游 hang 时销毁请求并返回 504，避免客户端长期 CONNECTING
        timer = setTimeout(() => {
          try { upstream.destroy(); } catch { /* ignore */ }
          writeUpgradeFailure(socket, 504, Buffer.alloc(0));
          finish({ kind: 'done' });
        }, UPGRADE_ATTEMPT_TIMEOUT_MS);
        timer.unref?.();
        upstream.on('upgrade', (upRes, upSocket, upHead) => {
          // 手写 101 响应：把上游的 Sec-WebSocket-Accept（及可选扩展/子协议）回传
          const lines = [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
          ];
          const accept = upRes.headers['sec-websocket-accept'];
          if (typeof accept === 'string') lines.push(`Sec-WebSocket-Accept: ${accept}`);
          const extensions = upRes.headers['sec-websocket-extensions'];
          if (typeof extensions === 'string') lines.push(`Sec-WebSocket-Extensions: ${extensions}`);
          const protocol = upRes.headers['sec-websocket-protocol'];
          if (typeof protocol === 'string') lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
          socket.write(lines.join('\r\n') + '\r\n\r\n');
          if (upHead.length > 0) socket.write(upHead);
          upSocket.pipe(socket);
          socket.pipe(upSocket);
          // 任一侧断开/出错 → 销毁另一侧，防泄漏。
          // Node 的升级 socket 可能是 allowHalfOpen：对端只发 FIN（end）时不会自动 close，
          // 必须同时监听 'end' 并强制 destroy，否则上游 mux socket 会残留（DSH 409）。
          const teardown = (): void => {
            this.upgradedSockets.delete(socket);
            this.upgradedSockets.delete(upSocket);
            socket.destroy();
            upSocket.destroy();
          };
          this.upgradedSockets.add(socket);
          this.upgradedSockets.add(upSocket);
          socket.on('close', teardown);
          socket.on('end', teardown);
          socket.on('error', teardown);
          upSocket.on('close', teardown);
          upSocket.on('end', teardown);
          upSocket.on('error', teardown);
          finish({ kind: 'done' });
        });
        upstream.on('response', (upRes) => {
          // 上游未接受升级（如 401/409/403）：读取响应体后交给外层决定重试或透传
          const chunks: Buffer[] = [];
          upRes.on('data', (c: Buffer) => chunks.push(c));
          upRes.on('end', () => {
            const status = upRes.statusCode ?? 502;
            if (status === 401 || status === 409) {
              // 可重试状态：不写响应，交给外层「重新交换/退避后重试」（同一 socket 再升级一次）
              finish({ kind: 'retry', status, body: Buffer.concat(chunks) });
              return;
            }
            writeUpgradeFailure(socket, status, Buffer.concat(chunks));
            finish({ kind: 'done' });
          });
          upRes.on('error', () => {
            writeUpgradeFailure(socket, 502, Buffer.alloc(0));
            finish({ kind: 'done' });
          });
        });
        upstream.on('error', () => {
          if (!settled) {
            writeUpgradeFailure(socket, 502, Buffer.alloc(0));
            finish({ kind: 'done' });
          }
        });
        // webview 提前断开 → 取消上游升级
        socket.on('close', () => upstream.destroy());
        upstream.end();
      });

    let exchanged = false;
    let finalStatus = 0;
    let finalBody: Buffer = Buffer.alloc(0);
    for (let attemptIndex = 0; attemptIndex <= UPGRADE_CONFLICT_RETRIES; attemptIndex++) {
      const outcome = await attempt();
      if (outcome.kind === 'done') return;
      finalStatus = outcome.status;
      finalBody = outcome.body;
      if (outcome.status === 401 && !exchanged) {
        exchanged = true;
        // 会话失效：重新交换后重试一次
        this.opts.log?.('[proxy] WebSocket 升级 401，重新交换会话 Cookie 后重试');
        if (this.cookie !== null && (await this.exchange())) continue;
        break;
      }
      if (outcome.status === 409 && attemptIndex < UPGRADE_CONFLICT_RETRIES) {
        // DSH 单 peer 单 mux：旧连接（其他窗口/崩溃前残留）尚未释放，短暂退避重试
        const delay = UPGRADE_CONFLICT_BACKOFF_MS * (attemptIndex + 1);
        this.opts.log?.(`[proxy] WebSocket 升级 409（已有 mux），${String(delay)}ms 后重试 (${String(attemptIndex + 1)}/${String(UPGRADE_CONFLICT_RETRIES)})`);
        await new Promise<void>((r) => setTimeout(r, delay));
        continue;
      }
      break;
    }
    if (!socket.destroyed) writeUpgradeFailure(socket, finalStatus || 502, finalBody);
  }

  /** 把 req 管道转发给上游并把响应管道回给 res；401 时消费掉响应体并返回 false */
  private pipeOnce(
    req: IncomingMessage,
    res: ServerResponse,
    options: RequestOptions,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const upstream = httpRequest(options, (upRes) => {
        if (upRes.statusCode === 401) {
          upRes.resume(); // 消费响应体，避免连接泄漏
          resolve(false);
          return;
        }
        const contentType = upRes.headers['content-type'] ?? '';
        const isHtml = contentType.includes('text/html');
        const isCompressed = typeof upRes.headers['content-encoding'] === 'string';
        if (isHtml && !isCompressed && upRes.statusCode !== undefined && upRes.statusCode >= 200 && upRes.statusCode < 300) {
          this.serveInjectedHtml(res, upRes, resolve);
          return;
        }
        if (!res.headersSent) {
          res.writeHead(upRes.statusCode ?? 502, forwardResponseHeaders(upRes.headers));
        }
        upRes.pipe(res);
        resolve(true);
      });
      upstream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502);
          res.end('dsh proxy: upstream error');
        } else {
          res.destroy();
        }
        resolve(true);
      });
      // 双向中断清理：webview 断开 → 断开上游；上游中途断开 → 断开 webview
      res.on('close', () => upstream.destroy());
      req.on('error', () => upstream.destroy());
      req.pipe(upstream);
    });
  }

  /**
   * 缓冲上游 HTML 响应，注入 restore.js 脚本标签后返回给客户端。
   * 注入点：<head> 标签后插入 <script src="/__dsh_vscode/restore.js"></script>，
   * 确保脚本在 DSH 自身代码之前执行（document-start 语义）。
   * 无 <head> 标签或注入失败时静默透传原始 HTML（降级：页面照常加载，仅丢失快照恢复）。
   */
  private serveInjectedHtml(
    res: ServerResponse,
    upRes: IncomingMessage,
    resolve: (ok: boolean) => void,
  ): void {
    const chunks: Buffer[] = [];
    upRes.on('data', (c: Buffer) => chunks.push(c));
    upRes.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      // ws-shim.js 必须在 restore.js 之前执行，更必须在 DSH 模块脚本之前：
      // 它在 document-start 替换 window.WebSocket（仅 WebKit 环境），让 DSH 建流走 HTTP 隧道。
      // 传输模式标记必须在 ws-shim.js 之前赋值（document-start 语义），供其读取 dsh.wsTransport。
      const mode: WsTransport = isWsTransport(this.opts.wsTransport) ? this.opts.wsTransport : 'auto';
      const injectTag =
        '<script>window.__DSH_WS_TRANSPORT__=' + JSON.stringify(mode) + ';</script>' +
        '<script src="/__dsh_vscode/ws-shim.js"></script>' +
        '<script src="/__dsh_vscode/restore.js"></script>';
      const headMatch = /<head[^>]*>/i.exec(raw);
      let body: string;
      if (headMatch) {
        const insertAt = headMatch.index + headMatch[0].length;
        body = raw.slice(0, insertAt) + injectTag + raw.slice(insertAt);
      } else {
        body = raw;
      }
      const headers = forwardResponseHeaders(upRes.headers);
      delete headers['content-length'];
      headers['content-length'] = String(Buffer.byteLength(body, 'utf8'));
      try {
        if (!res.headersSent) {
          res.writeHead(upRes.statusCode ?? 200, headers);
        }
        res.end(body);
      } catch {
        res.destroy();
      }
      resolve(true);
    });
    upRes.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end('dsh proxy: upstream html error');
      } else {
        res.destroy();
      }
      resolve(true);
    });
  }

  /** 处理虚拟路径请求（/__dsh_vscode/*）：restore.js、ws-shim.js 与 WS 隧道端点 */
  private serveVirtualPath(req: IncomingMessage, res: ServerResponse): void {
    const raw = req.url ?? '/';
    const queryAt = raw.indexOf('?');
    const pathname = queryAt >= 0 ? raw.slice(0, queryAt) : raw;
    if (pathname === `${VIRTUAL_PATH_PREFIX}restore.js`) {
      const js = this.generateRestoreJs();
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': String(Buffer.byteLength(js, 'utf8')),
      });
      res.end(js);
      return;
    }
    if (pathname === `${VIRTUAL_PATH_PREFIX}ws-shim.js`) {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': String(Buffer.byteLength(WS_SHIM_JS, 'utf8')),
      });
      res.end(WS_SHIM_JS);
      return;
    }
    // WebSocket-over-HTTP 隧道：/__dsh_vscode/ws/{open,recv,send,close}
    if (this.tunnel !== null && this.tunnel.handle(req, res)) return;
    res.writeHead(404);
    res.end('not found');
  }

  /**
   * 为本隧道建立上游 WebSocket 连接：连回代理自身（loopback）发 HTTP Upgrade，
   * 完全复用 forwardUpgrade 的 Cookie 注入、Host 改写与 401 重新交换逻辑，
   * 避免在隧道里重复实现认证。返回已进入 101 的 socket 与残留 head。
   */
  /** 原生 WS 升级 Origin 门禁：缺省放行；存在时必须为代理自身 origin（兼容 localhost 同端口） */
  private isUpgradeOriginAllowed(origin: string | undefined): boolean {
    if (origin === undefined || origin === 'null') return true;
    if (origin === `http://127.0.0.1:${this.port}`) return true;
    return origin === `http://localhost:${this.port}`;
  }

  private dialWsUpgrade(path: string): Promise<WsDialResult> {
    return new Promise((resolve, reject) => {
      const key = randomBytes(16).toString('base64');
      const expectedAccept = createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let upgradedSocket: Duplex | null = null;
      const settle = (err: Error | null, result?: WsDialResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (err !== null) {
          try { upstream.destroy(); } catch { /* ignore */ }
          if (upgradedSocket !== null) {
            try { upgradedSocket.destroy(); } catch { /* ignore */ }
          }
          reject(err);
          return;
        }
        if (result !== undefined) resolve(result);
      };
      const upstream = httpRequest({
        host: '127.0.0.1',
        port: this.port,
        path,
        method: 'GET',
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-key': key,
          'sec-websocket-version': '13',
        },
      });
      // 超时兜底：Bun 1.3.x 下客户端 http.request 的 upgrade 事件可能永不触发，
      // 不设超时会永久挂起并泄漏自连接 socket。
      timer = setTimeout(() => {
        settle(new WsDialError(`ws upgrade timeout after ${String(this.opts.wsDialTimeoutMs ?? 8000)}ms`, 0));
      }, this.opts.wsDialTimeoutMs ?? 8000);
      timer.unref?.();
      upstream.on('upgrade', (upRes, socket, head) => {
        upgradedSocket = socket;
        if (upRes.headers['sec-websocket-accept'] !== expectedAccept) {
          settle(new WsDialError('invalid Sec-WebSocket-Accept', 0));
          return;
        }
        settle(null, { socket, head });
      });
      upstream.on('response', (upRes) => {
        const status = upRes.statusCode ?? 0;
        upRes.resume();
        settle(new WsDialError(`ws upgrade rejected: HTTP ${String(status)}`, status));
      });
      upstream.on('error', (err) => {
        settle(err instanceof Error ? err : new Error(String(err)));
      });
      // 连接在升级前被关闭（上游直接断开）：避免 Promise 永久挂起
      upstream.on('close', () => {
        settle(new WsDialError('ws upgrade connection closed before handshake', 0));
      });
      upstream.end();
    });
  }

  /**
   * 生成 restore.js 脚本：在 DSH 页面 document-start 阶段执行——
   * 1. 将内嵌快照写入 localStorage（dsh.forge-viewed.v1.* 键值对）
   * 2. Hook Storage.prototype 的 setItem/removeItem/clear
   * 3. 变更通过 postMessage 回传给外层 webview（bridge 脚本中继到扩展）
   */
  private generateRestoreJs(): string {
    const snapshotJson = JSON.stringify(this.opts.storageSnapshotGetter?.() ?? {});
    return `(function(){
try {
  var snapshot = ${snapshotJson};
  var PREFIX = 'dsh.forge-viewed.v1.';
  // Step 1: delete stale keys not in snapshot (prevent deleted marks from "resurrecting")
  for (var i = localStorage.length - 1; i >= 0; i--) {
    var ek = localStorage.key(i);
    if (ek && ek.startsWith(PREFIX) && !Object.prototype.hasOwnProperty.call(snapshot, ek)) {
      try { localStorage.removeItem(ek); } catch(e) {}
    }
  }
  // Step 2: write snapshot keys
  for (var k in snapshot) {
    if (Object.prototype.hasOwnProperty.call(snapshot, k) && k.startsWith(PREFIX)) {
      try { localStorage.setItem(k, snapshot[k]); } catch(e) {}
    }
  }
  var origSet = Storage.prototype.setItem;
  var origRemove = Storage.prototype.removeItem;
  var origClear = Storage.prototype.clear;
  function sync(key, value) {
    if (typeof key === 'string' && key.startsWith(PREFIX)) {
      try { window.parent.postMessage({ kind: 'storageSync', key: key, value: value }, '*'); } catch(e) {}
    }
  }
  Storage.prototype.setItem = function(key, value) {
    origSet.call(this, key, value);
    sync(key, String(value));
  };
  Storage.prototype.removeItem = function(key) {
    origRemove.call(this, key);
    sync(key, null);
  };
  Storage.prototype.clear = function() {
    var keys = [];
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.startsWith(PREFIX)) keys.push(k);
    }
    origClear.call(this);
    for (var j = 0; j < keys.length; j++) sync(keys[j], null);
  };
} catch(e) {}
})();`;
  }
}

/** 过滤请求头：剥离会破坏围栏/连接管理的头，其余原样转发 */
function forwardRequestHeaders(
  headers: IncomingMessage['headers'],
  target: DshProxyTarget,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || STRIP_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  // Host 必须指向真实 dsh（isTrustedApiRequest 校验 loopback + 权威地址）
  out['host'] = `${target.host}:${target.port}`;
  return out;
}

/** 过滤响应头：Set-Cookie/连接管理类头不回传，其余原样转发 */
function forwardResponseHeaders(headers: IncomingMessage['headers']): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || STRIP_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

/** 把未成功的升级结果写回 webview 的 raw socket（401 重试用尽/409 冲突/其它上游错误） */
function writeUpgradeFailure(socket: Duplex, status: number, body: Buffer): void {
  if (socket.destroyed) return;
  const reason =
    status === 401 ? 'Unauthorized'
      : status === 403 ? 'Forbidden'
        : status === 409 ? 'Conflict'
          : status === 504 ? 'Gateway Timeout'
            : 'Bad Gateway';
  const text = body.length > 0 ? body.toString('utf8') : reason.toLowerCase();
  try {
    socket.end(
      `HTTP/1.1 ${String(status)} ${reason}\r\nConnection: close\r\n` +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${String(Buffer.byteLength(text, 'utf8'))}\r\n\r\n` +
      text,
    );
  } catch {
    socket.destroy();
  }
}

/** 管理器依赖注入用的最小代理接口（单测可注入假实现） */
export interface DshProxyLike {
  /** 面板嵌入地址（http://127.0.0.1:port/） */
  readonly url: string;
  /** 当前会话 Cookie（可选实现；令牌交换成功后供上层持久化，跨窗口复用外来实例） */
  readonly sessionCookie?: string | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** 令牌变更后重新交换会话 Cookie（可选实现） */
  setToken?(token: string): Promise<void>;
}

/** 默认代理工厂（管理器未注入时使用；把扩展日志接到代理日志） */
export function createDefaultProxyFactory(log: (line: string) => void) {
  return (opts: { target: DshProxyTarget; token: string; initialCookie?: string; proxyPort?: number; storageSnapshotGetter?: () => Record<string, string>; wsTransport?: WsTransport; exchangeTimeoutMs?: number; onCookieRefreshed?: (cookie: string) => void | Promise<void> }): DshProxyLike =>
    new DshProxy({ ...opts, log });
}
