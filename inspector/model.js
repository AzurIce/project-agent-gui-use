// Pure data model, shared by the browser worker and dependency-free Node tests.
export function decode(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export function scopeOf(raw) {
  // Explicit-parent tracing events put the RPC/Step in `span`, but omit it from
  // `spans`. Never use only the ancestry array or RPCs will be attached wrongly.
  const scope = {};
  for (const span of [...(Array.isArray(raw.spans) ? raw.spans : []), raw.span]) {
    if (!span || typeof span !== 'object') continue;
    for (const key of ['session_id', 'turn', 'step', 'rpc', 'method', 'model', 'task_id']) {
      if (span[key] !== undefined) scope[key] = span[key];
    }
  }
  return scope;
}

export function normalize(raw, source, line, order) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.fields || typeof raw.fields !== 'object' || Array.isArray(raw.fields)) {
    throw new Error('不是 tracing JSON 事件（缺少 fields 对象）');
  }
  return {
    raw, fields: raw.fields, scope: scopeOf(raw), source, line, order,
    type: typeof raw.fields.event === 'string' ? raw.fields.event : 'diagnostic',
    level: typeof raw.level === 'string' ? raw.level.toUpperCase() : 'INFO',
    time: typeof raw.timestamp === 'string' && Number.isFinite(Date.parse(raw.timestamp)) ? Date.parse(raw.timestamp) : null,
  };
}

export function parseText(text, source = '日志') {
  const events = [], issues = [];
  text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    try { events.push(normalize(JSON.parse(line), source, index + 1, events.length)); }
    catch (error) { issues.push({source, line: index + 1, message: error.message}); }
  });
  return {events, issues};
}

export const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const totalOf = values => {
  const known = values.filter(value => value !== null && value !== undefined);
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
};
const last = (events, type) => events.findLast(event => event.type === type);
const durationBetween = events => {
  const times = events.map(event => event.time).filter(time => time !== null);
  return times.length > 1 ? times.reduce((a, b) => Math.max(a, b), -Infinity) - times.reduce((a, b) => Math.min(a, b), Infinity) : null;
};

export function usageOf(event) {
  if (!event) return {input: null, output: null, total: null, cached: null, miss: null, reasoning: null};
  const fields = event.fields;
  const usage = event.type === 'llm.response' ? decode(fields.body)?.usage : decode(fields.usage);
  const input = number(fields.input_tokens) ?? number(usage?.prompt_tokens);
  const output = number(fields.output_tokens) ?? number(usage?.completion_tokens);
  return {
    input, output, total: number(fields.total_tokens) ?? number(usage?.total_tokens) ?? (input !== null && output !== null ? input + output : null),
    cached: number(fields.cached_tokens) ?? number(usage?.prompt_cache_hit_tokens) ?? number(usage?.prompt_tokens_details?.cached_tokens),
    miss: number(fields.cache_miss_tokens) ?? number(usage?.prompt_cache_miss_tokens),
    reasoning: number(fields.reasoning_tokens) ?? number(usage?.completion_tokens_details?.reasoning_tokens),
  };
}

function makeStep(id, turn, step) {
  return {id, turn, step, events: [], rpcs: [], llms: [], scripts: [], tools: []};
}

