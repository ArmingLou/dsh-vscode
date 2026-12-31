// test/bridge/core.test.ts — 桥接纯逻辑单测
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedExternalUrl,
  buildOpenExternalMessage,
  buildOpenFileMessage,
  buildSyncWorkspaceAck,
  buildCopyTextMessage,
  buildCopyTextAck,
  isBridgeMessage,
  HANDSHAKE_TOKEN_KEY,
  getShortcutCommand,
  getShortcutCombo,
  canonicalizeCombo,
  normalizeShortcutMap,
  buildShortcutMessage,
  extractToolLinkPath,
  hasFileLinkClass,
  isDuplicateOrSelectionClick,
  resolveChangedRowClick,
  resolveFileClickPath,
  extractOpenPathRequest,
  isEditableElement,
  computeInsertedValue,
  pasteTargetOf,
  isTerminalCopyGesture,
  choosePasteTarget,
  resolveWindowOpenUrl,
  createBridgedPopup,
  isValueEditable,
  isStaleBridgeVersion,
  buildReadTextMessage,
  buildReadTextAck,
  normalizeWorkspacePath,
  buildWorkspaceMatchTargets,
  pickWorkspaceMenuItem,
  buildWorkspaceSwitchResultMessage,
  shouldCollapseSidebarButton,
  needsAnchorPositioningFallback,
  normalizeAnchorSide,
  resolveAnchoredPlacement,
  ANCHOR_FALLBACK_MARGIN,
  ANCHOR_FALLBACK_GAP,
  planAnchorFallbackFlush,
  isUsableAnchorRect,
  isAnchorFallbackSelfStyleMutation,
  isSameAnchorFallbackGeometry,
} from '../../bridge-client/lib/core.js';

test('isAllowedExternalUrl 仅放行 http/https', () => {
  assert.equal(isAllowedExternalUrl('https://example.com/a'), true);
  assert.equal(isAllowedExternalUrl('http://127.0.0.1:3080/x'), true);
  assert.equal(isAllowedExternalUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedExternalUrl('file:///etc/passwd'), false);
  assert.equal(isAllowedExternalUrl(''), false);
});

test('buildOpenExternalMessage 构造消息', () => {
  assert.deepEqual(buildOpenExternalMessage('https://a.b/c'), { kind: 'openExternal', url: 'https://a.b/c' });
});

test('buildOpenFileMessage 携带可选 cwd', () => {
  assert.deepEqual(buildOpenFileMessage('src/main.ts', '/proj'), { kind: 'openFile', path: 'src/main.ts', cwd: '/proj' });
  assert.deepEqual(buildOpenFileMessage('/abs/a.ts', undefined), { kind: 'openFile', path: '/abs/a.ts' });
});

test('buildSyncWorkspaceAck 构造回执', () => {
  assert.deepEqual(buildSyncWorkspaceAck(true), { kind: 'bridgeAck', ok: true });
  assert.deepEqual(buildSyncWorkspaceAck(false, '/proj'), { kind: 'bridgeAck', ok: false, path: '/proj' });
});

test('buildCopyTextMessage / buildCopyTextAck 构造剪贴板桥接消息', () => {
  assert.deepEqual(buildCopyTextMessage('hello', 'req-1'), { kind: 'copyText', text: 'hello', requestId: 'req-1' });
  assert.deepEqual(buildCopyTextAck('req-1', true), { kind: 'copyTextAck', requestId: 'req-1', ok: true });
  assert.deepEqual(buildCopyTextAck('req-2', false), { kind: 'copyTextAck', requestId: 'req-2', ok: false });
});

test('isBridgeMessage 校验 token', () => {
  assert.equal(isBridgeMessage({ token: 't1' }, 't1'), true);
  assert.equal(isBridgeMessage({ token: 't2' }, 't1'), false);
  assert.equal(isBridgeMessage(null, 't1'), false);
});

test('常量取值正确', () => {
  assert.equal(HANDSHAKE_TOKEN_KEY, 'token');
});

// —— 标准编辑快捷键仿真（VS Code 吞掉 iframe 内 Cmd+C/V/A/X/Z 的修复） ——

test('getShortcutCommand 识别 mac/win 标准编辑快捷键', () => {
  // mac: metaKey
  assert.equal(getShortcutCommand({ key: 'c', metaKey: true }), 'copy');
  assert.equal(getShortcutCommand({ key: 'v', metaKey: true }), 'paste');
  assert.equal(getShortcutCommand({ key: 'x', metaKey: true }), 'cut');
  assert.equal(getShortcutCommand({ key: 'a', metaKey: true }), 'selectAll');
  assert.equal(getShortcutCommand({ key: 'z', metaKey: true }), 'undo');
  assert.equal(getShortcutCommand({ key: 'z', metaKey: true, shiftKey: true }), 'redo');
  // win/linux: ctrlKey
  assert.equal(getShortcutCommand({ key: 'C', ctrlKey: true }), 'copy');
  assert.equal(getShortcutCommand({ key: 'V', ctrlKey: true }), 'paste');
  // Shift+Insert（Windows 粘贴惯例）
  assert.equal(getShortcutCommand({ key: 'Insert', shiftKey: true }), 'paste');
  // 大小写不敏感
  assert.equal(getShortcutCommand({ key: 'C', metaKey: true }), 'copy');
  // 未命中：无修饰键、非编辑键、非法输入
  assert.equal(getShortcutCommand({ key: 'c' }), null);
  assert.equal(getShortcutCommand({ key: 'Enter', metaKey: true }), null);
  assert.equal(getShortcutCommand({ key: 'k', ctrlKey: true }), null);
  assert.equal(getShortcutCommand(null), null);
  assert.equal(getShortcutCommand(undefined), null);
  assert.equal(getShortcutCommand({}), null);
});

