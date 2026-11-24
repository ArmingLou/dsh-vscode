# launch token 持久化 + 统一「cookie → lastToken → 弹窗」自动重连 —— 实现方案

- 目标仓库：`/Users/arming/Documents/develop/tools/dsh-vscode`（VSCode 插件 v0.3.33，TypeScript + esbuild）
- 文档状态：**设计稿，待用户确认后再进入编码**（本轮不改任何代码）
- 基线校验：`npm run typecheck` 通过（exit 0）；`test/manager.test.ts` 现有 103 条用例；`package.nls.json` / `package.nls.zh-cn.json` 键集一致（各 32 键，无差集）

---

## 0. 结论摘要

### 0.1 一句话方案

新增与 `SessionCookieStore` 完全同构的 `LastTokenStore`（globalState，键 `dsh.lastLaunchToken@host:port`），在 manager 内把「cookie 复用」和「弹窗决策」之间插入一个**唯一的公共凭据阶梯方法** `tryReuseWithLastToken()`；因为所有 UI 入口（面板 reconnect / 错误页 retry / `dsh.restart` / 面板打开）都已收敛到 `ensureRunning()|restart() → doStart()`，**只改 `doStart` 主流程与崩溃自愈路径两处即可天然覆盖全部连接入口**，UI 层零改动。

### 0.2 关键决策表

| # | 决策点 | 推荐选项 | 否决的备选 | 决定性理由 |
|---|--------|----------|------------|------------|
| D1 | 存储介质 | **globalState** | SecretStorage / 混合双层 | cookie（敏感度 ≥ token，生命周期更长）已在 globalState；SecretStorage 不跨窗口实时同步，会破坏「非 owner 窗口也能用 lastToken」这一硬需求 |
| D2 | 键结构 | **`dsh.lastLaunchToken@host:port`，值为裸 string** | 值带 `{token,port,savedAt}` 对象 | 与 cookieStore 严格同构 → harness 可直接复制；将来加元数据换键名 `…v2@…` 即可无痛迁移 |
| D3 | 阶梯插入位置 | **`doStart` 内 `dsh-unauthenticated` 分支，cookie 之后、弹窗之前**（主流程 + 崩溃自愈各一处） | 在 provider/extension 各 UI 入口分别实现 | 用户权威要求「统一到公共位置」；且弹窗 retry 的 `continue` 天然重走完整阶梯，零额外代码 |
| D4 | `owned` 语义 | lastToken 命中 → **`enterReady(false)`**（复用外来实例） | `enterReady(true)` | 宿主重启后 `this.child === null`，插件已失去进程引用；若谎报 owned=true，`stop()` 会去 kill 一个 null 子进程 → 用户点 Stop 服务不停 |
| D5 | 是否写回 `dsh.externalToken` | **绝不写**（不调 `onPersistExternalToken`） | 写回以便下次首探即命中 | externalToken 是用户级设置 + 用户显式意图；dsh 重启后必过期，写回会复现 v0.3.30 的「误判 foreign → 静默换端口」线上事故 |
| D6 | 新增开关 | **新增 `dsh.rememberLaunchToken`，默认 `true`** | 纯内部存储无开关 | 这是**新增**的凭据明文落盘行为（globalState 是明文 SQLite），需要一个逃生阀；成本仅一个 boolean |
| D7 | 失效清除时机 | **仅在 ladder 探测证明失效时清**；`stopOwned` / `handleUnexpectedExit` / 健康探测失联**不清**（Phase 1） | 服务停止即清 | 停止路径存在「kill 失败但进程仍活」与「瞬时探测超时」两类误判；过早清除会丢掉仍然有效的凭据 |
| D8 | 端口持久化 | **本次不做** | 额外持久化 fallback 端口 | 键已含端口、同会话内自洽；用户场景（3080 原服务存活）不涉及 fallback；且 fallback 的既定语义就是「仅本次会话，重启恢复配置端口」 |
| D9 | 健康探测自动回连 | **不在本次范围** | 顺带实现 | 属独立特性（需退避/防抖/可见状态）；宿主重启场景根本不经过健康探测（定时器随旧宿主消失） |
| D10 | 防死循环 | **两层**：失败即 `forgetLastToken()` + 会话级 `lastTokenTried: Set<string>` | 再加轮数计数常量 | 两层已充分（clear 失败时 Set 仍拦截同 token 重试）；少一个概念少一处出错 |
| D11 | i18n 运行时文案 | **无需新增键**；仅新增 1 个**静态**设置描述键（en+zh 各一） | 新增弹窗文案 | 阶梯全程静默（只写 OutputChannel 日志，沿用现有中文硬编码惯例）；弹窗四按钮与文案不变 |

### 0.3 正向副作用（值得写进 CHANGELOG）

1. **自愈闭环**：lastToken 命中 → `ensureProxy()` 做令牌交换 → 现有逻辑（`manager.ts:1613-1616`）会把换到的会话 cookie 重新持久化 → **下次宿主重启走更快的 cookie 路径**，lastToken 退居兜底。
2. **多窗口冷启动竞态加速**：赢家窗口 spawn 后立即写 lastToken，输家窗口崩溃自愈时即使 cookie 尚未发布（现有 `COOKIE_REUSE_GRACE_ATTEMPTS=3 × 1s` 宽限窗口存在的原因）也能凭 lastToken 立刻复用，最坏情况省掉约 3 秒。

---

## 1. 根因确认（已核对代码，与任务背景一致）

宿主被内存回收 → 无 `deactivate`（`releaseOnExit` 未执行）→ 新宿主 `ServiceManager` 全新构造：

| 状态 | 宿主重启后的值 | 后果 |
|------|----------------|------|
| `authToken`（`manager.ts:370`） | `null`（纯内存，从未持久化） | 首探退化为裸探测 |
| `sessionCookie`（`manager.ts:375`） | `null`（内存），存储里的 cookie 可能仍在 | 若 cookie 有效则本可复用 |
| `child` | `null` | 失去对 detached 子进程的引用（`process.ts:600+`，POSIX `detached: true`）→ 进程仍活 |
| `ownerStore` 里的 ownerPid | **仍在**（未走 deactivate 清理） | 见 §3.5，行为正确 |
| `usersStore` 里的旧宿主 pid | **仍在**（死条目） | 由 `pruneDeadUsers()` 的 `ext.isAlive()` 过滤自愈 |

而 dsh 侧：launch token 每进程随机生成、**不落盘**（`detect.ts:107-113` 注释已明确记载此事实），只打印在 stdout 启动行 → 全仓唯一捕获点 `extractAuthToken()`（`manager.ts:74-83`）→ `manager.ts:1110-1113` 存入内存 → **随宿主消亡**。

缺口即：没有任何位置持久化「最后一次启动成功的 launch token」。

---

## 2. 统一凭据阶梯（核心设计）

### 2.1 状态机（改动后）

```
ensureRunning() / restart()
        │
        ▼
   doStart(portFallbackRounds=0)
        │
   [S0] conflictAbandoned 短路守卫（host:port 匹配）→ idle，return    ← 不变
        │
        ▼  for(;;)  ← 弹窗 retry 的 continue 回到这里，天然重走完整阶梯
   [S1] 探测：token = authToken ?? opts.externalToken ?? undefined    ← 不变（保住 externalToken 优先级）
        │
        ├─ 'dsh'                    → 复用（authToken=externalToken）→ enterReady(false)   ← 不变，不进阶梯
        ├─ 'down'                   → break → 自启子进程                                    ← 不变，不进阶梯
        ├─ 'foreign'                → break → 换端口 / err.portOccupied                     ← 不变，不进阶梯
        │                              （非 dsh 程序，token/cookie 均无意义，绝不跑阶梯）
        └─ 'dsh-unauthenticated'    → 进入【凭据阶梯 attemptReuseLadder】
                    │
                    ├─ (a) tryReuseWithCookie()          ← 现状已有（manager.ts:1244-1277）
                    │       cookie-only 探测：probeService(h,p,t, undefined, cookie)
                    │       命中 → sessionCookie=cookie, authToken=null, ensureProxy, enterReady(false), return
                    │       未命中 → forgetSessionCookie(), 继续 (b)
                    │
                    ├─ (b) tryReuseWithLastToken()       ← 【新增】用户诉求 ②
                    │       带 token 探测：probeService(h,p,t, token)     （不传 cookie）
                    │       命中 → authToken=token, sessionCookie=null, ensureProxy,
                    │              enterReady(false), rememberLastToken(token)（幂等）, return
                    │       未命中 → forgetLastToken(), 继续 (c)
                    │       不可用（未注入/开关关/无记录/本会话已试过/等于 authToken）→ 直接继续 (c)
                    │
                    └─ (c) if (opts.autoStart) resolvePortConflict()      ← 现状已有（manager.ts:1312-1356）
                            'token'      → 验证 → 命中：authToken=t, enterReady(false),
                                                    rememberLastToken(t) ← 【新增】
                                                    onPersistExternalToken(t)  ← 不变
                                          未命中：tokenAttemptFailed=true 重弹
                            'retry'      → outcome:'retry' → continue 回 [S1]（重走 a→b→c 完整阶梯）
                            'other-port' → outcome:'fallback' → findFreePort → 自启
                            'cancel'     → conflictAbandoned={host,port} → idle（不变）
```

