# dsh-vscode 在 dsh 0.2.3-alpha.2 下桥接客户端未加载：兼容修复策划

> 范围：仅处理症状 1——快捷键、编辑键、工作区与文件链接等桥接能力整体失效。本文只做根因确认与实施设计，不修改业务代码。
>
> 目标版本：扩展/bridge 0.3.34，dsh 0.2.3-alpha.2。

## 0. 执行结论

1. **一般规则的明确答案是「有条件会」**：一个包即使不在 profile `package.json.dependencies`，也不在 `dsh.profile.bundles`，只要 `cordis.patch.yml` 产生了有效 Loader 条目，包能被 Loader 解析、宿主条目可挂载、`dsh.client` 与 `./client` 声明合法、client 文件可读，**仍会被收进 `window.__DSH_BOOT__`**。随后浏览器还要成功 prefetch/import，factory 才会 materialize；进入 BOOT 图与 factory 已执行是两个不同阶段。
2. **当前 v023 实机环境的直接根因不是缺少 dependencies/bundles，而是有效 Loader 条目根本不存在**：当前进程 `DSH_HOME=/Users/arming/.dsh-v023`，该 profile 的 bridge insert 整段被注释。与此同时 installer 用 `existing.includes(BRIDGE_BEGIN_MARK)` 检测安装状态，会把注释中的标记误判为有效条目；两处安装包又确为 0.3.34 且 `client.js` 与主 checkout 构建产物一致，于是 installer 提前返回 `ok`，永远不会补回有效 insert。
3. 因此形成完整故障链：**insert 被注释 → Loader 无 bridge 行 → ClientModuleRegistry 无来源可扫描 → BOOT 无 bridge → factory 不执行 → 收不到 `bridgeHello`/没有 `bridgeAck` → `bridgeToken === ''`，键盘与 DOM 桥接全部关闭**。这与“所有桥接能力同时消失”完全吻合。
4. 推荐组合：**S1′ 注册与安装器修复（本轮必修）+ S3′ Lexical 粘贴专用兼容（同轮必修）**。本轮保留既有 `dsh.bridge.shortcuts` 文本配置与 capture 转发路径，**不做 S2 官方快捷键注册迁移，不做 S4 ACP 迁移**。S2 作为后续可选重构，S4 仅列长期方向。
5. **不要把当前 `dsh-vscode-bridge` 直接加入 `dsh.profile.bundles`**。它没有 `dsh.bundle` 声明；该列表是“提供 patch layer 的 bundle 列表”，不是 client package 白名单。直接加入只会被当作无效 bundle 跳过并产生诊断，不能代替有效 cordis insert。

---

## 1. 根因定论与证据

### 1.1 仅靠 cordis insert 的包，何时会进入 BOOT 并 materialize

| 阶段 | 证据 | 结论 |
|---|---|---|
| profile 分层 | `dsh/src/profile-boot.ts:78-82,323-340`；`dsh-app-boot/src/profile-context.ts:75-85` | 空 root 上依次应用 bundle patches、profile `cordis.patch.yml`、home/CLI overlay。cordis insert 与 bundle layer 都能产生 Loader 条目。 |
| `dsh.profile.bundles` 的真实语义 | `dsh-app-boot/src/profile.ts:678-707` | 每个 bundles 项会被解析为**声明 `dsh.bundle` 的 bundle**，再读取其 patch；不是依赖扫描列表。 |
| client 扫描来源 | `dsh-client-modules/src/index.ts:680-710` | `ClientModuleRegistry` 遍历 `ctx.loader.entries()`，没有读取 profile dependencies，也没有要求 package 名出现在 `dsh.profile.bundles`。 |
| 条目是否可供扫描 | `dsh-client-modules/src/index.ts:1067-1073,1142-1167` | disabled 或没有 fiber 的条目被跳过；有效 insert、模块解析或宿主挂载失败都会在这里断链。 |
| client manifest 解析 | `dsh-client-modules/src/index.ts:914-940,954-988` | 从 Loader 实际模块位置定位包根，要求 `dsh.client.platform === 'web'` 且 `exports` 含 `./client`。bridge 当前声明满足此条件：`bridge-client/package.json:5-19`。 |
| BOOT 图与 combo | `dsh-client-modules/src/index.ts:843-899,604-639` | 所有已 reconcile 的 table rows 组成 `entries` 与 application/bootstrap batches，再注入 `__DSH_BOOT__`。 |
| 浏览器 materialize | `dsh-client-modules/src/client/entries.ts:124-130,285-305`；`dsh-client-modules/src/client/system.ts:206-248,296-320` | 浏览器对每个 graph row prefetch/import；脚本注册 factory 后，import 才同步执行 factory。**BOOT 中有行不等于 `__dshVscodeBridgeReady` 已为 true。** |

