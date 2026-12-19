/**
 * 7650 模拟器直推
 *
 * 实测要点：
 *   - 地址：http://127.0.0.1:7650（socket.io v4）
 *   - 帧：JSON-RPC 2.0，method = "ide.simulator.preview"，socket.send(string)
 *   - params: { target: '', projectName, appid, size, data: uint8[], devices: [] }
 *   - 回执：{ id:1, result:{ success:true } }
 *
 * ★ 实测修正：
 *   - 真实回执的 jsonrpc 是 "hmV1.0" 不是 "2.0" → 只校验 id + result.success
 *   - target 恒为空串（机型信息在 devices 数组）
 *   - 直推的是 device.zip（约 zab 的 1/6），不是整个 zab
 *
 * ★ 实测修正：
 *   - 模拟器 maxHttpBufferSize >= 32MB（8MB 原始数据/32MB JSON 帧都能收）
 *   - JSON 膨胀约 3.5-4x（这是协议固有限制，不阻塞）
 *   - 直推不会自动切换 ActAppId → 需要提示用户手动点开
 *
 * 定位：**实验性增强路径**，默认关闭，失败自动降级到 zeus install
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 7650;
const CONNECT_TIMEOUT_MS = 10000;
const RESPONSE_TIMEOUT_MS = 60000;
const PREVIEW_METHOD = 'ide.simulator.preview';
const PREVIEW_ID = 1;

// JSON 膨胀系数（实测 3.5~4x），用于预估帧大小
const JSON_INFLATION = 3.6;
// 安全阈值：实测 8MB 原始可收，留余量取 6MB
const MAX_RAW_BYTES = 6 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 依赖注入（socket.io-client 是可选依赖，缺失时降级）
// ---------------------------------------------------------------------------
let io = null;
let ioLoadError = null;
function loadSocketIO() {
  if (io) return io;
  try {
    io = require('socket.io-client').io;
    return io;
  } catch (e) {
    ioLoadError = e.message;
    return null;
  }
}

// ---------------------------------------------------------------------------
// 从 .zab 解出 device.zip
// ---------------------------------------------------------------------------
let JSZip = null;
function loadJSZip() {
  if (JSZip) return JSZip;
  try { JSZip = require('jszip'); } catch (e) { return null; }
  return JSZip;
}

/**
 * 从 .zab 提取要推送的 device 包
 * @param {string} zabPath
 * @param {string} [targetHint] 设备名/deviceSource/zpk 名，多设备包时用于选择
 * @returns {Promise<{ok, data?, projectName?, appid?, devices?, error?}>}
 */
async function extractArtifact(zabPath, targetHint) {
  const Zip = loadJSZip();
  if (!Zip) return { ok: false, error: '缺少 jszip 依赖' };

  let outer;
  try {
    outer = await Zip.loadAsync(fs.readFileSync(zabPath));
  } catch (e) {
    return { ok: false, error: `.zab 解析失败：${e.message}` };
  }

  // 情况 A：外层根目录有 device.zip
  let deviceBuf = null;
  let sourceName = null;

  const rootDevice = outer.file('device.zip');
  if (rootDevice && !rootDevice.dir) {
    deviceBuf = await rootDevice.async('nodebuffer');
    sourceName = 'device.zip';
  } else {
    // 情况 B：根目录有扁平 .zpk 文件（多设备包）
    const zpkNames = Object.keys(outer.files).filter(
      (n) => !outer.files[n].dir && !n.includes('/') && n.endsWith('.zpk')
    );
    if (!zpkNames.length) {
      return { ok: false, error: '.zab 里既没有 device.zip 也没有根级 .zpk' };
    }

    // 选一个 zpk
    let chosen = zpkNames[0];
    if (targetHint && zpkNames.length > 1) {
      const hit = zpkNames.find((n) => n === targetHint || n.includes(targetHint));
      if (hit) chosen = hit;
    }

    // 解 zpk → 找 device.zip
    const inner = await Zip.loadAsync(await outer.file(chosen).async('nodebuffer'));
    const innerDevice = inner.file('device.zip');
    if (!innerDevice) {
      return { ok: false, error: `${chosen} 里没有 device.zip` };
    }
    deviceBuf = await innerDevice.async('nodebuffer');
    sourceName = `${chosen}/device.zip`;
  }

  // 解析 device.zip 内的 app.json（取 appId / appName / platforms）
  let appJson = null;
  try {
    const dz = await Zip.loadAsync(deviceBuf);
    const appJsonEntry = dz.file('app.json');
    if (appJsonEntry) {
      appJson = JSON.parse(await appJsonEntry.async('string'));
    } else {
      // 有些包 app.json 在子目录
      for (const name of Object.keys(dz.files)) {
        if (name.endsWith('app.json') && !dz.files[name].dir) {
          appJson = JSON.parse(await dz.file(name).async('string'));
          break;
        }
      }
    }
  } catch (e) {
    return { ok: false, error: `device.zip 内 app.json 解析失败：${e.message}` };
  }

  if (!appJson) {
    return { ok: false, error: 'device.zip 里找不到 app.json' };
  }

  const devices = Array.isArray(appJson.platforms)
    ? appJson.platforms.map((p) => p?.deviceSource).filter((x) => x != null)
    : [];

  return {
    ok: true,
    data: deviceBuf,
    sourceName,
    projectName: appJson.app?.appName || 'unknown',
    appid: appJson.app?.appId ?? 0,
    devices,
    estimatedFrameBytes: Math.round(deviceBuf.length * JSON_INFLATION),
  };
}

