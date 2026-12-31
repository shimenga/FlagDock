import type { DiscoveredModel, ModelDiscoveryResult, Protocol } from './types';

const MAX_PAGES = 10;
const MAX_MODELS = 1000;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_REDIRECTS = 4;
const MAX_ENDPOINTS = 8;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const protocols: Protocol[] = ['openai-chat', 'openai-responses', 'gemini', 'anthropic'];
const TIMEOUT_MESSAGE = '获取模型列表超时，请检查地址或增加超时设置。';
const NETWORK_MESSAGES = {
  dns: '无法解析模型接口地址，请检查 Base URL 和 DNS 设置。',
  refused: '模型接口连接被拒绝，请检查 Base URL、端口、服务状态和代理设置。',
  reset: '模型接口连接已重置，请检查网络、网关或代理设置。',
  unreachable: '无法连接模型接口，请检查网络、路由或代理设置。',
  tls: '模型接口的 TLS 握手或证书校验失败，请检查 HTTPS 地址、证书链及代理设置。',
  timeout: TIMEOUT_MESSAGE,
  redirect: '模型接口返回重定向，请在 Base URL 填写最终接口地址。',
} as const;
const NETWORK_CODES = new Map<string, keyof typeof NETWORK_MESSAGES>([
  ['ENOTFOUND', 'dns'], ['EAI_AGAIN', 'dns'], ['EAI_NONAME', 'dns'], ['EAI_FAIL', 'dns'],
  ['ECONNREFUSED', 'refused'], ['ECONNRESET', 'reset'], ['ECONNABORTED', 'reset'],
  ['ENETUNREACH', 'unreachable'], ['EHOSTUNREACH', 'unreachable'],
  ['CERT_HAS_EXPIRED', 'tls'], ['CERT_NOT_YET_VALID', 'tls'], ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'tls'], ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls'],
  ['UNABLE_TO_GET_ISSUER_CERT', 'tls'], ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'tls'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'], ['ERR_TLS_CERT_ALTNAME_FORMAT', 'tls'],
  ['ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED', 'tls'], ['ERR_TLS_CERT_VALIDITY_TOO_LONG', 'tls'],
  ['CERT_UNTRUSTED', 'tls'], ['CERT_REJECTED', 'tls'], ['CERT_SIGNATURE_FAILURE', 'tls'],
  ['INVALID_CA', 'tls'], ['INVALID_PURPOSE', 'tls'], ['HOSTNAME_MISMATCH', 'tls'],
  ['EPROTO', 'tls'], ['ERR_SSL_WRONG_VERSION_NUMBER', 'tls'], ['ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', 'tls'],
  ['ETIMEDOUT', 'timeout'], ['ESOCKETTIMEDOUT', 'timeout'], ['ERR_TLS_HANDSHAKE_TIMEOUT', 'timeout'],
  ['UND_ERR_CONNECT_TIMEOUT', 'timeout'], ['UND_ERR_HEADERS_TIMEOUT', 'timeout'], ['UND_ERR_BODY_TIMEOUT', 'timeout'],
  ['ABORT_ERR', 'timeout'], ['UnexpectedRedirect', 'redirect'],
]);

interface DiscoveryOptions {
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
}
class DiscoveryResponseError extends Error {}

function errorField(error: unknown, field: 'name' | 'code' | 'cause'): unknown {
  if (!error || typeof error !== 'object') return undefined;
  try { return (error as Record<string, unknown>)[field]; } catch { return undefined; }
}

// Classify only known runtime codes. Exception messages, URLs and headers can
// contain credentials, including values that do not look like API keys.
function networkError(error: unknown, signal: AbortSignal, fallback = '无法获取模型列表，请检查 Base URL、网络或代理设置。'): Error {
  if (signal.aborted || errorField(error, 'name') === 'TimeoutError') return new Error(TIMEOUT_MESSAGE);
  for (const candidate of [error, errorField(error, 'cause')]) {
    const code = errorField(candidate, 'code');
    const category = typeof code === 'string' ? NETWORK_CODES.get(code) : undefined;
    if (category) return new Error(NETWORK_MESSAGES[category]);
  }
  return new Error(fallback);
}

