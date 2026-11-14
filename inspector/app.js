import {decode, usageOf, formatNumber as num, formatMs as ms, formatBytes as bytes} from './model.js';
import {makeDemoLog} from './sample.js';

const $ = selector => document.querySelector(selector);
const state = {sessions: [], issues: [], sessionId: null, stepId: null, tab: 'code', query: '', errorsOnly: false, fullHistory: false, worker: null, count: 0, fetchController: null, library: {files: [], loading: true, error: '', directory: '.logs', selected: null, query: ''}};
const statusLabels = {done: '已完成', error: '有错误', cancelled: '已中断', partial: '记录未完成'};
const session = () => state.sessions.find(item => item.id === state.sessionId);
const selectedStep = () => session()?.steps.find(item => item.id === state.stepId);
const text = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '未记录';

function el(tag, attributes = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'hidden') node.hidden = value;
    else node.setAttribute(key, value);
  }
  for (const child of Array.isArray(children) ? children : [children]) if (child !== null && child !== undefined) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}
const button = (label, onClick, className = 'button quiet', attrs = {}) => el('button', {type: 'button', class: className, onclick: onClick, ...attrs}, label);
const badge = (label, tone = '') => el('span', {class: `badge ${tone}`, text: label});
const empty = (title, detail) => el('div', {class: 'inline-empty'}, [el('strong', {text: title}), el('p', {text: detail})]);
function toast(message) {
  $('#toast').textContent = message; $('#toast').hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { $('#toast').hidden = true; }, 2600);
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast('已复制'); }
  catch { toast('浏览器未允许复制，请选中文本复制'); }
}
function download(value, filename, type = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([value], {type}));
  const a = el('a', {href: url, download: filename}); a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function lazyDetails(label, create, attrs = {}) {
  const details = el('details', {class: 'disclosure', ...attrs}, el('summary', {}, label));
  let rendered = false;
  const populate = () => { if (!rendered && details.open) { rendered = true; details.append(create()); } };
  details.addEventListener('toggle', populate);
  if (attrs.open !== undefined) { details.open = true; populate(); }
  return details;
}
function codeView(source, language = 'json', filename = 'payload.json') {
  const actions = el('div', {class: 'code-actions'});
  const code = el('code');
  // A tiny display-only highlighter. Log strings are always text nodes, never HTML.
  const pattern = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|await|async|return|for|of|if|else|throw|new|try|catch|function|true|false|null|undefined)\b|\b\d+(?:\.\d+)?\b/g;
  let offset = 0;
  // Very large raw histories remain readable without generating thousands of spans.
  if (source.length <= 180000) {
    for (const match of source.matchAll(pattern)) {
      code.append(document.createTextNode(source.slice(offset, match.index)));
      const value = match[0];
      const kind = value.startsWith('//') || value.startsWith('/*') ? 'comment' : /^["'`]/.test(value) ? 'string' : /^\d/.test(value) ? 'number' : 'keyword';
      code.append(el('span', {class: `syntax-${kind}`, text: value}));
      offset = match.index + value.length;
    }
    code.append(document.createTextNode(source.slice(offset)));
  } else code.textContent = source;
  const lines = source.split('\n').length;
  const scroll = el('div', {class: 'code-scroll', tabindex: '0', 'aria-label': `${language} 内容`}, [el('pre', {class: 'line-numbers', 'aria-hidden': 'true', text: Array.from({length: lines}, (_, i) => i + 1).join('\n')}), el('pre', {}, code)]);
  const wrap = button('换行', () => { const on = scroll.classList.toggle('wrap'); wrap.setAttribute('aria-pressed', String(on)); }, 'button compact quiet', {'aria-pressed': 'false'});
  actions.append(el('span', {class: 'code-language', text: `${language} · ${num(lines)} 行`}), wrap, button('复制', () => copy(source), 'button compact quiet'), button('下载', () => download(source, filename), 'button compact quiet'));
  return el('div', {class: 'code-view'}, [actions, scroll]);
}
function jsonView(value, filename) { return codeView(text(value), 'json', filename); }
function payloadDetails(label, value, filename) { return lazyDetails(label, () => jsonView(decode(value), filename)); }
function keyValues(items) {
  return el('dl', {class: 'key-values'}, items.flatMap(([key, value]) => [el('dt', {text: key}), el('dd', {text: value})]));
}

function renderEmpty() {
  const landing = el('section', {class: 'landing'}, [
    el('div', {class: 'landing-kicker', text: '从一次执行，看到每一个决定'}),
    el('h1', {}, ['打开日志。', el('br'), el('span', {class: 'muted', text: '展开 Agent 的执行过程。'})]),
    el('p', {class: 'landing-copy', text: '从左侧日志列表选择一次运行，或拖入其他 JSONL。查看模型写的 JavaScript、设备调用与 token 消耗。'}),
    button([el('span', {class: 'upload-icon', 'aria-hidden': 'true', text: '↑'}), el('strong', {text: '拖入 JSONL 日志，或点击选择'}), el('span', {text: '支持多个文件 · JSONL / NDJSON'})], () => $('#files').click(), 'drop-zone'),
    el('div', {class: 'landing-footer'}, [el('span', {text: '文件只在浏览器内存中处理，不上传、不持久保存。'}), button('先看看示例 →', loadSample, 'button text-button')]),
    el('div', {class: 'landing-features'}, [feature('01', '模型与消耗', '完整上下文、推理、答案，以及每次请求的 token 和耗时。'), feature('02', '脚本与编排', '查看实际执行的 PTC 源码、print 输出、state 和工具结果。'), feature('03', '设备与证据', '逐条跟踪 RPC 参数、完整响应、UI 节点与失败原因。')]),
    el('p', {class: 'landing-hint'}, ['通过 ', el('code', {text: 'gui-use-agent --log-file PATH run …'}), ' 生成详细日志。日志可能包含私人消息，请谨慎分享。']),
  ]);
  $('#app').replaceChildren(el('div', {class: 'app-layout'}, [el('aside', {class: 'sidebar'}, renderLibrary()), landing]));
}
function feature(index, title, description) { return el('div', {}, [el('span', {class: 'feature-index', text: index}), el('h2', {text: title}), el('p', {text: description})]); }