**判定式：**

```text
有效且未禁用的 Loader 条目
+ Loader 可解析的宿主包与 fiber
+ 合法 dsh.client / exports['./client'] / 可读 client.js
=> 进入 BOOT 图

进入 BOOT 图
+ combo/单包脚本传输与解析成功
+ 浏览器 import 成功
=> factory materialize
```

`dependencies` 的作用是**包管理持久性与防 prune**，不是当前这次 client 扫描的入场券。`dsh.profile.bundles` 的作用是**装载 bundle patches**，也不是 client package 白名单。

### 1.2 当前 v023 环境的实际断点

1. bash 实测当前环境为 `DSH_HOME=/Users/arming/.dsh-v023`，不是题述的 `~/.dsh`。
2. `/Users/arming/.dsh-v023/profiles/web/cordis.patch.yml:45-51` 明确把 bridge insert 整段注释，并注明“未安装”。所以没有有效 Loader row。
3. `/Users/arming/.dsh-v023/profiles/web/package.json:4-23` 确实没有 bridge dependency/bundle，但按 1.1，这只是持久性缺口，**不是本次 BOOT 缺失的直接原因**。
4. bridge 目录实际存在，且两处 `package.json` 都是 0.3.34：
   - `~/.dsh-v023/profiles/web/node_modules/dsh-vscode-bridge/package.json:1-19`
   - `~/.dsh-v023/profiles/node_modules/dsh-vscode-bridge/package.json:1-19`
5. 只读 `cmp` 实测：主 checkout `out/bridge-client/lib/client.js` 与上述两个安装位置的 `client.js` 均逐字节一致。因此在 macOS、无第三 npm 全局目标的情况下，`isBridgeUsable()` 会全部通过。
6. installer 的误判路径：
   - `src/bridge/installer.ts:16-21` 定义普通文本标记；
   - `:156-165` 只做 `existing.includes(BRIDGE_BEGIN_MARK)`，不区分活动 YAML 行与注释；
   - `:318-347` 校验版本和 `client.js` 后判定可用；
   - 最终 `:163-165` 直接返回 `ok`，不会执行 `:181-190` 的写入 patch/copy。
7. 页面侧全灭的直接结果：
   - `bridge-client/lib/client.js:13-33`：只有 factory 执行才设置 installed/ready 并注册消息处理；
   - `:892`：未握手时 `onKeyDown` 直接 return；
   - `:782-785`：链接 DOM 拦截同样在未握手时直接 return；
   - `src/panel/html.ts:258-274`：顶层不断发送 `bridgeHello`，但页面没有监听者，最终走到 `src/extension.ts:239-261` 的 handshake timeout。

**所以当前 v023 根因可定为：有效 cordis 条目缺失 + installer 对注释标记的假阳性，导致“文件已装好但从未注册”。** 0.3.33/0.3.34 漂移是需要加固的次生问题，不是当前环境的主根因。

### 1.3 对题述 `~/.dsh` profile 的边界说明