test('isEditableElement 只认可接收文本编辑的元素', () => {
  // textarea / text input / contenteditable 为可编辑
  assert.equal(isEditableElement({ tagName: 'TEXTAREA' }), true);
  assert.equal(isEditableElement({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(isEditableElement({ tagName: 'INPUT', type: '' }), true); // type 缺省即 text
  assert.equal(isEditableElement({ tagName: 'DIV', isContentEditable: true }), true);
  // 非文本输入型 input 不可编辑
  assert.equal(isEditableElement({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isEditableElement({ tagName: 'INPUT', type: 'button' }), false);
  // 普通元素 / 空值 / 非对象
  assert.equal(isEditableElement({ tagName: 'DIV' }), false);
  assert.equal(isEditableElement(null), false);
  assert.equal(isEditableElement(undefined), false);
  assert.equal(isEditableElement('textarea'), false);
});

test('pasteTargetOf 判定编辑命令目标类型', () => {
  // 桩：模拟 .closest('.xterm') 命中的元素
  const xtermStub = { closest(sel: string) { return sel === '.xterm' ? {} : null; } };
  const notXtermStub = { closest() { return null; } };
  const editableStub = { tagName: 'TEXTAREA', closest() { return null; } };
  const composerStub = { tagName: 'DIV', closest(sel: string) { return sel === '[data-composer-input]' ? {} : null; } };
  const plainDiv = { tagName: 'DIV', closest() { return null; } };

  // terminal：target 在 .xterm 内
  assert.equal(pasteTargetOf(xtermStub, plainDiv), 'terminal');
  // terminal：activeElement 在 .xterm 内
  assert.equal(pasteTargetOf(notXtermStub, xtermStub), 'terminal');
  // editable：activeElement 是可编辑元素
  assert.equal(pasteTargetOf(notXtermStub, editableStub), 'editable');
  // editable：activeElement 在 [data-composer-input] 内
  assert.equal(pasteTargetOf(notXtermStub, composerStub), 'editable');
  // page：都不命中
  assert.equal(pasteTargetOf(notXtermStub, plainDiv), 'page');
  // null/undefined 安全
  assert.equal(pasteTargetOf(null, null), 'page');
  assert.equal(pasteTargetOf(undefined, undefined), 'page');
  // 无 closest 方法的桩对象
  assert.equal(pasteTargetOf({}, editableStub), 'editable');
  assert.equal(pasteTargetOf({}, plainDiv), 'page');
});

test('isTerminalCopyGesture 判定终端复制手势', () => {
  // macOS：Cmd+C = 复制（metaKey && !ctrlKey）
  assert.equal(isTerminalCopyGesture({ metaKey: true, ctrlKey: false, shiftKey: false }, 'darwin'), true);
  assert.equal(isTerminalCopyGesture({ metaKey: true, ctrlKey: false, shiftKey: true }, 'darwin'), true);
  // macOS：Ctrl+C = SIGINT（放行，不是复制手势）
  assert.equal(isTerminalCopyGesture({ metaKey: false, ctrlKey: true, shiftKey: false }, 'darwin'), false);
  // macOS：Cmd+Ctrl+C 也不算（可能被映射为其它功能）
  assert.equal(isTerminalCopyGesture({ metaKey: true, ctrlKey: true, shiftKey: false }, 'darwin'), false);
  // Linux/Windows：Ctrl+Shift+C = 复制
  assert.equal(isTerminalCopyGesture({ metaKey: false, ctrlKey: true, shiftKey: true }, 'linux'), true);
  assert.equal(isTerminalCopyGesture({ metaKey: false, ctrlKey: true, shiftKey: true }, 'win32'), true);
  // Linux/Windows：Ctrl+C = SIGINT（放行）
  assert.equal(isTerminalCopyGesture({ metaKey: false, ctrlKey: true, shiftKey: false }, 'linux'), false);
  assert.equal(isTerminalCopyGesture({ metaKey: false, ctrlKey: true, shiftKey: false }, 'win32'), false);
  // null/undefined 安全
  assert.equal(isTerminalCopyGesture(null, 'darwin'), false);
  assert.equal(isTerminalCopyGesture(undefined, 'linux'), false);
  // platform 为空串时 metaKey 仍判为复制（Electron 隐私设置可能导致 navigator.platform 为空）
  assert.equal(isTerminalCopyGesture({ metaKey: true, ctrlKey: false, shiftKey: false }, ''), true);
  assert.equal(isTerminalCopyGesture({ metaKey: true, ctrlKey: false, shiftKey: true }, ''), true);
  // platform 为空串时 ctrlKey+shiftKey 也判为复制（空串 !== 'darwin'，同 Linux/Windows 逻辑）
  assert.equal(isTerminalCopyGesture({ metaKey: false, ctrlKey: true, shiftKey: true }, ''), true);
  // platform='darwin' 时 ctrlKey+shiftKey 不判为复制（Mac 上 Ctrl+Shift+C 不是标准终端复制手势）
  assert.equal(isTerminalCopyGesture({ metaKey: false, ctrlKey: true, shiftKey: true }, 'darwin'), false);
});

test('resolveWindowOpenUrl 归一化 window.open 的 url', () => {
  // about:blank / 空串 / undefined → ''
  assert.equal(resolveWindowOpenUrl('about:blank', 'https://x.com/'), '');
  assert.equal(resolveWindowOpenUrl('', 'https://x.com/'), '');
  assert.equal(resolveWindowOpenUrl(undefined, 'https://x.com/'), '');
  assert.equal(resolveWindowOpenUrl(null, 'https://x.com/'), '');
  // https 绝对 URL
  assert.equal(resolveWindowOpenUrl('https://example.com/path', ''), 'https://example.com/path');
  // 相对 URL 按 base 解析
  assert.equal(resolveWindowOpenUrl('/foo?q=1', 'https://example.com/bar'), 'https://example.com/foo?q=1');
  assert.equal(resolveWindowOpenUrl('sub/page', 'https://example.com/dir/'), 'https://example.com/dir/sub/page');
  // javascript: 协议 → URL 解析成功但 href 返回完整值（调用方用 isAllowedExternalUrl 过滤）
  assert.equal(resolveWindowOpenUrl('javascript:alert(1)', ''), 'javascript:alert(1)');
  // file: 协议
  assert.equal(resolveWindowOpenUrl('file:///etc/passwd', ''), 'file:///etc/passwd');
  // 解析失败
  assert.equal(resolveWindowOpenUrl(':::invalid', ''), '');
});

test('createBridgedPopup：最小 WindowProxy 替身', () => {
  const opened: string[] = [];
  const popup = createBridgedPopup((url) => { opened.push(url); });
  // 初始 closed=false
  assert.equal(popup.closed, false);
  // opener 可写
  assert.equal(popup.opener, null);
  popup.opener = {} as object;
  assert.deepEqual(popup.opener, {} as object);
  // location.replace 触发 openExternal（白名单 URL）
  popup.location.replace('https://example.com/auth');
  assert.deepEqual(opened, ['https://example.com/auth']);
  // location.href setter 触发
  popup.location.href = 'https://example.com/callback';
  assert.deepEqual(opened, ['https://example.com/auth', 'https://example.com/callback']);
  // location.href = 'about:blank' 不触发
  popup.location.href = 'about:blank';
  assert.deepEqual(opened.length, 2, 'about:blank 不应触发 openExternal');
  // close() 后 closed=true，location 操作不再触发
  popup.close();
  assert.equal(popup.closed, true);
  popup.location.href = 'https://example.com/after-close';
  assert.deepEqual(opened.length, 2, 'close 后不应再触发 openExternal');
  // focus/postMessage 不抛错
  assert.doesNotThrow(() => popup.focus());
  assert.doesNotThrow(() => popup.postMessage('test', '*'));
});

test('computeInsertedValue 在选区插入文本', () => {
  // 正常插入（前不着后不着）
  assert.equal(computeInsertedValue('hello world', 6, 11, 'VS Code'), 'hello VS Code');
  // 全选替换
  assert.equal(computeInsertedValue('hello', 0, 5, 'hi'), 'hi');
  // 空选区 = 光标处插入
  assert.equal(computeInsertedValue('ab', 1, 1, 'X'), 'aXb');
  // 选区顺序/越界归一
  assert.equal(computeInsertedValue('abc', 5, 2, 'X'), 'abcX');
  assert.equal(computeInsertedValue('abc', -1, 2, 'X'), 'Xc');
  // 非字符串值兜底
  assert.equal(computeInsertedValue(undefined, 0, 0, 'x'), 'x');
  assert.equal(computeInsertedValue(null, 0, 0, 'x'), 'x');
});

test('buildReadTextMessage / buildReadTextAck 构造剪贴板读取消息', () => {
  assert.deepEqual(buildReadTextMessage('req-1'), { kind: 'readText', requestId: 'req-1' });
  assert.deepEqual(buildReadTextAck('req-1', true, 'abc'), { kind: 'readTextAck', requestId: 'req-1', ok: true, text: 'abc' });
  // 读取失败：不带 text 字段
  assert.deepEqual(buildReadTextAck('req-2', false), { kind: 'readTextAck', requestId: 'req-2', ok: false });
  assert.deepEqual(buildReadTextAck('req-3', true, ''), { kind: 'readTextAck', requestId: 'req-3', ok: false });
});

// —— v0.3.2 桥接快捷键转发（VS Code 吞掉 iframe 内组合键的修复） ——

test('getShortcutCombo 生成规范组合键（e.code 优先、布局无关）', () => {
  assert.equal(getShortcutCombo({ key: '1', code: 'Digit1', metaKey: true }), 'cmd+1');
  assert.equal(getShortcutCombo({ key: '2', code: 'Digit2', metaKey: true }), 'cmd+2');
  assert.equal(getShortcutCombo({ key: '3', code: 'Digit3', ctrlKey: true }), 'ctrl+3');
  // 反引号键：中文输入法下 key 可能是 '·'，code 恒为 Backquote → 归一为 cmd+`
  assert.equal(getShortcutCombo({ key: '`', code: 'Backquote', metaKey: true }), 'cmd+`');
  assert.equal(getShortcutCombo({ key: '·', code: 'Backquote', metaKey: true }), 'cmd+`');
  // Esc / 组合修饰键 / 无 code 回退 key
  assert.equal(getShortcutCombo({ key: 'Escape', code: 'Escape', metaKey: true }), 'cmd+escape');
  assert.equal(getShortcutCombo({ key: 'z', code: 'KeyZ', metaKey: true, shiftKey: true }), 'cmd+shift+z');
  assert.equal(getShortcutCombo({ key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true }), 'ctrl+shift+f');
  assert.equal(getShortcutCombo({ key: 'F2', code: 'F2', altKey: true }), 'alt+f2');
  assert.equal(getShortcutCombo({ key: 'k', metaKey: true }), 'cmd+k'); // 测试桩无 code：回退 key
  // 无修饰键（普通按键/页面自身快捷键）不参与转发
  assert.equal(getShortcutCombo({ key: 'a', code: 'KeyA' }), null);
  assert.equal(getShortcutCombo({ key: 'Escape', code: 'Escape' }), null);
  // 非法输入
  assert.equal(getShortcutCombo(null), null);
  assert.equal(getShortcutCombo(undefined), null);
  assert.equal(getShortcutCombo({}), null);
});

test('canonicalizeCombo 归一化配置的组合键写法', () => {
  assert.equal(canonicalizeCombo('cmd+1'), 'cmd+1');
  assert.equal(canonicalizeCombo('CMD + Esc'), 'cmd+escape');
  assert.equal(canonicalizeCombo('Cmd+`'), 'cmd+`');
  assert.equal(canonicalizeCombo('ctrl+shift+f '), 'ctrl+shift+f');
  assert.equal(canonicalizeCombo('meta+1'), 'cmd+1'); // meta → cmd
  assert.equal(canonicalizeCombo('option+1'), 'alt+1'); // option → alt
  assert.equal(canonicalizeCombo('cmd+backtick'), 'cmd+`');
  assert.equal(canonicalizeCombo('cmd+f2'), 'cmd+f2');
  // 无修饰键 / 重复按键 / 未知键名 / 非字符串 → null
  assert.equal(canonicalizeCombo('1'), null);
  assert.equal(canonicalizeCombo(''), null);
  assert.equal(canonicalizeCombo('cmd+'), null);
  assert.equal(canonicalizeCombo('cmd++'), null);
  assert.equal(canonicalizeCombo('cmd+1+2'), null);
  assert.equal(canonicalizeCombo('cmd+wat'), null);
  assert.equal(canonicalizeCombo(null), null);
  assert.equal(canonicalizeCombo(42), null);
});

test('normalizeShortcutMap 只保留合法条目并归一化键名', () => {
  assert.deepEqual(
    normalizeShortcutMap({ 'cmd+esc': 'workbench.action.x', 'CMD+1': 'workbench.action.y', 'ctrl+shift+f': 'workbench.action.z' }),
    { 'cmd+escape': 'workbench.action.x', 'cmd+1': 'workbench.action.y', 'ctrl+shift+f': 'workbench.action.z' },
  );
  // 非法条目（无修饰键、空命令、非字符串值、非对象）一律丢弃
  assert.deepEqual(normalizeShortcutMap({ 'cmd+1': '', '1': 'x', 'cmd+wat': 'y', 42: 'z' }), {});
  assert.deepEqual(normalizeShortcutMap(null), {});
  assert.deepEqual(normalizeShortcutMap('x'), {});
  assert.deepEqual(normalizeShortcutMap([1, 2]), {});
});

test('buildShortcutMessage 构造转发消息', () => {
  assert.deepEqual(buildShortcutMessage('cmd+1', '1', 'Digit1'), { kind: 'shortcut', combo: 'cmd+1', key: '1', code: 'Digit1' });
  assert.deepEqual(buildShortcutMessage('cmd+escape'), { kind: 'shortcut', combo: 'cmd+escape', key: '', code: '' });
});

// —— v0.3.2 工具调用行（ToolRow）文件链接路径提取 ——

test('extractToolLinkPath 从工具行按钮文本提取路径', () => {
  // 带「工具名 · 」前缀（用户看到的 read· test/bridge/interceptor.test.ts 形态）
  assert.equal(extractToolLinkPath('read · test/bridge/interceptor.test.ts'), 'test/bridge/interceptor.test.ts');
  assert.equal(extractToolLinkPath('read·test/bridge/interceptor.test.ts'), 'test/bridge/interceptor.test.ts');
  assert.equal(extractToolLinkPath('write · src/main.ts'), 'src/main.ts');
  assert.equal(extractToolLinkPath('bash · scripts/build.mjs'), 'scripts/build.mjs');
  // 无前缀：直接是路径（相对 / 绝对 / ~ 缩写 / Windows 盘符）
  assert.equal(extractToolLinkPath('test/bridge/interceptor.test.ts'), 'test/bridge/interceptor.test.ts');
  assert.equal(extractToolLinkPath('/ws/src/main.ts'), '/ws/src/main.ts');
  assert.equal(extractToolLinkPath('~/proj/a.ts'), '~/proj/a.ts');
  assert.equal(extractToolLinkPath('C:\\proj\\b.ts'), 'C:\\proj\\b.ts');
  // 包裹引号
  assert.equal(extractToolLinkPath('read · "/ws/a b.ts"'), '/ws/a b.ts');
  // 非路径形态：空 / 无分隔符（callId、图标按钮、inspect 按钮文案）→ 不处理
  assert.equal(extractToolLinkPath(''), '');
  assert.equal(extractToolLinkPath('   '), '');
  assert.equal(extractToolLinkPath('call-123'), '');
  assert.equal(extractToolLinkPath('查看轨迹'), '');
  assert.equal(extractToolLinkPath('read · call-123'), '', '去掉前缀后无路径分隔符 → 不处理');
  // 非字符串输入
  assert.equal(extractToolLinkPath(null), '');
  assert.equal(extractToolLinkPath(undefined), '');
  assert.equal(extractToolLinkPath(42), '');
});

// —— dsh 0.1.7 回归：文件链接类名从裸类名改为 CSS Modules 哈希类名 ——
test('hasFileLinkClass 兼容裸类名与 CSS Modules 哈希类名', () => {
  // 旧版 dsh：裸类名（原实现用 classList.contains('fileMention') 能命中）
  assert.equal(hasFileLinkClass('fileMention'), true);
  assert.equal(hasFileLinkClass('fileLink'), true);
  // 新版 dsh：CSS Modules 哈希类名（本地名作为子串保留，原来的 contains 判断失效 → 回归根因）
  assert.equal(hasFileLinkClass('_fileMention_1jct6_85 _fileLink_1jct6_59'), true);
  assert.equal(hasFileLinkClass('_fileMention_1jct6_85'), true);
  assert.equal(hasFileLinkClass('o3BgMG_fileLink'), true); // 前缀哈希形态（非下划线开头）
  // 大小写不敏感
  assert.equal(hasFileLinkClass('FILEMENTION'), true);
  // 非文件链接类名：不命中（避免误拦其它按钮）
  assert.equal(hasFileLinkClass('_linkIcon_1jct6_94 _markdown_1jct6_5'), false);
  assert.equal(hasFileLinkClass('_cardPreview_nyYjTG_1'), false);
  assert.equal(hasFileLinkClass(''), false);
  assert.equal(hasFileLinkClass(null), false);
  assert.equal(hasFileLinkClass(undefined), false);
  assert.equal(hasFileLinkClass(42), false);
});

test('resolveFileClickPath 兼容新旧版文件链接 DOM 形态，并放行非文件点击', () => {
  // ① 新版 markdown 文件链接：哈希类名 + 相对路径 title（旧实现 classList.contains 失效 → 回归）
  assert.equal(
    resolveFileClickPath({ className: '_fileMention_1jct6_85 _fileLink_1jct6_59', title: 'src/a.ts', text: 'a.ts' }),
    'src/a.ts',
  );
  // ② 旧版裸类名 + 绝对路径 title：必须继续兼容
  assert.equal(resolveFileClickPath({ className: 'fileMention', title: '/ws/src/main.ts' }), '/ws/src/main.ts');
  // ③ 无类名的产物卡片（title 绝对路径）继续兼容
  assert.equal(resolveFileClickPath({ className: '_cardPreview_1', title: '/ws/out/a.log' }), '/ws/out/a.log');
  // ④ @文件 引用芯片：data-ref-chip="file" + title 带 @ 前缀（可含引号包裹的空格路径）
  assert.equal(resolveFileClickPath({ refChip: 'file', title: '@src/a.ts' }), 'src/a.ts');
  assert.equal(resolveFileClickPath({ refChip: 'file', title: '@"docs/a b.md"' }), 'docs/a b.md');
  // ⑤ 非 file 引用芯片（folder/skill/session）：不得误拦（技能芯片 title=/skill 形似路径）
  assert.equal(resolveFileClickPath({ refChip: 'skill', className: '_fileMention_1jct6_85', title: '/skill' }), '');
  assert.equal(resolveFileClickPath({ refChip: 'folder', className: '_refChip_1', title: '@docs/' }), '');
  // ⑥ 行号锚点剥离（扩展侧 showTextDocument 只接受路径）
  assert.equal(resolveFileClickPath({ className: '_fileLink_1jct6_59', title: '/ws/src/b.ts#L12-L20' }), '/ws/src/b.ts');
  // ⑦ 普通按钮：不返回路径（调用方据此放行原事件，不 preventDefault）
  assert.equal(resolveFileClickPath({ className: '_button_1', title: '复制代码', text: '复制' }), '');
  assert.equal(resolveFileClickPath({}), '');
  assert.equal(resolveFileClickPath(null), '');
});

test('extractOpenPathRequest 按 0.1.7 真实线格式接管（slash 端点 + payload.args.request）', () => {
  // 0.1.7 真实请求体：信封 {type:'client-request', rpcId, method, payload}（dsh-client-connection）；
  // payload.args 是「按参数 wire 名索引的普通对象」，openWorkspacePath 的参数 wire 名为 request。
  const wire = (method: string, args: unknown) => ({
    type: 'client-request',
    rpcId: 'rpc-1',
    method,
    payload: { args },
  });

  // ① 默认应用打开 → 接管并转发扩展宿主（扩展侧换成 showTextDocument）
  assert.equal(
    extractOpenPathRequest(wire('session/openWorkspacePath', { request: { path: '/ws/a.ts' } })),
    '/ws/a.ts',
    'slash 端点 + args.request.path 是 0.1.7 现行形态，必须命中',
  );
  // ② 用户有意的「离开编辑器」动作 → 放行给 DSH
  assert.equal(
    extractOpenPathRequest(wire('session/openWorkspacePath', { request: { path: '/ws/a.ts', action: 'reveal' } })),
    '',
    'action=reveal（在文件管理器显示）必须放行',
  );
  assert.equal(
    extractOpenPathRequest(wire('session/openWorkspacePath', { request: { path: '/ws/a.ts', application: '/Applications/X.app' } })),
    '',
    '显式 application（指定应用打开）必须放行',
  );
  // ③ 防御形态：位置数组 args[0]（DSH 若改回位置参数仍能命中）
  assert.equal(extractOpenPathRequest(wire('session/openWorkspacePath', [{ path: '/ws/b.ts' }])), '/ws/b.ts');
  // ④ 其它端点 / 非法形状 → 放行
  assert.equal(extractOpenPathRequest(wire('session/page', { request: { path: '/ws/a.ts' } })), '');
  assert.equal(extractOpenPathRequest(wire('session/openWorkspacePath', {})), '');
  assert.equal(extractOpenPathRequest(wire('session/openWorkspacePath', { request: {} })), '');
  assert.equal(
    extractOpenPathRequest({ type: 'client-request', rpcId: 'r', method: 'session.openWorkspacePath', payload: { path: '/ws/a.ts' } }),
    '',
    '0.1.7 无线协议不存在点号形态（endpointOf = namespace/method），不得误判命中',
  );
  assert.equal(extractOpenPathRequest(null), '');
  assert.equal(extractOpenPathRequest({}), '');
});

test('extractOpenPathRequest 兼容 dsh ≤0.1.0-rc.6 旧点号协议（host.openPath + payload.path）', () => {
  assert.equal(
    extractOpenPathRequest({ type: 'client-request', rpcId: 'rpc-old', method: 'host.openPath', payload: { path: '/ws/old.ts' } }),
    '/ws/old.ts',
    'rc6 点号形态必须继续兼容（0.1.7 已无该端点，仅为旧版兜底）',
  );
  assert.equal(extractOpenPathRequest({ method: 'host.openPath', payload: {} }), '');
  assert.equal(extractOpenPathRequest({ method: 'host.openPath' }), '');
});

test('resolveChangedRowClick 拦截「改动」卡片文件行：作用域 + aria-describedby 双重限定', () => {
  // ① 正常命中：隐藏 span 给的是已解析绝对路径
  assert.equal(
    resolveChangedRowClick({ inChangedCard: true, describedBy: ':r5q:-0', describedPath: '/ws/src/bridge/host.ts', rowText: 'src/bridge/host.ts' }),
    '/ws/src/bridge/host.ts',
  );
  // ② cwd 缺失：隐藏 span 退回相对路径，照样取用（交宿主侧多基准解析）
  assert.equal(
    resolveChangedRowClick({ inChangedCard: true, describedBy: ':r1:-0', describedPath: 'src/a.ts', rowText: 'a.ts' }),
    'src/a.ts',
  );
  // ③ 被 describedBy 指向的文本不是路径（或元素不存在 → describedPath 为空）→ 回退 row 首个子 span 文本
  assert.equal(
    resolveChangedRowClick({ inChangedCard: true, describedBy: ':r1:-0', describedPath: '3 files changed', rowText: 'src/b.ts' }),
    'src/b.ts',
  );
  assert.equal(
    resolveChangedRowClick({ inChangedCard: true, describedBy: ':r1:-0', describedPath: '', rowText: 'src/c.ts' }),
    'src/c.ts',
    'getElementById 返回 null（describedPath 空）时回退 row 文本',
  );
  // ④ 两者都不形似路径 → 不拦（调用方放行原事件），且不抛错
  assert.equal(resolveChangedRowClick({ inChangedCard: true, describedBy: ':r1:-0', describedPath: '3 个文件', rowText: '+67 -10' }), '');
  assert.equal(resolveChangedRowClick({ inChangedCard: true, describedBy: ':r1:-0' }), '');
  assert.equal(resolveChangedRowClick(null), '');
  assert.equal(resolveChangedRowClick({}), '');
});

test('resolveChangedRowClick 排除误拦面：卡片 header / 折叠按钮 / 侧栏 review tab / 非改动行', () => {
  // a) header 按钮（「打开整轮 review」）：无 aria-describedby → 不拦
  assert.equal(
    resolveChangedRowClick({ inChangedCard: true, describedBy: '', describedPath: '', rowText: 'src/a.ts' }),
    '',
    'header 按钮没有 aria-describedby，即使文本形似路径也不得拦',
  );
  // 折叠按钮同理（同样没有 aria-describedby）
  assert.equal(resolveChangedRowClick({ inChangedCard: true, describedBy: '', rowText: 'src/a.ts' }), '');
  // b) 侧栏 review tab 内的文件行：不在 [data-changed-files] 作用域内 → 不拦
  assert.equal(
    resolveChangedRowClick({ inChangedCard: false, describedBy: ':r1:-0', describedPath: '/ws/src/a.ts', rowText: 'src/a.ts' }),
    '',
    '侧栏 review tab 的行语义是切换预览，必须放行',
  );
  assert.equal(resolveChangedRowClick({ describedBy: ':r1:-0', describedPath: '/ws/src/a.ts' }), '');
  // c) hover 预览是 span 而非 button：DOM 层只对 [data-changed-files] button 取属性，纯函数无从参与
  //    （该项由 interceptor 用例断言；这里只需确认「未在改动卡片内的元素」一律返回 ''）
  assert.equal(resolveChangedRowClick({ inChangedCard: true, describedBy: '   ', describedPath: '/ws/a.ts' }), '');
});

test('isDuplicateOrSelectionClick 照抄 DSH 原生守卫（多击 / 未折叠选区）', () => {
  const sel = (isCollapsed: boolean) => ({ isCollapsed });
  // 单击 + 无选区/折叠选区（光标）→ 应接管
  assert.equal(isDuplicateOrSelectionClick({ detail: 1 }, null), false);
  assert.equal(isDuplicateOrSelectionClick({ detail: 1 }, sel(true)), false, '折叠选区（光标）不拦截');
  // 双击/多击 → 放行（原生 `detail > 1` 直接 return）
  assert.equal(isDuplicateOrSelectionClick({ detail: 2 }, null), true);
  assert.equal(isDuplicateOrSelectionClick({ detail: 3 }, sel(true)), true);
  // 存在未折叠选区时的单击（拖选收尾误触）→ 放行
  assert.equal(isDuplicateOrSelectionClick({ detail: 1 }, sel(false)), true);
  // detail === 0（程序化点击）：原生不套用选区判定
  assert.equal(isDuplicateOrSelectionClick({ detail: 0 }, sel(false)), false);
  // detail 非数字（合成事件缺字段）：按 0 处理，不误拦
  assert.equal(isDuplicateOrSelectionClick({}, sel(false)), false);
  assert.equal(isDuplicateOrSelectionClick(null, sel(false)), false);
});

// ————— 工作区菜单两段式匹配（短名被长名劫持 bug 修复，v0.3.27）—————

test('normalizeWorkspacePath 统一分隔符与尾斜杠', () => {
  assert.equal(normalizeWorkspacePath('/a/b'), '/a/b');
  assert.equal(normalizeWorkspacePath('/a/b/'), '/a/b');
  assert.equal(normalizeWorkspacePath('\\a\\b'), '/a/b');
  assert.equal(normalizeWorkspacePath('  /a/b  '), '/a/b');
  assert.equal(normalizeWorkspacePath('/'), '/');
  assert.equal(normalizeWorkspacePath(''), '');
  assert.equal(normalizeWorkspacePath(null as unknown as string), '');
});

test('buildWorkspaceMatchTargets 目标按 全路径 > 父/名 > basename 排序', () => {
  assert.deepEqual(buildWorkspaceMatchTargets('/Users/a/suansuan'), [
    '/Users/a/suansuan',
    'a/suansuan',
    'suansuan',
  ]);
  // 根目录直属（无父级信息）：退化为纯 basename，单层目录仍可匹配
  assert.deepEqual(buildWorkspaceMatchTargets('/suansuan'), ['/suansuan', 'suansuan']);
  // Windows 形态同样成立
  assert.deepEqual(buildWorkspaceMatchTargets('C:\\ws\\suansuan\\'), ['C:/ws/suansuan', 'ws/suansuan', 'suansuan']);
  assert.deepEqual(buildWorkspaceMatchTargets(''), []);
});

test('pickWorkspaceMenuItem 精确优先：长名排在短名之前时仍点中短名（本 bug 的验收口径）', () => {
  // DSH 菜单按最近使用排序：suansuan-hot-fix 渲染在 suansuan 之前
  const items = [{ text: 'suansuan-hot-fix' }, { text: 'suansuan' }];
  const hit = pickWorkspaceMenuItem(items, '/Users/arming/Documents/develop/tools/suansuan');
  assert.ok(hit, '应命中');
  assert.equal(hit.index, 1, '必须点 suansuan，不得被 suansuan-hot-fix 劫持');
  assert.equal(hit.text, 'suansuan');
  // 反向口径：目标是长名、长名排在短名之前 → 精确段仍优先命中长名
  const hit2 = pickWorkspaceMenuItem([{ text: 'suansuan-hot-fix' }, { text: 'suansuan' }], '/ws/suansuan-hot-fix');
  assert.equal(hit2?.index, 0, '精确匹配优先，不因短名在前就选短名');
});

test('pickWorkspaceMenuItem 精确匹配支持全路径 label 与大小写差异', () => {
  const hit1 = pickWorkspaceMenuItem([{ text: '/Users/a/other' }, { text: '/Users/a/suansuan' }], '/Users/a/suansuan');
  assert.ok(hit1, '应命中');
  assert.equal(hit1.index, 1);
  // ② 大小写不敏感（macOS 文件系统语义）
  assert.equal(pickWorkspaceMenuItem([{ text: 'Suansuan' }], '/a/Suansuan')?.index, 0);
  // ③ 分隔符 / 尾斜杠差异不敏感
  assert.equal(pickWorkspaceMenuItem([{ text: '/a/b/' }], '/a/b')?.index, 0);
});

test('pickWorkspaceMenuItem 父目录一级消歧：同名不同目录点对的那一个', () => {
  const items = [{ text: 'b/suansuan' }, { text: 'a/suansuan' }];
  // 两个 label 都以 basename 命中，但只有 a/suansuan 精确等于「父目录/名字」目标
  assert.equal(pickWorkspaceMenuItem(items, '/ws/a/suansuan')?.index, 1);
  assert.equal(pickWorkspaceMenuItem(items, '/ws/b/suansuan')?.index, 0);
});

test('pickWorkspaceMenuItem 边界感知回退：无精确命中时也不允许前缀劫持', () => {
  // 当前目录 /ws/suansuan，菜单只有 /ws/suansuan-hot-fix 与 /ws/suansuan-fix：不得误点
  const items = [{ text: 'suansuan-hot-fix' }, { text: 'suansuan-fix' }];
  assert.equal(pickWorkspaceMenuItem(items, '/ws/suansuan'), null, '短名不得命中任何长名');
  // 反向：目录是长名，菜单含短名 + 长名 → 第二段命中长名（hyphen 不切词，整名完整相等）
  const hit = pickWorkspaceMenuItem([{ text: 'suansuan' }, { text: 'suansuan-hot-fix' }], '/ws/suansuan-hot-fix');
  assert.ok(hit, '应命中');
  assert.equal(hit?.index, 1, '必须点 suansuan-hot-fix');
});

test('pickWorkspaceMenuItem 边界感知回退：路径后缀与多词 label 仍可用', () => {
  // label 形如 `foo/suansuan`（前端拼接了额外层级）→ 路径后缀回退命中（label 后缀 /suansuan）
  assert.equal(pickWorkspaceMenuItem([{ text: 'foo/suansuan' }], '/ws/suansuan')?.index, 0);
  // label 形如 `WS suansuan dev`（多词）→ 词边界完整段命中
  assert.equal(pickWorkspaceMenuItem([{ text: 'WS suansuan dev' }], '/ws/suansuan')?.index, 0);
  // label 形如 `suansuan-hot-fix`、目标是 `suansuan` → hyphen 不切词，不得命中（禁止前缀劫持）
  assert.equal(pickWorkspaceMenuItem([{ text: 'suansuan-hot-fix' }], '/ws/suansuan'), null, '连字符不得作为切词边界');
  // label 形如 `/Users/ws/suansuan-hot-fix`、目标是 `ws/suansuan` → 路径后缀必须整段匹配，不得劫持
  assert.equal(pickWorkspaceMenuItem([{ text: '/Users/ws/suansuan-hot-fix' }], '/ws/suansuan'), null, '路径后缀不得被更长的尾段劫持');
});

test('pickWorkspaceMenuItem 无候选 / 无路径 / 无命中均安全返回 null', () => {
  assert.equal(pickWorkspaceMenuItem([], '/a/b'), null);
  assert.equal(pickWorkspaceMenuItem([{ text: 'a' }], ''), null);
  assert.equal(pickWorkspaceMenuItem([{ text: 'a' }], null as unknown as string), null);
  assert.equal(pickWorkspaceMenuItem([{ text: 'zzz' }], '/a/b'), null);
  assert.equal(pickWorkspaceMenuItem([{ text: '' }, { text: '   ' }], '/a/b'), null, '空文本不得命中');
});

test('pickWorkspaceMenuItem 全量扫描后再决定：同优先级多个精确命中取菜单中先出现者', () => {
  // 两个 label 都精确等于 basename 目标（前端重复渲染）→ 取 DOM 顺序第一个，行为稳定
  const hit = pickWorkspaceMenuItem([{ text: 'x' }, { text: 'suansuan' }, { text: 'suansuan' }], '/ws/suansuan');
  assert.equal(hit?.index, 1);
});

// ————— 工作区切换结果消息（方案 B：bridgeWorkspaceSwitchResult，v0.3.27）—————

test('buildWorkspaceSwitchResultMessage：API 成功态携带全部字段', () => {
  assert.deepEqual(buildWorkspaceSwitchResultMessage({ via: 'api', ok: true, workspaceId: 'ws-1' }), {
    kind: 'bridgeWorkspaceSwitchResult',
    via: 'api',
    workspaceId: 'ws-1',
    ok: true,
  });
});

test('buildWorkspaceSwitchResultMessage：失败态带 reason/error，可观测可排障', () => {
  assert.deepEqual(buildWorkspaceSwitchResultMessage({
    via: 'api', ok: false, workspaceId: 'ws-1', reason: 'api-error', error: 'unknown workspace ws-1',
  }), {
    kind: 'bridgeWorkspaceSwitchResult',
    via: 'api',
    workspaceId: 'ws-1',
    ok: false,
    reason: 'api-error',
    error: 'unknown workspace ws-1',
  });
});

test('buildWorkspaceSwitchResultMessage：DOM unknown 不得冒充成功（ok===undefined 省略字段）', () => {
  const msg = buildWorkspaceSwitchResultMessage({ via: 'dom', workspaceId: 'ws-1', ok: undefined, reason: 'dom-unknown' });
  assert.deepEqual(msg, {
    kind: 'bridgeWorkspaceSwitchResult',
    via: 'dom',
    workspaceId: 'ws-1',
    reason: 'dom-unknown',
  });
  // 省略而非写 false/true：宿主侧据此区分「判定不了」与「确定失败/成功」
  assert.ok(!('ok' in msg), 'ok===undefined 时必须完全省略该字段，不得冒充任何布尔值');
});

test('buildWorkspaceSwitchResultMessage：M2 无 id 场景 via=none', () => {
  assert.deepEqual(buildWorkspaceSwitchResultMessage({ via: 'none', ok: false, workspaceId: '', reason: 'no-id' }), {
    kind: 'bridgeWorkspaceSwitchResult',
    via: 'none',
    workspaceId: '',
    ok: false,
    reason: 'no-id',
  });
});

test('buildWorkspaceSwitchResultMessage：可选字段缺省时不出现（消息面最小化）', () => {
  const msg = buildWorkspaceSwitchResultMessage({ via: 'dom', ok: true, workspaceId: 'ws-9' });
  assert.deepEqual(msg, { kind: 'bridgeWorkspaceSwitchResult', via: 'dom', workspaceId: 'ws-9', ok: true });
  assert.ok(!('reason' in msg) && !('error' in msg));
});

test('choosePasteTarget：四分支决策', () => {
  // active.isComposer → 'active'
  assert.equal(choosePasteTarget({ isComposer: true, isEditable: false }, true), 'active');
  assert.equal(choosePasteTarget({ isComposer: true, isEditable: true }, true), 'active');
  // active.isEditable (not composer) → 'active'
  assert.equal(choosePasteTarget({ isComposer: false, isEditable: true }, true), 'active');
  assert.equal(choosePasteTarget({ isComposer: false, isEditable: true }, false), 'active');
  // not editable, hasComposer → 'composer'
  assert.equal(choosePasteTarget({ isComposer: false, isEditable: false }, true), 'composer');
  // not editable, no composer → 'active' (fallback)
  assert.equal(choosePasteTarget({ isComposer: false, isEditable: false }, false), 'active');
});

test('isValueEditable：仅 input/textarea 为值可编辑', () => {
  // input 有 value + selectionStart → true
  assert.equal(isValueEditable({ value: 'hello', selectionStart: 0 }), true);
  // textarea → true
  assert.equal(isValueEditable({ value: '', selectionStart: 0, tagName: 'TEXTAREA' }), true);
  // contenteditable 无 value/selectionStart → false
  assert.equal(isValueEditable({ isContentEditable: true }), false);
  // null/undefined → false
  assert.equal(isValueEditable(null), false);
  assert.equal(isValueEditable(undefined), false);
  // value 不是 string → false
  assert.equal(isValueEditable({ value: 123, selectionStart: 0 }), false);
  // selectionStart 不是 number → false
  assert.equal(isValueEditable({ value: 'hi', selectionStart: undefined }), false);
});

test('isStaleBridgeVersion：版本不一致判定', () => {
  // 正常不一致
  assert.equal(isStaleBridgeVersion('99.0.3', '0.3.33'), true);
  assert.equal(isStaleBridgeVersion('99.0.3', '99.0.2'), true);
  // 一致 → false
  assert.equal(isStaleBridgeVersion('99.0.3', '99.0.3'), false);
  // expected 为空 → false（无法判定，不算过期）
  assert.equal(isStaleBridgeVersion('', '0.3.33'), false);
  assert.equal(isStaleBridgeVersion(undefined, '0.3.33'), false);
  assert.equal(isStaleBridgeVersion(null, '0.3.33'), false);
  // actual 为空 → false（握手未带版本，无法判定）
  assert.equal(isStaleBridgeVersion('99.0.3', ''), false);
  assert.equal(isStaleBridgeVersion('99.0.3', undefined), false);
  assert.equal(isStaleBridgeVersion('99.0.3', null), false);
  // 双空 → false
  assert.equal(isStaleBridgeVersion(undefined, undefined), false);
});

// ————— 连接成功后自动折叠左侧边栏（v99.0.5）—————

test('shouldCollapseSidebarButton：aria-expanded 优先判定', () => {
  // 存在 aria-expanded 时 label 语义不再参与（DSH 未来补上该属性即自动生效）
  assert.equal(shouldCollapseSidebarButton({ ariaExpanded: 'true', ariaLabel: '打开侧边栏' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaExpanded: 'false', ariaLabel: '收起侧边栏' }), false);
  // 空串视为缺失 → 落到 label 语义
  assert.equal(shouldCollapseSidebarButton({ ariaExpanded: '', ariaLabel: '收起侧边栏' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaExpanded: null, ariaLabel: '收起侧边栏' }), true);
});

test('shouldCollapseSidebarButton：按各语言 label 语义判定展开/折叠', () => {
  // 收起语义（当前展开）→ 应点击；覆盖 dsh-client-ui-sidebar locales.ts 'toggle.collapse' 各语言
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: '收起侧边栏' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Collapse sidebar' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'サイドバーを折りたたむ' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Contraer barra lateral' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Réduire la barre latérale' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Seitenleiste einklappen' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Свернуть боковую панель' }), true);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Réduire la barre latérale'.toUpperCase() }), true); // 大小写不敏感
  // 打开语义（已折叠）→ 不点；'toggle.open' 各语言
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: '打开侧边栏' }), false);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Open sidebar' }), false);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'サイドバーを開く' }), false);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Abrir barra lateral' }), false);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Seitenleiste öffnen' }), false);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'Открыть боковую панель' }), false);
});

