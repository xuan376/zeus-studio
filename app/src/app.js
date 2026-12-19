/**
 * Zeus Studio — 渲染进程
 *
 * 只做三件事：发意图、渲染状态、展示日志
 * 铁律：不 spawn 进程、不碰 Node API、不存业务状态（状态在主进程）
 */
'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// ---------------------------------------------------------------------------
// 主题（三种模式：跟随系统 / 浅色 / 深色）
// ---------------------------------------------------------------------------
const THEME_META = {
  system: { icon: '◐', label: '跟随系统' },
  light: { icon: '☀', label: '浅色' },
  dark: { icon: '☾', label: '深色' },
};

function applyTheme(state) {
  if (!state) return;
  const resolved = state.resolved === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', resolved);

  const mode = state.mode || 'system';
  const meta = THEME_META[mode] || THEME_META.system;
  const iconEl = $('#themeIcon');
  const labelEl = $('#themeLabel');
  if (iconEl) iconEl.textContent = meta.icon;
  if (labelEl) labelEl.textContent = meta.label;
  const btn = $('#btnTheme');
  if (btn) {
    btn.title = `当前：${meta.label}（点击切换：跟随系统 → 浅色 → 深色）`;
  }
}

async function initTheme() {
  try {
    const state = await window.studio.getTheme();
    applyTheme(state);
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'light');
  }
}

const btnTheme = $('#btnTheme');
if (btnTheme) {
  btnTheme.addEventListener('click', async () => {
    try {
      const state = await window.studio.cycleTheme();
      applyTheme(state);
    } catch (e) { /* ignore */ }
  });
}

// 主进程推送主题变化（系统主题变更 / 其他窗口同步）
if (window.studio.onThemeChanged) {
  window.studio.onThemeChanged((state) => applyTheme({ mode: state.mode, resolved: state.resolved }));
}

// ---------------------------------------------------------------------------
// 导航
// ---------------------------------------------------------------------------
function switchView(name) {
  // ★ 防护：name 为空时直接返回，避免把所有 view 都隐藏（会导致空白页）
  if (!name) return;
  // 只对真正的导航项（带 data-view）做 active 切换，主题按钮不参与
  $$('.nav-item[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  const target = $(`#view-${name}`);
  if (!target) return; // 目标视图不存在时保持当前视图，不隐藏任何页面
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
}

// ★ 只给带 data-view 的导航项绑定（排除左下角主题切换按钮）
$$('.nav-item[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

// ---------------------------------------------------------------------------
// 日志（M2：分类 + 过滤 + 批量接收 + 虚拟滚动友好）
// ---------------------------------------------------------------------------
const logPanel = $('#logPanel');
let logLines = 0;
const logFilter = { source: '', level: '', keyword: '', showSimulatorNoise: false };
const LOG_MAX_RENDER = 5000;   // 渲染上限（超出时裁掉最旧，保证不卡）

function logLineHtml(entry) {
  const ts = new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false });
  const src = entry.source || 'HOST';
  return `<span class="log-line ${entry.level || 'info'}"><span class="src-${src}">[${src}]</span> [${ts}] ${escapeHtml(entry.text)}</span>`;
}

function isSimulatorNoise(entry) {
  const text = String(entry && entry.text || '');
  return /(?:slirp|hostfwd|qemu|packet drop|udp.*drop)/i.test(text);
}

function appendLogEntries(entries) {
  if (!entries || !entries.length) return;
  // 客户端过滤
  const visible = entries.filter((e) => {
    if (logFilter.source && e.source !== logFilter.source) return false;
    if (logFilter.level && e.level !== logFilter.level) return false;
    if (logFilter.keyword && !e.text.toLowerCase().includes(logFilter.keyword)) return false;
    if (!logFilter.showSimulatorNoise && isSimulatorNoise(e)) return false;
    return true;
  });
  if (!visible.length) return;

  const frag = document.createElement('div');
  frag.innerHTML = visible.map(logLineHtml).join('');
  logPanel.appendChild(frag);

  // 超出上限时裁掉最旧的行
  while (logPanel.childElementCount > LOG_MAX_RENDER) {
    logPanel.removeChild(logPanel.firstElementChild);
  }

  logLines += visible.length;
  logPanel.scrollTop = logPanel.scrollHeight;
  updateLogCount();
}

function updateLogCount() {
  const n = logPanel.querySelectorAll('.log-line').length;
  $('#logCount').textContent = `${n} 行`;
}

/** 兼容旧的单条日志接口 */
function appendLog({ source = 'HOST', level = 'info', text = '' }) {
  const entries = String(text).split(/\r?\n/).filter((l) => l.trim()).map((l) => ({
    ts: Date.now(), source, level, text: l,
  }));
  appendLogEntries(entries);
}

// 主进程批量推送（新通道）
if (window.studio.onLogBatch) {
  window.studio.onLogBatch((batch) => appendLogEntries(batch));
}
// 兼容旧通道
if (window.studio.onLog) {
  window.studio.onLog((d) => appendLog(d));
}

// 日志过滤 chip
$$('.chip[data-log-source]').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.chip[data-log-source]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    logFilter.source = btn.dataset.logSource;
    reloadLogs();
  });
});
$$('.chip[data-log-level]').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.chip[data-log-level]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    logFilter.level = btn.dataset.logLevel;
    reloadLogs();
  });
});
$('#inpLogSearch').addEventListener('input', (e) => {
  logFilter.keyword = e.target.value.trim().toLowerCase();
  reloadLogs();
});
const chkShowSimulatorNoise = $('#chkShowSimulatorNoise');
if (chkShowSimulatorNoise) {
  chkShowSimulatorNoise.addEventListener('change', (e) => {
    logFilter.showSimulatorNoise = e.target.checked;
    reloadLogs();
  });
}

/** 按当前过滤条件从主进程重新拉取 */
async function reloadLogs() {
  try {
    const r = await window.studio.queryLogs({
      source: logFilter.source || undefined,
      level: logFilter.level || undefined,
      keyword: logFilter.keyword || undefined,
      limit: 2000,
    });
    logPanel.innerHTML = '';
    logLines = 0;
    const rows = (r.rows || []).filter((e) => logFilter.showSimulatorNoise || !isSimulatorNoise(e));
    if (rows.length) {
      logPanel.innerHTML = rows.map(logLineHtml).join('');
      logLines = rows.length;
      logPanel.scrollTop = logPanel.scrollHeight;
    }
    updateLogCount();
  } catch (e) { /* ignore */ }
}

$('#btnClearLog').addEventListener('click', async () => {
  await window.studio.clearLogs();
  logPanel.innerHTML = '';
  logLines = 0;
  updateLogCount();
});

$('#btnExportLog').addEventListener('click', async () => {
  const r = await window.studio.exportLogs({
    source: logFilter.source || undefined,
    level: logFilter.level || undefined,
    keyword: logFilter.keyword || undefined,
  });
  if (r.ok && r.text) {
    // 用剪贴板 + 提示
    try {
      await navigator.clipboard.writeText(r.text);
      appendLog({ source: 'HOST', level: 'info', text: `已导出 ${r.text.split('\n').length} 行日志到剪贴板` });
    } catch (e) {
      appendLog({ source: 'HOST', level: 'warn', text: '导出失败（剪贴板不可用）' });
    }
  }
});

// ---------------------------------------------------------------------------
// 环境管家
// ---------------------------------------------------------------------------
const STATUS_TEXT = { ok: '正常', warn: '警告', error: '错误', info: '提示', skipped: '跳过' };

// 环境问题状态（供徽章跳转定位，必须在 renderEnvCheck 之前声明）
let envProblemIds = [];   // 有问题的检查项 ID
let envFixableIds = [];   // 可修复的检查项 ID

function renderEnvCheck(r) {
  const badge = $('#envBadge');
  const c = r.counts;
  const fixableCount = (r.fixable || []).length;
  const problemCount = c.error + c.warn;

  // 徽章状态：文字 + 颜色 + 可点击性
  badge.className = 'badge badge-clickable';
  if (c.error > 0) {
    badge.textContent = `${c.error} 项阻断`;
    badge.style.color = 'var(--status-error)';
    badge.classList.add('has-issue', 'sev-error');
    badge.title = `有 ${c.error} 项阻断问题${fixableCount ? `（${fixableCount} 项可修复）` : ''}，点击查看并修复`;
  } else if (c.warn > 0) {
    badge.textContent = `${c.warn} 项警告`;
    badge.style.color = 'var(--status-warn)';
    badge.classList.add('has-issue');
    badge.title = `有 ${c.warn} 项警告${fixableCount ? `（${fixableCount} 项可修复）` : ''}，点击查看`;
  } else {
    badge.textContent = '环境就绪';
    badge.style.color = 'var(--status-ok)';
    badge.title = '环境正常，点击查看详情';
  }
  // 记录问题项，供跳转定位
  envProblemIds = r.checks.filter((x) => x.status === 'error' || x.status === 'warn').map((x) => x.id);
  envFixableIds = r.checks.filter((x) => x.fixable && x.fixAction).map((x) => x.id);

  // 总览卡片
  const ready = r.readyFor;
  const canBuild = ready.build;
  $('#envStatValue').textContent = canBuild ? '可构建' : '不可构建';
  $('#envStatHint').textContent = `${c.ok} 正常 / ${c.warn} 警告 / ${c.error} 错误 · ${r.durationMs}ms`;

  // 环境页
  $('#envSummary').textContent =
    `共 ${c.total} 项：${c.ok} 正常，${c.warn} 警告，${c.error} 错误，${c.info || 0} 提示，${c.skipped || 0} 跳过 · 耗时 ${r.durationMs}ms`;

  const list = $('#checkList');
  list.innerHTML = '';
  for (const item of r.checks) {
    const row = document.createElement('div');
    row.className = 'check-item';
    row.dataset.checkId = item.id;   // ★ 供徽章跳转定位用
    row.innerHTML = `
      <span class="check-dot ${item.status}"></span>
      <div class="check-body">
        <div class="check-name">${escapeHtml(item.label)} <span style="color:var(--text-tertiary);font-weight:400;font-size:12px">${STATUS_TEXT[item.status] || item.status}</span></div>
        <div class="check-detail">${escapeHtml(item.detail || '')}</div>
        ${item.fixHint ? `<div class="check-fix">建议：${escapeHtml(item.fixHint)}</div>` : ''}
      </div>
      <span class="check-ms">${item.ms}ms</span>
    `;
    // ★ 修复按钮：每个可修复项都有
    if (item.fixable && item.fixAction) {
      const body = row.querySelector('.check-body');
      const btn = document.createElement('button');
      btn.className = 'check-fix-btn';
      btn.textContent = '修复';
      btn.addEventListener('click', () => openFixDialog(item.fixAction, item));
      body.appendChild(btn);
    }
    list.appendChild(row);
  }

  // 设备/项目卡片提示
  updateOverviewHints(r);
}

function updateOverviewHints(r) {
  const simHint = r.readyFor.simulatorDev ? '模拟器在线，可调试' : '模拟器未运行或未安装';
  $('#simStatHint').textContent = simHint;
  const simCheck = r.checks.find((c) => c.id === 'port-7650');
  $('#simStatValue').textContent = simCheck?.simulatorOnline ? '在线' : (simCheck?.inUse ? '被占用' : '未运行');

  // ★ 新增：把环境问题转成「待办清单」，引导用户去修
  renderTodoList(r);
}

/** ★ 新增：首页待办清单（把环境问题变成可执行动作） */
function renderTodoList(r) {
  const card = $('#todoCard');
  const list = $('#todoList');
  if (!card || !list) return;

  // 收集需要处理的问题（error/warn），并关联修复动作
  const problems = (r.checks || []).filter(
    (c) => (c.status === 'error' || c.status === 'warn') && c.fixAction
  );

  if (!problems.length) {
    card.hidden = true;
    list.innerHTML = '';
    return;
  }

  card.hidden = false;
  list.innerHTML = problems.map((c) => {
    const sev = c.status === 'error' ? 'error' : 'warn';
    const icon = c.status === 'error' ? '❌' : '⚠️';
    return `
      <div class="todo-item ${sev}">
        <span class="todo-icon">${icon}</span>
        <div class="todo-body">
          <div class="todo-title">${escapeHtml(c.label)}</div>
          <div class="todo-desc">${escapeHtml(c.detail || '')}${c.fixHint ? ' — ' + escapeHtml(c.fixHint) : ''}</div>
        </div>
        <button class="btn small primary todo-action" data-fix="${escapeAttr(c.fixAction)}" data-check="${escapeAttr(c.id)}">去修复</button>
      </div>
    `;
  }).join('');

  // 绑定「去修复」→ 打开修复对话框
  list.querySelectorAll('[data-fix]').forEach((btn) => {
    btn.onclick = () => {
      const actionId = btn.dataset.fix;
      const checkId = btn.dataset.check;
      const checkItem = (r.checks || []).find((c) => c.id === checkId) || {};
      openFixDialog(actionId, checkItem);
    };
  });
}

