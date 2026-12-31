import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from '../src/server';

// Reuses an existing browser automation installation; never installs dependencies.
const project = join(dirname(fileURLToPath(import.meta.url)), '..');
const puppeteerPath = join(homedir(), '.bun/install/global/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js');
const executablePath = process.env.CTF_REVIEW_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
if (!existsSync(puppeteerPath) || !existsSync(executablePath)) throw new Error('Review requires existing puppeteer-core and Edge; set CTF_REVIEW_BROWSER for the browser path.');
const { default: puppeteer } = await import(pathToFileURL(puppeteerPath).href);
const directory = await mkdtemp(join(tmpdir(), 'ctf-extension-review-'));
const app = await createApp({ dataDir: join(directory, 'data'), port: 0 });
const base = 'http://127.0.0.1:' + app.server.port;
const source = await readFile(join(project, 'extension/popup.js'), 'utf8');
const popupHtml = await readFile(join(project, 'extension/popup.html'), 'utf8');
assert.match(popupHtml, /<script\s+type="module"\s+src="popup\.js"/);
const collectorSource = source.slice(source.indexOf('function collectChallenge()'));
const downloadBody = 'fixture attachment from browser capture';
const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const path = new URL(request.url).pathname;
  if (path === '/files/challenge.txt') return new Response(request.method === 'HEAD' ? null : downloadBody, { headers: { 'Content-Type': 'text/plain', 'Content-Length': String(downloadBody.length) } });
  if (path === '/ctfd') return new Response('<!doctype html><title>Platform</title><div class="challenge-window" hidden><h2>Hidden challenge</h2><a download href="/files/hidden.txt">hidden</a></div><div class="modal show"><section class="modal-content"><h2 class="challenge-name">Web fixture</h2><span class="challenge-category">Web</span><p id="challenge-text">Inspect this local challenge.</p><input value="do-not-collect"><script type="application/json">hidden-script-text</script><div class="challenge-files"><a href="/files/challenge.txt?ticket=local" download="challenge.txt">attachment</a><a href="/files/challenge.txt?ticket=local">duplicate</a><a href="javascript:alert(1)">unsafe</a><a href="blob:http://localhost/fixture">blob</a></div></section></div>', { headers: { 'Content-Type': 'text/html' } });
  if (path === '/generic') return new Response('<!doctype html><title>Generic fallback</title><main><h1>Misc fixture</h1><p id="selected">Only this selected sentence.</p><p>Other page content.</p><a download href="/files/challenge.txt">file</a><a href="https://example.invalid/about">ordinary link</a></main>', { headers: { 'Content-Type': 'text/html' } });
  return new Response('not found', { status: 404 });
} });
const fixtureBase = 'http://127.0.0.1:' + fixture.port;
console.log('Launching browser for extension review');
const browser = await puppeteer.launch({ executablePath, headless: true, userDataDir: join(directory, 'browser'), timeout: 15000, args: ['--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
const evidence: Record<string, unknown> = { browser: await browser.version(), fixtureOnly: true };
try {
  const challenge = await browser.newPage();
  console.log('Checking visible CTFd fixture');
  await challenge.goto(fixtureBase + '/ctfd');
  const collect = () => challenge.evaluate('(' + collectorSource + ')()');
  const ctfd = await collect();
  assert.equal(ctfd.title, 'Web fixture');
  assert.equal(ctfd.category, 'web');
  assert.equal(ctfd.difficulty, 'unknown');
  assert.equal(ctfd.attachments.length, 1);
  assert.equal(ctfd.attachments[0].url, fixtureBase + '/files/challenge.txt?ticket=local');
  assert.equal(ctfd.attachments[0].fileName, 'challenge.txt');
  assert.ok(!ctfd.description.includes('hidden-script-text'));
  assert.ok(!ctfd.description.includes('do-not-collect'));
  assert.ok(!ctfd.description.includes('Hidden challenge'));
  assert.equal(ctfd.autoRun, false);
  assert.equal(ctfd.allowShell, false);
  evidence.ctfd = { title: ctfd.title, category: ctfd.category, attachments: ctfd.attachments.length, visibilityAndFiltering: 'passed' };

  await challenge.goto(fixtureBase + '/generic');
  console.log('Checking selected generic fixture');
  await challenge.evaluate(() => { const range = document.createRange(); range.selectNodeContents(document.querySelector('#selected')!); const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); });
  const generic = await collect();
  assert.equal(generic.title, 'Misc fixture');
  assert.equal(generic.category, 'misc');
  assert.equal(generic.description, 'Only this selected sentence.');
  assert.equal(generic.attachments.length, 1);
  evidence.generic = { title: generic.title, category: generic.category, selectedText: 'passed', ordinaryLinkExcluded: 'passed' };

  const popup = await browser.newPage();
  console.log('Checking popup module and paired API');
  const errors: string[] = [];
  popup.on('pageerror', (error: Error) => errors.push(error.message));
  popup.on('console', (message: any) => { if (message.type() === 'error') console.log('Popup console:', message.text()); });
  await popup.setBypassCSP(true);
  await popup.goto(base);
  await popup.setContent(popupHtml.replace(/<link[^>]+>/, '').replace(/<script[^>]+><\/script>/, ''));
  const pairing = await (await fetch(base + '/api/pairing')).json() as { token: string };
  await popup.exposeFunction('__collectFixture', collect);
  await popup.evaluate((configuration: { endpoint: string; token: string }) => {
    (window as any).chrome = { storage: { local: { get: async () => configuration, set: async () => {} } }, tabs: { query: async () => [{ id: 1, url: 'http://127.0.0.1/generic' }] }, scripting: { executeScript: async () => [{ result: await (window as any).__collectFixture() }] } };
  }, { endpoint: base, token: pairing.token });
  await popup.addScriptTag({ type: 'module', content: source });
  console.log('Popup module added', errors, await popup.evaluate(() => ({ token: Boolean((document.querySelector('#token') as HTMLInputElement)?.value), storage: Boolean((window as any).chrome.storage) })));
  await popup.waitForFunction(() => (document.querySelector('#token') as HTMLInputElement).value.length > 0);
  await popup.click('#capture');
  console.log('Capture clicked');
  await popup.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('已导入'));
  assert.deepEqual(errors, []);
  const tasks = await (await fetch(base + '/api/tasks')).json() as any[];
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, generic.title);
  assert.equal(tasks[0].description, generic.description);
  assert.equal(tasks[0].autoRun, false);
  assert.equal(tasks[0].allowShell, false);
  const taskId = tasks[0].id;
  let imported: any;
  for (let attempt = 0; attempt < 100; attempt++) { imported = await (await fetch(base + '/api/tasks/' + taskId)).json(); if (['ready', 'failed'].includes(imported.status)) break; await Bun.sleep(50); }
  assert.equal(imported.status, 'ready');
  assert.equal(await readFile(join(imported.workspacePath, 'attachments/challenge.txt'), 'utf8'), downloadBody);
  evidence.popup = { moduleStartup: 'passed', pageErrors: errors, captureApiAndDownload: 'passed', importedTasks: tasks.length };
  await popup.evaluate(() => { (document.querySelector('#token') as HTMLInputElement).value = 'incorrect-pairing-token'; });
  await popup.click('#capture');
  await popup.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('配对码无效'));
  assert.equal((await (await fetch(base + '/api/tasks')).json() as any[]).length, 1);
  evidence.invalidPairingRejected = true;
  evidence.limitations = ['Chrome extension APIs are mocked for a reproducible fixture; unpacked-extension permissions and real authenticated CTF sites still require manual sideload validation.'];
  await writeFile(join(project, 'review/extension-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await browser.close();
  fixture.stop(true);
  await app.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
