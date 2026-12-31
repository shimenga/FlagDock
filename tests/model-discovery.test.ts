import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server';
import { Store } from '../src/db';

const KEY = 'fixture-discovery-secret-do-not-disclose';
const NEW_KEY = 'fixture-discovery-replacement-secret';
type Handler = (request: Request, url: URL) => Response | Promise<Response>;
const handlers = new Map<string, Handler>();
const observations: { path: string; method: string; search: string; auth: string | null; google: string | null; anthropic: string | null; version: string | null }[] = [];
let app: Awaited<ReturnType<typeof createApp>>;
let fixture: ReturnType<typeof Bun.serve>;
let directory: string, dataDir: string, base: string, fixtureBase: string;

async function api(path: string, body?: unknown, extra: Record<string, string> = {}) {
  const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { Origin: base, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() as any };
}
async function discover(input: Record<string, unknown>) {
  const result = await api('/api/models/discover', input);
  expect(result.status, JSON.stringify(result.data)).toBe(200);
  expect(JSON.stringify(result.data)).not.toContain(KEY);
  expect(JSON.stringify(result.data)).not.toContain(NEW_KEY);
  return result.data as { models: { id: string; name: string }[]; truncated: boolean };
}
function serveModels(path: string, handler: Handler) {
  handlers.set(path + '/models', handler);
  return fixtureBase + path;
}
async function withProviderFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>, check: () => Promise<void>) {
  const original = globalThis.fetch;
  const intercepted = spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'discovery-network.invalid') return Promise.resolve().then(() => handler(url, init));
    return original(input, init);
  });
  try { await check(); } finally { intercepted.mockRestore(); }
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ctf-model-discovery-'));
  dataDir = join(directory, 'data');
  const seed = new Store(dataDir);
  seed.setConfig('settings', { ...seed.getSettings(), ompPath: 'ctf-discovery-fixture-missing-omp', workspaceRoot: join(directory, 'workspace') });
  seed.close();
  fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const url = new URL(request.url);
    observations.push({ path: url.pathname, search: url.search, method: request.method, auth: request.headers.get('authorization'), google: request.headers.get('x-goog-api-key'), anthropic: request.headers.get('x-api-key'), version: request.headers.get('anthropic-version') });
    return handlers.get(url.pathname)?.(request, url) ?? new Response('fixture route missing', { status: 404 });
  } });
  fixtureBase = `http://127.0.0.1:${fixture.port}`;
  app = await createApp({ dataDir, port: 0 });
  base = `http://127.0.0.1:${app.server.port}`;
}, 30000);

