// src/bridge/installer.ts — DSH 桥接包的探测与幂等安装/卸载
// 职责：把 bridge-client 包安装进用户 profile 目录（$DSH_HOME/profiles/web），
// 并通过 cordis.patch.yml 的 insert: 条目把它注册为 DSH 的官方 client 插件。
// 安全边界：只写用户目录（$DSH_HOME/profiles/web），绝不触碰 DSH 安装目录。
//
// 关键约束（来自 Task 0 spike 实测，见 task-0-report.md）：
// 1. cordis.patch.yml 顶层是流式空数组 `[]` 时，不能在其后直接追加块序列条目，
//    否则整个文件 YAML 解析失败（fail-loud）。必须把顶层改写为块序列形式。
// 2. 新增条目必须用 `insert:` 包裹；裸 `- id:` 条目是「按 id 覆盖既有行」的 patch，
//    目标行不存在时只会告警并跳过，不会真正新增条目。
// 3. 卸载时按 begin/end 标记精确删除条目段；若删除后仅剩空白，还原为 `[]`。
//
// 2026-11 S1′（dsh 0.2.3-alpha.2 兼容修复）：
// 4. **注册状态必须按 YAML 语义判定，不能按标记子串判定**。旧实现用
//    `existing.includes(BRIDGE_BEGIN_MARK)` 判断「已安装」，而被整段注释的块
//    （`# # dsh-vscode-bridge: begin` / `# - insert:`）同样包含该子串 → 判定为已注册
//    → 包文件校验通过 → 直接返回 ok，**永远不会把活动 insert 补回去**。
//    这就是「一次被注释 = 永久失效」的元凶（真实事故：profiles/web/cordis.patch.yml 里
//    bridge insert 被注释后，Loader 无 bridge 条目 → 无 BOOT 图 → 页面桥接全灭）。
//    现在改用 hasActiveBridgeEntry() 做行级 YAML 语义扫描，注释状态一律视为「未注册」。
// 5. 已注册 → 不改写（保留用户其它自定义）；仅注释残留 → 就地恢复为活动块
//    （不追加第二个块，避免同一文件出现「一活一注释」的重复条目）。
// 6. profile package.json 的 dependencies 登记 `file:` 指向随包目录（防 pnpm prune）。
//    不写 dsh.profile.bundles：那是「提供 patch layer 的 bundle 列表」，不是 client 包白名单。
// 7. 校验升级为「注册状态 + 三文件（package.json / lib/index.js / lib/client.js）字节一致」；
//    随包源文件不可读时 **fail-closed**（degraded），绝不按「已安装」放行。
// 8. cordis patch、profile manifest、多个安装目标目录作为一个事务：任一失败全部回滚，
//    不留半装状态；发生变更时返回 pending-restart（运行中的 dsh 进程仍用旧 BOOT 图）。
import { join, dirname } from 'node:path';
import * as nodeFs from 'node:fs';

/** 桥接条目在 cordis.patch.yml 中的包裹标记（卸载时按标记精确删除） */
export const BRIDGE_BEGIN_MARK = '# dsh-vscode-bridge: begin';
export const BRIDGE_END_MARK = '# dsh-vscode-bridge: end';
/** 空数组改写分支的元数据标记：begin 标记行携带它，卸载时据此字节级还原「注释头 + []」 */
export const BRIDGE_WAS_EMPTY_ARRAY_FLAG = 'was-empty-array';
/** 空数组改写分支专用 begin 标记（= base begin 标记 + was-empty-array 元数据） */
export const BRIDGE_BEGIN_MARK_WAS_EMPTY = `${BRIDGE_BEGIN_MARK} ${BRIDGE_WAS_EMPTY_ARRAY_FLAG}`;

/** 桥接包在 profile node_modules 下的目录名（无 scope） */
export const BRIDGE_PACKAGE_NAME = 'dsh-vscode-bridge';

/** 标记行去掉 `#` 后的文本（活动/被注释判定都基于它，避免把标记写成两套常量） */
const BEGIN_TEXT = 'dsh-vscode-bridge: begin';
const END_TEXT = 'dsh-vscode-bridge: end';

/**
 * 桥接包的运行时文件（相对包根）：
 * 三者都必须存在、可读且与随包副本字节一致。
 * 只比 lib/client.js 会漏掉「manifest/exports 陈旧」与「宿主 entry（lib/index.js）陈旧」两类漂移。
 */
export const BRIDGE_RUNTIME_FILES = ['package.json', 'lib/index.js', 'lib/client.js'] as const;

