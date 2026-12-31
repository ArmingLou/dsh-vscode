import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildBridgeClient } from '../../scripts/bridge-build.mjs';

interface Rect { left: number; top: number; right: number; bottom: number; width: number; height: number; }

function makeRect(left: number, top: number, width: number, height: number): Rect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

class StyleStub {
  owner: ElementStub;
  props: Map<string, string>;
  priorities: Map<string, string>;
  constructor(owner: ElementStub) {
    this.owner = owner;
    this.props = new Map();
    this.priorities = new Map();
  }
  getPropertyValue(prop: string): string { return this.props.get(prop) ?? ''; }
  getPropertyPriority(prop: string): string { return this.priorities.get(prop) ?? ''; }
  setProperty(prop: string, value: string, priority = ''): void {
    if (value === '') { this.removeProperty(prop); return; }
    this.props.set(prop, String(value));
    this.priorities.set(prop, priority);
    this.sync();
  }
  removeProperty(prop: string): void {
    this.props.delete(prop);
    this.priorities.delete(prop);
    this.sync();
  }
  sync(): void {
    const parts: string[] = [];
    for (const [k, v] of this.props.entries()) {
      const prio = this.priorities.get(k);
      parts.push(k + ': ' + v + (prio ? ' ' + prio : ''));
    }
    this.owner.setAttribute('style', parts.join('; '));
  }
}

