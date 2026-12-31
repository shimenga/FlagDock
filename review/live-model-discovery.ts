import { writeFile } from 'node:fs/promises';

// Exercise the actual listening service without reading secrets or saving models.
const base = 'http://127.0.0.1:4317';
const before = await fetch(base + '/api/models').then(r => r.json());
const paths: string[] = [];
let generationRequests = 0;
const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  if (request.method !== 'GET') { generationRequests++; return new Response(null, { status: 405 }); }
  const path = new URL(request.url).pathname;
  paths.push(path);
  if (path === '/redirect/models') return new Response(null, { status: 302, headers: { Location: '/v1/models' } });
  if (path === '/compat/models') return new Response(null, { status: 404 });
  if (path === '/compat/v1/models') return Response.json({ models: [{ slug: 'fixture-gateway-discovery', name: '本地网关列表验收' }] });
  if (path !== '/v1/models') return new Response(null, { status: 405 });
  return Response.json({ data: [{ id: 'fixture-live-discovery', name: '本地模型列表验收' }] });
} });

async function discover(baseUrl: string) {
  const response = await fetch(base + '/api/models/discover', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ protocol: 'openai-chat', baseUrl, timeoutMs: 2000 }) });
  return { response, result: await response.json() as any };
}

try {
  const health = await fetch(base + '/api/health').then(r => r.json()) as any;
  if (health.service !== 'ctf-workbench') throw new Error('Workbench health identity missing');
  const fixtureBase = 'http://127.0.0.1:' + fixture.port;
  for (const suffix of ['/v1', '', '/redirect/models']) {
    const { response, result } = await discover(fixtureBase + suffix);
    if (!response.ok || result.models?.[0]?.id !== 'fixture-live-discovery') throw new Error('Live discovery route failed: ' + suffix);
  }
  const fallback = await discover(fixtureBase + '/compat');
  if (!fallback.response.ok || fallback.result.models?.[0]?.id !== 'fixture-gateway-discovery') throw new Error('Live endpoint fallback or gateway schema failed');
  if (!paths.includes('/compat/models') || !paths.includes('/compat/v1/models')) throw new Error('Expected fallback requests missing');

  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) });
  const refusedBase = 'http://127.0.0.1:' + reservation.port + '/v1';
  reservation.stop(true);
  const refused = await discover(refusedBase);
  if (refused.response.ok || !refused.result.error?.includes('连接被拒绝')) throw new Error('Specific connection failure diagnosis missing');

  const catalogResponse = await fetch(base + '/api/model-catalog/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ modelId: 'gpt-4.1', baseUrl: 'https://api.openai.com/v1', protocol: 'openai-chat' }) });
  const catalog = await catalogResponse.json() as any;
  if (!catalogResponse.ok || catalog.status !== 'matched' || !Number.isSafeInteger(catalog.contextWindow) || catalog.contextWindow <= 0) throw new Error('Live public catalog lookup failed');
  const after = await fetch(base + '/api/models').then(r => r.json());
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Discovery changed saved model configuration');
  if (generationRequests !== 0) throw new Error('Unexpected generation request');
  const report = { status: 'passed', checkedAt: new Date().toISOString(), base, service: health.service, metadataRequests: paths.length, fixturePaths: paths, rootUrlSupported: true, sameOriginRedirect: true, endpointFallback: true, gatewaySchema: true, specificNetworkError: true, catalogStatus: catalog.status, catalogContextWindow: catalog.contextWindow, savedModelCount: Array.isArray(before) ? before.length : null, modelConfigurationUnchanged: true, generationRequests };
  await writeFile(new URL('./live-model-discovery.json', import.meta.url), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(report));
} finally { fixture.stop(true); }