/** 注入的 fs 子集：生产用 Node fs 封装（createNodeFs），测试用内存实现 */
export interface InstallerFs {
  exists(p: string): boolean;
  readFile(p: string): string;
  writeFile(p: string, content: string): void;
  mkdir(p: string): void;
  copyDir(src: string, dest: string): void;
  rmDir(p: string): void;
  readdir(p: string): string[];
  /**
   * 删除单个文件（事务回滚用）：安装前不存在的文件在回滚时必须被删除而不是留空，
   * 否则会残留「空 package.json / 空 patch」这类更难诊断的半装状态。
   * 可选：旧的内存 fs 实现不提供时回退为写入空串（见 restoreFile）。
   */
  removeFile?(p: string): void;
}

/** 安装结果状态：ok 无需变更；pending-restart 已变更需重启 dsh 子进程；degraded 降级 */
export type BridgeInstallStatus = 'ok' | 'pending-restart' | 'degraded';

/**
 * 注册动作（仅在发生写 patch 时有值）：
 * - active：活动条目原本就在（本次未动 patch）；
 * - restored：存在被注释的标记块，已就地恢复为活动块；
 * - added：原本无标记块，已追加/改写写入活动块。
 */
export type BridgeRegistration = 'active' | 'restored' | 'added';

/** profile dependencies 的动作：unchanged 已正确；added 新增；updated 纠正指向；skipped 无法安全写入 */
export type BridgeDependencyAction = 'unchanged' | 'added' | 'updated' | 'skipped';

/** 安装结果 */
export interface BridgeInstallResult {
  status: BridgeInstallStatus;
  reason?: string;   // degraded 时的原因（英文短句，日志用）
  profileDir?: string;
  bridgeDir?: string; // 安装目标目录（保持兼容：语义为 primary 路径 profiles/web/node_modules/dsh-vscode-bridge；secondary 见 bridgeTargetDirs）
  /** 本次实际执行的修复动作汇总（无值表示未做任何写操作） */
  registration?: BridgeRegistration;
  dependency?: BridgeDependencyAction;
  /** 本次重新复制过的目标目录（相对 profileDir 的多位置安装实际生效范围，供日志定位） */
  repairedTargets?: string[];
  /** 非致命告警（不影响安装判定，但要出现在扩展日志里） */
  warnings?: string[];
}

/** 安装参数 */
export interface BridgeInstallOptions {
  dshHome: string;            // $DSH_HOME 或 ~/.dsh
  bridgeSourceDir: string;    // 插件随附 bridge-client 目录绝对路径
  fs: InstallerFs;            // 注入的 fs 子集
  /** npm 全局 node_modules 目录绝对路径（Windows 扩展宿主 ESM 解析可达位置，可选） */
  npmGlobalNodeModules?: string;
}

/**
 * 定位 web profile 目录：dshHome/profiles/web。
 * 不存在时返回 null（调用方据此判定为 degraded）。
 */
export function detectProfileDir(dshHome: string, fs: InstallerFs): string | null {
  const dir = join(dshHome, 'profiles', 'web');
  return fs.exists(dir) ? dir : null;
}

/**
 * 桥接包的全部安装目标目录。
 *
 * 背景（Windows 实测，见 bridge-locations-fix-report.md）：
 * - primary：profiles/web/node_modules/dsh-vscode-bridge（WSL 模块解析锚点）；
 * - secondary：profiles/node_modules/dsh-vscode-bridge（Windows profile 插件解析 fallback 真实目录）；
 * - npm 全局位置（可选）：Windows 下 VS Code 扩展宿主 spawn 的 dsh 进程对 profile 插件的 ESM
 *   解析与普通命令行进程不同，profiles 双位置仍可能解析不到桥接包；而 npm 全局 node_modules
 *   （AppData\Roaming\npm\node_modules）是确定可达的位置，因此额外安装到此处。
 * 两类平台各解析其可及位置，因此需同时安装到全部位置。
 *
 * 顺序固定：[primary, secondary, ...(npmGlobalNodeModules ? [join(npmGlobalNodeModules, NAME)] : [])]
 *
 * @param profileDir            web profile 目录绝对路径
 * @param npmGlobalNodeModules  npm 全局 node_modules 目录绝对路径（可选，缺省仅双位置）
 */
export function bridgeTargetDirs(profileDir: string, npmGlobalNodeModules?: string): string[] {
  const dirs = [
    join(profileDir, 'node_modules', BRIDGE_PACKAGE_NAME),
    join(profileDir, '..', 'node_modules', BRIDGE_PACKAGE_NAME),
  ];
  if (npmGlobalNodeModules) {
    dirs.push(join(npmGlobalNodeModules, BRIDGE_PACKAGE_NAME));
  }
  return dirs;
}