题述 `~/.dsh/profiles/web/cordis.patch.yml:28-32` 的 insert 是活动行，且包声明满足 client 合同；按 1.1，**它不应仅因缺 dependencies/bundles 而被排除**。若 VS Code 实际使用的是这个 profile 而 BOOT 仍无 bridge，下一层应查 Loader import/resolution/fiber 错误，而不是继续把 dependencies 当根因。

扩展安装器与服务进程都继承同一个 `process.env`：`src/extension.ts:200-205`、`src/service/process.ts:612-620`。因此 VS Code 若也从当前 v023 环境启动，1.2 的结论直接适用；若它使用另一个 DSH_HOME，必须先用新增日志锁定实际 profile。

### 1.4 本次运行时取证限制

- 已实际执行 `node .../dsh/lib/bin.js --profile web --dump-config`，退出码 1：`EPERM: operation not permitted, open '/Users/arming/.dsh-v023/profiles/web/cordis.yml'`。本会话不可扩权，未重试或绕行。
- 这是 dsh 自身设计而非单纯工具限制：`dsh/src/dump-config.ts:32-41` 调用 `prepareProfile()`，后者在 `dsh/src/profile-boot.ts:192-197` **总会重写 `profiles/web/cordis.yml`**。`--dump-config` 不是严格只读命令。
- `--dump-config-schema` 也调用同一 `prepareProfile()`：`dsh/src/dump-config-schema.ts:25-42`，同样会写 `cordis.yml`；它输出 schema，不是实际 BOOT 图。
- `--dump-default-config` 会排除用户 patch layer，因而看不到本次由 `cordis.patch.yml` 插入的 bridge，不能用于本问题验收。
- 直接抓取当前 `http://127.0.0.1:3081/` 返回 401，未绕过鉴权；最终 BOOT 断言应在已打开的 iframe 控制台执行。

---

## 2. 修复策略选型

### 2.1 主方案：S1′ + S3′

#### S1′：有效注册、依赖持久化、安装器 fail-closed

1. **保留活动 cordis insert**，但 installer 必须验证“有效、非注释的条目”，不能再看标记子串。
2. 在 `profiles/web/package.json.dependencies` 登记 `dsh-vscode-bridge`，使用指向扩展随包 `bridgeSourceDir` 的 **`file:` 依赖**；每次激活时校正扩展更新后的路径。立即生效仍由现有目录复制完成，不在安装器中隐式调用 pnpm。
3. **不改 `dsh.profile.bundles`**。dependencies 用于防止后续 `dsh plugin ...` 转发 pnpm 时 prune，cordis insert 用于本次 Loader/BOOT 注册，两者职责分开。
4. 可用性校验从“版本 + client.js”升级为：
   - 有效 cordis entry；
   - dependency spec 正确；
   - 每个目标位置的 `package.json`、`lib/index.js`、`lib/client.js` 均与随包一致；
   - 源文件不可读时返回 degraded，**不得回退为 ok**。
5. 任一注册或包字节发生变化，返回 `pending-restart`/changed 元数据；只在确认变化后重启服务。共享/外部服务不应被静默重启，应提示用户。
6. patch、profile manifest、多个目标目录按一个事务设计：失败时恢复原 patch 与 package.json，并清理本次复制；第二遍安装必须完全幂等。

**为什么选 `file:` 而非 `link:`：** `link:` 更依赖 Windows symlink 能力，并会直接把运行解析绑到带版本号的扩展目录；`file:` 作为包管理声明更稳妥。现有复制仍负责当前进程立即可用，因此无需为等待 pnpm 而扩大改动。

#### S3′：只废除不可靠的粘贴仿真，不全盘重写编辑键

