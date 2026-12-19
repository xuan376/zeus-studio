/**
 * 模拟器截图 v2（修复 dogfooding 发现的问题）
 *
 * ★ 关键教训（实测）：
 *   Zepp OS 模拟器 2.1.3 有两个窗口：
 *     1. 主窗口 "Huami OS Simulator"（Electron/React 界面：Apps/Settings/Bridge/Screenshot）
 *     2. QEMU 窗口 "Zepp OS Simulator"（进程 qemu-system-arm，真正的**手表画面**）
 *
 *   之前的实现只用 CDP 截主窗口（Electron 页面），
 *   结果只能截到设置面板，**截不到手表表盘**。
 *   而开发者真正想看的就是 QEMU 窗口里的手表画面。
 *
 * ★ 修复策略：
 *   优先截 QEMU 窗口（真正的手表画面），
 *   QEMU 不在时降级到 CDP 截主窗口。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

// ---------------------------------------------------------------------------
// 方式 1：截 QEMU 窗口（手表真实画面）—— 首选
// ---------------------------------------------------------------------------

/**
 * 用 PowerShell + GDI 截指定进程的主窗口
 * @param {string} processName 进程名（不含 .exe）
 * @param {string} destPath
 */
function captureWindowByProcess(processName, destPath) {
  const ps = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$sig = @'
[DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr hWnd, out RECT lpRect);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow);
public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
'@
Add-Type -MemberDefinition $sig -Name 'WC' -Namespace 'ZeppCap' | Out-Null
$proc = Get-Process -Name '${processName}' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { Write-Output 'NO_WINDOW'; exit 2 }
$h = $proc.MainWindowHandle
[ZeppCap.WC]::ShowWindow($h, 9) | Out-Null
Start-Sleep -Milliseconds 400
[ZeppCap.WC]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 700
$rect = New-Object ZeppCap.WC+RECT
[ZeppCap.WC]::GetWindowRect($h, [ref]$rect) | Out-Null
$w = $rect.Right - $rect.Left
$hh = $rect.Bottom - $rect.Top
if ($w -lt 50 -or $hh -lt 50) { Write-Output ('TOO_SMALL:' + $w + 'x' + $hh); exit 3 }
$bmp = New-Object System.Drawing.Bitmap($w, $hh)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
$bmp.Save('${destPath.replace(/\\/g, '\\\\')}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output ('OK:' + $w + 'x' + $hh)
`;
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    }).trim();
    if (out.startsWith('OK:')) {
      const [w, h] = out.slice(3).split('x').map(Number);
      const size = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
      return { ok: size > 0, width: w, height: h, size, source: processName };
    }
    return { ok: false, error: out };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------------------
// 方式 2：CDP 截主窗口（降级）
// ---------------------------------------------------------------------------

function readSimulatorDevToolsPort() {
  const candidates = [
    path.join(process.env.APPDATA || '', 'simulator', 'DevToolsActivePort'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'simulator', 'DevToolsActivePort'),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean);
      const port = parseInt(raw[0], 10);
      if (Number.isInteger(port) && port > 0) return { ok: true, port, path: p };
    } catch (e) { /* continue */ }
  }
  return { ok: false, error: '找不到模拟器 DevTools 端口' };
}

function httpGetJson(port, urlPath, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs }, (res) => {
      let d = '';
      res.on('data', (c) => d += c);
      res.on('end', () => {
        try { resolve({ ok: true, data: JSON.parse(d) }); }
        catch (e) { resolve({ ok: false, error: `JSON 解析失败：${e.message}` }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: '超时' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
}

function wsConnect(wsUrl, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(wsUrl); } catch (e) { return resolve({ ok: false, error: 'WS URL 非法' }); }
    const key = Buffer.from(String(Date.now()) + Math.random()).toString('base64').slice(0, 24);
    const req = http.request({
      host: url.hostname, port: url.port || 80,
      path: url.pathname + (url.search || ''),
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
      },
      timeout: timeoutMs,
    });
    req.on('upgrade', (res, socket) => { socket.setNoDelay(true); resolve({ ok: true, socket }); });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'WS 握手超时' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.end();
  });
}

function wsSendText(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6); header[0] = 0x81; header[1] = 0x80 | len; header.writeUInt32BE(0, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8); header[0] = 0x81; header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2); header.writeUInt32BE(0, 4);
  } else {
    header = Buffer.alloc(14); header[0] = 0x81; header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2); header.writeUInt32BE(0, 10);
  }
  socket.write(Buffer.concat([header, payload]));
}

function wsReadFrame(socket, timeoutMs) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { cleanup(); resolve({ ok: false, error: '读取超时' }); }, timeoutMs);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 2) return;
      const b1 = buf[1];
      const opcode = buf[0] & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
      if (masked) offset += 4;
      if (buf.length < offset + len) return;
      const payload = buf.subarray(offset, offset + len);
      cleanup();
      if (opcode === 0x8) { resolve({ ok: false, error: '连接关闭' }); return; }
      resolve({ ok: true, text: payload.toString('utf8') });
    };
    const cleanup = () => { clearTimeout(timer); socket.removeListener('data', onData); };
    socket.on('data', onData);
  });
}

async function captureViaCdp(destPath) {
  const pr = readSimulatorDevToolsPort();
  if (!pr.ok) return { ok: false, error: pr.error };
  const list = await httpGetJson(pr.port, '/json/list');
  if (!list.ok) return { ok: false, error: list.error };
  const page = (list.data || []).find((x) => x.type === 'page');
  if (!page?.webSocketDebuggerUrl) return { ok: false, error: '找不到模拟器页面' };

  const conn = await wsConnect(page.webSocketDebuggerUrl);
  if (!conn.ok) return { ok: false, error: conn.error };
  try {
    wsSendText(conn.socket, JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params: { format: 'png' } }));
    let base64 = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const f = await wsReadFrame(conn.socket, 8000);
      if (!f.ok) break;
      let msg;
      try { msg = JSON.parse(f.text); } catch (e) { continue; }
      if (msg.id === 1) { if (msg.result?.data) base64 = msg.result.data; break; }
    }
    if (!base64) return { ok: false, error: '截图失败' };
    const buf = Buffer.from(base64, 'base64');
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, buf);
    return { ok: true, path: destPath, size: buf.length, source: 'electron-cdp' };
  } finally {
    try { conn.socket.destroy(); } catch (e) { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 统一入口
// ---------------------------------------------------------------------------

/**
 * 抓取模拟器画面
 * 优先截 QEMU 窗口（手表真实画面），失败则降级到 Electron 主窗口
 *
 * @param {string} destPath
 * @param {'watch'|'panel'|'auto'} [mode]
 *   watch = 只要手表画面（QEMU）
 *   panel = 只要设置面板（Electron）
 *   auto  = 优先手表，失败降级（默认）
 */
async function captureSimulatorScreenshot(destPath, mode = 'auto') {
  const results = [];

  // 1) QEMU 窗口（手表画面）
  if (mode === 'auto' || mode === 'watch') {
    const r = captureWindowByProcess('qemu-system-arm', destPath);
    if (r.ok) return { ...r, kind: 'watch', desc: '手表画面（QEMU）' };
    results.push({ stage: 'qemu', error: r.error });
    if (mode === 'watch') {
      return { ok: false, error: `抓取手表画面失败：${r.error}（模拟器设备可能未启动）` };
    }
  }

  // 2) Electron 主窗口（设置面板）
  const r2 = await captureViaCdp(destPath);
  if (r2.ok) return { ...r2, kind: 'panel', desc: '模拟器设置面板' };

  return {
    ok: false,
    error: `两种方式都失败：QEMU=${results[0]?.error || '-'}；CDP=${r2.error}`,
  };
}

module.exports = { captureSimulatorScreenshot, readSimulatorDevToolsPort, captureWindowByProcess };
