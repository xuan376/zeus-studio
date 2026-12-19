/**
 * 命令 Adapter 层：把 13 个 zeus 命令收敛到一处
 *
 * 核心原则：
 *   ★ 成功判定只信「退出码 + 产物/探针」，终端文本只做事件补充
 *   ★ 解析失败落 Unknown，绝不抛异常
 *
 * 实测反例：
 *   appId 非法 / 缺 permissions 时，zeus build 退出码仍是 0，但 dist 无产物
 *   → 只看 exitCode 会把失败当成功
 */
'use strict';

const fs = require('node:fs');
const { resolveNodeExe } = require('./node-runtime');
const path = require('node:path');

// ---------------------------------------------------------------------------
// 事件类型
// ---------------------------------------------------------------------------
const EventType = {
  Started: 'started',
  Progress: 'progress',
  Succeeded: 'succeeded',
  Failed: 'failed',
  LoginRequired: 'login-required',
  LocalPreviewReady: 'local-preview-ready',
  Unknown: 'unknown',
};

// ---------------------------------------------------------------------------
// 输出解析器（流式 + 终局裁决）
// ---------------------------------------------------------------------------
class ZeusOutputParser {
  constructor() {
    this._buf = '';
    this.events = [];
    this.localUrl = null;
    this.distSnapshot = new Map(); // targetDir -> Set(fileName) 构建前快照
    this.distStats = new Map(); // targetDir -> Map(fileName, { mtimeMs, size })
  }

  /** 记录构建前 dist 快照，用于"产物存在性"判定 */
  snapshotDist(dir) {
    const dist = path.join(dir, 'dist');
    const set = new Set();
    const stats = new Map();
    try {
      if (fs.existsSync(dist)) {
        for (const f of fs.readdirSync(dist)) {
          if (!f.endsWith('.zab')) continue;
          set.add(f);
          try {
            const st = fs.statSync(path.join(dist, f));
            stats.set(f, { mtimeMs: st.mtimeMs, size: st.size });
          } catch (e) { /* ignore */ }
        }
      }
    } catch (e) { /* ignore */ }
    this.distSnapshot.set(dist, set);
    this.distStats.set(dist, stats);
    return set;
  }

  /** 构建后找出新增的 .zab（这才是"真的成功了"的硬证据） */
  newZabFiles(dir) {
    const dist = path.join(dir, 'dist');
    const before = this.distSnapshot.get(dist) || new Set();
    const beforeStats = this.distStats.get(dist) || new Map();
    const added = [];
    try {
      if (fs.existsSync(dist)) {
        for (const f of fs.readdirSync(dist)) {
          if (!f.endsWith('.zab')) continue;
          const full = path.join(dist, f);
          let st = null;
          try { st = fs.statSync(full); } catch (e) { /* ignore */ }
          const old = beforeStats.get(f);
          const changed = old && st && (st.mtimeMs > old.mtimeMs || st.size !== old.size);
          if (!before.has(f) || changed) added.push(full);
        }
      }
    } catch (e) { /* ignore */ }
    return added;
  }

  /** 流式喂入（长驻进程用） */
  feed(chunk) {
    this._buf += chunk;
    if (this._buf.length > 512 * 1024) this._buf = this._buf.slice(-256 * 1024);
    this._parseLines();
  }

  _parseLines() {
    const lines = this._buf.split(/\r?\n/);
    this._buf = lines.pop() || '';
    for (const raw of lines) {
      const line = stripAnsi(raw).trimEnd();
      if (!line) continue;
      this._classify(line);
    }
  }

  _classify(line) {
    // Local URL（--local 预览就绪的硬信号）
    const m = line.match(/Local URL:\s*([^\s]+)/);
    if (m) {
      this.localUrl = m[1];
      this.events.push({ type: EventType.LocalPreviewReady, url: m[1], raw: line });
      return;
    }
    if (/simulator connected/i.test(line)) {
      this.events.push({ type: EventType.Progress, phase: 'simulator-connected', raw: line });
      return;
    }
    if (/watching the changes/i.test(line)) {
      this.events.push({ type: EventType.Progress, phase: 'dev-ready', raw: line });
      return;
    }
    if (/\[ROLLUP\]|\[PNG2TGA\]|\[QJSC\]|\[RESIZE\]|rebuilding|rebuild done|building\.\.\./i.test(line)) {
      this.events.push({ type: EventType.Progress, phase: 'building', raw: line });
      return;
    }
    if (/login status|no login|Login URL:/i.test(line)) {
      this.events.push({ type: EventType.LoginRequired, raw: line });
      return;
    }
    if (/\[✘\]|\[ERROR\]|Error:|error:|ERR_USE_AFTER_CLOSE|is not a valid device|Please set at least one package/i.test(line)) {
      this.events.push({ type: EventType.Failed, raw: line });
      return;
    }
    this.events.push({ type: EventType.Unknown, raw: line });
  }

