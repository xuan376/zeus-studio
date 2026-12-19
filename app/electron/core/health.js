/**
 * 项目体检：app.json 静态校验 + 项目级健康检查
 *
 * 27 条 app.json 校验规则
 * 校验引擎在 core/validator.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const validator = require('./validator');

// 规则与设备表懒加载（一次加载，多次复用）
let _rules = null;
let _devices = null;
function getRules() {
  if (!_rules) _rules = validator.loadRules();
  return _rules;
}
function getDevices() {
  if (!_devices) _devices = validator.loadDevices();
  return _devices;
}

/**
 * 校验 app.json（调用 validator 引擎）
 * @param {string} projectDir 项目根目录
 * @returns {{ ok: boolean, errors: [], warnings: [], infos: [], counts: object }}
 */
function validateAppJson(projectDir) {
  try {
    const appJsonPath = path.join(projectDir, 'app.json');
    const result = validator.validate({
      appJsonPath,
      projectDir,
      rules: getRules(),
      devices: getDevices(),
      options: {},
    });

    // validate() 实际返回 { ok, summary, findings }
    const findings = result.findings || [];
    const errors = findings.filter((f) => f.severity === 'error');
    const warnings = findings.filter((f) => f.severity === 'warn');
    const infos = findings.filter((f) => f.severity === 'info');

    return {
      ok: errors.length === 0,
      errors,
      warnings,
      infos,
      counts: { error: errors.length, warn: warnings.length, info: infos.length },
      meta: {
        rulesEvaluated: result.rulesEvaluated,
        rulesVersion: result.rulesVersion,
        devices: result.devices,
        appJson: result.appJson,
      },
    };
  } catch (e) {
    return {
      ok: false,
      errors: [{ rulesId: 'ENGINE', title: '校验引擎异常', message: e.message, severity: 'error' }],
      warnings: [], infos: [],
      counts: { error: 1, warn: 0, info: 0 },
      engineError: e.message,
    };
  }
}

/**
 * 项目级体检（除 app.json 外的检查）
 * 项目级健康检查
 */
