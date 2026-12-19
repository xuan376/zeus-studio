/**
 * Bridge 连接
 *
 * 依据官方源码 modules/bridge.js：
 *   - `zeus bridge` 进入 vorpal REPL，提示符是 `bridge$`
 *   - 可用命令：connect / install / uninstall / screenshot / help / exit
 *   - 需要 PTY（vorpal 是交互式 REPL，非 TTY 下会崩）
 *
 * 版本要求（官方文档）：
 *   Zepp CLI >= 1.1.0 / Zepp Simulator >= 1.0.8 / Zepp App >= 6.9.0
 *
 * 使用场景：
 *   - 连接在线的手表或模拟器
 *   - 通过 Bridge 安装应用、卸载、截图
 *   - 真机日志承接（部分）
 *
 * ★ 诚实边界：真机日志的完整采集依赖 Zepp App，我们只能承接 Bridge 能拿到的部分。
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// ★ 实测：提示符形如 "\u001b[13;1Hbridge$ \u001b[?25h"
//   前后都有 ANSI 控制序列，所以不能用行尾锚点，只匹配 "bridge$" 本身
const PROMPT_RE = /bridge\$/;
const DEFAULT_READY_TIMEOUT = 30000;
const COMMAND_TIMEOUT = 120000;

class BridgeSession {
  constructor({ zeusMain, nodeExe, cwd, onOutput, onStateChange }) {
    this.zeusMain = zeusMain;
    this.nodeExe = nodeExe;
    // ★ 实测：zeus bridge 必须在项目根目录执行，否则报
    //   "[✘] You must execute the Zeus command in the project's root directory."
    this.cwd = cwd || process.cwd();
    this.onOutput = onOutput || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.pty = null;
    this.buffer = '';
    this.state = 'idle';   // idle | starting | ready | busy | closed | error
    this.error = null;
    this.connected = false;
    this._waiters = [];
  }

  getState() {
    return {
      state: this.state,
      connected: this.connected,
      error: this.error,
      // 最后 2000 字符输出，供 UI 展示
      tail: this.buffer.slice(-2000),
    };
  }

  _emit() {
    const s = this.getState();
    try { this.onStateChange(s); } catch (e) { /* ignore */ }
    // 唤醒等待者
    const waiters = this._waiters.slice();
    this._waiters.length = 0;
    for (const w of waiters) w(s);
  }

  /** 等待某个条件（或超时） */
  _waitUntil(predicate, timeoutMs) {
    return new Promise((resolve) => {
      if (predicate(this.getState())) return resolve(this.getState());
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(this.getState());
      }, timeoutMs);
      const check = (s) => {
        if (done) return;
        if (predicate(s)) {
          done = true;
          clearTimeout(timer);
          resolve(s);
        } else {
          this._waiters.push(check);   // 继续等下一个状态变化
        }
      };
      this._waiters.push(check);
    });
  }

  /**
   * 启动 Bridge（需要 PTY）
   * @returns {Promise<{ok, error?, state?}>}
   */
  async start(timeoutMs = DEFAULT_READY_TIMEOUT) {
    if (this.pty) return { ok: false, error: 'Bridge 已在运行' };

    // 动态加载 node-pty（原生模块，可能加载失败）
    let pty;
    try {
      pty = require('node-pty');
    } catch (e) {
      this.state = 'error';
      this.error = `node-pty 加载失败：${e.message}`;
      this._emit();
      return { ok: false, error: this.error };
    }

    this.state = 'starting';
    this.buffer = '';
    this.error = null;
    this.connected = false;
    this._emit();

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    try {
      this.pty = pty.spawn(this.nodeExe, [this.zeusMain, 'bridge'], {
        name: 'xterm-256color',
        cols: 120,
        rows: 30,
        cwd: this.cwd,
        env,
      });
    } catch (e) {
      this.state = 'error';
      this.error = `启动失败：${e.message}`;
      this.pty = null;
      this._emit();
      return { ok: false, error: this.error };
    }

    this.pty.onData((d) => {
      this.buffer += d;
      // 限制缓冲
      if (this.buffer.length > 200 * 1024) this.buffer = this.buffer.slice(-100 * 1024);
      try { this.onOutput(d); } catch (e) { /* ignore */ }
      // 检测提示符
      if (this.state === 'starting' && PROMPT_RE.test(this.buffer)) {
        this.state = 'ready';
        this._emit();
      }
    });

    this.pty.onExit(({ exitCode }) => {
      this.state = 'closed';
      this.error = exitCode === 0 ? null : `Bridge 退出（code ${exitCode}）`;
      if (this.pty) this.pty._exited = true;   // 供 stop() 轮询检测
      this.pty = null;
      this._emit();
    });

    // 等提示符出现
    const s = await this._waitUntil(
      (st) => st.state === 'ready' || st.state === 'closed' || st.state === 'error',
      timeoutMs
    );

    if (s.state === 'ready') return { ok: true, state: s };
    return { ok: false, error: s.error || '等待 Bridge 提示符超时', state: s };
  }

  /**
   * 执行一条命令并等提示符回来
   * ★ 实测：zeus bridge 是 vorpal REPL，命令执行完会重新打印 "bridge$ "。
   *   判定完成 = 命令回显之后再次出现提示符。
   */
  async runCommand(cmd, timeoutMs = COMMAND_TIMEOUT) {
    if (!this.pty || this.state !== 'ready') {
      return { ok: false, error: 'Bridge 未就绪' };
    }
    this.state = 'busy';
    this._emit();
    const mark = this.buffer.length;

    try {
      this.pty.write(cmd + '\r');
    } catch (e) {
      this.state = 'ready';
      this._emit();
      return { ok: false, error: `写入失败：${e.message}` };
    }

    // 轮询等待提示符重新出现
    const startTime = Date.now();
    let completed = false;
    while (Date.now() - startTime < timeoutMs) {
      await new Promise((r) => setTimeout(r, 100));
      if (this.state === 'closed') break;
      const out = this.buffer.slice(mark);
      // 输出里出现提示符即视为完成（回显的命令行后面会跟提示符）
      if (PROMPT_RE.test(out)) {
        completed = true;
        break;
      }
    }

    const output = this.buffer.slice(mark);
    if (this.state !== 'closed') {
      this.state = 'ready';
      this._emit();
    }
    return {
      ok: completed,
      output,
      error: completed ? null : (this.state === 'closed' ? 'Bridge 已关闭' : '命令超时'),
    };
  }

  /** 连接在线设备（手表或模拟器） */
  async connect() {
    const r = await this.runCommand('connect', 60000);
    // 检测连接结果
    const out = r.output || '';
    if (/No connectable online App or Simulator/i.test(out)) {
      return { ok: false, error: '没有可连接的在线设备（手表或模拟器）', output: out };
    }
    if (/Which online target|Use arrow keys/i.test(out)) {
      // 需要选择目标 → 发送回车选第一个
      const r2 = await this.runCommand('', 60000);
      this.connected = true;
      this._emit();
      return { ok: true, output: out + '\n' + (r2.output || '') };
    }
    if (/connected|success/i.test(out)) {
      this.connected = true;
      this._emit();
      return { ok: true, output: out };
    }
    return { ok: r.ok, output: out, error: r.error };
  }

  /** 通过 Bridge 安装应用 */
  async install(target) {
    const cmd = target ? `install -t "${target}"` : 'install';
    const r = await this.runCommand(cmd, 300000);
    const out = r.output || '';
    if (/No device is connected/i.test(out)) {
      return { ok: false, error: '未连接设备，请先执行 connect', output: out };
    }
    const ok = /install|success|complete|100%/i.test(out) && !/error/i.test(out);
    return { ok, output: out, error: ok ? null : '安装可能失败，请查看输出' };
  }

  /** 卸载应用 */
  async uninstall(appid) {
    const cmd = appid ? `uninstall ${appid}` : 'uninstall';
    const r = await this.runCommand(cmd, 60000);
    return { ok: r.ok, output: r.output, error: r.error };
  }

  /**
   * 截图（Bridge 支持 screenshot 命令）
   * 输出可能包含图片路径或 base64
   */
  async screenshot(destPath) {
    const r = await this.runCommand('screenshot', 60000);
    const out = r.output || '';
    // 尝试从输出里找文件路径
    const m = out.match(/([A-Za-z]:\\[^\r\n]+\.(?:png|jpg|jpeg))/i) || out.match(/(\/[^\r\n]+\.(?:png|jpg|jpeg))/i);
    if (m && fs.existsSync(m[1])) {
      if (destPath) {
        try {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          fs.copyFileSync(m[1], destPath);
          return { ok: true, sourcePath: m[1], savedPath: destPath, output: out };
        } catch (e) {
          return { ok: false, error: `复制截图失败：${e.message}`, sourcePath: m[1], output: out };
        }
      }
      return { ok: true, sourcePath: m[1], output: out };
    }
    // 尝试 base64
    const b64 = out.match(/data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)/);
    if (b64 && destPath) {
      try {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, Buffer.from(b64[2], 'base64'));
        return { ok: true, savedPath: destPath, output: out };
      } catch (e) {
        return { ok: false, error: e.message, output: out };
      }
    }
    return { ok: false, error: '未能从输出中解析到截图文件', output: out };
  }

  /** 获取帮助（列出可用命令） */
  async help() {
    return this.runCommand('help', 30000);
  }

  /**
   * 关闭 Bridge
   * ★ 实测坑：在 Electron 主进程里直接 kill node-pty 会触发
   *   "Error: AttachConsole failed"（conpty_console_list_agent 崩溃），
   *   导致主进程一起挂掉。
   *   对策：
   *     1) 先发 exit 命令让 REPL 自己退出（优雅）
   *     2) 等它自然退出，只在超时后才强杀
   *     3) 强杀时用 try/catch 包裹，且延迟一小会儿让 conpty 回收
   */
  async stop() {
    if (!this.pty) {
      this.state = 'closed';
      this._emit();
      return { ok: true };
    }

    const ptyRef = this.pty;
    this.state = 'closing';
    this._emit();

    // 1) 优雅退出
    try { ptyRef.write('exit\r'); } catch (e) { /* ignore */ }

    // 2) 等它自然退出（最多 2s）
    const exited = await new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; resolve(false); }
      }, 2000);
      const onExit = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      };
      // onExit 已注册在 start() 里，这里用轮询兜底
      const poll = setInterval(() => {
        if (!ptyRef || ptyRef._exited) {
          clearInterval(poll);
          if (!done) { done = true; clearTimeout(timer); resolve(true); }
        }
      }, 100);
      setTimeout(() => clearInterval(poll), 2500);
    });

    // 3) 超时则强杀（包在 try/catch，且吞掉可能的异常）
    if (!exited && this.pty) {
      try {
        this.pty.kill();
      } catch (e) { /* ignore */ }
      // 给 conpty 一点时间回收，避免 AttachConsole 崩溃
      await new Promise((r) => setTimeout(r, 300));
    }

    this.pty = null;
    this.state = 'closed';
    this.connected = false;
    this._emit();
    return { ok: true };
  }
}

