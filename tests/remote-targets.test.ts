import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRemoteTargets, normalizeTargetUrls, saveRemoteChecks } from '../src/remote-targets';
import { createApp } from '../src/server';
import { Store } from '../src/db';
import type { TaskRecord } from '../src/types';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('bounded remote HTTP reachability', () => {
  let fixture: ReturnType<typeof Bun.serve>;
  let destination: ReturnType<typeof Bun.serve>;
  let fixtureBase: string;
  let followed = 0;
  let active = 0, peak = 0;
  const requests: { path: string; method: string; cookie: string | null; authorization: string | null }[] = [];
  beforeAll(() => {
    destination = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { followed++; return new Response('not in scope'); } });
    fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push({ path, method: request.method, cookie: request.headers.get('cookie'), authorization: request.headers.get('authorization') });
      if (path === '/redirect') return new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${destination.port}/outside` } });
      if (path === '/redirect-credentials') return new Response(null, { status: 302, headers: { Location: 'https://account:password@example.invalid/' } });
      if (path === '/forbidden') return new Response(null, { status: 403 });
      if (path === '/server-error') return new Response(null, { status: 503 });
      if (path === '/fallback' && request.method === 'HEAD') return new Response(null, { status: 405 });
      if (path === '/fallback') {
        // A body that never ends must not hold the reachability probe open.
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('headers are enough')); } }));
      }
      if (path.startsWith('/slow')) { active++; peak = Math.max(peak, active); await Bun.sleep(100); active--; }
      return new Response(null, { status: 200 });
    } });
    fixtureBase = `http://127.0.0.1:${fixture.port}`;
  });
  afterAll(() => { fixture.stop(true); destination.stop(true); });

  test('normalizes explicit HTTP(S) targets without permitting URL credentials', () => {
    expect(normalizeTargetUrls(undefined)).toEqual([]);
    expect(normalizeTargetUrls(['https://example.invalid/a#fragment', 'https://example.invalid/a'])).toEqual(['https://example.invalid/a']);
    for (const input of ['https://example.invalid', [1], [''], ['file:///C:/private'], ['https://user:password@example.invalid'], Array.from({ length: 17 }, () => 'https://example.invalid')]) expect(() => normalizeTargetUrls(input)).toThrow();
  });

  test('HTTP error status is reachable, and no credentials are attached', async () => {
    const checks = await checkRemoteTargets([fixtureBase + '/forbidden', fixtureBase + '/server-error']);
    expect(checks.map(check => [check.reachable, check.statusCode])).toEqual([[true, 403], [true, 503]]);
    expect(checks.every(check => check.latencyMs >= 0 && Number.isFinite(Date.parse(check.checkedAt)))).toBe(true);
    expect(requests.every(request => !request.cookie && !request.authorization)).toBe(true);
  });

  test('records a redirect without contacting its destination or preserving embedded credentials', async () => {
    const checks = await checkRemoteTargets([fixtureBase + '/redirect', fixtureBase + '/redirect-credentials']);
    expect(checks[0].reachable).toBe(true);
    expect(checks[0].statusCode).toBe(302);
    expect(checks[0].redirectUrl).toBe(`http://127.0.0.1:${destination.port}/outside`);
    expect(checks[1].redirectUrl).toBeUndefined();
    expect(followed).toBe(0);
  });

  test('falls back to GET only for an unsupported HEAD and does not consume the body', async () => {
    const checks = await checkRemoteTargets([fixtureBase + '/fallback'], { timeoutMs: 500 });
    expect(checks[0].reachable).toBe(true);
    expect(checks[0].statusCode).toBe(200);
    expect(requests.filter(request => request.path === '/fallback').map(request => request.method)).toEqual(['HEAD', 'GET']);
  });

  test('limits in-flight requests to three and keeps input order', async () => {
    peak = 0;
    const targets = Array.from({ length: 7 }, (_, index) => fixtureBase + '/slow-' + index);
    const checks = await checkRemoteTargets(targets);
    expect(peak).toBe(3);
    expect(checks.map(check => check.url)).toEqual(targets);
    expect(checks.every(check => check.reachable)).toBe(true);
  });

  test('reports timeout and pre-cancellation without inventing a response', async () => {
    const checks = await checkRemoteTargets([fixtureBase + '/slow-timeout'], { timeoutMs: 10 });
    expect(checks[0].reachable).toBe(false);
    expect(checks[0].error).toContain('超时');
    const controller = new AbortController(); controller.abort();
    const before = requests.length;
    const cancelled = await checkRemoteTargets([fixtureBase + '/not-requested'], { signal: controller.signal });
    expect(cancelled[0].reachable).toBe(false);
    expect(cancelled[0].error).toContain('取消');
    expect(requests.length).toBe(before);
  });
});

