// bridge-client/lib/core.d.ts — core.js 的类型声明（供 TS 侧 import 获得类型）
// 与 core.js 的运行时导出保持一致；纯逻辑无 DOM，可在 node 环境 import。

/** 外链协议白名单：仅 http/https 且非空返回 true */
export function isAllowedExternalUrl(url: string): boolean;

/** 构造"打开外链"消息 */
export function buildOpenExternalMessage(url: string): { kind: 'openExternal'; url: string };

/** 构造"打开文件"消息（cwd 为会话工作目录，可选） */
export function buildOpenFileMessage(path: string, cwd: string | undefined): { kind: 'openFile'; path: string; cwd?: string };

/** 构造"工作区同步回执"消息（bridgeAck，path 可选；version 为桥接包版本） */
export function buildSyncWorkspaceAck(ok: boolean, path?: string, version?: string): { kind: 'bridgeAck'; ok: boolean; path?: string; version?: string };

/** 构造"复制文本"消息（iframe 页面 → 父页面 → 扩展 → 系统剪贴板） */
export function buildCopyTextMessage(text: string, requestId: string): { kind: 'copyText'; text: string; requestId: string };

/** 构造"复制文本回执"消息（父页面 → iframe 页面） */
export function buildCopyTextAck(requestId: string, ok: boolean): { kind: 'copyTextAck'; requestId: string; ok: boolean };

/** 校验来自父页面的消息 token（握手防伪） */
export function isBridgeMessage(data: unknown, token: string): boolean;

/** 握手 token 字段名（父页面发来的消息里携带） */
export const HANDSHAKE_TOKEN_KEY: string;

