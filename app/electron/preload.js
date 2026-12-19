/**
 * Preload：只暴露受控 API（contextIsolation 安全边界）
 * UI 只能发意图，不能直接碰 Node / 子进程
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('studio', {
  // 环境
  checkEnv: () => ipcRenderer.invoke('env:check'),
  getZeusPath: () => ipcRenderer.invoke('env:zeus-path'),

  // 设备与模板
  listDevices: () => ipcRenderer.invoke('device:list'),
  compatibleDevices: (minVersion) => ipcRenderer.invoke('device:compatible', { minVersion }),
  listTemplates: () => ipcRenderer.invoke('template:list'),

  // 项目
  createProject: (opts) => ipcRenderer.invoke('project:create', opts),
  openProject: (dir) => ipcRenderer.invoke('project:open', { dir }),
  getCurrentProject: () => ipcRenderer.invoke('project:current'),
  pickDirectory: () => ipcRenderer.invoke('project:pick-dir'),

  // 构建 / 预览 / 开发
  build: (target) => ipcRenderer.invoke('build:run', { target }),
  startPreview: (opts) => ipcRenderer.invoke('preview:start', opts),
  stopPreview: () => ipcRenderer.invoke('preview:stop'),
  startDev: (target) => ipcRenderer.invoke('dev:start', { target }),
  stopDev: () => ipcRenderer.invoke('dev:stop'),

  // 模拟器
  launchSimulator: () => ipcRenderer.invoke('sim:launch'),
  simStatus: () => ipcRenderer.invoke('sim:status'),

  // 通用
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', { url }),
  appVersion: () => ipcRenderer.invoke('app:version'),
  makeQrDataUrl: (text, size) => ipcRenderer.invoke('qr:make', { text, size }),

  // 主题
  getTheme: () => ipcRenderer.invoke('theme:get'),
  setTheme: (mode) => ipcRenderer.invoke('theme:set', { mode }),
  cycleTheme: () => ipcRenderer.invoke('theme:cycle'),

  // 日志
  queryLogs: (opts) => ipcRenderer.invoke('logs:query', opts),
  logStats: () => ipcRenderer.invoke('logs:stats'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),
  exportLogs: (opts) => ipcRenderer.invoke('logs:export', opts),
  appendLog: (source, level, text) => ipcRenderer.invoke('logs:append', { source, level, text }),

  // 项目体检
  healthCheck: (dir) => ipcRenderer.invoke('health:check', { dir }),

  // 错误知识库
  analyzeError: (text) => ipcRenderer.invoke('error-kb:analyze', { text }),
  errorKbStats: () => ipcRenderer.invoke('error-kb:stats'),

  // 修复动作（核心）
  listFixActions: () => ipcRenderer.invoke('fix:list'),
  describeFix: (actionId) => ipcRenderer.invoke('fix:describe', { actionId }),
  executeFix: (actionId) => ipcRenderer.invoke('fix:execute', { actionId }),
  copyToClipboard: (text) => ipcRenderer.invoke('fix:copyCommand', { text }),

  // 登录流程
  startLogin: () => ipcRenderer.invoke('login:start'),
  submitLoginCallback: (callbackUrl) => ipcRenderer.invoke('login:submit', { callbackUrl }),
  cancelLogin: () => ipcRenderer.invoke('login:cancel'),
  getLoginState: () => ipcRenderer.invoke('login:state'),

  // app.json 可视化编辑
  readAppJson: (dir) => ipcRenderer.invoke('appjson:read', { dir }),
  writeAppJson: (patch) => ipcRenderer.invoke('appjson:write', { patch }),
  listBackups: () => ipcRenderer.invoke('appjson:backups'),
  restoreBackup: (name) => ipcRenderer.invoke('appjson:restore', { name }),
  getPermissions: () => ipcRenderer.invoke('appjson:permissions'),
  getProjectTargets: () => ipcRenderer.invoke('project:targets'),

  // 模拟器直推（7650，实验性）
  probeSimPush: () => ipcRenderer.invoke('simpush:probe'),
  pushToSimulator: (opts) => ipcRenderer.invoke('simpush:push', opts || {}),
  listPushArtifacts: () => ipcRenderer.invoke('simpush:artifacts'),

  // 模拟器截图
  captureSimulatorScreenshot: () => ipcRenderer.invoke('simshot:capture'),
  getSimulatorPort: () => ipcRenderer.invoke('simshot:port'),

  // zab 设备包解析 + 安装
  listZabDevices: (zabPath) => ipcRenderer.invoke('zab:devices', { zabPath }),
  installToSimulator: (opts) => ipcRenderer.invoke('install:toSimulator', opts || {}),

  // Bridge 连接
  bridgePrereq: () => ipcRenderer.invoke('bridge:prereq'),
  bridgeStart: () => ipcRenderer.invoke('bridge:start'),
  bridgeConnect: () => ipcRenderer.invoke('bridge:connect'),
  bridgeInstall: (target) => ipcRenderer.invoke('bridge:install', { target }),
  bridgeUninstall: (appid) => ipcRenderer.invoke('bridge:uninstall', { appid }),
  bridgeScreenshot: () => ipcRenderer.invoke('bridge:screenshot'),
  bridgeCommand: (cmd) => ipcRenderer.invoke('bridge:command', { cmd }),
  bridgeState: () => ipcRenderer.invoke('bridge:state'),
  bridgeStop: () => ipcRenderer.invoke('bridge:stop'),

  // 环境快照
  buildSnapshot: () => ipcRenderer.invoke('snapshot:build'),
  exportSnapshot: () => ipcRenderer.invoke('snapshot:export'),
  compareSnapshots: (a, b) => ipcRenderer.invoke('snapshot:compare', { a, b }),

  // 崩溃归档
  collectCrash: (errorInfo, context) => ipcRenderer.invoke('crash:collect', { errorInfo, context }),
  exportCrash: (errorInfo, context) => ipcRenderer.invoke('crash:export', { errorInfo, context }),
  listCrashes: () => ipcRenderer.invoke('crash:list'),
  readCrash: (id) => ipcRenderer.invoke('crash:read', { id }),
  deleteCrash: (id) => ipcRenderer.invoke('crash:delete', { id }),

  // 发布助手
  releaseInspect: (zabPath) => ipcRenderer.invoke('release:inspect', { zabPath }),
  releaseCheckIcon: (iconPath) => ipcRenderer.invoke('release:check-icon', { iconPath }),
  releaseCheckScreenshot: (pngPath) => ipcRenderer.invoke('release:check-screenshot', { pngPath }),
  releaseChecklist: (opts) => ipcRenderer.invoke('release:checklist', opts || {}),
  releaseExportChecklist: (checklist) => ipcRenderer.invoke('release:export-checklist', { checklist }),
  releaseComposeScreenshot: (srcPath, shape) => ipcRenderer.invoke('release:compose-screenshot', { srcPath, shape }),

  // 事件订阅
  onLog: (cb) => ipcRenderer.on('log:append', (_e, d) => cb(d)),
  onBuildResult: (cb) => ipcRenderer.on('build:result', (_e, d) => cb(d)),
  onProjectProgress: (cb) => ipcRenderer.on('project:progress', (_e, d) => cb(d)),
  onThemeChanged: (cb) => ipcRenderer.on('theme:changed', (_e, d) => cb(d)),
  onLogBatch: (cb) => ipcRenderer.on('log:batch', (_e, d) => cb(d)),
  onFixProgress: (cb) => ipcRenderer.on('fix:progress', (_e, d) => cb(d)),
  onEnvUpdated: (cb) => ipcRenderer.on('env:updated', (_e, d) => cb(d)),
  onSimPushProgress: (cb) => ipcRenderer.on('simpush:progress', (_e, d) => cb(d)),
  onBridgeOutput: (cb) => ipcRenderer.on('bridge:output', (_e, d) => cb(d)),
  onBridgeState: (cb) => ipcRenderer.on('bridge:state', (_e, d) => cb(d)),
});
