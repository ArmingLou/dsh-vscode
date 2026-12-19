// src/service/ws-tunnel.ts — WebSocket-over-HTTP 隧道（绕开 WebKit 对 ws://127.0.0.1 的 mixed content 拦截）
//
// 背景：RSCode（Rust+GPUI，系统 WebKit）把顶层文档当 https，页面内嵌的 DSH 页面
// 向 ws://127.0.0.1:<代理端口>/api/remote.mux 建流时被 WebKit 当作 mixed content 拦截，
// 但同源 http 的 fetch/XHR 正常。本模块在代理侧提供 4 个 HTTP 端点，把 WS 帧封装成
// HTTP 请求/长轮询，页面侧 shim（ws-shim.js）用 fetch 与这些端点通信。
//
// 端点：
//   POST /__dsh_vscode/ws/open        body {path}            → {id}
//   GET  /__dsh_vscode/ws/recv?id=X                         → {messages, closed, code, reason}
//   POST /__dsh_vscode/ws/send?id=X   body {data}           → {ok}
//   POST /__dsh_vscode/ws/close?id=X  body {code, reason}   → {ok}
//
// 上游连接由构造时注入的 dial 完成（代理用 self-upgrade 复用 forwardUpgrade 的 Cookie/401 重试）。
// 本模块自己实现 WS 帧编解码：客户端→上游帧 masked；上游 ping → masked pong；
// 上游 close → 回 close 并标记会话关闭；长轮询最多挂起 holdMs（默认 20s）。
//
// 并发语义：
//   - 同一会话的写（send/close/pong）通过 writeChain 串行；
//   - 同一 path 只保留一个会话（open 时先关闭旧会话，并对上游 409 做退避重试）；
//   - recv 请求被页面中止（响应未完成即 close）→ 立即关闭会话与上游 socket，
//     避免 DSH Token 单 peer 单 mux 限制下的 409 长时间不可恢复。

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  WsFrameParser,
  encodeWsFrame,
  encodeClosePayload,
  decodeClosePayload,
  WS_MAX_FRAME_BYTES,
  WS_OPCODE_TEXT,
  WS_OPCODE_BINARY,
  WS_OPCODE_CONTINUATION,
  WS_OPCODE_CLOSE,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  type WsFrame,
} from './ws-frame';

/** 隧道路径前缀（与 proxy.ts 的虚拟路径约定一致） */
export const WS_TUNNEL_PREFIX = '/__dsh_vscode/ws/';

/** 上行连接建立结果：已升级的 socket + 握手后残留的 head 字节 */
export interface WsDialResult {
  socket: Duplex;
  head: Buffer;
}

/** 上游连接失败（status 为 HTTP 状态码，如 409；0 表示非 HTTP 失败） */
export class WsDialError extends Error {
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = 'WsDialError';
    this.status = status;
  }
}

/** 建立一条到目标相对 path 的 WebSocket 连接（必须已完成 101 握手） */
export type WsDial = (path: string) => Promise<WsDialResult>;

export interface WsTunnelOptions {
  log?: (line: string) => void;
  /** 长轮询最长挂起毫秒（默认 20000） */
  holdMs?: number;
  /** 无活动会话清理毫秒（默认 60000，回收明显加快为 30s） */
  idleMs?: number;
  /** 允许的页面 origin（如 http://127.0.0.1:1234）；同时接受 localhost 同端口变体 */
  origin?: string;
  /** 单个 HTTP 请求体上限（默认 8MB；DSH mux 帧可能较大） */
  maxBodyBytes?: number;
  /** 待页面拉取的消息队列上限（条数 / 字节），超限按背压关闭会话 */
  maxQueuedMessages?: number;
  maxQueuedBytes?: number;
  /** 上游 409（已有 mux socket）时的重试次数与基础退避毫秒 */
  conflictRetries?: number;
  conflictBackoffMs?: number;
}