function finishStep(step) {
  let activeLlm = null, activeTool = null, activePtc = null;
  const rpcMap = new Map();
  for (const event of step.events) {
    if (event.type === 'llm.request') {
      activeLlm = {request: event, response: null, terminal: null};
      step.llms.push(activeLlm);
    } else if (event.type === 'llm.response' || ['llm.completed', 'llm.failed', 'llm.cancelled'].includes(event.type)) {
      if (!activeLlm) { activeLlm = {request: null, response: null, terminal: null}; step.llms.push(activeLlm); }
      if (event.type === 'llm.response') activeLlm.response = event;
      else { activeLlm.terminal = event; activeLlm = null; }
    }
    if (event.type === 'tool.request') {
      activeTool = {request: event, response: null};
      step.tools.push(activeTool);
    } else if (event.type === 'tool.response') {
      if (!activeTool) { activeTool = {request: null, response: null}; step.tools.push(activeTool); }
      activeTool.response = event;
      activeTool = null;
    }
    if (event.type === 'ptc.code') {
      activePtc = {source: event, result: null, completed: null};
      step.scripts.push(activePtc);
    } else if (['ptc.completed', 'ptc.result'].includes(event.type)) {
      if (!activePtc) { activePtc = {source: null, result: null, completed: null}; step.scripts.push(activePtc); }
      activePtc[event.type === 'ptc.result' ? 'result' : 'completed'] = event;
      if (event.type === 'ptc.result') activePtc = null;
    }
    if (event.type.startsWith('rpc.')) {
      const key = String(event.scope.rpc ?? `unscoped-${event.order}`);
      // RPC indexes restart inside each PTC execution, not globally.
      let rpc = rpcMap.get(key);
      if (!rpc || event.type === 'rpc.request') {
        rpc = {index: event.scope.rpc ?? '?', method: event.scope.method ?? '未知方法', request: null, response: null, payload: null, terminal: null};
        rpcMap.set(key, rpc); step.rpcs.push(rpc);
      }
      if (event.type === 'rpc.request') rpc.request = event;
      else if (event.type === 'rpc.payload') rpc.payload = event;
      else if (['rpc.response', 'rpc.error', 'rpc.cancelled'].includes(event.type)) {
        rpc.response = event; rpc.terminal = event;
      }
    }
  }
  step.usage = Object.fromEntries(['input', 'output', 'total', 'cached', 'miss', 'reasoning'].map(key => [key, totalOf(step.llms.map(llm => usageOf(llm.terminal?.type === 'llm.completed' ? llm.terminal : llm.response)[key]))]));
  step.llmMs = totalOf(step.llms.map(llm => number(llm.terminal?.fields.elapsed_ms)));
  step.ptcMs = totalOf(step.scripts.map(script => number(script.completed?.fields.elapsed_ms)));
  step.elapsedMs = number(last(step.events, 'step.completed')?.fields.elapsed_ms) ?? durationBetween(step.events);
  step.rawBytes = totalOf(step.scripts.map(script => number(script.completed?.fields.raw_bytes)));
  step.resultBytes = totalOf(step.scripts.map(script => number(script.completed?.fields.result_bytes)));
  step.errors = step.events.filter(event => ['llm.failed', 'llm.cancelled', 'rpc.error', 'rpc.cancelled'].includes(event.type) || (event.type === 'ptc.completed' && event.fields.ok === false));
  step.status = step.events.some(event => event.type.endsWith('.cancelled')) ? 'cancelled' : step.errors.length ? 'error' : step.events.some(event => event.type === 'step.completed') ? 'done' : 'partial';
  step.finishReason = last(step.events, 'llm.completed')?.fields.finish_reason;
  step.toolName = decode(step.tools[0]?.request?.fields.call)?.function?.name ?? null;
  step.label = step.finishReason === 'stop' ? '最终回答' : step.scripts.length ? 'android_code' : step.toolName ?? (step.llms.length ? '模型请求' : step.rpcs.length ? 'RPC' : '执行记录');
  step.methods = [...new Set(step.rpcs.map(rpc => rpc.method))];
  return step;
}