// ——————————————————————————————————————————————————————————————
// ① 注册状态的语义判定（不引入 YAML 依赖，行级扫描足够覆盖 cordis.patch.yml 的形状）
// ——————————————————————————————————————————————————————————————

/**
 * 判定一行是否为桥接块标记行，并区分「活动」与「被注释」。
 *
 * 标记本身是 YAML 注释（`# dsh-vscode-bridge: begin`），所以：
 * - 一个 `#` → 活动标记；
 * - 两个及以上 `#`（`# # dsh-vscode-bridge: begin`）→ 整段被注释。
 * 标记行后可跟元数据（如 ` was-empty-array`），要求紧跟空格或行尾，避免误命中
 * `# dsh-vscode-bridge: beginx` 之类的用户文本。
 */
function classifyBridgeMarker(line: string, text: string): 'active' | 'commented' | null {
  let body = line.trim();
  let hashes = 0;
  while (body.startsWith('#')) {
    body = body.slice(1).trim();
    hashes += 1;
  }
  if (hashes === 0 || !body.startsWith(text)) return null;
  const rest = body.slice(text.length);
  if (rest !== '' && !rest.startsWith(' ')) return null;
  return hashes === 1 ? 'active' : 'commented';
}

/** YAML 标量取值：去空白、去行尾注释、去成对引号 */
function parseYamlScalar(raw: string): string {
  let v = raw.trim().replace(/\s+#.*$/, '');
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1);
  }
  return v;
}

/**
 * 行级 YAML 语义扫描：cordis.patch.yml 是否存在**活动的** `- insert:` 条目，
 * 其下 id 或 name 为桥接包名。
 *
 * 为什么不能用 `content.includes(BRIDGE_BEGIN_MARK)`：注释里的标记同样命中子串
 * （见文件头 S1′-4），会让「一次被注释 = 永久失效」成为必然。
 *
 * 规则：
 * - 空行与以 `#` 开头的行整体跳过（注释内容一律不算活动条目）；
 * - `- insert:` 开启一个 insert 块，块内 `- id:` / `name:` 视为条目字段；
 * - 遇到与 `- insert:` 同缩进（或更浅）的新列表项即退出该块（顶层 `- id:` 覆盖行、
 *   下一个 `- insert:` 都会结束上一个块）；
 * - id 或 name 去引号后等于桥接包名 → 存在活动条目（disabled: true 也视为存在，
 *   那代表用户主动停用，不该被安装器悄悄改回）。
 */
export function hasActiveBridgeEntry(content: string): boolean {
  let inside = false;
  let insertIndent = 0;
  let curId = '';
  let curName = '';
  const currentMatches = (): boolean => curId === BRIDGE_PACKAGE_NAME || curName === BRIDGE_PACKAGE_NAME;

  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    const t = line.trim();
    if (t === '' || t.startsWith('#')) continue; // 注释/空白不参与语义判定
    const indent = line.length - line.trimStart().length;
    if (!inside) {
      if (/^-\s+insert:\s*$/.test(t)) {
        inside = true;
        insertIndent = indent;
        curId = '';
        curName = '';
      }
      continue;
    }
    // 退出当前 insert 块：同缩进或更浅的新列表项
    if (indent <= insertIndent && /^-\s/.test(t)) {
      if (currentMatches()) return true;
      curId = '';
      curName = '';
      inside = /^-\s+insert:\s*$/.test(t);
      insertIndent = indent;
      continue;
    }
    const idField = /^-\s*id:\s*(.+)$/.exec(t);
    if (idField) {
      if (currentMatches()) return true;
      curId = parseYamlScalar(idField[1]);
      curName = '';
      continue;
    }
    const nameField = /^name:\s*(.+)$/.exec(t);
    if (nameField) curName = parseYamlScalar(nameField[1]);
  }
  return currentMatches();
}

/** 标记块在文件中的位置（行号，0 基）与状态 */
export interface BridgeBlockRange {
  startLine: number;
  endLine: number;
  /** 块标记是否活动（未被子串注释） */
  active: boolean;
  /** 是否空数组改写分支（begin 标记带 was-empty-array 元数据） */
  wasEmptyArray: boolean;
}

