// test/config.test.ts — 配置规范化与回环地址校验的单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, isLoopbackHost, DEFAULTS, DEFAULT_SHORTCUTS } from '../src/config';

test('合法配置原样通过', () => {
  const { config, errors } = normalizeConfig({
    host: 'localhost', port: 4000, autoStart: false, stopOnExit: false, extraArgs: ['--trusted-host', 'x:1'],
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(config, {
    host: 'localhost', port: 4000, autoStart: false, stopOnExit: false, extraArgs: ['--trusted-host', 'x:1'],
    bridgeEnabled: true, workspaceRootIndex: 0, silenceWarning: false, executablePath: '',
    openInBrowser: false, remoteEnabled: false, imageFallback: true, shortcuts: DEFAULTS.shortcuts,
    externalToken: '', rememberLaunchToken: true, workspaceSwitch: 'auto', proxyPort: 0,
    wsTransport: 'auto',
    proxyReadyTimeoutMs: 60000, proxyRetryBaseDelayMs: 250, proxyRetryMaxDelayMs: 4000,
    proxyRetryJitterRatio: 0.2, proxyRetryMinWakeDelayMs: 250, proxyExchangeTimeoutMs: 5000,
    probeBackoffMaxMs: 2000,
  });
});

test('缺省值回退默认', () => {
  const { config } = normalizeConfig({});
  assert.deepEqual(config, DEFAULTS);
});

test('非回环地址回退默认并记录错误', () => {
  const { config, errors } = normalizeConfig({ host: '192.168.1.5' });
  assert.equal(config.host, DEFAULTS.host);
  assert.equal(errors.length, 1);
});

test('端口非法（越界/非整数）回退默认并记录错误', () => {
  for (const bad of [-1, 65536, 1.5, NaN]) {
    const { config, errors } = normalizeConfig({ port: bad });
    assert.equal(config.port, DEFAULTS.port);
    assert.equal(errors.length, 1);
  }
});

test('extraArgs 非字符串元素被过滤', () => {
  const { config } = normalizeConfig({ extraArgs: ['--a', 1 as unknown as string, '--b'] });
  assert.deepEqual(config.extraArgs, ['--a', '--b']);
});

test('回环地址识别', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('192.168.0.1'), false);
  assert.equal(isLoopbackHost('example.com'), false);
});

test('normalizeConfig 处理桥接新设置项的缺省与非法值', () => {
  // 缺省值：bridgeEnabled 默认 true、workspaceRootIndex 默认 0、silenceWarning 默认 false
  const r1 = normalizeConfig({});
  assert.equal(r1.config.bridgeEnabled, true);
  assert.equal(r1.config.workspaceRootIndex, 0);
  assert.equal(r1.config.silenceWarning, false);
  // 合法值原样通过
  const r2 = normalizeConfig({ bridgeEnabled: false, workspaceRootIndex: 2, silenceWarning: true });
  assert.equal(r2.config.bridgeEnabled, false);
  assert.equal(r2.config.workspaceRootIndex, 2);
  assert.equal(r2.config.silenceWarning, true);
  // 非法值回退默认并记录错误
  const r3 = normalizeConfig({ workspaceRootIndex: -1 });
  assert.equal(r3.config.workspaceRootIndex, 0); // 非法回退默认
  assert.equal(r3.errors.length, 1);
});

test('workspaceRootIndex 非法分支逐类回退并记录错误', () => {
  // 非整数（1.5 / NaN）与类型错误（字符串）都必须回退 0 并记录 error
  const r1 = normalizeConfig({ workspaceRootIndex: 1.5 });
  assert.equal(r1.config.workspaceRootIndex, 0);
  assert.equal(r1.errors.length, 1);
  const r2 = normalizeConfig({ workspaceRootIndex: Number.NaN });
  assert.equal(r2.config.workspaceRootIndex, 0);
  assert.equal(r2.errors.length, 1);
  const r3 = normalizeConfig({ workspaceRootIndex: '2' as unknown as number });
  assert.equal(r3.config.workspaceRootIndex, 0);
  assert.equal(r3.errors.length, 1);
});

test('executablePath：缺省回退空串', () => {
  const { config } = normalizeConfig({});
  assert.equal(config.executablePath, '');
});

test('executablePath：非字符串静默回退空串', () => {
  const r1 = normalizeConfig({ executablePath: 123 as unknown as string });
  assert.equal(r1.config.executablePath, '');
  assert.equal(r1.errors.length, 0); // 静默回退，不记录错误
  const r2 = normalizeConfig({ executablePath: undefined });
  assert.equal(r2.config.executablePath, '');
});