async function runEnvCheck() {
  $('#btnRecheck').disabled = true;
  $('#qaCheck').disabled = true;
  $('#envStatValue').textContent = '检测中…';
  try {
    const r = await window.studio.checkEnv();
    renderEnvCheck(r);
    return r;
  } catch (e) {
    $('#envSummary').textContent = `检测失败：${e.message}`;
  } finally {
    try {
      const sim = await window.studio.simStatus();
      renderSimInfo(sim);
    } catch (e) { /* 环境体检不因状态刷新失败而失败 */ }
    $('#btnRecheck').disabled = false;
    $('#qaCheck').disabled = false;
  }
}

$('#btnRecheck').addEventListener('click', runEnvCheck);
$('#qaCheck').addEventListener('click', () => { switchView('environment'); runEnvCheck(); });

// ---------------------------------------------------------------------------
// 环境徽章：点击跳转到环境管家并定位问题
// ---------------------------------------------------------------------------
$('#envBadge').addEventListener('click', async () => {
  switchView('environment');

  // 如果还没检测过，先跑一次
  if (!envProblemIds.length && !envFixableIds.length) {
    await runEnvCheck();
  }

  // 等 DOM 渲染完成再滚动定位
  setTimeout(() => {
    highlightProblemChecks();
  }, 200);
});

/**
 * 高亮有问题的检查项并滚动到第一个
 * 如果只有一个可修复项，直接打开它的修复对话框（少点一次）
 */
function highlightProblemChecks() {
  const rows = $$('#checkList .check-item');
  if (!rows.length) return;

  let firstProblem = null;
  rows.forEach((row, idx) => {
    // 从渲染时写入的 data-check-id 取（下面渲染逻辑会补）
    const id = row.dataset.checkId;
    const isProblem = envProblemIds.includes(id);
    const isFixable = envFixableIds.includes(id);
    row.classList.toggle('highlighted', isProblem || isFixable);
    if (!firstProblem && (isProblem || isFixable)) firstProblem = row;
  });

  if (firstProblem) {
    firstProblem.scrollIntoView({ behavior: 'smooth', block: 'center' });

    // 只有一个可修复项时，直接弹修复框（减少用户操作）
    const fixableRows = rows.filter((r) => envFixableIds.includes(r.dataset.checkId));
    if (fixableRows.length === 1) {
      const btn = fixableRows[0].querySelector('.check-fix-btn');
      if (btn) {
        setTimeout(() => btn.click(), 600);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 修复动作（核心功能）
// ---------------------------------------------------------------------------
let currentFix = null;   // { actionId, action, checkItem }

async function openFixDialog(actionId, checkItem) {
  try {
    const r = await window.studio.describeFix(actionId);
    if (!r.ok) {
      appendLog({ source: 'HOST', level: 'error', text: `无法获取修复动作：${r.error}` });
      return;
    }
    const action = r.action;
    currentFix = { actionId, action, checkItem };

    // ★ 登录动作直接打开专用登录对话框（不经过引导弹窗）。
    //   之前需要用户再点一次「开始修复」才会跳转，且 action 字段没透传时永远跳不过去。
    if (action.action === 'login-flow') {
      openLoginDialog();
      return;
    }

    // 标题 / 描述
    $('#fixTitle').textContent = action.title || '修复';
    $('#fixDesc').textContent = action.description || '';

    // 警告
    const warnEl = $('#fixWarning');
    if (action.warning) {
      warnEl.textContent = action.warning;
      warnEl.hidden = false;
    } else {
      warnEl.hidden = true;
    }

    // 命令预览
    const stepsEl = $('#fixSteps');
    const stepsList = $('#fixStepsList');
    if (action.steps?.length) {
      stepsList.innerHTML = action.steps.map((s) => `
        <div class="cmd-row">
          <span class="cmd-label">${escapeHtml(s.label)}</span>
          <code class="cmd-text">${escapeHtml(s.command)}</code>
          <button class="cmd-copy" data-copy="${escapeAttr(s.command)}">复制</button>
        </div>
      `).join('');
      stepsEl.hidden = false;
    } else if (action.manualCommand) {
      stepsList.innerHTML = `
        <div class="cmd-row">
          <span class="cmd-label">手动命令</span>
          <code class="cmd-text">${escapeHtml(action.manualCommand)}</code>
          <button class="cmd-copy" data-copy="${escapeAttr(action.manualCommand)}">复制</button>
        </div>
      `;
      stepsEl.hidden = false;
    } else {
      stepsEl.hidden = true;
    }

    // 备选命令
    const altEl = $('#fixAlternatives');
    const altList = $('#fixAltList');
    if (action.alternativeCommands?.length) {
      altList.innerHTML = action.alternativeCommands.map((a) => `
        <div class="cmd-row">
          <span class="cmd-label">${escapeHtml(a.label)}</span>
          <code class="cmd-text">${escapeHtml(a.command)}</code>
          <button class="cmd-copy" data-copy="${escapeAttr(a.command)}">复制</button>
        </div>
      `).join('');
      altEl.hidden = false;
    } else {
      altEl.hidden = true;
    }

    // 引导流程
    const guideEl = $('#fixGuide');
    if (action.flow?.length) {
      $('#fixGuideList').innerHTML = action.flow.map((t) => `<li>${escapeHtml(t)}</li>`).join('');
      guideEl.hidden = false;
    } else {
      guideEl.hidden = true;
    }

    // 重置状态
    $('#fixProgress').hidden = true;
    $('#fixResult').hidden = true;
    $('#fixProgressFill').style.width = '0%';
    $('#fixRun').disabled = false;
    $('#fixRun').textContent = action.kind === 'open-url' ? '打开下载页' : '开始修复';

    // 绑定复制按钮
    $$('#fixModal .cmd-copy').forEach((btn) => {
      btn.onclick = async () => {
        await window.studio.copyToClipboard(btn.dataset.copy);
        const old = btn.textContent;
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = old; }, 1200);
      };
    });

    $('#fixModal').hidden = false;
  } catch (e) {
    appendLog({ source: 'HOST', level: 'error', text: `打开修复对话框失败：${e.message}` });
  }
}

function closeFixDialog() {
  $('#fixModal').hidden = true;
  currentFix = null;
}

$('#fixClose').addEventListener('click', closeFixDialog);
$('#fixCancel').addEventListener('click', closeFixDialog);
$('#fixModal').addEventListener('click', (e) => {
  if (e.target.id === 'fixModal') closeFixDialog();
});

// 执行修复
$('#fixRun').addEventListener('click', async () => {
  if (!currentFix) return;
  const { actionId, action } = currentFix;

  // 登录类动作 → 走专用登录流程
  if (action.action === 'login-flow') {
    closeFixDialog();
    openLoginDialog();
    return;
  }

  $('#fixRun').disabled = true;
  $('#fixRun').textContent = '执行中…';
  $('#fixProgress').hidden = false;
  $('#fixResult').hidden = true;
  $('#fixProgressFill').style.width = '5%';
  $('#fixProgressText').textContent = '准备中…';

  try {
    const r = await window.studio.executeFix(actionId);

    if (r.ok) {
      $('#fixProgressFill').style.width = '100%';
      $('#fixResult').className = 'fix-result ok';
      if (r.kind === 'open-url') {
        $('#fixResult').textContent = `✅ 已在浏览器中打开：${r.url}\n完成后请点「重新体检」确认。`;
        $('#fixProgressText').textContent = '已打开下载页';
      } else if (r.kind === 'guide') {
        $('#fixResult').textContent = '✅ 请按上方步骤操作。';
      } else {
        $('#fixResult').textContent = '✅ 修复完成。1.5 秒后自动重新体检…';
        $('#fixProgressText').textContent = '完成';
      }
    } else {
      $('#fixProgressFill').style.width = '100%';
      $('#fixProgressFill').style.background = 'var(--status-error)';
      $('#fixResult').className = 'fix-result fail';
      let msg = `❌ 修复失败：${r.error || '未知错误'}`;
      if (r.manualCommand) msg += `\n\n可手动执行：\n${r.manualCommand}`;
      $('#fixResult').textContent = msg;
      $('#fixProgressText').textContent = '失败';
    }
    $('#fixResult').hidden = false;
  } catch (e) {
    $('#fixResult').className = 'fix-result fail';
    $('#fixResult').textContent = `❌ 执行异常：${e.message}`;
    $('#fixResult').hidden = false;
  } finally {
    $('#fixRun').disabled = false;
    $('#fixRun').textContent = '重新执行';
  }
});

// 修复进度推送
if (window.studio.onFixProgress) {
  window.studio.onFixProgress((p) => {
    $('#fixProgress').hidden = false;
    $('#fixProgressText').textContent = `${p.label}${p.detail ? ' · ' + p.detail : ''}`;
    // 下载进度解析百分比
    const m = /(\d+)%/.test(p.detail || '');
    if (m) {
      $('#fixProgressFill').style.width = m[1] + '%';
    } else {
      const cur = parseFloat($('#fixProgressFill').style.width) || 0;
      $('#fixProgressFill').style.width = Math.min(90, cur + 10) + '%';
    }
  });
}

// 环境更新推送（修复后自动刷新）
if (window.studio.onEnvUpdated) {
  window.studio.onEnvUpdated((r) => {
    renderEnvCheck(r);
    appendLog({ source: 'HOST', level: 'info', text: '[修复] 环境已刷新' });
  });
}

// ---------------------------------------------------------------------------
// 登录流程
// ---------------------------------------------------------------------------
function openLoginDialog() {
  $('#loginModal').hidden = false;
  $('#loginStep1').hidden = false;
  $('#loginStep2').hidden = true;
  $('#loginStep3').hidden = true;
  // ★ 清空上次的回调链接（含 apptoken，属敏感信息）
  $('#loginCallbackInput').value = '';
  $('#loginUrlText').textContent = '';
  $('#loginResult').textContent = '';
  $('#btnLoginStart').disabled = false;
  $('#btnLoginStart').textContent = '开始登录';
}

function closeLoginDialog() {
  $('#loginModal').hidden = true;
  // ★ 关闭时清掉回调链接（含 apptoken）与登录链接
  $('#loginCallbackInput').value = '';
  $('#loginUrlText').textContent = '';
}

$('#loginClose').addEventListener('click', closeLoginDialog);
$('#loginCancel').addEventListener('click', async () => {
  await window.studio.cancelLogin();
  closeLoginDialog();
});
$('#loginModal').addEventListener('click', (e) => {
  if (e.target.id === 'loginModal') closeLoginDialog();
});

$('#btnLoginStart').addEventListener('click', async () => {
  $('#btnLoginStart').disabled = true;
  $('#btnLoginStart').textContent = '启动中…';
  try {
    const r = await window.studio.startLogin();
    if (r.ok && r.loginUrl) {
      $('#loginStep1').hidden = true;
      $('#loginStep2').hidden = false;
      $('#loginUrlText').textContent = r.loginUrl;
      appendLog({ source: 'HOST', level: 'info', text: '[登录] 登录链接已生成' });
    } else {
      $('#loginStep1').hidden = true;
      $('#loginStep3').hidden = false;
      $('#loginResult').className = 'login-result fail';
      $('#loginResult').textContent = `❌ 启动登录失败：${r.error || '未知错误'}`;
    }
  } catch (e) {
    $('#loginStep3').hidden = false;
    $('#loginResult').className = 'login-result fail';
    $('#loginResult').textContent = `❌ ${e.message}`;
  } finally {
    $('#btnLoginStart').disabled = false;
    $('#btnLoginStart').textContent = '开始登录';
  }
});

$('#btnCopyLoginUrl').addEventListener('click', async () => {
  const url = $('#loginUrlText').textContent;
  await window.studio.copyToClipboard(url);
  $('#btnCopyLoginUrl').textContent = '已复制';
  setTimeout(() => { $('#btnCopyLoginUrl').textContent = '复制'; }, 1200);
});

$('#btnOpenLoginUrl').addEventListener('click', async () => {
  const url = $('#loginUrlText').textContent;
  if (url) await window.studio.openExternal(url);
});

$('#btnSubmitCallback').addEventListener('click', async () => {
  const cb = $('#loginCallbackInput').value.trim();
  if (!cb) return;
  $('#btnSubmitCallback').disabled = true;
  $('#btnSubmitCallback').textContent = '验证中…';
  try {
    const r = await window.studio.submitLoginCallback(cb);
    $('#loginStep2').hidden = true;
    $('#loginStep3').hidden = false;
    if (r.ok) {
      $('#loginResult').className = 'login-result ok';
      $('#loginResult').textContent = '✅ 登录成功！环境状态将自动刷新。';
      // 登录成功后立即清掉输入框里的回调链接（含 apptoken）
      $('#loginCallbackInput').value = '';
      setTimeout(() => { closeLoginDialog(); runEnvCheck(); }, 1500);
    } else {
      $('#loginResult').className = 'login-result fail';
      $('#loginResult').textContent = `❌ 登录失败：${r.error || '未知错误'}`;
      $('#loginStep2').hidden = false;
    }
  } catch (e) {
    $('#loginStep3').hidden = false;
    $('#loginResult').className = 'login-result fail';
    $('#loginResult').textContent = `❌ ${e.message}`;
  } finally {
    $('#btnSubmitCallback').disabled = false;
    $('#btnSubmitCallback').textContent = '提交登录';
  }
});

// ---------------------------------------------------------------------------
// 设备与模板
// ---------------------------------------------------------------------------
let deviceCache = [];
let templateCache = [];

async function loadDevices() {
  try {
    const r = await window.studio.listDevices();
    deviceCache = r.devices || [];
    renderDeviceList(deviceCache);
    renderSimInfo(r.simulator);
    // 填充目标设备下拉
    const sel = $('#selDevice');
    sel.innerHTML = '<option value="">（不指定，用模板默认）</option>' +
      deviceCache.map((d) => `<option value="${escapeAttr(d.deviceName)}">${escapeHtml(d.deviceName)} (API ${d.apiLevel || '?'})</option>`).join('');
    const devSel = $('#selDevTarget');
    if (devSel) {
      devSel.innerHTML = '<option value="">（请选择设备显示名）</option>' +
        deviceCache.map((d) => `<option value="${escapeAttr(d.deviceName)}">${escapeHtml(d.deviceName)} (API ${d.apiLevel || '?'})</option>`).join('');
    }
    return r;
  } catch (e) {
    appendLog({ source: 'HOST', level: 'error', text: `加载设备失败：${e.message}` });
  }
}

function renderDeviceList(devices) {
  const list = $('#deviceList');
  list.innerHTML = '';
  for (const d of devices.slice(0, 200)) {
    const row = document.createElement('div');
    row.className = 'device-row';
    row.innerHTML = `
      <span class="device-name">${escapeHtml(d.deviceName)}</span>
      <span class="device-chip">API ${escapeHtml(String(d.apiLevel || '?'))}</span>
      <span class="device-meta">${d.shape === 'r' ? '圆屏' : d.shape === 's' ? '方屏' : d.shape === 'b' ? '条带' : '?'}</span>
      <span class="device-meta">${d.deviceSources.length} 个 deviceSource</span>
    `;
    list.appendChild(row);
  }
  if (!devices.length) list.innerHTML = '<div class="hint">未读取到设备表（需先安装 zeus-cli）</div>';
}

$('#inpDevFilter').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  renderDeviceList(q ? deviceCache.filter((d) => d.deviceName.toLowerCase().includes(q)) : deviceCache);
});

