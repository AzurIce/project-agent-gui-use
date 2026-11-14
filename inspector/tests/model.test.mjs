import test from 'node:test';
import assert from 'node:assert/strict';
import {parseText, buildSessions, scopeOf, decode, usageOf, formatMs, formatNumber, formatBytes} from '../model.js';
import {makeDemoLog} from '../sample.js';

function event(type, fields = {}, {session = 'run', step = 1, turn = 1, rpc = null, source = 'test.jsonl', line = 1, time = '2026-11-13T00:00:00.000Z'} = {}) {
  const spans = [{name: 'agent_session', session_id: session}, ...(turn === null ? [] : [{name: 'agent_turn', turn}]), ...(step === null ? [] : [{name: 'step', step}])];
  const raw = {timestamp: time, level: 'INFO', fields: {event: type, ...fields}, spans, span: rpc ? {name: 'rpc', rpc, method: 'ui.snapshot'} : spans.at(-1)};
  return parseText(JSON.stringify(raw), source).events.map(item => ({...item, line, order: line}))[0];
}

test('synthetic demo exposes actual scripts, grouped RPCs and non-duplicated usage', () => {
  const {events, issues} = parseText(makeDemoLog());
  assert.equal(issues.length, 0);
  const [session] = buildSessions(events);
  assert.equal(session.status, 'done');
  assert.equal(session.steps.length, 3);
  assert.equal(session.llmCount, 3);
  assert.equal(session.usageCount, 3);
  assert.equal(session.rpcCount, 17);
  assert.equal(session.rpcErrors, 1);
  assert.equal(session.ptcCount, 2);
  assert.equal(session.ptcErrors, 1);
  assert.deepEqual(session.usage, {input: 4796, output: 303, total: 5099, cached: 4224, miss: 572, reasoning: null});
  assert.equal(session.steps[0].status, 'error');
  assert.equal(session.steps[1].status, 'done');
  assert.equal(session.steps[1].rpcs.length, 16);
  assert.equal(session.steps[1].rpcs[3].method, 'ui.act');
  assert.match(session.steps[1].scripts[0].source.fields.code, /for \(const digit of "114514"\)/);
  assert.equal(decode(session.steps[1].scripts[0].result.fields.report).result.expression, '114514');
  assert.match(session.answer, /没有真实连接手机/);
  assert.equal(session.elapsedMs, session.llmMs + session.ptcMs);
});

test('explicit parent span supplies RPC method/index and Step missing in ancestry', () => {
  assert.deepEqual(scopeOf({spans: [{name: 'agent_session', session_id: 'a'}, {name: 'agent_turn', turn: 2}, {name: 'step', step: 3}, {name: 'ptc'}], span: {name: 'rpc', rpc: 4, method: 'app.list'}}), {session_id: 'a', turn: 2, step: 3, rpc: 4, method: 'app.list'});
  assert.equal(scopeOf({spans: [{name: 'agent_turn', turn: 1}], span: {name: 'step', step: 7}}).step, 7);
});

test('usage is counted once, not from response + completion + turn outcome', () => {
  const usage = {prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 80, prompt_tokens_details: {cached_tokens: 80}};
  const [session] = buildSessions([
    event('llm.request', {body: JSON.stringify({messages: []})}),
    event('llm.response', {body: JSON.stringify({usage})}),
    event('llm.completed', {input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_tokens: 80, usage: JSON.stringify(usage)}),
    event('turn.result', {outcome: JSON.stringify({usage})}, {step: null}),
  ]);
  assert.equal(session.llmCount, 1);
  assert.equal(session.usage.cached, 80);
  assert.equal(session.usage.total, 120);
});