function renderLibrary() {
  const library = state.library;
  const search = el('input', {class: 'search-input', type: 'search', value: library.query, placeholder: '筛选日志文件…', 'aria-label': '筛选日志文件'});
  const list = el('div', {class: 'log-file-list'});
  const update = () => {
    const files = library.files.filter(file => file.name.toLowerCase().includes(library.query.toLowerCase()));
    list.replaceChildren(...files.map(file => button([
      el('strong', {class: 'log-file-name', text: file.name}),
      el('span', {class: 'log-file-meta', text: `${bytes(file.size)} · ${new Date(file.modified).toLocaleString('zh-CN', {hour12: false})}`}),
    ], () => openLibraryFile(file.name), `log-file-button ${library.selected === file.name ? 'active' : ''}`, {title: file.name, 'aria-label': `打开日志 ${file.name}`, 'aria-current': String(library.selected === file.name)})));
    if (!files.length) list.append(el('p', {class: 'library-note', text: library.query ? '没有匹配文件。' : '目录中还没有 .jsonl / .log 文件。'}));
  };
  search.addEventListener('input', () => { library.query = search.value; update(); });
  update();
  return el('section', {id: 'file-library', class: 'file-library'}, [
    el('div', {class: 'sidebar-heading'}, [el('strong', {text: '日志文件'}), button(library.loading ? '刷新中…' : '刷新', refreshLibrary, 'button compact quiet', {'aria-label': '刷新日志列表', ...(library.loading ? {disabled: ''} : {})})]),
    el('div', {class: 'library-directory'}, [el('code', {text: library.directory}), badge(num(library.files.length))]),
    ...(library.error ? [el('p', {class: 'library-note warning', text: library.error})] : [search, list]),
  ]);
}
function updateLibrary() {
  const library = $('#file-library');
  if (library) library.replaceWith(renderLibrary());
}
async function refreshLibrary() {
  state.library.loading = true; state.library.error = ''; updateLibrary();
  try {
    const response = await fetch('/api/logs', {cache: 'no-store'});
    if (!response.ok) throw new Error('无法读取列表。请使用 just inspector 启动本地日志服务；仍可手动导入文件。');
    const body = await response.json();
    if (!Array.isArray(body.files)) throw new Error('日志列表格式不正确。');
    state.library.files = body.files;
    state.library.directory = body.directory || '.logs';
  } catch (error) { state.library.error = error.message; }
  finally { state.library.loading = false; updateLibrary(); }
}
async function openLibraryFile(name) {
  state.fetchController?.abort(); state.worker?.terminate(); state.worker = null;
  const controller = new AbortController(); state.fetchController = controller;
  $('#loading').hidden = false; $('#loading-label').textContent = `正在读取 ${name}…`; $('#notice').hidden = true;
  try {
    const response = await fetch(`/api/log?name=${encodeURIComponent(name)}`, {cache: 'no-store', signal: controller.signal});
    if (!response.ok) throw new Error('日志已被删除或无法读取，请刷新文件列表。');
    const blob = await response.blob();
    if (state.fetchController !== controller) return;
    state.fetchController = null;
    loadFiles([new File([blob], name)], {libraryName: name});
  } catch (error) {
    if (state.fetchController !== controller) return;
    state.fetchController = null; $('#loading').hidden = true;
    if (error.name !== 'AbortError') { $('#notice').hidden = false; $('#notice').textContent = error.message; }
  }
}