/**
 * 定位第一个桥接标记块（begin~end，含两端）。
 * 活动块与「整体被注释」的块都能定位：前者用于卸载，后者用于就地恢复。
 * 找不到成对标记时返回 null（不猜、不半截处理）。
 */
export function findBridgeBlock(content: string): BridgeBlockRange | null {
  const lines = content.split('\n');
  let startLine = -1;
  let endLine = -1;
  let active = false;
  let wasEmptyArray = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (startLine === -1) {
      const kind = classifyBridgeMarker(lines[i], BEGIN_TEXT);
      if (kind !== null) {
        startLine = i;
        active = kind === 'active';
        wasEmptyArray = lines[i].includes(BRIDGE_WAS_EMPTY_ARRAY_FLAG);
      }
      continue;
    }
    if (classifyBridgeMarker(lines[i], END_TEXT) !== null) {
      endLine = i;
      break;
    }
  }
  if (startLine === -1 || endLine === -1) return null;
  return { startLine, endLine, active, wasEmptyArray };
}

// ——————————————————————————————————————————————————————————————
// ② 包可用性：三文件 + 版本 + 字节一致；源不可读 fail-closed
// ——————————————————————————————————————————————————————————————

/** 随包桥接包的可读内容（安装器比较基准） */
interface BridgeSource {
  version: string;
  /** 相对包根路径 → 文件内容 */
  files: Record<string, string>;
}

/** 读取随包桥接包；任一运行时文件不可读/不可解析 → 返回失败原因（调用方 fail-closed） */
function readBridgeSource(dir: string, fs: InstallerFs): BridgeSource | { error: string } {
  const files: Record<string, string> = {};
  for (const rel of BRIDGE_RUNTIME_FILES) {
    try {
      files[rel] = fs.readFile(join(dir, rel));
    } catch (e) {
      // 源文件不可读（out/ 未构建、扩展包被裁剪、权限不足）：必须 fail-closed，
      // 不能退回「只看版本号」，否则会把「源缺失」误判为「已装好」而静默降级。
      return { error: `source ${rel} unreadable: ${errMsg(e)}` };
    }
  }
  let version = '';
  try {
    const v = JSON.parse(files['package.json']).version;
    if (typeof v === 'string') version = v;
  } catch (e) {
    return { error: `source package.json is not valid JSON: ${errMsg(e)}` };
  }
  return { version, files };
}

/** 读文件，失败返回 null（可用性判定内部用，避免异常穿透） */
function readOrNull(fs: InstallerFs, p: string): string | null {
  try {
    return fs.readFile(p);
  } catch {
    return null;
  }
}

/**
 * 可用性验证：已装目录的 package.json / lib/index.js / lib/client.js
 * 必须存在、可读、且与随包副本**字节一致**（package.json 另需版本与随包一致）。
 *
 * 版本比对的意义：版本不一致视为「旧版残留」→ 强制重装刷新。
 * 字节比对的意义：桥接版本与插件版本已统一（一同随包发布），版本号不再随每次代码修复递增，
 * 若仅比版本，会出现「版本号相同但代码不同 → 安装器跳过重装」——升级插件后用户仍跑旧桥接代码。
 * 三文件而非仅 client.js 的意义：只改 manifest（dsh.client/exports 陈旧）或宿主 entry
 * （lib/index.js 陈旧）时同样会进不了 BOOT 图，必须一起比。
 */
function isBridgeUsable(bridgeDir: string, fs: InstallerFs, source: BridgeSource): boolean {
  const installedPkg = readOrNull(fs, join(bridgeDir, 'package.json'));
  if (installedPkg === null) return false;
  if (source.version !== '') {
    try {
      if (JSON.parse(installedPkg).version !== source.version) return false;
    } catch {
      return false; // 已装 package.json 不可解析 → 坏包，重装
    }
  }
  for (const rel of BRIDGE_RUNTIME_FILES) {
    if (readOrNull(fs, join(bridgeDir, rel)) !== source.files[rel]) return false;
  }
  return true;
}

// ——————————————————————————————————————————————————————————————
// ③ profile package.json 的 dependencies 登记（防 pnpm prune）
// ——————————————————————————————————————————————————————————————

/** 依赖声明值：file: + 随包目录绝对路径（Windows 用正斜杠，避免 JSON 反斜杠转义歧义） */
export function bridgeDependencySpec(bridgeSourceDir: string): string {
  return `file:${bridgeSourceDir.replace(/\\/g, '/')}`;
}

/** dependencies 计划：action 为 unchanged/skipped 时 next 为 null（不写盘） */
interface DependencyPlan {
  action: BridgeDependencyAction;
  original: string | null;
  next: string | null;
  warning?: string;
}