// ---------------------------------------------------------------------------
// 探测端口（TCP）
// ---------------------------------------------------------------------------
function tcpProbe(host, port, timeoutMs = 1500) {
  const net = require('node:net');
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, timeoutMs);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.on('error', () => { clearTimeout(t); resolve(false); });
  });
}

/**
 * 三层探测：区分"端口没开"和"协议不匹配"
 */
async function probe(host = DEFAULT_HOST, port = DEFAULT_PORT) {
  // 第 1 层：TCP
  const tcpOk = await tcpProbe(host, port);
  if (!tcpOk) {
    return {
      ok: false,
      layer: 'tcp',
      error: '端口未监听',
      hint: `模拟器可能没运行。请先启动模拟器（${host}:${port}）。`,
    };
  }

  // 第 2 层：socket.io 握手
  const ioFn = loadSocketIO();
  if (!ioFn) {
    return { ok: false, layer: 'dependency', error: `缺少 socket.io-client：${ioLoadError}`, hint: '请重新安装依赖' };
  }

  const handshake = await new Promise((resolve) => {
    const socket = ioFn(`http://${host}:${port}`, {
      reconnection: false,
      timeout: CONNECT_TIMEOUT_MS,
      transports: ['websocket', 'polling'],
    });
    const timer = setTimeout(() => { try { socket.close(); } catch (e) {} resolve({ ok: false, error: '握手超时' }); }, CONNECT_TIMEOUT_MS);
    socket.on('connect', () => {
      clearTimeout(timer);
      try { socket.close(); } catch (e) {}
      resolve({ ok: true });
    });
    socket.on('connect_error', (e) => {
      clearTimeout(timer);
      try { socket.close(); } catch (e) {}
      resolve({ ok: false, error: e.message });
    });
  });

  if (!handshake.ok) {
    return {
      ok: false,
      layer: 'handshake',
      error: `socket.io 握手失败：${handshake.error}`,
      hint: '端口被别的程序占用（不是模拟器）。请检查 7650 端口的占用进程。',
    };
  }

  return { ok: true, layer: 'ok', host, port };
}

// ---------------------------------------------------------------------------
// 直推
// ---------------------------------------------------------------------------
/**
 * @param {object} opts
 * @param {string} opts.zabPath  .zab 路径
 * @param {string} [opts.targetHint] 设备提示
 * @param {string} [opts.host]
 * @param {number} [opts.port]
 * @param {(stage:string, detail:any)=>void} [opts.onProgress]
 */