崩溃自愈路径（`manager.ts:1178-1200`）同构，唯一差别是 (a) 用带宽限重试的 `tryReuseWithCookieGrace()`，且 (b) **嵌进宽限循环内**（见 §4.3）。

### 2.2 为什么这个位置是正确的（论证）

1. **满足「cookie 严格先于 lastToken」**：(a) 在 (b) 之前，顺序由代码结构而非标志位保证。
2. **满足「retry 重走完整循环」**：`resolvePortConflict` 返回 `'retry'` → 主流程 `continue`（`manager.ts:977`）/ 自愈路径 `return this.doStart(portFallbackRounds)`（`manager.ts:1193`）→ 都回到 [S1]，重新执行 (a)(b)(c)。**无需为 retry 写任何新代码**。
3. **不改变 other-port / cancel 语义**：阶梯只在 `'retry'` 之前插入，两个决策的返回路径与副作用完全不动。
4. **不改变 externalToken 优先级**：[S1] 的探测令牌表达式 `authToken ?? opts.externalToken ?? undefined` 一字不改；externalToken 有效时 [S1] 直接命中 `'dsh'`，阶梯根本不执行。
5. **不在 UI 层重复实现**：见 §5 入口矩阵。

### 2.3 「凭据可信度优先级」vs「尝试顺序」——两个概念必须分清

| 概念 | 序 | 由谁决定 |
|------|-----|----------|
| **可信度优先级**（谁能定义连接身份） | `authToken`(内存/本轮已验证) > `opts.externalToken`(用户显式配置) > `lastToken`(自动记忆) ≈ `sessionCookie`(自动记忆) | 安全语义，写死在 [S1] 表达式里 |
| **自动重试尝试顺序** | `sessionCookie` → `lastToken` | **用户指定的产品语义**，写在阶梯 (a)(b) 的调用顺序里 |

实现者常见错误：把「cookie 先试」误读为「cookie 优先级高于 token」，进而改动 [S1] 表达式。**明令禁止改动 [S1]**。

---

## 3. 持久化设计

### 3.1 存储选型：globalState（D1）

**论证（三个维度权衡）**

| 维度 | globalState | SecretStorage |
|------|-------------|---------------|
| 跨窗口共享 | ✅ user-level，已被 cookieStore/ownerStore/usersStore 三处生产验证（`extension.ts:367` 注释明确「跨窗口共享；workspaceState 不跨窗口，不满足复用要求」） | ❌ 不保证跨窗口实时可见 → **直接违反需求「非 owner 窗口也应能用 lastToken 连上已有实例」** |
| 凭据安全 | ⚠️ 明文，落 `~/Library/Application Support/Code/User/globalStorage/<publisher>.<name>/state.vscdb`（SQLite） | ✅ OS keychain |
| 与现有代码一致性 | ✅ 与 `SessionCookieStore` 逐行同构，harness 可复制粘贴 | ❌ 全仓零使用（已 grep 确认 `src/` `test/` 无任何 `secrets`/`SecretStorage` 引用），需新建装配 + 全异步改造 + 新测试基建 |

**安全等价性论证（这是选 globalState 的决定性理由）**：

- 已落 globalState 的 `dsh-auth-*` 会话 cookie 是**已认证的会话凭据**，可直接调用全部 API；且由机器级持久 secret（`~/.dsh/.credentials.yaml`）签名，**跨 dsh 重启、跨实例长期有效**（`manager.ts:190-195` 注释记载）。
- launch token 是**进程级**凭据：dsh 进程退出即永久失效，泄漏窗口 = 进程存活期。
- 且 `config.ts` 的 `isLoopbackHost` + `normalizeConfig` 强制 host 只能是回环地址（越界回退默认），token 的攻击面仅限本机 loopback。
- 结论：**token 敏感度 ≤ 已在明文存储的 cookie**。把 token 放 keychain 而 cookie 留明文，不提升实际安全水位，只增加不一致性。

**否决的混合方案**（SecretStorage 优先 + globalState 兜底）：引入两套写入/清除/失败降级路径与跨窗口不一致的排障地狱，收益为零。

**长期建议（超出本仓范围，仅记录）**：真正的根治是让 dsh CLI 侧把 launch token 落到 `~/.dsh/`（例如 `~/.dsh/web-<port>.token`），插件读文件即可。当前 dsh 明确不落盘，插件侧持久化是唯一可行路径。

### 3.2 接口签名草稿

```ts
// src/service/manager.ts —— 紧随 SessionCookieStore（约 201 行后）新增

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
```

```ts
// ManagerDeps（manager.ts:103-193）新增一项，紧随 cookieStore
  /**
   * 「最后一次启动令牌」持久化存取（宿主被回收重启后的自动重连凭据；缺省不注入 →
   * 不记录、不自动重试，行为与旧版一致）。
   */
  lastTokenStore?: LastTokenStore;

// ManagerOptions（manager.ts:32-57）新增一项
  /**
   * 是否记住并自动重试「最后一次启动令牌」（对应设置 dsh.rememberLaunchToken）。
   * 缺省（undefined）视为启用；显式 false 时不写、不读，并清除该 host:port 的既有记录。
   */
  rememberLaunchToken?: boolean;
```

```ts
// ServiceManager 私有成员（字段区 manager.ts:370-392 附近）
  /** 本次会话已自动尝试过的 lastToken 值（防「存储清除失败 → 同 token 反复自动重试」死循环） */
  private lastTokenTried = new Set<string>();

// 私有方法（放在 tryReuseWithCookie / persistSessionCookie 邻近，保持「凭据相关方法聚在一起」）
  /** lastToken 记忆是否启用（缺省启用；显式 false 关闭） */
  private lastTokenEnabled(): boolean;

  /**
   * 以持久化的「最后一次启动令牌」自动重试一次（阶梯 (b)：cookie 复用落空后、弹窗之前）。
   * 命中（303 令牌交换）→ 与 resolvePortConflict 的 'token' 成功分支完全同构：
   * authToken=token、sessionCookie=null、ensureProxy、enterReady(false)，并幂等重写记录；
   * 未命中 → forgetLastToken() 后返回 false（调用方继续走弹窗决策）。
   * **绝不调用 onPersistExternalToken**（不污染用户设置）。
   */
  private async tryReuseWithLastToken(): Promise<boolean>;

  /** 记录「最后一次启动/复用成功的令牌」（幂等：值未变则跳过写盘；尽力而为，绝不上抛） */
  private async rememberLastToken(token: string): Promise<void>;

  /** 清除记录的令牌（仅在探测证明其对该 host:port 失效时调用） */
  private async forgetLastToken(): Promise<void>;
```

### 3.3 写入时机矩阵

| 位置 | 触发条件 | 是否写 lastToken | 理由 |
|------|----------|------------------|------|
| `manager.ts:1110-1113` stdout 捕获 | `extractAuthToken` 命中且与 `authToken` 不同 | **✅ 写**（`void rememberLastToken(token)`，不 await，不阻塞 stdout 回调） | dsh 已打印启动行 = 已绑定端口并监听，token 此刻即有效。覆盖「捕获后、就绪前宿主又被回收」的窗口 |
| `manager.ts:1217-1223` 等待循环 `result==='dsh'` | 自启实例就绪，`enterReady(true, child.pid)` 之前 | **✅ 写**（`if (this.authToken) await rememberLastToken(this.authToken)`） | 语义精确的「最后一次启动 dsh web **成功**时的 token」；与上一行幂等去重，通常不产生第二次 IO |
| `manager.ts:1331-1342` 弹窗 `'token'` 验证有效 | 用户输入令牌探测命中 | **✅ 写**（紧随 `enterReady(false)`；`onPersistExternalToken` 照旧调用，两者互不替代） | 已验证有效，下次宿主重启应能自动复用 |
| `tryReuseWithLastToken()` 命中 | 阶梯 (b) 成功 | **✅ 幂等重写** | 保证记录存在（防御此前 clear 成功但实际未落盘的边缘情况）；值相同则被幂等短路 |
| `tryReuseWithCookie()` 命中（`manager.ts:1272-1276`） | cookie 复用成功 | **❌ 不写、也不清** | 此路径无 token；且服务活着 → 存储里的 lastToken 可能仍属同一进程，清了是净损失 |
| `manager.ts:952-958` `[S1]` 命中 `'dsh'` 复用外部实例 | externalToken 有效 | **❌ 不写** | externalToken 本身已持久化且优先级更高，写 lastToken 只制造两份同源数据 |
| 换端口 fallback 后自启成功 | `opts.port` 已被改为 fallback 值 | **✅ 写**（自动，因为所有存储调用都用 `this.opts.port`） | 键为 `host:<fallback>`，见 §6 |