test('executablePath：合法值原样通过（含空串）', () => {
  assert.equal(normalizeConfig({ executablePath: 'C:\\tools\\dsh.cmd' }).config.executablePath, 'C:\\tools\\dsh.cmd');
  assert.equal(normalizeConfig({ executablePath: '' }).config.executablePath, '');
});

// —— v0.3.0 新设置：openInBrowser / remoteEnabled / imageFallback ——
test('v0.3.0 新设置缺省值：openInBrowser=false / remoteEnabled=false / imageFallback=true', () => {
  const r = normalizeConfig({});
  assert.equal(r.config.openInBrowser, false);
  assert.equal(r.config.remoteEnabled, false);
  assert.equal(r.config.imageFallback, true);
  assert.deepEqual(r.config, DEFAULTS);
});

test('v0.3.0 新设置合法值原样通过', () => {
  const r1 = normalizeConfig({ openInBrowser: true, remoteEnabled: true, imageFallback: false });
  assert.equal(r1.config.openInBrowser, true);
  assert.equal(r1.config.remoteEnabled, true);
  assert.equal(r1.config.imageFallback, false);
  assert.equal(r1.errors.length, 0);
});

test('v0.3.0 新设置非布尔值回退默认（不记错误）', () => {
  const r2 = normalizeConfig({ openInBrowser: 'yes' as unknown as boolean });
  assert.equal(r2.config.openInBrowser, false);
  const r3 = normalizeConfig({ remoteEnabled: 1 as unknown as boolean });
  assert.equal(r3.config.remoteEnabled, false);
  const r4 = normalizeConfig({ imageFallback: 0 as unknown as boolean });
  assert.equal(r4.config.imageFallback, true);
  assert.equal(r2.errors.length, 0);
  assert.equal(r3.errors.length, 0);
  assert.equal(r4.errors.length, 0);
});

// —— rememberLaunchToken 设置 ——
test('rememberLaunchToken 缺省值 true', () => {
  const r = normalizeConfig({});
  assert.equal(r.config.rememberLaunchToken, true);
});

test('rememberLaunchToken 合法布尔值原样通过', () => {
  assert.equal(normalizeConfig({ rememberLaunchToken: true }).config.rememberLaunchToken, true);
  assert.equal(normalizeConfig({ rememberLaunchToken: false }).config.rememberLaunchToken, false);
});

test('rememberLaunchToken 非布尔值回退默认 true（不记错误）', () => {
  const r = normalizeConfig({ rememberLaunchToken: 'yes' as unknown as boolean });
  assert.equal(r.config.rememberLaunchToken, true);
  assert.equal(r.errors.length, 0);
});

// —— v0.3.2 快捷键映射设置：dsh.bridge.shortcuts ——
test('v0.3.2 默认快捷键映射包含用户要求的组合键', () => {
  assert.equal(DEFAULT_SHORTCUTS['cmd+1'], 'workbench.action.toggleAuxiliaryBar');
  assert.equal(DEFAULT_SHORTCUTS['cmd+2'], 'workbench.action.togglePanel');
  assert.equal(DEFAULT_SHORTCUTS['cmd+3'], 'workbench.action.toggleSidebarVisibility');
  assert.equal(DEFAULT_SHORTCUTS['cmd+escape'], 'workbench.action.toggleMaximizedPanel');
  // 反引号键未内置默认映射（需要时由用户配置）
  assert.equal(DEFAULT_SHORTCUTS['cmd+`'], undefined);
  // Windows/Linux 对应 Ctrl+ 前缀版本
  assert.equal(DEFAULT_SHORTCUTS['ctrl+1'], 'workbench.action.toggleAuxiliaryBar');
  assert.equal(DEFAULT_SHORTCUTS['ctrl+escape'], 'workbench.action.toggleMaximizedPanel');
});

test('v0.3.2 快捷键映射：用户条目覆盖默认并可新增', () => {
  const { config, errors } = normalizeConfig({
    shortcuts: { 'cmd+1': 'workbench.action.openEditorAtIndex1', 'alt+1': 'workbench.view.explorer' },
  });
  assert.deepEqual(errors, []);
  assert.equal(config.shortcuts['cmd+1'], 'workbench.action.openEditorAtIndex1', '用户条目应覆盖默认');
  assert.equal(config.shortcuts['alt+1'], 'workbench.view.explorer', '新组合键应被追加');
  assert.equal(config.shortcuts['cmd+2'], DEFAULT_SHORTCUTS['cmd+2'], '未覆盖的默认应保留');
});

