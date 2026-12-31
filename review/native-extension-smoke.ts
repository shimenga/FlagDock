import puppeteer from 'file:///C:/Users/Anesthesia/.bun/install/global/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const profilePrefix = path.resolve(tmpdir(), 'ctf-native-extension-');
const profile = await mkdtemp(profilePrefix);
const evidence: Record<string, unknown> = {
  checkedAt: new Date().toISOString(),
  executable: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  extensionPath: path.join(root, 'extension'),
  profile: 'isolated temporary profile',
  checks: {},
  limitations: ['Native browser toolbar invocation and the activeTab permission gesture are not automated by this check.', 'No capture request, real competition authorization, or paid model request is performed.'],
};
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
try {
  browser = await puppeteer.launch({
    executablePath: evidence.executable as string,
    headless: true,
    pipe: true,
    userDataDir: profile,
    enableExtensions: true,
    args: ['--no-sandbox', '--disable-gpu', '--enable-unsafe-extension-debugging'],
    timeout: 25000,
  });
  evidence.browserVersion = await browser.version();
  const id = await browser.installExtension(path.join(root, 'extension'));
  evidence.extensionId = id;
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`chrome-extension://${id}/popup.html`, { waitUntil: 'networkidle0', timeout: 15000 });
  await page.waitForFunction(() => (document.querySelector('#endpoint') as HTMLInputElement)?.value === 'http://127.0.0.1:4317');
  const manifest = await page.evaluate(() => (globalThis as any).chrome.runtime.getManifest());
  await page.locator('#token').fill('native-extension-smoke-only');
  await page.locator('#save').click();
  await page.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('已保存'));
  const stored = await page.evaluate(async () => (globalThis as any).chrome.storage.local.get(['endpoint', 'token']));
  if (stored.endpoint !== 'http://127.0.0.1:4317' || stored.token !== 'native-extension-smoke-only') throw new Error('Native chrome.storage round-trip did not match saved values.');
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => (document.querySelector('#token') as HTMLInputElement)?.value === 'native-extension-smoke-only');
  if (errors.length) throw new Error(`Popup runtime errors: ${errors.join('; ')}`);
  evidence.checks = { loadUnpacked: 'passed', manifestVersion: manifest.manifest_version, popupInitialization: 'passed', nativeStorageSave: 'passed', popupReloadPersistence: 'passed', popupRuntimeErrors: errors };
  evidence.outcome = 'passed';
} catch (error) {
  evidence.outcome = 'blocked';
  evidence.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  const resolved = path.resolve(profile);
  if (resolved.startsWith(profilePrefix) && path.dirname(resolved) === path.resolve(tmpdir())) {
    try { await rm(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }); evidence.temporaryProfileRemoved = true; }
    catch { evidence.temporaryProfileRemoved = false; }
  }
  await writeFile(path.join(root, 'review/native-extension-evidence.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(evidence, null, 2));
}
