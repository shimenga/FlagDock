// Public metadata only: no configured providers or user credentials are read.
try {
  const response = await fetch('https://models.dev/api.json', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!response.ok) { console.log(JSON.stringify({ ok: false, status: response.status })); process.exitCode = 1; }
  else {
    const data = await response.json() as Record<string, any>;
    const providers = Object.values(data).filter(v => v && typeof v === 'object' && v.models);
    console.log(JSON.stringify({ ok: true, providers: providers.length, samples: ['openai', 'anthropic', 'google', 'deepseek', 'openrouter'].map(id => { const p = data[id]; const m: any = Object.values(p?.models ?? {}).find((m: any) => typeof m.limit?.context === 'number'); return { provider: id, api: p?.api, providerFields: Object.keys(p ?? {}), modelId: m?.id, contextWindow: m?.limit?.context }; }) }));
  }
} catch (error: any) {
  console.log(JSON.stringify({ ok: false, name: ['TypeError', 'TimeoutError', 'AbortError'].includes(error?.name) ? error.name : 'Error', code: /^[A-Z0-9_]{1,60}$/.test(error?.code ?? '') ? error.code : 'unknown' }));
  process.exitCode = 1;
}
