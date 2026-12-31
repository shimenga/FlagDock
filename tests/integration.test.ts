import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server';
import { Store } from '../src/db';
import type { TaskRecord } from '../src/types';

const KEY = 'fixture-key-do-not-disclose-5e89';
const bytes = new Uint8Array(9 * 1024 * 1024 + 137);
for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) % 251;
const observations: { path: string; range: string | null; authorization: string | null }[] = [];
let app: Awaited<ReturnType<typeof createApp>>;
let fixture: ReturnType<typeof Bun.serve>;
let redirectTarget: ReturnType<typeof Bun.serve>;
let directory: string, base: string, fixtureBase: string;

async function api(path: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) {
  return fetch(base + path, { method, headers: { Origin: base, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function json(path: string, method = 'GET', body?: unknown) {
  const response = await api(path, method, body);
  const result = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
  return result as any;
}
async function waitTask(id: string, predicate: (task: any) => boolean, timeout = 20000) {
  const end = Date.now() + timeout;
  let last: any;
  while (Date.now() < end) {
    last = await json(`/api/tasks/${id}`);
    if (predicate(last)) return last;
    await Bun.sleep(60);
  }
  throw new Error(`Task timed out: ${JSON.stringify(last)}`);
}
function fixtureFile(request: Request, path: string) {
  const range = request.headers.get('range');
  observations.push({ path, range, authorization: request.headers.get('authorization') });
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', ETag: '"fixture-v1"', 'Content-Length': String(bytes.length) };
  if (request.method === 'HEAD') return new Response(null, { headers });
  let start = 0, end = bytes.length - 1, status = 200;
  if (range && path !== '/ignore-range') {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) return new Response(null, { status: 416 });
    start = Number(match[1]); end = match[2] ? Number(match[2]) : end;
    if (start > end || end >= bytes.length) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${bytes.length}` } });
    status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${bytes.length}`; headers['Content-Length'] = String(end - start + 1);
  }
  if (path === '/slow') {
    let cursor = start, timer: ReturnType<typeof setInterval>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { timer = setInterval(() => { try { if (cursor > end) { clearInterval(timer); controller.close(); return; } const next = Math.min(cursor + 65536, end + 1); controller.enqueue(bytes.subarray(cursor, next)); cursor = next; } catch { clearInterval(timer); } }, 10); }, cancel() { clearInterval(timer); } });
    return new Response(body, { status, headers });
  }
  return new Response(bytes.subarray(start, end + 1), { status, headers });
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ctf-workbench-test-'));
  redirectTarget = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) { observations.push({ path: '/redirect-target', range: request.headers.get('range'), authorization: request.headers.get('authorization') }); return new Response('redirect payload'); } });
  fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (['/range', '/ignore-range', '/slow'].includes(path)) return fixtureFile(request, path);
    if (path === '/redirect') return new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${redirectTarget.port}/target` } });
    if (request.method !== 'POST') return new Response('missing', { status: 404 });
    const body = await request.json() as any;
    const hasTool = Boolean(body.tools?.length);
    if (path.endsWith('/chat/completions')) {
      const name = body.tools?.[0]?.function?.name || 'connection_test';
      return Response.json({ id: 'chat-fixture', object: 'chat.completion', choices: [{ index: 0, message: hasTool ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'function', function: { name, arguments: '{"ok":true}' } }] } : { role: 'assistant', content: 'OK' }, finish_reason: hasTool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    }
    if (path.endsWith('/responses')) {
      const name = body.tools?.[0]?.name || 'connection_test';
      return Response.json({ id: 'resp-fixture', status: 'completed', output: hasTool ? [{ type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name, arguments: '{"ok":true}' }] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 10, output_tokens: 2 } });
    }
    if (path.includes(':generateContent')) {
      const name = body.tools?.[0]?.functionDeclarations?.[0]?.name || 'connection_test';
      return Response.json({ candidates: [{ content: { role: 'model', parts: hasTool ? [{ functionCall: { name, args: { ok: true } } }] : [{ text: 'OK' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } });
    }
    if (path.endsWith('/messages')) {
      const name = body.tools?.[0]?.name || 'connection_test';
      return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', content: hasTool ? [{ type: 'tool_use', id: 'tool_fixture', name, input: { ok: true } }] : [{ type: 'text', text: 'OK' }], stop_reason: hasTool ? 'tool_use' : 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } });
    }
    return new Response('missing', { status: 404 });
  } });
  fixtureBase = `http://127.0.0.1:${fixture.port}`;
  app = await createApp({ dataDir: join(directory, 'data'), port: 0, hostname: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.port}`;
  await json('/api/settings', 'PUT', { workspaceRoot: join(directory, 'work'), maxConcurrentDownloads: 2, downloadConnections: 4 });
}, 30000);
afterAll(async () => {
  await app?.close(); await fixture?.stop(true); await redirectTarget?.stop(true);
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('localhost API and model configuration', () => {
  test('starts with honest empty data and serves the app', async () => {
    const data = await json('/api/bootstrap');
    expect(data.models).toEqual([]); expect(data.tasks).toEqual([]); expect(data.health.status).toBe('ok');
    const response = await fetch(base); expect(response.ok).toBe(true); expect(await response.text()).toContain('app.js');
  });
  test('rejects cross-site writes and unauthenticated capture', async () => {
    const response = await api('/api/tasks', 'POST', { title: 'cross-site' }, { Origin: 'https://unrelated.invalid' });
    expect(response.status).toBe(403);
    const capture = await api('/api/capture', 'POST', { title: 'unauthenticated' }); expect([401, 403]).toContain(capture.status);
    const pair = await json('/api/pairing');
    const preflight = await fetch(base + '/api/capture', { method: 'OPTIONS', headers: { Origin: 'chrome-extension://testextension', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
    expect(preflight.ok).toBe(true); expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('chrome-extension://testextension');
    const accepted = await api('/api/capture', 'POST', { title: 'captured fixture', description: 'untrusted text', attachments: [] }, { Origin: 'chrome-extension://testextension', Authorization: `Bearer ${pair.token}` });
    expect(accepted.ok).toBe(true); expect((await accepted.json()).title).toBe('captured fixture');
  });
  for (const protocol of ['openai-chat', 'openai-responses', 'gemini', 'anthropic']) {
    test(`${protocol}: independent credentials, connection and tool-call tests`, async () => {
      const model = await json('/api/models', 'POST', { name: `${protocol} fixture`, protocol, baseUrl: fixtureBase + (protocol === 'gemini' ? '/gemini/v1beta' : '/v1'), modelId: 'fixture-model', apiKey: KEY, supportsTools: true, inputPricePerMillion: 0.1, outputPricePerMillion: 0.2 });
      expect(model.apiKeyConfigured).toBe(true); expect(JSON.stringify(model)).not.toContain(KEY);
      expect(model.inputPricePerMillion).toBe(0.1);
      const changed = await json(`/api/models/${model.id}`, 'PATCH', { name: `${protocol} renamed`, apiKey: '' });
      expect(changed.apiKeyConfigured).toBe(true);
      const connection = await json(`/api/models/${model.id}/test`, 'POST', { tools: false }); expect(connection.ok, JSON.stringify(connection)).toBe(true);
      const tools = await json(`/api/models/${model.id}/test`, 'POST', { tools: true }); expect(tools.ok, JSON.stringify(tools)).toBe(true); expect(tools.toolCalling).toBe(true);
      const bootstrap = await json('/api/bootstrap'); expect(JSON.stringify(bootstrap)).not.toContain(KEY);
    // Saving, editing and resolving the key invoke Windows DPAPI subprocesses.
    }, 45000);
  }
  test('deleting a model clears routing references and validation is atomic', async () => {
    const models = await json('/api/models'); const id = models[0].id;
    await json('/api/routing', 'PUT', { triageModelId: id });
    await json(`/api/models/${id}`, 'DELETE');
    expect((await json('/api/routing')).triageModelId).toBeNull();
    const before = await json('/api/settings');
    const invalid = await api('/api/settings', 'PUT', { maxConcurrentDownloads: 0 }); expect(invalid.status).toBe(400);
    expect(await json('/api/settings')).toEqual(before);
  });
});

describe('download and artifact lifecycle', () => {
  for (const path of ['/range', '/ignore-range']) {
    test(`downloads and verifies bytes when server behavior is ${path}`, async () => {
      const task = await json('/api/tasks', 'POST', { title: `download ${path}`, description: 'fixture', attachments: [{ url: fixtureBase + path, fileName: 'challenge.bin' }] });
      const ready = await waitTask(task.id, task => ['ready', 'failed'].includes(task.status));
      expect(ready.status).toBe('ready'); expect(ready.attachments[0].downloadedBytes).toBe(bytes.length);
      expect(ready.attachments[0].connections).toBe(path === '/ignore-range' ? 1 : 4);
      const files = await json(`/api/tasks/${task.id}/files`);
      const file = files.find((file: any) => file.path.endsWith('challenge.bin')); expect(file).toBeDefined();
      const response = await api(`/api/tasks/${task.id}/file?path=${encodeURIComponent(file.path)}`); expect(response.ok).toBe(true);
      const received = new Uint8Array(await response.arrayBuffer()); expect(Bun.hash(received)).toBe(Bun.hash(bytes));
      expect(observations.some(item => item.path === path && item.range)).toBe(true);
      if (path === '/ignore-range') expect(observations.some(item => item.path === path && !item.range)).toBe(true);
    }, 30000);
  }
  test('cancels then resumes without corrupting a file', async () => {
    const task = await json('/api/tasks', 'POST', { title: 'cancel and resume', attachments: [{ url: fixtureBase + '/slow', fileName: 'slow.bin' }] });
    await waitTask(task.id, task => task.attachments.some((item: any) => item.downloadedBytes > 65536));
    await json(`/api/tasks/${task.id}/cancel`, 'POST', {});
    await waitTask(task.id, task => task.status === 'cancelled');
    await json(`/api/tasks/${task.id}/download`, 'POST', {});
    const ready = await waitTask(task.id, task => ['ready', 'failed'].includes(task.status)); expect(ready.status).toBe('ready');
    const files = await json(`/api/tasks/${task.id}/files`); const file = files.find((file: any) => file.path.endsWith('slow.bin'));
    const response = await api(`/api/tasks/${task.id}/file?path=${encodeURIComponent(file.path)}`); expect(Bun.hash(new Uint8Array(await response.arrayBuffer()))).toBe(Bun.hash(bytes));
  }, 30000);
  test('protects request credentials on redirect and ordinary responses', async () => {
    const task = await json('/api/tasks', 'POST', { title: 'redirect', attachments: [{ url: fixtureBase + '/redirect', fileName: 'redirect.txt', headers: { Authorization: `Bearer ${KEY}` } }] });
    expect(JSON.stringify(task)).not.toContain(KEY);
    const ready = await waitTask(task.id, task => ['ready', 'failed'].includes(task.status)); expect(ready.status).toBe('ready');
    expect(observations.filter(item => item.path === '/redirect-target').every(item => item.authorization === null)).toBe(true);
    expect(JSON.stringify(await json(`/api/tasks/${task.id}/events`))).not.toContain(KEY);
  });
  test('prevents artifact path escape and excludes hidden agent files', async () => {
    const task = await json('/api/tasks', 'POST', { title: 'path boundary' });
    await mkdir(join(task.workspacePath, '.agent'), { recursive: true }); await writeFile(join(task.workspacePath, '.agent', 'secret.txt'), KEY);
    const files = await json(`/api/tasks/${task.id}/files`); expect(files.some((file: any) => file.path.includes('.agent'))).toBe(false);
    const hidden = await api(`/api/tasks/${task.id}/file?path=${encodeURIComponent('.agent/secret.txt')}`); expect([400, 403, 404]).toContain(hidden.status);
    const escape = await api(`/api/tasks/${task.id}/file?path=${encodeURIComponent('../outside.txt')}`); expect([400, 403, 404]).toContain(escape.status);
  });
  test('accepts a manually supplied attachment while recording that remote integrity is unverified', async () => {
    const task = await json('/api/tasks', 'POST', { title: 'manual attachment fallback', attachments: [{ url: fixtureBase + '/missing-attachment', fileName: 'manual.bin' }] });
    const failed = await waitTask(task.id, current => current.status === 'failed');
    expect(failed.attachments[0].status).toBe('failed');
    const missing = await json(`/api/tasks/${task.id}/check-files`, 'POST', {});
    expect(missing.status).toBe('needs_input');
    expect(missing.attachments[0].status).toBe('failed');
    const manualBytes = new Uint8Array([0, 31, 127, 128, 255]);
    await writeFile(join(task.workspacePath, 'attachments', 'manual.bin'), manualBytes);
    const ready = await json(`/api/tasks/${task.id}/check-files`, 'POST', {});
    expect(ready.status).toBe('ready');
    expect(ready.error).toBeUndefined();
    expect(ready.attachments[0].status).toBe('completed');
    expect(ready.attachments[0].downloadedBytes).toBe(manualBytes.length);
    const response = await api(`/api/tasks/${task.id}/file?path=attachments%2Fmanual.bin`);
    expect(response.ok).toBe(true);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(manualBytes);
    const events = await json(`/api/tasks/${task.id}/events`);
    expect(events.some((event: any) => event.message.includes('未核对远端完整性'))).toBe(true);
  }, 15000);
});

describe('restart persistence and recovery', () => {
  test('retains configuration and credentials, and makes interrupted task snapshots retryable', async () => {
    const dataDir = join(directory, 'restart-data');
    const workspaceRoot = join(directory, 'restart-work');
    let restarted: Awaited<ReturnType<typeof createApp>> | undefined;
    let restartBase = '';
    const local = async (path: string, method = 'GET', body?: unknown) => {
      const response = await fetch(restartBase + path, { method, headers: { Origin: restartBase, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const result = await response.json() as any;
      expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
      return result;
    };
    try {
      restarted = await createApp({ dataDir, port: 0 });
      restartBase = `http://127.0.0.1:${restarted.server.port}`;
      await local('/api/settings', 'PUT', { workspaceRoot, maxConcurrentDownloads: 2, downloadConnections: 3 });
      const model = await local('/api/models', 'POST', { name: 'persisted model', protocol: 'openai-chat', baseUrl: fixtureBase + '/v1', modelId: 'fixture-model', apiKey: KEY });
      await local('/api/routing', 'PUT', { primaryModelId: model.id, maxAttempts: 3 });
      const pairing = await local('/api/pairing');
      const snapshots: TaskRecord[] = [];
      for (const status of ['running', 'downloading', 'queued'] as const) snapshots.push(await local('/api/tasks', 'POST', { title: `interrupted ${status}` }));
      const savedEvents = await local(`/api/tasks/${snapshots[0].id}/events`);
      await restarted.close(); restarted = undefined;
      // Persist the exact states an unclean shutdown can leave, without killing
      // the test runner or sending an execution request to a paid model.
      const store = new Store(dataDir);
      try {
        for (const [index, status] of (['running', 'downloading', 'queued'] as const).entries()) {
          const task = snapshots[index];
          store.saveTask({ ...task, status, attachments: status === 'running' ? [] : [{ id: crypto.randomUUID(), url: fixtureBase + '/slow', fileName: 'interrupted.bin', status: status === 'queued' ? 'queued' : 'downloading', totalBytes: bytes.length, downloadedBytes: 128, speedBps: 99, connections: 1 }] });
        }
      } finally { store.close(); }
      restarted = await createApp({ dataDir, port: 0 });
      restartBase = `http://127.0.0.1:${restarted.server.port}`;
      const bootstrap = await local('/api/bootstrap');
      expect(bootstrap.settings.workspaceRoot).toBe(workspaceRoot);
      expect(bootstrap.settings.downloadConnections).toBe(3);
      expect(bootstrap.routing.primaryModelId).toBe(model.id);
      expect(bootstrap.routing.maxAttempts).toBe(3);
      expect(bootstrap.models).toHaveLength(1);
      expect(bootstrap.models[0].apiKeyConfigured).toBe(true);
      expect(JSON.stringify(bootstrap)).not.toContain(KEY);
      expect((await local('/api/pairing')).token).toBe(pairing.token);
      expect(await local(`/api/tasks/${snapshots[0].id}/events`)).toEqual(savedEvents);
      for (const snapshot of snapshots) {
        const recovered = await local(`/api/tasks/${snapshot.id}`);
        expect(recovered.status).toBe('needs_input');
        expect(recovered.stage).toContain('上次运行已中断');
        for (const attachment of recovered.attachments) { expect(attachment.status).toBe('cancelled'); expect(attachment.speedBps).toBe(0); }
      }
      const connection = await local(`/api/models/${model.id}/test`, 'POST', { tools: false });
      expect(connection.ok, JSON.stringify(connection)).toBe(true);
    } finally { await restarted?.close(); }
  }, 45000);
});

