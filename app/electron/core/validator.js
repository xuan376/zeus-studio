#!/usr/bin/env node
/**
 * validate.js — Zeus Studio app.json 校验器（纯 Node，零依赖）
 *
 * 用法:
 *   node validate.js <项目目录 | app.json 路径> [--json] [--rules <file>] [--devices <file>]
 *   node validate.js --list-rules
 *
 * 设计:
 *   - 规则全部来自 validate-rules.json（数据驱动）；本文件只实现「检查原语」
 *     （required / type）和 20 个命名 handler。新增/调整规则优先改 JSON。
 *   - 设备表来自 devices.json（由 build-devices.js 从官方 device-list 快照生成）。
 *   - 退出码: 0 = 无 error（可有 warn/info）; 1 = 存在 error; 2 = 用法/IO 错误。
 *
 * 依赖: 仅 Node 内置模块 fs / path / process。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const TOOL = 'zeus-studio-validate';
const VERSION = '1.0.0';
const __dirnameSafe = __dirname;

const DEFAULT_RULES = path.join(__dirnameSafe, '..', 'data', 'validate-rules.json');
const DEFAULT_DEVICES = path.join(__dirnameSafe, '..', 'data', 'devices.json');
const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 };
const VALID_ST = ['r', 's', 'b'];
const ST_TO_SHAPE = { r: 'round', s: 'square', b: 'band' };
const SHAPE_TEXT = { r: '圆屏', s: '方屏', b: '手环条状屏' };
const SHAPE_CN = { round: '圆形', square: '方形', band: '带状' };

// ───────────────────────── 小工具 ─────────────────────────

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function hasOwn(o, k) {
  return isPlainObject(o) && Object.prototype.hasOwnProperty.call(o, k);
}
function fmt(tpl, vars) {
  return String(tpl == null ? '' : tpl).replace(/\{(\w+)\}/g, (m, k) =>
    vars && Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m
  );
}
function list(items, max = 5) {
  const a = (items || []).map(String);
  if (a.length <= max) return a.join('、');
  return a.slice(0, max).join('、') + ' 等 ' + a.length + ' 个';
}
function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}
function normAppPath(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\.\//, '');
}

/** 版本号比较：x.y 或 x.y.z；返回 -1 / 0 / 1；无法解析返回 null */
function compareVersion(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10));
  const pb = String(b).split('.').map((n) => parseInt(n, 10));
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return null;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 按点路径展开（支持 * 通配对象 key 与数组下标）；返回 [{path, value}] */
function expandPaths(root, pathStr) {
  const segs = String(pathStr).split('.');
  const out = [];
  (function rec(node, i, concrete) {
    if (i === segs.length) {
      out.push({ path: concrete.join('.'), value: node });
      return;
    }
    const seg = segs[i];
    if (seg === '*') {
      if (Array.isArray(node)) {
        node.forEach((v, idx) => rec(v, i + 1, concrete.concat(String(idx))));
      } else if (isPlainObject(node)) {
        for (const k of Object.keys(node)) rec(node[k], i + 1, concrete.concat(k));
      }
      return;
    }
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(node, seg)) {
      rec(node[seg], i + 1, concrete.concat(seg));
    }
  })(root, 0, []);
  return out;
}

// ───────────────────────── 加载输入 ─────────────────────────

function loadRules(file) {
  const p = file || DEFAULT_RULES;
  const json = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!json || !Array.isArray(json.rules)) {
    throw new Error(`规则文件格式错误（缺少 rules 数组）: ${p}`);
  }
  return { file: p, data: json };
}

function loadDevices(file) {
  const p = file || DEFAULT_DEVICES;
  const json = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!json || !Array.isArray(json.devices)) {
    throw new Error(`设备表格式错误（缺少 devices 数组）: ${p}`);
  }
  const bySource = new Map();
  const byName = new Map();
  for (const d of json.devices) {
    byName.set(d.name, d);
    for (const s of d.deviceSources || []) {
      bySource.set(s.id, { device: d, cn: !!s.cn, id: s.id });
    }
  }
  return { file: p, data: json, devices: json.devices, bySource, byName };
}

function resolveInput(inputPath) {
  if (!inputPath) throw new Error('缺少输入路径');
  const abs = path.resolve(process.cwd(), inputPath);
  if (!fs.existsSync(abs)) throw new Error(`输入路径不存在: ${abs}`);
  const st = fs.statSync(abs);
  let appJsonPath;
  let projectDir;
  if (st.isDirectory()) {
    projectDir = abs;
    appJsonPath = path.join(abs, 'app.json');
    if (!fs.existsSync(appJsonPath)) {
      throw new Error(`目录下没有 app.json: ${appJsonPath}`);
    }
  } else {
    appJsonPath = abs;
    projectDir = path.dirname(abs);
  }
  return { appJsonPath, projectDir };
}

// ───────────────────────── 上下文构造 ─────────────────────────

function makeContext({ appJson, appJsonPath, projectDir, rules, devices, options }) {
  const ctx = {
    appJson,
    appJsonPath,
    projectDir,
    rules: rules.data,
    devices,
    options: options || {},
    targets: [],
    cfgVersion: null,
    isV2: false,
    isV3: false,
    findings: [],
  };
  if (isPlainObject(appJson)) {
    if (isPlainObject(appJson.targets)) {
      ctx.targets = Object.keys(appJson.targets).map((name) => ({ name, value: appJson.targets[name] }));
    }
    if (typeof appJson.configVersion === 'string') {
      ctx.cfgVersion = appJson.configVersion.toLowerCase();
      ctx.isV2 = ctx.cfgVersion === 'v2';
      // 未知/非法 configVersion 由 R002 报告；其余按当前 v3 规范继续校验（避免非法版本号让后续规则全部静默）
      ctx.isV3 = !ctx.isV2;
    }
  }
  return ctx;
}

function addFinding(ctx, rule, key, vars, opts) {
  opts = opts || {};
  vars = vars || {};
  let message;
  let severity;
  if (key && rule.messages && hasOwn(rule.messages, key)) {
    message = fmt(rule.messages[key], vars);
    severity = (rule.severityByKey && rule.severityByKey[key]) || rule.severity;
  } else {
    message = fmt(opts.message || rule.message || rule.title, vars);
    severity = rule.severity;
  }
  if (opts.severity) severity = opts.severity;
  let fix = rule.fix || '';
  if (key && rule.fixByKey && hasOwn(rule.fixByKey, key)) fix = fmt(rule.fixByKey[key], vars);
  else fix = fmt(fix, vars);
  const finding = {
    rulesId: rule.rulesId,
    title: rule.title,
    severity,
    category: rule.category || null,
    message,
    path: opts.path || null,
    fix,
    specRef: rule.specRef || null,
  };
  ctx.findings.push(finding);
  return finding;
}

// ───────────────────────── 项目文件辅助 ─────────────────────────

const SKIP_DIRS = new Set([
  'node_modules', 'dist', '.git', 'build', 'assets', '.zeus', '.idea', '.vscode',
  'coverage', '.hbuilderx', '.cache', 'logs', 'raw',
]);
const SOURCE_EXTS = new Set(['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs']);

function iterSourceFiles(ctx) {
  if (ctx._sourceFiles) return ctx._sourceFiles;
  const out = [];
  const seen = new Set();
  (function walk(dir) {
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
      } else if (e.isFile() && SOURCE_EXTS.has(path.extname(e.name).toLowerCase())) {
        out.push(full);
      }
    }
  })(ctx.projectDir);
  out.sort();
  ctx._sourceFiles = out;
  return out;
}

function readSource(ctx, file, cache) {
  cache = cache || (ctx._srcCache = ctx._srcCache || new Map());
  if (cache.has(file)) return cache.get(file);
  let text = '';
  try {
    const st = fs.statSync(file);
    if (st.size <= 2 * 1024 * 1024) text = fs.readFileSync(file, 'utf8');
  } catch {
    text = '';
  }
  cache.set(file, text);
  return text;
}

function resolveProjectFile(ctx, rawPath, extensions, indexNames) {
  const raw = normAppPath(rawPath);
  const base = path.resolve(ctx.projectDir, raw);
  const tried = [];
  const cands = [];
  if (extensions.some((ext) => base.endsWith(ext))) cands.push(base);
  for (const ext of extensions) cands.push(base + ext);
  for (const idx of indexNames || []) cands.push(path.join(base, idx));
  for (const c of cands) {
    const rel = toPosix(path.relative(ctx.projectDir, c));
    tried.push(rel);
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return { ok: true, file: c, tried };
    } catch {
      /* ignore */
    }
  }
  return { ok: false, tried };
}

function sourceBaseName(file) {
  const base = path.basename(file);
  return base.replace(/\.(js|ts|jsx|tsx|mjs|cjs)$/i, '');
}

/** 从 target 的 platforms 推导屏幕限定符（config-qualifier）：sr 在前、st 在后，'-' 连接 */
function targetQualifiers(target) {
  const out = [];
  const platforms = Array.isArray(target && target.platforms) ? target.platforms : [];
  for (const p of platforms) {
    if (!isPlainObject(p)) continue;
    const st = VALID_ST.includes(p.st) ? p.st : null;
    const srOk = typeof p.sr === 'string' && /^w\d+$/.test(p.sr) ? p.sr : null;
    if (st && srOk) out.push(srOk + '-' + st);
    else if (st) out.push(st);
    else if (srOk) out.push(srOk);
  }
  return Array.from(new Set(out));
}

