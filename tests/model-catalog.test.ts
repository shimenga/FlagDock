import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelCatalog } from '../src/model-catalog';

const timestamp = Date.UTC(2026, 11, 31);
const fixture = {
  openai: { id: 'openai', name: 'OpenAI', api: 'https://api.openai.example/v1', models: {
    'shared-model': { id: 'shared-model', limit: { context: 128000 } },
    'native-model': { id: 'native-model', limit: { context: 200000 } },
    'same-model': { id: 'same-model', limit: { context: 32768 } },
  } },
  google: { id: 'google', name: 'Google', api: 'https://generativelanguage.example/v1beta', models: {
    'gemini-fixture': { id: 'gemini-fixture', limit: { context: 1048576 } },
  } },
  gateway: { id: 'gateway', name: 'Gateway', api: 'https://gateway.example/api/v1', models: {
    'shared-model': { id: 'shared-model', limit: { context: 65536 } },
    'same-model': { id: 'same-model', limit: { context: 32768 } },
    'openai/native-model': { id: 'openai/native-model', limit: { context: 64000 } },
    'gateway-only': { id: 'gateway-only', limit: { context: 16384 } },
  } },
};
let directory: string;
let sequence = 0;
function cachePath() { return join(directory, `catalog-${++sequence}.json`); }
function catalog(raw: unknown = fixture) { return new ModelCatalog({ cachePath: cachePath(), loader: async () => raw, now: () => timestamp }); }

beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), 'ctf-model-catalog-')); });
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

