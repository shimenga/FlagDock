import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, symlinkSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { AgentRunner } from '../src/agent';
import { Store } from '../src/db';
import { DownloadManager, safeFileName } from '../src/downloads';
import { EventBus } from '../src/events';
import { createApp } from '../src/server';
import { deletionInput, MAX_TASK_DELETION_IDS, rememberTaskWorkspaceRoot, TaskDeletion, TaskDeletionError } from '../src/task-deletion';
import type { AgentHost, TaskRecord } from '../src/types';

function deferred<T = void>() { let resolve!: (value: T | PromiseLike<T>) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function taskRecord(root: string, title = 'deletion fixture'): TaskRecord {
  const id = crypto.randomUUID();
  return { id, title, description: '', sourceUrl: '', category: 'misc', difficulty: 'unknown', difficultyReason: '', status: 'ready', stage: '', attachments: [], targetUrls: [], targetChecks: [], workspacePath: join(root, safeFileName(title).slice(0, 48) + '-' + id.slice(0, 8)), modelId: null, allowShell: false, autoRun: false, resultSummary: '', createdAt: '', updatedAt: '' };
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'flagdock-delete-unit-'));
  const store = new Store(join(directory, 'data'));
  const root = join(directory, 'workspace');
  await mkdir(root);
  await rememberTaskWorkspaceRoot(store, root);
  const save = async (title?: string) => { const task = taskRecord(root, title); await mkdir(task.workspacePath); await writeFile(join(task.workspacePath, 'keep.txt'), 'fixture'); store.saveTask(task); return task; };
  const deletion = (isBusy: (id: string) => boolean = () => false, onDeleted: (id: string) => void = () => {}) => new TaskDeletion(store, { projectRoot: join(directory, 'project'), isBusy, onDeleted });
  return { directory, store, root, save, deletion, async close() { store.close(); if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith('flagdock-delete-unit-')) throw new Error('Unexpected fixture cleanup path'); await rm(directory, { recursive: true, force: true }); } };
}

