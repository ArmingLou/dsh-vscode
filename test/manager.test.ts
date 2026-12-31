// test/manager.test.ts — 服务管理器状态机的单元测试（假探测 + 假子进程）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ServiceManager,
  isNoOpenStderr,
  extractAuthToken,
  normalizePositiveMsOption,
  normalizeNonNegativeMsOption,
  normalizeJitterRatioOption,
  computeProxyRetryDelayMs,
  computeProxyRetryMinWakeDelayMs,
  computeStartupProbePollDelay,
  type ManagerDeps,
  type PortConflictDecision,
  type SharedStopAskInfo,
  type OwnedStopAskInfo,
  type UsersRecord,
  type UsersStore,
} from '../src/service/manager';
import type { ProbeResult } from '../src/service/detect';
import type { ChildProcessLike, ProcessRunner } from '../src/service/process';

/** 假子进程（同 process.test.ts 的 FakeChild） */
class FakeChild implements ChildProcessLike {
  pid = 1234;
  killed: string[] = [];
  exitCbs: ((code: number | null) => void)[] = [];
  errorCbs: ((err: Error) => void)[] = [];
  stdoutDataCb: ((chunk: Buffer) => void) | null = null;
  stdout = { on: (_e: 'data', _cb: (chunk: Buffer) => void): void => {
    if (_e === 'data') this.stdoutDataCb = _cb;
  } };
  stderrDataCb: ((chunk: Buffer) => void) | null = null;
  stderr = { on: (_e: 'data', _cb: (chunk: Buffer) => void): void => {
    if (_e === 'data') this.stderrDataCb = _cb;
  } };
  on(event: 'exit' | 'error', cb: (...args: never[]) => void): void {
    if (event === 'exit') this.exitCbs.push(cb as (code: number | null) => void);
    else this.errorCbs.push(cb as (err: Error) => void);
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.killed.push(signal ?? 'SIGTERM');
    return true;
  }
  emitExit(code: number | null = null): void {
    for (const cb of [...this.exitCbs]) cb(code);
  }
  emitStdout(text: string): void {
    this.stdoutDataCb?.(Buffer.from(text));
  }
  emitStderr(text: string): void {
    this.stderrDataCb?.(Buffer.from(text));
  }
}

interface Harness {
  manager: ServiceManager;
  probeQueue: ProbeResult[];   // 探测结果队列，取完后循环最后一个
  child: FakeChild | null;
  spawnCount: number;
  spawnOpenInBrowser: boolean[]; // 每次 startDsh 传入的 openInBrowser（用于断言 --no-open 兜底）
  probeCount: number;           // 探测调用次数，用于断言定时器已清理
  probeTimeouts: (number | undefined)[]; // 每次探测收到的超时（断言启动期/运行期超时分离）
  probeTokens: (string | null)[]; // 每次探测收到的访问令牌（null=未带令牌）
  probeCookies: (string | null)[]; // 每次探测收到的会话 Cookie（null=未带 Cookie）
  states: string[];             // 记录状态变化序列
  proxyStarts: number;          // 假代理 start() 次数（断言代理生命周期）
  proxyStops: number;           // 假代理 stop() 次数
  proxyCreations: { target: { host: string; port: number }; token: string; initialCookie?: string }[]; // 每次创建的 target/token/cookie
  cookieJar: Map<string, string>; // 内存会话 Cookie 存储（键 host:port；模拟 globalState）
  persistTokenCalls: string[];    // onPersistExternalToken 收到的令牌记录（'token' 决策验证有效后）
  tokenJar: Map<string, string>; // 内存最后一次启动令牌存储（键 host:port；模拟 globalState 的 dsh.lastLaunchToken@…）
  lastTokenLoads: number;        // lastTokenStore.load() 调用次数（断言开关关闭时不读取）
  ownerJar: Map<string, number>;  // 内存跨窗口 owner pid 记录（键 host:port；模拟 globalState 的 dsh.ownerPid@…）
  externalKillCalls: number[];    // 强停记录：每次 externalProcess.stop(pid) 收到的 pid
  externalAlive: Map<number, boolean>; // externalProcess.isAlive 的存活覆写（缺省 true=存活）
  listenerPid: number | null;      // findListenerPid 返回的端口监听 pid（默认 null=未定位）
  listenerCalls: number;           // findListenerPid 调用次数
  usersJar: Map<string, number[]>; // 内存使用者注册表（键 host:port → 使用中窗口 pid 列表；模拟 globalState 的 dsh.users@…）
}

function makeHarness(opts?: Partial<Parameters<ServiceManager['reconfigure']>[0]>, depsOpts?: Partial<ManagerDeps>): Harness {
  const h: Harness = {
    manager: null as unknown as ServiceManager,
    probeQueue: [],
    child: null,
    spawnCount: 0,
    spawnOpenInBrowser: [],
    probeCount: 0,
    probeTimeouts: [],
    probeTokens: [],
    probeCookies: [],
    states: [],
    proxyStarts: 0,
    proxyStops: 0,
    proxyCreations: [],
    cookieJar: new Map(),
    persistTokenCalls: [],
    tokenJar: new Map(),
    lastTokenLoads: 0,
    ownerJar: new Map(),
    externalKillCalls: [],
    externalAlive: new Map(),
    listenerPid: null,
    listenerCalls: 0,
    usersJar: new Map(),
  };
  const probeService = async (_host: string, _port: number, _timeoutMs?: number, token?: string, cookie?: string): Promise<ProbeResult> => {
    h.probeCount += 1;
    h.probeTimeouts.push(_timeoutMs);
    h.probeTokens.push(token ?? null);
    h.probeCookies.push(cookie ?? null);
    return h.probeQueue.length > 1 ? h.probeQueue.shift()! : h.probeQueue[0];
  };
  const processRunner: ProcessRunner = {
    startDsh: (o) => {
      h.spawnCount += 1;
      h.spawnOpenInBrowser.push(o?.openInBrowser ?? false);
      h.child = new FakeChild();
      return h.child;
    },
    stopChild: async (c) => {
      c.kill('SIGTERM');
      c.kill('SIGKILL');
    },
    lastChild: null,
    // 模拟真实 runner 记录启动命令（manager 据此写「启动命令」日志）
    lastStart: { command: 'node', args: ['bin.js', 'web', '--host', '127.0.0.1', '--port', '3080'] },
  };
  // 默认注入假代理：记录创建参数与生命周期（不占真实端口，保持测试隔离）
  const fakeProxyFactory = (opts: { target: { host: string; port: number }; token: string; initialCookie?: string }) => {
    h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
    return {
      url: `http://127.0.0.1:${59000 + h.proxyCreations.length}/`,
      // 模拟真实代理：令牌交换后持有会话 Cookie（供上层持久化）；预置 Cookie 模式直接透传
      sessionCookie: opts.initialCookie ?? (opts.token ? `session-${opts.token}` : null),
      start: async () => {
        h.proxyStarts += 1;
      },
      stop: async () => {
        h.proxyStops += 1;
      },
      setToken: async () => {},
    };
  };
  h.manager = new ServiceManager(
    {
      host: '127.0.0.1', port: 3080, extraArgs: [], autoStart: true,
      timeoutMs: 100, pollMs: 5, ...opts,
    },
    {
      probeService,
      processRunner,
      log: () => {},
      startTimeoutMs: 50,
      // 99.0.9 启动加固：既有用例默认关闭 foreign 复探与首次交换宽限，保持 v99.0.8 时序；
      // 专项用例分别注入正数验证新行为（避免每个旧用例多吃 ~1.5s / 悬挂 500ms 定时器）。
      foreignRecheckAttempts: 0,
      proxyFirstExchangeGraceMs: 0,
      proxyFactory: fakeProxyFactory,
      // 内存会话 Cookie 存储（模拟 globalState；跨复用路径断言用）
      cookieStore: {
        load: (host, port) => h.cookieJar.get(`${host}:${port}`) ?? null,
        save: (host, port, cookie) => { h.cookieJar.set(`${host}:${port}`, cookie); },
        clear: (host, port) => { h.cookieJar.delete(`${host}:${port}`); },
      },
      // 内存最后一次启动令牌存储（模拟 globalState 的 dsh.lastLaunchToken@host:port）
      lastTokenStore: {
        load: (host, port) => { h.lastTokenLoads += 1; return h.tokenJar.get(`${host}:${port}`) ?? null; },
        save: (host, port, token) => { h.tokenJar.set(`${host}:${port}`, token); },
        clear: (host, port) => { h.tokenJar.delete(`${host}:${port}`); },
      },
      // 内存跨窗口 owner pid 记录（模拟 globalState 的 dsh.ownerPid@host:port）
      ownerStore: {
        load: (host, port) => h.ownerJar.get(`${host}:${port}`) ?? null,
        save: (host, port, pid) => { h.ownerJar.set(`${host}:${port}`, pid); },
        clear: (host, port) => { h.ownerJar.delete(`${host}:${port}`); },
      },
      // 假外部进程控制：记录强停调用；isAlive 默认按 externalAlive 覆写（缺省判定存活）
      externalProcess: {
        isAlive: (pid) => h.externalAlive.get(pid) ?? true,
        stop: async (pid) => { h.externalKillCalls.push(pid); },
      },
      // 假端口监听解析：默认 null（未定位）；专项用例设 h.listenerPid 验证 owner 记录缺失/失效路径
      findListenerPid: async () => {
        h.listenerCalls += 1;
        return h.listenerPid;
      },
      // 内存使用者注册表（模拟 globalState 的 dsh.users@host:port；键值直接存 pid 列表）
      usersStore: {
        load: (host, port) => {
          const list = h.usersJar.get(`${host}:${port}`);
          return list === undefined ? null : { extPids: [...list] };
        },
        save: (host, port, record) => { h.usersJar.set(`${host}:${port}`, [...record.extPids]); },
        clear: (host, port) => { h.usersJar.delete(`${host}:${port}`); },
      },
      // 记录 'token' 决策验证有效后的持久化回调（默认无副作用；需要决策的用例在 depsOpts 注入 askPortConflict）
      onPersistExternalToken: (token) => { h.persistTokenCalls.push(token); },
      // 持久日志镜像默认静音：manager 的 persistLog 会把退出路径关键分支同步落
      // consoleLog（生产为 console.log → exthost 日志）；测试默认丢弃避免污染输出，
      // 需要断言日志的用例覆写收集。
      consoleLog: () => {},
      // 关闭退出复查窗口（≤0=跳过）：既有用例保持 v0.3.11 前时序；复查逻辑由专测覆盖
      exitRecheckDelayMs: 0,
      ...depsOpts,
    },
  );
  h.manager.onChange((s) => h.states.push(s.state));
  return h;
}

test('探测到 dsh：直接复用（owned=false），不启动子进程', async () => {
  const h = makeHarness();
  h.probeQueue = ['dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false);
  assert.equal(s.url, 'http://127.0.0.1:3080/');
  assert.equal(h.spawnCount, 0);
  assert.deepEqual(h.states, ['detecting', 'ready']);
  h.manager.dispose();
});

test('探测到外来服务：failed + err.portOccupied', async () => {
  const h = makeHarness();
  h.probeQueue = ['foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  assert.equal(h.spawnCount, 0);
  h.manager.dispose();
});

test('端口被占用：自动临时替换端口、弹窗通知、用新端口启动就绪', async () => {
  const logs: string[] = [];
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness(undefined, {
    log: (line) => logs.push(line),
    onPortFallback: (a, b) => fallbackCalls.push([a, b]),
  });
  // 初始探测 foreign → 候选 3081 探测 down → spawn 后等待循环探测 dsh
  h.probeQueue = ['foreign', 'down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.error, null);
  assert.equal(s.url, 'http://127.0.0.1:3081/'); // 运行时替换为临时端口
  assert.deepEqual(fallbackCalls, [[3080, 3081]]); // 弹窗通知（requested, fallback）
  assert.ok(logs.some((l) => l.includes('临时改用端口 3081')));
  assert.ok(logs.some((l) => l.includes('启动命令'))); // 记录实际启动命令
  h.manager.dispose();
});

test('端口被占用且候选端口全部被占用：failed + err.portOccupied，不弹窗', async () => {
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness(undefined, { onPortFallback: (a, b) => fallbackCalls.push([a, b]) });
  h.probeQueue = ['foreign']; // 全部候选（50 个）探测循环返回 foreign
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  assert.equal(h.spawnCount, 0);
  assert.equal(fallbackCalls.length, 0);
  h.manager.dispose();
});

test('端口被占用且 autoStart=false：直接报占用，不替换端口', async () => {
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness({ autoStart: false }, { onPortFallback: (a, b) => fallbackCalls.push([a, b]) });
  h.probeQueue = ['foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  assert.equal(h.spawnCount, 0);
  assert.equal(fallbackCalls.length, 0);
  h.manager.dispose();
});

test('服务未运行且 autoStart=false：failed + err.notRunning', async () => {
  const h = makeHarness({ autoStart: false });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.notRunning');
  assert.equal(h.spawnCount, 0);
  h.manager.dispose();
});

test('自动启动成功：down,down,dsh → ready(owned=true)，状态序列正确', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.spawnCount, 1);
  assert.deepEqual(h.states, ['detecting', 'starting', 'waiting', 'ready']);
  h.manager.dispose();
});

test('启动超时：failed + err.startTimeout', async () => {
  const h = makeHarness();
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.startTimeout');
  assert.equal(s.errorVars?.seconds, 0); // startTimeoutMs=50 → round(50/1000)=0（真实环境为 15 秒）
  h.manager.dispose();
});

test('等待中子进程退出且换端口无望（候选全被占）：failed + err.startCrashed', async () => {
  const h = makeHarness();
  // 初始探测 down → spawn；崩溃后自愈探测 down；findFreePort 候选探测 foreign（全被占）→ 报启动崩溃
  h.probeQueue = ['down', 'down', 'foreign'];
  const p = h.manager.ensureRunning();
  // 第一次探测后子进程已 spawn，模拟崩溃
  await new Promise((r) => setTimeout(r, 1));
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.startCrashed');
  h.manager.dispose();
});

test('等待中子进程退出且端口被抢占（非 dsh）：自动换端口重启 → ready', async () => {
  const logs: string[] = [];
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness(undefined, {
    log: (line) => logs.push(line),
    onPortFallback: (a, b) => fallbackCalls.push([a, b]),
  });
  // 初始探测 down → spawn#1；首轮轮询 down；崩溃后自愈探测 down；findFreePort 候选 3081 down → 换端口；
  // 递归 doStart 探测 3081 down → spawn#2；等待循环探测 dsh → ready
  h.probeQueue = ['down', 'down', 'down', 'down', 'down', 'dsh'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  h.child?.emitExit(1); // 模拟启动期间端口被抢占（如 WSL/Windows localhost 共享冲突）
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.error, null);
  assert.equal(s.url, 'http://127.0.0.1:3081/'); // 运行时替换为临时端口
  assert.deepEqual(fallbackCalls, [[3080, 3081]]); // 弹窗通知
  assert.equal(h.spawnCount, 2); // 换端口后重新启动一次
  assert.ok(logs.some((l) => l.includes('子进程启动失败退出') && l.includes('3081')));
  h.manager.dispose();
});

test('等待中子进程退出但端口已有 dsh（残留实例自愈）：复用 → ready(owned=false)', async () => {
  const h = makeHarness();
  // 第一次探测 down → spawn；等待循环首轮轮询 down；子进程崩溃后的自愈探测命中 dsh
  h.probeQueue = ['down', 'down', 'dsh'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  h.child?.emitExit(1); // 模拟新实例因 EADDRINUSE 崩溃退出
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false); // 复用外部（残留）服务，插件不拥有它
  assert.equal(s.error, null);
  h.manager.dispose();
});

test('ready 后子进程意外退出：不自动回 idle/不改界面，仅清理内部状态（owner 记录/代理）', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  const before = h.manager.getSnapshot();
  assert.equal(before.state, 'ready');
  assert.ok(before.url, '已就绪应有 URL');
  h.child?.emitExit(1);
  const after = h.manager.getSnapshot();
  assert.equal(after.state, 'ready', '子进程意外退出不得自动置 idle（界面保留）');
  assert.equal(after.url, before.url, '快照 URL 保留（不触发 provider 重渲染断开页）');
  assert.equal(after.embedUrl, before.embedUrl, '快照 embedUrl 保留');
  await new Promise((r) => setTimeout(r, 5)); // 等 void 的异步记录清理完成
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '意外退出应清除 owner 记录');
  h.manager.dispose();
});

test('spawn 报 ENOENT：failed + err.dshNotFound（不空等超时）', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'down', 'down'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  // 模拟 dsh 命令不存在
  const err = Object.assign(new Error('spawn dsh ENOENT'), { code: 'ENOENT' });
  for (const cb of h.child!.errorCbs) cb(err);
  const s = await p;
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.dshNotFound');
  h.manager.dispose();
});

test('error 事件报 EINVAL：failed + err.spawnEinval 且带 cwd（不空等超时）', async () => {
  const h = makeHarness({ cwd: '\\\\wsl.localhost\\Ubuntu\\home' });
  h.probeQueue = ['down', 'down', 'down'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  // 模拟 Windows 上非法 spawn 参数（EINVAL 同步异常经 error 事件异步到达）
  const err = Object.assign(new Error('spawn dsh.cmd EINVAL'), { code: 'EINVAL' });
  for (const cb of h.child!.errorCbs) cb(err);
  const s = await p;
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.spawnEinval');
  assert.equal(s.errorVars?.cwd, '\\\\wsl.localhost\\Ubuntu\\home');
  h.manager.dispose();
});

test('startDsh 同步抛 EINVAL：failed + err.spawnEinval（doStart catch 分支）', async () => {
  const logs: string[] = [];
  const h = makeHarness({ cwd: '\\\\wsl.localhost\\Ubuntu\\home' }, {
    processRunner: {
      startDsh: () => {
        throw Object.assign(new Error('spawn dsh.cmd EINVAL'), { code: 'EINVAL' });
      },
      stopChild: async () => {},
      lastChild: null,
    },
    log: (line) => logs.push(line),
  });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.spawnEinval');
  assert.equal(s.errorVars?.cwd, '\\\\wsl.localhost\\Ubuntu\\home');
  // 日志应记录 code 与 cwd，且不再误报「未找到命令」
  assert.ok(logs.some((l) => l.includes('code=EINVAL') && l.includes('cwd=\\\\wsl.localhost\\Ubuntu\\home')));
  h.manager.dispose();
});

test('startDsh 抛 NODE_NOT_FOUND（Windows 找不到 node.exe）：failed + err.nodeNotFound', async () => {
  const h = makeHarness(undefined, {
    processRunner: {
      startDsh: () => {
        throw Object.assign(new Error('node.exe not found in PATH (dsh shim at C:\\npm\\dsh.cmd)'), { code: 'NODE_NOT_FOUND' });
      },
      stopChild: async () => {},
      lastChild: null,
    },
  });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.nodeNotFound'); // 与「未找到 dsh」区分，提示安装/加 PATH Node.js
  h.manager.dispose();
});

test('stop() 只停插件自启的子进程', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  await h.manager.stop();
  assert.deepEqual(h.child!.killed, ['SIGTERM', 'SIGKILL']);
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('复用外部服务时 stop() 不杀任何进程', async () => {
  const h = makeHarness();
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  await h.manager.stop();
  assert.equal(h.spawnCount, 0);
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('ensureRunning 并发幂等：只 spawn 一次', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  const [a, b] = await Promise.all([h.manager.ensureRunning(), h.manager.ensureRunning()]);
  assert.equal(a.state, 'ready');
  assert.equal(b.state, 'ready');
  assert.equal(h.spawnCount, 1);
  h.manager.dispose();
});

test('reconfigure 换端口：自启服务先停再按新端口启动', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  const oldChild = h.child!; // 捕获旧子进程引用（reconfigure 重启后 h.child 会指向新子进程）
  h.probeQueue = ['down', 'dsh'];
  const s = await h.manager.reconfigure({
    host: '127.0.0.1', port: 4000, extraArgs: [], autoStart: true, timeoutMs: 100, pollMs: 5,
  });
  assert.equal(s.state, 'ready');
  assert.ok(oldChild.killed.length > 0); // 旧服务确实被停止（SIGTERM+SIGKILL）
  assert.equal(h.manager.getTarget().port, 4000);
  h.manager.dispose();
});

test('启动等待阶段 stop()：立即停掉子进程、流程以 idle 结束（不误报崩溃）', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'down', 'down'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1)); // 子进程已 spawn，进入 waiting
  await h.manager.stop();
  h.child?.emitExit(1); // 模拟真实 kill 触发的 exit 事件竞态
  const s = await p;
  assert.equal(s.state, 'idle'); // stopRequested 判定先于 childExited，不误报 startCrashed
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.ok(h.child!.killed.length > 0); // 子进程被停掉，无孤儿
  h.manager.dispose();
});

test('就绪后不再周期健康探测：外部服务探测失败也不自动断开（不置 idle/不停代理）', async () => {
  const h = makeHarness();
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const before = h.manager.getSnapshot();
  assert.equal(before.state, 'ready');
  const probesAtReady = h.probeCount;
  h.probeQueue = ['down']; // 外部服务失联
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(h.probeCount, probesAtReady, '就绪后不得再有周期探测');
  assert.equal(h.manager.getSnapshot().state, 'ready', '探测失败不得自动回 idle');
  assert.equal(h.manager.getSnapshot().embedUrl, before.embedUrl, '快照保持');
  assert.equal(h.proxyStops, 0, '不得自动停代理');
  h.manager.dispose();
});

test('Windows spawn 带 cwd 同步抛 EINVAL 时自动去掉 cwd 重试一次并成功', async () => {
  const logs: string[] = [];
  const receivedCwds: (string | undefined)[] = []; // 记录每次 startDsh 收到的 cwd
  const h = makeHarness({ cwd: 'D:\\work\\项目' }, {
    processRunner: {
      startDsh: (opts) => {
        h.spawnCount += 1;
        receivedCwds.push(opts.cwd);
        if (opts.cwd !== undefined) {
          // 第一次（带 cwd）同步抛 EINVAL，模拟 Windows 上 .cmd 带 cwd 的已知问题
          throw Object.assign(new Error('spawn dsh.cmd EINVAL'), { code: 'EINVAL' });
        }
        // 第二次（去掉 cwd）成功返回子进程
        h.child = new FakeChild();
        return h.child;
      },
      stopChild: async (c) => {
        c.kill('SIGTERM');
        c.kill('SIGKILL');
      },
      lastChild: null,
    },
    log: (line) => logs.push(line),
  });
  h.probeQueue = ['down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.spawnCount, 2); // 第一次抛、第二次成功
  assert.deepEqual(receivedCwds, ['D:\\work\\项目', undefined]); // 第二次 cwd 为 undefined
  assert.ok(logs.some((l) => l.includes('回退'))); // 日志应含「回退」相关字样
  h.manager.dispose();
});

test('去掉 cwd 重试仍抛 EINVAL 时置 err.spawnEinval', async () => {
  const logs: string[] = [];
  const receivedCwds: (string | undefined)[] = [];
  const h = makeHarness({ cwd: '\\\\wsl.localhost\\Ubuntu\\home' }, {
    processRunner: {
      startDsh: (opts) => {
        receivedCwds.push(opts.cwd);
        // 无论是否带 cwd 都抛 EINVAL → 降级重试后仍然失败，最终 err.spawnEinval
        throw Object.assign(new Error('spawn dsh.cmd EINVAL'), { code: 'EINVAL' });
      },
      stopChild: async () => {},
      lastChild: null,
    },
    log: (line) => logs.push(line),
  });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.spawnEinval');
  assert.equal(s.errorVars?.cwd, '\\\\wsl.localhost\\Ubuntu\\home');
  assert.deepEqual(receivedCwds, ['\\\\wsl.localhost\\Ubuntu\\home', undefined]); // 重试时 cwd 为 undefined
  h.manager.dispose();
});

test('复用外部服务 stop()：回到 idle 且停止后没有任何残余探测', async () => {
  const h = makeHarness();
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  assert.equal(h.manager.getSnapshot().state, 'ready');
  await h.manager.stop();
  assert.equal(h.manager.getSnapshot().state, 'idle');
  const probesBefore = h.probeCount;
  h.probeQueue = ['foreign'];
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(h.probeCount, probesBefore, '无新增探测（无周期健康监控）');
  h.manager.dispose();
});
test('旧版 dsh 不支持 --no-open：识别 stderr 后去掉该参数原端口重启（不级联换端口）', async () => {
  const h = makeHarness({ openInBrowser: false, pollMs: 1 });
  // 探测队列：先给足 'down' 让首次启动进入 waiting（不提前命中 dsh），崩溃后二次启动再命中 'dsh'
  h.probeQueue = ['down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'dsh'];
  const done = h.manager.ensureRunning();

  // 轮询等待首次 spawn（最长 500ms），确保已进入 waiting 且子进程处理器已挂载
  const deadline = Date.now() + 500;
  while (h.spawnCount < 1 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(h.spawnCount, 1, '首次应启动子进程');
  assert.equal(h.spawnOpenInBrowser[0], false, '首次传 openInBrowser=false → 追加 --no-open');
  // stderr 先到（commander 报错），随后子进程退出 —— 模拟真实崩溃顺序
  h.child?.emitStderr("error: unknown option '--no-open'");
  h.child?.emitExit(1);

  const s = await done;
  assert.equal(s.state, 'ready', '应自动去掉 --no-open 后原端口重启并就绪');
  assert.equal(h.spawnCount, 2, '应恰好重试一次（第二次不再带 --no-open）');
  assert.equal(h.spawnOpenInBrowser[1], true, '重试时 openInBrowser=true → 不追加 --no-open');
  h.manager.dispose();
});
test('isNoOpenStderr：仅当 stderr 含 "unknown option" 且 "-no-open" 时判定为 --no-open 不支持（纯函数）', () => {
  assert.equal(isNoOpenStderr("error: unknown option '--no-open'"), true, '旧版 dsh 崩溃文本应命中');
  assert.equal(isNoOpenStderr("Error: listen EADDRINUSE: address already in use"), false, '真实端口占用不误判');
  assert.equal(isNoOpenStderr("dsh: 服务启动失败"), false, '无关报错不误判');
  assert.equal(isNoOpenStderr(""), false);
  assert.equal(isNoOpenStderr("--other --option --no-open is fine"), false, '需同时含 unknown option 才是崩溃标记');
});

test('extractAuthToken：解析 "dsh web: ...?token=..." 启动行（纯函数）', () => {
  assert.equal(extractAuthToken('dsh web: http://127.0.0.1:3080/?token=ABC123\n'), 'ABC123');
  // LAN 附加地址含第二个令牌：只取循环回环地址的令牌
  assert.equal(
    extractAuthToken('dsh web: http://127.0.0.1:3080/?token=ABC123 (LAN: http://192.168.1.2:3080/?token=LAN456)\n'),
    'ABC123',
  );
  assert.equal(extractAuthToken('dsh web: http://127.0.0.1:3080/\n'), null, '旧版 dsh 无令牌');
  assert.equal(extractAuthToken('dsh web: http://127.0.0.1:3080/?token=\n'), null, '空令牌视为未解析');
  assert.equal(extractAuthToken('[stdout] 其它日志\n'), null);
  assert.equal(extractAuthToken(''), null);
});

test('新版 dsh：解析启动行访问令牌 → ready 且 URL 携带 ?token，就绪探测携带令牌（无周期健康探测）', async () => {
  const token = 'G8lxUIZsB9TpX_pZI_2jJG2P1H-yxHqHTChB8qJZOlE';
  const probeTokens: (string | null)[] = [];
  // 模拟新版 dsh：未带令牌探测一律「未就绪」（实际是 401 → foreign），带正确令牌才就绪
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => {
      probeTokens.push(t ?? null);
      return t === token ? 'dsh' : 'down';
    },
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5)); // 等待 spawn 完成、等待循环已开始
  h.child?.emitStdout(`dsh web: http://127.0.0.1:3080/?token=${token}\n`);
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(s.url, `http://127.0.0.1:3080/?token=${token}`);
  assert.ok(probeTokens.includes(token), '就绪探测应携带解析出的令牌');
  // 面板嵌入代理：以解析出的令牌创建并启动，embedUrl 指向代理
  assert.equal(h.proxyStarts, 1, '应创建并启动一次面板嵌入代理');
  assert.deepEqual(h.proxyCreations[0].token, token, '代理应使用解析出的令牌做交换');
  assert.equal(h.proxyCreations[0].target.port, 3080);
  assert.ok(s.embedUrl?.startsWith('http://127.0.0.1:'), 'ready 应携带面板嵌入地址');
  // 就绪后不再周期探测（健康监控已移除）：等待一段时间也不应再有任何探测
  const before = probeTokens.length;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(probeTokens.length, before, '就绪后不得再有周期健康探测');
  assert.equal(h.manager.getSnapshot().state, 'ready');
  h.manager.dispose();
});

test('旧版 dsh（无令牌行）：不创建代理，embedUrl 为 null', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.url, 'http://127.0.0.1:3080/');
  assert.equal(s.embedUrl, null);
  assert.equal(h.proxyStarts, 0, '无令牌时不启动代理');
  h.manager.dispose();
});