function checkProjectHealth(projectDir) {
  const checks = [];
  const add = (id, label, status, detail, fixHint = null) => {
    checks.push({ id, label, status, detail, fixHint });
  };

  // 1) app.json 存在
  const appJsonPath = path.join(projectDir, 'app.json');
  const hasAppJson = fs.existsSync(appJsonPath);
  add('app-json', 'app.json 存在', hasAppJson ? 'ok' : 'error',
    hasAppJson ? '已找到 app.json' : '项目根目录缺少 app.json（不是 Zepp OS 项目？）');

  // 2) package.json
  const pkgPath = path.join(projectDir, 'package.json');
  const hasPkg = fs.existsSync(pkgPath);
  add('package-json', 'package.json 存在', hasPkg ? 'ok' : 'warn',
    hasPkg ? '已找到 package.json' : '缺少 package.json（不影响构建，但类型提示不可用）');

  // 3) node_modules（仅当有运行时依赖时检查）
  let needNodeModules = false;
  let deps = [];
  if (hasPkg) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      deps = Object.keys(pkg.dependencies || {});
      needNodeModules = deps.length > 0;
    } catch (e) { /* ignore */ }
  }
  const hasNodeModules = fs.existsSync(path.join(projectDir, 'node_modules'));
  if (needNodeModules) {
    add('node-modules', '依赖已安装', hasNodeModules ? 'ok' : 'error',
      hasNodeModules
        ? `已安装 ${deps.length} 个运行时依赖`
        : `声明了 ${deps.length} 个运行时依赖（${deps.join(', ')}）但缺少 node_modules`,
      hasNodeModules ? null : '在项目目录执行 npm install');
  }

  // 4) assets 目录与 targets 一致性（R005）
  if (hasAppJson) {
    try {
      const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
      const targets = Object.keys(appJson.targets || {});
      const assetsDir = path.join(projectDir, 'assets');
      if (targets.length && fs.existsSync(assetsDir)) {
        const assetSubdirs = fs.readdirSync(assetsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory()).map((d) => d.name);
        // v3 允许 assets/<target>.<st>，v2 要求 assets/<target>
        const missing = targets.filter((t) => {
          const exact = assetSubdirs.includes(t);
          const shapeVariant = assetSubdirs.some((d) => d.startsWith(t + '.'));
          const hasDefault = assetSubdirs.includes('default');
          return !exact && !shapeVariant && !hasDefault;
        });
        if (missing.length) {
          add('assets-targets', 'assets 与 targets 一致', 'warn',
            `以下 target 在 assets/ 下没有对应目录：${missing.join(', ')}`,
            '检查 app.json 的 targets 键名与 assets/ 子目录名是否一致');
        } else {
          add('assets-targets', 'assets 与 targets 一致', 'ok', `assets 目录匹配 ${targets.length} 个 target`);
        }
      }
    } catch (e) { /* ignore */ }
  }

  // 5) 构建产物（dist）
  const distDir = path.join(projectDir, 'dist');
  if (fs.existsSync(distDir)) {
    const zabs = fs.readdirSync(distDir).filter((f) => f.endsWith('.zab'));
    const zipResidue = fs.readdirSync(distDir).filter((f) => /^[0-9a-f]{32}\.zip$/.test(f));
    add('dist', '构建产物', zabs.length ? 'ok' : 'info',
      zabs.length ? `${zabs.length} 个 .zab 产物` : '尚未构建',
      null);
    if (zipResidue.length) {
      add('dist-residue', '预览残留文件', 'warn',
        `dist/ 有 ${zipResidue.length} 个预览残留 zip（${zipResidue[0]}...）`,
        '这些是 --local 预览的临时文件，可安全删除');
    }
  } else {
    add('dist', '构建产物', 'info', '尚未构建（无 dist 目录）');
  }

  // 6) 提审素材规格（可选）
  if (hasAppJson) {
    try {
      const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
      const icon = appJson.app?.icon;
      if (icon) {
        const iconPath = path.join(projectDir, 'assets', icon);
        // 图标可能在 assets/<target>.<st>/ 下
        const candidates = [];
        if (fs.existsSync(path.join(projectDir, 'assets'))) {
          for (const d of fs.readdirSync(path.join(projectDir, 'assets'), { withFileTypes: true })) {
            if (d.isDirectory()) candidates.push(path.join(projectDir, 'assets', d.name, icon));
          }
        }
        const exists = candidates.some((c) => fs.existsSync(c));
        if (!exists && !fs.existsSync(iconPath)) {
          add('icon', '应用图标存在', 'warn', `app.json 引用的图标 "${icon}" 在 assets 下找不到`,
            '检查 icon 字段路径，或确认 assets/<target>.<st>/ 下有该文件');
        } else {
          add('icon', '应用图标存在', 'ok', `图标 ${icon} 已找到`);
        }
      }
      if (Number(appJson.app?.appId) === 20001) {
        add('release-app-id', '发布 appId', 'warn', 'appId 20001 是模板测试号',
          '发布前请在 Zepp 控制台创建正式应用，并把 app.json 的 appId 替换为正式值');
      }
      if (appJson.app?.vender === 'zepp') {
        add('release-vender', '发布厂商标识', 'warn', 'vender=zepp 是模板默认占位值',
          '发布前改为开发者自己的厂商标识');
      }
    } catch (e) { /* ignore */ }
  }

  const counts = { ok: 0, warn: 0, error: 0, info: 0 };
  for (const c of checks) counts[c.status] = (counts[c.status] || 0) + 1;

  return { ok: counts.error === 0, checks, counts };
}

/**
 * 完整项目体检 = app.json 校验 + 项目级检查
 */
function fullHealthCheck(projectDir) {
  const appJsonResult = validateAppJson(projectDir);
  const health = checkProjectHealth(projectDir);
  return {
    dir: projectDir,
    when: new Date().toISOString(),
    appJson: appJsonResult,
    health,
    summary: {
      ok: appJsonResult.ok && health.ok,
      appJsonErrors: appJsonResult.counts.error,
      appJsonWarnings: appJsonResult.counts.warn,
      healthErrors: health.counts.error,
      healthWarnings: health.counts.warn,
    },
  };
}

module.exports = { validateAppJson, checkProjectHealth, fullHealthCheck };
