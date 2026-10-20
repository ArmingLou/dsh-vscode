# 工作区自动切换升级设计：DOM 自动化 → uiWorkspace.openWorkspace（中期方案 B）

> 日期：2026-10-20
> 状态：修订版 2（已纳入独立审查裁决：B2 双切换、M1 回退入口契约、M2 无 id 场景、M3/U1 reuse 参数、m1 白名单、m2 观测对称、m3 行为等价性、U2 验证方案）
> 前置：短期修复 A（DOM 匹配精确化 + 单测，另一线程进行中）——本方案的回退路径以 A 的产物为基线
> 适用仓库：dsh-vscode（bridge-client + src/panel + src/bridge）
> DSH 参照版本：0.2.1-rc.2（`/Users/arming/.nvm/versions/node/v22.22.2/lib/node_modules/@deepseek-ai/dsh/package.json`）

---

## 0. 关键核查结论（先说对任务前提的修正）

任务背景中的调研结论 2/3 经本次逐条复核**基本成立，但有一处重要修正**：

- 【已核实】`uiWorkspace.openWorkspace(workspaceId, beforeOpen?, options?)` 是页面级工作区切换的正式 API，
  类型与语义见 `$D/dsh-client-ui-workspace/lib/types/client/navigation.d.ts:32`（`$D` =
  `/Users/arming/.nvm/versions/node/v22.22.2/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`），
  实现 `$D/dsh-client-ui-workspace/lib/client.js:1473-1490`（`connectBlank` 复用/创建该工作区空白会话 →
  `replaceMain` 提交导航；被更新的导航取代时只可能创建会话、不再打开）。官方会话插件确认
  "Workspace selection uses `uiWorkspace.openWorkspace`"（`$D/dsh-client-ui-conversation/README.md`，
  "Use this package" 一节；消费示例 `$D/dsh-client-ui-conversation/lib/client.js:19443,19497`）。
- 【修正】**"升级为正式 client plugin"并不是引入一种新的插件形态**——dsh-vscode-bridge **现在就已经是
  正式 DSH client plugin**：`bridge-client/package.json` 已声明 `dsh.client: {inject: [], platform: "web"}`
  与 `./client` 导出（`bridge-client/package.json:12-19`）；安装器已把 Loader 条目 insert 进用户
  `cordis.patch.yml`（`src/bridge/installer.ts:226-234`；用户机器实况 `~/.dsh/profiles/web/cordis.patch.yml`
  已有 `dsh-vscode-bridge: begin/end` 段）；bundle 已经由 `window.__ModuleLoader__.load({id, factory})`
  注册（`bridge-client/lib/client.js:13-17`）。真正的差距是：**该插件目前 `inject: []`、
  `exports.apply = () => {}`（`client.js:931`），不消费任何 cordis 服务**，工作区切换靠工厂体内的
  DOM 自动化（`client.js:39-64`）。
- 【已核实】插件**能**拿到 ctx：client bundle 的 `exports.apply(ctx)` / `exports.inject` 就是 cordis
  插件契约。官方样例 `$D/dsh-client-ui-open-in-app/lib/client.js:745-751,890-891`（`exports.apply = apply;
  exports.inject = inject`）；Loader 对模块导出做归一化后交 `ctx.registry.plugin()` 应用
  （`$D/cordis-plugin-loader/lib/index.js:450-465,666-671`；`$D/cordis/lib/index.js:1619-1636` 接受
  函数 / 类 / `{apply}` 对象，读 `plugin.inject`）。当前注入脚本拿不到 ctx 的原因不是机制缺失，
  而是桥接自己没声明服务依赖。
- 【已核实】`working_directory` 工具/SDK 通路不适用（仅 Session cwd、走 stdio、Web 网关无对应路由）：
  在 `$D/dsh-api-*/lib/types/*.d.ts` 中 grep `workingDirectory` 无任何命中（2026-10-20 复核）。
  本方案不涉及该通路，理由与证据同任务调研结论 1。

**因此方案 B 的实质是：让已存在的 client plugin 声明并消费 `uiWorkspace` 服务，把
`activateWorkspaceInUi()` 从"DOM 点击"换成"API 调用，DOM 作为回退"。分发/注册/安装机制零改动。**

---

## 1. 目标与非目标

### 1.1 目标
1. VS Code 面板握手成功并下发 `bridgeSyncWorkspace` 后，DSH 页面**可靠地**显示与当前 VS Code
   工作目录对应的 DSH 工作区（= 主视图切到该工作区的会话），不依赖菜单文案、哈希类名、DOM 结构。
2. 切换走 DSH 官方导航语义（含"被更新导航取代"的竞态处理、失败通知），与用户在界面里手工
   选择工作区的行为等价。
3. 旧版 DSH / 服务不可用 / API 调用失败时，**自动回退**到短期修复 A 修正过的 DOM 自动化，
   用户无感知；全程有日志可观测。

### 1.2 非目标
1. **不复用 `working_directory` 工具或 SDK `setWorkingDirectory`**：
   - `working_directory` 只改单个 Session 的 cwd（`$D/dsh-tool-working-directory/lib/index.js:17,39-40`、
     `$D/dsh-working-directory/lib/index.js:87,113,148`），与 GUI 工作区选择器无关；
   - SDK 的 get/setWorkingDirectory 走 stdio（`$D/dsh-sdk-app/README.md`），Web 网关
     （`dsh-api-*`）不存在 workingDirectory Remote 方法（本次 grep 复核无命中）。
2. 不改变工作区的**创建**逻辑（仍由扩展宿主 `POST /api/workspace/create` 完成，`src/bridge/api.ts:50-105`）。
3. 不动已正确的非 DOM 通路：`client.js:847-860` 的 fetch 拦截覆盖 `session/create` 的 workspaceId。
4. 不新建扩展↔插件的 WS 通道（论证见 §2.3）。
5. 不处理"同一 DSH 服务被多个 VS Code 窗口共享"之外的多实例场景（现状即每面板一个独立 iframe 页面，
   各自导航互不影响）。

