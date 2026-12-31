import { test, expect } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRunner } from '../src/agent';
import type { AgentHost, Protocol, ResolvedModel, TaskEvent, TaskRecord } from '../src/types';

// Exercises the installed executable against loopback fixtures; no paid service or personal config.
test.skipIf(!Bun.which('omp'))('installed omp completes each configured protocol using local streaming fixtures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ctf-omp-live-'));
  const requests: string[] = [];
  const answer = 'STATUS: DONE\nLocal streaming fixture completed; result remains unverified.';
  const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (request.method === 'GET') return Response.json({ object: 'list', data: [{ id: 'fixture-model', object: 'model' }] });
    requests.push(request.url);
    const body = await request.json() as any;
    const path = new URL(request.url).pathname;
    let frames: any[];
    if (path.endsWith('/chat/completions')) {
      frames = [{ id: 'chat-local', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] }, { id: 'chat-local', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } }];
    } else if (path.endsWith('/responses')) {
      const message = { id: 'msg_local', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }] };
      const response = { id: 'resp_local', object: 'response', status: 'completed', output: [message], usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 } };
      frames = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }, { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } }, { type: 'response.content_part.added', item_id: message.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }, { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: answer }, { type: 'response.output_text.done', item_id: message.id, output_index: 0, content_index: 0, text: answer }, { type: 'response.output_item.done', output_index: 0, item: message }, { type: 'response.completed', response }];
    } else if (path.endsWith('/messages')) {
      frames = [{ type: 'message_start', message: { id: 'msg_local', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 50, output_tokens: 0 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } }, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } }, { type: 'message_stop' }];
    } else if (path.includes(':streamGenerateContent')) {
      frames = [{ candidates: [{ content: { role: 'model', parts: [{ text: answer }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } }];
    } else return new Response('fixture has no route: ' + path, { status: 404 });
    return new Response(frames.map((frame, index) => (frame.type ? 'event: ' + frame.type + '\n' : '') + 'data: ' + JSON.stringify({ ...frame, sequence_number: index }) + '\n\n').join('') + (path.endsWith('/chat/completions') ? 'data: [DONE]\n\n' : ''), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  let testError: unknown;
  try {
    for (const protocol of ['openai-chat', 'openai-responses', 'gemini', 'anthropic'] as Protocol[]) {
      let task: TaskRecord = { id: crypto.randomUUID(), title: 'Local protocol fixture ' + protocol, description: 'Return the fixture response.', sourceUrl: '', category: 'misc', difficulty: 'easy', difficultyReason: 'fixture', status: 'ready', stage: '', attachments: [], targetUrls: [], targetChecks: [], workspacePath: join(directory, protocol), modelId: null, allowShell: false, autoRun: false, resultSummary: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      const events: TaskEvent[] = [];
      const model: ResolvedModel = { id: task.id, name: 'Local fixture', protocol, baseUrl: `http://127.0.0.1:${fixture.port}` + (protocol === 'gemini' ? '/v1beta' : '/v1'), modelId: 'fixture-model', apiKey: 'fixture-key', apiKeyConfigured: true, enabled: true, timeoutMs: 25000, concurrency: 1, contextWindow: 32000, maxOutputTokens: 1000, supportsTools: true, supportsVision: false, tags: [], createdAt: '', updatedAt: '', inputPricePerMillion: 0.1, outputPricePerMillion: 0.2 };
      const host: AgentHost = { getTask: () => task, updateTask: (_id, patch) => task = { ...task, ...patch }, getEvents: () => events, addEvent: (taskId, kind, message) => { const event = { id: crypto.randomUUID(), taskId, kind, message, createdAt: new Date().toISOString() }; events.push(event); return event; }, getRouting: () => ({ triageModelId: null, primaryModelId: model.id, escalationModelId: null, writeupModelId: null, autoEscalate: false, maxAttempts: 1, maxTaskSeconds: 40, maxTaskCostUsd: 0.1 }), getSettings: () => ({ workspaceRoot: directory, ompPath: Bun.which('omp')!, maxConcurrentDownloads: 1, downloadConnections: 1 }), resolveModel: async () => model, requestModel: async () => { throw new Error('Direct model access was not expected'); } };
      await new AgentRunner(host).run(task.id);
      expect(task.error, protocol).toBeUndefined();
      expect(task.status, protocol).toBe('completed');
      expect(task.resultSummary, protocol).toContain('STATUS: DONE');
      expect(await Bun.file(join(task.workspacePath, 'writeup.md')).exists()).toBe(true);
      expect(events.filter(event => event.kind === 'error'), protocol).toEqual([]);
      expect(await readdir(join(task.workspacePath, '.agent')), protocol).toEqual([]);
    }
    expect(requests.length).toBe(4);
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    try {
      await fixture.stop(true);
      // OMP's isolated background daemon has an idle-exit grace period. On
      // Windows its native DLL may remain locked briefly after the RPC child exits.
      await rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
    } catch (cleanupError) {
      if (testError) throw new AggregateError([testError, cleanupError], 'OMP fixture failed and cleanup also failed.');
      throw cleanupError;
    }
  }
}, 150000);
