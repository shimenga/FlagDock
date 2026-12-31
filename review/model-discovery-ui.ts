import puppeteer from 'file:///C:/Users/Anesthesia/.bun/install/global/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { createApp } from '../src/server';

const directory = await mkdtemp(join(tmpdir(), 'ctf-model-discovery-ui-'));
const output = resolve('review/model-discovery');
await mkdir(output, { recursive: true });
const KEY = 'fixture-discovery-ui-key';
const observations: { path: string; method: string; authenticated: boolean }[] = [];
const longId = 'fixture-long-' + 'model'.repeat(40);
const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const url = new URL(request.url);
  observations.push({ path: url.pathname, method: request.method, authenticated: request.headers.get('authorization') === 'Bearer ' + KEY || request.headers.get('x-goog-api-key') === KEY });
  if (request.method !== 'GET') return Response.json({ error: 'No generation requests permitted.' }, { status: 405 });
  if (url.pathname === '/compat/models') return new Response(null, { status: 404 });
  if (url.pathname === '/compat/v1/models') return Response.json({ models: [{ slug: 'fixture-compatible-gateway', name: '网关格式模型' }] });
  if (url.pathname === '/denied/models') return Response.json({ error: 'Do not expose ' + KEY }, { status: 401 });
  if (url.pathname === '/empty/models') return Response.json({ data: [] });
  if (url.pathname === '/slow/models') { await Bun.sleep(700); return Response.json({ data: [{ id: 'late-result' }] }); }
  if (url.pathname === '/gemini/models') return Response.json({ models: [{ name: 'models/fixture-gemini', displayName: '本地 Gemini 模拟模型', supportedGenerationMethods: ['generateContent'] }] });
  return Response.json({ data: [{ id: 'fixture-light', name: '本地轻量模型' }, { id: 'fixture-strong', name: '本地较强模型' }, { id: longId, name: '长标识模型' }, { id: 'fixture-light' }] });
}});
const fixtureBase = 'http://127.0.0.1:' + fixture.port;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
const errors: string[] = [];
const snapshots: unknown[] = [];
const interactions: string[] = [];
const check = (value: unknown, message: string) => { if (!value) throw new Error(message); };
try {
  app = await createApp({ dataDir: directory, port: 0 });
  const base = 'http://127.0.0.1:' + app.server.port;
  browser = await puppeteer.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setBypassCSP(true);
  page.on('pageerror', error => errors.push(String(error)));
  page.on('dialog', dialog => void dialog.accept());
  page.setDefaultTimeout(12000);
  async function fill(selector: string, value: string) {
    await page.$eval(selector, (element: any, value) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); }, value);
  }
  async function clickText(text: string) {
    const element = await page.evaluateHandle(text => [...document.querySelectorAll('button')].find(e => e.textContent?.trim() === text), text);
    const button = element.asElement();
    if (!button) throw new Error('Missing button: ' + text);
    await button.click(); await element.dispose();
  }
  async function discover() {
    const response = page.waitForResponse(r => r.url().endsWith('/api/models/discover'));
    await clickText('获取模型列表');
    const result = await response;
    await page.waitForFunction(() => !document.querySelector('.fw-custom-model-id-control button')?.hasAttribute('aria-busy'));
    return result;
  }
  async function snapshot(name: string) {
    await page.keyboard.press('Tab');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.addScriptTag({ path: 'C:/Users/Anesthesia/.bun/install/global/node_modules/axe-core/axe.min.js' });
    const metrics = await page.evaluate(async () => {
      const visible = (e: Element) => e.getClientRects().length > 0;
      const missingLabels = [...document.querySelectorAll<HTMLInputElement>('input,select,textarea')].filter(e => visible(e) && !e.labels?.length && !e.hasAttribute('aria-label')).map(e => e.id);
      const missingFocus: string[] = [];
      for (const e of document.querySelectorAll<HTMLElement>('a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)')) {
        if (!visible(e)) continue;
        e.focus({ preventScroll: true });
        const style = getComputedStyle(e);
        if (document.activeElement === e && (parseFloat(style.outlineWidth) < 2 || style.outlineStyle === 'none')) missingFocus.push(e.id || e.className);
      }
      const css = [...document.styleSheets].map(s => { try { return [...s.cssRules].map(r => r.cssText).join('\n'); } catch { return ''; } }).join('\n');
      const missingClasses = [...new Set([...document.querySelectorAll('[class]')].flatMap(e => [...e.classList]))].filter(c => !css.includes('.' + c));
      const axe = await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } });
      return { h1: document.querySelectorAll('h1').length, viewport: innerWidth, width: document.documentElement.scrollWidth, missingLabels, missingFocus, missingClasses, axe: axe.violations.map((v: any) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n: any) => n.target) })) };
    });
    await page.screenshot({ path: join(output, name + '.png'), fullPage: true });
    snapshots.push({ name, ...metrics });
    check(metrics.h1 === 1 && metrics.width <= metrics.viewport && !metrics.missingLabels.length && !metrics.missingFocus.length && !metrics.missingClasses.length && !metrics.axe.length, 'Mechanical UI review failed: ' + name);
  }
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(base + '/#models', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#field-baseUrl');
  await fill('#field-baseUrl', fixtureBase + '/v1');
  await fill('#field-apiKey', KEY);
  check(await page.$eval('#field-name', (e: any) => e.value) === '', 'Fixture unexpectedly filled name');
  check((await discover()).ok(), 'Unsaved draft discovery failed');
  await page.waitForSelector('#field-discoveredModel', { visible: true });
  check((await page.$eval('#model-discovery-status', e => e.textContent))?.includes('3 个模型'), 'No deduped model count');
  check((await fetch(base + '/api/models').then(r => r.json()) as any[]).length === 0, 'Discovery persisted a configuration');
  await snapshot('desktop-results');
  await fill('#field-modelSearch', 'fixture-light');
  check(await page.$$eval('#field-discoveredModel option', es => es.length) === 2, 'Search did not filter models');
  await page.select('#field-discoveredModel', 'fixture-light');
  check(await page.$eval('#field-modelId', (e: any) => e.value) === 'fixture-light', 'Selected model ID was not copied');
  await fill('#field-name', '模型发现验收');
  await page.evaluate(async () => { await fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '模型草稿 SSE 验收' }) }); });
  await Bun.sleep(900);
  check(await page.$eval('#field-modelId', (e: any) => e.value) === 'fixture-light', 'SSE erased the selected model draft');
  check(await page.$eval('#field-modelSearch', (e: any) => e.value) === 'fixture-light', 'SSE erased discovery results');
  interactions.push('discover unsaved draft without name or Model ID', 'dedupe and search', 'select fills Model ID', 'no persistence before save', 'SSE preserves draft/results');
  const savedResponse = page.waitForResponse(r => r.url() === base + '/api/models' && r.request().method() === 'POST');
  await clickText('保存模型'); check((await savedResponse).ok(), 'Selected model could not be saved');
  await page.waitForFunction(() => document.querySelector('.fw-custom-model-save-bar .help')?.textContent === '已保存配置');
  check(await page.$eval('#field-apiKey', (e: any) => e.value) === '', 'Saved key was returned to the browser');
  check((await discover()).ok() && observations.at(-1)?.authenticated, 'Saved key was not reused');
  await fill('#field-modelSearch', 'no-such-fixture');
  check(await page.$eval('#field-discoveredModel', (e: any) => e.disabled), 'Empty search not disabled');
  check(await page.$eval('.fw-custom-model-save-bar .help', e => e.textContent) === '已保存配置', 'Searching marked saved configuration dirty');
  await fill('#field-modelSearch', '');
  await page.select('#field-discoveredModel', longId);
  await page.setViewport({ width: 390, height: 844 });
  await snapshot('narrow-long-model');
  interactions.push('save selected model', 'reuse saved key without displaying it', 'search leaves saved state unchanged', 'long model ID at narrow width');
  await fill('#field-baseUrl', fixtureBase + '/slow');
  const slowRequest = page.waitForRequest(r => r.url().endsWith('/api/models/discover'));
  await clickText('获取模型列表'); await slowRequest;
  await fill('#field-baseUrl', fixtureBase + '/v1');
  await Bun.sleep(1000);
  check(await page.$eval('.fw-custom-model-discovery-results', (e: any) => e.hidden), 'Stale response restored a model list');
  check((await page.$eval('#model-discovery-status', e => e.textContent))?.includes('连接信息已更改'), 'Stale request replaced current feedback');
  check((await discover()).ok(), 'Fetching after cancelled request failed');
  await fill('#field-baseUrl', fixtureBase + '/denied');
  check(!(await discover()).ok(), 'Denied fixture unexpectedly succeeded');
  const visible = await page.$eval('.fw-custom-model-editor', e => e.textContent || '');
  check(visible.includes('认证失败') && !visible.includes(KEY), 'Authentication feedback leaked provider error or lacks action');
  await snapshot('narrow-auth-error');
  await fill('#field-modelId', 'manual-after-discovery-error');
  const patchResponse = page.waitForResponse(r => new URL(r.url()).pathname.startsWith('/api/models/') && r.request().method() === 'PATCH');
  await clickText('保存模型'); check((await patchResponse).ok(), 'Manual model ID could not save after discovery failed');
  await page.waitForFunction(() => document.querySelector('.fw-custom-model-save-bar .help')?.textContent === '已保存配置');
  await fill('#field-baseUrl', fixtureBase + '/empty');
  check((await discover()).ok(), 'Valid empty list was treated as failure');
  check((await page.$eval('#model-discovery-status', e => e.textContent))?.includes('未返回模型'), 'Empty list feedback is missing');
  await page.select('#field-protocol', 'gemini');
  await fill('#field-baseUrl', fixtureBase + '/gemini');
  check((await discover()).ok(), 'Gemini discovery failed');
  await page.select('#field-discoveredModel', 'fixture-gemini');
  check(await page.$eval('#field-modelId', (e: any) => e.value) === 'fixture-gemini', 'Gemini prefix was not normalized');
  interactions.push('connection changes discard in-flight result', 'retry after cancellation', 'safe authentication error', 'manual ID saves after list failure', 'valid empty list feedback', 'Gemini discovery and normalized selection');
  await page.select('#field-protocol', 'openai-chat');
  await fill('#field-baseUrl', fixtureBase);
  check((await discover()).ok() && observations.at(-1)?.path === '/v1/models', 'Root URL did not use the versioned model endpoint');
  await fill('#field-baseUrl', fixtureBase + '/compat');
  check((await discover()).ok(), 'Compatible gateway fallback failed');
  check(observations.slice(-2).map(r => r.path).join(',') === '/compat/models,/compat/v1/models', 'Unexpected gateway endpoint fallback order');
  await page.select('#field-discoveredModel', 'fixture-compatible-gateway');
  check(await page.$eval('#field-modelId', (e: any) => e.value) === 'fixture-compatible-gateway', 'Gateway slug was not selectable');
  interactions.push('root URL discovers versioned models', 'fallback endpoint and models slug are selectable');
  check(observations.every(r => r.method === 'GET'), 'Generation request was made');
  check(!errors.length, 'Browser reported uncaught errors');
} finally {
  await writeFile(join(output, 'metrics.json'), JSON.stringify({ errors, snapshots, interactions, observations, generationRequests: observations.filter(r => r.method !== 'GET').length }, null, 2));
  await browser?.close();
  await app?.close();
  fixture.stop(true);
  const withinTmp = relative(resolve(tmpdir()), resolve(directory));
  if (!withinTmp || withinTmp.startsWith('..') || isAbsolute(withinTmp)) throw new Error('Refusing unexpected cleanup path');
  await rm(directory, { recursive: true, force: true });
}
console.log(JSON.stringify({ status: 'passed', screenshots: snapshots.length, interactions: interactions.length, errors, generationRequests: 0 }));
