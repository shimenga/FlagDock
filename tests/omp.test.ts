import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentRunner, listArtifacts } from '../src/agent';
import type { AgentHost, ModelRequest, ResolvedModel, RoutingConfig, TaskEvent, TaskRecord } from '../src/types';

const fixture = resolve(import.meta.dir, 'fixtures/fake-omp.ts');
const SECRET = 'sk-fixture-ctf-model-secret-value-0000';
const temporaryDirectories = new Set<string>();
const cleanupRuns = new Set<() => Promise<void>>();

afterEach(async () => {
  for (const cleanup of cleanupRuns) await cleanup();
  cleanupRuns.clear();
  for (const directory of temporaryDirectories) {
    // The generated leaf must stay directly below the explicit temporary root.
    const rel = relative(resolve(tmpdir()), resolve(directory));
    if (!rel || rel.startsWith('..') || rel.includes(sep) || !basename(directory).startsWith('ctf-omp-test-')) throw new Error('Unsafe test cleanup target.');
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
  temporaryDirectories.clear();
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for fixture condition.');
}
async function exists(path: string): Promise<boolean> { return Bun.file(path).exists(); }

async function setup(title: string, route: Partial<RoutingConfig> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ctf-omp-test-'));
  temporaryDirectories.add(directory);
  const now = new Date().toISOString();
  let task: TaskRecord = { id: crypto.randomUUID(), title, description: 'Inspect the provided fixture artifact and produce a report.', sourceUrl: 'https://ctf.invalid/task/1?token=source-query-secret', category: 'misc', difficulty: 'easy', difficultyReason: '', status: 'ready', stage: 'Ready', attachments: [], targetUrls: [], targetChecks: [], workspacePath: directory, modelId: null, allowShell: false, autoRun: false, resultSummary: '', createdAt: now, updatedAt: now };
  const events: TaskEvent[] = [];
  const routing: RoutingConfig = { triageModelId: null, primaryModelId: 'cheap', escalationModelId: null, writeupModelId: null, autoEscalate: false, maxAttempts: 1, maxTaskSeconds: 30, maxTaskCostUsd: 1, ...route };
  const model = (id: string): ResolvedModel => ({ id, name: 'Fixture ' + id, protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', modelId: id, enabled: true, apiKeyConfigured: true, apiKey: SECRET, timeoutMs: 12000, concurrency: 1, contextWindow: 8192, maxOutputTokens: 1024, supportsTools: true, supportsVision: false, tags: [], inputPricePerMillion: 1, outputPricePerMillion: 3, createdAt: now, updatedAt: now });
  let paidRequests = 0;
  const host: AgentHost = {
    getTask: id => id === task.id ? task : undefined,
    updateTask: (id, patch) => { if (id !== task.id) throw new Error('Unknown task.'); task = { ...task, ...patch, updatedAt: new Date().toISOString() }; return task; },
    addEvent: (taskId, kind, message) => { const event: TaskEvent = { id: crypto.randomUUID(), taskId, kind, message, createdAt: new Date().toISOString() }; events.push(event); return event; },
    getEvents: () => events,
    getRouting: () => routing,
    getSettings: () => ({ workspaceRoot: directory, maxConcurrentDownloads: 2, downloadConnections: 2, ompPath: 'fake-omp-do-not-execute' }),
    resolveModel: async id => model(id),
    requestModel: async (_model: ResolvedModel, _request: ModelRequest) => { paidRequests++; throw new Error('A real model must not be called in this test.'); },
  };
  const spawns: Array<{ command: string[]; env: Record<string, string>; frames: any[] }> = [];
  const processes: ReturnType<typeof Bun.spawn>[] = [];
  const runner = new AgentRunner(host, { spawn: (command, options) => {
    const observed = { command: [...command], env: { ...options.env }, frames: [] as any[] };
    spawns.push(observed);
    const child = Bun.spawn([process.execPath, fixture, ...command.slice(1)], options);
    processes.push(child);
    const input = child.stdin as Bun.FileSink;
    // Record the actual JSONL sent to the fixture process, including the task
    // prompt after triage, while keeping real subprocess and EOF behavior.
    return { pid: child.pid, exited: child.exited, stdout: child.stdout, stderr: child.stderr,
      stdin: { write: (frame: string) => { observed.frames.push(JSON.parse(frame)); return input.write(frame); }, flush: () => input.flush(), end: () => input.end() },
      kill: child.kill.bind(child),
    } as ReturnType<typeof Bun.spawn>;
  } });
  const running: Promise<void>[] = [];
  const run = (options?: { allowShell?: boolean }) => { const promise = runner.run(task.id, options); running.push(promise); return promise; };
  cleanupRuns.add(async () => { runner.cancel(task.id); for (const child of processes) { try { child.kill(); } catch {} } await Promise.allSettled([...running, ...processes.map(child => child.exited)]); });
  return { runner, host, events, routing, spawns, directory, run, task: () => task, paidRequests: () => paidRequests };
}

describe('AgentRunner local omp RPC integration', () => {
  test('routes an automatically estimated hard task to the escalation model and supplies the estimate to OMP', async () => {
    const ctx = await setup('automatic classification fixture', { triageModelId: 'classifier', escalationModelId: 'expensive' });
    ctx.host.updateTask(ctx.task().id, { category: 'auto', difficulty: 'unknown' });
    const triageRequests: { modelId: string; request: ModelRequest }[] = [];
    ctx.host.requestModel = async (model, request) => {
      triageRequests.push({ modelId: model.id, request });
      return { text: JSON.stringify({ category: 'forensics', difficulty: 'hard', reason: 'Several evidence formats require correlation.' }), toolCalling: false, inputTokens: 12, outputTokens: 8 };
    };
    await ctx.run();
    expect(triageRequests).toHaveLength(1);
    expect(triageRequests[0].modelId).toBe('classifier');
    expect(triageRequests[0].request.prompt).toContain('当前角色：triage');
    expect(ctx.task().category).toBe('forensics');
    expect(ctx.task().difficulty).toBe('hard');
    expect(ctx.task().difficultyReason).toBe('Several evidence formats require correlation.');
    expect(ctx.task().modelId).toBe('expensive');
    expect(ctx.task().status).toBe('completed');
    expect(ctx.spawns).toHaveLength(1);
    const command = ctx.spawns[0].command;
    expect(command[command.indexOf('--model') + 1]).toBe('ctf-workbench/expensive');
    const executionPrompt = ctx.spawns[0].frames.find(frame => frame.type === 'prompt')?.message;
    expect(executionPrompt).toContain('"category": "forensics"');
    expect(executionPrompt).toContain('"difficultyEstimate": "hard"');
    expect(executionPrompt).toContain('Several evidence formats require correlation.');
    expect(ctx.paidRequests()).toBe(0);
  });

  test('retains user category and difficulty when triage fails and executes the primary model', async () => {
    const ctx = await setup('classification failure fixture', { triageModelId: 'classifier', escalationModelId: 'expensive' });
    ctx.host.updateTask(ctx.task().id, { category: 'reverse', difficulty: 'medium', difficultyReason: 'User supplied assessment.' });
    let triageCalls = 0;
    ctx.host.requestModel = async () => { triageCalls++; throw new Error('Local classifier fixture unavailable.'); };
    await ctx.run();
    expect(triageCalls).toBe(1);
    expect(ctx.task().category).toBe('reverse');
    expect(ctx.task().difficulty).toBe('medium');
    expect(ctx.task().difficultyReason).toBe('User supplied assessment.');
    expect(ctx.task().modelId).toBe('cheap');
    expect(ctx.task().status).toBe('completed');
    expect(ctx.spawns).toHaveLength(1);
    const executionPrompt = ctx.spawns[0].frames.find(frame => frame.type === 'prompt')?.message;
    expect(executionPrompt).toContain('User supplied assessment.');
    expect(ctx.events.some(event => event.message.includes('保留当前分类与难度继续'))).toBe(true);
    expect(ctx.paidRequests()).toBe(0);
  });

  test('executes crypto tasks and keeps the crypto classification', async () => {
    const ctx = await setup('crypto classification fixture', { triageModelId: 'classifier' });
    ctx.host.updateTask(ctx.task().id, { category: 'crypto', difficulty: 'medium' });
    ctx.host.requestModel = async () => ({ text: JSON.stringify({ category: 'crypto', difficulty: 'hard', reason: 'Small RSA modulus with reused factor.' }), toolCalling: false, inputTokens: 12, outputTokens: 8 });
    await ctx.run();
    expect(ctx.task().category).toBe('crypto');
    expect(ctx.task().difficulty).toBe('hard');
    expect(ctx.task().status).toBe('completed');
    expect(ctx.spawns).toHaveLength(1);
    const executionPrompt = ctx.spawns[0].frames.find(frame => frame.type === 'prompt')?.message;
    expect(executionPrompt).toContain('"category": "crypto"');
    expect(ctx.events.some(event => event.message.includes('不受支持'))).toBe(false);
    expect(ctx.paidRequests()).toBe(0);
  });

  test('waits for session_settled after a yielded prompt and includes late artifacts', async () => {
    const ctx = await setup('case:late-settle');
    let completed = false;
    const run = ctx.run().then(() => { completed = true; });
    await waitFor(() => exists(join(ctx.directory, 'artifacts/early-phase.txt'))).catch(async error => {
      throw new Error(error.message + ' Task: ' + JSON.stringify(ctx.task()) + ' Events: ' + JSON.stringify(ctx.events) + ' Files: ' + JSON.stringify(await readdir(join(ctx.directory, 'artifacts'))) + ' Spawn count: ' + ctx.spawns.length);
    });
    await Bun.sleep(60);
    expect(completed).toBe(false);
    expect(ctx.task().status).toBe('running');
    await run;
    expect(ctx.task().status).toBe('completed');
    expect(ctx.task().resultSummary).toContain('LATE_SETTLED_REPLY');
    const wp = await readFile(join(ctx.directory, 'writeup.md'), 'utf8');
    expect(wp).toContain('late-evidence.txt');
    expect(wp).toContain('未验证');
    expect(ctx.paidRequests()).toBe(0);
  }, 15000);

  test('agent_end alone does not complete a task and can still be cancelled', async () => {
    const ctx = await setup('case:agent-end-only');
    let completed = false;
    const run = ctx.run().then(() => { completed = true; });
    await waitFor(() => exists(join(ctx.directory, 'artifacts/fake-waiting.txt')));
    await Bun.sleep(60);
    expect(completed).toBe(false);
    ctx.runner.cancel(ctx.task().id);
    await run;
    expect(ctx.task().status).toBe('cancelled');
  }, 15000);

  test('keeps credentials in process environment and excludes hidden reasoning from artifacts and events', async () => {
    const ctx = await setup('case:filter');
    await ctx.run();
    expect(ctx.task().status).toBe('completed');
    expect(ctx.spawns).toHaveLength(1);
    expect(ctx.spawns[0].env.CTF_EXECUTION_MODEL_KEY).toBe(SECRET);
    expect(ctx.spawns[0].env.OMP_DAEMON_IDLE_GRACE_MS).toBe('100');
    expect(ctx.spawns[0].env.OMP_DAEMON_DIR).toBe(join(ctx.spawns[0].env.PI_CODING_AGENT_DIR, 'daemon'));
    expect(JSON.stringify(ctx.spawns[0].command)).not.toContain(SECRET);
    const inspected = JSON.parse(await readFile(join(ctx.directory, 'artifacts/fake-inspection-cheap.json'), 'utf8'));
    expect(inspected.envKeyPresent).toBe(true);
    expect(inspected.config).toContain('CTF_EXECUTION_MODEL_KEY');
    expect(inspected.config).not.toContain(SECRET);
    const files = await listArtifacts(ctx.directory);
    expect(files.some(file => file.path.startsWith('.agent/'))).toBe(false);
    const publicData = [JSON.stringify(ctx.events), ctx.task().resultSummary];
    for (const file of files) publicData.push(await readFile(join(ctx.directory, file.path), 'utf8'));
    for (const text of publicData) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('HIDDEN_STREAM_SENTINEL');
      expect(text).not.toContain('HIDDEN_TAG_SENTINEL');
      expect(text).not.toContain('HIDDEN_BLOCK_SENTINEL');
      expect(text).not.toContain('HIDDEN_REDACTED_SENTINEL');
    }
    expect(ctx.events.some(event => event.kind === 'tool' && event.message.includes('read'))).toBe(true);
    expect(await readdir(join(ctx.directory, '.agent'))).toEqual([]);
  });

  test.each([false, true])('respects the per-task shell grant (%s)', async allowShell => {
    const ctx = await setup('case:shell');
    await ctx.run({ allowShell });
    expect(ctx.task().status).toBe('completed');
    const command = ctx.spawns[0].command;
    expect(command).toContain('--no-tools');
    const tools = command[command.indexOf('--tools') + 1].split(',');
    expect(tools.includes('bash')).toBe(allowShell);
    expect(tools).toContain('read');
    expect(tools).not.toContain('eval');
    expect(ctx.task().allowShell).toBe(allowShell);
    expect(ctx.events.some(event => event.message.includes('并非隔离沙箱'))).toBe(true);
  });

  test('cancels a pending run while preserving produced evidence', async () => {
    const ctx = await setup('case:cancel');
    const run = ctx.run();
    await waitFor(() => exists(join(ctx.directory, 'artifacts/fake-waiting.txt')));
    ctx.runner.cancel(ctx.task().id);
    await run;
    expect(ctx.task().status).toBe('cancelled');
    expect(await exists(join(ctx.directory, 'artifacts/fake-waiting.txt'))).toBe(true);
    expect(JSON.stringify(ctx.events)).not.toContain(SECRET);
  }, 15000);

  test('reports provider errors without leaking the key', async () => {
    const ctx = await setup('case:error');
    await ctx.run();
    expect(ctx.task().status).toBe('failed');
    expect(ctx.task().error).toContain('Fixture provider rejected');
    expect(ctx.task().error).not.toContain(SECRET);
    const wp = await readFile(join(ctx.directory, 'writeup.md'), 'utf8');
    expect(wp).not.toContain(SECRET);
    expect(JSON.stringify(ctx.events)).not.toContain(SECRET);
  });

  test('reports premature nonzero exits and redacts stderr', async () => {
    const ctx = await setup('case:exit');
    await ctx.run();
    expect(ctx.task().status).toBe('failed');
    expect(ctx.task().error).toContain('7');
    expect(ctx.task().error).not.toContain(SECRET);
    expect(JSON.stringify(ctx.events)).not.toContain(SECRET);
  });

  test('upgrades once with the previous result and retains both attempt artifacts', async () => {
    const ctx = await setup('case:upgrade', { escalationModelId: 'expensive', autoEscalate: true, maxAttempts: 5 });
    await ctx.run();
    expect(ctx.task().status).toBe('completed');
    expect(ctx.spawns).toHaveLength(2);
    expect(ctx.task().modelId).toBe('expensive');
    const inspected = JSON.parse(await readFile(join(ctx.directory, 'artifacts/fake-inspection-expensive.json'), 'utf8'));
    expect(inspected.promptHasPreviousResult).toBe(true);
    expect(await exists(join(ctx.directory, 'artifacts/attempt-1.md'))).toBe(true);
    expect(await exists(join(ctx.directory, 'artifacts/attempt-2.md'))).toBe(true);
    expect(await exists(join(ctx.directory, 'artifacts/first-pass.txt'))).toBe(true);
    expect(ctx.paidRequests()).toBe(0);
  });

  test('does not exceed a single allowed attempt even when escalation is enabled', async () => {
    const ctx = await setup('case:upgrade', { escalationModelId: 'expensive', autoEscalate: true, maxAttempts: 1 });
    await ctx.run();
    expect(ctx.spawns).toHaveLength(1);
    expect(ctx.task().status).toBe('needs_input');
    expect(ctx.task().modelId).toBe('cheap');
    expect(await exists(join(ctx.directory, 'writeup.md'))).toBe(true);
  });
});