test('shouldCollapseSidebarButton：语义不明或缺参一律不点（保守取向，防 toggle 误展开）', () => {
  // label 缺失 / 未知语言文案 / 空串 → false
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: '' }), false);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: null }), false);
  assert.equal(shouldCollapseSidebarButton({ ariaLabel: 'UNKNOWN_LOCALE_TEXT' }), false);
  assert.equal(shouldCollapseSidebarButton({}), false);
  assert.equal(shouldCollapseSidebarButton(null), false);
  assert.equal(shouldCollapseSidebarButton(undefined), false);
});

// —— CSS 锚点定位回退（WebKit 兼容）——

test('needsAnchorPositioningFallback：缺任一特性即回退', () => {
  const supportAll = (decl: string): boolean => decl === 'position-anchor: --dsh-probe' || decl === 'top: anchor(bottom)';
  assert.equal(needsAnchorPositioningFallback(supportAll), false);
  // WebKit 实测两项均 false
  assert.equal(needsAnchorPositioningFallback(() => false), true);
  // 半支持（只认 position-anchor）同样不安全：anchor() 缺失会让声明整条失效
  assert.equal(needsAnchorPositioningFallback((d: string): boolean => d.indexOf('position-anchor') === 0), true);
  // 无 CSS.supports（老引擎/异常）保守回退
  assert.equal(needsAnchorPositioningFallback(null), true);
  assert.equal(needsAnchorPositioningFallback((): boolean => { throw new Error('boom'); }), true);
});