describe('remote target task integration', () => {
  let directory: string, base: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  let fixture: ReturnType<typeof Bun.serve>;
  let fixtureBase: string;
  let slowRequested: () => void = () => {};
  const heldRequests = new Map<string, { started: ReturnType<typeof deferred>; released: ReturnType<typeof deferred>; requested: boolean }>();
  const holdRequest = (path: string) => {
    const hold = { started: deferred(), released: deferred(), requested: false };
    heldRequests.set(path, hold);
    return hold;
  };
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'flagdock-remote-test-'));
    fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/slow') { slowRequested(); await Bun.sleep(300); }
      const hold = heldRequests.get(path);
      if (hold) { hold.requested = true; hold.started.resolve(); await hold.released.promise; }
      return new Response(null, { status: 401 });
    } });
    fixtureBase = `http://127.0.0.1:${fixture.port}`;
    app = await createApp({ dataDir: join(directory, 'data'), port: 0 });
    base = `http://127.0.0.1:${app.server.port}`;
  }, 30000);
  afterAll(async () => { await app?.close(); fixture?.stop(true); if (directory) await rm(directory, { recursive: true, force: true }); });
  const api = (path: string, body?: unknown) => fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { Origin: base, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });

  test('saves target URLs separately from attachments and includes actual checks in prompts, artifacts and WP', async () => {
    const response = await api('/api/tasks', { title: 'remote instance fixture', category: 'web', targetUrls: [fixtureBase + '/instance#fragment'], sourceUrl: 'https://ctf.invalid/challenges/1' });
    expect(response.status).toBe(201);
    const task = await response.json() as any;
    expect(task.targetUrls).toEqual([fixtureBase + '/instance']);
    expect(task.attachments).toEqual([]);
    expect(task.targetChecks).toEqual([]);
    expect(task.allowShell).toBe(false);
    expect(task.autoRun).toBe(false);
    const manifest = JSON.parse(await readFile(join(task.workspacePath, 'challenge.json'), 'utf8'));
    expect(manifest.targetUrls).toEqual(task.targetUrls);
    const checkResponse = await api(`/api/tasks/${task.id}/check-targets`, { targetUrls: ['https://ignored.invalid'] });
    expect(checkResponse.status).toBe(200);
    const result = await checkResponse.json() as any;
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0].url).toBe(task.targetUrls[0]);
    expect(result.checks[0].statusCode).toBe(401);
    expect(result.checks[0].reachable).toBe(true);
    const saved = await (await api(`/api/tasks/${task.id}`)).json() as any;
    expect(saved.targetChecks).toEqual(result.checks);
    const evidence = JSON.parse(await readFile(join(task.workspacePath, 'artifacts', 'remote-checks.json'), 'utf8'));
    expect(evidence.checks).toEqual(result.checks);
    const preview = await (await api(`/api/tasks/${task.id}/prompt`, {})).json() as any;
    expect(preview.prompt).toContain(task.targetUrls[0]);
    expect(preview.prompt).toContain('401');
    expect(preview.prompt).toContain('没有联网工具');
    expect((await api(`/api/tasks/${task.id}/writeup`, {})).status).toBe(200);
    const wp = await readFile(join(task.workspacePath, 'writeup.md'), 'utf8');
    expect(wp).toContain('HTTP 401');
    expect(wp).toContain('未验证');
  });

  test('rejects invalid or missing targets and supports paired extension capture', async () => {
    const pair = await (await api('/api/pairing')).json() as any;
    const response = await fetch(base + '/api/capture', { method: 'POST', headers: { Origin: 'chrome-extension://remotefixture', 'Content-Type': 'application/json', Authorization: `Bearer ${pair.token}` }, body: JSON.stringify({ title: 'extension remote capture', targetUrls: [fixtureBase + '/extension'] }) });
    expect(response.status).toBe(201);
    expect((await response.json() as any).targetUrls).toEqual([fixtureBase + '/extension']);
    for (const targetUrls of [['https://user:password@example.invalid'], ['ftp://example.invalid'], ['javascript:alert(1)'], Array.from({ length: 17 }, () => fixtureBase)]) expect((await api('/api/tasks', { title: 'invalid target', targetUrls })).status).toBe(400);
    const task = await (await api('/api/tasks', { title: 'without target' })).json() as any;
    expect((await api(`/api/tasks/${task.id}/check-targets`, {})).status).toBe(400);
  });

  test('prevents duplicate checks and run/writeup conflicts, and can cancel a probe', async () => {
    const task = await (await api('/api/tasks', { title: 'cancel remote fixture', targetUrls: [fixtureBase + '/slow'] })).json() as any;
    const started = new Promise<void>(resolve => { slowRequested = resolve; });
    const check = api(`/api/tasks/${task.id}/check-targets`, {});
    await started;
    expect((await api(`/api/tasks/${task.id}/check-targets`, {})).status).toBe(409);
    expect((await api(`/api/tasks/${task.id}/run`, {})).status).toBe(409);
    expect((await api(`/api/tasks/${task.id}/writeup`, {})).status).toBe(409);
    expect((await api(`/api/tasks/${task.id}/cancel`, {})).status).toBe(200);
    const result = await (await check).json() as any;
    expect(result.checks[0].error).toContain('取消');
    const saved = await (await api(`/api/tasks/${task.id}`)).json() as any;
    expect(saved.targetChecks[0].reachable).toBe(false);
    expect(saved.allowShell).toBe(false);
  });

  test('allows two tasks globally, rejects a third with 429, and releases cancelled slots', async () => {
    const paths = ['/held-limit-first', '/held-limit-second', '/held-limit-third'];
    const holds = paths.map(holdRequest);
    const tasks = await Promise.all(paths.map(async (path, index) => {
      const response = await api('/api/tasks', { title: 'global probe fixture ' + index, targetUrls: [fixtureBase + path] });
      expect(response.status).toBe(201);
      return response.json() as Promise<TaskRecord>;
    }));
    const checks: Promise<Response>[] = [];
    try {
      checks.push(api(`/api/tasks/${tasks[0].id}/check-targets`, {}), api(`/api/tasks/${tasks[1].id}/check-targets`, {}));
      await Promise.all(holds.slice(0, 2).map(hold => hold.started.promise));
      expect((await api(`/api/tasks/${tasks[2].id}/check-targets`, {})).status).toBe(429);
      expect(holds[2].requested).toBe(false);
      expect((await api(`/api/tasks/${tasks[0].id}/cancel`, {})).status).toBe(200);
      const cancelled = await checks[0];
      expect(cancelled.status).toBe(200);
      expect((await cancelled.json() as any).checks[0].error).toContain('取消');
      checks.push(api(`/api/tasks/${tasks[2].id}/check-targets`, {}));
      await holds[2].started.promise;
      holds[1].released.resolve();
      holds[2].released.resolve();
      const responses = await Promise.all(checks.slice(1));
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      const results = await Promise.all(responses.map(response => response.json() as Promise<any>));
      expect(results.map(result => result.checks[0].statusCode)).toEqual([401, 401]);
    } finally {
      for (const hold of holds) hold.released.resolve();
      await Promise.all(tasks.map(task => api(`/api/tasks/${task.id}/cancel`, {})));
      await Promise.allSettled(checks);
      for (const path of paths) heldRequests.delete(path);
    }
  });

  test('close cancels active probes and waits for their evidence and task updates before closing the store', async () => {
    const dataDir = join(directory, 'close-data');
    const closingApp = await createApp({ dataDir, port: 0 });
    const closingBase = `http://127.0.0.1:${closingApp.server.port}`;
    const post = (path: string, body: unknown) => fetch(closingBase + path, { method: 'POST', headers: { Origin: closingBase, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const path = '/held-close';
    const hold = holdRequest(path);
    let closed = false;
    let request: Promise<Response | undefined> | undefined;
    try {
      const task = await (await post('/api/tasks', { title: 'close probe fixture', targetUrls: [fixtureBase + path] })).json() as TaskRecord;
      // Shutdown may close the incoming socket after the probe has been saved.
      request = post(`/api/tasks/${task.id}/check-targets`, {}).catch(() => undefined);
      await hold.started.promise;
      const started = performance.now();
      await closingApp.close();
      closed = true;
      expect(performance.now() - started).toBeLessThan(4000);
      const saved = new Store(dataDir);
      try {
        const checks = saved.getTask(task.id)!.targetChecks;
        expect(checks).toHaveLength(1);
        expect(checks[0].reachable).toBe(false);
        expect(checks[0].error).toContain('取消');
        const evidence = JSON.parse(await readFile(join(task.workspacePath, 'artifacts', 'remote-checks.json'), 'utf8'));
        expect(evidence.checks).toEqual(checks);
        expect(saved.getEvents(task.id).at(-1)?.kind).toBe('result');
      } finally { saved.close(); }
    } finally {
      hold.released.resolve();
      heldRequests.delete(path);
      if (!closed) await closingApp.close();
      await request;
    }
  }, 15000);

  test('old JSON snapshots receive empty remote fields without changing the snapshot on disk', () => {
    const store = new Store(join(directory, 'legacy'));
    try {
      const legacy = { id: 'old-task', title: 'legacy snapshot', attachments: [] };
      store.db.query('INSERT INTO tasks(id,value) VALUES(?,?)').run(legacy.id, JSON.stringify(legacy));
      expect(store.getTask(legacy.id)?.targetUrls).toEqual([]);
      expect(store.listTasks()[0].targetChecks).toEqual([]);
      const row = store.db.query('SELECT value FROM tasks WHERE id=?').get(legacy.id) as any;
      expect(JSON.parse(row.value)).toEqual(legacy);
    } finally { store.close(); }
  });

  test('does not write remote evidence through an artifacts directory junction outside the task', async () => {
    const workspace = join(directory, 'boundary-task');
    const outside = join(directory, 'outside');
    await mkdir(workspace); await mkdir(outside);
    await symlink(outside, join(workspace, 'artifacts'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(saveRemoteChecks(workspace, [])).rejects.toThrow('之外');
    expect(await readdir(outside)).toEqual([]);
  });
});