describe('model catalog matching', () => {
  test('the URL provider wins when gateways advertise a different context', async () => {
    const service = catalog();
    const native = await service.lookup({ modelId: 'shared-model', baseUrl: 'https://api.openai.example/v1/chat/completions', protocol: 'openai-chat' });
    expect(native).toMatchObject({ status: 'matched', source: 'models.dev', contextWindow: 128000, providerId: 'openai', providerName: 'OpenAI', modelId: 'shared-model', fetchedAt: new Date(timestamp).toISOString(), stale: false });
    const gateway = await service.lookup({ modelId: 'shared-model', baseUrl: 'https://gateway.example/api/v1' });
    expect(gateway).toMatchObject({ status: 'matched', providerId: 'gateway', contextWindow: 65536 });
  });

  test('a known provider missing a model never falls back to another provider', async () => {
    const result = await catalog().lookup({ modelId: 'gateway-only', baseUrl: 'https://api.openai.example/v1' });
    expect(result.status).toBe('not-found');
    expect(result.contextWindow).toBeUndefined();
  });

  test('official providers without optional api metadata retain their native limits', async () => {
    const service = catalog({
      openai: { id: 'openai', name: 'OpenAI', env: ['OPENAI_API_KEY'], npm: '@ai-sdk/openai', doc: 'https://platform.openai.com/docs/models', models: { shared: { id: 'shared', limit: { context: 128000 } } } },
      anthropic: { id: 'anthropic', name: 'Anthropic', env: ['ANTHROPIC_API_KEY'], npm: '@ai-sdk/anthropic', doc: 'https://docs.anthropic.com', models: { shared: { id: 'shared', limit: { context: 200000 } } } },
      google: { id: 'google', name: 'Google', env: ['GOOGLE_GENERATIVE_AI_API_KEY'], npm: '@ai-sdk/google', doc: 'https://ai.google.dev/gemini-api/docs/models', models: { shared: { id: 'shared', limit: { context: 1048576 } } } },
      gateway: { api: 'https://gateway.example', models: { shared: { limit: { context: 64000 } } } },
    });
    for (const [baseUrl, providerId, contextWindow] of [
      ['https://api.openai.com/v1', 'openai', 128000],
      ['https://api.anthropic.com/v1', 'anthropic', 200000],
      ['https://generativelanguage.googleapis.com/v1beta', 'google', 1048576],
    ] as const) expect(await service.lookup({ modelId: 'shared', baseUrl })).toMatchObject({ status: 'matched', providerId, contextWindow });
    expect((await service.lookup({ modelId: 'shared', baseUrl: 'https://api.openai.com.attacker.invalid/v1' })).status).toBe('ambiguous');
    expect((await service.lookup({ modelId: 'shared', baseUrl: 'https://api.openai.com:8443/v1' })).status).toBe('ambiguous');
  });

  test('a missing or invalid native provider never substitutes a gateway limit', async () => {
    for (const native of [undefined, { id: 'openai', models: { shared: { limit: { context: 0 } } } }]) {
      const service = catalog({ ...(native ? { openai: native } : {}), gateway: { models: { shared: { limit: { context: 64000 } } } } });
      const result = await service.lookup({ modelId: 'shared', baseUrl: 'https://api.openai.com/v1' });
      expect(result.status).toBe('not-found');
      expect(result.contextWindow).toBeUndefined();
    }
  });

  test('unknown gateways require context agreement for exact matches', async () => {
    const service = catalog();
    const conflict = await service.lookup({ modelId: 'shared-model', baseUrl: 'http://localhost:4000/v1' });
    expect(conflict.status).toBe('ambiguous');
    expect(conflict.contextWindow).toBeUndefined();
    const same = await service.lookup({ modelId: 'same-model', baseUrl: 'https://custom-gateway.example/v1' });
    expect(same).toMatchObject({ status: 'matched', contextWindow: 32768, modelId: 'same-model' });
    expect(same.providerId).toBeUndefined();
  });

  test('normalizes models/ and an explicit native provider prefix', async () => {
    const service = catalog();
    expect(await service.lookup({ modelId: 'models/gemini-fixture', protocol: 'gemini' })).toMatchObject({ status: 'matched', providerId: 'google', modelId: 'gemini-fixture', contextWindow: 1048576 });
    expect(await service.lookup({ modelId: 'google/gemini-fixture' })).toMatchObject({ status: 'matched', providerId: 'google', contextWindow: 1048576 });
    expect(await service.lookup({ modelId: 'models/google/gemini-fixture', baseUrl: 'https://generativelanguage.example/v1beta' })).toMatchObject({ status: 'matched', providerId: 'google', contextWindow: 1048576 });
  });

  test('preserves namespaced gateway IDs and detects conflicting native namespaces', async () => {
    const service = catalog();
    expect(await service.lookup({ modelId: 'openai/native-model', baseUrl: 'https://gateway.example/api/v1' })).toMatchObject({ status: 'matched', providerId: 'gateway', contextWindow: 64000, modelId: 'openai/native-model' });
    expect(await service.lookup({ modelId: 'openai/native-model', baseUrl: 'https://api.openai.example/v1' })).toMatchObject({ status: 'matched', providerId: 'openai', contextWindow: 200000 });
    expect((await service.lookup({ modelId: 'openai/native-model', baseUrl: 'https://unknown.example/v1' })).status).toBe('ambiguous');
  });

  test('does not guess model families, unknown namespaces, dates, suffixes or case', async () => {
    const service = catalog();
    for (const modelId of ['native', 'Native-model', 'native-model-latest', 'native-model-2026-12-31', 'unknown/native-model', 'openai/openai/native-model']) {
      const result = await service.lookup({ modelId });
      expect(result.status, modelId).toBe('not-found');
      expect(result.contextWindow).toBeUndefined();
    }
  });

  test('uses API origin and the longest complete path prefix', async () => {
    const service = catalog({
      root: { api: 'https://shared.example', models: { test: { limit: { context: 1000 } } } },
      narrow: { api: 'https://shared.example/api/v1', models: { test: { limit: { context: 2000 } } } },
      native: { api: 'https://different.example', models: { test: { limit: { context: 9000 } } } },
    });
    expect(await service.lookup({ modelId: 'test', baseUrl: 'https://shared.example/api/v1/responses' })).toMatchObject({ status: 'matched', providerId: 'narrow', contextWindow: 2000 });
    expect(await service.lookup({ modelId: 'test', baseUrl: 'https://shared.example/api/v10' })).toMatchObject({ status: 'matched', providerId: 'root', contextWindow: 1000 });
    expect((await service.lookup({ modelId: 'test', baseUrl: 'https://shared.example.attacker.invalid/api/v1' })).status).toBe('ambiguous');
  });

  test('accepts exact record keys and IDs but rejects invalid context values', async () => {
    const invalid = [0, -1, 1.5, '128000', null, Number.MAX_SAFE_INTEGER + 1];
    const models: Record<string, unknown> = { alias: { id: 'canonical-id', limit: { context: 8192 } }, noLimit: {}, noContext: { limit: {} } };
    invalid.forEach((context, index) => { models[`invalid-${index}`] = { limit: { context } }; });
    const service = catalog({ fixture: { models } });
    expect(await service.lookup({ modelId: 'alias' })).toMatchObject({ status: 'matched', modelId: 'canonical-id', contextWindow: 8192 });
    expect(await service.lookup({ modelId: 'canonical-id' })).toMatchObject({ status: 'matched', modelId: 'canonical-id', contextWindow: 8192 });
    for (const modelId of ['noLimit', 'noContext', ...invalid.map((_value, index) => `invalid-${index}`)]) expect((await service.lookup({ modelId })).status).toBe('not-found');
  });

  test('validates lookup input before loading any catalog', async () => {
    let calls = 0;
    const service = new ModelCatalog({ cachePath: cachePath(), loader: async () => { calls++; return fixture; } });
    for (const input of [
      { modelId: '' }, { modelId: 'models/' }, { modelId: 'x'.repeat(251) }, { modelId: 'bad\nmodel' },
      { modelId: 'test', baseUrl: 'ftp://example.invalid' }, { modelId: 'test', baseUrl: 'https://user:secret@example.invalid' }, { modelId: 'test', baseUrl: 'https://example.invalid?key=secret' },
    ]) await expect(service.lookup(input)).rejects.toThrow();
    expect(calls).toBe(0);
  });
});

