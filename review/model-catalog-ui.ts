import puppeteer from 'file:///C:/Users/Anesthesia/.bun/install/global/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { createApp } from '../src/server';
import { ModelCatalog } from '../src/model-catalog';

const directory = await mkdtemp(join(tmpdir(), 'ctf-model-catalog-ui-'));
const output = resolve('review/model-catalog');
await mkdir(output, { recursive: true });
const KEY = 'fixture-catalog-ui-key';
let generationRequests = 0;
const catalogPayloadKeys: string[][] = [];
const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  if (request.method !== 'GET') { generationRequests++; return new Response(null, { status: 405 }); }
  return Response.json({ data: [{ id: 'fixture-light', name: '轻量测试模型' }, { id: 'fixture-strong', name: '复杂任务模型' }] });
} });
const fixtureBase = 'http://127.0.0.1:' + fixture.port;
const catalog = new ModelCatalog({ cachePath: join(directory, 'catalog.json'), loader: async () => ({ fixture: { id: 'fixture', name: '本地测试目录', api: fixtureBase + '/v1', models: {
  'fixture-light': { id: 'fixture-light', limit: { context: 262144 } },
  'fixture-strong': { id: 'fixture-strong', limit: { context: 524288 } },
} } }) });
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
const errors: string[] = [], interactions: string[] = [], snapshots: unknown[] = [];
const check = (value: unknown, message: string) => { if (!value) throw new Error(message); };
try {
  app = await createApp({ dataDir: join(directory, 'data'), port: 0, modelCatalog: catalog });
  const base = 'http://127.0.0.1:' + app.server.port;
  browser = await puppeteer.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setBypassCSP(true);
  page.on('pageerror', error => errors.push(String(error)));
  page.on('dialog', dialog => void dialog.accept());
  page.setDefaultTimeout(12000);
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (!request.url().endsWith('/api/model-catalog/lookup')) { void request.continue(); return; }
    const data = JSON.parse(request.postData() || '{}'); catalogPayloadKeys.push(Object.keys(data));
    if (data.modelId === 'fixture-slow') { void (async () => { await Bun.sleep(700); if (!request.isInterceptResolutionHandled()) await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'matched', source: 'models.dev', contextWindow: 1048576, providerName: '慢响应目录', modelId: 'fixture-slow', message: '测试目录建议' }) }).catch(() => {}); })(); return; }
    if (data.modelId === 'fixture-unavailable') { void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'unavailable', source: 'models.dev', message: '暂时无法访问 models.dev，请手动填写上下文窗口。' }) }); return; }
    void request.continue();
  });
  async function fill(selector: string, value: string) {
    await page.$eval(selector, (element: any, value) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); }, value);
  }
  async function clickText(text: string) {
    const handle = await page.evaluateHandle(text => [...document.querySelectorAll('button')].find(e => e.textContent?.trim() === text), text);
    const button = handle.asElement(); if (!button) throw new Error('Missing button: ' + text); await button.click(); await handle.dispose();
  }
  const context = () => page.$eval('#field-contextWindow', (e: any) => e.value);
  async function waitContext(value: string) { await page.waitForFunction(value => (document.querySelector('#field-contextWindow') as HTMLInputElement)?.value === value, {}, value); }
  async function waitCatalog() { await page.waitForFunction(() => !document.querySelector('#model-catalog-refresh')?.hasAttribute('aria-busy')); }
  async function snapshot(name: string) {
    await page.keyboard.press('Tab');
    await page.addScriptTag({ path: 'C:/Users/Anesthesia/.bun/install/global/node_modules/axe-core/axe.min.js' });
    const metrics = await page.evaluate(async () => {
      const visible = (e: Element) => e.getClientRects().length > 0;
      const missingLabels = [...document.querySelectorAll<HTMLInputElement>('input,select,textarea')].filter(e => visible(e) && !e.labels?.length && !e.hasAttribute('aria-label')).map(e => e.id);
      const missingFocus: string[] = [];
      for (const e of document.querySelectorAll<HTMLElement>('a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary')) {
        if (!visible(e)) continue; e.focus({ preventScroll: true }); const style = getComputedStyle(e); if (document.activeElement === e && (parseFloat(style.outlineWidth) < 2 || style.outlineStyle === 'none')) missingFocus.push(e.id || e.className || e.tagName);
      }
      const axe = await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } });
      return { h1: document.querySelectorAll('h1').length, viewport: innerWidth, width: document.documentElement.scrollWidth, missingLabels, missingFocus, axe: axe.violations.map((v: any) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n: any) => n.target) })) };
    });
    await page.evaluate(() => { (document.activeElement as HTMLElement)?.blur(); window.scrollTo(0, 0); });
    await page.screenshot({ path: join(output, name + '.png'), fullPage: true }); snapshots.push({ name, ...metrics });
    check(metrics.h1 === 1 && metrics.width <= metrics.viewport && !metrics.missingLabels.length && !metrics.missingFocus.length && !metrics.axe.length, 'Mechanical review failed: ' + name + ' ' + JSON.stringify(metrics));
  }
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(base + '/#models', { waitUntil: 'domcontentloaded' }); await page.waitForSelector('#field-baseUrl');
  await fill('#field-baseUrl', fixtureBase + '/v1'); await fill('#field-apiKey', KEY);
  const discovery = page.waitForResponse(r => r.url().endsWith('/api/models/discover')); await clickText('获取模型列表'); check((await discovery).ok(), 'Model discovery failed');
  await page.waitForSelector('#field-discoveredModel', { visible: true }); await page.select('#field-discoveredModel', 'fixture-light'); await waitContext('262144');
  check((await page.$eval('#model-catalog-status', e => e.textContent))?.includes('models.dev'), 'Source attribution missing');
  interactions.push('discover selection auto-fills real local catalog value', 'catalog request excludes API Key');
  await snapshot('desktop-models');
  await fill('#field-contextWindow', '180000'); await page.click('#model-catalog-refresh'); await waitCatalog(); check(await context() === '180000', 'Refresh erased manual context');
  await page.click('#model-catalog-apply'); await waitContext('262144'); interactions.push('manual context survives refresh', 'explicit apply uses directory value');
  await fill('#field-modelId', 'fixture-strong'); await waitContext('524288'); interactions.push('manual Model ID change triggers auto-fill');
  const slow = page.waitForRequest(r => r.url().endsWith('/api/model-catalog/lookup') && r.postData()?.includes('fixture-slow') === true);
  await fill('#field-modelId', 'fixture-slow'); await slow; await fill('#field-contextWindow', '190000'); await Bun.sleep(900); check(await context() === '190000', 'In-flight catalog response erased manual context');
  interactions.push('in-flight response preserves context edit');
  const slowAgain = page.waitForRequest(r => r.url().endsWith('/api/model-catalog/lookup') && r.postData()?.includes('fixture-slow') === true); await page.click('#model-catalog-refresh'); await slowAgain;
  await fill('#field-modelId', 'fixture-light'); await waitContext('262144'); await Bun.sleep(900); check(await context() === '262144', 'Stale response replaced latest model context'); interactions.push('stale model response discarded');
  await fill('#field-contextWindow', '200000'); await fill('#field-name', '目录自动填写验收');
  const save = page.waitForResponse(r => r.url() === base + '/api/models' && r.request().method() === 'POST'); await clickText('保存模型'); check((await save).ok(), 'Could not save manual context');
  await page.waitForFunction(() => document.querySelector('.fw-custom-model-save-bar .help')?.textContent === '已保存配置'); await Bun.sleep(600);
  check(await context() === '200000', 'Opening saved config overwrote saved context'); check((await page.$eval('#field-apiKey', (e: any) => e.value)) === '', 'Saved credential echoed');
  await page.click('#model-catalog-refresh'); await waitCatalog(); check(await context() === '200000', 'Saved context erased on refresh');
  check(await page.$eval('.fw-custom-model-save-bar .help', e => e.textContent) === '已保存配置', 'Catalog-only refresh marked configuration dirty'); interactions.push('saved custom context retained on load and refresh', 'metadata refresh does not mark dirty');
  await page.click('#model-catalog-apply'); await waitContext('262144'); check(await page.$eval('.fw-custom-model-save-bar .help', e => e.textContent) === '有未保存的修改', 'Applying changed context did not mark dirty');
  await fill('#field-modelId', 'unknown-model'); await Bun.sleep(650); check(await context() === '262144', 'Missing ID changed context'); check((await page.$eval('#model-catalog-status', e => e.textContent))?.includes('手动'), 'Missing ID feedback lacks manual fallback');
  await fill('#field-modelId', 'fixture-unavailable'); await Bun.sleep(600); check(await context() === '262144', 'Unavailable catalog changed context');
  await page.setViewport({ width: 390, height: 844 }); await snapshot('narrow-manual-fallback');
  const patch = page.waitForResponse(r => new URL(r.url()).pathname.startsWith('/api/models/') && r.request().method() === 'PATCH'); await clickText('保存模型'); check((await patch).ok(), 'Catalog outage blocked saving'); interactions.push('unknown model preserves value with manual fallback', 'catalog unavailable preserves value and permits save');
  await page.setViewport({ width: 1440, height: 1000 }); await page.goto(base + '/#tasks', { waitUntil: 'domcontentloaded' }); await page.waitForSelector('h1'); await snapshot('desktop-tasks');
  check(catalogPayloadKeys.every(keys => !keys.some(key => /api.?key|secret|token/i.test(key))), 'Credential included in catalog request');
  check(generationRequests === 0 && errors.length === 0, 'Unexpected generation request or browser error');
} finally {
  await writeFile(join(output, 'metrics.json'), JSON.stringify({ errors, interactions, snapshots, catalogPayloadKeys, generationRequests }, null, 2));
  await browser?.close(); await app?.close(); fixture.stop(true);
  const rel = relative(resolve(tmpdir()), resolve(directory)); if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Unexpected cleanup path');
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(JSON.stringify({ status: 'passed', screenshots: snapshots.length, interactions: interactions.length, errors, generationRequests }));
