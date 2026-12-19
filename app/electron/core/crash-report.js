/**
 * 崩溃现场归档
 *
 * 用途：一键打包现场，便于自查或提 issue。
 *   「一键打包：错误日志 + 触发时的代码快照 + app.json + 环境报告 → 一个 zip。
 *     用于自查或提 issue。」
 *
 * 设计要点：
 *   - 复用 logs.js（LogManager 环形缓冲 + 落盘会话文件）与 environment.js（10 项体检）
 *   - 环境部分直接复用 env-snapshot.js 的 buildSnapshot，保证同一份口径
 *   - zip 由 jszip 生成（已在 dependencies，不引入新依赖）
 *   - 全部函数不抛异常：失败一律返回 { ok:false, error }
 *
 * zip 内结构（与需求文档一致）：
 *   crash-report-<timestamp>/
 *     report.json        结构化信息（本模块 collectCrashReport 的结果）
 *     error.txt          错误与堆栈（人眼可读）
 *     logs/session.log   最近日志（默认最后 500 行）
 *     project/app.json   项目配置（如果有）
 *     environment.json   环境快照
 *
 * 导出：
 *   collectCrashReport({ projectDir, logManager, envCheck, error, context }) -> Promise<report>
 *   exportCrashReport(report, destPath)  -> Promise<{ok, path, size, files}>
 *   getRecentCrashes(logDir, limit)      -> {ok, dir, crashes[]}
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// 脱敏工具与环境快照复用（同一份口径，避免两套逻辑漂移）
const {
  buildSnapshot,
  maskUserPath,
  redactSensitive,
  redactText,
} = require('./env-snapshot');

const SCHEMA = 'zeus-studio/crash-report@1';
const DEFAULT_LOG_LINES = 500;     // 最近的日志（最后 500 行）
const MAX_LINE_CHARS = 4000;       // 单行超长截断，避免 zip 爆炸
const MAX_LOG_BYTES = 4 * 1024 * 1024; // 会话日志最多读 4MB
const CRASH_DIR_NAME = 'crash-reports';

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function tsForName(iso) {
  // 2026-12-15T14:01:44.123Z -> 2026-12-15T14-01-44-123Z（文件名安全）
  return String(iso || new Date().toISOString()).replace(/[:.]/g, '-');
}

function safeStat(p) {
  try { return fs.statSync(p); } catch (e) { return null; }
}

/** 把任意 error 形态（Error / string / object / undefined）规范化 */
function normalizeError(err) {
  if (!err) return { name: null, message: null, stack: null, code: null, cause: null };
  if (err instanceof Error) {
    return {
      name: err.name || 'Error',
      message: err.message || String(err),
      stack: err.stack || null,
      code: err.code ?? null,
      cause: err.cause ? normalizeError(err.cause) : null,
      // 附加属性（如 fs 错误的 path）
      extra: (() => {
        try {
          const out = {};
          for (const k of Object.keys(err)) {
            if (['name', 'message', 'stack', 'cause'].includes(k)) continue;
            out[k] = err[k];
          }
          return Object.keys(out).length ? out : null;
        } catch (e) { return null; }
      })(),
    };
  }
  if (typeof err === 'string') return { name: 'Error', message: err, stack: null, code: null, cause: null };
  if (typeof err === 'object') {
    return {
      name: err.name || 'Error',
      message: err.message || (() => { try { return JSON.stringify(err); } catch (e) { return String(err); } })(),
      stack: err.stack || null,
      code: err.code ?? null,
      cause: null,
      extra: err,
    };
  }
  return { name: 'Error', message: String(err), stack: null, code: null, cause: null };
}