test('missing usage remains unknown; failed/cancelled requests still counted', () => {
  const [session] = buildSessions([
    event('llm.request'), event('llm.failed', {elapsed_ms: 15}),
    event('llm.request', {}, {step: 2}), event('llm.cancelled', {elapsed_ms: 50}, {step: 2}),
    event('session.failed', {elapsed_ms: 70}, {step: null}),
  ]);
  assert.equal(session.llmCount, 2);
  assert.equal(session.usageCount, 0);
  assert.equal(session.usage.total, null);
  assert.equal(session.llmMs, 65);
  assert.equal(session.status, 'cancelled');
  assert.equal(session.steps[1].status, 'cancelled');
});

test('response-only logs can recover provider usage without inventing fields', () => {
  const [session] = buildSessions([event('llm.response', {body: JSON.stringify({usage: {prompt_tokens: 9, completion_tokens: 0}})})]);
  assert.equal(session.llmCount, 1);
  assert.deepEqual(session.usage, {input: 9, output: 0, total: 9, cached: null, miss: null, reasoning: null});
});

test('zero usage and time are known values; invalid usage is not accepted', () => {
  const usage = usageOf(event('llm.completed', {input_tokens: 0, output_tokens: 0, elapsed_ms: 0, cached_tokens: -1}));
  assert.equal(usage.total, 0);
  assert.equal(usage.cached, null);
  assert.equal(formatMs(0), '0 ms');
  assert.equal(formatNumber(null), '—');
  assert.equal(formatBytes(1024), '1.0 KiB');
});

test('cache ratio denominator covers only requests that reported cache data', () => {
  const [session] = buildSessions([
    event('llm.completed', {input_tokens: 100, output_tokens: 1, cached_tokens: 80}),
    event('llm.completed', {input_tokens: 100, output_tokens: 1}, {step: 2}),
  ]);
  assert.equal(session.usage.input, 200);
  assert.equal(session.cacheInput, 100);
  assert.equal(session.cacheTokens, 80);
  assert.equal(session.cacheCount, 1);
});

test('BOM, CRLF, blank lines, malformed middle line and truncated tail are handled', () => {
  const valid = JSON.stringify(event('llm.completed', {input_tokens: 3, output_tokens: 1}).raw);
  const {events, issues} = parseText(`\uFEFF${valid}\r\n\nnot-json\n${valid}\n{"fields":`);
  assert.equal(events.length, 2);
  assert.deepEqual(issues.map(issue => issue.line), [3, 5]);
  assert.equal(events[1].line, 4);
  assert.equal(parseText(valid).events.length, 1);
});

test('non-tracing JSON and malformed scope metadata do not crash parsing', () => {
  const {events, issues} = parseText('null\n[]\n{"fields":[]}\n{"fields":{},"spans":42,"span":"bad"}\n');
  assert.equal(issues.length, 3);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].scope, {});
  assert.equal(buildSessions(events)[0].status, 'partial');
});

test('session, Turn and Step jointly identify groups; source filenames isolate runs', () => {
  const sessions = buildSessions([
    event('llm.completed', {total_tokens: 10}, {turn: 1, step: 1}),
    event('llm.completed', {total_tokens: 20}, {turn: 2, step: 1}),
    event('llm.completed', {total_tokens: 30}, {session: 'second'}),
    event('llm.completed', {total_tokens: 40}, {source: 'another.jsonl'}),
  ]);
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].steps.length, 2);
  assert.equal(sessions[0].usage.total, 30);
  assert.equal(sessions[2].usage.total, 40);
});

test('RPC indexes may restart, payload never increments the operation count', () => {
  const [session] = buildSessions([
    event('rpc.request', {}, {rpc: 1}), event('rpc.response', {elapsed_ms: 12}, {rpc: 1}), event('rpc.payload', {response: '{}'}, {rpc: 1}),
    event('rpc.request', {}, {rpc: 1, line: 2}), event('rpc.error', {error: '{}'}, {rpc: 1, line: 2}),
    event('rpc.request', {}, {rpc: 1, step: 2}), event('rpc.cancelled', {elapsed_ms: 100}, {rpc: 1, step: 2}),
  ]);
  assert.equal(session.rpcCount, 3);
  assert.equal(session.rpcErrors, 2);
  assert.equal(session.steps[0].rpcs[0].payload.type, 'rpc.payload');
});