/**
 * 计算 profile package.json 的目标内容。
 * - 已是正确 file: → unchanged（不动文件，保留用户格式与其它字段）；
 * - 缺失 → added；指向错误 → updated；
 * - profile package.json 不存在/不可解析 → skipped + warning（不猜、不重建 manifest，
 *   创建出来的 package.json 可能破坏 dsh 自己的 profile 元数据）。
 * 注意：**只**写 dependencies（并按需创建 dependencies 字段），绝不碰 dsh.profile.bundles。
 */
function planDependency(pkgPath: string, fs: InstallerFs, bridgeSourceDir: string): DependencyPlan {
  const want = bridgeDependencySpec(bridgeSourceDir);
  if (!fs.exists(pkgPath)) {
    return { action: 'skipped', original: null, next: null, warning: `profile package.json not found: ${pkgPath}` };
  }
  let original: string;
  try {
    original = fs.readFile(pkgPath);
  } catch (e) {
    return { action: 'skipped', original: null, next: null, warning: `profile package.json unreadable: ${errMsg(e)}` };
  }
  let pkg: unknown;
  try {
    pkg = JSON.parse(original);
  } catch {
    return { action: 'skipped', original, next: null, warning: 'profile package.json is not valid JSON; dependency not registered' };
  }
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
    return { action: 'skipped', original, next: null, warning: 'profile package.json is not a JSON object; dependency not registered' };
  }
  const root = pkg as Record<string, unknown>;
  const rawDeps = root.dependencies;
  const deps = rawDeps !== null && typeof rawDeps === 'object' && !Array.isArray(rawDeps)
    ? rawDeps as Record<string, unknown>
    : {};
  const current = deps[BRIDGE_PACKAGE_NAME];
  if (current === want) return { action: 'unchanged', original, next: null };
  // 只增删桥接自己的键，其余字段与顺序原样保留（JSON.stringify 保序）
  const nextDeps: Record<string, unknown> = { ...deps, [BRIDGE_PACKAGE_NAME]: want };
  const nextPkg: Record<string, unknown> = { ...root, dependencies: nextDeps };
  return {
    action: current === undefined ? 'added' : 'updated',
    original,
    next: `${JSON.stringify(nextPkg, null, 2)}\n`,
  };
}

/**
 * 卸载时移除本插件的 file: 依赖声明。
 * 只删「同名且是 file: 声明」的键：用户手写的 ^0.3.34 之类声明不动（那不是本插件装的）。
 * 尽力而为：manifest 不可写不应阻断 patch/目录清理。
 */
function removeDependency(pkgPath: string, fs: InstallerFs): void {
  if (!fs.exists(pkgPath)) return;
  try {
    const pkg = JSON.parse(fs.readFile(pkgPath));
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) return;
    const deps = (pkg as Record<string, unknown>).dependencies;
    if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) return;
    const dict = deps as Record<string, unknown>;
    const current = dict[BRIDGE_PACKAGE_NAME];
    if (typeof current !== 'string' || !current.startsWith('file:')) return;
    delete dict[BRIDGE_PACKAGE_NAME];
    fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  } catch {
    /* 忽略：卸载失败不影响 DSH 启动 */
  }
}

// ——————————————————————————————————————————————————————————————
// ④ 安装主流程（事务化）+ 卸载
// ——————————————————————————————————————————————————————————————

/**
 * 幂等安装桥接包（全部目标目录：primary + secondary + 可选 npm 全局位置）：
 * - profile 缺失 → degraded；
 * - 随包源文件不可读 → degraded（fail-closed，绝不按已安装放行）；
 * - 「活动条目在 + 三文件一致 + 依赖正确」→ ok（不做任何写操作，完全幂等）；
 * - 条目被注释/缺失 → 就地恢复或写入活动块；
 * - 任一目标不可用 → 删掉后重装该目标；
 * - 依赖未登记/指向错误 → 写入 file: 声明（不动 dsh.profile.bundles）；
 * - 任一写操作失败 → 回滚 patch/manifest/已复制目录（包仍不可用时连注册一并撤掉），返回 degraded；
 * - 发生注册或包变更 → pending-restart（运行中的 dsh 进程仍持有旧 BOOT 图）。
 */
