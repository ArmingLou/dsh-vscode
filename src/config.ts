// src/config.ts — dsh.* 设置项读取与规范化
// 纯函数（normalizeConfig / isLoopbackHost）不依赖 vscode，可直接单测；
// readConfig 是 vscode 设置的薄封装，供 extension.ts 使用。
import * as vscode from 'vscode';
import { normalizeShortcutMap } from '../bridge-client/lib/core.js';

/** 用户可配置的原始值（可能缺失/非法） */
export interface RawDshConfig {
  host?: string;
  port?: number;
  autoStart?: boolean;
  stopOnExit?: boolean;
  extraArgs?: string[];
  /** 是否启用桥接（dsh.bridge.enabled） */
  bridgeEnabled?: boolean;
  /** 多根工作区取第几个根目录（dsh.workspaceRootIndex） */
  workspaceRootIndex?: number;
  /** 是否抑制桥接警告（dsh.bridge.silenceWarning） */
  silenceWarning?: boolean;
  /** dsh 可执行文件绝对路径（空串 = 用 PATH 里的 dsh） */
  executablePath?: string;
  /** 是否在启动 dsh web 时允许打开浏览器（默认 false，即默认追加 --no-open） */
  openInBrowser?: boolean;
  /** 是否启用 SSH Remote 等远程场景（在远端运行 dsh 并建立隧道；默认关闭） */
  remoteEnabled?: boolean;
  /** 模型无视觉能力时是否自动把图片降级为文本+路径转发（默认开启） */
  imageFallback?: boolean;
  /** 桥接快捷键映射（dsh.bridge.shortcuts：组合键 → VS Code 命令 id，覆盖默认映射） */
  shortcuts?: Record<string, string>;
  /**
   * 外部已启动 dsh web 服务的访问令牌（dsh.externalToken）：
   * 终端里已手动启动 dsh web 时，插件无法获得其动态令牌，填这里即可复用该服务。
   * 接受完整 URL（`http://host:port/?token=XXX`）或纯令牌字符串，自动归一化。
   */
  externalToken?: string;
  /** 是否记住并自动重试「最后一次启动令牌」（对应设置 dsh.rememberLaunchToken，默认 true） */
  rememberLaunchToken?: boolean;
  /**
   * 工作区自动切换路径（dsh.bridge.workspaceSwitch）：
   * auto（默认，uiWorkspace API 优先 + DOM 回退）/ api（强制 API）/
   * dom（强制 DOM 回退，排障用）。
   */
  workspaceSwitch?: string;
  /**
   * 面板代理监听端口（dsh.proxyPort）：
   * 固定端口让 iframe origin 在重连后稳定，保留 localStorage（如「已审阅」标记）；
   * 设为 0 表示每次随机（旧行为）。非法值回落 47880（远离 dsh 端口自动 +1..+50 的候选区间）。
   */
  proxyPort?: number;
  /**
   * 面板页面 WebSocket 传输方式（dsh.wsTransport）：
   * auto（默认，WebKit 非 Chromium 走 HTTP 隧道，其余原生 ws）/ native（强制原生）/
   * tunnel（强制隧道，即使 Chromium/Electron 也走隧道）。
   */
  wsTransport?: string;
  /** 面板代理就绪连接窗口（毫秒，整数 1..3600000，默认 60000）；非法回退默认 */
  proxyReadyTimeoutMs?: number;
  /** 代理重试指数退避基础间隔（毫秒，默认 250） */
  proxyRetryBaseDelayMs?: number;
  /** 代理重试指数退避上限间隔（毫秒，默认 4000） */
  proxyRetryMaxDelayMs?: number;
  /** 代理重试退避抖动比例（0~1，默认 0.2） */
  proxyRetryJitterRatio?: number;
  /** 事件提前唤醒退避等待的最小等待（毫秒，默认 250；允许 0） */
  proxyRetryMinWakeDelayMs?: number;
  /** 单次令牌交换超时（毫秒，默认 5000） */
  proxyExchangeTimeoutMs?: number;
  /** 启动期探测轮询退避上限（毫秒，默认 2000） */
  probeBackoffMaxMs?: number;
}

