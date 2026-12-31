// src/service/manager.ts — 服务管理器：状态机编排探测/启动/等待/停止
// 纯模块：不依赖 vscode；探测与进程管理均通过依赖注入，便于单测。
import { randomUUID } from 'node:crypto';
import { findFreePort, PORT_FALLBACK_ATTEMPTS, type ProbeResult } from './detect';
import {
  findListenerPid,
  isProcessAlive,
  stopExternalProcess,
  type ChildProcessLike,
  type ProcessRunner,
} from './process';
import { createDefaultProxyFactory, type DshProxyLike, type DshProxyTarget } from './proxy';
import type { MsgKey } from '../i18n';

/** 服务状态 */
export type ServiceState = 'idle' | 'detecting' | 'starting' | 'waiting' | 'ready' | 'failed' | 'stopping';

/** 对外发布的状态快照（不可变副本） */
export interface ServiceSnapshot {
  state: ServiceState;
  /** 真实页面地址（http://host:port/，新版 dsh 携带 ?token=；浏览器打开/复制地址用） */
  url: string | null;
  /** 面板嵌入地址（新版 dsh 经扩展宿主代理，webview 无 Cookie 也能访问；旧版为 null 回退 url） */
  embedUrl: string | null;
  /** 失败原因（i18n 键，由面板/状态栏负责翻译） */
  error: MsgKey | null;
  /** 错误文案的 {变量} 值 */
  errorVars?: Record<string, string | number>;
  /** 当前就绪的服务是否由插件启动（决定 stop 时是否可杀） */
  owned: boolean;
}

/** 管理器配置 */
export interface ManagerOptions {
  host: string;
  port: number;
  extraArgs: string[];
  autoStart: boolean;
  /** 子进程工作目录（兜底：让 dsh web 以 VS Code 工作区为 cwd，缺省则不指定） */
  cwd?: string;
  /** 单次探测超时（毫秒）：运行期用（快速失败） */
  timeoutMs: number;
  /**
   * 启动阶段的单次探测超时（毫秒，默认 8000）：
   * spawn 后的初始探测、foreign 复探与等待就绪轮询使用。dsh 冷启动/bridge 重启期间
   * 令牌交换与首页渲染偶发超过 3s（99.0.8 重启日志实测反复 `direct http timeout after 3000ms`），
   * 与运行期 timeoutMs 分离，避免为容忍冷启动而拖慢正常运行期的失败判定。
   */
  startupProbeTimeoutMs?: number;
  /** 等待就绪的轮询间隔（毫秒） */
  pollMs: number;
  /** dsh 可执行文件绝对路径（非空时优先于平台默认命令名使用） */
  executablePath?: string;
  /** 是否允许 dsh web 打开浏览器（true=不传 --no-open；默认追加 --no-open） */
  openInBrowser?: boolean;
  /**
   * 外部已启动 dsh web 服务的访问令牌（dsh.externalToken，已归一化为纯令牌）：
   * 终端里手动启动的实例插件拿不到其动态令牌，配置后即可复用该实例
   * （探测/地址/代理均使用该令牌）；留空则按「端口占用 → 自动换端口多实例」处理。
   */
  externalToken?: string;
  /**
   * 是否记住并自动重试「最后一次启动令牌」（对应设置 dsh.rememberLaunchToken）。
   * 缺省（undefined）视为启用；显式 false 时不写、不读，并清除该 host:port 的既有记录。
   */
  rememberLaunchToken?: boolean;
  /**
   * 面板代理监听端口（dsh.proxyPort）：
   * >0 固定端口（EADDRINUSE 时自动回退随机），0=随机（旧行为）。
   * 固定端口让 iframe origin 稳定，重连后保留 localStorage 状态。
   */
  proxyPort?: number;
  /**
   * 面板页面 WebSocket 传输方式（dsh.wsTransport）：
   * auto（默认，WebKit 非 Chromium 走 HTTP 隧道）/ native（强制原生）/ tunnel（强制隧道）。
   * 透传给面板代理，由其在页面注入传输模式标记，供 ws-shim 决策。
   */
  wsTransport?: 'auto' | 'native' | 'tunnel';
  /**
   * 面板代理就绪重试的连接窗口（毫秒，默认 60000）：窗口内持续指数退避重试，
   * 窗口截止后停止并展示可重试错误；不随更短的 startTimeoutMs 提前放弃。
   */
  proxyReadyTimeoutMs?: number;
  /** 代理重试指数退避基础间隔（毫秒，默认 250） */
  proxyRetryBaseDelayMs?: number;
  /** 代理重试指数退避上限间隔（毫秒，默认 4000） */
  proxyRetryMaxDelayMs?: number;
  /** 代理重试退避抖动比例（0~1，默认 0.2；单测可设 0 取得确定时序） */
  proxyRetryJitterRatio?: number;
  /** 事件提前唤醒退避等待的最小等待（毫秒，默认 250）：唤醒不早于该值触发，避免高频重试 */
  proxyRetryMinWakeDelayMs?: number;
  /** 单次令牌交换请求超时（毫秒，默认 5000），透传给面板代理 */
  proxyExchangeTimeoutMs?: number;
  /** 启动期探测轮询退避上限（毫秒，默认取 max(pollMs, min(2000, pollMs*16))） */
  probeBackoffMaxMs?: number;
}

/**
 * 判断子进程崩溃是否因 --no-open 参数不被 dsh 支持（stderr 含 "unknown option" 与 "no-open"）。
 * 纯函数：把"是否走 --no-open 兜底重启"的判定显式化，便于单测与回溯。
 */
export function isNoOpenStderr(stderr: string): boolean {
  return /unknown option/.test(stderr) && /no-open/.test(stderr);
}

/**
 * 从 dsh web 启动输出中提取进程访问令牌。
 *
 * 新版 dsh 每次启动动态生成 32 字节随机令牌（无禁用/固定选项），并在启动时打印
 * `dsh web: http://host:port/?token=XXX (LAN: ...)`；未带令牌访问首页会收到 401。
 * 扩展必须解析该行才能探测与打开页面。旧版 dsh 不打印令牌 → 返回 null（按无令牌探测）。
 *
 * @param output 子进程 stdout（可为跨 chunk 累积的缓冲尾，行被截断时本次返回 null，
 *               后续 chunk 补全后再调用即可命中）
 * @returns 令牌字符串；未匹配返回 null
 */
export function extractAuthToken(output: string): string | null {
  // 取最后一条启动行（同一进程重复打印/令牌轮换时以最新令牌为准；LAN 行无 dsh web: 前缀不匹配）
  let last: RegExpExecArray | null = null;
  const re = /dsh web:\s*(https?:\/\/\S+)/g;
  for (let m = re.exec(output); m !== null; m = re.exec(output)) last = m;
  if (!last) return null;
  try {
    const token = new URL(last[1]).searchParams.get('token');
    return token !== null && token !== '' ? token : null; // 空令牌视为未解析
  } catch {
    return null;
  }
}

/** 端口冲突决策回调收到的上下文 */
export interface PortConflictInfo {
  host: string;
  port: number;
  /** 上一次「输入令牌重试」未命中（令牌无效或实例已变化）：弹窗文案应提示用户 */
  tokenAttemptFailed: boolean;
  /** 决策等待期间流程是否已被叫停（stop）：回调应停止重弹并立即返回任意决策（结果会被丢弃） */
  isCancelled: () => boolean;
}

/** 端口冲突决策结果（'token' 携带用户输入并按 externalToken 规则归一化后的令牌） */
export type PortConflictDecision =
  | { kind: 'token'; token: string }
  | { kind: 'other-port' }
  | { kind: 'retry' }
  | { kind: 'cancel' };

/** 注入依赖 */
export interface ManagerDeps {
  probeService: (host: string, port: number, timeoutMs?: number, token?: string, cookie?: string) => Promise<ProbeResult>;
  processRunner: ProcessRunner;
  /** 日志出口（扩展里接到 Output Channel） */
  log: (line: string) => void;
  /** 端口被占用时自动临时替换成功后的通知回调（扩展里弹窗告知用户新端口） */
  onPortFallback?: (requestedPort: number, fallbackPort: number) => void;
  /**
   * 端口冲突强制决策回调（dsh-unauthenticated 且 Cookie 复用落空、autoStart=true 时）：
   * 扩展里弹 modal 四选一——「输入令牌重试」/「使用其他端口启动实例」/「按原流程重试」/
   * cancel（ESC 或关闭弹窗必须返回 `{kind:'cancel'}`，不得重弹；manager 收到后进入
   * 会话级 abandoned 记忆，恢复入口为 `clearConflictAbandoned()`）；
   * 令牌输入与归一化也在回调内完成，选择 'token' 时返回归一化后的令牌交由 manager 验证。
   * 未注入时维持旧行为：直接走「自动换端口」回退（旧装配/部分单测）。
   */
  askPortConflict?: (info: PortConflictInfo) => Promise<PortConflictDecision>;
  /**
   * 「输入令牌重试」探测命中（303 令牌交换）后的持久化钩子：把确认有效的令牌写入
   * dsh.externalToken 设置（用户级；扩展实现）。仅在验证有效后调用——无效令牌
   * 绝不写入设置，避免污染后续会话。
   */
  onPersistExternalToken?: (token: string) => void | Promise<void>;
  /** 会话 Cookie 持久化存取（复用外来实例；缺省为不持久化） */
  cookieStore?: SessionCookieStore;
  /**
   * 「最后一次启动令牌」持久化存取（宿主被回收重启后的自动重连凭据；缺省不注入 →
   * 不记录、不自动重试，行为与旧版一致）。
   */
  lastTokenStore?: LastTokenStore;
  /**
   * 自启子进程 pid 的跨窗口记录存取（缺省不记录：复用窗口的「强制停止共享服务」随之不可用，
   * 点 Stop Service 维持旧行为——仅脱钩并提示）。
   */
  ownerStore?: OwnerPidStore;
  /**
   * 使用中窗口注册表（跨窗口共享服务的使用者计数；缺省不注入 → 不登记不协调，
   * 退出清理降级为旧行为——owner 窗口退出即杀自启子进程）。
   *
   * 仅作旧装配/单测兼容；生产（RSCode/Bun）请注入 `usersLeases`（共享文件租约），
   * 不依赖 globalState 跨窗口共享，也不依赖 process.pid 作窗口身份。
   */
  usersStore?: UsersStore;
  /**
   * 共享文件租约式使用者登记（推荐；与 usersStore 同时注入时本项优先）。
   * 每个窗口一个独立 lease 文件（自身心跳刷新、互不 read-modify-write），
   * 计数按 selfId 排除自己、按心跳 TTL 清理崩溃残留。实现见 service/users-leases.ts。
   */
  usersLeases?: UsersLeaseStore;
  /**
   * 本窗口唯一身份（使用者计数用；缺省随机 UUID，管理器实例生命周期内稳定）。
   * 不依赖 process.pid：RSCode/Bun 多窗口可能共用同一扩展宿主 pid。
   */
  selfId?: string;
  /**
   * 本窗口扩展宿主 pid（owner/停止进程语义仍用它；缺省 process.pid；
   * 单测注入不同值模拟多窗口）。
   */
  selfPid?: number;
  /** 租约心跳间隔（毫秒，默认 12000；≤0 关闭心跳，仅登记一次） */
  leaseHeartbeatMs?: number;
  /** 时钟（毫秒；单测注入控制心跳/TTL） */
  clock?: () => number;
  /**
   * 同步持久日志出口（默认 console.log → 扩展宿主 exthost 日志文件，窗口关闭后仍可查）。
   * 退出路径（releaseOnExit / 使用者注册表读写 / exit 钩子）的关键分支除 deps.log 外
   * 必须经此再落一份：OutputChannel 随窗口销毁，事后排障只能依赖 exthost 持久日志。
   * 单测注入收集器避免污染测试输出。
   */
  consoleLog?: (line: string) => void;
  /**
   * 退出清理判定「自己是最后使用者」后的延迟复查窗口（毫秒，默认 400）：
   * 等待跨窗口 globalState 镜像同步（其他窗口刚就绪登记、本窗口镜像尚未收到主进程
   * 存储广播的短暂窗口）再读一次注册表，复查到其他使用者则改判移交。≤0 关闭复查
   * （单测注入 0 保持既有用例时序）。复查仅发生在「即将 kill」分支：移交路径不受
   * 影响（亚秒返回）；清理路径 400ms + stopChild 收尾 ~3.2s 仍在 deactivate 5s 预算内。
   */
  exitRecheckDelayMs?: number;
  /**
   * 外部进程（另一窗口自启的 dsh）的存活探测与强停原语（强停共享服务用）。
   * 未注入时默认 process.ts 的真实实现（process.kill）；单测注入假实现避免触碰真实进程。
   */
  externalProcess?: { isAlive(pid: number): boolean; stop(pid: number): Promise<void> };
  /**
   * 按 host:port 解析正在 LISTEN 的进程 pid（owner 记录缺失/失效时定位强停目标）。
   * 未注入时默认 process.ts 的 findListenerPid（lsof / netstat）；单测注入假实现。
   * 允许返回 null（未定位/不唯一/查询失败）——调用方按「无 pid」模式弹窗，不抛崩。
   */
  findListenerPid?: (host: string, port: number) => number | null | Promise<number | null>;
  /**
   * localStorage 持久化快照 getter（返回 dsh.forge-viewed.v1.* 键值对）。
   * 代理启动时读取快照，内嵌到 restore.js 脚本中，在 DSH 页面加载前写入 localStorage。
   * 未注入时代理不注入 restore.js（旧行为）。
   */
  storageSnapshotGetter?: () => Record<string, string>;
  /**
   * 「复用窗口停止共享服务」的决策回调（复用窗口点 Stop Service、目标服务存在存活 owner
   * 记录时调用；modal 弹窗与强停前二次确认在扩展层实现，返回最终决策）。
   * 未注入时维持旧行为：直接脱钩（不弹窗、不 kill）。
   */
  askStopReused?: (info: SharedStopAskInfo) => Promise<SharedStopDecision>;
  /**
   * 「owner 窗口停止服务」的决策回调（owner 窗口点 Stop Service、且使用者注册表显示
   * **还有其他存活窗口**在使用该共享服务时调用；modal 三选一与强停前二次确认在扩展层实现）。
   * 未注入时按保守语义兜底：移交（仅断开本窗口，不杀子进程）——绝不能在无回调时误杀
   * 其他窗口正在使用的共享服务。
   */
  askStopOwned?: (info: OwnedStopAskInfo) => Promise<OwnedStopDecision>;
  /**
   * 初始探测为 foreign 时、回退换端口前的短间隔复探次数（默认 2；0=关闭）。
   * 启动中的 DSH 在鉴权页就绪前会对带令牌探测返回 401（响应体无 dsh 标记 → foreign），
   * 不确认就换端口会把「正在启动的 DSH」误判为「端口被其他程序占用」。
   */
  foreignRecheckAttempts?: number;
  /** foreign 回退前复探的间隔（毫秒，默认 750；单测注入 0/小值缩短耗时） */
  foreignRecheckDelayMs?: number;
  /**
   * 捕获启动令牌后、首次建面板代理（令牌交换）前的宽限（毫秒，默认 500）。
   * bridge 变更触发的重启窗口内，新 dsh 的鉴权页/BOOT 尚未就绪，立即 exchange 会
   * 返回非 303/无 dsh-auth cookie；留出极短宽限可显著减少首轮失败。
   * 失败仍走既有 ensureProxy 重试（3 次/1s）自愈。0=不等待（单测）。
   */
  proxyFirstExchangeGraceMs?: number;
  /** 崩溃自愈 Cookie 复用的宽限重试间隔（毫秒，默认 1000；单测注入小值缩短用例耗时） */
  cookieGraceDelayMs?: number;
  /** 启动总超时（毫秒，默认 120000；捕获 dsh web 启动行后允许续期一次，累计总上限默认 180000） */
  startTimeoutMs?: number;
  /**
   * 手动重连时「自启子进程仍存活但尚未就绪」的有界等待预算（毫秒，默认 120000）。
   * 每次探测使用启动宽限超时（startupProbeTimeoutMs），预算耗尽仍非 dsh 则停止旧子进程并重启。
   */
  reconnectWaitTimeoutMs?: number;
  /**
   * 面板嵌入代理工厂（默认创建真实 DshProxy；单测注入假实现）。
   * 新版 dsh 的 SameSite=Strict 会话 Cookie 在 VS Code webview（跨站子框架）中无法回传，
   * 面板必须经扩展宿主代理访问；旧版 dsh 无令牌时不需要代理。
   */
  proxyFactory?: (opts: { target: DshProxyTarget; token: string; initialCookie?: string; proxyPort?: number; storageSnapshotGetter?: () => Record<string, string>; wsTransport?: 'auto' | 'native' | 'tunnel'; exchangeTimeoutMs?: number; onCookieRefreshed?: (cookie: string) => void | Promise<void> }) => DshProxyLike;
}

/**
 * 会话 Cookie 持久化存取（按 host:port 分键）。
 * 扩展里接 context.globalState（用户级、跨窗口共享）；单测注入内存实现。
 * 背景：dsh 的会话 Cookie 由机器级持久 secret 签名（~/.dsh/.credentials.yaml），
 * 同一 authority 的 Cookie 跨 dsh 重启/跨实例/跨窗口有效——持久化后，
 * 其他窗口/下次会话在拿不到外来实例令牌的情况下也能复用该实例。
 */
export interface SessionCookieStore {
  load(host: string, port: number): string | null | Promise<string | null>;
  save(host: string, port: number, cookie: string): void | Promise<void>;
  clear(host: string, port: number): void | Promise<void>;
}

/**
 * 「最后一次启动 dsh web 成功时的 launch token」持久化存取（按 host:port 分键）。
 * 扩展里接 context.globalState（用户级、跨窗口共享，键形如 `dsh.lastLaunchToken@host:port`，
 * 与 `dsh.proxyCookie@host:port` 同构）；单测注入内存实现。
 *
 * 背景：dsh 的 launch token 每进程随机生成且**不落盘**，只打印在 stdout 启动行；扩展宿主
 * 被内存回收重启后 ServiceManager 全新构造（authToken/sessionCookie/proxy 全空），而 detached
 * 自启子进程仍在原端口存活、其 token 仍进程级有效 —— 缺的只是「把它记下来」。
 *
 * 安全边界（实现必须遵守）：
 * - 敏感度 ≤ 已持久化的会话 Cookie（token 进程级失效、host 强制回环），故与 Cookie 同级存放；
 * - 日志**绝不打印令牌值**（沿用现有惯例：cookie 只打印名 `cookie.split('=')[0]`）；
 * - **绝不写回 `dsh.externalToken` 设置**（不调用 onPersistExternalToken）——陈旧 token 进用户
 *   设置会复现 v0.3.30「误判 foreign → 静默换端口」的线上事故；
 * - 未注入（旧装配/开关关闭）→ 不记不试，行为与旧版逐字节一致。
 */
export interface LastTokenStore {
  load(host: string, port: number): string | null | Promise<string | null>;
  save(host: string, port: number, token: string): void | Promise<void>;
  clear(host: string, port: number): void | Promise<void>;
}

/**
 * 自启 dsh 子进程 pid 的跨窗口记录存取（按 host:port 分键）。
 * 扩展里接 context.globalState（用户级、跨窗口共享，键形如 `dsh.ownerPid@host:port`，与
 * 会话 Cookie 的 `dsh.proxyCookie@host:port` 同构）。owner 窗口在自启子进程就绪时写入 pid，
 * 复用窗口据此识别「该共享服务由哪个窗口启动」并决定能否提供「强制停止」。
 * 记录随进程停止/意外退出清理；owner 窗口崩溃导致的残留可接受——消费方使用前必须校验
 * pid 存活（0 号信号探测），并负责清理已失效的记录。单测注入内存实现。
 */
export interface OwnerPidStore {
  load(host: string, port: number): number | null | Promise<number | null>;
  save(host: string, port: number, pid: number): void | Promise<void>;
  clear(host: string, port: number): void | Promise<void>;
}

/** 共享文件租约中的单个窗口登记（每个窗口只写自己的文件，杜绝并发 read-modify-write） */
export interface UsersLease {
  /** 窗口身份（随机 UUID；同一管理器实例内稳定） */
  id: string;
  /** 扩展宿主 pid（仅诊断/停止进程语义，不参与窗口去重） */
  pid: number;
  /** 首次登记时间（毫秒） */
  startedAt: number;
  /** 最近心跳时间（毫秒）；超过 TTL 视为失效 */
  heartbeatAt: number;
  /**
   * 本窗口实际连接的 DSH 服务 authority（规范化 host:port）。
   * 在线计数按此隔离：只有同一 authority 的租约才算彼此的「其他使用者」。
   * 旧版（99.0.10/99.0.11）租约无该字段，读取后不参与任何 authority 的计数（按 TTL 自然淘汰）。
   */
  authority?: string;
}

/**
 * 共享文件租约存取（租约目录由扩展按 DSH_HOME 解析后注入）。
 * - write：写入/刷新自己的 lease 文件（原子替换），失败抛错；
 * - remove：删除自己的 lease 文件（不存在则忽略）；
 * - list：扫描租约目录，返回**未过期**的有效 lease；目录/文件读取失败返回 null
 *   （调用方按「不确定」保守处理，绝不当作 0 个其他窗口）；无法解析的单条记录
 *   视为损坏项剔除。
 */
export interface UsersLeaseStore {
  list(): Promise<UsersLease[] | null>;
  write(lease: UsersLease): Promise<void>;
  remove(id: string): Promise<void>;
}

/** 使用者注册表记录：正在使用该 dsh 服务的窗口（扩展宿主）pid 列表（去重） */
export interface UsersRecord {
  extPids: number[];
}