---

## 2. 总体方案

### 2.1 插件形态与注册方式（现状保持，仅改声明与导出）

| 维度 | 现状（已核实） | 方案 B 改动 |
|---|---|---|
| 包结构 | `bridge-client/`：`package.json` + `lib/index.js`（host 侧空插件，零 import，`lib/index.js:14-24`）+ `lib/client.js`（浏览器 bundle 模板）+ `lib/core.js`（纯逻辑，构建时内联） | 不变 |
| `dsh.client` 声明 | `{inject: [], platform: "web"}`（`bridge-client/package.json:13-18`） | **改为 `{inject: ["@deepseek-ai/dsh-client-ui-workspace"], platform: "web"}`**（包级 inject 边，见下） |
| 构建产物 | `scripts/bridge-build.mjs:27-39` 把 core.js 内联进 client.js 模板 → `out/bridge-client/lib/client.js` | 不变（新逻辑按 §2.4 划分归属） |
| 分发 | 随 VSIX 携带 `bridge-client/`；安装器复制到 `$DSH_HOME/profiles/web/node_modules/dsh-vscode-bridge`（+ profiles 级与 npm 全局 fallback 位置，`src/bridge/installer.ts:74-90`）并在 `cordis.patch.yml` 写 `insert:` 条目（`installer.ts:226-234`） | 不变。安装器已做"版本 + client.js 字节内容"双比对强制刷新（`installer.ts:266-297`），升级无需新机制 |
| 浏览器侧注册 | `window.__ModuleLoader__.load({id: "dsh-vscode-bridge", factory})`（`client.js:13-17`），id 等于包名 | 不变 |
| cordis 挂载 | `exports.apply = () => {}` 占位（`client.js:931`） | **改为真实 `apply(ctx)` + `exports.inject = ["uiWorkspace"]`**（服务级 inject，见 §2.2） |

两层 inject 的语义区别（均已核实，勿混淆）：
- `package.json` 的 `dsh.client.inject`（包名数组）：模块图的**加载/预取排序边**，
  "informational (loading/prefetch metadata, never apply sequencing)"
  （`$D/dsh-client-ui-workspace/lib/client.js:5001-5008` 注释；解析器
  `$D/dsh-client-modules/lib/index.js:64-74`）。声明它保证 ui-workspace 的工厂先于本插件物化。
- bundle 导出的 `exports.inject`（**服务名**数组）：cordis fiber 的硬依赖，全部服务就绪前
  `apply` 不执行（`$D/cordis/lib/index.js:1055-1058,1099`；官方先例：ui-conversation 的
  inject 列表含 `"uiWorkspace"`，`$D/dsh-client-ui-conversation/lib/client.js:19437-19444`）。
  服务迟迟不出现时 fiber 仅挂起并记为 warning，**不阻塞其他插件、不致启动失败**
  （`$D/dsh-app-boot/README.md` "Startup and reload failures"：waiting entry 非 required 只报 warning）。

### 2.2 插件内如何拿到 workspaceId 并调用 openWorkspace

**行为等价性声明（m3，先于一切细节）**：本方案的"切换"= **打断当前主视图**，与用户在界面里
手工点击目标工作区**完全等价**——即使用户在别的工作区有进行中的会话，也会被切走。
这是需求目标（"让 GUI 显示 VS Code 当前工作目录对应的工作区"）下的**有意行为**，不是回归；
实现者与评审者不得把"切走进行中会话"当缺陷处理。唯一的缓和手段是 §2.5 的"取代不重试"
（用户手工导航永远优先）。

**状态与入口（工厂体，物化即运行，不依赖任何服务）**——保持现有结构：
- `bridgeSyncWorkspace` 消息到达 → 存 `bridgeWorkspaceId` / `bridgeWorkspacePath`
  （现有 `client.js:663-668`）→ 调用新的统一分发函数 `activateWorkspace()`。

**服务消费（apply，uiWorkspace 就绪后运行）**：

```text
exports.inject = ["uiWorkspace"];
exports.apply = (ctx) => {
  uiWorkspaceRef = ctx.uiWorkspace;      // inject 已声明，属性读取安全（cordis/lib/index.js:676-687）
  apiReady = true;
  // 仅当同步消息早于服务就绪、且 DOM 已【明确失败】时才补 API（见 §2.5；结果未知不补）
  if (pendingWorkspaceId && domOutcome === "failed") void doApiSwitch(pendingWorkspaceId);
};
```

**API 调用参数规格（M3/U1 已核实，必须照此实现，否则引入会话膨胀回归）**：

```text
ctx.uiWorkspace.openWorkspace(bridgeWorkspaceId)   // 不传第三参（等价于传 {}）
```

- 【已核实】`openWorkspace` 第三参缺省为 `{}`（`$D/dsh-client-ui-workspace/lib/client.js:1473`），
  透传为 `connectBlank` 的 `reuse`；**`reuse === undefined` 时走 `sessions.create({workspaceId})`
  ——每次切换新建一个空白会话**（同文件 `:1403-1406`）；只有传了 `reuse` 才走
  `createInWorkspace` 的 blank 复用（`:1418-1432`，依赖 `summary.blank && summary.cwd ===
  workspace.path` 等快照条件）。