| 按键 | VS Code 内嵌策略 | 依据 |
|---|---|---|
| Ctrl/Cmd+V | **桥接宿主 `vscode.env.clipboard.readText()`，然后向 Lexical 根节点派发带 `DataTransfer` 的 `ClipboardEvent('paste')`**；不再依赖 `execCommand('paste')`，绝不写 `el.value` | DSH 的 Lexical keymap 在 `dsh-client-ui-conversation/src/client/input/editor/keymap.ts:342-357` 读取 `clipboardData` 并调用正式 `pasteText`，能保留 draft、选区、history 与引用清洗。根节点稳定标识见 `ComposerContentEditable.tsx:38-47` 的 `[data-composer-input]`。 |
| Ctrl/Cmd+C | 原生 copy 优先；嵌套 iframe 失败时保留宿主 `writeText(selection)` 兜底 | JS 无法可靠读取“原生复制是否被 VS Code 吞掉”，直接全放行会重新引入旧问题；复制不改变 Lexical 文档，风险低于粘贴。 |
| Ctrl/Cmd+X | 原生 cut 优先；失败时先宿主写剪贴板，再走 Lexical 认可的删除路径并检查返回值 | 必须同时保证系统剪贴板与 Lexical 文档状态，不可只做 DOM 删除。 |
| Ctrl/Cmd+A | 原生 selectAll 优先，contenteditable 用 Selection API 兜底 | 无需系统剪贴板，避免额外桥接。 |
| 普通浏览器 | 未握手继续完全放行 | 保持 `bridgeToken === ''` 的零干预契约。 |

对 Lexical 粘贴的关键实现只需：

```js
const dt = new DataTransfer();
dt.setData('text/plain', text);
const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
el.dispatchEvent(event);
return event.defaultPrevented; // DSH paste handler 会 preventDefault
```

异步读取剪贴板前先保存目标编辑元素；派发前恢复焦点。若事件未被消费，才进入受测的 `execCommand('insertText')` 兜底，并检查其布尔返回值；当前 `bridge-client/lib/client.js:547-555` “不检查返回值就 return true”的行为必须删除。

### 2.2 S2 官方快捷键层：本轮不迁移

不迁移不是否定官方 API，而是避免在恢复故障时改变既有仲裁语义：

- `registerFixed()` 只登记固定动作/保留键，**不会执行业务命令**；实际输入还要 `observeFixedInput()`：`dsh-client-shortcuts/lib/types/client/types.d.ts:72-80,90-112`。
- 官方 DOM 适配器在 window **bubble** 阶段、页面本地 handler 之后分发：`dsh-client-shortcuts/src/client/dom.ts:64-100`。既有 bridge 在 capture 阶段截获，明确阻止 DSH 与 VS Code 双重处理：`bridge-client/lib/client.js:903-928`。直接迁移可能让 Ctrl+G 先触发 DSH 本地行为，再触发 VS Code 命令。
- 官方 registry 有 region/modal/conflict 语义：`dsh-client-shortcuts/src/client/registry.ts:154-178`。这些默认值不能未经产品决策覆盖既有用户配置。

因此本轮继续使用 `getShortcutCombo()`；它已经优先使用物理 `e.code`：`bridge-client/lib/core.js:127-174`。S2 只在后续用真实冲突用例证明兼容后再做。

### 2.3 备选方案

- **S1b（后续规范化）**：把 bridge 做成真正的 profile bundle，增加 `dsh.bundle.patch`，由 bundle patch 插入自身，再由官方包管理维护 dependencies + bundles。优点是注册完全官方化；缺点是改变安装/卸载事务与兼容矩阵，不适合本轮最小修复。
- **S4 ACP**：长期可减少 DOM、键盘、剪贴板和 iframe 私有耦合，但 `dsh acp` 是 automation-only JSON-RPC stdio，不等于现成 VS Code 交互 UI；需要重写会话 UI、图片、链接与工作区交互。成本高且不能快速恢复当前用户，不纳入本轮。

---

## 3. 按文件的最小改动清单