describe('task deletion API', () => {
  let directory: string, base: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  let store: Store;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'flagdock-delete-api-'));
    const dataDir = join(directory, 'data');
    app = await createApp({ dataDir, port: 0 });
    base = `http://127.0.0.1:${app.server.port}`;
    store = new Store(dataDir);
  }, 30000);
  afterAll(async () => { store?.close(); await app?.close(); if (directory) { if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith('flagdock-delete-api-')) throw new Error('Unexpected fixture cleanup path'); await rm(directory, { recursive: true, force: true }); } });
  const api = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method, headers: { Origin: base, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const create = async (extra: Record<string, unknown> = {}) => { const response = await api('/api/tasks', 'POST', { title: 'API deletion fixture', ...extra }); expect(response.status).toBe(201); return response.json() as Promise<TaskRecord>; };

  test('single deletion defaults to preserving files and removes events and private attachment requests', async () => {
    const task = await create();
    store.addEvent(task.id, 'info', 'deletion fixture event');
    store.saveAttachmentRequest(task.id, 'private-request', { url: 'https://fixture.invalid/file', headers: { Authorization: 'fixture-secret' } });
    const response = await api(`/api/tasks/${task.id}`, 'DELETE', {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deletedIds: [task.id], deletedCount: 1, filesDeleted: false });
    expect(store.getTask(task.id)).toBeUndefined();
    expect(store.getEvents(task.id)).toEqual([]);
    expect(store.getAttachmentRequest(task.id, 'private-request')).toBeUndefined();
    expect(existsSync(join(task.workspacePath, 'challenge.json'))).toBe(true);
    expect((await api(`/api/tasks/${task.id}`)).status).toBe(404);
  });

  test('explicit file deletion removes only that task automatic directory', async () => {
    const task = await create();
    const sibling = await create({ title: 'sibling remains' });
    const response = await api(`/api/tasks/${task.id}`, 'DELETE', { deleteFiles: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deletedIds: [task.id], deletedCount: 1, filesDeleted: true });
    expect(existsSync(task.workspacePath)).toBe(false);
    expect(existsSync(join(sibling.workspacePath, 'challenge.json'))).toBe(true);
    expect(store.getTask(sibling.id)).toBeDefined();
  });

  test('clear applies only its confirmation snapshot and preserves later tasks and their credentials', async () => {
    const first = await create(); const second = await create();
    const taskIds = [first.id, second.id];
    const later = await create({ title: 'created after confirmation snapshot' });
    for (const task of [first, second, later]) { store.addEvent(task.id, 'info', 'snapshot event'); store.saveAttachmentRequest(task.id, 'request', { url: 'https://fixture.invalid/file', headers: { Cookie: 'fixture' } }); }
    const response = await api('/api/tasks/clear', 'POST', { taskIds, deleteFiles: false });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deletedIds: taskIds, deletedCount: 2, filesDeleted: false });
    for (const task of [first, second]) { expect(store.getTask(task.id)).toBeUndefined(); expect(store.getEvents(task.id)).toEqual([]); expect(store.getAttachmentRequest(task.id, 'request')).toBeUndefined(); expect(existsSync(task.workspacePath)).toBe(true); }
    expect(store.getTask(later.id)).toBeDefined();
    expect(store.getAttachmentRequest(later.id, 'request')).toBeDefined();
    expect(store.getEvents(later.id).length).toBeGreaterThan(0);
  });

  test('unknown IDs and any busy snapshot member reject the entire batch without side effects', async () => {
    const first = await create(); const second = await create();
    expect((await api('/api/tasks/clear', 'POST', { taskIds: [first.id, 'missing-id'], deleteFiles: true })).status).toBe(404);
    expect((await api('/api/tasks/missing-id', 'DELETE', {})).status).toBe(404);
    for (const status of ['queued', 'downloading', 'running'] as const) {
      store.saveTask({ ...second, status });
      expect((await api('/api/tasks/clear', 'POST', { taskIds: [first.id, second.id], deleteFiles: true })).status).toBe(409);
      expect(store.getTask(first.id)).toBeDefined(); expect(existsSync(first.workspacePath)).toBe(true);
    }
    store.saveTask(second);
    expect(store.getTask(second.id)).toBeDefined();
  });

  test('requires a bounded unique snapshot and strict deleteFiles boolean', async () => {
    const task = await create();
    for (const body of [{}, { taskIds: [] }, { taskIds: [task.id, task.id] }, { taskIds: [null] }, { taskIds: Array.from({ length: MAX_TASK_DELETION_IDS + 1 }, (_, index) => 'id-' + index) }, { taskIds: [task.id], deleteFiles: 'true' }]) expect((await api('/api/tasks/clear', 'POST', body)).status).toBe(400);
    expect((await api(`/api/tasks/${task.id}`, 'DELETE', { deleteFiles: 1 })).status).toBe(400);
    expect(store.getTask(task.id)).toBeDefined();
  });

  test('applies existing same-origin protection to both deletion endpoints', async () => {
    const task = await create();
    expect((await api(`/api/tasks/${task.id}`, 'DELETE', {}, { Origin: 'https://other.invalid' })).status).toBe(403);
    expect((await api('/api/tasks/clear', 'POST', { taskIds: [task.id] }, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect(store.getTask(task.id)).toBeDefined();
  });

  test('remote probes keep deletion blocked until their evidence and updates finish', async () => {
    const started = deferred(); const release = deferred();
    const remote = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() { started.resolve(); await release.promise; return new Response(null, { status: 401 }); } });
    let check: Promise<Response> | undefined;
    try {
      const task = await create({ targetUrls: [`http://127.0.0.1:${remote.port}/fixture`] });
      const sibling = await create();
      check = api(`/api/tasks/${task.id}/check-targets`, 'POST', {});
      await started.promise;
      expect((await api(`/api/tasks/${task.id}`, 'DELETE', {})).status).toBe(409);
      expect((await api('/api/tasks/clear', 'POST', { taskIds: [sibling.id, task.id] })).status).toBe(409);
      expect(store.getTask(sibling.id)).toBeDefined();
      await api(`/api/tasks/${task.id}/cancel`, 'POST', {});
      await check;
      expect((await api(`/api/tasks/${task.id}`, 'DELETE', {})).status).toBe(200);
    } finally { release.resolve(); await check; remote.stop(true); }
  });
});

