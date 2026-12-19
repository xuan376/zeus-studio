/**
 * 修复动作（FixAction）系统
 *
 * 设计约束：「任何"一键修复"必须可见命令、可复制、可跳过。
 * 修不好时用户能拿着命令去搜。」
 *
 * 设计原则：
 *   1. 每个动作都有 kind，UI 据此渲染不同交互（打开链接 / 执行命令 / 引导流程）
 *   2. 每个动作都有可复制的命令或链接，绝不"黑盒修复"
 *   3. 破坏性操作（改系统设置、杀进程）必须显式警告
 *   4. 修复失败要给出明确原因 + 手动兜底
 *
 * kind 分类：
 *   - open-url      打开下载页/文档（最安全）
 *   - run-command   执行命令（带进度与输出）
 *   - kill-process  结束进程（破坏性，需确认）
 *   - guide         图文引导（如手机端开发者模式）
 *   - manual        仅给命令让用户手动执行
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { resolveNodeExe } = require('./node-runtime');

// ---------------------------------------------------------------------------
// 修复动作定义
// ---------------------------------------------------------------------------
const FIX_ACTIONS = {
  // ===== Node.js =====
  'install-node': {
    id: 'install-node',
    kind: 'open-url',
    title: '下载 Node.js',
    description: 'Zepp OS 开发要求 Node.js >= 22.0.0（官方文档写的 >=14 是错的，以 zeus-cli 包的 engines 为准）',
    url: 'https://nodejs.org/zh-cn/download',
    // 兜底：也给 fnm/nvm 命令
    alternativeCommands: [
      { label: '用 fnm 安装（推荐）', command: 'fnm install 22 && fnm use 22' },
      { label: '用 nvm-windows 安装', command: 'nvm install 22 && nvm use 22' },
      { label: '用 winget 安装', command: 'winget install OpenJS.NodeJS.LTS' },
    ],
    warning: '安装后需要重启本应用，环境变量才会生效。',
  },

  'upgrade-node': {
    id: 'upgrade-node',
    kind: 'open-url',
    title: '升级 Node.js',
    description: '当前 Node.js 版本低于 22.0.0，zeus-cli 无法运行',
    url: 'https://nodejs.org/zh-cn/download',
    alternativeCommands: [
      { label: '用 fnm 升级', command: 'fnm install 22 && fnm use 22' },
      { label: '用 winget 升级', command: 'winget upgrade OpenJS.NodeJS.LTS' },
    ],
    warning: '升级后需要重启本应用。',
  },

  // ===== zeus-cli =====
  'install-zeus': {
    id: 'install-zeus',
    kind: 'run-command',
    title: '安装 zeus-cli',
    description: '自动配置镜像源后安装 @zeppos/zeus-cli（约 177MB，国内建议用镜像）',
    // 镜像优先、官方兜底（实测两源均可用）
    steps: [
      {
        label: '配置镜像源',
        command: 'npm config set registry https://registry.npmmirror.com',
        optional: true,
        timeout: 30000,
      },
      {
        label: '安装 zeus-cli',
        command: 'npm install -g @zeppos/zeus-cli --registry https://registry.npmmirror.com',
        timeout: 600000,
        // 失败时自动尝试官方源
        fallback: {
          label: '改用官方源重试',
          command: 'npm install -g @zeppos/zeus-cli',
          timeout: 600000,
        },
      },
      {
        label: '验证安装',
        command: 'zeus -v',
        optional: true,
        timeout: 30000,
        viaCmd: true,
      },
    ],
    manualCommand: 'npm install -g @zeppos/zeus-cli',
    warning: '需要网络连接。若镜像失败会自动切官方源。',
    afterHint: '安装完成后点「重新体检」确认。',
  },

  // ===== 模拟器 =====
  'install-simulator': {
    id: 'install-simulator',
    kind: 'run-command',
    title: '下载并安装模拟器',
    description: 'Zepp OS Simulator 2.1.3（Windows x64，约 85MB）',
    download: {
      url: 'https://upload-cdn.zepp.com/zepp-applet-and-wechat-applet/20261203/simulator_2.1.3_window_x64.exe',
      fileName: 'simulator_2.1.3_window_x64.exe',
      size: 89000000,
      sha256: '1424dac8ff0459ded7e4e0cdd9c6e799612ef6878a9dccec573dba3d6649a98c',
    },
    steps: [
      {
        label: '下载安装包',
        command: '__download__',   // 特殊标记：由 downloader 处理
        timeout: 900000,
      },
      {
        label: '运行安装程序',
        command: '__install_exe__',
        timeout: 300000,
      },
    ],
    manualCommand: 'https://docs.zepp.com/zh-cn/docs/guides/tools/simulator/download/',
    warning: '安装程序会弹出 UAC 提示，请允许。安装完成后模拟器不会自动启动。',
    afterHint: '安装完成后点「启动模拟器」。',
  },

  'launch-simulator': {
    id: 'launch-simulator',
    kind: 'run-command',
    title: '启动模拟器',
    description: '启动 Zepp OS Simulator 并等待 7650 端口就绪',
    action: 'launch-simulator',
    warning: '启动时会自动清除 ELECTRON_RUN_AS_NODE 环境变量（否则模拟器会静默退出）。',
  },

  // ===== 端口占用 =====
  'kill-port-7650': {
    id: 'kill-port-7650',
    kind: 'kill-process',
    title: '结束占用 7650 的进程',
    description: '7650 是模拟器专用端口。如果占用者不是模拟器，可以安全结束它。',
    port: 7650,
    warning: '⚠️ 如果占用者正是模拟器本体，结束它会导致模拟器关闭（数据可能丢失）。请先确认进程名。',
    alternatives: [
      { label: '关闭多余的那个模拟器', kind: 'guide' },
      { label: '重启电脑', kind: 'guide' },
    ],
  },

  // ===== 登录 =====
  'login-zeus': {
    id: 'login-zeus',
    kind: 'guide',
    title: '登录 Zepp 账号',
    description: '真机预览需要登录（与手机 Zepp App 用同一账号）',
    flow: [
      '点击下方「开始登录」，应用会启动 zeus login --no-browser',
      '复制终端里打印的 Login URL，在浏览器中打开',
      '用你的 Zepp 账号完成登录',
      '浏览器会跳转到一个 localhost 链接（可能显示无法访问，这是正常的）',
      '复制那个完整的 localhost 链接，粘贴回本应用',
      '应用会校验并完成登录',
    ],
    action: 'login-flow',
  },

  // ===== 网络 =====
  'config-npm-mirror': {
    id: 'config-npm-mirror',
    kind: 'run-command',
    title: '配置 npm 镜像源',
    description: '中国大陆访问官方 npm 源较慢，切换到 npmmirror 可显著提速',
    steps: [
      { label: '设置 registry', command: 'npm config set registry https://registry.npmmirror.com', timeout: 30000 },
      { label: '设置 sharp 二进制镜像', command: 'npm config set sharp_binary_host "https://npmmirror.com/mirrors/sharp"', timeout: 30000 },
      { label: '设置 sharp-libvips 镜像', command: 'npm config set sharp_libvips_binary_host "https://npmmirror.com/mirrors/sharp-libvips"', timeout: 30000 },
    ],
    manualCommand: 'npm config set registry https://registry.npmmirror.com',
    afterHint: '配置后重新安装 zeus-cli 会走镜像。',
  },

  'reset-npm-registry': {
    id: 'reset-npm-registry',
    kind: 'run-command',
    title: '恢复官方 npm 源',
    description: '如果镜像源有问题，可切回官方源',
    steps: [
      { label: '恢复 registry', command: 'npm config set registry https://registry.npmjs.org', timeout: 30000 },
    ],
  },

  // ===== 代码页 =====
  'codepage-info': {
    id: 'codepage-info',
    kind: 'guide',
    title: '关于代码页 936',
    description: '系统代码页是 936（GBK），可能导致终端输出中文乱码。',
    flow: [
      '本应用的二维码是自渲染的，不受代码页影响，可以正常扫码。',
      '只有你在外部终端直接运行 zeus 命令时才可能看到乱码。',
      '如需修复（可选）：控制面板 → 区域 → 管理 → 更改系统区域设置 → 勾选「使用 Unicode UTF-8 提供全球语言支持」→ 重启电脑。',
      '⚠️ 改这个设置会影响部分老旧软件，非必要不建议改。',
    ],
  },
};

// ---------------------------------------------------------------------------
// 命令执行（Windows 需走 cmd.exe，因为 npm 是 .cmd）
// ---------------------------------------------------------------------------
function runCommand(command, opts = {}) {
  return new Promise((resolve) => {
    const timeout = opts.timeout || 120000;
    const isWin = process.platform === 'win32';
    const child = isWin
      ? execFile('cmd.exe', ['/d', '/s', '/c', command], { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
      : execFile('/bin/sh', ['-c', command], { timeout, maxBuffer: 8 * 1024 * 1024 });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); if (opts.onOutput) opts.onOutput(d.toString(), 'stdout'); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); if (opts.onOutput) opts.onOutput(d.toString(), 'stderr'); });

    child.on('error', (e) => resolve({ ok: false, code: -1, stdout, stderr: stderr + '\n' + e.message }));
    child.on('close', (code) => {
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// 执行修复动作
// ---------------------------------------------------------------------------
/**
 * @param {string} actionId
 * @param {object} ctx { onProgress, onOutput, confirmKill, simLaunch }
 */
