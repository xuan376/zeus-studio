/**
 * 环境管家：10 项并行探测 + 红黄绿判定 + 修复动作
 *
 * 实测要点（约 2.5s，两个探测陷阱已处理）：
 *   - zeus 探测陷阱：MSYS bash 直接执行 .cmd → exit 126，统一走 cmd.exe 或 node bin/main.js
 *   - 宽匹配陷阱：名字含 "simulator" 会误把 Euro Truck Simulator 2 当模拟器
 *
 * 关键修正（实测）：
 *   - 模拟器安装路径实际是 C:\Program Files\simulator\
 *   - 注册表查不到 → 以文件系统探测为主
 *   - 模拟器在线判定 = 探 7650，不看 zeus status
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { resolveNodeExe } = require('./node-runtime');

const NODE_MIN = '22.0.0';
const NPM_MIN = '9.0.0';
const SIMULATOR_PORT = 7650;

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

function compareVersion(a, b) {  const pa = String(a).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function run(cmd, args, timeout = 10000) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? -1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
    child.on('error', () => resolve({ code: -1, stdout: '', stderr: '' }));
  });
}

function tcpProbe(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, timeout);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.on('error', () => { clearTimeout(t); resolve(false); });
  });
}

// ---------------------------------------------------------------------------
// 单项探测（每项独立、有超时、失败不污染其他项）
// ---------------------------------------------------------------------------
const checks = {
  async 'node-version'() {
    const v = process.version;
    const ok = compareVersion(v, NODE_MIN) >= 0;
    return {
      status: ok ? 'ok' : 'error',
      detail: `当前 ${v}，要求 >= ${NODE_MIN}（以 zeus-cli 包 engines 为准，官方文档写的 >=14 是错的）`,
      fixable: !ok,
      fixAction: ok ? null : 'upgrade-node',
      fixHint: ok ? null : '请升级 Node.js 到 22 或更高（点击可跳转下载页）',
    };
  },

  async 'npm-version'() {
    // ★ 修正：Electron 里 spawn('npm.cmd') 会 EINVAL（Node 禁止无 shell 执行批处理）
    //   必须走 cmd.exe /c
    const r = await run('cmd.exe', ['/d', '/s', '/c', 'npm -v'], 20000);
    const v = (r.stdout || '').trim().split(/\r?\n/).pop() || '';
    const ok = !!v && /^\d+\.\d+/.test(v) && compareVersion(v, NPM_MIN) >= 0;
    return {
      status: ok ? 'ok' : 'warn',
      detail: ok ? `npm ${v}` : `npm 版本 ${v || '未知'}，要求 >= ${NPM_MIN}`,
      fixable: !ok,
      fixAction: ok ? null : 'upgrade-node',
      fixHint: ok ? null : '随 Node.js 一起升级 npm',
    };
  },

  async 'zeus-presence'() {
    // 多路径探测（不依赖 PATH 里能否直接执行 .cmd）
    const candidates = [];
    if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@zeppos', 'zeus-cli', 'bin', 'main.js'));
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'npm', 'node_modules', '@zeppos', 'zeus-cli', 'bin', 'main.js'));
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) {
          return { status: 'ok', detail: `已安装：${c}`, fixable: false, fixHint: null, zeusMain: c };
        }
      } catch (e) { /* ignore */ }
    }
    return {
      status: 'error',
      detail: '未找到 zeus-cli',
      fixable: true,
      fixAction: 'install-zeus',
      fixHint: '点击安装 zeus-cli（镜像优先，失败自动切官方源）',
    };
  },

  async 'zeus-version'() {
    const z = await checks['zeus-presence']();
    if (!z.zeusMain) return { status: 'skipped', detail: 'zeus 未安装，跳过', fixable: false, fixHint: null };
    try {
      const pkgPath = path.join(path.dirname(path.dirname(z.zeusMain)), 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      return { status: 'ok', detail: `zeus-cli ${pkg.version}`, fixable: false, fixHint: null, version: pkg.version };
    } catch (e) {
      return { status: 'warn', detail: `无法读取版本：${e.message}`, fixable: false, fixHint: null };
    }
  },

  async 'simulator-install'() {
    // 实测：实际路径 C:\Program Files\simulator\；注册表查不到 → 文件系统优先
    const roots = [];
    if (process.env.ProgramFiles) roots.push(path.join(process.env.ProgramFiles, 'simulator'));
    if (process.env['ProgramFiles(x86)']) roots.push(path.join(process.env['ProgramFiles(x86)'], 'simulator'));
    if (process.env.LOCALAPPDATA) {
      roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'simulator'));
      roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Zepp OS Simulator'));
    }
    for (const root of roots) {
      const exe = path.join(root, 'simulator.exe');
      try {
        if (fs.existsSync(exe)) {
          // ★ Dogfooding 新发现：模拟器装了不等于能用。
          //   模拟器靠 QEMU 跑手表固件，固件没下载时：
          //     config.json 里 simuOpen="0"、firmwareSimulatorIsReady=false
          //     界面上看不到手表屏幕，QEMU 进程也不存在
          //   这里补充检测固件状态，避免用户困惑"为什么没有手表画面"。
          const fw = detectSimulatorFirmware();
          if (fw.ready) {
            return {
              status: 'ok',
              detail: `已安装：${exe}｜固件就绪${fw.deviceName ? '（' + fw.deviceName + '）' : ''}`,
              fixable: false, fixHint: null, path: exe, firmwareReady: true,
            };
          }
          return {
            status: 'warn',
            detail: `已安装：${exe}｜⚠️ 但手表固件未就绪（模拟器里看不到手表画面）`,
            fixable: false,
            fixHint: fw.hint || '打开模拟器 → Settings 选择设备 → 等待固件下载完成（约 150MB）',
            path: exe,
            firmwareReady: false,
          };
        }
      } catch (e) { /* ignore */ }
    }
    return {
      status: 'warn',
      detail: '未检测到模拟器安装',
      fixable: true,
      fixAction: 'install-simulator',
      fixHint: '点击下载并安装 Zepp OS Simulator 2.1.3（约 85MB，带 SHA256 校验）',
    };
  },

  async 'port-7650'() {
    const open = await tcpProbe('127.0.0.1', SIMULATOR_PORT);
    if (!open) {
      return { status: 'info', detail: `7650 未被监听（模拟器未运行）`, fixable: false, fixHint: null, inUse: false };
    }
    // 找占用进程
    let owner = null;
    const r = await run('netstat', ['-ano', '-p', 'TCP'], 10000);
    const line = r.stdout.split(/\r?\n/).find((l) => l.includes(`:${SIMULATOR_PORT}`) && /LISTENING/i.test(l));
    if (line) {
      const pid = line.trim().split(/\s+/).pop();
      const t = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], 10000);
      const name = (t.stdout.match(/^"([^"]+)"/) || [])[1] || null;
      owner = { pid, name };
    }
    const isSimulator = owner && /simulator/i.test(owner.name || '');
    return {
      status: isSimulator ? 'ok' : 'warn',
      detail: isSimulator
        ? `模拟器在线（PID ${owner.pid}）`
        : `7650 被 ${owner ? owner.name + ' (PID ' + owner.pid + ')' : '未知进程'} 占用`,
      fixable: !isSimulator,
      fixAction: isSimulator ? null : 'kill-port-7650',
      fixHint: isSimulator ? null : '可能开了两个模拟器，或别的程序占了端口',
      inUse: true,
      owner,
      simulatorOnline: isSimulator,
    };
  },

  async codepage() {
    const r = await run('cmd.exe', ['/c', 'chcp'], 8000);
    const m = r.stdout.match(/(\d+)/);
    const cp = m ? m[1] : null;
    const isUtf8 = cp === '65001';
    return {
      status: isUtf8 ? 'ok' : 'warn',
      detail: `代码页 ${cp || '未知'}${isUtf8 ? '（UTF-8）' : '（非 UTF-8）'}`,
      fixable: false,
      fixAction: isUtf8 ? null : 'codepage-info',
      fixHint: isUtf8 ? null : '仅提示：终端二维码可能乱码，本应用使用自渲染二维码，不受影响（点击查看详情）',
    };
  },

  async disk() {
    // 用 fs.statfs 若可用，否则跳过
    try {
      if (fs.statfsSync) {
        const st = fs.statfsSync('C:\\');
        const freeGB = (st.bavail * st.bsize) / (1024 ** 3);
        return {
          status: freeGB > 2 ? 'ok' : 'warn',
          detail: `可用 ${freeGB.toFixed(1)} GB`,
          fixable: false, fixHint: freeGB > 2 ? null : '磁盘空间不足，建议清理',
        };
      }
    } catch (e) { /* ignore */ }
    return { status: 'skipped', detail: '无法读取磁盘信息', fixable: false, fixHint: null };
  },

  async network() {
    const targets = [
      { name: 'npmmirror', host: 'registry.npmmirror.com' },
      { name: 'zepp-cdn', host: 'upload-cdn.zepp.com' },
    ];
    const results = [];
    for (const t of targets) {
      const ok = await new Promise((resolve) => {
        const s = net.connect({ host: t.host, port: 443 });
        const timer = setTimeout(() => { s.destroy(); resolve(false); }, 3000);
        s.on('connect', () => { clearTimeout(timer); s.destroy(); resolve(true); });
        s.on('error', () => { clearTimeout(timer); resolve(false); });
      });
      results.push({ name: t.name, ok });
    }
    const allOk = results.every((r) => r.ok);
    return {
      status: allOk ? 'ok' : 'warn',
      detail: results.map((r) => `${r.name}: ${r.ok ? '可达' : '不可达'}`).join('，'),
      fixable: !allOk,
      fixAction: allOk ? null : 'config-npm-mirror',
      fixHint: allOk ? null : '网络受限可能影响安装/下载，点击可配置镜像源',
    };
  },

  async 'login-status'() {
    const z = await checks['zeus-presence']();
    if (!z.zeusMain) return { status: 'skipped', detail: 'zeus 未安装，跳过', fixable: false, fixHint: null };
    const r = await run(resolveNodeExe().nodeExe, [z.zeusMain, 'status'], 30000);
    // ★ 修正：zeus status 的 stdout 可能混有 ANSI 与多行，需剥离后再解析
    const text = stripAnsi(r.stdout + r.stderr);
    const m = text.match(/login status:\s*([^\r\n]+)/i);
    const rawStatus = m ? m[1].trim() : null;
    const logged = !!rawStatus && /^logged/i.test(rawStatus);
    const nickM = text.match(/nickName:\s*([^\r\n]+)/i);
    const nick = nickM ? nickM[1].trim() : null;
    const userM = text.match(/userID:\s*([^\r\n]+)/i);
    const userID = userM ? userM[1].trim() : null;
    return {
      status: logged ? 'ok' : (rawStatus ? 'warn' : 'warn'),
      detail: logged
        ? `已登录${nick ? '：' + nick : ''}${userID ? ' (ID ' + userID + ')' : ''}`
        : `未登录（${rawStatus || '无法解析 status 输出'}）`,
      fixable: !logged,
      fixAction: logged ? null : 'login-zeus',
      fixHint: logged ? null : '点击登录（会打开浏览器，完成后粘贴回调链接）',
    };
  },
};