class ElementStub {
  nodeType = 1;
  tagName: string;
  attributes: Map<string, string> = new Map();
  style: StyleStub;
  children: ElementStub[] = [];
  parentElement: ElementStub | null = null;
  isConnected = false;
  computedPosition = 'static';
  baseRect: Rect = makeRect(0, 0, 0, 0);
  rectResolver: (() => Rect) | null = null;
  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
    this.style = new StyleStub(this);
  }
  get id(): string { return this.getAttribute('id') ?? ''; }
  set id(v: string) { this.setAttribute('id', v); }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  setAttribute(name: string, value: string): void {
    if (name === 'style') {
      this.attributes.set('style', value);
      return;
    }
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  getBoundingClientRect(): Rect {
    if (this.rectResolver) return this.rectResolver();
    return this.baseRect;
  }
  contains(el: ElementStub | null): boolean {
    let cur = el;
    while (cur) { if (cur === this) return true; cur = cur.parentElement; }
    return false;
  }
  closest(selector?: string): ElementStub | null {
    const sel = selector || '';
    if (sel.indexOf('aria-haspopup') !== -1) {
      let cur: ElementStub | null = this;
      while (cur) {
        if (cur.tagName === 'BUTTON' || cur.hasAttribute('aria-haspopup') || cur.hasAttribute('aria-expanded')) return cur;
        cur = cur.parentElement;
      }
    }
    return null;
  }
  querySelectorAll(selector: string): ElementStub[] {
    const out: ElementStub[] = [];
    const walk = (node: ElementStub): void => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  appendChild(child: ElementStub): ElementStub {
    if (child.parentElement) {
      child.parentElement.children = child.parentElement.children.filter((c) => c !== child);
    }
    child.parentElement = this;
    this.children.push(child);
    markConnected(child, this.isConnected);
    return child;
  }
  removeChild(child: ElementStub): ElementStub {
    this.children = this.children.filter((c) => c !== child);
    child.parentElement = null;
    markConnected(child, false);
    return child;
  }
}

function markConnected(el: ElementStub, connected: boolean): void {
  el.isConnected = connected;
  for (const child of el.children) markConnected(child, connected);
}

function matchesSelector(el: ElementStub, selector: string): boolean {
  if (selector === '[style]') return el.hasAttribute('style');
  if (selector === '[aria-controls]') return el.hasAttribute('aria-controls');
  if (selector === '[aria-controls][aria-expanded="true"]') {
    return el.hasAttribute('aria-controls') && el.getAttribute('aria-expanded') === 'true';
  }
  if (selector === '[aria-expanded="true"][aria-haspopup]') {
    return el.getAttribute('aria-expanded') === 'true' && el.hasAttribute('aria-haspopup');
  }
  if (selector === '[data-menu-backing]') return el.hasAttribute('data-menu-backing');
  if (selector === '[data-menu-material]') return el.hasAttribute('data-menu-material');
  return false;
}

interface FakeTimer { fn: () => void; ms: number; cleared: boolean; }

interface AnchorBridge {
  outDir: string;
  window: Record<string, any>;
  document: Record<string, any>;
  body: ElementStub;
  observers: { cb: (records: any[], observer: any) => void; target: any; options: any }[];
  fire: (records: any[]) => void;
  timers: FakeTimer[];
  pendingTimers: () => FakeTimer[];
  runNextTimer: () => FakeTimer;
  setPointTarget: (el: ElementStub | null) => void;
  dispatch: (type: string, event: Record<string, any>) => void;
  cleanup: () => void;
}

function loadAnchorBridge(opts: { supportsAnchor: boolean }): AnchorBridge {
  const outDir = join(tmpdir(), 'dsh-bridge-anchor-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  const origLog = console.log;
  console.log = () => {};
  let built: string;
  try {
    built = buildBridgeClient({
      coreSource: join(process.cwd(), 'bridge-client', 'lib', 'core.js'),
      clientTemplate: join(process.cwd(), 'bridge-client', 'lib', 'client.js'),
      outDir,
    });
  } finally {
    console.log = origLog;
  }
  const code = readFileSync(built, 'utf8');
  const timers: FakeTimer[] = [];
  const fakeSetTimeout = (fn: () => void, ms = 0): FakeTimer => {
    const timer: FakeTimer = { fn, ms, cleared: false };
    timers.push(timer);
    return timer;
  };
  const fakeClearTimeout = (timer: FakeTimer | null): void => {
    if (timer && typeof timer.cleared === 'boolean') timer.cleared = true;
  };
  const pendingTimers = (): FakeTimer[] => timers.filter((t) => !t.cleared);
  const runNextTimer = (): FakeTimer => {
    const next = pendingTimers()[0];
    assert.ok(next, '应有待执行定时器');
    next.cleared = true;
    next.fn();
    return next;
  };
  const observers: AnchorBridge['observers'] = [];
  class FakeMutationObserver {
    cb: (records: any[], observer: any) => void;
    target: any = null;
    options: any = null;
    constructor(cb: (records: any[], observer: any) => void) { this.cb = cb; observers.push(this); }
    observe(target: any, options: any): void { this.target = target; this.options = options; }
    disconnect(): void {}
    takeRecords(): any[] { return []; }
  }
  class FakeResizeObserver {
    cb: () => void;
    constructor(cb: () => void) { this.cb = cb; }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  const documentElement = new ElementStub('html');
  documentElement.isConnected = true;
  const body = new ElementStub('body');
  documentElement.appendChild(body);
  const walkAll = (): ElementStub[] => {
    const out: ElementStub[] = [];
    const visit = (node: ElementStub): void => {
      out.push(node);
      for (const c of node.children) visit(c);
    };
    visit(documentElement);
    return out;
  };
  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  let pointTarget: ElementStub | null = null;
  const fakeDocument: Record<string, any> = {
    documentElement,
    body,
    activeElement: null,
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener() {},
    getSelection() { return null; },
    elementFromPoint() { return pointTarget; },
    getElementById(id: string) { return walkAll().find((el) => el.id === id) ?? null; },
    querySelectorAll(selector: string) { return walkAll().filter((el) => matchesSelector(el, selector)); },
  };
  const fakeWindow: Record<string, any> = {
    __ModuleLoader__: { load() {} },
    fetch: async () => new Response('{}', { status: 200 }),
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener() {},
    getSelection() { return null; },
    getComputedStyle(el: ElementStub) { return { position: el.computedPosition || 'static' }; },
    innerWidth: 1280,
    innerHeight: 800,
  };
  const sandbox: Record<string, any> = {
    window: fakeWindow,
    document: fakeDocument,
    navigator: { clipboard: {}, platform: '' },
    parent: { postMessage() {} },
    btoa: (globalThis as any).btoa?.bind(globalThis),
    atob: (globalThis as any).atob?.bind(globalThis),
    Response: globalThis.Response,
    URL: globalThis.URL,
    fetch: globalThis.fetch,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    CSS: { supports: (decl: string) => opts.supportsAnchor && decl.indexOf('anchor') !== -1 },
    console: { log() {}, warn() {}, error() {} },
  };
  let loadedPlugin: any = null;
  fakeWindow.__ModuleLoader__ = { load(cfg: any) { loadedPlugin = cfg; } };
  const ctx = createContext(sandbox);
  runInContext(code, ctx);
  assert.ok(loadedPlugin, '工厂应被 load 捕获');
  const plugin = loadedPlugin.factory((id: string) => { throw new Error('unexpected require: ' + id); });
  assert.ok(plugin, '工厂应返回插件导出');

  return {
    outDir,
    window: fakeWindow,
    document: fakeDocument,
    body,
    observers,
    fire(records: any[]) {
      const active = observers[0];
      assert.ok(active, '应已安装 MutationObserver');
      active.cb(records, active);
    },
    timers,
    pendingTimers,
    runNextTimer,
    setPointTarget(el: ElementStub | null) { pointTarget = el; },
    dispatch(type: string, event: Record<string, any>) {
      for (const fn of docListeners.get(type) || []) fn(event);
      for (const fn of winListeners.get(type) || []) fn(event);
    },
    cleanup() { rmSync(outDir, { recursive: true, force: true }); },
  };
}

function makeAnchor(b: AnchorBridge, name = '--perm-mode', rect = makeRect(100, 700, 120, 32)): ElementStub {
  const anchor = new ElementStub('button');
  anchor.style.setProperty('anchor-name', name);
  anchor.baseRect = rect;
  b.body.appendChild(anchor);
  return anchor;
}

function makeMenuWithStyleAwareRect(anchorLeft: number, anchorTop: number, key = '--menu-key'): ElementStub {
  const menu = new ElementStub('div');
  menu.setAttribute('data-menu-material', '');
  menu.style.setProperty('position-anchor', '--perm-mode');
  menu.style.setProperty('--dsh-menu-anchor', key);
  let height = 78;
  menu.baseRect = makeRect(5, 5, 220, height);
  menu.rectResolver = () => {
    const pos = menu.style.getPropertyValue('position');
    const topRaw = menu.style.getPropertyValue('top');
    const leftRaw = menu.style.getPropertyValue('left');
    if (pos === 'fixed' && topRaw !== '' && leftRaw !== '') {
      const left = parseFloat(leftRaw);
      const top = parseFloat(topRaw);
      return makeRect(left, top, 220, height);
    }
    return makeRect(5, 5, 220, height);
  };
  (menu as any).setPaneHeight = (h: number) => { height = h; };
  void anchorLeft; void anchorTop;
  return menu;
}

function makeBacking(key = '--menu-key'): ElementStub {
  const backing = new ElementStub('div');
  backing.setAttribute('data-menu-backing', '');
  backing.style.setProperty('--dsh-menu-anchor', key);
  return backing;
}

function stylePx(el: ElementStub, prop: string): number {
  return parseFloat(el.style.getPropertyValue(prop) || 'NaN');
}

test('Chrome 原生支持锚点定位时不安装任何回退监听/观察器', () => {
  const b = loadAnchorBridge({ supportsAnchor: true });
  try {
    assert.equal(b.observers.length, 0, '不应创建 MutationObserver');
    assert.equal(b.window.__dshVscodeAnchorFallback, undefined, '不应标记回退已安装');
    assert.equal(b.pendingTimers().length, 0, '不应调度任何定时器');
  } finally {
    b.cleanup();
  }
});

test('回退自身 style mutation 批次应零调度且不重复写样式', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    assert.equal(b.window.__dshVscodeAnchorFallback, true);
    assert.equal(b.observers.length, 1);
    makeAnchor(b);
    const menu = makeMenuWithStyleAwareRect(100, 700);
    b.body.appendChild(menu);
    b.fire([{ type: 'childList', addedNodes: [menu], target: b.body }]);
    assert.equal(stylePx(menu, 'top'), 618, '首次出现应在微任务内同步定位（近底部向上翻转）');
    assert.equal(menu.style.getPropertyValue('visibility'), '', '成功定位后应恢复可见');
    assert.equal(b.pendingTimers().length, 0);
    const snapshot = menu.getAttribute('style');
    const selfRecords = [];
    for (let i = 0; i < 6; i += 1) {
      selfRecords.push({ type: 'attributes', target: menu, attributeName: 'style' });
    }
    b.fire(selfRecords);
    assert.equal(b.pendingTimers().length, 0, '自身 style 写入不应触发任何定时器/全量刷新');
    assert.equal(menu.getAttribute('style'), snapshot, '样式不应被改写');
  } finally {
    b.cleanup();
  }
});

test('Permission Mode 二级 pane 替换（childList）应同步按新高度重定位并刷新 backing', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    makeAnchor(b);
    const menu = makeMenuWithStyleAwareRect(100, 700);
    const pane = new ElementStub('div');
    const oldItem = new ElementStub('button');
    pane.appendChild(oldItem);
    menu.appendChild(pane);
    const backing = makeBacking();
    b.body.appendChild(menu);
    b.body.appendChild(backing);
    b.fire([{ type: 'childList', addedNodes: [menu, backing], target: b.body }]);
    assert.equal(stylePx(menu, 'top'), 618);
    assert.equal(stylePx(backing, 'top'), 618);
    assert.equal(stylePx(backing, 'height'), 78);

    (menu as any).setPaneHeight(198);
    pane.removeChild(oldItem);
    const newItem = new ElementStub('button');
    pane.appendChild(newItem);
    b.fire([{ type: 'childList', addedNodes: [newItem], removedNodes: [oldItem], target: pane }]);

    assert.equal(b.pendingTimers().length, 0, 'pane 替换应在回调内同步完成，无需等待定时器');
    assert.equal(stylePx(menu, 'top'), 498, '新高度 198 应从锚点上方重新计算 top');
    assert.equal(stylePx(backing, 'top'), 498, 'backing 应同帧跟随菜单新位置');
    assert.equal(stylePx(backing, 'height'), 198, 'backing 应同帧跟随菜单新高度');
  } finally {
    b.cleanup();
  }
});