async function executeFix(actionId, ctx = {}) {
  const action = FIX_ACTIONS[actionId];
  if (!action) return { ok: false, error: `未知的修复动作：${actionId}` };

  const progress = (label, detail) => {
    if (ctx.onProgress) ctx.onProgress({ actionId, label, detail, at: Date.now() });
  };

  // ---- open-url：直接打开链接（由主进程 shell.openExternal 处理） ----
  if (action.kind === 'open-url') {
    return { ok: true, kind: 'open-url', url: action.url, action };
  }

  // ---- guide：返回引导流程，由 UI 展示 ----
  if (action.kind === 'guide') {
    return { ok: true, kind: 'guide', action };
  }

  // ---- kill-process：需确认 ----
  if (action.kind === 'kill-process') {
    const port = action.port;
    // 找占用进程
    const owner = await findPortOwner(port);
    if (!owner) {
      return { ok: false, error: `端口 ${port} 当前未被占用`, action };
    }
    const confirmed = ctx.confirmKill ? await ctx.confirmKill(owner) : false;
    if (!confirmed) {
      return { ok: false, error: '用户取消', action, owner };
    }
    progress('结束进程', `taskkill /PID ${owner.pid} /T /F`);
    const r = await runCommand(`taskkill /PID ${owner.pid} /T /F`, { timeout: 15000 });
    return { ok: r.ok, output: r.stdout + r.stderr, action, owner };
  }

  // ---- run-command：按 steps 顺序执行 ----
  if (action.kind === 'run-command') {
    // 特殊动作：启动模拟器
    if (action.action === 'launch-simulator') {
      if (!ctx.simLaunch) return { ok: false, error: '缺少模拟器启动器' };
      progress('启动模拟器', '正在启动…');
      const r = await ctx.simLaunch();
      return { ok: r.ok, output: r.warning || (r.online ? '模拟器已启动，7650 已监听' : ''), action, detail: r };
    }

    // 下载类动作
    if (action.download) {
      progress('下载', action.download.url);
      if (!ctx.download) return { ok: false, error: '缺少下载器', action };
      const dl = await ctx.download(action.download, (p) => {
        progress('下载中', `${p.percent || 0}% · ${formatBytes(p.received || 0)} / ${formatBytes(p.total || 0)}`);
      });
      if (!dl.ok) return { ok: false, error: dl.error || '下载失败', action };
      progress('安装', dl.filePath);
      if (!ctx.runInstaller) return { ok: false, error: '缺少安装器', action };
      const inst = await ctx.runInstaller(dl.filePath);
      return { ok: inst.ok, output: inst.output || '', action, filePath: dl.filePath };
    }

    // 普通命令步骤
    const outputs = [];
    for (const step of action.steps || []) {
      progress(step.label, step.command);
      let r = await runCommand(step.command, {
        timeout: step.timeout,
        onOutput: (chunk, stream) => { if (ctx.onOutput) ctx.onOutput({ step: step.label, chunk, stream }); },
      });

      // 失败且有 fallback → 尝试 fallback
      if (!r.ok && step.fallback) {
        progress(step.fallback.label, step.fallback.command);
        const fb = await runCommand(step.fallback.command, {
          timeout: step.fallback.timeout,
          onOutput: (chunk, stream) => { if (ctx.onOutput) ctx.onOutput({ step: step.fallback.label, chunk, stream }); },
        });
        outputs.push({ step: step.label, ...r, fallbackUsed: true, fallback: fb });
        r = fb;
      } else {
        outputs.push({ step: step.label, ...r });
      }

      if (!r.ok && !step.optional) {
        return {
          ok: false,
          error: `步骤「${step.label}」失败（退出码 ${r.code}）`,
          steps: outputs,
          action,
          manualCommand: action.manualCommand,
        };
      }
    }
    return { ok: true, steps: outputs, action };
  }

  return { ok: false, error: `未实现的 kind：${action.kind}`, action };
}

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------
async function findPortOwner(port) {
  const r = await runCommand(`netstat -ano -p TCP | findstr ":${port}"`, { timeout: 10000 });
  const lines = (r.stdout || '').split(/\r?\n/).filter((l) => /LISTENING/i.test(l));
  if (!lines.length) return null;
  const pid = lines[0].trim().split(/\s+/).pop();
  if (!pid || !/^\d+$/.test(pid)) return null;
  const t = await runCommand(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { timeout: 10000 });
  const m = (t.stdout || '').match(/^"([^"]+)"/);
  return { pid, name: m ? m[1] : '未知进程' };
}

function formatBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** 获取某检查项对应的修复动作 ID */
function getFixActionFor(checkId, checkResult) {
  switch (checkId) {
    case 'node-version':
      // 未安装 vs 版本低
      if (checkResult && /未找到|not found/i.test(checkResult.detail || '')) return 'install-node';
      return 'upgrade-node';
    case 'zeus-presence':
      return 'install-zeus';
    case 'simulator-install':
      return 'install-simulator';
    case 'port-7650':
      return 'kill-port-7650';
    case 'login-status':
      return 'login-zeus';
    case 'network':
      return 'config-npm-mirror';
    case 'codepage':
      return 'codepage-info';
    default:
      return null;
  }
}

/** 列出所有可用动作（供 UI 调试/帮助） */
function listActions() {
  return Object.values(FIX_ACTIONS).map((a) => ({
    id: a.id, kind: a.kind, title: a.title, description: a.description,
  }));
}

module.exports = {
  FIX_ACTIONS,
  executeFix,
  getFixActionFor,
  listActions,
  runCommand,
  findPortOwner,
};
