/**
 * 设备服务：设备表 + 模拟器管理
 *
 * 设备表：41 款设备 / 103 deviceSource。实测要点：
 *   - 模拟器安装在 C:\Program Files\simulator\
 *   - 启动前必须删 ELECTRON_RUN_AS_NODE（否则静默 exit 0）
 *   - 在线判定 = 探 7650，不看 zeus status
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const SIMULATOR_PORT = 7650;

// ---------------------------------------------------------------------------
// 设备表：从 zeus 的 ~/.zepp/.zeus_devices 动态读取（比硬编码更准）
// ---------------------------------------------------------------------------
function readDeviceCache() {
  const p = path.join(require('node:os').homedir(), '.zepp', '.zeus_devices');
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(j.devices) ? j.devices : (Array.isArray(j) ? j : []);
  } catch (e) {
    return [];
  }
}

/**
 * 汇总成设备列表（按 productName 分组）
 * 返回 [{ deviceName, deviceSources[], shape, apiLevel, osVersion, code }]
 */
function listDevices() {
  const raw = readDeviceCache();
  const groups = new Map();
  for (const d of raw) {
    const name = d.productName || d.code || 'Unknown';
    if (!groups.has(name)) groups.set(name, { deviceName: name, deviceSources: [], shape: null, apiLevel: null, osVersion: null, codes: [] });
    const g = groups.get(name);
    if (d.deviceSource != null) g.deviceSources.push(d.deviceSource);
    const shape = d.value?.shape;
    if (shape) g.shape = shape === 'round' ? 'r' : shape === 'square' ? 's' : 'b';
    const apiLevel = d.value?.os?.apiLevel;
    if (apiLevel) g.apiLevel = apiLevel;
    const osVersion = d.value?.os?.version;
    if (osVersion) g.osVersion = osVersion;
    if (d.code) g.codes.push(d.code);
  }
  return Array.from(groups.values()).sort((a, b) => a.deviceName.localeCompare(b.deviceName));
}

/** 按 API_LEVEL 过滤出能被某模板支持的设备 */
function devicesCompatibleWith(minVersion) {
  const mv = parseFloat(String(minVersion || '0'));
  return listDevices().filter((d) => {
    const al = parseFloat(String(d.apiLevel || '0'));
    return !isNaN(al) && al >= mv;
  });
}

// ---------------------------------------------------------------------------
// 模拟器管理
// ---------------------------------------------------------------------------
function findSimulatorExe() {
  const roots = [];
  if (process.env.ProgramFiles) roots.push(path.join(process.env.ProgramFiles, 'simulator'));
  if (process.env['ProgramFiles(x86)']) roots.push(path.join(process.env['ProgramFiles(x86)'], 'simulator'));
  if (process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'simulator'));
    roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Zepp OS Simulator'));
  }
  for (const r of roots) {
    const exe = path.join(r, 'simulator.exe');
    try { if (fs.existsSync(exe)) return exe; } catch (e) { /* ignore */ }
  }
  return null;
}

function tcpProbe(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, timeout);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.on('error', () => { clearTimeout(t); resolve(false); });
  });
}

async function isSimulatorOnline() {
  return tcpProbe('127.0.0.1', SIMULATOR_PORT);
}

/**
 * 启动模拟器
 * ★ 必须删除 ELECTRON_RUN_AS_NODE（实测：否则静默 exit 0）
 */
function launchSimulator() {
  const exe = findSimulatorExe();
  if (!exe) return { ok: false, error: '未找到模拟器安装' };
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;   // ← 实测修正
  const child = spawn(exe, [], {
    cwd: path.dirname(exe),
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return { ok: true, pid: child.pid, exe };
}

module.exports = {
  listDevices,
  devicesCompatibleWith,
  findSimulatorExe,
  isSimulatorOnline,
  launchSimulator,
  SIMULATOR_PORT,
};
