/**
 * 日志管理：分类 + 环形缓冲 + 落盘
 *
 * 设计要点：
 *   - 官方模拟器把日志分四块：设备应用(DEV) / 设置应用(SET) / 伴生服务(SIDE) / 主界面(HOST)
 *   - 统一时间轴 + 来源分色 + 级别过滤
 *   - 10 万行不卡：环形缓冲 + 虚拟滚动（渲染侧）
 *
 * 设计：
 *   - 内存环形缓冲（默认 5 万行），超出丢弃最旧
 *   - 同时落盘（按会话分文件，便于排查）
 *   - 批量推送（每 100ms 或 200 条 flush 一次），避免 IPC 风暴
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SOURCE = {
  DEV: 'DEV',    // 设备应用
  SET: 'SET',    // 设置应用
  SIDE: 'SIDE',  // 伴生服务
  HOST: 'HOST',  // 主进程 / CLI
};

const LEVEL = { debug: 'debug', info: 'info', warn: 'warn', error: 'error' };

const MAX_BUFFER = 50000;

class LogManager {
  /**
   * @param {object} opts
   * @param {string} opts.logDir 落盘目录
   * @param {(batch: object[]) => void} opts.onFlush 批量推送回调
   */
  constructor(opts = {}) {
    this.logDir = opts.logDir || null;
    this.onFlush = opts.onFlush || (() => {});
    this.buffer = [];          // 环形缓冲（数组，超限时 shift）
    this.seq = 0;
    this._pending = [];        // 待推送
    this._flushTimer = null;
    this._fileStream = null;
    this._sessionFile = null;
    this.filters = { source: null, level: null, keyword: null };
  }

  /** 开始新会话（每次应用启动或重新连接时） */
  startSession() {
    if (!this.logDir) return;
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      this._sessionFile = path.join(this.logDir, `session-${ts}.log`);
      this._fileStream = fs.createWriteStream(this._sessionFile, { flags: 'a' });
    } catch (e) { /* ignore */ }
  }

  /**
   * 追加一条日志
   * @param {object} entry { source, level, text, meta? }
   */
  append(entry) {
    const e = {
      seq: ++this.seq,
      ts: Date.now(),
      source: SOURCE[entry.source] ? entry.source : SOURCE.HOST,
      level: LEVEL[entry.level] ? entry.level : LEVEL.info,
      text: String(entry.text || ''),
      meta: entry.meta || null,
    };

    // 环形缓冲
    this.buffer.push(e);
    if (this.buffer.length > MAX_BUFFER) {
      this.buffer.splice(0, this.buffer.length - MAX_BUFFER);
    }

    // 落盘
    if (this._fileStream) {
      try {
        this._fileStream.write(`[${new Date(e.ts).toISOString()}] [${e.source}] [${e.level}] ${e.text}\n`);
      } catch (err) { /* ignore */ }
    }

    // 批量推送
    this._pending.push(e);
    this._scheduleFlush();
    return e;
  }

  /** 批量追加（用于解析器一次性喂入多行） */
  appendBatch(entries) {
    const out = [];
    for (const en of entries) out.push(this.append(en));
    return out;
  }

  _scheduleFlush() {
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this._flush();
    }, 100);
  }

  _flush() {
    if (!this._pending.length) return;
    // 单次最多推 200 条，避免 IPC 消息过大
    const batch = this._pending.splice(0, 200);
    try { this.onFlush(batch); } catch (e) { /* ignore */ }
    if (this._pending.length) this._scheduleFlush();
  }

  /** 立即 flush（退出前调用） */
  flushNow() {
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    while (this._pending.length) this._flush();
  }

  /** 设置过滤条件 */
  setFilters(filters) {
    this.filters = { ...this.filters, ...filters };
    return this.filters;
  }

  /** 按当前过滤条件取日志（供 UI 首次加载 / 切换过滤） */
  query({ source, level, keyword, limit = 500, beforeSeq = null } = {}) {
    let rows = this.buffer;
    if (source) rows = rows.filter((r) => r.source === source);
    if (level) rows = rows.filter((r) => r.level === level);
    if (keyword) {
      const kw = String(keyword).toLowerCase();
      rows = rows.filter((r) => r.text.toLowerCase().includes(kw));
    }
    if (beforeSeq != null) rows = rows.filter((r) => r.seq < beforeSeq);
    // 取最后 limit 条
    const sliced = rows.slice(-limit);
    return {
      total: rows.length,
      rows: sliced,
      hasMore: rows.length > sliced.length,
    };
  }

  /** 统计（用于 UI 显示各来源数量） */
  stats() {
    const bySource = {};
    const byLevel = {};
    for (const r of this.buffer) {
      bySource[r.source] = (bySource[r.source] || 0) + 1;
      byLevel[r.level] = (byLevel[r.level] || 0) + 1;
    }
    return { total: this.buffer.length, bySource, byLevel, sessionFile: this._sessionFile };
  }

  clear() {
    this.buffer = [];
    this._pending = [];
    this.seq = 0;
    return { ok: true };
  }

  /** 导出为文本（用于"复制全部"或报 issue） */
  exportText({ source, level, keyword } = {}) {
    const { rows } = this.query({ source, level, keyword, limit: MAX_BUFFER });
    return rows.map((r) => {
      const ts = new Date(r.ts).toLocaleTimeString('zh-CN', { hour12: false });
      return `[${ts}] [${r.source}] [${r.level}] ${r.text}`;
    }).join('\n');
  }

  close() {
    this.flushNow();
    if (this._fileStream) {
      try { this._fileStream.end(); } catch (e) { /* ignore */ }
      this._fileStream = null;
    }
  }
}

module.exports = { LogManager, SOURCE, LEVEL, MAX_BUFFER };
