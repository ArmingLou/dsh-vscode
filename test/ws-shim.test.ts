// test/ws-shim.test.ts — 页面 WebSocket shim 的行为测试（vm + 假 fetch/window）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { WS_SHIM_JS } from '../src/service/ws-shim';

const WEBKIT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const CHROMIUM_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

class FakeEvent {
  type: string;
  constructor(type: string) {
    this.type = type;
  }
}

class FakeMessageEvent extends FakeEvent {
  data: unknown;
  constructor(type: string, opts: { data: unknown }) {
    super(type);
    this.data = opts.data;
  }
}

class FakeCloseEvent extends FakeEvent {
  code: number;
  reason: string;
  wasClean: boolean;
  constructor(type: string, opts: { code: number; reason: string; wasClean: boolean }) {
    super(type);
    this.code = opts.code;
    this.reason = opts.reason;
    this.wasClean = opts.wasClean;
  }
}

/** 假原生 WebSocket：用于断言“非 WebKit / 跨 host”时 shim 不接管 */
class FakeNativeWS {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  url: string;
  readyState = 0;
  constructor(url: string) {
    this.url = String(url);
  }
  send(): void {}
  close(): void {}
}

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function response(body: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

interface ShimEnv {
  win: { location: Record<string, string>; WebSocket: unknown };
  /** 触发 window pagehide（测试 sendBeacon 清理） */
  pageHide: () => void;
  /** sendBeacon 收到的 URL 列表 */
  beacons: string[];
}

function loadShim(config: {
  ua: string;
  search?: string;
  /** 模拟代理注入的 window.__DSH_WS_TRANSPORT__（缺省不设置，走 auto） */
  transport?: 'auto' | 'native' | 'tunnel';
  fetchImpl: (url: string, init?: { method?: string; body?: string }) => Promise<FakeResponse>;
}): ShimEnv {
  const location = {
    protocol: 'http:',
    host: '127.0.0.1:1234',
    origin: 'http://127.0.0.1:1234',
    href: 'http://127.0.0.1:1234/',
    search: config.search ?? '',
  };
  const pageHandlers: Array<() => void> = [];
  const beacons: string[] = [];
  const win: Record<string, unknown> = {
    location,
    WebSocket: FakeNativeWS as unknown,
    addEventListener: (type: string, fn: () => void) => {
      if (type === 'pagehide' || type === 'beforeunload') pageHandlers.push(fn);
    },
    removeEventListener: () => undefined,
  };
  if (config.transport !== undefined) win.__DSH_WS_TRANSPORT__ = config.transport;
  const sandbox: Record<string, unknown> = {
    window: win,
    navigator: {
      userAgent: config.ua,
      sendBeacon: (url: string) => {
        beacons.push(url);
        return true;
      },
    },
    fetch: (url: string, init?: { method?: string; body?: string }) => config.fetchImpl(String(url), init),
    URL,
    Blob,
    AbortController,
    MessageEvent: FakeMessageEvent,
    CloseEvent: FakeCloseEvent,
    Event: FakeEvent,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    JSON,
    Object,
    Array,
    String,
    Math,
    Promise,
    Error,
    TypeError,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(WS_SHIM_JS, sandbox);
  return {
    win: win as unknown as ShimEnv['win'],
    pageHide: () => {
      for (const handler of pageHandlers.slice()) handler();
    },
    beacons,
  };
}

interface ShimSocket {
  onopen: (() => void) | null;
  send: (data: unknown) => void;
  close: (code?: number, reason?: string) => void;
  readyState: number;
  addEventListener: (type: string, fn: (ev: { data?: string; code?: number; wasClean?: boolean }) => void) => void;
}

function openSocket(win: ShimEnv['win'], url = 'ws://127.0.0.1:1234/api/remote.mux'): ShimSocket {
  const WS = win.WebSocket as new (url: string) => ShimSocket;
  return new WS(url);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

async function until(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('until timeout');
    await new Promise((r) => setTimeout(r, 2));
  }
}

test('shim：WebKit 下 open → message → send，上游正常 close(1000) 不触发 error', async () => {
  const events: string[] = [];
  const sent: string[] = [];
  const closeGate = deferred<void>();
  let recvCount = 0;

  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) return Promise.resolve(response({ id: 's1' }));
      if (url.includes('/__dsh_vscode/ws/recv?id=')) {
        recvCount += 1;
        if (recvCount === 1) return Promise.resolve(response({ messages: ['hi'] }));
        if (recvCount === 2) return closeGate.promise.then(() => response({ messages: [] }));
        return Promise.resolve(response({ messages: [], closed: true, clean: true, code: 1000, reason: 'bye' }));
      }
      if (url.includes('/__dsh_vscode/ws/send?id=')) {
        sent.push(url);
        return Promise.resolve(response({ ok: true }));
      }
      if (url.includes('/__dsh_vscode/ws/close?id=')) return Promise.resolve(response({ ok: true }));
      return Promise.resolve(response({}));
    },
  });

  const ws = openSocket(env.win);
  ws.onopen = () => events.push('open');
  ws.addEventListener('message', (ev) => events.push('msg:' + String(ev.data)));
  ws.addEventListener('error', () => events.push('error'));
  ws.addEventListener('close', (ev) => events.push('close:' + String(ev.code) + ':' + String(ev.wasClean)));

  await until(() => events.includes('open'));
  ws.send('out');
  await until(() => sent.length === 1);
  closeGate.resolve();
  await until(() => events.some((e) => e.startsWith('close:')));

  assert.deepEqual(events.slice(0, 2), ['open', 'msg:hi']);
  assert.ok(!events.includes('error'), '正常 close(1000) 不应先触发 error');
  assert.ok(events.includes('close:1000:true'), 'close 应为 clean 且带 1000');
});