| 文件：行 | 改什么 | 为什么 |
|---|---|---|
| `src/bridge/installer.ts:143-202` | 用“有效条目 + dependency + 全目标运行时文件一致”作为 ok 条件；任一缺失即修复；返回 changed/pending-restart 元数据 | 消除“注释标记 + 文件存在 = ok”的假阳性。 |
| `src/bridge/installer.ts:156-179,209-249` | begin/end 只匹配行首无注释的活动标记；同时识别无标记的活动 insert，避免重复；卸载只删除本扩展拥有的活动块 | 当前 `# # dsh-vscode-bridge: begin` 也会命中 `includes`；卸载同样有误删风险。 |
| `src/bridge/installer.ts:181-202` | 新增 profile `package.json` 的 dependencies 事务性登记/回滚；不要写 `dsh.profile.bundles` | 防 pnpm prune，同时避免无效 bundle 诊断。 |
| `src/bridge/installer.ts:306-347` | 校验 `package.json`、`lib/index.js`、`lib/client.js` 的内容与版本；源不可读 fail-closed | 当前同版只改 manifest/host index 或源构建缺失时，`:333-335` 会错误放行。 |
| `src/bridge/installer.ts:82-91,149-172` | 记录实际校验的 primary/secondary/npm-global 目标；Windows 找不到全局目标时显式记日志 | 防止实际 Loader 从第三位置加载旧包，而 installer 只更新前两处。 |
| `src/extension.ts:171-205,212-224` | 日志增加 DSH_HOME、profileDir、source/target 版本与指纹、activeEntry/dependency 状态、install result；不得记录 token/cookie | 第一分钟锁定“到底修的是哪个 profile”，避免 `.dsh` 与 `.dsh-v023` 混淆。 |
| `src/extension.ts:330-347` | degraded 不宣称修复成功；仅 changed/pending-restart 时重启，外部共享服务先提示 | 保证修复后 Loader 重新扫描，避免“磁盘改了，进程仍用旧图”。 |
| `bridge-client/lib/client.js:24-33,941-963` | 增加独立握手探针，如 `__dshVscodeBridgeHandshake = { ok, version, shortcutsCount }`；保留现有 installed/ready | 当前 ready 只表示 factory 执行，不能代表 handshake。 |
| `bridge-client/lib/client.js:512-571,615-670` | 为 `[data-composer-input]` 增加 ClipboardEvent 粘贴通道；所有 execCommand 检查返回值；textarea/input 保持原 setter 路径 | 修复 Lexical contenteditable，不影响普通受控输入。 |
| `bridge-client/lib/client.js:884-930` | 粘贴走新通道；composition/IME 中不转发命令；既有自定义 combo capture 保持不变 | 恢复 Ctrl/Cmd+V，同时不改变 Ctrl+G 的仲裁与配置语义。 |
| `test/bridge/installer.test.ts` | 增加注释标记、缺 dependency、无标记活动条目、同版 manifest/index 漂移、源不可读、回滚与幂等用例 | 直接覆盖本次逃逸根因。 |
| `test/bridge/interceptor.test.ts` 或新增 client 编辑测试 | 用真实构建后的 factory + 模拟 Lexical paste listener 验证 plain text、多行、选区替换、undo、无重复、IME | 防止只测纯函数而漏掉实际 DOM 通道。 |

**本轮不需要改：** `src/config.ts`、`package.json` 的 `dsh.bridge.shortcuts` schema、`src/panel/html.ts` 消息白名单、`src/panel/provider.ts` 命令执行逻辑。它们不是本次根因，保持现状可最大限度降低回归。

---

## 4. `dsh.bridge.shortcuts` 配置兼容策略

### 4.1 本轮兼容承诺

- 配置名、对象形状、默认值、规范化逻辑全部不变；用户已有 `ctrl+g` 原样保留，不改写 settings.json。
- `bridgeShortcut.combo` 继续使用既有规范文本，`src/panel/provider.ts:236-257` 仍按原文本查命令 id。
- 不自动引入 `primary` 替代 `cmd`/`ctrl`。尤其在 macOS 上，既有 `cmd+1` 与 `ctrl+1` 可以同时存在并映射不同命令；若都折叠成 `primary`，会改变语义并制造冲突。