**幂等实现要点**：`rememberLastToken` 内部先与「本进程上次写入值」的内存镜像比较，相同则直接 return（避免 stdout 捕获 + 就绪两处各写一次盘）。镜像字段可与 `lastTokenTried` 合并为一个 `private lastTokenSaved: string | null`。

### 3.4 清除时机矩阵（D7）

| 位置 | 是否清 lastToken | 论证 |
|------|------------------|------|
| **`tryReuseWithLastToken()` 探测未命中** | **✅ 清**（唯一必需清除点） | 与 `tryReuseWithCookie` 的 `forgetSessionCookie()`（`manager.ts:1268`）完全同构：「持久化凭据只在验证有效时保留」。这是**唯一**能确证「该 token 对该 host:port 上的服务无效」的位置 |
| `stopOwned()`（`manager.ts:891-911`，清 authToken/sessionCookie） | **❌ 不清** | `stopChild` 可能失败（EPERM / 进程已脱管）→ 进程仍活、token 仍有效。清了会让紧随的 `restart() → doStart` 丢掉可用凭据 |
| `handleUnexpectedExit()`（`manager.ts:1534-1546`） | **❌ 不清** | 同上；且该路径后端口上可能是**另一个**残留实例（`manager.ts:1168` 注释已指出），判定交给下次阶梯探测 |
| 健康探测失联（`manager.ts:1548-1575`，此处清 cookie） | **❌ Phase 1 不清**；Phase 2 可选做对称清除 | 探测返回 `'down'` 可能只是瞬时超时 → 误删有效凭据。**Phase 2 精确规则**（若采纳）：仅当「本次健康探测携带了 `authToken`」且「`authToken` === 存储中的 lastToken」时才清 —— 与 cookie 分支 `if (!this.child && this.sessionCookie !== null)` 的守卫结构对称 |
| `detachReused()`（`manager.ts:567-575`） | **❌ 不清** | 该方法注释已定调：「持久化凭据（Cookie / owner 记录）保留——实例仍在运行，凭据下次启动验证后仍可复用」。lastToken 归入同一类 |
| `handoverOwned()`（`manager.ts:672-687`） | **❌ 不清** | 移交语义 = 服务继续给其他窗口用 → 凭据必须保留，否则其他窗口失去自动重连能力 |
| `reconfigure()` 目标变更（`manager.ts:1672` 附近，清 conflictAbandoned） | **⚠️ Phase 2 可选**：清旧键 | 键含 host:port，变更后旧键**不会被误读**（无正确性风险）；清除纯属卫生（防 globalState 键堆积）。注意 cookie 键已有同样的堆积债务，本次不单独为 token 破例 |
| `rememberLaunchToken=false`（开关关闭） | **✅ 清**（在 `tryReuseWithLastToken` 的开关判定分支内执行一次 clear，或在 extension 装配层于设置变更时清） | 避免「用户关了开关但旧凭据仍在被使用」的困惑。推荐放 manager 侧（`lastTokenEnabled()===false` 且探测到存储有值时 clear 一次并记日志），保持 manager 自洽、不依赖 extension 层时序 |

### 3.5 与 `dsh.externalToken` 的优先级关系（D5，硬约束）

```
读取侧（探测凭据选择）：
  [S1] authToken ?? opts.externalToken ?? undefined      ← 一字不改
  阶梯 (a) sessionCookie（来自存储）
  阶梯 (b) lastToken（来自存储）                          ← 只在 (a) 落空后
  ⇒ externalToken 永远先于 lastToken 被使用；lastToken 永不参与 [S1]

写入侧（严格单向隔离）：
  lastToken 命中 ──/──> onPersistExternalToken   【禁止】
  用户输入 token 命中 ──> onPersistExternalToken  【保持现状】+ rememberLastToken 【新增】
  ⇒ lastToken 是 externalToken 的下游兜底，绝不反向污染
```

**必须有的测试断言**（见 §8 用例 B11）：lastToken 自动重连成功后 `h.persistTokenCalls` 为 `[]`。

**与 `reconfigure` 的交互核查（已验证无风险）**：`reconfigure` 的 `tokenChanged` 判据是 `this.opts.externalToken !== opts.externalToken`（`manager.ts:1663`）。lastToken 命中只改 `this.authToken`、**不改 `this.opts.externalToken`** → 用户改任意无关设置触发 `onConfigChanged → reconfigure` 时 `tokenChanged=false`，不会把 `authToken` 重置为 `externalToken ?? null`，当前连接不受影响。✅

**`owned=false` 的下游影响核查（D4，已验证行为正确）**：lastToken 命中后 `enterReady(false)` → 快照 `owned=false` → `stopServiceCmd`（`extension.ts:689-712`）走 `stopSharedService()` → 读 `ownerStore`，而宿主重启未清 owner 记录 → 弹「仅断开本窗口 / 强制停止服务 / 取消」。pid 正是自己那个仍存活的 detached 子进程 → 用户选「强制停止」→ `ext.stop(pid)` 真的杀掉它。**这正是用户期望的语义**，无需改动。随后 `clearOwnerPidIfMine(pid)`（`manager.ts:644`）比较的是 dsh 进程 pid（非宿主 pid）→ 清理成功。旧宿主 pid 在 `usersStore` 里的死条目由 `pruneDeadUsers()` 的 `ext.isAlive()` 过滤自愈（`manager.ts:1483-1512`）。

> ⚠️ **反模式警示**：不要为了「让 Stop 直接生效」把 lastToken 命中改成 `enterReady(true)`。`owned=true` + `this.child===null` 会让 `stop()` 走 `stopOwned()` 的 `if (!this.child)` 早退分支（`manager.ts:895-898`）→ 只置 idle、**不杀进程** → 用户点 Stop 后服务照跑，且 owner 记录残留。

---

## 4. 两段式重试的接入点与状态机改动

### 4.1 `tryReuseWithLastToken()` 实现骨架（伪代码，非现有代码）

```
private async tryReuseWithLastToken(): Promise<boolean> {
  const store = this.deps.lastTokenStore;
  if (!this.lastTokenEnabled()) {
    // 开关关闭：若存储仍有记录则清一次（避免「关了但旧凭据仍在」），随后不可用
    if (store) { /* try { await store.clear(h,p) } catch {} + 日志（仅首次，用布尔去重防刷屏） */ }
    return false;
  }
  if (!store) return false;                                  // 旧装配：行为与今天一致

  let token: string | null = null;
  try { token = await store.load(this.opts.host, this.opts.port); }
  catch (err) { this.deps.log(`[process] 读取持久化启动令牌失败: ${String(err)}`); return false; }

  if (!token || token.trim() === '') {
    this.deps.log(`[process] 无持久化启动令牌（${h}:${p}），自动令牌重试不可用`);
    return false;
  }
  if (this.lastTokenTried.has(token)) {
    this.deps.log('[process] 该启动令牌本会话已自动尝试过，跳过（防重复重试）');
    return false;                                            // 护栏②：不清存储，直接落弹窗
  }
  if (token === this.authToken) return false;                 // [S1] 已带它探过且失败，再试必然失败
  this.lastTokenTried.add(token);

  // 决策链日志：只记「有/无」与长度，绝不记令牌值
  this.deps.log(`[process] 读取持久化启动令牌（${h}:${p}）：命中（长度 ${token.length}），尝试自动重连`);

  const result = await this.deps.probeService(this.opts.host, this.opts.port, this.opts.timeoutMs, token);
  this.deps.log(`[process] 以持久化启动令牌探测 ${h}:${p} → ${result}`);
  if (this.stopRequested) return false;                       // 探测期间被叫停：不覆盖 stop 语义

  if (result !== 'dsh') {
    this.deps.log('[process] 持久化启动令牌已失效（探测未命中），清除后继续');
    await this.forgetLastToken();                             // 护栏①：清存储 → retry 后 load 为 null
    return false;
  }

  // —— 命中：与 resolvePortConflict 的 'token' 成功分支（manager.ts:1330-1336）逐行同构 ——
  this.authToken = token;
  this.sessionCookie = null;
  await this.ensureProxy();                                   // 令牌交换；顺带重新持久化会话 cookie（自愈闭环）
  await this.enterReady(false);                               // owned=false：宿主重启后已失去子进程引用
  await this.rememberLastToken(token);                        // 幂等重写
  this.deps.log(`[process] 以持久化启动令牌自动重连 ${h}:${p} 上仍在运行的 dsh 实例（宿主重启恢复）`);
  return true;
  // 注意：绝不 await this.deps.onPersistExternalToken?.(token)  ← D5 硬约束
}
```

`rememberLastToken` / `forgetLastToken` 逐行仿 `persistSessionCookie`（`manager.ts:1363-1372`）/ `forgetSessionCookie`（`manager.ts:1375-1384`）：`if (!store) return;` + `try/catch` + 只记日志。