function renderSimInfo(sim) {
  if (!sim) return;
  $('#simInfo').innerHTML = `
    <dt>安装状态</dt><dd>${sim.installed ? '已安装' : '未安装'}</dd>
    <dt>安装路径</dt><dd>${escapeHtml(sim.exe || '—')}</dd>
    <dt>运行状态</dt><dd>${sim.online ? '<span style="color:var(--status-ok)">在线（7650 监听）</span>' : '<span style="color:var(--text-tertiary)">未运行</span>'}</dd>
    <dt>端口</dt><dd>${sim.port}</dd>
  `;
  $('#simStatValue').textContent = sim.online ? '在线' : '未运行';
}

async function loadTemplates() {
  try {
    const r = await window.studio.listTemplates();
    templateCache = r.templates || [];
    renderTemplateSelect();
  } catch (e) {
    appendLog({ source: 'HOST', level: 'error', text: `加载模板失败：${e.message}` });
  }
}

function renderTemplateSelect() {
  const apiLevel = $('#selApiLevel').value;
  const sel = $('#selTemplate');
  // 只显示 minVersion <= 所选 API_LEVEL 的模板
  const apiNum = parseFloat(apiLevel);
  const compatible = templateCache.filter((t) => {
    const mv = parseFloat(t.minVersion || '0');
    return !isNaN(mv) && mv <= apiNum;
  });
  sel.innerHTML = compatible.map((t) =>
    `<option value="${escapeAttr(t.path)}">${escapeHtml(t.group)} / ${escapeHtml(t.type)} / ${escapeHtml(t.name)} (min ${escapeHtml(t.minVersion || '?')})</option>`
  ).join('') || '<option value="">无兼容模板</option>';

  $('#createHint').textContent = compatible.length
    ? `${compatible.length} 个模板兼容 API_LEVEL ${apiLevel}`
    : `没有 minVersion ≤ ${apiLevel} 的模板，请降低 API_LEVEL`;
}

$('#selApiLevel').addEventListener('change', renderTemplateSelect);

// ---------------------------------------------------------------------------
// 新建项目
// ---------------------------------------------------------------------------
$('#btnCreateProj').addEventListener('click', async () => {
  const name = $('#inpProjName').value.trim();
  const templatePath = $('#selTemplate').value;
  if (!name) { $('#createHint').textContent = '请填写项目名称'; return; }
  if (!templatePath) { $('#createHint').textContent = '请选择模板'; return; }

  const parent = await window.studio.pickDirectory();
  if (!parent) return;

  const devName = $('#selDevice').value;
  const dev = deviceCache.find((d) => d.deviceName === devName);
  const targetDir = `${parent}/${name}`;

  $('#btnCreateProj').disabled = true;
  $('#createHint').textContent = '创建中…';

  try {
    const r = await window.studio.createProject({
      templatePath,
      targetDir,
      appName: name,
      targetDevice: dev ? {
        deviceName: dev.deviceName,
        deviceSource: dev.deviceSources[0],
        shape: dev.shape,
      } : null,
    });
    if (r.ok) {
      $('#createHint').textContent = `创建成功：${targetDir}`;
      if (r.warnings?.length) {
        appendLog({ source: 'HOST', level: 'warn', text: `[新建项目] ${r.warnings.join('；')}` });
      }
      showCurrentProject({ dir: targetDir, appJson: r.appJson });
      appendLog({ source: 'HOST', level: 'info', text: `项目已创建：${targetDir}` });
    } else {
      $('#createHint').textContent = `创建失败：${r.error}`;
    }
  } catch (e) {
    $('#createHint').textContent = `创建失败：${e.message}`;
  } finally {
    $('#btnCreateProj').disabled = false;
  }
});

if (window.studio.onProjectProgress) {
  window.studio.onProjectProgress((p) => {
    appendLog({ source: 'HOST', level: 'info', text: `[${p.step}] ${p.detail}` });
  });
}

function showCurrentProject(proj) {
  $('#currentProjCard').hidden = false;
  const j = proj.appJson || {};
  const releaseWarnings = [];
  if (Number(j.app?.appId) === 20001) releaseWarnings.push('appId 20001 是测试号');
  if (j.app?.vender === 'zepp') releaseWarnings.push('vender 是模板占位值');
  $('#currentProjInfo').innerHTML = `
    <dt>路径</dt><dd>${escapeHtml(proj.dir)}</dd>
    <dt>应用名</dt><dd>${escapeHtml(j.app?.appName || '—')}</dd>
    <dt>appId</dt><dd>${escapeHtml(String(j.app?.appId ?? '—'))}</dd>
    <dt>类型</dt><dd>${escapeHtml(j.app?.appType || '—')}</dd>
    <dt>configVersion</dt><dd>${escapeHtml(j.configVersion || '—')}</dd>
    <dt>minVersion</dt><dd>${escapeHtml(j.runtime?.apiVersion?.minVersion || '—')}</dd>
    <dt>targets</dt><dd>${escapeHtml(Object.keys(j.targets || {}).join(', ') || '—')}</dd>
    ${releaseWarnings.length ? `<dt>发布提醒</dt><dd style="color:var(--status-warn)">${escapeHtml(releaseWarnings.join('；'))}</dd>` : ''}
  `;
  $('#projStatValue').textContent = j.app?.appName || '已打开';
  $('#projStatHint').textContent = proj.dir;

  // ★ 新增：记录到最近项目列表
  addRecentProject({ dir: proj.dir, name: j.app?.appName || '未命名' });
}

// ---------------------------------------------------------------------------
// ★ 新增：最近项目（localStorage 持久化）
// ---------------------------------------------------------------------------
const RECENT_KEY = 'zeus-studio.recentProjects';
const RECENT_BUILD_KEY = 'zeus-studio.recentBuilds';

function loadRecent(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || '[]');
  } catch (e) {
    return [];
  }
}

function saveRecent(key, arr) {
  try {
    localStorage.setItem(key, JSON.stringify(arr.slice(0, 8)));
  } catch (e) { /* ignore */ }
}

function addRecentProject(p) {
  if (!p?.dir) return;
  let arr = loadRecent(RECENT_KEY).filter((x) => x.dir !== p.dir);
  arr.unshift({ ...p, at: Date.now() });
  saveRecent(RECENT_KEY, arr);
  renderRecentProjects();
}