function deviceShapeQualifier(device) {
  if (!device) return null;
  return { round: 'r', square: 's', band: 'b' }[device.shape] || null;
}

/** 解析单个 platform → {explicit, device, cn, screenDevices} */
function resolvePlatform(ctx, p) {
  const out = { explicit: false, device: null, cn: false, sourceId: null, screenDevices: [] };
  if (!isPlainObject(p)) return out;
  if (hasOwn(p, 'deviceSource')) {
    const v = p.deviceSource;
    if (typeof v === 'number' && Number.isInteger(v)) {
      const hit = ctx.devices.bySource.get(v);
      if (hit) {
        out.explicit = true;
        out.sourceId = v;
        out.device = hit.device;
        out.cn = hit.cn;
      }
    }
  }
  if (out.device) return out;
  const st = VALID_ST.includes(p.st) ? p.st : null;
  const sr = typeof p.sr === 'string' && /^w\d+$/.test(p.sr) ? p.sr : null;
  if (st || sr) {
    const shape = st ? ST_TO_SHAPE[st] : null;
    out.screenDevices = ctx.devices.devices.filter((d) => {
      if (!d.zeppOS) return false;
      if (!d.resolution) return false;
      if (shape && d.shape !== shape) return false;
      if (sr && d.resolution.width !== Number(sr.slice(1))) return false;
      return true;
    });
  }
  return out;
}

function targetMatchedDevices(ctx, target) {
  /** 返回 { explicit: [device...], screen: [device...], all: [device...] }（仅 Zepp OS 设备） */
  const explicit = [];
  const screen = [];
  const platforms = Array.isArray(target && target.platforms) ? target.platforms : [];
  const seen = new Set();
  for (const p of platforms) {
    const r = resolvePlatform(ctx, p);
    if (r.device) {
      if (r.device.zeppOS && !seen.has('e' + r.device.name)) {
        seen.add('e' + r.device.name);
        explicit.push(r.device);
      }
    } else {
      for (const d of r.screenDevices) {
        if (!seen.has('s' + d.name)) {
          seen.add('s' + d.name);
          screen.push(d);
        }
      }
    }
  }
  return { explicit, screen, all: explicit.concat(screen) };
}

function assetTargetDirs(ctx, targetName) {
  const dir = path.join(ctx.projectDir, 'assets');
  if (!fs.existsSync(dir)) return [];
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  return names.filter((n) => n === targetName || n.startsWith(targetName + '.')).map((n) => path.join(dir, n));
}

// ───────────────────────── 检查原语 ─────────────────────────

function checkRequired(rule, ctx) {
  const fields = rule.check.fields || [];
  const allowEmpty = new Set(rule.check.allowEmpty || []);
  for (const f of fields) {
    if (f.path.includes('*')) {
      const m = f.path.match(/^targets\.\*\.(.+)$/);
      if (!m) continue;
      if (!isPlainObject(ctx.appJson.targets)) continue; // targets 缺失/类型错由根字段规则报告
      for (const t of ctx.targets) {
        const concrete = `targets.${t.name}.${m[1]}`;
        const segs = ['targets', t.name].concat(m[1].split('.'));
        let cur = ctx.appJson;
        let missingAt = -1;
        for (let i = 0; i < segs.length; i++) {
          const s = segs[i];
          if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, s)) cur = cur[s];
          else {
            missingAt = i;
            break;
          }
        }
        if (missingAt !== -1) {
          addFinding(ctx, rule, null, { field: concrete }, { path: concrete });
        } else if (cur === null || cur === undefined) {
          addFinding(ctx, rule, null, { field: concrete }, { path: concrete });
        }
      }
      continue;
    }
    const segs = f.path.split('.');
    let cur = ctx.appJson;
    let missingAt = -1;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, s)) cur = cur[s];
      else {
        missingAt = i;
        break;
      }
    }
    if (missingAt === -1) {
      const bad = cur === null || cur === undefined || (cur === '' && !allowEmpty.has(f.path));
      if (bad) addFinding(ctx, rule, null, { field: f.label || f.path }, { path: f.path });
    } else if (missingAt === segs.length - 1) {
      addFinding(ctx, rule, null, { field: f.label || f.path }, { path: f.path });
    }
    // 祖先缺失 → 让祖先自己的必填检查报告，避免级联噪声
  }
}

function matchesType(v, t) {
  if (t === 'object') return isPlainObject(v);
  if (t === 'array') return Array.isArray(v);
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (t === 'string') return typeof v === 'string';
  if (t === 'boolean') return typeof v === 'boolean';
  return true;
}

function checkType(rule, ctx) {
  for (const f of rule.check.fields || []) {
    for (const e of expandPaths(ctx.appJson, f.path)) {
      if (e.value === undefined) continue;
      if (matchesType(e.value, f.type)) continue;
      const actual = Array.isArray(e.value)
        ? 'array'
        : e.value === null
          ? 'null'
          : typeof e.value;
      const shown = typeof e.value === 'string' ? JSON.stringify(e.value) : JSON.stringify(e.value);
      addFinding(ctx, rule, 'wrongType', { path: e.path, expected: f.type, actual, value: shown }, { path: e.path });
    }
  }
}

// ───────────────────────── 语义 handler ─────────────────────────

const HANDLERS = {};

/** R002 configVersion */
HANDLERS.configVersion = (rule, ctx) => {
  if (!hasOwn(ctx.appJson, 'configVersion')) {
    addFinding(ctx, rule, 'missing', {}, { path: 'configVersion' });
    return;
  }
  const v = ctx.appJson.configVersion;
  if (typeof v !== 'string') {
    addFinding(ctx, rule, 'nonString', { value: JSON.stringify(v) }, { path: 'configVersion' });
    return;
  }
  const allowed = rule.check.allowed || ['v2', 'v3'];
  const deprecated = rule.check.deprecated || {};
  const lower = v.toLowerCase();
  if (allowed.includes(v)) return;
  if (hasOwn(deprecated, lower)) {
    addFinding(ctx, rule, 'deprecated', { value: v }, { path: 'configVersion' });
    return;
  }
  if (allowed.includes(lower)) {
    addFinding(ctx, rule, 'uppercase', { value: v }, { path: 'configVersion' });
    return;
  }
  addFinding(ctx, rule, 'invalid', { value: JSON.stringify(v) }, { path: 'configVersion' });
};

/** R003 appId */
HANDLERS.appId = (rule, ctx) => {
  const app = ctx.appJson.app;
  if (!isPlainObject(app) || !hasOwn(app, 'appId')) return;
  const v = app.appId;
  const min = rule.check.min == null ? 1 : rule.check.min;
  const max = rule.check.max == null ? Number.MAX_SAFE_INTEGER : rule.check.max;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    const key = v === 0 ? 'zero' : 'invalid';
    addFinding(ctx, rule, key, { value: JSON.stringify(v) }, { path: 'app.appId' });
  }
};

/** R004 / R015 appType 与 module */
HANDLERS.appTypeModule = (rule, ctx) => {
  const mode = rule.check.mode || 'contradiction';
  if (mode === 'mutex') {
    for (const t of ctx.targets) {
      const mod = t.value && t.value.module;
      if (!isPlainObject(mod)) continue;
      if (hasOwn(mod, 'page') && hasOwn(mod, 'shortcut')) {
        addFinding(ctx, rule, 'both', { target: t.name }, { path: `targets.${t.name}.module` });
      }
    }
    return;
  }
  const app = ctx.appJson.app;
  if (!isPlainObject(app)) return;
  const appType = app.appType;
  const valid = rule.check.validAppTypes || ['app', 'watchface'];
  if (typeof appType !== 'string' || !valid.includes(appType)) {
    if (appType !== undefined) addFinding(ctx, rule, 'invalidAppType', { value: JSON.stringify(appType) }, { path: 'app.appType' });
    return;
  }
  for (const t of ctx.targets) {
    const mod = t.value && t.value.module;
    if (!isPlainObject(mod)) continue;
    if (!Object.keys(mod).length) continue; // 空 module 由 R025 报告，避免重复
    const hasPage = hasOwn(mod, 'page');
    const hasShortcut = hasOwn(mod, 'shortcut');
    const hasWatchface = hasOwn(mod, 'watchface');
    if (appType === 'app') {
      if (!hasPage && !hasShortcut) {
        addFinding(ctx, rule, 'appNoEntry', { target: t.name }, { path: `targets.${t.name}.module` });
      }
      if (hasWatchface) {
        addFinding(ctx, rule, 'appHasWatchface', { target: t.name }, { path: `targets.${t.name}.module.watchface` });
      }
    } else if (appType === 'watchface') {
      if (!hasWatchface || !isPlainObject(mod.watchface)) {
        addFinding(ctx, rule, 'watchfaceNoModule', { target: t.name }, { path: `targets.${t.name}.module` });
      }
      const unexpected = ['page', 'shortcut', 'app-widget', 'secondary-widget'].filter((k) => hasOwn(mod, k));
      if (unexpected.length) {
        addFinding(ctx, rule, 'watchfaceHasPage', { target: t.name, modules: unexpected.join(' / ') }, { path: `targets.${t.name}.module` });
      }
    }
  }
};