test('属性变化刷新策略：可见候选同步定位，锚点/body 属性位移合并后全量刷新', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    const anchor = makeAnchor(b);
    const menu = makeMenuWithStyleAwareRect(100, 700);
    b.body.appendChild(menu);
    b.fire([{ type: 'childList', addedNodes: [menu], target: b.body }]);
    assert.equal(stylePx(menu, 'left'), 100);

    // 可见候选自身 class 变化：同步定位，不排 16ms 定时器（避免首帧闪烁）。
    anchor.baseRect = makeRect(240, 650, 120, 32);
    menu.setAttribute('class', 'moved');
    (menu as any).setPaneHeight(198);
    b.fire([{ type: 'attributes', target: menu, attributeName: 'class' }]);
    assert.equal(b.pendingTimers().length, 0, '候选元素属性变化应同步处理');
    assert.equal(stylePx(menu, 'left'), 240);
    assert.equal(stylePx(menu, 'top'), 448, '650 - 4 - 198');

    // 仅锚点 class 变化导致位移：应排 16ms 合并全量刷新，并在定时器触发后更新位置。
    anchor.baseRect = makeRect(150, 690, 120, 32);
    anchor.setAttribute('class', 'shifted');
    b.fire([{ type: 'attributes', target: anchor, attributeName: 'class' }]);
    assert.equal(stylePx(menu, 'left'), 240, '回调阶段不应做全量重排，等待 16ms 合并');
    assert.equal(b.pendingTimers().length, 1);
    assert.equal(b.pendingTimers()[0].ms, 16);
    b.runNextTimer();
    assert.equal(stylePx(menu, 'left'), 150, '全量刷新后应跟随锚点新位置');
    assert.equal(stylePx(menu, 'top'), 488, '690 - 4 - 198');

    // body class 变化（主题/布局位移）：同样触发合并全量刷新。
    anchor.baseRect = makeRect(170, 720, 120, 32);
    b.body.setAttribute('class', 'theme-dark');
    b.fire([{ type: 'attributes', target: b.body, attributeName: 'class' }]);
    assert.equal(b.pendingTimers().length, 1);
    b.runNextTimer();
    assert.equal(stylePx(menu, 'left'), 170);
    assert.equal(stylePx(menu, 'top'), 518);

    // aria-controls 关联的 popup 属性变化：命中可见候选时同步定位。
    const trigger = new ElementStub('button');
    trigger.setAttribute('aria-controls', 'model-popup');
    trigger.setAttribute('aria-expanded', 'true');
    trigger.baseRect = makeRect(300, 100, 100, 30);
    const popup = new ElementStub('div');
    popup.id = 'model-popup';
    popup.computedPosition = 'fixed';
    popup.baseRect = makeRect(0, 0, 180, 120);
    b.body.appendChild(trigger);
    b.body.appendChild(popup);
    b.fire([{ type: 'childList', addedNodes: [trigger, popup], target: b.body }]);
    assert.equal(stylePx(popup, 'left'), 300);
    assert.equal(stylePx(popup, 'top'), 134);
    trigger.baseRect = makeRect(360, 140, 100, 30);
    popup.setAttribute('class', 'open');
    b.fire([{ type: 'attributes', target: popup, attributeName: 'class' }]);
    assert.equal(b.pendingTimers().length, 0, 'aria-controls popup 属性变化应同步定位');
    assert.equal(stylePx(popup, 'left'), 360);
    assert.equal(stylePx(popup, 'top'), 174);
  } finally {
    b.cleanup();
  }
});