test('stop() 后：代理随服务停止，embedUrl 清空', async () => {
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === 'TOK123' ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK123\n');
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.ok(s.embedUrl);
  await h.manager.stop();
  assert.equal(h.proxyStops, 1, '代理应随服务停止');
  assert.equal(h.manager.getSnapshot().embedUrl, null);
  h.manager.dispose();
});

test('重启后代理重建：新令牌 → 重新创建代理（旧令牌不作数）', async () => {
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === 'TOKEN1' || t === 'TOKEN2' ? 'dsh' : 'down'),
  });
  const p1 = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOKEN1\n');
  const s1 = await p1;
  assert.equal(s1.state, 'ready');
  assert.equal(h.proxyStarts, 1);

  const p2 = h.manager.restart();
  await new Promise((r) => setTimeout(r, 10));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOKEN2\n');
  const s2 = await p2;
  assert.equal(s2.state, 'ready');
  assert.equal(h.proxyStarts, 2, '重启后应重建代理');
  assert.equal(h.proxyCreations.length, 2);
  assert.equal(h.proxyCreations[1].token, 'TOKEN2', '新代理应使用新令牌');
  assert.notEqual(h.proxyCreations[0].token, h.proxyCreations[1].token);
  h.manager.dispose();
});

test('externalToken 复用外部实例：探测携带外部令牌 → ready + url 带令牌 + 代理用外部令牌，不新启动', async () => {
  const probeTokens: (string | null)[] = [];
  const h = makeHarness({ externalToken: 'EXT-TOKEN' }, {
    probeService: async (_host, _port, _timeout, t) => {
      probeTokens.push(t ?? null);
      return t === 'EXT-TOKEN' ? 'dsh' : 'down';
    },
  });
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false, '外部实例应被复用而非由插件启动');
  assert.equal(s.url, 'http://127.0.0.1:3080/?token=EXT-TOKEN');
  assert.equal(h.spawnCount, 0, '不应启动子进程');
  assert.ok(probeTokens.includes('EXT-TOKEN'), '首次探测应携带外部令牌');
  assert.ok(s.embedUrl, '外部实例同样需要面板嵌入代理');
  assert.equal(h.proxyCreations[0]?.token, 'EXT-TOKEN', '代理应使用外部令牌做交换');
  h.manager.dispose();
});

test('externalToken 无效（探测 foreign）：回退自动换端口启动插件自有实例（不带外部令牌）', async () => {
  const h = makeHarness({ externalToken: 'WRONG' });
  // 初始探测（带外部令牌）→ foreign → 换 3081 → spawn → 等待循环（无令牌）→ dsh
  h.probeQueue = ['foreign', 'down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true, '外部令牌无效时应启动插件自有实例');
  assert.equal(h.spawnCount, 1);
  assert.equal(s.url, 'http://127.0.0.1:3081/', '自有实例无令牌（旧版语义）→ 裸地址');
  h.manager.dispose();
});

test('externalToken 空串（设置默认值，未配置）→ 归一化为无令牌：401 疑似 dsh → 弹三选一而非静默换端口', async () => {
  // 回归：真实环境 dsh.externalToken 默认 ''，曾使探测携带 token='' → 401 无令牌识别
  // 判据失效 → 疑似 dsh 被误判 foreign → 静默换端口且不弹三选一。
  const probeTokens: (string | null)[] = [];
  let asked = 0;
  let call = 0;
  const h = makeHarness({ externalToken: '' }, {
    probeService: async (_host, _port, _timeout, t) => {
      probeTokens.push(t ?? null);
      call += 1;
      // 第 1 次初始探测 → 疑似 dsh 未认证；第 2 次为 findFreePort 候选（down=空闲）；
      // 之后为等待循环（无令牌旧版语义 dsh → ready）
      return call === 1 ? 'dsh-unauthenticated' : call === 2 ? 'down' : 'dsh';
    },
    askPortConflict: async () => {
      asked += 1;
      return { kind: 'other-port' }; // 明确选择「使用其他端口」才允许换端口
    },
  });
  const s = await h.manager.ensureRunning();
  // harness 的 probeService 会把未带令牌的探测记录为 null（token ?? null），
  // 故此处断言 null 而非 undefined（若归一化被破坏、空串泄漏为 ''，仍会失败，回归检测力不变）
  assert.equal(probeTokens[0], null, '空串 externalToken 必须归一化为无令牌探测（不得泄漏为空串）');
  assert.equal(asked, 1, '空串不得破坏 dsh-unauthenticated 识别：应弹一次三选一');
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true, '选择使用其他端口后才启动自有实例');
  assert.equal(h.spawnCount, 1);
  assert.equal(s.url, 'http://127.0.0.1:3081/');
  h.manager.dispose();
});

test('启动行跨 chunk 到达：令牌仍能解析（有界缓冲累计）', async () => {
  const token = 'SPLIT123';
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === token ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?tok'); // 半行：令牌未完整
  await new Promise((r) => setTimeout(r, 10));
  h.child?.emitStdout(`en=${token}\n`); // 补全：应解析出令牌
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.url, `http://127.0.0.1:3080/?token=${token}`);
  h.manager.dispose();
});

test('重启后旧令牌失效：新进程需重新解析令牌（探测不带旧令牌）', async () => {
  const probeTokens: (string | null)[] = [];
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => {
      probeTokens.push(t ?? null);
      return t === 'TOKEN1' || t === 'TOKEN2' ? 'dsh' : 'down';
    },
  });
  const p1 = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOKEN1\n');
  const s1 = await p1;
  assert.equal(s1.state, 'ready');
  assert.equal(s1.url, 'http://127.0.0.1:3080/?token=TOKEN1');

  const oldChild = h.child!;
  const p2 = h.manager.restart(); // 停旧进程 → 旧令牌应清空 → 新进程需重新解析
  await new Promise((r) => setTimeout(r, 10));
  assert.notEqual(h.child, oldChild, '应已重新 spawn');
  assert.ok(probeTokens.includes(null), '重启后存在不带令牌的探测（旧令牌已失效）');
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOKEN2\n');
  const s2 = await p2;
  assert.equal(s2.state, 'ready');
  assert.equal(s2.url, 'http://127.0.0.1:3080/?token=TOKEN2'); // 新令牌生效
  assert.ok(probeTokens.includes('TOKEN2'), '就绪探测应携带新令牌');
  h.manager.dispose();
});

test('自有实例令牌交换成功：会话 Cookie 自动持久化（跨窗口复用的凭据来源）', async () => {
  const token = 'OWN-TOKEN';
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === token ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout(`dsh web: http://127.0.0.1:3080/?token=${token}\n`);
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), `session-${token}`, '交换出的会话 Cookie 应持久化到存储');
  await h.manager.stop(); // 收尾停掉子进程：dispose 才会移除父进程 exit 钩子（避免监听器累积告警）
  h.manager.dispose();
});

test('dsh-unauthenticated：持久化 Cookie 命中 → 复用（owned=false），代理以 Cookie 启动，无需决策', async () => {
  const h = makeHarness();
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-keep=1');
  // 首探（无令牌）→ dsh-unauthenticated；Cookie 探测 → dsh（命中后健康探测持续返回 dsh）
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false, '复用外来实例，插件不拥有它');
  assert.equal(s.url, 'http://127.0.0.1:3080/', '无令牌复用：地址为裸地址（浏览器直开不可用，面板经代理）');
  assert.equal(h.spawnCount, 0, '不应启动子进程');
  assert.equal(h.proxyCreations[0].initialCookie, 'dsh-auth-keep=1', '代理应以持久化 Cookie 预置启动');
  assert.equal(h.proxyCreations[0].token, '', '无令牌复用：代理不走令牌交换');
  // 就绪后无周期探测；探测若发生也不得改变状态
  const before = h.probeCount;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(h.probeCount, before, '就绪后不得再有周期健康探测');
  assert.equal(h.manager.getSnapshot().state, 'ready');
  // stop() 只脱钩不清持久化凭据（实例仍在运行，下次启动验证后仍可复用）
  await h.manager.stop();
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'dsh-auth-keep=1', '停止复用不应清除持久化凭据');
  h.manager.dispose();
});

test('dsh-unauthenticated：Cookie 失效 → 清除存储、三选一选择「使用其他端口」、回退启动自有实例并持久化新会话', async () => {
  const token = 'NEW-TOKEN';
  const probeCalls: { port: number; token: string | null; cookie: string | null }[] = [];
  const askCalls: { host: string; port: number; tokenAttemptFailed: boolean }[] = [];
  const h = makeHarness({}, {
    probeService: async (_host, port, _timeout, t, cookie) => {
      probeCalls.push({ port, token: t ?? null, cookie: cookie ?? null });
      if (port === 3080) return 'dsh-unauthenticated'; // 3080 上的外来 dsh：无令牌 401，旧 Cookie 也失效
      return t === token ? 'dsh' : 'down'; // 自有实例（3081）：解析出令牌后才就绪
    },
    askPortConflict: async (info) => {
      askCalls.push({ host: info.host, port: info.port, tokenAttemptFailed: info.tokenAttemptFailed });
      return { kind: 'other-port' };
    },
  });
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-stale=1');
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5)); // 等待 spawn 完成、等待循环已开始
  h.child?.emitStdout(`dsh web: http://127.0.0.1:3081/?token=${token}\n`);
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true, '选择换端口后应启动插件自有实例');
  assert.equal(s.url, `http://127.0.0.1:3081/?token=${token}`, '运行时替换为临时端口');
  assert.equal(h.spawnCount, 1);
  assert.equal(h.cookieJar.has('127.0.0.1:3080'), false, '失效的持久化 Cookie 应清除');
  assert.equal(h.cookieJar.get('127.0.0.1:3081'), `session-${token}`, '自有实例交换出的会话应持久化');
  assert.deepEqual(askCalls, [{ host: '127.0.0.1', port: 3080, tokenAttemptFailed: false }], 'Cookie 落空应弹一次三选一');
  assert.ok(probeCalls.some((c) => c.port === 3080 && c.cookie === 'dsh-auth-stale=1'), '应先用存储的旧 Cookie 探测');
  await h.manager.stop(); // 收尾停掉子进程：dispose 才会移除父进程 exit 钩子（避免监听器累积告警）
  h.manager.dispose();
});

test('dsh-unauthenticated：未注入决策回调（旧装配）→ 维持旧行为直接换端口回退', async () => {
  const h = makeHarness();
  // 首探 → dsh-unauthenticated（无 Cookie 可试）→ 候选 3081 down → spawn 后等待循环 dsh
  h.probeQueue = ['dsh-unauthenticated', 'down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(s.url, 'http://127.0.0.1:3081/');
  await h.manager.stop(); // 收尾停掉子进程：dispose 才会移除父进程 exit 钩子（避免监听器累积告警）
  h.manager.dispose();
});

test('dsh-unauthenticated + autoStart=false：不弹三选一，直接报 err.portOccupied（不换端口）', async () => {
  const askCalls: unknown[] = [];
  const h = makeHarness({ autoStart: false }, {
    askPortConflict: async (info) => {
      askCalls.push(info);
      return { kind: 'other-port' };
    },
  });
  h.probeQueue = ['dsh-unauthenticated'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  assert.equal(h.spawnCount, 0);
  assert.equal(askCalls.length, 0, 'autoStart=false 保持原语义：不弹三选一');
  h.manager.dispose();
});

test('就绪后无周期健康探测：Cookie 复用实例探测失败也不自动断开/不清持久化 Cookie', async () => {
  const h = makeHarness();
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-stale=1');
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  await h.manager.ensureRunning();
  assert.equal(h.manager.getSnapshot().state, 'ready');
  const probesAtReady = h.probeCount;
  h.probeQueue = ['dsh-unauthenticated']; // Cookie 失效（带 Cookie 探测仍 401）
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(h.probeCount, probesAtReady, '不得再有周期探测');
  assert.equal(h.manager.getSnapshot().state, 'ready', '不得自动回 idle');
  assert.equal(h.cookieJar.has('127.0.0.1:3080'), true, '不得因探测失败清除持久化 Cookie');
  h.manager.dispose();
});

test('两个 ServiceManager 共享 Cookie 存储（模拟窗口 A/B）：A 自启就绪即发布 Cookie → B 无令牌探测即复用', async () => {
  const token = 'WIN-A-TOKEN';
  const cookieJar = new Map<string, string>(); // 模拟跨窗口共享的用户级 globalState
  const store = {
    load: (host: string, port: number) => cookieJar.get(`${host}:${port}`) ?? null,
    save: (host: string, port: number, cookie: string) => { cookieJar.set(`${host}:${port}`, cookie); },
    clear: (host: string, port: number) => { cookieJar.delete(`${host}:${port}`); },
  };
  // 窗口 A：自启新版 dsh（动态令牌）——就绪路径应立即完成令牌交换并持久化会话 Cookie
  const a = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === token ? 'dsh' : 'down'),
    cookieStore: store,
  });
  const pa = a.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5)); // 等待 spawn 完成、等待循环已开始
  a.child?.emitStdout(`dsh web: http://127.0.0.1:3080/?token=${token}\n`);
  const sa = await pa;
  assert.equal(sa.state, 'ready');
  assert.equal(sa.owned, true);
  assert.equal(cookieJar.get('127.0.0.1:3080'), `session-${token}`, 'A 就绪时应已持久化会话 Cookie（不依赖面板/代理后续创建时机）');

  // 窗口 B：无令牌探测 3080 → 401（疑似 dsh 未认证）→ 以 A 发布的 Cookie 无感复用
  const b = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t, cookie) =>
      cookie === `session-${token}` ? 'dsh' : 'dsh-unauthenticated',
    cookieStore: store,
  });
  const sb = await b.manager.ensureRunning();
  assert.equal(sb.state, 'ready');
  assert.equal(sb.owned, false, 'B 应复用 A 的实例（owned=false，不杀他人进程）');
  assert.equal(sb.url, 'http://127.0.0.1:3080/', '复用后仍为原端口裸地址（面板经代理访问）');
  assert.equal(b.manager.getTarget().port, 3080, '不应换端口');
  assert.equal(b.spawnCount, 0, '不应另起 dsh 实例');
  assert.equal(b.proxyCreations[0]?.initialCookie, `session-${token}`, 'B 的代理应以持久化 Cookie 预置启动');

  await a.manager.stop(); // 收尾停掉 A 的子进程：dispose 才会移除父进程 exit 钩子
  a.manager.dispose();
  b.manager.dispose();
});

test('多窗口同时冷启动竞态：子进程 EADDRINUSE 崩溃 → 自愈探测疑似 dsh → 以共享 Cookie 复用（不换端口、不再 spawn）', async () => {
  const fallbackCalls: [number, number][] = [];
  let crashed = false; // 模拟「另一窗口的 dsh 是否已绑定 3080」
  const h = makeHarness(undefined, {
    onPortFallback: (req, fb) => fallbackCalls.push([req, fb]),
    probeService: async (_host, port, _timeout, _token, cookie) => {
      if (port === 3080) {
        if (cookie === 'dsh-auth-wina=1') return 'dsh'; // 窗口 A 发布的会话 Cookie 命中
        // 崩溃前 A 的 dsh 尚未监听（本窗口探测 down 即另起实例）；崩溃后 3080 已是 A 的 dsh（401）
        return crashed ? 'dsh-unauthenticated' : 'down';
      }
      return 'down'; // 其余候选端口空闲——复用成功时不应被探测到
    },
  });
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-wina=1'); // 预置：窗口 A 已就绪并发布 Cookie
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1)); // 等待 spawn 完成、进入 waiting
  crashed = true; // 本窗口子进程因 3080 被 A 的 dsh 先绑定而 EADDRINUSE 崩溃
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false, '应以 Cookie 复用另一窗口的实例');
  assert.equal(s.url, 'http://127.0.0.1:3080/');
  assert.equal(h.manager.getTarget().port, 3080, '不应换端口');
  assert.equal(h.spawnCount, 1, '崩溃后不应再 spawn（复用而非换端口重启）');
  assert.equal(fallbackCalls.length, 0, '不应弹换端口通知');
  assert.equal(h.proxyCreations[0]?.initialCookie, 'dsh-auth-wina=1', '代理应以持久化 Cookie 预置启动');
  h.manager.dispose();
});

test('崩溃自愈竞态：对方 Cookie 发布晚一步 → 宽限重试窗口内命中 → 复用（不换端口）', async () => {
  let loadCalls = 0;
  let crashed = false;
  const h = makeHarness(undefined, {
    cookieGraceDelayMs: 1, // 单测缩短宽限间隔
    cookieStore: {
      // 前 2 次读取落空：模拟「绑定端口 → 发布 Cookie」的短暂窗口与跨窗口存储同步延迟
      load: async () => {
        loadCalls += 1;
        return loadCalls >= 3 ? 'dsh-auth-late=1' : null;
      },
      save: async () => {},
      clear: async () => {},
    },
    probeService: async (_host, port, _timeout, _token, cookie) => {
      if (port === 3080) {
        if (cookie === 'dsh-auth-late=1') return 'dsh';
        return crashed ? 'dsh-unauthenticated' : 'down';
      }
      return 'down';
    },
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  crashed = true;
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false);
  assert.equal(h.manager.getTarget().port, 3080, '宽限命中后不应换端口');
  assert.equal(h.spawnCount, 1, '不应再 spawn');
  assert.equal(loadCalls, 3, '宽限窗口内应重试读取共享 Cookie');
  h.manager.dispose();
});

test('崩溃自愈后 Cookie 始终缺失：宽限重试耗尽 → 三选一选择「使用其他端口」→ 照旧换端口重启', async () => {
  const fallbackCalls: [number, number][] = [];
  const askCalls: { host: string; port: number; tokenAttemptFailed: boolean }[] = [];
  let crashed = false;
  let probe3081 = 0;
  const h = makeHarness(undefined, {
    cookieGraceDelayMs: 1,
    onPortFallback: (req, fb) => fallbackCalls.push([req, fb]),
    askPortConflict: async (info) => {
      askCalls.push({ host: info.host, port: info.port, tokenAttemptFailed: info.tokenAttemptFailed });
      return { kind: 'other-port' };
    },
    probeService: async (_host, port, _timeout, _token, _cookie) => {
      if (port === 3080) return crashed ? 'dsh-unauthenticated' : 'down';
      // 3081：候选探测（findFreePort）down → 换端口重启的初始探测 down → 等待循环 dsh
      probe3081 += 1;
      return probe3081 >= 3 ? 'dsh' : 'down';
    },
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  crashed = true;
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true, '选择换端口后照旧自启');
  assert.equal(s.url, 'http://127.0.0.1:3081/');
  assert.equal(h.spawnCount, 2, '崩溃 + 换端口重启各 spawn 一次');
  assert.deepEqual(fallbackCalls, [[3080, 3081]], '应弹换端口通知');
  assert.deepEqual(askCalls, [{ host: '127.0.0.1', port: 3080, tokenAttemptFailed: false }], '宽限耗尽应弹一次三选一');
  await h.manager.stop(); // 收尾停掉子进程：dispose 才会移除父进程 exit 钩子
  h.manager.dispose();
});

test('三选一「输入令牌重试」：令牌有效 → 复用（owned=false）、URL 带令牌、写入设置回调、不换端口不 spawn', async () => {
  const askCalls: { host: string; port: number; tokenAttemptFailed: boolean }[] = [];
  const h = makeHarness(undefined, {
    askPortConflict: async (info) => {
      askCalls.push({ host: info.host, port: info.port, tokenAttemptFailed: info.tokenAttemptFailed });
      return { kind: 'token', token: 'USER-TOKEN' };
    },
    probeService: async (_host, _port, _timeout, t) => (t === 'USER-TOKEN' ? 'dsh' : 'dsh-unauthenticated'),
  });
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false, '以用户提供的令牌复用外来实例');
  assert.equal(s.url, 'http://127.0.0.1:3080/?token=USER-TOKEN');
  assert.equal(h.manager.getTarget().port, 3080, '不应换端口');
  assert.equal(h.spawnCount, 0, '不应启动子进程');
  assert.equal(askCalls.length, 1, '只问一次');
  assert.deepEqual(h.persistTokenCalls, ['USER-TOKEN'], '验证有效后应回调持久化 dsh.externalToken');
  assert.equal(h.proxyCreations[0]?.token, 'USER-TOKEN', '代理应以用户令牌做交换');
  h.manager.dispose();
});

test('三选一「输入令牌重试」：令牌无效 → 提示后重弹（tokenAttemptFailed=true），第二次令牌有效 → 复用', async () => {
  const askInfos: { tokenAttemptFailed: boolean }[] = [];
  const tokenProbes: (string | null)[] = [];
  const h = makeHarness(undefined, {
    askPortConflict: async (info) => {
      askInfos.push({ tokenAttemptFailed: info.tokenAttemptFailed });
      return askInfos.length === 1 ? { kind: 'token', token: 'BAD' } : { kind: 'token', token: 'GOOD' };
    },
    probeService: async (_host, _port, _timeout, t) => {
      if (t !== undefined) tokenProbes.push(t);
      return t === 'GOOD' ? 'dsh' : 'dsh-unauthenticated';
    },
  });
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false);
  assert.deepEqual(tokenProbes, ['BAD', 'GOOD'], '两个令牌都应被探测验证');
  assert.deepEqual(askInfos.map((i) => i.tokenAttemptFailed), [false, true], '第二次弹窗应提示上次令牌无效');
  assert.deepEqual(h.persistTokenCalls, ['GOOD'], '只有验证有效的令牌才写入设置');
  h.manager.dispose();
});

test('三选一「按原流程重试」：实例已消失 → 原端口自启（owned=true），只问一次', async () => {
  const askCalls: number[] = [];
  let probeCount = 0;
  const h = makeHarness(undefined, {
    askPortConflict: async () => {
      askCalls.push(1);
      return { kind: 'retry' };
    },
    probeService: async () => {
      probeCount += 1;
      // 首探 dsh-unauthenticated（外来实例在）→ retry 重探 down（实例已消失）→ spawn 等待循环 down → dsh
      return probeCount === 1 ? 'dsh-unauthenticated' : probeCount <= 3 ? 'down' : 'dsh';
    },
  });
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true, '实例消失后应原端口自启');
  assert.equal(h.manager.getTarget().port, 3080, '不应换端口');
  assert.equal(h.spawnCount, 1);
  assert.equal(askCalls.length, 1, '只应问一次');
  await h.manager.stop(); // 收尾停掉子进程：dispose 才会移除父进程 exit 钩子
  h.manager.dispose();
});

