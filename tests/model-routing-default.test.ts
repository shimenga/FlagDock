import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Store } from '../src/db';
import { createApp } from '../src/server';
import type { ModelConfig, RoutingConfig } from '../src/types';

describe('default primary model routing', () => {
  let directory: string, dataDir: string, base: string, modelBase: string;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let fixture: ReturnType<typeof Bun.serve>;
  let modelRequests: number;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'flagdock-routing-default-'));
    dataDir = join(directory, 'data');
    app = undefined;
    modelRequests = 0;
    fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { modelRequests++; return new Response('No model request was expected.', { status: 500 }); } });
    modelBase = `http://127.0.0.1:${fixture.port}/v1`;
    const store = new Store(dataDir);
    try {
      store.setConfig('settings', { workspaceRoot: join(directory, 'workspace'), maxConcurrentDownloads: 3, downloadConnections: 4, ompPath: join(directory, 'missing-omp.exe') });
    } finally { store.close(); }
  });

  afterEach(async () => {
    await app?.close();
    await fixture?.stop(true);
    const target = resolve(directory);
    const rel = relative(resolve(tmpdir()), target);
    if (!basename(target).startsWith('flagdock-routing-default-') || !rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('Unsafe routing fixture cleanup target.');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function model(id: string, patch: Partial<ModelConfig> = {}): ModelConfig {
    const now = new Date().toISOString();
    return { id, name: id, modelId: id, protocol: 'openai-chat', baseUrl: modelBase, enabled: true, supportsTools: true, supportsVision: false, apiKeyConfigured: false, timeoutMs: 1000, concurrency: 1, contextWindow: 8192, maxOutputTokens: 1024, tags: [], createdAt: now, updatedAt: now, ...patch };
  }
  function seed(models: ModelConfig[] = [], routing: Partial<RoutingConfig> = {}): RoutingConfig {
    const store = new Store(dataDir);
    try {
      for (const entry of models) store.saveModel(entry, '');
      const saved = { ...store.getRouting(), ...routing };
      store.setConfig('routing', saved);
      return saved;
    } finally { store.close(); }
  }
  async function start(port = 0) {
    app = await createApp({ dataDir, port });
    base = `http://127.0.0.1:${app.server.port}`;
  }
  async function api(path: string, method = 'GET', body?: unknown): Promise<any> {
    const response = await fetch(base + path, { method, headers: { Origin: base, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
    return result;
  }
  const save = (patch: Record<string, unknown> = {}) => api('/api/models', 'POST', { name: 'Saved fixture', modelId: 'saved-fixture', baseUrl: modelBase, supportsTools: true, ...patch });

  test('saving the first executable model persists primary routing, preserves budgets, and emits routing SSE without a model request', async () => {
    const before = seed([], { autoEscalate: true, maxAttempts: 4, maxTaskSeconds: 777, maxTaskCostUsd: 7.25 });
    await start();
    expect((await api('/api/routing')).primaryModelId).toBeNull();
    const controller = new AbortController();
    const stream = await fetch(base + '/api/events', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
    const reader = stream.body!.getReader();
    try {
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toContain(': connected');
      const saved = await save();
      let events = '';
      while (!events.includes('data: {"type":"routing"}')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        events += decoder.decode(chunk.value);
      }
      expect(events).toContain('data: {"type":"routing"}');
      const expected = { ...before, primaryModelId: saved.id };
      expect(await api('/api/routing')).toEqual(expected);
      const persisted = new Store(dataDir);
      try { expect(persisted.getRouting()).toEqual(expected); } finally { persisted.close(); }
      expect(modelRequests).toBe(0);
    } finally { controller.abort(); await reader.cancel().catch(() => {}); }
  });

  test.each([
    { enabled: false, supportsTools: true },
    { enabled: true, supportsTools: false },
    { enabled: false, supportsTools: false },
  ])('saving an ineligible model leaves primary empty (%j)', async fields => {
    await start();
    await save(fields);
    expect((await api('/api/routing')).primaryModelId).toBeNull();
    expect(modelRequests).toBe(0);
  });

  test.each([
    { initial: { enabled: false }, patch: { enabled: true } },
    { initial: { supportsTools: false }, patch: { supportsTools: true } },
  ])('editing the only model to become executable fills an empty primary (%j)', async fields => {
    seed([model('edited', fields.initial)]);
    await start();
    expect((await api('/api/routing')).primaryModelId).toBeNull();
    await api('/api/models/edited', 'PATCH', fields.patch);
    expect((await api('/api/routing')).primaryModelId).toBe('edited');
    expect(modelRequests).toBe(0);
  });

  test('startup and model saves leave an empty primary unchanged when multiple executable models exist', async () => {
    seed([model('first'), model('second')]);
    await start();
    expect((await api('/api/routing')).primaryModelId).toBeNull();
    await api('/api/models/first', 'PATCH', { name: 'Renamed first' });
    expect((await api('/api/routing')).primaryModelId).toBeNull();
    await save();
    expect((await api('/api/routing')).primaryModelId).toBeNull();
    expect(modelRequests).toBe(0);
  });

  test('startup and model saves preserve an existing primary and all other routing fields', async () => {
    const before = seed([model('selected', { supportsTools: false }), model('candidate')], { primaryModelId: 'selected', triageModelId: 'candidate', escalationModelId: 'selected', writeupModelId: 'candidate', autoEscalate: true, maxAttempts: 3, maxTaskSeconds: 555, maxTaskCostUsd: 4.5 });
    await start();
    expect(await api('/api/routing')).toEqual(before);
    await save();
    await api('/api/models/candidate', 'PATCH', { name: 'Renamed candidate' });
    expect(await api('/api/routing')).toEqual(before);
    expect(modelRequests).toBe(0);
  });

  test('deleting the selected model leaves primary empty even when one candidate remains', async () => {
    seed([model('selected'), model('remaining')], { primaryModelId: 'selected' });
    await start();
    await api('/api/models/selected', 'DELETE');
    expect((await api('/api/routing')).primaryModelId).toBeNull();
    expect((await api('/api/models')).map((entry: ModelConfig) => entry.id)).toEqual(['remaining']);
    expect(modelRequests).toBe(0);
  });

  test('migrates a legacy unique model only after acquiring the port and without invoking the model', async () => {
    const before = seed([model('legacy'), model('disabled', { enabled: false }), model('without-tools', { supportsTools: false })], { triageModelId: 'legacy', writeupModelId: 'without-tools', autoEscalate: true, maxAttempts: 5, maxTaskSeconds: 1234, maxTaskCostUsd: 9.75 });
    let blocker: ReturnType<typeof Bun.serve> | undefined = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('occupied') });
    let duplicate: Awaited<ReturnType<typeof createApp>> | undefined;
    const port = blocker.port!;
    try {
      let error: unknown;
      try { duplicate = await createApp({ dataDir, port }); } catch (caught) { error = caught; }
      expect((error as NodeJS.ErrnoException)?.code).toBe('EADDRINUSE');
      const unchanged = new Store(dataDir);
      try { expect(unchanged.getRouting()).toEqual(before); } finally { unchanged.close(); }
      await blocker.stop(true);
      blocker = undefined;
      await start(port);
      const expected = { ...before, primaryModelId: 'legacy' };
      expect(await api('/api/routing')).toEqual(expected);
      const persisted = new Store(dataDir);
      try { expect(persisted.getRouting()).toEqual(expected); } finally { persisted.close(); }
      expect(modelRequests).toBe(0);
    } finally { await duplicate?.close(); await blocker?.stop(true); }
  });
});