test('单独挂载的 backing（useEffect 晚于菜单）在 childList 批次内同步对齐', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    makeAnchor(b);
    const menu = makeMenuWithStyleAwareRect(100, 700);
    b.body.appendChild(menu);
    b.fire([{ type: 'childList', addedNodes: [menu], target: b.body }]);
    assert.equal(stylePx(menu, 'top'), 618);

    const backing = makeBacking();
    b.body.appendChild(backing);
    b.fire([{ type: 'childList', addedNodes: [backing], target: b.body }]);
    assert.equal(b.pendingTimers().length, 0);
    assert.equal(stylePx(backing, 'left'), 100);
    assert.equal(stylePx(backing, 'top'), 618);
    assert.equal(stylePx(backing, 'width'), 220);
    assert.equal(stylePx(backing, 'height'), 78);
  } finally {
    b.cleanup();
  }
});

test('重试路径成功定位后应使用新鲜矩形同步 backing 并恢复可见', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    makeAnchor(b);
    const menu = makeMenuWithStyleAwareRect(100, 700);
    menu.baseRect = makeRect(0, 0, 0, 0);
    menu.rectResolver = () => {
      const left = parseFloat(menu.style.getPropertyValue('left'));
      const top = parseFloat(menu.style.getPropertyValue('top'));
      if (menu.style.getPropertyValue('position') === 'fixed' && !isNaN(left) && !isNaN(top) && menu.style.getPropertyValue('top') !== '') {
        return makeRect(left, top, 220, 198);
      }
      return menu.baseRect;
    };
    const backing = makeBacking();
    b.body.appendChild(menu);
    b.body.appendChild(backing);
    b.fire([{ type: 'childList', addedNodes: [menu], target: b.body }]);
    assert.equal(menu.style.getPropertyValue('visibility'), 'hidden', '首次测量失败应暂时隐藏');
    assert.equal(b.pendingTimers().length, 1, '应排一次重试');
    assert.equal(b.pendingTimers()[0].ms, 16);
    assert.equal(backing.style.getPropertyValue('left'), '', '失败时不应写错位 backing');

    menu.baseRect = makeRect(5, 5, 220, 198);
    b.runNextTimer();
    assert.equal(menu.style.getPropertyValue('visibility'), '', '重试成功后应恢复可见');
    assert.equal(stylePx(menu, 'top'), 498);
    assert.equal(stylePx(menu, 'left'), 100);
    assert.equal(stylePx(backing, 'left'), 100, '重试路径应同步 backing 到定位后的新鲜矩形');
    assert.equal(stylePx(backing, 'top'), 498);
    assert.equal(stylePx(backing, 'width'), 220);
    assert.equal(stylePx(backing, 'height'), 198);
    assert.equal(b.pendingTimers().length, 0);
  } finally {
    b.cleanup();
  }
});