test('三选一「按原流程重试」：实例仍在占用 → 重弹三选一 → 选择「使用其他端口」回退', async () => {
  const askInfos: { tokenAttemptFailed: boolean }[] = [];
  const h = makeHarness(undefined, {
    askPortConflict: async (info) => {
      askInfos.push({ tokenAttemptFailed: info.tokenAttemptFailed });
      return askInfos.length === 1 ? { kind: 'retry' } : { kind: 'other-port' };
    },
  });
  // 首探 unauth → retry 重探 unauth → 候选 3081 down → spawn 等待循环 dsh
  h.probeQueue = ['dsh-unauthenticated', 'dsh-unauthenticated', 'down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true, '最终换端口自启');
  assert.equal(s.url, 'http://127.0.0.1:3081/');
  assert.equal(askInfos.length, 2, 'retry 后仍占用应重弹三选一');
  await h.manager.stop(); // 收尾停掉子进程：dispose 才会移除父进程 exit 钩子
  h.manager.dispose();
});

test('决策等待期间不落任何回退：未选择则不换端口、不 spawn、不报失败', async () => {
  // holder 对象：闭包内赋值 + 事后取用（TS 对 let 闭包捕获的流窄化不随调用重置，对象属性则重置）
  const askState: { resolve: ((d: PortConflictDecision) => void) | undefined } = { resolve: undefined };
  const h = makeHarness(undefined, {
    askPortConflict: () => new Promise<PortConflictDecision>((resolve) => { askState.resolve = resolve; }),
  });
  // 首探 unauth（决策挂起）→ 明确选择「使用其他端口」后：候选 3081 down → spawn 等待循环 dsh
  h.probeQueue = ['dsh-unauthenticated', 'down', 'dsh'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 20)); // 决策挂起期间：不应有任何回退动作
  assert.equal(h.spawnCount, 0, '等待决策期间不应 spawn');
  assert.equal(h.manager.getTarget().port, 3080, '不应换端口');
  assert.notEqual(h.manager.getSnapshot().state, 'failed', '等待决策期间不应报失败');
  const resolveAsk = askState.resolve;
  assert.ok(resolveAsk, '决策回调应已被调用（挂起中）');
  resolveAsk({ kind: 'other-port' });
  const s = await p;
  assert.equal(s.state, 'ready', '明确选择后回退继续（换端口自启）');
  await h.manager.stop(); // 收尾停掉子进程：dispose 才会移除父进程 exit 钩子
  h.manager.dispose();
});

test('决策等待期间 stop()：可中断等待，流程以 idle 结束（用户后续选择被丢弃、不落回退）', async () => {
  const askState: { resolve: ((d: PortConflictDecision) => void) | undefined } = { resolve: undefined };
  const h = makeHarness(undefined, {
    askPortConflict: () => new Promise<PortConflictDecision>((resolve) => { askState.resolve = resolve; }),
  });
  h.probeQueue = ['dsh-unauthenticated'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 10)); // 等待进入决策
  await h.manager.stop(); // 等待期间被叫停
  askState.resolve?.({ kind: 'other-port' }); // 用户此刻才选择：结果应被丢弃
  const s = await p;
  assert.equal(s.state, 'idle', '叫停后不得覆盖 stop() 设置的 idle');
  assert.equal(h.spawnCount, 0, '不应 spawn');
  assert.equal(h.manager.getTarget().port, 3080, '不应换端口');
  h.manager.dispose();
});

test('崩溃自愈宽限耗尽 → 三选一「输入令牌重试」：令牌有效 → 复用另一窗口实例（不换端口、不再 spawn）', async () => {
  let crashed = false;
  const h = makeHarness(undefined, {
    cookieGraceDelayMs: 1,
    askPortConflict: async () => ({ kind: 'token', token: 'WINNER-TOKEN' }),
    probeService: async (_host, port, _timeout, t) => {
      if (port === 3080) return t === 'WINNER-TOKEN' ? 'dsh' : crashed ? 'dsh-unauthenticated' : 'down';
      return 'down';
    },
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  crashed = true; // 本窗口子进程因 3080 被「另一窗口的 dsh」先绑定而 EADDRINUSE 崩溃
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false, '以用户提供的令牌复用另一窗口实例');
  assert.equal(s.url, 'http://127.0.0.1:3080/?token=WINNER-TOKEN');
  assert.equal(h.manager.getTarget().port, 3080, '不应换端口');
  assert.equal(h.spawnCount, 1, '崩溃后不再 spawn');
  assert.deepEqual(h.persistTokenCalls, ['WINNER-TOKEN'], '验证有效后应回调持久化 dsh.externalToken');
  h.manager.dispose();
});

test('三选一取消（cancel）：不再重弹，状态 idle，askPortConflict 只调用一次', async () => {
  const askCalls: unknown[] = [];
  const h = makeHarness(undefined, {
    askPortConflict: async (info) => {
      askCalls.push(info);
      return { kind: 'cancel' };
    },
  });
  h.probeQueue = ['dsh-unauthenticated'];
  h.states.length = 0;
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'idle', '取消后应回到 idle');
  assert.equal(askCalls.length, 1, '取消应只弹一次，不得重弹');
  assert.equal(h.spawnCount, 0, '不应 spawn');
  assert.equal(h.manager.getTarget().port, 3080, '不应换端口');
  assert.deepEqual(h.states, ['detecting', 'idle'], '不残留 detecting/starting/waiting');
  h.manager.dispose();
});

test('取消后再次 ensureRunning()（不得清记忆）：短路守卫生效，不再探测也不再弹窗', async () => {
  const askCalls: unknown[] = [];
  let probeCount = 0;
  const h = makeHarness(undefined, {
    askPortConflict: async (info) => {
      askCalls.push(info);
      return { kind: 'cancel' };
    },
    probeService: async () => {
      probeCount++;
      return 'dsh-unauthenticated';
    },
  });
  const s1 = await h.manager.ensureRunning();
  assert.equal(s1.state, 'idle');
  assert.equal(probeCount, 1);
  assert.equal(askCalls.length, 1);
  h.states.length = 0;
  const s2 = await h.manager.ensureRunning();
  assert.equal(s2.state, 'idle', '短路守卫应直接返回 idle');
  assert.equal(askCalls.length, 1, 'ensureRunning 不得清记忆，不应再次弹窗');
  assert.equal(probeCount, 1, '短路守卫应跳过探测');
  assert.deepEqual(h.states, ['idle'], '守卫在 set detecting 之前短路，面板不闪 loading');
  h.manager.dispose();
});

test('取消后 restart()：清除记忆并重新探测', async () => {
  const askCalls: unknown[] = [];
  let probeCount = 0;
  const h = makeHarness(undefined, {
    askPortConflict: async (info) => {
      askCalls.push(info);
      return { kind: 'cancel' };
    },
    probeService: async () => {
      probeCount++;
      return 'dsh-unauthenticated';
    },
  });
  const s1 = await h.manager.ensureRunning();
  assert.equal(s1.state, 'idle');
  const s2 = await h.manager.restart();
  assert.equal(s2.state, 'idle', 'restart 后仍无可用实例应回到 idle');
  assert.equal(askCalls.length, 2, 'restart 应清除记忆并再次弹窗');
  assert.equal(probeCount, 2, 'restart 应重新探测');
  h.manager.dispose();
});

test('取消后 clearConflictAbandoned() + ensureRunning()：可重新探测', async () => {
  const askCalls: unknown[] = [];
  let probeCount = 0;
  const h = makeHarness(undefined, {
    askPortConflict: async (info) => {
      askCalls.push(info);
      return { kind: 'cancel' };
    },
    probeService: async () => {
      probeCount++;
      return 'dsh-unauthenticated';
    },
  });
  const s1 = await h.manager.ensureRunning();
  assert.equal(s1.state, 'idle');
  assert.equal(probeCount, 1, '首次应探测');
  assert.equal(askCalls.length, 1, '首次应弹窗');
  h.manager.clearConflictAbandoned();
  const s2 = await h.manager.ensureRunning();
  assert.equal(s2.state, 'idle');
  assert.equal(probeCount, 2, '清记忆后应重新探测');
  assert.equal(askCalls.length, 2, '清记忆后应再次弹窗');
  h.manager.dispose();
});

test('崩溃自愈路径取消：同样走 abandoned → idle，不换端口不重弹', async () => {
  const askCalls: unknown[] = [];
  let crashed = false;
  const h = makeHarness(undefined, {
    cookieGraceDelayMs: 1,
    askPortConflict: async (info) => {
      askCalls.push(info);
      return { kind: 'cancel' };
    },
    probeService: async (_host, port) => {
      if (port === 3080) return crashed ? 'dsh-unauthenticated' : 'down';
      return 'down';
    },
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  crashed = true;
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'idle', '崩溃自愈路径取消后应 idle');
  assert.equal(h.manager.getTarget().port, 3080, '不应换端口');
  assert.equal(askCalls.length, 1, '只弹一次');
  assert.equal(h.spawnCount, 1, '崩溃前 spawn 一次');
  h.manager.dispose();
});

// —— 「断开面板连接」（disconnectEmbed / ensureEmbed）——
// 用户断开 = 只停窗口嵌入代理 + 清 embedUrl；后端进程/子进程所有权/退出钩子/状态快照语义不变。

test('disconnectEmbed()：只停代理并清 embedUrl，服务保持 ready、子进程不被杀、owned 不变', async () => {
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === 'TOK-DETACH' ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-DETACH\n');
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.ok(s.embedUrl, '就绪后应有嵌入代理地址');
  assert.equal(h.proxyStarts, 1);

  await h.manager.disconnectEmbed();
  const after = h.manager.getSnapshot();
  assert.equal(after.state, 'ready', '断开后服务状态保持 ready（后端未被停）');
  assert.equal(after.owned, true, '子进程所有权不变');
  assert.equal(after.url, 'http://127.0.0.1:3080/?token=TOK-DETACH', '后端真实地址不变');
  assert.equal(after.embedUrl, null, '嵌入地址被清空（面板据此显示断开占位页）');
  assert.equal(h.proxyStops, 1, '嵌入代理被停止');
  assert.equal(h.child?.killed.length ?? 0, 0, '绝不能 kill 子进程');
  await h.manager.stop(); // 收尾停掉假子进程（验证 stop 仍正常，语义不被断开影响）
  h.manager.dispose();
});

test('disconnectEmbed() 幂等：代理已停时再次调用不重复 stop、不改变快照', async () => {
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === 'TOK-IDEM' ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-IDEM\n');
  await p;
  await h.manager.disconnectEmbed();
  await h.manager.disconnectEmbed();
  assert.equal(h.proxyStops, 1, '第二次断开应为空操作');
  assert.equal(h.manager.getSnapshot().state, 'ready');
  await h.manager.stop();
  h.manager.dispose();
});

test('重连闭环：disconnectEmbed() 后 ensureEmbed() 以原令牌重建代理并恢复 embedUrl（状态流转 ready→停代理→重建）', async () => {
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === 'TOK-RE' ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-RE\n');
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(h.proxyStarts, 1);
  await h.manager.disconnectEmbed();
  assert.equal(h.manager.getSnapshot().embedUrl, null);

  await h.manager.ensureEmbed();
  const s2 = h.manager.getSnapshot();
  assert.equal(s2.state, 'ready');
  assert.ok(s2.embedUrl?.startsWith('http://127.0.0.1:'), 'embedUrl 应恢复');
  assert.equal(h.proxyStarts, 2, '应重建代理');
  assert.equal(h.proxyStops, 1, '旧代理不重复停');
  assert.equal(h.proxyCreations[1].token, 'TOK-RE', '重建沿用原令牌（不重启后端）');
  assert.equal(h.child?.killed.length ?? 0, 0, '重连不 kill 子进程');

  await h.manager.ensureEmbed();
  assert.equal(h.proxyStarts, 2, '代理已在时 ensureEmbed 幂等（直接复用）');
  await h.manager.stop();
  h.manager.dispose();
});

test('ensureEmbed()：旧版 dsh（无令牌/无代理）断开与重连均为空操作，embedUrl 保持 null', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh']; // 无令牌 stdout → 旧版直连语义
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.embedUrl, null);
  assert.equal(h.proxyStarts, 0);
  await h.manager.disconnectEmbed();
  await h.manager.ensureEmbed();
  assert.equal(h.proxyStops, 0, '无代理可停');
  assert.equal(h.proxyStarts, 0, '无令牌不建代理');
  assert.equal(h.manager.getSnapshot().embedUrl, null);
  assert.equal(h.manager.getSnapshot().state, 'ready');
  await h.manager.stop();
  h.manager.dispose();
});

test('reconnect()：服务仍存活 → 复用不杀子进程、保持 owned 与登记（不走 ready 短路但也不重启）', async () => {
  const h = makeHarness();
  await bootOwned(h);
  const childBefore = h.child;
  const spawnBefore = h.spawnCount;
  h.probeQueue = ['dsh'];
  const s = await h.manager.reconnect();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true, '自有子进程仍存活应保持 owned=true');
  assert.equal(h.spawnCount, spawnBefore, '存活服务不应重新 spawn');
  assert.equal(h.child, childBefore, '子进程引用不变');
  assert.equal(childBefore?.killed.length ?? 0, 0, '不得停掉存活的子进程');
  assert.deepEqual(h.usersJar.get('127.0.0.1:3080'), [process.pid], '仍登记为使用者');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留');
  await h.manager.stop();
  h.manager.dispose();
});

test('reconnect()：服务已死（子进程意外退出后）→ 强制重新探测并 spawn 新进程恢复 ready', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  const oldChild = h.child;
  h.child?.emitExit(1); // 子进程意外退出：内部清 child/owner/代理，界面快照保持 ready
  assert.equal(h.manager.getSnapshot().state, 'ready');
  await new Promise((r) => setTimeout(r, 5));
  // reconnect：预探测 down → 无 child → doStart 探测 down → spawn → 等待循环 dsh
  h.probeQueue = ['down', 'down', 'dsh'];
  const s = await h.manager.reconnect();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.spawnCount, 2, '应重新 spawn 一次');
  assert.notEqual(h.child, oldChild, '应换成新子进程');
  assert.deepEqual(h.usersJar.get('127.0.0.1:3080'), [process.pid], '恢复就绪应重新登记');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, '恢复就绪应重新发布 owner 记录');
  await h.manager.stop();
  h.manager.dispose();
});

test('reconnect()：手动断开嵌入后 → 复建代理并恢复 embedUrl（存活服务不重启）', async () => {
  const token = 'TOK-RECONNECT';
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === token ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout(`dsh web: http://127.0.0.1:3080/?token=${token}\n`);
  await p;
  assert.equal(h.proxyStarts, 1);
  await h.manager.disconnectEmbed();
  assert.equal(h.manager.getSnapshot().embedUrl, null);
  const s = await h.manager.reconnect();
  assert.equal(s.state, 'ready');
  assert.ok(s.embedUrl?.startsWith('http://127.0.0.1:'), 'embedUrl 应恢复');
  assert.equal(h.proxyStarts, 2, '应重建代理');
  assert.equal(h.spawnCount, 1, '存活服务不重新 spawn');
  assert.equal(h.child?.killed.length ?? 0, 0, '不得停掉存活的子进程');
  await h.manager.stop();
  h.manager.dispose();
});

test('reconnect()：探测 down 但自启子进程仍存活 → 不杀不重启（高负载探测超时不得误杀共享服务）', async () => {
  const h = makeHarness();
  await bootOwned(h);
  const childBefore = h.child;
  const spawnBefore = h.spawnCount;
  const proxyStopsBefore = h.proxyStops;
  const probesBefore = h.probeCount;
  h.probeQueue = ['down']; // 单次探测超时/抖动
  const s = await h.manager.reconnect();
  assert.equal(s.state, 'ready', '保留现有就绪状态，不因单次探测 down 判死');
  assert.equal(h.probeCount, probesBefore + 2, '应短间隔复探一次确认');
  assert.equal(h.child, childBefore, '子进程引用不变');
  assert.equal(childBefore?.killed.length ?? 0, 0, '不得停掉仍存活的子进程');
  assert.equal(h.spawnCount, spawnBefore, '不得重新 spawn（会遗留孤儿/重复实例）');
  assert.equal(h.proxyStops, proxyStopsBefore, '不得走 stopOwned（会停代理）');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留');
  await h.manager.stop();
  h.manager.dispose();
});

test('reconnect()：探测 down 但复探确认 dsh（瞬时抖动）→ 复用不杀不重启', async () => {
  const h = makeHarness();
  await bootOwned(h);
  const childBefore = h.child;
  const spawnBefore = h.spawnCount;
  h.probeQueue = ['down', 'dsh'];
  const s = await h.manager.reconnect();
  assert.equal(s.state, 'ready', '复探命中应恢复/保持 ready');
  assert.equal(s.owned, true, '自有子进程仍存活保持 owned=true');
  assert.equal(h.child, childBefore, '子进程引用不变');
  assert.equal(childBefore?.killed.length ?? 0, 0, '不得停掉仍存活的子进程');
  assert.equal(h.spawnCount, spawnBefore, '不得重新 spawn');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留');
  await h.manager.stop();
  h.manager.dispose();
});

test('reconnect()：预探测 dsh 后复探 down（结果漂移）→ 复用预探测结果，不二次探测、不 spawn、不杀旧 child', async () => {
  const h = makeHarness();
  await bootOwned(h);
  const childBefore = h.child;
  const spawnBefore = h.spawnCount;
  const probesBefore = h.probeCount;
  h.probeQueue = ['dsh', 'down']; // 若二次探测会得到 down
  const s = await h.manager.reconnect();
  assert.equal(s.state, 'ready');
  assert.equal(h.probeCount, probesBefore + 1, '应复用预探测结果，不再二次探测');
  assert.equal(h.spawnCount, spawnBefore, '不得 spawn 第二个进程');
  assert.equal(h.child, childBefore, '旧子进程引用不变');
  assert.equal(childBefore?.killed.length ?? 0, 0, '不得停掉存活的旧子进程');
  assert.equal(s.owned, true, '自有子进程仍存活保持 owned=true');
  await h.manager.stop();
  h.manager.dispose();
});

test('reconnect()：Cookie 复用实例 → 预探测即带会话 Cookie 并命中 dsh，不触发冲突决策', async () => {
  const cookie = 'dsh-auth-keep=1';
  let askCalls = 0;
  const h = makeHarness(undefined, {
    askPortConflict: async () => { askCalls += 1; return { kind: 'cancel' }; },
    probeService: async (_host, _port, _timeout, t, c) => {
      h.probeCount += 1;
      h.probeTokens.push(t ?? null);
      h.probeCookies.push(c ?? null);
      return c === cookie ? 'dsh' : 'dsh-unauthenticated';
    },
  });
  h.cookieJar.set('127.0.0.1:3080', cookie);
  const s1 = await h.manager.ensureRunning();
  assert.equal(s1.state, 'ready');
  assert.equal(s1.owned, false, 'Cookie 复用外部实例');
  const probesBefore = h.probeCount;
  const cookiesBefore = h.probeCookies.length;
  const s2 = await h.manager.reconnect();
  assert.equal(s2.state, 'ready');
  assert.equal(h.probeCookies[cookiesBefore], cookie, 'reconnect 第一次探测即带会话 Cookie');
  assert.equal(h.probeCount, probesBefore + 1, '预探测命中后复用结果，不再二次探测');
  assert.equal(askCalls, 0, '不应触发端口冲突决策');
  assert.ok(s2.embedUrl?.startsWith('http://127.0.0.1:'), 'Cookie 复用仍保留代理嵌入地址');
  h.manager.dispose();
});

// —— 共享服务跨窗口「强制停止」（owner pid 记录 + 复用窗口 stopSharedService）——

// —— owner 记录生命周期（owner 窗口侧写入/清理；模拟 globalState 的 ownerJar）——

test('自启子进程就绪：跨窗口 owner 记录写入 pid；stop() 停掉进程后记录清除', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  assert.equal(h.manager.getSnapshot().owned, true);
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, '就绪时应写入自启子进程 pid（供复用窗口识别归属）');
  await h.manager.stop();
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '停掉自启进程后应清除 owner 记录');
  h.manager.dispose();
});

test('restart()：先停旧进程清记录，新进程就绪后重新写入 owner pid', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234);
  h.probeQueue = ['down', 'dsh'];
  const s = await h.manager.restart();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, '重启就绪后记录应重新发布');
  h.manager.dispose();
});

test('自启子进程被外部终止（意外退出）：界面保留（state 仍 ready）、停代理、清 owner 记录', async () => {
  const h = makeHarness(undefined, {
    probeService: async (_host, _port, _timeout, t) => (t === 'TOK-A' ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-A\n');
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, '就绪应已写 owner 记录');
  assert.equal(h.proxyStarts, 1);
  h.child?.emitExit(1); // 模拟另一窗口强停 kill 了该进程
  assert.equal(h.manager.getSnapshot().state, 'ready', '意外退出不置 idle（界面保留）');
  assert.ok(h.manager.getSnapshot().url, '快照 URL 保留');
  assert.equal(h.proxyStops, 1, '代理随令牌销毁');
  await new Promise((r) => setTimeout(r, 5)); // 等 void 的异步记录清理完成
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '子进程意外退出应清除 owner 记录');
  h.manager.dispose();
});

test('启动等待期子进程崩溃：不清除 pid 不同的他窗口 owner 记录（clear-if-mine 守卫）', async () => {
  const h = makeHarness();
  h.ownerJar.set('127.0.0.1:3080', 5555); // 另一窗口的 dsh 进程记录（本窗口假子进程 pid=1234）
  h.probeQueue = ['down', 'down', 'foreign']; // 崩溃后自愈失败 → err.startCrashed
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'failed');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 5555, 'pid 不匹配时不得误删他窗口的记录（多窗口冷启动竞态）');
  h.manager.dispose();
});

// —— 复用窗口 stopSharedService（对话框经 deps.askStopReused 注入，决策分支全覆盖）——

test('复用窗口 Stop：无 owner 记录但按端口定位到监听进程 → 弹窗，强停 kill listener pid（force-killed）', async () => {
  const askCalls: SharedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopReused: async (info) => { askCalls.push(info); return 'force-stop'; },
  });
  h.listenerPid = 7777;
  h.probeQueue = ['dsh']; // 复用就绪（owned=false），无 owner 记录
  await h.manager.ensureRunning();
  assert.equal(h.manager.getSnapshot().state, 'ready');
  assert.equal(h.manager.getSnapshot().owned, false);
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'force-killed');
  assert.equal(askCalls.length, 1, '无记录但服务仍活：必须弹对话框');
  assert.equal(askCalls[0].pid, 7777);
  assert.equal(askCalls[0].pidSource, 'listener');
  assert.equal(askCalls[0].ownerRecordStale, false);
  assert.deepEqual(h.externalKillCalls, [7777], '按端口解析的监听 pid 才是强停目标');
  assert.equal(h.manager.getSnapshot().state, 'idle', '强停后照常脱钩');
  h.manager.dispose();
});

test('复用窗口 Stop：无 owner 记录 + 监听 pid → 选「仅断开」不 kill，服务与连接语义保留', async () => {
  const askCalls: SharedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopReused: async (info) => { askCalls.push(info); return 'detach'; },
  });
  h.listenerPid = 7777;
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'detach');
  assert.equal(askCalls.length, 1);
  assert.equal(h.externalKillCalls.length, 0, '仅断开不 kill');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('复用窗口 Stop：无 owner 记录 + 监听 pid 查不到 → 仍弹窗（无 pid 模式），选断开只脱钩', async () => {
  const askCalls: SharedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopReused: async (info) => { askCalls.push(info); return 'detach'; },
  });
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'detach');
  assert.equal(askCalls.length, 1, '无法定位进程也必须弹窗，不得静默断开');
  assert.equal(askCalls[0].pid, null);
  assert.equal(askCalls[0].pidSource, 'none');
  assert.equal(h.listenerCalls, 1, '应尝试过端口监听解析');
  assert.equal(h.externalKillCalls.length, 0);
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('复用窗口 Stop：无 pid 模式回调若返回 force-stop（防御）→ no-pid，不 kill 任何进程', async () => {
  const h = makeHarness(undefined, {
    askStopReused: async () => 'force-stop',
  });
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'no-pid');
  assert.equal(h.externalKillCalls.length, 0, '未定位到 pid 时绝不 kill');
  assert.equal(h.manager.getSnapshot().state, 'idle', '仍照常脱钩');
  h.manager.dispose();
});

test('复用窗口 Stop：无记录 + 取消 → 保持连接，不 kill、不脱钩', async () => {
  const h = makeHarness(undefined, {
    askStopReused: async () => 'cancel',
  });
  h.listenerPid = 7777;
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'cancel');
  assert.equal(h.manager.getSnapshot().state, 'ready');
  assert.equal(h.externalKillCalls.length, 0);
  h.manager.dispose();
});

test('复用窗口 Stop：owner 记录 pid 已失效 + 按端口定位 → 清失效记录、弹窗，绝不 kill 失效 pid', async () => {
  const askCalls: SharedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopReused: async (info) => { askCalls.push(info); return 'force-stop'; },
  });
  h.ownerJar.set('127.0.0.1:3080', 4242);
  h.externalAlive.set(4242, false); // 记录的进程已死（owner 窗口崩溃/服务被重启后的残留）
  h.listenerPid = 5555;             // 3080 上实际存活的 DSH 监听进程
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'force-killed');
  assert.equal(askCalls.length, 1, '记录失效时仍应弹窗');
  assert.equal(askCalls[0].pid, 5555);
  assert.equal(askCalls[0].pidSource, 'listener');
  assert.equal(askCalls[0].ownerRecordStale, true, '应告知用户启动方记录已失效');
  assert.deepEqual(h.externalKillCalls, [5555], '只 kill 端口确认的监听 pid，绝不 kill 失效旧 pid');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '失效记录应已清除');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('复用窗口 Stop：owner 记录 pid 已失效且无法定位监听 → 清失效记录、弹无 pid 对话框', async () => {
  const askCalls: SharedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopReused: async (info) => { askCalls.push(info); return 'detach'; },
  });
  h.ownerJar.set('127.0.0.1:3080', 4242);
  h.externalAlive.set(4242, false);
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'detach');
  assert.equal(askCalls.length, 1, '记录失效 + 查不到监听也必须弹窗');
  assert.equal(askCalls[0].pid, null);
  assert.equal(askCalls[0].ownerRecordStale, true);
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '失效记录应顺带清除');
  assert.equal(h.externalKillCalls.length, 0);
  h.manager.dispose();
});

test('复用窗口 Stop：端口监听查询抛错 → 不抛崩，仍走无 pid 弹窗', async () => {
  const askCalls: SharedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopReused: async (info) => { askCalls.push(info); return 'detach'; },
    findListenerPid: async () => { throw new Error('lsof timeout'); },
  });
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'detach');
  assert.equal(askCalls.length, 1);
  assert.equal(askCalls[0].pid, null);
  assert.equal(h.externalKillCalls.length, 0);
  h.manager.dispose();
});