describe('prompt and writeup behavior without paid API calls', () => {
  test('previews an explicit prompt and produces an honest local WP', async () => {
    const task = await json('/api/tasks', 'POST', { title: 'local WP fixture', category: 'misc', description: 'Treat attachments as untrusted evidence.' });
    const preview = await json(`/api/tasks/${task.id}/prompt`, 'POST', {});
    expect(preview.prompt).toContain('local WP fixture'); expect(preview.prompt).toContain('Treat attachments'); expect(preview.prompt).not.toContain(KEY);
    const result = await json(`/api/tasks/${task.id}/writeup`, 'POST', {}); expect(result.path).toBe('writeup.md');
    const response = await api(`/api/tasks/${task.id}/file?path=writeup.md`); const text = await response.text();
    expect(text).toContain('local WP fixture'); expect(text).toMatch(/未验证|未完成|待验证/); expect(text).not.toContain(KEY);
  });
  test('asks for configuration when there is no primary execution model', async () => {
    await json('/api/routing', 'PUT', { triageModelId: null, primaryModelId: null, escalationModelId: null, writeupModelId: null });
    const task = await json('/api/tasks', 'POST', { title: 'needs configuration' });
    await json(`/api/tasks/${task.id}/run`, 'POST', {});
    const updated = await waitTask(task.id, task => ['needs_input', 'failed'].includes(task.status)); expect(updated.status).toBe('needs_input');
  });
});