/** 规范化后的配置（均有合法默认值） */
export interface DshConfig {
  host: string;
  port: number;
  autoStart: boolean;
  stopOnExit: boolean;
  extraArgs: string[];
  /** 是否启用桥接（dsh.bridge.enabled） */
  bridgeEnabled: boolean;
  /** 多根工作区取第几个根目录（dsh.workspaceRootIndex） */
  workspaceRootIndex: number;
  /** 是否抑制桥接警告（dsh.bridge.silenceWarning） */
  silenceWarning: boolean;
  /** dsh 可执行文件绝对路径（空串 = 用 PATH 里的 dsh） */
  executablePath: string;
  /** 是否允许 dsh web 启动时打开浏览器（true=不追加 --no-open） */
  openInBrowser: boolean;
  /** 是否启用远程（SSH Remote/WSL/Dev Container/Codespaces）隧道支持 */
  remoteEnabled: boolean;
  /** 非视觉模型下发图自动降级为文本+路径转发 */
  imageFallback: boolean;
  /** 桥接快捷键映射（组合键 → VS Code 命令 id；已在 normalizeConfig 中与默认映射合并） */
  shortcuts: Record<string, string>;
  /** 外部已启动 dsh web 服务的访问令牌（空串 = 未配置；已归一化为纯令牌） */
  externalToken: string;
  /** 是否记住并自动重试「最后一次启动令牌」 */
  rememberLaunchToken: boolean;
  /** 工作区自动切换路径（auto/api/dom，已校验） */
  workspaceSwitch: 'auto' | 'api' | 'dom';
  /** 面板代理监听端口（0=随机，>0=固定；已校验为 0..65535 整数） */
  proxyPort: number;
  /** 面板页面 WebSocket 传输方式（auto/native/tunnel，已校验） */
  wsTransport: 'auto' | 'native' | 'tunnel';
  /** 面板代理就绪连接窗口（毫秒，整数 1..3600000，默认 60000） */
  proxyReadyTimeoutMs: number;
  /** 代理重试指数退避基础间隔（毫秒，默认 250） */
  proxyRetryBaseDelayMs: number;
  /** 代理重试指数退避上限间隔（毫秒，默认 4000） */
  proxyRetryMaxDelayMs: number;
  /** 代理重试退避抖动比例（0~1，默认 0.2） */
  proxyRetryJitterRatio: number;
  /** 事件提前唤醒退避等待的最小等待（毫秒，默认 250） */
  proxyRetryMinWakeDelayMs: number;
  /** 单次令牌交换超时（毫秒，默认 5000） */
  proxyExchangeTimeoutMs: number;
  /** 启动期探测轮询退避上限（毫秒，默认 2000） */
  probeBackoffMaxMs: number;
}

/**
 * 默认桥接快捷键映射（v0.3.2）。
 * 组合键写法：修饰键（cmd/ctrl/alt/shift）+ 按键（字母、0-9、`、escape、f1-f24 等），如 "cmd+1"。
 * 默认值取作者 keybindings.json 的自定义绑定（cmd+2 在该文件出现两次，按 VS Code「后者生效」取 togglePanel）；
 * 反引号键（cmd+` 等）未内置默认映射，需要时可用 dsh.bridge.shortcuts 自行添加。
 */
export const DEFAULT_SHORTCUTS: Record<string, string> = {
  'cmd+1': 'workbench.action.toggleAuxiliaryBar',
  'cmd+2': 'workbench.action.togglePanel',
  'cmd+3': 'workbench.action.toggleSidebarVisibility',
  'cmd+escape': 'workbench.action.toggleMaximizedPanel',
  'ctrl+1': 'workbench.action.toggleAuxiliaryBar',
  'ctrl+2': 'workbench.action.togglePanel',
  'ctrl+3': 'workbench.action.toggleSidebarVisibility',
  'ctrl+escape': 'workbench.action.toggleMaximizedPanel',
};

/** 默认配置 */
export const DEFAULTS: DshConfig = {
  host: '127.0.0.1',
  port: 3080,
  autoStart: true,
  stopOnExit: true,
  extraArgs: [],
  bridgeEnabled: true,
  workspaceRootIndex: 0,
  silenceWarning: false,
  executablePath: '',
  openInBrowser: false,
  remoteEnabled: false,
  imageFallback: true,
  shortcuts: DEFAULT_SHORTCUTS,
  externalToken: '',
  rememberLaunchToken: true,
  workspaceSwitch: 'auto',
  proxyPort: 0,
  wsTransport: 'auto',
  proxyReadyTimeoutMs: 60000,
  proxyRetryBaseDelayMs: 250,
  proxyRetryMaxDelayMs: 4000,
  proxyRetryJitterRatio: 0.2,
  proxyRetryMinWakeDelayMs: 250,
  proxyExchangeTimeoutMs: 5000,
  probeBackoffMaxMs: 2000,
};