test('复用窗口 Stop：未注入决策回调 + 无记录 + 无法定位 → 旧装配兜底 no-record', async () => {
  const h = makeHarness(); // 不注入 askStopReused
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'no-record');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.equal(h.externalKillCalls.length, 0);
  h.manager.dispose();
});

test('复用窗口 Stop：对话框「取消」→ 保持连接，不动记录/代理/进程', async () => {
  const infos: SharedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopReused: async (info) => { infos.push(info); return 'cancel'; },
  });
  h.ownerJar.set('127.0.0.1:3080', 9999); // 他窗口的存活服务记录
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'cancel');
  assert.equal(infos.length, 1);
  assert.equal(infos[0].authority, '127.0.0.1:3080');
  assert.equal(infos[0].pid, 9999);
  assert.equal(h.manager.getSnapshot().state, 'ready', '取消后保持连接');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 9999, '取消不清 owner 记录');
  assert.equal(h.externalKillCalls.length, 0, '取消不 kill');
  h.manager.dispose();
});

test('复用窗口 Stop：对话框「仅断开本窗口连接」→ 脱钩，但服务与记录保留（不 kill）', async () => {
  const h = makeHarness(undefined, {
    askStopReused: async () => 'detach',
  });
  h.ownerJar.set('127.0.0.1:3080', 9999);
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'detach');
  assert.equal(h.manager.getSnapshot().state, 'idle', '本窗口脱钩');
  assert.equal(h.externalKillCalls.length, 0, '仅断开不 kill 共享服务');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 9999, '服务仍在运行：owner 记录保留，其他窗口仍可识别');
  h.manager.dispose();
});

test('复用窗口 Stop：二次确认强停 → kill 外部 pid、清 owner 记录、停代理、回 idle（force-killed）', async () => {
  const h = makeHarness(undefined, {
    askStopReused: async () => 'force-stop', // 对话框返回「已通过二次确认的强制停止」
  });
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-b=1'); // Cookie 复用路径：就绪时建面板代理
  h.ownerJar.set('127.0.0.1:3080', 9999);
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false);
  assert.equal(h.proxyStarts, 1, '复用就绪应已建面板代理');
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'force-killed');
  assert.deepEqual(h.externalKillCalls, [9999], '应对 owner 记录的 pid 发强停');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '强停成功后清 owner 记录');
  assert.equal(h.proxyStops, 1, '代理随脱钩停止');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('弹窗期间共享服务进程退出：强停复检不通过 → 回退仅脱钩并清记录（gone），不 kill', async () => {
  let askCalls = 0;
  let aliveChecks = 0;
  const h = makeHarness(undefined, {
    askStopReused: async () => { askCalls += 1; return 'force-stop'; },
    externalProcess: {
      // 预检（弹窗前）存活 → 复检（弹窗后）已死：模拟弹窗期间进程被他人停止
      isAlive: () => { aliveChecks += 1; return aliveChecks === 1; },
      stop: async (pid: number) => { h.externalKillCalls.push(pid); },
    },
  });
  h.ownerJar.set('127.0.0.1:3080', 9999);
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'gone');
  assert.equal(askCalls, 1, '预检存活应先弹对话框');
  assert.equal(aliveChecks, 2, '强停前应复检一次');
  assert.equal(h.externalKillCalls.length, 0, '复检失败不得 kill');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '失效记录应清除');
  h.manager.dispose();
});

test('强停 kill 抛错（EPERM 等）：kill-failed、本窗口脱钩、owner 记录保留（服务可能仍在运行）', async () => {
  const h = makeHarness(undefined, {
    askStopReused: async () => 'force-stop',
    externalProcess: {
      isAlive: () => true,
      stop: async () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); },
    },
  });
  h.ownerJar.set('127.0.0.1:3080', 9999);
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'kill-failed');
  assert.equal(h.manager.getSnapshot().state, 'idle', '失败也照常脱钩');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 9999, 'kill 失败不清记录');
  h.manager.dispose();
});

test('未注入决策回调（旧装配兜底）：共享服务 Stop 直接脱钩，不弹窗不 kill', async () => {
  const h = makeHarness(); // 不注入 askStopReused
  h.ownerJar.set('127.0.0.1:3080', 9999);
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'detach');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.equal(h.externalKillCalls.length, 0);
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 9999, '脱钩不动他窗口的服务与记录');
  h.manager.dispose();
});

// —— 「最后一个使用者退出才清理」：跨窗口使用者注册表协议（releaseOnExit）——
// 窗口在 manager 进入 ready 时登记扩展宿主 pid、停止使用/退出时注销；退出清理（releaseOnExit）
// 注销自己 → 过滤死 pid → 仍有其他存活使用者则移交不杀，自己是最后使用者才 kill。

/** 内存使用者注册表 store（两个 manager 共享同一 jar 模拟跨窗口 globalState；值=去重 pid 列表） */
function jarUsersStore(jar: Map<string, number[]>) {
  return {
    load: (host: string, port: number): UsersRecord | null => {
      const list = jar.get(`${host}:${port}`);
      return list === undefined ? null : { extPids: [...list] };
    },
    save: (host: string, port: number, record: UsersRecord): void => {
      jar.set(`${host}:${port}`, [...record.extPids]);
    },
    clear: (host: string, port: number): void => {
      jar.delete(`${host}:${port}`);
    },
  };
}

/** 模拟两个窗口（A/B）的装配：共享 owner 记录、使用者注册表与外部进程控制 */
function makeTwoWindows() {
  const ownerJar = new Map<string, number>();
  const usersJar = new Map<string, number[]>();
  const extKills: number[] = [];
  const dead = new Set<number>(); // externalProcess.isAlive=false 的 pid（模拟崩溃/已死窗口）
  const shared = {
    ownerStore: {
      load: (host: string, port: number) => ownerJar.get(`${host}:${port}`) ?? null,
      save: (host: string, port: number, pid: number) => { ownerJar.set(`${host}:${port}`, pid); },
      clear: (host: string, port: number) => { ownerJar.delete(`${host}:${port}`); },
    },
    usersStore: jarUsersStore(usersJar),
    externalProcess: {
      isAlive: (pid: number) => !dead.has(pid),
      stop: async (pid: number) => { extKills.push(pid); },
    },
  };
  const a = makeHarness(undefined, { selfPid: 9001, ...shared });
  const b = makeHarness(undefined, { selfPid: 9002, ...shared });
  return { a, b, ownerJar, usersJar, extKills, dead };
}

/** 驱动窗口自启就绪（初始探测 down → spawn → 等待循环命中 dsh；owned=true，注册/发布 owner pid） */
async function bootOwned(h: Harness): Promise<void> {
  h.probeQueue = ['down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
}

/** 驱动窗口复用就绪（初始探测即 dsh；owned=false，登记使用者） */
async function bootReuse(h: Harness): Promise<void> {
  h.probeQueue = ['dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false);
}

test('协议：多窗口共享时 owner 先退出 → 不杀服务进程、置移交标志、owner 记录保留（移交）', async () => {
  const { a, b, ownerJar, usersJar, extKills } = makeTwoWindows();
  await bootOwned(a); // A 自启就绪（owner）
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001], 'A 就绪应登记为使用者');
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234, 'A 就绪应发布 owner pid（假子进程 pid=1234）');
  await bootReuse(b); // B 复用同一服务
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002], 'B 就绪应追加登记');
  // A（owner）先退出（模拟 deactivate 主路径 releaseOnExit(true)）：
  await a.manager.releaseOnExit(true);
  assert.deepEqual(extKills, [], 'owner 退出不得 kill 共享服务进程');
  assert.equal(a.child?.killed.length ?? 0, 0, '不得对自启子进程发 kill（SIGTERM/SIGKILL 均不应出现）');
  assert.equal(a.manager.isExitKillSkipped(), true, '应置移交标志（exit 钩子据此跳过兜底杀进程）');
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留：供最后退出者按记录定位 kill');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9002], 'A 已注销，B 仍在册');
  // 收尾（测试内进程不真正退出）：手动停 A 的子进程释放 exit 钩子
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
});

test('协议：owner 先退出移交后，最后使用者（复用窗口）退出 → 按 owner 记录 kill 并清记录', async () => {
  const { a, b, ownerJar, usersJar, extKills } = makeTwoWindows();
  await bootOwned(a);
  await bootReuse(b);
  await a.manager.releaseOnExit(true); // owner 先退出：移交不杀
  assert.equal(extKills.length, 0);
  await b.manager.releaseOnExit(true); // 最后使用者退出：应清理共享服务进程
  assert.deepEqual(extKills, [1234], '最后使用者退出应按 owner 记录定位 kill 服务进程（stopExternalProcess）');
  assert.equal(ownerJar.has('127.0.0.1:3080'), false, '清理成功后清 owner 记录');
  assert.equal(usersJar.has('127.0.0.1:3080'), false, '最后使用者注销后注册表键清空');
  assert.equal(b.manager.isExitKillSkipped(), false, '已实际清理的场景无需移交标志');
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
});

test('协议：单窗口（唯一使用者，owner）退出 → 照旧清理自启子进程（行为与现状一致）', async () => {
  const h = makeHarness(); // 默认装配已注入 usersStore（h.usersJar）
  await bootOwned(h);
  assert.deepEqual(h.usersJar.get('127.0.0.1:3080'), [process.pid], '就绪应登记本窗口扩展宿主 pid');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234);
  await h.manager.releaseOnExit(true);
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.ok((h.child?.killed ?? []).includes('SIGTERM'), '唯一使用者退出应照旧停掉自启子进程');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '子进程停止后清 owner 记录');
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '退出后注册表无残留');
  assert.equal(h.manager.isExitKillSkipped(), false);
  h.manager.dispose();
});

test('协议：复用窗口先退出（移交），owner 最后退出 → 走 stopChild 杀自己的子进程（不触发 externalProcess.stop）', async () => {
  const { a, b, ownerJar, usersJar, extKills } = makeTwoWindows();
  await bootOwned(a);
  await bootReuse(b);
  await b.manager.releaseOnExit(true); // B（复用窗口）先退出：A 仍在册 → 移交（B 无子进程本就无可杀）
  assert.equal(extKills.length, 0, 'B 退出不 kill');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001], 'B 注销后只剩 A');
  await a.manager.releaseOnExit(true); // A（owner，最后使用者）退出：stopChild 清理自有子进程
  assert.deepEqual(extKills, [], 'owner 自启进程清理走 stopChild，不触发 externalProcess.stop');
  assert.ok((a.child?.killed ?? []).includes('SIGTERM'), 'A 退出应杀自己的子进程');
  assert.equal(ownerJar.has('127.0.0.1:3080'), false, 'stopOwned 顺带清 owner 记录');
  a.manager.dispose();
  b.manager.dispose();
});

test('协议：stopOnExit=false → 退出仅注销自己，不 kill、不置移交标志、owner 记录保留（服务留守）', async () => {
  const h = makeHarness();
  await bootOwned(h);
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234);
  await h.manager.releaseOnExit(false); // stopOnExit=false：deactivate 不清理（服务留守）
  assert.equal(h.manager.getSnapshot().state, 'ready', '服务保持就绪（留守）');
  assert.equal((h.child?.killed ?? []).length, 0, '不得 kill 自启子进程');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留（供后续复用窗口识别归属）');
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '本窗口已注销（不再使用该服务）');
  assert.equal(h.manager.isExitKillSkipped(), false, 'stopOnExit=false 不置移交标志');
  await h.manager.stop(); // 收尾：测试内进程不真正退出，手动停子进程释放 exit 钩子
  h.manager.dispose();
});

test('协议：退出清理前过滤崩溃窗口残留的死 pid（已死使用者不计，仍判定为最后使用者并清理孤儿服务）', async () => {
  const { a, b, ownerJar, usersJar, extKills, dead } = makeTwoWindows();
  await bootOwned(a);
  await bootReuse(b);
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002]);
  // A 窗口被强杀（kill -9）：deactivate 与 exit 钩子都没跑 → 注册表残留 A 的条目、owner 记录残留、子进程成孤儿
  dead.add(9001); // A 的扩展宿主进程已死
  await b.manager.releaseOnExit(true); // B（最后在册使用者）退出：过滤死 pid 后仍判空 → 清理孤儿服务
  assert.deepEqual(extKills, [1234], '死使用者被过滤后 B 是最后使用者：按 owner 记录 kill 孤儿服务进程');
  assert.equal(ownerJar.has('127.0.0.1:3080'), false, '清理后清 owner 记录');
  assert.equal(usersJar.has('127.0.0.1:3080'), false, '死条目与 B 的注销一并清空');
  await a.manager.stop(); // 收尾：停掉 A 的孤儿子进程（测试内），释放 exit 钩子
  a.manager.dispose();
  b.manager.dispose();
});

test('协议：登记/注销随就绪与停止流转（子进程意外退出 → 注销登记但界面保持；重启就绪 → 重新登记；stop → 注销）', async () => {
  const h = makeHarness();
  await bootOwned(h);
  assert.deepEqual(h.usersJar.get('127.0.0.1:3080'), [process.pid], '就绪应登记');
  h.child?.emitExit(1); // 子进程意外退出（服务被杀/崩溃）→ 内部注销登记，不改界面状态
  assert.equal(h.manager.getSnapshot().state, 'ready', '意外退出不置 idle（界面保留）');
  await new Promise((r) => setTimeout(r, 5)); // 等 void 的异步注销完成
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '子进程意外退出应注销使用者登记');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '意外退出清 owner 记录');
  h.probeQueue = ['down', 'dsh'];
  await h.manager.restart(); // 重新启动就绪（state 仍 ready，需显式 restart/reconnect）
  assert.deepEqual(h.usersJar.get('127.0.0.1:3080'), [process.pid], '再次就绪应重新登记');
  await h.manager.stop(); // 手动停止（脱钩）→ 注销
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, 'stop 脱钩应注销');
  await bootOwned(h); // 再次就绪（第三轮）
  assert.deepEqual(h.usersJar.get('127.0.0.1:3080'), [process.pid], '再启动就绪重新登记');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录随新子进程重新发布');
  await h.manager.stop();
  h.manager.dispose();
});

test('协议：restart 先注销、就绪再登记（owner 记录同步重新发布）', async () => {
  const h = makeHarness();
  await bootOwned(h);
  assert.deepEqual(h.usersJar.get('127.0.0.1:3080'), [process.pid]);
  h.probeQueue = ['down', 'dsh'];
  const s = await h.manager.restart();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.deepEqual(h.usersJar.get('127.0.0.1:3080'), [process.pid], '重启就绪后应重新登记');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 1234, '重启就绪后 owner 记录重新发布');
  await h.manager.stop();
  h.manager.dispose();
});

test('协议：未注入使用者注册表（旧装配）→ releaseOnExit 降级旧行为 stop()（owner 退出即杀）', async () => {
  const h = makeHarness(undefined, { usersStore: undefined }); // 显式关掉注册表（旧装配）
  await bootOwned(h);
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '无注册表不登记');
  await h.manager.releaseOnExit(true);
  assert.equal(h.manager.getSnapshot().state, 'idle', '旧装配：退出即停自启进程（与现状一致）');
  assert.ok((h.child?.killed ?? []).includes('SIGTERM'), '旧装配照旧杀自启子进程');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '旧装配 stop 照旧清 owner 记录');
  assert.equal(h.manager.isExitKillSkipped(), false);
  h.manager.dispose();
});

// —— v0.3.12 退出路径加固：降级语义保守化（F2）/ 退出复查窗口 / exit 钩子共享守卫（F5）/ dispose 无杀伤 ——
// 用户真机复现：A（owner）spawn 3080 服务、B 复用且面板正常使用中，仅关 A 窗口 → 服务被杀。
// 线上根因：VS Code deactivate 期间 globalState.update 必 reject(Canceled)（存储已关闭），
// A 的注销写回失败 → 注册表残留 A 自身条目 → pruneDeadUsers 的写回清理同样被拒 →
// 旧实现把写回失败并入 catch 返回 null → releaseOnExit 误判「注册表读取失败」→ 降级
// stop() → 杀掉 B 正在使用的服务进程。以下用例逐一回归各防线。

test('根因回归：退出期间注册表写回被拒（deactivate 存储已关闭必 reject）→ 仍按镜像读取结果移交，绝不误杀共享服务', async () => {
  // 复刻 VS Code deactivate 生命周期：globalState.update 必 reject(Canceled)，
  // globalState.get 仍读本窗口内存镜像（同步，不受影响）
  const usersJar = new Map<string, number[]>();
  let writesClosed = false;
  const usersStore: UsersStore = {
    load: (host, port) => {
      const list = usersJar.get(`${host}:${port}`);
      return list === undefined ? null : { extPids: [...list] };
    },
    save: async (host, port, record) => {
      if (writesClosed) throw new Error('Canceled');
      usersJar.set(`${host}:${port}`, [...record.extPids]);
    },
    clear: async (host, port) => {
      if (writesClosed) throw new Error('Canceled');
      usersJar.delete(`${host}:${port}`);
    },
  };
  const a = makeHarness(undefined, { selfPid: 9001, usersStore });
  const b = makeHarness(undefined, { selfPid: 9002, usersStore });
  await bootOwned(a); // A 自启就绪（owner，登记 pid=9001）
  await bootReuse(b); // B 复用同一服务（登记 pid=9002）
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002]);
  writesClosed = true; // A 进入 deactivate：所有注册表写入被拒（注销/过滤写回均失败）
  await a.manager.releaseOnExit(true);
  assert.equal(a.child?.killed.length ?? 0, 0, '移交：绝不能杀 B 正在使用的服务进程（v0.3.11 此处必现误杀）');
  assert.equal(a.manager.isExitKillSkipped(), true, '应置移交标志（exit 钩子跳过兜底杀）');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002], '注册表残留可接受（A 的注销写不落盘）：由后续窗口死 pid 过滤自愈');
  assert.equal(b.manager.getSnapshot().state, 'ready', 'B 侧连接不受 A 退出影响');
  await a.manager.stop(); // 收尾：测试内手动停 A 的子进程，释放 exit 钩子
  a.manager.dispose();
  b.manager.dispose();
});

test('F2：注册表读取失败 → 保守不杀（宁留孤儿不误杀共享服务），置 skipExitKill 跳过 exit 钩子兜底杀', async () => {
  const logs: string[] = [];
  const h = makeHarness(undefined, {
    log: (line) => logs.push(line),
    consoleLog: (line) => logs.push(line),
    usersStore: {
      load: async () => { throw new Error('storage broken'); },
      save: async () => {},
      clear: async () => {},
    },
  });
  await bootOwned(h); // registerSelf 同因读取失败而不登记（注册表不可用即无协调，符合预期）
  await h.manager.releaseOnExit(true);
  assert.equal(h.child?.killed.length ?? 0, 0, '「不确定」不再等于「杀」：读取失败不得杀自启子进程（可能有其他窗口在用）');
  assert.equal(h.manager.isExitKillSkipped(), true, 'exit 钩子兜底杀须同步跳过');
  assert.ok(logs.some((l) => l.includes('保守不清理')), '降级决策必须落持久日志（exthost）');
  h.manager.runExitHookDecision();
  assert.equal(h.child?.killed.length ?? 0, 0, 'skipExitKill=true 时 exit 钩子不得兜底杀');
  await h.manager.stop(); // 收尾：手动清理（模拟孤儿最终被用户/后续会话清理）
  h.manager.dispose();
});

test('F2：探测失败不再置 idle（界面保留、child 保留）→ 退出按注册表移交，不再绕过注册表直接 stop 误杀', async () => {
  const ownerJar = new Map<string, number>();
  const usersJar = new Map<string, number[]>();
  const extKills: number[] = [];
  const shared = {
    ownerStore: {
      load: (host: string, port: number) => ownerJar.get(`${host}:${port}`) ?? null,
      save: (host: string, port: number, pid: number) => { ownerJar.set(`${host}:${port}`, pid); },
      clear: (host: string, port: number) => { ownerJar.delete(`${host}:${port}`); },
    },
    usersStore: jarUsersStore(usersJar),
    externalProcess: {
      isAlive: (pid: number) => true,
      stop: async (pid: number) => { extKills.push(pid); },
    },
  };
  const a = makeHarness(undefined, { selfPid: 9001, ...shared });
  const b = makeHarness(undefined, { selfPid: 9002, ...shared });
  await bootOwned(a);
  await bootReuse(b);
  assert.ok(a.child, '自启子进程在册');
  const probesBefore = a.probeCount;
  a.probeQueue = ['down'];
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(a.probeCount, probesBefore, '无周期健康探测：就绪后在间隔内不得再有探测');
  assert.equal(a.manager.getSnapshot().state, 'ready', '探测失败不再自动回 idle（界面保留）');
  assert.ok(a.child, '子进程仍存活（不杀自有子进程——B 仍在使用的共享服务）');
  // B 仍在册 → A 退出必须移交（v0.3.11 旧行为：state!=ready 绕过注册表直接 stop → 误杀）
  await a.manager.releaseOnExit(true);
  assert.equal(a.child?.killed.length ?? 0, 0, '仍有其他使用者：移交不杀');
  assert.equal(a.manager.isExitKillSkipped(), true);
  assert.deepEqual(extKills, []);
  await a.manager.stop(); // 收尾
  a.manager.dispose();
  b.manager.dispose();
});

test('F2：未就绪且无自启子进程（启动失败）→ 退出纯脱钩，绝不按 owner 记录清理由他人启动的服务', async () => {
  const h = makeHarness();
  h.ownerJar.set('127.0.0.1:3080', 7777); // 他窗口/终端启动的服务记录（本窗口从未使用该服务）
  h.probeQueue = ['foreign']; // 端口被占 → failed（无子进程、从未就绪、从未登记）
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  await h.manager.releaseOnExit(true);
  assert.deepEqual(h.externalKillCalls, [], '从未使用该服务的窗口退出不得 kill 他人服务');
  assert.equal(h.ownerJar.get('127.0.0.1:3080'), 7777, 'owner 记录不动');
  h.manager.dispose();
});

test('退出复查窗口：其他窗口的登记在首查后才同步到本窗口镜像 → 延迟复查后改判移交，不杀', async () => {
  const usersJar = new Map<string, number[]>();
  const a = makeHarness(undefined, {
    selfPid: 9001,
    exitRecheckDelayMs: 40, // 开启复查窗口
    usersStore: jarUsersStore(usersJar),
  });
  await bootOwned(a); // 注册表=[9001]，B 尚未出现
  const p = a.manager.releaseOnExit(true); // 首查 others=0 → 进入复查延迟
  await new Promise((r) => setTimeout(r, 10)); // 仍在复查窗口内
  // B（复用窗口）此刻才完成登记（模拟跨窗口 globalState 镜像广播延迟到达 A）
  usersJar.set('127.0.0.1:3080', [9002]);
  await p;
  assert.equal(a.child?.killed.length ?? 0, 0, '复查发现其他使用者：改判移交不杀');
  assert.equal(a.manager.isExitKillSkipped(), true);
  await a.manager.stop(); // 收尾
  a.manager.dispose();
});

test('退出复查窗口：复查后仍无其他使用者 → 照常清理自启子进程（单窗口语义不变）', async () => {
  const h = makeHarness(undefined, { exitRecheckDelayMs: 5 });
  await bootOwned(h);
  await h.manager.releaseOnExit(true);
  assert.ok((h.child?.killed ?? []).includes('SIGTERM'), '复查无他人后照旧停自启子进程');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '清理顺带清 owner 记录');
  assert.equal(h.manager.isExitKillSkipped(), false);
  h.manager.dispose();
});

test('F5 exit 钩子：本会话登记成功过（共享使用迹象）→ 即使 skipExitKill=false 也跳过兜底杀（宁留孤儿不误杀）', async () => {
  const logs: string[] = [];
  const h = makeHarness(undefined, { consoleLog: (line) => logs.push(line) });
  await bootOwned(h); // registerSelf 成功 → sharedUseSignaled=true；child 存活
  assert.equal(h.manager.isSharedUseSignaled(), true);
  assert.equal(h.manager.isExitKillSkipped(), false); // 未走退出清理（模拟 deactivate 被打断/未运行）
  h.manager.runExitHookDecision(); // 进程 exit：钩子决策
  assert.equal(h.child?.killed.length ?? 0, 0, '有共享使用迹象：跳过兜底杀（宁可留孤儿）');
  assert.ok(logs.some((l) => l.includes('跳过兜底杀') && l.includes('共享使用迹象')), '跳过原因必须落持久日志');
  await h.manager.stop(); // 收尾
  h.manager.dispose();
});

test('F5 exit 钩子：从未登记成功（旧装配）且无共享迹象 → 兜底杀照常执行（防僵尸进程）', async () => {
  const logs: string[] = [];
  const h = makeHarness(undefined, { usersStore: undefined, consoleLog: (line) => logs.push(line) });
  await bootOwned(h);
  assert.equal(h.manager.isSharedUseSignaled(), false, '旧装配从未登记：无共享迹象');
  h.manager.runExitHookDecision();
  assert.ok((h.child?.killed ?? []).includes('SIGKILL'), '无共享迹象照常兜底杀，防孤儿进程');
  assert.ok(logs.some((l) => l.includes('执行兜底杀')), '兜底杀必须落持久日志（pid + 原因标记）');
  await h.manager.stop();
  h.manager.dispose();
});

test('F5 exit 钩子：启动中途（未就绪未登记）进程退出 → 兜底杀启动中的子进程（防僵尸）', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'down', 'down'];
  const p = h.manager.ensureRunning(); // 启动流程进行中（waiting）
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(h.child, '启动中已有子进程');
  assert.equal(h.manager.isSharedUseSignaled(), false, '未就绪未登记：无共享迹象');
  h.manager.runExitHookDecision();
  assert.ok((h.child?.killed ?? []).includes('SIGKILL'), '启动中途退出：兜底杀防僵尸');
  await h.manager.stop(); // 叫停启动流程（stopRequested → doStart 以 idle 收尾）
  const s = await p;
  assert.equal(s.state, 'idle');
  h.manager.dispose();
});