function renderRecentProjects() {
  const card = $('#recentCard');
  const list = $('#recentList');
  if (!card || !list) return;
  const arr = loadRecent(RECENT_KEY);
  if (!arr.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  list.innerHTML = arr.map((p) => {
    const t = new Date(p.at);
    const time = `${t.getMonth() + 1}/${t.getDate()} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    return `
      <div class="recent-item" data-dir="${escapeAttr(p.dir)}">
        <span class="recent-name">${escapeHtml(p.name || '未命名')}</span>
        <span class="recent-path">${escapeHtml(p.dir)}</span>
        <span class="recent-meta">${time}</span>
      </div>
    `;
  }).join('');
  list.querySelectorAll('[data-dir]').forEach((el) => {
    el.onclick = async () => {
      const dir = el.dataset.dir;
      const r = await window.studio.openProject(dir);
      if (r.ok) {
        showCurrentProject(r);
        await loadProjectTargets();
        await loadPushArtifacts();
        appendLog({ source: 'HOST', level: 'info', text: `已打开项目：${dir}` });
      } else {
        alert(`打开失败：${r.error}\n\n目录可能已被移动或删除。`);
      }
    };
  });
}

$('#btnClearRecent').addEventListener('click', () => {
  saveRecent(RECENT_KEY, []);
  renderRecentProjects();
});

// ---------------------------------------------------------------------------
// ★ 新增：最近构建记录
// ---------------------------------------------------------------------------
function addRecentBuild(rec) {
  let arr = loadRecent(RECENT_BUILD_KEY);
  arr.unshift({ ...rec, at: Date.now() });
  saveRecent(RECENT_BUILD_KEY, arr);
  renderRecentBuilds();
}

function renderRecentBuilds() {
  const card = $('#recentBuildCard');
  const list = $('#recentBuildList');
  if (!card || !list) return;
  const arr = loadRecent(RECENT_BUILD_KEY);
  if (!arr.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  list.innerHTML = arr.map((b) => {
    const t = new Date(b.at);
    const time = `${t.getMonth() + 1}/${t.getDate()} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    const badge = b.ok
      ? '<span class="recent-badge ok">成功</span>'
      : '<span class="recent-badge fail">失败</span>';
    return `
      <div class="recent-item">
        ${badge}
        <span class="recent-name">${escapeHtml(b.project || '—')}</span>
        <span class="recent-path">${escapeHtml(b.target || '全部设备')}</span>
        <span class="recent-meta">${time} · ${b.duration ? (b.duration / 1000).toFixed(1) + 's' : '—'}</span>
      </div>
    `;
  }).join('');
}

$('#btnOpenProj').addEventListener('click', async () => {
  const dir = await window.studio.pickDirectory();
  if (!dir) return;
  const r = await window.studio.openProject(dir);
  if (r.ok) {
    showCurrentProject(r);
    appendLog({ source: 'HOST', level: 'info', text: `已打开项目：${dir}` });
    await loadProjectTargets();
    await loadPushArtifacts();
  } else {
    appendLog({ source: 'HOST', level: 'error', text: r.error });
  }
});

$('#qaNew').addEventListener('click', () => switchView('project'));

// ---------------------------------------------------------------------------
// app.json 可视化编辑器
// ---------------------------------------------------------------------------
let editorState = {
  loaded: false,
  view: null,          // buildView 结果
  original: null,      // 加载时的快照（用于判断 dirty）
  permissions: [],     // 当前编辑中的权限列表
  i18n: {},            // 当前编辑中的 i18n
  targets: [],         // 当前编辑中的 targets
  dirty: false,
};

async function openEditor() {
  const r = await window.studio.readAppJson();
  if (!r.ok) {
    appendLog({ source: 'HOST', level: 'error', text: `打开编辑器失败：${r.error}` });
    return;
  }
  editorState.loaded = true;
  editorState.view = r.view;
  editorState.original = JSON.parse(JSON.stringify(r.view));
  editorState.permissions = [...r.view.permissions];
  editorState.i18n = JSON.parse(JSON.stringify(r.view.i18n));
  editorState.targets = JSON.parse(JSON.stringify(r.view.targets));
  editorState.dirty = false;

  $('#editorCard').hidden = false;
  $('#backupCard').hidden = true;
  renderEditor();
  switchEditorTab('basic');
  setEditorDirty(false);
  $('#editorCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeEditor() {
  if (editorState.dirty && !confirm('有未保存的修改，确定关闭吗？')) return;
  $('#editorCard').hidden = true;
  editorState.loaded = false;
  editorState.dirty = false;
}

function setEditorDirty(dirty) {
  editorState.dirty = dirty;
  const el = $('#editorDirty');
  el.textContent = dirty ? '● 有未保存修改' : '无修改';
  el.classList.toggle('dirty', dirty);
}

function markDirty() { setEditorDirty(true); }

/** 渲染编辑器所有字段 */
function renderEditor() {
  const v = editorState.view;
  if (!v) return;

  // --- 基本信息 ---
  $('#edAppName').value = v.app.appName ?? '';
  $('#edAppId').value = v.app.appId ?? '';
  $('#edAppType').value = v.app.appType ?? 'app';
  $('#edVersionName').value = v.app.version.name ?? '';
  $('#edVersionCode').value = v.app.version.code ?? '';
  $('#edIcon').value = v.app.icon ?? '';
  $('#edVender').value = v.app.vender ?? '';
  $('#edDescription').value = v.app.description ?? '';
  const templateWarn = document.getElementById('edTemplateWarn');
  if (templateWarn) {
    const warnings = [];
    if (Number(v.app.appId) === 20001) warnings.push('appId=20001 是模板测试号，发布前必须替换');
    if (v.app.vender === 'zepp') warnings.push('vender=zepp 是模板占位值，发布前请修改');
    templateWarn.hidden = warnings.length === 0;
    templateWarn.textContent = warnings.join('；');
  }

  // 未知字段提示
  const unknownNote = $('#edUnknownNote');
  if (v.unknownKeys?.length) {
    unknownNote.hidden = false;
    unknownNote.innerHTML = `ℹ️ 检测到 ${v.unknownKeys.length} 个非标准字段（<code>${v.unknownKeys.join('</code>, <code>')}</code>），编辑器不会修改它们，保存时会原样保留。`;
  } else {
    unknownNote.hidden = true;
  }

  // --- 运行时 ---
  $('#edMinVersion').value = v.runtime.minVersion ?? '3.0';
  $('#edCompatible').value = v.runtime.compatible ?? '';
  $('#edTargetVersion').value = v.runtime.target ?? '';
  $('#edRuntimeType').value = v.runtime.type != null ? String(v.runtime.type) : '';
  $('#edDefaultLanguage').value = v.defaultLanguage ?? '';
  $('#edDebug').value = v.debug == null ? '' : String(v.debug);

  // --- 权限 ---
  renderPermissions();

  // --- targets ---
  renderTargets();

  // --- i18n ---
  renderI18n();
}

function renderPermissions() {
  const list = $('#edPermList');
  if (!editorState.permissions.length) {
    list.innerHTML = '<div class="hint">尚未声明任何权限</div>';
    return;
  }
  list.innerHTML = editorState.permissions.map((code, idx) => `
    <div class="perm-item">
      <code class="perm-code">${escapeHtml(code)}</code>
      <button class="perm-del" data-perm-idx="${idx}">删除</button>
    </div>
  `).join('');
  list.querySelectorAll('.perm-del').forEach((btn) => {
    btn.onclick = () => {
      editorState.permissions.splice(Number(btn.dataset.permIdx), 1);
      renderPermissions();
      markDirty();
    };
  });
}

function renderTargets() {
  const list = $('#edTargetsList');
  if (!editorState.targets.length) {
    list.innerHTML = '<div class="hint">没有 target</div>';
    return;
  }
  list.innerHTML = editorState.targets.map((t) => `
    <div class="target-block">
      <div class="target-head">
        <span class="target-key">${escapeHtml(t.key)}</span>
        <span class="target-style">${t.style === 'shape' ? 'shape 风格' : 'deviceSource 风格'}</span>
        <span class="target-meta">designWidth ${t.designWidth ?? '?'} · ${t.platforms.length} 个平台 · 模块：${t.modules.join(', ') || '无'}</span>
      </div>
      <div class="target-platforms">
        ${t.platforms.map((p) => `
          <span class="platform-chip">${escapeHtml(
            p.st ? `st:${p.st}${p.sr ? ' ' + p.sr : ''}` :
            p.deviceSource ? `deviceSource:${p.deviceSource}` : (p.name || '?')
          )}</span>
        `).join('')}
      </div>
      ${t.pages.length ? `<div class="hint" style="margin-top:8px">页面：${t.pages.map(escapeHtml).join(', ')}</div>` : ''}
    </div>
  `).join('');
}

function renderI18n() {
  const list = $('#edI18nList');
  const langs = Object.keys(editorState.i18n);
  if (!langs.length) {
    list.innerHTML = '<div class="hint">尚未配置多语言</div>';
    return;
  }
  list.innerHTML = langs.map((lang) => `
    <div class="i18n-item">
      <span class="i18n-lang">${escapeHtml(lang)}</span>
      <span class="i18n-name">${escapeHtml(editorState.i18n[lang]?.appName || '')}</span>
    </div>
  `).join('');
}

function switchEditorTab(tab) {
  $$('.editor-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.editor-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === tab));
}

$$('.editor-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchEditorTab(btn.dataset.tab));
});

// 字段修改 → 标记 dirty
['edAppName', 'edAppId', 'edAppType', 'edVersionName', 'edVersionCode', 'edIcon', 'edVender',
 'edDescription', 'edMinVersion', 'edCompatible', 'edTargetVersion', 'edRuntimeType',
 'edDefaultLanguage', 'edDebug'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) {
    el.addEventListener('input', markDirty);
    el.addEventListener('change', markDirty);
  }
});

// 保存
$('#btnEditorSave').addEventListener('click', async () => {
  const patch = {
    app: {
      appName: $('#edAppName').value.trim(),
      appId: Number($('#edAppId').value) || undefined,
      appType: $('#edAppType').value,
      icon: $('#edIcon').value.trim(),
      vender: $('#edVender').value.trim(),
      description: $('#edDescription').value.trim(),
      version: {
        name: $('#edVersionName').value.trim(),
        code: Number($('#edVersionCode').value) || undefined,
      },
    },
    runtime: {
      minVersion: $('#edMinVersion').value,
      compatible: $('#edCompatible').value.trim() || undefined,
      target: $('#edTargetVersion').value.trim() || undefined,
      type: $('#edRuntimeType').value === '' ? undefined : Number($('#edRuntimeType').value),
    },
    permissions: editorState.permissions,
    i18n: editorState.i18n,
    targets: {},
  };
  // targets 只提交 platforms（本编辑器不改设备）
  for (const t of editorState.targets) {
    patch.targets[t.key] = { platforms: t.platforms };
  }
  const dl = $('#edDefaultLanguage').value.trim();
  if (dl) patch.defaultLanguage = dl;
  const dbg = $('#edDebug').value;
  if (dbg !== '') patch.debug = dbg === 'true';

  $('#btnEditorSave').disabled = true;
  $('#btnEditorSave').textContent = '保存中…';
  try {
    const r = await window.studio.writeAppJson(patch);
    if (r.ok) {
      setEditorDirty(false);
      $('#editorFooter').hidden = false;
      renderEditorValidation(r.validation);
      appendLog({ source: 'HOST', level: 'info', text: '[编辑器] app.json 已保存' });
      // 重新加载以刷新视图
      const fresh = await window.studio.readAppJson();
      if (fresh.ok) {
        editorState.view = fresh.view;
        editorState.original = JSON.parse(JSON.stringify(fresh.view));
      }
      // 刷新构建面板的 target 列表
      await loadProjectTargets();
    } else {
      $('#editorFooter').hidden = false;
      $('#editorValidation').innerHTML = `<div class="val-row error"><span class="val-id">SAVE</span><span class="val-msg">${escapeHtml(r.error)}</span></div>`;
    }
  } finally {
    $('#btnEditorSave').disabled = false;
    $('#btnEditorSave').textContent = '保存';
  }
});

function renderEditorValidation(validation) {
  const el = $('#editorValidation');
  if (!validation) { el.innerHTML = ''; return; }
  const rows = [
    ...(validation.errors || []).map((f) => ({ ...f, sev: 'error' })),
    ...(validation.warnings || []).map((f) => ({ ...f, sev: 'warn' })),
    ...(validation.infos || []).map((f) => ({ ...f, sev: 'info' })),
  ];
  if (!rows.length) {
    el.innerHTML = '<div class="val-row info"><span class="val-id">✓</span><span class="val-msg">校验通过，无问题</span></div>';
    return;
  }
  el.innerHTML = rows.map((f) => `
    <div class="val-row ${f.sev}">
      <span class="val-id">${escapeHtml(f.rulesId || '')}</span>
      <span class="val-msg"><strong>${escapeHtml(f.title || '')}</strong>${f.message ? ' — ' + escapeHtml(f.message) : ''}</span>
    </div>
  `).join('');
}

$('#btnEditorReload').addEventListener('click', async () => {
  if (editorState.dirty && !confirm('放弃未保存的修改并重新加载？')) return;
  await openEditor();
});

$('#btnEditorClose').addEventListener('click', closeEditor);

$('#btnOpenEditor').addEventListener('click', openEditor);

// 备份历史
$('#btnEditorBackups').addEventListener('click', async () => {
  const r = await window.studio.listBackups();
  $('#backupCard').hidden = false;
  const list = $('#backupList');
  if (!r.ok || !r.backups?.length) {
    list.innerHTML = '<div class="hint">暂无备份（每次保存都会自动创建备份）</div>';
    return;
  }
  list.innerHTML = r.backups.map((b) => `
    <div class="backup-item">
      <span class="backup-name">${escapeHtml(b.name)}</span>
      <span class="backup-meta">${new Date(b.at).toLocaleString('zh-CN')} · ${(b.size / 1024).toFixed(1)}KB</span>
      <button class="btn small" data-restore="${escapeAttr(b.name)}">回滚到此版本</button>
    </div>
  `).join('');
  list.querySelectorAll('[data-restore]').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(`确定回滚到 ${btn.dataset.restore}？当前内容会先备份。`)) return;
      const rr = await window.studio.restoreBackup(btn.dataset.restore);
      if (rr.ok) {
        appendLog({ source: 'HOST', level: 'info', text: '[编辑器] 已回滚' });
        await openEditor();
        $('#backupCard').hidden = true;
      } else {
        alert(`回滚失败：${rr.error}`);
      }
    };
  });
});

