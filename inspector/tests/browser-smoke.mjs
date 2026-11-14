// Optional real-browser smoke test. Supply PLAYWRIGHT_MODULE if playwright-core
// lives outside this project; the application itself has no npm dependencies.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {makeDemoLog} from '../sample.js';
import {parseText, buildSessions} from '../model.js';

const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const executablePath = process.env.CHROMIUM_PATH || execFileSync('which', ['chromium'], {encoding: 'utf8'}).trim();
const base = process.env.INSPECTOR_URL || 'http://127.0.0.1:4173';
const browser = await chromium.launch({executablePath, headless: true});
const context = await browser.newContext({viewport: {width: 1440, height: 1000}});
const page = await context.newPage();
const errors = [], network = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
context.on('request', request => network.push(request.url()));

try {
  await page.goto(base);
  const libraryResponse = await page.request.get(`${base}/api/logs`);
  assert.equal(libraryResponse.status(), 200);
  const library = await libraryResponse.json();
  await page.waitForFunction(count => document.querySelectorAll('.log-file-button').length === count, library.files.length);
  if (library.files.length) {
    await page.getByRole('searchbox', {name: '筛选日志文件'}).fill(library.files[0].name);
    assert.equal(await page.locator('.log-file-button').count(), 1);
    await page.locator('.log-file-button').first().click();
    await page.locator('.run-heading h1').waitFor();
    assert.equal(await page.locator('.log-file-button.active').count(), 1);
    const selected = await page.locator('.run-heading h1').textContent();
    await page.getByRole('button', {name: '刷新日志列表'}).click();
    await page.waitForFunction(() => !document.querySelector('[aria-label="刷新日志列表"]').disabled);
    assert.equal(await page.locator('.run-heading h1').textContent(), selected);
    await page.goto(base);
  }
  await page.getByRole('button', {name: '先看看示例 →'}).click();
  await page.getByRole('heading', {name: '打开计算器输入 114514（合成示例）'}).waitFor();
  await page.getByRole('button', {name: '选择 Step 2，1,694 tokens'}).click();
  assert.match(await page.locator('#detail-content').innerText(), /for \(const digit of "114514"\)/);
  assert.match(await page.locator('.metrics').innerText(), /5,099/);
  // No unintended horizontal page overflow; code and long lists scroll locally.
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.INSPECTOR_SCREENSHOTS) {
    await fs.mkdir(process.env.INSPECTOR_SCREENSHOTS, {recursive: true});
    await page.screenshot({path: `${process.env.INSPECTOR_SCREENSHOTS}/inspector-desktop.png`, fullPage: true, style: '.file-library { visibility: hidden; }'});
  }
  const download = page.waitForEvent('download');
  await page.locator('.code-view').first().getByRole('button', {name: '下载', exact: true}).click();
  const downloaded = await download;
  assert.match(downloaded.suggestedFilename(), /step-2.*\.js$/);
  const stream = await downloaded.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const source = buildSessions(parseText(makeDemoLog()).events)[0].steps[1].scripts[0].source.fields.code;
  assert.equal(Buffer.concat(chunks).toString('utf8'), source);
  await page.getByRole('tab', {name: '模型', exact: false}).click();
  await page.getByRole('button', {name: '仅显示本次新增消息'}).click();
  assert.match(await page.locator('#detail-content').innerText(), /完整请求历史/);
  await page.getByRole('tab', {name: 'RPC', exact: false}).click();
  await page.locator('.rpc-card > summary').filter({hasText: 'ui.snapshot'}).first().click();
  await page.locator('.node-browser').waitFor();
  assert.match(await page.locator('#detail-content').innerText(), /UI 节点/);
  await page.getByRole('searchbox', {name: '搜索 UI 节点'}).fill('demo-key-1');
  assert.match(await page.locator('.node-browser').innerText(), /1 \/ 4 个节点/);
  await page.getByRole('tab', {name: '事件', exact: false}).click();
  await page.getByRole('searchbox', {name: '搜索原始事件'}).fill('rpc.request');
  await page.waitForFunction(() => document.querySelectorAll('.event-card').length === 16);
  await page.getByRole('button', {name: '切换浅色主题'}).click();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  await page.setViewportSize({width: 390, height: 844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('tab', {name: 'PTC 脚本', exact: false}).click();
  if (process.env.INSPECTOR_SCREENSHOTS) await page.screenshot({path: `${process.env.INSPECTOR_SCREENSHOTS}/inspector-mobile.png`, fullPage: true, style: '.file-library { visibility: hidden; }'});
  await page.setViewportSize({width: 1440, height: 1000});

  // Drop/file input uses the real Worker, including structured clone and stream
  // decoding. Literal markup in task/source must never become active DOM.
  const hostile = makeDemoLog().replaceAll('打开计算器输入 114514（合成示例）', '<img src=x onerror=globalThis.pwned=true>');
  await page.locator('#files').setInputFiles([
    {name: 'hostile.jsonl', mimeType: 'text/plain', buffer: Buffer.from(`${hostile}{broken\n`)},
    {name: 'second.jsonl', mimeType: 'text/plain', buffer: Buffer.from(makeDemoLog())},
  ]);
  await page.waitForFunction(() => document.querySelectorAll('.session-button').length === 2);
  assert.equal(await page.evaluate(() => globalThis.pwned), undefined);
  assert.equal(await page.locator('img').count(), 0);
  assert.match(await page.locator('#notice').innerText(), /1 行/);
  await page.getByRole('button', {name: '查看详情'}).click();
  await page.locator('dialog').waitFor();
  assert.match(await page.locator('dialog').innerText(), /第 \d+ 行/);
  await page.locator('dialog').getByRole('button', {name: '关闭', exact: true}).click();

  // Local private logs are optional, never copied into the served directory or
  // screenshots. Only non-sensitive counts are printed by this test.
  if (process.env.INSPECTOR_LOG_DIR) {
    const files = (await fs.readdir(process.env.INSPECTOR_LOG_DIR)).filter(file => file.endsWith('.jsonl')).map(file => `${process.env.INSPECTOR_LOG_DIR}/${file}`);
    await page.locator('#files').setInputFiles(files);
    await page.waitForFunction(count => document.querySelectorAll('.session-button').length === count, files.length, {timeout: 30000});
    assert.match(await page.locator('.sidebar-bottom').innerText(), /条事件/);
    await page.locator('.session-button').last().click();
    await page.locator('.step-button').last().click();
    assert.match(await page.locator('.detail-heading').innerText(), /已中断/);
    await page.getByRole('tab', {name: '模型', exact: false}).click();
    assert.match(await page.locator('#detail-content').innerText(), /llm.cancelled/);
    console.log(`Real local logs loaded: ${files.length} sessions; cancelled request inspected.`);
  }
  await page.getByRole('button', {name: '清空本次导入'}).click();
  await page.getByRole('button', {name: '先看看示例 →'}).waitFor();
  await page.evaluate(log => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([log], 'dropped.jsonl'));
    document.dispatchEvent(new DragEvent('drop', {dataTransfer: transfer, bubbles: true, cancelable: true}));
  }, makeDemoLog());
  await page.getByRole('heading', {name: '打开计算器输入 114514（合成示例）'}).waitFor();
  await page.locator('.overview > details').filter({hasText: '全部会话事件'}).locator('summary').click();
  await page.locator('.overview .event-card').first().waitFor();
  assert.match(await page.locator('.overview .events-browser').innerText(), /session.started/);
  await page.getByRole('tab', {name: 'PTC 脚本', exact: false}).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('tab', {name: '模型', exact: false}).getAttribute('aria-selected'), 'true');
  const scoped = {session_id:'module-test',turn:1,step:1};
  const moduleEvent = (event, fields) => JSON.stringify({timestamp:'2026-11-13T00:00:00Z',level:'DEBUG',target:'gui_use_agent::record',span:{name:'step',...scoped},fields:{event,...fields}});
  const moduleCode = 'export const answer = 42; // <img src=x onerror=globalThis.pwned=true>';
  const modulesLog = [
    moduleEvent('session.started',{}),
    moduleEvent('modules.bundle',{bundle_id:'test-bundle',modules:JSON.stringify({sources:{'@local/helper.js':{code:moduleCode,description:'test'}}})}),
    moduleEvent('ptc.code',{code:"return (await import('@local/helper.js')).answer;",module_bundle:'test-bundle'}),
    moduleEvent('ptc.result',{report:JSON.stringify({ok:true,result:42,execution_mode:'offline_fixture',module_bundle:'test-bundle',modules:[{name:'@local/helper.js',sha256:'source-hash'}]})}),
    moduleEvent('session.completed',{elapsed_ms:1}),
  ].join('\n');
  await page.locator('#files').setInputFiles([{name:'module-test.jsonl',mimeType:'text/plain',buffer:Buffer.from(modulesLog)}]);
  await page.locator('#detail-content details').filter({hasText:'固定模块包'}).locator('summary').first().click();
  await page.locator('#detail-content details').filter({hasText:'@local/helper.js'}).locator('summary').filter({hasText:'@local/helper.js'}).first().click();
  await page.locator('#detail-content code').filter({hasText:'export const answer = 42'}).waitFor();
  assert.match(await page.locator('#detail-content').innerText(), /离线 fixture 测试/);
  assert.match(await page.locator('#detail-content').innerText(), /source-hash/);
  assert.match(await page.locator('#detail-content').innerText(), /export const answer = 42/);
  assert.equal(await page.evaluate(() => globalThis.pwned), undefined);
  assert.equal(network.some(url => !url.startsWith(`${base}/`)), false, 'Unexpected external request');
  assert.deepEqual(errors, []);
  console.log('Browser smoke passed: directory list, file filtering/open/refresh, sample, scripts, exact source download, model, RPC nodes, search, theme, mobile, multi-file worker, malformed input, XSS, clear, drag/drop, session events, keyboard tabs, recorded module sources, offline warnings, no external requests.');
} finally {
  await browser.close();
}
