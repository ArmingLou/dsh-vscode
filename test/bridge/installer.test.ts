// test/bridge/installer.test.ts — 桥接安装器单测（内存 fs）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  installBridge,
  uninstallBridge,
  detectProfileDir,
  createNodeFs,
  bridgeTargetDirs,
  hasActiveBridgeEntry,
  findBridgeBlock,
  BRIDGE_BEGIN_MARK,
  BRIDGE_END_MARK,
  BRIDGE_BEGIN_MARK_WAS_EMPTY,
  BRIDGE_PACKAGE_NAME,
  BRIDGE_RUNTIME_FILES,
  type InstallerFs,
} from '../../src/bridge/installer';

const SOURCE_VERSION = '0.3.34';
const SOURCE_CLIENT_JS = '// bridge client v0.3.34';
const SOURCE_INDEX_JS = '// bridge index v0.3.34';
const SOURCE_PKG_JSON = JSON.stringify({ name: 'dsh-vscode-bridge', version: SOURCE_VERSION });

function sourceFiles(dir: string): Record<string, string> {
  return {
    [`${dir}/package.json`]: SOURCE_PKG_JSON,
    [`${dir}/lib/index.js`]: SOURCE_INDEX_JS,
    [`${dir}/lib/client.js`]: SOURCE_CLIENT_JS,
  };
}

function makeMemFs(init: Record<string, string> = {}): InstallerFs {
  const files = new Map(Object.entries(init));
  const dirs = new Set<string>();
  return {
    exists: (p) => files.has(p) || dirs.has(p),
    readFile: (p) => { const v = files.get(p); if (v === undefined) throw new Error(`no such file: ${p}`); return v; },
    writeFile: (p, c) => { files.set(p, c); },
    mkdir: (p) => { dirs.add(p); },
    copyDir: (src, dest) => {
      dirs.add(dest);
      for (const rel of BRIDGE_RUNTIME_FILES) {
        const srcPath = `${src}/${rel}`;
        const srcVal = files.get(srcPath);
        if (srcVal !== undefined) {
          files.set(`${dest}/${rel}`, srcVal);
        }
      }
      if (!files.has(`${dest}/package.json`)) {
        files.set(`${dest}/package.json`, SOURCE_PKG_JSON);
      }
    },
    rmDir: (p) => { dirs.delete(p); for (const k of [...files.keys()]) { if (k.startsWith(`${p}/`)) files.delete(k); } },
    readdir: () => [],
    removeFile: (p) => { files.delete(p); },
  };
}

function defaultOpts(overrides: Record<string, unknown> = {}) {
  const dshHome = '/home/u/.dsh';
  const bridgeSourceDir = '/ext/bridge-client';
  const profile = `${dshHome}/profiles/web`;
  const fs = makeMemFs({ ...sourceFiles(bridgeSourceDir) });
  fs.mkdir(profile);
  return { dshHome, bridgeSourceDir, fs, ...overrides };
}

function fullyInstalledOpts(overrides: Record<string, unknown> = {}) {
  const dshHome = '/home/u/.dsh';
  const bridgeSourceDir = '/ext/bridge-client';
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  const pkgPath = `${profile}/package.json`;
  const fs = makeMemFs({ ...sourceFiles(bridgeSourceDir) });
  fs.mkdir(profile);
  const activePatch = [
    '# 用户内容',
    BRIDGE_BEGIN_MARK,
    '- insert:',
    `    - id: ${BRIDGE_PACKAGE_NAME}`,
    `      name: ${BRIDGE_PACKAGE_NAME}`,
    BRIDGE_END_MARK,
  ].join('\n') + '\n';
  fs.writeFile(patchPath, activePatch);
  fs.writeFile(pkgPath, JSON.stringify({ name: 'web-profile', dependencies: { [BRIDGE_PACKAGE_NAME]: `file:${bridgeSourceDir}` } }));
  for (const t of bridgeTargetDirs(profile, overrides.npmGlobalNodeModules as string | undefined)) {
    fs.mkdir(t);
    for (const rel of BRIDGE_RUNTIME_FILES) {
      fs.writeFile(`${t}/${rel}`, fs.readFile(`${bridgeSourceDir}/${rel}`));
    }
  }
  return { dshHome, bridgeSourceDir, fs, ...overrides };
}