test('已有真实 anchor 的菜单在 pointermove/pointerover 后位置不变', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    makeAnchor(b);
    const menu = makeMenuWithStyleAwareRect(100, 700);
    b.body.appendChild(menu);
    b.fire([{ type: 'childList', addedNodes: [menu], target: b.body }]);
    assert.equal(stylePx(menu, 'left'), 100);
    assert.equal(stylePx(menu, 'top'), 618);

    const stray = new ElementStub('div');
    stray.baseRect = makeRect(400, 100, 80, 20);
    b.body.appendChild(stray);
    b.setPointTarget(stray);
    b.dispatch('pointerover', { target: stray, clientX: 410, clientY: 110 });
    b.dispatch('pointermove', { target: stray, clientX: 420, clientY: 120 });
    // 模拟悬停 class 变化触发 16ms 合并全量刷新。
    stray.setAttribute('class', 'hovered');
    b.fire([{ type: 'attributes', target: stray, attributeName: 'class' }]);
    assert.equal(b.pendingTimers().length, 1);
    b.runNextTimer();
    assert.equal(stylePx(menu, 'left'), 100, '鼠标移动不应改变真实锚定菜单位置');
    assert.equal(stylePx(menu, 'top'), 618);
  } finally {
    b.cleanup();
  }
});