test('shim：并发 send 按调用顺序串行发出（A 未完成时 B 不发出）', async () => {
  const sendCalls: string[] = [];
  const gateA = deferred<void>();
  // recv 永久挂起，避免测试期间产生噪音
  const recvPending = new Promise<FakeResponse>(() => undefined);

  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url, init) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) return Promise.resolve(response({ id: 's1' }));
      if (url.includes('/__dsh_vscode/ws/recv?id=')) return recvPending;
      if (url.includes('/__dsh_vscode/ws/send?id=')) {
        const body = JSON.parse(init?.body ?? '{}') as { data?: string };
        sendCalls.push(body.data ?? '');
        if (body.data === 'A') return gateA.promise.then(() => response({ ok: true }));
        return Promise.resolve(response({ ok: true }));
      }
      return Promise.resolve(response({ ok: true }));
    },
  });

  const ws = openSocket(env.win);
  await until(() => ws.readyState === 1);
  ws.send('A');
  ws.send('B');
  await until(() => sendCalls.length === 1);
  assert.deepEqual(sendCalls, ['A'], 'B 必须等 A 的请求完成后再发出');
  gateA.resolve();
  await until(() => sendCalls.length === 2);
  assert.deepEqual(sendCalls, ['A', 'B'], '发送顺序必须保持调用顺序');
});

test('shim：close 后立即重连时，新 open 等待旧 close 完成（close→open 屏障）', async () => {
  const openUrls: string[] = [];
  let idSeq = 0;
  const closeGate = deferred<void>();
  // recv 挂起
  const recvPending = new Promise<FakeResponse>(() => undefined);

  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) {
        idSeq += 1;
        openUrls.push(url);
        return Promise.resolve(response({ id: 's' + idSeq }));
      }
      if (url.includes('/__dsh_vscode/ws/recv?id=')) return recvPending;
      if (url.includes('/__dsh_vscode/ws/close?id=')) return closeGate.promise.then(() => response({ ok: true }));
      return Promise.resolve(response({ ok: true }));
    },
  });

  const ws1 = openSocket(env.win);
  await until(() => ws1.readyState === 1);
  assert.equal(openUrls.length, 1);
  ws1.close(4000, 'reconnect');
  const ws2 = openSocket(env.win);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(openUrls.length, 1, '旧 close 未完成前，新 open 不得发出');
  closeGate.resolve();
  await until(() => openUrls.length === 2);
  await until(() => ws2.readyState === 1);
});

test('shim：recv 非 2xx 时不忙循环，直接 error + close', async () => {
  const events: string[] = [];
  let recvCalls = 0;
  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) return Promise.resolve(response({ id: 's1' }));
      if (url.includes('/__dsh_vscode/ws/recv?id=')) {
        recvCalls += 1;
        return Promise.resolve(response({ error: 'boom' }, 500));
      }
      return Promise.resolve(response({ ok: true }));
    },
  });
  const ws = openSocket(env.win);
  ws.addEventListener('error', () => events.push('error'));
  ws.addEventListener('close', () => events.push('close'));
  await until(() => events.includes('close'));
  assert.ok(events.includes('error'));
  assert.equal(recvCalls, 1, '非 2xx 应直接关闭，不应重试/忙循环');
});