- 【已核实·U1 结论】官方手工点击工作区（ui-conversation 的 `selectWorkspace` 槽，
  `$D/dsh-client-ui-conversation/lib/client.js:19777`）调用
  `workspaceNavigation.openWorkspace(workspaceId, (nextId) => {...})`——**只传 beforeOpen
  草稿迁移回调，不传第三参** ⇒ 官方手工点击同样走"新建空白会话"分支。
  旁证：`startSession` 的无草稿路径也显式传 `void 0` 作为 reuse
  （`$D/dsh-client-ui-workspace/lib/client.js:1520`）。
- **因此桥接必须与官方行为一致：不传 options，绝不自行构造 `{agentPreset}` 去"复用空白会话"**。
  理由：① 与用户手工点击行为等价是最高优先级；② blank 复用依赖会话列表快照条件，桥接无法
  可靠构造，传错反而引入不一致；③ "每次切换新建空白会话"是 DSH 官方语义的既有行为
  （空白会话在侧栏隐藏、可归档），桥接切换频率（每次握手/同步一次）与手工点击同量级，
  **不构成桥接引入的新回归**。
- 跟随原则：**永远复制官方调用形态，不自创参数**；若未来 DSH 把官方点击改为复用空白，
  桥接跟随升级。

**`activateWorkspace()` 分发逻辑**（与 §2.5 补切规则联动）：
1. `apiReady === true` → API 路径：按上述参数调用，`await` 结果；成功置
   `switchOutcome = {via:"api", ok:true}`。
2. `apiReady === false`（服务未就绪/不存在）→ **立即**走 DOM 路径（A 的修复版），不等待。
3. API 路径抛错 → 记日志 → **一次性**回退 DOM 路径（不循环重试）。

**workspaceId 缺失场景（M2，必须覆盖）**：
`src/panel/provider.ts:257-261` 仅在 `workspaceId !== undefined` 时下发；多根工作区切换
VS Code folder、`workspace/create` 失败、工作区根不可解析时，页面**收不到**
`bridgeSyncWorkspace`。规格：
- 页面侧：**不切换、不猜测**（不得退回"按目录名在下拉里找"的旧行为——那正是 A 要修的
  匹配缺陷面）。保持页面现状，`switchOutcome` 置 `{via:"none", ok:false, reason:"no-id"}`。
- 为何可接受：无 id 意味着扩展侧连"目标工作区在 DSH 里存在"都未确证，此时任何切换尝试
  都可能切错。用户仍可在界面手工选择——功能未丢失，只是失去自动化。
- 观测上报：扩展侧在"同步流程结束但未下发"的分支记一条 warn 日志（含原因：create 失败 /
  多根未解析）；页面侧无动作可报，不新增消息。该日志是此场景唯一的可观测面。

**失败时的行为**（依据 `navigation.d.ts:25-31` 的契约）：
- `openWorkspace` reject（如 workspace 未注册：`unknown workspace`，
  `$D/dsh-client-ui-workspace/lib/client.js:1405`）：DSH 自身会经 Workspace notice 提示创建失败；
  桥接侧 catch 后 `console.warn` + 一次性 DOM 回退 + 向扩展回传 `bridgeWorkspaceSwitchResult`
  （§2.3），不弹窗、不打断用户。
- 请求被更新的导航取代（用户同时手工操作）：API 契约即"可能创建会话但不打开"，桥接**不重试**
  （尊重用户意图），仅记日志；`switchOutcome` 记 `{via:"api", ok:false, reason:"superseded"}`
  ——与真失败区分，**不触发 DOM 回退**（用户已手工导航，再补 DOM 是二次打扰）。
- 扩展侧已先行 `workspace/create`（`api.ts:50-105`），id 无效属异常分支，防御即可。

### 2.3 扩展 ↔ 插件消息通道：复用 postMessage（结论：不走 WS）

**选项对比**：

| | postMessage（`bridgeSyncWorkspace`，现有） | WS `/api/remote.mux` |
|---|---|---|
| 现状 | 已打通：扩展 `setWorkspaceId`（`src/panel/provider.ts:256-261`）→ webview → iframe 转发（`src/panel/html.ts:169-172`）→ 插件 `client.js:663-668` | 扩展只是**透明代理**（`src/service/proxy.ts:101,192` 转发 upgrade），自身不是 Remote 客户端 |
| 新增成本 | 零基础设施；仅扩字段 | 需在扩展实现 Typert Remote 客户端、鉴权（cookie 注入）、方法协商；且该通道语义是"页面↔Host"，扩展无处插入推送 |
| 时序控制 | 扩展完全掌控（握手回执 `bridgeAck` 后才下发，`provider.ts:206-212`） | 不可控 |
| 风险 | 无新增 | 与 DSH 内部协议耦合，版本漂移面最大 |

**结论：维持 postMessage。** 消息面增量（全部向后兼容，旧端忽略未知字段/类型）：
1. `bridgeSyncWorkspace`（扩展→页面）：**载荷不变**（workspaceId + workspacePath）。
2. `bridgeAck`（页面→扩展）：新增可选字段 `caps: string[]`（如 `["uiWorkspace"]`），
   表示 ack 时刻已就绪的能力；旧版桥接无此字段，扩展按"仅 DOM"对待。
3. `bridgeCaps`（页面→扩展，新增）：`apply` 挂载（服务就绪）时补发一次
   `{kind: "bridgeCaps", caps: ["uiWorkspace"]}`——因为服务可能晚于握手就绪。
4. `bridgeWorkspaceSwitchResult`（页面→扩展，新增，**观测对称，m2**）：
   `{ok, via: "api"|"dom"|"none", workspaceId, reason?, error?}`。
   - **API 与 DOM 两条路径都必须回传**：API 路径回传成功/失败/取代；
     DOM 路径回传"明确成功 / 明确失败 / 结果未知（attempted-unknown）"三态
     （DOM 成功判定标准见 §2.5；判定不了时回 `ok: undefined, reason: "dom-unknown"`，
     不得冒充成功）。
   - 扩展仅记日志，**不据此做重试决策**（重试策略留在页面内，避免双向控制环）。

