/**
 * 进程层：Windows 进程树管理
 *
 * 实测结论：
 *   - 经 cmd.exe 启动的子进程，child.kill() 杀不掉孙进程（端口持续占用）
 *   - taskkill /T /F 能清干净，但要求根进程还活着
 *   - Job Object (KILL_ON_JOB_CLOSE) 在根进程被杀、应用崩溃时都能清干净（OS 关句柄兜底）
 *   - 启动任何 Electron 系程序前必须删除 ELECTRON_RUN_AS_NODE（否则静默 exit 0）
 *
 * 铁律：
 *   1. 只有本文件可以 require('child_process') / 调用 Win32
 *   2. 停止一律走 killTree（Job + taskkill 双保险），不用 SIGTERM
 *   3. 绝不做 detached 启动
 */
'use strict';

const { spawn } = require('node:child_process');
const { execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { resolveNodeExe } = require('./node-runtime');

// ---------------------------------------------------------------------------
// Job Object（koffi FFI，无原生编译）—— 主清理机制
// 实测：Electron 主进程内可用，无需 electron-rebuild
// ---------------------------------------------------------------------------
let JobObjectImpl = null;
let jobLoadError = null;

function loadJobObject() {
  if (JobObjectImpl !== null) return JobObjectImpl;
  try {
    JobObjectImpl = require('./win-job.js').JobObject;
  } catch (e) {
    jobLoadError = e.message;
    JobObjectImpl = false;
  }
  return JobObjectImpl;
}

// ---------------------------------------------------------------------------
// 环境净化：删除会破坏 Electron 系程序启动的环境变量
// 实测：ELECTRON_RUN_AS_NODE=1 会让模拟器静默 exit 0
// ---------------------------------------------------------------------------
function sanitizedEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

// ---------------------------------------------------------------------------
// 进程句柄
// ---------------------------------------------------------------------------
class ProcessHandle {
  /**
   * @param {string} id 业务标识（如 'build' / 'dev' / 'preview'）
   * @param {import('node:child_process').ChildProcess} child
   * @param {object} [opts]
   */
  constructor(id, child, opts = {}) {
    this.id = id;
    this.child = child;
    this.pid = child.pid;
    this.startedAt = Date.now();
    this.commandLine = opts.commandLine || '';
    this.cwd = opts.cwd || '';
    this.state = 'running'; // running | exited | killed
    this.exitCode = null;
    this.signal = null;
    this._job = null;
    this._stdoutBuf = '';
    this._stderrBuf = '';
    this._listeners = { stdout: [], stderr: [], exit: [] };
    this._killPromise = null;

    child.stdout?.on('data', (d) => {
      const s = d.toString('utf8');
      this._stdoutBuf += s;
      if (this._stdoutBuf.length > 2 * 1024 * 1024) this._stdoutBuf = this._stdoutBuf.slice(-1024 * 1024);
      this._listeners.stdout.forEach((fn) => fn(s));
    });
    child.stderr?.on('data', (d) => {
      const s = d.toString('utf8');
      this._stderrBuf += s;
      if (this._stderrBuf.length > 1024 * 1024) this._stderrBuf = this._stderrBuf.slice(-512 * 1024);
      this._listeners.stderr.forEach((fn) => fn(s));
    });
    child.on('exit', (code, signal) => {
      this.exitCode = code;
      this.signal = signal;
      if (this.state !== 'killed') this.state = 'exited';
      this._listeners.exit.forEach((fn) => fn(code, signal));
    });
    child.on('error', (err) => {
      this.state = 'exited';
      this._listeners.stderr.forEach((fn) => fn(`[spawn error] ${err.message}\n`));
      this._listeners.exit.forEach((fn) => fn(null, null));
    });

    // 挂 Job Object（若可用）
    const Job = loadJobObject();
    if (Job && this.pid) {
      try {
        this._job = new Job();
        this._job.assign(this.pid);
      } catch (e) {
        this._job = null; // 降级到 taskkill
      }
    }
  }

  get alive() {
    return this.state === 'running';
  }

  onStdout(fn) { this._listeners.stdout.push(fn); return this; }
  onStderr(fn) { this._listeners.stderr.push(fn); return this; }
  onExit(fn) { this._listeners.exit.push(fn); return this; }

  /** 等待进程退出 */
  wait(timeoutMs = 0) {
    return new Promise((resolve) => {
      if (this.state !== 'running') return resolve({ code: this.exitCode, signal: this.signal });
      let timer = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        resolve({ code: this.exitCode, signal: this.signal });
      };
      this.onExit(done);
      if (timeoutMs > 0) timer = setTimeout(done, timeoutMs);
    });
  }

  /**
   * 杀进程树（唯一停止方式）
   * 顺序：Job Object → taskkill /T /F → child.kill() 兜底
   */
  kill() {
    if (this._killPromise) return this._killPromise;
    this._killPromise = (async () => {
      this.state = 'killed';
      // 1) Job Object
      if (this._job) {
        try { this._job.terminate(1); } catch (e) { /* ignore */ }
      }
      // 2) taskkill /T /F（要求根进程还活着）
      await this._taskkill();
      // 3) 兜底
      try { if (this.child.exitCode === null && !this.child.killed) this.child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      await this.wait(2000);
      // 释放 Job 句柄
      if (this._job) {
        try { this._job.close(); } catch (e) { /* ignore */ }
        this._job = null;
      }
      return { code: this.exitCode, signal: this.signal };
    })();
    return this._killPromise;
  }

  _taskkill() {
    if (!this.pid) return Promise.resolve();
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(this.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
  }
}

// ---------------------------------------------------------------------------
// ProcessManager：单点收口所有子进程
// ---------------------------------------------------------------------------
class ProcessManager {
  constructor() {
    /** @type {Map<string, ProcessHandle>} */
    this.handles = new Map();
    this._ledgerPath = path.join(os.tmpdir(), 'zeus-studio-processes.json');
    this._seq = 0;
  }

  /**
   * 启动 zeus 命令（首选直接 node 跑 bin/main.js，避开 .cmd shim 与引号陷阱）
   * 实测：spawn('zeus') → ENOENT；spawn('zeus.cmd') → EINVAL
   */
  spawnZeus(args, opts = {}) {
    const zeusMain = opts.zeusMain || resolveZeusMain();
    if (!zeusMain) throw new Error('未找到 zeus-cli（请先在环境管家安装）');
    // ★ 关键：必须用真实 node.exe，不能用 process.execPath（Electron 里那是 electron.exe）
    const { nodeExe, usable } = resolveNodeExe();
    if (!usable) throw new Error('未找到可用的 node.exe，无法运行 zeus-cli');
    const id = opts.id || `zeus-${++this._seq}`;
    const cwd = opts.cwd || process.cwd();
    const child = spawn(nodeExe, [zeusMain, ...args], {
      cwd,
      env: sanitizedEnv(opts.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const handle = new ProcessHandle(id, child, {
      commandLine: `${nodeExe} ${zeusMain} ${args.join(' ')}`,
      cwd,
    });
    this.handles.set(id, handle);
    this._persistLedger();
    handle.onExit(() => this._persistLedger());
    return handle;
  }

  /** 通用命令执行（短任务）：返回 { code, stdout, stderr } */
  exec(command, args = [], opts = {}) {
    return new Promise((resolve) => {
      const child = spawn(command, args, {
        cwd: opts.cwd || process.cwd(),
        env: sanitizedEnv(opts.env),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
      const timer = opts.timeout ? setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      }, opts.timeout) : null;
      child.on('exit', (code) => {
        if (timer) clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: stderr + `\n[spawn error] ${err.message}` });
      });
    });
  }

  get(id) { return this.handles.get(id) || null; }

  list() { return Array.from(this.handles.values()); }

  /** 停止指定进程 */
  async kill(id) {
    const h = this.handles.get(id);
    if (!h) return false;
    await h.kill();
    this.handles.delete(id);
    this._persistLedger();
    return true;
  }

  /** 停止全部（应用退出前必须调用） */
  async killAll() {
    const ids = Array.from(this.handles.keys());
    await Promise.all(ids.map((id) => this.kill(id).catch(() => {})));
    return ids.length;
  }

  /** 进程台账（崩溃恢复用；必须验明正身才允许杀） */
  _persistLedger() {
    try {
      const entries = this.list().filter((h) => h.alive).map((h) => ({
        id: h.id, pid: h.pid, startedAt: h.startedAt, commandLine: h.commandLine, cwd: h.cwd,
      }));
      fs.writeFileSync(this._ledgerPath, JSON.stringify({ instance: process.pid, at: Date.now(), entries }, null, 2));
    } catch (e) { /* ignore */ }
  }

  readLedger() {
    try { return JSON.parse(fs.readFileSync(this._ledgerPath, 'utf8')); } catch (e) { return null; }
  }
}

// ---------------------------------------------------------------------------
// zeus-cli 定位（多路径探测）
// ---------------------------------------------------------------------------
function resolveZeusMain() {
  const candidates = [];
  const appdata = process.env.APPDATA;
  if (appdata) {
    candidates.push(path.join(appdata, 'npm', 'node_modules', '@zeppos', 'zeus-cli', 'bin', 'main.js'));
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(path.join(localAppData, 'npm', 'node_modules', '@zeppos', 'zeus-cli', 'bin', 'main.js'));
  }
  // PATH 里逐个目录找
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, 'node_modules', '@zeppos', 'zeus-cli', 'bin', 'main.js'));
  }
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch (e) { /* ignore */ }
  }
  return null;
}

module.exports = { ProcessManager, ProcessHandle, resolveZeusMain, sanitizedEnv, loadJobObject };
