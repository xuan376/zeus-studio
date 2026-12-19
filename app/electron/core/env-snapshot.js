/**
 * 环境快照
 *
 * 用途：导出可外发的环境报告，便于复现问题或提交 issue。
 *   「导出 environment-report.json：所有工具版本、路径、配置项、检查结果、时间戳。
 *     用于：给别人复现、提交 issue、团队内统一环境。」
 *
 * 设计要点：
 *   - 复用 environment.js 的 10 项体检结果（不重复探测），本模块只做"归档格式化"
 *   - 快照必须可安全外发：路径中的用户名脱敏为 <user>，任何含
 *     token/key/password/secret 的字段值替换为 <redacted>
 *   - 纯 Node（fs / os / child_process），不引入新依赖
 *   - 全部函数不抛异常：失败一律返回 { ok:false, error }
 *
 * 导出：
 *   buildSnapshot({ envCheck, zeusMain, projectDir }) -> Promise<snapshot | {ok:false}>
 *   exportSnapshot(snapshot, destPath)               -> { ok, path, size }
 *   compareSnapshots(a, b)                           -> { ok, identical, changes[] }
 *   maskUserPath(s) / redactSensitive(v) / redactText(s)   （供 crash-report.js 复用）
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');

// 快照 schema 版本（后续字段变更时递增，便于对比工具识别）
const SCHEMA = 'zeus-studio/environment-snapshot@1';
const REPORT_FILE_NAME = 'environment-report.json'; // 约定的文件名

// npm 配置里允许进入快照的键（白名单：只留排障必需项，避免误带私有源凭据）
const NPM_SAFE_KEYS = new Set([
  'registry', 'proxy', 'https-proxy', 'noproxy', 'strict-ssl', 'cafile',
  'userconfig', 'globalconfig', 'prefix', 'cache', 'fetch-retries',
  'fetch-timeout', 'legacy-peer-deps', 'install-links',
]);

// 敏感字段名：命中即整值替换为 <redacted>
// 覆盖 token / key / password / passwd / secret / credential / cookie / _auth 等
const SECRET_KEY_RE = new RegExp(
  '(pass(word|wd|phrase)?|secret|token|credential|cookie|authorization|_auth'
  + '|(^|[-_.])key([-_.]|$)|key$|access[-_]?key|private[-_]?key|session[-_]?id)',
  'i'
);

// ---------------------------------------------------------------------------
// 脱敏工具
// ---------------------------------------------------------------------------

/**
 * 路径脱敏：把 Windows / macOS / Linux 用户目录中的真实用户名替换为 <user>
 * 例：C:\Users\alice\AppData\Roaming\npm  ->  C:\Users\<user>\AppData\Roaming\npm
 *     /home/alice/.npmrc                 ->  /home/<user>/.npmrc
 */