test('normalizeAnchorSide：仅认 top/right/left，其余按 bottom', () => {
  assert.equal(normalizeAnchorSide('top'), 'top');
  assert.equal(normalizeAnchorSide('RIGHT'), 'right');
  assert.equal(normalizeAnchorSide(' left '), 'left');
  assert.equal(normalizeAnchorSide('bottom'), 'bottom');
  assert.equal(normalizeAnchorSide(''), 'bottom');
  assert.equal(normalizeAnchorSide(null), 'bottom');
});

test('resolveAnchoredPlacement：下方贴靠 + 起点对齐 + 4px 间隙', () => {
  const placement = resolveAnchoredPlacement({
    anchor: { left: 100, top: 100, right: 200, bottom: 130, width: 100, height: 30 },
    popup: { width: 160, height: 120 },
    viewport: { width: 800, height: 600 },
    side: 'bottom',
  });
  assert.deepEqual(placement, { top: 130 + ANCHOR_FALLBACK_GAP, left: 100, side: 'bottom' });
});

test('resolveAnchoredPlacement：底部放不下时翻转到上方（账号设置菜单场景）', () => {
  const placement = resolveAnchoredPlacement({
    anchor: { left: 16, top: 520, right: 48, bottom: 552, width: 32, height: 32 },
    popup: { width: 200, height: 180 },
    viewport: { width: 800, height: 600 },
    side: 'bottom',
  });
  assert.equal(placement.side, 'top');
  assert.equal(placement.top, 520 - ANCHOR_FALLBACK_GAP - 180);
  assert.equal(placement.left, 16);
});

