/**
 * 登录流程（基于 V6 验证的 login --no-browser）
 *
 * 实测结论：
 *   - 不需要 PTY，普通 pipe 即可
 *   - 打印 `Login URL: <url>` 后等待 stdin
 *   - 粘贴回调 URL 到 stdin，成功则 exit 0 且输出 Login success
 *   - 回调 URL 必须含 apptoken 与 cname
 */
'use strict';

const { spawn } = require('node:child_process');
const { resolveNodeExe } = require('./node-runtime');

class LoginFlow {
  constructor({ zeusMain, onLog }) {
    this.zeusMain = zeusMain;
    this.onLog = onLog || (() => {});
    this.child = null;
    this.loginUrl = null;
    this.state = 'idle'; // idle | waiting-url | waiting-callback | done | failed
    this._buf = '';
    this._waiters = [];
  }

  _emit() {
    const snapshot = this.getState();
    this._waiters.forEach((fn) => fn(snapshot));
    this._waiters.length = 0;
  }

  getState() {
    return {
      state: this.state,
      loginUrl: this.loginUrl,
      error: this.error || null,
      output: this._buf.slice(-2000),
    };
  }

  /** 等待状态满足条件（或超时） */
  waitFor(predicate, timeoutMs = 30000) {
    return new Promise((resolve) => {
      if (predicate(this.getState())) return resolve(this.getState());
      const timer = setTimeout(() => {
        const idx = this._waiters.indexOf(check);
        if (idx >= 0) this._waiters.splice(idx, 1);
        resolve(this.getState());
      }, timeoutMs);
      const check = (s) => {
        if (predicate(s)) {
          clearTimeout(timer);
          const idx = this._waiters.indexOf(check);
          if (idx >= 0) this._waiters.splice(idx, 1);
          resolve(s);
        }
      };
      this._waiters.push(check);
    });
  }

  /**
   * 启动登录流程
   * @returns {Promise<{ok:boolean, loginUrl?:string, error?:string}>}
   */
  async start() {
    if (this.child) {
      return { ok: false, error: '登录流程已在进行中' };
    }
    const { nodeExe, usable } = resolveNodeExe();
    if (!usable) return { ok: false, error: '未找到 node.exe' };

    this.state = 'starting';
    this._buf = '';
    this.loginUrl = null;
    this.error = null;

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    const child = spawn(nodeExe, [this.zeusMain, 'login', '--no-browser'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    child.stdout.on('data', (d) => {
      const s = d.toString();
      this._buf += s;
      this.onLog(s);
      // 解析 Login URL
      const m = s.match(/Login URL:\s*(\S+)/);
      if (m && !this.loginUrl) {
        this.loginUrl = m[1];
        this.state = 'waiting-callback';
        this._emit();
      }
      if (/Login success/i.test(s)) {
        this.state = 'done';
        this._emit();
      }
    });

    child.stderr.on('data', (d) => {
      const s = d.toString();
      this._buf += s;
      this.onLog(s);
      if (/Invalid callback URL/i.test(s)) {
        this.error = '回调链接格式不对（必须包含 apptoken 和 cname）';
        this.state = 'waiting-callback';
        this._emit();
      }
    });

    child.on('exit', (code) => {
      this.child = null;
      if (this.state !== 'done') {
        if (code === 0 && /Login success/i.test(this._buf)) {
          this.state = 'done';
        } else {
          this.state = 'failed';
          this.error = this.error || `登录进程退出（code ${code}）`;
        }
      }
      this._emit();
    });

    // 等 Login URL 出现（最多 30s）
    const s = await this.waitFor((st) => st.state === 'waiting-callback' || st.state === 'failed', 30000);
    if (s.state === 'failed') {
      return { ok: false, error: s.error };
    }
    return { ok: true, loginUrl: s.loginUrl };
  }

  /**
   * 提交回调 URL
   * @param {string} callbackUrl
   */
  async submitCallback(callbackUrl) {
    if (!this.child) return { ok: false, error: '登录进程未运行' };
    if (!callbackUrl || !/^https?:\/\//i.test(callbackUrl)) {
      return { ok: false, error: '请输入完整的 http(s) 链接' };
    }
    if (!/apptoken=/i.test(callbackUrl)) {
      return { ok: false, error: '链接里缺少 apptoken，可能复制不完整' };
    }
    if (!/cname=/i.test(callbackUrl)) {
      return { ok: false, error: '链接里缺少 cname，可能复制不完整' };
    }

    this.state = 'verifying';
    this._emit();
    try {
      this.child.stdin.write(callbackUrl.trim() + '\n');
    } catch (e) {
      return { ok: false, error: `写入失败：${e.message}` };
    }

    const s = await this.waitFor((st) => st.state === 'done' || st.state === 'failed', 30000);
    if (s.state === 'done') return { ok: true };
    return { ok: false, error: s.error || '登录失败' };
  }

  /** 取消登录 */
  cancel() {
    if (this.child) {
      try { this.child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      this.child = null;
    }
    this.state = 'idle';
    this._emit();
    return { ok: true };
  }
}

module.exports = { LoginFlow };