export function installBridge(opts: BridgeInstallOptions): BridgeInstallResult {
  const profileDir = detectProfileDir(opts.dshHome, opts.fs);
  if (profileDir === null) {
    return { status: 'degraded', reason: 'web profile not found' };
  }
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const pkgPath = join(profileDir, 'package.json');
  const targets = bridgeTargetDirs(profileDir, opts.npmGlobalNodeModules);
  // primary 路径保持兼容语义（BridgeInstallResult.bridgeDir）
  const bridgeDir = targets[0];
  const warnings: string[] = [];

  // 随包源：读不到就直接 degraded（fail-closed）
  const source = readBridgeSource(opts.bridgeSourceDir, opts.fs);
  if ('error' in source) {
    return { status: 'degraded', reason: source.error, profileDir, bridgeDir };
  }

  // 读取现有 patch（不存在视为空，避免真实环境首次运行时 readFile 抛错）
  const patchExisted = opts.fs.exists(patchPath);
  const existingPatch = patchExisted ? opts.fs.readFile(patchPath) : '';
  // ① 注册状态：语义判定（注释里的标记 = 未注册）
  const registered = hasActiveBridgeEntry(existingPatch);
  // ② 各目标可用性（三文件字节一致）
  const unusableTargets = targets.filter((t) => !isBridgeUsable(t, opts.fs, source));
  // ③ 依赖登记
  const dep = planDependency(pkgPath, opts.fs, opts.bridgeSourceDir);
  if (dep.warning !== undefined) warnings.push(dep.warning);

  const needsRegistration = !registered;
  const needsRepair = unusableTargets.length > 0;
  const needsDependency = dep.action === 'added' || dep.action === 'updated';

  if (!needsRegistration && !needsRepair && !needsDependency) {
    // 完全幂等：不写任何文件（保留用户其它自定义）
    return {
      status: 'ok',
      profileDir,
      bridgeDir,
      registration: 'active',
      dependency: dep.action === 'skipped' ? 'skipped' : 'unchanged',
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  // —— 事务：patch / profile manifest / 各目标目录要么全成、要么回滚 ——
  // 原 patch 原文（含「注释块」形态）用于回滚：安装前存在的文件恢复原文，不存在则删掉。
  const patchBefore: string | null = patchExisted ? existingPatch : null;
  const repairedTargets: string[] = [];
  let registration: BridgeRegistration | undefined;
  let wroteManifest = false;

  try {
    if (needsRegistration) {
      const built = buildRegisteredPatch(existingPatch);
      opts.fs.writeFile(patchPath, built.content);
      registration = built.kind;
    }
    if (needsDependency && dep.next !== null) {
      opts.fs.writeFile(pkgPath, dep.next);
      wroteManifest = true;
    }
    for (const t of unusableTargets) {
      // 坏包（或缺失）先删除再复制：保证「半装目录」被刷成完整副本，而不是叠加残留文件
      if (opts.fs.exists(t)) opts.fs.rmDir(t);
      copyBridgeDir(opts, t);
      repairedTargets.push(t);
    }
  } catch (e) {
    // 回滚：还原 patch 与 manifest，清理本次复制/修复过的目录
    if (needsRegistration) restoreFile(opts.fs, patchPath, patchBefore);
    if (wroteManifest && dep.original !== null) {
      try { opts.fs.writeFile(pkgPath, dep.original); } catch { /* 回滚尽力而为 */ }
    }
    for (const t of repairedTargets) {
      try { opts.fs.rmDir(t); } catch { /* 清理尽力而为 */ }
    }
    // 包仍不可用（修复失败）时连注册一并撤掉：宁可「无条目」也不要「有条目但包不可用」
    // （后者会让 dsh 启动期解析失败，故障面比桥接失效大得多）
    if (needsRepair) {
      try { removeRegistration(opts.fs, patchPath); } catch { /* 尽力而为 */ }
    }
    return {
      status: 'degraded',
      reason: `install failed: ${errMsg(e)}`,
      profileDir,
      bridgeDir,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  // 注册或包变更必须重启 dsh 子进程才生效；仅 manifest 变更不需要（运行中进程已加载包）
  const needsRestart = needsRegistration || needsRepair;
  return {
    status: needsRestart ? 'pending-restart' : 'ok',
    profileDir,
    bridgeDir,
    registration: registration ?? 'active',
    dependency: dep.action,
    repairedTargets: repairedTargets.length > 0 ? repairedTargets : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

/** 提取 Error 的 message（未知抛出物兜底为字符串化） */
function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 还原文件：原本存在则写回原文，原本不存在则删除（无 removeFile 时写空串兜底） */
function restoreFile(fs: InstallerFs, p: string, original: string | null): void {
  try {
    if (original !== null) {
      fs.writeFile(p, original);
    } else if (fs.removeFile) {
      fs.removeFile(p);
    } else {
      fs.writeFile(p, '');
    }
  } catch {
    /* 回滚尽力而为：报告 degraded 由调用方处理 */
  }
}

/** 删掉 patch 里的活动桥接块（回滚用）；仅当块标记活动时动手 */
function removeRegistration(fs: InstallerFs, patchPath: string): void {
  if (!fs.exists(patchPath)) return;
  const patch = fs.readFile(patchPath);
  const block = findBridgeBlock(patch);
  if (block === null || !block.active) return;
  const lines = patch.split('\n');
  const restored = [...lines.slice(0, block.startLine), ...lines.slice(block.endLine + 1)].join('\n');
  if (block.wasEmptyArray) {
    fs.writeFile(patchPath, `${restored}[]\n`);
    return;
  }
  const normalized = restored.trim();
  fs.writeFile(patchPath, normalized === '' ? '[]\n' : `${normalized}\n`);
}

/** 卸载：删除带活动标记的 insert: 条目段（其余内容原样保留）+ 依赖声明 + 桥接目录 */
export function uninstallBridge(opts: BridgeInstallOptions): void {
  const profileDir = detectProfileDir(opts.dshHome, opts.fs);
  if (profileDir === null) return;
  const patchPath = join(profileDir, 'cordis.patch.yml');
  const block = opts.fs.exists(patchPath) ? findBridgeBlock(opts.fs.readFile(patchPath)) : null;
  // 只删「活动」块：被注释的块从未注册，卸载时去改用户的注释内容没有收益、只有误伤风险。
  if (block !== null && block.active) {
    const patch = opts.fs.readFile(patchPath);
    const lines = patch.split('\n');
    const restored = [...lines.slice(0, block.startLine), ...lines.slice(block.endLine + 1)].join('\n');
    if (block.wasEmptyArray) {
      // 空数组改写分支：restored 即安装前的注释头，补回 []\n 实现字节级还原
      opts.fs.writeFile(patchPath, `${restored}[]\n`);
    } else {
      // 用户内容分支：归一化（去掉因追加/删除引入的多余空行与尾随空白）
      const normalized = restored.trim();
      opts.fs.writeFile(patchPath, normalized === '' ? '[]\n' : `${normalized}\n`);
    }
  }
  // 依赖声明：只删本插件写下的 file: 声明（防 prune 的登记，卸载时应一并撤销）
  removeDependency(join(profileDir, 'package.json'), opts.fs);
  const targets = bridgeTargetDirs(profileDir, opts.npmGlobalNodeModules);
  // 全部目标目录删除均为尽力而为：权限锁死等场景下 rmDir 可能抛错，
  // 卸载的核心是回滚 patch 条目（保证 DSH 可干净启动），目录删除失败不应中断卸载。
  for (const dir of targets) {
    if (opts.fs.exists(dir)) {
      try {
        opts.fs.rmDir(dir);
      } catch {
        // 忽略：目录残留不影响 DSH 启动，用户可后续手工清理
      }
    }
  }
}

/**
 * 生产侧 Node fs 适配：把 node:fs 同步 API 封装为 InstallerFs 子集。
 * copyDir 用 fs.cpSync(src, dest, { recursive: true }) 递归复制。
 * 供 Task 7 装配时注入到 installBridge/uninstallBridge。
 */
export function createNodeFs(): InstallerFs {
  return {
    exists: (p) => nodeFs.existsSync(p),
    readFile: (p) => nodeFs.readFileSync(p, 'utf8'),
    writeFile: (p, content) => nodeFs.writeFileSync(p, content, 'utf8'),
    mkdir: (p) => nodeFs.mkdirSync(p, { recursive: true }),
    copyDir: (src, dest) => nodeFs.cpSync(src, dest, { recursive: true }),
    rmDir: (p) => nodeFs.rmSync(p, { recursive: true, force: true }),
    readdir: (p) => nodeFs.readdirSync(p),
    removeFile: (p) => nodeFs.rmSync(p, { force: true }),
  };
}

/**
 * 生成「已注册」的 patch 内容。
 * - 存在标记块但块整体/部分被注释 → **就地恢复**为活动块（不追加第二个块，
 *   避免同一文件出现「一活一注释」的重复条目，也让卸载可字节级还原）；
 * - 无标记块 → 顶层空数组则改写为块序列（保留注释头），否则去尾随空白后追加。
 */
function buildRegisteredPatch(existing: string): { content: string; kind: 'restored' | 'added' } {
  const block = findBridgeBlock(existing);
  if (block !== null) {
    const lines = existing.split('\n');
    const entry = buildPatchEntry(block.wasEmptyArray ? BRIDGE_BEGIN_MARK_WAS_EMPTY : BRIDGE_BEGIN_MARK).split('\n');
    const content = [
      ...lines.slice(0, block.startLine),
      ...entry,
      ...lines.slice(block.endLine + 1),
    ].join('\n');
    return { content, kind: 'restored' };
  }
  if (isTopLevelEmptyArray(existing)) {
    // 顶层空数组（[] / 空文件 / 注释+[] 的默认模板）：
    // 1) 提取 [] 之前的注释头 head（原样保留全部注释行与空行）；
    // 2) 写入 head + 块序列条目，begin 标记携带 was-empty-array 元数据，
    //    供卸载时字节级还原为「head + []\n」。
    const head = findEmptyArrayHead(existing);
    return { content: `${head}${buildPatchEntry(BRIDGE_BEGIN_MARK_WAS_EMPTY)}\n`, kind: 'added' };
  }
  // 已有用户内容：去尾随空白后追加，中间留一空行，绝不覆盖用户内容
  return { content: `${existing.trimEnd()}\n\n${buildPatchEntry(BRIDGE_BEGIN_MARK)}\n`, kind: 'added' };
}

/**
 * 组装桥接条目段：begin 标记行 + insert: 包裹 + end 标记行（顶层块序列，可合法存在）。
 * beginMark 由调用方决定——空数组改写分支用带 was-empty-array 元数据的变体，
 * 用户内容追加/恢复分支用普通 BRIDGE_BEGIN_MARK。
 */
function buildPatchEntry(beginMark: string): string {
  return [
    beginMark,
    '- insert:',
    `    - id: ${BRIDGE_PACKAGE_NAME}`,
    `      name: ${BRIDGE_PACKAGE_NAME}`,
    BRIDGE_END_MARK,
  ].join('\n');
}

/**
 * 判定 cordis.patch.yml 的顶层是否为「流式空数组 []」。
 *
 * 规则：去掉注释行与空行后：
 * - 剩余有效行为空，且原文 trim 后为空 → 空文件，视为空数组；
 * - 剩余有效行只有一行且为 `[]` → 顶层空数组（含「注释 + []」的默认模板）；
 * - 其余（含只有注释、或已有块序列条目）→ 不是空数组。
 *
 * 注意「只有注释」必须走追加分支而非改写分支：注释可能是用户自己的内容
 * （见 uninstall 用例 `# 用户自己的内容`），改写会覆盖它。
 */
function isTopLevelEmptyArray(content: string): boolean {
  const meaningful = content
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  if (meaningful.length === 0) {
    // 无任何有效行：只有「真正空文件」才视为空数组；只有注释视为用户内容
    return content.trim() === '';
  }
  return meaningful.length === 1 && meaningful[0] === '[]';
}

/**
 * 提取「顶层空数组」文件中 `[]` 这一行之前的注释头（含全部注释行与空行），原样保留。
 * 仅在 isTopLevelEmptyArray 判定为真时调用；逐行定位顶层 `[]` 所在行，
 * 返回其之前的原始子串（不 trim、不改写），供卸载时字节级还原。
 */
function findEmptyArrayHead(content: string): string {
  let pos = 0;
  for (const line of content.split('\n')) {
    if (line.trim() === '[]') {
      // 找到顶层 [] 行：其之前的内容（注释头 + 空行）即 head
      return content.slice(0, pos);
    }
    pos += line.length + 1; // +1 为换行符
  }
  return ''; // 防御分支：调用前已用 isTopLevelEmptyArray 判定，不会走到这里
}

/**
 * 复制桥接目录：目标目录的父级（node_modules，primary/secondary）或 npm 全局目录缺失则先创建，
 * 再递归复制 source → bridgeDir。
 * 生产侧 copyDir 用 fs.cpSync recursive，会同时创建目标目录与其父级。
 * 复制可能抛错（磁盘满/权限），由调用方负责回滚 patch。
 *
 * @param bridgeDir 目标目录绝对路径（父级由 dirname 推导后确保存在）
 */
function copyBridgeDir(opts: BridgeInstallOptions, bridgeDir: string): void {
  const parentDir = dirname(bridgeDir);
  if (!opts.fs.exists(parentDir)) opts.fs.mkdir(parentDir);
  opts.fs.copyDir(opts.bridgeSourceDir, bridgeDir);
}