**转发白名单（m1，实现必改点）**：`src/panel/html.ts` 的内联路由脚本对两个方向都是
**逐 kind 显式白名单**（现状：下行 `bridgeCopyTextAck`/`bridgeReadTextAck`/`bridgeSaveImageAck`/
`bridgeDeleteImagesAck`/`bridgeSyncWorkspace`，见 `html.ts:140-172`；上行 `bridgeAck`/
`openExternal`/`openFile`/`copyText`/`saveImage` 等，见 `html.ts:176-188`）。
新增的 `bridgeCaps` 与 `bridgeWorkspaceSwitchResult`（上行 iframe→扩展）**必须在
`html.ts` 上行白名单中各加一条显式转发分支**（含字段类型校验，照抄现有分支的形状），
否则消息到不了扩展侧、观测面静默失效。此项已写入 §5 T3 验收标准。

### 2.4 逻辑归属（client.js vs core.js）

- `core.js` 约束是"纯函数、无 DOM、无 window"（`client.js:8` 注释），且构建只做
  `export ` 前缀剥离后整段内联（`scripts/bridge-build.mjs:27-39`）。
- `ctx` / `uiWorkspace` 只存在于 apply 闭包，**API 路径的调度逻辑放 client.js 模板**；
- 可纯化的部分（如切换结果消息的构造、路径→目录名归一化）可放 core.js 维持单测覆盖，
  与 A 的 DOM 逻辑处置方式保持一致。

### 2.5 竞态与幂等（含 B2"双切换"漏洞的裁决方案）

**B2 问题回顾**：DOM 路径现状点击后无回执（`client.js:64-67` 只打日志），`switchSucceeded`
对 DOM 永远不可信；若规则是"DOM 未确认成功就补 API"，apply 就绪后几乎总会再补一次
`openWorkspace` ⇒ 用户被切两次。

**裁决：采用方案 (b) 的变体——"仅当 DOM 明确失败才补 API；DOM 结果未知时不补"，
并为 DOM 增加一个低成本的'明确失败'判据。** 规格如下：

**DOM 结果三态判据**（对 A 的回退入口的调用结果做判定，不改 A 的匹配逻辑）：
- `failed`（明确失败，可补 API）：回退入口返回"未找到可点击项"（契约见 §2.6），
  或调用抛出异常。这两种都表示 DOM 路径**确定没有产生点击**。
- `succeeded`（视为成功，不补）：回退入口返回"已点击某菜单项"。**不做事后选中态校验**——
  点击后校验 `aria-*`/选中态依赖 DSH 前端内部结构（与哈希类名同类脆弱面，违背本方案初衷），
  且 A 已把匹配精确化，误点概率由 A 负责。
- `unknown`（结果未知，不补）：回退入口因任何原因无法给出上述两态（如超时分支未收敛）。
  按"宁可不切、不可双切"处理。

**补切规则（唯一权威）**：apply 就绪时，仅当 `domOutcome === "failed"` 且
`pendingWorkspaceId` 仍在，才补一次 API 切换；`succeeded`/`unknown` 一律不补。
**为何不漏切**：`failed` 的两态覆盖了"确定没切成"的全部情形（没找到项/异常）；
`succeeded` 表示已产生点击（A 精确匹配下即切对）；`unknown` 是理论上不可判定的残差，
其概率上限 = A 的超时分支触发率，且用户可手工选择兜底——用极小概率的"不切"换取
"绝不双切"的硬保证，这是明确的取舍。

| 场景 | 处理 |
|---|---|
| 同步消息早于服务就绪 | 先 DOM（A 版）并记录 `domOutcome` 三态；apply 就绪后**仅当 `domOutcome==="failed"`** 补一次 API（见上） |
| 同步消息晚于服务就绪 | 直接 API（不经过 DOM，天然无双切） |
| API 失败后回退 DOM | DOM 是**终态**：无论其三态结果如何，之后不再补 API（避免 API→DOM→API 循环）；仅记日志 |
| 重复下发同一 workspaceId | `lastActivatedWorkspaceId` 去重：该 id 已有任何非 `failed` 结果 → 跳过（避免重复 `replaceMain` 打扰用户）；`failed` 结果允许下一次下发重试 |
| 切换后用户手工导航走 | 不追回（openWorkspace 的取代语义即官方答案；`superseded` 不触发回退，见 §2.2） |
| HMR / 重复物化 | 沿用现有 `__dshVscodeBridgeInstalled` 幂等闸（`client.js:24-30`）；apply 侧以 `apiReady` 单置位防重入；补切判断读的是工厂体共享状态，物化幂等保证补切至多一次 |

### 2.6 DOM 回退入口的永久签名契约（M1，冻结规格）

T2 及之后的所有代码**只允许通过这一个入口**使用 DOM 回退，不得调用 A 产出的任何内部
辅助函数（避免 A 后续演进造成二次冲突）。契约按**语义**定义（A 正在并发实施，函数名
可能与现状的 `pickWorkspaceMenuItem`/`activateWorkspaceInUi` 不同；**A 合入后必须按实际
产出核对一次本契约再冻结**——核对是读对拍，不改 A 的代码；若 A 的产出与本契约不符，
在 A 之上加一层薄适配，而不是改 A）：

```text
// 回退入口（永久契约）
domSwitchWorkspace(target: {
  workspaceId: string;      // 目标工作区 id（供日志与结果回传）
  workspacePath: string;    // 绝对路径（匹配用，A 内部自行归一化目录名）
}): {
  outcome: "succeeded" | "failed" | "unknown";
  // succeeded: 已对某个菜单项执行 click()（A 精确匹配命中）
  // failed:    确定未产生点击——未找到匹配项（含 A 的轮询上限耗尽）或入口抛错前的显式返回
  // unknown:   无法判定（如入口自身被异常打断且未完成匹配流程）
  matchedLabel?: string;    // succeeded 时点击的菜单项文本（日志用）
  reason?: string;          // failed/unknown 时的短原因（日志用）
}
```