function render({resetNav = false} = {}) {
  if (!state.sessions.length) { renderEmpty(); return; }
  const previousList = $('#step-list');
  const scrollTop = resetNav ? 0 : previousList?.scrollTop ?? 0;
  const scrollLeft = resetNav ? 0 : previousList?.scrollLeft ?? 0;
  const focusedTab = document.activeElement?.getAttribute('role') === 'tab' ? document.activeElement.id : null;
  const current = session();
  const sidebar = el('aside', {class: 'sidebar'}, [
    renderLibrary(),
    el('div', {class: 'sidebar-heading'}, [el('strong', {text: '运行记录'}), badge(num(state.sessions.length))]),
    el('div', {class: 'session-list'}, state.sessions.map(item => button([
      el('div', {class: 'session-row'}, [el('span', {class: `status-dot ${item.status}`}), el('span', {class: 'session-model', text: item.model || '本地会话'}), el('span', {class: 'session-time', text: firstTime(item)})]),
      el('strong', {class: 'session-title', text: item.title}),
      el('div', {class: 'session-meta', text: `${num(item.usage.total)} tokens · ${item.steps.length} steps`}),
      el('div', {class: 'session-file', text: item.source, title: item.source}),
    ], () => selectSession(item.id), `session-button ${item.id === current.id ? 'active' : ''}`, {'aria-current': item.id === current.id ? 'true' : 'false'}))),
    el('div', {class: 'sidebar-bottom'}, [el('p', {text: `${num(state.count)} 条事件 · ${state.sessions.length} 个会话`}), ...(state.issues.length ? [button(`查看 ${state.issues.length} 行解析警告`, showIssues, 'button warning-button')] : []), button('清空本次导入', clear, 'button quiet')]),
  ]);
  const workspace = el('section', {class: 'workspace'}, [renderOverview(current), renderTrace(current)]);
  $('#app').replaceChildren(el('div', {class: 'app-layout'}, [sidebar, workspace]));
  const nextList = $('#step-list');
  if (nextList) { nextList.scrollTop = scrollTop; nextList.scrollLeft = scrollLeft; }
  if (focusedTab) document.getElementById(focusedTab)?.focus({preventScroll: true});
}
function firstTime(current) {
  const timestamp = current.events.find(event => event.time !== null)?.time;
  return timestamp === undefined ? '无时间戳' : new Date(timestamp).toLocaleTimeString('zh-CN', {hour12: false});
}
function selectSession(id) {
  state.sessionId = id; state.stepId = session()?.steps[0]?.id;
  state.query = ''; state.errorsOnly = false; state.tab = selectedStep()?.scripts.length ? 'code' : 'model'; render({resetNav: true});
}
function selectStep(id) {
  state.stepId = id;
  if (state.tab === 'code' && !selectedStep().scripts.length) state.tab = 'model';
  render();
}
function metric(label, value, note) { return el('div', {class: 'metric'}, [el('span', {class: 'metric-label', text: label}), el('strong', {text: value}), el('span', {class: 'metric-note', text: note})]); }
function renderOverview(current) {
  const cache = current.cacheInput > 0 && current.cacheTokens !== null ? `${(current.cacheTokens / current.cacheInput * 100).toFixed(1)}%` : '—';
  const partial = current.usageCount !== current.llmCount;
  const heading = el('div', {class: 'run-heading'}, [el('div', {}, [el('div', {class: 'eyebrow', text: '执行概览'}), el('h1', {text: current.title}), el('div', {class: 'run-meta'}, [badge(statusLabels[current.status], current.status), el('span', {text: current.model || '未记录模型'}), el('span', {text: `Session ${current.sessionId}`})])]), button('导出统计', () => exportSummary(current), 'button secondary')]);
  const stats = el('div', {class: 'metrics'}, [metric('总 token 消耗', num(current.usage.total), partial ? `${current.usageCount} / ${current.llmCount} 次请求提供用量` : `${num(current.usage.output)} 输出 tokens`), metric('已知输入缓存命中', cache, `${num(current.cacheTokens)} / ${num(current.cacheInput)} tokens · ${current.cacheCount} 次请求`), metric('模型请求', num(current.llmCount), `${current.steps.length} Steps · ${current.ptcCount} 次 PTC`), metric('RPC 调用', num(current.rpcCount), `${current.rpcErrors} 次失败 / 中断 · ${current.ptcErrors} 次 PTC 失败`), metric('总耗时', ms(current.elapsedMs), `LLM ${ms(current.llmMs)} · PTC ${ms(current.ptcMs)}`)]);
  const charts = el('div', {class: 'charts'}, [renderTokenChart(current), renderTimingChart(current)]);
  const overview = el('section', {class: 'overview'}, [heading, stats, ...(partial ? [el('p', {class: 'subtle-warning', text: '部分请求缺少 usage。下方是已报告用量的合计，未报告部分不按零计算。'})] : []), charts]);
  if (current.answer) overview.append(lazyDetails('最终回答', () => el('div', {class: 'prose answer', text: current.answer})));
  if (current.tasks.length) overview.append(lazyDetails(`PTC 任务 · ${current.tasks.length} 个（按 task_id 关联）`, () => {
    const body = el('div', {}, [el('p', {class: 'muted small', text: `模型工具调用：${Object.entries(current.controlCalls).map(([name, count]) => `${name} × ${count}`).join(' · ')}。任务结束日志可能没有 Step 作用域，通过 task_id 关联回提交位置。`})]);
    for (const task of current.tasks) {
      const step = current.steps.find(step => step.id === task.stepId);
      body.append(el('div', {class: 'section-heading'}, [el('code', {text: task.id}), badge(task.status, task.status === 'completed' ? 'done' : ['failed', 'cancelled'].includes(task.status) ? 'error' : 'partial'), el('span', {class: 'muted small', text: ms(task.elapsedMs)}), ...(step ? [button(`打开 Step ${step.step ?? '本地'}`, () => { state.tab = 'code'; selectStep(step.id); }, 'button compact secondary')] : [])]));
      if (task.report) body.append(payloadDetails(`${task.id} · 完整执行报告`, task.report));
    }
    return body;
  }));
  overview.append(lazyDetails(`全部会话事件 · ${num(current.events.length)} 条`, () => renderEvents(current.events)));
  const reduction = current.rawBytes > 0 && current.resultBytes !== null ? `${((1 - current.resultBytes / current.rawBytes) * 100).toFixed(2)}%` : '—';
  overview.append(el('p', {class: 'overview-footnote', text: `原始 RPC ${bytes(current.rawBytes)} → 工具结果 ${bytes(current.resultBytes)}，字节减少 ${reduction}。不是 token 或费用节省率。缓存 token 已计入输入；PTC 耗时包含 RPC，不重复相加。`}));
  return overview;
}
function renderTokenChart(current) {
  const known = current.steps.map(step => step.usage.total).filter(value => value !== null);
  const peak = known.length ? known.reduce((highest, value) => Math.max(highest, value), 0) : null;
  const max = Math.max(1, peak ?? 0);
  const plot = el('div', {class: 'token-plot'});
  for (const step of current.steps) {
    const usage = step.usage;
    const input = usage.input ?? 0, cached = Math.min(input, usage.cached ?? 0), output = usage.output ?? 0;
    const stack = el('span', {class: 'bar-stack'});
    for (const [kind, value] of [['output', output], ['uncached', input - cached], ['cached', cached]]) {
      if (!value) continue;
      const segment = el('span', {class: `bar-segment ${kind}`}); segment.style.height = `${value / max * 100}%`; stack.append(segment);
    }
    if (usage.total === null || (!input && !output && usage.total > 0)) stack.append(el('span', {class: 'bar-unknown', text: '—'}));
    const label = step.step ?? '·';
    plot.append(button([stack, el('span', {class: `bar-label ${step.errors.length ? 'has-error' : ''}`, text: label})], () => selectStep(step.id), `chart-bar ${step.id === state.stepId ? 'selected' : ''}`, {title: `Step ${label} · ${num(usage.total)} tokens\n输入 ${num(usage.input)} / 缓存 ${num(usage.cached)} / 输出 ${num(usage.output)}`, 'aria-label': `选择 Step ${label}，${num(usage.total)} tokens`}));
  }
  return el('div', {class: 'chart-panel'}, [el('div', {class: 'chart-heading'}, [el('h2', {text: '每个 Step 的 token'}), el('span', {class: 'muted small', text: `峰值 ${num(peak)}`})]), el('div', {class: 'chart-scroll'}, plot), el('div', {class: 'legend'}, [legend('cached', '缓存输入'), legend('uncached', '未命中 / 未分类输入'), legend('output', '输出'), el('span', {class: 'legend-hint', text: '点击查看 Step'})])]);
}
function legend(kind, label) { return el('span', {}, [el('i', {class: `legend-dot ${kind}`, 'aria-hidden': 'true'}), label]); }
function renderTimingChart(current) {
  const rows = [['LLM 请求', current.llmMs, 'cached'], ['PTC 执行', current.ptcMs, 'uncached']];
  const max = Math.max(1, ...rows.map(([, value]) => value ?? 0));
  const chart = el('div', {class: 'chart-panel timing-panel'}, [el('div', {class: 'chart-heading'}, [el('h2', {text: '时间花在哪里'}), el('span', {class: 'muted small', text: '各自累计 · 可重叠'})])]);
  for (const [label, value, kind] of rows) {
    const fill = el('span', {class: `time-fill ${kind}`}); fill.style.width = `${(value ?? 0) / max * 100}%`;
    chart.append(el('div', {class: 'time-row'}, [el('span', {text: label}), el('div', {class: 'time-track'}, fill), el('strong', {text: ms(value)})]));
  }
  chart.append(el('div', {class: 'timing-bottom'}, [el('span', {text: `${current.rpcErrors} 次 RPC 失败 / 中断`}), el('span', {text: '后台 PTC 可与模型请求重叠，不能相加为总耗时'})]));
  return chart;
}
function filteredSteps(current) {
  const query = state.query.trim().toLowerCase();
  return current.steps.filter(step => (!state.errorsOnly || step.errors.length) && (!query || `${step.step} ${step.turn} ${step.label} ${step.methods.join(' ')} ${step.scripts.map(script => script.source?.fields.code ?? '').join(' ')} ${step.errors.map(event => text(event.fields.error)).join(' ')}`.toLowerCase().includes(query)));
}
function renderTrace(current) {
  const query = el('input', {class: 'search-input', type: 'search', placeholder: '搜索 Step、方法、脚本…', value: state.query, 'aria-label': '搜索执行步骤'});
  let timer;
  query.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.query = query.value; refreshStepList(); }, 150); });
  const errorToggle = button('仅错误', () => { state.errorsOnly = !state.errorsOnly; errorToggle.setAttribute('aria-pressed', String(state.errorsOnly)); refreshStepList(); }, 'button compact toggle', {'aria-pressed': String(state.errorsOnly)});
  const stepNav = el('nav', {class: 'step-navigation', 'aria-label': '执行步骤'}, [el('div', {class: 'step-nav-header'}, [el('strong', {text: '执行步骤'}), errorToggle]), query, el('div', {id: 'step-list', class: 'step-list'}, stepButtons(current))]);
  return el('section', {class: 'trace'}, [stepNav, renderDetail(current)]);
}
function refreshStepList() { $('#step-list')?.replaceChildren(...stepButtons(session())); }
function stepButtons(current) {
  const steps = filteredSteps(current);
  if (!steps.length) return [empty('没有匹配步骤', '试试其他关键词，或关闭错误筛选。')];
  let previousTurn = Symbol();
  return steps.flatMap(step => {
    const nodes = [];
    if (step.turn !== previousTurn) { nodes.push(el('div', {class: 'turn-label', text: step.turn === null ? '本地执行 / 无 Step 作用域' : `Turn ${step.turn}`})); previousTurn = step.turn; }
    nodes.push(button([el('div', {class: 'step-row'}, [el('span', {class: `step-number ${step.status}`, text: step.step ?? '·'}), el('strong', {text: step.label}), el('span', {class: `step-status ${step.status}`, text: step.status === 'error' ? '!' : step.status === 'cancelled' ? '■' : step.status === 'partial' ? '…' : '✓', title: statusLabels[step.status]})]), el('div', {class: 'step-methods', text: step.methods.join(' · ') || (step.finishReason === 'stop' ? '返回模型答案' : '等待 / 调用模型')}), el('div', {class: 'step-stats'}, [el('span', {text: `${num(step.usage.total)} tok`}), el('span', {text: ms(step.elapsedMs)}), el('span', {text: `${step.rpcs.length} RPC`})])], () => selectStep(step.id), `step-button ${step.id === state.stepId ? 'active' : ''}`, {'aria-current': step.id === state.stepId ? 'step' : 'false'}));
    return nodes;
  });
}
function renderDetail(current) {
  const step = selectedStep();
  if (!step) return el('section', {class: 'detail'}, [empty('没有 Step 记录', '可以在事件页查看连接日志。'), renderEvents(current.events)]);
  const tabs = [['code', 'PTC 脚本', step.scripts.length], ['model', '模型', step.llms.length], ['rpc', 'RPC', step.rpcs.length], ['events', '事件', step.events.length]];
  const detail = el('section', {class: 'detail'}, [el('div', {class: 'detail-heading'}, [el('div', {}, [el('span', {class: 'eyebrow', text: step.turn === null ? '本地执行' : `Turn ${step.turn}`}), el('h2', {text: step.step === null ? '执行记录' : `Step ${step.step}`})]), el('div', {class: 'detail-heading-meta'}, [badge(statusLabels[step.status], step.status), el('span', {text: ms(step.elapsedMs)})])]), el('div', {class: 'tabs', role: 'tablist', 'aria-label': 'Step 详情'}, tabs.map(([id, label, count], index) => {
    const tab = button([label, el('span', {text: count})], () => { state.tab = id; render(); }, `tab ${state.tab === id ? 'active' : ''}`, {role: 'tab', tabindex: state.tab === id ? '0' : '-1', 'aria-selected': String(state.tab === id), id: `tab-${id}`, 'aria-controls': 'detail-content'});
    tab.addEventListener('keydown', event => {
      const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
      if (next !== null) { event.preventDefault(); state.tab = tabs[next][0]; render(); document.getElementById(`tab-${state.tab}`)?.focus({preventScroll: true}); }
    });
    return tab;
  }))]);
  const content = el('div', {class: 'detail-content', id: 'detail-content', role: 'tabpanel', 'aria-labelledby': `tab-${state.tab}`});
  if (state.tab === 'code') renderScripts(step, content);
  if (state.tab === 'model') renderModel(current, step, content);
  if (state.tab === 'rpc') renderRpc(step, content);
  if (state.tab === 'events') content.append(renderEvents(step.events));
  detail.append(content); return detail;
}
function renderScripts(step, content) {
  if (!step.scripts.length) { content.append(empty('这个 Step 没有执行脚本', '最终回答不调用工具。若日志缺少 ptc.code，Inspector 不会猜测原始脚本。')); return; }
  step.scripts.forEach((script, index) => {
    const report = decode(script.result?.fields.report);
    content.append(el('div', {class: 'section-heading'}, [el('h3', {text: `android_code${step.scripts.length > 1 ? ` · ${index + 1}` : ''}`}), badge(report?.ok === false ? '执行失败' : report?.ok === true ? '执行成功' : '未记录结果', report?.ok === false ? 'error' : report?.ok === true ? 'done' : 'partial')]));
    if (typeof script.source?.fields.code === 'string') content.append(codeView(script.source.fields.code, 'javascript', `turn-${step.turn ?? 'local'}-step-${step.step ?? 'exec'}-${index + 1}.js`));
    else content.append(empty('没有记录源码', '请使用 --log-file 生成含 ptc.code 的详细日志。'));
    if (script.moduleBundle) content.append(lazyDetails(`固定模块包 · ${script.moduleBundle.slice(0, 12)}`, () => {
      const body = el('div', {}, [el('p', {class:'muted small', text:`Bundle SHA-256：${script.moduleBundle}。源码取自执行日志，不读取当前磁盘上的同名文件。`})]);
      if (Array.isArray(report?.modules)) body.append(jsonView(report.modules));
      if (script.moduleSources && typeof script.moduleSources === 'object') {
        for (const [name, source] of Object.entries(script.moduleSources)) {
          if (typeof source?.code === 'string') body.append(lazyDetails(name, () => codeView(source.code, 'javascript', name.replaceAll('/', '-'))));
        }
      } else body.append(el('p', {class:'muted', text:'此日志缺少对应模块源码，无法重建依赖。'}));
      return body;
    }));
    if (report?.execution_mode === 'offline_fixture') content.append(el('p', {class:'subtle-warning', text:'离线 fixture 测试：这些 RPC 响应来自模拟数据，不是真实设备成功证据。'}));
    if (report?.error) content.append(el('div', {class: 'error-message', text: report.error}));
    if (script.completed) content.append(keyValues([['执行耗时', ms(script.completed.fields.elapsed_ms)], ['RPC 次数', num(script.completed.fields.rpc_calls)], ['原始响应', bytes(script.completed.fields.raw_bytes)], ['模型可见', bytes(script.completed.fields.result_bytes)]]));
    if (report && typeof report === 'object') {
      content.append(el('h3', {class: 'section-label', text: '返回值'}), jsonView(report.result));
      if (Array.isArray(report.output) && report.output.length) content.append(el('h3', {class: 'section-label', text: 'print / console.log'}), el('pre', {class: 'print-output', text: report.output.join('\n')}));
      if (report.truncated) content.append(el('p', {class: 'subtle-warning', text: '此执行的输出已由运行时裁剪，日志无法补回被丢弃的输出。'}));
      if (Array.isArray(report.artifacts) && report.artifacts.length) content.append(el('p', {class: 'muted', text: `私有 artifacts：${report.artifacts.join('、')}。JSONL 不包含图片像素。`}));
    }
    if (script.source) content.append(payloadDetails('执行前 state', script.source.fields.state));
    if (script.result) content.append(payloadDetails('提交后 state', script.result.fields.state), payloadDetails('完整 PTC 报告', script.result.fields.report));
  });
  for (const tool of step.tools) {
    if (tool.request) content.append(payloadDetails('模型生成的原始工具调用', tool.request.fields.call));
    if (tool.response) content.append(payloadDetails('实际回传模型的工具结果', tool.response.fields.body));
  }
}
function newMessages(current, step, messages) {
  if (state.fullHistory) return messages;
  const previous = current.steps.slice(0, current.steps.indexOf(step)).flatMap(item => item.llms).findLast(llm => llm.request);
  const before = decode(previous?.request?.fields.body)?.messages;
  if (!Array.isArray(before)) return messages;
  let common = 0;
  while (common < before.length && common < messages.length && JSON.stringify(before[common]) === JSON.stringify(messages[common])) common++;
  return messages.slice(common);
}
function renderModel(current, step, content) {
  if (!step.llms.length) { content.append(empty('没有模型请求', '本地 exec 命令直接执行脚本，不调用模型。')); return; }
  const toggle = button(state.fullHistory ? '正在显示完整历史' : '仅显示本次新增消息', () => { state.fullHistory = !state.fullHistory; render(); }, 'button secondary compact', {'aria-pressed': String(state.fullHistory)});
  content.append(el('div', {class: 'section-heading'}, [el('h3', {text: '请求与响应'}), toggle]));
  step.llms.forEach(llm => {
    const usage = usageOf(llm.terminal?.type === 'llm.completed' ? llm.terminal : llm.response);
    const request = decode(llm.request?.fields.body), response = decode(llm.response?.fields.body);
    content.append(keyValues([['请求耗时', ms(llm.terminal?.fields.elapsed_ms)], ['输入 tokens', num(usage.input)], ['缓存命中', num(usage.cached)], ['输出 tokens', num(usage.output)], ['HTTP 状态', llm.response?.fields.status ?? '未记录'], ['结束原因', llm.terminal?.fields.finish_reason ?? llm.terminal?.type ?? '记录未完成']]));
    if (llm.terminal?.fields.error) content.append(el('div', {class: 'error-message', text: llm.terminal.fields.error}));
    if (Array.isArray(request?.messages)) {
      const messages = newMessages(current, step, request.messages);
      content.append(el('h3', {class: 'section-label', text: state.fullHistory ? `完整请求历史 · ${request.messages.length} 条` : `本次新增 · ${messages.length} 条 / 历史 ${request.messages.length} 条`}));
      for (const message of messages) content.append(renderMessage(message));
    } else content.append(empty('没有完整请求体', '用 --log-file 记录 llm.request 后可查看模型上下文。'));
    const message = response?.choices?.[0]?.message;
    if (message) { content.append(el('h3', {class: 'section-label', text: '本次模型响应'}), renderMessage(message)); }
    else if (response !== undefined) content.append(jsonView(response));
    if (llm.request) content.append(payloadDetails('完整 HTTP 请求体（含工具定义）', llm.request.fields.body), el('p', {class: 'muted small', text: `POST ${llm.request.fields.endpoint ?? '未记录地址'} · 日志不含认证头`}));
    if (llm.response) content.append(payloadDetails('完整 HTTP 响应体', llm.response.fields.body));
  });
}
function renderMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return jsonView(message);
  const role = typeof message.role === 'string' ? message.role : 'unknown';
  const body = el('div', {class: 'message'}, [el('div', {class: 'message-heading'}, [badge(role), ...(message.tool_call_id ? [el('code', {text: message.tool_call_id})] : [])])]);
  if (message.content !== null && message.content !== undefined && message.content !== '') {
    if (role === 'system') body.append(lazyDetails('系统提示词', () => el('pre', {class: 'message-text', text: text(message.content)})));
    else if (role === 'tool') body.append(lazyDetails('工具结果', () => jsonView(decode(message.content))));
    else body.append(el('div', {class: 'message-text', text: text(message.content)}));
  }
  if (message.reasoning_content) body.append(lazyDetails('模型推理 · 敏感内容', () => el('div', {class: 'message-text reasoning', text: text(message.reasoning_content)})));
  if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) {
    const args = decode(call?.function?.arguments);
    body.append(el('div', {class: 'tool-call-label'}, [el('strong', {text: call?.function?.name ?? '未知工具'}), el('code', {text: call?.id ?? ''})]));
    if (typeof args?.code === 'string') body.append(codeView(args.code, 'javascript', 'model-tool-call.js'));
    else body.append(jsonView(args));
  }
  return body;
}
function rpcStatus(rpc) { return rpc.terminal?.type === 'rpc.response' ? 'done' : rpc.terminal?.type === 'rpc.error' ? 'error' : rpc.terminal?.type === 'rpc.cancelled' ? 'cancelled' : 'partial'; }
function renderRpc(step, content) {
  if (!step.rpcs.length) { content.append(empty('没有 RPC', '脚本可能只做了本地计算，或此 Step 直接返回最终答案。')); return; }
  content.append(el('p', {class: 'muted small', text: '这里是同一 Step 内的设备调用顺序。展开查看参数和完整响应；RPC 编号在每次 PTC 执行内重新计数。'}));
  step.rpcs.forEach(rpc => {
    const status = rpcStatus(rpc);
    content.append(lazyDetails([
      el('span', {class: 'rpc-index', text: String(rpc.index).padStart(2, '0')}),
      el('strong', {class: 'rpc-method', text: rpc.method}),
      badge(statusLabels[status], status), el('span', {class: 'rpc-duration', text: ms(rpc.terminal?.fields.elapsed_ms)}),
    ], () => {
      const body = el('div', {class: 'rpc-body'});
      if (rpc.request) body.append(el('h4', {text: '参数'}), jsonView(decode(rpc.request.fields.params)));
      if (rpc.terminal?.fields.error) body.append(el('div', {class: 'error-message', text: text(decode(rpc.terminal.fields.error))}));
      const response = decode(rpc.payload?.fields.response);
      const result = response?.result;
      if (rpc.method === 'ui.snapshot' && Array.isArray(result?.nodes)) body.append(nodeBrowser(result.nodes));
      if (rpc.payload) body.append(payloadDetails('完整 RPC 响应', rpc.payload.fields.response));
      else if (rpc.response?.fields.result !== undefined) body.append(el('h4', {text: '结果摘要（未记录完整响应）'}), jsonView(decode(rpc.response.fields.result)));
      if (rpc.method === 'ui.screenshot') body.append(el('p', {class: 'muted small', text: '截图像素保存在本机私有 artifact 中，JSONL 只包含元数据；Inspector 不会自动读取本地路径。'}));
      if (!rpc.terminal) body.append(el('p', {class: 'subtle-warning', text: '没有记录完成事件，可能正在执行、被中断或日志不完整。'}));
      return body;
    }, {class: 'disclosure rpc-card', ...(status === 'error' ? {open: ''} : {})}));
  });
}
function nodeBrowser(nodes) {
  const search = el('input', {class: 'search-input', type: 'search', placeholder: '搜索节点 id / text / desc / view_id', 'aria-label': '搜索 UI 节点'});
  const list = el('div', {class: 'node-list'}), count = el('span', {class: 'muted small'});
  let limit = 40;
  function update() {
    const q = search.value.toLowerCase();
    const filtered = nodes.filter(node => `${node?.id ?? ''} ${node?.text ?? ''} ${node?.desc ?? ''} ${node?.view_id ?? ''}`.toLowerCase().includes(q));
    count.textContent = `${filtered.length} / ${nodes.length} 个节点`;
    list.replaceChildren(...filtered.slice(0, limit).map(node => lazyDetails([el('code', {text: node?.id ?? '?'}), el('span', {class: 'node-text', text: node?.text || node?.desc || node?.view_id || node?.class_name || '无文本节点'})], () => jsonView(node), {class: 'disclosure node-card'})));
    if (filtered.length > limit) list.append(button(`再显示 ${Math.min(40, filtered.length - limit)} 个`, () => { limit += 40; update(); }, 'button secondary'));
  }
  search.addEventListener('input', () => { limit = 40; update(); }); update();
  return el('section', {class: 'node-browser'}, [el('div', {class: 'section-heading'}, [el('h4', {text: 'UI 节点'}), count]), search, list]);
}
function renderEvents(events) {
  const search = el('input', {class: 'search-input', type: 'search', placeholder: '搜索事件、错误、参数…', 'aria-label': '搜索原始事件'});
  const list = el('div', {class: 'event-list'}), label = el('span', {class: 'muted small'});
  let limit = 50;
  function update() {
    const q = search.value.toLowerCase();
    const filtered = events.filter(event => !q || JSON.stringify(event.raw).toLowerCase().includes(q));
    label.textContent = `${filtered.length} 条事件`;
    list.replaceChildren(...filtered.slice(0, limit).map(event => lazyDetails([el('span', {class: 'event-time', text: typeof event.raw.timestamp === 'string' ? event.raw.timestamp.split('T')[1]?.replace('Z', '') ?? '—' : '—'}), el('span', {class: `event-level ${event.level === 'WARN' || event.level === 'ERROR' ? 'error' : ''}`, text: event.level}), el('strong', {class: 'event-type', text: event.type}), el('span', {class: 'event-line', text: `L${event.line}`})], () => el('div', {}, [el('p', {class: 'muted small', text: `${event.source} · 第 ${event.line} 行`}), jsonView(event.raw)]), {class: 'disclosure event-card'})));
    if (filtered.length > limit) list.append(button('再显示 50 条', () => { limit += 50; update(); }, 'button secondary'));
  }
  let timer; search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { limit = 50; update(); }, 150); }); update();
  return el('div', {class: 'events-browser'}, [el('div', {class: 'section-heading'}, [el('h3', {text: '原始 tracing 事件'}), label]), search, list]);
}
function exportSummary(current) {
  const summary = {session: current.sessionId, source: current.source, task: current.title, model: current.model, status: current.status, elapsed_ms: current.elapsedMs, usage: current.usage, requests: current.llmCount, requests_with_usage: current.usageCount, rpc_calls: current.rpcCount, rpc_errors: current.rpcErrors, ptc_executions: current.ptcCount, ptc_errors: current.ptcErrors, raw_bytes: current.rawBytes, tool_result_bytes: current.resultBytes, steps: current.steps.map(step => ({turn: step.turn, step: step.step, status: step.status, usage: step.usage, elapsed_ms: step.elapsedMs, llm_ms: step.llmMs, ptc_ms: step.ptcMs, rpc_calls: step.rpcs.length, methods: step.methods}))};
  download(JSON.stringify(summary, null, 2), 'gui-use-summary.json', 'application/json');
}
function showIssues() {
  const dialog = el('dialog', {class: 'issues-dialog'});
  let limit = 100;
  const content = el('div');
  const update = () => {
    content.replaceChildren(...state.issues.slice(0, limit).map(issue => el('div', {class: 'parse-issue'}, [el('strong', {text: `${issue.source} · 第 ${issue.line} 行`}), el('p', {text: issue.message})])));
    if (state.issues.length > limit) content.append(button('再显示 100 行', () => { limit += 100; update(); }, 'button secondary'));
  };
  update(); dialog.append(el('div', {class: 'section-heading'}, [el('h2', {text: '解析警告'}), button('关闭', () => { dialog.close(); dialog.remove(); }, 'button secondary')]), el('p', {class: 'muted', text: '这些行已跳过，其余有效事件仍可查看。末尾不完整的一行可能是日志仍在写入或进程中断。'}), content);
  dialog.addEventListener('close', () => dialog.remove()); document.body.append(dialog); dialog.showModal();
}
function clear() {
  state.fetchController?.abort(); state.fetchController = null; state.library.selected = null;
  state.worker?.terminate(); state.worker = null; state.sessions = []; state.issues = []; state.count = 0; state.sessionId = null; state.stepId = null;
  $('#loading').hidden = true; $('#notice').hidden = true; $('#files').value = ''; render();
}
function loadFiles(files, {libraryName = null} = {}) {
  if (!files.length) return;
  state.fetchController?.abort(); state.fetchController = null;
  state.worker?.terminate(); $('#notice').hidden = true; $('#loading').hidden = false;
  $('#loading-label').textContent = '正在读取文件…';
  const worker = new Worker(new URL('./worker.js', import.meta.url), {type: 'module'}); state.worker = worker;
  const fail = message => { worker.terminate(); state.worker = null; $('#loading').hidden = true; $('#notice').hidden = false; $('#notice').textContent = `无法打开日志：${message}`; };
  worker.onerror = event => { if (state.worker === worker) fail(event.message || '解析 worker 启动失败，请通过 HTTP 本地服务打开页面。'); };
  worker.onmessage = ({data}) => {
    if (state.worker !== worker) return;
    if (data.type === 'progress') { $('#loading-label').textContent = `解析 ${data.index}/${data.count} · ${data.file} · ${bytes(data.bytes)} / ${bytes(data.size)}`; return; }
    if (data.type === 'error') { fail(data.message); return; }
    if (data.type === 'result') {
      worker.terminate(); state.worker = null; $('#loading').hidden = true;
      if (!data.sessions.length) { fail('没有有效 tracing 事件。请选择 --log-file 生成的 JSONL，而不是终端文本日志。'); return; }
      state.library.selected = libraryName;
      state.sessions = data.sessions; state.issues = data.issues; state.count = data.count; selectSession(data.sessions[0].id);
      if (data.issues.length) { $('#notice').hidden = false; $('#notice').replaceChildren(el('span', {text: `已导入 ${num(data.count)} 条事件；${data.issues.length} 行无效或不完整，已跳过。`}), button('查看详情', showIssues, 'button compact quiet')); }
      toast(`已打开 ${data.sessions.length} 个会话`);
    }
  };
  worker.postMessage({files: Array.from(files)});
}
async function loadSample() {
  loadFiles([new File([makeDemoLog()], '示例 · 计算器.jsonl')]);
}
$('#open').addEventListener('click', () => $('#files').click());
$('#files').addEventListener('change', event => { loadFiles(event.target.files); event.target.value = ''; });
$('#cancel').addEventListener('click', () => { state.fetchController?.abort(); state.fetchController = null; state.worker?.terminate(); state.worker = null; $('#loading').hidden = true; toast('已取消，原有会话保持不变'); });
$('#theme').addEventListener('click', () => {
  const light = document.documentElement.dataset.theme !== 'light'; document.documentElement.dataset.theme = light ? 'light' : 'dark';
  $('#theme').textContent = light ? '深色' : '浅色'; $('#theme').setAttribute('aria-label', `切换${light ? '深色' : '浅色'}主题`);
});
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') { event.preventDefault(); $('#files').click(); }
  if (event.key === 'Escape' && !$('#drop-overlay').hidden) $('#drop-overlay').hidden = true;
});
let dragDepth = 0;
document.addEventListener('dragenter', event => { if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); dragDepth++; $('#drop-overlay').hidden = false; } });
document.addEventListener('dragover', event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); });
document.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#drop-overlay').hidden = true; });
document.addEventListener('drop', event => { if (event.dataTransfer?.files.length) { event.preventDefault(); dragDepth = 0; $('#drop-overlay').hidden = true; loadFiles(event.dataTransfer.files); } });
render();
refreshLibrary();