// ——————————————————————————————————————————————————————————————
// hasActiveBridgeEntry + findBridgeBlock 单元测试
// ——————————————————————————————————————————————————————————————

test('hasActiveBridgeEntry: 活动 insert → true', () => {
  const yml = [
    '# dsh-vscode-bridge: begin',
    '- insert:',
    '    - id: dsh-vscode-bridge',
    '      name: dsh-vscode-bridge',
    '# dsh-vscode-bridge: end',
  ].join('\n');
  assert.equal(hasActiveBridgeEntry(yml), true);
});

test('hasActiveBridgeEntry: 整段被注释的 insert → false', () => {
  const yml = [
    '# # dsh-vscode-bridge: begin',
    '# - insert:',
    '#     - id: dsh-vscode-bridge',
    '#       name: dsh-vscode-bridge',
    '# # dsh-vscode-bridge: end',
  ].join('\n');
  assert.equal(hasActiveBridgeEntry(yml), false);
});

test('hasActiveBridgeEntry: 无 insert → false', () => {
  assert.equal(hasActiveBridgeEntry('[]\n'), false);
  assert.equal(hasActiveBridgeEntry(''), false);
});

test('hasActiveBridgeEntry: 有 insert 但 id 不同 → false', () => {
  const yml = [
    '- insert:',
    '    - id: other-plugin',
    '      name: other-plugin',
  ].join('\n');
  assert.equal(hasActiveBridgeEntry(yml), false);
});

test('findBridgeBlock: 活动块定位', () => {
  const yml = [
    'before',
    '# dsh-vscode-bridge: begin',
    '- insert:',
    '    - id: dsh-vscode-bridge',
    '# dsh-vscode-bridge: end',
    'after',
  ].join('\n');
  const block = findBridgeBlock(yml);
  assert.notEqual(block, null);
  assert.equal(block!.startLine, 1);
  assert.equal(block!.endLine, 4);
  assert.equal(block!.active, true);
});

test('findBridgeBlock: 被注释块定位 → active=false', () => {
  const yml = [
    '# # dsh-vscode-bridge: begin',
    '# - insert:',
    '# # dsh-vscode-bridge: end',
  ].join('\n');
  const block = findBridgeBlock(yml);
  assert.notEqual(block, null);
  assert.equal(block!.active, false);
});

test('findBridgeBlock: 无成对标记 → null', () => {
  assert.equal(findBridgeBlock('# dsh-vscode-bridge: begin\nno end'), null);
  assert.equal(findBridgeBlock('no begin\n# dsh-vscode-bridge: end'), null);
});

// ——————————————————————————————————————————————————————————————
// detectProfileDir
// ——————————————————————————————————————————————————————————————

test('detectProfileDir 返回 profiles/web 路径', () => {
  const fs = makeMemFs();
  fs.mkdir('/home/u/.dsh/profiles/web');
  assert.equal(detectProfileDir('/home/u/.dsh', fs), '/home/u/.dsh/profiles/web');
  assert.equal(detectProfileDir('/home/u/.dsh2', fs), null);
});

// ——————————————————————————————————————————————————————————————
// S1′ 核心用例
// ——————————————————————————————————————————————————————————————

test('S1′-a: insert 被整段注释 → 判为未注册并补回活动块', () => {
  const { dshHome, bridgeSourceDir, fs } = defaultOpts();
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  const commented = [
    '# # dsh-vscode-bridge: begin',
    '# - insert:',
    '#     - id: dsh-vscode-bridge',
    '#       name: dsh-vscode-bridge',
    '# # dsh-vscode-bridge: end',
  ].join('\n');
  fs.writeFile(patchPath, commented);
  const r = installBridge({ dshHome, bridgeSourceDir, fs });
  assert.equal(r.status, 'pending-restart');
  assert.equal(r.registration, 'restored');
  const after = fs.readFile(patchPath);
  assert.ok(after.includes('- insert:'), '应恢复活动 insert');
  assert.ok(after.includes(`- id: ${BRIDGE_PACKAGE_NAME}`), '应恢复活动 id');
  assert.ok(!after.includes('# - insert:'), '不应保留注释的 insert');
});