契约要点：
1. **同步返回**：入口必须在有界时间内（沿用 A 的 ~5s 轮询上限）给出三态之一，
   不得返回 Promise 悬挂——调用方（分发逻辑）不做异步等待。
2. **失败必须显式**：A 现状的"找不到就静默放弃"（`client.js:64-67`）必须映射为
   `outcome:"failed"`（这是 B2 补切判据的来源；静默=未知=永不补切=漏切）。
   这是对 A 产出物的**唯一语义要求**，若 A 未提供，T2 用薄适配补（包一层计时器，
   超时记 `unknown`）。
3. **入口自身绝不抛异常**：内部全 try/catch，异常一律转为 `failed`/`unknown` 返回
   （与 §4.3"apply 不冒泡"同级的防御约束）。
4. 入口不得持有跨调用状态（幂等、可重复调用）。

---

## 3. 能力协商与降级

### 3.1 探测链（由近及远，全部自动）

1. **页面内探测（权威判据）**：`exports.inject = ["uiWorkspace"]` 本身就是探测——
   服务存在则 apply 运行（API 可用）；不存在则 apply 永不运行，所有请求自然走 DOM。
   无需嗅探版本号、无需探测 DOM 结构。
   【已核实（独立审查补强）：服务缺失时 `_checkImpl`/`_refresh` 使 fiber epoch 停在
   INACTIVE/PENDING，**apply 不执行且不报错**（`$D/cordis/lib/index.js:1306-1329`）；
   PENDING 条目只计入 warning 列表，非 required 不阻塞启动
   （`$D/dsh-app-boot/lib/index.js:4382-4392`）】
2. **扩展侧感知（仅观测用）**：`bridgeAck.caps` + `bridgeCaps` 让扩展日志能回答
   "这个用户的页面走的是 API 还是 DOM"；`bridgeWorkspaceSwitchResult.via` 给出每次切换的路径。
3. **桥接整体缺失（极旧 DSH，无 client plugin 机制）**：无 `bridgeAck` → 现有"页面加载异常
   提示条 + 重试安装"流程（`provider.ts:213-219` 的 reloadPage/retryBridgeInstall 分支），不在本方案范围。

### 3.2 回退触发条件（页面内，无需扩展参与）

- `apiReady === false`（DSH 无 uiWorkspace 服务，或 fiber 因任何原因未挂载）→ DOM；
- API 调用 reject → 一次性 DOM；
- 配置开关（新增扩展设置，见 §5 T3）`dsh.bridge.workspaceSwitch`：
  `auto`（默认）/ `api` / `dom`，供排障时强制路径。扩展经 `bridgeHello`/`bridgeSyncWorkspace`
  下发模式位即可（页面侧据此屏蔽对应路径）。

### 3.3 可观测性

- 页面：`[dsh-vscode-bridge] workspace switch via api/dom: id=... (原因)` 统一前缀 console 日志；
- 扩展：`bridgeAck` 版本 + caps、`bridgeWorkspaceSwitchResult` 写入输出通道（与现有
  BRIDGE_VERSION 日志同处，`client.js:96,636`）；
- 回归锚点：`window.__dshVscodeBridgeReady`（现有，`client.js:30`）之外，新增
  `window.__dshVscodeBridgeApiReady`（bool）供手工/集成验证快速判定路径。

### 3.4 版本协商基线

- `BRIDGE_VERSION` 递增（`client.js:96`），安装器内容比对自动强制刷新用户侧旧包
  （`installer.ts:266-297`，已核实其比对 `lib/client.js` 字节）；
- 扩展侧不硬编码"某版本以上才有 API 路径"——能力以 `caps` 运行时上报为准，
  避免"版本号语义漂移"这一类坑。

---

## 4. 兼容与风险

### 4.1 uiWorkspace 的稳定性
- 【已核实】它是 `@deepseek-ai/dsh-client-ui-workspace` 的公开类型化服务
  （`lib/types/client/navigation.d.ts` 完整 d.ts 随包发布），且被官方 ui-conversation
  用作工作区选择的唯一通路（`$D/dsh-client-ui-conversation/README.md`："Workspace selection
  uses `uiWorkspace.openWorkspace` to prepare the target and commit navigation"）——
  官方自己也在用，稳定性等同于 DSH 前端主流程。
- 【已核实·风险】产物中**未见**明确的 stable/frozen 标注；DSH 整体 0.2.1-rc.2，属快速演进期。
  `dsh.client.inject` 边"仅为加载元数据"的注释（§2.1）说明官方保留随时调整内部契约的空间。
- 【推测·0.8】只要 DSH Web 还在用侧栏换工作区，`uiWorkspace.openWorkspace` 就会存在；
  改名/改签名的概率存在但会被 §3.1 的 inject 探测自动兜住（改名 → apply 不运行 → 永久 DOM，
  功能不坏，只是失去 API 收益）。

### 4.2 版本漂移
- 包级 `dsh.client.inject` 引用的 `@deepseek-ai/dsh-client-ui-workspace` 只参与**加载排序**，
  不做运行时 require（本插件工厂不 `require()` 它），因此该包改名/拆分**不会**让桥接 bundle
  物化失败——最坏退化为排序边失效。
  【已核实（独立审查补强，原"推测·0.75"升级为核实）：浏览器侧组合对缺失 supplier 的
  `inject` 边有 `!== void 0` 守卫，**静默跳过**（`$D/dsh-client-modules/lib/client.js:789-792`）；
  node 侧 `resolveMeta` 的 `clientExportOf` 抛错（`$D/dsh-client-modules/lib/index.js:738`）
  只作用于被扫描的桥接包自身必须有 `./client`，与 inject 边指向的包无关】
  **残留风险（降级为 Major）**：若 boot row id 与包名不一致，排序边会静默失效——后果仅为
  加载顺序失去保证（本插件不 require 该包，物化不受影响），退化 = 现状，无害。