> 🚨 **最易踩的实现坑（R5）**：`rememberLastToken` 在 stdout 回调里以 `void` 调用，若内部漏了 `try/catch`，globalState 写入被拒（deactivate 期间已知会发生，见 `manager.ts:1483` 注释）会产生 **unhandled rejection**，扩展宿主直接报错。必须与 `persistSessionCookie` 一样吞异常。

### 4.2 主流程接入（`manager.ts:960-981`，`dsh-unauthenticated` 分支）

在 `if (await this.tryReuseWithCookie()) return this.getSnapshot();` + 其后的 `stopRequested` 检查（第 966-967 行）**之后**、`if (this.opts.autoStart) {`（第 970 行）**之前**插入两行：

```
if (await this.tryReuseWithLastToken()) return this.getSnapshot();
if (this.stopRequested) return this.getSnapshot();   // 令牌探测期间被叫停
```

并把第 962-963 行的中文注释从「先尝试用持久化会话 Cookie 复用；复用落空则进入强制三选一决策」改为「按 **cookie → 最后一次启动令牌 → 强制决策** 的固定阶梯依次尝试」。**逻辑其余部分不动**。

### 4.3 崩溃自愈路径接入（`manager.ts:1178-1196`）

推荐把 (b) **嵌进 `tryReuseWithCookieGrace()` 的宽限循环内**（`manager.ts:1286-1296`），而不是串在 grace 之后：

```
for (attempt = 1..COOKIE_REUSE_GRACE_ATTEMPTS) {
  if (await this.tryReuseWithCookie()) return true;            // 不变：cookie 严格先
  if (await this.tryReuseWithLastToken()) return true;         // 【新增】同轮紧随，且自带「只试一次」守卫
  if (this.stopRequested) return false;                        // 不变
  if (attempt < N && delay > 0) await sleep(delay);            // 不变
}
```

**理由**：串在 grace 之后会让 lastToken 白等最多 `3 × 1s = 3s`（`COOKIE_REUSE_GRACE_DELAY_MS`）；嵌进循环内既**严格保持用户要求的「cookie 先」顺序**（同一轮内 cookie 在前），又在第一轮就能用上 lastToken。重复调用无害：`lastTokenTried` Set 保证同一个 token 值在整轮宽限里只真正探测一次，后两次立即 `return false`。

`manager.ts:1184-1185` 的调用点因此**无需改动**（`tryReuseWithCookieGrace()` 已含 (b)）；只需更新第 1179-1183 行注释说明阶梯已内含令牌重试。

### 4.4 防死循环（D10，两层护栏 + 终止性证明）

| 护栏 | 机制 | 覆盖的失效模式 |
|------|------|----------------|
| ① 失败即清 | `result !== 'dsh'` → `forgetLastToken()` → 存储变 null | 正常路径：弹窗 retry → `continue` → [S1] → 阶梯 (a) cookie 已清、(b) load 为 null → **立即弹窗**，不再自动重试 |
| ② 会话级去重 | `lastTokenTried: Set<string>`，`clearConflictAbandoned()` / `restart()` 时清空 | 护栏①失效时（globalState 写入被拒 → clear 未落盘 → load 仍返回旧 token）：Set 拦住同 token 的第二次自动尝试 → 落弹窗 |

**终止性论证**：设某次 `doStart` 内阶梯 (b) 对同一 token 值最多执行 1 次有效探测（护栏②）。弹窗 `'retry'` 每轮回到 [S1]，(b) 要么命中（→ `return`，流程终止），要么因护栏①/② 立即 `return false`（→ (c) 弹窗，等用户下一次输入）。用户不点 retry 则流程停在弹窗（阻塞在 `await ask(...)`，无 CPU 消耗）。**不存在自动执行的无界循环**。

`lastTokenTried` 的清空时机刻意**不含 `doStart` 入口**：`doStart` 会被递归调用（`--no-open` 兜底重启 `manager.ts:1163`、换端口重启 `manager.ts:1206`），入口清空会让同一 token 在递归层级间被反复尝试。

### 4.5 与 `isCancelled` / `stopRequested` / `conflictAbandoned` 的交互

| 机制 | 交互规则 |
|------|----------|
| `stopRequested` | ① `tryReuseWithLastToken` 内在探测**返回后**检查一次 → `return false`（不落任何回退、不覆盖 `stop()` 已设的 idle）；② 两个接入点各在调用后补一次 `if (this.stopRequested) return this.getSnapshot();`（与 cookie 分支完全对称，`manager.ts:967` / `1185` 已有先例） |
| `PortConflictInfo.isCancelled`（`manager.ts:90-94`） | **不变**。它只服务于 `askPortConflict` 回调内部（extension 侧用它停止重弹，`extension.ts:519/528/540`）；阶梯 (b) 在弹窗**之前**执行，与该回调无交集 |
| `conflictAbandoned`（`manager.ts:392`） | **不变，且是阶梯的前置闸门**：[S0] 短路守卫在 `set({state:'detecting'})` 之前 `return`（`manager.ts:932-941`）→ cancel 之后连**探测都不会发生**，(b) 自然不执行。恢复入口仍是 `clearConflictAbandoned()`（面板 reconnect / 错误页 retry）与 `restart()`；这两处**顺带清 `lastTokenTried`**（用户显式重连 → 给完整的自动重试机会） |
| `ensureRunning()` 幂等（`manager.ts:515-524`） | **不变**。`this.op` 并发共享；`state==='ready'` 短路。阶梯在 `doStart` 内，天然被这层幂等保护 |

---

## 5. 覆盖范围（入口矩阵）

| 入口 | 代码位置 | 收敛路径 | 是否天然覆盖 | 说明 |
|------|----------|----------|--------------|------|
| 面板打开（激活） | `provider.ts:107`（`onView:dsh.panel` → `resolveWebviewView`） | `ensureRunning()` → `doStart()` | ✅ | **这就是宿主重启后用户看到的主场景** |
| 面板「重新连接」reconnect | `provider.ts:155-171` | `clearConflictAbandoned()` + `ensureRunning()` | ✅ | 另一分支 `wasDetached && state==='ready'` → `ensureEmbed()` **不走 doStart、不跑阶梯** —— 正确：手动断开只是停了代理，服务仍 ready，无凭据问题 |
| 错误页 retry | `provider.ts:151-154` | `clearConflictAbandoned()` + `ensureRunning()` | ✅ | 同时清 `lastTokenTried`（§4.5） |
| 标题栏 `dsh.restart` | `extension.ts:784` → `manager.restart()`（`manager.ts:526-539`） | `stopOwned()` + `doStart()` | ✅ | `stopOwned` 清内存 `authToken/sessionCookie` 但**不清存储**（D7）→ 若 kill 失败进程仍活，阶梯能用 cookie/lastToken 连回去 |
| 面板内「重启服务」按钮 | `provider.ts:172-174` → `manager.restart()` | 同上 | ✅ | |
| 桥接重试 `dsh.bridge.retry` | `extension.ts:349`（`manager?.restart()`） | 同上 | ✅ | 顺带受益，无需改动 |
| 崩溃自愈（子进程 EADDRINUSE 等） | `manager.ts:1178-1196` | `tryReuseWithCookieGrace()`（内含 (b)） | ✅ | §4.3 |
| `reconfigure` 触发的重启 | `manager.ts:1674`（`if (this.child) return this.restart()`） | `restart()` → `doStart()` | ✅ | |
| **健康探测 30s 失联** | `manager.ts:1548-1575` | 无（只降级到 idle，不回连） | ❌ **本次不做** | 见下 |

**为什么健康探测自动回连不在本次范围（D9）**

1. **场景不相关**：宿主被回收重启后 manager 是全新实例，`healthTimer` 根本没启动过（`startHealthWatch` 只在 `enterReady` 里调）；用户的 3080 复现路径完全不经过健康探测。
2. **现状是有意设计**：失联即回 idle、由面板显示「已断开」+ 用户点 reconnect。改成自动回连需要退避/防抖/重试上限/用户可见状态（否则服务真死掉时会产生 spawn 风暴与端口漂移级联），属独立特性。
3. **本次唯一相关的可选改动**是 Phase 2 的「对称清除」（§3.4 表第 3 行），它只删凭据、不改状态流转，风险可控。

---

## 6. 端口一致性（D8）

**结论：Phase 1 不需要额外持久化端口。**

| 场景 | 键写入 | 键读取 | 结果 |
|------|--------|--------|------|
| **用户实际场景**：3080 上原 dsh 存活，宿主重启 | `…@127.0.0.1:3080`（自启就绪时写） | `…@127.0.0.1:3080`（`opts.port` = 配置的 3080） | ✅ 命中，自动重连 |
| 会话内 fallback：3080 被占 → 改用 3081 自启成功 | `…@127.0.0.1:3081`（所有存储调用都用 `this.opts.port`，此时已被改为 3081，见 `manager.ts:995`/`1204`） | 同会话内读 3081 | ✅ 自洽 |
| fallback 后宿主重启 | 存储里只有 `…@host:3081` | `opts.port` 恢复为配置的 **3080** → 读 `…@host:3080` | ⚠️ **读不到** → 落弹窗 |