test('S1′-b: 存在活动 insert → 判为已注册且不改写', () => {
  const opts = fullyInstalledOpts();
  const profile = `${opts.dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  const beforePatch = opts.fs.readFile(patchPath);
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  assert.equal(r.registration, 'active');
  assert.equal(r.dependency, 'unchanged');
  assert.equal(opts.fs.readFile(patchPath), beforePatch, 'patch 不应被改写');
});

test('S1′-c: 包目录在但 lib/client.js 缺失 → 不报 ok（fail-closed）', () => {
  const opts = fullyInstalledOpts();
  const profile = `${opts.dshHome}/profiles/web`;
  const [primary] = bridgeTargetDirs(profile);
  assert.ok(opts.fs.removeFile, '测试文件系统需提供 removeFile');
  opts.fs.removeFile(`${primary}/lib/client.js`);
  const r = installBridge(opts);
  assert.notEqual(r.status, 'ok', '目标不完整时绝不应报 ok');
  assert.equal(r.status, 'pending-restart', '应重装并需要重启');
  assert.equal(opts.fs.readFile(`${primary}/lib/client.js`), SOURCE_CLIENT_JS, '应补回 client.js');
});

test('S1′-d: 同版本但 client.js 字节不同 → 触发重装', () => {
  const opts = fullyInstalledOpts();
  const profile = `${opts.dshHome}/profiles/web`;
  const [primary, secondary] = bridgeTargetDirs(profile);
  opts.fs.writeFile(`${primary}/lib/client.js`, 'OLD-CLIENT');
  opts.fs.writeFile(`${secondary}/lib/client.js`, 'OLD-CLIENT');
  const r = installBridge(opts);
  assert.equal(r.status, 'pending-restart');
  assert.equal(opts.fs.readFile(`${primary}/lib/client.js`), SOURCE_CLIENT_JS, '应重装为源内容');
  assert.equal(opts.fs.readFile(`${secondary}/lib/client.js`), SOURCE_CLIENT_JS, 'secondary 也应重装');
});

test('S1′-e: 写入中途失败 → 回滚，不留半装状态', () => {
  const profile = '/home/u/.dsh/profiles/web';
  const patchPath = `${profile}/cordis.patch.yml`;
  const bridgeSourceDir = '/ext/bridge-client';
  const original = '# 用户自己的内容\n';
  const fs = makeMemFs({ [patchPath]: original, ...sourceFiles(bridgeSourceDir) });
  fs.mkdir(profile);
  let copyFail = false;
  const wrapped: InstallerFs = {
    ...fs,
    copyDir: (src, dest) => {
      if (copyFail) throw new Error('EACCES: copy failed');
      fs.copyDir(src, dest);
    },
  };
  const opts = { dshHome: '/home/u/.dsh', bridgeSourceDir, fs: wrapped };
  copyFail = true;
  const r = installBridge(opts);
  assert.equal(r.status, 'degraded');
  assert.equal(fs.readFile(patchPath), original, 'patch 应回滚为原文');
});

// ——————————————————————————————————————————————————————————————
// 幂等 + 基础安装
// ——————————————————————————————————————————————————————————————

test('installBridge 幂等：第二次安装不重复追加条目', () => {
  const { dshHome, bridgeSourceDir, fs } = defaultOpts();
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  fs.writeFile(patchPath, '# 用户自己的内容\n- id: user-plugin\n  name: user-plugin\n');
  const opts = { dshHome, bridgeSourceDir, fs };
  const r1 = installBridge(opts);
  assert.equal(r1.status, 'pending-restart');
  const after1 = fs.readFile(patchPath);
  const r2 = installBridge(opts);
  assert.equal(r2.status, 'ok', '第二次应幂等');
  assert.equal(fs.readFile(patchPath), after1, 'patch 不应变');
  assert.ok(after1.includes(BRIDGE_BEGIN_MARK));
  assert.ok(after1.includes('- id: dsh-vscode-bridge'));
  assert.ok(after1.includes('# 用户自己的内容'));
});

test('已装包版本与随附版本不一致：强制重装刷新为新版本', () => {
  const opts = fullyInstalledOpts();
  const profile = `${opts.dshHome}/profiles/web`;
  const [primary, secondary] = bridgeTargetDirs(profile);
  opts.fs.writeFile(`${primary}/package.json`, JSON.stringify({ name: 'dsh-vscode-bridge', version: '0.2.1' }));
  opts.fs.writeFile(`${secondary}/package.json`, JSON.stringify({ name: 'dsh-vscode-bridge', version: '0.2.1' }));
  const r = installBridge(opts);
  assert.equal(r.status, 'pending-restart');
  for (const t of [primary, secondary]) {
    const pkg = JSON.parse(opts.fs.readFile(`${t}/package.json`));
    assert.equal(pkg.version, SOURCE_VERSION);
  }
});

test('同版本且内容一致：跳过重装（幂等）', () => {
  const opts = fullyInstalledOpts();
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  assert.equal(r.registration, 'active');
});

test('随附源 package.json 不可读 → degraded（fail-closed）', () => {
  const dshHome = '/home/u/.dsh';
  const bridgeSourceDir = '/ext/bridge-client';
  const profile = `${dshHome}/profiles/web`;
  const fs = makeMemFs({});
  fs.mkdir(profile);
  const r = installBridge({ dshHome, bridgeSourceDir, fs });
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason && /source.*unreadable/i.test(r.reason));
});

test('随附源 lib/index.js 不可读 → degraded（fail-closed）', () => {
  const dshHome = '/home/u/.dsh';
  const bridgeSourceDir = '/ext/bridge-client';
  const profile = `${dshHome}/profiles/web`;
  const fs = makeMemFs({
    [`${bridgeSourceDir}/package.json`]: SOURCE_PKG_JSON,
    [`${bridgeSourceDir}/lib/client.js`]: SOURCE_CLIENT_JS,
  });
  fs.mkdir(profile);
  const r = installBridge({ dshHome, bridgeSourceDir, fs });
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason && /index\.js/i.test(r.reason));
});

test('uninstallBridge 还原用户内容并删除桥接目录', () => {
  const { dshHome, bridgeSourceDir, fs } = defaultOpts();
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  const original = '# 用户自己的内容\n';
  fs.writeFile(patchPath, original);
  const opts = { dshHome, bridgeSourceDir, fs };
  installBridge(opts);
  uninstallBridge(opts);
  assert.equal(fs.readFile(patchPath), original);
  assert.equal(fs.exists(`${profile}/node_modules/dsh-vscode-bridge`), false);
});

test('profile 目录缺失时返回 degraded 并带原因', () => {
  const fs = makeMemFs({ ...sourceFiles('/ext/bridge-client') });
  const r = installBridge({ dshHome: '/home/u/.dsh', bridgeSourceDir: '/ext/bridge-client', fs });
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason);
});

// ——————————————————————————————————————————————————————————————
// [] 空数组场景
// ——————————————————————————————————————————————————————————————

test('[] 空数组场景：安装改写为块序列，卸载还原为 []', () => {
  const { dshHome, bridgeSourceDir, fs } = defaultOpts();
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  const original = '[]\n';
  fs.writeFile(patchPath, original);
  const opts = { dshHome, bridgeSourceDir, fs };
  const r = installBridge(opts);
  assert.equal(r.status, 'pending-restart');
  const after = fs.readFile(patchPath);
  assert.ok(after.includes(BRIDGE_BEGIN_MARK));
  assert.ok(after.includes(BRIDGE_END_MARK));
  assert.ok(after.includes('- insert:'));
  assert.ok(after.includes(`- id: ${BRIDGE_PACKAGE_NAME}`));
  uninstallBridge(opts);
  assert.equal(fs.readFile(patchPath), original);
});

test('默认模板（注释 + []）改写为块序列，而非在 [] 后追加', () => {
  const { dshHome, bridgeSourceDir, fs } = defaultOpts();
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  const original = '# Your patch layer for this dsh profile\n# a top-level YAML array of loader patch entries\n[]\n';
  fs.writeFile(patchPath, original);
  const opts = { dshHome, bridgeSourceDir, fs };
  installBridge(opts);
  const after = fs.readFile(patchPath);
  assert.ok(after.includes(BRIDGE_BEGIN_MARK));
  assert.ok(after.includes(BRIDGE_BEGIN_MARK_WAS_EMPTY));
  assert.ok(after.includes('- insert:'));
  assert.ok(after.includes(`- id: ${BRIDGE_PACKAGE_NAME}`));
  assert.ok(!/\[\]\s*\n# dsh-vscode-bridge: begin/.test(after));
  uninstallBridge(opts);
  assert.equal(fs.readFile(patchPath), original);
});

test('注释头 + [] 空数组：安装→卸载后字节级还原（不丢注释头）', () => {
  const { dshHome, bridgeSourceDir, fs } = defaultOpts();
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  const init = '# Your patch layer for this dsh profile, applied after every bundle layer:\n# a top-level YAML array of loader patch entries (id-targeted config\n# overrides, disables, and insert lists; `!!js` expressions allowed).\n[]\n';
  fs.writeFile(patchPath, init);
  const opts = { dshHome, bridgeSourceDir, fs };
  const r = installBridge(opts);
  assert.equal(r.status, 'pending-restart');
  const after = fs.readFile(patchPath);
  assert.ok(after.startsWith(init.slice(0, init.indexOf('[]'))));
  assert.ok(after.includes(BRIDGE_BEGIN_MARK_WAS_EMPTY));
  assert.ok(after.includes('- insert:'));
  uninstallBridge(opts);
  assert.equal(fs.readFile(patchPath), init);
  assert.equal(fs.exists(`${profile}/node_modules/dsh-vscode-bridge`), false);
});

// ——————————————————————————————————————————————————————————————
// createNodeFs
// ——————————————————————————————————————————————————————————————

test('createNodeFs 返回 InstallerFs 的方法', () => {
  const fs = createNodeFs();
  for (const m of ['exists', 'readFile', 'writeFile', 'mkdir', 'copyDir', 'rmDir', 'readdir', 'removeFile'] as const) {
    assert.equal(typeof fs[m], 'function', `${m} 应为函数`);
  }
});

// ——————————————————————————————————————————————————————————————
// 双位置 + npm 全局位置
// ——————————————————————————————————————————————————————————————

test('bridgeTargetDirs 不传 npm 位置时返回 primary 与 secondary', () => {
  const dirs = bridgeTargetDirs('/home/u/.dsh/profiles/web');
  assert.deepEqual(dirs, [
    '/home/u/.dsh/profiles/web/node_modules/dsh-vscode-bridge',
    '/home/u/.dsh/profiles/node_modules/dsh-vscode-bridge',
  ]);
});

test('bridgeTargetDirs 传入 npm 位置时返回三个目标目录', () => {
  const dirs = bridgeTargetDirs('/home/u/.dsh/profiles/web', '/npm/node_modules');
  assert.deepEqual(dirs, [
    '/home/u/.dsh/profiles/web/node_modules/dsh-vscode-bridge',
    '/home/u/.dsh/profiles/node_modules/dsh-vscode-bridge',
    '/npm/node_modules/dsh-vscode-bridge',
  ]);
});

test('首次安装：primary 与 secondary 两处目录均被创建', () => {
  const { dshHome, bridgeSourceDir, fs } = defaultOpts();
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  fs.writeFile(patchPath, '# 用户自己的内容\n');
  const opts = { dshHome, bridgeSourceDir, fs };
  const r = installBridge(opts);
  assert.equal(r.status, 'pending-restart');
  const [primary, secondary] = bridgeTargetDirs(profile);
  assert.equal(fs.exists(primary), true);
  assert.equal(fs.exists(secondary), true);
  assert.equal(r.bridgeDir, primary);
});

test('首次安装 secondary copyDir 抛错 → degraded、patch 字节还原', () => {
  const profile = '/home/u/.dsh/profiles/web';
  const patchPath = `${profile}/cordis.patch.yml`;
  const bridgeSourceDir = '/ext/bridge-client';
  const original = '# 用户自己的内容\n- id: user-plugin\n  name: user-plugin\n';
  const base = makeMemFs({ [patchPath]: original, ...sourceFiles(bridgeSourceDir) });
  base.mkdir(profile);
  const secondary = `${profile}/../node_modules/dsh-vscode-bridge`;
  const realCopy = base.copyDir.bind(base);
  let primaryCopied = false;
  const wrapped: InstallerFs = {
    ...base,
    copyDir: (src, dest) => {
      if (dest === secondary || primaryCopied) throw new Error(`EACCES: copy failed: ${src}`);
      primaryCopied = true;
      realCopy(src, dest);
    },
  };
  const opts = { dshHome: '/home/u/.dsh', bridgeSourceDir, fs: wrapped };
  const r = installBridge(opts);
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason && /copy/i.test(r.reason));
  assert.equal(base.readFile(patchPath), original);
});

test('幂等分支 secondary 缺失 → 自愈补回且 primary 不动', () => {
  const opts = fullyInstalledOpts();
  const profile = `${opts.dshHome}/profiles/web`;
  const [primary, secondary] = bridgeTargetDirs(profile);
  const primaryPkg = opts.fs.readFile(`${primary}/package.json`);
  opts.fs.rmDir(secondary);
  const r = installBridge(opts);
  assert.equal(r.status, 'pending-restart');
  assert.equal(opts.fs.exists(secondary), true);
  assert.equal(opts.fs.readFile(`${primary}/package.json`), primaryPkg);
});

test('uninstallBridge：两处目录均删除', () => {
  const opts = fullyInstalledOpts();
  const profile = `${opts.dshHome}/profiles/web`;
  const [primary, secondary] = bridgeTargetDirs(profile);
  assert.equal(opts.fs.exists(primary), true);
  assert.equal(opts.fs.exists(secondary), true);
  uninstallBridge(opts);
  assert.equal(opts.fs.exists(primary), false);
  assert.equal(opts.fs.exists(secondary), false);
});

// ——————————————————————————————————————————————————————————————
// npm 全局第三安装目标
// ——————————————————————————————————————————————————————————————

test('传入 npmGlobalNodeModules：首次安装创建三个目标目录', () => {
  const npmGlobal = '/c/Users/u/AppData/Roaming/npm/node_modules';
  const { dshHome, bridgeSourceDir, fs } = defaultOpts({ npmGlobalNodeModules: npmGlobal });
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  fs.writeFile(patchPath, '# 用户自己的内容\n');
  fs.mkdir(npmGlobal);
  const opts = { dshHome, bridgeSourceDir, fs, npmGlobalNodeModules: npmGlobal };
  const r = installBridge(opts);
  assert.equal(r.status, 'pending-restart');
  const targets = bridgeTargetDirs(profile, npmGlobal);
  assert.equal(targets.length, 3);
  for (const t of targets) {
    assert.equal(fs.exists(t), true, `${t} 应被创建`);
  }
  assert.equal(r.bridgeDir, targets[0]);
});

test('npm 目标 copyDir 失败 → degraded + patch 字节还原', () => {
  const profile = '/home/u/.dsh/profiles/web';
  const patchPath = `${profile}/cordis.patch.yml`;
  const bridgeSourceDir = '/ext/bridge-client';
  const npmGlobal = '/c/Users/u/AppData/Roaming/npm/node_modules';
  const original = '# 用户自己的内容\n';
  const base = makeMemFs({ [patchPath]: original, ...sourceFiles(bridgeSourceDir) });
  base.mkdir(profile);
  base.mkdir(npmGlobal);
  const npmTarget = `${npmGlobal}/dsh-vscode-bridge`;
  const realCopy = base.copyDir.bind(base);
  const wrapped: InstallerFs = {
    ...base,
    copyDir: (src, dest) => {
      if (dest === npmTarget) throw new Error(`EACCES: copy failed: ${src}`);
      realCopy(src, dest);
    },
  };
  const opts = { dshHome: '/home/u/.dsh', bridgeSourceDir, fs: wrapped, npmGlobalNodeModules: npmGlobal };
  const r = installBridge(opts);
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason);
  assert.equal(base.readFile(patchPath), original);
  assert.equal(base.exists(npmTarget), false, 'npm 目标应被清理');
});

test('幂等分支 npm 目标缺失 → 自愈补回', () => {
  const npmGlobal = '/c/Users/u/AppData/Roaming/npm/node_modules';
  const opts = fullyInstalledOpts({ npmGlobalNodeModules: npmGlobal });
  opts.fs.mkdir(npmGlobal);
  const profile = `${opts.dshHome}/profiles/web`;
  const [primary, secondary, npmTarget] = bridgeTargetDirs(profile, npmGlobal);
  const primaryPkg = opts.fs.readFile(`${primary}/package.json`);
  const secondaryPkg = opts.fs.readFile(`${secondary}/package.json`);
  opts.fs.rmDir(npmTarget);
  const r = installBridge(opts);
  assert.equal(r.status, 'pending-restart');
  assert.equal(opts.fs.exists(npmTarget), true);
  assert.equal(opts.fs.readFile(`${primary}/package.json`), primaryPkg);
  assert.equal(opts.fs.readFile(`${secondary}/package.json`), secondaryPkg);
});

test('uninstall：三个目标目录全删', () => {
  const npmGlobal = '/c/Users/u/AppData/Roaming/npm/node_modules';
  const opts = fullyInstalledOpts({ npmGlobalNodeModules: npmGlobal });
  opts.fs.mkdir(npmGlobal);
  const profile = `${opts.dshHome}/profiles/web`;
  const targets = bridgeTargetDirs(profile, npmGlobal);
  for (const t of targets) assert.equal(opts.fs.exists(t), true);
  uninstallBridge(opts);
  for (const t of targets) assert.equal(opts.fs.exists(t), false, `${t} 应被删除`);
});

test('不传 npmGlobalNodeModules：目标数组仅两项', () => {
  const dirs = bridgeTargetDirs('/home/u/.dsh/profiles/web');
  assert.equal(dirs.length, 2);
});

// ——————————————————————————————————————————————————————————————
// profile package.json dependencies
// ——————————————————————————————————————————————————————————————

test('安装时 profile package.json 获得正确的 file: 依赖', () => {
  const { dshHome, bridgeSourceDir, fs } = defaultOpts();
  const profile = `${dshHome}/profiles/web`;
  const patchPath = `${profile}/cordis.patch.yml`;
  const pkgPath = `${profile}/package.json`;
  fs.writeFile(patchPath, '[]\n');
  fs.writeFile(pkgPath, '{"name":"web-profile","dependencies":{}}');
  const r = installBridge({ dshHome, bridgeSourceDir, fs });
  assert.equal(r.status, 'pending-restart');
  assert.equal(r.dependency, 'added');
  const pkg = JSON.parse(fs.readFile(pkgPath));
  assert.equal(pkg.dependencies[BRIDGE_PACKAGE_NAME], `file:${bridgeSourceDir.replace(/\\/g, '/')}`);
});

test('已存在正确 file: 依赖 → unchanged', () => {
  const opts = fullyInstalledOpts();
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  assert.equal(r.dependency, 'unchanged');
});

test('依赖指向错误 → updated', () => {
  const opts = fullyInstalledOpts();
  const profile = `${opts.dshHome}/profiles/web`;
  const pkgPath = `${profile}/package.json`;
  opts.fs.writeFile(pkgPath, JSON.stringify({ name: 'web-profile', dependencies: { [BRIDGE_PACKAGE_NAME]: 'file:/wrong/path' } }));
  const r = installBridge(opts);
  assert.equal(r.dependency, 'updated');
  assert.ok(r.status === 'ok' || r.status === 'pending-restart', '依赖更新后应为 ok 或 pending-restart');
  const pkg = JSON.parse(opts.fs.readFile(pkgPath));
  assert.equal(pkg.dependencies[BRIDGE_PACKAGE_NAME], `file:${opts.bridgeSourceDir.replace(/\\/g, '/')}`);
});
