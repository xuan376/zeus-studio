/**
 * zab 内设备包解析（修复 dogfooding 问题 4）
 *
 * 背景：
 *   `zeus install --path xxx.zab` 在 zab 含多个设备包时会报错，要求 --target。
 *   而 --target 接受 zpk 文件名 / platform code / deviceSource / 设备名，
 *   实测传设备名（"Amazfit Balance"）不生效，只有传哈希文件名（8d15b947...zpk）才行。
 *   用户不可能知道哈希文件名。
 *
 * 解决：
 *   解析 zab → 列出每个 zpk 对应的 deviceSource → 用设备表映射成设备显示名
 *   → UI 显示"Amazfit Balance"这样的下拉，选中后内部用 zpk 文件名调 zeus install。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');

/**
 * 解析 zab，列出所有设备包及其支持的设备
 * @param {string} zabPath
 * @param {Array} deviceTable 设备表（core/data/devices.json 的 devices 数组）
 * @returns {Promise<{ok, packages: Array<{zpkName, deviceSources, deviceNames, size}>, error?}>}
 */
async function listZabPackages(zabPath, deviceTable = []) {
  try {
    if (!zabPath || !fs.existsSync(zabPath)) {
      return { ok: false, error: `zab 不存在：${zabPath}`, packages: [] };
    }
    const outer = await JSZip.loadAsync(fs.readFileSync(zabPath));

    // 外层 zpk 列表
    const zpkNames = Object.keys(outer.files).filter(
      (n) => !outer.files[n].dir && /\.zpk$/i.test(n) && !n.includes('/')
    );

    // deviceSource → 设备名 映射
    // ★ devices.json 的实际结构：
    //   { name: 'Amazfit Balance 3', deviceSources: [{ id: 11141376, cn: true }, ...] }
    const srcToNames = new Map();
    for (const d of deviceTable) {
      const devName = d.name || d.deviceName;
      if (!devName) continue;
      const srcs = [];
      if (d.deviceSource != null) srcs.push(d.deviceSource);
      if (Array.isArray(d.deviceSources)) {
        for (const s of d.deviceSources) {
          if (s && typeof s === 'object' && s.id != null) srcs.push(s.id);
          else if (typeof s === 'number') srcs.push(s);
        }
      }
      for (const s of srcs) {
        if (!srcToNames.has(s)) srcToNames.set(s, []);
        const arr = srcToNames.get(s);
        if (!arr.includes(devName)) arr.push(devName);
      }
    }

    const packages = [];

    if (zpkNames.length) {
      for (const name of zpkNames) {
        try {
          const zpkBuf = await outer.files[name].async('nodebuffer');
          const zpk = await JSZip.loadAsync(zpkBuf);
          let sources = [];
          let appName = null;

          if (zpk.files['device.zip']) {
            const dz = await JSZip.loadAsync(await zpk.files['device.zip'].async('nodebuffer'));
            let appJson = null;
            if (dz.files['app.json']) {
              appJson = JSON.parse(await dz.files['app.json'].async('string'));
            }
            if (appJson) {
              appName = appJson.app?.appName || null;
              const plats = Array.isArray(appJson.platforms) ? appJson.platforms : [];
              sources = plats.map((p) => p?.deviceSource).filter((x) => x != null);
            }
          }

          const names = [];
          for (const s of sources) {
            const ns = srcToNames.get(s) || [];
            for (const n of ns) if (!names.includes(n)) names.push(n);
          }

          packages.push({
            zpkName: name,
            deviceSources: sources,
            deviceNames: names,
            appName,
            size: zpkBuf.length,
          });
        } catch (e) {
          packages.push({
            zpkName: name,
            deviceSources: [],
            deviceNames: [],
            error: e.message,
          });
        }
      }
    } else if (outer.files['device.zip']) {
      // 单包布局
      const dz = await JSZip.loadAsync(await outer.files['device.zip'].async('nodebuffer'));
      let sources = [];
      let appName = null;
      if (dz.files['app.json']) {
        const appJson = JSON.parse(await dz.files['app.json'].async('string'));
        appName = appJson.app?.appName || null;
        const plats = Array.isArray(appJson.platforms) ? appJson.platforms : [];
        sources = plats.map((p) => p?.deviceSource).filter((x) => x != null);
      }
      const names = [];
      for (const s of sources) {
        for (const n of (srcToNames.get(s) || [])) if (!names.includes(n)) names.push(n);
      }
      packages.push({
        zpkName: null,          // 单包，不需要 --target
        deviceSources: sources,
        deviceNames: names,
        appName,
        size: null,
      });
    }

    return { ok: true, packages };
  } catch (e) {
    return { ok: false, error: `解析 zab 失败：${e.message}`, packages: [] };
  }
}

/**
 * 根据用户选择的设备名，找出应该传给 zeus install --target 的值
 * @returns {{target: string|null, reason: string}}
 */
function resolveInstallTarget(packages, deviceName) {
  if (!packages?.length) return { target: null, reason: '无设备包' };

  // 单包 → 不需要 target
  if (packages.length === 1 && !packages[0].zpkName) {
    return { target: null, reason: '单设备包，无需指定 target' };
  }

  if (!deviceName) {
    // 没选设备 → 如果只有 1 个 zpk 就自动用
    if (packages.length === 1) {
      return { target: packages[0].zpkName, reason: '仅 1 个设备包，自动选择' };
    }
    return { target: null, reason: `有 ${packages.length} 个设备包，需要选择设备` };
  }

  // 按设备名匹配
  const hit = packages.find((p) => (p.deviceNames || []).includes(deviceName));
  if (hit) {
    return { target: hit.zpkName, reason: `设备 ${deviceName} → ${hit.zpkName}` };
  }

  return { target: null, reason: `没有找到支持「${deviceName}」的设备包` };
}

module.exports = { listZabPackages, resolveInstallTarget };