### 4.2 后续若迁 S2，文本到官方 binding 的唯一映射规则

| 既有文本部分 | 官方 `{ code, modifiers }` |
|---|---|
| `cmd` / `meta` | `modifiers += ['meta']`，所有平台都不改义 |
| `ctrl` / `control` | `modifiers += ['control']` |
| `alt` / `option` | `modifiers += ['alt']` |
| `shift` | `modifiers += ['shift']` |
| 新别名 `primary`/`mod`（若未来新增） | 才可映射为 `primary`，由官方在 macOS 展开 Meta、其他平台展开 Control；不用于旧条目迁移 |
| `a`…`z` | `KeyA`…`KeyZ` |
| `0`…`9` | `Digit0`…`Digit9` |
| `f1`…`f24` | `F1`…`F24` |
| `` ` ``、`-`、`=` | `Backquote`、`Minus`、`Equal` |
| `[`、`]`、`\` | `BracketLeft`、`BracketRight`、`Backslash` |
| `;`、`'`、`,`、`.`、`/` | `Semicolon`、`Quote`、`Comma`、`Period`、`Slash` |
| `escape`/`esc`、`enter`/`return` | `Escape`、`Enter` |
| `tab`、`space`、`backspace`、`delete`、`insert` | `Tab`、`Space`、`Backspace`、`Delete`、`Insert` |
| `home`、`end`、`pageup`、`pagedown` | `Home`、`End`、`PageUp`、`PageDown` |
| `up`、`down`、`left`、`right` | `ArrowUp`、`ArrowDown`、`ArrowLeft`、`ArrowRight` |

示例：

```text
ctrl+g          -> { code: 'KeyG', modifiers: ['control'] }
cmd+g           -> { code: 'KeyG', modifiers: ['meta'] }
ctrl+shift+g    -> { code: 'KeyG', modifiers: ['control', 'shift'] }
cmd+escape      -> { code: 'Escape', modifiers: ['meta'] }
```

先复用现有 `canonicalizeCombo()` 做别名与大小写归一，再按上表转换；非法/不支持项要保留原配置并记明确警告，不能静默丢弃。修饰键采用精确匹配；`e.repeat` 继续不转发。非拉丁布局仍以物理 code 为准。

若同一 canonical combo 重复，继续沿用现有“后写覆盖”结果；若迁移后与 DSH 内置快捷键冲突，必须记录冲突并保持既有 VS Code 映射优先级，不能由官方 registry 静默禁用用户条目。`capslock` 等官方不接受的 code 留在 legacy capture 通道，直到明确产品语义。

---

## 5. 运行时验证与“一分钟故障分层”

### 5.1 安装后静态检查

在有权限的宿主终端中，先确认 VS Code 扩展日志打印的 DSH_HOME，再执行（不要默认猜 `~/.dsh`）：

```bash
node /Users/arming/.nvm/versions/node/v26.13.1/lib/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile web --dump-config 2>&1 | grep -n -i -E 'bridge|bundle'
```

期望看到活动的 `id/name: dsh-vscode-bridge`，且不是注释行。注意该命令会重写 `$DSH_HOME/profiles/web/cordis.yml`；本会话因 EPERM 未能完成，需在允许该写入的环境运行。随后检查 profile `package.json`：dependencies 应有 bridge，bundles **无需**新增 bridge。

`--dump-config` 只能验证 Host 组成，不能证明浏览器 BOOT/materialize；`--dump-config-schema` 也不能替代页面探针。

### 5.2 iframe 控制台探针

在 VS Code Webview 的 iframe 上下文执行：