/** 键盘事件关键字段（getShortcutCommand / getShortcutCombo 的输入，兼容真实 KeyboardEvent 与测试桩） */
interface ShortcutEventLike {
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/** 编辑命令枚举（getShortcutCommand 的返回） */
type EditCommand = 'copy' | 'paste' | 'cut' | 'selectAll' | 'undo' | 'redo';

/**
 * 从键盘事件判定"标准编辑快捷键"命令（VS Code 吞掉 iframe 内 Cmd+C/V/A 的修复）。
 * 命中返回对应编辑命令；未命中返回 null（调用方应放行原事件）。
 */
export function getShortcutCommand(e: ShortcutEventLike | null | undefined): EditCommand | null;

/**
 * 把键盘事件归一为「规范组合键字符串」（如 'cmd+1'、'ctrl+shift+f'、'cmd+`'）。
 * 按键名优先取 e.code（布局无关）；无任何修饰键返回 null（普通按键不参与转发）。
 */
export function getShortcutCombo(e: ShortcutEventLike | null | undefined): string | null;

/** 把用户配置的组合键写法归一为规范形式（'CMD + Esc' → 'cmd+escape'）；非法返回 null */
export function canonicalizeCombo(s: unknown): string | null;

/** 规范化快捷键映射：{ 组合键写法: 命令 id } → { 规范组合键: 命令 id }；非法条目丢弃，非对象返回 {} */
export function normalizeShortcutMap(raw: unknown): Record<string, string>;

/** 构造「快捷键」上行消息（iframe 页面 → 父页面 → 扩展宿主执行 VS Code 命令） */
export function buildShortcutMessage(
  combo: string,
  key?: string,
  code?: string,
): { kind: 'shortcut'; combo: string; key: string; code: string };

/**
 * 从 DSH 工具调用行（ToolRow）的文件链接按钮文本中提取路径。
 * 去掉可选「工具名 · 」前缀与包裹引号；不含路径分隔符的文本返回 ''（调用方放行原事件）。
 */
export function extractToolLinkPath(text: unknown): string;

/**
 * 元素类名是否为 DSH 的文件链接。
 * 兼容旧版裸类名（fileMention）与 dsh 0.1.7+ 的 CSS Modules 哈希类名（_fileMention_1jct6_85）。
 */
export function hasFileLinkClass(className: unknown): boolean;

/**
 * 判定一次点击是否落在 DSH 的文件链接元素上，并给出交给扩展打开的路径。
 * 入参为元素属性快照（className/title/text/refChip）；'' 表示不是文件链接（调用方放行原事件）。
 */
export function resolveFileClickPath(info: unknown): string;

/**
 * 从 RPC 请求体判定「DSH 请求宿主打开文件」，返回其路径。
 * dsh 0.1.7+ 为斜杠端点 `session/openWorkspacePath`，参数在 `payload.args.request`；
 * dsh ≤0.1.0-rc.6 的点号 `host.openPath` + `payload.path` 保留兼容。
 * 仅接管「默认应用打开」；`action:'reveal'` 与显式 `application` 放行返回 ''。
 */
export function extractOpenPathRequest(body: unknown): string;

/**
 * 判定点击是否落在 DSH「改动」卡片（[data-changed-files]）的文件行上，返回要打开的路径。
 * 作用域 + `aria-describedby` 双重限定（排除卡片 header/折叠按钮与侧栏 review tab）；
 * 路径优先取 aria-describedby 指向的隐藏 span 文本，回退 row 首个子 span 文本；'' 表示放行。
 */
export function resolveChangedRowClick(info: unknown): string;

/**
 * 是否应放弃本次文件链接点击（照抄 DSH 原生守卫）：双击/多击（`detail > 1`），
 * 或存在未折叠选区时的单击（拖选收尾误触）。true = 放行，不接管、不 preventDefault。
 */
export function isDuplicateOrSelectionClick(event: unknown, selection: unknown): boolean;

/** 判定元素是否为可编辑元素（textarea / 可输入 input / contenteditable） */
export function isEditableElement(el: unknown): boolean;

/** 编辑命令的目标类型：终端 / 可编辑 / 页面 */
export type PasteTarget = 'terminal' | 'editable' | 'page';

/**
 * 判定编辑命令（如粘贴）的目标类型。
 * target/activeElement 在 .xterm 内 → 'terminal'；
 * activeElement 可编辑或在 [data-composer-input] 内 → 'editable'；
 * 否则 → 'page'。
 */
export function pasteTargetOf(target: unknown, activeElement: unknown): PasteTarget;

/**
 * 判定当前 copy 快捷键是否为「终端复制」手势。
 * macOS：Cmd+C（metaKey && !ctrlKey）；其它：Ctrl+Shift+C。
 */
export function isTerminalCopyGesture(e: unknown, platform: string): boolean;

/**
 * 将 window.open 的 url 归一化为绝对 URL。
 * 空/about:blank → ''；合法 URL → 绝对 URL；解析失败 → ''。
 */
export function resolveWindowOpenUrl(url: string | undefined | null, base: string): string;

/** 最小 WindowProxy 替身：closed/opener/location.replace/assign/href/close/focus/postMessage */
export interface BridgedPopup {
  closed: boolean;
  opener: unknown;
  location: { replace(url: string): void; assign?(url: string): void; href: string };
  close(): void;
  focus(): void;
  postMessage(message: unknown, targetOrigin?: string): void;
}
export function createBridgedPopup(openExternal: (absUrl: string) => void): BridgedPopup;

/** 判定元素是否为值可编辑（拥有 .value + .selectionStart，即 input/textarea） */
export function isValueEditable(el: unknown): boolean;

/** 判定桥接版本是否过期：expected ≠ actual（空值不判为过期） */
export function isStaleBridgeVersion(expected: string | undefined | null, actual: string | undefined | null): boolean;

/** 计算在 [start, end) 选区插入 text 后的新值（越界/负值归一） */
export function computeInsertedValue(
  value: string | null | undefined,
  start: number,
  end: number,
  text: string,
): string;

/** 粘贴目标策略：'active' 使用 activeElement，'composer' 使用 [data-composer-input] */
export type PasteTargetChoice = 'active' | 'composer';

/**
 * 决定粘贴事件的目标元素策略。
 * active.isComposer || active.isEditable → 'active'
 * hasComposer → 'composer'
 * 否则 → 'active'
 */
export function choosePasteTarget(
  active: { isComposer: boolean; isEditable: boolean },
  hasComposer: boolean,
): PasteTargetChoice;

/** 构造"读取剪贴板"消息（iframe 页面 → 父页面 → 扩展 → 系统剪贴板读取，粘贴兜底用） */
export function buildReadTextMessage(requestId: string): { kind: 'readText'; requestId: string };

/** 构造"读取剪贴板回执"消息（父页面 → iframe 页面）；成功带 text，失败省略 text */
export function buildReadTextAck(
  requestId: string,
  ok: boolean,
  text?: string,
): { kind: 'readTextAck'; requestId: string; ok: boolean; text?: string };
// —— v0.3.0 图片缓存降级消息（与 core.js 运行时导出保持一致） ——

/** 图片缓存文件扩展名白名单 */
export const IMAGE_CACHE_EXTENSIONS: readonly string[];

/**
 * 生成图片缓存文件名（不含目录）：dsh-imgcache-<ts>-<i><ext>。
 * 扩展名不在白名单返回 null。
 */
export function imageCacheFilename(timestamp: string | number, index: number, ext: string): string | null;

/** 构造「保存图片」上行消息 */
export function buildSaveImageRequest(
  requestId: string,
  name: string,
  dataB64: string,
  sessionCwd: string | undefined,
): { kind: 'saveImage'; requestId: string; name: string; dataB64: string; sessionCwd?: string };

/** 解析「保存图片」回执；requestId 不匹配或形状不合法返回 null */
export function parseSaveImageAck(
  data: unknown,
  expectedRequestId: string,
): { ok: boolean; path?: string } | null;

/** 构造「删除图片缓存」上行消息 */
export function buildDeleteImagesRequest(
  requestId: string,
  paths: string[],
): { kind: 'deleteImages'; requestId: string; paths: string[] };

/** 解析「删除图片缓存」回执；requestId 不匹配或形状不合法返回 null */
export function parseDeleteImagesAck(data: unknown, expectedRequestId: string): { ok: boolean } | null;

// —— v0.3.0 图片自由上传降级（与 core.js 运行时导出保持一致） ——

/** 判定一次 RPC 响应是否为「模型不支持图像输入」而被拒 */
export function detectModelReject(data: unknown): boolean;

/** 内容块数组是否含图片块 */
export function isPromptWithImages(content: unknown): boolean;

/** 提取内容块中的全部图片块（保持消息顺序=上传/发送顺序） */
export function imageBlocksOf(content: unknown): unknown[];

/** 把本条消息的图片块按顺序映射到已捕获缓存条目，返回有序子集（只引用本条消息的图片） */
export function matchCapturedImages(
  content: unknown,
  entries: { key?: string; name?: string; b64?: string; mime?: string }[],
): { key?: string; name?: string; b64?: string; mime?: string }[];

/** 提取内容块中的全部文本（按顺序拼接） */
export function extractPromptText(content: unknown): string;

/** 中文数字 1..10（超出用阿拉伯数字兜底） */
export function zhOrdinal(n: number): string;

/** 构造图片地址行：图片一/图片二…：<绝对路径>（n 为 1 起序号；缺省时为 '图片：<路径>' 简写） */
export function buildImagePointerLine(path: string, n?: number): string;

/** 构造纯文本内容块数组（原文本 + 图片指针行） */
export function buildTextOnlyContent(content: unknown, pointerLines?: string[]): { type: 'text'; text: string }[];


/** 文件指纹（去重键）；关键字段缺失返回 null */
export function imageCacheKey(fileLike: unknown): string | null;

/** 解包 RPC 请求体 → 业务 payload（兼容 {rpcId,payload} 与直传两种形态） */
export function unwrapRpcPayload(body: unknown): unknown;

/** 以纯文本内容重构 RPC 请求（保留 type/method 与 payload 其余字段，仅换新 rpcId 与 content） */
export function buildTextResendRequest(
  originalBody: unknown,
  content: { type: 'text'; text: string }[],
): {
  type?: string;
  rpcId: string;
  method?: string;
  payload: Record<string, unknown> & { content: { type: 'text'; text: string }[] };
};

/** 从 fetch 的 input 提取 URL 字符串（string/URL(href)/Request(url)）；取不到返回 '' */
export function resolveFetchUrl(input: unknown): string;

/** 把 RPC 响应打包为携带指定 rpcId 的新 Response（降级重发响应交回 DSH 时统一请求-响应身份）；非 JSON/无 rpcId 时原样返回 */
export function rewriteRpcId(response: unknown, rpcId: string): Promise<Response>;

/** 工作区切换结果（页面 → 扩展，仅观测面）：ok=undefined 表示判定不了，不得冒充成功 */
export interface WorkspaceSwitchResult {
  via: 'api' | 'dom' | 'none';
  workspaceId: string;
  ok?: boolean;
  reason?: string;
  error?: string;
}

/** 构造 bridgeWorkspaceSwitchResult 消息（省略 ok/reason/error 的可选字段按传入取舍） */
export function buildWorkspaceSwitchResultMessage(result: WorkspaceSwitchResult): Record<string, unknown>;

// —— 工作区菜单匹配（自动切换工作区；两段式：精确优先 + 边界感知回退） ——

/** 规范化路径分隔符：反斜杠统一成正斜杠、去掉尾部分隔符（保留根目录 "/"） */
export function normalizeWorkspacePath(p: string): string;

/**
 * 由工作区绝对路径构造匹配目标列表（高优先级在前）：
 *   [规范化全路径, 父目录/名字, 名字]
 * 无父级信息（根目录直属）时退化为纯 basename；空路径返回 []。
 */
export function buildWorkspaceMatchTargets(path: string): string[];

/**
 * 两段式工作区菜单项选择（纯函数，短名被长名劫持 bug 的修复核心）。
 * 第一段：全量扫描，只接受与 targets 规范化后相等的项；命中多个按 target 优先级取最高者。
 * 第二段（仅第一段无命中）：边界感知的包含/路径后缀回退，同样全量扫描后再决定。
 * @returns 命中项 { index, text }；无命中返回 null
 */
export function pickWorkspaceMenuItem(
  candidates: { text: string }[],
  path: string,
): { index: number; text: string } | null;


// —— 连接成功后自动折叠左侧边栏（v99.0.5）——

/** 侧边栏折叠按钮的当前属性快照（均可缺失） */
export interface SidebarToggleInfo {
  /** 优先判定：存在且为 "true" 视为展开态 */
  ariaExpanded?: string | null;
  /** 回退判定：按各语言 toggle.collapse / toggle.open 文案语义判断 */
  ariaLabel?: string | null;
}

/**
 * 判定侧边栏折叠按钮当前是否应被点击（幂等判定，纯函数）。
 * @returns true 仅当按钮处于「展开态」（点击会折叠）；已折叠或语义不明返回 false
 */
export function shouldCollapseSidebarButton(info: SidebarToggleInfo | null | undefined): boolean;

// —— CSS 锚点定位回退（WebKit 兼容）——

/** 回退定位的视口安全边距（px） */
export const ANCHOR_FALLBACK_MARGIN: number;

/** 回退定位的锚点/浮层间隙（px） */
export const ANCHOR_FALLBACK_GAP: number;

/** 类似 CSS.supports 的判定函数；传入 null 视为不支持（保守回退） */
export type AnchorSupportProbe = ((declaration: string) => boolean) | null;

/** 缺少 position-anchor 或 anchor() 任一能力时返回 true（需要 JS 回退） */
export function needsAnchorPositioningFallback(supports: AnchorSupportProbe): boolean;

/** 归一化浮层偏好方向：仅 top/right/left，其余按 bottom */
export function normalizeAnchorSide(side: string | null | undefined): 'top' | 'right' | 'left' | 'bottom';

/** 锚点矩形（getBoundingClientRect 形状） */
export interface AnchorRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** 回退定位输入 */
export interface AnchoredPlacementInput {
  anchor: AnchorRectLike;
  popup: { width: number; height: number };
  viewport: { width: number; height: number };
  side?: string | null;
  align?: string | null;
  margin?: number;
  gap?: number;
}

/** 回退定位结果：最终固定坐标与实际落位方向 */
export interface AnchoredPlacement {
  top: number;
  left: number;
  side: 'top' | 'right' | 'left' | 'bottom';
}

/** 计算贴靠锚点的固定定位坐标（含翻转与视口夹紧） */
export function resolveAnchoredPlacement(input: AnchoredPlacementInput): AnchoredPlacement;

/** 一次 MutationObserver 记录的精简形态（只关心类型与新增元素数量） */
export interface AnchorMutationSummary {
  type: string;
  addedElementCount?: number;
}

/** 规划回退定位的处理方式：sync=同步处理新增元素（先于绘制），full=稍后全量重算 */
export function planAnchorFallbackFlush(records: AnchorMutationSummary[]): { sync: boolean; full: boolean };

/** 锚点矩形是否可用（宽、高都必须 > 0）；单轴为 0 时需退回更可靠的锚点 */
export function isUsableAnchorRect(rect: { width: number; height: number } | null | undefined): boolean;

/** 判断 style 属性 mutation 是否正好等于回退自身刚写完的快照（完全一致才可忽略） */
export function isAnchorFallbackSelfStyleMutation(expected: string | undefined, current: string | undefined): boolean;

/** 判断两次回退定位的几何输入是否可视为相同（默认 0.5px 阈值） */
export function isSameAnchorFallbackGeometry(
  a: Record<string, unknown> | null | undefined,
  b: Record<string, unknown> | null | undefined,
  tolerance?: number,
): boolean;