export function buildSessions(events) {
  const sessions = new Map();
  let currentSource = null, fallback = null;
  for (const event of events) {
    if (event.source !== currentSource) { currentSource = event.source; fallback = null; }
    const scoped = event.scope.session_id;
    if (scoped) fallback = scoped;
    const sessionId = scoped ?? fallback ?? 'unscoped';
    // A file may contain multiple sessions; identical IDs in different files
    // must not silently merge or inflate request counts.
    const id = JSON.stringify([event.source, String(sessionId)]);
    if (!sessions.has(id)) sessions.set(id, {id, sessionId, source: event.source, events: [], steps: [], title: '', answer: '', model: '', _steps: new Map()});
    const session = sessions.get(id);
    session.events.push(event);
    if (event.scope.step !== undefined || event.scope.rpc !== undefined || event.type.startsWith('ptc.')) {
      const key = JSON.stringify([event.scope.turn ?? null, event.scope.step ?? null]);
      if (!session._steps.has(key)) {
        const step = makeStep(`${id}:${key}`, event.scope.turn ?? null, event.scope.step ?? null);
        session._steps.set(key, step); session.steps.push(step);
      }
      session._steps.get(key).events.push(event);
    }
    if (!session.title && event.type === 'llm.request') {
      const body = decode(event.fields.body);
      const user = Array.isArray(body?.messages) ? body.messages.find(message => message?.role === 'user') : null;
      session.title = typeof user?.content === 'string' ? user.content : '';
      session.model = typeof body?.model === 'string' ? body.model : '';
    }
    if (event.type === 'turn.result') {
      const outcome = decode(event.fields.outcome);
      if (typeof outcome?.answer === 'string') session.answer = outcome.answer;
    }
    if (!session.model && event.type === 'llm.completed') session.model = event.fields.model ?? '';
  }
  return [...sessions.values()].map(session => {
    delete session._steps;
    session.steps.forEach(finishStep);
    session.moduleBundles = session.events.filter(event => event.type === 'modules.bundle').map(event => ({
      id: event.fields.bundle_id,
      sources: decode(event.fields.modules)?.sources ?? null,
    }));
    for (const step of session.steps) for (const script of step.scripts) {
      const report = decode(script.result?.fields.report);
      script.moduleBundle = script.source?.fields.module_bundle ?? report?.module_bundle ?? null;
      script.moduleSources = session.moduleBundles.find(bundle => bundle.id === script.moduleBundle)?.sources ?? null;
    }
    const tasks = new Map();
    for (const event of session.events) {
      const id = event.scope.task_id ?? event.fields.task_id;
      if (!id || typeof id !== 'string') continue;
      if (!tasks.has(id)) tasks.set(id, {id, stepId: null, status: 'running', report: null, elapsedMs: null});
      const task = tasks.get(id);
      if (event.scope.step !== undefined) task.stepId ??= session.steps.find(step => step.turn === (event.scope.turn ?? null) && step.step === event.scope.step)?.id ?? null;
      if (event.type === 'task.submitted') task.status = 'queued';
      if (['task.completed', 'task.failed', 'task.cancelled'].includes(event.type)) task.status = event.type.slice(5);
    }
    for (const task of tasks.values()) {
      const step = session.steps.find(step => step.id === task.stepId);
      const script = step?.scripts.find(script => script.source?.scope.task_id === task.id) ?? step?.scripts[0];
      task.report = script?.result?.fields.report ?? null;
      task.elapsedMs = script?.completed?.fields.elapsed_ms ?? null;
    }
    session.tasks = [...tasks.values()];
    session.controlCalls = {};
    for (const step of session.steps) {
      if (step.toolName) session.controlCalls[step.toolName] = (session.controlCalls[step.toolName] ?? 0) + step.tools.length;
    }
    // Bootstrap diagnostics before the first scoped event are kept separately;
    // the started event normally establishes the scope immediately.
    session.title ||= session.steps.some(step => step.scripts.length) ? 'PTC 执行会话' : '连接 / 诊断会话';
    const end = last(session.events, 'session.completed') ?? last(session.events, 'session.failed');
    session.elapsedMs = number(end?.fields.elapsed_ms) ?? durationBetween(session.events);
    session.status = end?.type === 'session.completed' ? 'done' : session.events.some(event => event.type === 'llm.cancelled' || event.type === 'rpc.cancelled') ? 'cancelled' : end?.type === 'session.failed' ? 'error' : session.answer ? 'done' : 'partial';
    session.usage = Object.fromEntries(['input', 'output', 'total', 'cached', 'miss', 'reasoning'].map(key => [key, totalOf(session.steps.map(step => step.usage[key]))]));
    session.llmCount = session.steps.reduce((sum, step) => sum + step.llms.length, 0);
    session.usageCount = session.steps.flatMap(step => step.llms).filter(llm => usageOf(llm.terminal?.type === 'llm.completed' ? llm.terminal : llm.response).total !== null).length;
    const cacheKnown = session.steps.flatMap(step => step.llms).map(llm => usageOf(llm.terminal?.type === 'llm.completed' ? llm.terminal : llm.response)).filter(usage => usage.input !== null && usage.cached !== null);
    session.cacheInput = totalOf(cacheKnown.map(usage => usage.input));
    session.cacheTokens = totalOf(cacheKnown.map(usage => usage.cached));
    session.cacheCount = cacheKnown.length;
    session.rpcCount = session.steps.reduce((sum, step) => sum + step.rpcs.length, 0);
    session.rpcErrors = session.steps.flatMap(step => step.rpcs).filter(rpc => ['rpc.error', 'rpc.cancelled'].includes(rpc.terminal?.type)).length;
    session.ptcCount = session.steps.reduce((sum, step) => sum + step.scripts.length, 0);
    session.ptcErrors = session.steps.flatMap(step => step.scripts).filter(script => script.completed?.fields.ok === false).length;
    session.llmMs = totalOf(session.steps.map(step => step.llmMs));
    session.ptcMs = totalOf(session.steps.map(step => step.ptcMs));
    session.rawBytes = totalOf(session.steps.map(step => step.rawBytes));
    session.resultBytes = totalOf(session.steps.map(step => step.resultBytes));
    if (!session.answer) {
      const final = session.steps.flatMap(step => step.llms).findLast(llm => llm.terminal?.fields.finish_reason === 'stop');
      const body = decode(final?.response?.fields.body);
      if (typeof body?.choices?.[0]?.message?.content === 'string') session.answer = body.choices[0].message.content;
    }
    return session;
  });
}

export function formatNumber(value) { return value === null || value === undefined ? '—' : new Intl.NumberFormat('en-US', {maximumFractionDigits: 1}).format(value); }
export function formatMs(value) { return value === null || value === undefined ? '—' : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`; }
export function formatBytes(value) { return value === null || value === undefined ? '—' : value < 1024 ? `${value} B` : value < 1024 ** 2 ? `${(value / 1024).toFixed(1)} KiB` : `${(value / 1024 ** 2).toFixed(2)} MiB`; }