async function fetchList(endpoint: URL, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  let url = new URL(endpoint);
  const visited = new Set([url.href]);
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try { response = await fetch(url, { method: 'GET', headers, redirect: 'manual', signal }); } catch (error) {
      throw networkError(error, signal);
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (signal.aborted) throw new Error(TIMEOUT_MESSAGE);
    if (!location?.trim()) throw new DiscoveryResponseError('模型接口返回无效的重定向，请在 Base URL 填写最终接口地址。');
    let next: URL;
    try { next = new URL(location, url); } catch {
      throw new DiscoveryResponseError('模型接口返回无效的重定向，请在 Base URL 填写最终接口地址。');
    }
    if (next.username || next.password) throw new DiscoveryResponseError('模型接口返回包含登录凭据的重定向，已停止请求。请在 Base URL 填写最终接口地址。');
    if (next.origin !== endpoint.origin) throw new DiscoveryResponseError('模型接口返回跨源重定向，已停止请求以保护 API Key。请在 Base URL 填写最终接口地址。');
    next.hash = '';
    if (visited.has(next.href)) throw new DiscoveryResponseError('模型接口发生循环重定向，请在 Base URL 填写最终接口地址。');
    if (redirects >= MAX_REDIRECTS) throw new DiscoveryResponseError('模型接口重定向次数过多，请在 Base URL 填写最终接口地址。');
    visited.add(next.href);
    url = next;
  }
}

function modelsEndpoints(baseUrl: string, protocol: Protocol): URL[] {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('请输入有效的 HTTP(S) Base URL。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Base URL 仅支持 HTTP(S)，请勿在地址中嵌入登录凭据。');
  }
  if (baseUrl.includes('?') || baseUrl.includes('#')) throw new Error('Base URL 不应包含查询参数或片段，请将密钥填写在 API Key。');
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses|messages)$/, '');
  const endpoints: URL[] = [];
  const seen = new Set<string>();
  const add = (pathname: string) => {
    const candidate = new URL(url); candidate.pathname = pathname;
    if (!seen.has(candidate.href) && endpoints.length < MAX_ENDPOINTS) { seen.add(candidate.href); endpoints.push(candidate); }
  };
  // An explicitly configured list URL is exact. For API roots, preserve custom
  // prefixes before trying a small set of same-origin compatibility paths.
  if (path.endsWith('/models')) { add(path); return endpoints; }
  const defaultVersion = protocol === 'gemini' ? 'v1beta' : 'v1';
  const addPrefix = (prefix: string) => {
    if (prefix) add(prefix + '/models');
    const version = /\/v\d+(?:[a-z][a-z0-9_-]*)?$/i.exec(prefix);
    const root = version ? prefix.slice(0, -version[0].length) : prefix;
    add(root + '/' + defaultVersion + '/models');
    if (defaultVersion !== 'v1') add(root + '/v1/models');
    add(root + '/models');
  };
  addPrefix(path);
  const compatibilitySuffix = ['/apps/anthropic', '/api/anthropic', '/api/coding', '/anthropic', '/step_plan', '/openai', '/gemini', '/claude']
    .find(suffix => path.toLowerCase().endsWith(suffix));
  if (compatibilitySuffix) addPrefix(path.slice(0, -compatibilitySuffix.length));
  return endpoints;
}

async function findListEndpoint(endpoints: URL[], headers: Record<string, string>, signal: AbortSignal): Promise<{ endpoint: URL; response: Response }> {
  for (let index = 0; index < endpoints.length; index++) {
    const endpoint = endpoints[index];
    const response = await fetchList(endpoint, headers, signal);
    if (![404, 405].includes(response.status) || index === endpoints.length - 1) return { endpoint, response };
    await response.body?.cancel().catch(() => {});
    if (signal.aborted) throw new Error(TIMEOUT_MESSAGE);
  }
  throw new Error('此地址不支持获取模型列表，请检查协议与 Base URL，或手动填写 Model ID。');
}

