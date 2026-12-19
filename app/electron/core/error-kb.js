/**
 * 错误知识库：把 zeus 的英文日志片段映射成中文解释 + 可执行建议
 *
 * 规则集基于 zeus-cli 1.10.3 实测与官方文档整理
 *
 * 设计原则：
 *   ★ 匹配失败返回 null，绝不抛异常（解析器兜底）
 *   ★ 按 priority 排序，取最高优先级命中
 *   ★ 只做归因，不做成功判定（成功判定看退出码+产物）
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RULES_PATH = path.join(__dirname, '..', 'data', 'error-rules.json');

let _rules = null;
let _loadError = null;

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

/**
 * 加载规则（惰性 + 缓存）
 */
function loadRules() {
  if (_rules) return _rules;
  try {
    const j = JSON.parse(fs.readFileSync(RULES_PATH, 'utf8'));
    _rules = (j.rules || []).map((r) => ({
      ...r,
      // 预编译正则（match 字段可能是 {pattern, flags} 或字符串数组）
      _matchers: compileMatchers(r.match),
    }));
    // 按 priority 降序
    _rules.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    return _rules;
  } catch (e) {
    _loadError = e.message;
    _rules = [];
    return _rules;
  }
}

/**
 * 编译匹配器
 * 实测结构：{ text: [...特征串], regex: [...正则源] }
 *   - text：纯字符串包含匹配（不区分大小写）
 *   - regex：正则匹配
 * 两者是"或"关系（任一命中即算命中）
 */
function compileMatchers(match) {
  if (!match) return [];
  const matchers = [];

  // 主结构：{ text: [...], regex: [...] }
  if (Array.isArray(match.text)) {
    for (const t of match.text) {
      if (typeof t === 'string' && t) {
        matchers.push({ kind: 'text', needle: t.toLowerCase() });
      }
    }
  }
  if (Array.isArray(match.regex)) {
    for (const src of match.regex) {
      if (typeof src === 'string' && src) {
        try { matchers.push({ kind: 'regex', re: new RegExp(src, 'i') }); } catch (e) { /* ignore */ }
      }
    }
  }

  // 兼容其他可能形式
  const addPattern = (p) => {
    if (!p) return;
    if (typeof p === 'string') {
      try { matchers.push({ kind: 'regex', re: new RegExp(p, 'i') }); } catch (e) { /* ignore */ }
      return;
    }
    if (typeof p === 'object') {
      const src = p.re || p.pattern || p.regex;
      if (!src) return;
      try { matchers.push({ kind: 'regex', re: new RegExp(src, p.flags || 'i') }); } catch (e) { /* ignore */ }
    }
  };
  if (Array.isArray(match.patterns)) match.patterns.forEach(addPattern);
  if (Array.isArray(match.any)) match.any.forEach(addPattern);

  return matchers;
}

function matcherHits(matcher, text, lowerText) {
  if (matcher.kind === 'text') return lowerText.includes(matcher.needle);
  if (matcher.kind === 'regex') return matcher.re.test(text);
  return false;
}

/**
 * 分析一段日志，返回命中的规则列表（按优先级降序）
 * @param {string} text 原始日志（可含 ANSI）
 * @param {object} [opts] { maxHits=3 }
 */
function analyze(text, opts = {}) {
  const maxHits = opts.maxHits || 3;
  const minPriority = opts.minPriority || 0;
  const clean = stripAnsi(text || '');
  if (!clean.trim()) return [];
  const lower = clean.toLowerCase();
  const rules = loadRules();
  const hits = [];
  for (const r of rules) {
    if (!r._matchers.length) continue;
    if ((r.priority || 0) < minPriority) continue;
    const matched = r._matchers.some((m) => matcherHits(m, clean, lower));
    if (matched) {
      // 计算匹配强度：命中的 matcher 越多越可信
      const hitCount = r._matchers.filter((m) => matcherHits(m, clean, lower)).length;
      hits.push({
        id: r.id,
        title: r.title,
        category: r.category,
        severity: r.severity,
        priority: r.priority || 0,
        _hitCount: hitCount,
        explain: r.explain,
        causes: r.causes || [],
        actions: r.actions || [],
        autoFix: !!r.autoFix,
        fixAction: r.fixAction || null,
        sourceTag: r.sourceTag,
        doc: r.doc || null,
      });
    }
  }
  // 排序：优先 priority 高的；priority 相同则命中特征多的在前
  hits.sort((a, b) => (b.priority - a.priority) || (b._hitCount - a._hitCount));
  return hits.slice(0, maxHits);
}

/**
 * 分析一个"构建失败"结果，返回结构化诊断
 * @param {object} buildResult zeus-adapter 的 build 返回值
 */
function diagnoseBuild(buildResult) {
  if (!buildResult) return { hits: [], summary: '无结果' };
  if (buildResult.verdict === 'succeeded') {
    return { hits: [], summary: '构建成功', ok: true };
  }

  // 收集所有错误相关事件文本
  const texts = (buildResult.events || [])
    .filter((e) => e.type === 'failed')
    .map((e) => e.raw)
    .join('\n');

  const hits = analyze(texts, { maxHits: 5 });

  // 假成功（退出码 0 但无产物）单独说明
  if (buildResult.verdict === 'false-success') {
    return {
      hits,
      summary: '退出码为 0，但没有生成构建产物（典型的"假成功"）',
      ok: false,
      falseSuccess: true,
      hint: '常见原因：appId 非法、缺少 permissions、配置项不合法。请检查 app.json。',
    };
  }

  return {
    hits,
    summary: hits.length ? `命中 ${hits.length} 条已知问题` : '未命中已知错误规则（建议查看完整日志）',
    ok: false,
  };
}

function getStats() {
  const rules = loadRules();
  const byTag = {};
  for (const r of rules) byTag[r.sourceTag || '未知'] = (byTag[r.sourceTag || '未知'] || 0) + 1;
  return { total: rules.length, byTag, loadError: _loadError };
}

module.exports = { analyze, diagnoseBuild, loadRules, getStats, stripAnsi };