describe('model catalog cache', () => {
  test('deduplicates concurrent loads and reuses memory until TTL', async () => {
    let calls = 0;
    let now = timestamp;
    const service = new ModelCatalog({ cachePath: cachePath(), now: () => now, ttlMs: 1000, loader: async () => { calls++; await Bun.sleep(15); return fixture; } });
    const results = await Promise.all(Array.from({ length: 8 }, () => service.lookup({ modelId: 'same-model' })));
    expect(results.every(result => result.status === 'matched')).toBe(true);
    expect(calls).toBe(1);
    now += 999;
    await service.lookup({ modelId: 'same-model' });
    expect(calls).toBe(1);
    now++;
    await service.lookup({ modelId: 'same-model' });
    expect(calls).toBe(2);
  });

  test('reuses a fresh last-good disk cache without network access', async () => {
    const path = cachePath();
    const first = new ModelCatalog({ cachePath: path, now: () => timestamp, loader: async () => fixture });
    await first.lookup({ modelId: 'native-model' });
    const disk = JSON.parse(await readFile(path, 'utf8'));
    expect(disk).toMatchObject({ version: 1, fetchedAt: new Date(timestamp).toISOString() });
    let calls = 0;
    const second = new ModelCatalog({ cachePath: path, now: () => timestamp + 500, loader: async () => { calls++; throw new Error('must not load'); } });
    expect(await second.lookup({ modelId: 'native-model' })).toMatchObject({ status: 'matched', contextWindow: 200000, stale: false });
    expect(calls).toBe(0);
  });

  test('falls back to stale disk data on failure and keeps last-good cache intact', async () => {
    const path = cachePath();
    await new ModelCatalog({ cachePath: path, now: () => timestamp, loader: async () => fixture }).lookup({ modelId: 'same-model' });
    const original = await readFile(path, 'utf8');
    const service = new ModelCatalog({ cachePath: path, now: () => timestamp + 2000, ttlMs: 1000, loader: async () => { throw new Error('upstream-secret-do-not-leak'); } });
    const result = await service.lookup({ modelId: 'same-model' });
    expect(result).toMatchObject({ status: 'matched', contextWindow: 32768, stale: true, fetchedAt: new Date(timestamp).toISOString() });
    expect(JSON.stringify(result)).not.toContain('upstream-secret');
    expect(await readFile(path, 'utf8')).toBe(original);
  });

  test('keeps stale memory on malformed refresh and retries after cooldown', async () => {
    const path = cachePath();
    let now = timestamp;
    let calls = 0;
    const service = new ModelCatalog({ cachePath: path, now: () => now, ttlMs: 1000, loader: async () => { calls++; return calls === 2 ? { error: 'untrusted response' } : fixture; } });
    await service.lookup({ modelId: 'same-model' });
    now += 1000;
    expect((await service.lookup({ modelId: 'same-model' })).stale).toBe(true);
    now += 999;
    expect((await service.lookup({ modelId: 'same-model' })).stale).toBe(true);
    expect(calls).toBe(2);
    now++;
    expect((await service.lookup({ modelId: 'same-model' })).stale).toBe(false);
    expect(calls).toBe(3);
  });

  test('reports unavailable without cache and throttles repeated failed loads', async () => {
    let calls = 0;
    const service = new ModelCatalog({ cachePath: cachePath(), now: () => timestamp, loader: async () => { calls++; throw new Error('secret'); } });
    const first = await service.lookup({ modelId: 'test' });
    expect(first.status).toBe('unavailable');
    expect(first.contextWindow).toBeUndefined();
    expect(JSON.stringify(first)).not.toContain('secret');
    await service.lookup({ modelId: 'test' });
    expect(calls).toBe(1);
  });

  test('ignores malformed and far-future cache files and recovers from a valid load', async () => {
    for (const content of ['not JSON', JSON.stringify({ version: 1, fetchedAt: 'invalid', catalog: fixture }), JSON.stringify({ version: 1, fetchedAt: new Date(timestamp + 60 * 60 * 1000).toISOString(), catalog: fixture })]) {
      const path = cachePath();
      await writeFile(path, content);
      let calls = 0;
      const service = new ModelCatalog({ cachePath: path, now: () => timestamp, loader: async () => { calls++; return fixture; } });
      expect((await service.lookup({ modelId: 'same-model' })).status).toBe('matched');
      expect(calls).toBe(1);
    }
  });

  test('a cache write failure still permits a successful in-memory lookup', async () => {
    const service = new ModelCatalog({ cachePath: join(directory, 'missing', 'cache.json', 'child.json'), loader: async () => fixture });
    await writeFile(join(directory, 'missing'), 'file instead of parent directory');
    expect((await service.lookup({ modelId: 'same-model' })).status).toBe('matched');
  });
});