test('resolveAnchoredPlacement：side=top 优先上方，空间不足翻到下方', () => {
  const above = resolveAnchoredPlacement({
    anchor: { left: 400, top: 300, right: 448, bottom: 332, width: 48, height: 32 },
    popup: { width: 200, height: 180 },
    viewport: { width: 800, height: 600 },
    side: 'top',
    align: 'end',
  });
  assert.equal(above.side, 'top');
  assert.equal(above.top, 300 - ANCHOR_FALLBACK_GAP - 180);
  assert.equal(above.left, 448 - 200); // end → 右对齐锚点右边
  const flipped = resolveAnchoredPlacement({
    anchor: { left: 16, top: 8, right: 48, bottom: 40, width: 32, height: 32 },
    popup: { width: 200, height: 180 },
    viewport: { width: 800, height: 600 },
    side: 'top',
  });
  assert.equal(flipped.side, 'bottom');
  assert.equal(flipped.top, 40 + ANCHOR_FALLBACK_GAP);
});

test('resolveAnchoredPlacement：side=right 右侧放不下时翻到左侧', () => {
  const right = resolveAnchoredPlacement({
    anchor: { left: 100, top: 100, right: 140, bottom: 130, width: 40, height: 30 },
    popup: { width: 120, height: 80 },
    viewport: { width: 800, height: 600 },
    side: 'right',
  });
  assert.deepEqual(right, { top: 100, left: 140 + ANCHOR_FALLBACK_GAP, side: 'right' });
  const flipped = resolveAnchoredPlacement({
    anchor: { left: 700, top: 100, right: 740, bottom: 130, width: 40, height: 30 },
    popup: { width: 200, height: 80 },
    viewport: { width: 800, height: 600 },
    side: 'right',
  });
  assert.equal(flipped.side, 'left');
  assert.equal(flipped.left, 700 - ANCHOR_FALLBACK_GAP - 200);
});

