// bridge-client/lib/core.js — 桥接纯逻辑（无 DOM、无 window，可在 node 环境单测）
// 说明：本文件是唯一实现与单测目标；生产环境在构建时（scripts/build.mjs）把它
// 内联进 client.js 工厂，保证"生产运行的逻辑 = 单测验证的逻辑"同一份源码。

// 外链协议白名单：只允许 http/https，杜绝 javascript:/file: 等危险协议
export function isAllowedExternalUrl(url) {
  // 非字符串或空串一律拒绝
  if (typeof url !== 'string' || url.trim() === '') return false;
  try {
    // 用 URL 解析取协议；无效 URL 会抛错，落入 catch 返回 false
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

// 构造"打开外链"消息（父页面 → 扩展 → 系统浏览器）
export function buildOpenExternalMessage(url) {
  return { kind: 'openExternal', url };
}

// 构造"打开文件"消息（cwd 为会话工作目录，可选；无 cwd 时省略该字段）
export function buildOpenFileMessage(path, cwd) {
  return cwd === undefined ? { kind: 'openFile', path } : { kind: 'openFile', path, cwd };
}

// 构造"工作区同步回执"消息（bridgeAck，path 可选；version 为桥接包版本，供扩展侧日志识别代码版本）
export function buildSyncWorkspaceAck(ok, path, version) {
  const base = path === undefined ? { kind: 'bridgeAck', ok } : { kind: 'bridgeAck', ok, path };
  return version === undefined ? base : { ...base, version };
}

// 构造"复制文本"消息（iframe 页面 → 父页面 → 扩展 → 系统剪贴板）
export function buildCopyTextMessage(text, requestId) {
  return { kind: 'copyText', text, requestId };
}

// 构造"复制文本回执"消息（父页面 → iframe 页面，用于 resolve/reject writeText 的 Promise）
export function buildCopyTextAck(requestId, ok) {
  return { kind: 'copyTextAck', requestId, ok };
}

// 校验来自父页面的消息 token（握手防伪）：必须是对象且携带匹配的非空 token
export function isBridgeMessage(data, token) {
  return (
    data !== null &&
    typeof data === 'object' &&
    typeof data.token === 'string' &&
    data.token === token &&
    data.token !== ''
  );
}

// 握手 token 字段名（父页面发来的消息里携带）
export const HANDSHAKE_TOKEN_KEY = 'token';

/**
 * 从键盘事件判定"标准编辑快捷键"命令。
 *
 * 背景：VS Code 在 macOS 上会调用 setIgnoreMenuShortcuts(true) 并只在顶层 webview
 * 转发快捷键，导致嵌套 iframe（本桥接所在的 DSH 页面）里的 Cmd+C / Cmd+V / Cmd+A 等
 * 被吞掉（microsoft/vscode#129178 / #180234，官方至今未修复）。但 iframe 内的 JS 仍能
 * 收到 keydown 事件，因此这里把"按键 → 编辑命令"的判定抽成纯函数，
 * 由 client.js 捕获后自行模拟对应行为。
 *
 * @param {{ key?: string, metaKey?: boolean, ctrlKey?: boolean, shiftKey?: boolean }} e
 *   键盘事件的关键字段（兼容真实 KeyboardEvent 与测试桩，多余字段忽略）
 * @returns {null | 'copy' | 'paste' | 'cut' | 'selectAll' | 'undo' | 'redo'}
 *   命中的编辑命令；未命中返回 null（调用方应放行原事件）
 */
export function getShortcutCommand(e) {
  if (!e || typeof e !== 'object') return null;
  // 主修饰键：mac 用 meta（⌘），Windows/Linux 用 ctrl，两者都识别以兼容两种平台
  const hasMod = e.ctrlKey === true || e.metaKey === true;
  // Windows 上 Shift+Insert 是经典的粘贴组合，一并支持
  if (!hasMod) {
    return e.shiftKey === true && e.key === 'Insert' ? 'paste' : null;
  }
  // 键名统一小写以兼容 'c' 与 'C'（Shift+字母时 key 为大写）
  const k = typeof e.key === 'string' ? e.key.toLowerCase() : '';
  switch (k) {
    case 'c':
      return 'copy';
    case 'v':
      return 'paste';
    case 'x':
      return 'cut';
    case 'a':
      return 'selectAll';
    case 'z':
      // Cmd+Shift+Z 是重做（mac 惯例；Windows 上 Ctrl+Y 也能重做，暂不额外处理）
      return e.shiftKey === true ? 'redo' : 'undo';
    default:
      return null;
  }
}

// —— 桥接快捷键转发（v0.3.2）：把 iframe 内被 VS Code 吞掉的任意组合键转发给扩展宿主执行 ——
// 背景：VS Code 只把快捷键转发给顶层 webview，嵌套 iframe（本桥接所在的 DSH 页面）内的
// 组合键（Cmd+1、Cmd+Esc、Cmd+` 等）全部被吞掉；但 iframe 的 keydown 仍可达，因此这里
// 把「按键事件 → 规范组合键字符串」抽成纯函数，由 client.js 在捕获阶段判定、命中扩展侧
// 配置的映射（dsh.bridge.shortcuts）后转发给父页面 → 扩展宿主 → vscode.commands.executeCommand。
// 规范写法（与 VS Code keybinding 语法相近）：修饰键 cmd/ctrl/alt/shift + '+' + 按键名。

/** 修饰键别名（canonicalizeCombo 归一化用） */
const SHORTCUT_MODIFIER_ALIASES = { meta: 'cmd', control: 'ctrl', option: 'alt' };
/** 按键别名（canonicalizeCombo 归一化用；与 getShortcutCombo 产出的规范名一致） */
const SHORTCUT_KEY_ALIASES = {
  esc: 'escape',
  backtick: '`',
  backquote: '`',
  return: 'enter',
  arrowup: 'up',
  arrowdown: 'down',
  arrowleft: 'left',
  arrowright: 'right',
};
/** 具名按键白名单（canonicalizeCombo 校验用） */
const SHORTCUT_NAMED_KEYS = new Set([
  'escape', 'enter', 'tab', 'space', 'backspace', 'delete', 'insert', 'home', 'end',
  'pageup', 'pagedown', 'capslock', 'up', 'down', 'left', 'right',
]);
/** 修饰键规范顺序（输出固定：cmd/ctrl/alt/shift，便于与配置键比对） */
const SHORTCUT_MOD_ORDER = ['cmd', 'ctrl', 'alt', 'shift'];

/**
 * 把键盘事件归一为「规范组合键字符串」（如 'cmd+1'、'ctrl+shift+f'、'cmd+`'）。
 *
 * 按键名优先取 e.code（布局无关：中文输入法下 ⌘+` 的 key 可能是 '·' 但 code 恒为
 * 'Backquote'）；无 code（测试桩/旧浏览器）时回退 e.key 小写。
 * 无任何修饰键的按键返回 null（普通输入/页面自身快捷键，不参与转发）。
 *
 * @param {{ key?: string, code?: string, metaKey?: boolean, ctrlKey?: boolean, altKey?: boolean, shiftKey?: boolean }} e
 * @returns {null | string} 规范组合键；无修饰键或输入非法返回 null
 */
export function getShortcutCombo(e) {
  if (!e || typeof e !== 'object') return null;
  const mods = [];
  if (e.metaKey === true) mods.push('cmd');
  if (e.ctrlKey === true) mods.push('ctrl');
  if (e.altKey === true) mods.push('alt');
  if (e.shiftKey === true) mods.push('shift');
  if (mods.length === 0) return null; // 无修饰键：普通按键，不转发
  const key = shortcutKeyName(e);
  if (key === null) return null;
  return mods.join('+') + '+' + key;
}

/** 按键 → 规范按键名（e.code 优先，布局无关；无 code 回退 e.key） */
function shortcutKeyName(e) {
  const code = typeof e.code === 'string' ? e.code : '';
  if (code !== '') {
    const letter = /^Key([A-Z])$/.exec(code);
    if (letter) return letter[1].toLowerCase();
    const digit = /^Digit([0-9])$/.exec(code);
    if (digit) return digit[1];
    const fn = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
    if (fn) return 'f' + fn[1];
    const byCode = {
      Backquote: '`', Escape: 'escape', Enter: 'enter', Tab: 'tab', Space: 'space',
      Backspace: 'backspace', Delete: 'delete', Insert: 'insert', Home: 'home', End: 'end',
      PageUp: 'pageup', PageDown: 'pagedown', ArrowLeft: 'left', ArrowRight: 'right',
      ArrowUp: 'up', ArrowDown: 'down', Minus: '-', Equal: '=', BracketLeft: '[',
      BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',',
      Period: '.', Slash: '/',
    };
    if (Object.prototype.hasOwnProperty.call(byCode, code)) return byCode[code];
    return code.toLowerCase(); // 其它 code（Numpad 等）按小写原样
  }
  const key = typeof e.key === 'string' && e.key !== '' ? e.key : '';
  if (key === '') return null;
  return key.toLowerCase();
}

/**
 * 把用户配置的组合键写法归一为规范形式（'CMD + Esc' → 'cmd+escape'）。
 * 规则：+ 分隔、去空格、小写、修饰键/按键别名归一；必须含 ≥1 个修饰键且恰好 1 个按键。
 * 非法输入（无修饰键、多余按键、未知键名、非字符串）返回 null，调用方应丢弃该条目。
 */
export function canonicalizeCombo(s) {
  if (typeof s !== 'string') return null;
  const parts = s.split('+').map((p) => p.trim().toLowerCase()).filter((p) => p !== '');
  if (parts.length < 2) return null; // 至少一个修饰键 + 一个按键
  const mods = [];
  let key = null;
  for (const p of parts) {
    if (p === 'cmd' || p === 'ctrl' || p === 'alt' || p === 'shift') {
      mods.push(p);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(SHORTCUT_MODIFIER_ALIASES, p)) {
      mods.push(SHORTCUT_MODIFIER_ALIASES[p]);
      continue;
    }
    if (key !== null) return null; // 出现第二个按键：非法
    if (p.length === 1 && p !== '+') {
      key = p; // 单字符按键（字母/数字/标点）
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(SHORTCUT_KEY_ALIASES, p)) {
      key = SHORTCUT_KEY_ALIASES[p];
      continue;
    }
    if (SHORTCUT_NAMED_KEYS.has(p)) {
      key = p;
      continue;
    }
    if (/^f([1-9]|1[0-9]|2[0-4])$/.test(p)) {
      key = p;
      continue;
    }
    return null; // 未知按键名
  }
  if (mods.length === 0 || key === null) return null;
  const ordered = SHORTCUT_MOD_ORDER.filter((m) => mods.includes(m)); // 去重 + 固定顺序
  return ordered.join('+') + '+' + key;
}

/**
 * 规范化快捷键映射对象：{ 组合键写法: VS Code 命令 id } → { 规范组合键: 命令 id }。
 * 非法组合键 / 非字符串命令被丢弃；非对象输入返回空对象（调用方决定回退默认）。
 */
export function normalizeShortcutMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const combo = canonicalizeCombo(k);
    if (combo === null || typeof v !== 'string' || v.trim() === '') continue;
    out[combo] = v.trim();
  }
  return out;
}

