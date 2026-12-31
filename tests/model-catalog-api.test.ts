import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ModelCatalog } from '../src/model-catalog';
import { createApp } from '../src/server';

let directory: string, base: string;
let app: Awaited<ReturnType<typeof createApp>>;
let loads = 0;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ctf-catalog-api-'));
  const modelCatalog = new ModelCatalog({ cachePath: join(directory, 'catalog.json'), loader: async () => {
    loads++;
    return { fixture: { id: 'fixture', name: 'Fixture Provider', api: 'https://fixture.invalid/v1', models: {
      'fixture-light': { id: 'fixture-light', name: 'Fixture Light', limit: { context: 262144, output: 8192 } },
    } } };
  } });
  app = await createApp({ dataDir: join(directory, 'data'), port: 0, modelCatalog });
  base = 'http://127.0.0.1:' + app.server.port;
}, 30000);

afterAll(async () => {
  await app?.close();
  if (directory) {
    const rel = relative(resolve(tmpdir()), resolve(directory));
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || !rel.startsWith('ctf-catalog-api-')) throw new Error('Unexpected temporary cleanup target');
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function lookup(body: unknown, origin = base) {
  const response = await fetch(base + '/api/model-catalog/lookup', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, data: await response.json() as any };
}

describe('model catalog HTTP integration', () => {
  test('returns catalog context for an unsaved draft without creating configuration', async () => {
    const before = await fetch(base + '/api/models').then(r => r.json());
    const result = await lookup({ modelId: 'fixture-light', baseUrl: 'https://fixture.invalid/v1', protocol: 'openai-chat', apiKey: 'fixture-not-forwarded-secret' });
    expect(result.status).toBe(200);
    expect(result.data).toMatchObject({ status: 'matched', source: 'models.dev', modelId: 'fixture-light', contextWindow: 262144 });
    expect(JSON.stringify(result.data)).not.toContain('fixture-not-forwarded-secret');
    expect(await fetch(base + '/api/models').then(r => r.json())).toEqual(before);
    expect(loads).toBe(1);
  });

  test('missing model is an actionable result and shares the cached catalog', async () => {
    const result = await lookup({ modelId: 'missing-fixture-model' });
    expect(result.status).toBe(200);
    expect(result.data).toMatchObject({ status: 'not-found', source: 'models.dev' });
    expect(result.data.contextWindow).toBeUndefined();
    expect(loads).toBe(1);
  });

  test('invalid input and cross-site requests are rejected before catalog access', async () => {
    for (const body of [{}, { modelId: 123 }, { modelId: '' }, { modelId: 'a'.repeat(251) }, { modelId: 'a', protocol: 'unknown' }, { modelId: 'a', baseUrl: 123 }, { modelId: 'a', baseUrl: 'https://user:secret@fixture.invalid' }, { modelId: 'a', baseUrl: 'https://fixture.invalid?key=secret' }]) {
      expect((await lookup(body)).status).toBe(400);
    }
    expect((await lookup({ modelId: 'fixture-light' }, 'https://external.invalid')).status).toBe(403);
    expect(loads).toBe(1);
  });
});