$('#btnBackupClose').addEventListener('click', () => { $('#backupCard').hidden = true; });

// 权限添加
async function loadPermissionOptions() {
  try {
    const r = await window.studio.getPermissions();
    const sel = $('#edPermSelect');
    sel.innerHTML = '<option value="">选择权限码…</option>' +
      r.permissions.map((p) => `<option value="${escapeAttr(p.code)}">${escapeHtml(p.code)} — ${escapeHtml(p.desc)}</option>`).join('');
  } catch (e) { /* ignore */ }
}

$('#btnAddPerm').addEventListener('click', () => {
  const code = $('#edPermSelect').value;
  if (!code) return;
  if (!editorState.permissions.includes(code)) {
    editorState.permissions.push(code);
    renderPermissions();
    markDirty();
  }
  $('#edPermSelect').value = '';
});

$('#btnAddPermCustom').addEventListener('click', () => {
  const code = $('#edPermCustom').value.trim();
  if (!code) return;
  if (!editorState.permissions.includes(code)) {
    editorState.permissions.push(code);
    renderPermissions();
    markDirty();
  }
  $('#edPermCustom').value = '';
});

// i18n 添加
$('#btnAddI18n').addEventListener('click', () => {
  const lang = $('#edI18nLang').value.trim();
  const name = $('#edI18nName').value.trim();
  if (!lang) return;
  editorState.i18n[lang] = { ...(editorState.i18n[lang] || {}), appName: name };
  renderI18n();
  markDirty();
  $('#edI18nLang').value = '';
  $('#edI18nName').value = '';
});

// ---------------------------------------------------------------------------
// Bridge 连接
// ---------------------------------------------------------------------------
const bridgeConsoleLines = [];
const BRIDGE_CONSOLE_MAX = 3000;

function bridgeLog(text) {
  bridgeConsoleLines.push(text);
  while (bridgeConsoleLines.length > BRIDGE_CONSOLE_MAX) bridgeConsoleLines.shift();
  const el = $('#bridgeConsole');
  if (el) {
    el.textContent = bridgeConsoleLines.join('');
    el.scrollTop = el.scrollHeight;
  }
}

function renderBridgeState(st) {
  const badge = $('#bridgeState');
  if (!badge) return;
  badge.className = 'badge';
  const map = {
    idle: ['未启动', ''],
    starting: ['启动中…', 'busy'],
    ready: [st.connected ? '已连接' : '就绪', 'online'],
    busy: ['执行中…', 'busy'],
    closed: ['已关闭', ''],
    error: ['错误', 'error'],
  };
  const [text, cls] = map[st.state] || ['未知', ''];
  badge.textContent = text;
  if (cls) badge.classList.add(cls);
}

if (window.studio.onBridgeOutput) {
  window.studio.onBridgeOutput(({ raw }) => {
    // 过滤 ANSI
    const clean = String(raw).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
    if (clean) bridgeLog(clean);
  });
}
if (window.studio.onBridgeState) {
  window.studio.onBridgeState((st) => renderBridgeState(st));
}

$('#btnBridgeStart').addEventListener('click', async () => {
  $('#btnBridgeStart').disabled = true;
  $('#btnBridgeStart').textContent = '启动中…';
  try {
    // 先查前置条件
    const pre = await window.studio.bridgePrereq();
    const preqEl = $('#bridgePrereq');
    if (pre.issues?.length) {
      preqEl.hidden = false;
      preqEl.innerHTML = pre.issues.map((i) => `⚠️ ${escapeHtml(i.message)}`).join('<br>') +
        `<br><span style="font-size:11px">${escapeHtml(pre.note || '')}</span>`;
    } else {
      preqEl.hidden = false;
      preqEl.innerHTML = `ℹ️ 版本要求：zeus-cli ≥ ${pre.requirements.zeusCli}，模拟器 ≥ ${pre.requirements.simulator}。<br><span style="font-size:11px">${escapeHtml(pre.note || '')}</span>`;
    }

    bridgeLog('\n--- 启动 Bridge ---\n');
    const r = await window.studio.bridgeStart();
    if (r.ok) {
      bridgeLog('Bridge 就绪\n');
      renderBridgeState({ state: 'ready', connected: false });
    } else {
      bridgeLog(`启动失败：${r.error}\n`);
      renderBridgeState({ state: 'error' });
    }
  } finally {
    $('#btnBridgeStart').disabled = false;
    $('#btnBridgeStart').textContent = '启动 Bridge';
  }
});

$('#btnBridgeConnect').addEventListener('click', async () => {
  $('#btnBridgeConnect').disabled = true;
  try {
    bridgeLog('\n--- connect ---\n');
    const r = await window.studio.bridgeConnect();
    if (r.ok) {
      bridgeLog('已连接\n');
      renderBridgeState({ state: 'ready', connected: true });
    } else {
      bridgeLog(`连接失败：${r.error}\n`);
    }
  } finally {
    $('#btnBridgeConnect').disabled = false;
  }
});

$('#btnBridgeInstall').addEventListener('click', async () => {
  const target = $('#inpBridgeTarget').value.trim() || undefined;
  $('#btnBridgeInstall').disabled = true;
  try {
    bridgeLog(`\n--- install ${target || ''} ---\n`);
    const r = await window.studio.bridgeInstall(target);
    bridgeLog(r.ok ? '安装完成\n' : `安装失败：${r.error}\n`);
  } finally {
    $('#btnBridgeInstall').disabled = false;
  }
});

$('#btnBridgeUninstall').addEventListener('click', async () => {
  const appid = $('#inpBridgeUninstall').value.trim() || undefined;
  $('#btnBridgeUninstall').disabled = true;
  try {
    bridgeLog(`\n--- uninstall ${appid || ''} ---\n`);
    const r = await window.studio.bridgeUninstall(appid);
    bridgeLog(r.ok ? '卸载完成\n' : `卸载失败：${r.error}\n`);
  } finally {
    $('#btnBridgeUninstall').disabled = false;
  }
});

$('#btnBridgeScreenshot').addEventListener('click', async () => {
  $('#btnBridgeScreenshot').disabled = true;
  try {
    bridgeLog('\n--- screenshot ---\n');
    const r = await window.studio.bridgeScreenshot();
    if (r.ok) {
      bridgeLog(`截图已保存：${r.savedPath || r.sourcePath}\n`);
      renderPushResult !== undefined; // noop
      const el = $('#bridgeConsole');
      if (el) el.scrollTop = el.scrollHeight;
    } else {
      bridgeLog(`截图失败：${r.error}\n`);
    }
  } finally {
    $('#btnBridgeScreenshot').disabled = false;
  }
});

$('#btnBridgeStop').addEventListener('click', async () => {
  await window.studio.bridgeStop();
  bridgeLog('\n--- Bridge 已关闭 ---\n');
  renderBridgeState({ state: 'closed' });
});

// ---------------------------------------------------------------------------
// 发布助手// ---------------------------------------------------------------------------
function renderResultCard(containerId, html, cls) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = `<div class="result-card ${cls}">${html}</div>`;
}

function issueSummary(issues, r) {
  const list = Array.isArray(issues) ? issues : [];
  const errors = list.filter((i) => i.level === 'error');
  const warns = list.filter((i) => i.level === 'warn');
  const infos = list.filter((i) => i.level === 'info');
  const parts = [];
  if (errors.length) parts.push(`${errors.length} 个错误`);
  if (warns.length) parts.push(`${warns.length} 个提醒`);
  if (infos.length) parts.push(`${infos.length} 条提示`);
  return {
    errors, warns, infos,
    headline: parts.length ? parts.join(' / ') : '',
    cls: errors.length ? 'fail' : (warns.length ? 'warn' : 'ok'),
    html: list.map((i) => `• ${i.level === 'error' ? '错误' : i.level === 'warn' ? '提醒' : '提示'}：${escapeHtml(i.message || i)}`).join('<br>'),
    errorText: r && r.error ? escapeHtml(r.error) : '',
  };
}

$('#btnReleaseInspect').addEventListener('click', async () => {
  $('#btnReleaseInspect').disabled = true;
  $('#releaseInspectResult').innerHTML = '<div class="hint">检查中…</div>';
  try {
    const r = await window.studio.releaseInspect();
    if (!r.ok) {
      const sum = issueSummary(r.issues, r);
      renderResultCard('releaseInspectResult', `❌ ${sum.errorText || '检查失败'}${sum.html ? `<div class="detail">${sum.html}</div>` : ''}`, 'fail');
      return;
    }
    const info = r.info || {};
    const issues = r.issues || [];
    const sum = issueSummary(issues, r);
    const ver = info.version || {};
    renderResultCard('releaseInspectResult', `
      <div><strong>${sum.errors.length ? '❌ 发现 ' + sum.headline : sum.warns.length ? '⚠️ 发现 ' + sum.headline : '✅ 产物检查通过'}</strong></div>
      <div class="detail">
        应用：${escapeHtml(info.appName || '?')}（appId ${info.appId ?? '?'}）
        版本：${escapeHtml(ver.name || '?')}（code ${ver.code ?? '?'}）
        大小：${info.size ? (info.size / 1024).toFixed(1) + 'KB' : '?'}
        设备包：${info.zpkCount ?? '?'} 个
        ${info.deviceSources?.length ? '支持 ' + info.deviceSources.length + ' 个 deviceSource' : ''}
      </div>
      ${sum.html ? `<div class="detail">${sum.html}</div>` : ''}
    `, sum.cls);
  } finally {
    $('#btnReleaseInspect').disabled = false;
  }
});

$('#btnCheckIcon').addEventListener('click', async () => {
  const p = $('#inpIconPath').value.trim();
  if (!p) { renderResultCard('materialResult', '请先填写 icon 路径', 'warn'); return; }
  const r = await window.studio.releaseCheckIcon(p);
  const sum = issueSummary(r.issues, r);
  if (!r.ok) { renderResultCard('materialResult', `❌ ${sum.errorText || '检查失败'}${sum.html ? `<div class="detail">${sum.html}</div>` : ''}`, 'fail'); return; }
  const issues = r.issues || [];
  renderResultCard('materialResult', `
    <div><strong>${sum.errors.length || sum.warns.length ? '⚠️ icon ' + sum.headline : '✅ icon 规格正确'}</strong></div>
    <div class="detail">
      尺寸：${r.width}×${r.height}（要求 240×240）
      有 alpha 通道：${r.hasAlpha ? '是' : '否'}
      四角透明：${r.cornersTransparent ? '是' : '否'}
    </div>
    ${sum.html ? `<div class="detail">${sum.html}</div>` : ''}
  `, sum.cls);
});

$('#btnCheckScreenshot').addEventListener('click', async () => {
  const paths = $('#inpScreenshotPath').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!paths.length) { renderResultCard('materialResult', '请先填写至少一张截图路径', 'warn'); return; }
  const results = await Promise.all(paths.map((p) => window.studio.releaseCheckScreenshot(p)));
  window.__releaseScreenshotChecks = results;
  const failed = results.filter((r) => !r.ok);
  const sum = issueSummary(results.flatMap((r) => r.issues || []), failed[0]);
  if (failed.length) {
    renderResultCard('materialResult', `❌ ${failed.length}/${results.length} 张截图不合格${sum.html ? `<div class="detail">${sum.html}</div>` : ''}`, 'fail');
    return;
  }
  const issues = results.flatMap((r) => r.issues || []);
  renderResultCard('materialResult', `
    <div><strong>${issues.length ? '⚠️ 截图有 ' + issues.length + ' 条提醒' : '✅ 截图规格正确'}</strong></div>
    <div class="detail">已检查 ${results.length} 张：${results.map((r) => `${r.width}×${r.height}`).join('、')}（要求 360×360）</div>
    ${issues.length ? `<div class="detail">${issues.map((i) => '• ' + escapeHtml(i.message || i)).join('<br>')}</div>` : ''}
  `, issues.length ? 'warn' : 'ok');
});