/**
 * 归一化外部访问令牌：接受完整 URL（`http://host:port/?token=XXX`）或纯令牌字符串。
 * 纯函数，便于单测；空串/空白 → 空串（未配置）。
 */
export function normalizeExternalToken(input: string): string {
  const v = input.trim();
  if (v === '') return '';
  // 兼容粘贴完整启动行（如 "dsh web: http://127.0.0.1:3080/?token=XXX (LAN: ...)"）：
  // 令牌是 base64url，遇空格 / & / ) 即结束
  const m = /[?&]token=([^&\s)]+)/.exec(v);
  return m ? decodeURIComponent(m[1]) : v;
}

/** 安全边界：仅允许回环地址 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 判断是否为回环地址 */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

/**
 * 规范化原始配置：非法值回退默认并记录错误描述
 * （安全规则：host 只允许回环地址，端口必须为 0..65535 的整数）
 */
export function normalizeConfig(raw: RawDshConfig): { config: DshConfig; errors: string[] } {
  const errors: string[] = [];

  // 缺失与非法需区分：字段未配置时静默回退默认（不算错误），
  // 只有提供了非法值才记录错误并回退默认。
  let host: string;
  if (typeof raw.host !== 'string') {
    host = DEFAULTS.host;
  } else {
    host = raw.host.trim();
    if (!isLoopbackHost(host)) {
      errors.push(`dsh.host must be a loopback address, got ${JSON.stringify(raw.host)}`);
      host = DEFAULTS.host;
    }
  }

  let port = raw.port;
  if (port === undefined) {
    port = DEFAULTS.port;
  } else if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    errors.push(`dsh.port must be an integer in 0..65535, got ${JSON.stringify(raw.port)}`);
    port = DEFAULTS.port;
  }

  const autoStart = typeof raw.autoStart === 'boolean' ? raw.autoStart : DEFAULTS.autoStart;
  const stopOnExit = typeof raw.stopOnExit === 'boolean' ? raw.stopOnExit : DEFAULTS.stopOnExit;
  const extraArgs = Array.isArray(raw.extraArgs)
    ? raw.extraArgs.filter((a): a is string => typeof a === 'string')
    : DEFAULTS.extraArgs;

  // 布尔设置沿用 autoStart 的缺省处理模式：仅接受布尔值，否则回退默认（不记错误）
  const bridgeEnabled = typeof raw.bridgeEnabled === 'boolean' ? raw.bridgeEnabled : DEFAULTS.bridgeEnabled;
  const silenceWarning = typeof raw.silenceWarning === 'boolean' ? raw.silenceWarning : DEFAULTS.silenceWarning;

  // workspaceRootIndex：必须为非负整数，非法值回退默认并记录错误
  let workspaceRootIndex: number;
  if (raw.workspaceRootIndex === undefined) {
    workspaceRootIndex = DEFAULTS.workspaceRootIndex;
  } else if (
    typeof raw.workspaceRootIndex !== 'number' ||
    !Number.isInteger(raw.workspaceRootIndex) ||
    raw.workspaceRootIndex < 0
  ) {
    errors.push(`dsh.workspaceRootIndex must be a non-negative integer, got ${JSON.stringify(raw.workspaceRootIndex)}`);
    workspaceRootIndex = DEFAULTS.workspaceRootIndex;
  } else {
    workspaceRootIndex = raw.workspaceRootIndex;
  }

  // executablePath：非字符串静默回退默认 ''；空字符串合法（表示用 PATH 里的 dsh）
  const executablePath = typeof raw.executablePath === 'string' ? raw.executablePath : DEFAULTS.executablePath;

  // 外部访问令牌：非字符串静默回退默认 ''；接受完整 URL 或纯令牌，归一化为纯令牌
  const externalToken =
    typeof raw.externalToken === 'string' ? normalizeExternalToken(raw.externalToken) : DEFAULTS.externalToken;

  // 是否记住最后一次启动令牌：仅接受布尔，否则回退默认 true（不记错误）
  const rememberLaunchToken = typeof raw.rememberLaunchToken === 'boolean' ? raw.rememberLaunchToken : DEFAULTS.rememberLaunchToken;

  // v0.3.0 新布尔设置：沿用 bridgeEnabled 的缺省处理——仅接受布尔，否则回退默认（不记错误）
  const openInBrowser = typeof raw.openInBrowser === 'boolean' ? raw.openInBrowser : DEFAULTS.openInBrowser;
  const remoteEnabled = typeof raw.remoteEnabled === 'boolean' ? raw.remoteEnabled : DEFAULTS.remoteEnabled;
  const imageFallback = typeof raw.imageFallback === 'boolean' ? raw.imageFallback : DEFAULTS.imageFallback;

  // v0.3.2 快捷键映射：对象 { 组合键: 命令 id }；非对象或全部条目非法时回退默认并记录错误，
  // 合法条目与默认映射合并（用户条目覆盖同名组合键、可自由扩展新组合键）。
  let shortcuts: Record<string, string>;
  if (raw.shortcuts === undefined) {
    shortcuts = DEFAULTS.shortcuts;
  } else {
    const normalized = normalizeShortcutMap(raw.shortcuts);
    if (Object.keys(normalized).length === 0) {
      errors.push(`dsh.bridge.shortcuts must be an object of { combo: commandId }, got ${JSON.stringify(raw.shortcuts)}`);
      shortcuts = DEFAULTS.shortcuts;
    } else {
      shortcuts = { ...DEFAULTS.shortcuts, ...normalized };
    }
  }

  // dsh.bridge.workspaceSwitch：auto/api/dom 三值白名单。
  // 缺失静默回退默认 auto；提供了非法值记错误并回退默认（与 workspaceRootIndex 同模式）。
  let workspaceSwitch: 'auto' | 'api' | 'dom';
  if (raw.workspaceSwitch === undefined) {
    workspaceSwitch = DEFAULTS.workspaceSwitch;
  } else if (
    raw.workspaceSwitch !== 'auto' &&
    raw.workspaceSwitch !== 'api' &&
    raw.workspaceSwitch !== 'dom'
  ) {
    errors.push(`dsh.bridge.workspaceSwitch must be one of auto/api/dom, got ${JSON.stringify(raw.workspaceSwitch)}`);
    workspaceSwitch = DEFAULTS.workspaceSwitch;
  } else {
    workspaceSwitch = raw.workspaceSwitch;
  }

  let proxyPort: number;
  if (raw.proxyPort === undefined) {
    proxyPort = DEFAULTS.proxyPort;
  } else if (typeof raw.proxyPort !== 'number' || !Number.isInteger(raw.proxyPort) || raw.proxyPort < 0 || raw.proxyPort > 65535) {
    errors.push(`dsh.proxyPort must be an integer in 0..65535, got ${JSON.stringify(raw.proxyPort)}`);
    proxyPort = DEFAULTS.proxyPort;
  } else {
    proxyPort = raw.proxyPort;
  }

  // dsh.wsTransport：auto/native/tunnel 三值白名单。
  // 缺失静默回退默认 auto；提供了非法值记错误并回退默认（与 workspaceSwitch 同模式）。
  let wsTransport: 'auto' | 'native' | 'tunnel';
  if (raw.wsTransport === undefined) {
    wsTransport = DEFAULTS.wsTransport;
  } else if (raw.wsTransport !== 'auto' && raw.wsTransport !== 'native' && raw.wsTransport !== 'tunnel') {
    errors.push(`dsh.wsTransport must be one of auto/native/tunnel, got ${JSON.stringify(raw.wsTransport)}`);
    wsTransport = DEFAULTS.wsTransport;
  } else {
    wsTransport = raw.wsTransport;
  }

  const normalizeNumeric = (
    rawValue: number | undefined,
    key: string,
    fallback: number,
    check: (v: number) => boolean,
    desc: string,
  ): number => {
    if (rawValue === undefined) return fallback;
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue) || !check(rawValue)) {
      errors.push(`${key} must be ${desc}, got ${JSON.stringify(rawValue)}`);
      return fallback;
    }
    return rawValue;
  };
  const msInteger = (min: number, max: number): ((v: number) => boolean) => (v: number): boolean =>
    Number.isInteger(v) && v >= min && v <= max;
  const unitRatio = (v: number): boolean => v >= 0 && v <= 1;
  // 毫秒配置与 package.json schema 对齐：整数，minimum 1（minWake 允许 0），maximum 受限
  const proxyReadyTimeoutMs = normalizeNumeric(raw.proxyReadyTimeoutMs, 'dsh.proxyReadyTimeoutMs', DEFAULTS.proxyReadyTimeoutMs, msInteger(1, 3600000), 'an integer in 1..3600000 (milliseconds)');
  const proxyRetryBaseDelayMs = normalizeNumeric(raw.proxyRetryBaseDelayMs, 'dsh.proxyRetryBaseDelayMs', DEFAULTS.proxyRetryBaseDelayMs, msInteger(1, 600000), 'an integer in 1..600000 (milliseconds)');
  const proxyRetryMaxDelayMs = normalizeNumeric(raw.proxyRetryMaxDelayMs, 'dsh.proxyRetryMaxDelayMs', DEFAULTS.proxyRetryMaxDelayMs, msInteger(1, 600000), 'an integer in 1..600000 (milliseconds)');
  const proxyRetryJitterRatio = normalizeNumeric(raw.proxyRetryJitterRatio, 'dsh.proxyRetryJitterRatio', DEFAULTS.proxyRetryJitterRatio, unitRatio, 'a finite number in 0..1');
  const proxyRetryMinWakeDelayMs = normalizeNumeric(raw.proxyRetryMinWakeDelayMs, 'dsh.proxyRetryMinWakeDelayMs', DEFAULTS.proxyRetryMinWakeDelayMs, msInteger(0, 600000), 'an integer in 0..600000 (milliseconds)');
  const proxyExchangeTimeoutMs = normalizeNumeric(raw.proxyExchangeTimeoutMs, 'dsh.proxyExchangeTimeoutMs', DEFAULTS.proxyExchangeTimeoutMs, msInteger(1, 600000), 'an integer in 1..600000 (milliseconds)');
  const probeBackoffMaxMs = normalizeNumeric(raw.probeBackoffMaxMs, 'dsh.probeBackoffMaxMs', DEFAULTS.probeBackoffMaxMs, msInteger(1, 600000), 'an integer in 1..600000 (milliseconds)');

  return {
    config: {
      host, port, autoStart, stopOnExit, extraArgs, bridgeEnabled, workspaceRootIndex,
      silenceWarning, executablePath, openInBrowser, remoteEnabled, imageFallback, shortcuts,
      externalToken, rememberLaunchToken, workspaceSwitch, proxyPort, wsTransport,
      proxyReadyTimeoutMs, proxyRetryBaseDelayMs, proxyRetryMaxDelayMs, proxyRetryJitterRatio,
      proxyRetryMinWakeDelayMs, proxyExchangeTimeoutMs, probeBackoffMaxMs,
    },
    errors,
  };
}