describe('task deletion locks and filesystem boundaries', () => {
  test('holds every snapshot lock across filesystem waits and blocks overlapping deletion', async () => {
    const value = await fixture();
    try {
      const task = await value.save(); const deletion = value.deletion();
      const deleting = deletion.deleteTasks([task.id], true);
      expect(deletion.hasTask(task.id)).toBe(true);
      await expect(deletion.deleteTasks([task.id], false)).rejects.toMatchObject({ status: 409 });
      await deleting;
      expect(deletion.hasTask(task.id)).toBe(false);
    } finally { await value.close(); }
  });

  test('download cancellation remains busy until its finally completes', async () => {
    const value = await fixture(); const release = deferred();
    let manager: DownloadManager | undefined;
    try {
      const task = await value.save();
      task.attachments = [{ id: 'attachment', url: 'https://fixture.invalid/file', fileName: 'file.bin', status: 'queued', totalBytes: 0, downloadedBytes: 0, speedBps: 0, connections: 1 }];
      value.store.saveTask(task);
      manager = new DownloadManager(value.store, new EventBus(), { updateTask: (id, patch) => value.store.saveTask({ ...value.store.getTask(id)!, ...patch }), onReady: () => {} });
      (manager as any).perform = async () => release.promise;
      manager.enqueue(task.id); manager.cancel(task.id);
      expect(value.store.getTask(task.id)?.status).toBe('cancelled');
      expect(manager.hasTask(task.id)).toBe(true);
      await expect(value.deletion(id => manager!.hasTask(id)).deleteTasks([task.id], false)).rejects.toMatchObject({ status: 409 });
      release.resolve(); await manager.close();
      expect(manager.hasTask(task.id)).toBe(false);
      expect((await value.deletion(id => manager!.hasTask(id)).deleteTasks([task.id], false)).ok).toBe(true);
    } finally { release.resolve(); await manager?.close(); await value.close(); }
  });

  test('runner cancellation and standalone WP remain busy until their asynchronous work settles', async () => {
    const value = await fixture();
    try {
      const task = await value.save(); const resolving = deferred<any>(); const requested = deferred();
      const host: AgentHost = { getTask: id => value.store.getTask(id), updateTask: (id, patch) => value.store.saveTask({ ...value.store.getTask(id)!, ...patch }), addEvent: (id, kind, message) => value.store.addEvent(id, kind, message), getEvents: id => value.store.getEvents(id), getSettings: () => value.store.getSettings(), getRouting: () => ({ ...value.store.getRouting(), triageModelId: 'fixture' }), resolveModel: async () => { requested.resolve(); return resolving.promise; }, requestModel: async () => { throw new Error('No real model requests allowed'); } };
      const runner = new AgentRunner(host);
      const running = runner.run(task.id); await requested.promise; runner.cancel(task.id);
      expect(runner.isBusy(task.id)).toBe(true);
      await expect(value.deletion(id => runner.isBusy(id)).deleteTasks([task.id], false)).rejects.toMatchObject({ status: 409 });
      resolving.resolve({}); await running;
      expect(runner.isBusy(task.id)).toBe(false);
      const wpResolving = deferred<any>(); const wpRequested = deferred();
      host.getRouting = () => ({ ...value.store.getRouting(), writeupModelId: 'fixture' });
      host.resolveModel = async () => { wpRequested.resolve(); return wpResolving.promise; };
      const writing = runner.generateWriteup(task.id); await wpRequested.promise;
      expect(runner.isBusy(task.id)).toBe(true);
      await expect(value.deletion(id => runner.isBusy(id)).deleteTasks([task.id], false)).rejects.toMatchObject({ status: 409 });
      wpResolving.resolve({}); await writing;
      expect(runner.isBusy(task.id)).toBe(false);
    } finally { await value.close(); }
  });

  test('refuses unrecognized old roots, incorrect names, relative paths and protected directories while allowing record-only deletion', async () => {
    const value = await fixture();
    try {
      const task = await value.save(); const original = task.workspacePath;
      const outside = join(value.directory, 'old-root'); await mkdir(outside);
      const legacyPath = join(outside, basename(original)); await mkdir(legacyPath); await writeFile(join(legacyPath, 'external.txt'), 'stay');
      for (const workspacePath of [legacyPath, value.root, parse(value.root).root, value.store.dataDir, join(value.directory, 'project'), join(value.directory, 'project', '.data'), 'relative-task', join(value.root, 'wrong-name')]) {
        value.store.saveTask({ ...task, workspacePath });
        await expect(value.deletion().deleteTasks([task.id], true)).rejects.toBeInstanceOf(TaskDeletionError);
        expect(value.store.getTask(task.id)).toBeDefined();
      }
      value.store.saveTask({ ...task, workspacePath: legacyPath });
      await value.deletion().deleteTasks([task.id], false);
      expect(await readFile(join(legacyPath, 'external.txt'), 'utf8')).toBe('stay');
      expect(existsSync(original)).toBe(true);
    } finally { await value.close(); }
  });

  test('prevalidates the entire batch before removing any directory', async () => {
    const value = await fixture();
    try {
      const first = await value.save(); const second = await value.save();
      value.store.saveTask({ ...second, workspacePath: value.root });
      await expect(value.deletion().deleteTasks([first.id, second.id], true)).rejects.toBeInstanceOf(TaskDeletionError);
      expect(await readFile(join(first.workspacePath, 'keep.txt'), 'utf8')).toBe('fixture');
      expect(value.store.getTask(first.id)).toBeDefined();
    } finally { await value.close(); }
  });

  for (const placement of ['task', 'descendant', 'root'] as const) test(`rejects ${placement} directory junctions without touching their external files`, async () => {
    const value = await fixture();
    try {
      const task = await value.save();
      const outside = join(value.directory, 'outside'); await mkdir(outside); await writeFile(join(outside, 'external.txt'), 'must stay');
      const link = placement === 'task' ? task.workspacePath : placement === 'root' ? value.root : join(task.workspacePath, 'linked');
      if (placement !== 'descendant') await rm(link, { recursive: true, force: true });
      await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(value.deletion().deleteTasks([task.id], true)).rejects.toBeInstanceOf(TaskDeletionError);
      expect(await readFile(join(outside, 'external.txt'), 'utf8')).toBe('must stay');
      expect(value.store.getTask(task.id)).toBeDefined();
    } finally { await value.close(); }
  });

  test('rejects a directory shared with another task', async () => {
    const value = await fixture();
    try {
      const first = await value.save(); const second = await value.save();
      value.store.saveTask({ ...second, workspacePath: first.workspacePath });
      await expect(value.deletion().deleteTasks([first.id], true)).rejects.toBeInstanceOf(TaskDeletionError);
      expect(existsSync(first.workspacePath)).toBe(true); expect(value.store.getTask(second.id)).toBeDefined();
    } finally { await value.close(); }
  });

  test('reports explicit partial failure if a later directory changes after batch prevalidation', async () => {
    const value = await fixture();
    try {
      const first = await value.save(); const second = await value.save();
      const outside = join(value.directory, 'outside'); await mkdir(outside); await writeFile(join(outside, 'external.txt'), 'must stay');
      const deletion = value.deletion(() => false, id => { if (id === first.id) symlinkSync(outside, join(second.workspacePath, 'late-link'), process.platform === 'win32' ? 'junction' : 'dir'); });
      try { await deletion.deleteTasks([first.id, second.id], true); throw new Error('Expected partial failure'); } catch (error) {
        expect(error).toBeInstanceOf(TaskDeletionError);
        expect((error as TaskDeletionError).status).toBe(500);
        expect((error as TaskDeletionError).result).toMatchObject({ ok: false, partial: true, deletedIds: [first.id], deletedCount: 1, filesDeleted: false });
      }
      expect(value.store.getTask(first.id)).toBeUndefined(); expect(value.store.getTask(second.id)).toBeDefined();
      expect(await readFile(join(outside, 'external.txt'), 'utf8')).toBe('must stay');
    } finally { await value.close(); }
  });

  test('validates deletion input without broadening a supplied snapshot', () => {
    expect(deletionInput({ taskIds: ['first', 'second'] })).toEqual({ taskIds: ['first', 'second'], deleteFiles: false });
    expect(deletionInput({}, 'single')).toEqual({ taskIds: ['single'], deleteFiles: false });
    expect(() => deletionInput({ taskIds: ['../escape'] })).toThrow();
  });
});