/** R005 targets 键名与 assets 目录 */
HANDLERS.assetsTargets = (rule, ctx) => {
  if (!ctx.targets.length) return;
  const assetsDir = path.join(ctx.projectDir, ctx.options.assetsDir || rule.check.assetsDir || 'assets');
  let names = [];
  if (!fs.existsSync(assetsDir)) {
    addFinding(ctx, rule, 'noAssetsDir', { dir: 'assets' }, { path: 'assets' });
    return;
  }
  let st;
  try {
    st = fs.statSync(assetsDir);
  } catch {
    addFinding(ctx, rule, 'noAssetsDir', { dir: 'assets' }, { path: 'assets' });
    return;
  }
  if (!st.isDirectory()) {
    addFinding(ctx, rule, 'assetsNotDir', {}, { path: 'assets' });
    return;
  }
  try {
    names = fs.readdirSync(assetsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    names = [];
  }
  const targetNames = ctx.targets.map((t) => t.name);
  const matchedDirs = new Set();

  for (const t of ctx.targets) {
    if (!isPlainObject(t.value)) continue;
    if (!ctx.isV3) {
      // v2：assets/<target> 精确同名
      if (names.includes(t.name)) matchedDirs.add(t.name);
      else addFinding(ctx, rule, 'missingV2', { target: t.name }, { path: `targets.${t.name}` });
      continue;
    }
    // 表盘是「单入口」应用：官方 watchface 模板（config-version-v3/v1/watchface/timer）为
    // appType=watchface + platform {st:'r'}/{st:'s'}，但资源目录是 assets/<target>/（旧式），
    // 不按 v3 屏幕适配的 assets/<target>.<st> 约束；仅要求 assets/<target> 或 assets/<target>.<任意> 存在。
    if (isPlainObject(ctx.appJson.app) && ctx.appJson.app.appType === 'watchface') {
      const matching = names.filter((n) => n === t.name || n.startsWith(t.name + '.'));
      if (matching.length) matching.forEach((n) => matchedDirs.add(n));
      else addFinding(ctx, rule, 'missingV3', {
        target: t.name,
        available: names.length ? list(names, 8) : '（assets 下没有子目录）',
      }, { path: `targets.${t.name}` });
      continue;
    }
    // v3：assets/<target>.<qualifier>；deviceSource-only 平台兼容 assets/<target> 或 assets/<target>.<shape>
    const qualifiers = targetQualifiers(t.value);
    const platforms = Array.isArray(t.value.platforms) ? t.value.platforms : [];
    const shapeQualifiers = [];
    let hasScreenPlatform = false;
    for (const p of platforms) {
      if (!isPlainObject(p)) continue;
      const hasStSr = VALID_ST.includes(p.st) || (typeof p.sr === 'string' && /^w\d+$/.test(p.sr));
      if (hasStSr) hasScreenPlatform = true;
      else {
        const r = resolvePlatform(ctx, p);
        const q = deviceShapeQualifier(r.device);
        if (q) shapeQualifiers.push(q);
      }
    }
    const matching = names.filter((n) => n === t.name || n.startsWith(t.name + '.'));
    if (!matching.length) {
      addFinding(ctx, rule, 'missingV3', {
        target: t.name,
        available: names.length ? list(names, 8) : '（assets 下没有子目录）',
      }, { path: `targets.${t.name}` });
      continue;
    }
    matching.forEach((n) => matchedDirs.add(n));
    // 1) st/sr 推导的限定符必须有对应目录
    for (const q of qualifiers) {
      if (!names.includes(t.name + '.' + q)) {
        addFinding(ctx, rule, 'missingQualifier', { target: t.name, qualifier: q }, { path: `targets.${t.name}` });
      }
    }
    // 2) 仅 deviceSource 的平台：接受 <target>.<shape> 或 <target>
    for (const q of Array.from(new Set(shapeQualifiers))) {
      if (!names.includes(t.name + '.' + q) && !names.includes(t.name)) {
        addFinding(ctx, rule, 'missingQualifier', { target: t.name, qualifier: q }, { path: `targets.${t.name}` });
      }
    }
    if (!hasScreenPlatform && !shapeQualifiers.length && !matching.length) {
      addFinding(ctx, rule, 'missingQualifier', { target: t.name, qualifier: 'r/s/b' }, { path: `targets.${t.name}` });
    }
  }
  // 多余目录（不对应任何 target 前缀）
  for (const n of names) {
    if (matchedDirs.has(n)) continue;
    const belongs = targetNames.some((tn) => n === tn || n.startsWith(tn + '.'));
    if (!belongs) {
      addFinding(ctx, rule, 'extra', { dir: n, target: targetNames.join(', ') }, { path: toPosix(path.relative(ctx.projectDir, path.join(assetsDir, n))) });
    }
  }
};

/** R006 / R017 / R027 platforms */
HANDLERS.platforms = (rule, ctx) => {
  const mode = rule.check.mode || 'source';
  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target)) continue;
    const platforms = target.platforms;
    if (!Array.isArray(platforms)) continue;
    if (mode === 'source') {
      platforms.forEach((p, index) => {
        const pth = `targets.${t.name}.platforms[${index}]`;
        if (!isPlainObject(p)) {
          addFinding(ctx, rule, 'notObject', { target: t.name, index, value: JSON.stringify(p) }, { path: pth });
          return;
        }
        const hasSource = hasOwn(p, 'deviceSource');
        const hasSt = hasOwn(p, 'st');
        const hasSr = hasOwn(p, 'sr');
        if (!hasSource) {
          if (ctx.isV2) {
            // v2 必须有 deviceSource；写了 st/sr 由 R018 报告 v2StSr，这里只报「都没写」
            if (!hasSt && !hasSr) addFinding(ctx, rule, 'v2Required', { target: t.name, index }, { path: pth });
          } else if (ctx.isV3) {
            if (!hasSt && !hasSr) addFinding(ctx, rule, 'noLocator', { target: t.name, index }, { path: pth });
          } else if (!hasSt && !hasSr) {
            addFinding(ctx, rule, 'v2Required', { target: t.name, index }, { path: pth });
          }
          return;
        }
        const v = p.deviceSource;
        if (typeof v !== 'number' || !Number.isInteger(v)) {
          addFinding(ctx, rule, 'notInteger', { index, value: JSON.stringify(v) }, { path: pth + '.deviceSource' });
          return;
        }
        const hit = ctx.devices.bySource.get(v);
        if (!hit) {
          addFinding(ctx, rule, 'unknown', {
            value: v,
            deviceCount: ctx.devices.devices.length,
            sourceCount: ctx.devices.bySource.size,
          }, { path: pth + '.deviceSource' });
          return;
        }
        if (!hit.device.zeppOS) {
          addFinding(ctx, rule, 'nonZepp', { value: v, name: hit.device.name }, { path: pth + '.deviceSource' });
        }
      });
    } else if (mode === 'screen') {
      platforms.forEach((p, index) => {
        if (!isPlainObject(p)) return;
        const pth = `targets.${t.name}.platforms[${index}]`;
        const stValues = rule.check.stValues || VALID_ST;
        const srPattern = rule.check.srPattern || '^w\\d+$';
        const hasSt = hasOwn(p, 'st');
        const hasSr = hasOwn(p, 'sr');
        let stOk = false;
        let srOk = false;
        if (hasSt) {
          if (!stValues.includes(p.st)) {
            addFinding(ctx, rule, 'badSt', { index, value: JSON.stringify(p.st) }, { path: pth + '.st' });
          } else stOk = true;
        }
        if (hasSr) {
          if (typeof p.sr !== 'string' || !new RegExp(srPattern).test(p.sr)) {
            addFinding(ctx, rule, 'badSr', { index, value: JSON.stringify(p.sr) }, { path: pth + '.sr' });
          } else srOk = true;
        }
        // deviceSource 形状与 st 冲突
        if (hasOwn(p, 'deviceSource')) {
          const r = resolvePlatform(ctx, p);
          if (r.device && stOk && r.device.shape !== ST_TO_SHAPE[p.st]) {
            addFinding(ctx, rule, 'shapeConflict', {
              target: t.name,
              index,
              value: r.sourceId,
              name: r.device.name,
              shape: SHAPE_CN[r.device.shape] || r.device.shape,
              st: p.st,
              stText: SHAPE_TEXT[p.st] || p.st,
            }, { path: pth });
          }
        }
        // 仅 st/sr（无可用 deviceSource）时检查是否有官方设备匹配
        if ((stOk || srOk) && !hasOwn(p, 'deviceSource')) {
          const shape = stOk ? ST_TO_SHAPE[p.st] : null;
          const matched = ctx.devices.devices.filter((d) => {
            if (!d.zeppOS || !d.resolution) return false;
            if (shape && d.shape !== shape) return false;
            if (srOk && d.resolution.width !== Number(p.sr.slice(1))) return false;
            return true;
          });
          if (!matched.length) {
            const label = [p.sr, p.st].filter(Boolean).join('-') || '(空)';
            addFinding(ctx, rule, 'noMatchingDevice', {
              target: t.name,
              label,
              st: stOk ? p.st : '-',
              sr: srOk ? p.sr : '-',
            }, { path: pth });
          }
        }
      });
    } else if (mode === 'duplicates') {
      const seenSources = new Map();
      const seenScreens = new Map();
      platforms.forEach((p, index) => {
        if (!isPlainObject(p)) return;
        const pth = `targets.${t.name}.platforms[${index}]`;
        if (hasOwn(p, 'deviceSource') && typeof p.deviceSource === 'number' && Number.isInteger(p.deviceSource)) {
          if (seenSources.has(p.deviceSource)) {
            addFinding(ctx, rule, 'dupSource', {
              target: t.name,
              value: p.deviceSource,
              index,
              firstIndex: seenSources.get(p.deviceSource),
            }, { path: pth });
          } else seenSources.set(p.deviceSource, index);
        }
        const st = VALID_ST.includes(p.st) ? p.st : null;
        const sr = typeof p.sr === 'string' && /^w\d+$/.test(p.sr) ? p.sr : null;
        if (st || sr) {
          // ★ 修复：带 deviceSource 的 platform 是「按设备定制」的条目，
          //   每个 deviceSource 本身不同（已在上面 dupSource 检查过），
          //   它们的 st/sr 相同是正常的（比如 28 款圆屏设备都是 st:r）。
          //   之前把 [sr, st] 当唯一键，导致按设备定制的配置被误报 27 条「重复」。
          //   → 只有「纯屏幕匹配（无 deviceSource）」的条目才按 st/sr 判重。
          const hasSource = hasOwn(p, 'deviceSource') && typeof p.deviceSource === 'number';
          if (!hasSource) {
            const label = [sr, st].filter(Boolean).join('-');
            if (seenScreens.has(label)) {
              addFinding(ctx, rule, 'dupScreen', {
                target: t.name,
                label,
                index,
                firstIndex: seenScreens.get(label),
              }, { path: pth });
            } else seenScreens.set(label, index);
          }
        }
      });
    }
  }
};