/** 读取文件尾部若干行（大文件只读尾部 4MB，避免崩溃时卡死） */
function readTailLines(file, maxLines) {
  try {
    const st = safeStat(file);
    if (!st || !st.isFile()) return { ok: false, error: '文件不存在', lines: [], file: null };
    const readBytes = Math.min(st.size, MAX_LOG_BYTES);
    const start = Math.max(0, st.size - readBytes);
    const fd = fs.openSync(file, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(readBytes);
      const n = fs.readSync(fd, buf, 0, readBytes, start);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      try { fs.closeSync(fd); } catch (e) { /* ignore */ }
    }
    // 若从文件中间开始读，丢掉第一行（可能被截断）
    let lines = text.split(/\r?\n/);
    if (start > 0) lines = lines.slice(1);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    const tail = lines.slice(-maxLines).map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)} …[truncated]` : l));
    return { ok: true, file: maskUserPath(file), totalLines: total, lines: tail, truncatedByLines: total > maxLines, truncatedByBytes: start > 0 };
  } catch (e) {
    return { ok: false, error: e.message, lines: [], file: maskUserPath(file) };
  }
}

/** 从 LogManager 取最近日志（内存环形缓冲，兜底路径） */
function logsFromManager(logManager, maxLines) {
  const out = { ok: false, source: null, lines: [], file: null, total: 0 };
  try {
    if (!logManager || typeof logManager.query !== 'function') return out;
    const r = logManager.query({ limit: maxLines });
    const rows = (r && r.rows) || [];
    out.ok = true;
    out.source = 'log-manager-buffer';
    out.total = (r && r.total) || rows.length;
    out.lines = rows.map((row) => {
      const ts = new Date(row.ts).toISOString();
      const text = String(row.text || '');
      const clipped = text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)} …[truncated]` : text;
      return `[${ts}] [${row.source}] [${row.level}] ${clipped}`;
    });
    try {
      const st = typeof logManager.stats === 'function' ? logManager.stats() : null;
      if (st && st.sessionFile) out.file = maskUserPath(st.sessionFile);
    } catch (e) { /* ignore */ }
    return out;
  } catch (e) {
    out.error = e.message;
    return out;
  }
}

/**
 * 采集最近的日志（最后 maxLines 行）
 * 优先读落盘的会话文件（最完整，含崩溃前已 flush 的内容），
 * 落盘不可用时退回 LogManager 内存环形缓冲。
 */
function collectLogs(logManager, maxLines = DEFAULT_LOG_LINES) {
  const result = { source: null, file: null, lines: [], totalLines: 0, truncated: false, errors: [] };
  let sessionFile = null;
  try {
    if (logManager) {
      const st = typeof logManager.stats === 'function' ? logManager.stats() : null;
      if (st && st.sessionFile) sessionFile = st.sessionFile;
      if (!sessionFile && logManager.logDir) {
        // 兜底：取 logDir 下最新的 session-*.log
        const entries = fs.readdirSync(logManager.logDir)
          .filter((f) => /^session-.*\.log$/i.test(f))
          .map((f) => ({ f, m: safeStat(path.join(logManager.logDir, f)) }))
          .filter((x) => x.m)
          .sort((a, b) => b.m.mtimeMs - a.m.mtimeMs);
        if (entries.length) sessionFile = path.join(logManager.logDir, entries[0].f);
      }
    }
  } catch (e) {
    result.errors.push(`定位会话日志失败：${e.message}`);
  }

  if (sessionFile) {
    const r = readTailLines(sessionFile, maxLines);
    if (r.ok) {
      result.source = 'session-file';
      result.file = r.file;
      result.lines = r.lines;
      result.totalLines = r.totalLines;
      result.truncated = !!(r.truncatedByLines || r.truncatedByBytes);
      return result;
    }
    result.errors.push(`读取会话日志失败：${r.error}`);
  }

  const m = logsFromManager(logManager, maxLines);
  if (m.ok) {
    result.source = m.source;
    result.file = m.file;
    result.lines = m.lines;
    result.totalLines = m.total;
    result.truncated = m.total > m.lines.length;
    return result;
  }
  if (m.error) result.errors.push(`读取内存日志失败：${m.error}`);
  result.source = 'none';
  return result;
}