// ---------------------------------------------------------------------------
// 并行探测入口
// ---------------------------------------------------------------------------
/**
 * 检测模拟器手表固件是否就绪
 *
 * ★ 实测教训：不能只看 config.json 的 simuOpen / firmwareSimulatorIsReady，
 *   这两个字段在设备正常运行时也可能仍是 0/false（缓存/时序问题），
 *   会误报"固件未就绪"。
 *
 * 改用三重真实证据：
 *   1. qemu-system-arm 进程是否在运行（最可靠 —— 它跑起来就说明固件在跑）
 *   2. ~/.zepp/emulator_cache/<platform>/ 下是否有 main.elf + norflash.bin
 *   3. config.json 作为辅助信息（设备名）
 *
 * @returns {{ready:boolean, deviceName?:string, hint?:string, evidence?:string}}
 */
function detectSimulatorFirmware() {
  const os = require('node:os');

  // ── 证据 1：QEMU 进程（最可靠）──
  let qemuRunning = false;
  try {
    const { execFileSync } = require('node:child_process');
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq qemu-system-arm.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    qemuRunning = /qemu-system-arm/i.test(out);
  } catch (e) { /* ignore */ }

  // ── 证据 2：固件文件 ──
  let firmwareFiles = false;
  let platform = null;
  try {
    const cacheDir = path.join(os.homedir(), '.zepp', 'emulator_cache');
    if (fs.existsSync(cacheDir)) {
      const dirs = fs.readdirSync(cacheDir).filter((d) => {
        const p = path.join(cacheDir, d);
        try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
      });
      for (const d of dirs) {
        const elf = path.join(cacheDir, d, 'main.elf');
        const flash = path.join(cacheDir, d, 'norflash.bin');
        if (fs.existsSync(elf) && fs.existsSync(flash)) {
          firmwareFiles = true;
          platform = d;
          break;
        }
      }
    }
  } catch (e) { /* ignore */ }

  // ── 证据 3：config.json（辅助，取设备名）──
  let deviceName = null;
  let cfgReady = null;
  try {
    const cfgPath = path.join(
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'simulator', 'config.json'
    );
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfgReady = cfg.firmwareSimulatorIsReady === true || String(cfg.simuOpen) === '1';
      try {
        const list = JSON.parse(cfg.selectDeviceList || '[]');
        deviceName = Array.isArray(list) ? (list[0]?.name || null) : null;
      } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }

  // 判定：QEMU 在跑 或 固件文件齐全 → 视为就绪
  const ready = qemuRunning || firmwareFiles;

  return {
    ready,
    deviceName,
    qemuRunning,
    firmwareFiles,
    platform,
    cfgReady,
    hint: ready ? null : '打开模拟器 → Emulator 标签 → 选择设备并等待固件下载完成（约 150MB）',
  };
}