/** R007 / R020 designWidth */
HANDLERS.designWidth = (rule, ctx) => {
  const mode = rule.check.mode || 'required';
  if (mode === 'required') {
    for (const t of ctx.targets) {
      const target = t.value;
      if (!isPlainObject(target)) continue;
      const hasDw = hasOwn(target, 'designWidth');
      const dw = target.designWidth;
      if (hasDw) {
        if (typeof dw !== 'number') {
          addFinding(ctx, rule, 'notNumber', { target: t.name, value: JSON.stringify(dw) }, { path: `targets.${t.name}.designWidth` });
        } else if (!(dw > 0)) {
          addFinding(ctx, rule, 'nonPositive', { target: t.name, value: dw }, { path: `targets.${t.name}.designWidth` });
        }
      } else if (ctx.isV2) {
        addFinding(ctx, rule, 'v2Missing', { target: t.name }, { path: `targets.${t.name}.designWidth` });
      } else if (ctx.isV3) {
        const platforms = Array.isArray(target.platforms) ? target.platforms : [];
        const allHaveDw = platforms.length > 0 && platforms.every((p) => isPlainObject(p) && typeof p.dw === 'number' && p.dw > 0);
        if (allHaveDw) addFinding(ctx, rule, 'v3MissingHasDw', { target: t.name }, { path: `targets.${t.name}.designWidth` });
        else addFinding(ctx, rule, 'v3MissingNoDw', { target: t.name }, { path: `targets.${t.name}.designWidth` });
      }
      // platforms[].dw 数值校验（v3 模板写法，依据官方模板推断）
      const platforms = Array.isArray(target.platforms) ? target.platforms : [];
      platforms.forEach((p, index) => {
        if (isPlainObject(p) && hasOwn(p, 'dw')) {
          if (typeof p.dw !== 'number' || !(p.dw > 0)) {
            addFinding(ctx, rule, 'dwNonPositive', { target: t.name, index, value: JSON.stringify(p.dw) }, { path: `targets.${t.name}.platforms[${index}].dw` });
          }
        }
      });
    }
    return;
  }
  // mode === 'mismatch'
  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target)) continue;
    const platforms = Array.isArray(target.platforms) ? target.platforms : [];
    if (ctx.isV2) {
      const dw = target.designWidth;
      if (typeof dw !== 'number' || !(dw > 0)) continue;
      const widths = new Map(); // width -> [device names]
      for (const p of platforms) {
        const r = resolvePlatform(ctx, p);
        if (r.device && r.device.zeppOS && r.device.resolution) {
          const w = r.device.resolution.width;
          if (!widths.has(w)) widths.set(w, []);
          widths.get(w).push(r.device.name);
        }
      }
      if (!widths.size) continue;
      if (!widths.has(dw)) {
        const ws = Array.from(widths.keys()).sort((a, b) => a - b);
        const names = [];
        for (const w of ws) names.push.apply(names, widths.get(w));
        addFinding(ctx, rule, 'v2Mismatch', {
          target: t.name,
          designWidth: dw,
          widths: ws.join(' / '),
          devices: list(names, 4),
        }, { path: `targets.${t.name}.designWidth` });
      }
    } else if (ctx.isV3) {
      // 1) platform 级 dw：仅当能精确得知该平台屏幕宽度时比对
      platforms.forEach((p, index) => {
        if (!isPlainObject(p)) return;
        if (typeof p.dw !== 'number' || !(p.dw > 0)) return;
        let width = null;
        let why = '';
        if (hasOwn(p, 'deviceSource')) {
          const r = resolvePlatform(ctx, p);
          if (r.device && r.device.zeppOS && r.device.resolution) {
            width = r.device.resolution.width;
            why = r.device.name;
          }
        } else if (typeof p.sr === 'string' && /^w\d+$/.test(p.sr)) {
          width = Number(p.sr.slice(1));
          why = p.sr;
        }
        if (width != null && width !== p.dw) {
          addFinding(ctx, rule, 'v3DwMismatch', {
            target: t.name,
            label: [p.sr, p.st].filter(Boolean).join('-') || why,
            dw: p.dw,
            widths: String(width),
            devices: why,
          }, { path: `targets.${t.name}.platforms[${index}].dw` });
        }
      });
      // 2) target 级 designWidth：仅当所有 platform 都显式指定 deviceSource 时比对
      const dw = target.designWidth;
      if (typeof dw === 'number' && dw > 0 && platforms.length) {
        const allExplicit = platforms.every((p) => isPlainObject(p) && hasOwn(p, 'deviceSource'));
        if (allExplicit) {
          const widths = new Map();
          let ok = true;
          for (const p of platforms) {
            const r = resolvePlatform(ctx, p);
            if (!r.device || !r.device.zeppOS || !r.device.resolution) {
              ok = false;
              break;
            }
            const w = r.device.resolution.width;
            if (!widths.has(w)) widths.set(w, []);
            widths.get(w).push(r.device.name);
          }
          if (ok && widths.size && !widths.has(dw)) {
            const ws = Array.from(widths.keys()).sort((a, b) => a - b);
            const names = [];
            for (const w of ws) names.push.apply(names, widths.get(w));
            addFinding(ctx, rule, 'v3TargetMismatch', {
              target: t.name,
              designWidth: dw,
              widths: ws.join(' / '),
              devices: list(names, 4),
            }, { path: `targets.${t.name}.designWidth` });
          }
        }
      }
    }
  }
};

/** R008 minVersion vs 目标设备 API_LEVEL */
HANDLERS.apiLevel = (rule, ctx) => {
  const rt = ctx.appJson.runtime;
  if (!isPlainObject(rt) || !isPlainObject(rt.apiVersion)) return;
  const mv = rt.apiVersion.minVersion;
  if (typeof mv !== 'string') return;
  const pattern = new RegExp(rule.check.versionPattern || '^\\d+\\.\\d+(\\.\\d+)?$');
  if (!pattern.test(mv)) {
    addFinding(ctx, rule, 'badFormat', { value: JSON.stringify(mv) }, { path: 'runtime.apiVersion.minVersion' });
    return;
  }
  const v2Min = rule.check.v2ConfigMinApi || '2.0';
  if (ctx.isV2 && compareVersion(mv, v2Min) < 0) {
    addFinding(ctx, rule, 'v2TooLow', { minVersion: mv }, { path: 'runtime.apiVersion.minVersion' });
  }
  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target)) continue;
    const platforms = Array.isArray(target.platforms) ? target.platforms : [];
    const explicit = [];
    const seenExplicit = new Set();
    let hasScreenOnly = false;
    for (const p of platforms) {
      if (!isPlainObject(p)) continue;
      const r = resolvePlatform(ctx, p);
      if (r.device && r.device.zeppOS) {
        if (!seenExplicit.has(r.device.name)) {
          seenExplicit.add(r.device.name);
          explicit.push(r.device);
        }
      } else if (!hasOwn(p, 'deviceSource') && (VALID_ST.includes(p.st) || (typeof p.sr === 'string' && /^w\d+$/.test(p.sr)))) hasScreenOnly = true;
    }
    if (explicit.length) {
      const bad = [];
      for (const d of explicit) {
        if (!d.apiLevel || compareVersion(d.apiLevel, mv) < 0) bad.push(`${d.name}（API_LEVEL ${d.apiLevel || '无，Zepp OS 1.0'}）`);
      }
      if (bad.length) {
        addFinding(ctx, rule, 'incompatible', {
          target: t.name,
          count: bad.length,
          minVersion: mv,
          devices: list(bad, 5),
        }, { path: `targets.${t.name}.platforms` });
      }
    } else if (hasScreenOnly) {
      const m = targetMatchedDevices(ctx, target);
      const matched = m.screen;
      const excluded = matched.filter((d) => !d.apiLevel || compareVersion(d.apiLevel, mv) < 0);
      if (matched.length && excluded.length) {
        addFinding(ctx, rule, 'excludedOnScreen', {
          target: t.name,
          matched: matched.length,
          count: excluded.length,
          minVersion: mv,
          devices: list(excluded.map((d) => `${d.name}（${d.apiLevel || '1.0'}）`), 5),
        }, { path: `targets.${t.name}.platforms` });
      }
    }
  }
};