test('dispose 无杀伤：移交场景（child 存活 + skipExitKill=true）deactivate 尾部 dispose 不杀子进程，exit 钩子仍跳过', async () => {
  const { a, b } = makeTwoWindows();
  await bootOwned(a);
  await bootReuse(b);
  await a.manager.releaseOnExit(true); // 移交
  a.manager.dispose(); // deactivate 尾部调用
  assert.equal(a.child?.killed.length ?? 0, 0, 'dispose 绝不杀移交中的子进程');
  a.manager.runExitHookDecision(); // 进程真正退出时钩子仍保留（child 存活）且决策为跳过
  assert.equal(a.child?.killed.length ?? 0, 0, '移交后 exit 钩子不得兜底杀');
  await a.manager.stop(); // 收尾
  a.manager.dispose(); // 幂等
  b.manager.dispose();
});




// —— v0.3.20 线上根因回归：pruneDeadUsers 的「过滤自己」不得写回磁盘 ——
// 用户真机复现：A（owner）自启 3080、B 复用且面板正常使用中（B 日志「现存 2 个窗口」），
// 仅关 A 窗口 → 3080 进程被杀、B 报连接失败。
// 根因：pruneDeadUsers 把「自己」当作失效条目过滤后**写回注册表**（本窗口仍在用服务，
// 却从共享登记表里删掉了自己）；此后任一窗口退出判定「无其他存活使用者」→ 走清理分支
// 杀掉共享服务进程。B 侧触发 prune 的最常见路径：点 Stop Service 后在对话框选「取消」
// （stopSharedService 开头就会 prune），窗口继续用服务但登记已被自己抹掉。

test('两窗口共用同一实例：关闭其一不 kill、关闭其二才 kill（最后使用者语义）', async () => {
  const { a, b, ownerJar, usersJar, extKills } = makeTwoWindows();
  await bootOwned(a); // A 自启（owner，子进程 pid=1234）
  await bootReuse(b); // B 复用同一实例
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002], '两窗口都在册');
  // 关闭其一（A，owner）：B 仍在用 → 移交，绝不 kill
  await a.manager.releaseOnExit(true);
  assert.equal(a.child?.killed.length ?? 0, 0, '仍有存活使用者：不得 kill 共享服务进程');
  assert.deepEqual(extKills, []);
  assert.equal(a.manager.isExitKillSkipped(), true, '移交标志须置位（exit 钩子跳过兜底杀）');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9002], 'B 仍登记在册');
  assert.equal(b.manager.getSnapshot().state, 'ready', 'B 侧连接不受影响');
  // 关闭其二（B，最后使用者）：才按跨窗口 owner 记录 kill 并清记录
  await b.manager.releaseOnExit(true);
  assert.deepEqual(extKills, [1234], '最后使用者退出才 kill（按 owner 记录定位）');
  assert.equal(ownerJar.has('127.0.0.1:3080'), false, 'kill 成功后清 owner 记录');
  await a.manager.stop(); // 收尾：释放 A 的 exit 钩子
  a.manager.dispose();
  b.manager.dispose();
});

test('根因回归：B 取消一次 Stop 对话框（触发 prune）后 A 退出 → 必须仍判「有存活使用者」而移交不杀', async () => {
  const ownerJar = new Map<string, number>();
  const usersJar = new Map<string, number[]>();
  const extKills: number[] = [];
  const shared = {
    ownerStore: {
      load: (host: string, port: number) => ownerJar.get(`${host}:${port}`) ?? null,
      save: (host: string, port: number, pid: number) => { ownerJar.set(`${host}:${port}`, pid); },
      clear: (host: string, port: number) => { ownerJar.delete(`${host}:${port}`); },
    },
    externalProcess: {
      isAlive: () => true,
      stop: async (pid: number) => { extKills.push(pid); },
    },
  };
  const a = makeHarness(undefined, { selfPid: 9001, usersStore: jarUsersStore(usersJar), ...shared });
  const b = makeHarness(undefined, {
    selfPid: 9002,
    usersStore: jarUsersStore(usersJar),
    ...shared,
    askStopReused: async () => 'cancel', // 用户在「停止方式」三选一点了取消：B 继续使用该服务
  });
  await bootOwned(a);
  await bootReuse(b);
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002]);
  assert.equal(await b.manager.stopSharedService(), 'cancel');
  assert.equal(b.manager.getSnapshot().state, 'ready', '取消停止：B 继续使用该实例');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002], 'prune 只清理死 pid，不得删掉本窗口仍在用的登记（旧实现在此变成 [9001]）');
  // 关闭其一（A，owner）：旧实现此刻误判「无其他使用者」→ SIGTERM/SIGKILL 杀掉共享进程
  await a.manager.releaseOnExit(true);
  assert.equal(a.child?.killed.length ?? 0, 0, '仍有存活使用者（B）：owner 退出不得 kill');
  assert.deepEqual(extKills, [], '不得触碰他人正在使用的服务进程');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9002], 'A 注销后 B 仍在册');
  // 关闭其二（B，最后使用者）：才 kill
  await b.manager.releaseOnExit(true);
  assert.deepEqual(extKills, [1234], '最后一个使用者退出才清理共享服务');
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
});

// —— owner 窗口 stopServiceCmd 的「还有其他使用者」弹窗（deps.askStopOwned）——
// 用户报告：A 窗口首启 3080（owner）、B 窗口复用；B 点 Stop Service 有三选一弹窗，
// 但 A（owner）点 Stop Service 不弹窗直接停服务（把 B 一起断掉）。owner 侧也须让用户选择。

/** owner（A）+ 复用窗口（B）共用同一实例，A 注入 askStopOwned 决策回调 */
function makeOwnedAskHarness(decision: 'stop' | 'handover' | 'cancel', askCalls?: OwnedStopAskInfo[]) {
  const ownerJar = new Map<string, number>();
  const usersJar = new Map<string, number[]>();
  const extKills: number[] = [];
  const shared = {
    ownerStore: {
      load: (host: string, port: number) => ownerJar.get(`${host}:${port}`) ?? null,
      save: (host: string, port: number, pid: number) => { ownerJar.set(`${host}:${port}`, pid); },
      clear: (host: string, port: number) => { ownerJar.delete(`${host}:${port}`); },
    },
    usersStore: jarUsersStore(usersJar),
    externalProcess: {
      isAlive: () => true,
      stop: async (pid: number) => { extKills.push(pid); },
    },
  };
  const a = makeHarness(undefined, {
    selfPid: 9001,
    ...shared,
    askStopOwned: async (info) => { askCalls?.push(info); return decision; },
  });
  const b = makeHarness(undefined, { selfPid: 9002, ...shared });
  return { a, b, ownerJar, usersJar, extKills };
}

test('owner Stop：还有其他窗口在用 → 选「仅断开本窗口」→ 子进程不 kill、owner 记录保留、本窗口注销（handover）', async () => {
  const askCalls: OwnedStopAskInfo[] = [];
  const { a, b, ownerJar, usersJar, extKills } = makeOwnedAskHarness('handover', askCalls);
  await bootOwned(a);
  await bootReuse(b);
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002], '两窗口都在册');
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234);
  const outcome = await a.manager.stopOwnedService();
  assert.equal(outcome, 'handover');
  assert.equal(askCalls.length, 1, '还有其他使用者：必须弹窗让 owner 选择');
  assert.equal(askCalls[0].othersCount, 1, '弹窗应报告其他使用者数量');
  assert.deepEqual(askCalls[0].pids, [9002], '弹窗应报告其他使用者 pid（不含自己）');
  assert.equal(a.child?.killed.length ?? 0, 0, '仅断开本窗口：绝不对自启子进程发 kill');
  assert.deepEqual(extKills, [], '不触发外部强停');
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留（供其他窗口/最后退出者定位）');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9002], '本窗口已注销，B 仍在册');
  assert.equal(a.manager.getSnapshot().state, 'idle', '本窗口脱钩回 idle');
  assert.equal(a.manager.getSnapshot().owned, false);
  assert.equal(a.manager.isExitKillSkipped(), true, '移交标志须置位（exit 钩子跳过兜底杀）');
  assert.equal(b.manager.getSnapshot().state, 'ready', 'B 侧连接不受影响');
  await a.manager.stop(); // 收尾：释放 A 的 exit 钩子（此时已 idle）
  a.manager.dispose();
  b.manager.dispose();
});

test('owner Stop：还有其他窗口在用 → 选「停止服务」→ 子进程被 kill、owner 记录清理（stopped）', async () => {
  const askCalls: OwnedStopAskInfo[] = [];
  const { a, b, ownerJar, usersJar } = makeOwnedAskHarness('stop', askCalls);
  await bootOwned(a);
  await bootReuse(b);
  const outcome = await a.manager.stopOwnedService();
  assert.equal(outcome, 'stopped');
  assert.equal(askCalls.length, 1, '还有其他使用者：弹窗');
  assert.ok((a.child?.killed ?? []).includes('SIGTERM'), '确认停止后应停掉自启子进程');
  assert.equal(ownerJar.has('127.0.0.1:3080'), false, '停止服务后清 owner 记录');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9002], '本窗口注销，B 仍在册（无周期健康探测，B 侧需手动重连才感知服务已死）');
  assert.equal(a.manager.getSnapshot().state, 'idle');
  assert.equal(a.manager.getSnapshot().owned, false);
  a.manager.dispose();
  b.manager.dispose();
});

test('owner Stop：选「取消」→ 保持连接，不动子进程/记录/注册表（cancel）', async () => {
  const askCalls: OwnedStopAskInfo[] = [];
  const { a, b, ownerJar, usersJar } = makeOwnedAskHarness('cancel', askCalls);
  await bootOwned(a);
  await bootReuse(b);
  const outcome = await a.manager.stopOwnedService();
  assert.equal(outcome, 'cancel');
  assert.equal(askCalls.length, 1);
  assert.equal(a.child?.killed.length ?? 0, 0, '取消不得 kill');
  assert.equal(a.manager.getSnapshot().state, 'ready', '取消后保持就绪');
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234, '取消不动 owner 记录');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9001, 9002], '取消不动注册表');
  a.manager.dispose();
  b.manager.dispose();
});

test('owner Stop：无其他使用者 → 不弹窗、直接停（no-others，原行为不回退）', async () => {
  const askCalls: OwnedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopOwned: async (info) => { askCalls.push(info); return 'handover'; },
  });
  await bootOwned(h); // 单窗口：唯一使用者
  const outcome = await h.manager.stopOwnedService();
  assert.equal(outcome, 'no-others');
  assert.equal(askCalls.length, 0, '无其他使用者不得弹窗');
  assert.ok((h.child?.killed ?? []).includes('SIGTERM'), '照旧停掉自启子进程');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '照旧清 owner 记录');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('owner Stop：注册表读取失败（null）→ 保守移交不杀（unknown），绝不误杀其他窗口', async () => {
  const ownerJar = new Map<string, number>();
  const h = makeHarness(undefined, {
    selfPid: 9001,
    ownerStore: {
      load: (host: string, port: number) => ownerJar.get(`${host}:${port}`) ?? null,
      save: (host: string, port: number, pid: number) => { ownerJar.set(`${host}:${port}`, pid); },
      clear: (host: string, port: number) => { ownerJar.delete(`${host}:${port}`); },
    },
    usersStore: {
      load: () => { throw new Error('Canceled'); }, // 退出/存储关闭期：注册表读不到
      save: async () => { throw new Error('Canceled'); },
      clear: async () => { throw new Error('Canceled'); },
    },
    askStopOwned: async () => 'stop', // 即使回调想强停，也不能在「不确定」时被调用
  });
  await bootOwned(h);
  assert.equal(h.manager.getSnapshot().state, 'ready');
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234);
  const outcome = await h.manager.stopOwnedService();
  assert.equal(outcome, 'unknown');
  assert.equal(h.child?.killed.length ?? 0, 0, '注册表读不到：保守移交，不得 kill');
  assert.equal(h.manager.isExitKillSkipped(), true, '保守移交同样要置 exit 钩子跳过标志');
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('owner Stop：未注入决策回调（旧装配兜底）→ 保守移交，绝不误杀其他使用者', async () => {
  const { a, b, ownerJar, usersJar, extKills } = (() => {
    const ownerJar = new Map<string, number>();
    const usersJar = new Map<string, number[]>();
    const extKills: number[] = [];
    const shared = {
      ownerStore: {
        load: (host: string, port: number) => ownerJar.get(`${host}:${port}`) ?? null,
        save: (host: string, port: number, pid: number) => { ownerJar.set(`${host}:${port}`, pid); },
        clear: (host: string, port: number) => { ownerJar.delete(`${host}:${port}`); },
      },
      usersStore: jarUsersStore(usersJar),
      externalProcess: {
        isAlive: () => true,
        stop: async (pid: number) => { extKills.push(pid); },
      },
    };
    return {
      a: makeHarness(undefined, { selfPid: 9001, ...shared }), // 不注入 askStopOwned
      b: makeHarness(undefined, { selfPid: 9002, ...shared }),
      ownerJar, usersJar, extKills,
    };
  })();
  await bootOwned(a);
  await bootReuse(b);
  const outcome = await a.manager.stopOwnedService();
  assert.equal(outcome, 'handover');
  assert.equal(a.child?.killed.length ?? 0, 0, '无决策回调：保守移交不 kill');
  assert.deepEqual(extKills, []);
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留');
  assert.deepEqual(usersJar.get('127.0.0.1:3080'), [9002], '本窗口已注销，B 仍在册');
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
});

test('复用窗口 Stop 路径不变：走 askStopReused（不是 askStopOwned），owner 记录存在时仍三选一强停', async () => {
  const ownedAsk: OwnedStopAskInfo[] = [];
  const reusedAsk: SharedStopAskInfo[] = [];
  const h = makeHarness(undefined, {
    askStopOwned: async (info) => { ownedAsk.push(info); return 'handover'; },
    askStopReused: async (info) => { reusedAsk.push(info); return 'force-stop'; },
  });
  h.ownerJar.set('127.0.0.1:3080', 9999);
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  assert.equal(h.manager.getSnapshot().owned, false, '复用窗口 owned=false');
  const outcome = await h.manager.stopSharedService();
  assert.equal(outcome, 'force-killed', '复用窗口行为不变：确认后强停他窗口服务');
  assert.equal(reusedAsk.length, 1, '复用路径走 askStopReused');
  assert.equal(ownedAsk.length, 0, '复用路径不得触碰 owner 决策回调');
  assert.deepEqual(h.externalKillCalls, [9999]);
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false);
  h.manager.dispose();
});

// —— lastLaunchToken 持久化 + 统一自动重连阶梯 ——

test('宿主重启模拟：新 manager、无内存态、cookie 缺失、lastToken 存在 → 自动连上，不弹窗，不写 externalToken', async () => {
  const h = makeHarness();
  // 预置：持久化存储里有 lastToken，无 cookie
  h.tokenJar.set('127.0.0.1:3080', 'saved-token-abc');
  // 探测序列：无 cookie 探测 → dsh-unauthenticated；带 token 探测 → dsh
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready', '自动连上');
  assert.equal(s.owned, false, 'owned=false（宿主重启后 child=null）');
  assert.equal(h.persistTokenCalls.length, 0, '不写 externalToken');
  // 不弹窗（askPortConflict 未注入 → 不会弹窗；且走完阶梯已就绪）
  assert.equal(h.spawnCount, 0, '不启动新子进程');
  h.manager.dispose();
});

test('cookie 直连失败 + lastToken 无效 → 先 cookie、再 token 两次尝试后弹窗一次；弹窗 retry 后再次走完整阶梯', async () => {
  const askCalls: Array<{ tokenAttemptFailed: boolean }> = [];
  const h = makeHarness(undefined, {
    askPortConflict: async (info) => {
      askCalls.push({ tokenAttemptFailed: info.tokenAttemptFailed });
      if (askCalls.length === 1) return { kind: 'retry' as const };
      return { kind: 'cancel' as const };
    },
  });
  h.tokenJar.set('127.0.0.1:3080', 'bad-old-token');
  // 第一次探测：无 cookie → dsh-unauthenticated
  // cookie 复用 → 无 cookie → 跳过
  // lastToken 复用 → 探测失败 → forgetLastToken
  // 弹窗（第 1 次）→ retry → 重新探测
  // 第二次探测：dsh-unauthenticated（cookie 仍空、lastToken 已清或 lastTokenTried 已记录）
  // → 弹窗（第 2 次）→ cancel → abandoned
  h.probeQueue = ['dsh-unauthenticated', 'dsh-unauthenticated', 'dsh-unauthenticated',
    'dsh-unauthenticated', 'dsh-unauthenticated'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'idle', '取消后 idle');
  // 只弹了 2 次窗（第一次 retry，第二次 cancel），不会无限循环
  assert.equal(askCalls.length, 2, '弹窗 2 次（retry + cancel），无死循环');
  assert.equal(askCalls[0].tokenAttemptFailed, false, '首次弹窗 tokenAttemptFailed 应为 false（阶梯已尝试但非用户输入令牌失败）');
  // lastToken 被清除（探测失败后 forgetLastToken）
  assert.equal(h.tokenJar.has('127.0.0.1:3080'), false, 'lastToken 已清除');
  h.manager.dispose();
});

test('用户在弹窗输入 token 成功 → lastToken 被保存', async () => {
  const h = makeHarness(undefined, {
    askPortConflict: async () => ({ kind: 'token' as const, token: 'user-input-token' }),
  });
  // 探测序列：首次无 cookie → dsh-unauthenticated；用户输入 token 后 → dsh
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready', '以用户 token 连上');
  assert.equal(s.owned, false, '复用 → owned=false');
  // lastToken 应被保存
  assert.equal(h.tokenJar.get('127.0.0.1:3080'), 'user-input-token', '用户输入 token 成功后 lastToken 被保存');
  h.manager.dispose();
});

test('lastToken 复用成功后 restart() → 保留令牌不丢（防 401 坏页回归）', async () => {
  const h = makeHarness();
  h.tokenJar.set('127.0.0.1:3080', 'saved-restart-token');
  // 首次连上：首探 dsh-unauthenticated → lastToken 命中 → dsh
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const s1 = await h.manager.ensureRunning();
  assert.equal(s1.state, 'ready', '首次连上');
  assert.equal(s1.owned, false);
  assert.ok(s1.url!.includes('?token='), '首次 URL 含 token 参数');
  assert.notEqual(s1.embedUrl, null, '首次 embedUrl 非空');
  // restart：stopOwned 因 child=null 早退不清 authToken；doStart 首探带 authToken → 'dsh'
  h.probeQueue = ['dsh'];
  const s2 = await h.manager.restart();
  assert.equal(s2.state, 'ready', 'restart 后仍 ready');
  assert.equal(s2.owned, false, 'restart 后 owned=false');
  assert.ok(s2.url!.includes('?token='), 'restart 后 URL 含 token 参数');
  assert.notEqual(s2.embedUrl, null, 'restart 后 embedUrl 非空');
  h.manager.dispose();
});

test('lastToken 复用成功后 stop()+ensureRunning() → 重连不丢令牌（防 401 坏页回归）', async () => {
  const h = makeHarness();
  h.tokenJar.set('127.0.0.1:3080', 'saved-ensure-token');
  // 首次连上：首探 dsh-unauthenticated → lastToken 命中 → dsh
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const s1 = await h.manager.ensureRunning();
  assert.equal(s1.state, 'ready', '首次连上');
  // stop() → detachReused → idle
  await h.manager.stop();
  // 重新 ensureRunning：首探带 authToken → 'dsh'
  h.probeQueue = ['dsh'];
  const s2 = await h.manager.ensureRunning();
  assert.equal(s2.state, 'ready', '重连后仍 ready');
  assert.equal(s2.owned, false, '重连后 owned=false');
  assert.ok(s2.url!.includes('?token='), '重连后 URL 含 token 参数');
  assert.notEqual(s2.embedUrl, null, '重连后 embedUrl 非空');
  h.manager.dispose();
});

test('弹窗取消 → conflictAbandoned 置位，不再自动探测', async () => {
  const h = makeHarness(undefined, {
    askPortConflict: async () => ({ kind: 'cancel' as const }),
  });
  h.probeQueue = ['dsh-unauthenticated'];
  const s1 = await h.manager.ensureRunning();
  assert.equal(s1.state, 'idle', '取消后 idle');
  // 再次调用 ensureRunning → 短路守卫
  const probeCountBefore = h.probeCount;
  const s2 = await h.manager.ensureRunning();
  assert.equal(s2.state, 'idle', '短路后仍 idle');
  assert.equal(h.probeCount, probeCountBefore, '不再探测（短路守卫生效）');
  h.manager.dispose();
});

test('宿主重启后 lastToken 阶梯连上（dsh-unauthenticated 分支直接命中，非崩溃自愈）', async () => {
  const h = makeHarness();
  h.tokenJar.set('127.0.0.1:3080', 'grace-token');
  // 宿主重启后场景：首探 dsh-unauthenticated → cookie 空 → lastToken 命中 → dsh
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready', 'lastToken 阶梯连上');
  assert.equal(s.owned, false, '复用 → owned=false');
  h.manager.dispose();
});

test('崩溃自愈宽限循环：cookie 落空后以 lastToken 连上（真实 spawn+emitExit）', async () => {
  let crashed = false;
  const h = makeHarness(undefined, {
    cookieGraceDelayMs: 1, // 单测缩短宽限间隔
    cookieStore: {
      // cookie 始终缺失：迫使宽限循环走 lastToken 路径
      load: async () => null,
      save: async () => {},
      clear: async () => {},
    },
    probeService: async (_host, port, _timeout, token?, _cookie?) => {
      if (port === 3080) {
        if (token === 'grace-token') return 'dsh';
        return crashed ? 'dsh-unauthenticated' : 'down';
      }
      return 'down';
    },
  });
  h.tokenJar.set('127.0.0.1:3080', 'grace-token');
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  crashed = true;
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'ready', '崩溃自愈后以 lastToken 连上');
  assert.equal(s.owned, false, '复用 → owned=false');
  assert.equal(h.manager.getTarget().port, 3080, '宽限命中后不应换端口');
  assert.equal(h.spawnCount, 1, '只 spawn 一次');
  h.manager.dispose();
});

test('开关 rememberLaunchToken=false 时不读取/使用 lastToken（并清一次存储）', async () => {
  const h = makeHarness({ rememberLaunchToken: false });
  // 预置旧存储值
  h.tokenJar.set('127.0.0.1:3080', 'old-should-be-cleared');
  // 探测：dsh-unauthenticated → 无 cookie → 开关关闭 → 一次性清除 → 不使用 lastToken
  // 无 askPortConflict → 直接 fallback → 找不到空闲端口 → failed
  h.probeQueue = ['dsh-unauthenticated', 'foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed', '不使用 lastToken → 连不上');
  assert.equal(h.tokenJar.has('127.0.0.1:3080'), false, '开关关闭时应清除已存储的令牌');
  assert.equal(h.lastTokenLoads, 0, '开关关闭时不读取 lastToken 存储');
  h.manager.dispose();
});

// —— cookie 探测结果区分：瞬时失联保留凭据，明确拒绝才清除 ——

test('cookie 探测返回 down（超时/网络错误）→ 存储中的 cookie 保留不删除', async () => {
  const h = makeHarness();
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-maybe-valid=1');
  // 首探 dsh-unauthenticated → 进入 Cookie 复用路径 → cookie 探测 down（瞬时超时，保留凭据）
  // → 无 lastToken → 弹窗回退 → foreign → failed
  h.probeQueue = ['dsh-unauthenticated', 'down', 'foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed', 'down 探测最终失败');
  assert.equal(h.cookieJar.has('127.0.0.1:3080'), true, '瞬时失联不应删除持久化 cookie');
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'dsh-auth-maybe-valid=1', 'cookie 值不变');
  h.manager.dispose();
});

test('cookie 探测返回 dsh-unauthenticated → cookie 被清除', async () => {
  const h = makeHarness();
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-stale=1');
  // 首探 dsh-unauthenticated → cookie 探测也 dsh-unauthenticated → 清除 cookie
  h.probeQueue = ['dsh-unauthenticated', 'dsh-unauthenticated', 'foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed', 'dsh-unauthenticated 探测最终失败');
  assert.equal(h.cookieJar.has('127.0.0.1:3080'), false, 'dsh 明确拒绝应删除持久化 cookie');
  h.manager.dispose();
});

test('cookie 超时保留 + lastToken 命中（组合场景：瞬时失联不误删，lastToken 阶梯兜底）', async () => {
  const h = makeHarness();
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-maybe-valid=1');
  h.tokenJar.set('127.0.0.1:3080', 'saved-token');
  // 首探 dsh-unauthenticated → cookie 探测 down（瞬时超时，不删 cookie）
  // → lastToken 带令牌探测 → dsh → 连上
  h.probeQueue = ['dsh-unauthenticated', 'down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready', 'lastToken 阶梯兜底连上');
  assert.equal(s.owned, false, 'lastToken 复用 → owned=false');
  assert.equal(h.cookieJar.has('127.0.0.1:3080'), true, 'cookie 探测 down 时保留凭据');
  h.manager.dispose();
});

// —— lastToken 探测结果区分：瞬时失联保留凭据，明确拒绝才清除 ——

test('lastToken 探测返回 down（超时/网络错误）→ 存储中的令牌保留不删除', async () => {
  const h = makeHarness();
  h.tokenJar.set('127.0.0.1:3080', 'maybe-valid-token');
  // 首探 dsh-unauthenticated → cookie 空 → lastToken 探测 down → 保留令牌
  // → 弹窗回退 → foreign → failed
  h.probeQueue = ['dsh-unauthenticated', 'down', 'foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed', 'down 探测最终失败');
  assert.equal(h.tokenJar.has('127.0.0.1:3080'), true, '瞬时失联不应删除持久化令牌');
  assert.equal(h.tokenJar.get('127.0.0.1:3080'), 'maybe-valid-token', '令牌值不变');
  h.manager.dispose();
});

test('lastToken 探测返回 dsh-unauthenticated → 令牌被清除', async () => {
  const h = makeHarness();
  h.tokenJar.set('127.0.0.1:3080', 'stale-token');
  // 首探 dsh-unauthenticated → cookie 空 → lastToken 探测 dsh-unauthenticated → 清除令牌
  // → 弹窗回退 → foreign → failed
  h.probeQueue = ['dsh-unauthenticated', 'dsh-unauthenticated', 'foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed', 'dsh-unauthenticated 探测最终失败');
  assert.equal(h.tokenJar.has('127.0.0.1:3080'), false, 'dsh 明确拒绝应删除持久化令牌');
  h.manager.dispose();
});

