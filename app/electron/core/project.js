/**
 * 项目服务：模板复制建项目 + app.json 改写 + 设备匹配
 *
 * 实测（37 个官方模板中 33 个可构建）：
 *   必须做 4 步后处理，否则构建失败率高：
 *   P1  _package.json → package.json
 *   P2  package.json 含 @zeppos/zml → npm install
 *   P3  v3 shape 模板：assets/default → assets/<target>.<st>
 *   P4  多 target 模板：build -t <targetKey>
 *
 * 实测要点：
 *   ★ -t 只认设备显示名（不是 deviceSource 数字）
 *   ★ 合法设备列表随模板 minVersion（API_LEVEL）变化
 *     → 建项目必须选 minVersion <= 目标设备 API_LEVEL 的模板
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

// ---------------------------------------------------------------------------
// 模板目录发现（安装包内 private-modules）
// ---------------------------------------------------------------------------
function findTemplateRoot(zeusMain) {
  // zeusMain = <...>/@zeppos/zeus-cli/bin/main.js
  const zeusCliRoot = path.dirname(path.dirname(zeusMain));
  const candidates = [
    path.join(zeusCliRoot, 'private-modules', 'zeppos-app-utils', 'dist', 'public', 'template'),
    path.join(zeusCliRoot, 'node_modules', '@zeppos', 'zeppos-app-utils', 'dist', 'public', 'template'),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch (e) { /* ignore */ }
  }
  return null;
}

/**
 * 发现所有模板
 * 结构 A: osX.0/<type>/<name>
 * 结构 B: config-version-v3/v1|v2/<type>/<name>
 */
function discoverTemplates(zeusMain) {
  const root = findTemplateRoot(zeusMain);
  if (!root) return { root: null, templates: [] };
  const templates = [];
  const levelDirs = ['os1.0', 'os2.0', 'os3.0', 'os3.5', 'os4.0'];

  for (const level of levelDirs) {
    const levelPath = path.join(root, level);
    if (!fs.existsSync(levelPath)) continue;
    for (const type of fs.readdirSync(levelPath)) {
      const typePath = path.join(levelPath, type);
      if (!fs.statSync(typePath).isDirectory()) continue;
      for (const name of fs.readdirSync(typePath)) {
        const p = path.join(typePath, name);
        if (!fs.statSync(p).isDirectory()) continue;
        const appJsonPath = path.join(p, 'app.json');
        if (!fs.existsSync(appJsonPath)) continue;
        templates.push(readTemplateMeta(p, { level, type, name, group: level }));
      }
    }
  }

  // config-version-v3
  const cv3 = path.join(root, 'config-version-v3');
  if (fs.existsSync(cv3)) {
    for (const ver of fs.readdirSync(cv3)) {
      const verPath = path.join(cv3, ver);
      if (!fs.statSync(verPath).isDirectory()) continue;
      for (const type of fs.readdirSync(verPath)) {
        const typePath = path.join(verPath, type);
        if (!fs.statSync(typePath).isDirectory()) continue;
        for (const name of fs.readdirSync(typePath)) {
          const p = path.join(typePath, name);
          if (!fs.statSync(p).isDirectory()) continue;
          if (!fs.existsSync(path.join(p, 'app.json'))) continue;
          templates.push(readTemplateMeta(p, { level: 'config-version-v3/' + ver, type, name, group: 'config-version-v3' }));
        }
      }
    }
  }
  return { root, templates };
}

function readTemplateMeta(dir, extra) {
  let minVersion = null, configVersion = null, appType = null, appName = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'app.json'), 'utf8'));
    minVersion = j.runtime?.apiVersion?.minVersion || null;
    configVersion = j.configVersion || null;
    appType = j.app?.appType || null;
    appName = j.app?.appName || null;
  } catch (e) { /* ignore */ }
  return { path: dir, minVersion, configVersion, appType, appName, ...extra };
}

