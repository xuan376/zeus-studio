/**
 * Node 运行时定位
 *
 * ★ 关键问题（实测）：Electron 主进程里 process.execPath 指向 electron.exe，不是 node.exe
 *   用 electron.exe 跑 zeus 的 bin/main.js 会失败（尤其我们删掉了 ELECTRON_RUN_AS_NODE）
 *   → 所有"用 node 跑 zeus"的地方必须用本模块拿到的真实 node.exe
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

let cached = null;

/**
 * 找到真实的 node.exe 路径
 * 优先级：
 *   1. 显式环境变量 NODE_EXECUTABLE
 *   2. 系统 PATH 里的 node（where node）
 *   3. 常见安装位置
 *   4. 兜底 process.execPath（若是 electron 则不可用于跑 zeus，标记 usable=false）
 */
function resolveNodeExe() {
  if (cached) return cached;

  const candidates = [];

  // 1) 显式指定
  if (process.env.NODE_EXECUTABLE && fs.existsSync(process.env.NODE_EXECUTABLE)) {
    candidates.push(process.env.NODE_EXECUTABLE);
  }

  // 2) PATH 中查找（用 where/which，避免依赖 spawn 语义）
  try {
    const isWin = process.platform === 'win32';
    const out = execFileSync(isWin ? 'where' : 'which', ['node'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim();
      if (p && fs.existsSync(p)) candidates.push(p);
    }
  } catch (e) { /* ignore */ }

  // 3) 常见安装位置
  const common = [
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'),
    '/usr/local/bin/node',
    '/usr/bin/node',
  ].filter(Boolean);
  for (const p of common) {
    try { if (fs.existsSync(p)) candidates.push(p); } catch (e) { /* ignore */ }
  }

  // 4) 兜底：process.execPath（若是 electron 则不可用于跑 zeus）
  const isElectron = !!process.versions.electron;
  if (!isElectron) candidates.push(process.execPath);

  // 选第一个"真的能跑 node -v"的
  for (const c of candidates) {
    if (/electron\.exe$/i.test(c)) continue; // 绝不用 electron 冒充 node
    try {
      const v = execFileSync(c, ['-v'], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
      if (/^v\d+\./.test(v)) {
        cached = { nodeExe: c, version: v, usable: true };
        return cached;
      }
    } catch (e) { /* try next */ }
  }

  cached = { nodeExe: null, version: null, usable: false, error: '未找到可用的 node.exe' };
  return cached;
}

module.exports = { resolveNodeExe };
