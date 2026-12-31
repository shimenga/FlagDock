import { describe, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { configuredPort, launchWorkbench } from '../src/launch';

async function removeFixture(directory: string) {
  const root = await realpath(tmpdir());
  const target = await realpath(directory);
  const child = relative(root, target);
  if (!child || isAbsolute(child) || child.startsWith('..' + sep) || !child.startsWith('ctf-launch-')) throw new Error('Unexpected test cleanup path');
  await rm(target, { recursive: true, force: true });
}

describe('workbench launcher', () => {
  test('starts on a free port and reuses the live workbench without initializing it again', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ctf-launch-'));
    const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
    const port = reservation.port!;
    reservation.stop(true);
    let started: Awaited<ReturnType<typeof launchWorkbench>> | undefined;
    try {
      started = await launchWorkbench({ port, dataDir: directory });
      expect(started.kind).toBe('started');
      const health = await (await fetch(started.url + '/api/health')).json() as any;
      expect(health.service).toBe('ctf-workbench');
      let initializations = 0;
      const duplicate = await launchWorkbench({ port, dataDir: directory }, async () => { initializations++; throw new Error('Must reuse the existing app'); });
      expect(duplicate.kind).toBe('existing');
      expect(duplicate.url).toBe(started.url);
      expect(initializations).toBe(0);
    } finally {
      if (started?.kind === 'started') await started.app.close();
      await removeFixture(directory);
    }
  }, 20000);

  test('recognizes the original health response from an already-running first release', async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ status: 'ok', version: '0.1.0', bunVersion: Bun.version, omp: { available: true, path: 'fixture' }, aria2Available: false, workspaceRoot: 'fixture' }) });
    try {
      let initialized = false;
      const result = await launchWorkbench({ port: server.port! }, async () => { initialized = true; throw new Error('Must reuse first release'); });
      expect(result.kind).toBe('existing');
      expect(initialized).toBe(false);
    } finally { server.stop(true); }
  });

  test('reports a different application occupying the port without stopping it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ctf-launch-'));
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ status: 'ok', service: 'another-app' }) });
    try {
      await expect(launchWorkbench({ port: server.port!, dataDir: directory })).rejects.toThrow(`端口 ${server.port} 已被其他程序占用`);
      expect((await (await fetch(`http://127.0.0.1:${server.port}/`)).json() as any).service).toBe('another-app');
    } finally { server.stop(true); await removeFixture(directory); }
  }, 20000);

  test('rejects invalid configured ports before starting a service', () => {
    for (const value of ['', '0', '-1', '4317x', '1.2', '65536', NaN, Infinity]) expect(() => configuredPort(value)).toThrow('CTF_PORT');
    expect(configuredPort('4318')).toBe(4318);
  });
});