interface TunnelSession {
  id: string;
  path: string;
  socket: Duplex;
  parser: WsFrameParser;
  /** 待页面拉取的文本消息队列 */
  queue: string[];
  queueBytes: number;
  /** 当前挂起的长轮询唤醒函数 */
  waiters: Array<() => void>;
  closed: boolean;
  closeCode: number;
  closeReason: string;
  /** 是否收到了上游 WebSocket close 帧（true）而非传输层异常断开（false） */
  cleanClose: boolean;
  /** 分片消息累积（数组 + 一次性 concat，避免 O(n^2)） */
  fragmentOpcode: number | null;
  fragments: Buffer[];
  fragmentBytes: number;
  idleTimer: NodeJS.Timeout | null;
  reapTimer: NodeJS.Timeout | null;
  /** 串行化同一会话的写操作（send/close/pong） */
  writeChain: Promise<void>;
}

type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'invalid' | 'too_large' };

const DEFAULT_HOLD_MS = 20_000;
const DEFAULT_IDLE_MS = 30_000;
/** 会话关闭后保留多久再回收（让在途 recv 能读到 closed 状态） */
const CLOSED_REAP_MS = 5_000;
const DEFAULT_MAX_BODY = 8 * 1024 * 1024;
const DEFAULT_MAX_QUEUED_MESSAGES = 20_000;
const DEFAULT_MAX_QUEUED_BYTES = 32 * 1024 * 1024;
/** 替换同 path 旧会话时等待其 socket 关闭的上限 */
const REPLACE_WAIT_MS = 400;

/** WebSocket-over-HTTP 隧道：管理多个会话并把帧转成 HTTP 长轮询 */
export class WsTunnel {
  private readonly sessions = new Map<string, TunnelSession>();
  private readonly holdMs: number;
  private readonly idleMs: number;
  private readonly maxBodyBytes: number;
  private readonly maxQueuedMessages: number;
  private readonly maxQueuedBytes: number;
  private readonly conflictRetries: number;
  private readonly conflictBackoffMs: number;
  private readonly allowedOrigins: Set<string>;
  private disposed = false;

  constructor(
    private readonly dial: WsDial,
    private readonly opts: WsTunnelOptions = {},
  ) {
    this.holdMs = opts.holdMs ?? DEFAULT_HOLD_MS;
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
    this.maxQueuedMessages = opts.maxQueuedMessages ?? DEFAULT_MAX_QUEUED_MESSAGES;
    this.maxQueuedBytes = opts.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
    this.conflictRetries = opts.conflictRetries ?? 3;
    this.conflictBackoffMs = opts.conflictBackoffMs ?? 150;
    this.allowedOrigins = buildAllowedOrigins(opts.origin);
  }

  /**
   * 尝试处理隧道请求；命中并已接管响应返回 true，未命中返回 false（由调用方 404）。
   * 所有响应均由本方法负责写回。
   */
  handle(req: IncomingMessage, res: ServerResponse): boolean {
    const raw = req.url ?? '/';
    const queryAt = raw.indexOf('?');
    const pathname = queryAt >= 0 ? raw.slice(0, queryAt) : raw;
    if (!pathname.startsWith(WS_TUNNEL_PREFIX)) return false;

    if (!this.isLoopback(req) || !this.isOriginAllowed(req)) {
      this.json(res, 403, { error: 'forbidden' });
      return true;
    }

    const action = pathname.slice(WS_TUNNEL_PREFIX.length);
    switch (action) {
      case 'open':
        void this.open(req, res);
        return true;
      case 'recv':
        this.recv(req, res, raw);
        return true;
      case 'send':
        void this.send(req, res, raw);
        return true;
      case 'close':
        void this.close(req, res, raw);
        return true;
      default:
        this.json(res, 404, { error: 'unknown tunnel endpoint' });
        return true;
    }
  }

