import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Store } from '../src/db';
import { createApp } from '../src/server';
import type { AttachmentRecord, TaskRecord } from '../src/types';

test('recovers interrupted tasks only after acquiring the listening port', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ctf-startup-recovery-'));
  const dataDir = join(directory, 'data');
  const timestamp = '2026-12-31T00:00:00.000Z';
  const attachmentStatuses: AttachmentRecord['status'][] = ['queued', 'downloading', 'completed', 'failed', 'cancelled'];
  const originals: TaskRecord[] = (['running', 'downloading', 'queued'] as const).map(status => ({
    id: 'task-' + status, title: 'Interrupted ' + status, description: 'Local recovery fixture', sourceUrl: '',
    category: 'misc', difficulty: 'unknown', difficultyReason: '', status, stage: 'Existing ' + status,
    attachments: attachmentStatuses.map((attachmentStatus, index) => ({
      id: 'attachment-' + index, url: 'http://127.0.0.1:9/fixture-' + index, fileName: 'fixture-' + index + '.bin',
      status: attachmentStatus, totalBytes: 100, downloadedBytes: 40 + index, speedBps: 17, connections: 1,
    })),
    targetUrls: [], targetChecks: [], workspacePath: join(directory, 'workspace', status), modelId: null, allowShell: false, autoRun: false,
    resultSummary: '', createdAt: timestamp, updatedAt: timestamp,
  }));
  let blocker: ReturnType<typeof Bun.serve> | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let duplicate: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const seed = new Store(dataDir);
    try {
      seed.setConfig('settings', { workspaceRoot: join(directory, 'workspace'), maxConcurrentDownloads: 3, downloadConnections: 4, ompPath: join(directory, 'missing-omp.exe') });
      seed.setConfig('pairing', 'local-startup-recovery-fixture');
      for (const task of originals) seed.saveTask(task);
    } finally { seed.close(); }

    blocker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('occupied') });
    const port = blocker.port!;
    let startupError: unknown;
    try { duplicate = await createApp({ dataDir, port }); } catch (error) { startupError = error; }
    expect(startupError).toBeInstanceOf(Error);
    expect((startupError as NodeJS.ErrnoException)?.code).toBe('EADDRINUSE');
    const unchanged = new Store(dataDir);
    try {
      for (const task of originals) expect(unchanged.getTask(task.id)).toEqual(task);
    } finally { unchanged.close(); }

    await blocker.stop(true);
    blocker = undefined;
    app = await createApp({ dataDir, port });
    expect(app.server.port).toBe(port);
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks`);
    expect(response.ok).toBe(true);
    const recovered = await response.json() as TaskRecord[];
    expect(recovered).toHaveLength(originals.length);
    for (const original of originals) {
      const task = recovered.find(item => item.id === original.id)!;
      expect(task.updatedAt).not.toBe(timestamp);
      expect(task).toEqual({
        ...original, status: 'needs_input', stage: '上次运行已中断，可重试', updatedAt: task.updatedAt,
        attachments: original.attachments.map(attachment => ['queued', 'downloading'].includes(attachment.status)
          ? { ...attachment, status: 'cancelled', speedBps: 0 } : attachment),
      });
    }
  } finally {
    await duplicate?.close();
    await app?.close();
    await blocker?.stop(true);
    const target = resolve(directory);
    const withinTemporaryRoot = relative(resolve(tmpdir()), target);
    if (!isAbsolute(directory) || !basename(target).startsWith('ctf-startup-recovery-') || !withinTemporaryRoot || isAbsolute(withinTemporaryRoot) || withinTemporaryRoot === '..' || withinTemporaryRoot.startsWith('..' + sep)) {
      throw new Error('Refusing to remove a directory outside the startup recovery temporary fixture.');
    }
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 20000);