/** R009 permissions 权限码 */
HANDLERS.permissions = (rule, ctx) => {
  const perms = ctx.appJson.permissions;
  if (!Array.isArray(perms)) return;
  const known = new Set(rule.check.known || []);
  const prefixes = rule.check.knownPrefixes || [];
  const legacy = new Set(rule.check.legacy || []);
  const seen = new Map();
  perms.forEach((p, index) => {
    const pth = `permissions[${index}]`;
    if (typeof p !== 'string') {
      addFinding(ctx, rule, 'nonString', { index, value: JSON.stringify(p) }, { path: pth });
      return;
    }
    if (seen.has(p)) {
      addFinding(ctx, rule, 'duplicate', { code: p, index, firstIndex: seen.get(p) }, { path: pth });
      return;
    }
    seen.set(p, index);
    if (known.has(p) || prefixes.some((pre) => p.startsWith(pre))) return;
    if (legacy.has(p)) {
      addFinding(ctx, rule, 'legacy', { code: p }, { path: pth });
      return;
    }    addFinding(ctx, rule, 'unknown', { code: p, knownCount: known.size }, { path: pth });
  });
};

/** R010 defaultLanguage */
HANDLERS.defaultLanguage = (rule, ctx) => {
  const root = ctx.appJson;
  const has = hasOwn(root, 'defaultLanguage');
  const dl = root.defaultLanguage;
  if (!has) {
    addFinding(ctx, rule, 'missing', {}, { path: 'defaultLanguage' });
    return;
  }
  if (typeof dl !== 'string') {
    addFinding(ctx, rule, 'notString', { value: JSON.stringify(dl) }, { path: 'defaultLanguage' });
    return;
  }
  if (dl.trim() === '') {
    addFinding(ctx, rule, 'empty', {}, { path: 'defaultLanguage' });
    return;
  }
  if (!isPlainObject(root.i18n)) return;
  const keys = Object.keys(root.i18n);
  if (!keys.length) return;
  if (keys.includes(dl)) return;
  const ci = keys.find((k) => k.toLowerCase() === dl.toLowerCase());
  if (ci) {
    addFinding(ctx, rule, 'caseMismatch', { value: dl, matched: ci }, { path: 'defaultLanguage' });
    return;
  }
  addFinding(ctx, rule, 'notInI18n', { value: dl, keys: list(keys, 8) }, { path: 'defaultLanguage' });
};

/** R011 pages 文件存在 */
HANDLERS.pagesExist = (rule, ctx) => {
  const extensions = rule.check.extensions || ['.js', '.page.js', '.ts', '.page.ts'];
  const indexNames = rule.check.indexNames || ['index.js', 'index.page.js', 'index.ts', 'index.page.ts'];
  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target) || !isPlainObject(target.module)) continue;
    if (!hasOwn(target.module, 'page')) continue;
    const page = target.module.page;
    const pth = `targets.${t.name}.module.page`;
    if (!isPlainObject(page)) {
      addFinding(ctx, rule, 'noPages', { target: t.name }, { path: pth });
      continue;
    }
    const pages = page.pages;
    if (pages === undefined || !Array.isArray(pages)) {
      addFinding(ctx, rule, 'noPages', { target: t.name }, { path: pth + '.pages' });
      continue;
    }
    if (!pages.length) {
      addFinding(ctx, rule, 'empty', { target: t.name }, { path: pth + '.pages' });
      continue;
    }
    pages.forEach((pg, index) => {
      const ppth = `${pth}.pages[${index}]`;
      if (typeof pg !== 'string' || pg.trim() === '') {
        addFinding(ctx, rule, 'pageNotString', { target: t.name, index, value: JSON.stringify(pg) }, { path: ppth });
        return;
      }
      const res = resolveProjectFile(ctx, pg, extensions, indexNames);
      if (!res.ok) {
        addFinding(ctx, rule, 'missing', { target: t.name, index, page: pg, tried: list(res.tried, 6) }, { path: ppth });
      }
    });
  }
};

/** R012 zosLoader layout 文件 */
HANDLERS.zosLoaderLayouts = (rule, ctx) => {
  // 模块说明符形如 import { layout } from 'zosLoader:./index.[pf].layout.js'
  // 捕获 zosLoader: 后、结束引号前的路径部分
  const pattern = new RegExp(rule.check.pattern || "['\"]zosLoader:([^'\"]+)['\"]", 'g');
  const files = iterSourceFiles(ctx);
  const missingGroup = new Map(); // key -> {source, spec, qualifier, targets:[], expected:[]}
  const missingLiteral = [];
  let anyRef = false;
  for (const file of files) {
    const text = readSource(ctx, file);
    if (text.indexOf('zosLoader') === -1) continue;
    pattern.lastIndex = 0;
    let m;
    const specs = [];
    while ((m = pattern.exec(text)) !== null) specs.push(m[1]);
    if (!specs.length) continue;
    anyRef = true;
    const rel = toPosix(path.relative(ctx.projectDir, file));
    const dir = path.dirname(file);
    const base = sourceBaseName(file);
    for (const spec of specs) {
      const hasPf = spec.includes('[pf]');
      const hasName = spec.includes('[name]');
      if (!hasPf) {
        const fileName = hasName ? spec.split('[name]').join(base) : spec;
        const expected = path.resolve(dir, fileName);
        if (!fs.existsSync(expected)) {
          missingLiteral.push({ source: rel, spec, expected: toPosix(path.relative(ctx.projectDir, expected)) });
        }
        continue;
      }
      // 每个 target 的限定符集合；若该源文件是某些 target 的 page，则只对这些 target 要求 layout
      // （页面未被某 target 使用时，该 target 不需要对应 layout 文件）
      const activeTargets = [];
      for (const t of ctx.targets) {
        if (!isPlainObject(t.value)) continue;
        const mod = t.value.module;
        const pages = isPlainObject(mod) && isPlainObject(mod.page) && Array.isArray(mod.page.pages) ? mod.page.pages : [];
        let used = false;
        for (const pg of pages) {
          if (typeof pg !== 'string') continue;
          const res = resolveProjectFile(ctx, pg, rule.check.extensions || ['.js', '.page.js', '.ts', '.page.ts'], rule.check.indexNames || ['index.js', 'index.page.js', 'index.ts', 'index.page.ts']);
          if (res.ok && path.resolve(res.file) === path.resolve(file)) {
            used = true;
            break;
          }
        }
        if (used) activeTargets.push(t);
      }
      const layoutTargets = activeTargets.length ? activeTargets : ctx.targets;
      const qToTargets = new Map();
      for (const t of layoutTargets) {
        const qs = targetQualifiers(t.value);
        for (const q of qs) {
          if (!qToTargets.has(q)) qToTargets.set(q, []);
          qToTargets.get(q).push(t.name);
        }
      }
      for (const [q, targets] of qToTargets) {
        let fileName = spec.split('[name]').join(base).split('[pf]').join(q);
        const expected = path.resolve(dir, fileName);
        if (!fs.existsSync(expected)) {
          const key = `${rel}|${spec}|${q}`;
          if (!missingGroup.has(key)) {
            missingGroup.set(key, {
              source: rel,
              spec,
              qualifier: q,
              targets: targets.slice(),
              expected: toPosix(path.relative(ctx.projectDir, expected)),
            });
          } else {
            for (const tn of targets) {
              if (!missingGroup.get(key).targets.includes(tn)) missingGroup.get(key).targets.push(tn);
            }
          }
        }
      }
    }
  }
  for (const g of missingGroup.values()) {
    addFinding(ctx, rule, 'missing', {
      source: g.source,
      spec: g.spec,
      target: g.targets.join(', '),
      qualifiers: g.qualifier,
      expected: g.expected,
    }, { path: g.source });
  }
  for (const g of missingLiteral) {
    addFinding(ctx, rule, 'missingLiteral', { source: g.source, spec: g.spec, expected: g.expected }, { path: g.source });
  }
  void anyRef;
};