/**
 * 使用中窗口（扩展宿主 pid）注册表存取（按 host:port 分键）。
 * 扩展里接 context.globalState（用户级、跨窗口共享，键形如 `dsh.users@host:port`，
 * 与 ownerPid/Cookie 键同构）；单测注入内存实现。
 *
 * 协议背景：「最后一个使用该 dsh 服务的 VS Code 窗口退出后才自动清理服务进程」——
 * 窗口在 manager 进入 ready（连接该服务，含自启就绪与复用就绪）时登记本窗口扩展宿主 pid；
 * 停止使用（stop/脱钩/退出/重启）与窗口退出时注销。退出清理（releaseOnExit）前用
 * isProcessAlive 过滤死 pid（窗口崩溃/强杀残留）：仍有其他存活使用者 → 移交不杀；
 * 自己是最后使用者才按 owner 记录/自启子进程清理。
 * 未注入（旧装配缺省）→ 不登记不协调，退出清理降级为旧行为（owner 窗口退出即杀）。
 */
export interface UsersStore {
  load(host: string, port: number): UsersRecord | null | Promise<UsersRecord | null>;
  save(host: string, port: number, record: UsersRecord): void | Promise<void>;
  clear(host: string, port: number): void | Promise<void>;
}

/**
 * pid 来源：owner=仍存活的跨窗口 owner 记录；listener=按端口解析到的监听进程；
 * none=无法定位（查询失败/无结果/多结果/记录失效且查询失败）。
 */
export type SharedStopPidSource = 'owner' | 'listener' | 'none';

/**
 * 「复用窗口停止共享服务」决策回调的入参（只要连着的是活的共享服务就回调；
 * owner 记录缺失/失效时仍会回调，此时 pid 可能来自端口监听解析，或为 null 表示无法定位）。
 */
export interface SharedStopAskInfo {
  host: string;
  port: number;
  /** 展示用 host:port（日志与文案变量） */
  authority: string;
  /** 可强停的目标 dsh 服务进程 pid；null=无法定位（对话框应只提供「仅断开/取消」） */
  pid: number | null;
  /** pid 来源（owner 记录 / 端口监听解析 / 无法定位） */
  pidSource: SharedStopPidSource;
  /** 跨窗口 owner 记录存在但 pid 已失效（已清理，不参与强停） */
  ownerRecordStale: boolean;
}

/**
 * 「复用窗口停止共享服务」的对话框决策（modal 在扩展层实现：
 * 三选一「仅断开本窗口连接 / 强制停止服务 / 取消」+ 强停前的二次红色确认，均在回调内完成）。
 * - 'detach'：仅断开本窗口（服务继续运行）；
 * - 'force-stop'：用户已通过二次确认，同意强制终止共享服务进程；
 * - 'cancel'：用户取消（含强停二次确认被否），保持当前连接不动。
 */
export type SharedStopDecision = 'detach' | 'force-stop' | 'cancel';

/**
 * stopSharedService() 的执行结果（命令层据此决定是否追加提示文案）：
 * - 'cancel'：用户取消，保持连接；
 * - 'detach'：仅断开本窗口（用户选择，或未注入决策回调时的旧行为兜底）；
 * - 'force-killed'：已强停共享服务进程并清 owner 记录，本窗口脱钩；
 * - 'gone'：目标 pid 已不存在（进程已退出/弹窗期间退出），清失效记录后仅脱钩；
 * - 'no-record'：无 owner 记录且未注入决策回调（旧装配兜底），仅脱钩；
 * - 'no-pid'：无法定位监听进程（查询失败/不唯一），用户选择强停也做不到，仅脱钩；
 * - 'kill-failed'：强停信号发送失败（如 EPERM），本窗口脱钩但服务可能仍在运行。
 */
export type SharedStopOutcome =
  | 'cancel'
  | 'detach'
  | 'force-killed'
  | 'gone'
  | 'no-record'
  | 'no-pid'
  | 'kill-failed';

/** 「owner 窗口停止服务」决策回调的入参（使用者注册表显示还有其他存活窗口时才回调） */
export interface OwnedStopAskInfo {
  host: string;
  port: number;
  /** 展示用 host:port（日志与文案变量） */
  authority: string;
  /** 其他仍在使用的窗口数（= pids.length，供文案 {count}） */
  othersCount: number;
  /** 其他仍在使用的窗口扩展宿主 pid */
  pids: number[];
}

/**
 * 「owner 窗口停止服务」的对话框决策（modal 在扩展层实现：三选一
 * 「停止服务（会断开其他窗口） / 仅断开本窗口 / 取消」+ 强停前的二次确认，均在回调内完成）。
 * - 'stop'：用户已通过二次确认，同意停止服务（杀本窗口自启的子进程，其他窗口随之断开）；
 * - 'handover'：仅断开本窗口——移交：不杀子进程、保留 owner 记录、服务继续给其他窗口用；
 * - 'cancel'：用户取消（含二次确认被否），保持当前连接不动。
 */
export type OwnedStopDecision = 'stop' | 'handover' | 'cancel';

/**
 * stopOwnedService() 的执行结果（命令层据此决定是否追加提示文案）：
 * - 'stopped'：已停止服务（无其他使用者直接停，或用户确认停止）——本窗口子进程被杀、
 *   owner 记录清理、本窗口注销；
 * - 'handover'：仅断开本窗口（用户选择，或未注入决策回调时的保守兜底）——子进程不杀、
 *   owner 记录保留、本窗口注销；
 * - 'no-others'：无其他存活使用者，维持原行为直接停止（不弹窗）；
 * - 'unknown'：使用者注册表读取失败，无法确认是否有其他使用者 → 保守移交（不杀）；
 * - 'cancel'：用户取消，保持连接。
 */
export type OwnedStopOutcome = 'stopped' | 'handover' | 'no-others' | 'unknown' | 'cancel';

/** 启动总超时默认值（毫秒）——dsh 0.4.0-rc.2 实测冷启动可达 48–73s，取 120s 留余量 */
const DEFAULT_START_TIMEOUT_MS = 120000;
/** 捕获启动令牌后续期的累计总等待上限（毫秒）：默认 120s 续期后累计不超过 180s，避免无限拖长 */
const DEFAULT_START_RENEW_TOTAL_CAP_MS = 180000;
/** 启动阶段单次探测超时默认值（毫秒）：冷启动令牌交换偶发 >3s，运行期仍用 opts.timeoutMs */
const DEFAULT_STARTUP_PROBE_TIMEOUT_MS = 8000;
/** 初始探测 foreign 时、回退换端口前的复探默认次数/间隔（毫秒） */
const DEFAULT_FOREIGN_RECHECK_ATTEMPTS = 2;
const DEFAULT_FOREIGN_RECHECK_DELAY_MS = 750;
/** 捕获启动令牌后首次建代理（令牌交换）前的宽限默认值（毫秒） */
const DEFAULT_PROXY_FIRST_EXCHANGE_GRACE_MS = 500;
/** 「崩溃后换端口重启」的最大轮数（防死循环；超过后报启动崩溃） */
const PORT_FALLBACK_MAX_ROUNDS = 3;
/** ensureProxy 就绪连接窗口默认值（毫秒）：窗口内持续指数退避重试，窗口截止后停止 */
const DEFAULT_PROXY_READY_TIMEOUT_MS = 60000;
/** ensureProxy 指数退避：基础间隔/上限/抖动比例（毫秒） */
const DEFAULT_PROXY_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_PROXY_RETRY_MAX_DELAY_MS = 4000;
const DEFAULT_PROXY_RETRY_JITTER_RATIO = 0.2;
/** 事件提前唤醒退避等待的最小等待（毫秒） */
const DEFAULT_PROXY_RETRY_MIN_WAKE_DELAY_MS = 250;
/** 单次令牌交换请求超时默认值（毫秒） */
const DEFAULT_PROXY_EXCHANGE_TIMEOUT_MS = 5000;
/** 毫秒配置的 schema 上限：连接窗口 3600000ms（1 小时），其余退避/超时 600000ms（10 分钟） */
const MAX_PROXY_READY_TIMEOUT_MS = 3_600_000;
const MAX_PROXY_MS_OPTION = 600_000;
/** 连续 exchange 失败达到该次数且存在持久化 Cookie 时，提前以 initialCookie 探测/复用 */
const PROXY_COOKIE_FALLBACK_AFTER_EXCHANGE_FAILURES = 2;

/** ensureProxy 单次调用结果：调用方据此决定是否允许继续 enterReady/登记 */
export type ProxyEnsureResult = 'ready' | 'none' | 'cancelled' | 'failed' | 'superseded';

/**
 * 正数毫秒配置校验：仅接受有限、整数且 1..max 的数值，否则回退默认
 * （0/负数/小数/NaN/Infinity/超过 schema 上限均非法，避免 Math.round 后 0ms 紧密重试）。
 */
export function normalizePositiveMsOption(
  value: number | undefined,
  fallback: number,
  max: number = MAX_PROXY_MS_OPTION,
): number {
  return value !== undefined && Number.isFinite(value) && Number.isInteger(value) && value >= 1 && value <= max
    ? value
    : fallback;
}

/**
 * 非负毫秒配置校验：仅接受有限、整数且 0..max 的数值，否则回退默认
 * （负数/小数/NaN/Infinity/超过 schema 上限非法；0 允许=关闭最小等待限制）。
 */
export function normalizeNonNegativeMsOption(
  value: number | undefined,
  fallback: number,
  max: number = MAX_PROXY_MS_OPTION,
): number {
  return value !== undefined && Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= max
    ? value
    : fallback;
}

/** 抖动比例校验：仅接受有限且 0..1，非法回退默认 0.2（0 合法=确定性） */
export function normalizeJitterRatioOption(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : DEFAULT_PROXY_RETRY_JITTER_RATIO;
}

/** 计算代理重试指数退避延迟（纯函数，便于 0/负/NaN/Infinity 单测） */
export function computeProxyRetryDelayMs(
  attempt: number,
  baseDelayMs?: number,
  maxDelayMs?: number,
  jitterRatio?: number,
  random: () => number = Math.random,
): number {
  const base = normalizePositiveMsOption(baseDelayMs, DEFAULT_PROXY_RETRY_BASE_DELAY_MS);
  const max = Math.max(base, normalizePositiveMsOption(maxDelayMs, DEFAULT_PROXY_RETRY_MAX_DELAY_MS));
  const exp = Math.min(max, base * Math.pow(2, Math.max(0, attempt - 1)));
  const ratio = normalizeJitterRatioOption(jitterRatio);
  if (ratio <= 0) return Math.round(exp);
  const jitter = exp * ratio * (random() * 2 - 1);
  return Math.max(0, Math.round(exp + jitter));
}

/** 计算事件提前唤醒退避等待的最小等待（非法 base/配置均回退安全默认） */
export function computeProxyRetryMinWakeDelayMs(baseDelayMs?: number, minWakeDelayMs?: number): number {
  const base = normalizePositiveMsOption(baseDelayMs, DEFAULT_PROXY_RETRY_BASE_DELAY_MS);
  return normalizeNonNegativeMsOption(minWakeDelayMs, Math.max(base, DEFAULT_PROXY_RETRY_MIN_WAKE_DELAY_MS));
}

/** 计算启动期探测轮询延迟；probeBackoffMaxMs=0/负/NaN/Infinity 均回退默认上限 */
export function computeStartupProbePollDelay(
  attempt: number,
  pollMs: number,
  probeBackoffMaxMs?: number,
): number {
  const base = normalizePositiveMsOption(pollMs, 1);
  // probeBackoffMaxMs 统一按整数毫秒 1..600000 校验；非法/缺省回退既有默认上限公式
  const configuredMax = normalizePositiveMsOption(probeBackoffMaxMs, 0);
  const max = configuredMax > 0
    ? Math.max(base, configuredMax)
    : Math.max(base, Math.min(2000, base * 16));
  const exp = base * Math.pow(2, Math.min(Math.max(0, attempt), 16));
  return Math.min(max, exp);
}
/**
 * 崩溃自愈 Cookie 复用的宽限重试次数：多窗口同时冷启动时，赢家（另一窗口的 dsh）
 * 绑定端口后约 1 秒内才把会话 Cookie 持久化并同步到本窗口，输家（EADDRINUSE 崩溃方）
 * 的自愈可能抢在发布之前——留出宽限窗口重试，仍落空才走「自动换端口」回退。
 */
const COOKIE_REUSE_GRACE_ATTEMPTS = 3;
/** 崩溃自愈 Cookie 复用的宽限重试间隔（毫秒） */
const COOKIE_REUSE_GRACE_DELAY_MS = 1000;
/** 手动重连时「探测 down 但自启子进程仍存活」的短间隔复探等待（毫秒）：
 * 高负载下单次探测超时不能判死子进程，停顿后复探确认，避免误杀共享服务。 */
const RECONNECT_RECHECK_DELAY_MS = 100;
/**
 * 退出清理「最后使用者」判定后的延迟复查窗口（毫秒）：吸收跨窗口 globalState 镜像
 * 同步延迟（B 刚登记、A 镜像尚未收到广播的短暂窗口）。400ms + 现有 stopChild 收尾
 * ~3.2s ≈ 3.6s，仍在 deactivate 5s 硬预算内。
 */
const EXIT_RECHECK_DELAY_MS = 400;

/** 默认持久日志出口：console.log（扩展宿主环境落入 exthost 日志文件，窗口关闭后可查） */
const defaultConsoleLog = (line: string): void => { console.log(line); };

/** 默认外部进程控制原语（process.ts 的真实实现）；deps 未注入时使用。单测注入假实现避免触碰真实进程 */
const defaultExternalProcess = {
  isAlive: (pid: number): boolean => isProcessAlive(pid),
  stop: (pid: number): Promise<void> => stopExternalProcess(pid),
};

/** 默认端口监听进程解析（process.ts 的真实实现）；单测注入假实现避免触碰真实进程 */
const defaultFindListenerPid = (host: string, port: number): number | null =>
  findListenerPid(host, port);

/**
 * 规范化 DSH 服务 authority（host:port），用作共享租约的隔离键：IPv6 字面量加方括号，
 * 避免 `::1:3080` 之类的歧义（`[::1]:3080`）。同一端口多窗口共享计数；不同端口互不影响。
 */
function leaseAuthorityOf(host: string, port: number): string {
  const h = host.trim();
  const wrapped = h.includes(':') && !(h.startsWith('[') && h.endsWith(']')) ? `[${h}]` : h;
  return `${wrapped}:${port}`;
}

/** resolvePortConflict 的内部结果（manager 私有流转，不对外） */
export type PortConflictResolution =
  | { outcome: 'reused' }    // 已以用户令牌复用进入 ready
  | { outcome: 'retry' }     // 调用方完整重跑探测决策
  | { outcome: 'fallback' }  // 调用方走「自动换端口」回退
  | { outcome: 'stopped' }   // 决策等待期间被叫停：保持 stop() 已设置的 idle
  | { outcome: 'abandoned' }; // 用户放弃（取消弹窗）：会话级记住，不再探测/弹窗

export class ServiceManager {
  private snapshot: ServiceSnapshot = { state: 'idle', url: null, embedUrl: null, error: null, owned: false };
  private listeners = new Set<(s: ServiceSnapshot) => void>();
  /** 进行中的启动/重启流程（防并发，幂等复用） */
  private op: Promise<ServiceSnapshot> | null = null;
  /** 停止请求标志：启动流程进行中也要立即停掉已 spawn 的子进程 */
  private stopRequested = false;
  /** 插件自己启动的子进程（复用外部服务时为 null） */
  private child: ChildProcessLike | null = null;
  /** 旧版 dsh 不支持 --no-open：本次会话检测到后置 true，后续启动一律去掉该参数 */
  private noOpenDisabled = false;
  /** 最近一次启动子进程的 stderr 缓冲（有界，用于识别 "unknown option '--no-open'" 崩溃根因） */
  private childStderr = '';
  /** 最近一次启动子进程的 stdout 缓冲（有界，用于解析 "dsh web: ...?token=..." 启动行） */
  private childStdout = '';
  /** 当前子进程的访问令牌（新版 dsh 每次启动动态生成，从 stdout 启动行解析）。
   * 令牌与进程绑定：子进程退出/重启/停止后必须清空，否则用旧令牌探测新进程会误判。
   */
  private authToken: string | null = null;
  /**
   * 复用外来实例的会话 Cookie（无令牌场景）：探测/代理注入均使用；
   * 由持久化存储加载并经探测验证后生效，随服务停止/目标变化清空（存储中的凭据另行管理）。
   */
  private sessionCookie: string | null = null;
  /** 面板嵌入代理（仅新版 dsh 有令牌时存在；随服务停止/重启销毁） */
  private proxy: DshProxyLike | null = null;
  /** 代理对应的令牌（重建判据：令牌/端口变化时重启代理并重新交换） */
  private proxyKey: string | null = null;
  /** 当前代理绑定的访问令牌（setToken 热更新时同步刷新；Cookie 复用代理为 null） */
  private proxyToken: string | null = null;
  /**
   * 最近一次 stopProxy 的原因与对应代次：disconnectEmbed 主动断开允许「就绪但无代理」，
   * 其余取消原因不得在凭据非空时无代理就绪（应置可重试失败快照）。
   */
  private proxyStopKind: 'disconnect' | 'other' | null = null;
  private proxyStopGeneration = -1;
  /**
   * 代理代次：stopProxy 每次递增；ensureProxy 在 await proxy.start() 前记录，
   * 完成时代次已变（期间被 stopProxy/新一轮重建接管）则丢弃本次实例并停止它，
   * 消除 ensureProxy 与 stopProxy 的竞态（否则慢启动的代理会在 stop 之后被挂回 this.proxy）。
   */
  private proxyGeneration = 0;
  /** ensureProxy 单飞（同一 key 与代次的并发调用复用同一 Promise） */
  private proxyEnsureInFlight: { key: string; promise: Promise<ProxyEnsureResult> } | null = null;
  /** 最近一次成功持久化的会话 Cookie（按 authority 记忆，回调重复通知时去重防循环写盘） */
  private lastPersistedCookie: { authority: string; cookie: string } | null = null;
  /** 会话 Cookie 持久化代次：同 authority 每次 save/clear 递增，旧 save 晚返回不得覆盖新 cookie */
  private cookiePersistGens = new Map<string, number>();
  /** 会话 Cookie 持久化串行队列：同 authority 的 save/clear 依次执行（clear 排在在飞 save 之后） */
  private cookiePersistTails = new Map<string, Promise<void>>();
  /** ensureProxy 退避等待的定时器/唤醒回调与剩余时长（stopProxy/取消时清理，保证不复活） */
  private proxyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private proxyRetryWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private proxyRetryFinish: ((completed: boolean) => void) | null = null;
  private proxyRetryRemainingMs = 0;
  private proxyRetryStartedAt = 0;
  /** 最近一次 ensureProxy 周期的尝试次数与最近错误（诊断用） */
  private proxyRetryAttempts = 0;
  private proxyLastError: string | null = null;
  /** deadline 到期错误/占位日志只打一次 */
  private proxyDeadlineLogged = false;
  /** 探针已显示 DSH 就绪（dsh / dsh-unauthenticated）：未就绪前不启动连续长耗时 exchange 重试 */
  private dshProbeReady = false;
  /** 已捕获令牌但探针尚未显示 DSH 就绪：暂存触发意图，待探针就绪事件启动 ensureProxy */
  private pendingProxyTrigger = false;
  /** 配置中设定的原始端口（不含运行时 fallback），reconfigure 用来判定端口是否真正变更 */
  private originalPort: number;
  private disposed = false;
  /** 手动重连有界等待中的轮询定时器与唤醒回调（dispose 时清理并提前唤醒，避免悬挂等待） */
  private reconnectWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectWaitResolve: (() => void) | null = null;
  /**
   * 退出移交标志：releaseOnExit 判定「仍有其他窗口在使用（移交）」或「stopOnExit=false
   * 服务留守」时置位，父进程 exit 钩子据此跳过兜底杀子进程（最后一次 spawn 时复位，
   * 新一轮子进程生命周期重新决策）。
   */
  private skipExitKill = false;
  /** 用户放弃端口冲突弹窗后会话级记忆（host:port 匹配时短路探测，不再弹窗）；
   *  restart() / clearConflictAbandoned()（面板重连、重试）/ reconfigure 目标变更时清除；
   *  ensureRunning 不得清除（否则记忆被绕过、重新弹窗）。 */
  private conflictAbandoned: { host: string; port: number } | null = null;
  /** 短路守卫日志去重：已为当前 conflictAbandoned 打过日志后置位，避免 ensureRunning 反复命中时刷屏 */
  private conflictAbandonLogged = false;
  /** 本次会话已自动尝试过的 lastToken 值（防「存储清除失败 → 同 token 反复自动重试」死循环） */
  private lastTokenTried = new Set<string>();
  /** 本进程上次写入 lastToken 的值（幂等镜像：相同值不重复写盘，避免 stdout 捕获 + 就绪两处各写一次） */
  private lastTokenSaved: string | null = null;
  /** rememberLaunchToken=false 时是否已执行过一次 clear（避免每次进入阶梯都重复清除） */
  private lastTokenCleanupDone = false;
  /**
   * 共享使用迹象（F5 守卫）：本会话 registerSelf 成功过、或 pruneDeadUsers 快照曾见过
   * 其他存活使用者。置位后 exit 钩子在 skipExitKill=false 时也跳过兜底杀——退出清理
   * 被打断（deactivate 5s 超时等）时宁可留下孤儿进程（后续窗口按死 pid 过滤 / owner
   * 记录失效清理自愈），绝不误杀其他窗口正在使用的共享服务。
   */
  private sharedUseSignaled = false;
  /** 本窗口唯一身份（租约登记/计数用；管理器实例生命周期内稳定，不依赖 process.pid） */
  private readonly selfId: string;
  /** 租约首次登记时间（同一实例重复 ready 保持不变；注销后重新登记重置） */
  private leaseStartedAt: number | null = null;
  /** 租约心跳定时器（unref，不阻塞进程/测试退出） */
  private leaseHeartbeatTimer: NodeJS.Timeout | null = null;
  /** 父进程退出时杀掉子进程，防止僵尸（stopOnExit=false 时移除）；按使用者注册表移交后跳过 */
  private parentExitHook = (): void => {
    this.exitKillDecision('process-exit');
  };