**为什么接受第三行的缺口**

1. fallback 的既定语义就是「**仅本次会话**生效，不写配置，重启 VS Code 后恢复用户配置的端口」（`manager.ts:996-998` 注释 + 用户可见文案 `msg.portFallback`：「dsh.port 设置未更改，重启 VS Code 后恢复」）。持久化 fallback 端口会与该语义和用户预期直接冲突，还需要新的 UI 提示来解释「为什么插件连的不是我设的端口」。
2. 用户报告的复现场景（3080 原服务存活）不触发 fallback。
3. 即使触发，降级路径就是**今天的行为**（弹窗），不是回归。

**Phase 2 可选增强（记录，不在本次实现）**：键改为 `dsh.lastLaunchToken@host`，值为 `{ token, port, savedAt }`；读取时若 `port !== this.opts.port` 则**先按记录里的 port 探一次**，命中再提示用户「上次实际运行在 <port>」。同时 `savedAt` 可做 TTL（例如 7 天）顺带解决 §10 R3 的键堆积。**注意这需要一次键迁移**（旧键 `…@host:port` 读不到 → 首次升级后需重新自启一次才会写新键），可接受但要写进 CHANGELOG。

---

## 7. 配置项 / 开关 与多窗口协调

### 7.1 新增设置 `dsh.rememberLaunchToken`（D6）

```jsonc
// package.json → contributes.configuration.properties（紧随 dsh.externalToken）
"dsh.rememberLaunchToken": {
  "type": "boolean",
  "default": true,
  "markdownDescription": "%dsh.config.rememberLaunchToken%"
}
```

```jsonc
// package.nls.json
"dsh.config.rememberLaunchToken": "Remember the access token of the last successfully started `dsh web` instance (stored per host:port in VS Code's user-level global state) so the panel can automatically reconnect after the extension host is recycled or restarted. Turn this off to never write the token to disk; existing records are cleared."

// package.nls.zh-cn.json
"dsh.config.rememberLaunchToken": "记住最后一次成功启动的 dsh web 实例访问令牌（按 host:port 存放在 VS Code 用户级全局状态中），以便扩展宿主被回收/重启后自动重连仍在运行的服务。关闭后不再把令牌写入磁盘，并清除已有记录。"
```

`src/config.ts` 五处联动（`RawDshConfig` / `DshConfig` / `DEFAULTS` / `normalizeConfig` / `readConfig`），布尔缺省处理**仿 `autoStart`**（`config.ts:158`：`typeof raw.x === 'boolean' ? raw.x : DEFAULTS.x`，非法值回退默认且**不记 errors**，与 `config.ts:164` 注释的既有惯例一致）。

`src/extension.ts:61-75` 的 `toManagerOptions` 加一行 `rememberLaunchToken: config.rememberLaunchToken`。

**默认 true 的理由**：默认 false 等于这个 bug 没修。**提供开关的理由**：这是新增的凭据明文落盘行为，需要一个逃生阀；成本仅一个 boolean + 两条 nls。

### 7.2 多窗口 / 多宿主共存对读 lastToken 的影响

| 事实 | 对 lastToken 的影响 |
|------|---------------------|
| globalState 是 user-level、跨窗口共享（`extension.ts:367` 注释 + cookieStore/ownerStore/usersStore 三处生产验证） | ✅ **非 owner 窗口能读到 owner 窗口写的 lastToken** —— 这正是需求（「非 owner 窗口也应能用 lastToken 连上已有实例」） |
| 跨窗口 globalState 有**镜像同步延迟**（`manager.ts:151-158` / `EXIT_RECHECK_DELAY_MS=400` 的存在理由） | ⚠️ 赢家窗口刚写的 lastToken，输家窗口可能读不到 → 这正是 §4.3 把 (b) **嵌进宽限循环**而非串在其后的原因（3 轮 × 1s 的吸收窗口同样服务于 lastToken） |
| `ownerPid` / `users@host:port` 协调记录 | **不参与 lastToken 的任何读写判定**。lastToken 是**凭据**不是**所有权**；绝不能加「只有 owner 窗口才能读/写」的守卫（那会让复用窗口失去自动重连能力，直接违反需求） |
| 两个窗口同时自启（端口 fallback 到不同端口） | 各写各的键（`@host:3080` / `@host:3081`），无冲突 |
| 两个窗口争同一端口 | 只有一个能绑定成功 → 只有赢家会走到「就绪 → 写 lastToken」；输家崩溃自愈时读赢家的记录 → 复用（§0.3 副作用 2） |

---

## 8. 测试计划

### 8.1 `test/manager.test.ts` harness 改动（`test/manager.test.ts:56-179`）

```
interface Harness { … 新增：
  tokenJar: Map<string, string>;   // 内存 lastToken 存储（键 host:port；模拟 globalState 的 dsh.lastLaunchToken@…）
  lastTokenLoads: number;          // lastTokenStore.load 调用次数（断言宽限循环内的「只试一次」守卫）
}
```

`makeHarness` 默认注入（仿 `cookieStore` 的三行内存实现，`test/manager.test.ts:142-146`）：

```
lastTokenStore: {
  load: (host, port) => { h.lastTokenLoads += 1; return h.tokenJar.get(`${host}:${port}`) ?? null; },
  save: (host, port, token) => { h.tokenJar.set(`${host}:${port}`, token); },
  clear: (host, port) => { h.tokenJar.delete(`${host}:${port}`); },
},
```

**关键：不给默认 opts 加 `rememberLaunchToken`**。manager 侧用 `opts.rememberLaunchToken !== false` 判定启用（缺省启用）→ **现有 103 条用例零改动通过**（它们既不预置 `tokenJar`，`load` 返回 null → 阶梯 (b) 立即 `return false` → 行为与今天逐字节一致）。这是最重要的回归护栏，必须在实现后先跑一遍全量测试确认。

### 8.2 新增用例清单（20 条）

**A. 写入时机（6 条）**

| # | 用例 | 关键断言 |
|---|------|----------|
| A1 | 自启就绪后写入 lastToken | `h.tokenJar.get('127.0.0.1:3080') === <stdout 捕获的 token>`；`s.owned === true` |
| A2 | stdout 捕获即写（未就绪时也写） | `emitStdout('dsh web: http://127.0.0.1:3080/?token=T1')` 后、等待循环命中前，`tokenJar` 已有 `T1` |
| A3 | 幂等：捕获 + 就绪两处不重复写盘 | 用 `save` 计数器断言 `saves === 1`（同值去重生效） |
| A4 | 弹窗「输入令牌重试」验证有效 → 同时写 lastToken 与 externalToken | `tokenJar.get(…) === 'USER-TOKEN'` **且** `h.persistTokenCalls` 深等于 `['USER-TOKEN']`（现有行为不变） |
| A5 | cookie 复用成功 → **不写也不清** lastToken | 预置 `tokenJar.set('127.0.0.1:3080','OLD')` + `cookieJar.set(…,'dsh-auth-x=1')`，cookie 命中后 `tokenJar.get(…) === 'OLD'`（原值不动） |
| A6 | `[S1]` externalToken 复用成功 → **不写** lastToken | 预置 `tokenJar` 为空 + `opts.externalToken='EXT'` + probe `'dsh'` → `tokenJar.size === 0` |

**B. 自动重试（核心，8 条）**

| # | 用例 | 关键断言 |
|---|------|----------|
| B7 | **宿主重启主场景**：cookieJar 空 + tokenJar 有有效 token | probe 实现：裸探测 → `'dsh-unauthenticated'`，带 `token==='T1'` → `'dsh'`。断言 `s.state==='ready'`、`s.owned===false`、`s.url==='http://127.0.0.1:3080/?token=T1'`、`askCalls.length===0`（**不弹窗**）、`h.spawnCount===0`、`getTarget().port===3080`（**不换端口**）、`h.proxyCreations[0].token==='T1'` |
| B8 | lastToken 也失效 → 落回弹窗**恰好一次**、不循环 | 带 token 探测仍 `'dsh-unauthenticated'`，`askPortConflict` 返回 `{kind:'cancel'}`。断言 `askCalls.length===1`、`s.state==='idle'`、`tokenJar.has('127.0.0.1:3080')===false`（护栏①清除） |
| B9 | cookie 有效时**不试 lastToken**（顺序 cookie 先） | 预置两 jar 都有效；断言 `h.lastTokenLoads===0`、`h.probeTokens` 中不含 `'T1'`、`s.url` 不带 token（走 cookie 路径） |
| B10 | cookie 失效 + lastToken 有效 → ready，cookie 被清、token 保留 | 断言 `cookieJar.has(…)===false`（现有行为）、`tokenJar.get(…)==='T1'`（幂等重写）、`s.owned===false` |
| B11 | **lastToken 命中绝不写 externalToken 设置**（D5 硬断言） | `assert.deepEqual(h.persistTokenCalls, [])` |
| B12 | 弹窗 retry → 重走完整阶梯 | 变体 12a：retry 前不补 token → 第二次**立即**弹窗（`askCalls.length===2`，中间无额外 token 探测）；变体 12b：`askPortConflict` 第一次返回 `{kind:'retry'}` 前测试代码 `tokenJar.set('127.0.0.1:3080','T2')` 且 probe 对 `T2` 返回 `'dsh'` → 断言最终 `ready` 且 `url` 带 `T2`（**证明 retry 确实重走了 (b)**） |
| B13 | 崩溃自愈路径：lastToken 命中 | `emitExit(1)` + probe `'dsh-unauthenticated'` + `tokenJar` 有效 → 断言 `ready`、`owned===false`、`spawnCount===1`（不再 spawn）、`port===3080`（不换端口）、`askCalls.length===0`、`fallbackCalls.length===0` |
| B14 | 崩溃自愈宽限循环内 lastToken **只真探一次** | `cookieGraceDelayMs:1` + cookie 恒失效 + lastToken 恒失效；断言 `lastTokenLoads===3`（每轮读一次）但**带 token 的探测次数 === 1**（`lastTokenTried` 守卫生效），且 `askCalls.length===1` |

