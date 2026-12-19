/**
 * Zeus Studio — Electron 主进程
 *
 * 设计要点：
 *   - 主进程独占进程与状态（UI 只发意图）
 *   - 退出前必须清理所有子进程
 *   - 启动前清理 ELECTRON_RUN_AS_NODE
 */
'use strict';

// ★ 清掉会让 Electron 退化为 Node 的环境变量
//    （绿色版启动器也会清一次，这里是双保险）
delete process.env.ELECTRON_RUN_AS_NODE;

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme } = require('electron');

// ★ GPU 兼容性兜底（必须在 app ready 之前）
// 部分混合显卡 / 虚拟显示器环境下 GPU 进程会崩溃，
// 导致 app.whenReady() 永不 resolve。
// 如需硬件加速：设置环境变量 ZEUS_STUDIO_ENABLE_GPU=1
const ENABLE_GPU = process.env.ZEUS_STUDIO_ENABLE_GPU === '1';
if (!ENABLE_GPU) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const { ProcessManager, resolveZeusMain } = require('./core/process');
const { ZeppCommandAdapter } = require('./core/zeus-adapter');
const { runEnvironmentCheck } = require('./core/environment');
const { discoverTemplates, createProjectFromTemplate } = require('./core/project');
const { listDevices, devicesCompatibleWith, findSimulatorExe, isSimulatorOnline, launchSimulator, SIMULATOR_PORT } = require('./core/device');
const { ThemeManager, applyThemeToWindow } = require('./core/theme');
const { LogManager } = require('./core/logs');
const errorKB = require('./core/error-kb');
const health = require('./core/health');
const fixActions = require('./core/fix-actions');
const downloader = require('./core/downloader');
const { LoginFlow } = require('./core/login-flow');
const appJsonEditor = require('./core/appjson-editor');
const simPush = require('./core/simulator-push');
const simShot = require('./core/simulator-screenshot');
const zabDevices = require('./core/zab-devices');
const { resolveNodeExe } = require('./core/node-runtime');
const { BridgeSession, checkPrerequisites } = require('./core/bridge');
const envSnapshot = require('./core/env-snapshot');
const crashReport = require('./core/crash-report');

// ---------------------------------------------------------------------------
// 全局状态（只在主进程）
// ---------------------------------------------------------------------------
const pm = new ProcessManager();
const adapter = new ZeppCommandAdapter(pm);
let themeManager = null;   // 在 app.whenReady 后初始化（需要 userData 路径）
let logManager = null;     // 同上
let loginFlow = null;      // 登录流程实例
let bridgeSession = null;  // Bridge 会话（PTY）
let releaseHelper = null;  // 发布助手（延迟加载）
const crashFileMap = new Map(); // 崩溃历史：不透明 ID -> 主进程真实路径

const state = {
  zeusMain: resolveZeusMain(),
  envCheck: null,
  currentProject: null,
  preview: null,        // { handle, localUrl, zpkd1Url, distBefore }
  dev: null,
  simulatorOnline: false,
};

let mainWindow = null;

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------
function createWindow() {

  const themeState = themeManager ? themeManager.getState() : { resolved: 'light', palette: { titleBar: '#f3f3f3', titleBarSymbol: '#1a1a1a', background: '#f3f3f3' } };

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 1000,
    minHeight: 680,
    backgroundColor: themeState.palette.background,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: themeState.palette.titleBar,
      symbolColor: themeState.palette.titleBarSymbol,
      height: 48,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    show: false,
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // 页面加载完成后同步主题（避免白屏闪烁）
  mainWindow.webContents.on('did-finish-load', () => {
    if (themeManager) applyThemeToWindow(mainWindow, themeManager.getState());
  });

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.on('closed', () => { mainWindow = null; });
}

// ---------------------------------------------------------------------------
// 日志（统一入口：所有日志走 logManager，批量推送到 UI）
// ---------------------------------------------------------------------------
function log(source, level, text, meta) {
  if (!logManager) return null;
  return logManager.append({ source, level, text, meta });
}

// ---------------------------------------------------------------------------
// IPC：环境
// ---------------------------------------------------------------------------
ipcMain.handle('env:check', async () => {
  const r = await runEnvironmentCheck();
  const counts = r && r.counts ? r.counts : {};
  const sum = ['ok', 'warn', 'error', 'info', 'skipped'].reduce((n, k) => n + (Number(counts[k]) || 0), 0);
  if (sum > 0 && counts.total == null) r.counts = { ...counts, total: sum };
  state.envCheck = r;
  state.zeusMain = state.zeusMain || resolveZeusMain();
  state.simulatorOnline = r.readyFor.simulatorDev;
  return r;
});

ipcMain.handle('env:zeus-path', async () => ({ zeusMain: resolveZeusMain() }));

// ---------------------------------------------------------------------------
// IPC：设备与模板
// ---------------------------------------------------------------------------
ipcMain.handle('device:list', async () => ({
  devices: listDevices(),
  simulator: {
    installed: !!findSimulatorExe(),
    exe: findSimulatorExe(),
    online: await isSimulatorOnline(),
    port: SIMULATOR_PORT,
  },
}));

ipcMain.handle('device:compatible', async (_e, { minVersion }) => ({
  devices: devicesCompatibleWith(minVersion),
}));

ipcMain.handle('template:list', async () => {
  const zeusMain = resolveZeusMain();
  if (!zeusMain) return { ok: false, error: 'zeus-cli 未安装', templates: [] };
  const r = discoverTemplates(zeusMain);
  return { ok: !!r.root, root: r.root, templates: r.templates };
});