// —— 多窗口：优先 lastLaunchToken 建立独立 peer（避免共享 Cookie → mux 409） ——

test('多窗口：存在 lastLaunchToken 时优先 exchange 建立独立 peer，而非复用共享 Cookie', async () => {
  const h = makeHarness();
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-shared=1');
  h.tokenJar.set('127.0.0.1:3080', 'SHARED-TOKEN');
  // 首次无凭据探测 401 → 优先 lastToken 探测（303 交换）→ dsh
  h.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(h.probeTokens[1], 'SHARED-TOKEN', '第二次探测应带 lastLaunchToken');
  assert.equal(h.proxyCreations[0]?.token, 'SHARED-TOKEN', '代理应走令牌交换（新 peer）');
  assert.equal(h.proxyCreations[0]?.initialCookie, undefined, '不应预置共享 Cookie');
  assert.equal(
    h.cookieJar.get('127.0.0.1:3080'),
    'session-SHARED-TOKEN',
    '本窗口 exchange 得到的 Cookie 应写回共享存储',
  );
  h.manager.dispose();
});

test('多窗口：lastLaunchToken 失效（401）时清除并回退共享 Cookie 复用', async () => {
  const h = makeHarness();
  h.cookieJar.set('127.0.0.1:3080', 'dsh-auth-shared=1');
  h.tokenJar.set('127.0.0.1:3080', 'STALE-TOKEN');
  // 首探 401 → lastToken 探测仍 401（失效）→ 清除令牌 → 共享 Cookie 探测命中
  h.probeQueue = ['dsh-unauthenticated', 'dsh-unauthenticated', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(h.tokenJar.has('127.0.0.1:3080'), false, '失效 lastToken 应被清除');
  assert.equal(h.proxyCreations[0]?.token, '', '回退 Cookie 模式：代理不走令牌交换');
  assert.equal(h.proxyCreations[0]?.initialCookie, 'dsh-auth-shared=1', '回退时使用共享 Cookie');
  h.manager.dispose();
});

test('多窗口：两个窗口各自 exchange 得到独立 Cookie，共享存储最后写不覆盖各代理内存 Cookie', async () => {
  const cookieJar = new Map<string, string>();
  const tokenJar = new Map<string, string>();
  tokenJar.set('127.0.0.1:3080', 'SHARED-TOKEN');
  cookieJar.set('127.0.0.1:3080', 'dsh-auth-old=1');
  const cookieStore: NonNullable<ManagerDeps['cookieStore']> = {
    load: (host, port) => cookieJar.get(`${host}:${port}`) ?? null,
    save: (host, port, cookie) => { cookieJar.set(`${host}:${port}`, cookie); },
    clear: (host, port) => { cookieJar.delete(`${host}:${port}`); },
  };
  const lastTokenStore: NonNullable<ManagerDeps['lastTokenStore']> = {
    load: (host, port) => tokenJar.get(`${host}:${port}`) ?? null,
    save: (host, port, token) => { tokenJar.set(`${host}:${port}`, token); },
    clear: (host, port) => { tokenJar.delete(`${host}:${port}`); },
  };
  interface RecordedProxy {
    url: string;
    sessionCookie: string | null;
    start(): Promise<void>;
    stop(): Promise<void>;
    setToken(t: string): Promise<void>;
  }
  let seq = 0;
  const makeFactory = (sink: RecordedProxy[]): NonNullable<ManagerDeps['proxyFactory']> =>
    () => {
      seq += 1;
      const proxy: RecordedProxy = {
        url: `http://127.0.0.1:${60000 + seq}/`,
        sessionCookie: `peer-session-${seq}`,
        start: async () => undefined,
        stop: async () => undefined,
        setToken: async () => undefined,
      };
      sink.push(proxy);
      return proxy;
    };
  const proxiesA: RecordedProxy[] = [];
  const proxiesB: RecordedProxy[] = [];

  const a = makeHarness(undefined, { cookieStore, lastTokenStore, proxyFactory: makeFactory(proxiesA) });
  a.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const sa = await a.manager.ensureRunning();
  const b = makeHarness(undefined, { cookieStore, lastTokenStore, proxyFactory: makeFactory(proxiesB) });
  b.probeQueue = ['dsh-unauthenticated', 'dsh'];
  const sb = await b.manager.ensureRunning();

  assert.equal(sa.state, 'ready');
  assert.equal(sb.state, 'ready');
  assert.equal(proxiesA.length, 1);
  assert.equal(proxiesB.length, 1);
  assert.notEqual(proxiesA[0].sessionCookie, proxiesB[0].sessionCookie, '两窗口应各自 exchange 得到不同 Cookie/peer');
  assert.equal(proxiesA[0].sessionCookie, 'peer-session-1', 'A 的代理内存 Cookie 不被 B 覆盖');
  assert.equal(cookieJar.get('127.0.0.1:3080'), 'peer-session-2', '共享存储为最后写（已知小竞态，仅持久化值）');
  a.manager.dispose();
  b.manager.dispose();
});

// —— 99.0.9 启动期加固：启动超时放宽 / foreign 回退前复探 / 首次交换宽限与代理竞态 ——

test('启动阶段探测超时放宽：spawn 等待期用 startupProbeTimeoutMs，运行期重连仍用 timeoutMs', async () => {
  const probeTimeouts: (number | undefined)[] = [];
  const h = makeHarness({ timeoutMs: 100, startupProbeTimeoutMs: 8000 }, {
    probeService: async (_host, _port, timeout, t) => {
      probeTimeouts.push(timeout);
      return t === 'TOK-STARTUP' ? 'dsh' : 'down';
    },
  });
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-STARTUP\n');
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.ok(probeTimeouts.includes(8000), '等待就绪的探测应使用启动阶段超时（8000ms）');
  assert.ok(!probeTimeouts.includes(100), '启动阶段不得使用运行期 100ms 快速失败超时');

  probeTimeouts.length = 0;
  const s2 = await h.manager.reconnect();
  assert.equal(s2.state, 'ready');
  assert.ok(probeTimeouts.includes(100), '就绪后的手动重连探测应回到运行期超时（100ms 快速失败）');
  assert.ok(!probeTimeouts.includes(8000), '运行期不得再使用启动宽限超时');
  h.manager.dispose();
});

test('初始探测 foreign：换端口前复探确认为 dsh → 保留当前端口复用（不换端口、不 spawn）', async () => {
  const logs: string[] = [];
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness(undefined, {
    log: (line) => logs.push(line),
    onPortFallback: (a, b) => fallbackCalls.push([a, b]),
    foreignRecheckAttempts: 2,
    foreignRecheckDelayMs: 0,
  });
  // 初始 foreign → 复探 1 仍 foreign → 复探 2 命中 dsh（启动中的 DSH 鉴权页就绪）
  h.probeQueue = ['foreign', 'foreign', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false);
  assert.equal(h.spawnCount, 0, '复探确认 dsh 后应复用当前端口，不 spawn 新实例');
  assert.equal(fallbackCalls.length, 0, '不得触发端口回退');
  assert.equal(h.manager.getTarget().port, 3080, '端口保持不变');
  assert.ok(logs.some((l) => l.includes('回退前复探（1/2）')));
  assert.ok(logs.some((l) => l.includes('复探确认端口 3080 上是 dsh')));
  h.manager.dispose();
});

test('初始探测 foreign：复探仍为 foreign → 维持真实占用语义（换端口回退）', async () => {
  const logs: string[] = [];
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness(undefined, {
    log: (line) => logs.push(line),
    onPortFallback: (a, b) => fallbackCalls.push([a, b]),
    foreignRecheckAttempts: 1,
    foreignRecheckDelayMs: 0,
  });
  // 全部候选（含 3080）始终 foreign → 复用既有 50 次候选探测后报占用
  h.probeQueue = ['foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  assert.equal(fallbackCalls.length, 0);
  assert.equal(h.spawnCount, 0);
  assert.ok(logs.some((l) => l.includes('回退前复探（1/1）')));
  h.manager.dispose();
});

test('初始探测 foreign：复探为 dsh-unauthenticated → 保留当前端口并进入既有冲突决策（不静默换端口）', async () => {
  const askCalls: string[] = [];
  const h = makeHarness(undefined, {
    foreignRecheckAttempts: 1,
    foreignRecheckDelayMs: 0,
    askPortConflict: async (info) => {
      askCalls.push(`${info.host}:${info.port}`);
      return { kind: 'other-port' }; // 选择换端口（由既有回退路径处理）
    },
  });
  h.probeQueue = ['foreign', 'dsh-unauthenticated'];
  const s = await h.manager.ensureRunning();
  assert.equal(askCalls.length, 1, '复探确认疑似 dsh 后必须进入三选一决策，而不是直接换端口');
  assert.deepEqual(askCalls, ['127.0.0.1:3080']);
  // 用户选择 other-port 后回退探测：候选端口同样返回 dsh-unauthenticated（队列末值）→ 无空闲端口
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  h.manager.dispose();
});

test('代理竞态：ensureProxy 启动期间 stopProxy（disconnectEmbed）→ 完成时丢弃实例并停止，不留悬挂代理', async () => {
  let created = 0;
  let stopped = 0;
  let releaseStart: (() => void) | null = null;
  const h = makeHarness({ externalToken: 'EXT-RACE' }, {
    proxyFactory: () => {
      created += 1;
      return {
        url: 'http://127.0.0.1:59001/',
        sessionCookie: 'session-race',
        start: () => new Promise<void>((resolve) => { releaseStart = resolve; }),
        stop: async () => { stopped += 1; },
        setToken: async () => {},
      };
    },
  });
  h.probeQueue = ['dsh'];
  const p = h.manager.ensureRunning();
  const deadline = Date.now() + 500;
  while (created === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(created, 1, '应已创建代理并进入慢启动');
  await h.manager.disconnectEmbed(); // stopProxy：代次递增（此时 this.proxy 尚未挂回）
  releaseStart!();
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.embedUrl, null, '过期代理不得挂回（embedUrl 保持 null）');
  assert.equal(stopped, 1, '启动完成时发现代次已变 → 主动停止该实例');
  h.manager.dispose();
});

test('捕获启动令牌后首次建代理带短宽限：宽限内不启动，随后启动（吸收重启窗口 exchange 瞬态）', async () => {
  const h = makeHarness({ timeoutMs: 100, pollMs: 5 }, {
    probeService: async () => 'down', // 等待循环不会自行命中 dsh：仅观察令牌捕获路径
    startTimeoutMs: 5000,
    proxyFirstExchangeGraceMs: 40,
  });
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 500;
  while (h.spawnCount === 0 && Date.now() < spawnDeadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(h.spawnCount, 1);
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-GRACE\n');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.proxyStarts, 0, '宽限期内不得立即建代理/交换令牌');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(h.proxyStarts, 1, '宽限结束后应按捕获的令牌建代理');
  assert.equal(h.proxyCreations[0]?.token, 'TOK-GRACE');
  await h.manager.stop();
  await p;
  h.manager.dispose();
});

// —— 99.0.17 状态机修复：冷启动慢等待 / 启动超时续期 / 迟到 stdout 守卫 / 令牌失效清除 / 操作合并 ——

test('reconnect()：冷启动慢（启动超时 failed 但 child 仍存活）→ 启动宽限轮询等待到 dsh，不重复 spawn', async () => {
  const logs: string[] = [];
  const h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 40,
    reconnectWaitTimeoutMs: 500,
    log: (l) => logs.push(l),
  });
  h.probeQueue = ['down'];
  const s0 = await h.manager.ensureRunning();
  assert.equal(s0.state, 'failed');
  assert.equal(s0.error, 'err.startTimeout');
  const childBefore = h.child;
  const spawnBefore = h.spawnCount;
  const probesBefore = h.probeCount;
  // 重连：首探 down → 等待期多次 down → 最终 dsh
  h.probeQueue = ['down', 'down', 'down', 'dsh'];
  const s = await h.manager.reconnect();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.child, childBefore, '复用存活的同一子进程');
  assert.equal(childBefore?.killed.length ?? 0, 0, '不得杀仍存活的子进程');
  assert.equal(h.spawnCount, spawnBefore, '等待期间不得重复 spawn');
  assert.ok(h.probeTimeouts.slice(probesBefore).includes(8000), '等待期探测应使用启动宽限超时 8000ms');
  assert.ok(h.states.includes('waiting'), '等待期间进入 waiting 状态');
  assert.ok(logs.some((l) => l.includes('有界等待')), '应记录有界等待日志');
  await h.manager.stop();
  h.manager.dispose();
});

test('reconnect()：child 存活但长期 down 超等待预算 → 停止旧子进程并重启成功', async () => {
  const logs: string[] = [];
  let h = null as unknown as Harness;
  h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 30,
    reconnectWaitTimeoutMs: 40,
    log: (l) => logs.push(l),
    probeService: async () => (h.spawnCount >= 2 ? 'dsh' : 'down'),
  });
  const s0 = await h.manager.ensureRunning();
  assert.equal(s0.state, 'failed');
  assert.equal(s0.error, 'err.startTimeout');
  const oldChild = h.child;
  assert.equal(h.spawnCount, 1);
  assert.ok(oldChild);
  const s = await h.manager.reconnect();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.spawnCount, 2, '超预算后应停止旧 child 并重新 spawn');
  assert.notEqual(h.child, oldChild, '应替换为新子进程');
  assert.ok((oldChild?.killed.length ?? 0) > 0, '旧 child 应被 stopOwned 停止');
  assert.ok(logs.some((l) => l.includes('超预算')), '应记录超预算重启日志');
  await h.manager.stop();
  h.manager.dispose();
});

test('启动超时续期：已捕获 dsh web 启动行后不被原超时误判 failed', async () => {
  const logs: string[] = [];
  const h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 100,
    log: (l) => logs.push(l),
    probeService: async () => 'down',
  });
  const p = h.manager.ensureRunning();
  const deadline = Date.now() + 300;
  while (h.spawnCount === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(h.spawnCount, 1);
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-RENEW\n');
  await new Promise((r) => setTimeout(r, 130));
  const mid = h.manager.getSnapshot();
  assert.equal(mid.state, 'waiting', '捕获启动行后应续期等待，不得在原超时点判 failed');
  assert.equal(mid.error, null);
  assert.ok(!h.states.includes('failed'), '续期窗口内不得出现 failed');
  assert.ok(logs.some((l) => l.includes('续期')), '应记录续期日志');
  await h.manager.stop();
  await p;
  h.manager.dispose();
});

test('迟到 stdout 守卫：stopRequested 或 child 不符时不写 authToken/lastToken', async () => {
  const h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 5000,
    probeService: async () => 'down',
  });
  const p = h.manager.ensureRunning();
  const deadline = Date.now() + 300;
  while (h.spawnCount === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  const oldChild = h.child!;
  await h.manager.stop();
  await p;
  oldChild.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-LATE-STOP\n');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.tokenJar.has('127.0.0.1:3080'), false, 'stop 后迟到 stdout 不得写 lastToken');
  // child 不符：重新启动出新 child 后，旧 child 的迟到输出同样不得写 lastToken
  const p2 = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 300;
  while (h.spawnCount < 2 && Date.now() < spawnDeadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  const newChild = h.child!;
  assert.equal(h.spawnCount, 2);
  assert.notEqual(newChild, oldChild);
  oldChild.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-LATE-OLD\n');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.tokenJar.has('127.0.0.1:3080'), false, '旧 child 迟到输出不得写 lastToken');
  assert.equal(h.manager.getSnapshot().state, 'waiting');
  await h.manager.stop();
  await p2;
  h.manager.dispose();
});

test('lastToken 探测返回 foreign → 不视为明确失效，保留凭据待下次验证', async () => {
  const h = makeHarness();
  h.tokenJar.set('127.0.0.1:3080', 'stale-token');
  // 首探 dsh-unauthenticated → lastToken 探测 foreign（端口上可能是其他服务，非 dsh 明确拒绝）
  h.probeQueue = ['dsh-unauthenticated', 'foreign', 'foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(h.tokenJar.get('127.0.0.1:3080'), 'stale-token', 'foreign 不得清除 lastToken 凭据');
  h.manager.dispose();
});

test('旧 child 迟到旧 token 后再由新 child 输出新 token → authToken/proxy/tokenJar 均为新令牌', async () => {
  let h = null as unknown as Harness;
  let ready = false;
  const logs: string[] = [];
  h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 20,
    reconnectWaitTimeoutMs: 20,
    proxyFirstExchangeGraceMs: 0,
    log: (l) => logs.push(l),
    probeService: async () => (ready ? 'dsh' : 'down'),
  });
  const s0 = await h.manager.ensureRunning();
  assert.equal(s0.state, 'failed');
  assert.equal(s0.error, 'err.startTimeout');
  const oldChild = h.child!;
  const p = h.manager.reconnect();
  const spawnDeadline = Date.now() + 1000;
  while (h.spawnCount < 2 && Date.now() < spawnDeadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(h.spawnCount, 2, '应停止旧 child 并 spawn 新 child');
  const newChild = h.child!;
  assert.notEqual(newChild, oldChild);
  // 旧 child 先迟到输出旧 token，随后新 child 输出新 token
  oldChild.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-LATE-OLD\n');
  await new Promise((r) => setTimeout(r, 5));
  newChild.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-NEW\n');
  ready = true;
  const s = await p;
  assert.equal(s.state, 'ready');
  const lastProxy = h.proxyCreations[h.proxyCreations.length - 1];
  assert.equal(lastProxy?.token, 'TOK-NEW', '代理应使用当前 child 的新令牌');
  assert.equal(h.tokenJar.get('127.0.0.1:3080'), 'TOK-NEW', 'lastToken 应为新令牌');
  assert.ok(s.url?.includes('token=TOK-NEW'), '快照 URL 应携带新令牌');
  assert.ok(logs.some((l) => l.includes('忽略迟到')), '应记录忽略迟到 stdout 日志');
  h.manager.dispose();
});

test('reconnect()：spawn ENOENT failed 后不空等等待预算，快速重试并成功', async () => {
  let h = null as unknown as Harness;
  const logs: string[] = [];
  h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 2000,
    reconnectWaitTimeoutMs: 5000,
    log: (l) => logs.push(l),
    probeService: async () => (h.spawnCount >= 2 ? 'dsh' : 'down'),
  });
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 300;
  while (h.spawnCount < 1 && Date.now() < spawnDeadline) {
    await new Promise((r) => setTimeout(r, 1));
  }
  const firstChild = h.child!;
  const err = Object.assign(new Error('spawn dsh ENOENT'), { code: 'ENOENT' });
  for (const cb of firstChild.errorCbs) cb(err);
  const s0 = await p;
  assert.equal(s0.state, 'failed');
  assert.equal(s0.error, 'err.dshNotFound');
  const t0 = Date.now();
  const s = await h.manager.reconnect();
  const elapsed = Date.now() - t0;
  assert.equal(s.state, 'ready');
  assert.equal(h.spawnCount, 2, 'spawn 失败后重连应快速重新 spawn');
  assert.ok(elapsed < 1500, `spawn 类失败不得空等 5000ms 等待预算（实际 ${elapsed}ms）`);
  assert.ok(!logs.some((l) => l.includes('有界等待')), '不应进入有界等待');
  h.manager.dispose();
});

test('reconnect() 有界等待期间 stop：立即中止等待且不重新 spawn', async () => {
  const logs: string[] = [];
  const h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 20,
    reconnectWaitTimeoutMs: 5000,
    log: (l) => logs.push(l),
    probeService: async () => 'down',
  });
  const s0 = await h.manager.ensureRunning();
  assert.equal(s0.state, 'failed');
  const childBefore = h.child!;
  const spawnBefore = h.spawnCount;
  const p = h.manager.reconnect();
  const deadline = Date.now() + 300;
  while (h.manager.getSnapshot().state !== 'waiting' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(h.manager.getSnapshot().state, 'waiting');
  const t0 = Date.now();
  await h.manager.stop();
  const s = await p;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `stop 后应立即结束等待（实际 ${elapsed}ms）`);
  assert.equal(h.spawnCount, spawnBefore, 'stop 后不得重新 spawn');
  assert.notEqual(s.state, 'ready');
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.ok(childBefore.killed.length > 0);
  h.manager.dispose();
});

test('reconnect() 有界等待期间子进程退出：转入 doStart 重新 spawn 并恢复', async () => {
  let h = null as unknown as Harness;
  const logs: string[] = [];
  h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 20,
    reconnectWaitTimeoutMs: 5000,
    log: (l) => logs.push(l),
    probeService: async () => (h.spawnCount >= 2 ? 'dsh' : 'down'),
  });
  const s0 = await h.manager.ensureRunning();
  assert.equal(s0.state, 'failed');
  const oldChild = h.child!;
  const p = h.manager.reconnect();
  const deadline = Date.now() + 300;
  while (h.manager.getSnapshot().state !== 'waiting' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(h.manager.getSnapshot().state, 'waiting');
  oldChild.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(h.spawnCount, 2, '退出后应重新 spawn');
  assert.ok(logs.some((l) => l.includes('已退出，转入完整启动流程')));
  h.manager.dispose();
});

test('reconnect() 有界等待期间 dispose：立即结束等待且不再重启子进程', async () => {
  const logs: string[] = [];
  const h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 20,
    reconnectWaitTimeoutMs: 5000,
    log: (l) => logs.push(l),
    probeService: async () => 'down',
  });
  const s0 = await h.manager.ensureRunning();
  assert.equal(s0.state, 'failed');
  const spawnBefore = h.spawnCount;
  const p = h.manager.reconnect();
  const deadline = Date.now() + 300;
  while (h.manager.getSnapshot().state !== 'waiting' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(h.manager.getSnapshot().state, 'waiting');
  const t0 = Date.now();
  h.manager.dispose();
  const s = await p;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `dispose 后应立即结束等待（实际 ${elapsed}ms）`);
  assert.equal(h.spawnCount, spawnBefore, 'dispose 后不得再 spawn 新子进程');
  assert.equal(s.state, 'waiting', '保留 dispose 时的快照状态');
});

test('启动超时续期：累计总上限封顶，失败秒数反映实际等待', async () => {
  const logs: string[] = [];
  const h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 400,
    log: (l) => logs.push(l),
    probeService: async () => 'down',
  });
  const t0 = Date.now();
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 300;
  while (h.spawnCount === 0 && Date.now() < spawnDeadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-CAP\n');
  const s = await p;
  const elapsed = Date.now() - t0;
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.startTimeout');
  assert.equal(s.errorVars?.seconds, 1, '错误秒数应为实际等待秒数（约 0.8s→1），而非原始 startTimeoutMs（0.4s→0）');
  assert.ok(elapsed >= 700 && elapsed < 1500, `续期一次后累计封顶约 800ms（实际 ${elapsed}ms）`);
  assert.ok(logs.some((l) => l.includes('续期')), '应记录续期日志');
  assert.ok(logs.some((l) => l.includes('累计上限')), '续期日志应体现累计总上限');
  h.manager.dispose();
});

test('op 未 settle 时 restart/reconnect 被合并并记录日志，settle 后可恢复成功', async () => {
  const logs: string[] = [];
  const h = makeHarness({ pollMs: 5 }, {
    startTimeoutMs: 80,
    log: (l) => logs.push(l),
  });
  h.probeQueue = ['down'];
  const p1 = h.manager.ensureRunning();
  const p2 = h.manager.restart();
  const p3 = h.manager.reconnect();
  assert.equal(p2, p1, 'restart 应合并到进行中的 op');
  assert.equal(p3, p1, 'reconnect 应合并到进行中的 op');
  assert.ok(logs.some((l) => l.includes('restart 与进行中的操作合并')), '应记录 restart 被合并日志');
  assert.ok(logs.some((l) => l.includes('reconnect 与进行中的操作合并')), '应记录 reconnect 被合并日志');
  const s1 = await p2;
  assert.equal(s1.state, 'failed');
  assert.equal(s1.error, 'err.startTimeout');
  h.probeQueue = ['down', 'dsh'];
  const s2 = await h.manager.restart();
  assert.equal(s2.state, 'ready', 'op settle 后再次 restart 应能恢复成功');
  assert.equal(h.spawnCount, 2);
  await h.manager.stop();
  h.manager.dispose();
});

// —— 共享文件租约（99.0.10）：不依赖 globalState 跨窗口共享、也不依赖 process.pid 作窗口身份 ——
// 每个窗口一个 <selfId>.json，心跳续期；计数按 selfId 排除自己、按心跳 TTL 清理崩溃残留。

import { mkdtemp, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileUsersLeaseStore } from '../src/service/users-leases';

async function makeLeaseDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'dsh-users-'));
}

test('租约：同一 process.pid 的两个窗口（不同 selfId）→ 计数 2，owner 停止走 askStopOwned 弹窗', async () => {
  const dir = await makeLeaseDir();
  const askCalls: OwnedStopAskInfo[] = [];
  const leases = new FileUsersLeaseStore({ dir });
  const shared = { usersLeases: leases, selfPid: 7777, leaseHeartbeatMs: 0 };
  const a = makeHarness(undefined, {
    ...shared,
    selfId: 'win-a',
    askStopOwned: async (info) => { askCalls.push(info); return 'cancel'; },
  });
  const b = makeHarness(undefined, { ...shared, selfId: 'win-b' });
  await bootOwned(a);
  await bootReuse(b);
  const others = await a.manager.countOtherLiveUsers();
  assert.equal(others?.length, 1, '同一 pid 的另一窗口必须被计为 1 个其他使用者');
  assert.deepEqual(others, [7777]);
  const outcome = await a.manager.stopOwnedService();
  assert.equal(outcome, 'cancel');
  assert.equal(askCalls.length, 1, '有其他窗口在用时 owner 停止必须弹窗');
  assert.equal(askCalls[0].othersCount, 1);
  assert.deepEqual(askCalls[0].pids, [7777]);
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
  assert.deepEqual(await leases.list(), [], 'dispose 应清理各自租约');
  await rm(dir, { recursive: true, force: true });
});