// ---------------------------------------------------------------------------
// 版本要求检查（官方文档）
// ---------------------------------------------------------------------------
const MIN_VERSIONS = {
  zeusCli: '1.1.0',
  simulator: '1.0.8',
  zeppApp: '6.9.0',
};

function compareVersion(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/**
 * 检查 Bridge 前置条件
 * @param {object} opts { zeusVersion, simulatorVersion }
 */
function checkPrerequisites({ zeusVersion, simulatorVersion } = {}) {
  const issues = [];
  if (zeusVersion && compareVersion(zeusVersion, MIN_VERSIONS.zeusCli) < 0) {
    issues.push({
      id: 'zeus-version',
      severity: 'error',
      message: `zeus-cli ${zeusVersion} 低于 Bridge 要求（>= ${MIN_VERSIONS.zeusCli}）`,
    });
  }
  if (simulatorVersion && compareVersion(simulatorVersion, MIN_VERSIONS.simulator) < 0) {
    issues.push({
      id: 'simulator-version',
      severity: 'warn',
      message: `模拟器 ${simulatorVersion} 低于 Bridge 建议版本（>= ${MIN_VERSIONS.simulator}）`,
    });
  }
  return {
    ok: issues.filter((i) => i.severity === 'error').length === 0,
    issues,
    requirements: MIN_VERSIONS,
    note: 'Zepp App 需 >= 6.9.0 且已开启开发者模式 → Bridge',
  };
}

module.exports = {
  BridgeSession,
  checkPrerequisites,
  compareVersion,
  MIN_VERSIONS,
};