test('resolveAnchoredPlacement：落点夹紧在视口安全边距内', () => {
  const placement = resolveAnchoredPlacement({
    anchor: { left: 760, top: 100, right: 790, bottom: 130, width: 30, height: 30 },
    popup: { width: 200, height: 80 },
    viewport: { width: 800, height: 600 },
    side: 'bottom',
  });
  assert.equal(placement.left, 800 - ANCHOR_FALLBACK_MARGIN - 200);
  // 浮层比视口还宽时贴住起始边距，不出现负坐标
  const wide = resolveAnchoredPlacement({
    anchor: { left: 0, top: 100, right: 10, bottom: 130, width: 10, height: 30 },
    popup: { width: 1200, height: 80 },
    viewport: { width: 800, height: 600 },
  });
  assert.equal(wide.left, ANCHOR_FALLBACK_MARGIN);
});

test('planAnchorFallbackFlush：新增元素必须同步定位（首帧防闪）', () => {
  // 浮层刚挂载：childList + 1 个元素 → 同步处理，且无需额外全量重算
  assert.deepEqual(planAnchorFallbackFlush([{ type: 'childList', addedElementCount: 1 }]), { sync: true, full: false });
  // 只有文本节点（对话流式输出）→ 不同步、不全量，避免每 token 全量扫描
  assert.deepEqual(planAnchorFallbackFlush([{ type: 'childList', addedElementCount: 0 }]), { sync: false, full: false });
  // 纯属性变化（display/class/aria-expanded）→ 16ms 合并后全量重算
  assert.deepEqual(planAnchorFallbackFlush([{ type: 'attributes' }]), { sync: false, full: true });
  // 混合批次：既要同步处理新增元素，也要稍后全量重算
  assert.deepEqual(
    planAnchorFallbackFlush([{ type: 'childList', addedElementCount: 2 }, { type: 'attributes' }, { type: 'childList', addedElementCount: 0 }]),
    { sync: true, full: true },
  );
  // 空批次/异常输入静默退化
  assert.deepEqual(planAnchorFallbackFlush([]), { sync: false, full: false });
  assert.deepEqual(planAnchorFallbackFlush(null as unknown as []), { sync: false, full: false });
  assert.deepEqual(planAnchorFallbackFlush([null as unknown as { type: string }]), { sync: false, full: false });
});