async function pushToSimulator(opts) {
  const {
    zabPath, targetHint, host = DEFAULT_HOST, port = DEFAULT_PORT, onProgress = () => {},
  } = opts;

  // 0) 前置检查
  if (!zabPath || !fs.existsSync(zabPath)) {
    return { ok: false, stage: 'precheck', error: `构建产物不存在：${zabPath}` };
  }

  onProgress('probe', '检查模拟器连接…');
  const p = await probe(host, port);
  if (!p.ok) {
    return { ok: false, stage: p.layer, error: p.error, hint: p.hint };
  }

  // 1) 提取 device.zip
  onProgress('extract', '从 .zab 提取设备包…');
  const artifact = await extractArtifact(zabPath, targetHint);
  if (!artifact.ok) {
    return { ok: false, stage: 'extract', error: artifact.error };
  }

  // 2) 体积检查（实测可到 8MB，留余量 6MB）
  if (artifact.data.length > MAX_RAW_BYTES) {
    return {
      ok: false,
      stage: 'size',
      error: `设备包过大（${(artifact.data.length / 1024 / 1024).toFixed(1)}MB > 6MB 上限）`,
      hint: '请改用 zeus install（官方接口对超大包更稳）',
      artifact: { size: artifact.data.length, projectName: artifact.projectName },
    };
  }

  onProgress('connect', `连接模拟器 ${host}:${port}…`);

  // 3) 发送并等回执
  const ioFn = loadSocketIO();
  if (!ioFn) return { ok: false, stage: 'dependency', error: '缺少 socket.io-client' };

  const result = await new Promise((resolve) => {
    const socket = ioFn(`http://${host}:${port}`, {
      reconnection: false,
      timeout: CONNECT_TIMEOUT_MS,
      transports: ['websocket', 'polling'],
    });

    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch (e) { /* ignore */ }
      resolve(r);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, stage: 'response', error: `等待回执超时（${RESPONSE_TIMEOUT_MS / 1000}s）`, hint: '模拟器无响应，请改用 zeus install' });
    }, RESPONSE_TIMEOUT_MS);

    socket.on('connect', () => {
      onProgress('send', `发送 ${(artifact.data.length / 1024).toFixed(1)}KB 到模拟器…`);
      const frame = JSON.stringify({
        jsonrpc: '2.0',                    // 发送用 2.0（官方源码如此）
        method: PREVIEW_METHOD,
        params: {
          target: '',                       // 实测：恒为空串
          projectName: artifact.projectName,
          appid: artifact.appid,
          size: artifact.data.byteLength,
          data: Array.prototype.slice.call(new Uint8Array(artifact.data)),
          devices: artifact.devices,
        },
        id: PREVIEW_ID,
      });
      try {
        socket.send(frame);
      } catch (e) {
        clearTimeout(timer);
        finish({ ok: false, stage: 'send', error: `发送失败：${e.message}` });
      }
    });

    socket.on('message', (raw) => {
      let res;
      try { res = JSON.parse(String(raw)); } catch (e) { return; }  // 非法 JSON 忽略
      if (!res || res.id !== PREVIEW_ID) return;                     // 不是发给我们的
      clearTimeout(timer);

      // ★ 实测修正：不校验 jsonrpc 版本（真实回执是 "hmV1.0"）
      if (!res.result || typeof res.result !== 'object') {
        return finish({ ok: false, stage: 'response', error: '回执格式异常（缺少 result）', raw: res });
      }
      if (!('success' in res.result)) {
        return finish({ ok: false, stage: 'response', error: '回执缺少 success 字段', raw: res });
      }
      if (res.result.success === true) {
        finish({
          ok: true,
          stage: 'done',
          projectName: artifact.projectName,
          appid: artifact.appid,
          size: artifact.data.length,
          raw: res,
        });
      } else {
        finish({
          ok: false,
          stage: 'rejected',
          error: `模拟器拒绝：${res.result.error || '未知原因'}`,
          raw: res,
        });
      }
    });

    socket.on('connect_error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, stage: 'connect', error: `连接失败：${e.message}`, hint: '请确认模拟器正在运行' });
    });

    socket.on('disconnect', () => {
      clearTimeout(timer);
      finish({ ok: false, stage: 'disconnect', error: '模拟器断开连接' });
    });
  });

  if (result.ok) onProgress('done', `推送成功：${result.projectName}`);
  return result;
}

// ---------------------------------------------------------------------------
// 降级：用官方 zeus install
// ---------------------------------------------------------------------------
function installViaZeus({ zabPath, target, zeusMain, nodeExe, simulatorHost, simulatorPort, onProgress = () => {} }) {
  return new Promise((resolve) => {
    const args = [zeusMain, 'install', '--path', zabPath];
    if (target) args.push('--target', target);
    if (simulatorHost) args.push('--simulatorHost', simulatorHost);
    if (simulatorPort) args.push('--simulatorPort', String(simulatorPort));

    onProgress('fallback', '改用 zeus install…');
    execFile(nodeExe, args, { timeout: 180000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = (stdout || '') + (stderr || '');
      const clean = out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
      if (err) {
        resolve({ ok: false, error: err.message, output: clean });
      } else {
        const accepted = /simulator has accepted the package/i.test(clean);
        resolve({ ok: accepted, output: clean, accepted });
      }
    });
  });
}

module.exports = {
  pushToSimulator,
  probe,
  extractArtifact,
  installViaZeus,
  DEFAULT_HOST,
  DEFAULT_PORT,
  MAX_RAW_BYTES,
  JSON_INFLATION,
};