- `engines.dsh` / peer 兼容闸门：桥接包目前未声明（`bridge-client/package.json` 无 engines），
  不触发 `$D/dsh-app-boot/README.md` 的版本准入拒绝；**建议保持不声明**（声明反而可能把
  桥接挡在新版之外），以运行时能力探测代替静态版本约束。

### 4.3 插件加载失败对用户主流程的影响
- 【已核实】桥接 bundle 加载/物化失败只影响桥接自身：DSH 启动所需 required 条目是
  `agent-loop/webserver/web-runtime/modules/connection/headless-runner/acp/sdk-jsonrpc-server`
  （`$D/dsh-app-boot/README.md` "Starting the app"），桥接不在其列；失败的普通条目仅产生
  labelled warning，启动继续。页面侧失败还会出现在 Settings→Plugins 的页内同步失败列表
  （`$D/dsh-client-modules/README.md` "Live plugin composition"），用户可见、可重试。
- host 侧 `lib/index.js` 零 import（`lib/index.js:1-14` 的教训注释），杜绝了
  ERR_MODULE_NOT_FOUND 拖垮 profile 启动的历史坑型。
- apply 抛错：cordis 会记录 fiber 失败；桥接 apply 体内必须全 try/catch，
  **绝不让 apply 异常冒泡**（设计约束，写入实现任务验收标准）。

### 4.4 安全面（信任边界）
- 插件代码在用户 DSH 页面内执行，信任等级**与现状完全相同**（桥接早已是 profile 内插件，
  且现有代码已做 fetch 拦截、键盘接管）——本方案不新增攻击面。
- 分发链：VSIX → 安装器复制到 `~/.dsh/profiles/web/node_modules`（只写用户目录，
  `installer.ts:3-4` 注释边界），不触碰 DSH 安装目录。
- `openWorkspace` 只导航到**扩展已通过 `workspace/create` 注册**的 workspaceId，
  不接受页面侧伪造 id 反向驱动扩展行为（消息方向单一：扩展→页面）。
- 新增的 `caps`/结果消息均为只读观测面，扩展不据此执行特权动作。

---

## 5. 迁移与实施拆分

> 依赖声明：**T1 必须等短期修复 A 合入**（回退路径以 A 的精确匹配版 `activateWorkspaceInUi`
> 为基线，否则会把 A 未修复的子串匹配缺陷固化进回退链）。其余任务与 A 无文件冲突，
> 但 T2 与 A 同改 `bridge-client/lib/client.js`，**串行在 A 之后**执行以避免合并冲突。

| # | 任务 | 改动文件 | 验收标准 | 独立回滚 |
|---|---|---|---|---|
| T1 | （等待 A 合入）确认 A 的 DOM 匹配精确化 + 单测在 main；**随后按 §2.6 契约核对 A 的实际产出**（函数名/返回形状，只读对拍；不符则 T2 加薄适配，不改 A） | — | A 的测试绿；§2.6 契约核对结论记录在案 | — |
| T2 | 插件消费 uiWorkspace：`exports.inject=["uiWorkspace"]`、真实 `apply(ctx)`、`activateWorkspace()` 分发（API 优先/DOM 回退/失败一次性回退）、**§2.2 的 openWorkspace 参数规格（不传第三参）**、**§2.5 的 domOutcome 三态与"仅明确失败才补 API"规则**、**§2.6 回退入口契约**、`bridgeCaps`/`bridgeWorkspaceSwitchResult` 上报（含 DOM 三态）、`BRIDGE_VERSION` 递增 | `bridge-client/lib/client.js`（必要时 `lib/core.js`）、`bridge-client/package.json`（`dsh.client.inject` 加包边） | ① 有 uiWorkspace 的 DSH 上：下发同步 → 主视图切到目标工作区，日志 `via api`；② 手工把 `exports.inject` 改为不存在的服务名模拟旧版 → 自动 `via dom`；③ **双切换回归**：构造"同步早于 apply + DOM 成功"时序 → apply 就绪后**不得**再发 openWorkspace（断言 openWorkspace 调用次数 = 0）；构造"DOM 明确失败"时序 → 恰好补一次；④ **会话膨胀回归**：断言 openWorkspace 实参第三参为 undefined/`{}`（变异测试：改成 `{agentPreset:"x"}` 必须转红）；⑤ apply 内注入抛错桩 → 不冒泡、回退 DOM；⑥ 构建冒烟（`test/bridge/client-build.test.ts` 模式）通过 | 是：还原两个文件即回到纯 DOM（A 基线） |
| T3 | 扩展侧观测与开关：解析 `bridgeAck.caps`/`bridgeCaps`/`bridgeWorkspaceSwitchResult` 入日志；新增设置 `dsh.bridge.workspaceSwitch`（auto/api/dom）并经同步消息下发模式位；**`html.ts` 上行白名单新增 `bridgeCaps`、`bridgeWorkspaceSwitchResult` 两条显式转发分支（含字段类型校验）** | `src/panel/provider.ts`、`src/panel/html.ts`（转发新消息类型）、`package.json`（配置项）、`package.nls*.json`、`src/bridge/sync.ts`（如需） | ① 三种模式各自生效（api 模式下无服务 → 日志告警且不切换，dom 模式强制 DOM）；② 未握手/旧桥接时设置无副作用；③ **白名单验证**：页面侧发出两条新消息，扩展侧日志确实收到（删掉任一白名单分支该用例必须失败）；④ "未下发 workspaceId"分支产生 warn 日志（M2） | 是：删配置项、解析分支与白名单分支 |
| T4 | 单测补齐：API 路径（mock ctx.uiWorkspace：成功/reject/取代）、分发优先级、去重、结果消息构造、**§2.5 三态补切矩阵（3 态 × apply 早/晚 = 6 组合）**、**§2.6 契约适配层（若 A 产出需适配）** | `test/bridge/*.test.ts`（node --test，沿用现有跑法） | 每个分支有对应用例；对 apply 的"抛错不冒泡"做变异验证（删除 try/catch 必须转红） | 是 |
| T5 | 文档与发布说明：README 桥接章节补"API 优先/DOM 回退"说明；CHANGELOG | `README.md`/`README.zh.md`/`CHANGELOG.md` | 描述与实现一致 | 是 |