/** 进程台账（ProcessManager 写在 os.tmpdir()，见 process.js#_persistLedger） */
function collectProcesses() {
  const ledgerPath = path.join(os.tmpdir(), 'zeus-studio-processes.json');
  const out = {
    ledgerPath: maskUserPath(ledgerPath),
    found: false,
    instance: null,
    at: null,
    entries: [],
    current: {
      pid: process.pid,
      ppid: process.ppid ?? null,
      uptimeSec: Math.round(process.uptime()),
      memoryMB: (() => {
        try { return Math.round((process.memoryUsage().rss / (1024 ** 2)) * 10) / 10; } catch (e) { return null; }
      })(),
      versions: {
        electron: process.versions.electron || null,
        node: process.versions.node || null,
        chrome: process.versions.chrome || null,
      },
    },
  };
  try {
    if (fs.existsSync(ledgerPath)) {
      const raw = fs.readFileSync(ledgerPath, 'utf8');
      const j = JSON.parse(raw);
      out.found = true;
      out.instance = j.instance ?? null;
      out.at = j.at ?? null;
      out.entries = Array.isArray(j.entries) ? j.entries : [];
    }
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

/** 读取项目 app.json（原文 + 解析结果） */
function collectProject(projectDir) {
  if (!projectDir) return { found: false, dir: null, appJson: null };
  const dir = path.resolve(String(projectDir));
  const out = {
    found: false,
    dir: maskUserPath(dir),
    appJson: { found: false, path: maskUserPath(path.join(dir, 'app.json')), raw: null, json: null },
    packageJson: { found: false },
  };
  try {
    out.found = fs.existsSync(dir);
    if (!out.found) { out.error = '目录不存在'; return out; }

    const appJsonPath = path.join(dir, 'app.json');
    if (fs.existsSync(appJsonPath)) {
      out.appJson.found = true;
      try {
        const raw = fs.readFileSync(appJsonPath, 'utf8');
        // 原文保留（便于 issue 复现），但先做文本级脱敏
        out.appJson.raw = redactText(raw).slice(0, 512 * 1024);
        try {
          out.appJson.json = redactSensitive(JSON.parse(raw.replace(/^\uFEFF/, '')));
        } catch (e) {
          out.appJson.parseError = e.message;
        }
      } catch (e) {
        out.appJson.error = e.message;
      }
    }

    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const j = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        out.packageJson = {
          found: true,
          name: j.name ?? null,
          version: j.version ?? null,
          dependencies: redactSensitive(j.dependencies || null),
          devDependencies: redactSensitive(j.devDependencies || null),
        };
      } catch (e) {
        out.packageJson = { found: true, error: e.message };
      }
    }

    // 「触发时的代码快照」：只列清单与大小，不打包源码
    // 依据：源码可能很大且含业务敏感内容，提 issue 只需要目录结构与文件清单
    const tree = [];
    const walk = (base, rel, depth) => {
      if (depth > 2) return;
      let ents = [];
      try { ents = fs.readdirSync(path.join(base, rel), { withFileTypes: true }); } catch (e) { return; }
      for (const ent of ents.slice(0, 200)) {
        if (['node_modules', '.git', 'dist', '.zepp'].includes(ent.name)) continue;
        const r = rel ? `${rel}/${ent.name}` : ent.name;
        const st = safeStat(path.join(base, r));
        tree.push({ path: r, type: ent.isDirectory() ? 'dir' : 'file', size: st ? st.size : null });
        if (ent.isDirectory()) walk(base, r, depth + 1);
      }
    };
    walk(dir, '', 0);
    out.fileTree = tree.slice(0, 500);
    out.fileTreeTruncated = tree.length > 500;
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

// ---------------------------------------------------------------------------
// API 1：collectCrashReport
// ---------------------------------------------------------------------------
/**
 * 收集崩溃现场。
 *
 * @param {object} [opts]
 * @param {string|null} [opts.projectDir] 当前项目目录（可选）
 * @param {object|null} [opts.logManager] logs.LogManager 实例（复用环形缓冲 + 会话文件）
 * @param {object|null} [opts.envCheck]   environment.runEnvironmentCheck() 的结果
 * @param {Error|string|object} [opts.error] 触发崩溃的错误
 * @param {object} [opts.context]         额外上下文（操作名 / IPC 通道 / 用户动作等）
 * @param {number} [opts.logLines]        日志行数，默认 500
 * @param {boolean} [opts.includeEnvironment] 是否构建环境快照，默认 true
 * @returns {Promise<object>} report；失败返回 { ok:false, error }
 */
async function collectCrashReport({
  projectDir = null,
  logManager = null,
  envCheck = null,
  error = null,
  context = null,
  logLines = DEFAULT_LOG_LINES,
  includeEnvironment = true,
} = {}) {
  try {
    const generatedAt = new Date().toISOString();
    const err = normalizeError(error);

    // 环境：复用环境快照口径（失败不影响主流程）
    let environment = null;
    let environmentError = null;
    if (includeEnvironment) {
      const snap = await buildSnapshot({ envCheck, projectDir });
      if (snap && snap.ok) environment = snap;
      else environmentError = (snap && snap.error) || '环境快照生成失败';
    } else {
      environmentError = '本次未采集环境快照';
    }

    const logs = collectLogs(logManager, logLines);
    const processes = collectProcesses();
    const project = collectProject(projectDir);

    const report = {
      ok: true,
      schema: SCHEMA,
      kind: 'crash-report',
      generatedAt,
      // 错误信息 + 堆栈
      error: err,
      // 时间
      time: {
        iso: generatedAt,
        local: (() => { try { return new Date().toLocaleString('zh-CN', { hour12: false }); } catch (e) { return null; } })(),
        timezone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return null; } })(),
        processUptimeSec: Math.round(process.uptime()),
      },
      // 应用 / 系统版本
      app: {
        version: (environment && environment.app && environment.app.version) || readOwnVersion(),
        electron: process.versions.electron || null,
        node: process.versions.node || null,
        chrome: process.versions.chrome || null,
        packaged: !!(process.resourcesPath && !process.defaultApp),
      },
      system: (environment && environment.system) || {
        platform: process.platform,
        arch: process.arch,
        release: (() => { try { return os.release(); } catch (e) { return null; } })(),
      },
      // 环境状态（10 项体检 + zeus/npm/设备）
      environment,
      environmentError,
      environmentCheckSummary: envCheck
        ? {
          when: envCheck.when || null,
          counts: envCheck.counts || null,
          blockers: envCheck.blockers || [],
          warnings: envCheck.warnings || [],
          checks: redactSensitive((envCheck.checks || []).map((c) => ({
            id: c.id, label: c.label, status: c.status, detail: c.detail, fixable: c.fixable,
          }))),
        }
        : null,
      // 当前项目快照（app.json 内容）
      project,
      // 最近的日志（最后 500 行）
      logs: {
        source: logs.source,
        file: logs.file,
        totalLines: logs.totalLines,
        returnedLines: logs.lines.length,
        truncated: logs.truncated,
        errors: logs.errors,
        lines: logs.lines.map((l) => redactText(l)),
      },
      // 进程台账：崩溃后需要能找回残留子进程
      processes,
      // 触发上下文
      context: redactSensitive(context),
      notes: [
        '本报告由 Zeus Studio 崩溃现场归档功能生成',
        '路径中的用户名已脱敏为 <user>；含 token/key/password/secret 的字段及账号昵称/ID 已替换为 <redacted>',
        '代码快照只包含目录与文件清单，不含源码内容',
      ],
    };

    // 兜底整体脱敏（错误信息里可能夹带路径/凭据）
    return redactSensitive(report);
  } catch (e) {
    return { ok: false, error: `收集崩溃现场失败：${e.message}` };
  }
}

