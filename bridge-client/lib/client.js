// bridge-client/lib/client.js — DSH 页面内桥接 bundle（浏览器端，工厂注册）
// 重要说明：本文件是"模板"，工厂体内的核心逻辑占位标记会在构建时（scripts/build.mjs）
// 被 core.js 的纯逻辑内容替换，输出到 out/bridge-client/lib/client.js。
// 这样做的原因：DSH 的 client bundle 通过普通 <script> 加载，工厂的 require 只解析
// 包名 / 平台种子词，不支持相对路径 require('./core.js')；ESM import 在普通 script 中
// 同样不可用。因此把 core.js 内联进工厂，保证"生产运行的逻辑 = 单测验证的逻辑"同一份源码。
// 分工：core.js 保持纯函数、无 DOM、无 window 引用；本文件只做 DOM 事件绑定与 postMessage。
// 额外职责（Task 复制修复 v0.2.4）：VS Code 在 macOS 上会吞掉嵌套 iframe 里的
// Cmd+C / Cmd+V / Cmd+A 等标准快捷键与右键菜单（microsoft/vscode#129178 / #180234），
// 因此握手成功后由本文件捕获 keydown/contextmenu：keydown 用 document.execCommand
// 模拟标准编辑命令（复制/粘贴/剪切/全选/撤销/重做），失败时经剪贴板桥接兜底；
// contextmenu 弹出自定义右键菜单，不再依赖 VS Code 的原生菜单。
window.__ModuleLoader__.load({
  // id 必须等于 package.json 的 name（节点侧以此作为图条目 id 与 URL 路径）
  id: "dsh-vscode-bridge",
  // factory 体在 materialize 阶段执行（shell 启动时为每个插件行触发）
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    /*__CORE_INLINE__*/
    // —— 幂等安装保护：防止本模块被重复 materialize（如 HMR 热重载/重复注入）——
    // 每次执行都会向 window 注册 keydown/contextmenu 等监听器，重复执行会让监听器
    // 叠加，一次按键被处理多次 → 快捷键 cmd+1/cmd+2/cmd+3 偶发连续触发两次。
    if (window.__dshVscodeBridgeInstalled === true) {
      console.warn("[dsh-vscode-bridge] client.js 已安装，跳过重复注册（防快捷键双发）");
      return module.exports;
    }
    window.__dshVscodeBridgeInstalled = true;
    // —— 验证标记：证明本 bundle 已在页面内 materialize 并执行（供 Task 0/9 回归用） ——
    window.__dshVscodeBridgeReady = true;
    console.log("[dsh-vscode-bridge] client.js executed");
    // —— 握手状态 ——
    let bridgeToken = ""; // 父页面下发的握手 token；未握手前为空，不激活任何拦截
    let bridgeWorkspaceId = ""; // 工作区同步后下发的 workspaceId；未同步前为空
    let bridgeWorkspacePath = ""; // 工作区同步后下发的绝对路径；用于在界面下拉里匹配工作区项

    // —— 工作区界面切换（防御式）：打开工作区下拉→按目录名匹配工作区项→点击，让界面激活当前工作区。
    // 全程 try/catch + 找不到就静默放弃，绝不抛异常、不影响前端。 ——
    // 匹配算法在 core.js 的 pickWorkspaceMenuItem（两段式：精确优先 + 边界感知回退），
    // 本函数只负责 DOM：取候选文本、按返回下标点击。禁止在此处内联匹配逻辑，
    // 否则生产运行逻辑与单测验证逻辑会再次分叉（本 bug 的逃逸原因正是无单测）。
    // 注意：本函数是 A（短期修复）的产物，已冻结；调用方一律经由 domSwitchWorkspace
    //      薄适配（§2.6 契约）使用，不得直接依赖本函数的内部行为。
    function activateWorkspaceInUi() {
      try {
        const p = String(bridgeWorkspacePath || "").trim();
        if (p === "") return;
        const btn = document.querySelector('[aria-label="选择工作区"]') || document.querySelector('.pXSMma_workspace');
        if (!btn) return;
        const openMenu = () => { if (btn.getAttribute("aria-expanded") !== "true") btn.click(); };
        openMenu();
        let tries = 0;
        const timer = setInterval(() => {
          tries++;
          try {
            openMenu(); // 每轮确保下拉仍展开（避免被其它交互关闭后漏匹配）
            const itemBtns = document.querySelectorAll('button[role="menuitem"]');
            const candidates = [];
            for (const b of itemBtns) {
              const lbl = b.querySelector('[class*="_itemLabel"]') || b;
              candidates.push({ el: b, text: String(lbl.textContent || "").trim() });
            }
            // 全量扫描后再决定点哪个：精确优先，杜绝 `suansuan` 被 `suansuan-hot-fix` 劫持
            const hit = pickWorkspaceMenuItem(candidates, p);
            if (hit) {
              candidates[hit.index].el.click();
              console.log("[dsh-vscode-bridge] 已切换工作区菜单项: " + hit.text);
              clearInterval(timer);
              return;
            }
            if (tries >= 50) clearInterval(timer); // 约 5s 上限
          } catch { clearInterval(timer); }
        }, 100);
      } catch { /* 静默失败，绝不抛异常 */ }
    }

    // —— DOM 回退入口（§2.6 冻结契约，方案 B 薄适配层；不改 A 的匹配逻辑）——
    // A 的 activateWorkspaceInUi 是"触发即返回、结果不可判定"的异步轮询（100ms×50 次
    // ≈5s 上限）：它不返回值、不区分"没找到/超时/异常"，且静默吞掉一切——直接用它无法
    // 支撑 §2.5"仅明确失败才补 API"（静默=未知=永不补切=漏切）。本适配层在 **不改 A**
    // 的前提下把 DOM 路径投影为三态：
    //   succeeded — 菜单当前已含可点击的目标项（A 的下一轮轮询必然命中并点击）
    //   failed    — 可确定不会产生点击：路径为空 / 无 document / 无工作区按钮 /
    //               菜单已展开但不含目标项（A 再轮询也只会在同一菜单上空转）
    //   unknown   — 不可判定：菜单尚未渲染出任何工作区项（可能延迟渲染），
    //               或适配层自身被异常打断（宁可不切，§2.5）
    // 契约（冻结）：① 同步返回（不返回 Promise）；② 失败显式；③ 自身绝不抛异常；
    //              ④ 无跨调用状态。
    // 实现说明：判定用"同步探测"——以与 A 同形的选择器收集候选，交给 A 同款的冻结
    // 纯函数 pickWorkspaceMenuItem 匹配（**不复制匹配逻辑**，只镜像 DOM 收集），命中则
    // 把点击交回 A 执行（DOM 自动化仍由 A 落地）；未命中且菜单已展开 → 明确 failed；
    // 菜单未渲染 → unknown 并仍交给 A 的 5s 轮询兜底（延迟渲染时由它补点）。
    // 为什么不能"等 A 跑完再判定"：A 靠 setInterval 轮询，而同步等待会阻塞同一线程，
    // 轮询回调永远得不到执行（忙等 5.2s 后必然误判 failed）——只能同步探测。
    function domSwitchWorkspace(target) {
      try {
        const path = String((target && target.workspacePath) || "").trim();
        if (path === "") return { outcome: "failed", reason: "empty-path" };
        if (typeof document === "undefined" || !document || typeof document.querySelector !== "function") {
          return { outcome: "failed", reason: "no-document" };
        }
        const btn = document.querySelector('[aria-label="选择工作区"]') || document.querySelector(".pXSMma_workspace");
        if (!btn) return { outcome: "failed", reason: "no-workspace-button" };
        if (btn.getAttribute("aria-expanded") !== "true") btn.click(); // 与 A 的 openMenu 同形：确保下拉展开
        const itemBtns = document.querySelectorAll('button[role="menuitem"]');
        const candidates = [];
        for (const b of itemBtns) {
          const lbl = b.querySelector('[class*="_itemLabel"]') || b;
          candidates.push({ el: b, text: String(lbl.textContent || "").trim() });
        }
        const hit = pickWorkspaceMenuItem(candidates, path); // A 同款冻结匹配逻辑（不复制）
        if (hit) {
          // 生产不变量：target.workspacePath 即 bridgeWorkspacePath（doDomSwitch 传入），
          // A 的下一轮轮询必然命中同一项——点击交回 A 执行，本层只负责判定。
          activateWorkspaceInUi();
          return { outcome: "succeeded", matchedLabel: hit.text };
        }
        if (candidates.length === 0) {
          // 菜单还没渲染出任何工作区项：A 的轮询可能稍后命中（延迟渲染），交给它兜底
          activateWorkspaceInUi();
          return { outcome: "unknown", reason: "dom-menu-unsettled" };
        }
        // 菜单已展开但不含目标项：A 再轮询也只会在同一菜单上空转 → 确定不会点击
        return { outcome: "failed", reason: "dom-no-match" };
      } catch (error) {
        // 契约③：异常绝不外抛，转 unknown（不可判定）
        return { outcome: "unknown", reason: "adapter-threw", error: String((error && error.message) || error) };
      }
    }

    // 测试/观测锚点：apply 成功置 true、失败置 false；未 apply 前显式为 false（§3.3）。
    // 在工厂体根部即置初值，保证任何时刻读取都得到布尔（不是 undefined）。
    if (typeof window !== "undefined") window.__dshVscodeBridgeApiReady = false;
    // 测试句柄（仅单测引用）：让测试能直接核验 §2.6 契约（同步返回/三态/不抛异常）。
    // 生产路径不读取该字段；存在与否不影响任何运行时行为。
    if (typeof window !== "undefined") window.__dshTestDomSwitch = domSwitchWorkspace;

    // —— 工作区切换路径状态（方案 B：API 优先 + DOM 回退）——
    // mode：扩展经 bridgeHello/bridgeSyncWorkspace 下发的 dsh.bridge.workspaceSwitch
    //       （auto 默认 / api 强制 API / dom 强制 DOM），供排障时固定路径。
    let workspaceSwitchMode = "auto";
    // apiReady：uiWorkspace 服务已就绪（apply 挂载）——由 exports.apply 置位，单次置位防重入。
    let apiReady = false;
    // uiWorkspaceRef：apply 时收到的 ctx.uiWorkspace（只存引用，调用形态见 §2.2）。
    let uiWorkspaceRef = null;
    // pendingWorkspaceId / domOutcome：同步消息早于 apply 到达时的现场（§2.5 补切规则输入）。
    let pendingWorkspaceId = "";
    let domOutcome = null; // null=未走过 DOM | "succeeded" | "failed" | "unknown"
    // lastActivatedWorkspaceId：去重（§2.5）——同一 id 已有非 failed 结果即跳过。
    let lastActivatedWorkspaceId = "";
    let lastActivatedOk = null; // 上一次该 id 的结果是否"非 failed"（succeeded/unknown 都算已处理）
    // switchOutcome：最近一次切换的结果摘要（日志/回传用）。
    let switchOutcome = { via: "none", ok: false, reason: "not-attempted" };

    // —— catalog 竞态重试（v0.3.33）——
    // 背景（生产实测）：扩展经 HTTP workspace/create 新建工作区后**立刻**下发 bridgeSyncWorkspace，
    // 而页面自己的 workspace catalog 快照可能还没收到服务端推送。此时 uiWorkspace.openWorkspace
    // 会在 connectBlank 里抛 `unknown workspace <id>`，并且 DSH 内部还会
    // notify({kind:'createFailed'}) ——用户看到的「创建会话失败」正是这条提示。
    // 因此：① catalog 可读且**明确不含**该 id 时先不调用（调用必然抛错并弹提示），等它到位再切；
    //       ② catalog 形状不可判定（DSH 演进）时照常调用，但仅在竞态类错误上延迟重试；
    //       ③ 非竞态错误（服务真失败）不重试，立即按既有语义一次性回退 DOM。
    // 上限/间隔可被测试经 window.__dshBridgeSwitchRetryMax / __dshBridgeSwitchRetryDelayMs 覆盖
    // （在 factory 执行前设置；生产默认 3 / 800ms）。
    const SWITCH_RETRY_MAX =
      typeof window.__dshBridgeSwitchRetryMax === "number" && window.__dshBridgeSwitchRetryMax >= 0
        ? window.__dshBridgeSwitchRetryMax
        : 3;
    const SWITCH_RETRY_DELAY_MS =
      typeof window.__dshBridgeSwitchRetryDelayMs === "number" && window.__dshBridgeSwitchRetryDelayMs > 0
        ? window.__dshBridgeSwitchRetryDelayMs
        : 800;
    // 切换代际：每次 activateWorkspace 递增。旧代际的等待/重试一经发现代际变化立即放弃，
    // 避免「窗口已切到新工作区，旧工作区的迟到重试又把 UI 切回去」。
    let switchGeneration = 0;

    /** 竞态类失败判定：DSH 侧 connectBlank 的 unknown workspace 是唯一已知的「稍后会好」错误 */
    function isCatalogLagError(error) {
      const msg = String((error && error.message) || error || "").toLowerCase();
      return msg.indexOf("unknown workspace") !== -1;
    }

    /** 最小延迟原语（重试冷却；定时器在真实浏览器与 vm 单测沙箱都存在） */
    function delay(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * 只读探测页面 catalog 是否已含该工作区（不产生任何副作用）。
     * 返回 true=已含 | false=**明确不含**（形状完好但无此 id，含空列表）| null=形状不可判定。
     * 仅认可「items 是数组且每项含字符串 workspaceId」的形状：形状不符宁可 null，绝不误判为缺失
     * （误判会让本可成功的 API 切换被降级为 DOM）。
     * 注：空列表按「明确不含」处理——workspace/create 已在宿主侧成功，页面 catalog 却为空，
     *     只可能是推送尚未到达；等一轮远优于调用一次必然抛错的 openWorkspace（会弹「创建会话失败」）。
     */
    function catalogHasWorkspace(workspaceId) {
      try {
        const ctrl = uiWorkspaceRef && uiWorkspaceRef.workspaces;
        const model = ctrl && ctrl.list;
        if (!model || typeof model.getSnapshot !== "function") return null;
        const snap = model.getSnapshot();
        if (!snap || !Array.isArray(snap.items)) return null;
        for (const it of snap.items) {
          if (!it || typeof it.workspaceId !== "string") return null; // 形状不符 → 不可判定
        }
        return snap.items.some((it) => it.workspaceId === workspaceId);
      } catch {
        return null;
      }
    }

    /**
     * 等 catalog 出现该工作区：最多 steps 个延迟间隔；订阅 catalog 变更可提前唤醒（服务端推送到达即切，
     * 不必等满一个间隔）。返回同 catalogHasWorkspace 的三态（true/false/null）。
     * generation 变化时立即以 false 结束——等待不再属于任何人的切换请求。
     */
    function awaitCatalogPresence(workspaceId, generation, steps) {
      return new Promise((resolve) => {
        let remaining = steps;
        let timer = null;
        let unsubscribe = null;
        let done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          if (timer) { clearTimeout(timer); timer = null; }
          if (unsubscribe) {
            const off = unsubscribe;
            unsubscribe = null;
            try { off(); } catch { /* 退订失败不影响等待结果 */ }
          }
          resolve(value);
        };
        const evaluate = () => {
          if (generation !== switchGeneration) { finish(false); return; }
          const state = catalogHasWorkspace(workspaceId);
          if (state !== false) { finish(state); return; } // true=已到位 / null=不可判定（不再空等）
          if (remaining <= 0) { finish(false); return; }
          remaining -= 1;
          timer = setTimeout(evaluate, SWITCH_RETRY_DELAY_MS);
        };
        // 订阅 catalog 变更（workspaces.list 是快照模型，subscribe 是公开 API）：命中即提前结束等待。
        // 订阅不可用（形状演进）时静默退回纯定时轮询，不影响切换语义。
        try {
          const model = uiWorkspaceRef && uiWorkspaceRef.workspaces && uiWorkspaceRef.workspaces.list;
          if (model && typeof model.subscribe === "function") {
            const off = model.subscribe(() => {
              if (done || generation !== switchGeneration) return;
              if (catalogHasWorkspace(workspaceId) === true) finish(true);
            });
            if (typeof off === "function") unsubscribe = off;
          }
        } catch { /* 订阅失败：退回定时轮询 */ }
        evaluate(); // 立即评估一次：已到位则同步返回，不引入额外延迟
      });
    }

    // 向扩展回传切换结果（仅观测，扩展不做重试决策）
    function reportSwitchResult(result) {
      switchOutcome = { via: result.via, workspaceId: result.workspaceId, ...(result.ok !== undefined ? { ok: result.ok } : {}), ...(result.reason !== undefined ? { reason: result.reason } : {}) };
      try {
        parent.postMessage(buildWorkspaceSwitchResultMessage(result), "*");
      } catch { /* 回传失败不影响主流程 */ }
    }

    // API 路径：ctx.uiWorkspace.openWorkspace(workspaceId) —— 只传第一参（§2.2）。
    // 绝不传第三参：reuse 非 undefined 会走 blank 复用分支（依赖会话列表快照），
    // 与官方手工点击（只传 beforeOpen 或不传）行为不一致，且引入会话膨胀回归。
    async function doApiSwitch(workspaceId, generation) {
      const openWorkspace = uiWorkspaceRef && typeof uiWorkspaceRef.openWorkspace === "function"
        ? uiWorkspaceRef.openWorkspace
        : null;
      if (!openWorkspace) {
        // 服务就绪但 API 形状意外（DSH 演进）：按失败处理并一次性回退 DOM
        console.warn("[dsh-vscode-bridge] workspace switch via api: uiWorkspace.openWorkspace 不可用");
        reportSwitchResult({ via: "api", ok: false, workspaceId, reason: "api-unavailable" });
        return false;
      }
      const callBudget = SWITCH_RETRY_MAX + 1; // 最多调用次数（含首次）：重试不放大成无限调用
      let calls = 0;
      let lastError = "";
      while (calls < callBudget) {
        if (generation !== switchGeneration) return false; // 已被更新的切换取代：静默放弃，不覆盖结果
        // 调用前先看 catalog：明确不含该 id 时不调用——openWorkspace 必然抛 unknown workspace，
        // 且 DSH 会弹「创建会话失败」提示，正是本次要消除的用户可见症状。
        if (catalogHasWorkspace(workspaceId) === false) {
          // 首次调用等满预算（catalog 通常毫秒级到位）；重试只再等一个间隔，避免无谓拖延
          const state = await awaitCatalogPresence(workspaceId, generation, calls === 0 ? SWITCH_RETRY_MAX : 1);
          if (generation !== switchGeneration) return false;
          if (state === false) {
            if (calls === 0) {
              // 从未调用过且 catalog 仍明确不含：视为当前不可切（不调用、不弹错），交回调用方回退 DOM
              console.warn("[dsh-vscode-bridge] workspace switch via api skipped: catalog-missing id=" + workspaceId);
              reportSwitchResult({ via: "api", ok: false, workspaceId, reason: "catalog-missing" });
              return false;
            }
            break; // 已调用过且 catalog 仍明确不含：再调用只会再弹一次提示，直接收手
          }
        }
        // 重试间隔：两次调用之间至少冷却一个延迟间隔（订阅命中不改变该冷却）
        if (calls > 0) {
          await delay(SWITCH_RETRY_DELAY_MS);
          if (generation !== switchGeneration) return false;
        }
        calls += 1;
        try {
          console.log("[dsh-vscode-bridge] workspace switch via api: id=" + workspaceId + (calls > 1 ? " (attempt " + calls + ")" : ""));
          await openWorkspace.call(uiWorkspaceRef, workspaceId);
          console.log("[dsh-vscode-bridge] workspace switch via api: done id=" + workspaceId);
          reportSwitchResult({ via: "api", ok: true, workspaceId });
          return true;
        } catch (error) {
          lastError = String((error && error.message) || error);
          // 非竞态失败（服务真报错）或已到调用上限：不再重试，一次性 DOM 回退（§2.2）
          if (!isCatalogLagError(error) || calls >= callBudget) break;
          console.warn("[dsh-vscode-bridge] workspace switch via api retry " + calls + "/" + SWITCH_RETRY_MAX + ": id=" + workspaceId + " reason=" + lastError);
        }
      }
      console.warn("[dsh-vscode-bridge] workspace switch via api failed: id=" + workspaceId + " calls=" + calls + " reason=" + lastError);
      reportSwitchResult({ via: "api", ok: false, workspaceId, reason: "api-error", error: lastError });
      return false;
    }

    // DOM 路径：经 §2.6 契约入口，三态回传（unknown 不冒充成功）
    function doDomSwitch(workspaceId) {
      const target = { workspaceId, workspacePath: bridgeWorkspacePath };
      const outcome = domSwitchWorkspace(target);
      domOutcome = outcome.outcome;
      reportSwitchResult({
        via: "dom",
        workspaceId,
        ok: outcome.outcome === "succeeded" ? true : outcome.outcome === "failed" ? false : undefined,
        reason: outcome.outcome === "succeeded" ? undefined : outcome.outcome === "failed" ? "dom-failed" : "dom-unknown",
      });
      return outcome;
    }

    // 统一分发（§2.2）：API 优先；服务未就绪立即 DOM；API 失败一次性回退 DOM。
    async function activateWorkspace() {
      // 代际：本次调用之后的等待/重试都绑定它；更新的同步请求会使旧代际全部作废
      const generation = ++switchGeneration;
      const workspaceId = bridgeWorkspaceId;
      if (workspaceId === "") {
        // M2：无 id 不切换不猜测（不得退回按目录名找的旧行为）
        console.warn("[dsh-vscode-bridge] workspace switch skipped: no workspaceId");
        switchOutcome = { via: "none", ok: false, reason: "no-id" };
        reportSwitchResult({ via: "none", ok: false, workspaceId: "", reason: "no-id" });
        return;
      }
      // 去重（§2.5）：该 id 已有非 failed 结果 → 跳过；failed 允许重试
      if (workspaceId === lastActivatedWorkspaceId && lastActivatedOk === true) {
        console.log("[dsh-vscode-bridge] workspace switch skipped (dedup): id=" + workspaceId);
        return;
      }
      // 模式开关：dom 强制 DOM（排障用）
      if (workspaceSwitchMode === "dom") {
        console.log("[dsh-vscode-bridge] workspace switch forced dom by config: id=" + workspaceId);
        doDomSwitch(workspaceId);
        lastActivatedWorkspaceId = workspaceId;
        lastActivatedOk = domOutcome === "failed" ? false : true;
        return;
      }
      if (apiReady && workspaceSwitchMode !== "dom") {
        // API 路径：成功即终态；失败一次性回退 DOM（DOM 是终态，之后不再补 API）
        const ok = await doApiSwitch(workspaceId, generation);
        // 等待期间若到来更新的同步请求（新的 workspaceId / 新代际），本次结果已过期：
        // 不得写 lastActivated* 覆盖新代际状态，更不得把 UI 回退到 DOM（可能切回旧工作区）
        if (generation !== switchGeneration) {
          console.log("[dsh-vscode-bridge] workspace switch result dropped (superseded): id=" + workspaceId);
          return;
        }
        lastActivatedWorkspaceId = workspaceId;
        if (ok) {
          lastActivatedOk = true;
          domOutcome = "succeeded"; // 视为已切换，防 apply 补切
          return;
        }
        lastActivatedOk = false; // failed：允许下一次下发重试
        console.log("[dsh-vscode-bridge] workspace switch fallback to dom: id=" + workspaceId);
        doDomSwitch(workspaceId);
        lastActivatedOk = domOutcome === "failed" ? false : true;
        return;
      }
      // 服务未就绪：立即 DOM（不等待），记录三态供 apply 补切判定
      doDomSwitch(workspaceId);
      lastActivatedWorkspaceId = workspaceId;
      lastActivatedOk = domOutcome === "failed" ? false : true;
    }


    // —— 桥接快捷键映射（v0.3.2）：握手时随 bridgeHello 下发 { 组合键: VS Code 命令 id } ——
    // 背景：VS Code 只把快捷键转发给顶层 webview，嵌套 iframe 内的 Cmd+1 / Cmd+Esc / Cmd+` 等
    // 组合键全部被吞掉（与 Cmd+C/V 同源问题）。扩展侧按 dsh.bridge.shortcuts 配置生成该映射，
    // 页面侧只读「键集合」决定拦截哪些组合键：命中 → 转发扩展宿主执行对应 VS Code 命令；
    // 未命中 → 放行给 DSH 页面自身（不干涉页面自己的快捷键）。
    let bridgeShortcuts = {};

    // —— 快捷键转发去抖状态（防双发）——
    let lastForwardedCombo = "";
    let lastForwardedAt = 0;

    function hasShortcut(combo) {
      return (
        bridgeShortcuts !== null &&
        typeof bridgeShortcuts === "object" &&
        Object.prototype.hasOwnProperty.call(bridgeShortcuts, combo)
      );
    }

    // 桥接包版本（与插件版本统一，随包发布；安装器按「版本不一致或 client.js 内容不一致」强制重装）
    const BRIDGE_VERSION = "99.0.21";

    // —— 剪贴板写桥接：VS Code webview 对跨源 iframe 的 navigator.clipboard.writeText 有权限拦截 ——
    // 背景：即使 iframe 声明 allow="clipboard-write"，VS Code（Electron）仍会拒绝写入
    // （microsoft/vscode#182642），DSH 的 execCommand('copy') 回退在内嵌场景也不可靠。
    // 因此握手成功后接管 writeText：文本经父页面转发给扩展宿主，由 vscode.env.clipboard 写系统剪贴板。
    let copyRequestSeq = 0;
    const copyPending = new Map();

    function copyViaBridge(text) {
      return new Promise((resolve, reject) => {
        const requestId = "copy-" + (++copyRequestSeq) + "-" + Date.now();
        const timer = setTimeout(() => {
          copyPending.delete(requestId);
          reject(new Error("dsh-vscode-bridge copyText timeout"));
        }, 5000);
        copyPending.set(requestId, {
          resolve: (ok) => {
            clearTimeout(timer);
            if (ok) resolve(); else reject(new Error("dsh-vscode-bridge copyText failed"));
          },
        });
        parent.postMessage(buildCopyTextMessage(text, requestId), "*");
      });
    }

    function installClipboardBridge() {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") return;
      const originalWriteText = clipboard.writeText.bind(clipboard);
      const bridgedWriteText = function (text) {
        // 未握手（普通浏览器 / 桥接禁用）走原生 API；已握手走扩展宿主，绕开 VS Code 权限拦截。
        if (bridgeToken === "") return originalWriteText(text);
        return copyViaBridge(String(text));
      };
      // 先 defineProperty（可覆盖 configurable 的实例自有属性），失败再退化为直接赋值。
      try {
        Object.defineProperty(clipboard, "writeText", { configurable: true, writable: true, value: bridgedWriteText });
      } catch {
        try {
          clipboard.writeText = bridgedWriteText;
        } catch {
          // 剪贴板对象完全不可改写时放弃接管：DSH 仍会走原生 API 与其 execCommand 回退。
        }
      }
    }
    installClipboardBridge();

    // —— 剪贴板读桥接：供 Cmd+V 粘贴兜底 ——
    // VS Code 对 iframe 内的 execCommand('paste') 不一定放行，因此扩展宿主直接读系统剪贴板
    // （vscode.env.clipboard.readText 无 webview 权限限制），把文本回传后插入焦点可编辑元素。
    let readRequestSeq = 0;
    const readPending = new Map();

    function readViaBridge() {
      return new Promise((resolve, reject) => {
        const requestId = "read-" + (++readRequestSeq) + "-" + Date.now();
        const timer = setTimeout(() => {
          readPending.delete(requestId);
          reject(new Error("dsh-vscode-bridge readText timeout"));
        }, 5000);
        readPending.set(requestId, {
          resolve: (ok, text) => {
            clearTimeout(timer);
            if (ok) resolve(text); else reject(new Error("dsh-vscode-bridge readText failed"));
          },
        });
        parent.postMessage(buildReadTextMessage(requestId), "*");
      });
    }

    // —— 标准编辑命令仿真（修复 VS Code 吞掉 iframe 内 Cmd+C/V/A/X/Z 的问题） ——
    // 原理：VS Code 只在顶层 webview 转发快捷键（setIgnoreMenuShortcuts + 命令回投），
    // 嵌套 iframe 收不到命令；但 iframe 内的 keydown 事件仍可达，于是这里捕获按键后
    // 自行调用 document.execCommand 模拟（Flutter DevTools 已在同类场景验证有效），
    // 失败时再用剪贴板桥接兜底，保证复制/粘贴在 macOS 上可用。

    // 读取当前选区文本（复制/剪切及右键菜单可用性判断用）。
    // 注意：Chromium 中 textarea/input 聚焦时的选区不体现在 window.getSelection()，
    // 因此除文档选区外，还要读聚焦可编辑元素内的选区，避免复制兜底/菜单置灰失效。
    function readSelectionText() {
      let text = "";
      try {
        const sel = window.getSelection();
        text = sel && sel.rangeCount ? sel.toString() : "";
      } catch {
        text = "";
      }
      if (text) return text;
      // 文档选区为空：尝试从聚焦的 textarea/input 读其内部选区
      try {
        const el = focusedEditable();
        if (el && typeof el.value === "string" && typeof el.selectionStart === "number") {
          text = el.value.slice(el.selectionStart, el.selectionEnd);
        }
      } catch {
        text = "";
      }
      return text;
    }

    // 执行页面级编辑命令；成功返回 true，失败（不支持/被拒）返回 false
    function tryExecCommand(cmd) {
      try {
        return document.execCommand(cmd);
      } catch {
        return false;
      }
    }

    // 当前焦点是否在可编辑元素（textarea / 可输入 input / contenteditable）
    function focusedEditable() {
      const el = document.activeElement;
      return isEditableElement(el) ? el : null;
    }

    // 用原生 setter 写入可编辑元素的值并触发 input 事件（兼容 React 受控组件，
    // 直接赋值 el.value 不会让 React onChange 感知状态变化）
    function writeEditableValue(el, value) {
      const proto =
        el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : el.tagName === "INPUT"
            ? HTMLInputElement.prototype
            : null;
      const setter = proto && Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) {
        setter.call(el, value);
      } else {
        el.value = value;
      }
      // 通知 React/原生监听器：input 事件会携带新值触发 onChange
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }

    // 向焦点或 Lexical composer 派发粘贴事件（S3′：Lexical 正式粘贴通道）
    // 用 choosePasteTarget 决定目标策略：'active' 取 activeElement，'composer' 取 [data-composer-input]。
    // 派发失败时回退到 insertTextIntoFocused；active 派发抛错时回退 composer。
    function dispatchPasteToFocused(text) {
      var active = document.activeElement;
      var activeInfo = {
        isComposer: !!(active && typeof active.closest === "function" && active.closest("[data-composer-input]")),
        isEditable: isEditableElement(active),
      };
      var hasComposer = !!document.querySelector("[data-composer-input]");
      var choice = choosePasteTarget(activeInfo, hasComposer);
      var target = null;
      if (choice === "composer") {
        target = document.querySelector("[data-composer-input]");
      }
      // 'active' 或 composer 查找失败 → 用 activeElement
      if (!target) {
        target = active;
        if (!target) {
          console.warn("[dsh-vscode-bridge] paste: 无可派发目标（activeElement 为空）");
          return false;
        }
        if (choice === "composer") {
          console.warn("[dsh-vscode-bridge] paste: [data-composer-input] 未找到，回退到 activeElement");
        }
      }
      try {
        var dt = new DataTransfer();
        dt.setData("text/plain", text);
        var evt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        var dispatched = target.dispatchEvent(evt);
        // dispatchEvent 返回 false 表示事件被 preventDefault。DSH 的 Lexical composer 在
        // PASTE_COMMAND 里先 preventDefault 再插入文本，因此 false 代表"已被页面消费"，
        // 必须视为成功；否则再走 insertText 会插入第二份（v0.3.38 的重复粘贴问题）。
        if (!dispatched || evt.defaultPrevented) {
          return true;
        }
        return false;
      } catch (err) {
        // active 派发失败时回退 composer（如设置页输入框派发抛错）
        if (choice === "active" && hasComposer) {
          var composer = document.querySelector("[data-composer-input]");
          if (composer) {
            console.warn("[dsh-vscode-bridge] paste: activeElement 派发失败，回退到 [data-composer-input]: " + String((err && err.message) || err));
            try {
              var dt2 = new DataTransfer();
              dt2.setData("text/plain", text);
              var evt2 = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt2 });
              var dispatched2 = composer.dispatchEvent(evt2);
              if (!dispatched2 || evt2.defaultPrevented) return true;
            } catch { /* 回退也失败 */ }
          }
        }
        console.warn("[dsh-vscode-bridge] paste: ClipboardEvent 派发失败，回退到 insertTextIntoFocused: " + String((err && err.message) || err));
        return false;
      }
    }

    // 向 xterm 终端派发粘贴事件：找到 xterm 的 helper textarea，派发带 DataTransfer 的 ClipboardEvent。
    // xterm 自身监听 textarea 上的 paste 事件并 stopPropagation，故可被接住。
    // 派发失败时回退为 insertText + input 事件。
    function dispatchPasteToTerminal(text) {
      var target = document.activeElement;
      if (!target || !(target.classList && target.classList.contains("xterm-helper-textarea"))) {
        target = document.querySelector(".xterm textarea");
      }
      if (!target) {
        console.warn("[dsh-vscode-bridge] paste-terminal: 未找到 xterm textarea 目标");
        return false;
      }
      try {
        var dt = new DataTransfer();
        dt.setData("text/plain", text);
        var evt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        var dispatched = target.dispatchEvent(evt);
        if (!dispatched) {
          console.warn("[dsh-vscode-bridge] paste-terminal: ClipboardEvent 被 preventDefault 取消（目标: <" + target.tagName + "> class=" + (target.className || "(none)") + "），回退到 insertText");
          return false;
        }
        return true;
      } catch (err) {
        console.warn("[dsh-vscode-bridge] paste-terminal: ClipboardEvent 派发失败（目标: <" + target.tagName + "> class=" + (target.className || "(none)") + "），回退到 insertText: " + String((err && err.message) || err));
        return false;
      }
    }

    // 读取 xterm 终端选区文本：向 .xterm 元素派发合成的 copy 事件（带 DataTransfer），
    // xterm 的 copy 处理器会把 selectionText 写入 clipboardData；之后从中读取。
    // 无选区时返回空字符串。
    function readXtermSelection() {
      var xtermEl = document.querySelector(".xterm");
      if (!xtermEl) {
        console.debug("[dsh-vscode-bridge] readXtermSelection: 未找到 .xterm 元素");
        return "";
      }
      try {
        var dt = new DataTransfer();
        var evt = new ClipboardEvent("copy", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        xtermEl.dispatchEvent(evt);
        var text = dt.getData("text/plain");
        if (!text) {
          console.debug("[dsh-vscode-bridge] readXtermSelection: xterm 无选区文本");
        }
        return text || "";
      } catch (err) {
        console.warn("[dsh-vscode-bridge] readXtermSelection: 派发 copy 事件失败: " + String((err && err.message) || err));
        return "";
      }
    }

    // 把文本插入焦点可编辑元素（粘贴/剪切的兜底写入路径）
    function insertTextIntoFocused(el, text) {
      // contenteditable 用 execCommand 插入，自动处理光标/撤销栈
      if (isEditableElement(el) && el.isContentEditable) {
        try {
          var ok = document.execCommand("insertText", false, text);
          if (!ok) {
            console.warn("[dsh-vscode-bridge] execCommand('insertText') returned false on contenteditable");
          }
          return ok;
        } catch {
          return false;
        }
      }
      // textarea / input：手动替换选区并触发 input 事件
      try {
        const next = computeInsertedValue(el.value, el.selectionStart, el.selectionEnd, text);
        writeEditableValue(el, next);
        const pos = (el.selectionStart ?? 0) + text.length;
        try {
          el.setSelectionRange(pos, pos);
        } catch {
          // 非文本型元素可能不支持 setSelectionRange，忽略
        }
        return true;
      } catch {
        return false;
      }
    }

    // —— 撤销/重做（Cmd/Ctrl+Z、Cmd+Shift+Z / Ctrl+Y） ——
    // 原则：撤销/重做一律交给「页面自身」处理，桥接绝不本地模拟。
    // 背景：DSH 输入框（React 受控 textarea）自带 draft 事务级撤销系统（keydown 里
    // Cmd/Ctrl+Z/Y → keyboard.undo()/redo()），且浏览器对普通可编辑元素有原生撤销。
    // 桥接若在捕获阶段拦截 Cmd+Z 会遮蔽页面自身的撤销（此前 issue #6 的手动快照栈
    // 方案即因此失效：事件根本到不了 DSH 的 keydown 处理器）。因此：
    //  - 快捷键 Cmd/Ctrl+Z / Cmd+Shift+Z / Ctrl+Y：放行原事件（不 preventDefault）；
    //  - 右键菜单「撤销/重做」：向「右键瞬间的焦点可编辑元素」派发合成 Cmd/Ctrl+Z
    //    （重做带 Shift），由页面（DSH keyboard.undo/redo 或浏览器原生）执行。合成事件
    //    （untrusted）不会触发浏览器默认动作，不会造成双重撤销。
    // 注意：点击菜单按钮会抢走焦点（mousedown 聚焦），此时 document.activeElement 已
    // 不是输入框——因此必须在弹出菜单时记录当时的编辑焦点（menuContextEditable），
    // 派发仍以它为 target（合成 keydown 从输入框冒泡到 React root，触发其 onKeyDown）。
    let menuContextEditable = null; // 右键弹出菜单瞬间的焦点可编辑元素（撤销/重做派发目标）

    function dispatchUndoKey(redo) {
      // 优先「右键瞬间的编辑焦点」（点击菜单按钮后焦点已被按钮抢走）；
      // 元素已脱离文档或从未记录时，回退当前焦点可编辑元素
      const el =
        menuContextEditable !== null && menuContextEditable.isConnected !== false
          ? menuContextEditable
          : focusedEditable() || null;
      if (el !== null && typeof el.focus === "function") {
        try { el.focus(); } catch { /* 焦点失败不阻塞后续派发 */ }
      }
      const target = el !== null ? el : document.activeElement || null;
      if (target === null || typeof target.dispatchEvent !== "function") {
        tryExecCommand(redo ? "redo" : "undo"); // 无派发目标：execCommand 最后兜底
        return;
      }
      try {
        const init = {
          key: "z", code: "KeyZ", bubbles: true, cancelable: true,
          metaKey: true, ctrlKey: true, shiftKey: redo === true,
        };
        target.dispatchEvent(new KeyboardEvent("keydown", init));
      } catch {
        // 极老环境无 KeyboardEvent 构造：execCommand 兜底
        tryExecCommand(redo ? "redo" : "undo");
      }
    }

    // 执行一条被仿真的编辑命令（异步，粘贴/复制兜底需要桥接往返）
    async function handleEditCommand(cmd) {
      switch (cmd) {
        case "copy": {
          // v0.3.40：终端内复制走 readXtermSelection → copyViaBridge（xterm canvas 选区
          // 对 execCommand('copy') 和 window.getSelection() 都不可见）。
          const copyTarget = pasteTargetOf(null, document.activeElement);
          if (copyTarget === "terminal") {
            const termText = readXtermSelection();
            if (!termText) {
              console.debug("[dsh-vscode-bridge] copy-terminal: xterm 无选区，跳过");
              return;
            }
            try {
              await copyViaBridge(termText);
            } catch {
              console.warn("[dsh-vscode-bridge] copy-terminal: copyViaBridge 失败");
            }
            return;
          }
          // v99.0.2：插件模式一律先 readSelectionText + copyViaBridge（webview 内
          // execCommand('copy') 可能返回 true 但实际没写剪贴板）；空选区才 execCommand 兜底
          const copyText = readSelectionText();
          if (copyText) {
            try {
              await copyViaBridge(copyText);
            } catch {
              // 写剪贴板失败：静默放弃
            }
            return;
          }
          // 无选区文本：execCommand 兜底（可能选中整行等不可读选区）
          if (tryExecCommand("copy")) return;
          break;
        }
        case "cut": {
          // v99.0.2：先取选区文本 + copyViaBridge，再删除选区
          const el = focusedEditable();
          const cutText = readSelectionText();
          // 剪贴板内容取 textarea 选区（readSelectionText 的 window.getSelection 在
          // 输入框内可能读不到），因此优先直接从元素选区读值
          const elText =
            el && typeof el.value === "string" && typeof el.selectionStart === "number"
              ? el.value.slice(el.selectionStart, el.selectionEnd)
              : cutText;
          if (elText) {
            try {
              await copyViaBridge(elText);
            } catch {
              return;
            }
            if (el) {
              // 删除选区并同步 React 状态
              insertTextIntoFocused(el, "");
            }
            return;
          }
          // 无选区文本：execCommand 兜底
          if (tryExecCommand("cut")) return;
          break;
        }
        case "paste": {
          // v0.3.37：根据焦点目标分流粘贴——终端走 xterm，可编辑走 composer/focused，页面走 composer。
          let text = null;
          try {
            text = await readViaBridge();
          } catch {
            return;
          }
          if (typeof text !== "string" || text === "") return;
          const target = pasteTargetOf(null, document.activeElement);
          if (target === "terminal") {
            if (dispatchPasteToTerminal(text)) return;
            const ta = document.querySelector(".xterm textarea") || document.activeElement;
            if (ta) { insertTextIntoFocused(ta, text); return; }
            console.warn("[dsh-vscode-bridge] paste-terminal: 所有派发路径失败，粘贴文本丢失");
            return;
          }
          if (dispatchPasteToFocused(text)) return;
          const el = focusedEditable();
          if (!el) return;
          insertTextIntoFocused(el, text);
          break;
        }
        case "selectAll": {
          // v99.0.3：值可编辑（input/textarea）用 el.select()/setSelectionRange；
          // contenteditable（如 Lexical）没有 .value/.selectionStart → 回退 execCommand
          const saEl = focusedEditable();
          if (saEl && isValueEditable(saEl)) {
            try { saEl.select(); } catch { /* select 失败 */ }
            break;
          }
          // contenteditable 或无聚焦可编辑元素：execCommand + Selection API 兜底
          if (!tryExecCommand("selectAll")) {
            try {
              var sel = window.getSelection();
              if (sel) {
                var range = document.createRange();
                range.selectNodeContents(document.activeElement || document.body);
                sel.removeAllRanges();
                sel.addRange(range);
              }
            } catch {
              console.warn("[dsh-vscode-bridge] selectAll: Selection API 兜底也失败");
            }
          }
          break;
        }
        case "undo":
        case "redo":
          // 撤销/重做：不本地模拟（React 受控输入的原生撤销栈为空、快照栈会遮蔽
          // DSH 自带撤销），交给页面自身执行——向焦点可编辑元素派发合成组合键
          dispatchUndoKey(cmd === "redo");
          break;
      }
    }

    // —— 自定义右键菜单（VS Code 不向 iframe 上层弹原生菜单，此处自绘） ——
    // 菜单样式采用中性深色（带阴影与圆角），在浅/深色主题下都清晰可辨。
    const MENU_CSS =
      "#dsh-bridge-menu{position:fixed;z-index:2147483647;min-width:160px;margin:0;padding:4px;" +
      "background:#2d2d30;color:#cccccc;border:1px solid #454545;border-radius:6px;" +
      "box-shadow:0 4px 16px rgba(0,0,0,.35);font:13px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;" +
      "user-select:none;display:none;}" +
      "#dsh-bridge-menu button{display:block;width:100%;text-align:left;padding:5px 10px;" +
      "background:transparent;border:none;color:inherit;font:inherit;border-radius:4px;cursor:pointer;}" +
      "#dsh-bridge-menu button:hover:not(:disabled){background:#094771;color:#fff;}" +
      "#dsh-bridge-menu button:disabled{opacity:.38;cursor:default;}" +
      "#dsh-bridge-menu .dsh-bridge-sep{height:1px;background:#454545;margin:4px 8px;}" +
      "#dsh-bridge-menu .dsh-bridge-ok{color:#89d185;}" +
      "#dsh-bridge-menu button:focus{outline:none;}" +
      "#dsh-bridge-menu .dsh-bridge-footer{padding:3px 10px;font-size:11px;color:#888;pointer-events:none;user-select:none;}";
    let menuEl = null;
    let menuCopyBtn = null;
    let menuPasteBtn = null;
    let menuCutBtn = null;
    let menuUndoBtn = null;
    let menuRedoBtn = null;

    // 按当前焦点/选区状态刷新菜单项的可用性
    function updateMenuEnabled() {
      const target = pasteTargetOf(null, document.activeElement);
      if (target === "terminal") {
        var xtermSel = readXtermSelection();
        menuCopyBtn.disabled = xtermSel === "";
        menuPasteBtn.disabled = false;
        menuCutBtn.disabled = true;
        menuUndoBtn.disabled = true;
        menuRedoBtn.disabled = true;
        return;
      }
      const editable = focusedEditable();
      const hasSelection = readSelectionText() !== "";
      menuCopyBtn.disabled = !hasSelection;
      menuCutBtn.disabled = !(editable && hasSelection);
      menuPasteBtn.disabled = !editable;
      menuUndoBtn.disabled = !editable;
      menuRedoBtn.disabled = !editable;
    }

    // 菜单项点击统一入口：隐藏菜单后执行对应编辑命令
    function menuAction(cmd) {
      hideMenu();
      void handleEditCommand(cmd);
    }

    // 懒创建菜单 DOM（首次右键时注入样式与按钮）
    function ensureMenu() {
      if (menuEl) return menuEl;
      const style = document.createElement("style");
      style.textContent = MENU_CSS;
      document.head.append(style);
      menuEl = document.createElement("div");
      menuEl.id = "dsh-bridge-menu";
      menuEl.setAttribute("role", "menu");
      const mkBtn = (label, cmd) => {
        const b = document.createElement("button");
        b.textContent = label;
        b.setAttribute("role", "menuitem");
        b.addEventListener("click", () => menuAction(cmd));
        return b;
      };
      const sep = () => {
        const s = document.createElement("div");
        s.className = "dsh-bridge-sep";
        return s;
      };
      // 复制/粘贴/剪切/全选 + 撤销/重做（顺序与系统菜单惯例一致）
      menuCopyBtn = mkBtn("复制", "copy");
      menuPasteBtn = mkBtn("粘贴", "paste");
      menuCutBtn = mkBtn("剪切", "cut");
      const menuSelectAllBtn = mkBtn("全选", "selectAll");
      menuUndoBtn = mkBtn("撤销", "undo");
      menuRedoBtn = mkBtn("重做", "redo");
      menuEl.append(menuCopyBtn, menuPasteBtn, menuCutBtn, menuSelectAllBtn, sep(), menuUndoBtn, menuRedoBtn);
      var footer = document.createElement("div");
      footer.className = "dsh-bridge-footer";
      footer.textContent = "\u6865\u63A5 v" + BRIDGE_VERSION;
      menuEl.append(footer);
      document.body.append(menuEl);
      // 菜单自身点击不冒泡到"关闭菜单"的全局监听
      menuEl.addEventListener("pointerdown", (e) => e.stopPropagation());
      return menuEl;
    }

    // 在指定视口坐标显示菜单（自动翻转避免溢出窗口）
    function showMenuAt(x, y) {
      const menu = ensureMenu();
      // 记录右键瞬间的焦点可编辑元素：菜单按钮点击（mousedown 聚焦）会抢走焦点，
      // 撤销/重做派发必须回到「右键时正在编辑的元素」才能到达 DSH 的 keydown 处理器
      menuContextEditable = focusedEditable();
      updateMenuEnabled();
      menu.style.display = "block";
      const rect = menu.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = x;
      let top = y;
      if (left + rect.width > vw - 4) left = Math.max(4, vw - rect.width - 4);
      if (top + rect.height > vh - 4) top = Math.max(4, top - rect.height - 8);
      menu.style.left = left + "px";
      menu.style.top = top + "px";
    }

    // 隐藏自定义右键菜单
    function hideMenu() {
      if (menuEl) menuEl.style.display = "none";
    }

    // —— DOM 拦截：外链与文件路径点击 → postMessage 转发给父页面（扩展） ——
    // 读属性一律防御式：元素缺方法/属性时当作空串，不抛异常、不误拦其它点击。
    const readAttr = (el, name) => {
      try { return typeof el.getAttribute === "function" ? el.getAttribute(name) || "" : ""; } catch { return ""; }
    };
    function bindLinkInterception() {
      document.addEventListener("click", (e) => {
        if (bridgeToken === "") return; // 未握手（普通浏览器打开）不激活
        // v0.3.40：DSH 自身 onClick 已 preventDefault 时（如充值按钮 showPage 走站内页），
        // 不再额外弹系统浏览器
        if (e.defaultPrevented) return;
        const target = e.target;
        if (!target || typeof target.closest !== "function") return;
        // 外链：DSH 前端渲染为 <a target="_blank">，白名单校验后转发系统浏览器打开
        const anchor = target.closest("a");
        if (anchor && isAllowedExternalUrl(anchor.href)) {
          e.preventDefault();
          e.stopPropagation();
          parent.postMessage(buildOpenExternalMessage(anchor.href), "*");
          return;
        }
        // —— DSH 原生同款防误触守卫（dsh-client-ui-primitives/lib/index.js:5883）——
        // 原生 onClick 首行即 `if (event.detail > 1 || (event.detail !== 0 && getSelection()?.isCollapsed === false)) return;`
        // ——双击/多击、以及「文档里存在未折叠选区时的单击」都不打开文件。桥接在捕获阶段
        // 先于 DOM onClick 执行，若不照抄该守卫，反而会比原生更容易误打开文件（拖选误触）。
        // 命中守卫时直接放行：不 preventDefault、不 stopPropagation，由原生走它的「直接 return」。
        if (isDuplicateOrSelectionClick(e, typeof document.getSelection === "function" ? document.getSelection() : null)) return;
        // —— DSH「改动」卡片（[data-changed-files]）里的文件行 ——
        // 该行点击**不发任何 RPC/HTTP**：onClick: openReview(index) → openChangesReview →
        // ctx.sidebarRight.openResource("dsh-resource://changes-review/…") → placeResource 只改前端 store
        // （diff 内容等侧栏 tab 挂载后才 GET），传输层无从接管，只能在捕获阶段拦。
        // 用户需求：不要求开真 diff，解析出路径用编辑器打开该文件即可 → 复用 bridgeOpenFile 消息（宿主侧零改动）。
        const changedRow = target.closest("[data-changed-files] button");
        if (changedRow) {
          const describedBy = readAttr(changedRow, "aria-describedby");
          // React useId 生成的 id 形如 ":r5q:-0"，含冒号，不能直接当 CSS 选择器 → 必须用 getElementById
          let describedPath = "";
          if (describedBy !== "" && typeof document.getElementById === "function") {
            const descEl = document.getElementById(describedBy);
            if (descEl) describedPath = descEl.textContent || "";
          }
          const firstSpan = typeof changedRow.querySelector === "function" ? changedRow.querySelector("span") : null;
          const path = resolveChangedRowClick({
            inChangedCard: true,
            describedBy,
            describedPath,
            rowText: firstSpan ? firstSpan.textContent || "" : "",
          });
          if (path !== "") {
            e.preventDefault();
            e.stopPropagation();
            parent.postMessage(buildOpenFileMessage(path), "*");
            return;
          }
        }
        // 文件路径点击：DSH 各版本的「打开文件」入口（模型回复内路径 fileMention、@文件
        // 引用芯片、产物文件卡片、工具调用行 fileLink）都统一在这里接管。
        // 识别不写死在本文件：DOM 形态随 DSH 改版反复变化（0.1.7 起类名被 CSS Modules
        // 哈希成 `_fileMention_1jct6_85`、卡片改为 data-* 标记），故由 core.js 的
        // resolveFileClickPath 按「类名子串 + data-ref-chip + 路径形态」判定，纯逻辑可单测。
        let fileBtn = target.closest("button");
        // 产物卡片（[data-presented-file]）的可点区域是覆盖整卡的 button；
        // 若 DSH 后续把 pointer-events 挪到子节点上，点这里回退到卡内带 title 的按钮。
        if (!fileBtn) {
          const card = target.closest("[data-presented-file]");
          fileBtn = card && typeof card.querySelector === "function" ? card.querySelector("button[title]") : null;
        }
        if (fileBtn) {
          const path = resolveFileClickPath({
            className: readAttr(fileBtn, "class"),
            title: readAttr(fileBtn, "title"),
            text: fileBtn.textContent || "",
            refChip: readAttr(fileBtn, "data-ref-chip"),
          });
          if (path !== "") {
            e.preventDefault();
            e.stopPropagation();
            // openFile 消息只发 path；不带 cwd（工作区同步已移除，会话 cwd 不再维护），
            // 相对路径由扩展侧以工作区根目录解析兜底。
            parent.postMessage(buildOpenFileMessage(path), "*");
            return;
          }
        }
        // 工具调用行（DSH ToolCall）：容器带 data-tool 属性，文件链接按钮（无 title/aria-label）
        // 文本形如「read · <路径>」或直接「<路径>」（相对会话 cwd 或 ~ 缩写），点击后由 DSH 打开该文件。
        // 转发扩展宿主在当前窗口打开。
        // 识别分两层：
        //  ① 文本路径形态（extractToolLinkPath：去「工具名 · 」前缀、要求含路径分隔符）——
        //     覆盖子目录/绝对/~ 路径（read 行通常命中）；
        //  ② 折叠行结构（按钮位于 [data-disclosure-row] 行内）——覆盖相对化后只剩 basename
        //     的根目录文件（edit/write 行，如「Edit · README.md」文本无分隔符）。
        //     ToolRow 用 expandOnRowClick 时 chevron 渲染为 span，行内按钮只有 fileLink；
        //     展开区（bodyWrap）的 inspect/复制等按钮在行外，天然被排除。
        const toolRow = target.closest("[data-tool]");
        if (toolRow && target.closest("button")) {
          const btn = target.closest("button");
          const text = (btn.textContent || "").trim();
          const path = extractToolLinkPath(text);
          const inFoldRow = text !== "" && btn.closest("[data-disclosure-row]") !== null;
          if (path !== "" || inFoldRow) {
            e.preventDefault();
            e.stopPropagation();
            parent.postMessage(buildOpenFileMessage(path !== "" ? path : text), "*");
            return;
          }
        }
      }, true); // 捕获阶段：先于 DSH 自身处理器
    }

    // —— keydown 拦截：标准编辑快捷键本地仿真 + 桥接快捷键转发（VS Code 吞掉 iframe 内快捷键的修复） ——
    function onKeyDown(e) {
      // 无修饰键的 Esc 仅用于收起自定义右键菜单，任何状态下都响应；
      // 不 preventDefault：把 Esc 继续交给 DSH 页面自身处理（如关闭弹窗）。
      // 注意：Cmd+Esc 等带修饰键的 Esc 不在此列（v0.3.2 起可经快捷键映射转发给扩展宿主）。
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        hideMenu();
        return;
      }
      if (bridgeToken === "") return; // 未握手（普通浏览器）不干涉原生行为
      // ① 标准编辑命令（Cmd/Ctrl+C/V/A/X/Z、Shift+Insert）：本地仿真（execCommand + 剪贴板桥接兜底）
      const cmd = getShortcutCommand(e);
      if (cmd) {
        // 撤销/重做（Cmd/Ctrl+Z、Cmd+Shift+Z）：放行给页面自身处理——
        // DSH 输入框自带 draft 事务级撤销系统（keydown 里 z/y → keyboard.undo/redo），
        // 拦截会遮蔽它（曾导致 Cmd+Z 无效）；其它可编辑元素由浏览器原生撤销处理。
        if (cmd === "undo" || cmd === "redo") {
          hideMenu();
          return; // 不 preventDefault / 不 stopPropagation
        }
        // v0.3.40：终端内编辑命令分流——
        // paste：始终拦截（避免 VS Code 吞键/双发，路由到 xterm）。
        // copy：仅「复制手势」时拦截并读 xterm 选区写系统剪贴板；
        //   macOS Cmd+C = 复制，Ctrl+C = SIGINT（放行）；
        //   Windows/Linux Ctrl+Shift+C = 复制，Ctrl+C = SIGINT（放行）。
        // 其它命令（cut/selectAll/undo/redo）一律放行给终端自行处理。
        const target = pasteTargetOf(e.target, document.activeElement);
        if (target === "terminal") {
          if (cmd === "paste") {
            // paste 始终拦截
          } else if (cmd === "copy" && isTerminalCopyGesture(e, navigator.platform || "")) {
            // 终端复制手势：拦截并走 handleEditCommand
          } else {
            hideMenu();
            return; // 放行：不 preventDefault / 不 stopPropagation
          }
        }
        // 捕获阶段拦截：阻止事件继续传播，避免 DSH 自身处理器或 VS Code 二次处理产生冲突
        e.preventDefault();
        e.stopPropagation();
        hideMenu();
        void handleEditCommand(cmd);
        return;
      }
      // ② 桥接快捷键映射（dsh.bridge.shortcuts）：命中 → 转发扩展宿主执行对应 VS Code 命令。
      //    自动重复（按住不放）不转发，避免 toggle 类命令来回横跳；未命中的组合放行给页面。
      const combo = getShortcutCombo(e);
      if (combo !== null && e.repeat !== true && hasShortcut(combo)) {
        // 防双发：同一组合键 300ms 内再次出现（监听器叠加导致同一事件被处理两次，
        // 或 OS 重复键竞态）只转发一次；preventDefault 保持一致（事件已被接管）。
        const now = Date.now();
        if (combo === lastForwardedCombo && now - lastForwardedAt < 300) {
          e.preventDefault();
          e.stopPropagation();
          console.warn(`[dsh-vscode-bridge] shortcut ${combo} 300ms 内重复触发，已忽略（防双发）`);
          return;
        }
        lastForwardedCombo = combo;
        lastForwardedAt = now;
        e.preventDefault();
        e.stopPropagation();
        hideMenu();
        parent.postMessage(buildShortcutMessage(combo, e.key || "", e.code || ""), "*");
      }
    }

    // —— contextmenu 拦截：弹出自定义右键菜单（VS Code 不向 iframe 弹原生菜单） ——
    function onContextMenu(e) {
      if (bridgeToken === "") return; // 未握手（普通浏览器）保留原生右键菜单
      e.preventDefault();
      e.stopPropagation();
      showMenuAt(e.clientX, e.clientY);
    }

    // —— 连接成功后自动折叠 DSH 左侧边栏（v99.0.5）——
    // 触发：扩展宿主在 bridgeAck(ok) 后经父页中转下行 { kind: 'bridgeCollapseSidebar' }。
    // 按钮：DSH 侧边栏折叠 toggle（[data-sidebar-toggle]，aria-label 随状态在
    // 「收起侧边栏」/「打开侧边栏」间切换，无 aria-expanded）。点击与否的判定在
    // core.js 的 shouldCollapseSidebarButton（纯函数，单测覆盖）：只在「展开态」才点，
    // 已折叠或语义不明（新语言/文案变更）一律不点，杜绝 toggle 误展开或反复横跳。
    // 等渲染：SPA，bridgeAck 时按钮可能尚未渲染——100ms × 30 轮轮询（约 3s），
    // 找到即判定并结束；超时/异常一律静默放弃，绝不影响其他功能。
    let sidebarCollapseRequested = false; // 一次性守卫：一次连接生命周期内只折叠一轮（重复消息/重渲染不折腾）
    function collapseSidebarIfExpanded() {
      let tries = 0;
      const timer = setInterval(() => {
        tries += 1;
        try {
          // 选择器：官方稳定属性优先；aria-keyshortcuts 与 zh 文案兜底（禁 hash class）
          const btn = document.querySelector('[data-sidebar-toggle]') ||
            document.querySelector('[aria-keyshortcuts="Alt+Meta+B"]') ||
            document.querySelector('[aria-label="收起侧边栏"]');
          if (btn) {
            clearInterval(timer);
            if (shouldCollapseSidebarButton({
              ariaExpanded: btn.getAttribute("aria-expanded"),
              ariaLabel: btn.getAttribute("aria-label"),
            })) {
              btn.click();
              console.log("[dsh-vscode-bridge] 已自动折叠侧边栏");
            }
            return;
          }
          if (tries >= 30) clearInterval(timer); // 约 3s 上限，超时静默放弃
        } catch { clearInterval(timer); }
      }, 100);
    }

    // —— 接收父页面消息：握手 + 剪贴板回执 ——
    function onParentMessage(e) {
      const d = e.data;
      if (!d || typeof d !== "object") return;
      // 握手：父页面下发 { kind: 'bridgeHello', token }，校验非空后回执 bridgeAck
      if (d.kind === "bridgeHello" && typeof d.token === "string" && d.token !== "") {
        bridgeToken = d.token;
        imageFallbackEnabled = d.imageFallback === true; // v0.3.0：非视觉模型图片降级开关（随 hello 下发）
        // v0.3.2：快捷键桥接映射随 hello 下发（{ 组合键: 命令 id }），决定 keydown 拦截哪些组合键
        if (d.shortcuts && typeof d.shortcuts === "object") bridgeShortcuts = d.shortcuts;
        // 方案 B：工作区切换模式位（dsh.bridge.workspaceSwitch：auto/api/dom）随 hello 下发
        if (typeof d.workspaceSwitch === "string" && (d.workspaceSwitch === "auto" || d.workspaceSwitch === "api" || d.workspaceSwitch === "dom")) {
          workspaceSwitchMode = d.workspaceSwitch;
        }
        // 诊断日志：页面可据此确认握手成功与降级开关状态（排查“图片上传不生效”用）
        console.log("[dsh-vscode-bridge] handshake ok, v" + BRIDGE_VERSION + ", imageFallback=" + imageFallbackEnabled + ", shortcuts=" + Object.keys(bridgeShortcuts).length);
        // 附件图片捕获已由工厂期常驻绑定（bindImageCapture），此处仅刷新开关即可生效
        // v99.0.1：window.open 覆盖也在握手成功后安装一次
        installWindowOpenOverride();
        installNativeCopyListener();
        // 回执统一用 core.js 的 buildSyncWorkspaceAck 构造，形状与工作区同步回执一致
        // （{ kind: 'bridgeAck', ok }，不带 token 字段）；顶层 webview 靠 origin + source
        // 校验消息来源，按 { kind: 'bridgeAck', ok } 解析，避免同 kind 两种形状。
        // 回执携带桥接版本：扩展侧日志据此直接确认页面里跑的是哪个版本的桥接代码
        parent.postMessage(buildSyncWorkspaceAck(true, undefined, BRIDGE_VERSION), "*");
        return;
      }
      // 剪贴板写回执：resolve / reject 对应的 writeText Promise
      if (d.kind === "copyTextAck" && typeof d.requestId === "string" && typeof d.ok === "boolean") {
        const pending = copyPending.get(d.requestId);
        if (pending) {
          copyPending.delete(d.requestId);
          pending.resolve(d.ok);
        }
        return;
      }
      // 剪贴板读回执：resolve / reject 对应的 readText Promise
      if (d.kind === "readTextAck" && typeof d.requestId === "string" && typeof d.ok === "boolean") {
        const pending = readPending.get(d.requestId);
        if (pending) {
          readPending.delete(d.requestId);
          pending.resolve(d.ok, d.ok && typeof d.text === "string" ? d.text : "");
        }
        return;
      }
      // 工作区同步：握手成功后父页面下发 workspaceId(+path)，存入供 session.create 使用；并尝试在界面里切到该工作区
      if (d.kind === "bridgeSyncWorkspace" && typeof d.workspaceId === "string" && d.workspaceId !== "") {
        bridgeWorkspaceId = d.workspaceId;
        bridgeWorkspacePath = typeof d.workspacePath === "string" ? d.workspacePath : "";
        // 模式位也可能随同步消息刷新（配置热更新路径）
        if (typeof d.workspaceSwitch === "string" && (d.workspaceSwitch === "auto" || d.workspaceSwitch === "api" || d.workspaceSwitch === "dom")) {
          workspaceSwitchMode = d.workspaceSwitch;
        }
        console.log("[dsh-vscode-bridge] bridgeSyncWorkspace received @ " + Date.now() + " id=" + bridgeWorkspaceId + " path=" + bridgeWorkspacePath + " mode=" + workspaceSwitchMode + " apiReady=" + apiReady);
        // 记录补切现场（§2.5）：apply 就绪时据此判断是否补一次 API
        pendingWorkspaceId = bridgeWorkspaceId;
        void activateWorkspace();
        return;
      }
      // 连接成功后自动折叠侧边栏（v99.0.5）：扩展宿主在 bridgeAck(ok) 后下发。
      // 一次性守卫防重复消息反复折腾；未握手（bridgeToken 为空）时整体禁用（与总闸一致）。
      if (d.kind === "bridgeCollapseSidebar") {
        if (bridgeToken === "") return;
        if (sidebarCollapseRequested) return;
        sidebarCollapseRequested = true;
        try { collapseSidebarIfExpanded(); } catch { /* 静默失败，绝不影响其他功能 */ }
        return;
      }
    }


    // —— v0.3.0 图片自由上传：捕获图片字节 + 发送被拒(模型无视觉)自动降级为路径转发 ——
    // 全程仅在该标识为 true（父页面握手时随 bridgeHello 下发 dsh.image.fallback=true）时生效；
    // 未握手或降级关闭时，本段落不改变任何原生行为（与 v0.2.4 保持一致）。
    let imageFallbackEnabled = false; // 是否允许非视觉模型图片降级
    const imageCache = new Map(); // key(imageCacheKey) -> { name, b64, mime }（当前待用的捕获，用后即消费移除）
    let fallbackResendInFlight = false; // 幂等：一个被拒只触发一次重发
    let lastSeenSessionId = ""; // 最近一次对话(session) id，用于会话切换时判定上一对话终止
    let imgNameSeq = 0; // 图片文件名全局递增序号：保证同一毫秒内落盘的多批图片也不重名（防覆盖）

    // —— 临时图片「模型看完即删」生命周期 ——
    // 模型在回合内通过图像工具按路径读取文件，文件必须存活到读取完成。因此每条消息的
    // 临时图按「批次」管理：① 同会话发出下一条消息时立即删除（模型已读完上一条并给出回答）；
    // ② 若不再发消息，TTL（默认 45 秒，测试可经 window.__dshBridgeImageTtlMs 覆盖）兜底自动删——
    //    模型回合内通常数秒即完成图片读取，45 秒既覆盖读取又贴近"看完即删"；
    // ③ 会话新建/删除/切换、页面卸载、扩展停用、手动命令等既有触发全部保留。
    const IMAGE_TTL_MS =
      typeof window.__dshBridgeImageTtlMs === "number" && window.__dshBridgeImageTtlMs > 0
        ? window.__dshBridgeImageTtlMs
        : 45000;
    const pendingBatches = []; // { paths: string[], timer }：已落盘、尚未删除的临时图批次

    // 删除一个批次：从待删表移除（幂等）、清定时器、向扩展宿主发 deleteImages 并从落盘表摘除
    function deleteBatch(batch) {
      const idx = pendingBatches.indexOf(batch);
      if (idx < 0) return;
      pendingBatches.splice(idx, 1);
      if (batch.timer) { clearTimeout(batch.timer); batch.timer = null; }
      if (batch.paths.length === 0) return;
      parent.postMessage(buildDeleteImagesRequest("imgused-" + Date.now(), batch.paths), "*");
      console.log("[dsh-vscode-bridge] image fallback: 临时图片已用完，删除 " + batch.paths.length + " 张: " + batch.paths.join(", "));
    }

    // 立即删除全部待删批次（下一条消息/会话结束/页面卸载等场景）
    function flushAllBatches(reason) {
      if (pendingBatches.length === 0) return;
      const count = pendingBatches.reduce((n, b) => n + b.paths.length, 0);
      for (const batch of [...pendingBatches]) deleteBatch(batch);
      console.log("[dsh-vscode-bridge] image fallback: " + reason + "，立即删除已用完的临时图片 " + count + " 张");
    }

    // 对话终止（新建/删除/切换会话）→ 立即删除已落盘临时图片并清偿缓存。
    // clearCaptures=true 仅用于明确的「新建/删除会话」：此刻尚未进入新会话的输入，
    // 缓存的旧字节不会再被使用；会话切换(仅 prompt 观测)不清 imageCache，
    // 避免误删当前消息刚捕获、正要用于降级的图片。
    function handleConversationEnd(reason, clearCaptures) {
      flushAllBatches("会话" + reason);
      if (clearCaptures && imageCache.size > 0) imageCache.clear();
    }

    // 字节数组 → base64（页面内 btoa 可用；仅用于桥接通道传输，不影响 DSH 原生附件）
    function bytesToBase64(bytes) {
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    }

    // 附件捕获入口：图片类型 + 有指纹 + 未缓存，才把字节缓存起来
    function captureImageFile(file) {
      if (!imageFallbackEnabled) return; // 降级关闭不捕获
      if (!file || typeof file.arrayBuffer !== "function") return;
      if (typeof file.type !== "string" || !file.type.toLowerCase().startsWith("image/")) return;
      const key = imageCacheKey(file);
      if (!key || imageCache.has(key)) return; // 同指纹去重
      file.arrayBuffer()
        .then((buf) => { if (imageCache.has(key)) return; imageCache.set(key, { name: file.name, b64: bytesToBase64(new Uint8Array(buf)), mime: file.type }); })
        .catch(() => {});
    }

    // DOM 附件捕获：change(文件选择)/drop(拖拽)/paste(粘贴) 三路，捕获阶段先于 DSH 处理器
    // 注：本函数在握手成功时由 hello 分支调用（绑定一次即常驻，内部用开关过滤）

    // —— window.open 拦截：VS Code webview 内 window.open 返回 null，导致 DSH 的
    // 登录/联系我们等流程静默卡死。覆盖后：白名单 URL 经桥接转发系统浏览器打开，
    // 返回最小 popup 替身对象（closed/opener/location.replace/assign/href/close/focus/postMessage），
    // 使登录流程拿到对象后可继续操作 location 并最终 close()。
    // 未握手时完全不覆盖，避免普通浏览器环境受影响。
    let windowOpenInstalled = false;
    function installWindowOpenOverride() {
      if (windowOpenInstalled) return;
      windowOpenInstalled = true;
      const origOpen = window.open;
      window.open = function (url, target, features) {
        // 未握手时走原生
        if (bridgeToken === "") return origOpen.call(window, url, target, features);
        const abs = resolveWindowOpenUrl(url, location.href);
        // about:blank / 空串：返回 popup 替身（登录流程靠它拿对象后赋 location）
        if (!abs) {
          return createBridgedPopup(function (absUrl) {
            parent.postMessage(buildOpenExternalMessage(absUrl), "*");
          });
        }
        // 白名单通过：经桥接转发系统浏览器
        if (isAllowedExternalUrl(abs)) {
          parent.postMessage(buildOpenExternalMessage(abs), "*");
          return createBridgedPopup(function (absUrl) {
            parent.postMessage(buildOpenExternalMessage(absUrl), "*");
          });
        }
        // 其它（非 http/https，如 javascript:/file: 等）：调原生保留原行为
        return origOpen.call(window, url, target, features);
      };
    }

    // v99.0.4：监听原生 copy 事件，作为 keydown 拦截的兜底。
    // macOS / VS Code 里 Cmd+C 可能被 Electron 菜单 role 先消费、keydown 到不了页面；
    // 原生 copy 事件仍会触发，此处拦截并走桥接写入系统剪贴板。
    // keydown 路径 preventDefault 后不会再触发原生 copy，故不会双写。
    let nativeCopyListenerInstalled = false;
    function installNativeCopyListener() {
      if (nativeCopyListenerInstalled) return;
      nativeCopyListenerInstalled = true;
      document.addEventListener("copy", function (e) {
        if (bridgeToken === "") return;
        var isTerminal = pasteTargetOf(null, document.activeElement) === "terminal";
        var text = "";
        if (e.clipboardData && typeof e.clipboardData.getData === "function") {
          try { text = e.clipboardData.getData("text/plain") || ""; } catch (_) {}
        }
        if (!text) {
          text = isTerminal ? readXtermSelection() : readSelectionText();
        }
        if (!text) return;
        e.preventDefault();
        e.stopPropagation();
        void copyViaBridge(text);
      });
    }

    function bindImageCapture() {
      if (bindImageCapture.bound) return; bindImageCapture.bound = true;
      document.addEventListener("change", (e) => {
        const t = e.target;
        if (t && t.files) { for (const f of Array.from(t.files)) captureImageFile(f); }
      }, true);
      document.addEventListener("drop", (e) => {
        if (e.dataTransfer && e.dataTransfer.files) { for (const f of Array.from(e.dataTransfer.files)) captureImageFile(f); }
      }, true);
      document.addEventListener("paste", (e) => {
        if (e.clipboardData && e.clipboardData.items) {
          for (const it of Array.from(e.clipboardData.items)) {
            if (it.kind === "file") { const f = it.getAsFile(); if (f) captureImageFile(f); }
          }
        }
      }, true);
    }

    // 经桥接把一张图片落盘到扩展宿主侧（工作区根），成功返回绝对路径，失败/超时返回 null
    function saveImageViaBridge(b64, name, requestId) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 5000);
        function onAck(e) {
          const parsed = parseSaveImageAck(e.data, requestId);
          if (!parsed) return;
          clearTimeout(timer);
          window.removeEventListener("message", onAck);
          resolve(parsed.ok && parsed.path ? parsed.path : null);
        }
        window.addEventListener("message", onAck);
        parent.postMessage(buildSaveImageRequest(requestId, name, b64, undefined), "*");
      });
    }

    // 图片被拒后：只把「本条消息实际包含的图片」（按消息顺序）落盘并组装
    // 「原文 + 图片一/二…：路径」内容 → 以新 rpcId 重发 → 用后从缓存消费移除。
    // 返回重发响应（调用方据此认为发送成功，DSH 不再弹"不支持图像输入"报错）；
    // 任何一步失败或无法落盘时返回 null（调用方回退原生被拒响应，绝不吞用户消息）。
    async function handlePromptImageRejected(parsed, url, init, origFetch) {
      try {
        const payload = unwrapRpcPayload(parsed);
        // 按消息内的顺序把图片块映射到已捕获缓存（匹配 name/data），只取本条消息实际用到的图片
        const used = matchCapturedImages(payload.content,
          Array.from(imageCache.entries()).map(([key, v]) => ({ key, ...v })));
        const pointerLines = [];
        const savedPaths = [];
        for (let i = 0; i < used.length; i++) {
          const entry = used[i];
          const ext = "." + (entry.mime ? entry.mime.split("/")[1].toLowerCase() : "png");
          const name = imageCacheFilename(String(Date.now()) + "-" + (imgNameSeq++), i, ext);
          if (!name) continue; // 扩展名不在白名单：跳过该张
          const p = await saveImageViaBridge(entry.b64, name, "img-" + Date.now() + "-" + i);
          if (p) { savedPaths.push(p); pointerLines.push(buildImagePointerLine(p, i + 1)); }
        }
        if (savedPaths.length === 0) {
          console.warn("[dsh-vscode-bridge] image fallback: 没有可落盘的图片缓存（未打开工作区?），保持原生报错");
          return null; // 无可用落盘：不作降级
        }
        // 消费：本条消息已用到的图片从缓存移除，避免后续消息继续重复引用
        for (const entry of used) {
          if (entry && typeof entry.key === "string") imageCache.delete(entry.key);
        }
        const content = buildTextOnlyContent(payload.content, pointerLines);
        const resendBody = buildTextResendRequest(parsed, content);
        // 重发时剥离原请求的 signal：避免复用可能已中止/中止中的 AbortSignal 导致重发被中途取消
        const { signal: _signal, ...initNoSignal } = init || {};
        const resp = await origFetch(url, { ...initNoSignal, body: JSON.stringify(resendBody) });
        // 登记本批临时图：模型在回合内读取；下一条消息发出时立即删除，TTL 兜底自动删
        const batch = { paths: savedPaths.slice(), timer: null };
        batch.timer = setTimeout(() => deleteBatch(batch), IMAGE_TTL_MS);
        pendingBatches.push(batch);
        console.log("[dsh-vscode-bridge] image fallback: 已把图片改为地址随消息重发（" + savedPaths.length + " 张）: " + savedPaths.join(", ") + "（模型读完后即删）");
        return resp;
      } catch (err) {
        // 降级全程失败：返回 null，由调用方回退原生被拒响应（绝不吞用户消息）
        console.error("[dsh-vscode-bridge] image fallback failed:", err);
        return null;
      } finally {
        fallbackResendInFlight = false;
      }
    }

    // 拦截 RPC 传输：① 宿主打开文件（统一接管）；② prompt RPC 的图片降级。
    // DSH 的 ApiClient.doFetch 即 globalThis.fetch，本包装是页面上所有 RPC 的必经之路。
    function interceptPromptFetch() {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        // —— 前置拦截：DSH 请求宿主打开文件 ——
        // DOM 拦截之外的兜底网：无论 UI 元素形态怎么改版，只要 DSH 仍经 RPC 让宿主打开文件，
        // 就在这里接管——转发扩展宿主在当前窗口打开（showTextDocument），并伪造 server-response
        // 成功响应让 DSH 无感（rpcId 回显 + result.ok/opened:true）；后端不被调用 → 系统默认应用不弹出。
        // 端点与「哪些动作该放行」的判定在 core.js.extractOpenPathRequest（纯逻辑、可单测）：
        //   dsh 0.1.7+ 走 typert RPC，端点为 **斜杠** 形式 `session/openWorkspacePath`，
        //   参数在 `payload.args.request`（args 按参数 wire 名索引的普通对象，非位置数组）；
        //   旧版（≤0.1.0-rc.6）点号 `host.openPath` + `payload.path` 保留兼容。
        // 未握手（普通浏览器）不干涉。
        if (bridgeToken !== "" && init && init.method === "POST" && typeof init.body === "string" && init.body !== "") {
          try {
            const parsed = JSON.parse(init.body);
            const openPath = extractOpenPathRequest(parsed);
            if (openPath !== "") {
              parent.postMessage(buildOpenFileMessage(openPath), "*");
              console.log("[dsh-vscode-bridge] openPath 接管：转发扩展宿主打开 " + openPath);
              return new Response(JSON.stringify({
                type: "server-response",
                rpcId: typeof parsed.rpcId === "string" ? parsed.rpcId : "rpc-id",
                result: { ok: true, value: { opened: true } },
              }), { status: 200, headers: { "content-type": "application/json" } });
            }
          } catch { /* 非 JSON/形状不符：放行 */ }
        }
        // 工作区同步（必须在 origFetch 之前覆盖）：DSH 前端 session.create 总会带全局最近工作区的
        // workspaceId；多窗口共享同一 3080 时，须强制覆盖为本窗口工作区，否则新会话仍落旧工作区。
        // 兼容两代协议：0.1.7+ 斜杠格式 "session/create" + workspaceId 在 payload.args.request 下；
        // 旧版点号格式 "session.create" + workspaceId 在 payload 下。
        const sessionCreateDot = '"session.create"';
        const sessionCreateSlash = '"session/create"';
        if (init && init.method === "POST" && typeof init.body === "string" && init.body !== "" && (init.body.indexOf(sessionCreateDot) !== -1 || init.body.indexOf(sessionCreateSlash) !== -1)) {
          try {
            const origWs = (init.body.match(/"workspaceId":"[^"]*"/) || [null])[0];
            if (bridgeWorkspaceId !== "") {
              if (init.body.indexOf('"workspaceId"') !== -1) {
                init.body = init.body.replace(/"workspaceId":"[^"]*"/g, '"workspaceId":"' + bridgeWorkspaceId + '"');
              } else {
                // 0.1.7+: workspaceId 在 payload.args.request 下；旧版在 payload 下
                const methodStr = init.body.indexOf(sessionCreateSlash) !== -1 ? sessionCreateSlash : sessionCreateDot;
                const patchIdx = init.body.indexOf(methodStr);
                const argsIdx = init.body.indexOf('"args"', patchIdx);
                if (argsIdx !== -1) {
                  const requestIdx = init.body.indexOf('"request"', argsIdx);
                  if (requestIdx !== -1) {
                    const reqBrace = init.body.indexOf('{', requestIdx);
                    if (reqBrace !== -1) {
                      init.body = init.body.slice(0, reqBrace + 1) + '"workspaceId":"' + bridgeWorkspaceId + '",' + init.body.slice(reqBrace + 1);
                    }
                  }
                }
                // 兜底旧版：payload 直接下插
                if (init.body.indexOf('"workspaceId"') === -1) {
                  const insertAfter = init.body.indexOf('"payload"', patchIdx);
                  const bracePos = insertAfter !== -1 ? init.body.indexOf('{', insertAfter) : -1;
                  if (bracePos !== -1) {
                    init.body = init.body.slice(0, bracePos + 1) + '"workspaceId":"' + bridgeWorkspaceId + '",' + init.body.slice(bracePos + 1);
                  }
                }
              }
            }
            const methodLabel = init.body.indexOf(sessionCreateSlash) !== -1 ? "session/create" : "session.create";
            console.log("[dsh-vscode-bridge] " + methodLabel + " @ " + Date.now() + " bridgeWs=" + (bridgeWorkspaceId || "none") + " ws=" + (origWs || "none"));
          } catch { /* 覆盖失败不阻断 session.create */ }
        }
        const res = await origFetch(input, init);
        try {
          if (!imageFallbackEnabled || bridgeToken === "") return res;
          if (!init || init.method !== "POST" || typeof init.body !== "string" || init.body === "") return res;
          const parsed = JSON.parse(init.body);
          // DSH 线格式：请求体为 { type, method, rpcId, payload }，业务 content 在 payload 下（payload 透传形态也兼容）
          const payload = unwrapRpcPayload(parsed);
          // —— 对话生命周期：新建/删除会话或 prompt 观测到会话 id 变更 → 上一对话终止，清理临时图片 ——
          const method = parsed && typeof parsed.method === "string" ? parsed.method : "";
          const sessionId = payload && typeof payload.sessionId === "string" ? payload.sessionId : "";
          if (method === "session.create" || method === "session/create") {
            handleConversationEnd("新建", true);
          }
          else if (method === "session.delete" || method === "session/delete") handleConversationEnd("删除", true);
          else if (sessionId !== "" && lastSeenSessionId !== "" && sessionId !== lastSeenSessionId) {
            handleConversationEnd("切换", false); // 保留当前消息刚捕获的图片（不清 imageCache）
          }
          if (sessionId !== "") lastSeenSessionId = sessionId;
          // 同会话继续发送消息：上一条消息的临时图模型已读完并已回答，立即删除（TTL 无需等待）
          if (method === "session.prompt" || method === "session/prompt") flushAllBatches("下一条消息");
          if (!payload || !Array.isArray(payload.content) || !isPromptWithImages(payload.content)) return res;
          const clone = res.clone();
          let respJson = null;
          try { respJson = await clone.json(); } catch {}
          if (!detectModelReject(respJson)) return res;
          console.log("[dsh-vscode-bridge] image fallback: 模型不支持图片，落盘并改为地址重发");
          if (fallbackResendInFlight) { console.log("[dsh-vscode-bridge] image fallback: 已有进行中的降级，保持原生响应"); return res; }
          // input 多为 URL 实例（.href）；resolveFetchUrl 兼容 string/URL/Request 三种
          const u = resolveFetchUrl(input);
          if (u === "") { console.warn("[dsh-vscode-bridge] image fallback: 无法解析请求 URL，保持原生报错"); return res; }
          fallbackResendInFlight = true;
          const patched = await handlePromptImageRejected(parsed, u, init, origFetch);
          if (!patched) return res; // 降级失败/无法落盘：回退原生被拒响应（不吞错误）
          // 用「原请求身份(rpcId)」把重发响应交回调用方：DSH 按发送成功处理
          console.log("[dsh-vscode-bridge] image fallback: 已用重发成功响应顶替被拒响应");
          return typeof parsed.rpcId === "string"
            ? await rewriteRpcId(patched, parsed.rpcId)
            : patched;
        } catch {}
        return res;
      };
    }

    // 页面卸载清理：删除本次已由本页落盘的缓存图片（避免长期占用工作区存储）
    function bindPageCleanup() {
      window.addEventListener("pagehide", () => {
        flushAllBatches("页面卸载");
      });
    }

    // —— CSS 锚点定位回退（WebKit 兼容）——
    // 背景：DSH 网页用 CSS Anchor Positioning（anchor-name / position-anchor /
    // anchor() / position-try-fallbacks）把 portal 菜单、气泡、选择器贴到触发按钮旁。
    // Chromium 支持这些特性；RSCode 等基于 WebKit 的 VS Code 兼容编辑器不支持，
    // 含 anchor() 的 top/left/inset 声明会被整条丢弃 → position:fixed 元素退回
    // static 位置，浮层出现在 webview 角落（常见左上/右下）。这里在不支持时用
    // getBoundingClientRect 计算坐标并写入 !important 内联样式；支持时直接不安装，
    // VS Code（Chromium）行为零变化。
    let anchorFallbackLastTrigger = null;
    let anchorFallbackLastHovered = null;
    // 最近一次指针位置：仅悬停预览卡（HoverCard compact）允许持续跟踪鼠标；
    // 已打开需固定锚点的浮层期间会冻结，避免鼠标移动污染锚点候选。
    let anchorFallbackPointer = { x: null, y: null };
    // 最近一次按下/点击（一次性）的指针坐标与命中元素：无真实锚点时作为一次性回退锚点，
    // 只随 pointerdown/click 更新，pointermove 不改变它。
    let anchorFallbackLastPress = null;
    // 已定位的非悬停卡浮层：存在期间冻结 pointerover/pointermove 的悬停/指针记录。
    let anchorFallbackPinnedPopups = typeof Set === "function" ? new Set() : null;
    // 真实锚点矩形不可用（0×0 包裹层）时的兜底元素快照：按浮层缓存，后续复用避免随指针漂移。
    let anchorFallbackZeroRectFallback = typeof WeakMap === "function" ? new WeakMap() : null;
    let anchorFallbackScheduled = false;
    let anchorFallbackLastSync = 0;
    let anchorFallbackResizeObserver = null;
    let anchorFallbackInFlush = false;
    let anchorFallbackFlushAgain = false;
    let anchorFallbackPendingFull = false;
    let anchorFallbackPendingTargets = [];
    const anchorFallbackObserved = typeof WeakSet === "function" ? new WeakSet() : null;
    // 首帧防闪：新浮层在完成第一次定位前先 visibility:hidden（MutationObserver 微任务
    // 早于绘制，隐藏与显示可能同一次任务内完成，正常路径用户看不到任何隐藏过程）。
    const anchorFallbackGuard = typeof WeakMap === "function" ? new WeakMap() : null;
    const anchorFallbackSeen = typeof WeakSet === "function" ? new WeakSet() : null;
    // 自有 style 写入快照：MutationObserver 会观察 style，回退自身写入不应再触发定位。
    const anchorFallbackSelfStyle = typeof WeakMap === "function" ? new WeakMap() : null;
    // 上次定位几何缓存：内容/锚点/视口未变时跳过写入，避免重复 style mutation 与重排。
    const anchorFallbackGeometry = typeof WeakMap === "function" ? new WeakMap() : null;
    // 定位失败重试去重：同一元素只保留一条重试链。
    const anchorFallbackRetrying = typeof WeakSet === "function" ? new WeakSet() : null;

    // 读元素的锚点相关内联样式：先读标准 CSS 属性；WebKit 不识别这两个属性时，
    // React 的 style={{ positionAnchor, anchorName }} 会退化成 CSSStyleDeclaration
    // 上的同名 expando（实测可读），因此必须再读 camelCase 一份。
    function readAnchorStyleValue(el, dashed, camel) {
      try {
        const direct = el.style.getPropertyValue(dashed);
        if (direct) return String(direct).trim();
        const expando = el.style[camel];
        return typeof expando === "string" ? expando.trim() : "";
      } catch {
        return "";
      }
    }

    function findElementByAnchorName(name, hint) {
      if (!name) return null;
      // 先用「最近悬停/点击目标的祖先链」定位：React 的 style={{anchorName}} 在 WebKit
      // 只会变成 CSSStyleDeclaration expando，不会写进 style 属性，[style] 选择器抓不到。
      for (let el = hint; el != null; el = el.parentElement) {
        if (readAnchorStyleValue(el, "anchor-name", "anchorName") === name) return el;
      }
      const candidates = document.querySelectorAll("[style]");
      for (const el of candidates) {
        if (readAnchorStyleValue(el, "anchor-name", "anchorName") === name) return el;
      }
      return null;
    }

    function findElementByAriaControls(id) {
      if (!id) return null;
      const candidates = document.querySelectorAll("[aria-controls]");
      for (const el of candidates) {
        if (el.getAttribute("aria-controls") === id) return el;
      }
      return null;
    }

    // 记录最近一次被按下的触发控件：Menu 的 portal 浮层与触发按钮没有 DOM 父子关系，
    // 且 Menu 用 style.setProperty("anchor-name", …) 写锚点名（WebKit 会忽略该属性），
    // 只能靠「刚被点击、当前 aria-expanded/aria-haspopup 的控件」找回锚点。
    // 悬浮预览卡没有点击事件，只能靠最近一次悬停目标找回锚点（再沿祖先链找 anchorName）。
    function hasActivePinnedAnchorPopup() {
      if (!anchorFallbackPinnedPopups) return false;
      for (const el of anchorFallbackPinnedPopups) {
        if (el && el.isConnected) return true;
        anchorFallbackPinnedPopups.delete(el);
      }
      return false;
    }

    function rememberAnchorFallbackHover(event) {
      // 固定锚点的浮层（菜单/选择器等）打开后冻结悬停与指针追踪：
      // 鼠标移动只应影响悬停预览卡，不得改变已锚定浮层的位置。
      if (hasActivePinnedAnchorPopup()) return;
      const target = event && event.target;
      if (target && target.nodeType === 1) anchorFallbackLastHovered = target;
      const x = event && event.clientX;
      const y = event && event.clientY;
      if (typeof x === "number" && typeof y === "number" && isFinite(x) && isFinite(y)) {
        anchorFallbackPointer = { x: x, y: y };
      }
    }

    // 指针当前指向的元素（排除浮层自身，避免卡在指针下方时把卡片当锚点）。
    function hoverPointTarget(popup) {
      const x = anchorFallbackPointer.x;
      const y = anchorFallbackPointer.y;
      if (x === null || y === null || typeof document.elementFromPoint !== "function") return null;
      let el = null;
      try { el = document.elementFromPoint(x, y); } catch { return null; }
      if (!el) return null;
      if (popup && (el === popup || (typeof popup.contains === "function" && popup.contains(el)))) return null;
      return el;
    }

    function rememberAnchorFallbackTrigger(event) {
      try {
        const target = event && event.target;
        if (target && typeof target.closest === "function") {
          const trigger = target.closest("[aria-haspopup], [aria-expanded], button");
          if (trigger) anchorFallbackLastTrigger = trigger;
        }
        const x = event && event.clientX;
        const y = event && event.clientY;
        if (typeof x === "number" && typeof y === "number" && isFinite(x) && isFinite(y)) {
          let pointTarget = null;
          if (typeof document.elementFromPoint === "function") {
            try { pointTarget = document.elementFromPoint(x, y); } catch { pointTarget = null; }
          }
          if (!pointTarget || pointTarget.nodeType !== 1) pointTarget = target && target.nodeType === 1 ? target : null;
          anchorFallbackLastPress = { x: x, y: y, target: pointTarget };
        }
      } catch { /* 忽略 */ }
    }

    // 收集需要回退定位的浮层：
    //  ① 内联 position-anchor 的元素（Menu 卡片、PickerPopover、HoverCard、星期/时钟选择器等）；
    //  ② 通过 aria-controls ↔ aria-expanded 关联、且已 position:fixed 的弹出层
    //    （ModelSelect 把 position-anchor 写在 CSS 里，运行时读不到内联值）。
    function collectAnchorFallbackTargets() {
      const targets = [];
      if (!document.body) return targets;
      const styled = document.body.querySelectorAll("[style]");
      for (const el of styled) {
        if (readAnchorStyleValue(el, "position-anchor", "positionAnchor")) targets.push(el);
      }
      const controllers = document.querySelectorAll('[aria-controls][aria-expanded="true"]');
      for (const controller of controllers) {
        const id = controller.getAttribute("aria-controls");
        if (!id) continue;
        const popup = document.getElementById(id);
        if (!popup || targets.indexOf(popup) !== -1) continue;
        let position = "";
        try { position = window.getComputedStyle(popup).position; } catch { /* 忽略 */ }
        if (position === "fixed") targets.push(popup);
      }
      return targets;
    }

    // 解析浮层对应的锚点元素与来源：按可靠性依次回退。
    // 关键约束：有真实锚点（显式 anchor-name / aria-controls 触发控件 / 最近点击的触发控件）时
    // 绝不使用鼠标实时位置或最近悬停目标；无真实锚点时才允许一次性点击坐标/悬停回退。
    function resolveAnchorFallback(el) {
      const ident = readAnchorStyleValue(el, "position-anchor", "positionAnchor");
      if (ident && ident.indexOf("var(") !== 0) {
        // 显式 anchor-name：只在稳定提示（触发控件/按下命中元素/悬停目标）的祖先链上找，
        // 再全局按名扫描；不依赖鼠标实时坐标。
        const hints = [
          anchorFallbackLastTrigger,
          anchorFallbackLastPress && anchorFallbackLastPress.target,
          anchorFallbackLastHovered,
        ];
        for (const hint of hints) {
          const byName = findElementByAnchorName(ident, hint);
          if (byName) return { anchor: byName, pointerBased: false };
        }
      }
      const byControls = findElementByAriaControls(el.id);
      if (byControls) return { anchor: byControls, pointerBased: false };
      const hoverCard = isHoverCardPopup(el);
      if (hoverCard) {
        // 悬停预览卡（tips）设计上跟随鼠标：允许使用实时指针位置/最近悬停目标。
        const pointTarget = hoverPointTarget(el);
        if (pointTarget && pointTarget.isConnected) return { anchor: pointTarget, pointerBased: true };
        if (anchorFallbackLastHovered && anchorFallbackLastHovered.isConnected) {
          return { anchor: anchorFallbackLastHovered, pointerBased: true };
        }
      }
      // 非悬停卡：优先真实触发控件（点击/键盘打开），不使用鼠标当前位置。
      if (anchorFallbackLastTrigger && anchorFallbackLastTrigger.isConnected) {
        return { anchor: anchorFallbackLastTrigger, pointerBased: false };
      }
      // 无真实锚点：使用最近一次按下/点击时的命中元素作为一次性回退锚点（pointermove 不更新）。
      const pressTarget = anchorFallbackLastPress && anchorFallbackLastPress.target;
      if (pressTarget && pressTarget.isConnected && !(el.contains && el.contains(pressTarget))) {
        return { anchor: pressTarget, pointerBased: true };
      }
      if (anchorFallbackLastHovered && anchorFallbackLastHovered.isConnected) {
        return { anchor: anchorFallbackLastHovered, pointerBased: true };
      }
      const expanded = document.querySelectorAll('[aria-expanded="true"][aria-haspopup]');
      return expanded.length === 1 ? { anchor: expanded[0], pointerBased: false } : null;
    }

    // 记录回退刚写入的 style 快照，供 MutationObserver 过滤自身产生的 style mutation。
    function markAnchorFallbackStyleWrite(el) {
      if (!anchorFallbackSelfStyle || !el) return;
      try { anchorFallbackSelfStyle.set(el, el.getAttribute("style") || ""); } catch { /* 忽略 */ }
    }

    // 只在值确实变化时写入：MutationObserver 会观察 style，重复写入会自激成死循环。
    function setAnchorFallbackStyle(el, prop, value) {
      try {
        if (el.style.getPropertyValue(prop) === value && el.style.getPropertyPriority(prop) === "important") return;
        el.style.setProperty(prop, value, "important");
        markAnchorFallbackStyleWrite(el);
      } catch { /* 忽略单条写入失败 */ }
    }

    // 悬浮预览卡（HoverCard compact）用 --dsh-hover-preview-fade 内联变量标记自身。
    function isHoverCardPopup(el) {
      return !el.getAttribute("data-anchor-side")
        && el.style.getPropertyValue("--dsh-hover-preview-fade") !== "";
    }

    function applyAnchorFallbackPosition(el) {
      const hoverCard = isHoverCardPopup(el);
      // 非悬停卡浮层一旦开始定位即登记为固定浮层，冻结悬停/指针追踪。
      if (!hoverCard && anchorFallbackPinnedPopups) {
        try { anchorFallbackPinnedPopups.add(el); } catch { /* 忽略 */ }
      }
      const resolved = resolveAnchorFallback(el);
      const anchor = resolved && resolved.anchor;
      const pointerBased = !!(resolved && resolved.pointerBased);
      if (!anchor || !el.isConnected) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
      let anchorRect = anchor.getBoundingClientRect();
      // 锚点容器可能只是包裹一层脱离文档流的子节点（自身 0×0）：
      //  - 指针来源锚点（悬停卡/无真实锚点一次性点击）：按指针命中/悬停目标兜底；
      //  - 真实锚点：兜底元素按浮层缓存一次，后续复用，避免鼠标移动时兜底矩形跟着漂移。
      if (!isUsableAnchorRect(anchorRect)) {
        let fallbacks = null;
        const cached = anchorFallbackZeroRectFallback ? anchorFallbackZeroRectFallback.get(el) : null;
        if (!pointerBased && cached && cached.anchor === anchor) {
          fallbacks = [cached.candidate];
        } else if (pointerBased) {
          fallbacks = [hoverPointTarget(el), anchorFallbackLastHovered, anchorFallbackLastPress && anchorFallbackLastPress.target];
        } else {
          fallbacks = [anchorFallbackLastHovered, anchorFallbackLastTrigger, anchorFallbackLastPress && anchorFallbackLastPress.target];
        }
        for (const candidate of fallbacks) {
          if (!candidate || !candidate.isConnected) continue;
          const candidateRect = candidate.getBoundingClientRect();
          if (isUsableAnchorRect(candidateRect)) {
            anchorRect = candidateRect;
            if (!pointerBased && anchorFallbackZeroRectFallback) {
              try { anchorFallbackZeroRectFallback.set(el, { anchor: anchor, candidate: candidate }); } catch { /* 忽略 */ }
            }
            break;
          }
        }
      }
      // 悬浮预览卡（HoverCard compact）在 Chromium 里贴在行的右/左侧（position-area），
      // 默认按“下方”回退会盖住下一行；用其自带的 --dsh-hover-preview-fade 标记识别，
      // 优先贴在右侧（右侧放不下自动翻到左侧）。
      const sideHint = el.getAttribute("data-anchor-side") || (hoverCard ? "right" : "");
      const alignHint = el.getAttribute("data-anchor-align") || "";
      const placement = resolveAnchoredPlacement({
        anchor: {
          left: anchorRect.left, top: anchorRect.top,
          right: anchorRect.right, bottom: anchorRect.bottom,
          width: anchorRect.width, height: anchorRect.height,
        },
        popup: { width: rect.width, height: rect.height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        side: sideHint,
        align: alignHint,
      });
      const matchWidth = el.hasAttribute("data-match-anchor-width") && anchorRect.width > 0;
      const cap = Math.max(0, window.innerWidth - 2 * ANCHOR_FALLBACK_MARGIN);
      const minWidth = matchWidth ? Math.min(anchorRect.width, cap) : -1;
      const geometry = {
        anchorLeft: anchorRect.left, anchorTop: anchorRect.top,
        anchorRight: anchorRect.right, anchorBottom: anchorRect.bottom,
        popupWidth: rect.width, popupHeight: rect.height,
        viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
        minWidth: minWidth, sideHint: sideHint, alignHint: alignHint,
      };
      const previous = anchorFallbackGeometry ? anchorFallbackGeometry.get(el) : null;
      // 几何未变且回退样式仍在：跳过全部写入（二级菜单仍保持原位时可零 mutation）。
      if (previous && previous.sideHint === sideHint && previous.alignHint === alignHint
        && previous.minWidth === minWidth && isSameAnchorFallbackGeometry(previous, geometry)
        && el.style.getPropertyValue("position") === "fixed"
        && el.style.getPropertyPriority("position") === "important") {
        applyAnchorFallbackMenuBackings(el);
        return true;
      }
      setAnchorFallbackStyle(el, "position", "fixed");
      setAnchorFallbackStyle(el, "top", placement.top + "px");
      setAnchorFallbackStyle(el, "left", placement.left + "px");
      setAnchorFallbackStyle(el, "right", "auto");
      setAnchorFallbackStyle(el, "bottom", "auto");
      setAnchorFallbackStyle(el, "margin", "0");
      // DSH 用 anchor-size(width) 让菜单与触发按钮等宽，WebKit 会丢弃该声明，
      // 这里按锚点宽度补一个 min-width（不超视口，避免横向溢出）。
      if (matchWidth) setAnchorFallbackStyle(el, "min-width", minWidth + "px");
      if (anchorFallbackGeometry) anchorFallbackGeometry.set(el, geometry);
      // 菜单定位写入新 top/left 后重新测量矩形，再同步 backing，避免用写入前的旧 rect 造成错位。
      applyAnchorFallbackMenuBackings(el);
      return true;
    }

    // 把背景覆盖到菜单矩形上（rect 由调用方一次性测好，避免重复 getBoundingClientRect）。
    function applyAnchorFallbackBackingRect(el, rect) {
      if (!rect || (rect.width === 0 && rect.height === 0)) return;
      setAnchorFallbackStyle(el, "position", "fixed");
      setAnchorFallbackStyle(el, "left", rect.left + "px");
      setAnchorFallbackStyle(el, "top", rect.top + "px");
      setAnchorFallbackStyle(el, "width", rect.width + "px");
      setAnchorFallbackStyle(el, "height", rect.height + "px");
      setAnchorFallbackStyle(el, "right", "auto");
      setAnchorFallbackStyle(el, "bottom", "auto");
    }

    // 按共享 --dsh-menu-anchor 找到对应 backing 并覆盖到给定菜单矩形（菜单定位时同帧完成）。
    function applyAnchorFallbackBackingsForMenu(menu, rect) {
      const key = menu.style.getPropertyValue("--dsh-menu-anchor");
      if (!key) return;
      const backings = document.querySelectorAll("[data-menu-backing]");
      for (const backing of backings) {
        if (backing.style.getPropertyValue("--dsh-menu-anchor") === key) applyAnchorFallbackBackingRect(backing, rect);
      }
    }

    // 菜单样式写入完成（含重试路径）后重新测量自身矩形并同步 backing；无 backing 标记时零开销。
    function applyAnchorFallbackMenuBackings(menu) {
      let key = "";
      try { key = menu.style.getPropertyValue("--dsh-menu-anchor"); } catch { key = ""; }
      if (!key) return;
      let menuRect = null;
      try { menuRect = menu.getBoundingClientRect(); } catch { menuRect = null; }
      if (menuRect) applyAnchorFallbackBackingsForMenu(menu, menuRect);
    }

    // macOS 下 MenuSurface 还会 portal 一层不透明背景（锚点同样失效 → 0×0 或错位）。
    // 按共享的 --dsh-menu-anchor 变量找到对应菜单，直接把背景覆盖到菜单矩形上。
    function applyAnchorFallbackBacking(el) {
      const key = el.style.getPropertyValue("--dsh-menu-anchor");
      if (!key) return;
      const menus = document.querySelectorAll("[data-menu-material]");
      for (const menu of menus) {
        if (menu.style.getPropertyValue("--dsh-menu-anchor") !== key) continue;
        const rect = menu.getBoundingClientRect();
        applyAnchorFallbackBackingRect(el, rect);
        return;
      }
    }

    // 首次定位前临时隐藏（保留元素原有的 visibility，恢复时原样还原/移除本属性）。
    function hideAnchorFallbackUntilPositioned(el) {
      if (!anchorFallbackGuard) return;
      if (anchorFallbackGuard.has(el)) return;
      const previous = [el.style.getPropertyValue("visibility"), el.style.getPropertyPriority("visibility")];
      anchorFallbackGuard.set(el, previous);
      try {
        el.style.setProperty("visibility", "hidden", "important");
        markAnchorFallbackStyleWrite(el);
      } catch { /* 忽略 */ }
    }

    function revealAnchorFallback(el) {
      if (!anchorFallbackGuard) return;
      const previous = anchorFallbackGuard.get(el);
      if (previous === undefined) return;
      anchorFallbackGuard.delete(el);
      try {
        if (previous[0] !== "" || previous[1] !== "") el.style.setProperty("visibility", previous[0], previous[1]);
        else el.style.removeProperty("visibility");
        markAnchorFallbackStyleWrite(el);
      } catch { /* 忽略 */ }
    }

    // 对单个浮层：首次出现先隐藏 → 测量定位 → 成功即恢复；失败保持隐藏并排重试，
    // 重试有上限，避免元素永久不可见（此时按原样显示，退回旧行为）。
    function positionAnchorFallbackTarget(el, retries) {
      if (!el || !el.isConnected || el.hasAttribute("data-menu-backing")) return;
      if (anchorFallbackResizeObserver && anchorFallbackObserved && !anchorFallbackObserved.has(el)) {
        anchorFallbackObserved.add(el);
        anchorFallbackResizeObserver.observe(el);
      }
      const firstSight = anchorFallbackSeen === null || !anchorFallbackSeen.has(el);
      if (firstSight && anchorFallbackSeen) {
        anchorFallbackSeen.add(el);
        hideAnchorFallbackUntilPositioned(el);
      }
      let positioned = false;
      try { positioned = applyAnchorFallbackPosition(el) === true; } catch { positioned = false; }
      if (positioned) {
        if (anchorFallbackRetrying) anchorFallbackRetrying.delete(el);
        revealAnchorFallback(el);
        return;
      }
      const attempt = retries === undefined ? 0 : retries;
      if (attempt < 20) {
        if (anchorFallbackRetrying && anchorFallbackRetrying.has(el)) return;
        if (anchorFallbackRetrying) anchorFallbackRetrying.add(el);
        setTimeout(function () {
          if (anchorFallbackRetrying) anchorFallbackRetrying.delete(el);
          if (el.isConnected) positionAnchorFallbackTarget(el, attempt + 1);
        }, 16);
        return;
      }
      // 兜底：多次仍失败就恢复可见，绝不把界面永久藏住。
      if (anchorFallbackRetrying) anchorFallbackRetrying.delete(el);
      revealAnchorFallback(el);
    }

    function positionAnchorFallbackBackings() {
      const backings = document.querySelectorAll("[data-menu-backing]");
      for (const backing of backings) applyAnchorFallbackBacking(backing);
    }

    // 统一刷新入口：重入保护 + 单次测量定位目标与 backing，防止 Observer 写样式自激。
    function runAnchorFallbackWork(full, pendingTargets) {
      if (anchorFallbackInFlush) {
        if (full) anchorFallbackPendingFull = true;
        for (const el of pendingTargets || []) {
          if (anchorFallbackPendingTargets.indexOf(el) === -1) anchorFallbackPendingTargets.push(el);
        }
        anchorFallbackFlushAgain = true;
        ensureAnchorFallbackTimer();
        return;
      }
      anchorFallbackInFlush = true;
      anchorFallbackLastSync = Date.now();
      try {
        const targets = full ? collectAnchorFallbackTargets() : (pendingTargets || []);
        for (const el of targets) {
          if (!el || !el.isConnected) continue;
          if (!full && !isAnchorFallbackCandidate(el)) continue;
          positionAnchorFallbackTarget(el);
        }
        positionAnchorFallbackBackings();
      } catch (error) {
        console.warn("[dsh-vscode-bridge] anchor fallback failed: " + String((error && error.message) || error));
      } finally {
        anchorFallbackInFlush = false;
        if (anchorFallbackFlushAgain) {
          anchorFallbackFlushAgain = false;
          ensureAnchorFallbackTimer();
        }
      }
    }

    // 首次安装/显式全量刷新：同步全量扫描一次（滚动、缩放、ResizeObserver 走 16ms 合并）。
    function positionAnchorFallbacks() {
      anchorFallbackScheduled = false;
      anchorFallbackPendingFull = false;
      anchorFallbackPendingTargets = [];
      runAnchorFallbackWork(true, []);
    }

    // 用 setTimeout 而非 requestAnimationFrame：编辑器后台/未聚焦时 rAF 可能被暂停，
    // 而浮层仍需立即落位；16ms 合并且足够早，避免持续重排。
    function ensureAnchorFallbackTimer() {
      if (anchorFallbackScheduled) return;
      anchorFallbackScheduled = true;
      setTimeout(function () {
        anchorFallbackScheduled = false;
        if (anchorFallbackInFlush) {
          anchorFallbackFlushAgain = true;
          ensureAnchorFallbackTimer();
          return;
        }
        const full = anchorFallbackPendingFull;
        const pending = anchorFallbackPendingTargets;
        anchorFallbackPendingFull = false;
        anchorFallbackPendingTargets = [];
        runAnchorFallbackWork(full, pending);
      }, 16);
    }

    function scheduleAnchorFallback() {
      anchorFallbackPendingFull = true;
      ensureAnchorFallbackTimer();
    }

    function scheduleAnchorFallbackTargets(targets) {
      for (const el of targets || []) {
        if (!el || anchorFallbackPendingTargets.indexOf(el) !== -1) continue;
        anchorFallbackPendingTargets.push(el);
      }
      ensureAnchorFallbackTimer();
    }

    // 判断一个元素是否属于需要回退定位的浮层（供增量扫描使用）。
    function isAnchorFallbackCandidate(el) {
      if (!el || el.nodeType !== 1) return false;
      if (readAnchorStyleValue(el, "position-anchor", "positionAnchor")) return true;
      if (!el.id) return false;
      const controller = findElementByAriaControls(el.id);
      if (!controller || controller.getAttribute("aria-expanded") !== "true") return false;
      let position = "";
      try { position = window.getComputedStyle(el).position; } catch { return false; }
      return position === "fixed";
    }

    // 只扫描本次新增的子树（流式输出新增的多是文本节点，开销可忽略）。
    function collectAnchorFallbackTargetsIn(nodes) {
      const targets = [];
      const push = (el) => {
        if (targets.indexOf(el) === -1 && isAnchorFallbackCandidate(el)) targets.push(el);
      };
      for (const node of nodes) {
        if (!node || node.nodeType !== 1) continue;
        push(node);
        if (typeof node.querySelectorAll !== "function") continue;
        const styled = node.querySelectorAll("[style]");
        for (const el of styled) push(el);
      }
      return targets;
    }

    // 祖先链查找的层级上限：浮层容器通常就在新增节点上方数层，避免流式输出热路径无限上溯。
    const ANCHOR_FALLBACK_ANCESTOR_MAX_DEPTH = 12;
    // 廉价候选判定：只读内联属性/style，避免每层祖先都做整页 aria-controls 查询。
    function isFastAnchorFallbackCandidate(el) {
      if (readAnchorStyleValue(el, "position-anchor", "positionAnchor")) return true;
      try {
        if (el.hasAttribute("data-menu-material")) return true;
        if (el.style && el.style.getPropertyValue("--dsh-menu-anchor") !== "") return true;
      } catch { /* 忽略 */ }
      return false;
    }
    // 新增节点可能只是浮层内部的内容替换（如 Permission Mode 二级 pane）：
    // 向上找最近的候选浮层祖先，让菜单在绘制前按新尺寸重新定位。
    function findAnchorFallbackCandidateAncestor(el) {
      let current = el ? el.parentElement : null;
      let depth = 0;
      while (current && current.nodeType === 1 && depth < ANCHOR_FALLBACK_ANCESTOR_MAX_DEPTH) {
        if (isFastAnchorFallbackCandidate(current)) return current;
        // 带 id 的元素才可能需要 aria-controls 关联判定（整页查询成本高，仅在必要时触发）。
        if (current.id && isAnchorFallbackCandidate(current)) return current;
        current = current.parentElement;
        depth += 1;
      }
      return null;
    }

    // MutationObserver 回调（微任务，先于绘制）：
    //  - 新增元素：同步增量定位（含浮层内部 pane 替换时的祖先浮层）与 backing 刷新，首帧不闪；
    //  - 属性变化命中可见候选（含 aria-controls 关联 popup）：同步定位，避免首帧闪烁；
    //  - 容器属性变更后的子树扫描：16ms 合并定向刷新；
    //  - 非候选元素（锚点/祖先/body/html）属性变更：16ms 合并全量刷新，兜底布局位移；
    //  - 回退自身写的 style 直接忽略，杜绝 Observer 自激。
    function handleAnchorFallbackMutations(records) {
      const added = [];
      const dirtyTargets = [];
      const syncAttributeTargets = [];
      const summary = [];
      let needsFullRefresh = false;
      const pushUnique = (list, el) => {
        if (!el || list.indexOf(el) === -1) list.push(el);
      };
      const pushDirty = (el) => {
        if (!el || el.nodeType !== 1) return;
        pushUnique(dirtyTargets, el);
      };
      for (const record of records) {
        if (!record) continue;
        if (record.type === "childList") {
          let addedElementCount = 0;
          for (const node of record.addedNodes) {
            if (node && node.nodeType === 1) {
              added.push(node);
              addedElementCount += 1;
            }
          }
          summary.push({ type: "childList", addedElementCount: addedElementCount });
          continue;
        }
        if (record.type !== "attributes") continue;
        const target = record.target && record.target.nodeType === 1 ? record.target : null;
        if (!target) continue;
        if (record.attributeName === "style" && anchorFallbackSelfStyle) {
          const expected = anchorFallbackSelfStyle.get(target);
          if (expected !== undefined) {
            let current = "";
            try { current = target.getAttribute("style") || ""; } catch { current = ""; }
            // 一次定位会写多条 style，Observer 会为每条记录各产生一个 mutation record；
            // 匹配时保留快照，避免同批次后续自身记录被误判为外部变更（重复排期）。
            // 自身写入且无人改动：既不能触发定位，也不能触发全量/定向刷新。
            if (isAnchorFallbackSelfStyleMutation(expected, current)) continue;
            anchorFallbackSelfStyle.delete(target);
          }
        }
        if (anchorFallbackGeometry) anchorFallbackGeometry.delete(target);
        pushDirty(target);
        let targetIsCandidate = false;
        try { targetIsCandidate = isAnchorFallbackCandidate(target); } catch { targetIsCandidate = false; }
        if (targetIsCandidate) {
          pushUnique(syncAttributeTargets, target);
        } else {
          // 锚点自身、祖先容器或 body/html 属性变化会导致已打开浮层整体位移：
          // 标记合并后的全量刷新（16ms 去重，配合几何缓存几乎无写入）。
          needsFullRefresh = true;
        }
        let controls = "";
        let expanded = "";
        try {
          controls = target.getAttribute("aria-controls") || "";
          expanded = target.getAttribute("aria-expanded") || "";
        } catch { /* 忽略 */ }
        if (controls && expanded === "true") {
          try {
            const popup = document.getElementById(controls);
            if (popup && isAnchorFallbackCandidate(popup)) {
              pushDirty(popup);
              pushUnique(syncAttributeTargets, popup);
            }
          } catch { /* 忽略 */ }
        }
        // 容器自身 class/style 变化可能影响其后代浮层：只做目标子树定向扫描，不扫整页。
        if (target !== document.documentElement && target !== document.body) {
          try {
            for (const el of collectAnchorFallbackTargetsIn([target])) pushDirty(el);
          } catch { /* 忽略 */ }
        }
        summary.push({ type: "attributes" });
      }
      const plan = planAnchorFallbackFlush(summary);
      const syncTargets = [];
      const hasAddedElements = plan.sync && added.length > 0;
      if (hasAddedElements) {
        try {
          for (const el of collectAnchorFallbackTargetsIn(added)) pushUnique(syncTargets, el);
          for (const node of added) {
            const ancestor = findAnchorFallbackCandidateAncestor(node);
            if (ancestor) pushUnique(syncTargets, ancestor);
          }
        } catch (error) {
          console.warn("[dsh-vscode-bridge] anchor fallback (incremental) failed: " + String((error && error.message) || error));
        }
      }
      for (const el of syncAttributeTargets) pushUnique(syncTargets, el);
      if (hasAddedElements || syncTargets.length > 0) {
        if (!anchorFallbackInFlush) {
          anchorFallbackInFlush = true;
          anchorFallbackLastSync = Date.now();
          try {
            for (const el of syncTargets) positionAnchorFallbackTarget(el);
            // 新增节点可能是单独挂载的 backing（React useEffect 晚于菜单），必须无条件刷新 backing。
            positionAnchorFallbackBackings();
          } catch (error) {
            console.warn("[dsh-vscode-bridge] anchor fallback (incremental) failed: " + String((error && error.message) || error));
          } finally {
            anchorFallbackInFlush = false;
          }
        } else {
          if (syncTargets.length > 0) scheduleAnchorFallbackTargets(syncTargets);
          if (hasAddedElements) scheduleAnchorFallback();
        }
      }
      const candidateDirty = [];
      for (const target of dirtyTargets) {
        if (syncTargets.indexOf(target) !== -1) continue;
        if (isAnchorFallbackCandidate(target)) pushUnique(candidateDirty, target);
      }
      if (candidateDirty.length > 0) scheduleAnchorFallbackTargets(candidateDirty);
      if (needsFullRefresh) scheduleAnchorFallback();
    }

    function installAnchorPositioningFallback() {
      if (typeof window === "undefined" || typeof document === "undefined") return false;
      let supports = null;
      try {
        supports = typeof CSS !== "undefined" && typeof CSS.supports === "function"
          ? (function (decl) { return CSS.supports(decl); })
          : null;
      } catch {
        supports = null;
      }
      if (!needsAnchorPositioningFallback(supports)) return false;
      document.addEventListener("pointerover", rememberAnchorFallbackHover, true);
      document.addEventListener("pointermove", rememberAnchorFallbackHover, true);
      document.addEventListener("pointerdown", rememberAnchorFallbackTrigger, true);
      document.addEventListener("click", rememberAnchorFallbackTrigger, true);
      window.addEventListener("resize", scheduleAnchorFallback);
      window.addEventListener("scroll", scheduleAnchorFallback, true);
      if (typeof ResizeObserver === "function") {
        anchorFallbackResizeObserver = new ResizeObserver(scheduleAnchorFallback);
      }
      const root = document.documentElement || document.body;
      if (root && typeof MutationObserver === "function") {
        new MutationObserver(handleAnchorFallbackMutations).observe(root, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["style", "class", "hidden", "inert", "open"],
        });
      }
      window.__dshVscodeAnchorFallback = true; // 观测锚点（供回归/排障）
      console.log("[dsh-vscode-bridge] CSS anchor positioning unsupported; JS fallback installed");
      positionAnchorFallbacks();
      return true;
    }

    // —— 入口：立即可绑定的拦截先挂载；图片捕获在握手后才绑定 ——
    bindLinkInterception();
    bindImageCapture(); // 附件图片捕获常驻挂载（未握手/关闭时经 imageFallbackEnabled 过滤，零干扰）
    interceptPromptFetch(); // fetch 拦截常驻挂载（内部用开关过滤，未握手/关闭时零干扰）
    bindPageCleanup();
    installAnchorPositioningFallback();
    window.addEventListener("message", onParentMessage);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    // 点击菜单外任意处／滚动／窗口失焦时收起自定义菜单
    document.addEventListener("pointerdown", (e) => {
      if (menuEl && !menuEl.contains(e.target)) hideMenu();
    }, true);
    window.addEventListener("blur", hideMenu);
    window.addEventListener("scroll", hideMenu, true);
    // —— cordis 插件契约：apply 挂载点 ——
    // inject 声明 uiWorkspace（exports.inject，见文件尾部）：服务存在时 apply 运行（API 可用）；
    // 服务不存在时 apply 永不运行，所有切换自然走 DOM（§3.1 探测链）。
    // apply 体内全 try/catch（§4.3）：绝不让异常冒泡影响 cordis fiber。
    exports.apply = (ctx) => {
      try {
        uiWorkspaceRef = ctx && typeof ctx.uiWorkspace !== "undefined" ? ctx.uiWorkspace : null;
        apiReady = true;
        window.__dshVscodeBridgeApiReady = true; // §3.3 观测锚点
        console.log("[dsh-vscode-bridge] uiWorkspace ready (apply), mode=" + workspaceSwitchMode);
        // 能力补发（§2.3）：服务可能晚于握手就绪，此时补一条 caps 让扩展日志知道路径已升级
        try {
          parent.postMessage({ kind: "bridgeCaps", caps: ["uiWorkspace"] }, "*");
        } catch { /* 回传失败不影响主流程 */ }
        // 补切（§2.5 唯一权威）：仅当 DOM 明确失败且 pendingWorkspaceId 仍在，才补一次 API；
        // succeeded/unknown 一律不补（宁可不切、不可双切）。
        if (pendingWorkspaceId && domOutcome === "failed" && workspaceSwitchMode !== "dom") {
          const compensateId = pendingWorkspaceId;
          // 补切认领后立即清空 pending：防止未来新增 apply 调用点或 HMR 重入导致对同一 id 重复补切
          pendingWorkspaceId = "";
          console.log("[dsh-vscode-bridge] workspace switch compensate via api: id=" + compensateId);
          // 补切绑定当前代际：期间若有更新的同步请求（新 workspaceId），本次补切结果作废
          const compensateGeneration = switchGeneration;
          void doApiSwitch(compensateId, compensateGeneration).then((ok) => {
            if (compensateGeneration !== switchGeneration) return;
            lastActivatedWorkspaceId = compensateId;
            lastActivatedOk = ok;
          });
        }
      } catch (error) {
        // §4.3：apply 绝不冒泡；置 apiReady=false 让后续切换继续走 DOM 兜底
        apiReady = false;
        window.__dshVscodeBridgeApiReady = false;
        console.warn("[dsh-vscode-bridge] apply failed, fallback to dom: " + String((error && error.message) || error));
      }
    };
    // 服务级依赖声明：uiWorkspace 存在才 apply；缺失时 fiber PENDING（仅 warning，不阻塞启动）
    exports.inject = ["uiWorkspace"];
    return module.exports;
  }
});