验证环境备注：本机 `~/.dsh/profiles/web` 即真实目标 profile（已含桥接条目），
开发期端到端验证走扩展安装器自动刷新，无需手改 `~/.dsh`。
**U2（包级 inject 边真实启动行为）的可执行验证方案见 §7——该方案经 `DSH_HOME`
隔离，不写 `~/.dsh`，无需工作区外写权限。**

---

## 6. 明确不做的部分（及原因）

1. **localStorage + 整页 reload 方案**：依赖 DSH 前端带版本号的内部存储键来"记住"目标工作区，
   键名随前端重建即失效（与 `client.js:45` 哈希类名同类的脆弱耦合），且 reload 会打断用户
   进行中的会话流。**不采用。**
2. **`working_directory` 工具 / SDK `setWorkingDirectory`**：只改单 Session cwd、走 stdio、
   Web 网关无路由（§0 证据）。**不采用、不设计进方案。**
3. **扩展自建 WS/Remote 客户端推送切换指令**：`/api/remote.mux` 是页面↔Host 的 Typert 通道，
   扩展只是透明代理（`proxy.ts:101,192`），无处插入；自建客户端等于耦合 DSH 内部协议。
   **不采用，维持 postMessage。**
4. **在扩展侧按版本号硬判"目标 DSH 是否支持"**：版本语义漂移不可靠；运行时
   inject 探测 + `caps` 上报已完备。**不做版本硬编码。**
5. **替换/删除 DOM 自动化**：它是旧版 DSH 与 API 失败时的唯一兜底，A 修复后**永久保留**
   为回退路径（可在未来 DSH 稳定声明 API 稳定后再评估移除）。
6. **改动安装器的分发机制**：现有三位置复制 + patch 条目 + 内容比对刷新已覆盖升级需求
   （`installer.ts`），本方案零改动。

---

## 7. U2 可执行验证方案：包级 `dsh.client.inject` 边的真实启动行为

**待验证命题**：`bridge-client/package.json` 的 `dsh.client.inject` 加入
`@deepseek-ai/dsh-client-ui-workspace` 后，真实 profile 启动（组合 + 引导）不受影响；
且当该边指向**不存在的包名**时，组合不拒绝、启动不失败（与 §4.2 的源码级结论对拍）。

### 7.1 是否写入 `~/.dsh`？——**不写，无需越权**

- **关键机制**：`dsh` 启动器把 profile 解析为 `$DSH_HOME/profiles/<name>`，而 `DSH_HOME`
  是启动器引导期可读的环境变量（`$D/dsh-app-boot/lib/index.js:488` 注释"profile is a
  directory under `$DSH_HOME/profiles/<name>`"；`:3671` 明确 `DSH_HOME` 属 bootstrap 级
  变量，只能从进程环境设置）。**把 `DSH_HOME` 指向一个临时目录，整个验证就与用户真实
  `~/.dsh` 完全隔离**：临时 home 里的 `profiles/` 由 `dsh` 首次启动时自动初始化。
- 因此：验证只写 `$TMPDIR` 下的临时目录（会话沙箱允许的平台临时区），**不需要向用户
  申请 `~/.dsh` 或任何工作区外路径的写权限**。
- 备选（仅当 `DSH_HOME` 隔离在实测中不可用时才启用，且**必须先取得用户确认**）：
  `dsh --profile <临时名> --from-default-profile web` 会在**真实** `~/.dsh/profiles/` 下
  创建临时 profile——此路径会写 `~/.dsh`，默认**不使用**。

### 7.2 验证步骤（命令、期望输出、判定）

前置：T2 的 `bridge-client` 改动已在仓库工作区（未安装到任何 profile）。

```bash
# 0) 隔离的临时 DSH home（每次验证用新目录，避免串味）
export DSH_HOME="$(mktemp -d /tmp/dsh-u2-XXXXXX)"

# 1) 从 web 模板创建临时自定义 profile 并只组合、不启动（--dump-config 打印组合树即退出）
#    （用非 shipped 名 u2test：--from-default-profile 的文档语义即"在非 shipped 名上
#     从模板创建"，$D/dsh-app-boot/README.md "Profiles"；dump 不启动 web 服务）
dsh --profile u2test --from-default-profile web --dump-config >/dev/null

# 2) 把桥接包放进临时 profile 的 node_modules（模拟安装器的复制步骤）
mkdir -p "$DSH_HOME/profiles/u2test/node_modules"
cp -R /Users/arming/Documents/develop/tools/dsh-vscode/bridge-client \
      "$DSH_HOME/profiles/u2test/node_modules/dsh-vscode-bridge"

# 3) 写入与安装器产物一致的 patch 条目（insert: 包裹）
cat >> "$DSH_HOME/profiles/u2test/cordis.patch.yml" <<'EOF'
- insert:
    - id: dsh-vscode-bridge
      name: dsh-vscode-bridge
EOF

# 4) 用例 A（正常边）：组合必须包含桥接行且不报错
dsh --profile u2test --dump-config | grep -n "dsh-vscode-bridge"

# 5) 用例 B（坏边）：把包级 inject 边临时改成不存在的包名，再 dump
#    （改的是临时副本的 package.json，不是仓库文件）
python3 - "$DSH_HOME/profiles/u2test/node_modules/dsh-vscode-bridge/package.json" <<'EOF'
import json,sys
p=sys.argv[1]; d=json.load(open(p))
d["dsh"]["client"]["inject"]=["@deepseek-ai/no-such-package"]
json.dump(d,open(p,"w"),indent=2)
EOF
dsh --profile u2test --dump-config | grep -n "dsh-vscode-bridge"

# 6) 清理
rm -rf "$DSH_HOME"
```