test('真实 anchor 为 0×0 包裹层时，兜底矩形快照不随 pointermove 漂移', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    makeAnchor(b, '--perm-mode', makeRect(0, 0, 0, 0));
    const trigger = new ElementStub('button');
    trigger.baseRect = makeRect(100, 700, 120, 32);
    b.body.appendChild(trigger);
    b.setPointTarget(trigger);
    b.dispatch('pointerover', { target: trigger, clientX: 110, clientY: 710 });

    const menu = makeMenuWithStyleAwareRect(100, 700);
    b.body.appendChild(menu);
    b.fire([{ type: 'childList', addedNodes: [menu], target: b.body }]);
    assert.equal(stylePx(menu, 'left'), 100);
    assert.equal(stylePx(menu, 'top'), 618);

    const stray = new ElementStub('div');
    stray.baseRect = makeRect(400, 100, 80, 20);
    b.body.appendChild(stray);
    b.setPointTarget(stray);
    b.dispatch('pointerover', { target: stray, clientX: 410, clientY: 110 });
    b.dispatch('pointermove', { target: stray, clientX: 420, clientY: 120 });
    stray.setAttribute('class', 'hovered');
    b.fire([{ type: 'attributes', target: stray, attributeName: 'class' }]);
    b.runNextTimer();
    assert.equal(stylePx(menu, 'left'), 100, '0×0 真实锚点的兜底矩形应复用首次快照');
    assert.equal(stylePx(menu, 'top'), 618);
  } finally {
    b.cleanup();
  }
});