test('isUsableAnchorRect：单轴为 0 的锚点矩形不可用（悬停卡片闪烁根因）', () => {
  assert.equal(isUsableAnchorRect({ width: 180, height: 28 }), true);
  assert.equal(isUsableAnchorRect({ width: 0, height: 18 }), false); // 包裹层宽度塌陷：会夹到边距
  assert.equal(isUsableAnchorRect({ width: 180, height: 0 }), false);
  assert.equal(isUsableAnchorRect({ width: 0, height: 0 }), false);
  assert.equal(isUsableAnchorRect(null), false);
  assert.equal(isUsableAnchorRect(undefined), false);
  assert.equal(isUsableAnchorRect({ width: Number.NaN, height: 10 }), false);
});

test('isAnchorFallbackSelfStyleMutation：仅自身写入快照完全一致时忽略', () => {
  const wrote = 'position: fixed !important; top: 323px !important;';
  assert.equal(isAnchorFallbackSelfStyleMutation(wrote, wrote), true);
  // 外部又改了 style（React 重渲染/其他代码）：must not ignore
  assert.equal(isAnchorFallbackSelfStyleMutation(wrote, wrote + ' color: red;'), false);
  // 未记录过快照（不是回退写入）或空快照
  assert.equal(isAnchorFallbackSelfStyleMutation(undefined, ''), false);
  assert.equal(isAnchorFallbackSelfStyleMutation(wrote, undefined), false);
  assert.equal(isAnchorFallbackSelfStyleMutation('', ''), true);
});