async function runEnvironmentCheck({ timeoutMs = 30000 } = {}) {
  const t0 = Date.now();
  const ids = Object.keys(checks);
  const results = await Promise.all(ids.map(async (id) => {
    const started = Date.now();
    try {
      const r = await Promise.race([
        checks[id](),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
      ]);
      return { id, label: LABELS[id] || id, ms: Date.now() - started, ...r };
    } catch (e) {
      return {
        id, label: LABELS[id] || id, ms: Date.now() - started,
        status: 'error', detail: `探测失败：${e.message}`, fixable: false, fixHint: null,
      };
    }
  }));

  const counts = { total: results.length, ok: 0, warn: 0, error: 0, info: 0, skipped: 0 };
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;

  const byId = Object.fromEntries(results.map((r) => [r.id, r]));
  const zeusOk = byId['zeus-presence']?.status === 'ok';
  const nodeOk = byId['node-version']?.status === 'ok';
  const npmOk = byId['npm-version']?.status === 'ok';
  const simOk = byId['simulator-install']?.status === 'ok';
  const simOnline = byId['port-7650']?.simulatorOnline === true;
  const logged = byId['login-status']?.status === 'ok';

  return {
    when: new Date().toISOString(),
    durationMs: Date.now() - t0,
    counts,
    checks: results,
    readyFor: {
      build: nodeOk && npmOk && zeusOk,
      simulatorDev: nodeOk && npmOk && zeusOk && simOk && simOnline,
      devicePreview: nodeOk && npmOk && zeusOk && logged,
    },
    blockers: results.filter((r) => r.status === 'error').map((r) => r.id),
    warnings: results.filter((r) => r.status === 'warn').map((r) => r.id),
    fixable: results.filter((r) => r.fixable).map((r) => r.id),
  };
}

const LABELS = {
  'node-version': 'Node.js 版本',
  'npm-version': 'npm 版本',
  'zeus-presence': 'zeus-cli 安装',
  'zeus-version': 'zeus-cli 版本',
  'simulator-install': '模拟器安装',
  'port-7650': '模拟器端口 7650',
  codepage: '系统代码页',
  disk: '磁盘空间',
  network: '网络连通性',
  'login-status': '账号登录',
};

module.exports = { runEnvironmentCheck, checks, LABELS, compareVersion, tcpProbe };
