// Entirely synthetic, deterministic sample. Never copy private device logs here.
export function makeDemoLog() {
  const rows = [], session = {name: 'agent_session', session_id: 'demo-calculator'}, turn = {name: 'agent_turn', turn: 1};
  let clock = Date.parse('2026-11-13T05:00:00.000Z'), step = 0, rpcCount = 0;
  const emit = (event, fields = {}, {level = 'INFO', extra = [], parent = null, delay = 0} = {}) => {
    clock += delay;
    const spans = [session, ...(step ? [turn, {name: 'step', step}] : []), ...extra];
    rows.push({timestamp: new Date(clock).toISOString(), level, target: 'gui_use_agent::record', fields: {message: event, event, ...fields}, spans, span: parent ?? spans.at(-1)});
  };
  const launch = {package_name: 'com.coloros.calculator'};
  const sourceA = 'await android.app.launch({\n  package_name: "com.coloros.calculator",\n  force_stop: true\n});';
  const sourceB = 'await android.app.launch({package_name: "com.coloros.calculator"});\nawait android.ui.wait({until: "idle", timeout_ms: 5000});\n\nfor (const digit of "114514") {\n  const screen = await android.ui.snapshot({filter: "all"});\n  const key = screen.nodes.find(node =>\n    node.text === digit && node.flags?.clickable\n  );\n  if (!key) throw new Error(`Missing key: ${digit}`);\n  await android.ui.act({node: key.id, action: "click"});\n}\n\nawait android.ui.wait({until: "idle", timeout_ms: 3000});\nconst screen = await android.ui.snapshot({filter: "all"});\nstate.expression = screen.nodes.find(node =>\n  node.view_id === "demo:id/expression"\n)?.text;\nprint("Verified expression:", state.expression);\nreturn {expression: state.expression};';
  const messages = [{role: 'system', content: 'This is a synthetic Inspector demo. Use android_code to inspect and operate a mock calculator.'}, {role: 'user', content: '打开计算器输入 114514（合成示例）'}];
  const tools = [{type: 'function', function: {name: 'android_code', parameters: {type: 'object', properties: {code: {type: 'string'}}, required: ['code']}}}];
  const rpc = (index, method, params, result, elapsed, error = null) => {
    const parent = {name: 'rpc', rpc: index, method};
    emit('rpc.request', {params: JSON.stringify(params)}, {extra: [{name: 'ptc'}], parent});
    rpcCount++;
    emit(error ? 'rpc.error' : 'rpc.response', {elapsed_ms: elapsed, ...(error ? {error: JSON.stringify(error)} : {result: JSON.stringify(method === 'ui.snapshot' ? {node_count: result.nodes.length, package_name: result.package_name} : result)})}, {level: error ? 'WARN' : 'INFO', extra: [{name: 'ptc'}], parent, delay: elapsed});
    if (!error) emit('rpc.payload', {response: JSON.stringify({result})}, {level: 'DEBUG', extra: [{name: 'ptc'}], parent});
  };
  const snapshot = expression => ({package_name: 'com.coloros.calculator', seq: 1, truncated: false, nodes: [
    ...['1', '4', '5'].map(digit => ({id: `demo-key-${digit}`, text: digit, class_name: 'android.widget.Button', flags: {clickable: true}, actions: ['click']})),
    {id: 'demo-expression', text: expression, class_name: 'android.widget.TextView', view_id: 'demo:id/expression', flags: {clickable: false}, actions: []},
  ]});
  emit('session.started');
  const usageRows = [[1087, 54, 896], [1493, 201, 1280], [2216, 48, 2048]];
  let state = {}, rawTotal = 0, resultTotal = 0;
  for (step = 1; step <= 3; step++) {
    const stepStart = clock;
    const [input, output, cached] = usageRows[step - 1];
    const body = {model: 'deepseek-flash', messages: [...messages], stream: false, tools, thinking: {type: 'disabled'}};
    const llm = {name: 'llm', model: 'deepseek-flash'};
    emit('llm.request', {endpoint: 'https://api.deepseek.com/chat/completions', body: JSON.stringify(body)}, {level: 'DEBUG', extra: [llm]});
    const code = step === 1 ? sourceA : sourceB;
    const call = {id: `demo-call-${step}`, type: 'function', function: {name: 'android_code', arguments: JSON.stringify({code})}};
    const message = step === 3 ? {role: 'assistant', content: '合成示例已完成：计算器表达式为 114514。没有真实连接手机或调用模型。'} : {role: 'assistant', content: null, tool_calls: [call]};
    if (step === 2) message.reasoning_content = 'This is illustrative reasoning in a synthetic fixture. The failed privileged action should be replaced with an ordinary launch.';
    const usage = {prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_cache_hit_tokens: cached, prompt_cache_miss_tokens: input - cached, prompt_tokens_details: {cached_tokens: cached}};
    const response = {id: `demo-response-${step}`, choices: [{finish_reason: step === 3 ? 'stop' : 'tool_calls', message}], usage};
    const llmMs = [680, 1120, 500][step - 1];
    emit('llm.response', {status: 200, body: JSON.stringify(response)}, {level: 'DEBUG', extra: [llm], delay: llmMs});
    emit('llm.completed', {model: 'deepseek-flash', elapsed_ms: llmMs, finish_reason: response.choices[0].finish_reason, input_tokens: input, output_tokens: output, total_tokens: input + output, cached_tokens: cached, usage: JSON.stringify(usage)}, {extra: [llm]});
    if (step === 3) {
      emit('step.completed', {tool_calls: 0, elapsed_ms: clock - stepStart});
      emit('turn.result', {outcome: JSON.stringify({answer: message.content})});
      break;
    }
    emit('tool.request', {call: JSON.stringify(call)}, {level: 'DEBUG'});
    emit('ptc.code', {code, state: JSON.stringify(state)}, {level: 'DEBUG', extra: [{name: 'ptc'}]});
    const ptcStart = clock;
    if (step === 1) rpc(1, 'app.launch', {...launch, force_stop: true}, null, 20, {code: 2002, message: 'Force-stop requires privileges unavailable to an Android application'});
    else {
      let index = 1, expression = '';
      rpc(index++, 'app.launch', launch, {accepted: true}, 100);
      rpc(index++, 'ui.wait', {until: 'idle', timeout_ms: 5000}, {matched: true}, 330);
      for (const digit of '114514') {
        rpc(index++, 'ui.snapshot', {filter: 'all'}, snapshot(expression), 60);
        rpc(index++, 'ui.act', {node: `demo-key-${digit}`, action: 'click'}, {changed: true}, 40);
        expression += digit;
      }
      rpc(index++, 'ui.wait', {until: 'idle', timeout_ms: 3000}, {matched: true}, 300);
      rpc(index++, 'ui.snapshot', {filter: 'all'}, snapshot(expression), 70);
      state = {expression};
    }
    const stats = {rpc_calls: step === 1 ? 1 : 16, rpc_response_bytes: step === 1 ? 104 : 8400, model_visible_bytes: step === 1 ? 260 : 290, elapsed_ms: clock - ptcStart};
    const report = {ok: step === 2, result: step === 1 ? null : {expression: '114514'}, output: step === 1 ? [] : ['Verified expression: 114514'], error: step === 1 ? 'Force-stop requires privileges unavailable to an Android application' : null, stats, artifacts: [], truncated: false};
    rawTotal += stats.rpc_response_bytes; resultTotal += stats.model_visible_bytes;
    emit('ptc.completed', {ok: report.ok, rpc_calls: stats.rpc_calls, raw_bytes: stats.rpc_response_bytes, result_bytes: stats.model_visible_bytes, elapsed_ms: stats.elapsed_ms, error: report.error}, {extra: [{name: 'ptc'}]});
    emit('ptc.result', {report: JSON.stringify(report), state: JSON.stringify(state)}, {level: 'DEBUG', extra: [{name: 'ptc'}]});
    emit('tool.response', {tool_call_id: call.id, body: JSON.stringify(report), elapsed_ms: stats.elapsed_ms}, {level: 'DEBUG'});
    emit('step.completed', {tool_calls: 1, elapsed_ms: clock - stepStart, rpc_calls_total: rpcCount, raw_bytes_total: rawTotal, result_bytes_total: resultTotal});
    messages.push(message, {role: 'tool', tool_call_id: call.id, content: JSON.stringify(report)});
  }
  step = 0; emit('session.completed', {elapsed_ms: clock - Date.parse('2026-11-13T05:00:00.000Z')});
  return `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
}
