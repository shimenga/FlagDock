import puppeteer from 'file:///C:/Users/Anesthesia/.bun/install/global/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const phase = process.argv[2] === 'after' ? 'after' : 'before';
const base = process.env.REVIEW_URL || 'http://127.0.0.1:4317';
await mkdir(resolve('review', phase), { recursive: true });
console.log('Launching Edge');
const browser = await puppeteer.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, args: ['--no-sandbox', '--disable-gpu'] });
console.log('Opening review page');
const page = await browser.newPage();
await page.setBypassCSP(true);
const errors: string[] = [];
page.on('pageerror', error => errors.push(String(error)));
const results: any[] = [];
const check = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
async function clickText(text: string, selector = 'button') {
  const element = await page.evaluateHandle((text, selector) => [...document.querySelectorAll(selector)].find(e => e.textContent?.trim() === text), text, selector);
  const target = element.asElement();
  if (!target) throw new Error('Missing action: ' + text);
  await target.click(); await element.dispose();
}
async function fill(selector: string, value: string) {
  await page.$eval(selector, (element: any, value) => { element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); }, value);
}
async function route(name: string) {
  await page.click('[data-page="' + name + '"]');
  await page.waitForFunction(name => document.querySelector('[aria-current="page"]')?.getAttribute('data-page') === name, {}, name);
}
async function saveModel() {
  const response = page.waitForResponse(response => /\/api\/models(?:\/[^/]+)?$/.test(response.url()) && ['POST', 'PATCH'].includes(response.request().method()));
  await clickText('保存模型');
  check((await response).ok(), 'Model save request failed');
  await page.waitForFunction(() => document.querySelector('.fw-custom-model-editor .fw-custom-form-footer .help')?.textContent === '已保存配置');
}
async function snapshot(name: string) {
  await page.keyboard.press('Tab');
  await page.addScriptTag({ path: 'C:/Users/Anesthesia/.bun/install/global/node_modules/axe-core/axe.min.js' });
  const metrics = await page.evaluate(async () => {
    const visible = (e: Element) => e.getClientRects().length > 0;
    const mismatchedColumns = [...document.querySelectorAll('table')].flatMap(table => {
      const headers = [...table.querySelectorAll('th')];
      return [...table.querySelectorAll('tbody tr')].flatMap(row => [...row.querySelectorAll('td')].flatMap((cell, index) => headers[index] && getComputedStyle(headers[index]).textAlign !== getComputedStyle(cell).textAlign ? [index] : []));
    });
    const cssRules = [...document.styleSheets].flatMap(sheet => { try { return [...sheet.cssRules].map(rule => rule.cssText).join('\n'); } catch { return []; } }).join('\n');
    const missingClasses = [...new Set([...document.querySelectorAll('[class]')].flatMap(e => [...e.classList]))].filter(name => !cssRules.includes('.' + name));
    const missingLabels = [...document.querySelectorAll('input,select,textarea')].filter(e => visible(e) && !(e as HTMLInputElement).labels?.length && !e.hasAttribute('aria-label')).map(e => e.id);
    const focused = document.activeElement as HTMLElement | null;
    const missingFocus: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>('a[href],button:not(:disabled),input:not(:disabled),textarea,select,[tabindex="0"]')) {
      if (!visible(element) || element.closest('[inert]')) continue;
      element.focus({ preventScroll: true });
      const style = getComputedStyle(element);
      if (document.activeElement === element && (parseFloat(style.outlineWidth) < 2 || style.outlineStyle === 'none')) missingFocus.push(element.id || element.className);
    }
    focused?.focus({ preventScroll: true });
    const axe = await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } });
    return { h1: [...document.querySelectorAll('h1')].filter(visible).length, scrollWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth, mismatchedColumns, missingClasses, missingLabels, missingFocus, axe: axe.violations.map((v: any) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n: any) => ({ target: n.target, summary: n.failureSummary })) })) };
  });
  await page.screenshot({ path: resolve('review', phase, name + '.png'), fullPage: true });
  results.push({ name, ...metrics });
}
try {
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(base, { waitUntil: 'networkidle2' });
  await page.waitForSelector('h1');
  await page.keyboard.press('Tab');
  const existing = await page.evaluate(async () => (await fetch('/api/tasks')).json());
  if (!existing.length) {
    await snapshot('desktop-empty');
    await clickText('新增任务', '.fw-custom-page-heading button');
    await page.waitForSelector('dialog[open]');
    await fill('#field-title', '取证练习 · 一份需要复查的事件记录与附件证据');
    await fill('#field-description', '本地验收题目。请先检查所提供的证据，再记录可复现的步骤。结论仍未验证。\n长标识：' + 'record_'.repeat(24));
    await page.select('#field-category', 'forensics');
    await page.select('#field-difficulty', 'medium');
    await snapshot('desktop-new-task-dialog');
    await clickText('创建任务');
    await page.waitForSelector('dialog[open]', { hidden: true });
  } else { await page.locator('.fw-custom-task-row').click(); }
  await page.waitForSelector('.fw-custom-detail-title');
  await snapshot('desktop-tasks');
  for (const routeName of ['models', 'routing', 'settings']) { await route(routeName); await snapshot('desktop-' + routeName); }
  await page.setViewport({ width: 390, height: 844 });
  for (const routeName of ['tasks', 'models', 'routing', 'settings']) { await route(routeName); await snapshot('narrow-' + routeName); }
  await route('tasks');
  await clickText('新增任务', '.fw-custom-page-heading button');
  await snapshot('narrow-new-task-dialog');
  await clickText('取消', 'dialog button');
  if (phase === 'after') {
    await page.setViewport({ width: 1440, height: 900 });
    await clickText('运行任务');
    await page.waitForFunction(() => document.querySelector('.fw-custom-detail-error')?.textContent?.includes('配置主要执行模型'));
    await snapshot('desktop-needs-configuration');
    await route('models');
    await fill('#field-name', '本地验收模型');
    await fill('#field-baseUrl', 'http://127.0.0.1:1/v1');
    await fill('#field-modelId', 'fixture-only-no-paid-calls');
    await fill('#field-inputPricePerMillion', '0.1');
    await fill('#field-outputPricePerMillion', '0.2');
    await saveModel();
    await fill('#field-inputPricePerMillion', '');
    await fill('#field-outputPricePerMillion', '');
    await saveModel();
    await fill('#field-name', '草稿在实时刷新后保留');
    await page.evaluate(async () => { await fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '触发实时刷新', description: 'UI 验收' }) }); });
    await new Promise(resolve => setTimeout(resolve, 1000));
    check(await page.$eval('#field-name', (e: any) => e.value) === '草稿在实时刷新后保留', 'SSE overwrote model draft');
    await fill('#field-name', '本地验收模型');
    await saveModel();
    const models = await page.evaluate(async () => (await fetch('/api/models')).json());
    const model = models.find((m: any) => m.name === '本地验收模型');
    check(model && model.inputPricePerMillion === undefined && model.outputPricePerMillion === undefined, 'Blank pricing did not clear');
    await route('routing');
    await page.select('#field-primaryModelId', model.id);
    await clickText('保存路由');
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('路由'));
    const routing = await page.evaluate(async () => (await fetch('/api/routing')).json());
    check(routing.primaryModelId === model.id, 'Routing did not save');
    await route('settings');
    await clickText('读取配对信息');
    await page.waitForSelector('#field-pairing-token');
    check(await page.$eval('#field-pairing-token', (e: any) => e.type) === 'password', 'Pairing token not masked');
    check(await page.$eval('#field-pairing-endpoint', (e: any) => e.value) === base, 'Pairing endpoint does not match');
    const copyLabels = await page.$$eval('.fw-custom-settings-main button', es => es.map(e => e.textContent?.trim()));
    check(copyLabels.includes('复制地址') && copyLabels.includes('复制 Token'), 'Pairing copy controls do not match extension');
    await route('tasks');
    await page.locator('.fw-custom-task-row').click();
    await page.locator('#tab-prompt').click();
    await clickText('生成预览');
    await page.waitForSelector('pre.fw-custom-code');
    await page.locator('#tab-writeup').click();
    await clickText('生成 WP');
    await page.waitForSelector('.fw-custom-writeup');
    check((await page.$eval('.fw-custom-writeup', e => e.textContent))?.includes('未验证'), 'WP has no unverified label');
    await page.click('#tab-files');
    await page.waitForSelector('.data-table');
    await page.setViewport({ width: 390, height: 844 });
    await snapshot('narrow-files');
    results.push({ interactions: ['create task', 'needs configuration state', 'save model', 'clear prices', 'preserve model draft on SSE', 'save routing', 'masked pairing with matching copy controls', 'preview prompt', 'generate and read local WP', 'narrow file table'] });
  }
} finally {
  await writeFile(resolve('review', phase, 'metrics.json'), JSON.stringify({ base, phase, errors, results }, null, 2));
  await browser.close();
}
console.log(JSON.stringify({ phase, errors, results: results.map(({name, axe, ...rest}) => ({ name, ...rest, axeViolations: axe?.length })) }, null, 2));