/** 构造「快捷键」上行消息（iframe 页面 → 父页面 → 扩展宿主执行 VS Code 命令） */
export function buildShortcutMessage(combo, key, code) {
  return {
    kind: 'shortcut',
    combo,
    key: typeof key === 'string' ? key : '',
    code: typeof code === 'string' ? code : '',
  };
}

/**
 * 从 DSH 工具调用行（ToolRow）的文件链接按钮文本中提取路径。
 *
 * 背景：agent 工具调用（read/write/edit 等）在对话里渲染为可点击的 fileLink 按钮
 * （无 title/aria-label，文本形如「read · <路径>」或直接「<路径>」），onClick 走
 * host.openPath（系统默认打开）。按钮文本里的路径可能相对会话 cwd（DSH 做了相对化
 * 显示）或带 ~ 主目录缩写，且可能带可选的「工具名 · 」前缀。
 *
 * 规则：去掉可选前缀与包裹引号，要求含路径分隔符（/ 或 \）才视为路径——
 * 无分隔符的文本（如 callId 摘要）不处理，避免误拦工具行的其它按钮。
 *
 * @param {unknown} text 按钮文本
 * @returns {string} 提取出的路径；不是路径形态返回 ''（调用方应放行原事件）
 */
export function extractToolLinkPath(text) {
  if (typeof text !== 'string') return '';
  let s = text.trim();
  // 去掉可选的「工具名 · 」前缀（工具名：字母开头，含字母数字下划线连字符）
  s = s.replace(/^[A-Za-z][A-Za-z0-9_-]*\s*·\s*/, '');
  // 去掉包裹引号（'、"、`）
  s = s.trim().replace(/^['"`]+|['"`]+$/g, '').trim();
  // 必须含路径分隔符才算路径形态（相对路径 src/a.ts、绝对 /a、盘符 C:\a、~ 缩写 ~/a）
  if (s === '' || (!s.includes('/') && !s.includes('\\'))) return '';
  return s;
}

// DSH「文件链接」元素的类名本地名。旧版是裸类名（class="fileMention"）；
// dsh 0.1.7 起全部走 CSS Modules，类名被哈希为 `_fileMention_1jct6_85` / `o3BgMG_fileLink`
// 这类「哈希 + 本地名」形态——本地名仍作为子串保留，故统一用「包含」判定，一次兼容新旧两代。
const FILE_LINK_CLASS_FRAGMENTS = ['filemention', 'filelink'];

/** 元素类名是否为 DSH 的文件链接（兼容 CSS Modules 哈希类名与旧版裸类名）。 */
export function hasFileLinkClass(className) {
  const cn = typeof className === 'string' ? className.toLowerCase() : '';
  if (cn === '') return false;
  return FILE_LINK_CLASS_FRAGMENTS.some((fragment) => cn.indexOf(fragment) !== -1);
}

/** 绝对路径形态：POSIX `/a`、Windows 盘符 `C:\a` / `C:/a`（UNC `\\a` 一并认）。 */
export function isAbsolutePathLike(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s !== '' && (s.startsWith('/') || s.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(s));
}

/** 形似 URL（协议开头且非 Windows 盘符）：扩展侧的路径解析会拒绝它，不能当文件路径转发。 */
export function isUrlLikePath(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) && !/^[a-zA-Z]:[\\/]/.test(s);
}

/**
 * 归一化一个「路径候选」字符串：去首尾空白与包裹引号，剥掉行号锚点。
 * 剥行号的原因：DSH 的文件链接可带 `#L12` / 工具行摘要可带 `:12-20`，而扩展侧
 * showTextDocument 只接受路径；留着会让路径解析直接失败（点了没反应）。
 * 多行文本（说明文案）、超长串一律判非路径。
 */
function normalizePathToken(value) {
  if (typeof value !== 'string') return '';
  let s = value.trim();
  if (s === '' || s.length > 512 || /[\r\n]/.test(s)) return '';
  s = s.replace(/^['"`]+|['"`]+$/g, '').trim();
  s = s.replace(/#L\d+(?:-L\d+)?$/i, '').replace(/:\d+(?:-\d+)?$/, '').trim();
  return s;
}

/**
 * `@路径` 引用芯片（DSH 输入框/回复里的 file mention）→ 真实路径。
 * 形态：`@src/a.ts`、`@"C:\x y.md"`（带空格的路径被引号包裹）。
 * 目录引用（`@docs/` 结尾带分隔符）不当作文件，返回 ''。
 */
export function extractReferencePath(label) {
  const raw = typeof label === 'string' ? label.trim() : '';
  if (!raw.startsWith('@')) return '';
  const s = normalizePathToken(raw.slice(1));
  if (s === '' || s.endsWith('/') || s.endsWith('\\')) return '';
  return s;
}

/** 单令牌路径形态判定：含分隔符、`~` 缩写，或看起来像「有扩展名的文件名」。 */
function looksLikeFilePath(value) {
  const s = normalizePathToken(value);
  if (s === '' || s.startsWith('@')) return false;
  if (/\s/.test(s)) return extractToolLinkPath(s) !== ''; // 「read · src/a.ts」这类带前缀的摘要
  return (
    s === '~' ||
    s.startsWith('/') ||
    s.includes('/') ||
    s.includes('\\') ||
    /\.[A-Za-z0-9]{1,8}$/.test(s)
  );
}

/**
 * 判定一次点击是否落在 DSH 的「文件链接」元素上，并给出要交给扩展打开的路径。
 *
 * 纯数据入参（元素属性快照），因此新旧 DSH 的各种 DOM 形态都能在此一处收口并单测：
 *  - `@文件` 引用芯片：data-ref-chip="file" + title=`@路径`（dsh 0.1.7 新增标记）；
 *  - markdown 文件链接 / 旧版 fileMention：类名含 fileMention|fileLink，title 即路径
 *    （可能是相对路径，由扩展侧按工作区根解析）；无 title 时退回按钮文本；
 *  - 产物文件卡片等旧结构：title 为绝对路径即认（不依赖类名）。
 *
 * @param {{className?: unknown, title?: unknown, text?: unknown, refChip?: unknown}} info 属性快照
 * @returns {string} 路径；'' 表示不是文件链接（调用方必须放行原事件，不 preventDefault）
 */
export function resolveFileClickPath(info) {
  if (!info || typeof info !== 'object') return '';
  const rawTitle = typeof info.title === 'string' ? info.title : '';
  const rawText = typeof info.text === 'string' ? info.text : '';
  // ① @文件 引用芯片：title/text 带 @ 前缀，必须先去前缀再判路径
  if (info.refChip === 'file') {
    const ref = extractReferencePath(rawTitle) || extractReferencePath(rawText);
    if (ref !== '') return ref;
  }
  // ①′ 其它引用芯片（folder / session / skill）：渲染为 button 且同样带 fileMention 类名，
  //     title 还常形似路径（技能芯片 title=`/skill`）——必须显式排除，否则会误拦并把
  //     「/skill」当文件路径转发（点了弹「无法打开文件」且原生行为被吞）。
  if (typeof info.refChip === 'string' && info.refChip !== '' && info.refChip !== 'file') return '';
  const title = normalizePathToken(rawTitle);
  const text = normalizePathToken(rawText);
  if (hasFileLinkClass(typeof info.className === 'string' ? info.className : '')) {
    // ② 文件链接元素：title 是真实路径，优先用它；绝不使用 aria-label
    //    （那是「打开 xxx」本地化文案，当成路径会解析失败——旧实现踩过的坑）
    //    @引用芯片（见 ①）与目录（结尾分隔符）不在这里兜底：它们不是可打开的文件路径。
    const titleUsable = title !== '' && !title.startsWith('@') && !title.endsWith('/') && !title.endsWith('\\') && !isUrlLikePath(title);
    if (titleUsable) return title;
    const stripped = extractToolLinkPath(text); // 去掉「read · 」等工具名前缀
    if (stripped !== '' && !stripped.startsWith('@')) return stripped;
    if (looksLikeFilePath(text)) return text;
  }
  // ③ 兼容不依赖类名的旧结构（产物 chip：title 为绝对路径）
  if (title !== '' && isAbsolutePathLike(title)) return title;
  return '';
}

/**
 * 判定一次点击是否落在 DSH「改动」卡片（`[data-changed-files]`）的文件行上，并给出要打开的路径。
 *
 * 背景：该行的点击**不发任何 RPC/HTTP**（`onClick: openReview(index)` →
 * `openChangesReview` → `ctx.sidebarRight.openResource("dsh-resource://changes-review/…")`
 * → `placeResource` 只改前端 store；diff 内容要等侧栏 tab 挂载后才 GET），因此无法在传输层接管，
 * 只能在 DOM 捕获层拦。用户需求：不要求开真 diff，能解析出路径、用编辑器打开该文件即可。
 *
 * 入参为元素属性/文本快照（纯数据，可单测）：
 *  - `inChangedCard`：点击的按钮是否位于 `[data-changed-files]` 卡片内（该 data-* 仅出现于
 *    聊天区的改动卡片，侧栏 review tab 的文件行没有它 → 天然排除，那里语义是切换预览）；
 *  - `describedBy`：`aria-describedby` 原文（React useId 形态如 `:r5q:-0`）。
 *    卡片 header（「打开整轮 review」）与底部折叠按钮都**没有**它 → 据此排除；
 *  - `describedPath`：`describedBy` 指向元素的文本。DSH 渲染的隐藏 span 内容是
 *    `resolveWorkspacePath(cwd, file.path)` —— cwd 可用时是**绝对路径**，缺失时退回相对路径；
 *  - `rowText`：row 按钮内首个子 span 的文本（`file.display`，相对会话 cwd 或已是绝对路径），
 *    作为 describedPath 不可用时的回退。
 *
 * 判定优先级：作用域（必须在改动卡片内）→ 必须带 aria-describedby → describedPath 形似路径则用它
 * → 否则回退 rowText → 都不形似则返回 ''（调用方必须放行原事件，不 preventDefault）。
 *
 * @param {{inChangedCard?: unknown, describedBy?: unknown, describedPath?: unknown, rowText?: unknown}} info 属性快照
 * @returns {string} 路径；'' 表示不是改动行（或取不到可用路径）
 */
export function resolveChangedRowClick(info) {
  if (!info || typeof info !== 'object') return '';
  // ① 作用域限定：必须在聊天区「改动」卡片内
  if (info.inChangedCard !== true) return '';
  // ② 必须带（非空白的）aria-describedby（header / 折叠按钮 / 其它按钮据此排除）
  if (typeof info.describedBy !== 'string' || info.describedBy.trim() === '') return '';
  // ③ 首选隐藏 span 文本（DSH 已按会话 cwd 解析；绝对路径直接开，相对路径交宿主侧多基准解析）
  const described = normalizePathToken(typeof info.describedPath === 'string' ? info.describedPath : '');
  if (looksLikeFilePath(described)) return described;
  // ④ 回退 row 首个子 span 的文本
  const rowText = normalizePathToken(typeof info.rowText === 'string' ? info.rowText : '');
  if (looksLikeFilePath(rowText)) return rowText;
  return '';
}

/**
 * 从 0.1.7 typert RPC 的 `payload.args` 中取出 openWorkspacePath 的请求对象。
 *
 * 线格式（已核对 0.1.7 产物，注意 args **不是位置数组**）：
 * 客户端组装参数时执行 `args[parameter.wire] = value`，即 args 是「按参数 wire 名索引的
 * 普通对象」（dsh-api-gateway/lib/client.js:1813-1842 prepareInvocation）。openWorkspacePath
 * 的唯一参数 wire 名为 `request`（dsh-api-remotes/lib/client.js:9951-9965 描述符
 * `parameters[0].wire === "request"`），故真实形态是：
 *   `payload.args.request = { path, action?: 'reveal', application?: string }`
 *   （请求 schema 见 dsh-api-session-controller/lib/typert.host.js:516-520）
 * 另外 0.1.7 的 gateway 要求 `payload.args` 是 plain object（数组会被 isPlainObject 拒绝，
 * dsh-api-gateway/lib/index.js:1536-1540 + remoteRequest 1217-1222），进一步印证非位置数组。
 * 仍防御性接受「位置数组 args[0]」与「摊平 args.path」两种形态，避免 DSH 日后改回位置参数时静默失效。
 *
 * @param {unknown} args RPC payload.args
 * @returns {{path: string, action?: unknown, application?: unknown}|null} 请求对象；形状不符返回 null
 */
function openWorkspacePathRequest(args) {
  if (!args || typeof args !== 'object') return null;
  const candidates = [];
  if (args.request && typeof args.request === 'object') candidates.push(args.request); // 0.1.7 真实现行形态
  if (Array.isArray(args) && args[0] && typeof args[0] === 'object') candidates.push(args[0]); // 防御：位置参数
  candidates.push(args); // 防御：请求字段直接摊平在 args 上
  for (const candidate of candidates) {
    if (typeof candidate.path === 'string' && candidate.path !== '') return candidate;
  }
  return null;
}

/**
 * 从 RPC 请求体判定「DSH 请求宿主打开文件」，返回其路径。
 *
 * 这是 DOM 拦截之外的兜底网：无论 UI 元素形态怎么改，只要 DSH 仍经 RPC 让宿主
 * 打开文件，就在这里接管并转发扩展宿主（否则会用系统默认应用弹出）。兼容两代协议：
 *  - **dsh 0.1.7+（typert RPC）**：端点为 `<namespace>/<method>`（**斜杠**）——
 *    `session/openWorkspacePath`，参数在 `payload.args.request` 下（见 openWorkspacePathRequest）。
 *    依据：dsh-typert-registry/README.md「`<namespace>/<method>` for endpoints」；
 *    dsh-api-gateway/lib/client.js:2039-2041 `endpointOf = namespace + '/' + method`；
 *    dsh-api-gateway/lib/index.js:1219-1222 要求 `endpoint.split('/')` 恰为 2 段；
 *    请求信封 `{type:'client-request', rpcId, method: endpoint, payload:{args}}`
 *    （dsh-client-connection/lib/client.js:1213-1221、dsh-api-gateway/lib/client.js:1788）。
 *  - **dsh ≤0.1.0-rc.6（旧点号协议）**：method 为 `host.openPath`，路径直接是 `payload.path`。
 *    0.1.7 已无该端点（全仓无 `host.openPath`、无 dsh-host-apiproxy），此分支仅为旧版兜底。
 *
 * `action:'reveal'`（在文件管理器显示）与显式 `application`（指定应用打开）是用户有意的
 * 「离开编辑器」动作，必须放行给 DSH，只接管「默认应用打开」这一种。
 *
 * @param {unknown} body 已 JSON.parse 的请求体
 * @returns {string} 待打开的路径；不需要接管返回 ''
 */
export function extractOpenPathRequest(body) {
  if (!body || typeof body !== 'object') return '';
  const method = typeof body.method === 'string' ? body.method : '';
  const payload = unwrapRpcPayload(body);
  if (method === 'session/openWorkspacePath') {
    const request = openWorkspacePathRequest(payload && typeof payload === 'object' ? payload.args : undefined);
    if (request === null) return '';
    if (request.action === 'reveal' || typeof request.application === 'string') return '';
    return request.path;
  }
  if (method === 'host.openPath') {
    const path = payload && typeof payload === 'object' && typeof payload.path === 'string' ? payload.path : '';
    return path;
  }
  return '';
}

/**
 * 是否应当**放弃**本次文件链接点击（与 DSH 原生完全同款守卫）。
 *
 * DSH 原生在文件链接/引用芯片的 onClick 里首先判：
 *   `if (event.detail > 1 || (event.detail !== 0 && getSelection()?.isCollapsed === false)) return;`
 * （dsh-client-ui-primitives/lib/index.js:5883）——即**双击/多击**与「文档里存在未折叠选区时
 * 的单击」都不打开文件（后者是「拖选文本时手抖落在链接上」的防误触）。
 * 桥接在捕获阶段先于 DOM onClick 执行，若不照抄该守卫，反而会比原生更容易误打开文件。
 *
 * @param {{detail?: unknown}} event 点击事件（合成事件无 detail 时按 0 处理，与原生 `detail !== 0` 判定一致）
 * @param {{isCollapsed?: unknown}|null} selection document.getSelection() 结果（无 API 时传 null）
 * @returns {boolean} true 表示应放行（不接管、不 preventDefault），交由 DSH 原生走它的「直接 return」
 */
export function isDuplicateOrSelectionClick(event, selection) {
  const detail = event && typeof event.detail === 'number' ? event.detail : 0;
  if (detail > 1) return true;
  if (detail !== 0 && selection !== null && typeof selection === 'object' && selection.isCollapsed === false) return true;
  return false;
}

/**
 * 判定一个元素是否为"可编辑元素"（可接收粘贴/剪切/打字的目标）。
 *
 * @param {object|null} el DOM 元素
 * @returns {boolean} true 表示 textarea / 可输入 input / contenteditable
 */
export function isEditableElement(el) {
  if (!el || typeof el !== 'object' || !('tagName' in el)) return false;
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
  if (tag === 'textarea') return true;
  if (tag === 'input') {
    // 真实 DOM 的 input.type 属性默认为 'text'，但为兼容测试桩与旧浏览器，
    // 空字符串 type 一律按 text 处理
    const type = typeof el.type === 'string' && el.type !== '' ? el.type.toLowerCase() : 'text';
    // 仅把能接收键盘文本输入的 type 视为可编辑（checkbox/button/range 等排除）
    return ['text', 'search', 'url', 'tel', 'password', 'number', 'email'].includes(type);
  }
  return el.isContentEditable === true;
}

/**
 * 判定编辑命令（如粘贴）的目标类型：终端 / 可编辑 / 页面。
 *
 * 当焦点在 xterm 终端内时，粘贴应路由到 xterm 的 helper textarea，
 * 而非 DSH 的 composer 输入框；其它编辑命令（copy/cut/selectAll/undo/redo）
 * 在终端内应直接放行，由 xterm 自行处理。
 *
 * 判定优先级：
 *   1. target 或 activeElement 在 .xterm 内 → 'terminal'
 *   2. activeElement 可编辑（textarea/input/contenteditable/[data-composer-input]）→ 'editable'
 *   3. 否则 → 'page'
 *
 * @param {object|null} target 事件 target（keydown 的 e.target）
 * @param {object|null} activeElement document.activeElement
 * @returns {'terminal' | 'editable' | 'page'} 目标类型
 */
export function pasteTargetOf(target, activeElement) {
  const isXterm = (el) => {
    if (!el || typeof el !== 'object' || typeof el.closest !== 'function') return false;
    return el.closest('.xterm') !== null;
  };
  if (isXterm(target) || isXterm(activeElement)) return 'terminal';
  if (isEditableElement(activeElement)) return 'editable';
  if (activeElement && typeof activeElement.closest === 'function' && activeElement.closest('[data-composer-input]') !== null) return 'editable';
  return 'page';
}

/**
 * 判定当前 copy 快捷键是否为「终端复制」手势（而非中断 SIGINT）。
 *
 * 语义：
 *   metaKey && !ctrlKey → 复制（不依赖 platform，macOS Cmd+C / 任何平台外接键盘均可触发）
 *   否则 ctrlKey && shiftKey && platform !== 'darwin' → 复制（Linux/Windows Ctrl+Shift+C）
 *   其余 → false（放行，如 Ctrl+C = SIGINT）
 *
 * 不依赖 platform==='darwin' 判定 metaKey 路径，因为 Electron/webview 隐私设置
 * 可能使 navigator.platform 为空串，导致 Mac 上 Cmd+C 被误判为非复制手势。
 *
 * @param {{ metaKey?: boolean, ctrlKey?: boolean, shiftKey?: boolean }} e 键盘事件
 * @param {string} platform 平台标识（'darwin' / 'linux' / 'win32' 等，可为空串）
 * @returns {boolean} true = 终端复制手势，应拦截并读取选区
 */
export function isTerminalCopyGesture(e, platform) {
  if (!e || typeof e !== 'object') return false;
  if (e.metaKey === true && e.ctrlKey !== true) return true;
  if (platform !== 'darwin' && e.ctrlKey === true && e.shiftKey === true) return true;
  return false;
}

/**
 * 将 window.open 的 url 参数归一化为绝对 URL。
 *
 * - 空串 / undefined / 'about:blank' → 返回 ''（调用方应返回 popup 占位对象）
 * - 合法 URL（含相对 URL，以 base 解析）→ 返回绝对 URL 字符串
 * - 解析失败或危险协议 → 返回 ''
 *
 * @param {string|undefined|null} url window.open 的第一个参数
 * @param {string} base 基准 URL（通常为 location.href）
 * @returns {string} 绝对 URL 或 ''（表示不需要打开）
 */
export function resolveWindowOpenUrl(url, base) {
  if (typeof url !== 'string' || url.trim() === '' || url.trim() === 'about:blank') return '';
  try {
    const abs = new URL(url, base || 'about:blank');
    return abs.href;
  } catch {
    return '';
  }
}

/**
 * 创建一个最小 WindowProxy 替身对象，供 VS Code webview 内 window.open 返回。
 *
 * VS Code webview 内 window.open 返回 null，导致 DSH 的登录/联系我们等
 * window.open 流程静默卡死。此替身提供 popup 最小接口：
 * - closed / opener：可读写
 * - location：replace / assign 方法与 href setter，赋值时对白名单 URL 调 openExternal
 * - close()：置 closed=true
 * - focus() / postMessage()：空操作（webview 内无意义）
 *
 * @param {(absUrl: string) => void} openExternal 回调：白名单通过的绝对 URL 调用方负责转发
 * @returns {object} 最小 popup 替身
 */
export function createBridgedPopup(openExternal) {
  let _closed = false;
  let _opener = null;
  const openIfAllowed = (u) => {
    if (_closed) return;
    const abs = resolveWindowOpenUrl(u, '');
    if (abs && isAllowedExternalUrl(abs)) {
      openExternal(abs);
    }
  };
  const location = {
    get href() { return ''; },
    set href(u) { openIfAllowed(u); },
    replace(u) { openIfAllowed(u); },
    assign(u) { openIfAllowed(u); },
    toString() { return ''; },
  };
  return {
    get closed() { return _closed; },
    get opener() { return _opener; },
    set opener(v) { _opener = v; },
    get location() { return location; },
    close() { _closed = true; },
    focus() { /* no-op in webview */ },
    postMessage() { /* no-op in webview */ },
  };
}

/**
 * 判定元素是否为「值可编辑」元素（拥有 .value 和 .selectionStart 的 input/textarea）。
 *
 * 与 isEditableElement 的区别：isEditableElement 对 contenteditable 也返回 true，
 * 但 contenteditable 没有 .value/.selectionStart，无法使用 setSelectionRange；
 * 本函数严格筛选出可以安全调用 el.select() / setSelectionRange() 的元素。
 *
 * @param {object|null} el 待判定元素
 * @returns {boolean} true = input/textarea（值可编辑），false = contenteditable/其它
 */
export function isValueEditable(el) {
  if (!el || typeof el !== 'object') return false;
  return typeof el.value === 'string' && typeof el.selectionStart === 'number';
}

/**
 * 判定桥接版本是否过期（页面实际运行的桥接版本 ≠ 随包版本）。
 *
 * 场景：DSH 实例（127.0.0.1:3080）在扩展更新前就已运行，页面加载的仍是旧版桥接，
 * 导致新功能（如终端粘贴路由）不生效但用户以为已更新。
 *
 * @param {string|undefined|null} expected 随包桥接版本（如 "99.0.3"）
 * @param {string|undefined|null} actual 握手回执中的桥接版本
 * @returns {boolean} true = 页面运行的是旧版桥接，需提示
 */
export function isStaleBridgeVersion(expected, actual) {
  if (typeof expected !== 'string' || expected === '') return false;
  if (typeof actual !== 'string' || actual === '') return false;
  return expected !== actual;
}

/**
 * 计算在字符串的 [start, end) 区间插入 text 后的新值（纯函数，供可编辑元素兜底写入）。
 *
 * @param {string|undefined|null} value 原值（textarea.value 等）
 * @param {number} start 选区起点（selectionStart）
 * @param {number} end 选区终点（selectionEnd）
 * @param {string} text 待插入文本
 * @returns {string} 插入后的完整新值
 */
export function computeInsertedValue(value, start, end, text) {
  const v = typeof value === 'string' ? value : String(value ?? '');
  // 越界/负值/顺序异常都归一到合法区间，避免 slice 结果错乱
  const s = Math.max(0, Math.min(Number.isFinite(start) ? start : v.length, v.length));
  const e = Math.max(s, Math.min(Number.isFinite(end) ? end : v.length, v.length));
  return v.slice(0, s) + text + v.slice(e);
}

/**
 * 决定粘贴事件的目标元素策略（纯函数，供单测覆盖）。
 *
 * - active.isComposer → 'active'（焦点在 composer 内，直接用 activeElement）
 * - active.isEditable → 'active'（焦点在其它可编辑元素，如设置页输入框）
 * - hasComposer → 'composer'（焦点不在可编辑区域但有 composer，回退到它）
 * - 否则 → 'active'（无可编辑焦点也无 composer，用 activeElement 做最后兜底）
 *
 * @param {{ isComposer: boolean, isEditable: boolean }} active 焦点元素属性快照
 * @param {boolean} hasComposer 页面是否存在 [data-composer-input]
 * @returns {'active' | 'composer'} 目标策略
 */
export function choosePasteTarget(active, hasComposer) {
  if (active.isComposer || active.isEditable) return 'active';
  if (hasComposer) return 'composer';
  return 'active';
}

// 构造"读取剪贴板"消息（iframe 页面 → 父页面 → 扩展 → 系统剪贴板读取，供粘贴兜底）
export function buildReadTextMessage(requestId) {
  return { kind: 'readText', requestId };
}

// 构造"读取剪贴板回执"消息（父页面 → iframe 页面，resolve/reject readText 的 Promise）
// ok=true 且 text 非空才视为成功；空文本/失败一律回执 ok=false（无可粘贴内容）
export function buildReadTextAck(requestId, ok, text) {
  return ok === true && typeof text === 'string' && text !== ''
    ? { kind: 'readTextAck', requestId, ok: true, text }
    : { kind: 'readTextAck', requestId, ok: false };
}
// —— v0.3.0 图片缓存降级：saveImage / deleteImages 消息与缓存文件名 ——
// 图片缓存文件的扩展名白名单（仅这些结尾才允许由扩展宿主落盘/删除，防任意文件写入/删除）
export const IMAGE_CACHE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

/**
 * 生成图片缓存文件名（不含目录，目录由扩展侧拼接）：dsh-imgcache-<ts>-<i><ext>。
 * 扩展名不在白名单（或缺少点号）时返回 null（调用方不得落盘）。
 */
export function imageCacheFilename(timestamp, index, ext) {
  if (typeof ext !== 'string' || !IMAGE_CACHE_EXTENSIONS.includes(ext.toLowerCase())) return null;
  const t = typeof timestamp === 'string' && timestamp !== '' ? timestamp : String(Date.now());
  const i = Number.isFinite(index) ? index : 0;
  return 'dsh-imgcache-' + t + '-' + i + ext.toLowerCase();
}

// 构造「保存图片」上行消息（iframe 页面 → 父页面 → 扩展宿主落盘）
export function buildSaveImageRequest(requestId, name, dataB64, sessionCwd) {
  return { kind: 'saveImage', requestId, name, dataB64, sessionCwd };
}

/**
 * 解析「保存图片」回执：仅接受与期望 requestId 一致的 saveImageAck。
 * 返回 { ok, path? }；形状不合法或 requestId 不匹配返回 null。
 */
export function parseSaveImageAck(data, expectedRequestId) {
  if (
    data && typeof data === 'object' && data.kind === 'saveImageAck' &&
    data.requestId === expectedRequestId && typeof data.ok === 'boolean'
  ) {
    return typeof data.path === 'string' ? { ok: data.ok, path: data.path } : { ok: data.ok };
  }
  return null;
}

// 构造「删除图片缓存」上行消息（iframe 页面 → 父页面 → 扩展宿主删除）
export function buildDeleteImagesRequest(requestId, paths) {
  return { kind: 'deleteImages', requestId, paths: Array.isArray(paths) ? paths : [] };
}

/**
 * 解析「删除图片缓存」回执：仅接受与期望 requestId 一致的 deleteImagesAck。
 */
export function parseDeleteImagesAck(data, expectedRequestId) {
  if (
    data && typeof data === 'object' && data.kind === 'deleteImagesAck' &&
    data.requestId === expectedRequestId && typeof data.ok === 'boolean'
  ) {
    return { ok: data.ok };
  }
  return null;
}

// —— v0.3.0 图片自由上传降级：模型拒绝判定 / 内容重构 / 指纹 / 指针行 ——
/**
 * 判定一次 prompt RPC 响应是否为「模型不支持图像输入」而被拒。
 * 兼容三种形状：wire 包 ({ result:{ ok:false, error } })、flat ({ ok:false, error })、
 * 裸错误 ({ code, details })，便于单测与线上解析复用。
 */
export function detectModelReject(data) {
  if (!data || typeof data !== 'object') return false;
  const result = data.result && typeof data.result === 'object' ? data.result : data;
  const error = result.error && typeof result.error === 'object'
    ? result.error
    : data.error && typeof data.error === 'object'
      ? data.error
      : data;
  if (error.code !== 'attachment-error') return false;
  return !!(error.details && typeof error.details === 'object' && error.details.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES');
}

/** 内容块数组是否含图片块（v0.3.0 判定是否需要走降级） */
export function isPromptWithImages(content) {
  return Array.isArray(content) && content.some((b) => b && typeof b === 'object' && b.type === 'image');
}

/** 提取内容块中的全部图片块（保持消息内的出现顺序，即用户上传/发送顺序） */
export function imageBlocksOf(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b && typeof b === 'object' && b.type === 'image');
}

/**
 * 把「本条消息的图片块」按顺序映射到已捕获缓存，返回有序子集。
 * 只引用本条消息实际包含的图片，不再重复引用全部历史缓存（修复"一直重复引用
 * 根目录临时图片"）。匹配优先级：① 文件名相同；② base64 数据相同；③ 按序取
 * 首个未占用（尽力而为兜底）。entries 为 { key?, name?, b64?, mime? } 数组。
 */
export function matchCapturedImages(content, entries) {
  const blocks = imageBlocksOf(content);
  const remaining = Array.isArray(entries) ? [...entries] : [];
  const used = [];
  for (const block of blocks) {
    let hit = null;
    const name = typeof block.name === 'string' && block.name !== '' ? block.name : '';
    const data = typeof block.data === 'string' ? block.data.trim() : '';
    if (name) hit = remaining.find((e) => e && e.name === name) || null;
    if (!hit && data) hit = remaining.find((e) => e && typeof e.b64 === 'string' && e.b64.trim() === data) || null;
    if (!hit) hit = remaining[0] || null; // 兜底：按序取第一个未占用
    if (hit) {
      used.push(hit);
      remaining.splice(remaining.indexOf(hit), 1);
    }
  }
  return used;
}

/** 提取内容块中的全部文本（按顺序拼接，空行分隔） */
export function extractPromptText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** 中文数字 1..10（超出用阿拉伯数字兜底），用于图片按上传/发送顺序标注：图片一、图片二… */
export function zhOrdinal(n) {
  const ZH = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  const i = Math.floor(Number(n));
  return i >= 1 && i <= 10 ? ZH[i - 1] : String(i);
}

/**
 * 构造图片地址行：图片已落盘到 path，把 path 作为「地址」随消息发给模型，
 * 由模型自行判断/选择图像识别工具查看。n 为 1 起序号（图片一、图片二…），
 * 使多图按上传/发送顺序被明确标注；不传序号时保持'图片：<路径>'简写。
 */
export function buildImagePointerLine(path, n) {
  return n === undefined || n === null ? '图片：' + path : '图片' + zhOrdinal(n) + '：' + path;
}

/**
 * 构造纯文本内容块数组：原文本 + 图片指针行。
 * 无图片指针时保持原文本不变（形状不变），有指针时拼接到文本之后。
 */
export function buildTextOnlyContent(content, pointerLines) {
  const text = extractPromptText(content);
  const pointers = (Array.isArray(pointerLines) ? pointerLines : []).filter((l) => typeof l === 'string' && l !== '');
  const joined = pointers.length === 0 ? text : text === '' ? pointers.join('\n') : text + '\n\n' + pointers.join('\n');
  return [{ type: 'text', text: joined }];
}


/**
 * 文件指纹（去重键）：name:size:lastModified；关键字段缺失返回 null。
 * 用于附件捕获时对同一文件去重，避免重复落盘。
 */
export function imageCacheKey(fileLike) {
  if (!fileLike || typeof fileLike !== 'object') return null;
  const name = typeof fileLike.name === 'string' ? fileLike.name : '';
  const size = typeof fileLike.size === 'number' ? fileLike.size : 0;
  const lm = typeof fileLike.lastModified === 'number' ? fileLike.lastModified : 0;
  return name === '' ? null : name + ':' + size + ':' + lm;
}

/**
 * 解包 RPC 请求体 → 业务 payload。
 * DSH 的 fetch 请求体是 { rpcId, payload }（RpcRequest），content 等业务字段在 payload 下；
 * 兼容「直传 payload」的测试形态。v0.3.0 图片降级的拦截/重发都要经它对齐线格式。
 */
export function unwrapRpcPayload(body) {
  if (body && typeof body === 'object' && body.payload && typeof body.payload === 'object') return body.payload;
  return body;
}

/**
 * 以纯文本内容重构 RPC 请求：保留 DSH 线格式的 type/method（client-request/session.prompt，
 * 否则服务器会以 bad-request 拒绝重发），换新 rpcId（与已拒请求不撞车），
 * payload 保留原 sessionId/mode/clientTimeZone 等并把 content 替换为纯文本内容。
 */
export function buildTextResendRequest(originalBody, content) {
  const payload = unwrapRpcPayload(originalBody);
  const src = originalBody && typeof originalBody === 'object' ? originalBody : {};
  return {
    ...(typeof src.type === 'string' ? { type: src.type } : {}),
    rpcId: 'vsc-fb-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    ...(typeof src.method === 'string' ? { method: src.method } : {}),
    payload: { ...payload, content },
  };
}

/**
 * 从 fetch 的 input 提取 URL 字符串（兼容 string / URL 实例(href) / Request 实例(url) 三种形态）。
 * 取不到返回 ''，调用方据此放弃重发，避免向非法地址发起无意义请求。
 * 背景：DSH 的 postJson 传入的是 new URL(...) 实例（只有 .href，没有 .url），
 * 若按 Request 的 .url 抽取会得到空串导致重发静默失败。
 */
export function resolveFetchUrl(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    if (typeof input.href === 'string' && input.href !== '') return input.href; // URL 实例
    if (typeof input.url === 'string' && input.url !== '') return input.url;   // Request 实例
  }
  return '';
}

// ————— 工作区菜单匹配（自动切换工作区，v0.3.27）—————
// 背景（bug 根因）：旧实现 client.js:58 用 `targets.some(s => t === s || t.includes(s))`
// 匹配菜单项可见文本，且遍历「首个命中即 click 并结束」。当工作区名为 suansuan 与
// suansuan-hot-fix 并存时，label `suansuan-hot-fix` 的子串语义命中目标 `suansuan`，
// 而 DSH 菜单常按最近使用排序（长名在前）→ 短名被长名劫持，切错工作区。
// 修复：两段式匹配 + 全量候选扫描后再决定，见 pickWorkspaceMenuItem。

/**
 * 规范化路径分隔符：反斜杠统一成正斜杠、去掉尾部分隔符（保留根目录 "/"）。
 * 兼容 Windows 路径与 macOS/Linux 路径，使 /a/b、/a/b/、\a\b 视为同一路径。
 */
export function normalizeWorkspacePath(p) {
  if (typeof p !== 'string') return '';
  const s = p.trim().replace(/\\/g, '/');
  if (s === '' || s === '/') return s;
  return s.replace(/\/+$/, '');
}

/**
 * 由工作区绝对路径构造匹配目标列表（高优先级在前）：
 *   [规范化全路径, 父目录/名字, 名字]
 * 父目录一级用于降低同名不同目录的歧义（如 a/suansuan vs b/suansuan）；
 * 无父级信息（根目录直属）时自动退化为纯 basename，保证单层目录仍能匹配。
 */
export function buildWorkspaceMatchTargets(path) {
  const full = normalizeWorkspacePath(path);
  if (full === '') return [];
  const parts = full.split('/').filter((x) => x !== '');
  const name = parts.length > 0 ? parts[parts.length - 1] : '';
  const parent = parts.length > 1 ? parts.slice(-2).join('/') : '';
  const targets = [full];
  if (parent !== '') targets.push(parent);
  if (name !== '') targets.push(name);
  // 去重并保持顺序（父目录与名字相同时不重复）
  return targets.filter((t, i) => targets.indexOf(t) === i);
}

/** 判断两个目标字符串是否在「路径/名字」语义下相等（大小写不敏感，分隔符已规范化） */
function samePathOrName(a, b) {
  const x = normalizeWorkspacePath(a).toLowerCase();
  const y = normalizeWorkspacePath(b).toLowerCase();
  if (x === '' || y === '') return false;
  return x === y;
}

/**
 * 判断 label 是否「边界感知」地命中某个目标（两段式的第二段用）。
 * 边界语义（杜绝 `suansuan` 命中 `suansuan-hot-fix` 这类前缀劫持）：
 *   - 任一侧含斜杠 → 走「路径后缀」语义：整串相等，或以 `/` 为边界的后缀相等；
 *   - 都不含斜杠 → 走「空白分词」语义：label 按空格切词后，某个词完整等于目标
 *     （`WS suansuan dev` 命中 `suansuan`，而 `suansuan-hot-fix` 只是一整个词，不命中）。
 * 注意 hyphen/underscore 属于名字本身的一部分，不在此处切分——否则 `suansuan`
 * 会重新命中目录名 `suansuan-hot-fix`，正是本 bug 的现象。
 */
function isBoundaryAwareHit(label, target) {
  const t = normalizeWorkspacePath(target).toLowerCase();
  const l = normalizeWorkspacePath(label).toLowerCase();
  if (t === '' || l === '') return false;
  if (t.includes('/') || l.includes('/')) {
    return l === t || l.endsWith('/' + t) || t.endsWith('/' + l);
  }
  return l.split(/\s+/).filter(Boolean).includes(t);
}

/**
 * 两段式工作区菜单项选择（纯函数，核心修复）。
 *
 * @param {Array<{ text: string }>} candidates 菜单项（已取出可见文本）
 * @param {string} path 当前工作区绝对路径（bridgeWorkspacePath）
 * @returns {{ index: number, text: string } | null} 命中项；无命中返回 null
 *
 * 第一段（精确优先）：只接受与 targets 中任一项「规范化后相等」的项。
 *   命中多个时按 targets 优先级取最高者对应的项（全路径 > 父/名 > basename），
 *   同一优先级内取菜单中先出现者（DOM 顺序稳定，不因渲染排序变化而漂移）。
 * 第二段（仅第一段无命中）：才允许边界感知的包含/路径后缀回退，
 *   同样全量扫描后按 target 优先级取最先命中者，禁止「首个命中即返回」。
 */
export function pickWorkspaceMenuItem(candidates, path) {
  const targets = buildWorkspaceMatchTargets(path);
  if (targets.length === 0 || !Array.isArray(candidates) || candidates.length === 0) return null;
  const texts = candidates.map((c) => String((c && c.text) || '').trim());

  // —— 第一段：精确相等 ——
  for (const target of targets) {
    for (let i = 0; i < texts.length; i++) {
      if (texts[i] !== '' && samePathOrName(texts[i], target)) {
        return { index: i, text: texts[i] };
      }
    }
  }
  // —— 第二段：边界感知回退（无精确命中时）——
  for (const target of targets) {
    for (let i = 0; i < texts.length; i++) {
      if (texts[i] !== '' && isBoundaryAwareHit(texts[i], target)) {
        return { index: i, text: texts[i] };
      }
    }
  }
  return null;
}

// 构造"工作区切换结果"消息（bridgeWorkspaceSwitchResult，页面 → 扩展，仅观测）。
// via: api（uiWorkspace.openWorkspace 路径）/ dom（DOM 回退路径）/ none（无 workspaceId 不切换）。
// ok: undefined 表示"判定不了"（如 DOM 路径 unknown），不得冒充成功；扩展侧仅记日志、不做重试决策。
export function buildWorkspaceSwitchResultMessage(result) {
  const msg = {
    kind: 'bridgeWorkspaceSwitchResult',
    via: result.via,
    workspaceId: result.workspaceId,
  };
  if (result.ok !== undefined) msg.ok = result.ok;
  if (result.reason !== undefined) msg.reason = result.reason;
  if (result.error !== undefined) msg.error = result.error;
  return msg;
}

/**
 * 把 RPC 响应重新打包为「携带指定 rpcId」的新 Response。
 * 图片降级重发会使用新 rpcId（避免与服务端已处理请求撞车），而重发响应需要以
 * 「原请求的 rpcId」交回给 DSH 调用方，保持请求-响应关联一致。响应体不是可解析
 * 的 JSON（或没有 rpcId 字段）时原样返回，不做改写（不向 DSH 造假形状）。
 */
export async function rewriteRpcId(response, rpcId) {
  if (!response || typeof response.clone !== 'function' || typeof response.json !== 'function') return response;
  let json;
  try {
    json = await response.clone().json();
  } catch {
    return response;
  }
  if (!json || typeof json !== 'object' || typeof json.rpcId !== 'string') return response;
  return new Response(JSON.stringify({ ...json, rpcId }), {
    status: response.status,
    statusText: response.statusText,
    headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
  });
}

// ————— 连接成功后自动折叠左侧边栏（v99.0.5）—————
// DSH 侧边栏折叠按钮（dsh-client-ui-sidebar SidebarRoot.tsx）是 toggle：
//   展开态 → aria-label = t('toggle.collapse')（zh「收起侧边栏」/ en "Collapse sidebar"）
//   折叠态 → aria-label = t('toggle.open')（zh「打开侧边栏」/ en "Open sidebar"）
// 截至 dsh 0.2.3-alpha.4 无 aria-expanded 属性，幂等判定只能靠 label 语义。
// 按钮结构上绝不依赖 hash class（CSS Modules 前缀随构建变化，历史教训见 0.3.23）。

/** 各语言「收起」关键词（aria-label 命中任一 → 当前展开态，应点击）。来源：dsh-client-ui-sidebar locales.ts 'toggle.collapse'。 */
const SIDEBAR_COLLAPSE_HINTS = ['收起', 'collapse', '折りたたむ', 'contraer', 'réduire', 'einklappen', 'свернуть', 'recolher'];

/** 各语言「打开」关键词（命中任一 → 已折叠态，不点）。来源：locales.ts 'toggle.open'。 */
const SIDEBAR_OPEN_HINTS = ['打开', '開く', 'open', 'abrir', 'ouvrir', 'öffnen', 'открыть'];

/**
 * 判定侧边栏折叠按钮当前是否应被点击（连接成功后自动折叠的幂等判定）。
 * info 来自按钮属性，均可能缺失：{ ariaExpanded?: string|null, ariaLabel?: string|null }。
 * 返回 true 仅当按钮处于「展开态」（点击会折叠它）；false = 已折叠或语义不明。
 * 规则：
 *  ① aria-expanded 存在时优先（DSH 未来若补上该属性即自动生效）："true" → true，其余 → false；
 *  ② 否则看 aria-label（大小写不敏感）：含收起关键词且不含打开关键词 → true；
 *  ③ label 缺失 / 新语言文案不在关键词表 / 收起打开同时命中 → 一律 false
 *    （宁可不折叠，也不误展开——toggle 点错方向的代价是侧边栏反而被展开）。
 */
export function shouldCollapseSidebarButton(info) {
  if (!info || typeof info !== 'object') return false;
  const expanded = info.ariaExpanded == null ? '' : String(info.ariaExpanded);
  if (expanded !== '') return expanded === 'true';
  const label = typeof info.ariaLabel === 'string' ? info.ariaLabel.toLowerCase() : '';
  if (label === '') return false;
  const isCollapse = SIDEBAR_COLLAPSE_HINTS.some((k) => label.includes(k.toLowerCase()));
  const isOpen = SIDEBAR_OPEN_HINTS.some((k) => label.includes(k.toLowerCase()));
  return isCollapse && !isOpen;
}


// ——————————————————————————————————————————————————————————————
// CSS 锚点定位回退（WebKit / Safari 不支持 anchor-name / position-anchor / anchor()）
// 背景：DSH 网页的 portal 菜单/浮层用 CSS Anchor Positioning 贴到触发按钮旁；
// Chromium 支持，WebKit 会把含 anchor() 的 top/left/inset 声明整体丢弃 →
// position:fixed 的元素退化为 static 位置，浮层落在 webview 角落。
// 本段只放纯函数（无 DOM）：坐标计算与特性判定，供 client.js 绑定真实元素。
// ——————————————————————————————————————————————————————————————

/** 回退定位时与视口边缘保留的安全边距（px），与 DSH 菜单的 12px 窗口边距对齐。 */
export const ANCHOR_FALLBACK_MARGIN = 12;

/** 回退定位时锚点与浮层之间的间隙（px），与 DSH 菜单的 4px 间隙对齐。 */
export const ANCHOR_FALLBACK_GAP = 4;

/**
 * 判断是否需要安装锚点定位回退。
 * 只有同时支持 position-anchor 与 anchor() 才认为浏览器原生可用；任一不支持
 * （尤其是 WebKit）都必须回退，因为缺少 anchor() 会让定位声明整条失效。
 * supports 参数便于单测注入；未提供时视为不支持（保守回退）。
 */
export function needsAnchorPositioningFallback(supports) {
  if (typeof supports !== 'function') return true;
  try {
    return !(supports('position-anchor: --dsh-probe') && supports('top: anchor(bottom)'));
  } catch {
    return true;
  }
}

/** 归一化浮层偏好方向：仅认 top/right/left，其余（含空值）一律按 bottom。 */
export function normalizeAnchorSide(side) {
  const s = typeof side === 'string' ? side.trim().toLowerCase() : '';
  return s === 'top' || s === 'right' || s === 'left' ? s : 'bottom';
}

/**
 * 计算浮层的固定定位坐标（回退用，纯函数）。
 * @param input 必填 anchor/popup/viewport（均为 {left,top,right,bottom} 或 {width,height} 形状），
 *   可选 side（bottom/top/right/left）、align（start/end）、margin、gap。
 * @returns {{ top: number, left: number, side: string }} 最终坐标与实际落位方向。
 * 规则：
 *  ① 按偏好方向贴靠锚点（bottom 在下方、top 在上方、right 在右侧）；
 *  ② 主方向放不下就翻转到对侧（bottom↔top、right↔left）；
 *  ③ 对齐：bottom/top 时 start 左对齐锚点左边、end 右对齐锚点右边；
 *  ④ 最后夹紧到视口内（保留 margin），浮层比视口还大时贴住起始边距。
 */
export function resolveAnchoredPlacement(input) {
  const anchor = input && input.anchor ? input.anchor : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const popup = input && input.popup ? input.popup : { width: 0, height: 0 };
  const viewport = input && input.viewport ? input.viewport : { width: 0, height: 0 };
  const margin = input && typeof input.margin === 'number' ? input.margin : ANCHOR_FALLBACK_MARGIN;
  const gap = input && typeof input.gap === 'number' ? input.gap : ANCHOR_FALLBACK_GAP;
  const align = input && input.align === 'end' ? 'end' : 'start';
  const width = Math.max(0, Number(popup.width) || 0);
  const height = Math.max(0, Number(popup.height) || 0);
  const vw = Math.max(0, Number(viewport.width) || 0);
  const vh = Math.max(0, Number(viewport.height) || 0);
  const maxLeft = Math.max(margin, vw - margin - width);
  const maxTop = Math.max(margin, vh - margin - height);
  const preferred = normalizeAnchorSide(input && input.side);
  let side = preferred;
  let top;
  let left;
  if (preferred === 'top') {
    top = anchor.top - gap - height;
    if (top < margin) {
      side = 'bottom';
      top = anchor.bottom + gap;
    }
    left = align === 'end' ? anchor.right - width : anchor.left;
  } else if (preferred === 'right') {
    left = anchor.right + gap;
    if (left + width > vw - margin) {
      side = 'left';
      left = anchor.left - gap - width;
    }
    top = anchor.top;
  } else {
    top = anchor.bottom + gap;
    if (top + height > vh - margin) {
      side = 'top';
      top = anchor.top - gap - height;
    }
    left = align === 'end' ? anchor.right - width : anchor.left;
  }
  if (left < margin || left > maxLeft) left = Math.min(Math.max(left, margin), maxLeft);
  if (top < margin || top > maxTop) top = Math.min(Math.max(top, margin), maxTop);
  return { top, left, side };
}

/**
 * 规划一次 MutationObserver 批次的处理方式（纯函数，供首帧防闪逻辑复用）：
 *  - 批次里只要有新增元素（如浮层刚挂载），就必须同步定位（回调是微任务，先于绘制，
 *    可以做到浮层第一帧就在正确位置，避免先闪一下再跳）；
 *  - 只有属性变化（display/class/aria-expanded 等）时可以异步合并，交给 16ms 调度。
 * @param records 形如 [{ type: 'childList', addedElementCount: 1 }, { type: 'attributes' }]
 * @returns {{ sync: boolean, full: boolean }} sync=同步处理新增元素；full=稍后全量重算
 */
export function planAnchorFallbackFlush(records) {
  let sync = false;
  let full = false;
  const list = Array.isArray(records) ? records : [];
  for (const record of list) {
    if (!record) continue;
    if (record.type === 'childList') {
      if ((Number(record.addedElementCount) || 0) > 0) sync = true;
    } else {
      full = true;
    }
  }
  return { sync, full };
}

/**
 * 锚点矩形是否可用于定位：宽和高都必须大于 0。
 * 典型陷阱：包裹层只含脱离文档流的子节点时宽度为 0（高度仍可能来自行盒），
 * 单轴为 0 的矩形会把浮层夹到视口边距，造成“先闪到角落再跳回”。
 */
export function isUsableAnchorRect(rect) {
  if (!rect) return false;
  const width = Number(rect.width);
  const height = Number(rect.height);
  return width > 0 && height > 0;
}

/**
 * 判断一次 style 属性 mutation 是否正好等于回退自身刚写完的快照。
 * expected 为 undefined 表示不是回退写入；current 与 expected 完全相等时才可忽略。
 * 外部（React 等）在回退写入后又改了 style 时 current 会不同，必须按外部变化处理。
 */
export function isAnchorFallbackSelfStyleMutation(expected, current) {
  if (typeof expected !== 'string') return false;
  return (typeof current === 'string' ? current : '') === expected;
}

/**
 * 判断两次锚点回退定位的几何输入是否可视为相同（阈值 0.5px，容忍亚像素抖动）。
 * 用于跳过几何未变化时的重复样式写入：二级菜单只是替换 pane 内容但尺寸不变时，
 * 不应产生任何 style mutation；尺寸变化（78→198）则必须触发重定位。
 * @param a 上一次缓存的几何对象；b 本次几何对象。
 * @param tolerance 允许的数值差（px），默认 0.5。
 */
export function isSameAnchorFallbackGeometry(a, b, tolerance) {
  if (!a || !b) return false;
  const limit = typeof tolerance === 'number' && tolerance >= 0 ? tolerance : 0.5;
  const keys = [
    'anchorLeft', 'anchorTop', 'anchorRight', 'anchorBottom',
    'popupWidth', 'popupHeight', 'viewportWidth', 'viewportHeight', 'minWidth',
  ];
  for (const key of keys) {
    const x = Number(a[key]);
    const y = Number(b[key]);
    if (!isFinite(x) || !isFinite(y)) return false;
    if (Math.abs(x - y) > limit) return false;
  }
  return true;
}
