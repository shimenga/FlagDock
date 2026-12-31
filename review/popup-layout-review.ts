import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// This review owns its temporary browser profile. It never connects to a workbench.
const root = path.resolve(import.meta.dirname, '..');
const phase = process.env.CTF_POPUP_REVIEW_PHASE || 'before';
if (!['before', 'after'].includes(phase)) throw new Error('CTF_POPUP_REVIEW_PHASE must be before or after.');
const output = path.join(root, 'review', 'popup-layout', phase);
await Promise.all(['before', 'after'].map(name => mkdir(path.join(root, 'review', 'popup-layout', name), { recursive: true })));
const puppeteerModule = path.join(homedir(), '.bun/install/global/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js');
const puppeteer = (await import(pathToFileURL(puppeteerModule).href)).default;
const axeSource = await readFile(path.join(homedir(), '.bun/install/global/node_modules/axe-core/axe.min.js'), 'utf8');
const executablePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const profilePrefix = path.resolve(tmpdir(), 'flagdock-popup-layout-');
const profile = await mkdtemp(profilePrefix);
const fakeConfig = { endpoint: 'http://127.0.0.1:1', token: 'popup-layout-review-fake-pairing-only' };
const failures: string[] = [];
const runtimeErrors: string[] = [];
const networkAttempts: Array<{ url: string; resourceType?: string }> = [];
const snapshots: any[] = [];
const evidence: any = {
  checkedAt: new Date().toISOString(), phase, executablePath,
  profile: 'isolated temporary profile',
  fakePairingOnly: true, networkPolicy: 'Block every HTTP and HTTPS request in reviewed extension targets.',
  native: { attempted: false }, snapshots, failures, runtimeErrors, networkAttempts,
  limitations: ['No user profile, competition page, workbench API, capture action, model, or real pairing code is used.', 'Explicit viewport tabs and synthetic challenge rows are supplemental layout checks, not native popup or real collection evidence.'],
  files: {},
};
for (const name of ['popup.html', 'popup.css', 'popup.js']) {
  evidence.files[name] = createHash('sha256').update(await readFile(path.join(root, 'extension', name))).digest('hex');
}
let browser: any;
const attached = new Map<any, Promise<any>>();
async function attach(target: any) {
  if (attached.has(target)) return attached.get(target);
  const result = (async () => {
    const session = await target.createCDPSession();
    session.on('Runtime.exceptionThrown', (event: any) => runtimeErrors.push(event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || 'Runtime exception'));
    session.on('Runtime.consoleAPICalled', (event: any) => {
      if (event.type === 'error') runtimeErrors.push(event.args.map((value: any) => value.description || value.value || value.type).join(' '));
    });
    session.on('Fetch.requestPaused', async (event: any) => {
      networkAttempts.push({ url: event.request.url, resourceType: event.resourceType });
      await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    });
    await session.send('Runtime.enable');
    await session.send('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] });
    return session;
  })();
  attached.set(target, result);
  return result;
}
async function ready(page: any) {
  await page.waitForFunction(() => Boolean(document.querySelector('#capture') && document.querySelector('#configuration')), { timeout: 8000 });
  await page.waitForFunction(() => Boolean((document.querySelector('#endpoint') as HTMLInputElement)?.value), { timeout: 8000 });
  await page.evaluate(() => document.fonts.ready);
}
async function snapshot(page: any, name: string, surface: 'native-popup' | 'extension-tab', expectedOpen: boolean, fixture = false) {
  await ready(page);
  const session = await attach(page.target());
  await session.send('Runtime.evaluate', { expression: axeSource, allowUnsafeEvalBlockedByCSP: true });
  await page.keyboard.press('Tab');
  const metrics = await page.evaluate(async () => {
    const visible = (element: Element) => {
      if (!element.getClientRects().length || getComputedStyle(element).visibility === 'hidden') return false;
      // Chromium retains layout rectangles for descendants of a closed details element.
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor instanceof HTMLDetailsElement && !ancestor.open) {
          const summary = ancestor.querySelector(':scope > summary');
          if (!summary?.contains(element)) return false;
        }
      }
      return true;
    };
    const rect = (element: Element) => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth, scrollHeight: element.scrollHeight }; };
    const lineCount = (element: Element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const tops: number[] = [];
      while (walker.nextNode()) {
        if (!walker.currentNode.textContent?.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(walker.currentNode);
        for (const line of range.getClientRects()) if (line.width > 0 && !tops.some(top => Math.abs(top - line.top) < 2)) tops.push(line.top);
      }
      return tops.length;
    };
    const shortText = ['#open', '#capture', '#scan', '#save'].map(selector => {
      const element = document.querySelector(selector)!;
      return { selector, visible: visible(element), lines: lineCount(element), text: element.textContent?.trim(), rect: rect(element) };
    });
    const missingLabels = Array.from(document.querySelectorAll('input,select,textarea')).filter(visible).filter(element => {
      const field = element as HTMLInputElement;
      return !field.labels?.length && !field.getAttribute('aria-label') && !field.getAttribute('aria-labelledby');
    }).map(element => element.id || element.tagName);
    const previous = document.activeElement as HTMLElement | null;
    const focus = Array.from(document.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex]')).filter(visible).filter(element => !(element as HTMLButtonElement).disabled && (element as HTMLElement).tabIndex >= 0).map(element => {
      (element as HTMLElement).focus({ preventScroll: true });
      const style = getComputedStyle(element);
      return { element: element.id || element.tagName, visible: element.matches(':focus-visible'), outlineWidth: parseFloat(style.outlineWidth), outlineStyle: style.outlineStyle };
    });
    previous?.focus({ preventScroll: true });
    const axe = await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } });
    return {
      nativePopupView: (globalThis as any).chrome.extension.getViews({ type: 'popup' }).includes(window),
      innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio,
      root: rect(document.documentElement), body: rect(document.body),
      h1Count: document.querySelectorAll('h1').length, configurationOpen: (document.querySelector('#configuration') as HTMLDetailsElement).open,
      shortText, missingLabels, focus,
      axeViolations: axe.violations.map((item: any) => ({ id: item.id, impact: item.impact, nodes: item.nodes.map((node: any) => ({ target: node.target, failureSummary: node.failureSummary })) })),
    };
  });
  const item: any = { name, surface, fixture, viewportOverride: page.viewport(), ...metrics };
  if (surface === 'native-popup') {
    try { item.window = await session.send('Browser.getWindowForTarget'); } catch (error) { item.windowBoundsUnavailable = String(error); }
  }
  snapshots.push(item);
  if (metrics.h1Count !== 1) failures.push(name + ': expected exactly one h1');
  if (metrics.configurationOpen !== expectedOpen) failures.push(name + ': unexpected configuration disclosure state');
  if (metrics.root.scrollWidth > metrics.root.clientWidth + 1 || metrics.body.scrollWidth > metrics.root.clientWidth + 1) failures.push(name + ': horizontal overflow');
  if (metrics.shortText.some((item: any) => item.visible && item.lines !== 1)) failures.push(name + ': a short action wraps across lines');
  if (metrics.missingLabels.length) failures.push(name + ': missing input labels');
  if (metrics.focus.some((item: any) => !item.visible || item.outlineWidth < 2 || item.outlineStyle === 'none')) failures.push(name + ': missing visible 2px keyboard focus');
  if (metrics.axeViolations.length) failures.push(name + ': axe WCAG violations');
  if (surface === 'native-popup') {
    if (!metrics.nativePopupView) failures.push(name + ': browser did not identify this view as an action popup');
    if (page.viewport() !== null) failures.push(name + ': native popup has a viewport override');
    if (Math.abs(metrics.root.width - 380) > 1 || Math.abs(metrics.body.width - 380) > 1) failures.push(name + ': native root/body width is not 380px');
  } else if (metrics.nativePopupView) failures.push(name + ': supplemental tab unexpectedly reports a popup view');
  await page.screenshot({ path: path.join(output, name + '.png'), fullPage: false, captureBeyondViewport: false });
}
try {
  browser = await puppeteer.launch({
    executablePath, headless: true, pipe: true, defaultViewport: null, userDataDir: profile, enableExtensions: true, timeout: 25000,
    args: ['--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--enable-unsafe-extension-debugging', '--window-size=1280,900'],
  });
  browser.on('targetcreated', (target: any) => {
    if (['page', 'other', 'service_worker', 'background_page'].includes(target.type())) void attach(target).catch(() => {});
  });
  evidence.browserVersion = await browser.version();
  const id = await browser.installExtension(path.join(root, 'extension'));
  evidence.extensionId = id;
  const url = 'chrome-extension://' + id + '/popup.html';
  const control = await browser.newPage();
  await attach(control.target());
  await control.goto(url, { waitUntil: 'load', timeout: 15000 });
  await ready(control);
  evidence.manifestVersion = await control.evaluate(() => (globalThis as any).chrome.runtime.getManifest().manifest_version);
  await control.evaluate(async () => (globalThis as any).chrome.storage.local.clear());
  const excluded = new Set([control.target()]);
  async function openNative() {
    const pending = browser.waitForTarget((target: any) => target.url() === url && !excluded.has(target), { timeout: 7000 }).then((target: any) => ({ target })).catch((error: any) => ({ error }));
    await control.evaluate(async () => {
      await Promise.race([(globalThis as any).chrome.action.openPopup(), new Promise((_, reject) => setTimeout(() => reject(new Error('chrome.action.openPopup timed out')), 5000))]);
    });
    const result = await pending;
    if (result.error) throw result.error;
    excluded.add(result.target);
    const page = await result.target.asPage();
    await attach(result.target);
    await ready(page);
    if (!await page.evaluate(() => (globalThis as any).chrome.extension.getViews({ type: 'popup' }).includes(window))) throw new Error('Target is not registered as a native popup view.');
    return page;
  }
  evidence.native.attempted = true;
  try {
    let popup = await openNative();
    await snapshot(popup, 'native-unconfigured', 'native-popup', true);
    await popup.locator('#endpoint').fill(fakeConfig.endpoint);
    await popup.locator('#token').fill(fakeConfig.token);
    await popup.locator('#save').click();
    await popup.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('已保存'), { timeout: 5000 });
    const stored = await control.evaluate(async () => (globalThis as any).chrome.storage.local.get(['endpoint', 'token']));
    if (stored.endpoint !== fakeConfig.endpoint || stored.token !== fakeConfig.token) failures.push('Native save did not persist the synthetic pairing values.');
    evidence.native.storageRoundTrip = stored.endpoint === fakeConfig.endpoint && stored.token === fakeConfig.token;
    await popup.close();
    popup = await openNative();
    await snapshot(popup, 'native-configured-collapsed', 'native-popup', false);
    await popup.close();
    evidence.native.outcome = 'completed';
  } catch (error) {
    evidence.native.outcome = 'blocked'; evidence.native.error = error instanceof Error ? error.message : String(error);
    failures.push('Native action popup review blocked: ' + evidence.native.error);
    for (const target of browser.targets()) {
      if (target.url() === url && target !== control.target()) { try { await (await target.asPage()).close(); } catch {} }
    }
  }
  for (const width of [380, 420]) {
    const page = await browser.newPage();
    await attach(page.target());
    await page.setViewport({ width, height: 760, deviceScaleFactor: 1 });
    await control.evaluate(async () => (globalThis as any).chrome.storage.local.clear());
    await page.goto(url, { waitUntil: 'load', timeout: 15000 });
    await snapshot(page, 'tab-' + width + '-unconfigured', 'extension-tab', true);
    await control.evaluate(async (value: any) => (globalThis as any).chrome.storage.local.set(value), fakeConfig);
    await page.reload({ waitUntil: 'load' });
    await snapshot(page, 'tab-' + width + '-configured-collapsed', 'extension-tab', false);
    if (width === 380) {
      await page.evaluate(() => {
        (document.querySelector('#scan-results') as HTMLElement).hidden = false;
        document.querySelector('#scan-summary')!.textContent = '3 题 · 仅用于布局的合成测试数据';
        const list = document.querySelector('#challenge-list')!; list.replaceChildren();
        for (let index = 1; index <= 3; index++) {
          const row = document.createElement('div'); row.className = 'fw-custom-item';
          const label = document.createElement('label'); label.className = 'fw-custom-item-label';
          const checkbox = document.createElement('input'); checkbox.type = 'checkbox';
          const title = document.createElement('span'); title.textContent = '合成长题名 ' + index + '：用于检查连续英文long_challenge_name_without_spaces_and_attachments_2026与中文自然换行';
          label.append(checkbox, title);
          const meta = document.createElement('div'); meta.className = 'fw-custom-item-meta';
          const state = document.createElement('span'); state.textContent = '未完成 · 颜色估计';
          const link = document.createElement('a'); link.href = '#layout-fixture'; link.textContent = '打开题目 ↗';
          meta.append(state, link); row.append(label, meta); list.append(row);
        }
      });
      await snapshot(page, 'tab-380-synthetic-long-list', 'extension-tab', false, true);
    }
    await page.close();
  }
} catch (error) {
  failures.push(error instanceof Error ? error.stack || error.message : String(error));
} finally {
  if (browser) await browser.close().catch(() => {});
  const resolved = path.resolve(profile);
  if (resolved.startsWith(profilePrefix) && path.dirname(resolved) === path.resolve(tmpdir())) {
    try { await rm(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }); evidence.temporaryProfileRemoved = true; }
    catch { evidence.temporaryProfileRemoved = false; failures.push('Temporary profile cleanup failed.'); }
  }
  if (runtimeErrors.length) failures.push('Popup emitted runtime errors.');
  if (networkAttempts.length) failures.push('Reviewed targets attempted HTTP or HTTPS network requests.');
  evidence.outcome = failures.length ? 'failed-or-partial' : 'passed';
  await writeFile(path.join(output, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(evidence, null, 2));
  if (failures.length) process.exitCode = 1;
}