```js
(() => {
  const id = 'dsh-vscode-bridge';
  const boot = window.__DSH_BOOT__;
  const row = boot?.entries?.find(row => row.id === id);
  const batch = boot?.batches?.find(batch => batch.entries?.includes(id));
  console.table({
    bootEntry: Boolean(row),
    comboBatch: batch?.url ?? '(none)',
    loaderMode: window.__ModuleLoader__?.mode ?? '(missing)',
    installed: window.__dshVscodeBridgeInstalled === true,
    factoryExecuted: window.__dshVscodeBridgeReady === true,
    apiReady: window.__dshVscodeBridgeApiReady === true,
  });
  if (batch) {
    fetch(new URL(batch.url, location.href)).then(async response => {
      const text = await response.text();
      console.log('bridge combo:', response.status, text.includes(id));
    });
  }
})();
```

故障层判定：

| 观测 | 故障层 | 下一步 |
|---|---|---|
| dump 无活动 bridge | profile/installer | 修 insert，不碰 iframe 键盘代码。 |
| dump 有、BOOT `bootEntry=false` | Host import/resolve/fiber/client scan | 查 dsh 启动日志中 package resolution、`client-modules` 聚合错误。 |
| BOOT 有、combo 非 200 或不含 id | bundle 路由/代理/文件 | 查 `/plugins/??...` 转发与 clientPath。 |
| combo 200、`factoryExecuted=false` | 浏览器 import/materialize | 查控制台 import error、factory 异常。 |
| factoryExecuted=true、扩展仍 handshake timeout | postMessage/token/origin | 查 `bridgeHello`、来源校验与顶层转发。 |
| handshake ok、所有命令失效 | 映射/provider | 查 `dsh.bridge.shortcuts` 与命令 id。 |
| 仅粘贴失败 | Lexical 编辑通道 | 走 S3′，不要回查 installer。 |

扩展日志预期依次为：

```text
[bridge] profile=实际 DSH_HOME/profiles/web ... activeEntry=true dependency=true
[bridge] install ok 或 pending-restart（而非 degraded）
[bridge] handshake ok (bridge v0.3.34 或修复后的版本)
```

新增握手探针后，还应断言 `__dshVscodeBridgeHandshake.ok === true`；不要把现有 `__dshVscodeBridgeReady` 当握手证据。

### 5.3 端到端验收

1. 重启由扩展拥有的 dsh 服务并重载面板；普通重载不足以恢复“进程启动时缺失的 Host entry”。
2. 验证 Ctrl/Cmd+1/2/3、用户自定义 Ctrl+G 各只执行一次对应 VS Code 命令。
3. 在 Lexical composer 中验证复制、粘贴、剪切、全选；粘贴后只出现一次文本，撤销一次可完整撤销本次粘贴。
4. 验证工作区切换、文件链接、外链、右键菜单与图片降级至少各一条 smoke 用例。
5. 普通浏览器无握手时，bridge 不得拦截任何键盘或点击。

---

## 6. 回归用例清单

### A. 安装与版本漂移

- 当前 repro：活动包文件存在、insert 整段注释、begin/end 也注释 → 必须补有效 insert，不能返回假 ok。
- `~/.dsh` 的 0.3.33 升到新版；`.dsh-v023` 的同版 0.3.34 但无有效 entry → 两条路径都恢复到 BOOT。
- 同版同 client.js，但 `package.json` 的 `dsh.client/exports` 陈旧 → 强制刷新。
- 同版同 client.js，但 `lib/index.js` 陈旧 → 强制刷新。
- 源 package/client 不可读或 out 未构建 → degraded 并给出可操作原因，不得按 `:333-335` 旧逻辑放行。
- 同内容换行差异会触发复制时，第二遍安装后必须幂等；不得每次激活都重装。持续字节不等不得被误判为“跳过重装”。
- 无标记的有效 insert → 不重复插入；用户自有 patch/comments 原样保留。
- patch/package.json/任一目标复制失败 → 回滚完整，不能留下半套注册。
- Windows primary/secondary/npm-global 三处分别陈旧、缺失、EBUSY；找不到全局目录时日志明确实际只校验两处。
- pnpm install/prune 后 bridge 仍可由 `file:` dependency 恢复；不得向 bundles 添加无效项。
- 外部共享 dsh 已在运行 → 不被无提示重启；changed 状态必须提示用户如何生效。

