import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Protocol } from './types';

const CATALOG_URL = 'https://models.dev/api.json';
const MAX_BYTES = 20_000_000;
const MAX_PROVIDERS = 5000;
const MAX_MODELS = 200_000;
const OFFICIAL_PROVIDERS: Record<string, string> = {
  'https://api.openai.com': 'openai',
  'https://api.anthropic.com': 'anthropic',
  'https://generativelanguage.googleapis.com': 'google',
};

export interface ModelCatalogOptions {
  cachePath: string;
  ttlMs?: number;
  timeoutMs?: number;
  fetcher?: typeof fetch;
  loader?: () => Promise<unknown>;
  now?: () => number;
}
export interface ModelCatalogLookupInput { modelId: string; baseUrl?: string; protocol?: Protocol; }
export interface ModelCatalogLookupResult {
  status: 'matched' | 'not-found' | 'ambiguous' | 'unavailable';
  source: 'models.dev';
  contextWindow?: number;
  providerId?: string;
  providerName?: string;
  modelId?: string;
  fetchedAt?: string;
  stale?: boolean;
  message: string;
}
interface CatalogModel { id: string; aliases: string[]; contextWindow: number; }
interface CatalogProvider { id: string; name: string; api?: URL; models: CatalogModel[]; }
interface Snapshot { raw: unknown; providers: CatalogProvider[]; fetchedAt: string; timestamp: number; }
interface Loaded { snapshot?: Snapshot; stale: boolean; }
interface Match { provider: CatalogProvider; model: CatalogModel; }

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function text(value: unknown, max = 250): string {
  if (typeof value !== 'string') return '';
  const result = value.trim();
  return result && result.length <= max && !/[\u0000-\u001f\u007f]/.test(result) ? result : '';
}
function publicUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return url;
  } catch {}
}
function parseCatalog(raw: unknown, fetchedAt: string): Snapshot {
  if (!object(raw)) throw new Error('目录格式无效。');
  const entries = Object.entries(raw);
  if (!entries.length || entries.length > MAX_PROVIDERS) throw new Error('目录大小无效。');
  const providers: CatalogProvider[] = [];
  let modelCount = 0;
  for (const [providerKey, provider] of entries) {
    if (!object(provider) || !object(provider.models)) continue;
    const id = text(providerKey, 128);
    if (!id || (provider.id !== undefined && provider.id !== id)) continue;
    const models: CatalogModel[] = [];
    for (const [modelKey, model] of Object.entries(provider.models)) {
      if (++modelCount > MAX_MODELS) throw new Error('目录模型数量过多。');
      if (!object(model) || !object(model.limit)) continue;
      const contextWindow = model.limit.context;
      if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) continue;
      const key = text(modelKey);
      const modelId = model.id === undefined ? key : text(model.id);
      if (!key || !modelId) continue;
      models.push({ id: modelId, aliases: [...new Set([key, modelId])], contextWindow });
    }
    providers.push({ id, name: text(provider.name, 200) || id, api: publicUrl(provider.api), models });
  }
  if (!providers.some(provider => provider.models.length)) throw new Error('目录不包含有效模型。');
  providers.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { raw, providers, fetchedAt, timestamp: Date.parse(fetchedAt) };
}
async function readResponse(response: Response): Promise<unknown> {
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error('无法读取模型目录。');
  }
  if (!response.body) throw new Error('模型目录响应为空。');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel().catch(() => {}); throw new Error('模型目录过大。'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export class ModelCatalog {
  private snapshot?: Snapshot;
  private pending?: Promise<Loaded>;
  private diskLoaded = false;
  private retryAt = 0;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  constructor(private readonly options: ModelCatalogOptions) {
    this.ttlMs = options.ttlMs ?? 6 * 60 * 60 * 1000;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.now = options.now ?? Date.now;
    if (!options.cachePath || !Number.isFinite(this.ttlMs) || this.ttlMs <= 0 || !Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new Error('模型目录缓存配置无效。');
  }

  async lookup(input: ModelCatalogLookupInput): Promise<ModelCatalogLookupResult> {
    if (!input || typeof input !== 'object' || !text(input.modelId) || (input.baseUrl !== undefined && typeof input.baseUrl !== 'string')) throw new Error('请输入有效的 Model ID 与 Base URL。');
    const modelId = input.modelId.trim().replace(/^models\//, '');
    if (!modelId) throw new Error('请输入有效的 Model ID。');
    let baseUrl: URL | undefined;
    if (input.baseUrl?.trim()) {
      baseUrl = publicUrl(input.baseUrl.trim());
      if (!baseUrl) throw new Error('Base URL 必须是未嵌入凭据的 HTTP(S) 地址。');
    }
    const loaded = await this.load();
    if (!loaded.snapshot) return { status: 'unavailable', source: 'models.dev', message: '暂时无法读取 models.dev 模型目录，请手动填写上下文窗口。' };
    const { providers, fetchedAt } = loaded.snapshot;
    const metadata = { source: 'models.dev' as const, fetchedAt, stale: loaded.stale };
    const known = baseUrl ? this.providersForUrl(baseUrl, providers) : [];
    const knownUrl = known.length > 0 || !!(baseUrl && OFFICIAL_PROVIDERS[baseUrl.origin]);
    const candidates: Match[] = [];
    const add = (provider: CatalogProvider, id: string) => {
      for (const model of provider.models) if (model.aliases.includes(id) && !candidates.some(match => match.provider === provider && match.model === model)) candidates.push({ provider, model });
    };
    if (knownUrl) {
      for (const provider of known) {
        add(provider, modelId);
        if (!candidates.some(match => match.provider === provider) && modelId.startsWith(provider.id + '/')) add(provider, modelId.slice(provider.id.length + 1));
      }
    } else {
      for (const provider of providers) add(provider, modelId);
      const slash = modelId.indexOf('/');
      const explicitProvider = slash > 0 ? providers.find(provider => provider.id === modelId.slice(0, slash)) : undefined;
      if (explicitProvider) add(explicitProvider, modelId.slice(slash + 1));
    }
    if (!candidates.length) return { ...metadata, status: 'not-found', message: knownUrl ? '该提供方的目录中没有此模型的上下文记录，请手动填写。' : '目录中没有精确匹配的模型上下文记录，请手动填写。' };
    const limits = new Set(candidates.map(match => match.model.contextWindow));
    if (limits.size !== 1) return { ...metadata, status: 'ambiguous', message: '不同目录记录的上下文上限不一致，请依据实际接口手动填写。' };
    const match = candidates[0];
    const oneProvider = candidates.every(candidate => candidate.provider.id === match.provider.id);
    return { ...metadata, status: 'matched', contextWindow: match.model.contextWindow, modelId: match.model.id, ...(oneProvider ? { providerId: match.provider.id, providerName: match.provider.name } : {}), message: loaded.stale ? '已使用上次成功缓存的 models.dev 上下文记录；可手动修改。' : '已匹配 models.dev 上下文记录；实际接口可能另有限制，可手动修改。' };
  }

  private providersForUrl(url: URL, providers: CatalogProvider[]): CatalogProvider[] {
    const sameOrigin = providers.filter(provider => provider.api?.origin === url.origin);
    if (!sameOrigin.length) {
      const officialId = OFFICIAL_PROVIDERS[url.origin];
      return officialId ? providers.filter(provider => provider.id === officialId) : [];
    }
    const path = url.pathname.replace(/\/+$/, '');
    const matching = sameOrigin.filter(provider => {
      const prefix = provider.api!.pathname.replace(/\/+$/, '');
      return !prefix || path === prefix || path.startsWith(prefix + '/');
    });
    if (!matching.length) return sameOrigin;
    const longest = Math.max(...matching.map(provider => provider.api!.pathname.replace(/\/+$/, '').length));
    return matching.filter(provider => provider.api!.pathname.replace(/\/+$/, '').length === longest);
  }

  private load(): Promise<Loaded> {
    if (this.pending) return this.pending;
    const now = this.now();
    if (this.snapshot && now - this.snapshot.timestamp < this.ttlMs) return Promise.resolve({ snapshot: this.snapshot, stale: false });
    if (now < this.retryAt) return Promise.resolve({ snapshot: this.snapshot, stale: !!this.snapshot });
    this.pending = this.refresh().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async refresh(): Promise<Loaded> {
    if (!this.diskLoaded) {
      this.diskLoaded = true;
      this.snapshot = await this.readCache();
      if (this.snapshot && this.now() - this.snapshot.timestamp < this.ttlMs) return { snapshot: this.snapshot, stale: false };
    }
    try {
      const raw = await this.fetchCatalog();
      const snapshot = parseCatalog(raw, new Date(this.now()).toISOString());
      this.snapshot = snapshot;
      this.retryAt = 0;
      await this.writeCache(snapshot).catch(() => {});
      return { snapshot, stale: false };
    } catch {
      this.retryAt = this.now() + Math.min(this.ttlMs, 60000);
      return { snapshot: this.snapshot, stale: !!this.snapshot };
    }
  }

  private async fetchCatalog(): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('读取模型目录超时。')); }, this.timeoutMs); });
    const request = async () => {
      if (this.options.loader) {
        const raw = await this.options.loader();
        const json = JSON.stringify(raw);
        if (typeof json !== 'string' || new TextEncoder().encode(json).byteLength > MAX_BYTES) throw new Error('模型目录过大或格式无效。');
        return raw;
      }
      const response = await (this.options.fetcher ?? fetch)(CATALOG_URL, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', signal: controller.signal });
      return readResponse(response);
    };
    try { return await Promise.race([request(), timeout]); } finally { clearTimeout(timer!); }
  }

  private async readCache(): Promise<Snapshot | undefined> {
    try {
      if ((await stat(this.options.cachePath)).size > MAX_BYTES + 2048) return;
      const raw = await readFile(this.options.cachePath);
      if (raw.byteLength > MAX_BYTES + 2048) return;
      const envelope: unknown = JSON.parse(raw.toString('utf8'));
      if (!object(envelope) || envelope.version !== 1 || typeof envelope.fetchedAt !== 'string') return;
      const timestamp = Date.parse(envelope.fetchedAt);
      if (!Number.isFinite(timestamp) || timestamp > this.now() + 5 * 60 * 1000) return;
      return parseCatalog(envelope.catalog, new Date(timestamp).toISOString());
    } catch { return; }
  }

  private async writeCache(snapshot: Snapshot): Promise<void> {
    const temporary = this.options.cachePath + '.tmp-' + crypto.randomUUID();
    try {
      await mkdir(dirname(this.options.cachePath), { recursive: true });
      await writeFile(temporary, JSON.stringify({ version: 1, fetchedAt: snapshot.fetchedAt, catalog: snapshot.raw }), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.options.cachePath);
    } finally { await rm(temporary, { force: true }).catch(() => {}); }
  }
}