// ---------------------------------------------------------------------------
// 建项目（模板复制 + 4 步后处理）
// ---------------------------------------------------------------------------
async function createProjectFromTemplate({
  templatePath,
  targetDir,
  appName,
  appId,
  targetDevice,     // { deviceName, deviceSource, screenWidth, screenHeight, shape }
  shape,            // 'r' | 's' | 'b' | null
  withAppSide = false,
  withSettings = false,
  onProgress = () => {},
}) {
  const steps = [];
  const log = (step, detail) => { steps.push({ step, detail, at: Date.now() }); onProgress({ step, detail }); };

  // 0) 目标目录安全校验：不能覆盖非空目录，也不能把模块误删成另一个项目的文件
  const targetAbs = path.resolve(String(targetDir || ''));
  const templateAbs = path.resolve(String(templatePath || ''));
  if (!targetDir || !templatePath) {
    return { ok: false, error: '缺少模板或目标目录' };
  }
  if (targetAbs === templateAbs) {
    return { ok: false, error: '目标目录不能与模板目录相同' };
  }
  let targetExists = false;
  try {
    targetExists = fs.existsSync(targetAbs);
    if (targetExists && !fs.statSync(targetAbs).isDirectory()) {
      return { ok: false, error: '目标路径已存在且不是目录' };
    }
    if (targetExists && fs.readdirSync(targetAbs).length > 0) {
      return { ok: false, error: '目标目录非空，请选择新的空目录；为避免覆盖已有项目，已拒绝创建' };
    }
  } catch (e) {
    return { ok: false, error: `无法检查目标目录：${e.message}` };
  }

  // 0) 复制模板（使用安全复制，绝不覆盖目标中已有文件）
  fs.mkdirSync(targetAbs, { recursive: true });
  copyDir(templateAbs, targetAbs);
  log('copy', `已复制模板到 ${targetDir}`);

  // P1: _package.json → package.json
  const pkgPlaceholder = path.join(targetDir, '_package.json');
  if (fs.existsSync(pkgPlaceholder)) {
    fs.renameSync(pkgPlaceholder, path.join(targetDir, 'package.json'));
    log('P1', '_package.json → package.json');
  }

  // 读取 app.json
  const appJsonPath = path.join(targetDir, 'app.json');
  const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));

  // 改 appId / appName
  if (appJson.app) {
    if (appId) appJson.app.appId = appId;
    if (appName) appJson.app.appName = appName;
  }
  // 模板里的 vender=zepp 只是占位值；不要让新建项目静默继承这个发布风险。
  // 保留字段本身以兼容模板，但通过返回值明确提醒开发者修改。
  const warnings = [];
  if (Number(appJson.app?.appId) === 20001) {
    warnings.push('appId 20001 是测试号，发布前请在 app.json 中替换为 Zepp 控制台分配的正式 appId');
  }
  if (appJson.app?.vender === 'zepp') {
    warnings.push('模板的 app.vender 为占位值 zepp，发布前请改为开发者自己的厂商标识');
  }
  log('rewrite', `appId=${appJson.app?.appId} appName=${appJson.app?.appName}`);

  // 处理 targets
  // ★ 关键教训（实测）：v3 shape 模板的 assets 目录是 assets/<targetKey>.<st>，
  //   如果把 platforms 从 [{st:'r'},{st:'s'}] 改成 [{deviceSource, st}]，
  //   zpm 的资源匹配会失效 → "The icon in app.json is empty or the image does not exist"
  //   → 正确做法：保持 shape 风格不动，构建时用 -t "<设备显示名>" 让 zpm 自己匹配
  //   仅在模板是 deviceSource 风格（v2）且需要收窄时，才替换 platforms
  if (targetDevice && targetDevice.deviceSource) {
    const targetKeys = Object.keys(appJson.targets || {});
    const firstKey = targetKeys[0];
    if (firstKey) {
      const t = appJson.targets[firstKey];
      const platforms = t.platforms || [];
      const isShapeStyle = platforms.some((p) => p.st || p.sr) && !platforms.some((p) => p.deviceSource);
      if (isShapeStyle) {
        // 保持原样（shape 风格），只在 assets 缺对应目录时补
        log('target', `保持 shape 风格（st=${platforms.map((p) => p.st).filter(Boolean).join(',')}），构建时用 -t 匹配设备`);
      } else {
        // deviceSource 风格（v2）：收窄到目标设备
        t.platforms = [{ deviceSource: targetDevice.deviceSource }];
        log('target', `deviceSource 风格 → 收窄到 ${targetDevice.deviceSource}`);
      }
    }
  }

  // 移除不需要的模块
  if (!withAppSide) {

    for (const k of Object.keys(appJson.targets || {})) {
      if (appJson.targets[k].module) delete appJson.targets[k].module['app-side'];
    }
    // 只删除由模板声明且确实存在的模块；不要对未声明的目录做递归删除。
    // 只删除由本次模板复制产生且当前仍为目录的模块，避免误删用户文件。
    const appSideDir = path.join(targetDir, 'app-side');
    if (fs.existsSync(appSideDir) && fs.statSync(appSideDir).isDirectory()) removeIfExists(appSideDir);
  }
  if (!withSettings) {

    for (const k of Object.keys(appJson.targets || {})) {
      if (appJson.targets[k].module) delete appJson.targets[k].module['setting'];
    }
    const settingDir = path.join(targetDir, 'setting');
    if (fs.existsSync(settingDir) && fs.statSync(settingDir).isDirectory()) removeIfExists(settingDir);
  }

  fs.writeFileSync(appJsonPath, JSON.stringify(appJson, null, 2), 'utf8');

  // P3: assets 目录补齐
  // 两种模板结构：
  //   A) assets/default + st 平台  → 需复制成 assets/<target>.<st>（config-version-v3 模板）
  //   B) assets/<target>.<st> 已存在 → 无需处理（osX.0 模板）
  const assetsDir = path.join(targetDir, 'assets');
  const stList = [];
  for (const k of Object.keys(appJson.targets || {})) {
    for (const p of (appJson.targets[k].platforms || [])) if (p.st) stList.push(p.st);
  }
  const uniqueSt = [...new Set(stList)];
  const targetKey = Object.keys(appJson.targets || {})[0];

  if (fs.existsSync(assetsDir)) {
    const hasDefault = fs.existsSync(path.join(assetsDir, 'default'));
    // 检查是否已存在 <target>.<st> 形式
    const existingShapeDirs = fs.readdirSync(assetsDir).filter((d) => /\.[rsb]$/.test(d));
    if (hasDefault && uniqueSt.length) {
      // 结构 A：复制
      for (const st of uniqueSt) {
        const dest = path.join(assetsDir, `${targetKey}.${st}`);
        if (!fs.existsSync(dest)) copyDir(path.join(assetsDir, 'default'), dest);
      }
      log('P3', `assets/default → ${uniqueSt.map((s) => `assets/${targetKey}.${s}`).join(', ')}`);
    } else if (existingShapeDirs.length) {
      log('P3', `assets 已是 <target>.<st> 结构（${existingShapeDirs.join(', ')}），无需复制`);
    } else if (uniqueSt.length) {
      // 既无 default 也无 shape 目录 → 警告
      log('P3', `⚠ assets 结构异常：缺少 assets/default 或 assets/<target>.<st>`);
    }
  }

  // P2: 有 @zeppos/zml → npm install
  const pkgPath = path.join(targetDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    if (deps['@zeppos/zml'] || Object.keys(pkg.dependencies || {}).length > 0) {
      log('P2', '检测到运行时依赖，执行 npm install...');
      const r = await npmInstall(targetDir);
      log('P2', r.ok ? 'npm install 完成' : `npm install 失败：${r.error}`);
    }
  }

  return { ok: true, targetDir, appJson, steps, warnings };
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else {
      // 目标文件已存在时拒绝覆盖：即使上层安全检查失效，也不静默破坏用户文件。
      if (fs.existsSync(d)) throw new Error('目标目录包含与模板同名的文件，拒绝覆盖：' + d);
      fs.copyFileSync(s, d);
    }
  }
}

function removeIfExists(p) {
  try { if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function npmInstall(cwd) {
  // ★ 修正：Electron 里直接 spawn('npm.cmd') 会 EINVAL
  //   必须经 cmd.exe /d /s /c
  return new Promise((resolve) => {
    const child = execFile('cmd.exe', ['/d', '/s', '/c', 'npm install --no-audit --no-fund'], {
      cwd, timeout: 300000, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, error: err.message, stdout, stderr });
      else resolve({ ok: true, stdout, stderr });
    });
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
}

module.exports = {
  discoverTemplates,
  findTemplateRoot,
  createProjectFromTemplate,
};