test('租约：心跳续期保留存活窗口，超过 TTL 的崩溃残留被 prune', async () => {
  const dir = await makeLeaseDir();
  let now = 1_000;
  const leases = new FileUsersLeaseStore({ dir, ttlMs: 1_000, now: () => now });
  await leases.write({ id: 'alive', pid: 1, startedAt: now, heartbeatAt: now });
  await leases.write({ id: 'crash', pid: 2, startedAt: now, heartbeatAt: now });
  now = 1_500;
  // alive 心跳续期；crash 心跳停滞
  await leases.write({ id: 'alive', pid: 1, startedAt: 1_000, heartbeatAt: now });
  now = 2_200; // 距 crash 心跳 1.2s > TTL；距 alive 0.7s
  const live = await leases.list();
  assert.deepEqual(live?.map((l) => l.id), ['alive']);
  await rm(dir, { recursive: true, force: true });
});

test('租约：manager 心跳定时器续期，窗口不会被自己/他人误 prune', async () => {
  const dir = await makeLeaseDir();
  let now = 10_000;
  const leases = new FileUsersLeaseStore({ dir, ttlMs: 1_000, now: () => now });
  const h = makeHarness(undefined, {
    usersLeases: leases,
    selfId: 'win-hb',
    leaseHeartbeatMs: 10,
    clock: () => now,
  });
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  for (let i = 0; i < 3; i += 1) {
    now += 1_500; // 超过 TTL
    await new Promise((r) => setTimeout(r, 30)); // 等真实心跳定时器触发
  }
  const live = await leases.list();
  assert.deepEqual(live?.map((l) => l.id), ['win-hb'], '心跳续期后租约仍有效');
  await h.manager.stop();
  h.manager.dispose();
  await rm(dir, { recursive: true, force: true });
});

test('租约：目录不可读 → countOtherLiveUsers 返回 null、owner 停止保守移交不杀', async () => {
  const base = await makeLeaseDir();
  const blocker = join(base, 'not-a-dir');
  await writeFile(blocker, 'x', 'utf8'); // 让 <blocker>/users 的 readdir 报 ENOTDIR
  const leases = new FileUsersLeaseStore({ dir: join(blocker, 'users') });
  const h = makeHarness(undefined, { usersLeases: leases, selfId: 'win-bad', leaseHeartbeatMs: 0 });
  await bootOwned(h);
  assert.equal(await h.manager.countOtherLiveUsers(), null, '读取失败必须返回 null（不确定）');
  const outcome = await h.manager.stopOwnedService();
  assert.equal(outcome, 'unknown', '不确定时保守移交（不直接杀）');
  assert.equal(h.child?.killed.length ?? 0, 0, '不得 kill 自启子进程');
  await h.manager.stop();
  h.manager.dispose();
  await rm(base, { recursive: true, force: true });
});

test('租约：unregister 后自身文件不残留、他人计数下降；损坏文件被剔除', async () => {
  const dir = await makeLeaseDir();
  const leases = new FileUsersLeaseStore({ dir });
  const shared = { usersLeases: leases, leaseHeartbeatMs: 0 };
  const a = makeHarness(undefined, { ...shared, selfId: 'win-a' });
  const b = makeHarness(undefined, { ...shared, selfId: 'win-b' });
  await bootReuse(a);
  await bootReuse(b);
  assert.equal((await a.manager.countOtherLiveUsers())?.length, 1);
  await b.manager.stop(); // unregisterSelf
  assert.deepEqual((await leases.list())?.map((l) => l.id), ['win-a']);
  assert.equal((await a.manager.countOtherLiveUsers())?.length, 0);
  // 损坏文件：不能解析的记录按损坏项剔除，不影响有效租约
  await writeFile(join(dir, 'broken.json'), '{not-json', 'utf8');
  assert.deepEqual((await leases.list())?.map((l) => l.id), ['win-a']);
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
  assert.deepEqual(await leases.list(), []);
  assert.deepEqual(await readdir(dir), [], '租约目录不应残留自身/损坏文件');
  await rm(dir, { recursive: true, force: true });
});

test('租约：releaseOnExit 走多窗口协议（仅注入租赁、不注入 usersStore）——owner 先退出移交，最后使用者清理', async () => {
  const dir = await makeLeaseDir();
  const leases = new FileUsersLeaseStore({ dir });
  const extKills: number[] = [];
  const ownerJar = new Map<string, number>();
  const shared = {
    usersLeases: leases,
    leaseHeartbeatMs: 0,
    ownerStore: {
      load: (host: string, port: number) => ownerJar.get(`${host}:${port}`) ?? null,
      save: (host: string, port: number, pid: number) => { ownerJar.set(`${host}:${port}`, pid); },
      clear: (host: string, port: number) => { ownerJar.delete(`${host}:${port}`); },
    },
    externalProcess: {
      isAlive: () => true,
      stop: async (pid: number) => { extKills.push(pid); },
    },
    usersStore: undefined,
  };
  const a = makeHarness(undefined, { ...shared, selfId: 'win-a' });
  const b = makeHarness(undefined, { ...shared, selfId: 'win-b' });
  await bootOwned(a);
  await bootReuse(b);
  await a.manager.releaseOnExit(true);
  assert.deepEqual(extKills, [], 'owner 先退出不得 kill 共享服务');
  assert.equal(a.manager.isExitKillSkipped(), true, '应置移交标志');
  assert.equal(ownerJar.get('127.0.0.1:3080'), 1234, 'owner 记录保留');
  await b.manager.releaseOnExit(true);
  assert.deepEqual(extKills, [1234], '最后使用者退出按 owner 记录清理');
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
  await rm(dir, { recursive: true, force: true });
});

test('租约：不同 authority（3080 vs 3081）互不计入，owner 停止不弹窗直接停、各自 releaseOnExit 正确', async () => {
  const dir = await makeLeaseDir();
  const askCalls: OwnedStopAskInfo[] = [];
  const leases = new FileUsersLeaseStore({ dir });
  const shared = { usersLeases: leases, leaseHeartbeatMs: 0 };
  const a = makeHarness(undefined, {
    ...shared,
    selfId: 'win-a',
    selfPid: 8101,
    askStopOwned: async (info) => { askCalls.push(info); return 'cancel'; },
  });
  const b = makeHarness({ port: 3081 }, { ...shared, selfId: 'win-b', selfPid: 8102 });
  await bootOwned(a);   // a 在 127.0.0.1:3080
  await bootReuse(b);   // b 在 127.0.0.1:3081（同一 DSH_HOME 目录）
  assert.equal((await a.manager.countOtherLiveUsers())?.length, 0, '不同端口不得被计为其他使用者');
  assert.equal((await b.manager.countOtherLiveUsers())?.length, 0, '不同端口不得被计为其他使用者');
  const outcome = await a.manager.stopOwnedService();
  assert.equal(outcome, 'no-others', '无同 authority 其他窗口：直接停止、不弹窗');
  assert.equal(askCalls.length, 0, '不得弹出跨端口误判的决策窗');
  assert.ok((a.child?.killed.length ?? 0) > 0, 'a 应清理自己的自启子进程');
  // b 仍在 3081 复用：退出清理不应触碰 3080 的服务
  await b.manager.releaseOnExit(true);
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
  assert.deepEqual(await leases.list(), [], 'dispose 应清理各自租约');
  await rm(dir, { recursive: true, force: true });
});

test('租约：同 authority 多窗口仍共享计数，releaseOnExit 移交与最后清理符合协议', async () => {
  const dir = await makeLeaseDir();
  const leases = new FileUsersLeaseStore({ dir });
  const extKills: number[] = [];
  const ownerJar = new Map<string, number>();
  const shared = {
    usersLeases: leases,
    leaseHeartbeatMs: 0,
    ownerStore: {
      load: (host: string, port: number) => ownerJar.get(`${host}:${port}`) ?? null,
      save: (host: string, port: number, pid: number) => { ownerJar.set(`${host}:${port}`, pid); },
      clear: (host: string, port: number) => { ownerJar.delete(`${host}:${port}`); },
    },
    externalProcess: {
      isAlive: () => true,
      stop: async (pid: number) => { extKills.push(pid); },
    },
  };
  const a = makeHarness(undefined, { ...shared, selfId: 'win-a', selfPid: 8201 });
  const b = makeHarness(undefined, { ...shared, selfId: 'win-b', selfPid: 8202 });
  await bootOwned(a);
  await bootReuse(b);
  assert.equal((await a.manager.countOtherLiveUsers())?.length, 1, '同 authority 两窗口必须计数');
  await a.manager.releaseOnExit(true);
  assert.deepEqual(extKills, [], 'owner 先退出不得 kill 共享服务');
  await b.manager.releaseOnExit(true);
  assert.deepEqual(extKills, [1234], '最后使用者退出按 owner 记录清理');
  await a.manager.stop();
  a.manager.dispose();
  b.manager.dispose();
  await rm(dir, { recursive: true, force: true });
});

test('租约：旧版无 authority 的租约不参与当前 authority 计数（按 TTL 淘汰）', async () => {
  const dir = await makeLeaseDir();
  const leases = new FileUsersLeaseStore({ dir });
  const h = makeHarness(undefined, { usersLeases: leases, selfId: 'win-a', leaseHeartbeatMs: 0 });
  const now = Date.now();
  await leases.write({ id: 'legacy', pid: 1, startedAt: now, heartbeatAt: now }); // 无 authority（99.0.11 旧格式）
  await bootOwned(h);
  assert.equal((await h.manager.countOtherLiveUsers())?.length, 0, '旧租约无法判定 authority：不得计为其他使用者');
  assert.equal((await leases.list())?.length, 2, 'list() 仍原样返回有效租约（含旧格式）');
  assert.equal((await h.manager.stopOwnedService()), 'no-others', '旧租约不得触发误判弹窗');
  await h.manager.stop();
  h.manager.dispose();
  await rm(dir, { recursive: true, force: true });
});

// —— T-C：代理持续指数退避重试/窗口 deadline/事件唤醒/探针退避/stop 取消/Cookie 回落/超时透传 ——

function fakeProxyResult(h: Harness, opts: { initialCookie?: string; token: string }) {
  return {
    url: `http://127.0.0.1:${59100 + h.proxyCreations.length}/`,
    sessionCookie: opts.initialCookie ?? (opts.token ? `session-${opts.token}` : null),
    start: async () => { h.proxyStarts += 1; },
    stop: async () => { h.proxyStops += 1; },
    setToken: async () => {},
  };
}

test('T-C ensureProxy：超过 3 次失败仍持续指数退避重试，窗口内就绪并透传 exchangeTimeoutMs', async () => {
  const logs: string[] = [];
  const exchangeTimeouts: (number | undefined)[] = [];
  let attempts = 0;
  const h = makeHarness(
    {
      externalToken: 'TOK', timeoutMs: 100, pollMs: 5,
      proxyReadyTimeoutMs: 2000,
      proxyRetryBaseDelayMs: 10,
      proxyRetryMaxDelayMs: 40,
      proxyRetryJitterRatio: 0,
      proxyExchangeTimeoutMs: 1234,
    },
    {
      log: (l) => logs.push(l),
      proxyFactory: (opts) => {
        attempts += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        exchangeTimeouts.push(opts.exchangeTimeoutMs);
        if (attempts <= 5) throw new Error('token exchange failed (status 401)');
        return fakeProxyResult(h, opts);
      },
    },
  );
  h.probeQueue = ['dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(attempts, 6, '应持续重试直到第 6 次成功（突破旧 3 次上限）');
  assert.ok(s.embedUrl !== null, '成功后应挂上代理 embedUrl');
  assert.ok(exchangeTimeouts.every((v) => v === 1234), '每次创建都应透传配置的 exchangeTimeoutMs');
  assert.ok(logs.some((l) => l.includes('第 5 次')) && logs.some((l) => l.includes('第 6 次')));
  assert.deepEqual(h.manager.getProxyRetryDiagnostics(), { attempts: 0, lastError: null }, '成功后重置退避与最近错误');
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C ensureProxy：退避时序指数增长且抖动可配置为 0（确定性）', async () => {
  const times: number[] = [];
  let attempts = 0;
  const h = makeHarness(
    {
      externalToken: 'TOK', timeoutMs: 100, pollMs: 5,
      proxyReadyTimeoutMs: 1500,
      proxyRetryBaseDelayMs: 40,
      proxyRetryMaxDelayMs: 200,
      proxyRetryJitterRatio: 0,
    },
    {
      proxyFactory: (opts) => {
        times.push(Date.now());
        attempts += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        if (attempts <= 4) throw new Error('token exchange failed (timeout)');
        return fakeProxyResult(h, opts);
      },
    },
  );
  h.probeQueue = ['dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(attempts, 5);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  assert.ok(gaps[0] >= 30 && gaps[0] < 120, `第 1 次间隔应约 40ms，实际 ${gaps[0]}`);
  assert.ok(gaps[1] >= 65, `第 2 次间隔应约 80ms，实际 ${gaps[1]}`);
  assert.ok(gaps[2] >= 125, `第 3 次间隔应约 160ms，实际 ${gaps[2]}`);
  assert.ok(gaps[2] > gaps[0], '退避间隔应随尝试次数增长');
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C ensureProxy：deadline 到期后停止重试，置可重试失败且不登记，只记录一次截止日志', async () => {
  const logs: string[] = [];
  let attempts = 0;
  const h = makeHarness(
    {
      externalToken: 'TOK', timeoutMs: 100, pollMs: 5,
      proxyReadyTimeoutMs: 120,
      proxyRetryBaseDelayMs: 15,
      proxyRetryMaxDelayMs: 30,
      proxyRetryJitterRatio: 0,
    },
    {
      log: (l) => logs.push(l),
      startTimeoutMs: 5000,
      proxyFactory: (opts) => {
        attempts += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        throw new Error('token exchange failed (status 401): unauthorized');
      },
    },
  );
  h.probeQueue = ['dsh'];
  const startedAt = Date.now();
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed', '代理连接窗口截止属于失败路径，不得继续 ready');
  assert.equal(s.error, 'err.proxyFailed');
  assert.equal(s.embedUrl, null);
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '失败路径不得登记使用者');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '失败路径不得发布 owner pid');
  assert.ok(Date.now() - startedAt < 1200, '应在窗口截止后及时停止而非长时间空等');
  assert.ok(attempts >= 2, '窗口内应有多次重试');
  assert.equal(logs.filter((l) => l.includes('重试截止') && l.includes('可重试')).length, 1, '截止与可重试日志只记录一次');
  const diagAfterDeadline = h.manager.getProxyRetryDiagnostics();
  assert.equal(diagAfterDeadline.attempts, attempts);
  assert.match(diagAfterDeadline.lastError ?? '', /unauthorized/);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(attempts, diagAfterDeadline.attempts, 'deadline 后不得继续重试');
  h.manager.dispose();
});

test('T-C 探针启动期退避：启动期探测间隔指数增长而非固定 pollMs 高频', async () => {
  const times: number[] = [];
  const h = makeHarness(
    { pollMs: 200, probeBackoffMaxMs: 800 },
    {
      startTimeoutMs: 4000,
      probeService: async () => {
        times.push(Date.now());
        return times.length <= 4 ? 'down' : 'dsh';
      },
    },
  );
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.ok(times.length >= 5);
  const gaps = times.slice(2).map((t, i) => t - times[i + 1]);
  assert.ok(gaps[0] >= 150 && gaps[0] < 400, `首轮等待应约 200ms，实际 ${gaps[0]}`);
  assert.ok(gaps[1] >= 300, `第二轮等待应退避到约 400ms，实际 ${gaps[1]}`);
  assert.ok(gaps[2] >= 600, `第三轮等待应退避到约 800ms，实际 ${gaps[2]}`);
  assert.ok(gaps[2] > gaps[0] * 2, '启动期探测间隔应指数增长而非固定高频');
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C 探针 dsh-unauthenticated/dsh 事件唤醒 ensureProxy 接管退避重试', async () => {
  const logs: string[] = [];
  let attempts = 0;
  const h = makeHarness(
    {
      timeoutMs: 100, pollMs: 30,
      proxyReadyTimeoutMs: 1000,
      proxyRetryBaseDelayMs: 10,
      proxyRetryMaxDelayMs: 20,
      proxyRetryJitterRatio: 0,
    },
    {
      log: (l) => logs.push(l),
      startTimeoutMs: 3000,
      proxyFirstExchangeGraceMs: 5,
      proxyFactory: (opts) => {
        attempts += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        if (attempts === 1) throw new Error('token exchange failed (timeout)');
        return fakeProxyResult(h, opts);
      },
    },
  );
  h.probeQueue = ['down'];
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 500;
  while (h.spawnCount === 0 && Date.now() < spawnDeadline) await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-WAKE\n');
  const firstFailDeadline = Date.now() + 500;
  while (attempts < 1 && Date.now() < firstFailDeadline) await new Promise((r) => setTimeout(r, 10));
  assert.equal(attempts, 1, '宽限后应先做一次有界首试');
  h.probeQueue = ['dsh']; // 探针就绪事件唤醒 ensureProxy
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.ok(attempts >= 2, '探针就绪应触发代理重试');
  assert.ok(s.embedUrl !== null, '探针就绪后代理应成功挂起');
  assert.ok(logs.some((l) => l.includes('探针尚未显示 DSH 就绪')), '首试失败应记录等待探针就绪');
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C stop() 取消 pending 退避 timer：停止后代理不再复活', async () => {
  let attempts = 0;
  const h = makeHarness(
    {
      externalToken: 'TOK', timeoutMs: 100, pollMs: 5,
      proxyReadyTimeoutMs: 1000,
      proxyRetryBaseDelayMs: 30,
      proxyRetryMaxDelayMs: 60,
      proxyRetryJitterRatio: 0,
    },
    {
      startTimeoutMs: 5000,
      proxyFactory: (opts) => {
        attempts += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        throw new Error('token exchange failed (network)');
      },
    },
  );
  h.probeQueue = ['dsh'];
  const p = h.manager.ensureRunning();
  const deadline = Date.now() + 1000;
  while (attempts < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(attempts >= 1);
  await h.manager.stop();
  const countAtStop = attempts;
  const s = await p;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(attempts, countAtStop, 'stop 后 pending timer 必须取消，不得复活代理');
  assert.equal(h.manager.getSnapshot().state, 'idle', 'stop 取消重试后最终必须为 idle');
  assert.equal(s.state, 'idle');
  assert.equal(h.manager.getSnapshot().embedUrl, null);
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '取消路径不得重新登记使用者');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '取消路径不得发布 owner pid');
  assert.equal(h.tokenJar.has('127.0.0.1:3080'), false, '取消路径不得 rememberLastToken');
  h.manager.dispose();
});

test('T-C ensureProxy single-flight：探针事件与等待循环并发触发只创建并启动一个代理', async () => {
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((r) => { releaseGate = r; });
  let creations = 0;
  const h = makeHarness(
    { timeoutMs: 100, pollMs: 5 },
    {
      startTimeoutMs: 2000,
      proxyFirstExchangeGraceMs: 60,
      proxyFactory: (opts) => {
        creations += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        return {
          url: 'http://127.0.0.1:59999/',
          sessionCookie: 'session-TOK',
          start: async () => {
            h.proxyStarts += 1;
            await gate;
          },
          stop: async () => { h.proxyStops += 1; },
          setToken: async () => {},
        };
      },
    },
  );
  h.probeQueue = ['down', 'dsh'];
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 500;
  while (h.spawnCount === 0 && Date.now() < spawnDeadline) await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-SF\n');
  const deadline = Date.now() + 1000;
  while (creations < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(creations, 1);
  // 等待片刻让等待循环/事件通知多次触发 ensureProxy 后仍复用同一 in-flight
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(creations, 1, 'single-flight 下并发调用不得重复创建代理');
  releaseGate();
  const s = await p;
  assert.equal(s.state, 'ready');
  const embedDeadline = Date.now() + 1000;
  while (h.manager.getSnapshot().embedUrl === null && Date.now() < embedDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(creations, 1, '并发触发后仍只创建一次代理');
  assert.equal(h.proxyStarts, 1, '代理 start() 只应执行一次');
  assert.ok(h.manager.getSnapshot().embedUrl !== null, '代理完成后应刷新 embedUrl');
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C 持久化 Cookie 复用快路径：真实 start 语义（轻量校验后预置 Cookie 启动成功）', async () => {
  const logs: string[] = [];
  const cookie = 'dsh-auth-test=PERSISTED-SESSION';
  let cookieProbes = 0;
  const h = makeHarness(
    {
      externalToken: 'TOK', timeoutMs: 100, pollMs: 5,
      proxyReadyTimeoutMs: 1000,
      proxyRetryBaseDelayMs: 5,
      proxyRetryMaxDelayMs: 10,
      proxyRetryJitterRatio: 0,
    },
    {
      log: (l) => logs.push(l),
      startTimeoutMs: 5000,
      probeService: async (_host, _port, _timeout, token, probeCookie) => {
        if (token === 'TOK') return 'dsh';
        if (probeCookie === cookie) { cookieProbes += 1; return 'dsh'; }
        return 'down';
      },
      proxyFactory: (opts) => {
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        // 真实 DshProxy.start(initialCookie) 只跳过 exchange 直接成功，不会抛 401
        if (h.proxyCreations.length <= 2) throw new Error('token exchange failed (status 401)');
        return fakeProxyResult(h, opts);
      },
    },
  );
  h.cookieJar.set('127.0.0.1:3080', cookie);
  h.probeQueue = ['dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  const creations = h.proxyCreations;
  assert.equal(creations.length, 3, '前 2 次 exchange 失败 → 校验持久化 Cookie 后第 3 次以 initialCookie 启动成功');
  assert.equal(creations[0].initialCookie, undefined);
  assert.equal(creations[1].initialCookie, undefined);
  assert.equal(creations[2].initialCookie, cookie, '校验通过后应带持久化 Cookie 快路径启动');
  assert.equal(creations[2].token, 'TOK', '保留新令牌身份语义，不改回无令牌复用');
  assert.equal(cookieProbes, 1, '使用前应对持久化 Cookie 做一次轻量探测校验');
  assert.ok(logs.some((l) => l.includes('校验有效')));
  assert.ok(s.embedUrl !== null);
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C 持久化 Cookie 失效：校验 dsh-unauthenticated → 清除存储并回落令牌 exchange', async () => {
  const logs: string[] = [];
  const cookie = 'dsh-auth-test=STALE-SESSION';
  const h = makeHarness(
    {
      externalToken: 'TOK', timeoutMs: 100, pollMs: 5,
      proxyReadyTimeoutMs: 1000,
      proxyRetryBaseDelayMs: 5,
      proxyRetryMaxDelayMs: 10,
      proxyRetryJitterRatio: 0,
    },
    {
      log: (l) => logs.push(l),
      startTimeoutMs: 5000,
      probeService: async (_host, _port, _timeout, token, probeCookie) => {
        if (token === 'TOK') return 'dsh';
        if (probeCookie === cookie) return 'dsh-unauthenticated';
        return 'down';
      },
      proxyFactory: (opts) => {
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        if (h.proxyCreations.length <= 2) throw new Error('token exchange failed (status 401)');
        return fakeProxyResult(h, opts);
      },
    },
  );
  h.cookieJar.set('127.0.0.1:3080', cookie);
  h.probeQueue = ['dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  const creations = h.proxyCreations;
  assert.equal(creations.length, 3);
  assert.equal(creations[2].initialCookie, undefined, '失效 Cookie 不得用于快路径启动，应回落令牌 exchange');
  assert.notEqual(h.cookieJar.get('127.0.0.1:3080'), cookie, '失效的持久化 Cookie 应清除/不再保留');
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'session-TOK', '新 exchange 成功的会话应重新持久化');
  assert.ok(logs.some((l) => l.includes('校验失效')));
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C retry 等待中子进程退出：最终 failed、不重新登记/发布 pid 且不复活代理', async () => {
  let attempts = 0;
  const h = makeHarness(
    {
      pollMs: 5,
      proxyReadyTimeoutMs: 1000,
      proxyRetryBaseDelayMs: 30,
      proxyRetryMaxDelayMs: 60,
      proxyRetryJitterRatio: 0,
    },
    {
      startTimeoutMs: 5000,
      proxyFirstExchangeGraceMs: 0,
      probeService: async (_host, _port, _timeout, token) => (
        h.spawnCount > 0 && token === 'TOK-EXIT' ? 'dsh' : 'down'
      ),
      proxyFactory: (opts) => {
        attempts += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        throw new Error('token exchange failed (network)');
      },
    },
  );
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 500;
  while (h.spawnCount === 0 && Date.now() < spawnDeadline) await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-EXIT\n');
  const retryDeadline = Date.now() + 1000;
  while (attempts < 2 && Date.now() < retryDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(attempts >= 2, '应已进入重试等待');
  await new Promise((r) => setTimeout(r, 10));
  h.child?.emitExit(1);
  const s = await p;
  const countAfterExit = attempts;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(attempts, countAfterExit, '子进程退出后不得继续重试复活代理');
  assert.equal(s.state, 'failed', '子进程在代理重试等待中退出最终必须 failed，不得 ready');
  assert.notEqual(s.state, 'ready');
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '退出取消路径不得登记使用者');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '退出取消路径不得发布 owner pid');
  assert.equal(h.manager.getSnapshot().embedUrl, null);
  h.manager.dispose();
});

test('T-C retry 等待中 dispose()：最终 failed/idle、不重新登记且停止重试', async () => {
  let attempts = 0;
  const h = makeHarness(
    {
      externalToken: 'TOK', timeoutMs: 100, pollMs: 5,
      proxyReadyTimeoutMs: 1000,
      proxyRetryBaseDelayMs: 30,
      proxyRetryMaxDelayMs: 60,
      proxyRetryJitterRatio: 0,
    },
    {
      startTimeoutMs: 5000,
      proxyFactory: (opts) => {
        attempts += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        throw new Error('token exchange failed (network)');
      },
    },
  );
  h.probeQueue = ['dsh'];
  const p = h.manager.ensureRunning();
  const deadline = Date.now() + 1000;
  while (attempts < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(attempts >= 1);
  await new Promise((r) => setTimeout(r, 10));
  h.manager.dispose();
  const s = await p;
  const countAtDispose = attempts;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(attempts, countAtDispose, 'dispose 后不得继续重试');
  assert.ok(s.state === 'failed' || s.state === 'idle', `dispose 后应结束等待为 failed/idle，实际 ${s.state}`);
  assert.equal(s.state, 'failed');
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, 'dispose 路径不得登记使用者');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, 'dispose 路径不得发布 owner pid');
});

test('T-C 代理 Cookie 刷新回调：转发 401 刷新后管理器重新持久化、去重且 stop 后过期回调忽略', async () => {
  let onRefreshed: ((cookie: string) => void | Promise<void>) | undefined;
  let saves = 0;
  const savesList: string[] = [];
  const h = makeHarness(
    { externalToken: 'TOK', timeoutMs: 100, pollMs: 5 },
    {
      startTimeoutMs: 5000,
      cookieStore: {
        load: () => h.cookieJar.get('127.0.0.1:3080') ?? null,
        save: async (_host, _port, cookie) => { saves += 1; savesList.push(cookie); h.cookieJar.set('127.0.0.1:3080', cookie); },
        clear: () => { h.cookieJar.delete('127.0.0.1:3080'); },
      },
      proxyFactory: (opts) => {
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        onRefreshed = opts.onCookieRefreshed;
        return fakeProxyResult(h, opts);
      },
    },
  );
  h.probeQueue = ['dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.ok(onRefreshed, '管理器必须向代理传入 Cookie 刷新回调');
  const creationsBefore = h.proxyCreations.length;
  onRefreshed!('dsh-auth-test=REFRESHED-1');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'dsh-auth-test=REFRESHED-1', '刷新后的 Cookie 应重新持久化');
  assert.equal(savesList.filter((c) => c === 'dsh-auth-test=REFRESHED-1').length, 1);
  onRefreshed!('dsh-auth-test=REFRESHED-1');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(savesList.filter((c) => c === 'dsh-auth-test=REFRESHED-1').length, 1, '同值重复回调应去重防循环写盘');
  assert.equal(h.proxyCreations.length, creationsBefore, '刷新回调不得反向触发代理重建循环');
  await h.manager.stop();
  onRefreshed!('dsh-auth-test=STALE-AFTER-STOP');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'dsh-auth-test=REFRESHED-1', 'stop 后旧代理的迟到刷新回调必须忽略');
  assert.ok(saves >= 2);
  h.manager.dispose();
});