test('shim：CONNECTING 阶段 close() 立即 clean 关闭，并为已建立的会话补发 close', async () => {
  const events: string[] = [];
  const openGate = deferred<FakeResponse>();
  const closedIds: string[] = [];
  let openCalled = false;
  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) {
        openCalled = true;
        return openGate.promise;
      }
      if (url.includes('/__dsh_vscode/ws/close?id=')) {
        closedIds.push(url);
        return Promise.resolve(response({ ok: true }));
      }
      if (url.includes('/__dsh_vscode/ws/recv?id=')) {
        return new Promise<FakeResponse>(() => undefined);
      }
      return Promise.resolve(response({ ok: true }));
    },
  });
  const ws = openSocket(env.win);
  ws.addEventListener('error', () => events.push('error'));
  ws.addEventListener('close', (ev) => events.push('close:' + String(ev.code)));
  await until(() => openCalled, 1000);
  ws.close();
  await until(() => events.some((e) => e.startsWith('close:')));
  assert.deepEqual(events, ['close:1000'], 'CONNECTING 阶段 close 应 clean 关闭且无 error');
  openGate.resolve(response({ id: 'late' }));
  await until(() => closedIds.length === 1);
  assert.ok(closedIds[0].includes('id=late'), 'open 返回后应补发 close 清理服务端会话');
});

test('shim：pagehide 使用 sendBeacon 关闭活跃会话', async () => {
  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) return Promise.resolve(response({ id: 's1' }));
      if (url.includes('/__dsh_vscode/ws/recv?id=')) return new Promise<FakeResponse>(() => undefined);
      return Promise.resolve(response({ ok: true }));
    },
  });
  const ws = openSocket(env.win);
  await until(() => ws.readyState === 1);
  env.pageHide();
  assert.equal(env.beacons.length, 1);
  assert.ok(env.beacons[0].includes('/__dsh_vscode/ws/close?id=s1'));
});

test('shim：Chromium / Electron / Edge 保持原生 WebSocket', () => {
  const env = loadShim({ ua: CHROMIUM_UA, fetchImpl: () => Promise.resolve(response({})) });
  assert.equal(env.win.WebSocket, FakeNativeWS, 'Chromium 环境不得替换 window.WebSocket');
});

test('shim：?dsh_native_ws=1 时禁用隧道（保持原生）', () => {
  const env = loadShim({
    ua: WEBKIT_UA,
    search: '?dsh_native_ws=1',
    fetchImpl: () => Promise.resolve(response({})),
  });
  assert.equal(env.win.WebSocket, FakeNativeWS, '显式禁用时应保持原生 WebSocket');
});

test('shim：跨 host 的 ws 地址回退原生 WebSocket', () => {
  const env = loadShim({ ua: WEBKIT_UA, fetchImpl: () => Promise.resolve(response({})) });
  const WS = env.win.WebSocket as new (url: string) => unknown;
  const ws = new WS('ws://other.example:9999/api/remote.mux');
  assert.ok(ws instanceof FakeNativeWS, 'host 与 location.host 不一致时应回退原生');
});

test('shim：open 非 2xx（如 409/502）→ error + close，不永久停在 CONNECTING', async () => {
  const events: string[] = [];
  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) return Promise.resolve(response({ error: 'conflict' }, 409));
      return Promise.resolve(response({}));
    },
  });
  const ws = openSocket(env.win);
  ws.addEventListener('open', () => events.push('open'));
  ws.addEventListener('error', () => events.push('error'));
  ws.addEventListener('close', (ev) => events.push('close:' + String(ev.code)));
  await until(() => events.some((e) => e.startsWith('close:')));
  assert.deepEqual(events, ['error', 'close:1006'], '失败 open 应立即 error+close');
  assert.equal(ws.readyState, 3);
});

test('shim：上游 close 帧应用码 4000 一律 clean close，不报 error', async () => {
  const events: string[] = [];
  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) return Promise.resolve(response({ id: 's1' }));
      if (url.includes('/__dsh_vscode/ws/recv?id=')) {
        return Promise.resolve(response({ messages: [], closed: true, clean: true, code: 4000, reason: 'app-close' }));
      }
      return Promise.resolve(response({ ok: true }));
    },
  });
  const ws = openSocket(env.win);
  ws.addEventListener('error', () => events.push('error'));
  ws.addEventListener('close', (ev) => events.push('close:' + String(ev.code) + ':' + String(ev.wasClean)));
  await until(() => events.some((e) => e.startsWith('close:')));
  assert.deepEqual(events, ['close:4000:true'], '收到 close 帧（任意码）应 clean，无 error');
});

test('shim：未收到 close 帧的传输层异常仍触发 error + 1006 close', async () => {
  const events: string[] = [];
  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) return Promise.resolve(response({ id: 's1' }));
      if (url.includes('/__dsh_vscode/ws/recv?id=')) {
        return Promise.resolve(response({ messages: [], closed: true, clean: false, code: 1006, reason: 'socket fail' }));
      }
      return Promise.resolve(response({ ok: true }));
    },
  });
  const ws = openSocket(env.win);
  ws.addEventListener('error', () => events.push('error'));
  ws.addEventListener('close', (ev) => events.push('close:' + String(ev.code) + ':' + String(ev.wasClean)));
  await until(() => events.some((e) => e.startsWith('close:')));
  assert.deepEqual(events, ['error', 'close:1006:false'], '传输异常应 error + 非 clean close');
});