  /**
   * exit 钩子的兜底杀决策（同步，不得抛出）：
   * - skipExitKill=true（退出清理已按注册表移交/保守不杀）→ 跳过；
   * - sharedUseSignaled=true（本会话有共享使用迹象）→ 跳过（宁留孤儿不误杀共享服务）；
   * - 无存活子进程引用 → 无需执行；
   * - 其余（退出清理未完成或未运行、无共享迹象）→ SIGKILL 兜底杀防僵尸。
   * 所有分支同步落持久日志（exthost），事后可判别兜底杀是否发生及原因。
   */
  private exitKillDecision(reason: string): void {
    const authority = `${this.opts.host}:${this.opts.port}`;
    const child = this.child;
    const pid = child?.pid;
    if (this.skipExitKill) {
      this.persistLog(`[exit-hook] ${authority} 跳过兜底杀（原因=${reason}）：skipExitKill=true（退出清理已按使用者注册表移交或保守不杀）`);
      return;
    }
    if (this.sharedUseSignaled) {
      this.persistLog(`[exit-hook] ${authority} 跳过兜底杀（原因=${reason}）：本会话存在共享使用迹象（登记成功/曾见其他使用者，child pid=${pid ?? '无'}），宁留孤儿不误杀共享服务`);
      return;
    }
    if (!pid || !child) {
      this.persistLog(`[exit-hook] ${authority} 兜底杀无需执行（原因=${reason}）：无存活子进程引用（skipExitKill=false）`);
      return;
    }
    this.persistLog(`[exit-hook] ${authority} 执行兜底杀 pid=${pid}（原因=${reason}，skipExitKill=false 且无共享使用迹象：退出清理未完成或未运行，防僵尸进程）`);
    try {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* 非 Unix 或进程组已退出 */ }
      child.kill('SIGKILL');
    } catch {
      /* 进程可能已退出，忽略 */
    }
  }

  /**
   * （单测专用）直接执行 exit 钩子决策：生产路径由 process 'exit' 事件触发，单测无法
   * 安全模拟进程退出（会波及同进程内其他 manager 的钩子），经此入口直测兜底杀/跳过
   * 逻辑。不真正退出进程。
   */
  runExitHookDecision(): void {
    this.exitKillDecision('test');
  }

  constructor(private opts: ManagerOptions, private deps: ManagerDeps) {
    // externalToken 空串/纯空白 = 未配置（VS Code 设置默认 ''，归一化后仍为 ''）：
    // 统一归一化为 undefined。否则空串会流入探测（'' ?? undefined 仍为 ''），
    // 使 detect 的「无令牌 401 → dsh-unauthenticated」判据被破坏，疑似 dsh 实例
    // 被误判 foreign → 静默换端口、不弹三选一（真实环境未配置时必现）。
    if (opts.externalToken !== undefined && opts.externalToken.trim() === '') {
      this.opts = { ...opts, externalToken: undefined };
    }
    this.originalPort = opts.port;
    this.selfId = deps.selfId ?? randomUUID();
    process.once('exit', this.parentExitHook);
  }

  /** 当前时钟（毫秒；单测可注入控制心跳/TTL） */
  private now(): number {
    return this.deps.clock ? this.deps.clock() : Date.now();
  }

  /** 本窗口扩展宿主 pid（owner/停止进程语义；窗口计数请用 selfId） */
  private selfPidValue(): number {
    return this.deps.selfPid ?? process.pid;
  }

  /** 本窗口当前实际连接的 DSH 服务 authority（opts.port 已含运行时 fallback；租约隔离键） */
  private leaseAuthority(): string {
    return leaseAuthorityOf(this.opts.host, this.opts.port);
  }

  /** 当前状态快照（副本，防外部篡改） */
  getSnapshot(): ServiceSnapshot {
    return { ...this.snapshot };
  }

  /** releaseOnExit 是否已置退出移交标志（exit 钩子将跳过兜底杀进程；退出流程/测试确认用） */
  isExitKillSkipped(): boolean {
    return this.skipExitKill;
  }

  /** 本会话是否出现过共享使用迹象（登记成功/曾见其他存活使用者）——F5 exit 钩子守卫的判据（测试确认用） */
  isSharedUseSignaled(): boolean {
    return this.sharedUseSignaled;
  }

  /** 获取当前会话 Cookie（复用外来实例场景；供 bridge API 等需要鉴权的请求使用） */
  getSessionCookie(): string | null {
    return this.sessionCookie;
  }

  /**
   * 关键分支持久日志：deps.log（OutputChannel，随窗口销毁）之外同步再落一份到
   * consoleLog（默认 console.log → exthost 持久日志，窗口关闭后仍可查，带
   * [dsh-vscode] 前缀便于 grep）。供退出路径事后排障；任何出口失败都不影响主流程。
   */
  private persistLog(line: string): void {
    try { this.deps.log(line); } catch { /* OutputChannel 可能已销毁 */ }
    try { (this.deps.consoleLog ?? defaultConsoleLog)(`[dsh-vscode] ${line}`); } catch { /* 日志出口失败不传播 */ }
  }

  /** 当前目标地址（面板生成 CSP frame-src 用） */
  getTarget(): { host: string; port: number } {
    return { host: this.opts.host, port: this.opts.port };
  }

  /** 订阅状态变化，返回退订函数 */
  onChange(cb: (s: ServiceSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** 更新内部状态并广播 */
  private set(partial: Partial<ServiceSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...partial };
    for (const cb of this.listeners) cb(this.getSnapshot());
  }

  /** 网页地址（新版 dsh 需要携带进程访问令牌；未解析到令牌时回退裸地址兼容旧版） */
  private url(): string {
    const base = `http://${this.opts.host}:${this.opts.port}/`;
    return this.authToken ? `${base}?token=${encodeURIComponent(this.authToken)}` : base;
  }

  /** 确保服务就绪：复用已有 / 自动启动（幂等：并发调用共享同一次流程） */
  ensureRunning(): Promise<ServiceSnapshot> {
    if (this.op) {
      this.deps.log('[process] ensureRunning 与进行中的操作合并：复用同一启动流程');
      return this.op;
    }
    if (this.snapshot.state === 'ready') return Promise.resolve(this.getSnapshot());
    this.stopRequested = false; // 新一轮启动流程重置停止标志
    this.op = this.doStart().finally(() => {
      this.op = null;
    });
    return this.op;
  }

  /** 重启：停掉自己启动的服务后重新走启动流程 */
  restart(): Promise<ServiceSnapshot> {
    if (this.op) {
      this.deps.log('[process] restart 与进行中的操作合并：等待当前流程结束后再点击可生效');
      return this.op;
    }
    this.stopRequested = false; // 新一轮启动流程重置停止标志
    this.conflictAbandoned = null; // 用户显式操作：清除放弃记忆，允许重新探测
    this.conflictAbandonLogged = false;
    this.lastTokenTried.clear(); // 重启允许重新尝试令牌
    this.op = (async () => {
      await this.stopOwned();
      return this.doStart();
    })().finally(() => {
      this.op = null;
    });
    return this.op;
  }

  /**
   * 手动「重新连接/重试」：不因 state==='ready' 短路，强制重新探测当前目标。
   * - 预探测结果会传入 doStart 复用（不再二次探测，避免两次探测结果漂移导致冲突）；
   * - 目标仍存活（'dsh'）→ 复用（保留自有子进程的 owned 归属），doStart 内重建/复用代理；
   * - 探测非 dsh 但本窗口自启子进程仍存活（child exit 事件未触发）→ 不杀不重启：
   *   短间隔复探确认，仍非 dsh 则保留进程与当前状态（判死只以 child exit 为准，
   *   高负载下探测超时绝不误杀仍存活的共享服务）；子进程真正退出由 exit 监听清 child，
   *   届时再次 reconnect 才走 doStart 重新 spawn。
   * - 探测非 dsh 且无自启子进程 → 由 doStart 完整重跑探测/复用/冲突决策/重新 spawn。
   * 这是用户显式操作：清除端口冲突放弃记忆与令牌重试记录（与 restart 对齐）。
   */
  reconnect(): Promise<ServiceSnapshot> {
    if (this.op) {
      this.deps.log('[process] reconnect 与进行中的操作合并：等待当前流程结束后再点击可生效');
      return this.op;
    }
    this.stopRequested = false; // 新一轮流程重置停止标志
    this.conflictAbandoned = null; // 用户显式操作：清除放弃记忆，允许重新探测
    this.conflictAbandonLogged = false;
    this.lastTokenTried.clear(); // 手动重连允许重新尝试令牌
    this.op = (async () => {
      const probe = await this.probeTarget();
      this.deps.log(`[process] 手动重连探测 ${this.opts.host}:${this.opts.port} → ${probe}`);
      if (this.stopRequested) return this.getSnapshot();
      if (probe !== 'dsh' && this.child) {
        if (this.snapshot.state === 'ready') {
          // 运行期已就绪：单次探测 down 可能是高负载瞬时抖动，不得据此杀进程。
          // 短间隔复探一次；期间若子进程退出（child 被清空）再交由 doStart 重启。
          this.deps.log(`[process] 手动重连探测为 ${probe} 但自启子进程仍存活，${RECONNECT_RECHECK_DELAY_MS}ms 后复探确认（不杀进程）`);
          await new Promise((r) => setTimeout(r, RECONNECT_RECHECK_DELAY_MS));
          if (this.stopRequested) return this.getSnapshot();
          if (this.child) {
            const recheck = await this.probeTarget();
            this.deps.log(`[process] 手动重连复探 ${this.opts.host}:${this.opts.port} → ${recheck}`);
            if (this.stopRequested) return this.getSnapshot();
            if (recheck !== 'dsh' && this.child) {
              this.deps.log(`[process] 复探仍为 ${recheck} 但自启子进程仍存活：保留进程与当前状态，不杀不重启`);
              return this.getSnapshot();
            }
            // 复探确认 dsh → 复用该结果；仍非 dsh 说明子进程已退出 → 重新探测后走完整启动流程
            return recheck === 'dsh' ? this.doStart(0, recheck) : this.doStart();
          }
          // 复探间隔内子进程已退出（exit 监听已清 child）：重新探测后进入 doStart 重新 spawn
          return this.doStart();
        }
        // 仅当子进程确实已成功 spawn 且状态属于启动中/启动超时等可等待情形，才做有界等待；
        // spawn 类失败（pid 缺失/err.dshNotFound/err.spawnEinval/err.nodeNotFound）不得空等预算，
        // 直接停止清理后快速重试 doStart（保留错误语义并尽快恢复）。
        if (!this.canWaitForOwnedChildReady()) {
          this.deps.log('[process] 手动重连：子进程未成功启动（spawn 类失败），不空等等待预算，直接清理后重启');
          await this.stopOwned();
          if (this.stopRequested) return this.getSnapshot();
          return this.doStart();
        }
        // 子进程仍在但尚未就绪（启动中/启动超时 failed 等）：复用该子进程有界轮询等待就绪，
        // 不再 100ms 单次复探后原地返回（否则冷启动慢会永久卡死）。
        return this.waitForOwnedChildReady();
      }
      return this.doStart(0, probe);
    })().finally(() => {
      this.op = null;
    });
    return this.op;
  }

  /**
   * 自启子进程仍存活但尚未就绪时，手动重连的有界等待：
   * - 每次探测使用启动阶段宽限超时（默认 8s），间隔 pollMs；
   * - 等待预算默认 120s（可通过 deps.reconnectWaitTimeoutMs 覆盖）；
   * - 命中 dsh → 复用该结果进入 doStart 收尾（不重复 spawn）；
   * - 子进程退出 → 交由 doStart 走完整启动/复用流程；
   * - 预算耗尽仍未就绪 → 停止旧子进程后 doStart 重启，打破「child 存活 + 永久 down」死锁。
   */
  private canWaitForOwnedChildReady(): boolean {
    if (!this.child || this.child.pid === undefined || this.child.pid === null) return false;
    const err = this.snapshot.error;
    return err !== 'err.dshNotFound' && err !== 'err.spawnEinval' && err !== 'err.nodeNotFound';
  }

  private async waitForOwnedChildReady(): Promise<ServiceSnapshot> {
    const budgetMs = this.deps.reconnectWaitTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const deadline = Date.now() + budgetMs;
    let lastResult: ProbeResult = 'down';
    this.deps.log(`[process] 手动重连：自启子进程仍存活但未就绪，开始有界等待（预算 ${budgetMs}ms，单次探测超时 ${this.startupProbeTimeout()}ms，轮询 ${this.opts.pollMs}ms）`);
    this.set({ state: 'waiting', error: null });
    let pollAttempt = 0;
    for (;;) {
      if (this.disposed) return this.getSnapshot();
      if (this.stopRequested) return this.getSnapshot();
      if (!this.child) {
        this.deps.log('[process] 等待就绪期间自启子进程已退出，转入完整启动流程');
        return this.doStart();
      }
      // 预算截止判断放在每次探测之前，避免探测超时额外超出等待预算过多
      if (Date.now() >= deadline) {
        this.deps.log(`[process] 自启子进程等待就绪超预算（${budgetMs}ms，最后探测 ${lastResult}）：停止旧子进程并重启`);
        await this.stopOwned();
        if (this.disposed) return this.getSnapshot();
        if (this.stopRequested) return this.getSnapshot();
        return this.doStart();
      }
      lastResult = await this.probeTarget(this.startupProbeTimeout());
      this.deps.log(`[process] 等待子进程就绪探测 ${this.opts.host}:${this.opts.port} → ${lastResult}`);
      this.onProbeReadyObserved(lastResult);
      if (this.disposed) return this.getSnapshot();
      if (this.stopRequested) return this.getSnapshot();
      if (lastResult === 'dsh') {
        return this.doStart(0, lastResult);
      }
      if (!this.child) {
        this.deps.log('[process] 探测期间自启子进程已退出，转入完整启动流程');
        return this.doStart();
      }
      if (Date.now() >= deadline) {
        this.deps.log(`[process] 自启子进程等待就绪超预算（${budgetMs}ms，最后探测 ${lastResult}）：停止旧子进程并重启`);
        await this.stopOwned();
        if (this.disposed) return this.getSnapshot();
        if (this.stopRequested) return this.getSnapshot();
        return this.doStart();
      }
      const waitMs = Math.min(this.startupProbePollDelay(pollAttempt), Math.max(0, deadline - Date.now()));
      pollAttempt += 1;
      if (waitMs <= 0) continue;
      await new Promise<void>((resolve) => {
        this.reconnectWaitResolve = resolve;
        this.reconnectWaitTimer = setTimeout(() => {
          this.reconnectWaitTimer = null;
          this.reconnectWaitResolve = null;
          resolve();
        }, waitMs);
        this.reconnectWaitTimer.unref?.();
      });
    }
  }

  /**
   * 启动期探测轮询延迟（指数退避）：保留 pollMs 作为基础间隔，避免固定 500ms 高频探测；
   * 默认上限 max(pollMs, min(2000, pollMs*16))，单测注入更小 pollMs 时上限随比例缩放。
   */
  private startupProbePollDelay(attempt: number): number {
    return computeStartupProbePollDelay(attempt, this.opts.pollMs, this.opts.probeBackoffMaxMs);
  }

  /** 探针显示 DSH 就绪（dsh / dsh-unauthenticated）：唤醒退避中的 ensureProxy 并补触发暂存请求 */
  private onProbeReadyObserved(result: ProbeResult): void {
    if (result !== 'dsh' && result !== 'dsh-unauthenticated') return;
    this.dshProbeReady = true;
    this.wakeProxyRetry();
    const hasCredentials = this.authToken !== null || this.sessionCookie !== null;
    if (!hasCredentials) return;
    const stateAllowsTrigger = this.snapshot.state === 'waiting' || this.snapshot.state === 'ready';
    if (this.pendingProxyTrigger || stateAllowsTrigger) {
      this.pendingProxyTrigger = false;
      void this.ensureProxy()
        .then(() => {
          if (this.snapshot.state === 'ready') {
            this.set({ url: this.url(), embedUrl: this.proxy?.url ?? null });
          }
        })
        .catch((err) => this.deps.log(`[proxy] 探针触发代理就绪失败: ${String(err)}`));
    }
  }

  /**
   * 对当前目标做一次带凭据的探测：
   * 自启实例令牌优先，其次 externalToken；无令牌时带上已生效的会话 Cookie（Cookie 复用实例，
   * 否则会被判 dsh-unauthenticated 而错走冲突决策）。
   */
  private async probeTarget(timeoutMs: number = this.opts.timeoutMs): Promise<ProbeResult> {
    const token = this.authToken ?? this.opts.externalToken ?? undefined;
    const cookie = token ? undefined : this.sessionCookie ?? undefined;
    return this.deps.probeService(this.opts.host, this.opts.port, timeoutMs, token, cookie);
  }

  /** 启动阶段探测超时：冷启动/重启窗口放宽，运行期沿用 opts.timeoutMs（快速失败） */
  private startupProbeTimeout(): number {
    const v = this.opts.startupProbeTimeoutMs;
    return v !== undefined && v > 0 ? v : DEFAULT_STARTUP_PROBE_TIMEOUT_MS;
  }

  /**
   * 初始探测为 foreign 时、回退换端口前的短间隔复探确认。
   * 启动中的 DSH（带令牌探测收到无 dsh 标记的 401）与端口被真实占用在探测结果上同为
   * foreign；若不复探，正在启动的 DSH 会被误判为占用而触发无谓的换端口。
   * 复探确认到 dsh/dsh-unauthenticated 以外的结果（down/仍 foreign）返回 null，
   * 调用方按原语义继续（后者才真正走换端口）。被人为叫停同样返回 null。
   */
  private async confirmForeignBeforeFallback(): Promise<ProbeResult | null> {
    const attempts = this.deps.foreignRecheckAttempts ?? DEFAULT_FOREIGN_RECHECK_ATTEMPTS;
    if (attempts <= 0) return null;
    const delayMs = this.deps.foreignRecheckDelayMs ?? DEFAULT_FOREIGN_RECHECK_DELAY_MS;
    for (let i = 1; i <= attempts; i++) {
      if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      if (this.stopRequested) return null;
      const result = await this.probeTarget(this.startupProbeTimeout());
      this.deps.log(`[process] 初始探测 foreign，回退前复探（${i}/${attempts}）${this.opts.host}:${this.opts.port} → ${result}`);
      if (result !== 'foreign') return result;
    }
    return null;
  }

  /** 清除端口冲突放弃记忆（面板重连 / 显式重试时调用） */
  clearConflictAbandoned(): void {
    this.conflictAbandoned = null;
    this.conflictAbandonLogged = false;
    this.lastTokenTried.clear(); // 清除放弃记忆时允许重新尝试令牌
  }

  /**
   * 停止：仅停止插件自己启动的服务；启动流程进行中也会立即停掉已 spawn 的子进程。
   * 复用窗口的「强制停止共享服务」请走 stopSharedService()（由命令层调用）——
   * stop() 保持纯脱钩语义，绝不弹窗（deactivate/窗口关闭等程序化路径依赖这一点）。
   */
  async stop(): Promise<void> {
    // 首条同步置位：并发 enterReady 的 publishOwnerPid/registerSelf await 期间也能立即感知停止
    this.stopRequested = true;
    await this.pruneDeadUsers();
    if (this.child) {
      await this.stopOwned();
    } else {
      await this.detachReused();
    }
  }

  /**
   * 复用的外来实例（含 Cookie 会话）脱钩：清内存引用/代理并回 idle，注销使用者登记。
   * 持久化凭据（Cookie / owner 记录）保留——实例仍在运行，凭据下次启动验证后仍可复用。
   * stop() 的非 owned 分支与 stopSharedService() 的强停收尾共用。
   */
  private async detachReused(): Promise<void> {
    await this.unregisterSelf(); // 停止使用：从使用者注册表注销本窗口
    this.sessionCookie = null;
    this.dshProbeReady = false;
    this.pendingProxyTrigger = false;
    await this.stopProxy(); // 复用外部服务也可能有代理（理论罕见，防泄漏）
    this.set({ state: 'idle', url: null, embedUrl: null, owned: false, error: null });
  }

  /**
   * 「停止服务」的共享服务语义（**仅由命令层调用**；deactivate/程序化 stop 仍走 stop()）。
   * 复用窗口（ready 且 owned=false）点 Stop Service 时先查跨窗口 owner 记录：
   * - 记录存在且 pid 存活 → 该 pid 作为强停目标（来源 owner）；
   * - 无记录 / 记录 pid 已死 → 清理失效记录（若有），再按端口解析 LISTENING 进程 pid
   *   （来源 listener；查询失败/无结果/多结果 → 无 pid 模式）；
   * - 无论是否定位到 pid，只要仍连着活的共享服务就经 deps.askStopReused 弹窗决策
   *   （无 pid 时回调只应提供「仅断开 / 取消」并说明无法强停）：
   *   cancel=保持连接不动；detach=仅断开本窗口；force-stop（回调内已完成二次确认）=
   *   先复检目标 pid 存活（弹窗期间可能已退出）→ SIGTERM→宽限→SIGKILL 单 pid 强停
   *   （不碰进程组：外部进程组不归本扩展管理）→ 清 owner 记录 → 照常脱钩。
   *   失效的旧记录 pid 绝不参与 kill；只有「存活记录 pid / 端口确认的监听 pid」可被强停。
   *   owner 窗口侧由子进程 exit 监听自动感知（handleUnexpectedExit）并清理自身状态与记录。
   * 强停失败（EPERM 等）→ 'kill-failed'：本窗口仍脱钩，owner 记录保留（服务可能仍在运行）。
   */
  async stopSharedService(): Promise<SharedStopOutcome> {
    await this.pruneDeadUsers();
    // 防御：与命令层快照竞态（决策期间自启流程意外完成等），有自有子进程按自有停止处理
    if (this.child) {
      await this.stopOwned();
      return 'detach';
    }
    const ext = this.deps.externalProcess ?? defaultExternalProcess;
    const authority = `${this.opts.host}:${this.opts.port}`;
    const recorded = await this.readSharedOwner();
    let pid: number | null = null;
    let pidSource: SharedStopPidSource = 'none';
    let ownerRecordStale = false;
    if (recorded !== null) {
      if (ext.isAlive(recorded.pid)) {
        pid = recorded.pid;
        pidSource = 'owner';
      } else {
        ownerRecordStale = true;
        // 失效记录先行清理：绝不作为 kill 目标，也不留给后续窗口误用
        this.deps.log(`[stop] owner 记录进程 pid=${recorded.pid} 已不存在（${authority}），清除失效记录并尝试按端口定位监听进程`);
        await this.clearOwnerPidIfMine(recorded.pid);
      }
    }
    if (pid === null) {
      const listener = await this.resolveListenerPid();
      if (listener !== null) {
        pid = listener;
        pidSource = 'listener';
        this.deps.log(`[stop] 按端口定位到 ${authority} 的监听进程 pid=${listener}，作为强停候选`);
      } else if (recorded === null) {
        this.deps.log(`[stop] ${authority} 无跨窗口 owner 记录（终端/旧版本扩展启动），且未能按端口定位监听进程`);
      } else {
        this.deps.log(`[stop] ${authority} 的 owner 记录已失效，且未能按端口定位监听进程（查询失败或无/多个结果）`);
      }
    }
    const ask = this.deps.askStopReused;
    if (!ask) {
      // 未注入决策回调（旧装配/单测兜底）：维持旧行为直接脱钩
      this.deps.log('[stop] 未注入共享服务停止决策回调（旧装配），仅断开本窗口');
      await this.detachReused();
      if (ownerRecordStale) return 'gone';
      return recorded === null ? 'no-record' : 'detach';
    }
    this.deps.log(
      `[stop] ${authority} 弹出停止方式决策（pid=${pid ?? '未定位'}，来源=${pidSource}，owner 记录失效=${ownerRecordStale}）`,
    );
    const decision = await ask({
      host: this.opts.host,
      port: this.opts.port,
      authority,
      pid,
      pidSource,
      ownerRecordStale,
    });
    if (decision === 'cancel') {
      this.deps.log(`[stop] 用户取消：保持与 ${authority} 的连接`);
      return 'cancel';
    }
    if (decision === 'detach') {
      this.deps.log(`[stop] 用户选择仅断开本窗口（${authority} 上的服务继续运行）`);
      await this.detachReused();
      return 'detach';
    }
    // force-stop：回调内已通过二次确认；无 pid 时无法执行（回调本不应提供该选项，防御处理）
    if (pid === null) {
      this.deps.log(`[stop] 无法定位 ${authority} 上的监听进程，不能强停，仅断开本窗口`);
      await this.detachReused();
      return 'no-pid';
    }
    // 执行前复检 pid（弹窗期间进程可能已退出）
    if (!ext.isAlive(pid)) {
      this.deps.log(`[stop] 强停前发现 pid=${pid} 已不存在（${authority}，弹窗期间退出），清除记录并仅断开本窗口`);
      if (pidSource === 'owner') await this.clearOwnerPidIfMine(pid);
      await this.detachReused();
      return 'gone';
    }
    this.set({ state: 'stopping' });
    try {
      await ext.stop(pid);
      this.deps.log(`[stop] 已强制终止共享 DSH 服务进程 pid=${pid}（${authority}，来源=${pidSource}）`);
    } catch (err) {
      this.deps.log(`[stop] 强制终止 pid=${pid} 失败: ${String(err)}`);
      await this.detachReused();
      return 'kill-failed';
    }
    await this.clearOwnerPidIfMine(pid); // 强停成功清记录（owner 窗口侧的 exit 清理同样会清，幂等）
    await this.detachReused();
    return 'force-killed';
  }

  /**
   * 按端口解析当前 LISTENING 进程 pid（owner 记录缺失/失效时的强停候选）。
   * 依赖注入优先；任何异常/非法值一律降级为 null（不抛崩、不猜 pid）。
   */
  private async resolveListenerPid(): Promise<number | null> {
    const find = this.deps.findListenerPid ?? defaultFindListenerPid;
    const authority = `${this.opts.host}:${this.opts.port}`;
    try {
      const pid = await find(this.opts.host, this.opts.port);
      if (pid === null || pid === undefined) return null;
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
        this.deps.log(`[stop] 端口监听解析返回非法/危险 pid=${String(pid)}（${authority}），忽略`);
        return null;
      }
      return pid;
    } catch (err) {
      this.deps.log(`[stop] 端口监听进程解析失败（${authority}）: ${String(err)}`);
      return null;
    }
  }

  /**
   * 当前仍在使用该共享服务的**其他窗口** pid 列表。
   * 复用 pruneDeadUsers()（已过滤死 pid、且判定用列表已排除本窗口 selfPid）；返回 null
   * 表示注册表读取失败——调用方必须按「不确定」处理（保守不清任何进程）。
   */
  async countOtherLiveUsers(): Promise<number[] | null> {
    const others = await this.pruneDeadUsers();
    if (others === null) return null;
    if (this.deps.usersLeases) return others; // 租约路径：pruneDeadUsers 已按 selfId + 当前 authority 过滤
    const selfPid = this.selfPidValue();
    // 防御：pruneDeadUsers 已排除自己；万一将来实现变化，此处再过滤一次，避免把
    // 本窗口算成「其他使用者」（否则 owner 点 Stop 会被自己的登记骗出一个弹窗）。
    return others.filter((pid) => pid !== selfPid);
  }

  /**
   * owner 窗口「仅断开本窗口」的移交（**仅由 stopOwnedService 调用**，绝不用于程序化 stop）：
   * 服务继续运行给其他窗口用，本窗口脱钩。与 stop()/stopOwned() 的差别是**一个都不杀**：
   * - 不 kill 子进程（child 引用保留，退出时由 releaseOnExit 按注册表决定去留）；
   * - 置 skipExitKill=true 且 sharedUseSignaled=true（父进程 exit 钩子据此跳过兜底杀——
   *   本窗口退出时其他窗口仍在用该服务，绝不能僵尸兜底把共享服务打掉）；
   * - **保留跨窗口 owner 记录**（其他窗口/最后退出者仍可据此定位并清理该进程）；
   * - 注销本窗口的使用者登记、停代理、回 idle（owned=false）。
   */
  async handoverOwned(): Promise<void> {
    const authority = `${this.opts.host}:${this.opts.port}`;
    // 移交标志：exit 钩子兜底杀必须跳过（此时子进程仍存活且其他窗口在用）
    this.skipExitKill = true;
    this.sharedUseSignaled = true;
    this.sessionCookie = null; // 自启实例不走 Cookie 会话，防御性清空
    await this.stopProxy(); // 面板嵌入代理属本窗口资源：随脱钩销毁
    await this.unregisterSelf(); // 本窗口停止使用：注销使用者登记（其他窗口的登记保留）
    this.persistLog(`[stop] ${authority} owner 窗口选择仅断开本窗口：服务继续运行（子进程 pid=${this.child?.pid ?? '无'} 未终止，owner 记录保留），移交其他使用者`);
    this.set({ state: 'idle', url: null, embedUrl: null, owned: false, error: null });
  }

  /**
   * 「停止服务」的 owner 语义（**仅由命令层 dsh.stop 调用**；deactivate/程序化 stop 仍走
   * stop() 且绝不弹窗）。owner 窗口（ready 且 owned=true）点 Stop Service 时先查使用者
   * 注册表，判断是否还有其他窗口在用这个共享服务：
   * - 无其他存活使用者 → 维持原行为直接停（'no-others'，不弹窗）；
   * - 注册表读取失败（null）→ 无法确认 → **保守移交不杀**（'unknown'）；
   * - 有其他存活使用者 → 经 deps.askStopOwned 弹窗三选一：
   *   cancel=保持连接（'cancel'）；handover=移交（handoverOwned，不杀子进程、保留 owner
   *   记录）；stop（回调内已完成二次确认）=强停（走 stop() → stopOwned 杀子进程并清记录）。
   * 未注入决策回调（旧装配/单测兜底）→ 直接按 handover 兜底：绝不能在无弹窗时误杀其他
   * 窗口正在使用的共享服务。
   */
  async stopOwnedService(): Promise<OwnedStopOutcome> {
    const authority = `${this.opts.host}:${this.opts.port}`;
    const others = await this.countOtherLiveUsers();
    if (others === null) {
      // 注册表读取失败：无法确认是否还有其他使用者 → 宁留孤儿不误杀（与退出清理同语义）
      this.persistLog(`[stop] ${authority} 使用者注册表读取失败：无法确认是否还有其他窗口在用，保守移交（仅断开本窗口，不停止服务）`);
      await this.handoverOwned();
      return 'unknown';
    }
    if (others.length === 0) {
      // 无其他存活使用者：维持原行为（直接停、不弹窗）
      this.deps.log(`[stop] ${authority} 无其他窗口使用该服务，直接停止（不弹窗）`);
      await this.stop();
      return 'no-others';
    }
    const ask = this.deps.askStopOwned;
    if (!ask) {
      // 未注入决策回调（旧装配/单测兜底）：保守移交，绝不误杀其他使用者
      this.persistLog(`[stop] ${authority} 未注入 owner 停止决策回调（旧装配），仍有 ${others.length} 个窗口在使用：保守移交（仅断开本窗口，不停止服务）`);
      await this.handoverOwned();
      return 'handover';
    }
    this.deps.log(`[stop] ${authority} 本窗口（owner）点停止服务，仍有 ${others.length} 个窗口在使用（pid=${others.join(',')}），弹出停止方式决策`);
    const decision = await ask({
      host: this.opts.host,
      port: this.opts.port,
      authority,
      othersCount: others.length,
      pids: others,
    });
    if (decision === 'cancel') {
      this.deps.log(`[stop] 用户取消：保持与 ${authority} 的连接（服务不受影响）`);
      return 'cancel';
    }
    if (decision === 'handover') {
      this.deps.log(`[stop] 用户选择仅断开本窗口（${authority} 上的服务继续运行，交由其他窗口使用）`);
      await this.handoverOwned();
      return 'handover';
    }
    // stop：回调内已通过二次确认 → 强停（stop() 会杀自启子进程并清 owner 记录）
    this.deps.log(`[stop] 用户确认停止 ${authority} 上的 DSH 服务（其他 ${others.length} 个窗口会断开）`);
    await this.stop();
    return 'stopped';
  }

  /**
   * 窗口退出主路径（extension deactivate 调用；须在进程退出前完成，可异步读写 globalState）。
   * 与手动 stopServiceCmd 无关——手动停止仍是立即停止语义，只有「窗口退出」走本协议。
   *
   * cleanup=true（stopOnExit=true，默认）——「最后一个使用该服务的窗口退出才清理」：
   * 1. 未注入注册表（旧装配）→ 维持旧行为 stop()（退出即停自启/启动中的进程）；
   * 2. 注销自己（退出期间 globalState 写入可能被拒——VS Code deactivate 时存储服务
   *    已关闭，属预期；注册表残留由 prune 的 selfPid 过滤与后续窗口死 pid 过滤自愈）；
   * 3. pruneDeadUsers 过滤死 pid 后仍有其他存活使用者 → 移交：不杀、置 skipExitKill、
   *    owner 记录保留（供最后退出者按记录定位 kill）；
   * 4. 注册表读取失败 → 保守不杀（v0.3.12 语义反转：「不确定」不再等于「杀」——宁留
   *    孤儿不误杀共享服务；残留由下次 pruneDeadUsers / owner 记录失效清理自愈）；
   * 5. 自己是最后使用者 → 延迟复查注册表（吸收跨窗口镜像同步延迟）后仍无他人：
   *    自启子进程走 stopOwned（杀子进程 + 顺带清 owner 记录）；复用的他人服务按跨窗口
   *    owner 记录定位 kill 后清记录；复查发现他人 → 改判移交。未就绪且无子进程 →
   *    纯脱钩收尾（绝不触碰他人服务）。
   *
   * cleanup=false（stopOnExit=false）——服务留守（供外部/其他窗口继续使用）：
   * 仅注销自己，不清理、不 kill、不动 owner/其他使用者记录，也不置移交标志
   * （该语义下 exit 钩子本就不在注册状态）。用户此后改回 true 时按上述协议清理。
   */
  async releaseOnExit(cleanup: boolean): Promise<void> {
    const authority = `${this.opts.host}:${this.opts.port}`;
    if (!cleanup) {
      this.persistLog(`[exit] ${authority} stopOnExit=false（服务留守）：仅注销本窗口，不清理`);
      await this.unregisterSelf();
      return;
    }
    if (!this.deps.usersStore && !this.deps.usersLeases) {
      // 旧装配：无注册表无法协调 → 维持旧行为（退出即停自启/启动中的进程）
      this.persistLog(`[exit] ${authority} 未注入使用者注册表（旧装配）：退出清理走旧行为（停本窗口自启/启动中的进程）`);
      await this.stop();
      return;
    }
    // 退出流程不再允许新的启动动作：中断进行中的启动循环轮询（不杀已 spawn 的子进程，
    // 去留由注册表判定），避免退出期间崩溃自愈逻辑再 spawn 新进程成孤儿。
    this.stopRequested = true;
    // 注销自己（退出 = 停止使用）。写回失败属预期（deactivate 期间存储已关闭）：
    // 注册表残留由下方 prune 的 selfPid 过滤与后续窗口的死 pid 过滤自愈。
    await this.unregisterSelf();
    const others = await this.pruneDeadUsers();
    if (others === null) {
      // 注册表读取失败：无法确认是否还有其他使用者 → 保守不杀（v0.3.12 反转旧「不确定即杀」）
      this.skipExitKill = true;
      this.persistLog(`[exit] ${authority} 使用者注册表读取失败：保守不清理（宁留孤儿不误杀共享服务），exit 钩子兜底杀已跳过；残留由后续 prune/owner 记录失效清理自愈`);
      return;
    }
    if (others.length > 0) {
      // 仍有其他窗口在使用该服务：移交——不杀；置标志防 exit 钩子兜底误杀；owner 记录保留
      this.skipExitKill = true;
      this.persistLog(`[exit] ${authority} 仍有 ${others.length} 个窗口在使用该服务（pid=${others.join(',')}）：移交，本窗口退出不清理，等待最后使用者退出时清理`);
      return;
    }
    if (this.child) {
      // 最后使用者 & owner（含未就绪但子进程仍存活的路径——启动/等待中、启动超时
      // failed 等，统一按注册表协调，不再绕过注册表直接 stop 误杀）：
      // 延迟复查（吸收跨窗口 globalState 镜像同步延迟）再清理自启子进程。
      const recheck = await this.recheckUsersAfterDelay(authority);
      if (recheck !== 'alone') return; // 复查见他人 → 移交；读取失败 → 保守不杀（均已置标志并记日志）
      this.persistLog(`[exit] ${authority} 复查后仍无其他使用者，本窗口（owner）退出清理自启服务进程（pid=${this.child.pid}）`);
      await this.stopOwned();
      return;
    }
    if (this.snapshot.state === 'ready') {
      // 复用他人启动的共享服务 + 最后使用者：同样复查后按跨窗口 owner 记录定位清理
      const recheck = await this.recheckUsersAfterDelay(authority);
      if (recheck !== 'alone') return;
      const recorded = await this.readSharedOwner();
      if (recorded === null) {
        this.persistLog(`[exit] ${authority} 无其他使用者且无 owner 记录（终端/外部启动的实例），不在此协议内，不做清理`);
        return;
      }
      const ext = this.deps.externalProcess ?? defaultExternalProcess;
      if (!ext.isAlive(recorded.pid)) {
        this.persistLog(`[exit] ${authority} owner 记录进程 pid=${recorded.pid} 已不存在，清除失效记录（服务已不在，无需清理）`);
        await this.clearOwnerPidIfMine(recorded.pid);
        return;
      }
      this.persistLog(`[exit] ${authority} 复查后仍无其他使用者，本窗口（最后使用者）退出，按 owner 记录清理共享服务进程 pid=${recorded.pid}`);
      try {
        await ext.stop(recorded.pid);
      } catch (err) {
        this.persistLog(`[exit] ${authority} 清理共享服务进程 pid=${recorded.pid} 失败: ${String(err)}（owner 记录保留，服务可能仍在运行）`);
        return;
      }
      await this.clearOwnerPidIfMine(recorded.pid); // 清理成功清记录
      return;
    }
    // 未就绪且无自启子进程（idle/failed/启动失败等）：纯脱钩收尾，不 kill 任何进程
    this.persistLog(`[exit] ${authority} 本窗口未就绪且无自启子进程（state=${this.snapshot.state}）：仅脱钩收尾，不清理任何进程`);
    await this.stop();
  }

  /**
   * 退出清理前的延迟复查：判定「自己是最后使用者」后，等一个短暂窗口（默认 400ms）
   * 再读一次使用者注册表——覆盖「其他窗口刚就绪登记、本窗口的 globalState 内存镜像
   * 尚未收到主进程存储广播」的同步窗口。复查见他人/读取失败都已置 skipExitKill 并记
   * 持久日志；返回 'alone' 才允许执行 kill。exitRecheckDelayMs≤0 时跳过复查（单测时序）。
   */
  private async recheckUsersAfterDelay(authority: string): Promise<'alone' | 'others' | 'unknown'> {
    const delayMs = this.deps.exitRecheckDelayMs ?? EXIT_RECHECK_DELAY_MS;
    if (delayMs <= 0) return 'alone';
    await new Promise((r) => setTimeout(r, delayMs));
    const others = await this.pruneDeadUsers();
    if (others === null) {
      this.skipExitKill = true;
      this.persistLog(`[exit] ${authority} 复查时使用者注册表读取失败：保守不清理（宁留孤儿不误杀共享服务）`);
      return 'unknown';
    }
    if (others.length > 0) {
      this.skipExitKill = true;
      this.persistLog(`[exit] ${authority} 复查发现 ${others.length} 个窗口在使用该服务（pid=${others.join(',')}，首查为镜像同步延迟）：移交，本窗口退出不清理`);
      return 'others';
    }
    return 'alone';
  }

  /**
   * 「断开面板」：仅停止本窗口的面板嵌入代理并清空快照 embedUrl。
   * 这是用户断开嵌入连接的资源侧动作，**绝不**触碰：后端进程（无论 owned 与否）、
   * 子进程所有权（child/owned）、stopOnExit 与父进程退出钩子——
   * 服务状态保持 ready（后端仍在运行，其他窗口/面板不受影响）。
   * 幂等：代理未在运行时为空操作；已就绪的 url/owned 快照字段保持不变。
   */
  async disconnectEmbed(): Promise<void> {
    await this.stopProxy('disconnect');
    if (this.snapshot.embedUrl !== null) {
      // 仅清嵌入地址，状态仍为 ready（与"服务停止"的 idle 语义区分）
      this.set({ embedUrl: null });
    }
  }

  /**
   * 「重新连接面板」：确保面板嵌入代理可用（幂等）。
   * - 代理已在且令牌/目标未变 → 直接复用（空操作）；
   * - 代理被断开/缺失但仍有令牌或会话 Cookie → 重建并重新交换会话；
   * - 无令牌且无 Cookie（旧版 dsh 直连模式）→ 无需代理，空操作；
   * - 服务未就绪 → 空操作（代理由启动流程在就绪时建立，此处交给 ensureRunning 语义）。
   * 服务就绪时同步刷新快照 url/embedUrl 并广播（面板据此恢复 iframe）。
   * 不触碰子进程所有权与退出钩子。
   */
  async ensureEmbed(): Promise<void> {
    const result = await this.ensureProxy();
    if (this.disposed || this.stopRequested) return;
    if (this.snapshot.state === 'ready') {
      this.set({ url: this.url(), embedUrl: result === 'ready' ? this.proxy?.url ?? null : null });
    }
  }

  /** 停掉自启子进程并回到 idle（顺带注销使用者登记；restart 先经此注销、就绪再登记） */
  private async stopOwned(): Promise<void> {
    await this.unregisterSelf(); // 停止使用：从使用者注册表注销本窗口
    this.dshProbeReady = false;
    this.pendingProxyTrigger = false;
    await this.stopProxy(); // 代理随令牌一起销毁
    if (!this.child) {
      this.set({ state: 'idle', url: null, embedUrl: null, owned: false, error: null });
      return;
    }
    this.set({ state: 'stopping' });
    const child = this.child;
    this.child = null;
    this.authToken = null; // 子进程将停止，其访问令牌随之失效
    this.sessionCookie = null; // 自启实例不走 Cookie 会话，防御性清空
    try {
      await this.deps.processRunner.stopChild(child);
    } catch (err) {
      this.deps.log(`[process] 停止子进程失败: ${String(err)}`);
    }
    await this.clearOwnerPidIfMine(child.pid); // 自启进程已停：清跨窗口 owner 记录
    this.set({ state: 'idle', url: null, embedUrl: null, owned: false, error: null });
  }

  /**
   * 进入就绪（所有就绪路径共用的收尾）：广播 ready 快照 →（自启路径）发布跨窗口 owner pid →
   * 登记本窗口为服务使用者（注册表）。不启动周期健康探测——就绪后不再自动断开。
   */
  private async enterReady(owned: boolean, publishChildPid?: number): Promise<boolean> {
    // 取消/退出竞态守卫：stop/dispose 后绝不发布 ready、owner pid 或登记使用者
    if (this.disposed || this.stopRequested) return false;
    this.set({ state: 'ready', url: this.url(), embedUrl: this.proxy?.url ?? null, owned });
    if (publishChildPid !== undefined) {
      await this.publishOwnerPid(publishChildPid);
      if (this.disposed || this.stopRequested) {
        // 发布 await 期间被并发 stop/dispose：立即回收刚写入的 owner 记录，防残留
        await this.clearOwnerPidIfMine(publishChildPid);
        return false;
      }
    }
    if (this.disposed || this.stopRequested) {
      if (publishChildPid !== undefined) await this.clearOwnerPidIfMine(publishChildPid);
      return false;
    }
    await this.registerSelf();
    if (this.disposed || this.stopRequested) {
      // 登记 await 期间被并发 stop/dispose：撤销登记并确保 owner 记录一并清理
      await this.unregisterSelf();
      if (publishChildPid !== undefined) await this.clearOwnerPidIfMine(publishChildPid);
      return false;
    }
    return true;
  }

  /** 代理就绪失败/被取消（非 stop 路径）时置可重试失败快照 */
  private setProxyFailedSnapshot(): ServiceSnapshot {
    const seconds = Math.max(1, Math.round(this.proxyReadyTimeoutMs() / 1000));
    this.set({
      state: 'failed',
      error: 'err.proxyFailed',
      errorVars: { seconds },
      url: null,
      embedUrl: null,
      owned: false,
    });
    return this.getSnapshot();
  }

  /**
   * 就绪前等待代理：仅在 ready/none/（主动 disconnectEmbed 导致的 superseded）才允许继续 ready；
   * 旧轮次被新一轮 ensureProxy（令牌轮换/传输方式变化）取代时跟随当前 in-flight 轮次重查；
   * 凭据非空却无代理（非 disconnectEmbed）置可重试失败快照；stop 路径保持 idle。
   */
  private async ensureProxyForReady(): Promise<ProxyEnsureResult> {
    let result = await this.ensureProxy();
    // 被新一轮 ensureProxy 取代（superseded）或代次切换后暂无代理但仍有新一轮在途：跟随重查
    for (let follow = 0; follow < 5; follow++) {
      if (this.stopRequested) return 'cancelled';
      const hasCredentials = this.authToken !== null || this.sessionCookie !== null;
      const needsFollow = result === 'superseded'
        || ((result === 'ready' || result === 'none') && hasCredentials && !this.proxy && this.proxyEnsureInFlight !== null);
      if (!needsFollow) break;
      const inFlight = this.proxyEnsureInFlight;
      if (!inFlight) break;
      result = await inFlight.promise;
    }
    if (this.stopRequested) return 'cancelled';
    const disconnectedByUser = this.proxyStopKind === 'disconnect'
      && this.proxyStopGeneration === this.proxyGeneration;
    if (result === 'superseded') {
      if (disconnectedByUser) return 'superseded';
      // 凭据非空但代理被非断开原因取消/清空：置可重试失败快照，绝不以无代理状态进入 ready
      if (this.authToken !== null || this.sessionCookie !== null) {
        this.setProxyFailedSnapshot();
        return 'failed';
      }
      if (this.disposed) {
        this.setProxyFailedSnapshot();
        return 'failed';
      }
      return 'cancelled';
    }
    if (result === 'ready' || result === 'none') {
      if ((this.authToken !== null || this.sessionCookie !== null) && !this.proxy) {
        // 凭据非空却无代理（如返回后被 disconnectEmbed 停止）：仅主动断开允许无代理就绪
        if (disconnectedByUser) return 'superseded';
        this.setProxyFailedSnapshot();
        return 'failed';
      }
      return result;
    }
    // 其余（failed/cancelled）：非 stop 路径置可重试失败快照（与旧行为一致；stop 已在上方返回）
    this.setProxyFailedSnapshot();
    return 'failed';
  }

  /**
   * 完整启动流程：探测 → 复用 / 启动 → 等待就绪。
   * 阶段一（探测与冲突决策）以循环组织：「按原流程重试」决策由此完整重跑——
   * 实例可能已消失（down → 原端口自启），仍被占用则重新走 Cookie 复用 → 三选一决策。
   *
   * @param portFallbackRounds 已发生的「崩溃后换端口重启」轮数（递归调用时递增；
   *                            达到上限后不再换端口，直接报启动崩溃，防止死循环）
   * @param initialProbe 调用方（reconnect）已做过的预探测结果：复用为首次探测，
   *                     避免两次探测结果漂移（如预探测 dsh、复探 down 导致无谓重启）
   */
  private async doStart(portFallbackRounds = 0, initialProbe?: ProbeResult): Promise<ServiceSnapshot> {
    if (this.conflictAbandoned
      && this.conflictAbandoned.host === this.opts.host
      && this.conflictAbandoned.port === this.opts.port) {
      if (!this.conflictAbandonLogged) {
        this.deps.log(`[process] 短路守卫：${this.opts.host}:${this.opts.port} 已被用户放弃，跳过探测，面板保持断开`);
        this.conflictAbandonLogged = true;
      }
      this.set({ state: 'idle', url: null, embedUrl: null, owned: false, error: null });
      return this.getSnapshot();    }
    let probe: ProbeResult;
    let pendingProbe: ProbeResult | undefined = initialProbe;
    for (;;) {
      this.set({ state: 'detecting', error: null });
      if (pendingProbe !== undefined) {
        probe = pendingProbe;
        pendingProbe = undefined;
        this.deps.log(`[process] 初始探测 ${this.opts.host}:${this.opts.port} → ${probe}（沿用调用方预探测结果）`);
      } else {
        // 探测令牌：自启子进程解析出的令牌优先；未配置/未解析时用外部令牌（复用终端已启动的实例）；
        // 无令牌时带会话 Cookie（Cookie 复用实例）
        probe = await this.probeTarget(this.startupProbeTimeout());
        this.deps.log(`[process] 初始探测 ${this.opts.host}:${this.opts.port} → ${probe}（令牌：${this.authToken ? '自启实例令牌' : this.opts.externalToken ? 'externalToken' : '无'}）`);
      }
      this.onProbeReadyObserved(probe);
      if (probe === 'foreign' && this.opts.autoStart) {
        // 启动中的 DSH 会短暂表现为 foreign（带令牌探测收到无 dsh 标记的 401）：
        // 回退换端口前短间隔复探确认，命中 dsh/dsh-unauthenticated 则保留当前端口继续处理。
        const confirmed = await this.confirmForeignBeforeFallback();
        if (confirmed !== null) {
          this.deps.log(`[process] 复探确认端口 ${this.opts.port} 上是 ${confirmed}（非真实占用），保留当前端口继续处理`);
          probe = confirmed;
        }
        if (this.stopRequested) return this.getSnapshot();
      }
      if (probe === 'dsh') {
        // 已有服务在跑：直接复用（外部实例需配置 externalToken 才能通过探测；自启实例走等待循环）
        if (this.stopRequested) return this.getSnapshot(); // 探测期间被叫停，不覆盖用户的停止意图
        // 多窗口隔离：准备以共享 Cookie 复用时，若还有 lastLaunchToken，先交换出本窗口
        // 自己的 peer（避免两个窗口共享同一登录 peer 导致后开窗口 mux 409）。
        if (
          this.authToken === null &&
          this.opts.externalToken === undefined &&
          this.sessionCookie !== null &&
          (await this.tryReuseWithLastToken(this.startupProbeTimeout()))
        ) {
          return this.getSnapshot();
        }
        if (this.stopRequested) return this.getSnapshot(); // 令牌探测期间被叫停
        // 保留已验证的内存令牌：宿主重启后 lastToken 阶梯连上时 authToken 已赋值，
        // 此处若用 externalToken 覆盖成 null 会导致 ensureProxy 无凭据跳过 → 401 白屏；
        // externalToken 场景不变（未配置时仍回退 null）
        const token = this.authToken ?? this.opts.externalToken ?? null;
        this.authToken = token;
        if (token) this.sessionCookie = null; // 令牌复用：会话走令牌交换，不再使用旧 Cookie；Cookie 复用则保留供代理预置
        const childBefore = this.child;
        const proxyOutcome = await this.ensureProxyForReady(); // 外部实例同样需要面板嵌入代理（webview 无 Cookie）
        if (proxyOutcome !== 'ready' && proxyOutcome !== 'none' && proxyOutcome !== 'superseded') {
          return this.getSnapshot(); // stop 后保持 idle；失败/退出置 failed，不得继续 ready/登记
        }
        if (this.disposed || this.stopRequested) return this.getSnapshot();
        if (childBefore !== null && this.child !== childBefore) {
          this.set({ state: 'failed', error: 'err.startCrashed' });
          return this.getSnapshot();
        }
        if (proxyOutcome === 'ready' && (this.authToken !== null || this.sessionCookie !== null) && !this.proxy) {
          this.setProxyFailedSnapshot();
          return this.getSnapshot();
        }
        // 手动重连等场景下本窗口自启的子进程可能仍存活：保持 owned=true 并重新发布 owner pid
        const stillOwned = this.child !== null;
        await this.enterReady(stillOwned, stillOwned ? this.child?.pid : undefined);
        return this.getSnapshot();
      }
      if (probe === 'dsh-unauthenticated') {
        // 「疑似 dsh 未认证」（无令牌 401 + dsh 认证提示）：端口上很可能是其他终端/窗口启动的
        // dsh 实例（其令牌只打印在该进程 stdout，插件拿不到）。先尝试用持久化会话 Cookie 复用
        // （owned=false，不杀他人进程）；复用落空则进入强制三选一决策。
        if (this.stopRequested) return this.getSnapshot(); // 探测期间被叫停
        // 多窗口隔离：优先用共享的 lastLaunchToken 做一次令牌交换，建立本窗口自己的
        // 会话 Cookie/登录 peer（DSH 单 peer 单 mux，复用共享 Cookie 会让后开窗口 409）。
        // 仅当 lastToken 不存在/失效（exchange 401）时，才回退共享 Cookie 复用。
        if (await this.tryReuseWithLastToken(this.startupProbeTimeout())) return this.getSnapshot();
        if (this.stopRequested) return this.getSnapshot(); // 令牌探测期间被叫停
        this.deps.log(`[process] ${this.opts.host}:${this.opts.port} 疑似其他终端/窗口启动的 dsh web（未认证 401），尝试以持久化会话 Cookie 复用`);
        if (await this.tryReuseWithCookie(this.startupProbeTimeout())) return this.getSnapshot();
        if (this.stopRequested) return this.getSnapshot(); // Cookie 探测期间被叫停
        // Cookie 复用落空 → 强制决策（仅 autoStart=true 弹窗；false 保持 err.portOccupied 语义）。
        // 未注入决策回调时维持旧行为：直接走下方「自动换端口」回退。
        if (this.opts.autoStart) {
          const decision = await this.resolvePortConflict();
          if (decision.outcome === 'abandoned') {
            this.set({ state: 'idle', url: null, embedUrl: null, owned: false, error: null });
            return this.getSnapshot();
          }
          if (decision.outcome === 'reused' || decision.outcome === 'stopped') return this.getSnapshot();
          if (decision.outcome === 'retry') continue; // 完整重跑探测决策
          // decision.outcome === 'fallback'：落入下方换端口回退
          // 新增 outcome 变体必须在此处显式处理，否则会静默落入 fallback
        }
      }
      break;
    }
    if (probe === 'dsh-unauthenticated' || probe === 'foreign') {
      // 端口被其他程序占用（或经用户决策选择换端口）：自动临时替换为第一个空闲端口
      // （仅本次会话生效，不写配置）。不自动启动时替换端口没有意义，保持原「端口被占用」提示。
      if (this.opts.autoStart) {
        const fallback = await findFreePort(
          this.opts.host, this.opts.port, PORT_FALLBACK_ATTEMPTS, this.deps.probeService, this.opts.timeoutMs,
        );
        if (fallback !== null) {
          if (this.stopRequested) return this.getSnapshot(); // 探测候选期间被叫停，不覆盖用户的停止意图
          this.deps.log(`[process] 端口 ${this.opts.port} 被其他程序占用，本次会话临时改用端口 ${fallback}`);
          this.deps.onPortFallback?.(this.opts.port, fallback);
          // 运行时替换端口：本次会话内 URL/探测/重启均使用新端口；
          // 不写回 VS Code 配置，重启 VS Code 后恢复用户配置的端口。
          this.opts.port = fallback;
          // 不 return：落入下方启动流程（autoStart 为 true）
        } else {
          // 连续 50 个候选端口都被占用：保持原「端口被占用」错误
          this.set({ state: 'failed', error: 'err.portOccupied', errorVars: { port: this.opts.port } });
          return this.getSnapshot();
        }
      } else {
        this.set({ state: 'failed', error: 'err.portOccupied', errorVars: { port: this.opts.port } });
        return this.getSnapshot();
      }
    }
    if (!this.opts.autoStart) {
      this.set({ state: 'failed', error: 'err.notRunning' });
      return this.getSnapshot();
    }

    // 启动子进程
    // 决定 spawn 前必须处理旧 child：若本窗口仍持有未退出的子进程引用（如启动超时 failed 后
    // 再次启动、探测漂移遗留），先安全停掉旧进程再 spawn，避免留下不受管的孤儿进程。
    if (this.child) {
      this.deps.log(`[process] 决定启动新进程前发现旧子进程引用仍在（pid=${this.child.pid ?? '?'}），先安全停止旧子进程`);
      await this.stopOwned();
    }
    if (this.stopRequested) return this.getSnapshot(); // 启动前被叫停
    this.set({ state: 'starting' });
    // Node 在 Windows 上对 .cmd 批处理文件带 cwd 参数 spawn 存在已知的同步抛 EINVAL
    // （参数无效）问题：只要传入 cwd（无论英文/中文路径）就会抛 EINVAL，与路径内容无关。
    // 因此这里做一次「去掉 cwd 重试」的降级：第一次失败若为 EINVAL 且带了 cwd，
    // 则以 cwd=undefined 再 spawn 一次（args/主机/端口/可执行路径照旧）；重试仍失败才报错。
    let child: ChildProcessLike;
    let cwdForSpawn: string | undefined = this.opts.cwd;
    let retried = false; // 是否已执行过去掉 cwd 的降级重试（最多重试一次）
    for (;;) {
      try {
        child = this.deps.processRunner.startDsh({
          host: this.opts.host,
          port: this.opts.port,
          extraArgs: this.opts.extraArgs,
          cwd: cwdForSpawn,
          executablePath: this.opts.executablePath,
          // noOpenDisabled 后视为"用户要求弹浏览器"（即不追加 --no-open），兼容旧版 dsh
          openInBrowser: this.noOpenDisabled ? true : this.opts.openInBrowser,
        });
        break; // spawn 成功（未同步抛异常），跳出重试循环继续等待就绪
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        this.deps.log(`[process] 启动失败: ${String(err)} (code=${code}, cwd=${cwdForSpawn ?? ''})`);
        // EINVAL + 带 cwd 且尚未重试过：这是 Node/Windows 上 .cmd 带 cwd 的已知兼容问题，
        // 去掉 cwd 重试一次，而不是直接报失败（直接报错会把参数问题误报成启动失败）。
        if (code === 'EINVAL' && cwdForSpawn !== undefined && !retried) {
          this.deps.log(`[process] spawn EINVAL（工作目录参数在 Windows 上不可用），已自动回退为不带 cwd 重试: ${String(err)}`);
          cwdForSpawn = undefined; // 去掉 cwd 降级重试
          retried = true;
          continue;
        }
        // 区分错误类型：EINVAL 是 spawn 参数无效（Windows 上 cwd 非法等，重试后仍无效）；
        // NODE_NOT_FOUND 是 Windows 下找不到可用的 node.exe（Electron 环境不能把 Code.exe 当 node）；
        // ENOENT 才是命令缺失；其余保守地归为「未找到命令」。
        if (code === 'EINVAL') {
          this.set({
            state: 'failed',
            error: 'err.spawnEinval',
            errorVars: { cwd: String(this.opts.cwd ?? '') },
          });
        } else if (code === 'NODE_NOT_FOUND') {
          this.set({ state: 'failed', error: 'err.nodeNotFound' });
        } else {
          this.set({ state: 'failed', error: 'err.dshNotFound' });
        }
        return this.getSnapshot();
      }
    }
    this.child = child;
    this.skipExitKill = false; // 新一轮子进程生命周期：清退出移交标志（退出决策重新评估）
    this.childStderr = ''; // 新一轮启动重置 stderr 缓冲（供 --no-open 崩溃识别）
    this.childStdout = ''; // 新一轮启动重置 stdout 缓冲（供访问令牌解析）
    this.authToken = null; // 新进程的令牌未知：先按旧版（无令牌）探测，等到 URL 行后更新
    this.dshProbeReady = false; // 新进程尚未经探针确认就绪：未就绪前不做连续长耗时 exchange
    this.pendingProxyTrigger = false;
    // 记录实际执行的启动命令（含解析出的 node 路径与全部参数），供问题排查对照环境差异
    const lastStart = this.deps.processRunner.lastStart;
    if (lastStart) {
      this.deps.log(`[process] 启动命令: ${lastStart.command} ${lastStart.args.join(' ')}`);
    }

    // spawn 的 ENOENT 通过 'error' 事件异步到达，用标志位让等待循环立即失败
    let spawnFailed = false;
    // 等待阶段子进程退出的标志（等待循环据此判定 err.startCrashed）
    let childExited = false;
    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      this.deps.log(`[process] ${err.message} (code=${code}, cwd=${this.opts.cwd ?? ''})`);
      // EINVAL（Windows 上非法的 spawn 参数，如 UNC/无效 cwd）与 ENOENT（命令缺失）
      // 同等对待：立即置为 failed，避免走「等待超时」路径误导用户。
      if (code === 'EINVAL') {
        spawnFailed = true;
        if (this.child === child) this.child = null; // spawn 失败：无存活进程，清引用避免重连误入等待
        this.set({
          state: 'failed',
          error: 'err.spawnEinval',
          errorVars: { cwd: String(this.opts.cwd ?? '') },
        });
      } else if (code === 'ENOENT') {
        spawnFailed = true;
        if (this.child === child) this.child = null; // spawn 失败：无存活进程，清引用避免重连误入等待
        this.set({ state: 'failed', error: 'err.dshNotFound' });
      } else if (code === 'NODE_NOT_FOUND') {
        spawnFailed = true;
        if (this.child === child) this.child = null;
        this.set({ state: 'failed', error: 'err.nodeNotFound' });
      }
    });
    child.on('exit', () => {
      childExited = true;
      this.handleUnexpectedExit(child);
    });
    let tokenSeenAt: number | null = null;
    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      this.deps.log(`[stdout] ${text.trimEnd()}`);
      // 新版 dsh 每次启动动态生成进程令牌，启动行形如 "dsh web: http://host:port/?token=XXX"。
      // 解析后用于探测与面板地址：未带令牌访问新版 dsh 首页会收到 401。
      // 迟到/旧 child 输出不得写入共享 stdout 缓冲或令牌状态（否则旧 token 会污染新 child 解析结果）
      if (this.stopRequested || this.child !== child) {
        this.deps.log('[process] 忽略迟到/非当前子进程的 stdout（不解析令牌）');
        return;
      }
      // 有界缓冲累计 stdout（行可能跨 chunk），命中即更新令牌并刷新就绪地址。
      if (this.childStdout.length < 4096) {
        this.childStdout += text;
        if (this.childStdout.length > 8192) this.childStdout = this.childStdout.slice(-4096);
      }
      const token = extractAuthToken(this.childStdout);
      if (token !== null && token !== this.authToken) {
        this.authToken = token;
        tokenSeenAt = Date.now();
        this.deps.log('[process] 已捕获 dsh web 访问令牌（新版 dsh 动态生成）');
        // 启动行已打印即已绑定端口，先行落盘可覆盖「捕获后、就绪前宿主又被回收」的窗口；
        // 就绪路径的幂等写为主写入点（两处互不冲突，同值时 save 跳过）
        void this.rememberLastToken(token);
        const existingProxy = this.proxy;
        if (existingProxy && this.isTokenProxyKeyForTarget(this.proxyKey) && typeof existingProxy.setToken === 'function') {
          // 同一目标/传输方式下令牌轮换：优先 setToken 热更新（保持代理监听端口稳定），
          // 成功后同步 proxyKey；失败则回退 ensureProxy 重建旧代理。
          void (async () => {
            // 同步把当前代理绑定令牌切到新值：setToken/并发 401 触发的 Cookie 刷新回调按新绑定校验并持久化
            this.proxyToken = token;
            try {
              await existingProxy.setToken!(token);
              if (this.proxy !== existingProxy || this.disposed || this.stopRequested) return;
              if (this.authToken !== token) return;
              this.proxyKey = this.proxyKeyFor(token);
              const session = existingProxy.sessionCookie;
              if (typeof session === 'string' && session) await this.persistSessionCookie(session);
              if (this.proxy !== existingProxy || this.disposed || this.stopRequested) return;
              if (this.snapshot.state === 'ready') {
                this.set({ url: this.url(), embedUrl: this.proxy?.url ?? null });
              }
            } catch (err) {
              this.deps.log(`[proxy] 令牌刷新失败: ${String(err)}`);
              if (this.proxy !== existingProxy || this.disposed || this.stopRequested) return;
              if (this.authToken !== token) return;
              await this.ensureProxy();
              if (this.disposed || this.stopRequested) return;
              if (this.snapshot.state === 'ready') {
                this.set({ url: this.url(), embedUrl: this.proxy?.url ?? null });
              }
            }
          })();
        } else {
          void (async () => {
            // bridge 重启窗口：新 dsh 打印令牌行时鉴权页/BOOT 仍在初始化，立即交换会得到
            // 非 303/无 dsh-auth cookie。留出极短宽限（可注入 0 关闭，避免测试悬挂定时器）；
            // 等待期间若已停止/重启或令牌被更新，本轮直接作废（交给新一轮处理）。
            const grace = this.deps.proxyFirstExchangeGraceMs ?? DEFAULT_PROXY_FIRST_EXCHANGE_GRACE_MS;
            if (grace > 0) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, grace);
                timer.unref?.();
              });
            }
            if (this.disposed || this.stopRequested) return;
            if (this.authToken !== token) return;
            if (!this.dshProbeReady && this.snapshot.state !== 'ready') {
              // 探针未显示 DSH 就绪前不做连续长耗时 exchange：记录触发意图，待探针就绪事件触发；
              // 保留宽限后的一次有界首试（吸收重启窗口瞬态，失败后由探针就绪事件接管重试）。
              this.pendingProxyTrigger = true;
              this.deps.log('[proxy] 已捕获令牌但探针尚未显示 DSH 就绪，先做一次有界首试并等待探针就绪接管');
            }
            const outcome = await this.ensureProxy();
            if (this.disposed || this.stopRequested) return;
            if (this.snapshot.state === 'ready') {
              this.set({ url: this.url(), embedUrl: outcome === 'ready' ? this.proxy?.url ?? null : null });
            }
          })();
        }
      }
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      // 有界缓冲最近一次启动的 stderr（用于识别 --no-open 不支持导致的启动崩溃）
      if (this.childStderr.length < 4096) {
        this.childStderr += text;
        if (this.childStderr.length > 8192) this.childStderr = this.childStderr.slice(-4096);
      }
      this.deps.log(`[stderr] ${text.trimEnd()}`);
    });

    // 等待就绪：轮询探测直到 ready / 子进程退出 / 超时
    this.set({ state: 'waiting' });
    const startTimeoutMs = this.deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const startedAt = Date.now();
    let deadline = startedAt + startTimeoutMs;
    // 续期累计总上限：默认 120s → 最多累计 180s；注入更小/更大的 startTimeoutMs 时按比例封顶
    const renewTotalCapMs = Math.max(startTimeoutMs, Math.min(startTimeoutMs * 2, DEFAULT_START_RENEW_TOTAL_CAP_MS));
    let timeoutRenewed = false;
    let probePollAttempt = 0;
    for (;;) {
      if (spawnFailed) return this.getSnapshot(); // 已置为 failed（err.dshNotFound）
      if (this.stopRequested) return this.getSnapshot(); // 等待阶段被叫停（先于 childExited 判定）
      if (childExited) {
        // 兼容旧版 dsh：不支持 --no-open 时 commander 报 "unknown option '--no-open'" 后退出。
        // 这是参数问题而非端口占用，必须识别出来并去掉该参数**原端口**重启，
        // 否则会被当成"启动期间端口被抢占"而陷入换端口级联（实测踩坑）。
        if (!this.opts.openInBrowser && !this.noOpenDisabled) {
          // 给 stderr 一点冲刷时间，避免 'exit' 早于 'data' 的竞态导致漏判
          await new Promise((resolve) => setTimeout(resolve, 60));
          if (isNoOpenStderr(this.childStderr)) {
            this.deps.log('[process] 当前 dsh 版本不支持 --no-open，本次会话自动去掉该参数后原端口重启');
            this.noOpenDisabled = true;
            this.child = null;
            return this.doStart(portFallbackRounds); // 原端口重试（不递增换端口轮数）
          }
        }
        // 子进程没撑到就绪就退出：两类场景——
        // 1) 残留 dsh 实例占着端口，新实例因 EADDRINUSE 崩溃；
        // 2) 启动期间端口被其他程序抢占（如 WSL 与 Windows 共享 localhost 端口，
        //    WSL 侧 dsh 慢启动导致探测时端口空闲、启动后却被其占用）。
        // 自愈策略：探测一次端口——
        //   a. 已有 dsh 在跑 → 直接复用（owned=false，不误杀他人进程）；
        //   b. 端口被非 dsh 抢占（含 WSL 转发代理占端口但页面不可达）→ 自动换端口重启；
        //   c. 其余 → 启动崩溃。
        this.child = null;
        this.authToken = null; // 子进程已退出，其令牌随之失效；残留实例是别的进程，令牌未知
        const reuse = await this.deps.probeService(this.opts.host, this.opts.port, this.startupProbeTimeout(), this.authToken ?? undefined);
        this.deps.log(`[process] 子进程退出后的自愈探测 ${this.opts.host}:${this.opts.port} → ${reuse}`);
        // 自愈探测期间被叫停：保留 stop() 已设置的状态（idle），绝不覆盖为 failed
        if (this.stopRequested) return this.getSnapshot();
        if (reuse === 'dsh') {
          this.deps.log('[process] 子进程退出，但端口已有 dsh 服务在运行（残留实例占端口自愈），改为复用');
          await this.enterReady(false); // 复用就绪：登记本窗口为使用者
          return this.getSnapshot();
        }
        if (reuse === 'dsh-unauthenticated') {
          // 多窗口同时冷启动的竞态自愈：本窗口子进程因端口被「另一窗口刚绑定的 dsh」
          // 抢占（EADDRINUSE）而崩溃。对方令牌只打印在其 stdout，但对方就绪后会立刻
          // 把会话 Cookie 持久化到共享存储——本进程崩溃通常晚于对方绑定数秒（Cookie
          // 多半已就绪），先以 Cookie 复用（含宽限重试，吸收「绑定→发布」的短暂窗口
          // 与跨窗口存储同步延迟）；落空则与主路径一致走强制三选一决策（不静默换端口）。
          if (await this.tryReuseWithCookieGrace(this.startupProbeTimeout())) return this.getSnapshot();
          if (this.stopRequested) return this.getSnapshot(); // 宽限重试期间被叫停
          if (this.opts.autoStart) {
            const decision = await this.resolvePortConflict();
            if (decision.outcome === 'abandoned') {
              this.set({ state: 'idle', url: null, embedUrl: null, owned: false, error: null });
              return this.getSnapshot();
            }
            if (decision.outcome === 'reused' || decision.outcome === 'stopped') return this.getSnapshot();
            if (decision.outcome === 'retry') return this.doStart(portFallbackRounds); // 完整重跑探测决策
            // decision.outcome === 'fallback'：落入下方换端口重启
            // 新增 outcome 变体必须在此处显式处理，否则会静默落入 fallback
          }
        }
        // 换端口重启：端口在启动期间被抢占，自动改用第一个空闲端口（仅本次会话，
        // 弹窗告知）；带轮数上限防死循环（每次崩溃都换新端口重启，最多 3 轮）。
        if (this.opts.autoStart && portFallbackRounds < PORT_FALLBACK_MAX_ROUNDS) {
          const fallback = await findFreePort(
            this.opts.host, this.opts.port, PORT_FALLBACK_ATTEMPTS, this.deps.probeService, this.opts.timeoutMs,
          );
          if (fallback !== null && !this.stopRequested) {
            // 文案必须精确：走到这里时自愈探测已排除「端口上有 dsh」，所以不一定是端口被抢占，
            // 也可能是子进程自身启动失败（插件加载异常、依赖缺失等）。旧文案一律写「端口被抢占」，
            // 排障时会把「插件崩溃」误读成「端口冲突」（实测踩过）。
            this.deps.log(`[process] 子进程启动失败退出（端口 ${this.opts.port}），本次会话临时改用端口 ${fallback} 重启；具体原因见上方子进程 stderr`);
            this.deps.onPortFallback?.(this.opts.port, fallback);
            this.opts.port = fallback; // 运行时替换：本次会话内 URL/探测/重启均使用新端口
            return this.doStart(portFallbackRounds + 1); // 递归重启（新端口重新探测 + 启动）
          }
        }
        this.set({ state: 'failed', error: 'err.startCrashed' });
        return this.getSnapshot();
      }
      const result = await this.deps.probeService(this.opts.host, this.opts.port, this.startupProbeTimeout(), this.authToken ?? undefined);
      this.onProbeReadyObserved(result);
      if (result === 'dsh') {
        // 就绪前先确保面板嵌入代理就绪（新版 dsh 需代理注入会话 Cookie）
        const proxyOutcome = await this.ensureProxyForReady();
        if (this.disposed || this.stopRequested) return this.getSnapshot();
        if (childExited || this.child !== child) {
          // 等待代理期间子进程已退出/被替换：绝不把本窗口置 ready 或重新登记/发布 pid
          if (this.snapshot.state !== 'idle') this.set({ state: 'failed', error: 'err.startCrashed' });
          return this.getSnapshot();
        }
        if (proxyOutcome !== 'ready' && proxyOutcome !== 'none' && proxyOutcome !== 'superseded') {
          return this.getSnapshot(); // ensureProxyForReady 已写入可重试失败快照（或 stop 的 idle）
        }
        if ((this.authToken !== null || this.sessionCookie !== null)
          && proxyOutcome !== 'superseded' && !this.proxy) {
          this.setProxyFailedSnapshot();
          return this.getSnapshot();
        }
        // 进入就绪并发布跨窗口 owner pid（供复用窗口识别归属/强停）+ 登记本窗口为使用者
        if (this.authToken) await this.rememberLastToken(this.authToken);
        if (this.disposed || this.stopRequested || childExited || this.child !== child) {
          if (this.snapshot.state !== 'idle' && this.snapshot.state !== 'failed') {
            this.set({ state: 'failed', error: 'err.startCrashed' });
          }
          return this.getSnapshot();
        }
        await this.enterReady(true, child.pid);
        return this.getSnapshot();
      }
      // 'foreign' 表示子进程没能绑定端口（被占）——继续等待会让用户困惑，
      // 但可能只是服务尚未就绪的瞬间，保守起见继续轮询直到超时。
      if (Date.now() >= deadline) {
        if (!timeoutRenewed && tokenSeenAt !== null && this.child === child && Date.now() < startedAt + renewTotalCapMs) {
          // 已捕获 dsh web 启动行（进程已绑定端口/生成令牌）：说明服务仍在启动，续期一次而非误判失败
          timeoutRenewed = true;
          deadline = startedAt + renewTotalCapMs;
          const extraSeconds = Math.max(1, Math.round((deadline - Date.now()) / 1000));
          this.deps.log(`[process] 启动等待超时但已捕获 dsh web 令牌（进程已绑定端口），续期 ${extraSeconds}s（累计上限 ${Math.round(renewTotalCapMs / 1000)}s）等待就绪`);
          continue;
        }
        const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
        this.deps.log(`[process] 启动超时（实际等待 ${elapsedSeconds}s，上限 ${Math.round((deadline - startedAt) / 1000)}s）：${this.opts.host}:${this.opts.port} 未就绪（最后探测 ${result}），置为 failed`);
        this.set({
          state: 'failed',
          error: 'err.startTimeout',
          errorVars: { seconds: elapsedSeconds },
        });
        return this.getSnapshot();
      }
      const waitMs = Math.min(this.startupProbePollDelay(probePollAttempt), Math.max(0, deadline - Date.now()));
      probePollAttempt += 1;
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  /**
   * 用持久化会话 Cookie 尝试复用「疑似 dsh 未认证」的实例（owned=false，不杀他人进程）。
   * 探测命中（200 + __DSH_BOOT__）→ 以该 Cookie 建面板代理进入 ready；
   * Cookie 陈旧（探测仍 401）或实例不在 → 清除存储并返回 false（调用方继续引导 + 换端口回退）。
   */
  private async tryReuseWithCookie(timeoutMs: number = this.opts.timeoutMs): Promise<boolean> {
    const store = this.deps.cookieStore;
    if (!store) return false;
    let cookie: string | null = null;
    try {
      cookie = await store.load(this.opts.host, this.opts.port);
    } catch (err) {
      this.deps.log(`[process] 读取持久化会话 Cookie 失败: ${String(err)}`);
      return false;
    }
    if (!cookie) {
      // 决策链日志：Cookie 复用不可用的原因（该 host:port 从未持久化或已清除）
      this.deps.log(`[process] 无持久化会话 Cookie（${this.opts.host}:${this.opts.port}），Cookie 复用不可用`);
      return false;
    }
    // 只记录 Cookie 名（dsh-auth-*），不落凭据值
    this.deps.log(`[process] 读取持久化会话 Cookie（${this.opts.host}:${this.opts.port}）：命中 ${cookie.split('=')[0]}`);
    const result = await this.deps.probeService(
      this.opts.host, this.opts.port, timeoutMs, undefined, cookie,
    );
    this.deps.log(`[process] 以持久化会话 Cookie 探测 ${this.opts.host}:${this.opts.port} → ${result}`);
    if (result !== 'dsh') {
      if (result === 'dsh-unauthenticated') {
        // Cookie 陈旧（401 认证失败）：实例明确拒绝此凭据，清除后继续后续决策/回退
        this.deps.log('[process] 持久化会话 Cookie 已失效（dsh 明确拒绝），清除后继续');
        await this.forgetSessionCookie();
      } else {
        // 'down'（超时/网络错误）或 'foreign'（非 dsh 占端口）：
        // 瞬时失联不销毁持久化凭据——宿主被回收重启的瞬间首探极易超时，
        // 此时 Cookie 本身大概率仍有效，误删会导致后续重连只能弹窗。
        this.deps.log(`[process] 以 Cookie 探测未确认失效（${result}），保留凭据待下次验证`);
      }
      return false;
    }
    this.deps.log(`[process] 以持久化会话 Cookie 复用 ${this.opts.host}:${this.opts.port} 上已有的 dsh 实例`);
    this.sessionCookie = cookie;
    this.authToken = null; // 无令牌复用：探测/代理均走 Cookie 会话
    const proxyOutcome = await this.ensureProxyForReady();
    if (proxyOutcome === 'cancelled') return false; // stop 路径：调用方保持 idle，不得 ready/登记
    if (proxyOutcome === 'failed') return true; // 已写入可重试失败快照：终止本次启动流程
    if (this.disposed || this.stopRequested) return false;
    if (proxyOutcome === 'ready' && !this.proxy) {
      this.setProxyFailedSnapshot();
      return true;
    }
    await this.enterReady(false); // 复用就绪：登记本窗口为使用者
    return true;
  }

  /**
   * 崩溃自愈场景的复用（带重试）：多窗口同时冷启动时，本窗口子进程因
   * 端口被「另一窗口刚绑定的 dsh」抢占（EADDRINUSE）而崩溃；对方就绪后会立刻把
   * 会话 Cookie 持久化到共享存储，但「绑定端口 → 发布 Cookie」之间存在短暂窗口，
   * 跨窗口 globalState 同步亦有延迟——首次读取落空时在宽限窗口内重试，
   * 仍落空返回 false（调用方继续引导 + 换端口回退，保持既有行为）。
   */
  private async tryReuseWithCookieGrace(timeoutMs: number = this.opts.timeoutMs): Promise<boolean> {
    const delayMs = this.deps.cookieGraceDelayMs ?? COOKIE_REUSE_GRACE_DELAY_MS;
    for (let attempt = 1; attempt <= COOKIE_REUSE_GRACE_ATTEMPTS; attempt++) {
      // 多窗口隔离：优先生成独立令牌 peer，再回退共享 Cookie（与主路径顺序一致）
      if (await this.tryReuseWithLastToken(timeoutMs)) return true;
      if (await this.tryReuseWithCookie(timeoutMs)) return true;
      if (this.stopRequested) return false; // 宽限等待期间被叫停：不再重试
      if (attempt < COOKIE_REUSE_GRACE_ATTEMPTS && delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    return false;
  }

  /**
   * 端口冲突强制决策（主路径与崩溃自愈路径共用的最终决策点）。
   * 前置条件：探测为 dsh-unauthenticated 且持久化 Cookie 复用已落空（autoStart=true）。
   * - 'token'：以用户提供的令牌重探目标端口；命中（303 令牌交换）→ 复用（owned=false），
   *   经 onPersistExternalToken 把确认有效的令牌持久化到 dsh.externalToken 设置（用户级）；
   *   未命中 → 携 tokenAttemptFailed 重弹三选一（提示令牌无效或实例已变化）；
   * - 'retry'：返回 retry，调用方完整重跑探测决策（实例可能已消失 → 原端口自启）；
   * - 'other-port'：返回 fallback，调用方走「自动换端口」回退（仅此选择才换端口）；
   * - 'cancel'：用户放弃（ESC/关闭弹窗），写入 conflictAbandoned 会话级记忆后返回 abandoned，
   *   调用方直接进入 idle（不再重弹、不再探测）；恢复入口为 clearConflictAbandoned()。
   * 未注入 askPortConflict 时直接返回 fallback（维持既有自动回退行为，旧装配/单测）。
   * 决策等待期间被叫停（stopRequested）返回 stopped：调用方保持 stop() 已设置的 idle，
   * 绝不落任何回退；isCancelled 供回调在用户交互间隙检测叫停并停止重弹。
   */
  private async resolvePortConflict(): Promise<PortConflictResolution> {
    const ask = this.deps.askPortConflict;
    if (!ask) return { outcome: 'fallback' };
    let tokenAttemptFailed = false;
    for (;;) {
      if (this.stopRequested) return { outcome: 'stopped' };
      const decision = await ask({
        host: this.opts.host,
        port: this.opts.port,
        tokenAttemptFailed,
        isCancelled: () => this.stopRequested,
      });
      if (this.stopRequested) return { outcome: 'stopped' }; // 弹窗期间被叫停：丢弃用户选择
      if (decision.kind === 'token') {
        const result = await this.deps.probeService(
          this.opts.host, this.opts.port, this.opts.timeoutMs, decision.token,
        );
        this.deps.log(`[process] 以用户提供的令牌探测 ${this.opts.host}:${this.opts.port} → ${result}`);
        if (result === 'dsh') {
          this.authToken = decision.token; // 复用外来实例：令牌来自用户输入（已验证有效）
          this.sessionCookie = null; // 令牌复用：会话走令牌交换
          const proxyOutcome = await this.ensureProxyForReady();
          if (this.disposed || this.stopRequested) return { outcome: 'stopped' };
          if (proxyOutcome === 'cancelled' || proxyOutcome === 'failed'
            || (proxyOutcome === 'ready' && !this.proxy)) {
            if (proxyOutcome === 'ready' && !this.proxy) this.setProxyFailedSnapshot();
            return { outcome: 'stopped' }; // 保持 stop/失败快照，不 rememberLastToken/不写 externalToken
          }
          await this.enterReady(false); // 复用就绪：登记本窗口为使用者
          if (this.disposed || this.stopRequested) return { outcome: 'stopped' };
          await this.rememberLastToken(decision.token);
          this.deps.log(`[process] 以用户提供的令牌复用 ${this.opts.host}:${this.opts.port} 上已有的 dsh 实例`);
          // 持久化 dsh.externalToken（尽力而为：失败仅记日志，不影响本次会话）
          try {
            await this.deps.onPersistExternalToken?.(decision.token);
          } catch (err) {
            this.deps.log(`[process] 持久化 dsh.externalToken 失败: ${String(err)}`);
          }
          return { outcome: 'reused' };
        }
        tokenAttemptFailed = true; // 令牌无效或实例已变化：再弹三选一并提示
        continue;
      }
      if (decision.kind === 'retry') return { outcome: 'retry' };
      if (decision.kind === 'cancel') {
        this.deps.log(`[process] 用户取消端口冲突决策（${this.opts.host}:${this.opts.port}），本窗口放弃连接，面板保持断开`);
        this.conflictAbandoned = { host: this.opts.host, port: this.opts.port };
        return { outcome: 'abandoned' };
      }
      if (decision.kind === 'other-port') return { outcome: 'fallback' };
      return this.assertNeverKind(decision);
    }
  }

  private assertNeverKind(x: never): never {
    throw new Error(`Unhandled PortConflictDecision.kind: ${x as string}`);
  }

  /** 读取某 authority 当前会话 Cookie 持久化代次 */
  private currentCookiePersistGen(authority: string): number {
    return this.cookiePersistGens.get(authority) ?? 0;
  }

  /** 递增某 authority 的会话 Cookie 持久化代次并返回新代次 */
  private bumpCookiePersistGen(authority: string): number {
    const gen = this.currentCookiePersistGen(authority) + 1;
    this.cookiePersistGens.set(authority, gen);
    return gen;
  }

  /** 将 Cookie 写入/清除任务按 authority 串行排队（前一个失败不阻塞后续任务） */
  private enqueueCookiePersist(authority: string, task: () => Promise<void>): Promise<void> {
    const prev = this.cookiePersistTails.get(authority) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.cookiePersistTails.set(authority, next.then(() => undefined, () => undefined));
    return next;
  }

  /** 持久化会话 Cookie（尽力而为：失败仅记日志，不影响启动流程；同 authority 同值去重防回调循环写盘） */
  private async persistSessionCookie(cookie: string): Promise<void> {
    const store = this.deps.cookieStore;
    if (!store) return;
    const authority = `${this.opts.host}:${this.opts.port}`;
    if (this.lastPersistedCookie?.authority === authority && this.lastPersistedCookie.cookie === cookie) return;
    const gen = this.bumpCookiePersistGen(authority);
    try {
      await this.enqueueCookiePersist(authority, async () => {
        // 排队期间被更新的保存或清除取代：跳过旧值，避免覆盖新 cookie
        if (gen !== this.currentCookiePersistGen(authority)) return;
        await store.save(this.opts.host, this.opts.port, cookie);
        // 写盘期间被更新的操作取代：不更新镜像/不认定本次为最新已持久化值
        if (gen !== this.currentCookiePersistGen(authority)) return;
        this.lastPersistedCookie = { authority, cookie };
        this.deps.log(`[proxy] 会话 Cookie 已持久化（${authority}，可供其他窗口/下次会话复用）`);
      });
    } catch (err) {
      if (gen === this.currentCookiePersistGen(authority)) {
        this.deps.log(`[proxy] 会话 Cookie 持久化失败: ${String(err)}`);
      }
    }
  }

  /** 清除持久化会话 Cookie（尽力而为：探测 401/实例失联即视为失效；排在在飞 save 之后并使之失效） */
  private async forgetSessionCookie(): Promise<void> {
    const store = this.deps.cookieStore;
    if (!store) return;
    const authority = `${this.opts.host}:${this.opts.port}`;
    // 先同步递增代次并清镜像：队列中尚未执行的旧 save 会被跳过，后续同值 save 也不会被去重误吞
    const gen = this.bumpCookiePersistGen(authority);
    if (this.lastPersistedCookie?.authority === authority) this.lastPersistedCookie = null;
    try {
      await this.enqueueCookiePersist(authority, async () => {
        await store.clear(this.opts.host, this.opts.port);
        if (gen === this.currentCookiePersistGen(authority)) this.lastPersistedCookie = null;
        this.deps.log(`[proxy] 已清除持久化会话 Cookie（${authority}）`);
      });
    } catch (err) {
      this.deps.log(`[proxy] 清除持久化会话 Cookie 失败: ${String(err)}`);
    }
  }

  /** rememberLaunchToken 开关是否启用（缺省 true；显式 false 关闭） */
  private lastTokenEnabled(): boolean {
    return this.opts.rememberLaunchToken !== false;
  }

  /**
   * 持久化「最后一次启动令牌」（尽力而为：失败仅记日志，不影响启动流程）。
   * 幂等：同值不重复写盘（lastTokenSaved 镜像）。
   * 安全：绝不调用 onPersistExternalToken（不写回用户设置）。
   */
  private async rememberLastToken(token: string): Promise<void> {
    if (!this.lastTokenEnabled()) return;
    if (this.lastTokenSaved === token) return;
    const store = this.deps.lastTokenStore;
    if (!store) return;
    try {
      await store.save(this.opts.host, this.opts.port, token);
      this.lastTokenSaved = token;
      this.deps.log(`[process] 已记住最后一次启动令牌（${this.opts.host}:${this.opts.port}）`);
    } catch (err) {
      this.deps.log(`[process] 记住最后一次启动令牌失败: ${String(err)}`);
    }
  }

  /**
   * 清除持久化的最后一次启动令牌（探测证明失效时调用；D7：仅阶梯探测失败清）。
   * 尽力而为：失败仅记日志，不影响后续流程。
   */
  private async forgetLastToken(): Promise<void> {
    const store = this.deps.lastTokenStore;
    if (!store) return;
    try {
      await store.clear(this.opts.host, this.opts.port);
      this.deps.log(`[process] 已清除最后一次启动令牌（${this.opts.host}:${this.opts.port}）`);
    } catch (err) {
      this.deps.log(`[process] 清除最后一次启动令牌失败: ${String(err)}`);
    }
  }

  /**
   * 以持久化的 lastLaunchToken 复用运行中的实例（多窗口场景优先于共享 Cookie：
   * 每次 exchange 生成新登录 peer，避免后开窗口 mux 409）。
   * 命中 → enterReady(stillOwned, pid) + ensureProxy()，返回 true。
   * 未命中 / 失效 → 加入 lastTokenTried（防循环）；仅 dsh-unauthenticated（明确拒绝）时 forgetLastToken()，
   * down/foreign 保留持久化凭据待下次验证。
   *
   * 防死循环两层：
   * 1) 明确失效（dsh-unauthenticated）时 forgetLastToken()（存储级：下次不再读到同一值）；
   * 2) lastTokenTried 会话级 Set（防「存储清除失败 → 同 token 反复自动重试」）。
   */
  private async tryReuseWithLastToken(timeoutMs: number = this.opts.timeoutMs): Promise<boolean> {
    const store = this.deps.lastTokenStore;
    if (!store) return false;
    // 若配置关闭，先执行一次性清除（避免旧值残留），之后不再进入
    if (!this.lastTokenEnabled()) {
      if (!this.lastTokenCleanupDone) {
        await this.forgetLastToken();
        this.lastTokenCleanupDone = true; // 清除成功后才置位，失败则下轮重试
      }
      return false;
    }
    let token: string | null = null;
    try {
      token = await store.load(this.opts.host, this.opts.port);
    } catch (err) {
      this.deps.log(`[process] 读取最后一次启动令牌失败: ${String(err)}`);
      return false;
    }
    if (!token || this.lastTokenTried.has(token)) {
      if (token) this.deps.log(`[process] 最后一次启动令牌已在本会话尝试过，跳过`);
      else this.deps.log(`[process] 无最后一次启动令牌（${this.opts.host}:${this.opts.port}），令牌自动重试不可用`);
      return false;
    }
    this.deps.log(`[process] 读取最后一次启动令牌（${this.opts.host}:${this.opts.port}），尝试自动重连`);
    const result = await this.deps.probeService(
      this.opts.host, this.opts.port, timeoutMs, token,
    );
    this.deps.log(`[process] 以最后一次启动令牌探测 ${this.opts.host}:${this.opts.port} → ${result}`);
    if (result !== 'dsh') {
      this.lastTokenTried.add(token);
      if (result === 'dsh-unauthenticated') {
        // 仅当响应带 dsh 认证标记（明确是 dsh 但拒绝此令牌）才清除；
        // dsh-unauthenticated 已包含带令牌探测的 401+dsh 标记（令牌错误/过期）。
        this.deps.log(`[process] 最后一次启动令牌已失效（${result}，dsh 明确拒绝），清除后继续`);
        await this.forgetLastToken();
      } else {
        // 'down'（超时/网络错误）与 'foreign'（端口上可能是其他服务/瞬时占用，
        // 不一定是 dsh 对令牌的拒绝）：不销毁持久化凭据，保留待下次验证。
        this.deps.log(`[process] 以令牌探测未确认失效（${result}），保留凭据待下次验证`);
      }
      return false;
    }
    this.deps.log(`[process] 以最后一次启动令牌复用 ${this.opts.host}:${this.opts.port} 上已有的 dsh 实例`);
    this.authToken = token;
    this.sessionCookie = null;
    const proxyOutcome = await this.ensureProxyForReady();
    if (proxyOutcome === 'cancelled') return false; // stop/dispose/退出：不得 ready/登记
    if (proxyOutcome === 'failed') return true; // 已写入可重试失败快照：终止本次启动流程
    if (this.disposed || this.stopRequested) return false;
    if (proxyOutcome === 'ready' && !this.proxy) {
      this.setProxyFailedSnapshot();
      return true;
    }
    // 保持与主复用分支一致的 ownership 语义：本窗口子进程仍存活时不得误标 owned=false
    const stillOwned = this.child !== null;
    await this.enterReady(stillOwned, stillOwned ? this.child?.pid : undefined);
    return true;
  }

  // —— 跨窗口 owner 记录（共享服务归属）：owner 窗口在自启子进程就绪时写 pid，
  //    复用窗口点 Stop Service 时据此识别归属；所有清理都按「记录的 pid 与本窗口子进程一致」
  //    才执行（clear-if-mine），避免多窗口冷启动竞态下误删他窗口的记录 ——

  /** 记录自启子进程 pid（就绪时；未注入存储则跳过；pid 未知时记日志） */
  private async publishOwnerPid(pid: number | undefined): Promise<void> {
    const store = this.deps.ownerStore;
    if (!store) return;
    if (pid === undefined) {
      this.deps.log(`[owner] 自启子进程 pid 未知，跳过跨窗口 owner 记录（${this.opts.host}:${this.opts.port}）`);
      return;
    }
    try {
      await store.save(this.opts.host, this.opts.port, pid);
      this.deps.log(`[owner] 已记录自启进程 pid=${pid}（${this.opts.host}:${this.opts.port}）`);
    } catch (err) {
      this.deps.log(`[owner] 记录自启进程 pid 失败: ${String(err)}`);
    }
  }

  /** 清理 owner 记录（仅当存储中记录的 pid 与给定 pid 一致，防误删他窗口的记录） */
  private async clearOwnerPidIfMine(pid: number | undefined): Promise<void> {
    const store = this.deps.ownerStore;
    if (!store || pid === undefined) return;
    try {
      const stored = await store.load(this.opts.host, this.opts.port);
      if (stored === pid) {
        await store.clear(this.opts.host, this.opts.port);
        this.deps.log(`[owner] 已清除跨窗口 owner 记录（pid=${pid}，${this.opts.host}:${this.opts.port}）`);
      }
    } catch (err) {
      this.deps.log(`[owner] 清除跨窗口 owner 记录失败: ${String(err)}`);
    }
  }

  /** 读取本 host:port 的 owner 记录（未注入存储/读取失败视为无记录） */
  private async readSharedOwner(): Promise<{ pid: number } | null> {
    const store = this.deps.ownerStore;
    if (!store) return null;
    try {
      const pid = await store.load(this.opts.host, this.opts.port);
      return pid === null || pid === undefined ? null : { pid };
    } catch (err) {
      this.deps.log(`[owner] 读取跨窗口 owner 记录失败: ${String(err)}`);
      return null;
    }
  }

  // —— 使用者注册表（「最后一个使用者退出才清理」协议）：窗口进入 ready（连接服务）时登记
  //    本窗口扩展宿主 pid，停止使用（stop/脱钩/失联/退出）时注销；退出清理据此判定是否还有
  //    其他窗口在使用该服务。所有读写都 try/catch 记日志，绝不抛出（注册表只是协调手段，
  //    存取失败仅降级为旧行为，不得中断启动/停止流程）——

  /** 登记本窗口为服务使用者（进入 ready 时；未注入存储则跳过；重复登记幂等） */
  private async registerSelf(): Promise<void> {
    const authority = `${this.opts.host}:${this.opts.port}`;
    const leases = this.deps.usersLeases;
    if (leases) {
      const now = this.now();
      if (this.leaseStartedAt === null) this.leaseStartedAt = now;
      try {
        await leases.write({
          id: this.selfId,
          pid: this.selfPidValue(),
          startedAt: this.leaseStartedAt,
          heartbeatAt: now,
          authority: this.leaseAuthority(),
        });
        this.sharedUseSignaled = true; // F5：本会话已成为注册表参与者（共享使用迹象）
        this.startLeaseHeartbeat();
        const live = await leases.list();
        this.persistLog(`[users] ${authority} 本窗口登记为服务使用者（window=${this.selfId} pid=${this.selfPidValue()}，现存 ${live === null ? '未知' : `${live.length}`} 个窗口）`);
      } catch (err) {
        this.persistLog(`[users] ${authority} 登记服务使用者失败（window=${this.selfId} pid=${this.selfPidValue()}）: ${String(err)}`);
      }
      return;
    }
    const store = this.deps.usersStore;
    if (!store) return;
    await this.pruneDeadUsers();
    const selfPid = this.selfPidValue();
    try {
      const record = await store.load(this.opts.host, this.opts.port);
      const list = Array.isArray(record?.extPids) ? record.extPids : [];
      if (list.includes(selfPid)) return; // 已登记（幂等）：不重复写
      const next = [...list, selfPid];
      await store.save(this.opts.host, this.opts.port, { extPids: next });
      this.sharedUseSignaled = true; // F5：本会话已成为注册表参与者（共享使用迹象）
      this.persistLog(`[users] ${authority} 本窗口登记为服务使用者（pid=${selfPid}，现存 ${next.length} 个窗口）`);
    } catch (err) {
      this.persistLog(`[users] ${authority} 登记服务使用者失败（pid=${selfPid}）: ${String(err)}`);
    }
  }

  /** 启动租约心跳（幂等；间隔来自 deps.leaseHeartbeatMs，默认 12s；≤0 关闭） */
  private startLeaseHeartbeat(): void {
    const leases = this.deps.usersLeases;
    if (!leases || this.leaseHeartbeatTimer) return;
    const intervalMs = this.deps.leaseHeartbeatMs ?? 12000;
    if (intervalMs <= 0) return;
    const timer = setInterval(() => {
      if (this.disposed) return;
      const now = this.now();
      void leases
        .write({
          id: this.selfId,
          pid: this.selfPidValue(),
          startedAt: this.leaseStartedAt ?? now,
          heartbeatAt: now,
          authority: this.leaseAuthority(),
        })
        .catch((err) => {
          this.persistLog(`[users] ${this.opts.host}:${this.opts.port} 租约心跳失败（window=${this.selfId}）: ${String(err)}`);
        });
    }, intervalMs);
    timer.unref?.();
    this.leaseHeartbeatTimer = timer;
  }

  /** 停止租约心跳（幂等） */
  private stopLeaseHeartbeat(): void {
    if (!this.leaseHeartbeatTimer) return;
    clearInterval(this.leaseHeartbeatTimer);
    this.leaseHeartbeatTimer = null;
  }

  /** 注销本窗口（停止使用/退出时；未登记过则不动注册表；清空后删除键） */
  private async unregisterSelf(): Promise<void> {
    const authority = `${this.opts.host}:${this.opts.port}`;
    this.stopLeaseHeartbeat();
    const leases = this.deps.usersLeases;
    if (leases) {
      try {
        await leases.remove(this.selfId);
        this.leaseStartedAt = null;
        const live = await leases.list();
        this.persistLog(`[users] ${authority} 本窗口注销服务使用者（window=${this.selfId}${live !== null && live.length > 0 ? `，剩余 ${live.length} 个窗口` : '，无剩余使用者或未知'}）`);
      } catch (err) {
        this.persistLog(`[users] ${authority} 注销服务使用者失败（window=${this.selfId}）: ${String(err)}（残留由心跳 TTL 清理）`);
      }
      return;
    }
    const store = this.deps.usersStore;
    if (!store) return;
    const selfPid = this.selfPidValue();
    try {
      const record = await store.load(this.opts.host, this.opts.port);
      const list = Array.isArray(record?.extPids) ? record.extPids : [];
      if (!list.includes(selfPid)) return; // 未登记过（或已注销）：不动注册表
      const next = list.filter((pid) => pid !== selfPid);
      if (next.length === 0) {
        await store.clear(this.opts.host, this.opts.port);
      } else {
        await store.save(this.opts.host, this.opts.port, { extPids: next });
      }
      this.persistLog(`[users] ${authority} 本窗口注销服务使用者（pid=${selfPid}${next.length > 0 ? `，剩余 ${next.length} 个窗口` : '，无剩余使用者'}）`);
    } catch (err) {
      // 窗口退出（deactivate）期间 globalState 写入会被拒（存储服务已关闭）：属预期，
      // 残留由 pruneDeadUsers 的 selfPid 过滤与后续窗口的死 pid 过滤自愈。
      this.persistLog(`[users] ${authority} 注销服务使用者失败（pid=${selfPid}）: ${String(err)}（退出期间存储已关闭属预期，残留由死 pid 过滤自愈）`);
    }
  }

  /**
   * 过滤注册表中的失效条目：仅"pid 已不存在"的条目算失效（本窗口自己的残留由后续
   * unregisterSelf/退出流程处理，绝不在此处从磁盘上删除——见下方写回说明）。
   * 返回仍存活的「其他窗口」pid 列表（自己不算：退出中的本窗口无论注册表写入成败都不计数）。
   * 读取失败返回 null（调用方按无法确认处理）；**写回清理失败不影响判定结果**——
   * 退出期间 globalState 写入会被拒（VS Code deactivate 时存储服务已关闭），若把写回
   * 失败并入读取失败返回 null，owner 窗口退出会降级 stop() 误杀其他窗口正在使用的
   * 共享服务（v0.3.11 线上根因：注销/过滤写回双双被拒 → prune 返回 null → 误杀）。
   * 残留条目由后续窗口的 prune 死 pid 过滤自愈。
   */
  private async pruneDeadUsers(): Promise<number[] | null> {
    const leases = this.deps.usersLeases;
    if (leases) {
      const authority = `${this.opts.host}:${this.opts.port}`;
      let live: UsersLease[] | null;
      try {
        live = await leases.list();
      } catch (err) {
        this.persistLog(`[users] ${authority} 租约目录读取失败: ${String(err)}`);
        return null;
      }
      if (live === null) {
        this.persistLog(`[users] ${authority} 租约目录读取失败：无法确认其他使用者`);
        return null;
      }
      // 按当前窗口实际连接的 authority 隔离：不同端口（如 3080/3081）互不计入；
      // 旧版无 authority 的租约无法判定归属 → 不参与本 authority 计数（按 TTL 自然淘汰）。
      const authorityKey = this.leaseAuthority();
      const others = live.filter(
        (lease) => lease.id !== this.selfId && lease.authority === authorityKey,
      );
      if (others.length > 0) this.sharedUseSignaled = true; // F5：本会话曾见过其他存活使用者
      return others.map((lease) => lease.pid);
    }
    const store = this.deps.usersStore;
    if (!store) return [];
    const selfPid = this.selfPidValue();
    const authority = `${this.opts.host}:${this.opts.port}`;
    const ext = this.deps.externalProcess ?? defaultExternalProcess;
    let list: number[];
    try {
      const record = await store.load(this.opts.host, this.opts.port);
      list = Array.isArray(record?.extPids) ? record.extPids : [];
    } catch (err) {
      this.persistLog(`[users] ${authority} 使用者注册表读取失败: ${String(err)}`);
      return null;
    }
    // 真正失效 = pid 已不存在。本窗口自己一定存活：不探测、也绝不从登记表里删掉
    // （「过滤自己」只是判定口径，见下方写回说明）
    const alive = list.filter((pid) => pid === selfPid || ext.isAlive(pid));
    // 判定用列表：只关心「其他存活使用者」（自己不算——退出中的本窗口无论注册表写入成败都不计数）。
    const kept = alive.filter((pid) => pid !== selfPid);
    if (kept.length > 0) this.sharedUseSignaled = true; // F5：本会话曾见过其他存活使用者
    if (alive.length !== list.length) {
      // 写回清理尽力而为：失败不影响力判定（仍返回 kept）。**写回的是 alive 而非 kept**——
      // 本窗口自己一定存活，「过滤自己」只是判定口径；若把 kept 写回磁盘，本窗口就会在自己
      // 仍在用服务时删掉自己的登记，其他窗口（含退出中的 owner）随后读到「无人在用」而误杀
      // 共享服务（v0.3.20 线上根因：A/B 共用同一实例，B 取消一次 Stop 对话框触发 prune 后
      // A 退出即 kill；日志形如「过滤 1 个失效使用者条目（剩余 1 个窗口）」实为删掉了自己）。
      try {
        if (alive.length === 0) {
          await store.clear(this.opts.host, this.opts.port);
        } else {
          await store.save(this.opts.host, this.opts.port, { extPids: alive });
        }
        this.persistLog(`[users] ${authority} 过滤 ${list.length - alive.length} 个失效使用者条目（崩溃/强杀/退出残留，剩余 ${alive.length} 个窗口）`);
      } catch (err) {
        this.persistLog(`[users] ${authority} 失效条目写回清理失败: ${String(err)}（不影响力判定；退出期间存储已关闭属预期，残留由后续死 pid 过滤自愈）`);
      }
    }
    return kept;
  }

  /**
   * 就绪状态下子进程意外退出：只清理内部状态（child/令牌/代理/owner 记录/使用者登记），
   * 绝不把快照置 idle 或广播状态变化——界面（webview 的 iframe/DSH 页面）必须保留，
   * 由 dsh web 自己的连接探测感知失联；只有用户手动断开/重连才改变界面。
   */
  private handleUnexpectedExit(child: ChildProcessLike): void {
    if (this.child !== child) return; // 已被 stopOwned 接管或已替换
    this.child = null;
    this.authToken = null; // 子进程退出，其访问令牌随之失效
    this.sessionCookie = null; // 防御性清空（自启实例不走 Cookie 会话）
    this.dshProbeReady = false;
    this.pendingProxyTrigger = false;
    void this.stopProxy(); // 代理随令牌一起销毁
    void this.clearOwnerPidIfMine(child.pid); // 子进程意外退出（含被其他窗口强停）：清跨窗口 owner 记录
    if (this.snapshot.state === 'ready') {
      void this.unregisterSelf(); // 服务已死：本窗口不再使用，注销使用者登记（内部状态，不触发界面重渲染）
    }
  }

  /** 代理重试连接窗口（毫秒，默认 60s；整数 1..3600000，窗口内不提前停试） */
  private proxyReadyTimeoutMs(): number {
    return normalizePositiveMsOption(this.opts.proxyReadyTimeoutMs, DEFAULT_PROXY_READY_TIMEOUT_MS, MAX_PROXY_READY_TIMEOUT_MS);
  }

  /** 单次令牌交换超时（毫秒，默认 5000；整数 1..600000） */
  private proxyExchangeTimeoutMs(): number {
    return normalizePositiveMsOption(this.opts.proxyExchangeTimeoutMs, DEFAULT_PROXY_EXCHANGE_TIMEOUT_MS);
  }

  /** 指数退避延迟：base * 2^(attempt-1) 封顶 max，叠加有界抖动（ratio=0 时确定） */
  private proxyRetryDelay(attempt: number): number {
    return computeProxyRetryDelayMs(
      attempt,
      this.opts.proxyRetryBaseDelayMs,
      this.opts.proxyRetryMaxDelayMs,
      this.opts.proxyRetryJitterRatio,
    );
  }

  /** 事件提前唤醒退避等待的最小等待（毫秒） */
  private proxyRetryMinWakeDelayMs(): number {
    return computeProxyRetryMinWakeDelayMs(this.opts.proxyRetryBaseDelayMs, this.opts.proxyRetryMinWakeDelayMs);
  }

  /** 代理重试诊断信息（最近尝试次数与最近错误） */
  getProxyRetryDiagnostics(): { attempts: number; lastError: string | null } {
    return { attempts: this.proxyRetryAttempts, lastError: this.proxyLastError };
  }

  /** 等待退避延迟；返回 true=正常到期，false=被 stopProxy/取消/代次变化中止 */
  private waitProxyRetryDelay(delayMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const startedAt = Date.now();
      let settled = false;
      const finish = (completed: boolean): void => {
        if (settled) return;
        settled = true;
        if (this.proxyRetryTimer) {
          clearTimeout(this.proxyRetryTimer);
          this.proxyRetryTimer = null;
        }
        if (this.proxyRetryWakeTimer) {
          clearTimeout(this.proxyRetryWakeTimer);
          this.proxyRetryWakeTimer = null;
        }
        if (this.proxyRetryFinish === finish) this.proxyRetryFinish = null;
        this.proxyRetryRemainingMs = 0;
        resolve(completed);
      };
      this.proxyRetryFinish = finish;
      this.proxyRetryRemainingMs = delayMs;
      this.proxyRetryStartedAt = startedAt;
      this.proxyRetryTimer = setTimeout(() => finish(true), delayMs);
      this.proxyRetryTimer.unref?.();
    });
  }

  /** 取消 pending 的退避等待（stopProxy/断连/取消/代次变化）：等待方收到 false 并退出，不复活 */
  private cancelProxyRetryWait(): void {
    const finish = this.proxyRetryFinish;
    if (finish) finish(false);
  }

  /** 事件提前唤醒退避等待：不早于最小等待触发，避免事件密集时高频重试 */
  private wakeProxyRetry(): void {
    const finish = this.proxyRetryFinish;
    if (!finish) return;
    if (this.proxyRetryWakeTimer) return; // 已在唤醒等待中
    const elapsed = Math.max(0, Date.now() - this.proxyRetryStartedAt);
    const remaining = Math.max(0, this.proxyRetryRemainingMs - elapsed);
    const delay = Math.min(remaining, this.proxyRetryMinWakeDelayMs());
    if (this.proxyRetryTimer) {
      clearTimeout(this.proxyRetryTimer);
      this.proxyRetryTimer = null;
    }
    if (delay <= 0) {
      finish(true);
      return;
    }
    this.proxyRetryWakeTimer = setTimeout(() => {
      this.proxyRetryWakeTimer = null;
      this.proxyRetryRemainingMs = 0;
      finish(true);
    }, delay);
    this.proxyRetryWakeTimer.unref?.();
  }

  private async stopProxyInstance(proxy: DshProxyLike | null): Promise<void> {
    if (!proxy) return;
    try {
      await proxy.stop();
    } catch (err) {
      this.deps.log(`[proxy] 停止代理失败: ${String(err)}`);
    }
  }

  /** 统一生成代理 key（含令牌或 cookie 标识、目标 authority 与 WebSocket 传输方式） */
  private proxyKeyFor(token: string | null): string {
    return (token
      ? `${token}@${this.opts.host}:${this.opts.port}`
      : `cookie@${this.opts.host}:${this.opts.port}`) + `@ws=${this.opts.wsTransport ?? 'auto'}`;
  }

  /** 判断既有 proxyKey 是否对应同一目标与传输方式的令牌型代理（用于 setToken 热更新） */
  private isTokenProxyKeyForTarget(key: string | null): boolean {
    if (key === null) return false;
    const suffix = `@${this.opts.host}:${this.opts.port}@ws=${this.opts.wsTransport ?? 'auto'}`;
    return key !== `cookie${suffix}` && key.endsWith(suffix);
  }

  /** 取消/失效路径结果归类：stop/dispose 优先于代次变化，避免把停止误判为可继续 */
  private classifyProxyCancel(token: string | null, cookie: string | null, generation: number): ProxyEnsureResult {
    if (this.disposed || this.stopRequested) return 'cancelled';
    if (this.proxyGeneration !== generation) return 'superseded';
    if (this.authToken !== token || this.sessionCookie !== cookie) return 'cancelled';
    return 'cancelled';
  }

  /**
   * 确保面板嵌入代理就绪（幂等 + single-flight）：令牌/端口未变时复用，否则重建并重新交换会话 Cookie。
   * 新版 dsh 的 SameSite=Strict 会话 Cookie 在 VS Code webview（跨站子框架）中无法回传，
   * 面板必须经代理访问；旧版 dsh（无令牌）不需要代理，返回 'none'（调用方可照常就绪）。
   * 复用外来实例（无令牌但有会话 Cookie）时代理以预置 Cookie 启动，跳过令牌交换。
   * 令牌交换成功后把会话 Cookie 持久化；代理后续 401 自动刷新时通过 onCookieRefreshed 回调补写。
   * 失败时在连接窗口（默认 60s）内持续指数退避重试，窗口截止后返回 'failed'；
   * stopProxy/断连/取消会取消 pending timer 且完成后不复活（返回 'cancelled'/'superseded'）。
   */
  private ensureProxy(): Promise<ProxyEnsureResult> {
    const token = this.authToken;
    const cookie = this.sessionCookie;
    if (!token && !cookie) {
      this.deps.log('[proxy] 令牌未解析到（新版 dsh 启动行尚未输出）或旧版无令牌，跳过建代理');
      return Promise.resolve('none');
    }
    // key 含令牌或 Cookie 会话标记，以及 WebSocket 传输方式：任一变化时重建代理。
    // 传输方式决定注入到页面的 window.__DSH_WS_TRANSPORT__，旧代理无法在中途改变（需重载面板生效）。
    const key = this.proxyKeyFor(token);
    if (this.proxy && this.proxyKey === key) return Promise.resolve('ready');
    if (this.proxyEnsureInFlight && this.proxyEnsureInFlight.key === key) {
      return this.proxyEnsureInFlight.promise;
    }
    // 代次在创建 Promise 前同步递增：旧轮次立即作废，旧 pending timer 取消
    this.cancelProxyRetryWait();
    this.proxyGeneration += 1;
    this.proxyStopKind = null;
    this.proxyStopGeneration = -1;
    const generation = this.proxyGeneration;
    const oldProxy = this.proxy;
    this.proxy = null;
    this.proxyKey = null;
    this.proxyToken = null;
    this.proxyRetryAttempts = 0;
    this.proxyLastError = null;
    this.proxyDeadlineLogged = false;
    const promise = this.runEnsureProxy(key, token, cookie, generation, oldProxy);
    this.proxyEnsureInFlight = { key, promise };
    void promise.finally(() => {
      if (this.proxyEnsureInFlight?.promise === promise) this.proxyEnsureInFlight = null;
    });
    return promise;
  }

  private async runEnsureProxy(
    key: string,
    token: string | null,
    cookie: string | null,
    generation: number,
    oldProxy: DshProxyLike | null,
  ): Promise<ProxyEnsureResult> {
    await this.stopProxyInstance(oldProxy); // 先停止旧代理，再建新代理
    if (this.disposed || this.stopRequested || this.proxyGeneration !== generation
      || this.authToken !== token || this.sessionCookie !== cookie) {
      return this.classifyProxyCancel(token, cookie, generation);
    }
    const factory = this.deps.proxyFactory ?? createDefaultProxyFactory(this.deps.log);
    const deadline = Date.now() + this.proxyReadyTimeoutMs();
    let consecutiveExchangeFailures = 0;
    let cookieFallbackTried = false;

    for (;;) {
      if (this.disposed || this.stopRequested || this.proxyGeneration !== generation
        || this.authToken !== token || this.sessionCookie !== cookie) {
        return this.classifyProxyCancel(token, cookie, generation);
      }
      if (this.proxyRetryAttempts > 0 && Date.now() >= deadline) {
        this.logProxyRetryDeadline();
        return 'failed';
      }
      let initialCookie: string | undefined = token ? undefined : cookie ?? undefined;
      // 持久化 Cookie 复用快路径：仅在无新令牌，或交换连续 401/超时且存在持久化 sessionCookie 时启用；
      // 真实 DshProxy.start(initialCookie) 只跳过交换不会失败，因此先用轻量探测校验 Cookie 有效性，
      // 每个连接窗口仅尝试一次，失效/未确认则回落令牌交换（不破坏多窗口独立 peer/lastLaunchToken 语义）。
      if (token !== null && !cookieFallbackTried && consecutiveExchangeFailures >= PROXY_COOKIE_FALLBACK_AFTER_EXCHANGE_FAILURES) {
        cookieFallbackTried = true;
        const persisted = await this.loadPersistedSessionCookie();
        if (this.disposed || this.stopRequested || this.proxyGeneration !== generation
          || this.authToken !== token || this.sessionCookie !== cookie) {
          return this.classifyProxyCancel(token, cookie, generation);
        }
        if (persisted) {
          const cookieName = persisted.split('=')[0];
          const probeTimeoutMs = Math.min(this.proxyExchangeTimeoutMs(), this.startupProbeTimeout());
          const probe = await this.deps.probeService(this.opts.host, this.opts.port, probeTimeoutMs, undefined, persisted);
          if (this.disposed || this.stopRequested || this.proxyGeneration !== generation
            || this.authToken !== token || this.sessionCookie !== cookie) {
            return this.classifyProxyCancel(token, cookie, generation);
          }
          if (probe === 'dsh') {
            initialCookie = persisted;
            this.deps.log(`[proxy] 令牌交换连续失败 ${consecutiveExchangeFailures} 次，持久化会话 Cookie（${cookieName}）校验有效，尝试以该 Cookie 复用`);
          } else if (probe === 'dsh-unauthenticated') {
            this.deps.log(`[proxy] 持久化会话 Cookie（${cookieName}）校验失效（dsh 明确拒绝），清除后回落令牌交换`);
            await this.forgetSessionCookie();
            if (this.disposed || this.stopRequested || this.proxyGeneration !== generation
              || this.authToken !== token || this.sessionCookie !== cookie) {
              return this.classifyProxyCancel(token, cookie, generation);
            }
          } else {
            this.deps.log(`[proxy] 持久化会话 Cookie（${cookieName}）校验未确认（${probe}），保留凭据并回落令牌交换`);
          }
        }
      }
      const attempt = this.proxyRetryAttempts + 1;
      this.proxyRetryAttempts = attempt;
      let proxy: DshProxyLike | null = null;
      try {
        proxy = factory({
          target: { host: this.opts.host, port: this.opts.port },
          token: token ?? '',
          initialCookie,
          proxyPort: this.opts.proxyPort ?? 0,
          storageSnapshotGetter: this.deps.storageSnapshotGetter,
          wsTransport: this.opts.wsTransport ?? 'auto',
          exchangeTimeoutMs: this.proxyExchangeTimeoutMs(),
          // 代理转发 401 自动重新交换 / setToken 刷新 Cookie 时通知管理器重新持久化；
          // 按当前代理身份/代次与当前绑定令牌校验（setToken 热更新后旧闭包仍可持久化），
          // stop/dispose/替换/凭据变化后旧代理回调一律忽略（防泄漏/循环）。
          onCookieRefreshed: (refreshed: string) => {
            if (this.disposed || this.stopRequested) return;
            if (this.proxyGeneration !== generation) return;
            if (this.proxy === proxy) {
              // 已安装为当前代理：按当前绑定令牌校验（支持热更新后旧闭包继续持久化）
              if (this.proxyToken !== this.authToken) return;
            } else if (this.proxy === null) {
              // 启动交换阶段（代理尚未挂回）：按创建时凭据校验
              if (this.authToken !== token || this.sessionCookie !== cookie) return;
            } else {
              return;
            }
            if (token === null && this.sessionCookie !== cookie) return;
            void this.persistSessionCookie(refreshed);
          },
        });
        await proxy.start();
        if (this.disposed || this.stopRequested || this.proxyGeneration !== generation) {
          this.deps.log('[proxy] 代理启动完成前已被停止/替换，丢弃本次实例（避免悬挂代理与错位 proxyKey）');
          await this.stopProxyInstance(proxy);
          return this.classifyProxyCancel(token, cookie, generation);
        }
        if (this.authToken !== token || this.sessionCookie !== cookie) {
          await this.stopProxyInstance(proxy);
          return 'cancelled';
        }
        this.proxy = proxy;
        this.proxyKey = key;
        this.proxyToken = token;
        this.proxyLastError = null;
        this.proxyRetryAttempts = 0; // 成功重置退避
        this.proxyDeadlineLogged = false;
        this.deps.log(`[proxy] 面板嵌入代理已启动（第 ${attempt} 次尝试）: ${proxy.url}（webview 无 Cookie 访问）`);
        if (token !== null) {
          const session = proxy.sessionCookie;
          if (typeof session === 'string' && session) await this.persistSessionCookie(session);
        }
        return 'ready';
      } catch (err) {
        if (this.proxyGeneration !== generation) {
          return this.classifyProxyCancel(token, cookie, generation); // 已被新一轮接管：勿清空新代理/继续重试
        }
        if (this.disposed || this.stopRequested) return 'cancelled';
        if (this.authToken !== token || this.sessionCookie !== cookie) return 'cancelled';
        this.proxy = null;
        this.proxyKey = null;
        this.proxyLastError = String(err);
        // token 模式且未走 Cookie 快路径的启动失败记为 exchange 连续失败（用于触发 Cookie 复用快路径）
        if (token !== null && initialCookie === undefined) consecutiveExchangeFailures += 1;
        if (!this.dshProbeReady) {
          // 探针未显示 DSH 就绪：不做连续长耗时 exchange 重试，留待探针就绪事件触发
          this.pendingProxyTrigger = true;
          this.deps.log(`[proxy] 面板嵌入代理首试失败（第 ${attempt} 次），探针尚未显示 DSH 就绪，等待探针就绪后重试: ${String(err)}`);
          return 'failed';
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          this.logProxyRetryDeadline();
          return 'failed';
        }
        const delay = Math.min(this.proxyRetryDelay(attempt), remaining);
        this.deps.log(`[proxy] 面板嵌入代理启动失败（第 ${attempt} 次），${delay}ms 后重试: ${String(err)}`);
        const completed = await this.waitProxyRetryDelay(delay);
        if (!completed) return this.classifyProxyCancel(token, cookie, generation);
        if (this.disposed || this.stopRequested || this.proxyGeneration !== generation
          || this.authToken !== token || this.sessionCookie !== cookie) {
          return this.classifyProxyCancel(token, cookie, generation);
        }
      }
    }
  }

  private logProxyRetryDeadline(): void {
    if (this.proxyDeadlineLogged) return;
    this.proxyDeadlineLogged = true;
    this.deps.log(
      `[proxy] 面板嵌入代理重试截止（可重试：连接窗口 ${this.proxyReadyTimeoutMs()}ms 已到，尝试 ${this.proxyRetryAttempts} 次），面板将显示可重试失败页，最近错误: ${this.proxyLastError ?? '无'}`,
    );
  }

  private async loadPersistedSessionCookie(): Promise<string | null> {
    const store = this.deps.cookieStore;
    if (!store) return null;
    try {
      return await store.load(this.opts.host, this.opts.port);
    } catch (err) {
      this.deps.log(`[proxy] 读取持久化会话 Cookie 失败: ${String(err)}`);
      return null;
    }
  }

  /** 停止面板嵌入代理（幂等）；代次递增使进行中的 ensureProxy 结果作废，并取消 pending 退避 timer */
  private async stopProxy(kind: 'disconnect' | 'other' = 'other'): Promise<void> {
    this.proxyGeneration += 1;
    this.proxyStopKind = kind;
    this.proxyStopGeneration = this.proxyGeneration;
    this.cancelProxyRetryWait();
    this.proxyEnsureInFlight = null;
    this.proxyRetryAttempts = 0;
    this.proxyLastError = null;
    this.proxyDeadlineLogged = false;
    this.pendingProxyTrigger = false;
    const proxy = this.proxy;
    this.proxy = null;
    this.proxyKey = null;
    this.proxyToken = null;
    await this.stopProxyInstance(proxy);
  }

  /** 应用新配置；仅 host/port 变化且自启服务在跑时自动重启（其余项原地生效） */
  reconfigure(rawOpts: ManagerOptions): Promise<ServiceSnapshot> {
    // 与构造函数同款归一化（见 constructor 注释）：空串/纯空白 externalToken = 未配置。
    // 缺这一步时，在「已就绪」状态下清空 dsh.externalToken 会得到 authToken=''（而非 null）
    // 且 sessionCookie 被置 null，ensureProxy 于是跳过建代理 → 当前窗口面板直接断开。
    let opts: ManagerOptions =
      rawOpts.externalToken !== undefined && rawOpts.externalToken.trim() === ''
        ? { ...rawOpts, externalToken: undefined }
        : rawOpts;
    const portActuallyChanged = opts.port !== this.originalPort;
    const hostChanged = this.opts.host !== opts.host;
    const targetChanged = hostChanged || portActuallyChanged;
    const tokenChanged = this.opts.externalToken !== opts.externalToken;
    const transportChanged = (this.opts.wsTransport ?? 'auto') !== (opts.wsTransport ?? 'auto');
    this.originalPort = opts.port;
    if (!portActuallyChanged && this.opts.port !== opts.port) {
      opts = { ...opts, port: this.opts.port };
    }
    this.opts = opts;
    if (targetChanged) {
      this.conflictAbandoned = null; // 端口/主机变更：旧记忆不适用，清除避免误短路
      this.conflictAbandonLogged = false;
      if (this.child) return this.restart();
      // 复用外部服务时只更新地址展示，实际可达性由下次 ensureRunning 重新探测
      if (this.snapshot.state === 'ready') {
        // 目标端口变化但无自启子进程：代理目标失效，销毁后由下次就绪重建
        this.sessionCookie = null; // 旧地址的会话 Cookie 不再适用（新地址凭据由下次复用时验证）
        void this.stopProxy();
        this.set({ url: this.url(), embedUrl: null });
      }
    } else if (tokenChanged && !this.child && this.snapshot.state === 'ready') {
      // 外部令牌变化（复用外部实例场景）：立即换令牌刷新地址与代理（下次探测用新令牌）
      this.authToken = this.opts.externalToken ?? null;
      this.sessionCookie = null; // 令牌模式：会话改为令牌交换，不再使用旧 Cookie
      void (async () => {
        const outcome = await this.ensureProxy(); // key 含令牌：变化时自动重建代理并重新交换
        if (this.disposed || this.stopRequested) return;
        this.set({ url: this.url(), embedUrl: outcome === 'ready' ? this.proxy?.url ?? null : null });
      })();
    } else if (transportChanged && this.snapshot.state === 'ready') {
      // WebSocket 传输方式变化：页面注入标记由代理生成，重建代理以让新配置在下次面板重载时生效
      this.proxyKey = null;
      void (async () => {
        await this.stopProxy();
        const outcome = await this.ensureProxy();
        if (this.disposed || this.stopRequested) return;
        this.set({ embedUrl: outcome === 'ready' ? this.proxy?.url ?? null : null });
      })();
    }
    return Promise.resolve(this.getSnapshot());
  }

  /** stopOnExit=false 时保持服务运行：移除父进程退出杀子钩子 */
  setExitBehavior(keepAlive: boolean): void {
    if (keepAlive) {
      process.removeListener('exit', this.parentExitHook);
    } else if (!process.listeners('exit').includes(this.parentExitHook)) {
      process.once('exit', this.parentExitHook);
    }
  }

  /** 清理：移除钩子与监听器（不杀子进程，停止由 stop() 决定）；
   * 仍有活跃子进程时保留父进程退出钩子，防止启动流程中被 dispose 后成孤儿。
   * 证实无杀伤路径：dispose 只清嵌入代理/监听器与（无子进程时的）exit
   * 钩子，绝不调用 stop/kill——移交场景（child 存活 + skipExitKill=true）deactivate
   * 尾部调用本方法后，子进程由保留的 exit 钩子按 skipExitKill/sharedUseSignaled 决策。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // 清理手动重连等待中的轮询定时器并唤醒等待循环（循环内 disposed 守卫会立即返回）
    if (this.reconnectWaitTimer) {
      clearTimeout(this.reconnectWaitTimer);
      this.reconnectWaitTimer = null;
    }
    if (this.reconnectWaitResolve) {
      const resolve = this.reconnectWaitResolve;
      this.reconnectWaitResolve = null;
      resolve();
    }
    this.stopLeaseHeartbeat();
    // best effort：清掉本窗口租约，避免管理器销毁后残留（deactivate 已先 releaseOnExit 注销过，幂等）
    const leases = this.deps.usersLeases;
    if (leases) {
      void leases.remove(this.selfId).catch(() => { /* 尽力而为 */ });
    }
    void this.stopProxy();
    if (!this.child) process.removeListener('exit', this.parentExitHook);
    this.listeners.clear();
  }
}