/** 读本应用版本（buildSnapshot 不可用时的兜底） */
function readOwnVersion() {
  try {
    const p = path.join(__dirname, '..', '..', 'package.json');
    return JSON.parse(fs.readFileSync(p, 'utf8')).version || null;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// API 2：exportCrashReport（打包 zip）
// ---------------------------------------------------------------------------
/** 生成 error.txt 内容（人眼可读） */
function buildErrorTxt(report) {
  const r = report || {};
  const e = r.error || {};
  const lines = [];
  lines.push('=== Zeus Studio 崩溃报告 ===');
  lines.push(`生成时间: ${r.generatedAt || '(未知)'}`);
  lines.push(`应用版本: ${(r.app && r.app.version) || '(未知)'}`);
  lines.push(`Electron : ${(r.app && r.app.electron) || '(未知)'}`);
  lines.push(`Node     : ${(r.app && r.app.node) || '(未知)'}`);
  lines.push(`系统     : ${(r.system && (r.system.platform + ' ' + r.system.arch + ' ' + (r.system.release || ''))) || '(未知)'}`);
  lines.push('');
  lines.push('--- 错误信息 ---');
  lines.push(`名称: ${e.name || '(无)'}`);
  lines.push(`信息: ${e.message || '(无)'}`);
  if (e.code !== null && e.code !== undefined) lines.push(`代码: ${e.code}`);
  lines.push('');
  lines.push('--- 堆栈 ---');
  lines.push(e.stack || '(无堆栈)');
  if (e.cause) {
    lines.push('');
    lines.push('--- 原因链 (cause) ---');
    lines.push(`${e.cause.name || ''}: ${e.cause.message || ''}`);
    lines.push(e.cause.stack || '');
  }
  if (r.context) {
    lines.push('');
    lines.push('--- 触发上下文 ---');
    try { lines.push(JSON.stringify(r.context, null, 2)); } catch (err) { lines.push(String(r.context)); }
  }
  return redactText(lines.join('\n'));
}

/** 根据 report 生成 zip 内文件清单：{ 内部路径: 字符串内容 } */
function buildZipEntries(report) {
  const entries = {};
  const errText = buildErrorTxt(report);
  entries['report.json'] = JSON.stringify(report, null, 2);
  entries['error.txt'] = errText;
  // 日志：优先用已收集的行，保持与 report.json 内一致
  const logLines = (report.logs && report.logs.lines) || [];
  entries['logs/session.log'] = logLines.length
    ? logLines.join('\n')
    : '(没有可用的日志：logManager 未提供或会话日志尚未落盘)\n';
  // 项目配置
  const appRaw = report.project && report.project.appJson && report.project.appJson.raw;
  if (appRaw) {
    entries['project/app.json'] = appRaw;
  } else if (report.project && report.project.appJson && report.project.appJson.json) {
    entries['project/app.json'] = JSON.stringify(report.project.appJson.json, null, 2);
  }
  // 环境快照
  if (report.environment) {
    entries['environment.json'] = JSON.stringify(report.environment, null, 2);
  }
  return entries;
}

/**
 * 把崩溃报告打包成 zip（jszip）。
 *
 * @param {object} report       collectCrashReport 的结果
 * @param {string} [destPath]   目标：.zip 文件路径，或目录（目录内自动命名 crash-report-<ts>.zip）
 *                              省略时写到 <logDir 或系统临时目录>/crash-reports/
 * @returns {Promise<{ok:boolean, path?:string, size?:number, files?:string[], entryCount?:number, error?:string}>}
 */
async function exportCrashReport(report, destPath) {
  try {
    if (!report || typeof report !== 'object') {
      return { ok: false, error: '崩溃报告内容为空或不是对象' };
    }
    let JSZip;
    try {
      JSZip = require('jszip');
    } catch (e) {
      return { ok: false, error: `jszip 不可用：${e.message}` };
    }

    const safeReport = redactSensitive(report);
    const generatedAt = safeReport.generatedAt || new Date().toISOString();
    const stamp = tsForName(generatedAt);
    const rootDir = `crash-report-${stamp}`;
    const entries = buildZipEntries(safeReport);

    const zip = new JSZip();
    for (const name of Object.keys(entries)) {
      zip.file(`${rootDir}/${name}`, entries[name]);
    }

    // 目标路径解析
    let file;
    if (!destPath) {
      // 未指定落点时统一放系统临时目录（与 getRecentCrashes 的兜底扫描目录一致）
      const dir = path.join(os.tmpdir(), 'zeus-studio', CRASH_DIR_NAME);
      file = path.join(dir, `${rootDir}.zip`);
    } else {
      const p = path.resolve(String(destPath));
      let isDir = false;
      try { isDir = fs.existsSync(p) && fs.statSync(p).isDirectory(); } catch (e) { /* ignore */ }
      if (isDir || /[\\/]$/.test(String(destPath))) file = path.join(p, `${rootDir}.zip`);
      else if (/\.zip$/i.test(p)) file = p;
      else file = path.join(p, `${rootDir}.zip`);
    }

    fs.mkdirSync(path.dirname(file), { recursive: true });
    const buf = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    fs.writeFileSync(file, buf);
    const st = safeStat(file);

    return {
      ok: true,
      path: maskUserPath(file),
      size: st ? st.size : buf.length,
      bytes: st ? st.size : buf.length,
      files: Object.keys(entries).map((n) => `${rootDir}/${n}`),
      entryCount: Object.keys(entries).length,
      rootDir,
      generatedAt,
    };
  } catch (e) {
    return { ok: false, error: `导出崩溃报告失败：${e.message}` };
  }
}

// ---------------------------------------------------------------------------
// API 3：getRecentCrashes（历史崩溃报告列表）
// ---------------------------------------------------------------------------
/**
 * 列出历史崩溃报告文件（zip / json）。
 * 扫描范围：logDir 本身 + logDir/crash-reports（exportCrashReport 的默认落点）。
 *
 * @param {string} logDir  日志目录（通常是 app.getPath('userData')/logs）
 * @param {number} [limit] 最多返回条数，默认 20
 * @returns {{ok:boolean, dir?:string, dirs?:string[], crashes?:Array, error?:string}}
 */
function getRecentCrashes(logDir, limit = 20, options = {}) {
  try {
    const max = Math.max(1, Math.min(500, Number(limit) || 20));
    const dirs = [];
    if (logDir) {
      dirs.push(path.resolve(String(logDir)));
      dirs.push(path.join(path.resolve(String(logDir)), CRASH_DIR_NAME));
      // 兼容直接传入 userData 的调用：实际崩溃归档落盘在 userData/crashes。
      dirs.push(path.join(path.resolve(String(logDir)), 'crashes'));
    }
    // 兜底：临时目录里的默认落点也纳入扫描
    dirs.push(path.join(os.tmpdir(), 'zeus-studio', CRASH_DIR_NAME));

    const seen = new Set();
    const crashes = [];
    const scanned = [];
    for (const dir of dirs) {
      const key = dir.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let st = null;
      try { st = fs.statSync(dir); } catch (e) { continue; }
      if (!st.isDirectory()) continue;
      scanned.push(maskUserPath(dir));
      let names = [];
      try { names = fs.readdirSync(dir); } catch (e) { continue; }
      for (const name of names) {
        // 只认崩溃报告产物：zip 包或 report.json
        const isZip = /^crash-report-.*\.zip$/i.test(name);
        const isJson = /^crash-report-.*\.json$/i.test(name);
        if (!isZip && !isJson) continue;
        const full = path.join(dir, name);
        const fst = safeStat(full);
        if (!fst || !fst.isFile()) continue;
        crashes.push({
          name,
          path: maskUserPath(full),
          ...(options.includeFsPath ? { fsPath: full } : {}),
          size: fst.size,
          mtime: fst.mtimeMs,
          mtimeIso: new Date(fst.mtimeMs).toISOString(),
          type: isZip ? 'zip' : 'json',
        });
      }
    }

    crashes.sort((a, b) => b.mtime - a.mtime);
    return {
      ok: true,
      dir: logDir ? maskUserPath(path.resolve(String(logDir))) : null,
      dirs: scanned,
      total: crashes.length,
      crashes: crashes.slice(0, max),
    };
  } catch (e) {
    return { ok: false, error: `列出历史崩溃报告失败：${e.message}` };
  }
}

module.exports = {
  collectCrashReport,
  exportCrashReport,
  getRecentCrashes,
  // 便于单测 / 复用
  normalizeError,
  buildErrorTxt,
  collectLogs,
  DEFAULT_LOG_LINES,
  SCHEMA,
  CRASH_DIR_NAME,
};