test('v0.3.2 快捷键映射：非法条目丢弃、全非法回退默认并记录错误', () => {
  // 全非法：回退默认 + 记录错误
  const r1 = normalizeConfig({ shortcuts: { '1': 'workbench.action.x', 'cmd+wat': 'y' } });
  assert.deepEqual(r1.config.shortcuts, DEFAULTS.shortcuts);
  assert.equal(r1.errors.length, 1);
  // 非对象：回退默认 + 记录错误
  const r2 = normalizeConfig({ shortcuts: 'nope' as unknown as Record<string, string> });
  assert.deepEqual(r2.config.shortcuts, DEFAULTS.shortcuts);
  assert.equal(r2.errors.length, 1);
  // 部分非法：合法条目生效，非法条目静默丢弃（不记错误）
  const r3 = normalizeConfig({ shortcuts: { 'CMD+Esc': 'workbench.action.x', '1': 'bad' } });
  assert.deepEqual(r3.errors, []);
  assert.equal(r3.config.shortcuts['cmd+escape'], 'workbench.action.x', '写法应归一化后生效');
  assert.equal(r3.config.shortcuts['cmd+2'], DEFAULT_SHORTCUTS['cmd+2'], '默认保留');
});

test('externalToken 归一化：接受完整 URL 或纯令牌，空串回退默认', () => {
  // 完整 URL（终端打印的 dsh web 启动行）
  const r1 = normalizeConfig({ externalToken: 'http://127.0.0.1:3080/?token=ABC123' });
  assert.equal(r1.config.externalToken, 'ABC123');
  // 纯令牌
  const r2 = normalizeConfig({ externalToken: 'ABC123' });
  assert.equal(r2.config.externalToken, 'ABC123');
  // 带 LAN 附加信息的完整 URL
  const r3 = normalizeConfig({ externalToken: 'http://127.0.0.1:3080/?token=ABC123 (LAN: http://192.168.1.2:3080/?token=LAN9)' });
  assert.equal(r3.config.externalToken, 'ABC123');
  // 空串/未配置
  const r4 = normalizeConfig({});
  assert.equal(r4.config.externalToken, '');
  const r5 = normalizeConfig({ externalToken: '   ' });
  assert.equal(r5.config.externalToken, '');
  // 非字符串回退默认
  const r6 = normalizeConfig({ externalToken: 42 as unknown as string });
  assert.equal(r6.config.externalToken, '');
  assert.deepEqual(r6.errors, []);
});

test('dsh.wsTransport：缺省 auto，合法值原样，非法值回退并记录错误', () => {
  assert.equal(normalizeConfig({}).config.wsTransport, 'auto');
  assert.equal(normalizeConfig({ wsTransport: 'native' }).config.wsTransport, 'native');
  assert.equal(normalizeConfig({ wsTransport: 'tunnel' }).config.wsTransport, 'tunnel');
  const { config, errors } = normalizeConfig({ wsTransport: 'retry' as unknown as string });
  assert.equal(config.wsTransport, 'auto');
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes('dsh.wsTransport'));
});


// —— 99.0.18 代理重试/交换超时/探针退避配置层 ——
test('代理重试与探针退避配置：默认值与合法值解析', () => {
  const d = normalizeConfig({}).config;
  assert.equal(d.proxyReadyTimeoutMs, 60000);
  assert.equal(d.proxyRetryBaseDelayMs, 250);
  assert.equal(d.proxyRetryMaxDelayMs, 4000);
  assert.equal(d.proxyRetryJitterRatio, 0.2);
  assert.equal(d.proxyRetryMinWakeDelayMs, 250);
  assert.equal(d.proxyExchangeTimeoutMs, 5000);
  assert.equal(d.probeBackoffMaxMs, 2000);
  const r = normalizeConfig({
    proxyReadyTimeoutMs: 120000,
    proxyRetryBaseDelayMs: 100,
    proxyRetryMaxDelayMs: 2000,
    proxyRetryJitterRatio: 0,
    proxyRetryMinWakeDelayMs: 0,
    proxyExchangeTimeoutMs: 8000,
    probeBackoffMaxMs: 800,
  });
  assert.deepEqual(r.errors, []);
  assert.equal(r.config.proxyReadyTimeoutMs, 120000);
  assert.equal(r.config.proxyRetryBaseDelayMs, 100);
  assert.equal(r.config.proxyRetryMaxDelayMs, 2000);
  assert.equal(r.config.proxyRetryJitterRatio, 0);
  assert.equal(r.config.proxyRetryMinWakeDelayMs, 0);
  assert.equal(r.config.proxyExchangeTimeoutMs, 8000);
  assert.equal(r.config.probeBackoffMaxMs, 800);
});