/** R013 / R014 权限与模块联动 */
HANDLERS.permissionImplications = (rule, ctx) => {
  const mode = rule.check.mode;
  const perms = Array.isArray(ctx.appJson.permissions) ? ctx.appJson.permissions.filter((p) => typeof p === 'string') : [];
  if (mode === 'bgService') {
    const required = rule.check.requiredPermission || 'device:os.bg_service';
    const hasBg = perms.includes(required);
    if (hasBg) return;
    const svcTargets = ctx.targets.filter((t) => isPlainObject(t.value) && isPlainObject(t.value.module) && hasOwn(t.value.module, 'app-service'));
    if (!svcTargets.length) return;
    const tnames = svcTargets.map((t) => t.name).join(', ');
    // 扫描源码：@zos/app-service 的 start / stop 调用
    let withStart = null;
    let anyImport = null;
    const scanCalls = rule.check.scanCalls || ['start', 'stop'];
    for (const file of iterSourceFiles(ctx)) {
      const text = readSource(ctx, file);
      if (text.indexOf('@zos/app-service') === -1 && text.indexOf('zos/app-service') === -1) continue;
      const rel = toPosix(path.relative(ctx.projectDir, file));
      if (!anyImport) anyImport = rel;
      const imported = new Set();
      const impRe = /import\s*\{([^}]*)\}\s*from\s*['"]@zos\/app-service['"]/g;
      let im;
      while ((im = impRe.exec(text)) !== null) {
        im[1].split(',').forEach((s) => {
          const name = s.trim().split(/\s+as\s+/)[0].trim();
          if (name) imported.add(name);
        });
      }
      const reqRe = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]@zos\/app-service['"]\s*\)/g;
      while ((im = reqRe.exec(text)) !== null) {
        im[1].split(',').forEach((s) => {
          const name = s.trim().split(':')[0].trim();
          if (name) imported.add(name);
        });
      }
      const calls = scanCalls.filter((c) => {
        if (imported.has(c) && new RegExp(`\\b${c}\\s*\\(`).test(text)) return true;
        if (new RegExp(`\\b${c}\\s*\\(`).test(text) && /@zos\/app-service/.test(text)) return true;
        return false;
      });
      if (calls.length) {
        withStart = { file: rel, calls: calls.join(' / ') };
        break;
      }
    }
    if (withStart) {
      addFinding(ctx, rule, 'missingWithStart', {
        target: tnames,
        calls: withStart.calls,
        file: withStart.file,
      }, { path: `targets.${svcTargets[0].name}.module.app-service` });
      return;
    }
    if (anyImport) {
      addFinding(ctx, rule, 'missingNoStart', { target: tnames }, { path: `targets.${svcTargets[0].name}.module.app-service` });
    } else {
      addFinding(ctx, rule, 'missingNoFiles', { target: tnames }, { path: `targets.${svcTargets[0].name}.module.app-service` });
    }
    return;
  }
  if (mode === 'event') {
    const prefix = rule.check.eventPrefix || 'event:os.';
    const eventTargets = ctx.targets.filter((t) => isPlainObject(t.value) && isPlainObject(t.value.module) && hasOwn(t.value.module, 'app-event'));
    if (!eventTargets.length) return;
    const hasEventPerm = perms.some((p) => p.startsWith(prefix));
    for (const t of eventTargets) {
      const mod = t.value.module;
      const ev = mod['app-event'];
      const pth = `targets.${t.name}.module.app-event`;
      if (!hasEventPerm) {
        addFinding(ctx, rule, 'noEventPermission', { target: t.name }, { path: pth });
      }
      const svc = isPlainObject(mod['app-service']) ? mod['app-service'] : null;
      const services = svc && Array.isArray(svc.services) ? svc.services.filter((s) => typeof s === 'string') : [];
      if (!svc) {
        addFinding(ctx, rule, 'noServices', { target: t.name }, { path: pth });
      } else if (isPlainObject(ev) && typeof ev.path === 'string' && !services.includes(ev.path)) {
        addFinding(ctx, rule, 'pathNotInServices', { target: t.name, path: ev.path }, { path: pth + '.path' });
      }
    }
  }
};

/** R016 runtime.type */
HANDLERS.runtimeType = (rule, ctx) => {
  const rt = ctx.appJson.runtime;
  if (!isPlainObject(rt) || !hasOwn(rt, 'type')) return;
  const v = rt.type;
  const allowed = rule.check.allowed || [0, 1, 2];
  if (typeof v === 'number') {
    if (!allowed.includes(v)) addFinding(ctx, rule, 'invalid', { value: JSON.stringify(v) }, { path: 'runtime.type' });
    return;
  }
  if (typeof v === 'string') {
    const n = Number(v);
    if (v.trim() !== '' && allowed.includes(n)) {
      addFinding(ctx, rule, 'stringForm', { value: v }, { path: 'runtime.type' });
    } else {
      addFinding(ctx, rule, 'invalid', { value: JSON.stringify(v) }, { path: 'runtime.type' });
    }
    return;
  }
  addFinding(ctx, rule, 'invalid', { value: JSON.stringify(v) }, { path: 'runtime.type' });
};

/** R018 v2 与 v3 特性混用 */
HANDLERS.v2v3Mix = (rule, ctx) => {
  if (!ctx.isV2) return;
  const v3PlatformKeys = rule.check.v3PlatformKeys || ['st', 'sr'];
  const v3Modules = rule.check.v3Modules || ['app-service', 'app-event'];
  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target)) continue;
    const platforms = Array.isArray(target.platforms) ? target.platforms : [];
    platforms.forEach((p, index) => {
      if (!isPlainObject(p)) return;
      const keys = v3PlatformKeys.filter((k) => hasOwn(p, k));
      if (keys.length) {
        addFinding(ctx, rule, 'v2StSr', {
          target: t.name,
          index,
          keys: keys.map((k) => `"${k}"`).join(' / '),
        }, { path: `targets.${t.name}.platforms[${index}]` });
      }
    });
    if (isPlainObject(target.module)) {
      for (const modName of v3Modules) {
        if (hasOwn(target.module, modName)) {
          addFinding(ctx, rule, 'v2Module', { target: t.name, module: modName }, { path: `targets.${t.name}.module.${modName}` });
        }
      }
    }
  }
};

/** R019 模块/资源引用文件 */
HANDLERS.fileRefs = (rule, ctx) => {
  const extensions = rule.check.extensions || ['.js', '.ts'];
  const indexNames = rule.check.indexNames || ['index.js', 'index.page.js', 'index.ts', 'index.page.ts'];
  const app = ctx.appJson.app;
  const missingRef = (key, vars, pth) => addFinding(ctx, rule, key, vars, { path: pth });

  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target) || !isPlainObject(target.module)) continue;
    const mod = target.module;
    // watchface
    if (isPlainObject(mod.watchface)) {
      const p = mod.watchface.path;
      if (typeof p !== 'string' || p.trim() === '') {
        if (isPlainObject(app) && app.appType === 'watchface') {
          missingRef('watchfacePathMissing', { target: t.name }, `targets.${t.name}.module.watchface.path`);
        }
      } else {
        const res = resolveProjectFile(ctx, p, extensions, indexNames);
        if (!res.ok) missingRef('watchfaceFileMissing', { target: t.name, path: p, tried: list(res.tried, 6) }, `targets.${t.name}.module.watchface.path`);
      }
    }
    // setting
    if (isPlainObject(mod.setting)) {
      const p = mod.setting.path;
      if (typeof p !== 'string' || p.trim() === '') {
        missingRef('settingPathMissing', { target: t.name }, `targets.${t.name}.module.setting.path`);
      } else {
        const res = resolveProjectFile(ctx, p, extensions, indexNames);
        if (!res.ok) missingRef('settingFileMissing', { target: t.name, path: p, tried: list(res.tried, 6) }, `targets.${t.name}.module.setting.path`);
      }
    }
    // app-side
    if (isPlainObject(mod['app-side'])) {
      const p = mod['app-side'].path;
      if (typeof p === 'string' && p.trim() !== '') {
        const res = resolveProjectFile(ctx, p, extensions, indexNames);
        if (!res.ok) missingRef('appSideFileMissing', { target: t.name, path: p, tried: list(res.tried, 6) }, `targets.${t.name}.module.app-side.path`);
      }
    }
    // app-service.services
    if (isPlainObject(mod['app-service']) && Array.isArray(mod['app-service'].services)) {
      mod['app-service'].services.forEach((p, index) => {
        if (typeof p !== 'string' || p.trim() === '') return;
        const res = resolveProjectFile(ctx, p, extensions, indexNames);
        if (!res.ok) missingRef('serviceFileMissing', { target: t.name, path: p, tried: list(res.tried, 6) }, `targets.${t.name}.module.app-service.services[${index}]`);
      });
    }
    // widgets
    for (const modName of ['app-widget', 'secondary-widget', 'watch-widget']) {
      if (!isPlainObject(mod[modName]) || !Array.isArray(mod[modName].widgets)) continue;
      mod[modName].widgets.forEach((w, index) => {
        const wpth = `targets.${t.name}.module.${modName}.widgets[${index}]`;
        if (!isPlainObject(w) || typeof w.path !== 'string' || w.path.trim() === '') {
          missingRef('widgetPathMissing', { target: t.name, module: modName, index }, wpth + '.path');
          return;
        }
        const res = resolveProjectFile(ctx, w.path, extensions, indexNames);
        if (!res.ok) missingRef('widgetFileMissing', { target: t.name, module: modName, index, path: w.path, tried: list(res.tried, 6) }, wpth + '.path');
      });
    }
  }

  // app.icon / app.cover：官方模板里 icon 位于 assets/<target>[/<qualifier>]/ 下（如 assets/gt.r/icon.png），故按 assets 目录解析；也兼容项目根
  if (!isPlainObject(app)) return;
  const assetDirs = [];
  const assetsRoot = path.join(ctx.projectDir, 'assets');
  if (fs.existsSync(assetsRoot)) {
    for (const t of ctx.targets) {
      for (const d of assetTargetDirs(ctx, t.name)) if (!assetDirs.includes(d)) assetDirs.push(d);
    }
  }
  const fileExistsInAssets = (rel) => {
    const raw = normAppPath(rel);
    if (!raw) return false;
    if (path.resolve(ctx.projectDir, raw).startsWith(path.resolve(ctx.projectDir) + path.sep) || !path.isAbsolute(raw)) {
      // 兼容项目根直接放 icon 的项目
      try {
        if (fs.existsSync(path.resolve(ctx.projectDir, raw)) && fs.statSync(path.resolve(ctx.projectDir, raw)).isFile()) return true;
      } catch {
        /* ignore */
      }
    }
    for (const d of assetDirs) {
      try {
        const f = path.join(d, raw);
        if (fs.existsSync(f) && fs.statSync(f).isFile()) return true;
      } catch {
        /* ignore */
      }
    }
    return false;
  };
  if (assetDirs.length || fs.existsSync(assetsRoot)) {
    if (typeof app.icon === 'string' && app.icon.trim() !== '') {
      if (!fileExistsInAssets(app.icon)) {
        addFinding(ctx, rule, 'iconFileMissing', { path: app.icon }, { path: 'app.icon' });
      }
    }
    if (Array.isArray(app.cover)) {
      app.cover.forEach((c, index) => {
        if (typeof c !== 'string' || c.trim() === '') return;
        if (!fileExistsInAssets(c)) {
          addFinding(ctx, rule, 'coverFileMissing', { index, path: c }, { path: `app.cover[${index}]` });
        }
      });
    }
  }
};