**C. 交互与守卫（6 条）**

| # | 用例 | 关键断言 |
|---|------|----------|
| C15 | cancel 后 `ensureRunning()` 不执行阶梯 | 仿现有 `test/manager.test.ts:1204-1229`；断言第二次调用 `probeCount` 不增、`h.lastTokenLoads===0`、`askCalls.length===1`、`states` 深等于 `['idle']` |
| C16 | `clearConflictAbandoned()` 后阶梯恢复执行 | 断言 `h.lastTokenLoads > 0` |
| C17 | other-port 决策 → 写的是**新端口键**、旧键不动 | 预置 `tokenJar.set('127.0.0.1:3080','OLD')`；决策 `{kind:'other-port'}` → fallback 3081 自启就绪；断言 `tokenJar.get('127.0.0.1:3081')===<新 token>` 且 `tokenJar.get('127.0.0.1:3080')==='OLD'` |
| C18 | `stopRequested` 打断阶梯 | 在 `probeService` 假实现里于带 token 探测时 `void h.manager.stop()`；断言最终 `state==='idle'`（**不是 failed**）、`spawnCount===0`、`owned===false` |
| C19 | 未注入 `lastTokenStore`（旧装配）→ 行为与今天一致 | `depsOpts` 显式 `lastTokenStore: undefined`；复刻一条现有 dsh-unauthenticated 用例，断言 `askCalls.length` / `states` / `port` 与改动前完全相同 |
| C20 | `lastTokenStore.load` / `save` / `clear` 抛异常 → 只记日志不中断 | 三个 store 方法都 `throw new Error('boom')`；断言流程仍到达弹窗或 ready，`ensureRunning()` 的 Promise **不 reject**（收集 `log` 输出断言含「失败」字样） |
| C21 | `rememberLaunchToken:false` → 不写、不读、清既有记录 | 自启就绪后 `tokenJar.size===0`；预置 `tokenJar` 有值 + probe `'dsh-unauthenticated'` → `h.lastTokenLoads===0`（不读）且 `tokenJar.has(…)===false`（被清）、仍弹窗 |

### 8.3 其他测试文件

- `test/config.test.ts`：仿 `test/config.test.ts:100-127` 的 v0.3.0 布尔设置模式，加 3 条 —— 缺省回退 `true`、合法 `false` 原样通过、非布尔值（`'yes'`/`null`）回退默认且 `errors` 为空。
- `test/package.test.ts`：仿 `test/package.test.ts:88-94` 加 1 条 —— `props['dsh.rememberLaunchToken'].default === true` 且 `type === 'boolean'`；并断言 `package.nls.json` 与 `package.nls.zh-cn.json` **都**含 `dsh.config.rememberLaunchToken`（CONTRIBUTING 的 en/zh 同步要求）。
- `test/i18n.test.ts`：**无需改动**（不新增运行时键）。若采纳 §8.4 的可选项，则加一条断言新 detail 文案含关键片段。

### 8.4 i18n 文案（D11）

| 项 | 是否新增 | 说明 |
|----|----------|------|
| `src/i18n.ts` en/zh 运行时键 | **不需要** | 阶梯全程静默无 UI；日志沿用 manager 内既有中文硬编码惯例（`this.deps.log('[process] …')`），不入 i18n |
| `package.nls.json` / `package.nls.zh-cn.json` | **需要，各 1 键** | `dsh.config.rememberLaunchToken`（§7.1）。两文件键数从 32 → 33，保持差集为空 |
| `msg.portConflictDetail`（`i18n.ts:48-49` en / `133-134` zh） | **可选，推荐** | 现文案解释三个按钮。建议补一句：「插件已自动尝试过持久化会话与上一次启动令牌，均未通过认证。」—— 否则用户会困惑「为什么点了重试还是这个窗」。改动仅字符串内容，已 grep 确认无测试断言其全文，风险为零。**若采纳，en/zh 必须同步改** |

---

## 9. 文件级改动清单（按依赖顺序）

> 顺序原则：类型定义 → manager 实现 → 扩展装配 → 配置/清单 → 测试 → 文档/版本。每阶段结束都应能独立通过 `npm run typecheck && npm test`。

### 阶段 1：类型与接口（纯声明，零行为变化）

| 文件:行 | 改什么 | 风险 |
|---------|--------|------|
| `src/service/manager.ts:201` 后 | 新增 `export interface LastTokenStore`（3 方法，与 `SessionCookieStore` 同构）+ §3.2 的中文注释块 | 无 |
| `src/service/manager.ts:32-57`（`ManagerOptions`） | 新增 `rememberLaunchToken?: boolean` | 无（可选字段） |
| `src/service/manager.ts:126` 后（`ManagerDeps`，紧随 `cookieStore?`） | 新增 `lastTokenStore?: LastTokenStore` | 无（可选字段） |
| `src/service/manager.ts:392` 后（私有字段区） | 新增 `private lastTokenTried = new Set<string>();` 与 `private lastTokenSaved: string \| null = null;`（幂等镜像） | 无 |

**回滚点 R1**：`git checkout src/service/manager.ts` —— 零影响（无任何调用方）。

### 阶段 2：写入路径（记录，但不使用）

| 文件:行 | 改什么 | 风险 |
|---------|--------|------|
| `src/service/manager.ts:1384` 后 | 新增 `rememberLastToken(token)` / `forgetLastToken()` / `lastTokenEnabled()`（逐行仿 `persistSessionCookie`/`forgetSessionCookie`，**必须 try/catch 吞异常**，见 R5） | 低 |
| `src/service/manager.ts:1112` 后（stdout 捕获，`this.authToken = token;` 之后） | 加 `void this.rememberLastToken(token);`（不 await：stdout 回调不得阻塞） | 低（`void` + 内部 catch） |
| `src/service/manager.ts:1221` 前（等待循环 `result==='dsh'`，`await this.ensureProxy()` 之后、`enterReady(true, child.pid)` 之前） | 加 `if (this.authToken) await this.rememberLastToken(this.authToken);` | 低 |
| `src/service/manager.ts:1334` 后（`resolvePortConflict` 的 `'token'` 成功分支，`enterReady(false)` 之后） | 加 `await this.rememberLastToken(decision.token);`（**放在 `onPersistExternalToken` 之前或之后均可，但两者都必须保留**） | 低 |

**回滚点 R2**：还原上述 4 处 → 只丢「记录」能力，连接行为与今天完全一致。此阶段结束时全量测试应**零失败**（无用例读 `tokenJar`）。

### 阶段 3：读取路径（阶梯 (b)，核心功能）

| 文件:行 | 改什么 | 风险 |
|---------|--------|------|
| `src/service/manager.ts:1277` 后（紧随 `tryReuseWithCookie`） | 新增 `private async tryReuseWithLastToken(): Promise<boolean>`（§4.1 骨架） | **中** —— 本方案的核心；误加 `onPersistExternalToken` 调用会污染用户设置 |
| `src/service/manager.ts:967` 后 / `970` 前（主流程 `dsh-unauthenticated` 分支） | 插入 2 行：`if (await this.tryReuseWithLastToken()) return this.getSnapshot();` + `if (this.stopRequested) return this.getSnapshot();` | **中** —— 插错位置（例如插到 `if (this.opts.autoStart)` 之内）会让 `autoStart=false` 时失去自动重连 |
| `src/service/manager.ts:962-963` | 更新中文注释为「cookie → 最后一次启动令牌 → 强制决策」阶梯 | 无 |
| `src/service/manager.ts:1289` 后（`tryReuseWithCookieGrace` 宽限循环内，`tryReuseWithCookie()` 之后、`stopRequested` 检查之前） | 插入 `if (await this.tryReuseWithLastToken()) return true;` | **中** —— 崩溃自愈路径 |
| `src/service/manager.ts:1179-1183` | 更新注释说明 grace 已内含令牌重试 | 无 |
| `src/service/manager.ts:541-544`（`clearConflictAbandoned`） | 加 `this.lastTokenTried.clear();` | 低 |
| `src/service/manager.ts:529` 后（`restart()`，`conflictAbandoned = null` 附近） | 加 `this.lastTokenTried.clear();` | 低 |

