import type { createApp } from './server';

export function configuredPort(value: string | number = process.env.CTF_PORT ?? 4317): number {
  const port = typeof value === 'number' ? value : /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CTF_PORT 必须是 1 到 65535 之间的整数。');
  return port;
}

async function existingWorkbench(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1500), redirect: 'error', headers: { Accept: 'application/json' } });
    if (!response.ok) return false;
    const health = await response.json() as Record<string, any>;
    // Support the first release, whose health response did not include service.
    return health.status === 'ok' && (health.service === 'ctf-workbench' ||
      (health.service === undefined && typeof health.version === 'string' && typeof health.bunVersion === 'string' &&
       typeof health.workspaceRoot === 'string' && typeof health.aria2Available === 'boolean' &&
       typeof health.omp?.available === 'boolean' && typeof health.omp?.path === 'string'));
  } catch { return false; }
}

export async function launchWorkbench(options: { port?: number; dataDir?: string } = {}, factory?: typeof createApp) {
  const port = configuredPort(options.port ?? process.env.CTF_PORT ?? 4317);
  const url = `http://127.0.0.1:${port}`;
  if (await existingWorkbench(url)) return { kind: 'existing' as const, url };
  try {
    const start = factory ?? (await import('./server')).createApp;
    const app = await start({ ...options, port });
    return { kind: 'started' as const, url, app };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw error;
    // Another launcher may have acquired the port while this one initialized.
    if (await existingWorkbench(url)) return { kind: 'existing' as const, url };
    throw new Error(`端口 ${port} 已被其他程序占用。请关闭占用程序，或在 PowerShell 中执行 $env:CTF_PORT='4318' 后重新启动。`);
  }
}

async function openBrowser(url: string): Promise<void> {
  const command = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
  try {
    const browser = Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    browser.unref();
  } catch { console.log(`无法自动打开浏览器，请手动访问：${url}`); }
}

export async function runCli(factory?: typeof createApp): Promise<void> {
  try {
    const result = await launchWorkbench({}, factory);
    console.log(result.kind === 'existing' ? `CTF Workbench 已在运行：${result.url}` : `CTF Workbench 已启动：${result.url}`);
    if (result.kind === 'started') {
      let closing = false;
      const close = async () => { if (closing) return; closing = true; await result.app.close(); process.exit(0); };
      process.on('SIGINT', close);
      process.on('SIGTERM', close);
    }
    if (Bun.argv.includes('--open')) await openBrowser(result.url);
  } catch (error) {
    console.error(`启动失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await runCli();