/** R021 i18n 语言代码 */
HANDLERS.i18nLanguages = (rule, ctx) => {
  if (!isPlainObject(ctx.appJson.i18n)) return;
  const langs = rule.check.languages || [];
  const langSet = new Set(langs);
  for (const key of Object.keys(ctx.appJson.i18n)) {
    if (langSet.has(key)) continue;
    const lower = key.toLowerCase();
    if (langs.some((l) => l.toLowerCase() === lower)) {
      const match = langs.find((l) => l.toLowerCase() === lower);
      addFinding(ctx, rule, 'caseOnly', { key, suggested: match }, { path: `i18n.${key}` });
      continue;
    }
    const short = langs.find((l) => l.toLowerCase().startsWith(lower + '-'));
    if (short) {
      addFinding(ctx, rule, 'short', { key, suggested: short }, { path: `i18n.${key}` });
      continue;
    }
    addFinding(ctx, rule, 'unknown', { key }, { path: `i18n.${key}` });
  }
};

/** R022 目标设备是否支持所启用模块 */
HANDLERS.deviceFeatures = (rule, ctx) => {
  const features = rule.check.features || [];
  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target) || !isPlainObject(target.module)) continue;
    const mod = target.module;
    const m = targetMatchedDevices(ctx, target);
    for (const f of features) {
      if (!hasOwn(mod, f.module)) continue;
      if (!isPlainObject(mod[f.module])) continue;
      const fails = (d) => {
        if (f.deviceFlag) {
          if (d[f.deviceFlag] === f.expect) return false;
          if (d[f.deviceFlag] === null || d[f.deviceFlag] === undefined) return false; // 官方页面写 "-"，未知，不判失败
          return true;
        }
        if (f.minApiLevel) {
          if (!d.apiLevel) return true; // Zepp OS 1.0 无 API_LEVEL
          const cmp = compareVersion(d.apiLevel, f.minApiLevel);
          return cmp !== null && cmp < 0;
        }
        return false;
      };
      const pth = `targets.${t.name}.module.${f.module}`;
      if (m.explicit.length) {
        const bad = m.explicit.filter(fails);
        if (bad.length) {
          if (f.deviceFlag) {
            addFinding(ctx, rule, 'unsupportedSecondary', {
              target: t.name,
              label: f.label,
              devices: list(bad.map((d) => d.name), 5),
            }, { path: pth });
          } else {
            addFinding(ctx, rule, 'lowApi', {
              target: t.name,
              label: f.label,
              minApiLevel: f.minApiLevel,
              why: f.why || '',
              devices: list(bad.map((d) => `${d.name}（${d.apiLevel || '1.0'}）`), 5),
            }, { path: pth });
          }
        }
      } else if (m.screen.length) {
        const bad = m.screen.filter(fails);
        if (bad.length) {
          if (f.deviceFlag) {
            addFinding(ctx, rule, 'unsupportedSecondaryScreen', {
              target: t.name,
              label: f.label,
              count: bad.length,
              devices: list(bad.map((d) => d.name), 4),
            }, { path: pth });
          } else {
            addFinding(ctx, rule, 'lowApiScreen', {
              target: t.name,
              label: f.label,
              minApiLevel: f.minApiLevel,
              why: f.why || '',
              count: bad.length,
              devices: list(bad.map((d) => `${d.name}（${d.apiLevel || '1.0'}）`), 4),
            }, { path: pth });
          }
        }
      }
    }
  }
};

/** R023 app.version */
HANDLERS.version = (rule, ctx) => {
  const app = ctx.appJson.app;
  if (!isPlainObject(app) || !isPlainObject(app.version)) return;
  const v = app.version;
  if (hasOwn(v, 'code')) {
    if (typeof v.code !== 'number' || !Number.isInteger(v.code) || v.code < 1) {
      addFinding(ctx, rule, 'badCode', { value: JSON.stringify(v.code) }, { path: 'app.version.code' });
    }
  }
  if (hasOwn(v, 'name')) {
    const pat = new RegExp(rule.check.namePattern || '^\\d+\\.\\d+(\\.\\d+)?$');
    if (typeof v.name !== 'string' || !pat.test(v.name)) {
      addFinding(ctx, rule, 'badName', { value: JSON.stringify(v.name) }, { path: 'app.version.name' });
    }
  }
};

/** R025 targets / platforms / module 非空 */
HANDLERS.targetsNonEmpty = (rule, ctx) => {
  const root = ctx.appJson;
  if (hasOwn(root, 'targets')) {
    const targets = root.targets;
    if (isPlainObject(targets) && Object.keys(targets).length === 0) {
      addFinding(ctx, rule, 'noTargets', {}, { path: 'targets' });
      return;
    }
  }
  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target)) continue;
    if (hasOwn(target, 'platforms') && Array.isArray(target.platforms) && target.platforms.length === 0) {
      addFinding(ctx, rule, 'noPlatforms', { target: t.name }, { path: `targets.${t.name}.platforms` });
    }
    if (hasOwn(target, 'module') && isPlainObject(target.module) && Object.keys(target.module).length === 0) {
      addFinding(ctx, rule, 'noModule', { target: t.name }, { path: `targets.${t.name}.module` });
    }
  }
};

/** R026 shortcut 字段约束 */
HANDLERS.shortcutFields = (rule, ctx) => {
  const schemes = rule.check.schemes || ['dapp'];
  const langTypes = rule.check.appLangTypes || [0, 1];
  for (const t of ctx.targets) {
    const target = t.value;
    if (!isPlainObject(target) || !isPlainObject(target.module) || !isPlainObject(target.module.shortcut)) continue;
    const sc = target.module.shortcut;
    const pth = `targets.${t.name}.module.shortcut`;
    if (!hasOwn(sc, 'scheme')) addFinding(ctx, rule, 'missingScheme', {}, { path: pth + '.scheme' });
    else if (!schemes.includes(sc.scheme)) addFinding(ctx, rule, 'badScheme', { value: JSON.stringify(sc.scheme) }, { path: pth + '.scheme' });
    if (!hasOwn(sc, 'appLangType')) addFinding(ctx, rule, 'missingLangType', {}, { path: pth + '.appLangType' });
    else if (typeof sc.appLangType !== 'number' || !langTypes.includes(sc.appLangType)) {
      addFinding(ctx, rule, 'badLangType', { value: JSON.stringify(sc.appLangType) }, { path: pth + '.appLangType' });
    }
    if (sc.appLangType === 0) {
      if (typeof sc.appId !== 'number' || !Number.isInteger(sc.appId) || sc.appId <= 0) {
        addFinding(ctx, rule, 'missingAppId', {}, { path: pth + '.appId' });
      }
    }
    if (typeof sc.path !== 'string' || sc.path.trim() === '') {
      addFinding(ctx, rule, 'missingPath', {}, { path: pth + '.path' });
    }
  }
};