test('代理重试与探针退避配置：0/负/NaN/Infinity/越界回退默认并记录错误', () => {
  const cases: Array<[keyof import('../src/config').RawDshConfig, unknown[]]> = [
    ['proxyReadyTimeoutMs', [0, -1, Number.NaN, Number.POSITIVE_INFINITY]],
    ['proxyRetryBaseDelayMs', [0, -1, Number.NaN, Number.POSITIVE_INFINITY]],
    ['proxyRetryMaxDelayMs', [0, -1, Number.NaN, Number.POSITIVE_INFINITY]],
    ['proxyRetryJitterRatio', [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]],
    ['proxyRetryMinWakeDelayMs', [-1, Number.NaN, Number.POSITIVE_INFINITY]],
    ['proxyExchangeTimeoutMs', [0, -1, Number.NaN, Number.POSITIVE_INFINITY]],
    ['probeBackoffMaxMs', [0, -1, Number.NaN, Number.POSITIVE_INFINITY]],
  ];
  for (const [key, bads] of cases) {
    for (const bad of bads) {
      const r = normalizeConfig({ [key]: bad as number });
      assert.equal((r.config as unknown as Record<string, unknown>)[key], (DEFAULTS as unknown as Record<string, unknown>)[key], `${key}=${String(bad)} 应回退默认`);
      assert.equal(r.errors.length, 1, `${key}=${String(bad)} 应记录错误`);
      assert.ok(r.errors[0].startsWith(`dsh.${key}`), '错误应包含配置键');
    }
  }
});

test('代理重试配置：毫秒项拒绝 0.5/0.9/小数与超上限（对齐 schema minimum 1 / integer / maximum）', () => {
  const msBads: Array<[keyof import('../src/config').RawDshConfig, number[]]> = [
    ['proxyReadyTimeoutMs', [0.5, 0.9, 1.5, 3600001]],
    ['proxyRetryBaseDelayMs', [0.5, 0.9, 1.5, 600001]],
    ['proxyRetryMaxDelayMs', [0.5, 0.9, 1.5, 600001]],
    ['proxyRetryMinWakeDelayMs', [0.5, 0.9, 1.5, 600001]],
    ['proxyExchangeTimeoutMs', [0.5, 0.9, 1.5, 600001]],
    ['probeBackoffMaxMs', [0.5, 0.9, 1.5, 600001]],
  ];
  for (const [key, bads] of msBads) {
    for (const bad of bads) {
      const r = normalizeConfig({ [key]: bad as number });
      assert.equal((r.config as unknown as Record<string, unknown>)[key], (DEFAULTS as unknown as Record<string, unknown>)[key], `${key}=${String(bad)} 应回退默认`);
      assert.equal(r.errors.length, 1, `${key}=${String(bad)} 应记录错误`);
    }
  }
  // 边界合法值：minimum 与 maximum 原样通过
  const ok = normalizeConfig({
    proxyReadyTimeoutMs: 3600000,
    proxyRetryBaseDelayMs: 1,
    proxyRetryMaxDelayMs: 600000,
    proxyRetryMinWakeDelayMs: 0,
    proxyExchangeTimeoutMs: 600000,
    probeBackoffMaxMs: 1,
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.proxyReadyTimeoutMs, 3600000);
  assert.equal(ok.config.proxyRetryBaseDelayMs, 1);
  assert.equal(ok.config.proxyRetryMaxDelayMs, 600000);
  assert.equal(ok.config.proxyRetryMinWakeDelayMs, 0);
  assert.equal(ok.config.proxyExchangeTimeoutMs, 600000);
  assert.equal(ok.config.probeBackoffMaxMs, 1);
  // 抖动比例不是毫秒项：允许 0..1 小数，越界/非有限回退
  assert.equal(normalizeConfig({ proxyRetryJitterRatio: 0.25 }).config.proxyRetryJitterRatio, 0.25);
  const jitterBad = normalizeConfig({ proxyRetryJitterRatio: 1.01 });
  assert.equal(jitterBad.config.proxyRetryJitterRatio, 0.2);
  assert.equal(jitterBad.errors.length, 1);
});