  /** 关闭全部会话并释放定时器（代理 stop 时调用）；挂起的长轮询会收到 closed 响应 */
  dispose(): void {
    this.disposed = true;
    const sessions = Array.from(this.sessions.values());
    this.sessions.clear();
    for (const session of sessions) {
      session.closed = true;
      session.closeCode = 1001;
      session.closeReason = 'tunnel disposed';
      this.clearTimers(session);
      this.wake(session);
      try {
        if (!session.socket.destroyed) session.socket.destroy();
      } catch {
        // 忽略销毁异常
      }
    }
  }

  // —— 端点实现 ——

  private async open(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      req.resume();
      this.json(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await this.readJson(req);
    if (!body.ok) {
      this.bodyError(res, body.reason);
      return;
    }
    const path = typeof body.value === 'object' && body.value !== null &&
      typeof (body.value as Record<string, unknown>)['path'] === 'string'
      ? String((body.value as Record<string, unknown>)['path'])
      : '';
    if (!isValidTunnelPath(path)) {
      this.json(res, 400, { error: 'invalid path' });
      return;
    }
    // 同一 path 只保留一个上游 mux：先关闭旧会话（DSH 单 peer 单 mux，旧连接残留会 409）
    await this.closePathSessions(path, 1001, 'replaced by new open');
    let dialed: WsDialResult;
    try {
      dialed = await this.dialWithConflictRetry(path);
    } catch (err) {
      this.opts.log?.(`[ws-tunnel] 连接上游失败 ${path}: ${describeError(err)}`);
      const status = err instanceof WsDialError && err.status === 409 ? 409 : 502;
      this.json(res, status, { error: 'upstream websocket failed', detail: describeError(err) });
      return;
    }
    if (this.disposed) {
      try { dialed.socket.destroy(); } catch { /* ignore */ }
      this.json(res, 503, { error: 'tunnel disposed' });
      return;
    }
    const session: TunnelSession = {
      id: randomUUID(),
      path,
      socket: dialed.socket,
      parser: new WsFrameParser(),
      queue: [],
      queueBytes: 0,
      waiters: [],
      closed: false,
      closeCode: 1006,
      closeReason: '',
      cleanClose: false,
      fragmentOpcode: null,
      fragments: [],
      fragmentBytes: 0,
      idleTimer: null,
      reapTimer: null,
      writeChain: Promise.resolve(),
    };
    this.sessions.set(session.id, session);
    this.attach(session, dialed.head);
    this.touch(session);
    this.json(res, 200, { id: session.id });
  }

  private recv(req: IncomingMessage, res: ServerResponse, rawUrl: string): void {
    if (req.method !== 'GET') {
      req.resume();
      this.json(res, 405, { error: 'method not allowed' });
      return;
    }
    const id = queryParam(rawUrl, 'id');
    const session = id === null ? undefined : this.sessions.get(id);
    if (session === undefined) {
      this.json(res, 404, { messages: [], closed: true, code: 1006, reason: 'unknown session' });
      return;
    }
    this.touch(session);
    if (session.queue.length > 0) {
      this.flushMessages(session, res);
      return;
    }
    if (session.closed) {
      this.json(res, 200, {
        messages: [],
        closed: true,
        clean: session.cleanClose,
        code: session.closeCode,
        reason: session.closeReason,
      });
      this.reap(session);
      return;
    }
    // 挂起长轮询，有消息/关闭/超时后写响应
    let timer: NodeJS.Timeout | null = null;
    let done = false;
    const respond = (): void => {
      if (done) return;
      done = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const index = session.waiters.indexOf(waiter);
      if (index >= 0) session.waiters.splice(index, 1);
      if (res.writableEnded || res.destroyed) return;
      if (session.queue.length > 0) {
        this.flushMessages(session, res);
      } else if (session.closed) {
        this.json(res, 200, {
          messages: [],
          closed: true,
          clean: session.cleanClose,
          code: session.closeCode,
          reason: session.closeReason,
        });
        this.reap(session);
      } else {
        // 超时：空批次（不会标记关闭，页面侧会继续轮询）
        this.json(res, 200, { messages: [] });
      }
    };
    const waiter = (): void => respond();
    session.waiters.push(waiter);
    timer = setTimeout(respond, this.holdMs);
    // 页面卸载/刷新会中止在途 recv（响应未完成即 close）：
    // 必须立即关闭会话与上游 socket，否则 DSH 单 peer 单 mux 会对新连接回 409。
    // 注意：正常超时/消息响应会先 res.end()（writableEnded=true），不能误判为中止。
    res.on('close', () => {
      const completed = res.writableEnded;
      done = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const index = session.waiters.indexOf(waiter);
      if (index >= 0) session.waiters.splice(index, 1);
      if (!completed) {
        this.opts.log?.(`[ws-tunnel] recv 被页面中止，关闭会话 ${session.id.slice(0, 8)}`);
        this.failSession(session, 1006, 'recv aborted');
      }
    });
  }

  private async send(req: IncomingMessage, res: ServerResponse, rawUrl: string): Promise<void> {
    if (req.method !== 'POST') {
      req.resume();
      this.json(res, 405, { error: 'method not allowed' });
      return;
    }
    const id = queryParam(rawUrl, 'id');
    const session = id === null ? undefined : this.sessions.get(id);
    if (session === undefined) {
      req.resume();
      this.json(res, 404, { error: 'unknown session' });
      return;
    }
    if (session.closed) {
      req.resume();
      this.json(res, 410, { error: 'session closed' });
      return;
    }
    const body = await this.readJson(req);
    if (!body.ok) {
      this.bodyError(res, body.reason);
      return;
    }
    // 读 body 是异步的：期间会话可能已关闭（recv 中止/上游断开），必须再次检查
    if (session.closed) {
      this.json(res, 410, { error: 'session closed' });
      return;
    }
    const data = typeof body.value === 'object' && body.value !== null &&
      typeof (body.value as Record<string, unknown>)['data'] === 'string'
      ? String((body.value as Record<string, unknown>)['data'])
      : null;
    if (data === null) {
      this.json(res, 400, { error: 'invalid data' });
      return;
    }
    this.touch(session);
    try {
      await this.enqueueWrite(session, encodeWsFrame(WS_OPCODE_TEXT, Buffer.from(data, 'utf8'), { mask: true }));
    } catch (err) {
      this.failSession(session, 1006, `send error: ${describeError(err)}`);
      this.json(res, 502, { error: 'send failed' });
      return;
    }
    this.json(res, 200, { ok: true });
  }

  private async close(req: IncomingMessage, res: ServerResponse, rawUrl: string): Promise<void> {
    if (req.method !== 'POST') {
      req.resume();
      this.json(res, 405, { error: 'method not allowed' });
      return;
    }
    const id = queryParam(rawUrl, 'id');
    const session = id === null ? undefined : this.sessions.get(id);
    if (session === undefined) {
      req.resume();
      this.json(res, 404, { error: 'unknown session' });
      return;
    }
    const body = await this.readJson(req);
    let code = 1000;
    let reason = '';
    if (body.ok && typeof body.value === 'object' && body.value !== null) {
      const record = body.value as Record<string, unknown>;
      if (typeof record['code'] === 'number' && Number.isInteger(record['code'])) {
        code = record['code'];
      }
      if (typeof record['reason'] === 'string') reason = record['reason'];
    }
    if (!session.closed) {
      await this.enqueueClose(session, code, reason);
    }
    this.json(res, 200, { ok: true });
  }

  // —— 上游帧处理 ——

  private attach(session: TunnelSession, head: Buffer): void {
    const socket = session.socket;
    socket.on('data', (chunk: Buffer) => {
      let frames: WsFrame[];
      try {
        frames = session.parser.push(chunk);
      } catch (err) {
        this.failSession(session, 1002, `protocol error: ${describeError(err)}`);
        return;
      }
      for (const frame of frames) this.onFrame(session, frame);
    });
    socket.on('end', () => this.failSession(session, 1006, 'upstream ended'));
    socket.on('close', () => this.failSession(session, 1006, 'upstream closed'));
    socket.on('error', () => this.failSession(session, 1006, 'upstream error'));
    if (head.length > 0) {
      let frames: WsFrame[] = [];
      try {
        frames = session.parser.push(head);
      } catch {
        this.failSession(session, 1002, 'protocol error in head');
        return;
      }
      for (const frame of frames) this.onFrame(session, frame);
    }
  }

  private onFrame(session: TunnelSession, frame: WsFrame): void {
    switch (frame.opcode) {
      case WS_OPCODE_TEXT:
        if (frame.fin) {
          this.pushMessage(session, frame.payload.toString('utf8'), frame.payload.length);
        } else {
          session.fragmentOpcode = WS_OPCODE_TEXT;
          session.fragments = [frame.payload];
          session.fragmentBytes = frame.payload.length;
        }
        break;
      case WS_OPCODE_BINARY:
        // 隧道只承载文本（DSH remote.mux 为 JSON 文本帧）；二进制分片丢弃但保留分片状态
        if (!frame.fin) {
          session.fragmentOpcode = WS_OPCODE_BINARY;
          session.fragments = [];
          session.fragmentBytes = frame.payload.length;
        }
        break;
      case WS_OPCODE_CONTINUATION: {
        if (session.fragmentOpcode === null) return;
        session.fragmentBytes += frame.payload.length;
        if (session.fragmentBytes > WS_MAX_FRAME_BYTES) {
          this.failSession(session, 1009, 'fragmented message too large');
          return;
        }
        if (session.fragmentOpcode === WS_OPCODE_TEXT) session.fragments.push(frame.payload);
        if (frame.fin) {
          if (session.fragmentOpcode === WS_OPCODE_TEXT) {
            const text = Buffer.concat(session.fragments).toString('utf8');
            this.pushMessage(session, text, session.fragmentBytes);
          }
          session.fragmentOpcode = null;
          session.fragments = [];
          session.fragmentBytes = 0;
        }
        break;
      }
      case WS_OPCODE_PING:
        void this.enqueueWrite(session, encodeWsFrame(WS_OPCODE_PONG, frame.payload, { mask: true })).catch(() => undefined);
        break;
      case WS_OPCODE_PONG:
        break;
      case WS_OPCODE_CLOSE: {
        const { code, reason } = decodeClosePayload(frame.payload);
        // 回显 close 帧后再关闭；写失败也继续 finish
        void this.enqueueWrite(session, encodeWsFrame(WS_OPCODE_CLOSE, frame.payload, { mask: true }))
          .catch(() => undefined)
          .then(() => {
            this.finishSession(session, code, reason, true);
            try { session.socket.end(); } catch { /* ignore */ }
          });
        break;
      }
      default:
        break;
    }
  }

  private pushMessage(session: TunnelSession, text: string, bytes: number): void {
    if (session.closed) return;
    session.queue.push(text);
    session.queueBytes += bytes;
    if (session.queue.length > this.maxQueuedMessages || session.queueBytes > this.maxQueuedBytes) {
      this.opts.log?.('[ws-tunnel] 消息队列超过上限，按背压关闭会话');
      this.failSession(session, 1009, 'message queue overflow');
      return;
    }
    this.wake(session);
  }

  private wake(session: TunnelSession): void {
    const waiters = session.waiters;
    session.waiters = [];
    for (const waiter of waiters) waiter();
  }

  private flushMessages(session: TunnelSession, res: ServerResponse): void {
    const messages = session.queue.splice(0, session.queue.length);
    session.queueBytes = 0;
    this.json(res, 200, { messages });
  }

  /** 串行化会话写：同一会话的 send/close/pong 按入队顺序写入上游 socket */
  private enqueueWrite(session: TunnelSession, data: Buffer): Promise<void> {
    const next = session.writeChain.then(() => {
      if (session.closed) return;
      if (session.socket.destroyed) throw new Error('socket destroyed');
      session.socket.write(data);
    });
    session.writeChain = next.catch(() => undefined);
    return next;
  }

  /** 关闭：把 close 帧排在已入队 send 之后，再标记会话关闭 */
  private enqueueClose(session: TunnelSession, code: number, reason: string): Promise<void> {
    const frame = encodeWsFrame(WS_OPCODE_CLOSE, encodeClosePayload(code, reason), { mask: true });
    const next = session.writeChain.then(() => {
      if (session.closed) return;
      try {
        if (!session.socket.destroyed) session.socket.write(frame);
      } catch {
        // 上游可能已断开，忽略写失败
      }
      this.finishSession(session, code, reason, true);
      try { session.socket.end(); } catch { /* ignore */ }
    });
    session.writeChain = next.catch(() => undefined);
    return next;
  }

  /** 按 path 关闭旧会话，并等待其 socket 真正关闭（最多 REPLACE_WAIT_MS） */
  private async closePathSessions(path: string, code: number, reason: string): Promise<void> {
    const olds = Array.from(this.sessions.values()).filter((s) => s.path === path && !s.closed);
    if (olds.length === 0) return;
    await Promise.all(olds.map((session) => new Promise<void>((resolve) => {
      if (session.socket.destroyed) {
        this.closeSessionNow(session, code, reason);
        resolve();
        return;
      }
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      session.socket.once('close', done);
      void this.enqueueClose(session, code, reason).finally(done);
      setTimeout(done, REPLACE_WAIT_MS).unref?.();
    })));
  }

  /** 直接标记关闭（socket 已销毁时使用） */
  private closeSessionNow(session: TunnelSession, code: number, reason: string): void {
    this.finishSession(session, code, reason);
  }

  /** 上游 409（已有 mux socket）时退避重试，缓解旧连接关闭与升级的竞态 */
  private async dialWithConflictRetry(path: string): Promise<WsDialResult> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= this.conflictRetries; attempt++) {
      try {
        return await this.dial(path);
      } catch (err) {
        lastError = err;
        const status = err instanceof WsDialError ? err.status : 0;
        if (status !== 409 || attempt === this.conflictRetries) throw err;
        const delay = this.conflictBackoffMs * (attempt + 1);
        this.opts.log?.(`[ws-tunnel] 上游 409（已有 mux），${String(delay)}ms 后重试 (${String(attempt + 1)}/${String(this.conflictRetries)})`);
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError instanceof Error ? lastError : new Error('dial failed');
  }

  private failSession(session: TunnelSession, code: number, reason: string): void {
    const socket = session.socket;
    // 关键：Node 的 upgrade socket 是 allowHalfOpen=true，仅 destroy/FIN 时对端只会收到 'end'
    // 而不会关闭（DSH 的 mux socket 会残留并对新连接回 409）。先发 close 帧让上游主动收尾。
    if (!session.closed) {
      try {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(WS_OPCODE_CLOSE, encodeClosePayload(code, reason), { mask: true }));
        }
      } catch {
        // 上游可能已断开
      }
    }
    this.finishSession(session, code, reason);
    // 给 close 帧一个 flush/响应窗口；之后强制销毁本地 socket（不阻塞调用方）
    const destroyTimer = setTimeout(() => {
      try {
        if (!socket.destroyed) socket.destroy();
      } catch {
        // ignore
      }
    }, 120);
    destroyTimer.unref?.();
  }

  private finishSession(session: TunnelSession, code: number, reason: string, clean = false): void {
    if (session.closed) {
      this.wake(session);
      return;
    }
    session.closed = true;
    session.closeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1006;
    session.closeReason = reason;
    session.cleanClose = clean;
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    this.wake(session);
    if (session.reapTimer === null) {
      session.reapTimer = setTimeout(() => this.reap(session), CLOSED_REAP_MS);
      session.reapTimer.unref?.();
    }
  }

  private reap(session: TunnelSession): void {
    const current = this.sessions.get(session.id);
    if (current !== session) return;
    this.sessions.delete(session.id);
    this.clearTimers(session);
    try {
      if (!session.socket.destroyed) session.socket.destroy();
    } catch {
      // ignore
    }
  }

  private clearTimers(session: TunnelSession): void {
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.reapTimer !== null) {
      clearTimeout(session.reapTimer);
      session.reapTimer = null;
    }
  }

  private touch(session: TunnelSession): void {
    if (session.closed) return;
    if (session.idleTimer !== null) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => this.failSession(session, 1006, 'idle timeout'), this.idleMs);
    session.idleTimer.unref?.();
  }

  // —— 请求校验与工具 ——

  private isLoopback(req: IncomingMessage): boolean {
    const addr = req.socket.remoteAddress ?? '';
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  }

  private isOriginAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    // sendBeacon/同源 GET 可能不带 Origin；带 Origin 时必须与代理 origin 一致（含 localhost 变体）
    if (origin === undefined || origin === 'null') return true;
    if (this.allowedOrigins.size === 0) return true;
    return this.allowedOrigins.has(origin);
  }

  private readJson(req: IncomingMessage): Promise<BodyResult> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      let tooLarge = false;
      const finish = (result: BodyResult): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      req.on('data', (chunk: Buffer) => {
        if (tooLarge) return; // 已超限：继续 drain，不再累积
        size += chunk.length;
        if (size > this.maxBodyBytes) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) {
          finish({ ok: false, reason: 'too_large' });
          return;
        }
        if (chunks.length === 0) {
          finish({ ok: true, value: {} });
          return;
        }
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          finish({ ok: true, value: JSON.parse(text) as unknown });
        } catch {
          finish({ ok: false, reason: 'invalid' });
        }
      });
      req.on('error', () => finish({ ok: false, reason: 'invalid' }));
    });
  }

  private bodyError(res: ServerResponse, reason: 'invalid' | 'too_large'): void {
    if (reason === 'too_large') {
      this.json(res, 413, { error: 'request body too large', limit: this.maxBodyBytes });
    } else {
      this.json(res, 400, { error: 'invalid json body' });
    }
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    const text = JSON.stringify(body);
    try {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': String(Buffer.byteLength(text, 'utf8')),
      });
      res.end(text);
    } catch {
      res.destroy();
    }
  }
}