HANDLERS.shortcut_fields = HANDLERS.shortcutFields;

// ───────────────────────── 执行引擎 ─────────────────────────

function executeRule(rule, ctx) {
  const check = rule.check || {};
  if (check.kind === 'required') return checkRequired(rule, ctx);
  if (check.kind === 'type') return checkType(rule, ctx);
  if (check.kind === 'custom') {
    const handler = HANDLERS[check.handler];
    if (typeof handler !== 'function') {
      throw new Error(`规则 ${rule.rulesId} 引用了未知 handler: ${check.handler}`);
    }
    return handler(rule, ctx);
  }
  throw new Error(`规则 ${rule.rulesId} 的 check.kind 非法: ${check.kind}`);
}

function validate(options) {
  const { appJsonPath, projectDir, rules, devices, jsonText } = options;
  let appJson = options.appJson;
  let parseError = null;
  if (appJson === undefined) {
    try {
      const text = jsonText !== undefined ? jsonText : fs.readFileSync(appJsonPath, 'utf8');
      // 去掉 BOM
      appJson = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (e) {
      parseError = e;
    }
  }
  const ctx = makeContext({ appJson: appJson || {}, appJsonPath, projectDir, rules, devices, options: options.options });
  const findings = [];
  if (parseError) {
    findings.push({
      rulesId: 'R000',
      title: 'app.json 不是合法 JSON',
      severity: 'error',
      category: 'syntax',
      message: `app.json 解析失败：${parseError.message}`,
      path: null,
      fix: '先修复 JSON 语法（多余逗号、未闭合引号/括号、注释等）。可用 `node -e "JSON.parse(require(\'fs\').readFileSync(\'app.json\',\'utf8\'))"` 定位。',
      specRef: '写回前做 JSON 合法性校验',
    });
  } else {
    for (const rule of rules.data.rules) {
      executeRule(rule, ctx);
    }
    findings.push(...ctx.findings);
  }
  // 去重 + 排序（按 severity，再按 rulesId 数字序，保持稳定）
  const seen = new Set();
  const deduped = [];
  for (const f of findings) {
    const k = f.rulesId + '|' + f.message + '|' + (f.path || '');
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(f);
  }
  deduped.sort((a, b) => {
    const sa = SEVERITY_ORDER[a.severity] == null ? 9 : SEVERITY_ORDER[a.severity];
    const sb = SEVERITY_ORDER[b.severity] == null ? 9 : SEVERITY_ORDER[b.severity];
    if (sa !== sb) return sa - sb;
    const na = parseInt(String(a.rulesId).replace(/\D/g, ''), 10) || 0;
    const nb = parseInt(String(b.rulesId).replace(/\D/g, ''), 10) || 0;
    return na - nb;
  });
  const summary = { errors: 0, warnings: 0, infos: 0, total: deduped.length };
  for (const f of deduped) {
    if (f.severity === 'error') summary.errors++;
    else if (f.severity === 'warn') summary.warnings++;
    else summary.infos++;
  }
  return {
    tool: TOOL,
    version: VERSION,
    generatedAt: new Date().toISOString(),
    input: appJsonPath,
    projectDir,
    appJson: {
      configVersion: appJson && appJson.configVersion,
      appName: appJson && appJson.app && appJson.app.appName,
      appId: appJson && appJson.app && appJson.app.appId,
      appType: appJson && appJson.app && appJson.app.appType,
      minVersion: appJson && appJson.runtime && appJson.runtime.apiVersion && appJson.runtime.apiVersion.minVersion,
      targets: appJson && isPlainObject(appJson.targets) ? Object.keys(appJson.targets) : [],
    },
    rulesVersion: rules.data.rulesVersion || null,
    rulesEvaluated: rules.data.rules.length,
    devices: { count: devices.devices.length, sourceCount: devices.bySource.size, file: devices.file },
    ok: summary.errors === 0,
    exitCode: summary.errors > 0 ? 1 : 0,
    summary,
    findings: deduped,
  };
}

// ───────────────────────── 文本渲染 ─────────────────────────

function severityLabel(sev) {
  if (sev === 'error') return '错误';
  if (sev === 'warn') return '警告';
  if (sev === 'info') return '提示';
  return sev;
}
function severityTag(sev) {
  if (sev === 'error') return 'E';
  if (sev === 'warn') return 'W';
  return 'I';
}

function renderText(result) {
  const lines = [];
  lines.push(`Zeus Studio · app.json 校验器 v${result.version}`);
  lines.push(`输入: ${result.input}`);
  lines.push(`项目根: ${result.projectDir}`);
  const aj = result.appJson || {};
  lines.push(`概要: configVersion=${aj.configVersion == null ? '(缺失)' : JSON.stringify(aj.configVersion)} | appType=${aj.appType == null ? '(缺失)' : aj.appType} | appId=${aj.appId == null ? '(缺失)' : aj.appId} | minVersion=${aj.minVersion == null ? '(缺失)' : aj.minVersion} | targets=${aj.targets && aj.targets.length ? aj.targets.join(', ') : '(无)'}`);
  lines.push(`规则: ${result.rulesEvaluated} 条 (validate-rules.json v${result.rulesVersion || '?'}) | 设备表: ${result.devices.count} 款 / ${result.devices.sourceCount} 个 deviceSource`);
  lines.push('');
  const groups = [
    ['error', result.findings.filter((f) => f.severity === 'error')],
    ['warn', result.findings.filter((f) => f.severity === 'warn')],
    ['info', result.findings.filter((f) => f.severity === 'info')],
  ];
  const hasAny = result.findings.length > 0;
  if (!hasAny) {
    lines.push('未发现问题：' + '0 错误 / 0 警告 / 0 提示');
  }
  for (const [sev, arr] of groups) {
    if (!arr.length) continue;
    lines.push(`── ${severityLabel(sev)} (${arr.length}) ──`);
    for (const f of arr) {
      lines.push(`[${severityTag(sev)}] ${f.rulesId} ${f.title}`);
      lines.push(`    ${f.message}`);
      if (f.path) lines.push(`    位置: ${f.path}`);
      if (f.fix) lines.push(`    修复: ${f.fix}`);
    }
    lines.push('');
  }
  lines.push('────────');
  const verdict = result.ok ? '通过 ✓' : '未通过 ✗';
  lines.push(`结论: ${verdict}  错误 ${result.summary.errors} / 警告 ${result.summary.warnings} / 提示 ${result.summary.infos}  (共 ${result.summary.total} 条)`);
  return lines.join('\n');
}

// ───────────────────────── CLI ─────────────────────────

function printHelp() {
  console.log(`用法:
  node validate.js <项目目录 | app.json 路径> [选项]
  node validate.js --list-rules

选项:
  --json              输出结构化 JSON（便于 GUI/脚本消费）
  --rules <file>      指定规则文件（默认同目录 validate-rules.json）
  --devices <file>    指定设备表（默认同目录 devices.json）
  --list-rules        列出全部规则（rulesId / severity / title）
  --help              显示本帮助

退出码: 0 = 无 error；1 = 有 error；2 = 用法/IO 错误`);
}

function main(argv) {
  const args = argv.slice(2);
  const opts = { json: false, rules: null, devices: null, listRules: false, input: null, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') opts.json = true;
    else if (a === '--rules') opts.rules = args[++i];
    else if (a === '--devices') opts.devices = args[++i];
    else if (a === '--list-rules') opts.listRules = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '-v' || a === '--version') {
      console.log(`${TOOL} ${VERSION}`);
      return 0;
    } else if (a.startsWith('--')) {
      console.error(`未知选项: ${a}`);
      printHelp();
      return 2;
    } else if (!opts.input) opts.input = a;
    else {
      console.error(`多余的参数: ${a}`);
      return 2;
    }
  }
  if (opts.help) {
    printHelp();
    return 0;
  }
  try {
    const rules = loadRules(opts.rules);
    const devices = loadDevices(opts.devices);
    if (opts.listRules) {
      console.log(`规则集 v${rules.data.rulesVersion || '?'}（${rules.data.rules.length} 条）`);
      for (const r of rules.data.rules) {
        console.log(`${r.rulesId}  [${r.severity}]  ${r.title}`);
      }
      return 0;
    }
    if (!opts.input) {
      console.error('缺少输入路径');
      printHelp();
      return 2;
    }
    const { appJsonPath, projectDir } = resolveInput(opts.input);
    const result = validate({ appJsonPath, projectDir, rules, devices, options: {} });
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else console.log(renderText(result));
    return result.exitCode;
  } catch (e) {
    console.error(`[validate.js] 运行失败: ${e && e.message ? e.message : e}`);
    if (process.env.VALIDATE_DEBUG) console.error(e && e.stack);
    return 2;
  }
}

module.exports = {
  validate,
  loadRules,
  loadDevices,
  resolveInput,
  renderText,
  main,
  HANDLERS,
  compareVersion,
  RULES_FILE: DEFAULT_RULES,
  DEVICES_FILE: DEFAULT_DEVICES,
};

if (require.main === module) {
  process.exitCode = main(process.argv);
}