$('#btnComposeScreenshot').addEventListener('click', async () => {
  const p = $('#inpScreenshotPath').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
  if (!p) { renderResultCard('materialResult', '请先填写源截图路径', 'warn'); return; }
  const shape = confirm('是圆屏设备吗？\n确定=圆屏（圆形遮罩）\n取消=方屏') ? 'round' : 'square';
  $('#btnComposeScreenshot').disabled = true;
  try {
    const r = await window.studio.releaseComposeScreenshot(p, shape);
    if (r.ok) {
      renderResultCard('materialResult', `✅ 已合成 360×360 截图<div class="detail">${escapeHtml(r.path)}</div>`, 'ok');
    } else {
      renderResultCard('materialResult', `❌ ${escapeHtml(r.error || '合成失败')}`, 'fail');
    }
  } finally {
    $('#btnComposeScreenshot').disabled = false;
  }
});

let lastChecklist = null;
$('#btnBuildChecklist').addEventListener('click', async () => {
  $('#btnBuildChecklist').disabled = true;
  $('#checklistResult').innerHTML = '<div class="hint">生成中…</div>';
  try {
    const shots = $('#inpScreenshotPath').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    let screenshotChecks = window.__releaseScreenshotChecks || [];
    if (shots.length && screenshotChecks.length !== shots.length) {
      screenshotChecks = await Promise.all(shots.map((p) => window.studio.releaseCheckScreenshot(p)));
      window.__releaseScreenshotChecks = screenshotChecks;
    }
    const iconPath = $('#inpIconPath').value.trim();
    const iconCheck = iconPath ? await window.studio.releaseCheckIcon(iconPath) : null;
    const regions = $('#inpReleaseRegions').value.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
    const sdks = $('#inpReleaseSdks').value.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
    const qualifications = $('#inpReleaseQualifications').value.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
    const hasSdkRaw = $('#selReleaseHasSdk').value;
    const r = await window.studio.releaseChecklist({
      iconCheck,
      screenshotChecks,
      targetRegions: regions,
      serviceCategory: $('#selServiceCategory').value || null,
      category: $('#inpReleaseCategory').value.trim() || null,
      privacyStatement: $('#inpPrivacyStatement').value.trim() || null,
      hasSdk: hasSdkRaw === '' ? undefined : hasSdkRaw === 'true',
      sdkList: sdks,
      qualificationFiles: qualifications,
    });
    if (!r.ok) {
      $('#checklistResult').innerHTML = `<div class="result-card fail">❌ ${escapeHtml(r.error || '生成失败')}</div>`;
      return;
    }
    lastChecklist = r.checklist;
    renderChecklist(r.checklist);
  } finally {
    $('#btnBuildChecklist').disabled = false;
  }
});

function renderChecklist(cl) {
  const items = cl.items || [];
  const s = cl.summary || {};
  const icon = { ok: '✅', warn: '⚠️', missing: '❌', info: 'ℹ️' };
  $('#checklistResult').innerHTML = `
    <div class="result-card ${cl.readyToSubmit ? (s.warn ? 'warn' : 'ok') : 'fail'}">
      <strong>${cl.readyToSubmit ? (s.warn ? '⚠️ 必填项已齐，但仍有风险提醒' : '✅ 可以提交审核') : '❌ 还有未完成项'}</strong>
      <div class="detail">共 ${s.total ?? items.length} 项：${s.ok ?? 0} 完成 / ${s.warn ?? 0} 警告 / ${s.missing ?? 0} 缺失</div>
    </div>
    ${items.map((i) => `
      <div class="checklist-item ${i.status}">
        <span class="checklist-icon">${icon[i.status] || '•'}</span>
        <div class="checklist-body">
          <div class="checklist-label">${escapeHtml(i.label)}${i.required ? ' <span style="color:var(--status-error)">*</span>' : ''}</div>
          ${i.detail ? `<div class="checklist-detail">${escapeHtml(i.detail)}</div>` : ''}
          ${i.action ? `<div class="checklist-action">→ ${escapeHtml(i.action)}</div>` : ''}
        </div>
      </div>
    `).join('')}
  `;
}

$('#btnExportChecklist').addEventListener('click', async () => {
  if (!lastChecklist) { alert('请先生成清单'); return; }
  const r = await window.studio.releaseExportChecklist(lastChecklist);
  if (r.ok) {
    renderResultCard('checklistResult', `✅ 已导出<div class="detail">${escapeHtml(r.path)}</div>`, 'ok');
  } else {
    alert(`导出失败：${r.error}`);
  }
});

// ---------------------------------------------------------------------------
// 工具：环境快照 / 崩溃归档
// ---------------------------------------------------------------------------
$('#btnSnapshotPreview').addEventListener('click', async () => {
  $('#btnSnapshotPreview').disabled = true;
  try {
    const r = await window.studio.buildSnapshot();
    if (!r.ok) {
      renderResultCard('snapshotResult', `❌ ${escapeHtml(r.error)}`, 'fail');
      return;
    }
    const s = r.snapshot || {};
    renderResultCard('snapshotResult', `
      <strong>环境快照预览</strong>
      <dl class="tool-kv">
        <dt>生成时间</dt><dd>${escapeHtml(s.generatedAt || '?')}</dd>
        <dt>应用版本</dt><dd>${escapeHtml(s.app?.version || '?')}</dd>
        <dt>Electron / Node</dt><dd>${escapeHtml((s.app?.electron || '?') + ' / ' + (s.app?.node || '?'))}</dd>
        <dt>操作系统</dt><dd>${escapeHtml((s.system?.platform || '?') + ' ' + (s.system?.release || ''))}</dd>
        <dt>环境检查</dt><dd>${s.checkSummary?.counts ? `${s.checkSummary.counts.ok} ok / ${s.checkSummary.counts.warn} warn / ${s.checkSummary.counts.error} error` : '?'}</dd>
        <dt>zeus-cli</dt><dd>${escapeHtml(s.zeus?.version || '未安装')}</dd>
        <dt>设备数</dt><dd>${s.devices?.productCount ?? '?'} 款（缓存 ${s.devices?.rawCount ?? '?'} 条）</dd>
        <dt>当前项目</dt><dd>${escapeHtml(s.project?.dir || '（未打开）')}</dd>
        ${s.project?.appJson?.summary ? `<dt>项目摘要</dt><dd>${escapeHtml((s.project.appJson.summary.appName || '?') + ' · appId ' + (s.project.appJson.summary.appId ?? '?') + ' · v' + (s.project.appJson.summary.version || '?') + ' · min ' + (s.project.appJson.summary.minVersion || '?'))}</dd>` : ''}
      </dl>
    `, 'info');
  } finally {
    $('#btnSnapshotPreview').disabled = false;
  }
});

$('#btnSnapshotExport').addEventListener('click', async () => {
  $('#btnSnapshotExport').disabled = true;
  try {
    const r = await window.studio.exportSnapshot();
    if (r.ok) {
      renderResultCard('snapshotResult', `✅ 已导出环境快照<div class="detail">${escapeHtml(r.path)}（${(r.size / 1024).toFixed(1)}KB）</div>`, 'ok');
    } else {
      renderResultCard('snapshotResult', `❌ ${escapeHtml(r.error)}`, 'fail');
    }
  } finally {
    $('#btnSnapshotExport').disabled = false;
  }
});

$('#btnCrashCollect').addEventListener('click', async () => {
  $('#btnCrashCollect').disabled = true;
  try {
    const r = await window.studio.collectCrash({ message: '手动收集的崩溃现场（用户触发）' }, { trigger: 'manual' });
    if (!r.ok) {
      renderResultCard('crashResult', `❌ ${escapeHtml(r.error)}`, 'fail');
      return;
    }
    const rep = r.report || {};
    renderResultCard('crashResult', `
      <strong>崩溃现场已收集</strong>
      <dl class="tool-kv">
        <dt>时间</dt><dd>${escapeHtml(rep.generatedAt || '?')}</dd>
        <dt>错误</dt><dd>${escapeHtml(rep.error?.message || '（无）')}</dd>
        <dt>日志行数</dt><dd>${rep.logs?.returnedLines ?? rep.logs?.lines?.length ?? rep.logLines ?? '?'}</dd>
        <dt>项目</dt><dd>${escapeHtml(rep.project?.dir || '（未打开）')}</dd>
      </dl>
    `, 'info');
  } finally {
    $('#btnCrashCollect').disabled = false;
  }
});

$('#btnCrashExport').addEventListener('click', async () => {
  $('#btnCrashExport').disabled = true;
  try {
    const r = await window.studio.exportCrash({ message: '手动收集的崩溃现场（用户触发）' }, { trigger: 'manual' });
    if (r.ok) {
      renderResultCard('crashResult', `✅ 已打包<div class="detail">${escapeHtml(r.path)}（${(r.size / 1024).toFixed(1)}KB）<br>包含：${(r.files || []).join(', ')}</div>`, 'ok');
    } else {
      renderResultCard('crashResult', `❌ ${escapeHtml(r.error)}`, 'fail');
    }
  } finally {
    $('#btnCrashExport').disabled = false;
  }
});

$('#btnCrashList').addEventListener('click', async () => {
  const r = await window.studio.listCrashes();
  if (!r.ok || !r.crashes?.length) {
    renderResultCard('crashResult', '暂无历史崩溃报告', 'info');
    return;
  }
  renderResultCard('crashResult', `
    <strong>历史崩溃报告（${r.crashes.length} 个）</strong>
    <div class="detail">${r.crashes.map((c) => `
      <div class="crash-history-row" data-id="${escapeAttr(c.id)}">
        <span>${escapeHtml(c.name || c.path)}${c.size ? `（${(c.size / 1024).toFixed(1)}KB）` : ''}</span>
        ${c.mtimeIso ? `<span class="hint"> · ${escapeHtml(new Date(c.mtimeIso).toLocaleString('zh-CN', { hour12: false }))}</span>` : ''}
        ${c.type === 'json' ? '<button class="btn small crash-read">查看详情</button>' : ''}
        <button class="btn small crash-delete">删除</button>
      </div>
    `).join('')}</div>
  `, 'info');
  document.querySelectorAll('.crash-read').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.crash-history-row');
      const rr = await window.studio.readCrash(row.dataset.id);
      if (!rr.ok) { renderResultCard('crashResult', `❌ ${escapeHtml(rr.error)}`, 'fail'); return; }
      const rep = rr.report || {};
      renderResultCard('crashResult', `
        <strong>崩溃报告详情</strong>
        <dl class="tool-kv">
          <dt>时间</dt><dd>${escapeHtml(rep.generatedAt || '?')}</dd>
          <dt>错误</dt><dd>${escapeHtml(rep.error?.message || '（无）')}</dd>
          <dt>日志行数</dt><dd>${rep.logs?.returnedLines ?? rep.logs?.lines?.length ?? '?'}</dd>
          <dt>项目</dt><dd>${escapeHtml(rep.project?.dir || '（未打开）')}</dd>
        </dl>
      `, 'info');
    });
  });
  document.querySelectorAll('.crash-delete').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.crash-history-row');
      if (!confirm('确定删除这个崩溃报告吗？')) return;
      const rr = await window.studio.deleteCrash(row.dataset.id);
      if (rr.ok) $('#btnCrashList').click();
      else alert(`删除失败：${rr.error}`);
    });
  });
});

