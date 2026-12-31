import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/server';
import type { TaskRecord } from '../src/types';

// Uses existing local tooling and isolated data; no SDK or browser installation.
const modules = join(homedir(), '.bun/install/global/node_modules');
const puppeteerPath = join(modules, 'puppeteer-core/lib/puppeteer/puppeteer-core.js');
const axePath = join(modules, 'axe-core/axe.min.js');
const executablePath = process.env.CTF_REVIEW_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
for (const file of [puppeteerPath, axePath, executablePath]) assert.ok(existsSync(file), 'Existing review tool is unavailable: ' + file);
const { default: puppeteer } = await import(pathToFileURL(puppeteerPath).href);
const directory = await mkdtemp(join(tmpdir(), 'flagdock-remote-ui-'));
const output = resolve(process.env.CTF_REVIEW_OUTPUT || 'review/remote-targets');
await mkdir(output, { recursive: true });
const observations: { path: string; method: string; credentials: boolean }[] = [];
const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  observations.push({ path, method: request.method, credentials: !!request.headers.get('authorization') || !!request.headers.get('cookie') });
  if (path === '/ok') { await Bun.sleep(1600); return new Response(null, { status: 200 }); }
  if (path === '/forbidden') return new Response(null, { status: 403 });
  if (path === '/redirect') return new Response(null, { status: 302, headers: { Location: '/redirected' } });
  if (path === '/redirected') return new Response('A redirect must not be followed.');
  if (path === '/fallback') return new Response(request.method === 'HEAD' ? null : 'fixture only', { status: request.method === 'HEAD' ? 405 : 200 });
  return new Response('Fixture only.', { status: 404 });
} });
const fixtureBase = 'http://127.0.0.1:' + fixture.port;
const closedListener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { return new Response('Temporary port reservation.'); } });
const refusedUrl = 'http://127.0.0.1:' + closedListener.port + '/refused';
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let browser: any;
const errors: string[] = [], snapshots: unknown[] = [], interactions: string[] = [];
let browserVersion = '';
const apiRequests: { path: string; method: string }[] = [];
let passed = false;
try {
  app = await createApp({ dataDir: join(directory, 'data'), port: 0 });
  closedListener.stop(true);
  const base = 'http://127.0.0.1:' + app.server.port;
  browser = await puppeteer.launch({ executablePath, headless: true, userDataDir: join(directory, 'browser'), args: ['--no-sandbox', '--disable-gpu', '--no-first-run', '--disable-background-networking'] });
  browserVersion = await browser.version();
  const page = await browser.newPage();
  await page.setBypassCSP(true);
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error: Error) => errors.push(error.message));
  page.on('request', (request: any) => { const url = new URL(request.url()); if (url.origin === base && url.pathname.startsWith('/api/')) apiRequests.push({ path: url.pathname, method: request.method() }); });
  async function fill(selector: string, value: string) {
    await page.$eval(selector, (element: HTMLInputElement | HTMLTextAreaElement, value: string) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); }, value);
  }
  async function clickText(text: string, selector = 'button') {
    const handle = await page.evaluateHandle((text: string, selector: string) => [...document.querySelectorAll(selector)].find(element => element.textContent?.trim() === text), text, selector);
    const target = handle.asElement(); assert.ok(target, 'Missing action: ' + text); await target.click(); await handle.dispose();
  }
  async function getTask(id: string): Promise<TaskRecord> { return fetch(base + '/api/tasks/' + id).then(response => response.json()) as Promise<TaskRecord>; }
  async function snapshot(name: string) {
    await page.keyboard.press('Tab');
    await page.addScriptTag({ path: axePath });
    const metrics = await page.evaluate(async () => {
      const visible = (element: Element) => element.getClientRects().length > 0;
      const mismatchedColumns = [...document.querySelectorAll('table')].flatMap(table => { const headers = [...table.querySelectorAll('th')]; return [...table.querySelectorAll('tbody tr')].flatMap(row => [...row.querySelectorAll('td')].flatMap((cell, i) => headers[i] && getComputedStyle(headers[i]).textAlign !== getComputedStyle(cell).textAlign ? [i] : [])); });
      const css = [...document.styleSheets].map(sheet => { try { return [...sheet.cssRules].map(rule => rule.cssText).join('\n'); } catch { return ''; } }).join('\n');
      const missingClasses = [...new Set([...document.querySelectorAll('[class]')].flatMap(element => [...element.classList]))].filter(name => !css.includes('.' + name));
      const missingLabels = [...document.querySelectorAll<HTMLInputElement>('input,select,textarea')].filter(element => visible(element) && !element.labels?.length && !element.hasAttribute('aria-label')).map(element => element.id);
      const previous = document.activeElement as HTMLElement | null, missingFocus: string[] = [];
      for (const element of document.querySelectorAll<HTMLElement>('a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]')) {
        if (!visible(element) || element.closest('[inert]')) continue; element.focus({ preventScroll: true }); const style = getComputedStyle(element);
        if (document.activeElement === element && (parseFloat(style.outlineWidth) < 2 || style.outlineStyle === 'none')) missingFocus.push(element.id || element.className);
      }
      previous?.focus({ preventScroll: true });
      const axe = await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } });
      return { h1: document.querySelectorAll('h1').length, viewportWidth: innerWidth, scrollWidth: document.documentElement.scrollWidth, mismatchedColumns, missingClasses, missingLabels, missingFocus, axe: axe.violations.map((item: any) => ({ id: item.id, impact: item.impact, nodes: item.nodes.map((node: any) => ({ target: node.target, summary: node.failureSummary })) })) };
    });
    await page.screenshot({ path: join(output, name + '.png'), fullPage: true });
    await page.screenshot({ path: join(output, name + '-viewport.png') }); snapshots.push({ name, ...metrics });
    assert.equal(metrics.h1, 1, name + ': h1'); assert.ok(metrics.scrollWidth <= metrics.viewportWidth, name + ': document overflow');
    for (const field of ['mismatchedColumns', 'missingClasses', 'missingLabels', 'missingFocus', 'axe'] as const) assert.deepEqual(metrics[field], [], name + ': ' + field);
  }
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fw-custom-page-heading');
  await clickText('新增任务', '.fw-custom-page-heading button');
  await page.waitForSelector('dialog[open]');
  await fill('#field-title', '远程 Web 实例 · 连通性验收');
  await fill('#field-description', '仅检查本地 fixture；状态码仅代表 HTTP 可达，未验证解题结果。');
  await fill('#field-sourceUrl', fixtureBase + '/platform');
  const targets = [fixtureBase + '/ok', fixtureBase + '/forbidden', fixtureBase + '/redirect', fixtureBase + '/fallback', refusedUrl];
  await fill('#field-targetUrls', targets.join('\n') + '\n' + targets[0]);
  assert.equal(await page.$eval('#field-allowShell', (element: HTMLInputElement) => element.checked), false);
  assert.equal(await page.$eval('#field-autoRun', (element: HTMLInputElement) => element.checked), false);
  await snapshot('desktop-dialog');
  await page.setViewport({ width: 390, height: 844 }); await snapshot('narrow-dialog');
  await page.setViewport({ width: 1440, height: 900 });
  for (const [value, text] of [['javascript:alert(1)', '仅支持'], ['http://user:fixture@127.0.0.1/', '账号密码'], [Array.from({ length: 17 }, (_, index) => fixtureBase + '/many/' + index).join('\n'), '最多添加 16']]) {
    await fill('#field-targetUrls', value); await clickText('创建任务');
    await page.waitForFunction((text: string) => document.querySelector('dialog .field-error')?.textContent?.includes(text), {}, text);
    assert.equal(await page.$eval('#field-targetUrls', (element: HTMLTextAreaElement) => element.getAttribute('aria-invalid')), 'true');
    assert.equal(await page.$eval('#field-targetUrls', (element: HTMLTextAreaElement) => element.getAttribute('aria-describedby')?.split(' ').includes('field-targetUrls-error')), true);
    assert.equal(await page.$eval('#field-targetUrls-error', (element: Element) => element.parentElement?.querySelector('textarea')?.id), 'field-targetUrls');
    assert.equal((await fetch(base + '/api/tasks').then(response => response.json()) as TaskRecord[]).length, 0);
    if (value === 'javascript:alert(1)') {
      await page.$eval('#field-targetUrls-error', (element: Element) => element.scrollIntoView({ block: 'center' })); await snapshot('desktop-target-error');
      await page.setViewport({ width: 390, height: 844 }); await page.$eval('#field-targetUrls-error', (element: Element) => element.scrollIntoView({ block: 'center' })); await snapshot('narrow-target-error');
      await page.setViewport({ width: 1440, height: 900 });
    }
  }
  interactions.push('reject non-HTTP URL, embedded credentials and more than 16 targets before task creation');
  await fill('#field-targetUrls', targets.join('\n') + '\n' + targets[0]);
  assert.equal(await page.$eval('#field-targetUrls', (element: HTMLTextAreaElement) => element.hasAttribute('aria-invalid')), false);
  assert.equal(await page.$eval('#field-targetUrls-error', (element: Element) => element.textContent), '');
  const creation = page.waitForResponse((response: any) => response.url() === base + '/api/tasks' && response.request().method() === 'POST');
  await clickText('创建任务'); assert.equal((await creation).status(), 201);
  await page.waitForSelector('dialog[open]', { hidden: true }); await page.waitForSelector('.fw-custom-remote-targets');
  const tasks = await fetch(base + '/api/tasks').then(response => response.json()) as TaskRecord[]; assert.equal(tasks.length, 1);
  const task = tasks[0], id = task.id; assert.deepEqual(task.targetUrls, targets); assert.equal(task.allowShell, false); assert.equal(task.autoRun, false); assert.deepEqual(task.targetChecks, []);
  const challenge = JSON.parse(await readFile(join(task.workspacePath, 'challenge.json'), 'utf8')); assert.deepEqual(challenge.targetUrls, targets);
  assert.equal(await page.$$eval('.fw-custom-target .status', (elements: Element[]) => elements.filter(element => element.textContent === '未检查').length), 5);
  interactions.push('create with multiline targets, duplicate removed, no Shell or automatic run, persist challenge target URLs');
  const checksPath = '/api/tasks/' + id + '/check-targets';
  async function beginCheck() {
    const request = page.waitForRequest((request: any) => request.url() === base + checksPath && request.method() === 'POST');
    await clickText('测试连通性'); await request;
    await page.waitForFunction((id: string) => document.getElementById('check-targets-' + id)?.getAttribute('aria-busy') === 'true', {}, id);
  }
  await beginCheck();
  assert.equal(await page.$eval('#check-targets-' + id, (element: HTMLButtonElement) => element.disabled), true);
  const pendingButtons = await page.$$eval('.fw-custom-detail-header button', (buttons: HTMLButtonElement[]) => buttons.map(button => ({ text: button.textContent?.trim(), disabled: button.disabled })));
  assert.equal(pendingButtons.find((button: any) => button.text === '运行 Agent 测试')?.disabled, true);
  assert.equal(pendingButtons.find((button: any) => button.text === '重试')?.disabled, true);
  assert.equal(pendingButtons.find((button: any) => button.text === '取消')?.disabled, false);
  await page.$eval('#check-targets-' + id, (button: HTMLButtonElement) => { button.click(); button.click(); });
  await page.click('#tab-writeup'); assert.equal(await page.$eval('.fw-custom-section-heading button', (button: HTMLButtonElement) => button.disabled), true);
  await page.click('#tab-overview');
  assert.equal(apiRequests.filter(request => request.path === checksPath && request.method === 'POST').length, 1);
  await clickText('取消', '.fw-custom-detail-header button');
  await page.waitForFunction((id: string) => !document.getElementById('check-targets-' + id)?.hasAttribute('aria-busy'), {}, id);
  assert.ok((await getTask(id)).targetChecks.some(check => check.error === '检查已取消。'));
  interactions.push('pending survives SSE, duplicate clicks do not send requests, run/retry/WP disabled, cancel remains enabled and aborts check');
  await beginCheck();
  await page.waitForFunction((id: string) => !document.getElementById('check-targets-' + id)?.hasAttribute('aria-busy'), {}, id);
  const checked = await getTask(id); assert.equal(checked.targetChecks.length, 5);
  const expected = [[targets[0], true, 200], [targets[1], true, 403], [targets[2], true, 302], [targets[3], true, 200], [targets[4], false, undefined]] as const;
  for (const [url, reachable, statusCode] of expected) { const result = checked.targetChecks.find(check => check.url === url); assert.ok(result); assert.equal(result.reachable, reachable); assert.equal(result.statusCode, statusCode); assert.equal(typeof result.latencyMs, 'number'); assert.ok(!Number.isNaN(Date.parse(result.checkedAt))); }
  assert.equal(checked.targetChecks.find(check => check.url === targets[2])?.redirectUrl, fixtureBase + '/redirected');
  assert.equal(observations.filter(item => item.path === '/redirected').length, 0); assert.ok(observations.some(item => item.path === '/fallback' && item.method === 'HEAD')); assert.ok(observations.some(item => item.path === '/fallback' && item.method === 'GET')); assert.ok(observations.every(item => !item.credentials));
  assert.equal(apiRequests.filter(request => request.path === checksPath && request.method === 'POST').length, 2);
  await page.waitForFunction(() => [...document.querySelectorAll('.fw-custom-target')].some(element => element.textContent?.includes('HTTP 403') && element.textContent?.includes('可达')));
  assert.equal(await page.$$eval('.fw-custom-target .status', (elements: Element[]) => elements.filter(element => element.textContent === '可达').length), 4);
  assert.equal(await page.$$eval('.fw-custom-target .status', (elements: Element[]) => elements.filter(element => element.textContent === '未连通').length), 1);
  interactions.push('real HEAD success, HTTP 403 remains reachable, redirect recorded without following, HEAD 405 falls back to GET, connection refusal recorded');
  const artifact = JSON.parse(await readFile(join(task.workspacePath, 'artifacts/remote-checks.json'), 'utf8')); assert.deepEqual(artifact.checks, checked.targetChecks);
  const files = await fetch(base + '/api/tasks/' + id + '/files').then(response => response.json()) as { path: string }[]; assert.ok(files.some(file => file.path === 'artifacts/remote-checks.json'));
  await snapshot('desktop-results'); await page.setViewport({ width: 390, height: 844 }); await snapshot('narrow-results');
  await page.click('#tab-prompt'); await clickText('生成预览'); await page.waitForSelector('pre.fw-custom-code');
  const prompt = await page.$eval('pre.fw-custom-code', (element: Element) => element.textContent || '');
  for (const target of targets) assert.ok(prompt.includes(target)); assert.ok(prompt.includes('403')); assert.ok(prompt.includes('没有联网工具')); assert.ok(prompt.includes('未收到 HTTP 响应'));
  assert.equal((await fetch(base + '/api/models').then(response => response.json()) as unknown[]).length, 0);
  await clickText('运行 Agent 测试', '.fw-custom-detail-header button');
  await page.waitForFunction(() => document.querySelector('.fw-custom-detail-meta .status')?.textContent === '需要补充');
  assert.equal((await getTask(id)).status, 'needs_input'); assert.equal((await getTask(id)).allowShell, false);
  assert.ok(!apiRequests.some(request => /^\/api\/models(?:\/|$)/.test(request.path) && request.method !== 'GET'));
  interactions.push('saved JSON artifact exposed in file list, prompt contains actual target/check evidence and no-network-tool limit, run without models needs input without paid requests');
  assert.deepEqual(errors, []); passed = true;
} finally {
  await writeFile(join(output, 'metrics.json'), JSON.stringify({ status: passed ? 'passed' : 'failed', browserVersion, errors, interactions, snapshots, observations, apiRequests, generationRequests: 0, fixtureOnly: true }, null, 2) + '\n');
  await browser?.close(); await app?.close(); fixture.stop(true); closedListener.stop(true);
  const withinTmp = relative(resolve(tmpdir()), resolve(directory)); assert.ok(withinTmp && !withinTmp.startsWith('..') && !isAbsolute(withinTmp), 'Unexpected cleanup path');
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(JSON.stringify({ status: 'passed', screenshots: snapshots.length, interactionGroups: interactions.length, errors, generationRequests: 0 }));
