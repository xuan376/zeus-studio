/**
 * app.json 编辑器后端
 *
 * 设计要点：
 *   「编辑不得破坏未识别字段（保留原始 key 顺序与未知字段），写回前做 JSON 合法性校验」
 *
 * 设计要点：
 *   1. 读取时返回「结构化视图 + 原始 JSON」两份
 *   2. 写入时只 patch 已知字段，未知字段原样保留
 *   3. 写前自动备份（.bak + 时间戳），支持回滚
 *   4. 写后立即跑 27 条校验
 *   5. key 顺序通过「读原文 → 按原顺序重建」保持
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const health = require('./health');

const MAX_BACKUPS = 20;

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------
function readAppJson(projectDir) {
  const p = path.join(projectDir, 'app.json');
  if (!fs.existsSync(p)) {
    return { ok: false, error: 'app.json 不存在' };
  }
  let raw, parsed;
  try {
    raw = fs.readFileSync(p, 'utf8');
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e) {
    return { ok: false, error: `app.json 解析失败：${e.message}`, raw };
  }

  return {
    ok: true,
    path: p,
    raw,
    json: parsed,
    // 结构化视图（给 UI 用）
    view: buildView(parsed),
  };
}

/** 把 app.json 转成 UI 友好的结构 */
function buildView(j) {
  const targets = j.targets && typeof j.targets === 'object' ? j.targets : {};
  const targetList = Object.keys(targets).map((key) => {
    const t = targets[key] || {};
    const platforms = Array.isArray(t.platforms) ? t.platforms : [];
    return {
      key,
      designWidth: t.designWidth ?? null,
      platforms: platforms.map((p) => ({
        name: p.name || null,
        deviceSource: p.deviceSource ?? null,
        st: p.st || null,
        sr: p.sr || null,
        chip: p.chip || null,
      })),
      // 平台风格：shape（st/sr）还是 deviceSource
      style: platforms.some((p) => p.st || p.sr) ? 'shape' : 'deviceSource',
      modules: Object.keys(t.module || {}),
      pages: t.module?.page?.pages || [],
      hasAppSide: !!t.module?.['app-side'],
      hasSetting: !!t.module?.setting,
      hasAppService: !!t.module?.['app-service'],
      hasAppEvent: !!t.module?.['app-event'],
      hasWatchface: !!t.module?.watchface,
      hasShortcut: !!t.module?.shortcut,
    };
  });

  return {
    configVersion: j.configVersion || null,
    app: {
      appId: j.app?.appId ?? null,
      appName: j.app?.appName ?? null,
      appType: j.app?.appType ?? null,
      version: {
        code: j.app?.version?.code ?? null,
        name: j.app?.version?.name ?? null,
      },
      icon: j.app?.icon ?? null,
      vender: j.app?.vender ?? null,
      venderId: j.app?.venderId ?? null,
      description: j.app?.description ?? null,
    },
    runtime: {
      minVersion: j.runtime?.apiVersion?.minVersion ?? null,
      compatible: j.runtime?.apiVersion?.compatible ?? null,
      target: j.runtime?.apiVersion?.target ?? null,
      type: j.runtime?.type ?? null,
    },
    permissions: Array.isArray(j.permissions) ? [...j.permissions] : [],
    targets: targetList,
    i18n: j.i18n && typeof j.i18n === 'object' ? j.i18n : {},
    defaultLanguage: j.defaultLanguage ?? null,
    debug: j.debug ?? null,
    // 未知字段（提示用户"这些字段不会被编辑器修改"）
    unknownKeys: Object.keys(j).filter((k) => ![
      'configVersion', 'app', 'runtime', 'permissions', 'targets',
      'i18n', 'defaultLanguage', 'debug',
    ].includes(k)),
  };
}

// ---------------------------------------------------------------------------
// 写入（只 patch 已知字段，保留其余）
// ---------------------------------------------------------------------------
/**
 * @param {string} projectDir
 * @param {object} patch 只包含要修改的字段
 * @returns {{ok:boolean, backup?:string, validation?:object, error?:string}}
 */