async function readList(response: Response): Promise<Record<string, unknown>> {
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new DiscoveryResponseError('模型列表响应过大，请检查 Base URL 或使用范围更小的模型接口。');
  }
  if (!response.body) throw new DiscoveryResponseError('模型列表响应为空，请检查接口兼容性。');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new DiscoveryResponseError('模型列表响应过大，请检查 Base URL 或使用范围更小的模型接口。');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new DiscoveryResponseError('模型列表接口没有返回有效 JSON，请检查协议与 Base URL。'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DiscoveryResponseError('模型列表响应格式无效，请检查协议与 Base URL。');
  return value as Record<string, unknown>;
}

function textField(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(text) ? text : '';
}

// Only expose model metadata. Provider bodies and headers must never become
// errors or API output because gateways can echo request credentials in them.
export async function discoverModels(options: DiscoveryOptions): Promise<ModelDiscoveryResult> {
  if (!protocols.includes(options.protocol)) throw new Error('不支持的模型接口协议。');
  const endpoints = modelsEndpoints(options.baseUrl, options.protocol);
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'CTFWorkbench/0.1.0' };
  if (options.protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (options.apiKey) headers['x-api-key'] = options.apiKey;
  } else if (options.protocol === 'gemini') {
    if (options.apiKey) headers['x-goog-api-key'] = options.apiKey;
  } else if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;

  const signal = AbortSignal.timeout(options.timeoutMs);
  const initial = await findListEndpoint(endpoints, headers, signal);
  const endpoint = initial.endpoint;
  const models = new Map<string, DiscoveredModel>();
  const cursors = new Set<string>();
  let cursor = '';
  let truncated = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(endpoint);
    if (cursor) url.searchParams.set(options.protocol === 'gemini' ? 'pageToken' : options.protocol === 'anthropic' ? 'after_id' : 'after', cursor);
    const response = page === 0 ? initial.response : await fetchList(url, headers, signal);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(response.status === 401 || response.status === 403 ? '模型列表接口认证失败，请检查 API Key 和权限。' :
        response.status === 404 || response.status === 405 ? '此地址不支持获取模型列表，请检查协议与 Base URL，或手动填写 Model ID。' :
        response.status === 429 ? '模型列表接口已限流，请稍后重试。' : `获取模型列表失败：HTTP ${response.status}，请检查接口兼容性。`);
    }
    let data: Record<string, unknown>;
    try { data = await readList(response); } catch (error) {
      if (signal.aborted) throw new Error(TIMEOUT_MESSAGE);
      if (error instanceof DiscoveryResponseError) throw error;
      throw networkError(error, signal, '无法读取模型列表，请检查网络与接口响应。');
    }
    const usesData = Array.isArray(data.data);
    const entries = usesData ? data.data : data.models;
    if (!Array.isArray(entries)) throw new Error('模型列表响应格式无效，请检查协议与 Base URL。');
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (options.protocol === 'gemini' && Array.isArray(entry.supportedGenerationMethods) && !entry.supportedGenerationMethods.includes('generateContent')) continue;
      const nativeName = typeof entry.name === 'string' && (options.protocol === 'gemini' || entry.name.trim().startsWith('models/')) ? entry.name.trim().replace(/^models\//, '') : '';
      const id = (usesData ? [entry.id] : [entry.slug, entry.id, nativeName]).map(value => textField(value, 250)).find(Boolean) || '';
      if (!id) continue;
      const name = textField(options.protocol === 'gemini' ? entry.displayName : options.protocol === 'anthropic' ? entry.display_name : entry.name, 256) || id;
      if (options.apiKey && (id.includes(options.apiKey) || name.includes(options.apiKey))) continue;
      if (models.has(id)) continue;
      if (models.size >= MAX_MODELS) { truncated = true; break; }
      models.set(id, { id, name });
    }
    const next = options.protocol === 'gemini' ? data.nextPageToken : data.has_more === true ? data.last_id : undefined;
    if (next === undefined || next === null || next === '') {
      if (options.protocol !== 'gemini' && data.has_more === true) throw new Error('模型列表分页信息无效，请检查接口兼容性。');
      break;
    }
    if (typeof next !== 'string' || next.length > 4096 || !next.trim()) throw new Error('模型列表分页信息无效，请检查接口兼容性。');
    if (truncated || page === MAX_PAGES - 1 || models.size >= MAX_MODELS || cursors.has(next)) { truncated = true; break; }
    cursors.add(next);
    cursor = next;
  }
  return { models: [...models.values()].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0), truncated };
}