**回滚点 R3**：还原本阶段 7 处 → 恢复今天的行为（阶段 2 的记录仍在写，只是没人读，无害）。

**此阶段结束后立即跑 `npm test` 全量** —— 现有 103 条用例必须零失败（§8.1 论证过为什么它们不受影响）。这是本方案最重要的验证节点。

### 阶段 4：配置开关与清单

| 文件:行 | 改什么 | 风险 |
|---------|--------|------|
| `src/config.ts`（`RawDshConfig` ~11-70 / `DshConfig` / `DEFAULTS` ~93-107 / `normalizeConfig` ~158-232 / `readConfig` ~237-256） | 五处加 `rememberLaunchToken`，布尔缺省仿 `autoStart`（`config.ts:158`） | 低 |
| `src/extension.ts:61-75`（`toManagerOptions`） | 加 `rememberLaunchToken: config.rememberLaunchToken` | 低 |
| `src/extension.ts:380` 后（紧随 `cookieStore` 定义） | 新增 `const lastTokenKey = (host, port) => \`dsh.lastLaunchToken@${host}:${port}\`;` + `const lastTokenStore: LastTokenStore = { load/save/clear → context.globalState }`，注释说明明文落盘与开关语义 | 低 |
| `src/extension.ts:433-435`（`new ServiceManager(…, { cookieStore, ownerStore, usersStore, …})`） | 加 `lastTokenStore,` | 低 |
| `src/extension.ts` import 段 | 类型导入加 `LastTokenStore` | 低（漏了 typecheck 会报） |
| `package.json` → `contributes.configuration.properties`（紧随 `dsh.externalToken`） | 加 `dsh.rememberLaunchToken` | 低 |
| `package.nls.json` / `package.nls.zh-cn.json` | 各加 `dsh.config.rememberLaunchToken`（§7.1） | 低 —— **两文件必须同步**，否则键集不一致 |
| `src/extension.ts:514-558`（`askPortConflict`） | **逻辑不改**；仅当采纳 §8.4 可选项时改 `t('msg.portConflictDetail')` 的文案来源（`i18n.ts` en/zh 同步） | 低 |

**回滚点 R4**：本阶段可整体还原；注意若同时改了版本号，回滚需一并还原（见阶段 6）。

### 阶段 5：测试

| 文件 | 改什么 |
|------|--------|
| `test/manager.test.ts:56-179` | Harness 加 `tokenJar` / `lastTokenLoads`；`makeHarness` 默认注入 `lastTokenStore`（**不动默认 opts**） |
| `test/manager.test.ts` 尾部 | 新增 §8.2 的 21 条用例（A1-A6 / B7-B14 / C15-C21） |
| `test/config.test.ts` | 新增 3 条（缺省 / 合法 / 非法回退） |
| `test/package.test.ts` | 新增 1-2 条（设置存在性 + nls en/zh 双键） |

### 阶段 6：文档与版本（发布前）

| 文件 | 改什么 | 风险 |
|------|--------|------|
| `CHANGELOG.md` 顶部 | 新增 `## [0.3.34]` 条目，中文，仿现有格式（`### 修复` / `### 新增` / `### 测试`），说明宿主重启自动重连 + 新设置 + §0.3 两个正向副作用 | 无 |
| `README.md` / `README.zh.md` | 若设置项列表章节存在则补一行（CONTRIBUTING：README 是 en 主版、zh 镜像，两者都要改） | 低 |
| `package.json` `version` → `0.3.34` | | ⚠️ 见下 |
| `bridge-client/package.json` `version` → `0.3.34` | | ⚠️ **必须同步** |
| `bridge-client/lib/client.js:411` `const BRIDGE_VERSION = "0.3.33";` → `"0.3.34";` | | ⚠️ **必须同步** |

> 🚨 **版本三处联动是本仓的硬约束**：`test/package.test.ts:110-125` 断言 `bridge-client/package.json.version === package.json.version` **且** `client.js` 含 `const BRIDGE_VERSION = "<pkg.version>";` 且握手日志用该常量拼接。漏改任意一处 → `npm test` 直接红。当前三者均为 `0.3.33`（已核对）。
>
> 另注：仓库根有一个历史产物 `dsh-vscode-0.3.33-cancel-fix.vsix`（687KB，已入 git）；打包新版本前确认 `.vscodeignore` / `.gitignore` 不会把它带进新 vsix。

### 验证命令

```bash
npm run typecheck          # tsc --noEmit
npm test                   # node scripts/build.mjs --test && node --test "out/test/**/*.test.js"（隐含编译）
npm run compile            # node scripts/build.mjs（产出 out/extension.js、out/uninstall.js、out/bridge-client/）
npm run package            # 可选：vsce package -o dsh-vscode.vsix
```

**手工验证脚本（F5 Extension Development Host）**

1. 打开面板 → 等就绪 → 查看 OutputChannel 确认日志出现「已捕获 dsh web 访问令牌」与新的「已记录最后一次启动令牌」。
2. 终端执行 `ps aux | grep 'dsh web'` 记下 pid；确认 3080 在监听。
3. 命令面板 → **Developer: Restart Extension Host**（精确模拟「宿主被回收」，不会杀 detached 子进程）。
4. 预期：面板**自动恢复**，无弹窗；OutputChannel 出现「以持久化启动令牌探测 … → dsh」与「以持久化启动令牌自动重连 …」。
5. 反证：`kill` 掉那个 dsh 进程后再 Restart Extension Host → 应走 `down` → 自启新实例（正常）。
6. 反证：手动把 `dsh.rememberLaunchToken` 设为 `false` → Restart Extension Host → 应回到今天的弹窗行为，且日志显示已清除既有记录。

---

## 10. 风险清单

| ID | 风险 | 等级 | 缓解 / 结论 |
|----|------|------|-------------|
| **R1** | lastToken 误命中**另一个** dsh 实例（3080 上 A 死了、B 起来了） | 低（可忽略） | token 是 32 字节随机、dsh 严格校验（`detect.ts:20-31` 记载「303 只在令牌有效时发出」）→ 带错 token 必得 401 → `dsh-unauthenticated` → `forgetLastToken()` → 弹窗。**不存在误命中路径** |
| **R2** | 凭据明文落盘的观感 / 合规风险 | 中 | ①默认 true 但提供 `dsh.rememberLaunchToken` 开关；②host 被 `config.ts` 强制回环（越界回退默认），攻击面仅本机 loopback；③token 进程级失效，泄漏窗口短；④敏感度 ≤ 已明文存储的会话 cookie（§3.1）；⑤**日志绝不打印令牌值**（沿用 `manager.ts:1113` 现有惯例，只记「已捕获」；cookie 侧只记 `cookie.split('=')[0]`）—— 这条必须写进代码评审清单 |
| **R3** | globalState 键堆积（每次 fallback 换端口产生新键，永不清理） | 中（既有债务） | cookie 键已有完全相同的问题（`dsh.proxyCookie@host:3081` 等），本次不引入新类别。Phase 2 用 `savedAt` + TTL 或 `reconfigure` 目标变更清扫统一解决（§3.4 / §6）。**本次接受** |
| **R4** | 阶梯死循环 / 弹窗风暴 | 中 | 两层护栏（失败即清 + `lastTokenTried` Set）+ §4.4 终止性论证；用例 B8 / B12a / B14 / C15 覆盖 |
| **R5** | `rememberLastToken` 漏 try/catch → globalState 写入被拒时产生 **unhandled rejection** | 中（最易踩） | `manager.ts:1483` 注释已记载「退出期间 globalState 写入会被拒」；stdout 回调里以 `void` 调用尤其危险。实现必须逐行仿 `persistSessionCookie`（`manager.ts:1363-1372`）的 `try/catch` + 只记日志。用例 C20 强制覆盖 |
| **R6** | stdout 捕获即写，但 dsh 打印启动行后立刻崩溃 → 存了个无效 token | 低 | 就绪处幂等重写覆盖；且下次阶梯探测失败即清（护栏①）。最坏后果 = 多一次无效探测（≤ `timeoutMs` 3s） |
| **R7** | 实现者误把 lastToken 命中改成 `enterReady(true)` | 中 | 见 §3.5 反模式警示：会导致「点 Stop 服务不停 + owner 记录残留」。用例 B7 断言 `owned===false` 作为机器守卫 |
| **R8** | 实现者误在 lastToken 命中后调 `onPersistExternalToken` | 中 | D5 硬约束；用例 B11 `assert.deepEqual(h.persistTokenCalls, [])` 作为机器守卫 |
| **R9** | 阶段 3 插入位置错（例如插进 `if (this.opts.autoStart)` 内） | 中 | 后果：`dsh.autoStart=false` 的用户失去自动重连（但该配置下今天本就报 `err.portOccupied`，属轻微）。§9 阶段 3 已给出行号区间锚点；建议插入后立即跑 B7 |
| **R10** | 版本号三处漏改 → `npm test` 红 | 低（但必现） | §9 阶段 6 已标注；`test/package.test.ts:110-125` 会自动拦住 |
| **R11** | 现有 103 条用例因 harness 改动而失败 | 低 | §8.1 的关键设计：**不给默认 opts 加 `rememberLaunchToken`**，`load` 对空 jar 返回 null → 阶梯 (b) 立即 `return false`。阶段 3 结束即全量跑测试验证 |
| **R12** | 跨窗口 globalState 镜像延迟导致 lastToken 读不到 | 低 | §4.3 把 (b) 嵌进 3 轮 × 1s 宽限循环，与 cookie 共享同一吸收窗口；用例 B14 覆盖 |

