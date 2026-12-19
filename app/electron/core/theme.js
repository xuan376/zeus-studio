/**
 * 主题管理
 *
 * 三层同步：
 *   1. 渲染进程 CSS 变量（data-theme 属性）
 *   2. Electron 原生标题栏（titleBarOverlay 的 color / symbolColor）
 *   3. nativeTheme（影响系统级控件、滚动条等）
 *
 * 支持三种模式：'light' | 'dark' | 'system'
 * 持久化到 userData/theme.json
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nativeTheme } = require('electron');

const MODES = ['system', 'light', 'dark'];

// Fluent 2 配色（与 theme.css 保持一致）
const PALETTE = {
  light: {
    titleBar: '#f3f3f3',
    titleBarSymbol: '#1a1a1a',
    background: '#f3f3f3',
  },
  dark: {
    titleBar: '#202020',
    titleBarSymbol: '#ffffff',
    background: '#202020',
  },
};

class ThemeManager {
  constructor(userDataDir) {
    this.file = path.join(userDataDir, 'theme.json');
    this.mode = 'system';       // 用户选择的模式
    this.resolved = 'light';    // 实际生效（system 解析后）
    this._load();
  }

  _load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (MODES.includes(j.mode)) this.mode = j.mode;
    } catch (e) { /* 首次运行，用默认 */ }
    this._resolve();
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ mode: this.mode }, null, 2));
    } catch (e) { /* ignore */ }
  }

  _resolve() {
    if (this.mode === 'system') {
      this.resolved = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    } else {
      this.resolved = this.mode;
    }
    return this.resolved;
  }

  /** 设置模式（'system' | 'light' | 'dark'） */
  setMode(mode) {
    if (!MODES.includes(mode)) return this.getState();
    this.mode = mode;
    this._save();
    // nativeTheme 只在 system 时跟随；显式模式直接覆盖
    nativeTheme.themeSource = mode === 'system' ? 'system' : mode;
    this._resolve();
    return this.getState();
  }

  /** 循环切换：system → light → dark → system */
  cycle() {
    const idx = MODES.indexOf(this.mode);
    return this.setMode(MODES[(idx + 1) % MODES.length]);
  }

  /** 系统主题变化时调用（仅 mode=system 时生效） */
  onSystemChange() {
    if (this.mode !== 'system') return null;
    this._resolve();
    return this.getState();
  }

  getState() {
    return {
      mode: this.mode,
      resolved: this.resolved,
      palette: PALETTE[this.resolved],
    };
  }
}

/** 应用主题到窗口（原生标题栏 + 背景色 + 通知渲染进程） */
function applyThemeToWindow(win, state) {
  if (!win || win.isDestroyed()) return;
  const { resolved, palette } = state;
  try {
    win.setTitleBarOverlay({
      color: palette.titleBar,
      symbolColor: palette.titleBarSymbol,
      height: 48,
    });
  } catch (e) { /* 部分平台不支持 */ }
  try {
    win.setBackgroundColor(palette.background);
  } catch (e) { /* ignore */ }
  // ★ 关键：主动推送给渲染进程，不依赖调用方记得更新 DOM
  try {
    win.webContents.send('theme:changed', {
      mode: state.mode,
      resolved,
      palette,
    });
  } catch (e) { /* ignore */ }
}

module.exports = { ThemeManager, applyThemeToWindow, PALETTE, MODES };