// ---------------------------------------------------------------------------
// 构建目标（多 target UI）
// ---------------------------------------------------------------------------
async function loadProjectTargets() {
  const selTarget = $('#selBuildTarget');
  const selDevice = $('#selBuildDevice');
  try {
    const r = await window.studio.getProjectTargets();
    if (!r.ok) {
      selTarget.innerHTML = '<option value="">（未打开项目）</option>';
      selDevice.innerHTML = '<option value="">（未打开项目）</option>';
      return;
    }
    // target 下拉
    selTarget.innerHTML = '<option value="">（全部 target）</option>' +
      r.targets.map((t) => `<option value="${escapeAttr(t.key)}">${escapeHtml(t.key)} (${t.style === 'shape' ? 'shape' : 'deviceSource'})</option>`).join('');

    // 设备下拉：根据 target 风格给出不同候选
    const hasShapeStyle = r.targets.some((t) => t.style === 'shape');
    const apiLevel = parseFloat(r.minVersion || '0');
    const candidates = deviceCache.filter((d) => {
      const al = parseFloat(String(d.apiLevel || '0'));
      return !isNaN(al) && al >= apiLevel;
    });
    selDevice.innerHTML = '<option value="">（不指定）</option>' +
      candidates.map((d) => `<option value="${escapeAttr(d.deviceName)}">${escapeHtml(d.deviceName)} (API ${escapeHtml(String(d.apiLevel || '?'))})</option>`).join('');

    $('#buildTargetHint').textContent = hasShapeStyle
      ? `shape 风格项目：请在「目标设备」选设备显示名`
      : `deviceSource 风格项目：构建目标用 target 键名`;
  } catch (e) {
    appendLog({ source: 'HOST', level: 'warn', text: `加载构建目标失败：${e.message}` });
  }
}

// ---------------------------------------------------------------------------
// 项目体检// ---------------------------------------------------------------------------
$('#btnHealthCheck').addEventListener('click', async () => {
  $('#btnHealthCheck').disabled = true;
  $('#healthHint').textContent = '检查中…';
  try {
    const r = await window.studio.healthCheck();
    if (!r.ok && r.error) {
      $('#healthHint').textContent = `体检失败：${r.error}`;
      return;
    }
    renderHealthResult(r);
    $('#healthHint').textContent = r.summary.ok ? '通过' : '发现问题';
  } catch (e) {
    $('#healthHint').textContent = `体检失败：${e.message}`;
  } finally {
    $('#btnHealthCheck').disabled = false;
  }
});

function renderHealthResult(r) {
  $('#healthCard').hidden = false;

  const s = r.summary;
  const sumText = s.ok
    ? `✅ 项目体检通过（app.json ${r.appJson.counts.info} 提示 / 项目检查 ${r.health.counts.ok} 项正常）`
    : `⚠️ 项目体检发现问题：app.json ${r.appJson.counts.error} 错 ${r.appJson.counts.warn} 警；项目 ${r.health.counts.error} 错 ${r.health.counts.warn} 警`;
  $('#healthSummary').textContent = sumText;

  // 项目级检查
  const list = $('#healthList');
  list.innerHTML = '';
  for (const c of r.health.checks) {
    const row = document.createElement('div');
    row.className = 'check-item';
    row.innerHTML = `
      <span class="check-dot ${c.status}"></span>
      <div class="check-body">
        <div class="check-name">${escapeHtml(c.label)}</div>
        <div class="check-detail">${escapeHtml(c.detail || '')}</div>
        ${c.fixHint ? `<div class="check-fix">建议：${escapeHtml(c.fixHint)}</div>` : ''}
      </div>
    `;
    list.appendChild(row);
  }

  // app.json 校验 findings
  const findingsEl = $('#healthFindings');
  const all = [
    ...r.appJson.errors.map((f) => ({ ...f, severity: 'error' })),
    ...r.appJson.warnings.map((f) => ({ ...f, severity: 'warn' })),
    ...r.appJson.infos.map((f) => ({ ...f, severity: 'info' })),
  ];
  if (!all.length) {
    findingsEl.innerHTML = '';
    return;
  }
  findingsEl.innerHTML = `
    <h3 style="margin:18px 0 10px;font-size:15px;font-weight:600">app.json 校验（${all.length} 条）</h3>
    ${all.map((f) => `
      <div class="finding-row ${f.severity}">
        <span class="finding-badge">${escapeHtml(f.rulesId || '')}</span>
        <div class="finding-body">
          <div class="finding-title">${escapeHtml(f.title || '')}</div>
          ${f.message ? `<div class="finding-msg">${escapeHtml(f.message)}</div>` : ''}
          ${f.fix ? `<div class="finding-fix">修复：${escapeHtml(f.fix)}</div>` : ''}
        </div>
      </div>
    `).join('')}
  `;
}

// ---------------------------------------------------------------------------
// 构建
// ---------------------------------------------------------------------------
$('#btnBuild').addEventListener('click', async () => {
  // 优先用设备显示名（v3），其次 target 键名（v2）
  const device = $('#selBuildDevice').value.trim();
  const targetKey = $('#selBuildTarget').value.trim();

  // ★ 修复 dogfooding 问题 5：默认构建会展开所有设备（一个项目出 14 个包）。
  //   这里提示用户：不指定设备时会构建全部设备包，确认后再继续。
  if (!device && !targetKey) {
    const hint = $('#buildTargetHint');
    const proceed = confirm(
      '未指定构建目标。\n\n' +
      '这会把项目展开成「所有支持的设备包」（可能十几个，体积大且安装时要再选一次）。\n\n' +
      '建议先在「目标设备」里选你的手表型号。\n\n' +
      '仍要继续构建全部吗？'
    );
    if (!proceed) {
      if (hint) hint.textContent = '已取消：请先在「目标设备」中选择手表型号';
      return;
    }
  }

  const target = device || targetKey || null;

  $('#btnBuild').disabled = true;
  $('#buildResult').innerHTML = '<span class="hint">构建中…</span>';
  $('#buildDiagnosis').innerHTML = '';
  try {
    const r = await window.studio.build(target);
    if (!r.ok && r.error) {
      $('#buildResult').innerHTML = `<span class="fail">构建异常：${escapeHtml(r.error)}</span>`;
    }
    renderBuildResult(r);
    // 构建成功后刷新直推产物列表
    if (r.ok) await loadPushArtifacts();
  } catch (e) {
    $('#buildResult').innerHTML = `<span class="fail">构建异常：${escapeHtml(e.message)}</span>`;
  } finally {
    $('#btnBuild').disabled = false;
  }
});

if (window.studio.onBuildResult) {
  window.studio.onBuildResult((r) => renderBuildResult(r));
}