---

## 11. 待用户确认的问题清单

以下问题**不阻塞主体设计**，但会影响实现细节，请逐条给个倾向（不回则按「推荐」执行）：

| # | 问题 | 推荐默认 | 影响面 |
|---|------|----------|--------|
| Q1 | 是否新增 `dsh.rememberLaunchToken` 设置（默认 true）？还是纯内部存储不加开关？ | **加**（D6） | 阶段 4 约 8 处小改 + 2 条 nls；不加则阶段 4 缩减为仅 extension.ts 装配 |
| Q2 | stdout 捕获即写 lastToken（A2），还是只在就绪后写？ | **两处都写**（幂等去重） | 覆盖「捕获后、就绪前宿主又被回收」的窗口；只写就绪处会漏这个边缘场景 |
| Q3 | 是否采纳 Phase 2 的「健康探测失联时对称清除 lastToken」（§3.4 表第 3 行）？ | **本次不做**，列为 Phase 2 | 做了会略微增加误删风险（瞬时超时）；不做则陈旧 token 由下次阶梯探测清理 |
| Q4 | 是否采纳 §8.4 可选项：给 `msg.portConflictDetail` 补一句「已自动尝试过持久化会话与上一次启动令牌」？ | **采纳** | 改 `i18n.ts` en/zh 两处字符串；能显著降低用户困惑 |
| Q5 | 是否在本次一并做「Phase 2 跨端口兜底」（§6：键改 `@host`、值带 `{token,port,savedAt}`）？ | **不做**（用户场景不涉及 fallback；且需键迁移） | 做了能覆盖「fallback 后宿主重启」，但要新增 UI 提示 + 迁移逻辑，工作量约翻倍 |
| Q6 | 本次是否顺带把版本号升到 `0.3.34` 并写 CHANGELOG？还是只交付代码、由你手动发版？ | **顺带升**（三处联动 + CHANGELOG） | 若你另有发版流程，阶段 6 可整体跳过 |
| Q7 | `stopOwned()` / `handleUnexpectedExit()` 是否需要清 lastToken？（我的结论是**不清**，见 D7） | **不清** | 若你倾向「停了就清干净」，需接受「kill 失败但进程仍活时丢掉可用凭据」的代价 |

---

## 附录 A：本方案依赖的代码事实（均已逐行核对）

| 事实 | 位置 |
|------|------|
| `extractAuthToken()` 唯一 token 解析点 | `src/service/manager.ts:74-83` |
| stdout 捕获 token（唯一捕获点，只存内存） | `src/service/manager.ts:1110-1113` |
| `authToken` 内存字段（无持久化） | `src/service/manager.ts:370` |
| `SessionCookieStore` 接口（同构模板） | `src/service/manager.ts:196-201` |
| `ManagerDeps.cookieStore` 注入点 | `src/service/manager.ts:126` |
| `doStart()` 主流程 | `src/service/manager.ts:932-983` |
| `[S0]` conflictAbandoned 短路守卫 | `src/service/manager.ts:933-941` |
| `[S1]` 探测令牌选择 `authToken ?? externalToken` | `src/service/manager.ts:946-949` |
| `[S1]` 命中 `'dsh'` 复用外部实例 | `src/service/manager.ts:951-959` |
| 主流程 `dsh-unauthenticated` 分支（阶梯插入点） | `src/service/manager.ts:960-981` |
| 换端口 fallback（运行时改 `opts.port`，不写配置） | `src/service/manager.ts:987-1003`（`this.opts.port = fallback` 在 995） |
| stdout 回调注册 / 就绪等待循环 | `src/service/manager.ts:1069-1136` / `1141-1231` |
| 自启就绪 `enterReady(true, child.pid)` | `src/service/manager.ts:1217-1223` |
| 崩溃自愈 `dsh-unauthenticated` 分支 | `src/service/manager.ts:1178-1196` |
| 崩溃自愈换端口递归 | `src/service/manager.ts:1199-1210` |
| `tryReuseWithCookie()` | `src/service/manager.ts:1244-1277`（`forgetSessionCookie` 在 1268） |
| `tryReuseWithCookieGrace()`（宽限循环） | `src/service/manager.ts:1286-1296` |
| `resolvePortConflict()` | `src/service/manager.ts:1312-1356` |
| `'token'` 成功分支（含 `onPersistExternalToken`） | `src/service/manager.ts:1325-1342`（`enterReady(false)` 在 1334，`onPersistExternalToken` 在 1338） |
| `persistSessionCookie` / `forgetSessionCookie` | `src/service/manager.ts:1363-1372` / `1375-1384` |
| `pruneDeadUsers()`（死 pid 过滤 + 写回失败不影响判定） | `src/service/manager.ts:1470-1512` |
| `handleUnexpectedExit()` | `src/service/manager.ts:1534-1546` |
| 健康探测 30s（只降级不回连，失联清 cookie） | `src/service/manager.ts:1549-1575` |
| `ensureProxy()`（令牌交换后持久化 cookie） | `src/service/manager.ts:1587-1630`（`persistSessionCookie` 调用在 1615） |
| `reconfigure()`（`tokenChanged` 判据） | `src/service/manager.ts:1654-1692`（判据在 1663，`conflictAbandoned=null` 在 1672） |
| `ensureRunning()` / `restart()` / `clearConflictAbandoned()` | `src/service/manager.ts:515-524` / `526-539` / `541-544` |
| `stopOwned()`（清 authToken/sessionCookie） | `src/service/manager.ts:891-911`（清凭据在 902-903） |
| `detachReused()`（保留持久化凭据） | `src/service/manager.ts:567-575` |
| `handoverOwned()` | `src/service/manager.ts:672-687` |
| `stopSharedService()` / `clearOwnerPidIfMine` | `src/service/manager.ts:588-651` / `1407-1420` |
| 探测分类逻辑（401 读响应体判 `dsh-unauthenticated`） | `src/service/detect.ts:66-143`（401 分支 107-127） |
| 令牌交换 303 判据 | `src/service/detect.ts:20-31`、`98-105` |
| proxy 令牌交换 → `sessionCookie` | `src/service/proxy.ts:141-160` |
| detached spawn（POSIX `detached: true`） | `src/service/process.ts:612-622`（`stdioGuardEnv` 防 EPIPE） |
| globalState 三个 store 装配（cookie/owner/users） | `src/extension.ts:364-416` |
| `toManagerOptions()` | `src/extension.ts:61-75` |
| `new ServiceManager(…)` deps 注入 | `src/extension.ts:425-435` |
| `askPortConflict` modal 四选一 | `src/extension.ts:514-558` |
| `onPersistExternalToken`（写 `dsh.externalToken` 设置） | `src/extension.ts:561-568` |
| `stopServiceCmd`（按 `owned` 分流） | `src/extension.ts:689-712` |
| `dsh.restart` 命令注册 | `src/extension.ts:784` |
| `onConfigChanged → reconfigure` | `src/extension.ts:876-882` |
| `deactivate → releaseOnExit` | `src/extension.ts:892-911` |
| 面板 reconnect / retry 入口 | `src/panel/provider.ts:151-171` |
| 面板打开即 `ensureRunning` | `src/panel/provider.ts:107` |
| host 强制回环 | `src/config.ts:123-131`（`isLoopbackHost`）、`normalizeConfig` |
| `normalizeExternalToken` | `src/config.ts:113-121` |
| 单测 harness（内存 jar 模拟 globalState） | `test/manager.test.ts:56-179`（`cookieStore` 注入 142-146，`persistTokenCalls` 168） |
| 版本三处联动断言 | `test/package.test.ts:110-125` |
| nls 键集当前一致（各 32 键） | `package.nls.json` / `package.nls.zh-cn.json` |
| CONTRIBUTING 规范（中文注释/提交、i18n en/zh 同步、验证命令） | `CONTRIBUTING.md` |
