import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ModelCatalog } from '../src/model-catalog';
import { createApp } from '../src/server';
import type { Bootstrap, ModelConfig } from '../src/types';

// Targeted follow-up to the remote-target review; uses existing tools and local fixtures.
const modules = join(homedir(), '.bun/install/global/node_modules');
const puppeteerPath = join(modules, 'puppeteer-core/lib/puppeteer/puppeteer-core.js');
const axePath = join(modules, 'axe-core/axe.min.js');
const executablePath = process.env.CTF_REVIEW_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
for (const file of [puppeteerPath, axePath, executablePath]) assert.ok(existsSync(file), 'Existing review tool is unavailable: ' + file);
const { default: puppeteer } = await import(pathToFileURL(puppeteerPath).href);
const directory = await mkdtemp(join(tmpdir(), 'flagdock-model-routing-ui-'));
const output = resolve(process.env.CTF_REVIEW_OUTPUT || 'review/model-routing');
await mkdir(output, { recursive: true });
let modelRequests = 0;
const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { modelRequests++; return new Response('A model request was not expected.', { status: 500 }); } });
let app: Awaited<ReturnType<typeof createApp>> | undefined, browser: any;
const errors: string[] = [], externalRequests: string[] = [], snapshots: unknown[] = [], interactions: string[] = [];
const apiRequests: { path: string; method: string }[] = [];
let browserVersion = '', passed = false;
try {
  const modelCatalog = new ModelCatalog({ cachePath: join(directory, 'catalog.json'), loader: async () => ({}) });
  app = await createApp({ dataDir: join(directory, 'data'), port: 0, modelCatalog });
  const base = 'http://127.0.0.1:' + app.server.port;
  browser = await puppeteer.launch({ executablePath, headless: true, userDataDir: join(directory, 'browser'), args: ['--no-sandbox', '--disable-gpu', '--no-first-run', '--disable-background-networking'] });
  browserVersion = await browser.version();
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  await page.setBypassCSP(true);
  await page.setRequestInterception(true);
  page.on('pageerror', (error: Error) => errors.push(error.message));
  page.on('request', (request: any) => {
    const url = new URL(request.url());
    if (url.origin === base) { if (url.pathname.startsWith('/api/')) apiRequests.push({ path: url.pathname, method: request.method() }); void request.continue(); }
    else if (['data:', 'about:'].includes(url.protocol)) void request.continue();
    else { externalRequests.push(url.origin); void request.abort(); }
  });
  async function fill(selector: string, value: string) {
    await page.$eval(selector, (element: HTMLInputElement, value: string) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); }, value);
  }
  async function clickText(text: string, selector = 'button') {
    const handle = await page.evaluateHandle((text: string, selector: string) => [...document.querySelectorAll(selector)].find(element => element.textContent?.trim() === text), text, selector);
    const target = handle.asElement(); assert.ok(target, 'Missing action: ' + text); await target.click(); await handle.dispose();
  }
  async function bootstrap(): Promise<Bootstrap> { return fetch(base + '/api/bootstrap').then(response => response.json()) as Promise<Bootstrap>; }
  async function save(expected: string) {
    const response = page.waitForResponse((response: any) => /^\/api\/models(?:\/|$)/.test(new URL(response.url()).pathname) && ['POST', 'PATCH'].includes(response.request().method()));
    await clickText('保存模型');
    const saved = await response; assert.ok(saved.ok());
    const model = await saved.json() as ModelConfig;
    await page.waitForFunction((text: string) => [...document.querySelectorAll('.toast')].some(element => element.textContent === text), {}, expected);
    assert.equal(await page.$eval('#field-name', (element: HTMLInputElement) => element.value), model.name);
    return model;
  }
  async function snapshot(name: string) {
    await page.$eval('#model-routing-help', (element: Element) => element.scrollIntoView({ block: 'center' }));
    await page.keyboard.press('Tab');
    await page.addScriptTag({ path: axePath });
    const metrics = await page.evaluate(async () => {
      const visible = (element: Element) => element.getClientRects().length > 0;
      const missingLabels = [...document.querySelectorAll<HTMLInputElement>('input,select,textarea')].filter(element => visible(element) && !element.labels?.length && !element.hasAttribute('aria-label')).map(element => element.id);
      const css = [...document.styleSheets].map(sheet => { try { return [...sheet.cssRules].map(rule => rule.cssText).join('\n'); } catch { return ''; } }).join('\n');
      const missingClasses = [...new Set([...document.querySelectorAll('[class]')].flatMap(element => [...element.classList]))].filter(name => !css.includes('.' + name));
      const previous = document.activeElement as HTMLElement | null, missingFocus: string[] = [];
      for (const element of document.querySelectorAll<HTMLElement>('a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]')) {
        if (!visible(element) || element.closest('[inert]')) continue; element.focus({ preventScroll: true }); const style = getComputedStyle(element);
        if (document.activeElement === element && (parseFloat(style.outlineWidth) < 2 || style.outlineStyle === 'none')) missingFocus.push(element.id || element.className);
      }
      previous?.focus({ preventScroll: true });
      const axe = await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } });
      return { h1: document.querySelectorAll('h1').length, viewportWidth: innerWidth, scrollWidth: document.documentElement.scrollWidth, help: document.getElementById('model-routing-help')?.textContent, missingLabels, missingClasses, missingFocus, axe: axe.violations.map((item: any) => ({ id: item.id, impact: item.impact, nodes: item.nodes.map((node: any) => ({ target: node.target, summary: node.failureSummary })) })) };
    });
    await page.screenshot({ path: join(output, name + '.png'), fullPage: true });
    await page.screenshot({ path: join(output, name + '-viewport.png') }); snapshots.push({ name, ...metrics });
    assert.equal(metrics.h1, 1); assert.ok(metrics.scrollWidth <= metrics.viewportWidth, name + ': document overflow');
    for (const field of ['missingLabels', 'missingClasses', 'missingFocus', 'axe'] as const) assert.deepEqual(metrics[field], [], name + ': ' + field);
  }
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(base + '/#models', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#field-name');
  assert.match(await page.$eval('#model-routing-help', (element: Element) => element.textContent || ''), /主要执行：尚未指定/);
  await fill('#field-name', '本地验收模型 A');
  await fill('#field-baseUrl', 'http://127.0.0.1:' + fixture.port + '/v1');
  await fill('#field-modelId', 'local-fixture-a');
  const first = await save('模型配置已保存，已设为主要执行模型。');
  assert.equal((await bootstrap()).routing.primaryModelId, first.id);
  assert.match(await page.$eval('#model-routing-help', (element: Element) => element.textContent || ''), /主要执行：本地验收模型 A/);
  await snapshot('desktop-auto-primary');
  await page.setViewport({ width: 390, height: 844 }); await snapshot('narrow-auto-primary');
  await page.setViewport({ width: 1440, height: 900 });
  await clickText('打开模型路由', '#model-routing-help a');
  await page.waitForSelector('#field-primaryModelId');
  assert.equal(await page.$eval('#field-primaryModelId', (element: HTMLSelectElement) => element.value), first.id);
  interactions.push('saving the unique enabled tool model sets primary, updates help and toast, routing page has the new ID without reloading');
  await page.click('a[href="#models"]'); await page.waitForSelector('#field-name');
  await fill('#field-name', '本地验收模型 A（已更新）');
  await save('模型配置已保存，当前用于主要执行。');
  assert.equal((await bootstrap()).routing.primaryModelId, first.id);
  interactions.push('editing the selected primary preserves routing and reports its current execution role');
  await clickText('新增模型', '.fw-custom-page-heading button');
  await fill('#field-name', '本地验收模型 B');
  await fill('#field-baseUrl', 'http://127.0.0.1:' + fixture.port + '/v1');
  await fill('#field-modelId', 'local-fixture-b');
  const second = await save('模型配置已保存，可在模型路由中调整主要执行模型。');
  assert.notEqual(second.id, first.id); assert.equal((await bootstrap()).routing.primaryModelId, first.id);
  interactions.push('saving another eligible model preserves the existing primary and explains where to change it');
  await clickText('打开模型路由', '#model-routing-help a'); await page.waitForSelector('#field-primaryModelId');
  await page.select('#field-primaryModelId', '');
  await clickText('保存路由');
  await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(element => element.textContent === '模型路由已保存。'));
  assert.equal((await bootstrap()).routing.primaryModelId, null);
  await page.click('a[href="#models"]'); await page.waitForSelector('#field-name');
  await fill('#field-name', '本地验收模型 B（待分配）');
  await save('模型配置已保存，请到模型路由选择主要执行模型。');
  assert.equal((await bootstrap()).routing.primaryModelId, null);
  assert.match(await page.$eval('#model-routing-help', (element: Element) => element.textContent || ''), /主要执行：尚未指定/);
  await snapshot('desktop-manual-routing');
  await page.setViewport({ width: 390, height: 844 }); await snapshot('narrow-manual-routing');
  await clickText('打开模型路由', '#model-routing-help a'); await page.waitForSelector('#field-primaryModelId');
  assert.equal(await page.$eval('#field-primaryModelId', (element: HTMLSelectElement) => element.value), '');
  interactions.push('with two eligible models and primary deliberately cleared, saving leaves it unset, reports the required routing action and provides a working link');
  assert.equal(modelRequests, 0); assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
  assert.ok(!apiRequests.some(request => /\/test$|\/discover$/.test(request.path))); passed = true;
} finally {
  await writeFile(join(output, 'metrics.json'), JSON.stringify({ status: passed ? 'passed' : 'failed', browserVersion, errors, interactions, snapshots, apiRequests, externalRequests, generationRequests: modelRequests, fixtureOnly: true, modelCatalog: 'injected empty local loader' }, null, 2) + '\n');
  await browser?.close(); await app?.close(); fixture.stop(true);
  const target = resolve(directory), withinTmp = relative(resolve(tmpdir()), target);
  assert.ok(basename(target).startsWith('flagdock-model-routing-ui-') && withinTmp && withinTmp !== '..' && !withinTmp.startsWith('..' + sep) && !isAbsolute(withinTmp), 'Unexpected cleanup path');
  await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(JSON.stringify({ status: 'passed', screenshots: snapshots.length, interactionGroups: interactions.length, errors, generationRequests: modelRequests }));