**判定标准**：
- 用例 A 通过 ⇔ 步骤 4 输出含 `dsh-vscode-bridge` 条目、命令退出码 0、无
  `client-modules:` 前缀的错误行。
- 用例 B 通过 ⇔ 步骤 5 退出码仍为 0、桥接条目仍在组合中（坏边被静默忽略，
  对应 `$D/dsh-client-modules/lib/client.js:789-792` 的浏览器侧守卫语义）；
  若 dump 阶段即报组合错误，则 §4.2 的"静默跳过"结论需降级重评（此时影响面也仅
  排序边，不阻塞方案主体）。
- **注意**：`--dump-config` 只组合、不启动 web 服务、不打开浏览器，因此本验证
  覆盖"组合/准入"层；"浏览器侧 boot graph 真的带出该行"由 T2 验收①（真实页面
  `via api` 日志）端到端覆盖，两层合起来才是完整证据链。

### 7.3 执行时机与归属
- 时机：T2 实现完成后、合入前执行一次；之后每次 `dsh.client.inject` 声明变化再执行。
- 归属：实现者自验（只读命令 + 临时目录写，不涉及源码修改）；结果贴进 PR 描述。

---

## 8. 证据索引（路径:行号，均为 2026-10-20 实地核对）

仓库内（`/Users/arming/Documents/develop/tools/dsh-vscode`）：
- `bridge-client/package.json:12-19`（dsh.client 声明、./client 导出）
- `bridge-client/lib/client.js:13-17`（__ModuleLoader__ 注册）、`:24-30`（幂等闸/验证标记）、
  `:39-64`（DOM 自动化本体，含 `:64-67` 点击后无回执——B2 判据来源）、`:96`（BRIDGE_VERSION）、
  `:663-668`（bridgeSyncWorkspace 接收）、`:847-860`（session/create workspaceId 拦截，勿动）、
  `:931`（exports.apply 占位）
- `bridge-client/lib/index.js:1-24`（host 侧零依赖函数式插件及其教训注释）
- `src/bridge/installer.ts:74-90`（三安装位置）、`:226-234`（patch 条目）、`:266-297`（内容比对刷新）
- `src/bridge/api.ts:27-48,50-105,141-193`；`src/service/proxy.ts:101,192`；
  `src/panel/provider.ts:206-212,256-261`（`:257-261` 仅 id 非 undefined 才下发——M2 场景来源）；
  `src/panel/html.ts:140-172`（下行白名单）、`:176-188`（上行白名单，m1 必改点）；
  `scripts/bridge-build.mjs:27-39`

DSH 侧（`$D` = `.../dsh/node_modules/@deepseek-ai`）：
- `$D/dsh-client-ui-workspace/lib/types/client/navigation.d.ts:16,32`（openWorkspace 签名/契约）
- `$D/dsh-client-ui-workspace/lib/client.js:1380,1403-1406,1405,1418-1432,1473-1490,1520,
  5001-5014,5038`（服务提供、**reuse===undefined → 新建会话**、unknown workspace、
  **blank 复用条件**、实现、startSession 传 void 0 旁证、inject 边语义注释）
- `$D/dsh-client-ui-conversation/lib/client.js:19437-19444,19497,19777`（官方消费先例；
  **19777 = U1 关键证据：官方手工点击只传 beforeOpen、不传第三参**）；
  `$D/dsh-client-ui-conversation/README.md`（"Workspace selection uses uiWorkspace.openWorkspace"）
- `$D/dsh-client-modules/README.md`（dsh.client → boot graph → /plugins → 懒加载工厂全机制）；
  `$D/dsh-client-modules/lib/index.js:64-74`（声明解析）、`:413-445`（图排序）、`:738`（必须有 ./client）；
  `$D/dsh-client-modules/lib/client.js:789-792`（浏览器侧缺失 inject supplier 静默跳过——审查核实）
- `$D/cordis-plugin-loader/lib/index.js:450-465,666-671`（模块导入→unwrapExports→registry.plugin）
- `$D/cordis/lib/index.js:676-687`（inject 与属性读取）、`:763-773`（ctx.get）、
  `:1055-1058,1099`（fiber 等待 inject 服务）、`:1306-1329`（服务缺失 → fiber PENDING、
  apply 不执行不报错——审查核实）、`:1619-1636`（plugin 形态）
- `$D/dsh-app-boot/README.md`（profiles 位置、required 条目、waiting=warning、版本准入）；
  `$D/dsh-app-boot/lib/index.js:488`（profile = `$DSH_HOME/profiles/<name>`，U2 隔离依据）、
  `:3671`（DSH_HOME 为 bootstrap 级环境变量）、`:4382-4392`（PENDING 仅计 warning——审查核实）
- `$D/dsh-plugin-manager/README.md`（bundle 管理面，排障入口）
- 用户实况：`~/.dsh/profiles/web/package.json`、`~/.dsh/profiles/web/cordis.patch.yml`（桥接条目已在）