test('isSameAnchorFallbackGeometry：亚像素相同视为未变，尺寸变化必须重定位', () => {
  const base = {
    anchorLeft: 100, anchorTop: 350, anchorRight: 180, anchorBottom: 382,
    popupWidth: 220, popupHeight: 78, viewportWidth: 1280, viewportHeight: 800, minWidth: 80,
  };
  assert.equal(isSameAnchorFallbackGeometry(base, { ...base, anchorLeft: 100.4, popupHeight: 78.3 }), true);
  assert.equal(isSameAnchorFallbackGeometry(base, { ...base, popupHeight: 198 }), false);
  assert.equal(isSameAnchorFallbackGeometry(base, { ...base, anchorTop: 351 }), false);
  assert.equal(isSameAnchorFallbackGeometry(base, { ...base, minWidth: 81 }), false);
  assert.equal(isSameAnchorFallbackGeometry(null as unknown as typeof base, base), false);
});

test('regression：Permission Mode 二级 pane 替换（78→198）触发上贴重定位且仅同步增量', () => {
  // 二级 pane 替换：旧 2 行（高 78）换成 6 行（高 198），侧边 top + end 对齐。
  const anchor = { left: 900, top: 350, right: 980, bottom: 382, width: 80, height: 32 };
  const viewport = { width: 1280, height: 800 };
  const before = resolveAnchoredPlacement({
    anchor, popup: { width: 220, height: 78 }, viewport, side: 'top', align: 'end',
  });
  const after = resolveAnchoredPlacement({
    anchor, popup: { width: 220, height: 198 }, viewport, side: 'top', align: 'end',
  });
  assert.equal(before.top, 350 - 4 - 78);
  assert.equal(after.top, 350 - 4 - 198);
  assert.notEqual(before.top, after.top);
  // 几何缓存识别尺寸变化，不会被误判为“未变”而跳过重定位/backing 同步。
  const g1 = {
    anchorLeft: anchor.left, anchorTop: anchor.top, anchorRight: anchor.right, anchorBottom: anchor.bottom,
    popupWidth: 220, popupHeight: 78, viewportWidth: 1280, viewportHeight: 800, minWidth: -1,
  };
  const g2 = { ...g1, popupHeight: 198 };
  assert.equal(isSameAnchorFallbackGeometry(g1, g1), true);
  assert.equal(isSameAnchorFallbackGeometry(g1, g2), false);
  // 仅新增 pane 行 + 自身写入 style 的 mutation：过滤后只同步增量，不排异步全量。
  const wroteStyle = 'position: fixed !important; top: 268px !important;';
  const records = [
    { type: 'childList', addedElementCount: 4 },
    { type: 'attributes', attributeName: 'style', selfSnapshot: wroteStyle, currentStyle: wroteStyle },
  ];
  const effective = records
    .filter((r) => r.type === 'childList' || !(r.attributeName === 'style' && isAnchorFallbackSelfStyleMutation(r.selfSnapshot, r.currentStyle)))
    .map((r) => (r.type === 'childList' ? { type: 'childList', addedElementCount: r.addedElementCount } : { type: 'attributes' }));
  assert.deepEqual(planAnchorFallbackFlush(effective), { sync: true, full: false });
});