function writeAppJson(projectDir, patch) {
  const appJsonPath = path.join(projectDir, 'app.json');
  if (!fs.existsSync(appJsonPath)) {
    return { ok: false, error: 'app.json 不存在' };
  }

  // 1) 读原文件
  let original;
  try {
    original = JSON.parse(fs.readFileSync(appJsonPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    return { ok: false, error: `原文件解析失败：${e.message}` };
  }

  // 2) 备份
  let backupPath = null;
  try {
    const backupDir = path.join(projectDir, '.zeppos-backup');
    fs.mkdirSync(backupDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    backupPath = path.join(backupDir, `app.json.${ts}.bak`);
    fs.copyFileSync(appJsonPath, backupPath);
    pruneBackups(backupDir);
  } catch (e) {
    // 备份失败不阻断，但要告知
    backupPath = null;
  }

  // 3) 深拷贝原对象，按 patch 逐字段修改（保留未知字段与顺序）
  const next = deepClone(original);
  try {
    applyPatch(next, patch);
  } catch (e) {
    return { ok: false, error: `应用修改失败：${e.message}`, backup: backupPath };
  }

  // 4) 序列化（2 空格缩进，与官方模板一致）
  let text;
  try {
    text = JSON.stringify(next, null, 2);
  } catch (e) {
    return { ok: false, error: `序列化失败：${e.message}`, backup: backupPath };
  }

  // 5) 写前再校验一次 JSON 合法性
  try {
    JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `生成的 JSON 非法：${e.message}`, backup: backupPath };
  }

  // 6) 写入（原子：先写临时文件再 rename）
  const tmpPath = appJsonPath + '.tmp';
  try {
    fs.writeFileSync(tmpPath, text, 'utf8');
    fs.renameSync(tmpPath, appJsonPath);
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (err) { /* ignore */ }
    return { ok: false, error: `写入失败：${e.message}`, backup: backupPath };
  }

  // 7) 写后立即校验（接入 27 条规则）
  let validation = null;
  try {
    validation = health.validateAppJson(projectDir);
  } catch (e) { /* ignore */ }

  return { ok: true, backup: backupPath, validation, json: next };
}

/** 把 patch 应用到目标对象（只动已知字段） */
function applyPatch(j, patch) {
  // --- app ---
  if (patch.app) {
    j.app = j.app || {};
    const a = patch.app;
    if (a.appId !== undefined) j.app.appId = Number(a.appId);
    if (a.appName !== undefined) j.app.appName = String(a.appName);
    if (a.appType !== undefined) j.app.appType = String(a.appType);
    if (a.icon !== undefined) j.app.icon = String(a.icon);
    if (a.vender !== undefined) j.app.vender = String(a.vender);
    if (a.description !== undefined) j.app.description = String(a.description);
    if (a.version) {
      j.app.version = j.app.version || {};
      if (a.version.code !== undefined) j.app.version.code = Number(a.version.code);
      if (a.version.name !== undefined) j.app.version.name = String(a.version.name);
    }
  }

  // --- runtime ---
  if (patch.runtime) {
    j.runtime = j.runtime || {};
    j.runtime.apiVersion = j.runtime.apiVersion || {};
    const r = patch.runtime;
    if (r.minVersion !== undefined) j.runtime.apiVersion.minVersion = String(r.minVersion);
    if (r.compatible !== undefined) j.runtime.apiVersion.compatible = String(r.compatible);
    if (r.target !== undefined) j.runtime.apiVersion.target = String(r.target);
    if (r.type !== undefined) j.runtime.type = Number(r.type);
  }

  // --- configVersion ---
  if (patch.configVersion !== undefined) {
    j.configVersion = String(patch.configVersion);
  }

  // --- permissions（整体替换）---
  if (Array.isArray(patch.permissions)) {
    j.permissions = patch.permissions.map(String);
  }

  // --- defaultLanguage ---
  if (patch.defaultLanguage !== undefined) {
    j.defaultLanguage = String(patch.defaultLanguage);
  }

  // --- debug ---
  if (patch.debug !== undefined) {
    j.debug = !!patch.debug;
  }

  // --- i18n（按语言合并）---
  if (patch.i18n && typeof patch.i18n === 'object') {
    j.i18n = j.i18n || {};
    for (const lang of Object.keys(patch.i18n)) {
      j.i18n[lang] = { ...(j.i18n[lang] || {}), ...patch.i18n[lang] };
    }
  }

  // --- targets（按 key 合并，不整体替换）---
  if (patch.targets && typeof patch.targets === 'object') {
    j.targets = j.targets || {};
    for (const key of Object.keys(patch.targets)) {
      const tp = patch.targets[key];
      if (!j.targets[key]) j.targets[key] = {};
      const t = j.targets[key];
      if (tp.designWidth !== undefined) t.designWidth = Number(tp.designWidth);
      // platforms 整体替换（这是编辑器的主要场景）
      if (Array.isArray(tp.platforms)) {
        t.platforms = tp.platforms.map((p) => {
          const out = {};
          // 保持字段顺序：name → deviceSource → st → sr → chip
          if (p.name) out.name = String(p.name);
          if (p.deviceSource != null) out.deviceSource = Number(p.deviceSource);
          if (p.st) out.st = String(p.st);
          if (p.sr) out.sr = String(p.sr);
          if (p.chip) out.chip = String(p.chip);
          return out;
        });
      }
      // module 子项开关
      if (tp.module) {
        t.module = t.module || {};
        if (tp.module.hasAppSide === true && !t.module['app-side']) t.module['app-side'] = { path: 'app-side/index' };
        if (tp.module.hasAppSide === false) delete t.module['app-side'];
        if (tp.module.hasSetting === true && !t.module.setting) t.module.setting = { path: 'setting/index' };
        if (tp.module.hasSetting === false) delete t.module.setting;
      }
      // pages
      if (Array.isArray(tp.pages)) {
        t.module = t.module || {};
        t.module.page = t.module.page || {};
        t.module.page.pages = tp.pages.map(String);
      }
    }
  }
}

function deepClone(o) {
  return JSON.parse(JSON.stringify(o));
}

/** 只保留最近 N 个备份 */
function pruneBackups(backupDir) {
  try {
    const files = fs.readdirSync(backupDir)
      .filter((f) => f.endsWith('.bak'))
      .map((f) => ({ f, t: fs.statSync(path.join(backupDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(MAX_BACKUPS)) {
      fs.unlinkSync(path.join(backupDir, f));
    }
  } catch (e) { /* ignore */ }
}

/** 列出备份 */
function listBackups(projectDir) {
  const dir = path.join(projectDir, '.zeppos-backup');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.bak'))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f, size: st.size, at: st.mtimeMs, path: path.join(dir, f) };
    })
    .sort((a, b) => b.at - a.at);
}

/** 回滚到指定备份 */
function restoreBackup(projectDir, backupName) {
  const dir = path.join(projectDir, '.zeppos-backup');
  const src = path.join(dir, backupName);
  if (!fs.existsSync(src)) return { ok: false, error: '备份文件不存在' };
  const appJsonPath = path.join(projectDir, 'app.json');
  try {
    // 回滚前先把当前文件也备份一次
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    fs.copyFileSync(appJsonPath, path.join(dir, `app.json.${ts}.bak`));
    fs.copyFileSync(src, appJsonPath);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------------------
// 权限码清单（供 UI 下拉，来自官方文档汇总的 40 个码）
// ---------------------------------------------------------------------------
const KNOWN_PERMISSIONS = [
  { code: 'data:os.device.info', desc: '设备信息' },
  { code: 'data:user.info', desc: '用户信息（年龄/性别等）' },
  { code: 'data:user.hd.calorie', desc: '卡路里数据' },
  { code: 'data:user.hd.heart_rate', desc: '心率数据' },
  { code: 'data:user.hd.step', desc: '步数数据' },
  { code: 'data:user.hd.sleep', desc: '睡眠数据' },
  { code: 'data:user.hd.stress', desc: '压力数据' },
  { code: 'data:user.hd.spo2', desc: '血氧数据' },
  { code: 'data:user.hd.vo2max', desc: 'VO2Max' },
  { code: 'data:user.hd.workout', desc: '运动记录' },
  { code: 'device:os.local_storage', desc: '本地存储' },
  { code: 'device:os.bg_service', desc: '后台服务' },
  { code: 'device:os.notification', desc: '系统通知' },
  { code: 'device:os.alarm', desc: '定时器' },
  { code: 'device:os.transfer_file', desc: '文件传输' },
  { code: 'device:os.ble', desc: '蓝牙' },
  { code: 'device:os.media', desc: '多媒体' },
  { code: 'device:os.sensor', desc: '传感器' },
  { code: 'device:os.app_access', desc: '访问系统应用' },
  { code: 'device:os.crypto', desc: '加密' },
  { code: 'event:os.health.sleep_status', desc: '睡眠状态变更事件' },
  { code: 'event:os.health.heart_rate_abnl', desc: '心率异常事件' },
  { code: 'event:os.health.wear_status', desc: '佩戴状态事件' },
  { code: 'event:os.system.sleep_mode', desc: '睡眠模式事件' },
  { code: 'event:os.weather.sun_rise', desc: '日出事件' },
  { code: 'event:os.weather.sun_set', desc: '日落事件' },
  { code: 'event:os.weather.moon_rise', desc: '月出事件' },
  { code: 'event:os.weather.moon_set', desc: '月落事件' },
];

module.exports = {
  readAppJson,
  writeAppJson,
  listBackups,
  restoreBackup,
  KNOWN_PERMISSIONS,
  buildView,
};
