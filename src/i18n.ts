// src/i18n.ts — 动态文案字典
// 规则：VS Code 显示语言（vscode.env.language）以 zh- 开头 → 简体中文；
//       其余任何语言 → 英文。静态文案（package.nls.*.json）由 VS Code 自行处理，
//       本模块只负责运行时动态文案（状态栏、占位页、错误提示、日志等）。
const messages = {
  en: {
    // 面板占位页
    'panel.loading': 'Starting DSH service…',
    'panel.connecting': 'Establishing secure connection…',
    'panel.errorTitle': 'Failed to start DSH service',
    'panel.disconnectedTitle': 'DSH service disconnected',
    'panel.detachedTitle': 'Disconnected (DSH service keeps running)',
    'panel.reconnect': 'Reconnect',
    'panel.retry': 'Retry',
    'panel.troubleHint': 'The DSH page did not load (blank or unresponsive).',
    'panel.troubleReload': 'Reload Page',
    'panel.troubleRetryBridge': 'Retry Bridge Install',
    'panel.openExternal': 'Open in Browser',
    'panel.remoteDisabled': 'SSH Remote support is disabled. Enable "dsh.remote.enabled" in settings, then reload the window.',
    'panel.openSettings': 'Open Settings',
    'panel.restart': 'Restart Service',
    'panel.stop': 'Stop Service',
    'panel.copyUrl': 'Copy URL',
    'panel.showLogs': 'Show Logs',
    // 错误原因（error 字段存的 i18n 键）
    'err.portOccupied': 'Port {port} is occupied by another program. Change dsh.port in settings, then retry.',
    'err.dshNotFound': 'The dsh command was not found. Install DeepSeek Harness first.',
    'err.nodeNotFound': 'Node.js (node.exe) was not found in PATH. Install Node.js or add it to PATH, then restart VS Code.',
    'err.spawnEinval': 'Failed to start dsh: invalid spawn parameters (working directory: {cwd}). Try opening a local folder, or set dsh.executablePath in settings.',
    'err.startTimeout': 'Service did not become ready within {seconds}s. See the DSH log for details.',
    'err.startCrashed': 'The DSH service exited unexpectedly. See the DSH log for details.',
    'err.notRunning': 'DSH service is not running and auto-start is disabled.',
    'err.loadFailed': 'Unable to load the DSH page.',
    'err.proxyFailed': 'Panel proxy failed to connect within {seconds}s. See the DSH log for details.',
    // 状态栏
    'status.running': 'DSH: Running',
    'status.starting': 'DSH: Starting',
    'status.failed': 'DSH: Failed',
    'status.stopped': 'DSH: Stopped',
    // 通知
    'info.urlCopied': 'URL copied: {url}',
    'info.notReady': 'DSH service is not ready yet.',
    'info.stopped': 'DSH service stopped.',
    'msg.portFallback':
      'Port {port} is occupied by another program. Temporarily using port {fallback} for this session (your dsh.port setting is unchanged).',
    // 端口冲突强制三选一（modal）
    'msg.portConflict':
      'DSH web is already running at {authority} (possibly started from another terminal or window) and this window cannot authenticate with it. Choose how to proceed:',
    'msg.portConflictDetail':
      '"Enter Token" reuses that instance: paste the full URL with token from its startup output (e.g. "dsh web: http://127.0.0.1:3080/?token=…"). "Use Another Port" starts a new instance on a free port. "Retry" re-detects the port.',
    'msg.portConflictTokenFailed':
      'The token did not work for {authority} (invalid token, or the instance has changed). Choose how to proceed:',
    'conflict.enterToken': 'Enter Token',
    'conflict.useOtherPort': 'Use Another Port',
    'conflict.retry': 'Retry',
    'conflict.tokenPrompt':
      'Paste the full URL with token from the DSH startup output (e.g. "dsh web: http://{authority}/?token=…") or the raw token.',
    'conflict.tokenPlaceholder': 'http://127.0.0.1:3080/?token=… or raw token',
    'msg.logsCopied': 'DSH logs copied to the clipboard. Paste them into your bug report.',
    'msg.imageCacheCleaned': 'Cleaned up {count} image-fallback temp file(s) from the workspace.',
    // 复用窗口「停止服务」的共享服务强停（对话框与提示）
    'stop.sharedPrompt':
      'The DSH service at {authority} is running from another window. Stopping it will disconnect every window currently using it. Choose how to proceed:',
    'stop.sharedPromptStale':
      'The DSH service at {authority} is still running, but the record of the window that started it is missing or stale. Stopping it will disconnect every window currently using it. Choose how to proceed:',
    'stop.sharedPromptExternal':
      'A live DSH service is running at {authority}, but this window could not find the record of what started it. Stopping it will disconnect every window currently using it. Choose how to proceed:',
    'stop.sharedPromptNoPid':
      'A DSH service is still running at {authority}, but this window could not locate its process, so it cannot be force-stopped from here. You can disconnect this window only.',
    'stop.noPid':
      'Could not locate the process behind the DSH service at {authority}. This window has disconnected; the service may still be running.',
    'stop.detachOnly': 'Disconnect This Window Only',
    'stop.forceStop': 'Force Stop Service',
    'stop.cancel': 'Cancel',
    'stop.forceConfirm':
      'This will terminate the service process — other windows using it will disconnect. Are you sure you want to stop it?',
    'stop.confirmStop': 'Stop Service',
    'stop.noOwnerRecord':
      'This DSH service was not started by this extension (it may have been started in a terminal or by an older extension version), so it cannot be stopped from this window. Stop it in the window or terminal that started it.',
    'stop.ownerDead':
      'The process that started this DSH service has already exited. This window has only disconnected.',
    'stop.killFailed':
      'Failed to force-stop the shared DSH service at {authority}. It may still be running; this window has disconnected.',
    // owner 窗口「停止服务」：还有其他窗口在用该共享服务时（对话框与提示）
    'stop.owned.title': 'Stop DSH Service',
    'stop.owned.detail':
      '{count} other window(s) are using this DSH service. Stopping it will disconnect them.',
    'stop.owned.stopAll': 'Stop Service (disconnects other windows)',
    'stop.owned.detach': 'Disconnect This Window Only (keep service running)',
    'stop.owned.confirm':
      'This will terminate the service process — {count} other window(s) using it will disconnect. Are you sure you want to stop it?',
    'stop.owned.handoverNotice':
      'This window has disconnected. The DSH service at {authority} is still running for other windows.',
    // 桥接状态与警告
    'bridge.warnDegraded':
      'DSH bridge is not active. These features are unavailable: 1) click links to open in browser 2) click file paths to open in VS Code. You can retry installing the bridge or silence this warning.',
    'bridge.retryNow': 'Retry Install',
    'bridge.neverAgain': "Don't Show Again",
    'bridge.uninstalled': 'DSH bridge uninstalled. Restart the DSH service for the change to take effect.',
    'bridge.uninstallFailed': 'Failed to uninstall DSH bridge: {message}',
    'bridge.workspaceSyncFailed':
      'Could not register this VS Code workspace folder with DSH: {message}. New sessions may open in the wrong workspace — check the DSH log (command "DSH: Show Logs").',
    'bridge.staleVersion':
      'The DSH service at {authority} is running an older bridge (v{actual}), while this extension bundles v{expected}. Restart the DSH service and reload the window for the new bridge to take effect.',
    'bridge.staleVersionExternal':
      'The DSH service at {authority} is running an older bridge (v{actual}), while this extension bundles v{expected}. Since this service was started externally, please restart it manually, then reload the VS Code window.',
    'bridge.staleRestart': 'Restart Service',
    'bridge.staleViewLogs': 'View Logs',
  },
  zh: {
    'panel.loading': '正在启动 DSH 服务…',
    'panel.connecting': '正在建立安全连接…',
    'panel.errorTitle': 'DSH 服务启动失败',
    'panel.disconnectedTitle': 'DSH 服务已断开',
    'panel.detachedTitle': '已断开连接（服务仍在运行）',
    'panel.reconnect': '重新连接',
    'panel.retry': '重试',
    'panel.troubleHint': 'DSH 页面未正常加载（空白或无响应）？可重试，或查看日志排查。',
    'panel.troubleReload': '重新加载页面',
    'panel.troubleRetryBridge': '重试安装桥接',
    'panel.openExternal': '在浏览器中打开',
    'panel.remoteDisabled': 'SSH Remote 支持未开启。请在设置中开启 "dsh.remote.enabled" 后重载窗口。',
    'panel.openSettings': '打开设置',
    'panel.restart': '重启服务',
    'panel.stop': '停止服务',
    'panel.copyUrl': '复制网址',
    'panel.showLogs': '查看日志',
    'err.portOccupied': '端口 {port} 被其他程序占用。请在设置中修改 dsh.port 后重试。',
    'err.dshNotFound': '未找到 dsh 命令，请先安装 DeepSeek Harness。',
    'err.nodeNotFound': 'PATH 中未找到 Node.js（node.exe）。请安装 Node.js 或将其加入 PATH 后重启 VS Code。',
    'err.spawnEinval': 'dsh 启动失败：启动参数无效（工作目录：{cwd}）。请改用本地路径打开项目，或在设置中指定 dsh.executablePath。',
    'err.startTimeout': '服务在 {seconds} 秒内未就绪，详见 DSH 日志。',
    'err.startCrashed': 'DSH 服务异常退出，详见 DSH 日志。',
    'err.notRunning': 'DSH 服务未运行，且已关闭自动启动。',
    'err.loadFailed': '无法加载 DSH 页面。',
    'err.proxyFailed': '面板代理在 {seconds} 秒内未能建立连接，详见 DSH 日志。',
    'status.running': 'DSH: 运行中',
    'status.starting': 'DSH: 启动中',
    'status.failed': 'DSH: 失败',
    'status.stopped': 'DSH: 已停止',
    'info.urlCopied': '已复制网址：{url}',
    'info.notReady': 'DSH 服务尚未就绪。',
    'info.stopped': 'DSH 服务已停止。',
    'msg.portFallback':
      '端口 {port} 被其他程序占用，本次会话临时改用端口 {fallback}（dsh.port 设置未更改，重启 VS Code 后恢复）。',
    // 端口冲突强制三选一（modal）
    'msg.portConflict':
      '检测到 {authority} 上已有 dsh web 实例在运行（可能由其他终端/窗口启动），本窗口无法通过其认证。请选择处理方式：',
    'msg.portConflictDetail':
      '「输入令牌重试」复用该实例：粘贴其启动输出中带令牌的完整 URL（如 "dsh web: http://127.0.0.1:3080/?token=…"）；「使用其他端口」在空闲端口启动新实例；「重试」重新探测该端口。',
    'msg.portConflictTokenFailed':
      '提供的令牌对 {authority} 无效（令牌错误或实例已变化）。请选择处理方式：',
    'conflict.enterToken': '输入令牌重试',
    'conflict.useOtherPort': '使用其他端口启动实例',
    'conflict.retry': '按原流程重试',
    'conflict.tokenPrompt':
      '粘贴 DSH 启动输出中带令牌的完整 URL（如 "dsh web: http://{authority}/?token=…"）或纯令牌。',
    'conflict.tokenPlaceholder': 'http://127.0.0.1:3080/?token=… 或纯令牌',
    'msg.logsCopied': 'DSH 日志已复制到剪贴板，请粘贴到问题报告中。',
    'msg.imageCacheCleaned': '已清理 {count} 张图片降级临时缓存。',
    // 复用窗口「停止服务」的共享服务强停（对话框与提示）
    'stop.sharedPrompt':
      '{authority} 上的 DSH 服务由另一个窗口启动，停止它将影响所有正在使用它的窗口。请选择处理方式：',
    'stop.sharedPromptStale':
      '{authority} 上的 DSH 服务仍在运行，但启动它的窗口记录已缺失或失效。停止它将影响所有正在使用它的窗口。请选择处理方式：',
    'stop.sharedPromptExternal':
      '{authority} 上仍有活的 DSH 服务，但本窗口未找到启动方记录。停止它将影响所有正在使用它的窗口。请选择处理方式：',
    'stop.sharedPromptNoPid':
      '{authority} 上仍有 DSH 服务在运行，但本窗口无法定位其进程，因此无法在此强停。只能断开本窗口连接。',
    'stop.noPid':
      '未能定位 {authority} 上 DSH 服务对应的进程。本窗口已断开连接，服务可能仍在运行。',
    'stop.detachOnly': '仅断开本窗口连接',
    'stop.forceStop': '强制停止服务',
    'stop.cancel': '取消',
    'stop.forceConfirm': '将终止该服务进程，其他正在使用它的窗口会断开连接。确定要停止吗？',
    'stop.confirmStop': '停止服务',
    'stop.noOwnerRecord':
      '该 DSH 服务不是由本扩展启动的（可能由终端或旧版本扩展启动），无法在此停止，请到启动它的窗口/终端操作。',
    'stop.ownerDead': '启动该 DSH 服务的进程已退出，本窗口仅断开连接。',
    'stop.killFailed':
      '强制停止 {authority} 上的共享 DSH 服务失败，服务可能仍在运行；本窗口已断开连接。',
    // owner 窗口「停止服务」：还有其他窗口在用该共享服务时（对话框与提示）
    'stop.owned.title': '停止 DSH 服务',
    'stop.owned.detail': '还有 {count} 个窗口正在使用该 DSH 服务，停止服务会让它们断开连接。请选择处理方式：',
    'stop.owned.stopAll': '停止服务（会断开其他窗口）',
    'stop.owned.detach': '仅断开本窗口（服务继续运行）',
    'stop.owned.confirm':
      '将终止该服务进程，其他 {count} 个正在使用它的窗口会断开连接。确定要停止服务吗？',
    'stop.owned.handoverNotice': '本窗口已断开连接，{authority} 上的 DSH 服务继续运行供其他窗口使用。',
    'bridge.warnDegraded':
      'DSH 桥接未生效，以下功能不可用：①点击链接跳转浏览器 ②点击文件路径在 VS Code 打开。可重试安装桥接，或不再显示本警告。',
    'bridge.retryNow': '重试安装',
    'bridge.neverAgain': '不再提示',
    'bridge.uninstalled': 'DSH 桥接已卸载，重启 DSH 服务后生效。',
    'bridge.uninstallFailed': '卸载 DSH 桥接失败：{message}',
    'bridge.workspaceSyncFailed':
      '无法把本 VS Code 工作区注册到 DSH：{message}。新会话可能开在错误的工作区，详见 DSH 日志（命令「DSH: 显示日志」）。',
    'bridge.staleVersion':
      'DSH 服务（{authority}）仍在运行旧版桥接（v{actual}），而本扩展已内置 v{expected}。请重启该 DSH 服务后重新加载窗口，新桥接才会生效。',
    'bridge.staleVersionExternal':
      'DSH 服务（{authority}）仍在运行旧版桥接（v{actual}），而本扩展已内置 v{expected}。该服务由外部启动，请手动重启后再重新加载 VS Code 窗口。',
    'bridge.staleRestart': '重启服务',
    'bridge.staleViewLogs': '查看日志',
  },
} as const;

/** 文案键联合类型（en 为键的来源） */
export type MsgKey = keyof typeof messages.en;

let current: 'zh' | 'en' = 'en';

/** 按语言规则初始化（扩展激活时调用一次） */
export function initI18n(language: string): void {
  current = language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/** 当前语言 */
export function getLang(): 'zh' | 'en' {
  return current;
}

/** 取文案；vars 中的 {key} 会被替换 */
export function t(key: MsgKey, vars?: Record<string, string | number>): string {
  let s: string = messages[current][key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
  }
  return s;
}