function maskUserPath(input) {
  if (typeof input !== 'string') return input;
  let s = input;
  // 已经是脱敏占位符的文本保持不变，保证重复脱敏幂等。
  if (!s.includes('<user>')) {
    // Windows：允许 JSON 里被转义的双反斜杠（C:\\Users\\xxx）
    s = s.replace(/([A-Za-z]:\\+Users\\+)([^\\/"'\s]+)/g, (_m, p1) => `${p1}<user>`);
    // Windows 正斜杠写法
    s = s.replace(/([A-Za-z]:\/+Users\/+)([^\\/"'\s]+)/g, (_m, p1) => `${p1}<user>`);
    // macOS / Linux 只匹配路径起始处或路径分隔符后的用户目录，不能误伤
    // page/gt/home/index.page 这类相对路径。
    s = s.replace(/(^|[\s"'`(\[{=,:]|\/)(\/(?:Users|home)\/)([^\/"'\s]+)/g, (_m, prefix, p1) => `${prefix}${p1}<user>`);
  }
  return s;
}

/**
 * 文本级脱敏（用于日志、app.json 原文这类"整段字符串"）：
 *   1) 用户路径脱敏
 *   2) 形如 token: "xxx" / _authToken=xxx 的键值对替换为 <redacted>
 *   3) 账号信息脱敏：login-status 的 detail 会带「已登录：昵称 (ID 123)」，属个人标识
 */
function redactText(input) {
  if (typeof input !== 'string') return input;
  let s = maskUserPath(input);
  s = s.replace(
    /(["']?[A-Za-z0-9_.\-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential)[A-Za-z0-9_.\-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
    (_m, p1) => `${p1}"<redacted>"`
  );
  // 账号 ID（仅匹配环境体检 detail 里的「(ID 123)」形态，避免误伤普通日志）
  s = s.replace(/\(ID\s+\d+\)/g, '(ID <redacted>)');
  // 账号昵称：login-status 的 detail 形如「已登录：某某 (ID 123)」；
  // 另外日志里可能直接出现 nickName: 某某 / userID: 123。
  s = s.replace(/(已登录[：:]\s*)([^\s（(]+)/g, '$1<redacted>');
  s = s.replace(/(nickName\s*[:=]\s*)([^\r\n,;"'/]+?)(\s*\/|\s*(?:\r?\n|$))/gi, '$1<redacted>$3');
  s = s.replace(/(userID\s*[:=]\s*)(\d+)/gi, '$1<redacted>');
  return s;
}

/**
 * 结构化脱敏：递归遍历对象/数组
 *   - 键名命中 SECRET_KEY_RE 且值非空 -> '<redacted>'
 *   - 字符串值统一做 maskUserPath
 *   - 限制深度、检测循环引用，绝不因异常中断
 */
function redactSensitive(value, depth = 0, seen = null) {
  try {
    const stack = seen || new WeakSet();
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'string') return redactText(value);
    if (t === 'number' || t === 'boolean' || t === 'bigint') return value;
    if (t === 'function' || t === 'symbol') return '[unserializable]';
    if (depth > 24) return '[max-depth]';

    if (Array.isArray(value)) {
      if (stack.has(value)) return '[circular]';
      stack.add(value);
      const arr = value.map((v) => redactSensitive(v, depth + 1, stack));
      stack.delete(value);
      return arr;
    }

    if (t === 'object') {
      if (value instanceof Error) {
        return redactSensitive(
          { name: value.name, message: value.message, stack: value.stack, code: value.code },
          depth + 1,
          stack
        );
      }
      if (stack.has(value)) return '[circular]';
      stack.add(value);
      const out = {};
      for (const k of Object.keys(value)) {
        const v = value[k];
        if (SECRET_KEY_RE.test(k)) {
          // 空值保持空，避免把"未配置"误报成"有敏感信息"
          out[k] = v === null || v === undefined || v === '' ? v : '<redacted>';
          continue;
        }
        out[k] = redactSensitive(v, depth + 1, stack);
      }
      stack.delete(value);
      return out;
    }
    return '[unserializable]';
  } catch (e) {
    return '[redact-error]';
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function safeReadJson(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return { ok: true, raw, json: JSON.parse(raw.replace(/^\uFEFF/, '')) };
  } catch (e) {
    return { ok: false, error: e.message, raw: null, json: null };
  }
}

function safeStatSize(p) {
  try { return fs.statSync(p).size; } catch (e) { return 0; }
}

/** 毫秒级时间戳转成文件名安全形式：2026-12-15T14-01-44-123Z */
function tsForName(iso) {
  return String(iso || new Date().toISOString()).replace(/[:.]/g, '-');
}

/** 从快照中读取某个检查项（按 id） */
function findCheck(envCheck, id) {
  try {
    const list = Array.isArray(envCheck) ? envCheck : (envCheck && envCheck.checks);
    return (list || []).find((c) => c && c.id === id) || null;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 采集：应用版本 / 系统 / zeus / 设备缓存 / 项目 / npm
// ---------------------------------------------------------------------------

/** 应用版本：读 app/package.json（打包进 asar 后同样路径有效） */
function readAppPackage() {
  const p = path.join(__dirname, '..', '..', 'package.json');
  const r = safeReadJson(p);
  if (!r.ok) {
    return {
      name: 'zeus-studio',
      version: process.env.npm_package_version || null,
      path: null,
      error: `读取 package.json 失败：${r.error}`,
    };
  }
  return { name: r.json.name || 'zeus-studio', version: r.json.version || null, path: maskUserPath(p) };
}

/** 系统信息（不含主机名，避免机器指纹外泄） */
function readSystemInfo() {
  const cpus = (() => {
    try { return os.cpus() || []; } catch (e) { return []; }
  })();
  let osVersion = null;
  try { if (typeof os.version === 'function') osVersion = os.version(); } catch (e) { /* ignore */ }
  let totalMemGB = null;
  try { totalMemGB = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10; } catch (e) { /* ignore */ }

  return {
    platform: process.platform,
    arch: process.arch,
    type: (() => { try { return os.type(); } catch (e) { return null; } })(),
    release: (() => { try { return os.release(); } catch (e) { return null; } })(),
    version: osVersion,
    cpus: cpus.length ? { model: String(cpus[0].model || '').trim(), cores: cpus.length } : null,
    totalMemGB,
    // Node 的 ICU / 时区信息，复现环境差异时有用
    timezone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return null; } })(),
    locale: (() => { try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch (e) { return null; } })(),
  };
}

/** zeus-cli 路径 + 版本（优先用传入的 zeusMain / envCheck 里的探测结果） */
function readZeusInfo(zeusMain, envCheck) {
  const fromCheck = findCheck(envCheck, 'zeus-presence');
  const verCheck = findCheck(envCheck, 'zeus-version');
  const mainPath = zeusMain || (fromCheck && fromCheck.zeusMain) || null;
  const info = {
    installed: !!mainPath,
    mainPath: mainPath ? maskUserPath(mainPath) : null,
    packagePath: null,
    version: (verCheck && verCheck.version) || null,
    // zeus-version 检查项的 detail 形如「zeus-cli 1.2.3」
    versionDetail: (verCheck && verCheck.detail) || null,
  };
  if (mainPath) {
    try {
      const pkgPath = path.join(path.dirname(path.dirname(mainPath)), 'package.json');
      info.packagePath = maskUserPath(pkgPath);
      const pkg = safeReadJson(pkgPath);
      if (pkg.ok) info.version = pkg.json.version || info.version;
      else info.versionError = pkg.error;
    } catch (e) {
      info.versionError = e.message;
    }
  }
  return info;
}

/**
 * 设备缓存：~/.zepp/.zeus_devices（与 device.js 同源）
 * 只统计数量与产品名，不输出原始缓存（可能很大）
 */
function readDeviceCache() {
  const p = path.join(os.homedir(), '.zepp', '.zeus_devices');
  const out = { cachePath: maskUserPath(p), found: false, rawCount: 0, productCount: 0, products: [] };
  try {
    if (!fs.existsSync(p)) return out;
    const r = safeReadJson(p);
    if (!r.ok) { out.error = r.error; return out; }
    const arr = Array.isArray(r.json) ? r.json : (Array.isArray(r.json.devices) ? r.json.devices : []);
    out.found = true;
    out.rawCount = arr.length;
    const names = new Set();
    for (const d of arr) {
      const n = d && (d.productName || d.code);
      if (n) names.add(String(n));
    }
    out.productCount = names.size;
    out.products = Array.from(names).sort();
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

/** 当前项目信息（如果有）：app.json 内容 + 少量布局探测 */
function readProjectInfo(projectDir) {
  if (!projectDir) return { found: false, dir: null };
  const dir = path.resolve(String(projectDir));
  const out = {
    found: false,
    dir: maskUserPath(dir),
    appJson: { found: false, path: maskUserPath(path.join(dir, 'app.json')), json: null, summary: null },
    packageJson: { found: false },
    layout: {},
  };
  try {
    out.found = fs.existsSync(dir);
    if (!out.found) { out.error = '目录不存在'; return out; }

    // app.json（配置项与应用清单）
    const appJsonPath = path.join(dir, 'app.json');
    if (fs.existsSync(appJsonPath)) {
      const r = safeReadJson(appJsonPath);
      out.appJson.found = true;
      if (r.ok) {
        out.appJson.json = redactSensitive(r.json);
        const j = r.json || {};
        out.appJson.summary = {
          appId: j.app?.appId ?? j.appId ?? null,
          appName: j.app?.appName ?? j.appName ?? null,
          version: (j.app?.version?.name ?? j.app?.version?.code ?? j.version?.name ?? j.version?.code) ?? null,
          minVersion: j.runtime?.apiVersion?.minVersion ?? j.runtime?.minVersion ?? j.minVersion ?? null,
          targetCount: j.targets && typeof j.targets === 'object' ? Object.keys(j.targets).length : 0,
          targets: j.targets && typeof j.targets === 'object' ? Object.keys(j.targets) : [],
        };
      } else {
        out.appJson.error = r.error;
      }
    }

    // package.json（项目依赖版本对复现很重要）
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const r = safeReadJson(pkgPath);
      out.packageJson = {
        found: true,
        name: r.ok ? (r.json.name ?? null) : null,
        version: r.ok ? (r.json.version ?? null) : null,
        error: r.ok ? null : r.error,
      };
    }

    // 轻量布局探测：只报"存在与否"，不读文件内容
    for (const rel of ['app.js', 'src', 'pages', 'assets', 'dist', 'node_modules', '.git']) {
      try { out.layout[rel] = fs.existsSync(path.join(dir, rel)); } catch (e) { /* ignore */ }
    }
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

/** 执行 npm config list --json（Electron 里必须走 cmd.exe，避免 EINVAL） */
function runNpmConfigList(timeout = 10000) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'cmd.exe' : 'npm';
    const args = isWin ? ['/d', '/s', '/c', 'npm config list --json'] : ['config', 'list', '--json'];
    const child = execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return resolve({ ok: false, error: err.message || 'npm config 执行失败', source: 'npm config list --json' });
      // stdout 可能混有警告行，截取首尾大括号之间的内容
      const s = String(stdout || '');
      const i = s.indexOf('{');
      const j = s.lastIndexOf('}');
      if (i < 0 || j <= i) return resolve({ ok: false, error: 'npm config 输出不是 JSON', source: 'npm config list --json' });
      try {
        resolve({ ok: true, json: JSON.parse(s.slice(i, j + 1)), source: 'npm config list --json' });
      } catch (e) {
        resolve({ ok: false, error: `npm config JSON 解析失败：${e.message}`, source: 'npm config list --json' });
      }
    });
    child.on('error', () => resolve({ ok: false, error: '无法启动 npm', source: 'npm config list --json' }));
  });
}

/** 兜底：直接读 .npmrc 文本（npm config 不可用时） */
function readNpmrcFallback() {
  const candidates = [];
  try { candidates.push(path.join(os.homedir(), '.npmrc')); } catch (e) { /* ignore */ }
  if (process.env.USERPROFILE) candidates.push(path.join(process.env.USERPROFILE, '.npmrc'));
  const out = { ok: false, source: '.npmrc', file: null, values: {} };
  for (const f of candidates) {
    try {
      if (!fs.existsSync(f)) continue;
      out.file = maskUserPath(f);
      const text = fs.readFileSync(f, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#') || t.startsWith(';')) continue;
        const eq = t.indexOf('=');
        if (eq <= 0) continue;
        const k = t.slice(0, eq).trim();
        const v = t.slice(eq + 1).trim();
        // 只保留白名单键 + 任意 scope 的 registry；其余（含 _authToken）一律丢弃
        if (NPM_SAFE_KEYS.has(k) || /:registry$/i.test(k)) {
          out.values[k] = SECRET_KEY_RE.test(k) ? '<redacted>' : maskUserPath(v);
        }
      }
      out.ok = true;
      break;
    } catch (e) {
      out.error = e.message;
    }
  }
  if (!out.ok && !out.error) out.error = '未找到可读的 .npmrc';
  return out;
}

/** npm 配置：优先 npm config list --json，失败降级读 .npmrc，只输出白名单键 */
async function readNpmConfig(includeNpm) {
  const out = {
    ok: false,
    source: null,
    registry: null,
    scopedRegistries: {},
    proxy: null,
    httpsProxy: null,
    strictSsl: null,
    prefix: null,
    cache: null,
    userconfig: null,
    globalconfig: null,
    error: null,
  };
  if (includeNpm === false) {
    out.error = '本次快照已跳过 npm 配置采集';
    return out;
  }
  const r = await runNpmConfigList();
  if (r.ok) {
    const j = r.json || {};
    out.ok = true;
    out.source = r.source;
    for (const k of Object.keys(j)) {
      if (!(NPM_SAFE_KEYS.has(k) || /:registry$/i.test(k))) continue; // 白名单过滤
      const v = j[k];
      const masked = SECRET_KEY_RE.test(k) ? '<redacted>' : maskUserPath(typeof v === 'string' ? v : v);
      if (k === 'registry') out.registry = masked;
      else if (/:registry$/i.test(k)) out.scopedRegistries[k] = masked;
      else if (k === 'proxy') out.proxy = masked;
      else if (k === 'https-proxy') out.httpsProxy = masked;
      else if (k === 'strict-ssl') out.strictSsl = masked;
      else if (k === 'prefix') out.prefix = masked;
      else if (k === 'cache') out.cache = masked;
      else if (k === 'userconfig') out.userconfig = masked;
      else if (k === 'globalconfig') out.globalconfig = masked;
    }
    return out;
  }
  // 降级
  const fb = readNpmrcFallback();
  out.ok = fb.ok;
  out.source = fb.source;
  out.file = fb.file;
  out.error = r.error;
  if (fb.ok) {
    const v = fb.values || {};
    out.registry = v.registry || null;
    for (const k of Object.keys(v)) if (/:registry$/i.test(k)) out.scopedRegistries[k] = v[k];
    out.proxy = v.proxy || null;
    out.httpsProxy = v['https-proxy'] || null;
    out.strictSsl = v['strict-ssl'] ?? null;
    out.prefix = v.prefix || null;
    out.cache = v.cache || null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// API 1：buildSnapshot
// ---------------------------------------------------------------------------
/**
 * 生成结构化环境快照。
 *
 * @param {object} [opts]
 * @param {object|null} [opts.envCheck]   environment.runEnvironmentCheck() 的结果（复用，不重复探测）
 * @param {string|null} [opts.zeusMain]   zeus-cli bin/main.js 路径（可由 envCheck 自动推导）
 * @param {string|null} [opts.projectDir] 当前项目目录（可选）
 * @param {boolean} [opts.includeNpm]     是否采集 npm 配置（默认 true；崩溃收集时也建议 true）
 * @returns {Promise<object>} 快照对象；失败返回 { ok:false, error }
 */
async function buildSnapshot({ envCheck = null, zeusMain = null, projectDir = null, includeNpm = true } = {}) {
  try {
    const generatedAt = new Date().toISOString();
    const appPkg = readAppPackage();
    const system = readSystemInfo();
    const zeus = readZeusInfo(zeusMain, envCheck);
    const devices = readDeviceCache();
    const project = readProjectInfo(projectDir);
    const npm = await readNpmConfig(includeNpm);

    // 环境体检结果（10 项）：原样保留字段，仅做脱敏
    const checks = (() => {
      const list = Array.isArray(envCheck) ? envCheck : (envCheck && envCheck.checks);
      if (!Array.isArray(list)) return [];
      return list.map((c) => ({
        id: c && c.id,
        label: c && c.label,
        status: c && c.status,
        detail: c && c.detail,
        ms: c && c.ms,
        fixable: c && c.fixable,
        fixAction: c && c.fixAction,
        fixHint: c && c.fixHint,
        // 部分检查项带附加信息（版本 / 路径 / 端口占用者等）
        version: c && c.version,
        path: c && c.path,
        zeusMain: c && c.zeusMain,
        inUse: c && c.inUse,
        owner: c && c.owner,
        simulatorOnline: c && c.simulatorOnline,
      }));
    })();

    const checkSummary = (() => {
      const counts = { total: checks.length, ok: 0, warn: 0, error: 0, info: 0, skipped: 0 };
      for (const c of checks) counts[c.status] = (counts[c.status] || 0) + 1;
      return {
        counts,
        when: (envCheck && envCheck.when) || null,
        durationMs: (envCheck && envCheck.durationMs) || null,
        readyFor: (envCheck && envCheck.readyFor) || null,
        blockers: (envCheck && envCheck.blockers) || checks.filter((c) => c.status === 'error').map((c) => c.id),
        warnings: (envCheck && envCheck.warnings) || checks.filter((c) => c.status === 'warn').map((c) => c.id),
      };
    })();

    const snapshot = {
      ok: true,
      schema: SCHEMA,
      generatedAt,
      // 应用与运行时版本
      app: {
        name: appPkg.name,
        version: appPkg.version,
        packagePath: appPkg.path,
        electron: process.versions.electron || null,
        node: process.versions.node || null,
        chrome: process.versions.chrome || null,
        v8: process.versions.v8 || null,
        packaged: !!(process.versions.electron && process.defaultApp !== true && process.mainModule === undefined)
          || (!!process.resourcesPath && !/node_modules[\\/]electron/i.test(process.execPath || '')),
        pid: process.pid,
        argv: (process.argv || []).slice(0, 12).map((a) => maskUserPath(a)),
      },
      system,
      // 检查结果：10 项环境体检
      checks,
      checkSummary,
      // 所有工具版本、路径
      zeus,
      devices,
      project,
      npm,
      // 说明：快照只做归档，不包含环境变量全集（避免泄漏）
      notes: [
        '本快照由 Zeus Studio 环境快照功能生成',
        '路径中的用户名已脱敏为 <user>；含 token/key/password/secret 的字段及账号昵称/ID 已替换为 <redacted>',
        '环境变量未采集（避免泄漏凭据）',
      ],
    };

    // 整体再脱敏一遍（兜底：detail 里可能夹带绝对路径）
    return redactSensitive(snapshot);
  } catch (e) {
    return { ok: false, error: `生成环境快照失败：${e.message}` };
  }
}

// ---------------------------------------------------------------------------
// API 2：exportSnapshot（导出 environment-report.json）
// ---------------------------------------------------------------------------
/**
 * 把快照写成 JSON 文件。
 *
 * @param {object} snapshot  buildSnapshot 的结果
 * @param {string} [destPath] 目标：.json 文件路径，或目录（目录内固定写 environment-report.json）
 *                            省略时写到系统临时目录
 * @returns {{ok:boolean, path?:string, size?:number, error?:string}}
 */
function exportSnapshot(snapshot, destPath) {
  try {
    if (!snapshot || typeof snapshot !== 'object') {
      return { ok: false, error: '快照内容为空或不是对象' };
    }
    // 兜底脱敏：调用方可能传入手工拼的快照
    const safe = redactSensitive(snapshot);
    const json = JSON.stringify(safe, null, 2);

    let file;
    if (!destPath) {
      const dir = path.join(os.tmpdir(), 'zeus-studio-snapshots');
      file = path.join(dir, `environment-report-${tsForName(safe.generatedAt)}.json`);
    } else {
      const p = path.resolve(String(destPath));
      let isDir = false;
      try { isDir = fs.existsSync(p) && fs.statSync(p).isDirectory(); } catch (e) { /* ignore */ }
      if (isDir || /[\\/]$/.test(String(destPath))) {
        file = path.join(p, REPORT_FILE_NAME);
      } else if (/\.json$/i.test(p)) {
        file = p;
      } else {
        // 没有扩展名：按目录处理
        file = path.join(p, REPORT_FILE_NAME);
      }
    }

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, json, 'utf8');
    const size = safeStatSize(file);
    return { ok: true, path: maskUserPath(file), size, bytes: size, generatedAt: safe.generatedAt || null };
  } catch (e) {
    return { ok: false, error: `导出环境快照失败：${e.message}` };
  }
}

// ---------------------------------------------------------------------------
// API 3：compareSnapshots（团队内统一环境 / 复现对比）
// ---------------------------------------------------------------------------
const META_FIELDS = [
  ['app.version', (s) => s.app && s.app.version, '应用版本'],
  ['app.electron', (s) => s.app && s.app.electron, 'Electron 版本'],
  ['app.node', (s) => s.app && s.app.node, 'Node 版本'],
  ['system.platform', (s) => s.system && s.system.platform, '操作系统'],
  ['system.arch', (s) => s.system && s.system.arch, 'CPU 架构'],
  ['system.release', (s) => s.system && s.system.release, '系统内核版本'],
  ['zeus.version', (s) => s.zeus && s.zeus.version, 'zeus-cli 版本'],
  ['npm.registry', (s) => s.npm && s.npm.registry, 'npm registry'],
  ['devices.rawCount', (s) => s.devices && s.devices.rawCount, '设备缓存条数'],
  ['project.appJson.summary.appId', (s) => s.project && s.project.appJson && s.project.appJson.summary && s.project.appJson.summary.appId, '项目 appId'],
];

/**
 * 对比两份快照，输出差异列表。
 * 关注两类变化（用途：复现别人环境 / 发现环境漂移）：
 *   1) 检查项状态变化（ok / warn / error / info / skipped）
 *   2) 版本类字段变化（应用 / Electron / Node / zeus / 系统）
 *   3) 检查项增删
 *
 * @returns {{ok:boolean, identical?:boolean, changes?:Array, summary?:object, error?:string}}
 */
function compareSnapshots(a, b) {
  try {
    const valid = (s) => s && typeof s === 'object' && (Array.isArray(s.checks) || (s.checkSummary && s.checkSummary.counts));
    if (!valid(a)) return { ok: false, error: '第一份快照无效（缺 checks）' };
    if (!valid(b)) return { ok: false, error: '第二份快照无效（缺 checks）' };

    const changes = [];
    const push = (c) => changes.push(c);

    // --- 1) 检查项状态 / 详情 ---
    const mapA = new Map((a.checks || []).map((c) => [c.id, c]));
    const mapB = new Map((b.checks || []).map((c) => [c.id, c]));

    for (const [id, ca] of mapA) {
      const cb = mapB.get(id);
      if (!cb) {
        push({ kind: 'check-removed', id, label: ca.label || id, from: ca.status, to: null, message: `检查项「${ca.label || id}」在新快照中缺失` });
        continue;
      }
      if (ca.status !== cb.status) {
        push({
          kind: 'check-status',
          id,
          label: ca.label || cb.label || id,
          field: 'status',
          from: ca.status,
          to: cb.status,
          message: `${ca.label || id}：${ca.status} → ${cb.status}`,
        });
      }
      if (String(ca.detail || '') !== String(cb.detail || '')) {
        push({
          kind: 'check-detail',
          id,
          label: ca.label || cb.label || id,
          field: 'detail',
          from: ca.detail || null,
          to: cb.detail || null,
          message: `${ca.label || id}：详情变化`,
        });
      }
    }
    for (const [id, cb] of mapB) {
      if (!mapA.has(id)) {
        push({ kind: 'check-added', id, label: cb.label || id, from: null, to: cb.status, message: `新快照新增检查项「${cb.label || id}」（${cb.status}）` });
      }
    }

    // --- 2) 版本 / 元信息 ---
    for (const [field, getter, label] of META_FIELDS) {
      let va, vb;
      try { va = getter(a); } catch (e) { va = null; }
      try { vb = getter(b); } catch (e) { vb = null; }
      const na = va === undefined ? null : va;
      const nb = vb === undefined ? null : vb;
      if (String(na) !== String(nb)) {
        push({
          kind: 'version',
          id: field,
          label,
          field,
          from: na,
          to: nb,
          message: `${label}：${na === null ? '(无)' : na} → ${nb === null ? '(无)' : nb}`,
        });
      }
    }

    // --- 3) 计数汇总 ---
    const countsOf = (s) => (s.checkSummary && s.checkSummary.counts) || {};
    const ca = countsOf(a);
    const cb = countsOf(b);
    const summary = {
      a: {
        generatedAt: a.generatedAt || null,
        appVersion: (a.app && a.app.version) || null,
        counts: ca,
      },
      b: {
        generatedAt: b.generatedAt || null,
        appVersion: (b.app && b.app.version) || null,
        counts: cb,
      },
      total: changes.length,
      statusChanged: changes.filter((c) => c.kind === 'check-status').length,
      detailChanged: changes.filter((c) => c.kind === 'check-detail').length,
      versionChanged: changes.filter((c) => c.kind === 'version').length,
      added: changes.filter((c) => c.kind === 'check-added').length,
      removed: changes.filter((c) => c.kind === 'check-removed').length,
    };

    return { ok: true, identical: changes.length === 0, changes, summary };
  } catch (e) {
    return { ok: false, error: `对比快照失败：${e.message}` };
  }
}

module.exports = {
  // 主要 API
  buildSnapshot,
  exportSnapshot,
  compareSnapshots,
  // 供 crash-report.js 复用的脱敏工具
  maskUserPath,
  redactSensitive,
  redactText,
  readProjectInfo,
  // 常量
  SCHEMA,
  REPORT_FILE_NAME,
};