  /** 终局裁决：退出码 + 产物双条件 */
  finish({ dir, exitCode }) {
    this._parseLines();
    const added = dir ? this.newZabFiles(dir) : [];
    const hasErrorEvent = this.events.some((e) => e.type === EventType.Failed);
    // 出现明确的失败事件时，即使 dist 里已有同名/旧产物也不能判成功。
    const ok = exitCode === 0 && added.length > 0 && !hasErrorEvent;
    const errorEvents = this.events.filter((e) => e.type === EventType.Failed).map((e) => e.raw);
    const recentOutput = this.events.slice(-30).map((e) => e.raw).join('\n');
    return {
      ok,
      exitCode,
      artifacts: added,
      // 关键：退出码 0 但无产物 → 判失败（实测反例）
      verdict: ok ? 'succeeded'
        : (exitCode === 0 ? 'false-success' : 'failed'),
      events: this.events,
      localUrl: this.localUrl,
      hasErrorEvent,
      errorEvents,
      outputTail: recentOutput,
    };
  }
}

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

// ---------------------------------------------------------------------------
// 命令 Adapter
// ---------------------------------------------------------------------------
class ZeppCommandAdapter {
  constructor(processManager) {
    this.pm = processManager;
  }

  /** 版本探测（优先读 package.json，快且稳） */
  getVersion(zeusMain) {
    try {
      const pkgPath = path.join(path.dirname(path.dirname(zeusMain)), 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      return { ok: true, version: pkg.version, source: 'package.json' };
    } catch (e) {
      return { ok: false, version: null, error: e.message };
    }
  }

  /** build（短任务）：成功 = exit 0 且 dist 新增 .zab */
  async build({ cwd, target, zeusMain }) {
    const startedAt = Date.now();
    const parser = new ZeusOutputParser();
    parser.snapshotDist(cwd);
    const args = ['build'];
    if (target) args.push('-t', target);
    const h = this.pm.spawnZeus(args, { id: `build-${Date.now()}`, cwd, zeusMain });
    h.onStdout((s) => parser.feed(s));
    h.onStderr((s) => parser.feed(s));
    const { code } = await h.wait(180000);
    const result = parser.finish({ dir: cwd, exitCode: code });
    result.durationMs = Date.now() - startedAt;
    if (!result.ok) {
      const reason = result.hasErrorEvent
        ? `zeus 报错：${result.errorEvents.slice(0, 3).join('；').slice(0, 360)}`
        : result.verdict === 'false-success'
          ? 'zeus 退出码为 0，但 dist 中没有新增或更新的 .zab'
          : `zeus 构建失败（退出码 ${code}）`;
      result.error = result.error || reason;
      if (!result.outputTail) result.outputTail = result.events.slice(-20).map((e) => e.raw).join('\n');
    }
    return result;
  }

  /** preview --local（长驻）：就绪 = 打印 Local URL */
  previewLocal({ cwd, target, host, zeusMain, onEvent }) {
    const parser = new ZeusOutputParser();
    parser.snapshotDist(cwd);
    const args = ['preview', '--local', '--host', host];
    if (target) args.push('-t', target);
    const h = this.pm.spawnZeus(args, { id: `preview-${Date.now()}`, cwd, zeusMain });

    return new Promise((resolve) => {
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; resolve(r); } };
      const timer = setTimeout(() => done({ ok: false, reason: 'timeout', handle: h }), 180000);

      h.onStdout((s) => {
        parser.feed(s);
        const ev = parser.events[parser.events.length - 1];
        if (ev && onEvent) onEvent(ev);
        if (parser.localUrl) {
          clearTimeout(timer);
          // zpkd1:// + Local URL（实测）
          done({
            ok: true,
            handle: h,
            localUrl: parser.localUrl,
            zpkd1Url: 'zpkd1://' + parser.localUrl,
            snapshot: parser,
          });
        }
      });
      h.onExit((code) => {
        clearTimeout(timer);
        if (!parser.localUrl) done({ ok: false, reason: `exited(${code})`, handle: h, parser });
      });
    });
  }

  /** dev（长驻）：就绪 = 出现 watching the changes */
  dev({ cwd, target, zeusMain, onEvent }) {
    if (!target || typeof target !== 'string' || !target.trim()) {
      return Promise.resolve({
        ok: false,
        reason: 'missing-target',
        error: '未指定 dev 目标设备。请先选择设备显示名；无目标时 zeus 会等待交互输入。',
        handle: null,
      });
    }
    const parser = new ZeusOutputParser();
    const args = ['dev'];
    args.push('-t', target.trim());
    const h = this.pm.spawnZeus(args, { id: `dev-${Date.now()}`, cwd, zeusMain });

    return new Promise((resolve) => {
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; resolve(r); } };
      const timer = setTimeout(() => done({ ok: false, reason: 'timeout', error: 'dev 启动超时（180 秒）', handle: h }), 180000);

      h.onStdout((s) => {
        parser.feed(s);
        const ev = parser.events[parser.events.length - 1];
        if (ev && onEvent) onEvent(ev);
        const ready = parser.events.some((e) => e.phase === 'dev-ready');
        if (ready) { clearTimeout(timer); done({ ok: true, handle: h, parser }); }
      });
      h.onExit((code) => {
        clearTimeout(timer);
        done({ ok: false, reason: `exited(${code})`, error: `dev 进程提前退出（退出码 ${code}）`, handle: h, parser });
      });
    });
  }

  /** install --path（短任务）：成功 = exit 0 且无 "connect simulator failed" */
  async install({ zabPath, target, zeusMain, simulatorHost, simulatorPort }) {
    const args = ['install', '--path', zabPath];
    if (target) args.push('--target', target);
    if (simulatorHost) args.push('--simulatorHost', simulatorHost);
    if (simulatorPort) args.push('--simulatorPort', String(simulatorPort));
    const r = await this.pm.exec(require('./node-runtime').resolveNodeExe().nodeExe, [zeusMain, ...args], { timeout: 180000 });
    const out = stripAnsi(r.stdout + r.stderr);
    const ok = r.code === 0 && !/connect simulator failed|not a valid device/i.test(out);
    return { ok, exitCode: r.code, output: out };
  }

  /** status：解析 6 行输出（退出码不可靠） */
  async status({ zeusMain }) {
    const r = await this.pm.exec(require('./node-runtime').resolveNodeExe().nodeExe, [zeusMain, 'status'], { timeout: 30000 });
    const text = stripAnsi(r.stdout + r.stderr);
    const get = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
    return {
      ok: r.code === 0,
      login: get(/login status:\s*(.+)/),
      nickName: get(/nickName:\s*(.+)/),
      userID: get(/userID:\s*(.+)/),
      simulatorStatus: get(/simulator connect status:\s*(.+)/),
      simulatorHost: get(/simulator host:\s*(.+)/),
      simulatorPort: get(/simulator port:\s*(.+)/),
      raw: text,
    };
  }

  /** config set（预置 simulator_host/port，避免 dev/preview 弹交互） */
  async configSet(pairs, { zeusMain }) {
    const args = ['config', 'set', ...pairs.map(([k, v]) => `${k}=${v}`)];
    const r = await this.pm.exec(require('./node-runtime').resolveNodeExe().nodeExe, [zeusMain, ...args], { timeout: 30000 });
    return { ok: r.code === 0, output: stripAnsi(r.stdout + r.stderr) };
  }

  /** config list --json（以 JSON 为硬证据，不依赖退出码） */
  async configList({ zeusMain }) {
    const r = await this.pm.exec(require('./node-runtime').resolveNodeExe().nodeExe, [zeusMain, 'config', 'list', '--json'], { timeout: 30000 });
    try {
      const json = JSON.parse(r.stdout.trim());
      return { ok: true, config: json };
    } catch (e) {
      return { ok: false, error: 'invalid json', raw: r.stdout };
    }
  }
}

module.exports = { ZeppCommandAdapter, ZeusOutputParser, EventType, stripAnsi };