### B. 快捷键与配置兼容

- macOS：cmd+1/2/3/escape 与 ctrl+1/2/3/escape 分别执行原命令；cmd 与 ctrl 不被 primary 折叠。
- Windows/Linux：ctrl 系列与自定义 ctrl+g 正确；meta 组合若原本存在，语义不变。
- `ctrl+g`、`CMD + Esc`、`control+g`、`option+*` 等别名按既有规范化结果工作。
- ctrl+shift+g、反引号、标点、F 键、方向键；非法条目只警告，不覆盖合法配置。
- 非拉丁键盘布局按物理 `KeyG`；IME composition、Dead key、AltGraph 不触发桥接命令。
- 长按 repeat 不反复 toggle；一次按键不双发；无映射只 warn；VS Code 命令 reject 有日志。
- DSH 页面本地已消费的组合不得造成双动作；本轮 capture 优先级保持原行为。

### C. 编辑键

- Lexical：空选区插入、多行、选区替换、光标位置、引用占位清洗、粘贴后单次 undo、图片/空文本边界。
- Clipboard 读取失败/为空/权限拒绝时不插入、不抛未处理异常；ClipboardEvent 未消费时 fallback 返回值真实。
- 复制/剪切写系统剪贴板失败时不破坏文档；剪切不得只删文本而未写剪贴板。
- input/textarea React 受控输入仍触发原 onChange；普通 contenteditable 不错误走 `el.value`。
- Cmd/Ctrl+Z、Shift+Cmd/Ctrl+Z 继续由 DSH draft history 处理。

### D. 既有桥接链路

- `bridgeShortcut` 配置变更后刷新并重新握手；token/origin/source 校验仍拒绝伪造消息。
- 工作区 auto/api/dom 三种模式；CSS Modules 旧选择器失配时 API 补偿仍能工作，不双切。
- 文件链接、外链、相对路径 cwd 解析；未命中白名单的点击应放行。
- 图片上传降级、保存/删除图片回执；剪贴板 read/write 回执 requestId 不串线。
- HMR/重复 materialize 不叠加监听；普通浏览器无握手零干预。

---

## 7. 分期建议

### 本轮必修

1. S1′：活动条目识别、dependencies 持久化、运行时文件校验、事务与 pending-restart。
2. 扩展日志和 BOOT/握手探针。
3. S3′：Lexical ClipboardEvent 粘贴，修 execCommand 返回值与 IME 守卫。
4. 上述 installer 与真实构建 client 回归测试。

### 后续

1. S1b：评估真正的 `dsh.bundle` 包装与官方插件管理迁移。
2. S2：先做官方 shortcuts 仲裁/冲突 spike，再按第 4 节映射迁移；不要与本次恢复修复捆绑。
3. DOM 耦合改 stable data-/ARIA；这是工作区 DOM fallback 的独立技术债，不是本次全灭根因。
4. S4 ACP 仅作为长期产品架构评估。

## 8. 需要先向用户确认的开放问题

1. **仅在 VS Code 实际 DSH_HOME 与当前取证环境不一致时需要确认**：请提供修复后扩展日志中的 `DSH_HOME/profileDir`，否则可能修到 `~/.dsh`，而故障服务实际使用 `~/.dsh-v023`。
2. 默认允许 installer 在 `profiles/web/package.json.dependencies` 写入 `file:` 指向扩展随包目录；若用户不允许扩展修改该 manifest，则退化为“只修活动 insert + 明确提示 pnpm prune 风险”，不建议静默选择。
3. 若面板连接的是用户自己启动、且被多个窗口共享的外部 dsh 服务，是否允许扩展自动重启必须先确认；默认只提示，不自动重启。
4. 本轮剪贴板桥接保证 **plain text**；富文本 HTML、文件剪贴板与图片粘贴是否要求保持原格式需另行确认，不能用 `vscode.env.clipboard.readText()` 假装覆盖。