describe('model catalog fetch boundaries', () => {
  test('only requests the fixed public URL and forwards no user configuration', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init }); return Response.json(fixture); }) as typeof fetch;
    const service = new ModelCatalog({ cachePath: cachePath(), fetcher });
    await service.lookup({ modelId: 'shared-model', baseUrl: 'https://private-gateway.invalid/v1' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://models.dev/api.json');
    expect(calls[0].init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', headers: { Accept: 'application/json' } });
    expect(JSON.stringify(calls)).not.toContain('private-gateway');
    expect(calls[0].init?.body).toBeUndefined();
  });

  test('rejects malformed JSON, invalid shape, bad statuses and oversized responses', async () => {
    const large = new Uint8Array(20_000_001);
    const responses = [
      () => new Response('bad JSON secret'), () => Response.json([]), () => Response.json({}),
      () => Response.json({ fixture: { models: { broken: { limit: { context: '128000' } } } } }),
      () => new Response('provider error secret', { status: 500 }),
      () => new Response('too large', { headers: { 'Content-Length': '20000001' } }),
      () => new Response(new ReadableStream({ start(controller) { controller.enqueue(large); controller.close(); } })),
    ];
    for (const response of responses) {
      const fetcher = (async () => response()) as typeof fetch;
      const result = await new ModelCatalog({ cachePath: cachePath(), fetcher }).lookup({ modelId: 'test' });
      expect(result.status).toBe('unavailable');
      expect(JSON.stringify(result)).not.toContain('secret');
    }
  });

  test('bounds loaders and response bodies that do not finish', async () => {
    const loaderService = new ModelCatalog({ cachePath: cachePath(), timeoutMs: 30, loader: () => new Promise(() => {}) });
    const started = Date.now();
    expect((await loaderService.lookup({ modelId: 'test' })).status).toBe('unavailable');
    expect(Date.now() - started).toBeLessThan(1000);
    const fetcher = (async (_url: unknown, options?: RequestInit) => new Response(new ReadableStream({
      start(controller) { options?.signal?.addEventListener('abort', () => controller.error(new Error('secret abort detail')), { once: true }); controller.enqueue(new TextEncoder().encode('{')); },
    }))) as typeof fetch;
    const result = await new ModelCatalog({ cachePath: cachePath(), timeoutMs: 30, fetcher }).lookup({ modelId: 'test' });
    expect(result.status).toBe('unavailable');
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});