// ---------------------------------------------------------------------------
// IPC：建项目
// ---------------------------------------------------------------------------
ipcMain.handle('project:create', async (_e, opts = {}) => {
  try {
    // ★ Dogfooding 修复：参数校验
    // 之前传错参数名（如 templateDir）会抛出 Node 内部错误
    // "The \"path\" argument must be of type string..."，完全看不出是哪个参数错了。
    // 这里做显式校验，并兼容 templateDir 别名。
    const targetDir = opts.targetDir;
    const templatePath = opts.templatePath || opts.templateDir;   // 兼容别名

    if (!targetDir || typeof targetDir !== 'string') {
      return { ok: false, error: '缺少必填参数 targetDir（项目创建目录）' };
    }
    if (!templatePath || typeof templatePath !== 'string') {
      return { ok: false, error: '缺少必填参数 templatePath（模板目录），也可用别名 templateDir' };
    }

    const r = await createProjectFromTemplate({
      ...opts,
      templatePath,        // 归一化后的参数名
      targetDir,
      onProgress: (p) => mainWindow?.webContents.send('project:progress', p),
    });
    if (r.ok) state.currentProject = { dir: targetDir, appJson: r.appJson };
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('project:open', async (_e, { dir }) => {
  try {
    const appJsonPath = path.join(dir, 'app.json');
    if (!fs.existsSync(appJsonPath)) return { ok: false, error: '该目录不是 Zepp OS 项目（缺 app.json）' };
    const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
    state.currentProject = { dir, appJson };
    return { ok: true, dir, appJson };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('project:current', async () => {
  const proj = state.currentProject;
  if (!proj || !proj.dir) return { ok: false, dir: null, appJson: null };
  try {
    const appJsonPath = path.join(proj.dir, 'app.json');
    const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
    state.currentProject = { dir: proj.dir, appJson };
    return { ok: true, dir: proj.dir, appJson };
  } catch (e) {
    state.currentProject = null;
    return { ok: false, dir: null, appJson: null, error: e.message };
  }
});

ipcMain.handle('project:pick-dir', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

// ---------------------------------------------------------------------------
// IPC：构建 / 预览 / 开发
// ---------------------------------------------------------------------------
ipcMain.handle('build:run', async (_e, { target }) => {
  const proj = state.currentProject;
  if (!proj) return { ok: false, error: '未打开项目' };
  const zeusMain = resolveZeusMain();
  if (!zeusMain) return { ok: false, error: 'zeus-cli 未安装' };

  const startedAt = Date.now();
  log('HOST', 'info', `[build] 开始构建 target=${target || '(全部)'}`);
  let r;
  try {
    r = await adapter.build({ cwd: proj.dir, target, zeusMain });
  } catch (e) {
    r = {
      ok: false,
      verdict: 'failed',
      exitCode: null,
      artifacts: [],
      events: [],
      error: `无法启动构建：${e.message}`,
      outputTail: '',
    };
  }

  // 把构建过程中的事件逐条写入日志（分类到 HOST）
  for (const ev of (r.events || [])) {
    const level = ev.type === 'failed' ? 'error' : 'info';
    log('HOST', level, ev.raw);
  }

  // 失败时做错误诊断（接入错误知识库的 35 条规则）
  let diagnosis = null;
  if (!r.ok) {
    diagnosis = errorKB.diagnoseBuild(r);
    log('HOST', 'error', `[诊断] ${diagnosis.summary}`);
    for (const h of diagnosis.hits) {
      log('HOST', 'warn', `[诊断] ${h.id} ${h.title}：${(h.explain || '').slice(0, 120)}`);
    }
  } else {
    log('HOST', 'info', `[build] 成功，产物 ${r.artifacts.length} 个：${r.artifacts.map((a) => path.basename(a)).join(', ')}`);
  }

  const result = { ...r, diagnosis };
  if (typeof result.durationMs !== 'number') result.durationMs = Date.now() - startedAt;
  mainWindow?.webContents.send('build:result', result);
  return result;
});

ipcMain.handle('preview:start', async (_e, { target, host }) => {
  const proj = state.currentProject;
  if (!proj) return { ok: false, error: '未打开项目' };
  const zeusMain = resolveZeusMain();
  if (!zeusMain) return { ok: false, error: 'zeus-cli 未安装' };

  // 先记录 dist 快照（停止时只删本次新增的 32hex zip）
  const distDir = path.join(proj.dir, 'dist');
  const before = snapshotDistZip(distDir);

  const r = await adapter.previewLocal({
    cwd: proj.dir, target, host: host || '127.0.0.1', zeusMain,
    onEvent: (ev) => log('HOST', ev.type === 'failed' ? 'error' : 'info', ev.raw),
  });

  if (r.ok) {
    state.preview = { handle: r.handle, localUrl: r.localUrl, zpkd1Url: r.zkpd1Url, distBefore: before, distDir };
  } else if (r.reason === 'timeout' && r.handle) {
    // 超时并不代表进程已退出；保留句柄，确保“停止预览”可以真正清理残留进程。
    state.preview = { handle: r.handle, localUrl: null, zpkd1Url: null, distBefore: before, distDir };
  }
  return { ok: r.ok, localUrl: r.localUrl, zpkd1Url: r.zkpd1Url, reason: r.reason, error: r.error };
});

ipcMain.handle('preview:stop', async () => {
  if (!state.preview) return { ok: true };
  await state.preview.handle.kill();
  // 清理本次 preview 产生的 32hex zip
  const removed = cleanNewZips(state.preview.distDir, state.preview.distBefore);
  state.preview = null;
  return { ok: true, removed };
});

ipcMain.handle('dev:start', async (_e, { target }) => {
  const proj = state.currentProject;
  if (!proj) return { ok: false, error: '未打开项目' };
  const zeusMain = resolveZeusMain();
  if (!zeusMain) return { ok: false, error: 'zeus-cli 未安装' };
  if (!target || typeof target !== 'string' || !target.trim()) {
    return { ok: false, reason: 'missing-target', error: '请先选择 dev 目标设备；未指定时 zeus 会等待交互输入' };
  }
  if (state.dev) return { ok: false, error: '已有 dev 会话在运行，请先停止后再启动' };
  let r;
  try {
    r = await adapter.dev({
      cwd: proj.dir, target: target.trim(), zeusMain,
      onEvent: (ev) => log('HOST', ev.type === 'failed' ? 'error' : 'info', ev.raw),
    });
  } catch (e) {
    r = { ok: false, reason: 'spawn-error', error: `无法启动 dev：${e.message}`, handle: null };
  }
  // 超时通常意味着 zeus 仍在运行（例如等待设备选择）。保留句柄，
  // 让“停止 dev”能够终止残留进程；进程已正常退出的情况不保留。
  if (r.handle && (r.ok || r.reason === 'timeout')) {
    state.dev = { handle: r.handle };
    r.handle.onExit(() => {
      if (state.dev && state.dev.handle === r.handle) state.dev = null;
    });
  }
  return { ok: r.ok, reason: r.reason, error: r.error };
});

ipcMain.handle('dev:stop', async () => {
  if (!state.dev) return { ok: true };
  const handle = state.dev.handle;
  state.dev = null;
  try {
    await handle.kill();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ---------------------------------------------------------------------------
// IPC：模拟器
// ---------------------------------------------------------------------------
ipcMain.handle('sim:launch', async () => {
  const r = launchSimulator();
  if (r.ok) {
    // 等 7650 起来（最多 30s）
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (await isSimulatorOnline()) return { ok: true, pid: r.pid, online: true };
    }
    return { ok: true, pid: r.pid, online: false, warning: '模拟器已启动但 7650 未监听' };
  }
  return r;
});

ipcMain.handle('sim:status', async () => ({
  installed: !!findSimulatorExe(),
  exe: findSimulatorExe(),
  online: await isSimulatorOnline(),
  port: SIMULATOR_PORT,
}));

// ---------------------------------------------------------------------------
// IPC：通用
// ---------------------------------------------------------------------------
ipcMain.handle('shell:openExternal', async (_e, { url }) => {
  if (/^https?:\/\//.test(url)) { await shell.openExternal(url); return { ok: true }; }
  return { ok: false };
});

ipcMain.handle('app:version', async () => ({ version: app.getVersion(), electron: process.versions.electron, node: process.versions.node }));

// 二维码渲染（主进程有 node 环境，用 qrcode 生成 dataURL 交给 canvas）
ipcMain.handle('qr:make', async (_e, { text, size = 320 }) => {
  try {
    const QRCode = require('qrcode');
    return await QRCode.toDataURL(String(text), {
      width: size, margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    });
  } catch (e) {
    return null;
  }
});

// ---------------------------------------------------------------------------
// IPC：主题
// ---------------------------------------------------------------------------
ipcMain.handle('theme:get', async () => themeManager.getState());

ipcMain.handle('theme:set', async (_e, { mode }) => {
  const state = themeManager.setMode(mode);
  applyThemeToWindow(mainWindow, state);
  return state;
});

ipcMain.handle('theme:cycle', async () => {
  const state = themeManager.cycle();
  applyThemeToWindow(mainWindow, state);
  return state;
});

// ---------------------------------------------------------------------------
// IPC：日志// ---------------------------------------------------------------------------
ipcMain.handle('logs:query', async (_e, opts = {}) => {
  if (!logManager) return { total: 0, rows: [] };
  return logManager.query(opts);
});

ipcMain.handle('logs:stats', async () => {
  if (!logManager) return { total: 0, bySource: {}, byLevel: {} };
  return logManager.stats();
});

ipcMain.handle('logs:clear', async () => {
  if (!logManager) return { ok: false };
  return logManager.clear();
});

ipcMain.handle('logs:export', async (_e, opts = {}) => {
  if (!logManager) return { ok: false, text: '' };
  return { ok: true, text: logManager.exportText(opts) };
});

ipcMain.handle('logs:append', async (_e, { source, level, text }) => {
  // 渲染进程也可以写日志（例如 UI 侧捕获的错误）
  log(source || 'HOST', level || 'info', text);
  return { ok: true };
});

// ---------------------------------------------------------------------------
// IPC：项目体检// ---------------------------------------------------------------------------
ipcMain.handle('health:check', async (_e, { dir } = {}) => {
  const target = dir || state.currentProject?.dir;
  if (!target) return { ok: false, error: '未打开项目' };
  log('HOST', 'info', `[体检] 开始检查 ${target}`);
  try {
    const r = health.fullHealthCheck(target);
    log('HOST', r.summary.ok ? 'info' : 'warn',
      `[体检] ${r.summary.ok ? '通过' : '有问题'}：app.json ${r.appJson.counts.error}错/${r.appJson.counts.warn}警，项目 ${r.health.counts.error}错/${r.health.counts.warn}警`);
    return { ok: true, ...r };
  } catch (e) {
    log('HOST', 'error', `[体检] 失败：${e.message}`);
    return { ok: false, error: e.message };
  }
});

// ---------------------------------------------------------------------------
// IPC：错误知识库// ---------------------------------------------------------------------------
ipcMain.handle('error-kb:analyze', async (_e, { text }) => {
  const hits = errorKB.analyze(text || '', { maxHits: 5 });
  return { ok: true, hits };
});

ipcMain.handle('error-kb:stats', async () => errorKB.getStats());

// ---------------------------------------------------------------------------
// IPC：修复动作
// ---------------------------------------------------------------------------

/** 列出所有可用修复动作 */
ipcMain.handle('fix:list', async () => ({ actions: fixActions.listActions() }));

/** 获取某个检查项对应的修复动作详情 */
ipcMain.handle('fix:describe', async (_e, { actionId }) => {
  const a = fixActions.FIX_ACTIONS[actionId];
  if (!a) return { ok: false, error: '未知动作' };
  return {
    ok: true,
    action: {
      id: a.id, kind: a.kind, title: a.title, description: a.description,
      url: a.url || null,
      steps: a.steps ? a.steps.map((s) => ({ label: s.label, command: s.command })) : null,
      alternativeCommands: a.alternativeCommands || null,
      manualCommand: a.manualCommand || null,
      warning: a.warning || null,
      afterHint: a.afterHint || null,
      flow: a.flow || null,
      download: a.download ? { url: a.download.url, size: a.download.size } : null,
      port: a.port || null,
      // ★ 必须透传 action 字段：login-zeus 的 action='login-flow'，
      //   前端靠它识别"要打开专用登录对话框"。
      //   之前漏了这一行 → 登录动作走成普通 guide 提示，没有「开始登录」按钮。
      action: a.action || null,
    },
  };
});

/** 执行修复动作 */
ipcMain.handle('fix:execute', async (_e, { actionId }) => {
  log('HOST', 'info', `[修复] 开始执行：${actionId}`);

  const ctx = {
    // 进度回调 → 推送 UI + 写日志
    onProgress: (p) => {
      try { mainWindow?.webContents.send('fix:progress', p); } catch (e) { /* ignore */ }
      log('HOST', 'info', `[修复] ${p.label}${p.detail ? '：' + p.detail : ''}`);
    },
    // 命令输出 → 写日志
    onOutput: ({ step, chunk, stream }) => {
      const lines = String(chunk).split(/\r?\n/).filter((l) => l.trim());
      for (const line of lines) {
        log('HOST', stream === 'stderr' ? 'warn' : 'debug', `[${step}] ${line}`);
      }
    },
    // 下载器
    download: (dl, onProgress) => downloader.download({
      url: dl.url,
      destPath: path.join(app.getPath('userData'), 'cache', dl.fileName),
      sha256: dl.sha256,
      onProgress,
    }),
    // 安装器
    runInstaller: (exePath) => downloader.runInstaller(exePath, { silent: true }),
    // 模拟器启动
    simLaunch: async () => {
      const r = launchSimulator();
      if (!r.ok) return r;
      for (let i = 0; i < 60; i++) {
        await sleep(500);
        if (await isSimulatorOnline()) return { ok: true, pid: r.pid, online: true };
      }
      return { ok: true, pid: r.pid, online: false, warning: '模拟器已启动但 7650 未监听' };
    },
    // 杀进程前确认（由 UI 弹窗，这里简化：默认允许，UI 已提示）
    confirmKill: async (owner) => {
      log('HOST', 'warn', `[修复] 即将结束进程 ${owner.name} (PID ${owner.pid})`);
      return true;
    },
  };

  try {
    const r = await fixActions.executeFix(actionId, ctx);

    // open-url 类型：主进程直接打开浏览器
    if (r.ok && r.kind === 'open-url' && r.url) {
      await shell.openExternal(r.url);
      log('HOST', 'info', `[修复] 已打开：${r.url}`);
      return { ok: true, kind: 'open-url', url: r.url, action: r.action };
    }

    if (r.ok) {
      log('HOST', 'info', `[修复] 执行成功：${actionId}`);
      // 修复成功后自动重新体检
      setTimeout(async () => {
        try {
          const env = await runEnvironmentCheck();
          state.envCheck = env;
          mainWindow?.webContents.send('env:updated', env);
        } catch (e) { /* ignore */ }
      }, 1500);
    } else {
      log('HOST', 'error', `[修复] 失败：${r.error || '未知错误'}`);
      if (r.manualCommand) {
        log('HOST', 'info', `[修复] 可手动执行：${r.manualCommand}`);
      }
    }
    return r;
  } catch (e) {
    log('HOST', 'error', `[修复] 异常：${e.message}`);
    return { ok: false, error: e.message };
  }
});

/** 复制命令到剪贴板（UI 兜底用） */
ipcMain.handle('fix:copyCommand', async (_e, { text }) => {
  try {
    require('electron').clipboard.writeText(String(text || ''));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ---------------------------------------------------------------------------
// IPC：登录流程（no-browser 方案）
// ---------------------------------------------------------------------------
ipcMain.handle('login:start', async () => {
  if (!loginFlow) return { ok: false, error: '登录模块未初始化' };
  log('HOST', 'info', '[登录] 启动登录流程（--no-browser）');
  const r = await loginFlow.start();
  if (r.ok) {
    log('HOST', 'info', `[登录] 已获取登录链接，请在浏览器打开`);
    // ★ 自动打开浏览器（用户不用再点一次）
    try {
      if (r.loginUrl) {
        await shell.openExternal(r.loginUrl);
        log('HOST', 'info', '[登录] 已在浏览器中打开登录链接');
      }
    } catch (e) {
      log('HOST', 'warn', `[登录] 自动打开浏览器失败：${e.message}（可手动点「打开浏览器」）`);
    }
  } else {
    log('HOST', 'error', `[登录] 启动失败：${r.error}`);
  }
  return r;
});

ipcMain.handle('login:submit', async (_e, { callbackUrl }) => {
  if (!loginFlow) return { ok: false, error: '登录模块未初始化' };
  log('HOST', 'info', '[登录] 提交回调链接…');
  const r = await loginFlow.submitCallback(callbackUrl);
  if (r.ok) {
    log('HOST', 'info', '[登录] 登录成功');
    // 刷新环境
    setTimeout(async () => {
      try {
        const env = await runEnvironmentCheck();
        state.envCheck = env;
        mainWindow?.webContents.send('env:updated', env);
      } catch (e) { /* ignore */ }
    }, 800);
  } else {
    log('HOST', 'error', `[登录] 失败：${r.error}`);
  }
  return r;
});

ipcMain.handle('login:cancel', async () => {
  if (!loginFlow) return { ok: false };
  return loginFlow.cancel();
});

ipcMain.handle('login:state', async () => (loginFlow ? loginFlow.getState() : { state: 'idle' }));

// ---------------------------------------------------------------------------
// IPC：app.json 可视化编辑
// ---------------------------------------------------------------------------
ipcMain.handle('appjson:read', async (_e, { dir } = {}) => {
  const target = dir || state.currentProject?.dir;
  if (!target) return { ok: false, error: '未打开项目' };
  const r = appJsonEditor.readAppJson(target);
  if (r.ok) {
    log('HOST', 'info', `[编辑器] 已加载 app.json（${r.view.targets.length} 个 target）`);
  } else {
    log('HOST', 'error', `[编辑器] 加载失败：${r.error}`);
  }
  return r;
});

ipcMain.handle('appjson:write', async (_e, { patch } = {}) => {
  const target = state.currentProject?.dir;
  if (!target) return { ok: false, error: '未打开项目' };
  log('HOST', 'info', '[编辑器] 保存 app.json…');
  const r = appJsonEditor.writeAppJson(target, patch || {});
  if (r.ok) {
    // 更新内存中的项目状态
    if (state.currentProject) state.currentProject.appJson = r.json;
    log('HOST', 'info',
      `[编辑器] 保存成功${r.backup ? '（已备份）' : ''}` +
      (r.validation ? `，校验 ${r.validation.counts.error} 错 ${r.validation.counts.warn} 警` : ''));
    if (r.validation?.errors?.length) {
      for (const e of r.validation.errors.slice(0, 5)) {
        log('HOST', 'error', `[编辑器] ${e.rulesId} ${e.title}`);
      }
    }
  } else {
    log('HOST', 'error', `[编辑器] 保存失败：${r.error}`);
  }
  return r;
});

ipcMain.handle('appjson:backups', async () => {
  const target = state.currentProject?.dir;
  if (!target) return { ok: false, error: '未打开项目', backups: [] };
  return { ok: true, backups: appJsonEditor.listBackups(target) };
});

ipcMain.handle('appjson:restore', async (_e, { name }) => {
  const target = state.currentProject?.dir;
  if (!target) return { ok: false, error: '未打开项目' };
  const r = appJsonEditor.restoreBackup(target, name);
  if (r.ok) {
    log('HOST', 'info', `[编辑器] 已回滚到备份 ${name}`);
    // 重新加载
    const fresh = appJsonEditor.readAppJson(target);
    if (fresh.ok && state.currentProject) state.currentProject.appJson = fresh.json;
  }
  return r;
});

ipcMain.handle('appjson:permissions', async () => ({
  ok: true,
  permissions: appJsonEditor.KNOWN_PERMISSIONS,
}));

// ---------------------------------------------------------------------------
// IPC：Bridge 连接（需要 PTY）
// ---------------------------------------------------------------------------
ipcMain.handle('bridge:prereq', async () => {
  const zeusMain = resolveZeusMain();
  let zeusVersion = null;
  if (zeusMain) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(zeusMain)), 'package.json'), 'utf8'));
      zeusVersion = pkg.version;
    } catch (e) { /* ignore */ }
  }
  return { ok: true, ...checkPrerequisites({ zeusVersion }) };
});

ipcMain.handle('bridge:start', async () => {
  const proj = state.currentProject;
  if (!proj) return { ok: false, error: '未打开项目（Bridge 必须在项目根目录运行）' };
  const zeusMain = resolveZeusMain();
  const { nodeExe } = resolveNodeExe();
  if (!zeusMain || !nodeExe) return { ok: false, error: 'zeus-cli 或 node.exe 未找到' };

  if (bridgeSession) await bridgeSession.stop();

  bridgeSession = new BridgeSession({
    zeusMain,
    nodeExe,
    cwd: proj.dir,
    onOutput: (d) => {
      // Bridge 输出进日志（过滤 ANSI）
      const clean = d.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
      if (clean.trim()) log('HOST', 'debug', `[bridge] ${clean.trimEnd()}`);
      try { mainWindow?.webContents.send('bridge:output', { raw: d }); } catch (e) { /* ignore */ }
    },
    onStateChange: (st) => {
      try { mainWindow?.webContents.send('bridge:state', st); } catch (e) { /* ignore */ }
    },
  });

  log('HOST', 'info', '[Bridge] 启动中…');
  const r = await bridgeSession.start();
  log('HOST', r.ok ? 'info' : 'error', `[Bridge] ${r.ok ? '就绪' : '失败：' + r.error}`);
  return { ok: r.ok, error: r.error, state: bridgeSession.getState() };
});

ipcMain.handle('bridge:connect', async () => {
  if (!bridgeSession) return { ok: false, error: 'Bridge 未启动' };
  const r = await bridgeSession.connect();
  log('HOST', r.ok ? 'info' : 'warn', `[Bridge] connect：${r.ok ? '已连接' : r.error}`);
  return r;
});

ipcMain.handle('bridge:install', async (_e, { target } = {}) => {
  if (!bridgeSession) return { ok: false, error: 'Bridge 未启动' };
  log('HOST', 'info', `[Bridge] 安装 ${target || '(默认)'}…`);
  const r = await bridgeSession.install(target);
  log('HOST', r.ok ? 'info' : 'error', `[Bridge] 安装${r.ok ? '完成' : '失败'}`);
  return r;
});

ipcMain.handle('bridge:uninstall', async (_e, { appid } = {}) => {
  if (!bridgeSession) return { ok: false, error: 'Bridge 未启动' };
  const r = await bridgeSession.uninstall(appid);
  log('HOST', 'info', `[Bridge] 卸载 ${appid || ''}：${r.ok ? '完成' : r.error}`);
  return r;
});

ipcMain.handle('bridge:screenshot', async () => {
  if (!bridgeSession) return { ok: false, error: 'Bridge 未启动' };
  const destDir = path.join(app.getPath('userData'), 'screenshots');
  const dest = path.join(destDir, `shot-${Date.now()}.png`);
  log('HOST', 'info', '[Bridge] 截图…');
  const r = await bridgeSession.screenshot(dest);
  log('HOST', r.ok ? 'info' : 'warn', `[Bridge] 截图${r.ok ? '已保存：' + r.savedPath : '失败：' + r.error}`);
  return r;
});

ipcMain.handle('bridge:command', async (_e, { cmd } = {}) => {
  if (!bridgeSession) return { ok: false, error: 'Bridge 未启动' };
  if (!cmd || typeof cmd !== 'string') return { ok: false, error: '命令为空' };
  return bridgeSession.runCommand(cmd);
});

ipcMain.handle('bridge:state', async () => (bridgeSession ? bridgeSession.getState() : { state: 'idle' }));

ipcMain.handle('bridge:stop', async () => {
  if (!bridgeSession) return { ok: true };
  await bridgeSession.stop();
  bridgeSession = null;
  log('HOST', 'info', '[Bridge] 已关闭');
  return { ok: true };
});

// ---------------------------------------------------------------------------
// IPC：环境快照
// ---------------------------------------------------------------------------
ipcMain.handle('snapshot:build', async () => {
  try {
    const env = state.envCheck || await runEnvironmentCheck();
    state.envCheck = env;
    // ★ buildSnapshot 是 async，必须 await
    const snap = await envSnapshot.buildSnapshot({
      envCheck: env,
      zeusMain: resolveZeusMain(),
      projectDir: state.currentProject?.dir || null,
    });
    if (snap && snap.ok === false) return { ok: false, error: snap.error };
    log('HOST', 'info', '[快照] 已生成环境快照');
    return ipcSafe({ ok: true, snapshot: snap });
  } catch (e) {
    log('HOST', 'error', `[快照] 生成失败：${e.message}`);
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('snapshot:export', async () => {
  try {
    const env = state.envCheck || await runEnvironmentCheck();
    const snap = await envSnapshot.buildSnapshot({
      envCheck: env,
      zeusMain: resolveZeusMain(),
      projectDir: state.currentProject?.dir || null,
    });
    if (snap && snap.ok === false) return { ok: false, error: snap.error };
    const destDir = path.join(app.getPath('userData'), 'snapshots');
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, `env-snapshot-${Date.now()}.json`);
    const r = envSnapshot.exportSnapshot(snap, dest);
    if (r.ok) log('HOST', 'info', `[快照] 已导出：${r.path}`);
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('snapshot:compare', async (_e, { a, b } = {}) => {
  try {
    const ra = JSON.parse(fs.readFileSync(a, 'utf8'));
    const rb = JSON.parse(fs.readFileSync(b, 'utf8'));
    return { ok: true, diff: envSnapshot.compareSnapshots(ra, rb) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ---------------------------------------------------------------------------
// IPC：崩溃现场归档
// ---------------------------------------------------------------------------
ipcMain.handle('crash:collect', async (_e, { errorInfo, context } = {}) => {
  try {
    const env = state.envCheck || null;
    // ★ collectCrashReport 是 async，必须 await
    const report = await crashReport.collectCrashReport({
      projectDir: state.currentProject?.dir || null,
      logManager,
      envCheck: env,
      error: errorInfo ? normalizeErrorInput(errorInfo) : null,
      context: context || {},
    });
    log('HOST', 'warn', '[崩溃] 已收集崩溃现场');
    return ipcSafe({ ok: true, report });
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('crash:export', async (_e, { errorInfo, context } = {}) => {
  try {
    const env = state.envCheck || null;
    const report = await crashReport.collectCrashReport({
      projectDir: state.currentProject?.dir || null,
      logManager,
      envCheck: env,
      error: errorInfo ? normalizeErrorInput(errorInfo) : null,
      context: context || {},
    });
    const destDir = path.join(app.getPath('userData'), 'crashes');
    fs.mkdirSync(destDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(destDir, `crash-report-${stamp}.zip`);
    const r = await crashReport.exportCrashReport(report, dest);
    if (r.ok) {
      try {
        fs.writeFileSync(path.join(destDir, `crash-report-${stamp}.json`), JSON.stringify(envSnapshot.redactSensitive(report), null, 2), 'utf8');
      } catch (e) { /* zip 已成功，详情文件失败不影响导出 */ }
    }
    if (r.ok) log('HOST', 'info', `[崩溃] 已归档：${r.path}`);
    if (r.ok) {
      r.path = envSnapshot.maskUserPath(r.path);
    }
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('crash:list', async () => {
  const dir = path.join(app.getPath('userData'), 'crashes');
  try {
    const r = crashReport.getRecentCrashes(dir, 20, { includeFsPath: true });
    // getRecentCrashes 返回 { ok, dir, crashes, ... }
    if (r && typeof r === 'object' && Array.isArray(r.crashes)) {
      crashFileMap.clear();
      r.crashes = r.crashes.map((c) => {
        const id = crypto.createHash('sha256').update(String(c.fsPath || c.path || '')).digest('hex').slice(0, 20);
        if (c.fsPath) crashFileMap.set(id, c.fsPath);
        const safe = { ...c, id };
        delete safe.fsPath;
        // 历史列表本身也脱敏，防止共享截图/导出界面时泄露用户名。
        safe.name = envSnapshot.maskUserPath(safe.name || '');
        safe.path = envSnapshot.maskUserPath(safe.path || '');
        return safe;
      });
      r.dir = envSnapshot.maskUserPath(r.dir);
      r.dirs = (r.dirs || []).map((d) => envSnapshot.maskUserPath(d));
      return r;
    }
    return { ok: true, crashes: [] };
  } catch (e) {
    return { ok: false, error: e.message, crashes: [] };
  }
});

ipcMain.handle('crash:read', async (_e, { id } = {}) => {
  try {
    const target = crashFileMap.get(String(id || ''));
    if (!target) return { ok: false, error: '崩溃报告不存在或历史列表已刷新' };
    if (!/\.json$/i.test(target) || !/^crash-report-.*\.json$/i.test(path.basename(target))) {
      return { ok: false, error: '请选择 crash-report-*.json 报告文件' };
    }
    const report = JSON.parse(fs.readFileSync(target, 'utf8'));
    return ipcSafe({ ok: true, report });
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('crash:delete', async (_e, { id } = {}) => {
  try {
    const target = crashFileMap.get(String(id || ''));
    if (!target) return { ok: false, error: '崩溃报告不存在或历史列表已刷新' };
    if (!/^crash-report-.*\.(json|zip)$/i.test(path.basename(target))) {
      return { ok: false, error: '不是崩溃报告文件' };
    }
    if (!fs.existsSync(target)) return { ok: false, error: '报告不存在' };
    const base = target.slice(0, -path.extname(target).length);
    const targets = [target, base + (path.extname(target).toLowerCase() === '.json' ? '.zip' : '.json')];
    for (const file of targets) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    for (const [key, mapped] of crashFileMap) {
      if (targets.includes(mapped)) crashFileMap.delete(key);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/** 把 IPC 传来的错误对象还原成 Error 实例 */
function normalizeErrorInput(info) {
  if (info instanceof Error) return info;
  if (typeof info === 'string') return new Error(info);
  if (info && typeof info === 'object') {
    const e = new Error(info.message || '未知错误');
    if (info.stack) e.stack = info.stack;
    if (info.name) e.name = info.name;
    return e;
  }
  return new Error('未知错误');
}

/**
 * IPC 返回值净化
 * ★ 关键：Electron IPC 用结构化克隆，Error / Map / Set / 函数 / undefined 循环引用
 *   都会导致 "An object could not be cloned"。
 *   这里统一转成纯 JSON 可序列化对象。
 */
/** 读设备表（供 zab 解析用） */
let __deviceTableCache = null;
function loadDeviceTable() {
  if (__deviceTableCache) return __deviceTableCache;
  try {
    const p = path.join(__dirname, 'data', 'devices.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    __deviceTableCache = j.devices || [];
  } catch (e) {
    __deviceTableCache = [];
  }
  return __deviceTableCache;
}

function ipcSafe(value) {
  try {
    return JSON.parse(JSON.stringify(value, (key, v) => {
      // Error 实例转成普通对象
      if (v instanceof Error) {
        return { name: v.name, message: v.message, stack: v.stack };
      }
      if (v instanceof Map) return Object.fromEntries(v);
      if (v instanceof Set) return Array.from(v);
      if (typeof v === 'function') return undefined;
      if (typeof v === 'bigint') return String(v);
      return v;
    }));
  } catch (e) {
    return { ok: false, error: `返回值无法序列化：${e.message}` };
  }
}

// ---------------------------------------------------------------------------
// IPC：发布助手（延迟加载）
// ---------------------------------------------------------------------------
function getReleaseHelper() {
  if (releaseHelper) return releaseHelper;
  try {
    releaseHelper = require('./core/release-helper');
    return releaseHelper;
  } catch (e) {
    return null;
  }
}

ipcMain.handle('release:inspect', async (_e, { zabPath } = {}) => {
  const rh = getReleaseHelper();
  if (!rh) return { ok: false, error: '发布助手模块未就绪' };
  let target = zabPath;
  if (!target && state.currentProject) {
    const distDir = path.join(state.currentProject.dir, 'dist');
    if (fs.existsSync(distDir)) {
      const zabs = fs.readdirSync(distDir).filter((f) => f.endsWith('.zab'))
        .map((f) => ({ f, t: fs.statSync(path.join(distDir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      if (zabs.length) target = path.join(distDir, zabs[0].f);
    }
  }
  if (!target) return { ok: false, error: '没有构建产物，请先构建' };
  let currentAppJson = state.currentProject?.appJson || null;
  if (state.currentProject?.dir) {
    try {
      currentAppJson = JSON.parse(fs.readFileSync(path.join(state.currentProject.dir, 'app.json'), 'utf8'));
      state.currentProject.appJson = currentAppJson;
    } catch (e) { /* 保留缓存值，inspectZab 会报告无法读取 */ }
  }
  const r = rh.inspectZab(target, currentAppJson);
  const summary = rh.summarizeInspectResult ? rh.summarizeInspectResult(r) : null;
  if (summary) r.summary = summary;
  log('HOST', r.ok ? 'info' : 'warn', `[发布] 产物检查：${r.ok ? '通过' : '有问题'}`);
  return ipcSafe(r);
});

ipcMain.handle('release:check-icon', async (_e, { iconPath } = {}) => {
  const rh = getReleaseHelper();
  if (!rh) return { ok: false, error: '发布助手模块未就绪' };
  const r = rh.checkIcon(iconPath);
  r.summary = rh.summarizeInspectResult ? rh.summarizeInspectResult(r) : null;
  return r;
});

ipcMain.handle('release:check-screenshot', async (_e, { pngPath } = {}) => {
  const rh = getReleaseHelper();
  if (!rh) return { ok: false, error: '发布助手模块未就绪' };
  const r = rh.checkScreenshot(pngPath);
  r.summary = rh.summarizeInspectResult ? rh.summarizeInspectResult(r) : null;
  return r;
});

ipcMain.handle('release:checklist', async (_e, opts = {}) => {
  const rh = getReleaseHelper();
  if (!rh) return { ok: false, error: '发布助手模块未就绪' };
  try {
    const proj = state.currentProject;
    let appJson = proj?.appJson || null;
    if (proj?.dir) {
      try {
        appJson = JSON.parse(fs.readFileSync(path.join(proj.dir, 'app.json'), 'utf8'));
        proj.appJson = appJson;
      } catch (e) { /* 使用最近一次成功读取的配置 */ }
    }
    let zabInfo = null;
    if (opts.zabPath || proj) {
      let target = opts.zabPath;
      if (!target && proj) {
        const distDir = path.join(proj.dir, 'dist');
        if (fs.existsSync(distDir)) {
          const zabs = fs.readdirSync(distDir).filter((f) => f.endsWith('.zab'))
            .map((f) => ({ f, t: fs.statSync(path.join(distDir, f)).mtimeMs }))
            .sort((a, b) => b.t - a.t);
          if (zabs.length) target = path.join(distDir, zabs[0].f);
        }
      }
      if (target) zabInfo = rh.inspectZab(target, appJson);
    }
    const checklist = rh.buildReleaseChecklist({
      appJson,
      zabInfo,
      iconCheck: opts.iconCheck || null,
      screenshotChecks: opts.screenshotChecks || [],
      targetRegions: opts.targetRegions || [],
      serviceCategory: opts.serviceCategory || null,
      category: opts.category || null,
      privacyStatement: opts.privacyStatement || null,
      hasSdk: typeof opts.hasSdk === 'boolean' ? opts.hasSdk : undefined,
      sdkList: Array.isArray(opts.sdkList) ? opts.sdkList : [],
      qualificationFiles: Array.isArray(opts.qualificationFiles) ? opts.qualificationFiles : [],
    });
    return ipcSafe({ ok: true, checklist });
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('release:export-checklist', async (_e, { checklist } = {}) => {
  const rh = getReleaseHelper();
  if (!rh) return { ok: false, error: '发布助手模块未就绪' };
  const destDir = path.join(app.getPath('userData'), 'release');
  const dest = path.join(destDir, `release-checklist-${Date.now()}.md`);
  return rh.exportChecklistMarkdown(checklist, dest);
});

ipcMain.handle('release:compose-screenshot', async (_e, { srcPath, shape } = {}) => {
  const rh = getReleaseHelper();
  if (!rh) return { ok: false, error: '发布助手模块未就绪' };
  const destDir = path.join(app.getPath('userData'), 'release', 'screenshots');
  const dest = path.join(destDir, `screenshot-${Date.now()}.png`);
  return rh.composeScreenshot(srcPath, dest, { shape: shape || 'round' });
});

// ---------------------------------------------------------------------------
// IPC：模拟器直推（7650，实验性增强路径）
// ---------------------------------------------------------------------------
ipcMain.handle('simpush:probe', async () => {
  const r = await simPush.probe();
  log('HOST', r.ok ? 'info' : 'warn', `[直推] 探测：${r.ok ? '模拟器在线' : r.error}`);
  return r;
});

/**
 * 直推：把构建产物直接推给模拟器
 * @param {{zabPath?:string, targetHint?:string, fallback?:boolean}} opts
 *    zabPath 为空时用最新构建产物
 */
ipcMain.handle('simpush:push', async (_e, opts = {}) => {
  const proj = state.currentProject;
  if (!proj) return { ok: false, error: '未打开项目' };

  // 找 zab
  let zabPath = opts.zabPath;
  if (!zabPath) {
    const distDir = path.join(proj.dir, 'dist');
    if (!fs.existsSync(distDir)) return { ok: false, error: '还没有构建产物，请先构建' };
    const zabs = fs.readdirSync(distDir)
      .filter((f) => f.endsWith('.zab'))
      .map((f) => ({ f, t: fs.statSync(path.join(distDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (!zabs.length) return { ok: false, error: 'dist 里没有 .zab 文件' };
    zabPath = path.join(distDir, zabs[0].f);
    log('HOST', 'info', `[直推] 使用最新产物：${zabs[0].f}`);
  }

  log('HOST', 'info', `[直推] 开始推送 ${path.basename(zabPath)}`);

  const onProgress = (stage, detail) => {
    log('HOST', 'info', `[直推] ${stage}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    try { mainWindow?.webContents.send('simpush:progress', { stage, detail }); } catch (e) { /* ignore */ }
  };

  let r = await simPush.pushToSimulator({
    zabPath,
    targetHint: opts.targetHint,
    onProgress,
  });

  // 失败且允许降级 → 用 zeus install
  if (!r.ok && opts.fallback !== false) {
    log('HOST', 'warn', `[直推] 失败（${r.error}），降级到 zeus install…`);
    const zeusMain = resolveZeusMain();
    const { nodeExe } = resolveNodeExe();
    if (zeusMain && nodeExe) {
      const fb = await simPush.installViaZeus({
        zabPath,
        target: opts.targetHint,
        zeusMain,
        nodeExe,
        onProgress,
      });
      if (fb.ok) {
        log('HOST', 'info', '[直推] 已通过 zeus install 降级成功');
        return {
          ok: true,
          viaFallback: true,
          directError: r.error,
          output: fb.output,
          note: '直推失败，已用 zeus install 完成安装',
        };
      }
      log('HOST', 'error', `[直推] 降级也失败：${fb.error || '未知'}`);
      return { ok: false, error: r.error, hint: r.hint, fallbackError: fb.error, fallbackOutput: fb.output };
    }
  }

  if (r.ok) {
    r.delivery = 'sent';
    r.installed = false;
    r.note = '已把预览包发送到模拟器；是否出现在 Apps 列表取决于模拟器版本，若未出现请用下方 zeus install 正式安装';
    log('HOST', 'info', `[直推] 成功：${r.projectName}（appId ${r.appid}）`);
  } else {
    log('HOST', 'error', `[直推] 失败：${r.error}`);
  }
  return r;
});

// ---------------------------------------------------------------------------
// IPC：zab 设备包解析（修复 dogfooding 问题 4）
//   让用户选设备名，软件自动解析出 zeus install --target 需要的 zpk 文件名
// ---------------------------------------------------------------------------
ipcMain.handle('zab:devices', async (_e, { zabPath } = {}) => {
  let target = zabPath;
  if (!target && state.currentProject) {
    const distDir = path.join(state.currentProject.dir, 'dist');
    if (fs.existsSync(distDir)) {
      const zabs = fs.readdirSync(distDir).filter((f) => f.endsWith('.zab'))
        .map((f) => ({ f, t: fs.statSync(path.join(distDir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      if (zabs.length) target = path.join(distDir, zabs[0].f);
    }
  }
  if (!target) return { ok: false, error: '没有构建产物，请先构建', packages: [] };

  const deviceTable = loadDeviceTable();
  const r = await zabDevices.listZabPackages(target, deviceTable);
  return ipcSafe(r);
});

/** 通过 zeus install 安装到模拟器（自动解析 target） */
ipcMain.handle('install:toSimulator', async (_e, { zabPath, deviceName } = {}) => {
  const proj = state.currentProject;
  if (!proj) return { ok: false, error: '未打开项目' };

  // 找 zab
  let target = zabPath;
  if (!target) {
    const distDir = path.join(proj.dir, 'dist');
    if (!fs.existsSync(distDir)) return { ok: false, error: '还没有构建产物' };
    const zabs = fs.readdirSync(distDir).filter((f) => f.endsWith('.zab'))
      .map((f) => ({ f, t: fs.statSync(path.join(distDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (!zabs.length) return { ok: false, error: 'dist 里没有 .zab' };
    target = path.join(distDir, zabs[0].f);
  }

  // 解析 target
  const deviceTable = loadDeviceTable();
  const listed = await zabDevices.listZabPackages(target, deviceTable);
  if (!listed.ok) return { ok: false, error: listed.error };

  const resolved = zabDevices.resolveInstallTarget(listed.packages, deviceName);
  if (!resolved.target && listed.packages.length > 1 && !deviceName) {
    return {
      ok: false,
      error: resolved.reason,
      needDevice: true,
      devices: [...new Set(listed.packages.flatMap((p) => p.deviceNames || []))].sort(),
    };
  }

  const zeusMain = resolveZeusMain();
  const { nodeExe } = resolveNodeExe();
  if (!zeusMain || !nodeExe) return { ok: false, error: 'zeus-cli 或 node.exe 未找到' };

  log('HOST', 'info', `[安装] ${path.basename(target)} → target=${resolved.target || '(自动)'}（${resolved.reason}）`);

  const args = [zeusMain, 'install', '--path', target];
  if (resolved.target) args.push('--target', resolved.target);

  const { execFile } = require('node:child_process');
  const r = await new Promise((resolve) => {
    execFile(nodeExe, args, { timeout: 180000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = ((stdout || '') + (stderr || '')).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
      if (err) resolve({ ok: false, error: err.message, output: out });
      else {
        const accepted = /has accepted the package/i.test(out);
        resolve({ ok: accepted, output: out, accepted, target: resolved.target });
      }
    });
  });

  if (r.ok) {
    log('HOST', 'info', `[安装] 成功（${resolved.reason}）`);
  } else {
    log('HOST', 'error', `[安装] 失败：${r.error || r.output?.slice(0, 200)}`);
  }
  return ipcSafe(r);
});

// ---------------------------------------------------------------------------
// IPC：模拟器截图（修复 dogfooding 问题 7）
//   解决"推送/安装后无法确认应用渲染成什么样"的痛点
// ---------------------------------------------------------------------------
ipcMain.handle('simshot:capture', async () => {
  const dir = path.join(app.getPath('userData'), 'screenshots');
  const dest = path.join(dir, `sim-${Date.now()}.png`);
  const r = await simShot.captureSimulatorScreenshot(dest);
  if (r.ok) {
    log('HOST', 'info', `[截图] 模拟器截图已保存：${r.path}（${(r.size / 1024).toFixed(1)}KB）`);
    // 返回 data URL 供 UI 直接展示（避免 CSP 问题）
    try {
      const b64 = fs.readFileSync(r.path).toString('base64');
      return { ok: true, path: r.path, size: r.size, dataUrl: `data:image/png;base64,${b64}` };
    } catch (e) {
      return { ok: true, path: r.path, size: r.size };
    }
  }
  log('HOST', 'warn', `[截图] 失败：${r.error}`);
  return r;
});

ipcMain.handle('simshot:port', async () => simShot.readSimulatorDevToolsPort());

/** 列出可推送的构建产物 */
ipcMain.handle('simpush:artifacts', async () => {  const proj = state.currentProject;
  if (!proj) return { ok: false, artifacts: [] };
  const distDir = path.join(proj.dir, 'dist');
  if (!fs.existsSync(distDir)) return { ok: true, artifacts: [] };
  const artifacts = fs.readdirSync(distDir)
    .filter((f) => f.endsWith('.zab'))
    .map((f) => {
      const st = fs.statSync(path.join(distDir, f));
      return { name: f, path: path.join(distDir, f), size: st.size, at: st.mtimeMs };
    })
    .sort((a, b) => b.at - a.at);
  return { ok: true, artifacts };
});

/** 当前项目的 target 列表（供构建 UI 用） */
ipcMain.handle('project:targets', async () => {  const target = state.currentProject?.dir;
  if (!target) return { ok: false, error: '未打开项目', targets: [] };
  const r = appJsonEditor.readAppJson(target);
  if (!r.ok) return { ok: false, error: r.error, targets: [] };
  return {
    ok: true,
    configVersion: r.view.configVersion,
    minVersion: r.view.runtime.minVersion,
    // v3 用设备显示名，v2 用 target key
    targets: r.view.targets.map((t) => ({
      key: t.key,
      style: t.style,
      designWidth: t.designWidth,
      platforms: t.platforms,
    })),
  };
});

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------
function snapshotDistZip(distDir) {
  const set = new Set();
  try {
    if (fs.existsSync(distDir)) {
      for (const f of fs.readdirSync(distDir)) if (/^[0-9a-f]{32}\.zip$/.test(f)) set.add(f);
    }
  } catch (e) { /* ignore */ }
  return set;
}

function cleanNewZips(distDir, before) {
  const removed = [];
  try {
    if (fs.existsSync(distDir)) {
      for (const f of fs.readdirSync(distDir)) {
        if (/^[0-9a-f]{32}\.zip$/.test(f) && !before.has(f)) {
          fs.unlinkSync(path.join(distDir, f));
          removed.push(f);
        }
      }
    }
  } catch (e) { /* ignore */ }
  return removed;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------
// ★ 启动前确保 userData 目录存在。
//   实测（2026-12-19）：应用改名后（zeppos-studio → zeus-studio），新目录不存在时
//   Electron 不会自动创建它，导致 crashpad/GPU 缓存初始化失败，进程静默退出。
//   这里提前 mkdir，避免首次启动失败。
try {
  const userDataDir = app.getPath('userData');
  if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir, { recursive: true });
} catch (e) { /* ignore：目录创建失败时下面还有兜底 */ }

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  // ★ 单实例锁失败时不要直接退出。
  //   实测（2026-12-19）：某些安全软件（McAfee）会拦截 Chromium 的 lockfile 创建，
  //   此时 requestSingleInstanceLock() 返回 false，但应用其实完全可以正常使用。
  //   直接 app.quit() 会导致"双击无反应、无窗口、无日志"的假死现象。
  //   这里改为：记录诊断到控制台，然后继续启动（降级为允许开多个实例）。
  console.warn('[Zeus Studio] 单实例锁获取失败（可能被安全软件拦截），继续启动。');
} else {
  app.on('second-instance', () => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });
}

// 下面是原 else 分支的主体，无条件执行（保证锁失败也能启动）
{

  // Electron 的 ready 偶尔会被 GPU/环境问题阻塞。若 15 秒内未 ready，
  // 把诊断写入用户目录，避免启动表现为“无窗口、无日志、无提示”。
  const readyWatchdog = setTimeout(() => {
    try {
      const dir = app.getPath('userData');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'startup-diagnostic.log'),
        `${new Date().toISOString()} app.whenReady 超过 15s 未完成；electron=${process.versions.electron} node=${process.versions.node} gpuDisabled=${!ENABLE_GPU}\n`,
        'utf8');
    } catch (e) { /* ignore */ }
  }, 15000);

  app.whenReady().then(() => {
    clearTimeout(readyWatchdog);

    // 主题管理器（需要 userData 路径，必须在 ready 后）
    themeManager = new ThemeManager(app.getPath('userData'));
    nativeTheme.themeSource = themeManager.mode === 'system' ? 'system' : themeManager.mode;

    // 日志管理器（批量推送，避免 IPC 风暴）
    logManager = new LogManager({
      logDir: path.join(app.getPath('userData'), 'logs'),
      onFlush: (batch) => {
        try { mainWindow?.webContents.send('log:batch', batch); } catch (e) { /* ignore */ }
      },
    });
    logManager.startSession();
    log('HOST', 'info', `Zeus Studio v${app.getVersion()} 启动（Electron ${process.versions.electron} / Node ${process.versions.node}）`);
    log('HOST', 'info', `日志文件：${logManager.stats().sessionFile}`);

    // 登录流程（no-browser 方案）
    loginFlow = new LoginFlow({
      zeusMain: resolveZeusMain(),
      onLog: (s) => log('HOST', 'debug', `[login] ${s.trim()}`),
    });

    // 系统主题变化时（仅 system 模式）跟随
    nativeTheme.on('updated', () => {
      const state = themeManager.onSystemChange();
      if (state) applyThemeToWindow(mainWindow, state);
    });

    createWindow();

    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  }).catch((err) => {
    clearTimeout(readyWatchdog);
    try {
      const dir = app.getPath('userData');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'startup-diagnostic.log'),
        `${new Date().toISOString()} app.whenReady 失败：${err && err.stack || err}\n`, 'utf8');
    } catch (e) { /* ignore */ }
  });

  // ★ 退出前必须清理所有子进程（退出后 zeus/simulator 进程为 0）
  let cleanedUp = false;
  app.on('before-quit', async (e) => {
    if (cleanedUp) return;
    e.preventDefault();
    cleanedUp = true;
    try {
      if (state.preview) { await state.preview.handle.kill(); cleanNewZips(state.preview.distDir, state.preview.distBefore); }
      if (state.dev) await state.dev.handle.kill();
      if (bridgeSession) { await bridgeSession.stop(); bridgeSession = null; }
      await pm.killAll();
      if (logManager) { logManager.flushNow(); logManager.close(); }
    } catch (err) { /* ignore */ }
    app.quit();
  });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}

// 未捕获异常兜底：确保不留僵尸进程
process.on('uncaughtException', async (err) => {
  console.error('[uncaught]', err);
  try { await pm.killAll(); } catch (e) { /* ignore */ }
});
