import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { validateHttpUrl } from './models';
import type { RemoteTargetCheck } from './types';

export const MAX_REMOTE_TARGETS = 16;

export function normalizeTargetUrls(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_REMOTE_TARGETS) throw new Error(`远程实例必须是地址列表，单个任务最多 ${MAX_REMOTE_TARGETS} 个。`);
  return [...new Set(input.map(value => {
    if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new Error('远程实例地址无效或过长。');
    const url = validateHttpUrl(value.trim());
    url.hash = '';
    return url.toString();
  }))];
}

/** Bounded, credential-free reachability probes. Never follow a redirect or read a response body. */
export async function checkRemoteTargets(targetUrls: string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<RemoteTargetCheck[]> {
  const urls = normalizeTargetUrls(targetUrls);
  const results: RemoteTargetCheck[] = new Array(urls.length);
  let cursor = 0;
  const timeoutMs = Math.max(1, Math.min(8000, options.timeoutMs ?? 8000));
  async function probe(url: string): Promise<RemoteTargetCheck> {
    const started = performance.now();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const observation = () => ({ url, latencyMs: Math.round(performance.now() - started), checkedAt: new Date().toISOString() });
    const request = async (method: 'HEAD' | 'GET') => fetch(url, {
      method, redirect: 'manual', credentials: 'omit', signal: controller.signal,
      headers: { Accept: '*/*', 'User-Agent': 'FlagDock-Reachability/0.1' },
    });
    try {
      let response = await request('HEAD');
      await response.body?.cancel().catch(() => {});
      let error: string | undefined;
      if ([405, 501].includes(response.status)) {
        try { response = await request('GET'); await response.body?.cancel().catch(() => {}); }
        catch { error = 'HEAD 已返回 HTTP 响应，但后续 GET 检查未完成。'; }
      }
      let redirectUrl: string | undefined;
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location && location.length <= 4096) {
        try { redirectUrl = normalizeTargetUrls([new URL(location, url).toString()])[0]; } catch {}
      }
      return { ...observation(), reachable: true, statusCode: response.status, ...(redirectUrl ? { redirectUrl } : {}), ...(error ? { error } : {}) };
    } catch {
      return { ...observation(), reachable: false, error: options.signal?.aborted ? '检查已取消。' : controller.signal.aborted ? '连接超时（单个目标最多 8 秒）。' : '未收到 HTTP 响应，请检查实例是否启动、地址、网络或 TLS 配置。' };
    } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); }
  }
  await Promise.all(Array.from({ length: Math.min(3, urls.length) }, async () => {
    while (cursor < urls.length) { const index = cursor++; results[index] = await probe(urls[index]); }
  }));
  return results;
}

export async function saveRemoteChecks(workspacePath: string, checks: RemoteTargetCheck[]): Promise<void> {
  const directory = join(workspacePath, 'artifacts');
  await mkdir(directory, { recursive: true });
  const root = await realpath(workspacePath);
  const actual = await realpath(directory);
  const rel = relative(root, actual);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('远程检查产物目录不可位于任务目录之外。');
  const temporary = join(actual, '.remote-checks-' + crypto.randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify({ checkedAt: new Date().toISOString(), scope: 'HTTP reachability only; redirects were not followed; no challenge success was verified.', checks }, null, 2), { encoding: 'utf8', flag: 'wx' });
    // Rename replaces an existing symlink itself rather than writing through it.
    await rename(temporary, join(actual, 'remote-checks.json'));
  } finally { await rm(temporary, { force: true }); }
}