test('无真实 anchor 时点击坐标仅作一次性回退锚点，pointermove 不再追踪鼠标', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    const menu = new ElementStub('div');
    menu.style.setProperty('position-anchor', 'var(--dsh-menu-anchor)');
    menu.style.setProperty('--dsh-menu-anchor', '--menu-key');
    menu.baseRect = makeRect(5, 5, 220, 78);
    menu.rectResolver = () => {
      const pos = menu.style.getPropertyValue('position');
      const topRaw = menu.style.getPropertyValue('top');
      const leftRaw = menu.style.getPropertyValue('left');
      if (pos === 'fixed' && topRaw !== '' && leftRaw !== '') {
        return makeRect(parseFloat(leftRaw), parseFloat(topRaw), 220, 78);
      }
      return makeRect(5, 5, 220, 78);
    };
    const control = new ElementStub('div');
    control.baseRect = makeRect(100, 700, 120, 32);
    b.body.appendChild(control);
    b.setPointTarget(control);
    b.dispatch('pointerdown', { target: control, clientX: 150, clientY: 720 });
    b.dispatch('click', { target: control, clientX: 150, clientY: 720 });

    b.body.appendChild(menu);
    b.fire([{ type: 'childList', addedNodes: [menu], target: b.body }]);
    assert.equal(stylePx(menu, 'left'), 100);
    assert.equal(stylePx(menu, 'top'), 618);

    const stray = new ElementStub('div');
    stray.baseRect = makeRect(400, 100, 80, 20);
    b.body.appendChild(stray);
    b.setPointTarget(stray);
    b.dispatch('pointerover', { target: stray, clientX: 410, clientY: 110 });
    b.dispatch('pointermove', { target: stray, clientX: 420, clientY: 120 });
    stray.setAttribute('class', 'hovered');
    b.fire([{ type: 'attributes', target: stray, attributeName: 'class' }]);
    b.runNextTimer();
    assert.equal(stylePx(menu, 'left'), 100, '无 anchor 的一次性点击锚点不应随 pointermove 改变');
    assert.equal(stylePx(menu, 'top'), 618);
  } finally {
    b.cleanup();
  }
});

test('悬停预览卡（tips）仍允许跟随 pointermove 更新位置', () => {
  const b = loadAnchorBridge({ supportsAnchor: false });
  try {
    const row1 = new ElementStub('div');
    row1.baseRect = makeRect(100, 200, 200, 24);
    const row2 = new ElementStub('div');
    row2.baseRect = makeRect(100, 300, 200, 24);
    b.body.appendChild(row1);
    b.body.appendChild(row2);
    const card = new ElementStub('div');
    card.style.setProperty('position-anchor', '--row');
    card.style.setProperty('--dsh-hover-preview-fade', '1');
    card.baseRect = makeRect(5, 5, 180, 60);
    card.rectResolver = () => {
      const left = parseFloat(card.style.getPropertyValue('left'));
      const top = parseFloat(card.style.getPropertyValue('top'));
      if (!isNaN(left) && !isNaN(top) && card.style.getPropertyValue('position') === 'fixed') {
        return makeRect(left, top, 180, 60);
      }
      return makeRect(5, 5, 180, 60);
    };
    b.setPointTarget(row1);
    b.dispatch('pointerover', { target: row1, clientX: 110, clientY: 210 });
    b.body.appendChild(card);
    b.fire([{ type: 'childList', addedNodes: [card], target: b.body }]);
    assert.equal(stylePx(card, 'left'), 304);
    assert.equal(stylePx(card, 'top'), 200);

    b.setPointTarget(row2);
    b.dispatch('pointerover', { target: row2, clientX: 110, clientY: 310 });
    b.dispatch('pointermove', { target: row2, clientX: 120, clientY: 312 });
    row2.setAttribute('class', 'hovered');
    b.fire([{ type: 'attributes', target: row2, attributeName: 'class' }]);
    b.runNextTimer();
    assert.equal(stylePx(card, 'left'), 304);
    assert.equal(stylePx(card, 'top'), 300, '悬停 tips 应跟随新悬停行');
  } finally {
    b.cleanup();
  }
});