afterAll(async () => {
  await app?.close();
  await fixture?.stop(true);
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('model discovery protocols', () => {
  test('unsaved OpenAI draft preserves custom prefix and exposes only selectable metadata', async () => {
    const before = await api('/api/models');
    const baseUrl = serveModels('/custom/v1', () => Response.json({ data: [
      { id: 'z-model', owned_by: KEY, api_key: KEY }, { id: 'a-model', name: 'Alpha', private: KEY }, { id: 'z-model' },
      null, { id: 42 }, { id: '' }, { id: 'x'.repeat(251) }, { id: `echo-${KEY}` }, { id: 'echo-name', name: KEY }, { id: 'control\nmodel' },
    ], secret: KEY }));
    const result = await discover({ protocol: 'openai-chat', baseUrl: baseUrl + '/chat/completions/', apiKey: KEY });
    expect(result).toEqual({ models: [{ id: 'a-model', name: 'Alpha' }, { id: 'z-model', name: 'z-model' }], truncated: false });
    const last = observations.at(-1)!;
    expect(last).toMatchObject({ path: '/custom/v1/models', method: 'GET', search: '', auth: `Bearer ${KEY}`, google: null, anthropic: null });
    expect((await api('/api/models')).data).toEqual(before.data);
  });

  test('OpenAI Responses follows after pagination and deduplicates across pages', async () => {
    const start = observations.length;
    const baseUrl = serveModels('/responses-proxy/v1', (_request, url) => {
      if (!url.searchParams.has('after')) return Response.json({ data: [{ id: 'b-model' }], has_more: true, last_id: 'b cursor/+' });
      expect(url.searchParams.get('after')).toBe('b cursor/+');
      return Response.json({ data: [{ id: 'a-model' }, { id: 'b-model' }], has_more: false });
    });
    expect(await discover({ protocol: 'openai-responses', baseUrl: baseUrl + '/responses', apiKey: KEY })).toEqual({ models: [{ id: 'a-model', name: 'a-model' }, { id: 'b-model', name: 'b-model' }], truncated: false });
    expect(observations.length - start).toBe(2);
    expect(observations.at(-1)?.auth).toBe(`Bearer ${KEY}`);
  });

  test('Gemini follows pageToken, strips models/ and filters explicit non-text models', async () => {
    const start = observations.length;
    const baseUrl = serveModels('/gemini/v1beta', (_request, url) => {
      if (!url.searchParams.has('pageToken')) return Response.json({ models: [
        { name: 'models/gemini-z', displayName: 'Gemini Z', supportedGenerationMethods: ['generateContent'], ignored: KEY },
        { name: 'models/embedding-only', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/disabled', supportedGenerationMethods: [] },
      ], nextPageToken: 'next token/+' });
      expect(url.searchParams.get('pageToken')).toBe('next token/+');
      return Response.json({ models: [{ name: 'models/gemini-a' }, { name: 'models/gemini-z' }] });
    });
    expect(await discover({ protocol: 'gemini', baseUrl: baseUrl + '/models/', apiKey: KEY })).toEqual({ models: [{ id: 'gemini-a', name: 'gemini-a' }, { id: 'gemini-z', name: 'Gemini Z' }], truncated: false });
    expect(observations.length - start).toBe(2);
    expect(observations.at(-1)).toMatchObject({ path: '/gemini/v1beta/models', google: KEY, auth: null, anthropic: null });
  });

  test('Anthropic follows after_id and sends protocol-specific authentication', async () => {
    const start = observations.length;
    const baseUrl = serveModels('/anthropic/v1', (_request, url) => {
      if (!url.searchParams.has('after_id')) return Response.json({ data: [{ id: 'claude-z', display_name: 'Claude Z' }], has_more: true, last_id: 'claude-z' });
      expect(url.searchParams.get('after_id')).toBe('claude-z');
      return Response.json({ data: [{ id: 'claude-a', display_name: 'Claude A' }], has_more: false });
    });
    expect(await discover({ protocol: 'anthropic', baseUrl: baseUrl + '/messages', apiKey: KEY })).toEqual({ models: [{ id: 'claude-a', name: 'Claude A' }, { id: 'claude-z', name: 'Claude Z' }], truncated: false });
    expect(observations.length - start).toBe(2);
    expect(observations.at(-1)).toMatchObject({ anthropic: KEY, version: '2023-06-01', auth: null, google: null });
  });
});

describe('model list compatibility paths and response formats', () => {
  test('uses protocol defaults for bare origins and sends the application user agent', async () => {
    for (const protocol of ['openai-chat', 'openai-responses', 'anthropic', 'gemini']) {
      const paths: string[] = [];
      await withProviderFetch((url, init) => {
        paths.push(url.pathname);
        expect(new Headers(init?.headers).get('user-agent')).toBe('CTFWorkbench/0.1.0');
        return Response.json({ data: [{ id: 'root-model' }] });
      }, async () => {
        expect((await discover({ protocol, baseUrl: 'https://discovery-network.invalid/', apiKey: KEY })).models[0]?.id).toBe('root-model');
      });
      expect(paths).toEqual([protocol === 'gemini' ? '/v1beta/models' : '/v1/models']);
    }
  });

  test('preserves custom prefixes and falls back only after 404 or 405 with one shared signal', async () => {
    const paths: string[] = [], signals: (AbortSignal | null | undefined)[] = [];
    await withProviderFetch((url, init) => {
      paths.push(url.pathname); signals.push(init?.signal);
      expect(url.origin).toBe('https://discovery-network.invalid');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + KEY);
      return url.pathname === '/custom/v1/models' ? Response.json({ data: [{ id: 'compatible' }] }) : new Response(KEY, { status: 405 });
    }, async () => { expect((await discover({ baseUrl: 'https://discovery-network.invalid/custom', apiKey: KEY })).models[0]?.id).toBe('compatible'); });
    expect(paths).toEqual(['/custom/models', '/custom/v1/models']);
    expect(signals[0]).toBe(signals[1]);
  });

  test('retains non-v1 versions first and then tries version and unversioned alternatives', async () => {
    const paths: string[] = [];
    await withProviderFetch(url => {
      paths.push(url.pathname);
      return url.pathname === '/gateway/models' ? Response.json({ data: [{ id: 'unversioned' }] }) : new Response(null, { status: 404 });
    }, async () => { await discover({ baseUrl: 'https://discovery-network.invalid/gateway/v2' }); });
    expect(paths).toEqual(['/gateway/v2/models', '/gateway/v1/models', '/gateway/models']);
  });

  test('tries the standard Gemini version after an unsupported beta root', async () => {
    const paths: string[] = [];
    await withProviderFetch(url => {
      paths.push(url.pathname);
      return url.pathname === '/v1/models' ? Response.json({ models: [{ name: 'models/gemini-compatible' }] }) : new Response(null, { status: 404 });
    }, async () => { await discover({ protocol: 'gemini', baseUrl: 'https://discovery-network.invalid' }); });
    expect(paths).toEqual(['/v1beta/models', '/v1/models']);
  });

  test('strips only known terminal compatibility paths and bounds deduplicated same-origin candidates', async () => {
    for (const suffix of ['anthropic', 'openai', 'gemini']) {
      const paths: string[] = [];
      await withProviderFetch(url => { paths.push(url.pathname); return new Response(null, { status: 404 }); }, async () => {
        const result = await api('/api/models/discover', { baseUrl: 'https://discovery-network.invalid/gateway/v2/' + suffix, apiKey: KEY });
        expect(result.status).toBe(400); expect(result.data.error).toContain('手动填写');
      });
      expect(paths).toEqual(['/gateway/v2/' + suffix + '/models', '/gateway/v2/' + suffix + '/v1/models', '/gateway/v2/models', '/gateway/v1/models', '/gateway/models']);
      expect(new Set(paths).size).toBe(paths.length); expect(paths.length).toBeLessThanOrEqual(8);
    }
  });

  test('removes complete compatibility suffixes before trying the remaining API root', async () => {
    for (const suffix of ['/apps/anthropic', '/api/anthropic', '/api/coding', '/claude', '/step_plan']) {
      const paths: string[] = [];
      await withProviderFetch(url => {
        paths.push(url.pathname);
        return url.pathname === '/v1/models' ? Response.json({ data: [{ id: 'root-compatible' }] }) : new Response(null, { status: 404 });
      }, async () => { await discover({ baseUrl: 'https://discovery-network.invalid' + suffix }); });
      expect(paths).toEqual([suffix + '/models', suffix + '/v1/models', '/v1/models']);
    }
  });

  test('treats explicit models URLs as exact and stops on authentication, rate limits or upstream failures', async () => {
    for (const [path, statuses] of [['/exact/models', [404, 405]], ['/custom', [401, 403, 429, 500]]] as const) {
      for (const status of statuses) {
        let calls = 0;
        await withProviderFetch(() => { calls++; return new Response(KEY, { status }); }, async () => {
          const result = await api('/api/models/discover', { baseUrl: 'https://discovery-network.invalid' + path, apiKey: KEY });
          expect(result.status).toBe(400); expect(JSON.stringify(result.data)).not.toContain(KEY);
        });
        expect(calls).toBe(1);
      }
    }
  });

  test('never switches paths after TLS or network errors or an invalid successful response', async () => {
    for (const code of ['CERT_HAS_EXPIRED', 'ECONNREFUSED', 'ENOTFOUND', '']) {
      let calls = 0;
      await withProviderFetch(() => { calls++; if (code) throw Object.assign(new Error(KEY), { code }); return Response.json({ unrelated: [] }); }, async () => {
        const result = await api('/api/models/discover', { baseUrl: 'https://discovery-network.invalid/custom', apiKey: KEY });
        expect(result.status).toBe(400); expect(JSON.stringify(result.data)).not.toContain(KEY);
      });
      expect(calls).toBe(1);
    }
  });

  test('keeps pagination on the selected endpoint and never mixes a second candidate dataset', async () => {
    const paths: string[] = [];
    await withProviderFetch(url => {
      paths.push(url.pathname + url.search);
      if (url.pathname === '/paged/models') return new Response(null, { status: 404 });
      if (url.searchParams.has('after')) return Response.json({ data: [{ id: 'second' }] });
      return Response.json({ data: [{ id: 'first' }], has_more: true, last_id: 'cursor' });
    }, async () => {
      expect((await discover({ baseUrl: 'https://discovery-network.invalid/paged' })).models.map(item => item.id)).toEqual(['first', 'second']);
    });
    expect(paths).toEqual(['/paged/models', '/paged/v1/models', '/paged/v1/models?after=cursor']);
  });

  test('shares the original timeout across fallback attempts', async () => {
    const prefix = '/compat-timeout';
    handlers.set(prefix + '/models', async () => { await Bun.sleep(650); return new Response(null, { status: 404 }); });
    handlers.set(prefix + '/v1/models', async () => { await Bun.sleep(650); return Response.json({ data: [] }); });
    const started = Date.now();
    const result = await api('/api/models/discover', { baseUrl: fixtureBase + prefix, timeoutMs: 1000 });
    expect(result.status).toBe(400); expect(result.data.error).toContain('超时');
    expect(Date.now() - started).toBeLessThan(1800);
  }, 5000);

  test('accepts models slug and id variants and native Gemini names while deduplicating metadata', async () => {
    const baseUrl = serveModels('/compatible-response', () => Response.json({ models: [
      { slug: 'slug-model', id: 'ignored-id', name: 'Slug Model' }, { id: 'id-model' }, { slug: 'slug-model' },
      { slug: 42, id: 'fallback-id' }, { name: 'models/native-model' }, { name: 'unrelated-label' },
      { slug: KEY }, { id: NEW_KEY, name: KEY }, null,
    ] }));
    expect((await discover({ baseUrl, apiKey: KEY })).models).toEqual([
      { id: 'fallback-id', name: 'fallback-id' }, { id: 'id-model', name: 'id-model' },
      { id: 'native-model', name: 'models/native-model' }, { id: 'slug-model', name: 'Slug Model' },
    ]);
  });

  test('prefers valid data arrays over unrelated malformed or populated models fields', async () => {
    for (const models of [{ unexpected: true }, null, [{ id: 'must-not-win' }]]) {
      const baseUrl = serveModels('/data-priority', () => Response.json({ data: [{ id: 'data-model' }], models }));
      expect((await discover({ baseUrl })).models).toEqual([{ id: 'data-model', name: 'data-model' }]);
    }
    const baseUrl = serveModels('/empty-data-priority', () => Response.json({ data: [], models: [{ id: 'must-not-win' }] }));
    expect((await discover({ baseUrl })).models).toEqual([]);
  });
});

describe('discovery drafts and saved credentials', () => {
  test('reuses a disabled config key, respects overrides and clear, and persists no changes', async () => {
    const baseUrl = serveModels('/saved/v1', () => Response.json({ data: [{ id: 'saved-model' }] }));
    const saved = await api('/api/models', { name: 'Disabled saved fixture', modelId: 'saved-model', protocol: 'openai-chat', baseUrl, apiKey: KEY, enabled: false });
    expect(saved.status).toBe(201);
    const original = saved.data;
    const audit = new Store(dataDir);
    try {
      const protectedKey = audit.getModelSecret(original.id);
      for (const supplied of [{}, { apiKey: '' }, { apiKey: '  ' }]) {
        await discover({ modelConfigId: original.id, ...supplied });
        expect(observations.at(-1)?.auth).toBe(`Bearer ${KEY}`);
      }
      await discover({ modelConfigId: original.id, apiKey: NEW_KEY });
      expect(observations.at(-1)?.auth).toBe(`Bearer ${NEW_KEY}`);
      const alternate = serveModels('/alternate/v1', () => Response.json({ data: [{ id: 'alternate', display_name: 'Alternate' }] }));
      await discover({ modelConfigId: original.id, protocol: 'anthropic', baseUrl: alternate, apiKey: NEW_KEY });
      expect(observations.at(-1)).toMatchObject({ path: '/alternate/v1/models', anthropic: NEW_KEY, auth: null });
      await discover({ modelConfigId: original.id, apiKey: NEW_KEY, clearApiKey: true });
      expect(observations.at(-1)?.auth).toBeNull();
      expect(audit.getModelSecret(original.id)).toBe(protectedKey);
      expect(audit.getModel(original.id)).toEqual(original);
      expect((await api('/api/models')).data).toEqual([original]);
    } finally { audit.close(); }
  }, 45000);

  test('a local compatible API can list models without an API key', async () => {
    const baseUrl = serveModels('/local/v1', () => Response.json({ data: [{ id: 'local-model' }] }));
    expect((await discover({ baseUrl })).models[0]?.id).toBe('local-model');
    expect(observations.at(-1)?.auth).toBeNull();
  });

  test('valid empty model lists return an empty state', async () => {
    for (const protocol of ['openai-chat', 'gemini']) {
      const baseUrl = serveModels('/empty/' + protocol, () => Response.json(protocol === 'gemini' ? { models: [] } : { data: [] }));
      expect(await discover({ protocol, baseUrl, apiKey: KEY })).toEqual({ models: [], truncated: false });
    }
  });
});

describe('discovery bounds and error handling', () => {
  test('rejects invalid draft fields and unsafe URL forms before any outbound request', async () => {
    const start = observations.length;
    const valid = { baseUrl: fixtureBase + '/invalid/v1', protocol: 'openai-chat', apiKey: KEY };
    const invalid = [
      { baseUrl: 'ftp://example.invalid/v1' }, { baseUrl: 'not a URL' }, { baseUrl: fixtureBase + '/v1?key=' + KEY },
      { baseUrl: fixtureBase + '/v1?' }, { baseUrl: fixtureBase + '/v1#fragment' }, { baseUrl: fixtureBase + '/v1#' },
      { baseUrl: `http://user:${KEY}@127.0.0.1/v1` }, { protocol: 'unsupported' }, { apiKey: 42 }, { clearApiKey: 'yes' },
      { timeoutMs: 0 }, { timeoutMs: 600001 }, { modelConfigId: 'missing-model' }, { modelConfigId: 42 },
    ];
    for (const fields of invalid) {
      const response = await api('/api/models/discover', { ...valid, ...fields });
      expect(response.status, JSON.stringify(fields)).toBe(400);
      expect(JSON.stringify(response.data)).not.toContain(KEY);
    }
    expect(observations.length).toBe(start);
  });

  test('returns useful HTTP errors without disclosing upstream bodies or credentials', async () => {
    for (const [status, message] of [[401, '认证失败'], [403, '认证失败'], [404, '手动填写'], [429, '限流'], [500, 'HTTP 500']] as const) {
      const baseUrl = serveModels('/status/' + status, () => Response.json({ error: { message: KEY, credential: NEW_KEY } }, { status }));
      const response = await api('/api/models/discover', { baseUrl, apiKey: KEY });
      expect(response.status).toBe(400);
      expect(response.data.error).toContain(message);
      expect(JSON.stringify(response.data)).not.toContain(KEY);
      expect(JSON.stringify(response.data)).not.toContain(NEW_KEY);
    }
  });

  test('rejects malformed JSON, unsupported shapes and invalid pagination without upstream text', async () => {
    const responses = [
      () => new Response('not JSON ' + KEY), () => Response.json([]), () => Response.json({ error: { message: KEY } }),
      () => Response.json({ data: {}, secret: KEY }), () => Response.json({ data: [], has_more: true }),
      () => Response.json({ data: [{ id: 'a' }], has_more: true, last_id: 42 }),
    ];
    for (let i = 0; i < responses.length; i++) {
      const baseUrl = serveModels('/invalid-response/' + i, responses[i]);
      const result = await api('/api/models/discover', { baseUrl, apiKey: KEY });
      expect(result.status).toBe(400);
      expect(JSON.stringify(result.data)).not.toContain(KEY);
    }
  });

  test('bounds both declared and streaming response sizes', async () => {
    const oversized = new TextEncoder().encode('x'.repeat(2_000_001));
    const handlersToTest: Handler[] = [
      () => new Response(oversized, { headers: { 'Content-Length': String(oversized.length) } }),
      () => new Response(new ReadableStream({ start(controller) { controller.enqueue(oversized); controller.close(); } })),
    ];
    for (let i = 0; i < handlersToTest.length; i++) {
      const baseUrl = serveModels('/oversized/' + i, handlersToTest[i]);
      const result = await api('/api/models/discover', { baseUrl, apiKey: KEY });
      expect(result.status).toBe(400);
      expect(result.data.error).toContain('响应过大');
    }
  });

  test('uses the request timeout for both headers and the response body', async () => {
    const headerBase = serveModels('/timeout/headers', async () => { await Bun.sleep(1200); return Response.json({ data: [] }); });
    const bodyBase = serveModels('/timeout/body', () => {
      let timer: ReturnType<typeof setInterval>;
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"data":[')); timer = setInterval(() => { try { controller.enqueue(new TextEncoder().encode(' ')); } catch { clearInterval(timer); } }, 50); },
        cancel() { clearInterval(timer); },
      }));
    });
    for (const baseUrl of [headerBase, bodyBase]) {
      const started = Date.now();
      const result = await api('/api/models/discover', { baseUrl, apiKey: KEY, timeoutMs: 1000 });
      expect(result.status).toBe(400);
      expect(result.data.error).toContain('超时');
      expect(Date.now() - started).toBeLessThan(4000);
      expect(JSON.stringify(result.data)).not.toContain(KEY);
    }
  }, 10000);

  test('follows supported same-origin redirects and keeps protocol authentication', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      for (const protocol of ['openai-chat', 'gemini', 'anthropic']) {
        const prefix = '/redirect/same/' + status + '/' + protocol;
        const destination = serveModels(prefix + '/target', () => Response.json(protocol === 'gemini' ? { models: [{ name: 'models/redirected' }] } : { data: [{ id: 'redirected' }] }));
        const baseUrl = serveModels(prefix, () => new Response(KEY, { status, headers: { Location: new URL(destination + '/models').pathname } }));
        const start = observations.length;
        expect((await discover({ baseUrl, protocol, apiKey: KEY })).models).toEqual([{ id: 'redirected', name: 'redirected' }]);
        const requests = observations.slice(start);
        expect(requests.map(item => item.path)).toEqual([prefix + '/models', prefix + '/target/models']);
        expect(requests[1]).toMatchObject({ method: 'GET', auth: protocol === 'openai-chat' ? `Bearer ${KEY}` : null, google: protocol === 'gemini' ? KEY : null, anthropic: protocol === 'anthropic' ? KEY : null });
      }
    }
  });

  test('cancels redirect bodies before the next request and shares one signal', async () => {
    const events: string[] = [], signals: (AbortSignal | null | undefined)[] = [];
    await withProviderFetch((url, init) => {
      signals.push(init?.signal);
      expect(init?.redirect).toBe('manual');
      if (url.pathname === '/v1/models') {
        events.push('redirect');
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(KEY)); }, cancel() { events.push('cancel'); } }), { status: 302, headers: { Location: '/final/models' } });
      }
      events.push('destination');
      return Response.json({ data: [{ id: 'redirected' }] });
    }, async () => {
      expect((await discover({ baseUrl: 'https://discovery-network.invalid/v1', apiKey: KEY })).models[0]?.id).toBe('redirected');
    });
    expect(events).toEqual(['redirect', 'cancel', 'destination']);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBe(signals[0]);
  });

  test('rejects changes of origin, protocol or port without exposing Location or forwarding keys', async () => {
    let destinationCalls = 0;
    const destination = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { destinationCalls++; return Response.json({ data: [] }); } });
    try {
      const targets = [
        `http://127.0.0.1:${destination.port}/private/${NEW_KEY}`,
        fixtureBase.replace('http:', 'https:') + '/private/' + NEW_KEY,
        fixtureBase.replace('127.0.0.1', 'localhost') + '/private/' + NEW_KEY,
      ];
      for (const [index, target] of targets.entries()) {
        for (const protocol of ['openai-chat', 'gemini', 'anthropic']) {
          const path = '/redirect/cross/' + index + '/' + protocol;
          const baseUrl = serveModels(path, () => new Response(KEY, { status: 302, headers: { Location: target } }));
          const start = observations.length;
          const result = await api('/api/models/discover', { baseUrl, protocol, apiKey: KEY });
          expect(result.status).toBe(400);
          expect(result.data.error).toContain('跨源重定向');
          expect(result.data.error).toContain('最终接口地址');
          expect(JSON.stringify(result.data)).not.toContain(KEY);
          expect(JSON.stringify(result.data)).not.toContain(NEW_KEY);
          expect(JSON.stringify(result.data)).not.toContain(target);
          expect(observations.slice(start).map(item => item.path)).toEqual([path + '/models']);
        }
      }
      expect(destinationCalls).toBe(0);
    } finally { destination.stop(true); }
  });

  test('rejects credential-bearing and invalid redirect destinations without exposing them', async () => {
    const targets = ['', 'http://[', fixtureBase.replace('http://', `http://user:${NEW_KEY}@`) + '/private/models'];
    for (const [index, target] of targets.entries()) {
      const path = '/redirect/invalid/' + index;
      const baseUrl = serveModels(path, () => new Response(KEY, { status: 302, headers: target ? { Location: target } : {} }));
      const start = observations.length;
      const result = await api('/api/models/discover', { baseUrl, apiKey: KEY });
      expect(result.status).toBe(400);
      expect(result.data.error).toContain('最终接口地址');
      expect(JSON.stringify(result.data)).not.toContain(KEY);
      expect(JSON.stringify(result.data)).not.toContain(NEW_KEY);
      expect(observations.slice(start).map(item => item.path)).toEqual([path + '/models']);
    }
  });

  test('stops redirect loops including fragment-only loops', async () => {
    for (const fragmentOnly of [false, true]) {
      const prefix = '/redirect/loop/' + String(fragmentOnly);
      const baseUrl = serveModels(prefix, () => new Response(KEY, { status: 301, headers: { Location: fragmentOnly ? '#' + NEW_KEY : prefix + '/second/models' } }));
      serveModels(prefix + '/second', () => new Response(KEY, { status: 307, headers: { Location: prefix + '/models' } }));
      const start = observations.length;
      const result = await api('/api/models/discover', { baseUrl, apiKey: KEY });
      expect(result.status).toBe(400);
      expect(result.data.error).toContain('循环重定向');
      expect(JSON.stringify(result.data)).not.toContain(KEY);
      expect(JSON.stringify(result.data)).not.toContain(NEW_KEY);
      expect(observations.length - start).toBe(fragmentOnly ? 1 : 2);
    }
  });

  test('allows four redirect hops and refuses a fifth before contacting it', async () => {
    for (const hops of [4, 5]) {
      const prefix = '/redirect/hops/' + hops;
      for (let index = 0; index <= hops; index++) {
        serveModels(prefix + '/' + index, () => index === hops ? Response.json({ data: [{ id: 'four-hops' }] }) : new Response(KEY, { status: 308, headers: { Location: prefix + '/' + (index + 1) + '/models' } }));
      }
      const start = observations.length;
      const result = await api('/api/models/discover', { baseUrl: fixtureBase + prefix + '/0', apiKey: KEY });
      expect(observations.length - start).toBe(5);
      expect(JSON.stringify(result.data)).not.toContain(KEY);
      if (hops === 4) {
        expect(result.status).toBe(200);
        expect(result.data.models).toEqual([{ id: 'four-hops', name: 'four-hops' }]);
      } else {
        expect(result.status).toBe(400);
        expect(result.data.error).toContain('重定向次数过多');
      }
    }
  });

  test('does not reset the request timeout when following a redirect', async () => {
    const prefix = '/redirect/timeout';
    const baseUrl = serveModels(prefix, async () => { await Bun.sleep(600); return new Response(null, { status: 302, headers: { Location: prefix + '/target/models' } }); });
    serveModels(prefix + '/target', async () => { await Bun.sleep(600); return Response.json({ data: [] }); });
    const started = Date.now();
    const result = await api('/api/models/discover', { baseUrl, apiKey: KEY, timeoutMs: 1000 });
    expect(result.status).toBe(400);
    expect(result.data.error).toContain('超时');
    expect(Date.now() - started).toBeLessThan(1800);
    expect(JSON.stringify(result.data)).not.toContain(KEY);
  }, 5000);

  test('classifies known network codes and causes while never echoing exception text', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ code: 'ENOTFOUND' }, 'DNS'], [{ cause: { code: 'EAI_AGAIN' } }, 'DNS'],
      [{ code: 'ECONNREFUSED' }, '连接被拒绝'], [{ cause: { code: 'ECONNRESET' } }, '连接已重置'],
      [{ code: 'ENETUNREACH' }, '无法连接'], [{ code: 'CERT_HAS_EXPIRED' }, 'TLS'],
      [{ cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } }, 'TLS'], [{ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'TLS'],
      [{ code: 'EPROTO' }, 'TLS'], [{ code: 'ETIMEDOUT' }, '超时'],
      [{ cause: { code: 'UND_ERR_BODY_TIMEOUT' } }, '超时'], [{ name: 'TimeoutError' }, '超时'],
      [{ code: 'UnexpectedRedirect' }, '最终接口地址'],
      [{ code: KEY, cause: { code: NEW_KEY } }, '无法获取模型列表'],
      [{}, '无法获取模型列表'],
    ];
    for (const [fields, expected] of cases) {
      const error = Object.assign(new Error(`ENOTFOUND https://user:${KEY}@private.invalid/${NEW_KEY}`), fields, { path: NEW_KEY, headers: { Authorization: KEY } });
      await withProviderFetch(() => { throw error; }, async () => {
        const result = await api('/api/models/discover', { baseUrl: 'https://discovery-network.invalid/v1', apiKey: KEY });
        expect(result.status).toBe(400);
        expect(result.data.error).toContain(expected);
        expect(JSON.stringify(result.data)).not.toContain(KEY);
        expect(JSON.stringify(result.data)).not.toContain(NEW_KEY);
        expect(JSON.stringify(result.data)).not.toContain('private.invalid');
      });
    }
  });

  test('classifies response-body connection failures without exposing stream errors', async () => {
    await withProviderFetch(() => new Response(new ReadableStream({ start(controller) { controller.error(Object.assign(new Error(KEY + NEW_KEY), { cause: { code: 'ECONNRESET' } })); } })), async () => {
      const result = await api('/api/models/discover', { baseUrl: 'https://discovery-network.invalid/v1', apiKey: KEY });
      expect(result.status).toBe(400);
      expect(result.data.error).toContain('连接已重置');
      expect(JSON.stringify(result.data)).not.toContain(KEY);
      expect(JSON.stringify(result.data)).not.toContain(NEW_KEY);
    });
  });

  test('caps unique model count and marks partial results', async () => {
    const baseUrl = serveModels('/many-models', () => Response.json({ data: Array.from({ length: 1001 }, (_, i) => ({ id: `model-${String(i).padStart(4, '0')}` })) }));
    const result = await discover({ baseUrl });
    expect(result.models).toHaveLength(1000);
    expect(result.truncated).toBe(true);
    expect(result.models.at(-1)?.id).toBe('model-0999');
  });

  test('caps pagination and stops repeated cursors with a partial result', async () => {
    for (const repeat of [false, true]) {
      let calls = 0;
      const baseUrl = serveModels('/pages/' + String(repeat), () => {
        calls++;
        return Response.json({ data: [{ id: `model-${calls}` }], has_more: true, last_id: repeat ? 'repeated-cursor' : `cursor-${calls}` });
      });
      const result = await discover({ baseUrl });
      expect(result.truncated).toBe(true);
      expect(calls).toBe(repeat ? 2 : 10);
      expect(result.models.length).toBe(calls);
    }
  });

  test('rejects cross-site discovery before making an outbound request', async () => {
    const baseUrl = serveModels('/cross-site', () => Response.json({ data: [{ id: 'must-not-be-requested' }] }));
    const start = observations.length;
    for (const headers of [{ Origin: 'https://unrelated.invalid' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const result = await api('/api/models/discover', { baseUrl, apiKey: KEY }, headers);
      expect(result.status).toBe(403);
    }
    expect(observations.length).toBe(start);
  });
});