/** 校验页面给的目标路径：必须是站内绝对路径，禁止隧道自指、绝对 URL、控制字符与反斜杠 */
export function isValidTunnelPath(path: string): boolean {
  if (path.length === 0 || path[0] !== '/') return false;
  if (path.startsWith('//')) return false;
  if (path.startsWith(WS_TUNNEL_PREFIX)) return false;
  if (path.startsWith('/__dsh_vscode/')) return false;
  if (path.includes('\\') || path.includes('#') || path.includes(' ')) return false;
  // 拒绝控制字符（含换行/回车/NUL）；空格已在上方显式拒绝（路径里应已编码）
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  return true;
}

/** 由代理 origin 派生允许集合（127.0.0.1 ↔ localhost 同端口互换） */
function buildAllowedOrigins(origin: string | undefined): Set<string> {
  const out = new Set<string>();
  if (origin === undefined || origin === '') return out;
  out.add(origin);
  try {
    const parsed = new URL(origin);
    if (parsed.hostname === '127.0.0.1') {
      out.add(`http://localhost:${parsed.port}`);
    } else if (parsed.hostname === 'localhost') {
      out.add(`http://127.0.0.1:${parsed.port}`);
    }
  } catch {
    // 非法 origin 只保留原值
  }
  return out;
}

function queryParam(rawUrl: string, name: string): string | null {
  const queryAt = rawUrl.indexOf('?');
  if (queryAt < 0) return null;
  const params = new URLSearchParams(rawUrl.slice(queryAt + 1));
  return params.get(name);
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