test('a recovered timeout does not mark a completed session as interrupted', () => {
  const [session] = buildSessions([
    event('rpc.request', {}, {rpc: 1}), event('rpc.cancelled', {}, {rpc: 1}),
    event('session.completed', {elapsed_ms: 300}, {step: null}),
  ]);
  assert.equal(session.status, 'done');
  assert.equal(session.steps[0].status, 'cancelled');
});

test('exec-only sessions work without model, Turn or Step spans', () => {
  const [session] = buildSessions([
    event('ptc.code', {code: 'return 42;'}, {step: null, turn: null}),
    event('ptc.completed', {ok: true, elapsed_ms: 2, rpc_calls: 0, raw_bytes: 0, result_bytes: 90}, {step: null, turn: null}),
    event('ptc.result', {report: '{"result":42}'}, {step: null, turn: null}),
    event('session.completed', {elapsed_ms: 3}, {step: null, turn: null}),
  ]);
  assert.equal(session.ptcCount, 1);
  assert.equal(session.llmCount, 0);
  assert.equal(session.usage.total, null);
  assert.equal(session.rawBytes, 0);
  assert.equal(session.steps[0].step, null);
});

test('source strings, Unicode and hostile markup are kept literally, never evaluated', () => {
  const code = 'const text = "晚安 <img src=x onerror=alert(1)>";\nreturn text;';
  const [session] = buildSessions([event('ptc.code', {code}), event('llm.request', {body: JSON.stringify({messages: [null, {role: 'user', content: '<script>globalThis.pwned=true</script>'}]})})]);
  assert.equal(session.steps[0].scripts[0].source.fields.code, code);
  assert.equal(session.title, '<script>globalThis.pwned=true</script>');
  assert.equal(globalThis.pwned, undefined);
  assert.equal(decode('{bad'), '{bad');
});

test('background terminal events join the originating Step by task_id, not the current model Step', () => {
  const [session] = buildSessions([
    event('task.submitted', {task_id: 'task-1'}),
    event('tool.request', {call: JSON.stringify({function:{name:'android_code'}})}),
    event('ptc.code', {code:'return 42;'}),
    event('tool.request', {call: JSON.stringify({function:{name:'task_status'}})}, {step: 2}),
    event('ptc.completed', {ok:true,elapsed_ms:150,raw_bytes:100,result_bytes:30}),
    event('ptc.result', {report:JSON.stringify({ok:true,result:42})}),
    event('task.completed', {task_id:'task-1'}, {step:null,turn:null}),
  ]);
  assert.equal(session.tasks.length, 1);
  assert.equal(session.tasks[0].status, 'completed');
  assert.equal(session.tasks[0].stepId, session.steps[0].id);
  assert.equal(decode(session.tasks[0].report).result, 42);
  assert.equal(session.tasks[0].elapsedMs, 150);
  assert.equal(session.steps[1].label, 'task_status');
  assert.deepEqual(session.controlCalls, {android_code:1, task_status:1});
});

test('script dependencies come from the recorded pinned bundle, not current working files', () => {
  const sources = {'@local/helper.js':{code:'export const answer = 42;',description:'test'}};
  const [session] = buildSessions([
    event('modules.bundle',{bundle_id:'hash-42',modules:JSON.stringify({sources})}),
    event('ptc.code',{code:"return (await import('@local/helper.js')).answer;",module_bundle:'hash-42'}),
    event('ptc.result',{report:JSON.stringify({ok:true,result:42,module_bundle:'hash-42',execution_mode:'offline_fixture',modules:[{name:'@local/helper.js',sha256:'source-hash'}]})}),
  ]);
  assert.equal(session.moduleBundles.length,1);
  assert.equal(session.steps[0].scripts[0].moduleBundle,'hash-42');
  assert.deepEqual(session.steps[0].scripts[0].moduleSources,sources);
});