/** 从 VS Code 设置读取（薄封装，供 extension.ts 使用） */
export function readConfig(): { config: DshConfig; errors: string[] } {
  const ws = vscode.workspace.getConfiguration('dsh');
  return normalizeConfig({
    host: ws.get<string>('host'),
    port: ws.get<number>('port'),
    autoStart: ws.get<boolean>('autoStart'),
    stopOnExit: ws.get<boolean>('stopOnExit'),
    extraArgs: ws.get<string[]>('extraArgs'),
    bridgeEnabled: ws.get<boolean>('bridge.enabled'),
    workspaceRootIndex: ws.get<number>('workspaceRootIndex'),
    silenceWarning: ws.get<boolean>('bridge.silenceWarning'),
    executablePath: ws.get<string>('executablePath'),
    openInBrowser: ws.get<boolean>('openInBrowser'),
    remoteEnabled: ws.get<boolean>('remote.enabled'),
    imageFallback: ws.get<boolean>('image.fallback'),
    shortcuts: ws.get<Record<string, string>>('bridge.shortcuts'),
    externalToken: ws.get<string>('externalToken'),
    rememberLaunchToken: ws.get<boolean>('rememberLaunchToken'),
    workspaceSwitch: ws.get<string>('bridge.workspaceSwitch'),
    proxyPort: ws.get<number>('proxyPort'),
    wsTransport: ws.get<string>('wsTransport'),
    proxyReadyTimeoutMs: ws.get<number>('proxyReadyTimeoutMs'),
    proxyRetryBaseDelayMs: ws.get<number>('proxyRetryBaseDelayMs'),
    proxyRetryMaxDelayMs: ws.get<number>('proxyRetryMaxDelayMs'),
    proxyRetryJitterRatio: ws.get<number>('proxyRetryJitterRatio'),
    proxyRetryMinWakeDelayMs: ws.get<number>('proxyRetryMinWakeDelayMs'),
    proxyExchangeTimeoutMs: ws.get<number>('proxyExchangeTimeoutMs'),
    probeBackoffMaxMs: ws.get<number>('probeBackoffMaxMs'),
  });
}