test('shim：close 排在已排队 send 之后（pending send 不被丢弃）', async () => {
  const order: string[] = [];
  const gateA = deferred<void>();
  const recvPending = new Promise<FakeResponse>(() => undefined);
  const env = loadShim({
    ua: WEBKIT_UA,
    fetchImpl: (url, init) => {
      if (url.endsWith('/__dsh_vscode/ws/open')) return Promise.resolve(response({ id: 's1' }));
      if (url.includes('/__dsh_vscode/ws/recv?id=')) return recvPending;
      if (url.includes('/__dsh_vscode/ws/send?id=')) {
        const body = JSON.parse(init?.body ?? '{}') as { data?: string };
        order.push('send:' + String(body.data));
        if (body.data === 'A') return gateA.promise.then(() => response({ ok: true }));
        return Promise.resolve(response({ ok: true }));
      }
      if (url.includes('/__dsh_vscode/ws/close?id=')) {
        order.push('close');
        return Promise.resolve(response({ ok: true }));
      }
      return Promise.resolve(response({ ok: true }));
    },
  });
  const ws = openSocket(env.win);
  await until(() => ws.readyState === 1);
  ws.send('A');
  ws.send('B');
  ws.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ['send:A'], 'A 未完成时 B 与 close 都不能越过');
  gateA.resolve();
  await until(() => order.includes('close'));
  assert.deepEqual(order, ['send:A', 'send:B', 'close'], 'close 必须排在所有已排队 send 之后');
});

test('shim：dsh.wsTransport=native 时即使 WebKit 也保持原生 WebSocket', () => {
  const env = loadShim({ ua: WEBKIT_UA, transport: 'native', fetchImpl: () => Promise.resolve(response({})) });
  assert.equal(env.win.WebSocket, FakeNativeWS, 'native 模式不得替换 window.WebSocket');
});

test('shim：dsh.wsTransport=auto 时 WebKit 仍走隧道（替换 window.WebSocket）', () => {
  const env = loadShim({ ua: WEBKIT_UA, transport: 'auto', fetchImpl: () => Promise.resolve(response({})) });
  assert.notEqual(env.win.WebSocket, FakeNativeWS, 'auto + WebKit 应替换为隧道 WebSocket');
});

test('shim：dsh.wsTransport=tunnel 时即使 Chromium 也走隧道', () => {
  const env = loadShim({ ua: CHROMIUM_UA, transport: 'tunnel', fetchImpl: () => Promise.resolve(response({})) });
  assert.notEqual(env.win.WebSocket, FakeNativeWS, 'tunnel 模式在 Chromium 下也必须替换为隧道');
});

test('shim：dsh.wsTransport=native 时 Chromium 保持原生 WebSocket', () => {
  const env = loadShim({ ua: CHROMIUM_UA, transport: 'native', fetchImpl: () => Promise.resolve(response({})) });
  assert.equal(env.win.WebSocket, FakeNativeWS);
});

test('shim：dsh.wsTransport=tunnel 时 WebKit 仍走隧道', () => {
  const env = loadShim({ ua: WEBKIT_UA, transport: 'tunnel', fetchImpl: () => Promise.resolve(response({})) });
  assert.notEqual(env.win.WebSocket, FakeNativeWS);
});

test('shim：URL 调试参数 dsh_native_ws=1 优先级高于 tunnel 配置（强制原生）', () => {
  const env = loadShim({
    ua: WEBKIT_UA,
    transport: 'tunnel',
    search: '?dsh_native_ws=1',
    fetchImpl: () => Promise.resolve(response({})),
  });
  assert.equal(env.win.WebSocket, FakeNativeWS, 'URL 参数应覆盖 dsh.wsTransport');
});

test('shim：非法传输标记回落 auto（WebKit 走隧道、Chromium 原生）', () => {
  const webkit = loadShim({ ua: WEBKIT_UA, transport: 'retry' as unknown as 'auto', fetchImpl: () => Promise.resolve(response({})) });
  assert.notEqual(webkit.win.WebSocket, FakeNativeWS, '非法值在 WebKit 下按 auto 走隧道');
  const chromium = loadShim({ ua: CHROMIUM_UA, transport: 'retry' as unknown as 'auto', fetchImpl: () => Promise.resolve(response({})) });
  assert.equal(chromium.win.WebSocket, FakeNativeWS, '非法值在 Chromium 下按 auto 用原生');
});