function renderBuildResult(r) {
  if (r && r.error && r.ok !== true && r.verdict === undefined) {
    $('#buildResult').innerHTML = `<span class="fail">构建异常：${escapeHtml(r.error)}</span>`;
    return;
  }
  const cls = r.verdict === 'succeeded' ? 'ok' : r.verdict === 'false-success' ? 'false-success' : 'fail';
  const label = r.verdict === 'succeeded' ? '✅ 构建成功'
    : r.verdict === 'false-success' ? '⚠️ 退出码 0 但无产物（判定为失败）'
    : '❌ 构建失败';

  // ★ 新增：记录到最近构建
  try {
    const projName = $('#projStatValue')?.textContent || '—';
    const devSel = document.getElementById('selBuildDevice');
    const tgtSel = document.getElementById('selBuildTarget');
    const tgt = (devSel && devSel.value) || (tgtSel && tgtSel.value) || '';
    addRecentBuild({
      ok: r.verdict === 'succeeded',
      project: projName,
      target: tgt,
      duration: r.durationMs || 0,
    });
  } catch (e) { /* ignore */ }

  $('#buildResult').innerHTML = `
    <div class="${cls}">${label}</div>
    <div class="hint" style="margin-top:6px">
      退出码 ${r.exitCode ?? '未知'} · 产物 ${r.artifacts?.length || 0} 个
      ${r.error ? '<br>' + escapeHtml(r.error) : ''}
      ${r.artifacts?.length ? '<br>' + r.artifacts.map((a) => escapeHtml(a)).join('<br>') : ''}
      ${r.outputTail && !r.ok ? '<br><details><summary>查看失败输出</summary><pre style="white-space:pre-wrap">' + escapeHtml(r.outputTail) + '</pre></details>' : ''}
    </div>
  `;

  // 错误诊断（接入错误知识库）
  const diagEl = $('#buildDiagnosis');
  if (!diagEl) return;
  if (r.ok || !r.diagnosis) {
    diagEl.innerHTML = '';
    return;
  }

  const d = r.diagnosis;
  const hits = d.hits || [];
  if (!hits.length && !d.hint) {
    diagEl.innerHTML = `
      <div class="diagnosis warn">
        <div class="diagnosis-title">未命中已知错误规则</div>
        <div class="diagnosis-explain">${escapeHtml(d.summary || '')}。请查看下方日志获取完整报错。</div>
      </div>
    `;
    return;
  }

  const items = hits.map((h) => `
    <div class="diagnosis-item">
      <div>
        <span class="diagnosis-id">${escapeHtml(h.id)}</span>
        <span class="diagnosis-name">${escapeHtml(h.title)}</span>
      </div>
      ${h.explain ? `<div class="diagnosis-explain">${escapeHtml(h.explain)}</div>` : ''}
      ${h.actions?.length ? `<ul class="diagnosis-actions">${h.actions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ul>` : ''}
      ${h.sourceTag ? `<div class="diagnosis-src">依据：${escapeHtml(h.sourceTag)}</div>` : ''}
    </div>
  `).join('');

  diagEl.innerHTML = `
    <div class="diagnosis">
      <div class="diagnosis-title">🔍 错误诊断（${hits.length} 条）</div>
      ${d.hint ? `<div class="diagnosis-explain" style="margin-bottom:8px">${escapeHtml(d.hint)}</div>` : ''}
      ${items}
    </div>
  `;
}

$('#qaBuild').addEventListener('click', () => { switchView('run'); });

// ---------------------------------------------------------------------------
// 模拟器 dev
// ---------------------------------------------------------------------------
$('#btnDevStart').addEventListener('click', async () => {
  const target = $('#selDevTarget').value.trim() || null;
  if (!target) {
    appendLog({ source: 'HOST', level: 'warn', text: '请先选择 dev 目标设备，避免 zeus 等待交互输入' });
    return;
  }
  $('#btnDevStart').disabled = true;
  try {
    const r = await window.studio.startDev(target);
    if (r.ok) appendLog({ source: 'HOST', level: 'info', text: 'dev 已就绪，正在监听文件变化' });
    else appendLog({ source: 'HOST', level: 'error', text: `dev 启动失败：${r.error || r.reason}` });
  } finally {
    $('#btnDevStart').disabled = false;
  }
});

$('#btnDevStop').addEventListener('click', async () => {
  const r = await window.studio.stopDev();
  appendLog({ source: 'HOST', level: r.ok ? 'info' : 'error', text: r.ok ? 'dev 已停止' : `停止 dev 失败：${r.error || '未知错误'}` });
});

// ---------------------------------------------------------------------------
// 模拟器直推（7650，实验性）
// ---------------------------------------------------------------------------
const pushSteps = [];

async function loadPushArtifacts() {
  const sel = $('#selPushArtifact');
  try {
    const r = await window.studio.listPushArtifacts();
    if (!r.ok || !r.artifacts?.length) {
      sel.innerHTML = '<option value="">（还没有构建产物）</option>';
      return;
    }
    sel.innerHTML = '<option value="">（使用最新的 .zab）</option>' +
      r.artifacts.map((a) => {
        const kb = (a.size / 1024).toFixed(1);
        const time = new Date(a.at).toLocaleTimeString('zh-CN', { hour12: false });
        return `<option value="${escapeAttr(a.path)}">${escapeHtml(a.name)} (${kb}KB · ${time})</option>`;
      }).join('');
  } catch (e) {
    sel.innerHTML = '<option value="">（加载失败）</option>';
  }
}

function renderPushResult(html, cls) {
  const el = $('#simpushResult');
  el.hidden = false;
  el.className = `simpush-result ${cls}`;
  el.innerHTML = html;
}

$('#btnSimProbe').addEventListener('click', async () => {
  $('#btnSimProbe').disabled = true;
  $('#btnSimProbe').textContent = '检测中…';
  try {
    const r = await window.studio.probeSimPush();
    if (r.ok) {
      renderPushResult(
        `✅ 模拟器在线（${r.host}:${r.port}）<div class="detail">socket.io 握手成功，可以直推</div>`,
        'ok');
    } else {
      const layerText = {
        tcp: '端口未监听',
        handshake: '握手失败',
        dependency: '依赖缺失',
      }[r.layer] || '探测失败';
      renderPushResult(
        `❌ ${layerText}<div class="detail">${escapeHtml(r.error || '')}</div>` +
        (r.hint ? `<div class="detail">建议：${escapeHtml(r.hint)}</div>` : ''),
        'fail');
    }
  } finally {
    $('#btnSimProbe').disabled = false;
    $('#btnSimProbe').textContent = '检测连接';
  }
});

$('#btnSimPush').addEventListener('click', async () => {
  const zabPath = $('#selPushArtifact').value || undefined;
  const targetHint = $('#inpPushTarget').value.trim() || undefined;
  const fallback = $('#chkPushFallback').checked;

  $('#btnSimPush').disabled = true;
  $('#btnSimPush').textContent = '推送中…';
  pushSteps.length = 0;
  pushInFlight = true;
  renderPushResult('<span class="hint">准备中…</span>', 'warn');

  const startTime = Date.now();
  try {
    const r = await window.studio.pushToSimulator({ zabPath, targetHint, fallback });
    const ms = Date.now() - startTime;

    if (r.ok) {
      const viaFallback = r.viaFallback;
      // ★ Dogfooding 修复：直推只是"推送预览包"，模拟器不会自动安装/启动。
      //   之前显示"✅ 推送成功"会让开发者误以为已经装好了。
      renderPushResult(
        `${viaFallback ? '⚠️ 已降级安装成功' : '✅ 已发送到模拟器（未确认安装）'} · ${ms}ms` +
        `<div class="detail">` +
        (r.projectName ? `项目：${escapeHtml(r.projectName)}（appId ${r.appid}）<br>` : '') +
        (r.size ? `设备包：${(r.size / 1024).toFixed(1)}KB<br>` : '') +
        (viaFallback ? `直推失败原因：${escapeHtml(r.directError || '')}<br>` : '') +
        `</div>` +
        `<div class="simpush-steps">${pushSteps.map((s) => `<div class="simpush-step"><span class="dot">✓</span><span>${escapeHtml(s)}</span></div>`).join('')}</div>` +
        `<div class="detail" style="margin-top:10px">` +
        `💡 直推只是把预览包发给模拟器，<strong>不保证写入应用列表，也不会自动启动应用</strong>。<br>` +
        `   如果模拟器 <strong>Apps</strong> 面板没有出现该应用，请点击下方「安装到模拟器」走官方 <code>zeus install</code> 流程。` +
        ` <button class="btn small" id="btnPushFormalInstall">用 zeus install 正式安装</button>` +
        `</div>`,
        viaFallback ? 'warn' : 'ok');
      const formalBtn = document.getElementById('btnPushFormalInstall');
      if (formalBtn) {
        formalBtn.addEventListener('click', () => {
          switchView('device');
          const installBtn = document.getElementById('btnInstallToSim');
          if (installBtn) installBtn.scrollIntoView({ block: 'center' });
        });
      }
      appendLog({ source: 'HOST', level: 'info', text: `[直推] 已推送 ${ms}ms（需在模拟器手动打开）` });
    } else {
      renderPushResult(
        `❌ 推送失败 · ${ms}ms` +
        `<div class="detail">${escapeHtml(r.error || '未知错误')}</div>` +
        (r.hint ? `<div class="detail">建议：${escapeHtml(r.hint)}</div>` : '') +
        (r.fallbackError ? `<div class="detail">降级也失败：${escapeHtml(r.fallbackError)}</div>` : ''),
        'fail');
    }
    await loadPushArtifacts();
  } catch (e) {
    renderPushResult(`❌ 执行异常<div class="detail">${escapeHtml(e.message)}</div>`, 'fail');
  } finally {
    pushInFlight = false;
    $('#btnSimPush').disabled = false;
    $('#btnSimPush').textContent = '直推';
  }
});

// 扫描 zab 里的设备包
$('#btnScanZab').addEventListener('click', async () => {
  const btn = $('#btnScanZab');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  try {
    const r = await window.studio.listZabDevices();
    const sel = $('#selInstallDevice');
    if (!r.ok) {
      sel.innerHTML = `<option value="">扫描失败：${escapeHtml(r.error || '')}</option>`;
      return;
    }
    // 汇总所有设备名
    const names = [...new Set((r.packages || []).flatMap((p) => p.deviceNames || []))].sort();
    if (!names.length) {
      sel.innerHTML = `<option value="">（未识别到设备，共 ${r.packages?.length || 0} 个包）</option>`;
      return;
    }
    sel.innerHTML = `<option value="">（自动，共 ${r.packages.length} 个设备包）</option>` +
      names.map((n) => `<option value="${escapeAttr(n)}">${escapeHtml(n)}</option>`).join('');
    appendLog({ source: 'HOST', level: 'info', text: `[安装] 扫描到 ${r.packages.length} 个设备包，${names.length} 款设备` });
  } finally {
    btn.disabled = false;
    btn.textContent = '扫描设备';
  }
});

// 正式安装到模拟器
$('#btnInstallToSim').addEventListener('click', async () => {
  const btn = $('#btnInstallToSim');
  const deviceName = $('#selInstallDevice').value || undefined;
  btn.disabled = true;
  btn.textContent = '安装中…';
  const box = $('#installResult');
  box.hidden = false;
  box.innerHTML = '<div class="result-card info">正在调用 zeus install…</div>';
  try {
    const r = await window.studio.installToSimulator({ deviceName });
    if (r.ok) {
      box.innerHTML = `<div class="result-card ok">✅ 安装成功<div class="detail">${escapeHtml((r.output || '').split('\n').filter(Boolean).slice(-2).join('\n'))}</div></div>`;
      appendLog({ source: 'HOST', level: 'info', text: '[安装] 已安装到模拟器' });
    } else if (r.needDevice) {
      // 需要选设备 → 自动填充下拉
      const sel = $('#selInstallDevice');
      sel.innerHTML = '<option value="">（请选择设备）</option>' +
        (r.devices || []).map((n) => `<option value="${escapeAttr(n)}">${escapeHtml(n)}</option>`).join('');
      box.innerHTML = `<div class="result-card warn">⚠️ 这个安装包含 ${r.devices?.length || 0} 款设备的包，请先在上方选择目标设备</div>`;
    } else {
      box.innerHTML = `<div class="result-card fail">❌ 安装失败<div class="detail">${escapeHtml(r.error || '')}</div></div>`;
    }
  } catch (e) {
    box.innerHTML = `<div class="result-card fail">❌ 异常：${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '安装到模拟器';
  }
});

// 模拟器截图
$('#btnSimShot').addEventListener('click', async () => {
  const btn = $('#btnSimShot');
  btn.disabled = true;
  btn.textContent = '截图中…';
  const box = $('#simshotPreview');
  try {
    const r = await window.studio.captureSimulatorScreenshot();
    if (r.ok && r.dataUrl) {
      box.innerHTML = `<img src="${r.dataUrl}" alt="模拟器画面" />`;
      appendLog({ source: 'HOST', level: 'info', text: `[截图] 已抓取模拟器画面（${(r.size / 1024).toFixed(1)}KB）` });
    } else {
      box.innerHTML = `<div class="simshot-empty">截图失败：${escapeHtml(r.error || '未知错误')}</div>`;
    }
  } catch (e) {
    box.innerHTML = `<div class="simshot-empty">截图异常：${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '截图';
  }
});

// 直推进度推送
let pushInFlight = false;
if (window.studio.onSimPushProgress) {
  window.studio.onSimPushProgress(({ stage, detail }) => {
    const text = `${stage}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    pushSteps.push(text);
    // 只在推送进行中更新 UI，完成后由最终结果接管
    if (!pushInFlight) return;
    const el = $('#simpushResult');
    if (!el.hidden) {
      el.className = 'simpush-result warn';
      el.innerHTML = `<span class="hint">推送中…</span><div class="simpush-steps">${
        pushSteps.map((s) => `<div class="simpush-step"><span class="dot">·</span><span>${escapeHtml(s)}</span></div>`).join('')
      }</div>`;
    }
  });
}

// ---------------------------------------------------------------------------
// 真机预览 + 二维码渲染
// ---------------------------------------------------------------------------
$('#btnPreview').addEventListener('click', async () => {
  const host = $('#inpHost').value.trim();
  const target = $('#inpDevName').value.trim() || null;
  if (!host) { appendLog({ source: 'HOST', level: 'error', text: '请填写本机 LAN IP' }); return; }

  $('#btnPreview').disabled = true;
  try {
    const r = await window.studio.startPreview({ host, target });
    if (r.ok) {
      await renderQr(r.zpkd1Url);
      $('#qrArea').hidden = false;
      $('#qrInfo').innerHTML = `
        <div><strong>扫码链接</strong></div>
        <div style="margin:6px 0">${escapeHtml(r.zpkd1Url)}</div>
        <div class="hint">用手机 Zepp App「开发者模式 → 扫一扫」扫描</div>
      `;
      appendLog({ source: 'HOST', level: 'info', text: `预览就绪：${r.localUrl}` });
    } else {
      appendLog({ source: 'HOST', level: 'error', text: `预览启动失败：${r.error || r.reason}` });
    }
  } finally {
    $('#btnPreview').disabled = false;
  }
});

$('#btnPreviewStop').addEventListener('click', async () => {
  const r = await window.studio.stopPreview();
  $('#qrArea').hidden = true;
  appendLog({ source: 'HOST', level: 'info', text: `预览已停止，清理 ${r.removed?.length || 0} 个残留文件` });
});

/** 用原生 canvas 画 QR（内嵌极简 QR 编码器，避免外部依赖与 CSP 问题） */
async function renderQr(text) {
  // 请求主进程用 qrcode 生成 dataURL（主进程有 node 环境）
  const dataUrl = await window.studio.makeQrDataUrl(text, 320);
  const canvas = $('#qrCanvas');
  const ctx = canvas.getContext('2d');
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = dataUrl;
  });
  canvas.width = 320;
  canvas.height = 320;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, 0, 0, 320, 320);
}

$('#qaPreview').addEventListener('click', () => switchView('run'));

// ---------------------------------------------------------------------------
// 模拟器管理
// ---------------------------------------------------------------------------
$('#btnSimLaunch').addEventListener('click', async () => {
  $('#btnSimLaunch').disabled = true;
  appendLog({ source: 'HOST', level: 'info', text: '正在启动模拟器…' });
  try {
    const r = await window.studio.launchSimulator();
    if (r.ok) {
      appendLog({ source: 'HOST', level: 'info', text: r.online ? '模拟器已启动，7650 已监听' : `模拟器已启动但端口未就绪：${r.warning || ''}` });
      await loadDevices();
    } else {
      appendLog({ source: 'HOST', level: 'error', text: `启动失败：${r.error}` });
    }
  } finally {
    $('#btnSimLaunch').disabled = false;
  }
});

$('#btnSimRefresh').addEventListener('click', async () => {
  const r = await window.studio.simStatus();
  renderSimInfo(r);
  await loadDevices();
  appendLog({ source: 'HOST', level: 'info', text: `模拟器状态：${r.online ? '在线' : '离线'}` });
});

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
(async function init() {
  // 主题要最先应用，避免白屏闪烁
  await initTheme();

  try {
    const v = await window.studio.appVersion();
    $('#navVersion').textContent = `v${v.version} · Electron ${v.electron}`;
  } catch (e) { /* ignore */ }

  // 拉取本次会话已产生的日志（主进程启动日志）
  await reloadLogs();

  await loadDevices();
  await loadTemplates();
  await loadPermissionOptions();
  renderRecentProjects();
  renderRecentBuilds();
  // 启动时恢复最近一次打开的项目；失败时保留最近项目列表供用户重试。
  const recent = loadRecent(RECENT_KEY);
  let restored = false;
  try {
    // 页面刷新时主进程仍保留当前项目；先恢复它，再回退到 localStorage。
    const current = await window.studio.getCurrentProject();
    if (current.ok) {
      showCurrentProject(current);
      await loadProjectTargets();
      await loadPushArtifacts();
      restored = true;
    }
  } catch (e) { /* 不阻塞启动 */ }
  if (!restored && recent.length && recent[0].dir) {
    try {
      const rr = await window.studio.openProject(recent[0].dir);
      if (rr.ok) {
        showCurrentProject(rr);
        await loadProjectTargets();
        await loadPushArtifacts();
      }
    } catch (e) { /* 不阻塞启动 */ }
  }
  await runEnvCheck();
})();