test('T-C 令牌热更新：已有代理同一目标/传输方式时调用 setToken 覆盖并更新 proxyKey，不重建代理', async () => {
  const logs: string[] = [];
  const setTokenCalls: string[] = [];
  let creations = 0;
  const h = makeHarness(
    { pollMs: 5, wsTransport: 'tunnel' },
    {
      log: (l) => logs.push(l),
      startTimeoutMs: 5000,
      proxyFirstExchangeGraceMs: 0,
      probeService: async (_host, _port, _timeout, token) => (token ? 'dsh' : 'down'),
      proxyFactory: (opts) => {
        creations += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        const rec = {
          url: `http://127.0.0.1:${59500 + creations}/`,
          sessionCookie: `session-${opts.token}`,
          start: async () => { h.proxyStarts += 1; },
          stop: async () => { h.proxyStops += 1; },
          setToken: async (t: string) => {
            setTokenCalls.push(t);
            rec.sessionCookie = `session-${t}`;
          },
        };
        return rec;
      },
    },
  );
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 500;
  while (h.spawnCount === 0 && Date.now() < spawnDeadline) await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-A\n');
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(creations, 1);
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-B\n');
  const refreshDeadline = Date.now() + 500;
  while (setTokenCalls.length < 1 && Date.now() < refreshDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(setTokenCalls, ['TOK-B'], '令牌变化应走 setToken 热更新');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(creations, 1, '热更新不应重建代理');
  assert.equal(h.proxyStarts, 1);
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'session-TOK-B', '热更新后的会话 Cookie 应持久化');
  assert.equal(h.manager.getSnapshot().state, 'ready');
  assert.ok(h.manager.getSnapshot().url?.includes('token=TOK-B'), '快照 URL 应刷新为新令牌');
  await h.manager.stop();
  h.manager.dispose();
});

test('数值配置校验纯函数：0/负/NaN/Infinity 回退默认', () => {
  assert.equal(normalizePositiveMsOption(undefined, 60000), 60000);
  assert.equal(normalizePositiveMsOption(120, 60000), 120);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(normalizePositiveMsOption(bad, 60000), 60000, `positive ms bad=${String(bad)}`);
  }
  assert.equal(normalizeNonNegativeMsOption(0, 250), 0);
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(normalizeNonNegativeMsOption(bad, 250), 250, `non-negative ms bad=${String(bad)}`);
  }
  assert.equal(normalizeJitterRatioOption(0), 0);
  assert.equal(normalizeJitterRatioOption(1), 1);
  for (const bad of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(normalizeJitterRatioOption(bad), 0.2, `jitter bad=${String(bad)}`);
  }
  // base=0 必须回退默认 250ms，而不是生成 1ms 紧密重试
  assert.equal(computeProxyRetryDelayMs(1, 0, 4000, 0), 250);
  assert.equal(computeProxyRetryDelayMs(1, -5, 4000, 0), 250);
  assert.equal(computeProxyRetryDelayMs(1, Number.NaN, 4000, 0), 250);
  assert.equal(computeProxyRetryDelayMs(1, Number.POSITIVE_INFINITY, 4000, 0), 250);
  assert.equal(computeProxyRetryDelayMs(1, 100, 0, 0), 100);
  assert.equal(computeProxyRetryDelayMs(1, 100, Number.POSITIVE_INFINITY, 0), 100);
  assert.equal(computeProxyRetryDelayMs(1, 100, Number.NaN, 0), 100);
  assert.equal(computeProxyRetryDelayMs(1, 250, 4000, Number.NaN, () => 0.5), 250);
  assert.equal(computeProxyRetryMinWakeDelayMs(0, 0), 0);
  assert.equal(computeProxyRetryMinWakeDelayMs(0, -1), 250);
  assert.equal(computeProxyRetryMinWakeDelayMs(Number.NaN, Number.NaN), 250);
  assert.equal(computeProxyRetryMinWakeDelayMs(100, Number.POSITIVE_INFINITY), 250);
  // probeBackoffMaxMs=Infinity 必须拦截回退默认上限（不能无限放大等待）
  assert.equal(computeStartupProbePollDelay(3, 500, Number.POSITIVE_INFINITY), Math.min(2000, 500 * 8));
  assert.equal(computeStartupProbePollDelay(3, 500, 0), Math.min(2000, 500 * 8));
  assert.equal(computeStartupProbePollDelay(3, 500, -1), Math.min(2000, 500 * 8));
  assert.equal(computeStartupProbePollDelay(3, 500, Number.NaN), Math.min(2000, 500 * 8));
  assert.equal(computeStartupProbePollDelay(3, 500, 800), 800);
});

// —— 第二轮终审增量修复回归 ——

test('数值配置校验纯函数：毫秒项拒绝 0.5/0.9/小数/超上限（含 proxyReady 3600000 与其余 600000 上限）', () => {
  for (const bad of [0.5, 0.9, 1.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(normalizePositiveMsOption(bad, 60000), 60000, `positive ms bad=${String(bad)}`);
  }
  assert.equal(normalizePositiveMsOption(3600000, 60000, 3600000), 3600000);
  assert.equal(normalizePositiveMsOption(3600001, 60000, 3600000), 60000, '超过连接窗口上限必须回退默认');
  assert.equal(normalizePositiveMsOption(600001, 250), 250, '超过 600000 上限必须回退默认');
  for (const bad of [0.5, 0.9, 1.5, -0.5, 600001, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(normalizeNonNegativeMsOption(bad, 250), 250, `non-negative ms bad=${String(bad)}`);
  }
  assert.equal(normalizeNonNegativeMsOption(0, 250), 0);
  assert.equal(normalizeNonNegativeMsOption(600000, 250), 600000);
  // 退避计算函数同样不接受 0.5/0.9 与超上限
  assert.equal(computeProxyRetryDelayMs(1, 0.5, 4000, 0), 250);
  assert.equal(computeProxyRetryDelayMs(1, 0.9, 4000, 0), 250);
  assert.equal(computeProxyRetryDelayMs(1, 250, 600001, 0), 250);
  assert.equal(computeProxyRetryMinWakeDelayMs(0, 0.5), 250);
  assert.equal(computeProxyRetryMinWakeDelayMs(0, 0.9), 250);
  assert.equal(computeProxyRetryMinWakeDelayMs(0, 600001), 250);
  assert.equal(computeStartupProbePollDelay(3, 500, 1.5), Math.min(2000, 500 * 8));
  assert.equal(computeStartupProbePollDelay(3, 500, 0.9), Math.min(2000, 500 * 8));
  assert.equal(computeStartupProbePollDelay(3, 500, 600001), Math.min(2000, 500 * 8));
});

test('运行期数值配置兜底：proxyReadyTimeoutMs=0.5 不被接受为 1ms/0ms 紧密重试而回退默认 60s 窗口', async () => {
  let attempts = 0;
  const h = makeHarness(
    {
      externalToken: 'TOK', timeoutMs: 100, pollMs: 5,
      proxyReadyTimeoutMs: 0.5,
      proxyRetryBaseDelayMs: 0.9,
      proxyRetryMaxDelayMs: 4000,
      proxyRetryJitterRatio: 0,
      proxyRetryMinWakeDelayMs: 0.5,
      proxyExchangeTimeoutMs: 0.5,
      probeBackoffMaxMs: 0.5,
    },
    {
      startTimeoutMs: 5000,
      proxyFactory: () => {
        attempts += 1;
        throw new Error('token exchange failed (network)');
      },
    },
  );
  h.probeQueue = ['dsh'];
  const p = h.manager.ensureRunning();
  const firstDeadline = Date.now() + 500;
  while (attempts < 1 && Date.now() < firstDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(attempts >= 1);
  await new Promise((r) => setTimeout(r, 40));
  // 若误接受 0.5ms 窗口会瞬间 deadline 到期置 failed；正确回退 60s 窗口 + 250ms base 时仍在退避重试
  assert.notEqual(h.manager.getSnapshot().state, 'failed', '非法 0.5 不得导致 0ms/1ms 紧密重试并立刻失败');
  assert.ok(attempts <= 2, '回退默认 base=250ms，40ms 内不应高频重试');
  h.manager.dispose();
  const s = await p;
  assert.equal(s.state, 'failed');
  assert.equal(s.errorVars?.seconds, 60, '失败秒数按默认 60000ms 计算，证明 0.5 已被拒绝');
});

test('T-C 令牌热更新后 401 刷新仍持久化 Cookie：旧闭包按当前代理绑定校验生效', async () => {
  const setTokenCalls: string[] = [];
  let creations = 0;
  let latestRefresh: ((cookie: string) => void | Promise<void>) | undefined;
  const h = makeHarness(
    { pollMs: 5 },
    {
      startTimeoutMs: 5000,
      proxyFirstExchangeGraceMs: 0,
      probeService: async (_host, _port, _timeout, token) => (token ? 'dsh' : 'down'),
      proxyFactory: (opts) => {
        creations += 1;
        h.proxyCreations.push({ target: { ...opts.target }, token: opts.token, initialCookie: opts.initialCookie });
        latestRefresh = opts.onCookieRefreshed;
        const rec = {
          url: `http://127.0.0.1:${59600 + creations}/`,
          sessionCookie: opts.initialCookie ?? `session-${opts.token}`,
          start: async () => { h.proxyStarts += 1; },
          stop: async () => { h.proxyStops += 1; },
          setToken: async (t: string) => {
            setTokenCalls.push(t);
            rec.sessionCookie = `session-${t}`;
            await opts.onCookieRefreshed?.(`dsh-auth-test=SET-TOKEN-${t}`);
          },
        };
        return rec;
      },
    },
  );
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 500;
  while (h.spawnCount === 0 && Date.now() < spawnDeadline) await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-A\n');
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(creations, 1);
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-B\n');
  const refreshDeadline = Date.now() + 500;
  while (setTokenCalls.length < 1 && Date.now() < refreshDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(setTokenCalls, ['TOK-B'], '令牌变化应走 setToken 热更新');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(creations, 1, '热更新不应重建代理');
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'session-TOK-B', '热更新完成后持久化最新会话 Cookie');
  assert.ok(latestRefresh, '应捕获旧代理闭包中的 onCookieRefreshed 回调');
  // 模拟后续转发 401 自动重新交换成功：旧闭包捕获的是 TOK-A，但必须按当前代理绑定（TOK-B）校验并持久化
  latestRefresh!('dsh-auth-test=AFTER-401-B');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'dsh-auth-test=AFTER-401-B', '热更新后 401 刷新必须重新持久化新 Cookie');
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C ensureProxyForReady：非 disconnect 取消导致 superseded 且凭据非空无代理 → 置可重试失败快照而非 ready', async () => {
  let releaseStart: (() => void) | null = null;
  let created = 0;
  let stopped = 0;
  const h = makeHarness(
    { externalToken: 'TOK', timeoutMs: 100, pollMs: 5 },
    {
      startTimeoutMs: 5000,
      proxyFactory: () => {
        created += 1;
        return {
          url: 'http://127.0.0.1:59011/',
          sessionCookie: 'session-TOK',
          start: () => new Promise<void>((resolve) => { releaseStart = resolve; }),
          stop: async () => { stopped += 1; },
          setToken: async () => {},
        };
      },
    },
  );
  h.probeQueue = ['dsh'];
  const p = h.manager.ensureRunning();
  const deadline = Date.now() + 500;
  while (releaseStart === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(created, 1, '应已进入代理慢启动');
  const priv = h.manager as unknown as { stopProxy(kind?: 'disconnect' | 'other'): Promise<void> };
  await priv.stopProxy();
  releaseStart!();
  const s = await p;
  assert.equal(s.state, 'failed', '凭据非空但代理因非 disconnect 原因被清空：不得无代理 ready');
  assert.equal(s.error, 'err.proxyFailed');
  assert.equal(stopped, 1, '过时代理应被停止');
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '失败路径不得登记使用者');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '失败路径不得发布 owner pid');
  h.manager.dispose();
});

test('T-C ensureProxyForReady：令牌变化触发新一轮代理使旧轮 superseded → 跟随当前 in-flight 轮次并最终就绪', async () => {
  let releaseA: (() => void) | null = null;
  let releaseB: (() => void) | null = null;
  let creations = 0;
  const h = makeHarness(
    { pollMs: 5 },
    {
      startTimeoutMs: 5000,
      proxyFirstExchangeGraceMs: 0,
      probeService: async (_host, _port, _timeout, token) => (token ? 'dsh' : 'down'),
      proxyFactory: (opts) => {
        creations += 1;
        const token = opts.token;
        h.proxyCreations.push({ target: { ...opts.target }, token, initialCookie: opts.initialCookie });
        return {
          url: `http://127.0.0.1:${59700 + creations}/`,
          sessionCookie: `session-${token}`,
          start: () => new Promise<void>((resolve) => {
            if (token === 'TOK-A') releaseA = resolve;
            else releaseB = resolve;
          }),
          stop: async () => { h.proxyStops += 1; },
          setToken: async () => {},
        };
      },
    },
  );
  const p = h.manager.ensureRunning();
  const spawnDeadline = Date.now() + 500;
  while (h.spawnCount === 0 && Date.now() < spawnDeadline) await new Promise((r) => setTimeout(r, 5));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-A\n');
  const deadlineA = Date.now() + 500;
  while (releaseA === null && Date.now() < deadlineA) await new Promise((r) => setTimeout(r, 5));
  assert.equal(creations, 1, '应先创建 TOK-A 代理并进入慢启动');
  // 让等待循环进入 ensureProxyForReady（探测 dsh）后令牌热变化触发新一轮 TOK-B
  await new Promise((r) => setTimeout(r, 15));
  h.child?.emitStdout('dsh web: http://127.0.0.1:3080/?token=TOK-B\n');
  const deadlineB = Date.now() + 500;
  while (releaseB === null && Date.now() < deadlineB) await new Promise((r) => setTimeout(r, 5));
  assert.equal(creations, 2, '令牌变化应触发新一轮代理创建（旧代理尚未挂回）');
  releaseA!();
  await new Promise((r) => setTimeout(r, 20));
  releaseB!();
  const s = await p;
  assert.equal(s.state, 'ready', '旧轮 superseded 后应跟随新一轮 in-flight 并成功就绪');
  assert.equal(s.error, null);
  assert.equal(s.embedUrl, 'http://127.0.0.1:59702/', '最终挂上 TOK-B 的新代理');
  assert.ok(h.proxyStops >= 1, '旧 TOK-A 代理完成时应被停止');
  assert.equal(h.cookieJar.get('127.0.0.1:3080'), 'session-TOK-B', '持久化新令牌会话 Cookie');
  await h.manager.stop();
  h.manager.dispose();
});

test('T-C enterReady 并发 stop：owner pid 发布 await 期间停止 → 回收 owner 记录、不登记使用者', async () => {
  let releaseSave: (() => void) | null = null;
  let saveStarted = false;
  const ownerJar = new Map<string, number>();
  const h = makeHarness(
    { pollMs: 5, timeoutMs: 100 },
    {
      startTimeoutMs: 5000,
      ownerStore: {
        load: (_host, _port) => ownerJar.get('127.0.0.1:3080') ?? null,
        save: async (_host, _port, pid) => {
          saveStarted = true;
          await new Promise<void>((resolve) => { releaseSave = resolve; });
          ownerJar.set('127.0.0.1:3080', pid);
        },
        clear: (_host, _port) => { ownerJar.delete('127.0.0.1:3080'); },
      },
    },
  );
  h.probeQueue = ['down', 'dsh'];
  const p = h.manager.ensureRunning();
  const deadline = Date.now() + 500;
  while (!saveStarted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(saveStarted, '应进入 publishOwnerPid 的异步保存');
  const stopP = h.manager.stop();
  releaseSave!();
  await stopP;
  await p;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.manager.getSnapshot().state, 'idle', '并发 stop 后最终保持 idle');
  assert.equal(ownerJar.has('127.0.0.1:3080'), false, '发布 await 期间被 stop：owner 记录必须回收不得残留');
  assert.equal(h.usersJar.has('127.0.0.1:3080'), false, '取消路径不得登记使用者');
  assert.ok((h.child?.killed.length ?? 0) > 0, '自启子进程应被停止');
  h.manager.dispose();
});

test('T-C enterReady 并发 stop：registerSelf await 期间停止 → 撤销使用者登记且不残留 owner 记录', async () => {
  let releaseUsersSave: (() => void) | null = null;
  let usersSaveStarted = false;
  let saveCalls = 0;
  const usersJar = new Map<string, number[]>();
  const h = makeHarness(
    { pollMs: 5, timeoutMs: 100 },
    {
      startTimeoutMs: 5000,
      usersStore: {
        load: (_host, _port) => {
          const list = usersJar.get('127.0.0.1:3080');
          return list === undefined ? null : { extPids: [...list] };
        },
        save: async (_host, _port, record) => {
          saveCalls += 1;
          if (saveCalls === 1) {
            usersSaveStarted = true;
            await new Promise<void>((resolve) => { releaseUsersSave = resolve; });
          }
          const current = usersJar.get('127.0.0.1:3080') ?? [];
          usersJar.set('127.0.0.1:3080', [...current, ...record.extPids.filter((pid) => !current.includes(pid))]);
        },
        clear: (_host, _port) => { usersJar.delete('127.0.0.1:3080'); },
      },
    },
  );
  h.probeQueue = ['down', 'dsh'];
  const p = h.manager.ensureRunning();
  const deadline = Date.now() + 500;
  while (!usersSaveStarted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(usersSaveStarted, '应进入 registerSelf 的异步保存');
  const stopP = h.manager.stop();
  await new Promise((r) => setTimeout(r, 10)); // 让 stop 的注销先完成（此时保存尚未落盘）
  releaseUsersSave!();
  await stopP;
  await p;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.manager.getSnapshot().state, 'idle', '并发 stop 后最终保持 idle');
  assert.equal(usersJar.has('127.0.0.1:3080'), false, '登记 await 期间被 stop：必须撤销刚写入的使用者登记');
  assert.equal(h.ownerJar.has('127.0.0.1:3080'), false, '取消路径不得残留 owner 记录');
  assert.ok((h.child?.killed.length ?? 0) > 0, '自启子进程应被停止');
  h.manager.dispose();
});

// —— 99.0.19 会话 Cookie 异步保存乱序防护（按 authority 串行 + 代次；clear 也 fence 在飞 save）——
interface CookieInternals {
  persistSessionCookie(cookie: string): Promise<void>;
  forgetSessionCookie(): Promise<void>;
  lastPersistedCookie: { authority: string; cookie: string } | null;
}

function cookieInternals(manager: ServiceManager): CookieInternals {
  return manager as unknown as CookieInternals;
}

test('cookie 乱序防护：旧 save 慢返回不覆盖新 cookie，最终存储为新值', async () => {
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((r) => { releaseOld = r; });
  let oldStarted = false;
  const saved: string[] = [];
  const jar = new Map<string, string>();
  const h = makeHarness(undefined, {
    cookieStore: {
      load: (host, port) => jar.get(`${host}:${port}`) ?? null,
      save: async (host, port, cookie) => {
        saved.push(cookie);
        if (cookie === 'dsh-auth-old=1') {
          oldStarted = true;
          await oldGate; // 旧 save 慢返回：落盘发生在 resolve 之后
        }
        jar.set(`${host}:${port}`, cookie);
      },
      clear: (host, port) => { jar.delete(`${host}:${port}`); },
    },
  });
  const internals = cookieInternals(h.manager);
  const pOld = internals.persistSessionCookie('dsh-auth-old=1');
  const deadline = Date.now() + 500;
  while (!oldStarted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
  assert.ok(oldStarted, '旧 save 应已开始');
  const pNew = internals.persistSessionCookie('dsh-auth-new=2');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(saved, ['dsh-auth-old=1'], '新 save 必须等待旧 save settle 后才执行');
  releaseOld();
  await Promise.all([pOld, pNew]);
  assert.equal(jar.get('127.0.0.1:3080'), 'dsh-auth-new=2', '最终存储应为新 cookie，旧 save 不得覆盖');
  assert.deepEqual(saved, ['dsh-auth-old=1', 'dsh-auth-new=2']);
  assert.deepEqual(internals.lastPersistedCookie, { authority: '127.0.0.1:3080', cookie: 'dsh-auth-new=2' });
  h.manager.dispose();
});

test('cookie 乱序防护：在飞首写期间连续保存，排队中被取代的中间值直接跳过', async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  let firstStarted = false;
  const saved: string[] = [];
  const jar = new Map<string, string>();
  const h = makeHarness(undefined, {
    cookieStore: {
      load: (host, port) => jar.get(`${host}:${port}`) ?? null,
      save: async (host, port, cookie) => {
        saved.push(cookie);
        if (cookie === 'v0') {
          firstStarted = true;
          await firstGate;
        }
        jar.set(`${host}:${port}`, cookie);
      },
      clear: (host, port) => { jar.delete(`${host}:${port}`); },
    },
  });
  const internals = cookieInternals(h.manager);
  const p0 = internals.persistSessionCookie('v0');
  const deadline = Date.now() + 500;
  while (!firstStarted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
  assert.ok(firstStarted);
  const p1 = internals.persistSessionCookie('v1'); // 排队期间被 v2 取代
  const p2 = internals.persistSessionCookie('v2');
  releaseFirst();
  await Promise.all([p0, p1, p2]);
  assert.deepEqual(saved, ['v0', 'v2'], '被取代的 v1 不应落盘');
  assert.equal(jar.get('127.0.0.1:3080'), 'v2');
  h.manager.dispose();
});

test('cookie 乱序防护：forget 排在在飞 save 之后并 fence 旧 save 回写，最终为已清除', async () => {
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((r) => { releaseOld = r; });
  let oldStarted = false;
  const events: string[] = [];
  const jar = new Map<string, string>();
  const h = makeHarness(undefined, {
    cookieStore: {
      load: (host, port) => jar.get(`${host}:${port}`) ?? null,
      save: async (host, port, cookie) => {
        events.push('save-start');
        oldStarted = true;
        await oldGate;
        jar.set(`${host}:${port}`, cookie);
        events.push('save-end');
      },
      clear: async (host, port) => {
        events.push('clear-start');
        jar.delete(`${host}:${port}`);
        events.push('clear-end');
      },
    },
  });
  const internals = cookieInternals(h.manager);
  const pSave = internals.persistSessionCookie('dsh-auth-old=1');
  const deadline = Date.now() + 500;
  while (!oldStarted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
  assert.ok(oldStarted);
  const pForget = internals.forgetSessionCookie();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ['save-start'], 'clear 必须等待在飞 save settle 后执行');
  releaseOld();
  await Promise.all([pSave, pForget]);
  assert.equal(jar.has('127.0.0.1:3080'), false, 'fence 后最终应已清除，旧 save 不得留下值');
  assert.deepEqual(events, ['save-start', 'save-end', 'clear-start', 'clear-end']);
  assert.equal(internals.lastPersistedCookie, null, '清除后镜像应为空');
  h.manager.dispose();
});

test('cookie 乱序防护：forget 后在飞旧 save 不更新镜像，后续同值新 save 不被去重误吞', async () => {
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((r) => { releaseOld = r; });
  let oldStarted = false;
  const jar = new Map<string, string>();
  const h = makeHarness(undefined, {
    cookieStore: {
      load: (host, port) => jar.get(`${host}:${port}`) ?? null,
      save: async (host, port, cookie) => {
        if (cookie === 'dsh-auth-same=1' && !oldStarted) {
          oldStarted = true;
          await oldGate;
        }
        jar.set(`${host}:${port}`, cookie);
      },
      clear: (host, port) => { jar.delete(`${host}:${port}`); },
    },
  });
  const internals = cookieInternals(h.manager);
  const pOld = internals.persistSessionCookie('dsh-auth-same=1');
  const deadline = Date.now() + 500;
  while (!oldStarted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
  assert.ok(oldStarted);
  const pForget = internals.forgetSessionCookie();
  const pAgain = internals.persistSessionCookie('dsh-auth-same=1'); // 同一值：不得被 lastPersistedCookie 去重吞掉
  releaseOld();
  await Promise.all([pOld, pForget, pAgain]);
  assert.equal(jar.get('127.0.0.1:3080'), 'dsh-auth-same=1', 'forget 后的新保存应最终落盘');
  assert.deepEqual(internals.lastPersistedCookie, { authority: '127.0.0.1:3080', cookie: 'dsh-auth-same=1' });
  h.manager.dispose();
});
