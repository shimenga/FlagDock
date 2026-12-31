import type { Artifact, Bootstrap, Category, ModelConfig, ModelDiscoveryInput, ModelDiscoveryResult, ModelInput, ModelRole, ModelTestResult, RoutingConfig, Settings, TaskEvent, TaskInput, TaskRecord } from '../types';
import type { ModelCatalogLookupResult } from '../model-catalog';

type Child = Node | string | number | null | undefined | false;
type Page = 'tasks' | 'models' | 'routing' | 'settings';
type Tab = 'overview' | 'events' | 'files' | 'prompt' | 'writeup';
type TaskDeletionResult = { ok: boolean; deletedIds?: string[]; deletedCount?: number; filesDeleted?: boolean; partial?: boolean; error?: string };
const root = document.getElementById('app')!;
const statusNames: Record<string, string> = { queued: '等待处理', downloading: '下载中', ready: '已就绪', running: '运行中', needs_input: '需要补充', completed: '已完成', failed: '失败', cancelled: '已取消' };
const categories: Record<string, string> = { auto: '自动识别', web: 'Web', pwn: 'Pwn', reverse: '逆向', forensics: '取证', misc: 'Misc', crypto: 'Crypto' };
const difficulties: Record<string, string> = { unknown: '待评估', easy: '简单', medium: '中等', hard: '困难' };
const roleNames: Record<ModelRole, string> = { triage: '题目分诊', primary: '常规执行', escalation: '升级执行', writeup: 'WP 整理' };
const roles = Object.keys(roleNames) as ModelRole[];
const protocols: Record<string, string> = { 'openai-chat': 'OpenAI Chat Completions', 'openai-responses': 'OpenAI Responses', gemini: 'Gemini', anthropic: 'Anthropic' };
let page: Page = 'tasks', boot: Bootstrap | null = null;
let selectedTaskId: string | null = null, selectedModelId: string | null = null;
let selectedTab: Tab = 'overview', connected = false, modelDirty = false;
let taskRequest = 0, tasksRefreshRequest = 0, refreshTimer: ReturnType<typeof setTimeout> | undefined, toastTimer: ReturnType<typeof setTimeout> | undefined;
let taskDetailController: AbortController | null = null, deletionRequestPending = false;
let updateDeletionDialog: (() => void) | null = null;
let modal: HTMLDialogElement | null = null;
const taskData = new Map<string, { events: TaskEvent[]; files: Artifact[]; loaded: boolean; error?: string }>();
const eventFollow = new Map<string, boolean>(), eventScroll = new Map<string, number>(), openToolGroups = new Set<string>();
const fileFlags = new Map<string, string[]>(), flagScans = new Set<string>();
const FLAG_PATTERN = /\b[A-Za-z][A-Za-z0-9_]{1,30}\{[^{}\n]{1,200}\}/g;
const shellGrants = new Map<string, boolean>();
const targetChecksPending = new Set<string>(), targetCheckErrors = new Map<string, string>();
const promptRoles = new Map<string, ModelRole>();
const prompts = new Map<string, { text: string; role: ModelRole; modelId: string | null }>();
const previews = new Map<string, { path: string; text: string }>();
const writeups = new Map<string, string>(), tests = new Map<string, ModelTestResult>();
let main: HTMLElement, content: HTMLElement, globalError: HTMLElement, connectionEl: HTMLElement, healthEl: HTMLElement;
let taskListEl: HTMLElement | null = null, detailEl: HTMLElement | null = null, statsEl: HTMLElement | null = null;
let modelListEl: HTMLElement | null = null, modelEditorEl: HTMLElement | null = null;
let query = '', statusFilter = '', categoryFilter = '';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: Child[]): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag); if (cls) n.className = cls;
  for (const c of children) if (c !== null && c !== undefined && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return n;
}
function replaceContent(container: HTMLElement, ...children: Node[]): void {
  const focused = document.activeElement instanceof HTMLElement && container.contains(document.activeElement) ? document.activeElement.id : '';
  container.replaceChildren(...children);
  if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
}
function icon(name: string): SVGSVGElement {
  const paths: Record<string, string> = { tasks: 'M4 3h12v14H4z M7 7h6 M7 10h6 M7 13h4', models: 'M6 3h8v4H6z M3 13h5v4H3z M12 13h5v4h-5z M10 7v3 M5.5 13v-3h9v3', routing: 'M4 4h4v4H4z M12 12h4v4h-4z M4 14h4 M14 4h2v4 M8 6h3a3 3 0 0 1 3 3v3', settings: 'M4 5h12 M4 10h12 M4 15h12 M7 3v4 M13 8v4 M8 13v4', plus: 'M10 4v12 M4 10h12', arrow: 'M4 10h12 M11 5l5 5-5 5', file: 'M5 2h7l4 4v12H5z M12 2v5h4 M8 11h5 M8 14h5', refresh: 'M16 6a7 7 0 1 0 1 7 M16 2v5h-5', search: 'M13 13l4 4 M8.5 2a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13', check: 'M4 10l4 4 8-9', close: 'M5 5l10 10 M15 5 5 15', copy: 'M7 7h10v11H7z M13 7V2H2v11h5', terminal: 'M3 5l5 5-5 5 M10 15h7' };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', paths[name] || paths.file); svg.append(path); return svg;
}
function button(label: string, action: (event: MouseEvent) => void | Promise<void>, kind = 'secondary', symbol?: string): HTMLButtonElement {
  const b = el('button', 'btn btn-' + kind, symbol ? icon(symbol) : null, label); b.type = 'button'; b.addEventListener('click', e => { void action(e); }); return b;
}
function option(value: string, label: string, selected = false): HTMLOptionElement { const o = el('option', '', label); o.value = value; o.selected = selected; return o; }
function select(name: string, entries: Record<string, string>, value = ''): HTMLSelectElement { const s = el('select', 'select'); s.name = name; s.id = 'field-' + name; for (const [k, v] of Object.entries(entries)) s.append(option(k, v, k === value)); return s; }
function input(name: string, value: string | number = '', type = 'text', placeholder = ''): HTMLInputElement { const i = el('input', 'input'); i.name = name; i.id = 'field-' + name; i.type = type; i.value = String(value); i.placeholder = placeholder; return i; }
function numeric(name: string, value: number | string, min = 1, max?: number, step = '1', required = true): HTMLInputElement { const i = input(name, value, 'number'); i.min = String(min); if (max !== undefined) i.max = String(max); i.step = step; i.required = required; return i; }
function field(label: string, control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, help?: string, wide = false): HTMLElement {
  const f = el('div', 'field' + (wide ? ' fw-custom-wide' : '')), l = el('label', '', label); l.htmlFor = control.id; f.append(l, control);
  if (help) { const p = el('p', 'help', help); p.id = control.id + '-help'; control.setAttribute('aria-describedby', p.id); f.append(p); } return f;
}
function checkbox(name: string, label: string, checked = false, help?: string): HTMLElement { const i = input(name, '', 'checkbox'); i.checked = checked; const l = el('label', 'fw-custom-check', i, el('span', '', label)); l.htmlFor = i.id; return el('div', 'field fw-custom-wide', l, help ? el('p', 'help', help) : null); }
function formError(): HTMLElement { const p = el('p', 'field-error'); p.setAttribute('role', 'alert'); p.setAttribute('aria-live', 'assertive'); return p; }
function empty(title: string, message: string, action?: HTMLElement): HTMLElement { return el('div', 'empty-state', icon('file'), el('h3', '', title), el('p', '', message), action); }
function badge(status: string): HTMLElement { const variant = ['completed', 'ready'].includes(status) ? 'success' : status === 'failed' ? 'danger' : ['running', 'downloading', 'needs_input'].includes(status) ? 'warning' : 'neutral'; return el('span', 'status status-' + variant, statusNames[status] || status); }
function bytes(n: number): string { return !Number.isFinite(n) ? '—' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MiB' : (n / 1073741824).toFixed(1) + ' GiB'; }
function date(value: string): string { const d = new Date(value); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }); }
function errorText(e: unknown): string { return e instanceof Error ? e.message : '请求未完成，请重试。'; }
class ApiError extends Error { constructor(message: string, readonly status: number) { super(message); } }
async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(path, { method, credentials: 'same-origin', headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal });
  if (!r.ok) { const result = await r.json().catch(() => null); throw new ApiError(result?.error || '请求失败（' + r.status + '），请检查本地服务。', r.status); } return r.json() as Promise<T>;
}
function notify(text: string): void { document.querySelector('.toast')?.remove(); if (toastTimer) clearTimeout(toastTimer); const n = el('div', 'toast', icon('check'), text); n.setAttribute('role', 'status'); document.body.append(n); toastTimer = setTimeout(() => n.remove(), 4200); }
async function busy(b: HTMLButtonElement, label: string, action: () => Promise<void>, target?: HTMLElement): Promise<void> { const nodes = [...b.childNodes]; b.disabled = true; b.setAttribute('aria-busy', 'true'); b.replaceChildren(document.createTextNode(label)); if (target) target.textContent = ''; try { await action(); } catch (e) { (target || globalError).textContent = errorText(e); } finally { b.replaceChildren(...nodes); b.disabled = false; b.removeAttribute('aria-busy'); } }
function heading(title: string, eyebrow: string, subtitle: string, action?: HTMLElement): HTMLElement { return el('header', 'fw-custom-page-heading', el('div', '', el('p', 'fw-custom-eyebrow', eyebrow), el('h1', '', title), el('p', 'fw-custom-subtitle', subtitle)), action); }
function sectionTitle(title: string, sub?: string): HTMLElement { return el('div', '', el('h2', '', title), sub ? el('p', 'help', sub) : null); }
function safeLink(url: string): HTMLElement { try { const u = new URL(url); if (!['http:', 'https:'].includes(u.protocol)) return el('span', 'mono', url); const a = el('a', 'fw-custom-link', url); a.href = u.href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; } catch { return el('span', '', url || '—'); } }
function taskPath(id: string, suffix = ''): string { return '/api/tasks/' + encodeURIComponent(id) + suffix; }
function modelPath(id: string, suffix = ''): string { return '/api/models/' + encodeURIComponent(id) + suffix; }
function fileUrl(id: string, path: string, download = false): string { return taskPath(id, '/file?path=' + encodeURIComponent(path) + (download ? '&download=1' : '')); }
function downloadLink(id: string, path: string): HTMLAnchorElement { const a = el('a', 'btn btn-ghost', '下载'); a.href = fileUrl(id, path, true); a.download = path.split(/[\\/]/).pop() || 'download'; return a; }

function shell(): void {
  const nav = el('nav', 'fw-custom-nav'); nav.setAttribute('aria-label', '主导航');
  for (const [id, title, number] of [['tasks', '任务工作台', '01'], ['models', '模型配置', '02'], ['routing', '模型路由', '03'], ['settings', '工作台设置', '04']]) { const a = el('a', 'fw-custom-nav-item', icon(id), el('span', '', title), el('span', 'fw-custom-nav-number mono', number)); a.href = '#' + id; a.dataset.page = id; nav.append(a); }
  connectionEl = el('span', 'fw-custom-connection', '正在连接'); healthEl = el('div', 'fw-custom-system', el('span', 'fw-custom-sidebar-label', '本地运行环境'), el('span', '', '正在读取…'));
  const brand = el('a', 'fw-custom-brand', el('span', 'fw-custom-brand-mark', '录'), el('span', '', el('strong', '', '题录'), el('small', '', 'CTF WORKBENCH'))); brand.href = '#tasks';
  const sidebar = el('aside', 'sidebar', brand, el('p', 'fw-custom-sidebar-label fw-custom-nav-label', '研究工作区'), nav, el('div', 'fw-custom-sidebar-bottom', healthEl, el('p', 'fw-custom-local-note', '仅限本机 · 数据保存在本地')));
  globalError = el('div', 'field-error fw-custom-global-error'); globalError.setAttribute('role', 'alert'); globalError.setAttribute('aria-live', 'assertive'); content = el('div', 'fw-custom-content');
  main = el('main', 'main-content', el('div', 'fw-custom-topline', el('span', '', '本地研究工作台', el('span', 'fw-custom-topline-divider', '/'), el('span', 'mono', location.host)), connectionEl), globalError, content); main.id = 'main-content'; main.tabIndex = -1;
  root.replaceChildren(el('div', 'app-shell', sidebar, main));
}
function updateHealth(): void { if (!boot) return; const h = boot.health; healthEl.replaceChildren(el('span', 'fw-custom-sidebar-label', '本地运行环境'), el('div', 'fw-custom-system-row', el('span', '', 'Bun'), el('span', 'mono', h.bunVersion)), el('div', 'fw-custom-system-row', el('span', '', 'omp'), el('span', '', h.omp.available ? '已就绪' : '未找到')), el('div', 'fw-custom-system-row', el('span', '', '下载引擎'), el('span', '', '内置下载器'))); }
function updateConnection(): void { connectionEl.textContent = connected ? '实时同步已连接' : '轮询同步中'; connectionEl.dataset.connected = String(connected); }
function navigate(): void {
  const hash = location.hash.slice(1), next = (['tasks', 'models', 'routing', 'settings'].includes(hash) ? hash : 'tasks') as Page;
  if (next === page && content.childElementCount > 0) return;
  if (page === 'models' && modelDirty && next !== 'models' && !window.confirm('模型配置尚未保存，是否离开此页面？')) { location.hash = 'models'; return; }
  page = next; modelDirty = false; taskListEl = detailEl = statsEl = modelListEl = modelEditorEl = null;
  for (const a of document.querySelectorAll<HTMLAnchorElement>('[data-page]')) { if (a.dataset.page === page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  content.replaceChildren(); if (!boot) { content.append(empty('正在加载工作区', '正在读取本地任务与配置。')); return; }
  if (page === 'tasks') renderTasks(); else if (page === 'models') renderModels(); else if (page === 'routing') renderRouting(); else renderSettings();
}

function renderTasks(): void {
  repairTaskSelection();
  statsEl = el('div', 'fw-custom-stats');
  const search = input('task-search', query, 'search', '搜索题目、描述或来源…'); search.setAttribute('aria-label', '搜索任务'); search.addEventListener('input', () => { query = search.value; renderTaskList(); });
  const sf = select('task-status-filter', { '': '全部状态', ...statusNames }, statusFilter); sf.setAttribute('aria-label', '按任务状态筛选'); sf.addEventListener('change', () => { statusFilter = sf.value; renderTaskList(); });
  const cf = select('task-category-filter', { '': '全部分类', ...categories }, categoryFilter); cf.setAttribute('aria-label', '按任务分类筛选'); cf.addEventListener('change', () => { categoryFilter = cf.value; renderTaskList(); });
  taskListEl = el('div', 'fw-custom-task-list'); taskListEl.setAttribute('aria-label', '任务列表');
  const catalogTitle = sectionTitle('题目目录', '最新创建在前'); catalogTitle.querySelector('h2')!.id = 'task-catalog-title'; catalogTitle.querySelector('h2')!.tabIndex = -1;
  const clear = button('清空题目', () => openTaskDeletionDialog(), 'danger'); clear.id = 'clear-tasks'; clear.setAttribute('aria-describedby', 'clear-tasks-help');
  const clearHelp = el('p', 'help'); clearHelp.id = 'clear-tasks-help';
  const list = el('section', 'panel fw-custom-task-panel', el('div', 'panel-header fw-custom-task-catalog-header', catalogTitle, el('div', 'fw-custom-task-catalog-actions', clear, clearHelp)), el('div', 'fw-custom-filters', el('div', 'fw-custom-search', icon('search'), search), el('div', 'fw-custom-filter-row', sf, cf)), taskListEl);
  detailEl = el('section', 'panel fw-custom-task-detail'); detailEl.setAttribute('aria-label', '任务详情');
  const create = button('新增任务', () => openTaskDialog(), 'primary', 'plus'); create.id = 'new-task-button';
  content.append(heading('任务工作台', 'WORKSPACE / 01', '收集题目、追踪执行，并保留可复查的研究记录。', create), statsEl, el('div', 'split-layout', list, detailEl));
  renderStats(); renderTaskList(); renderDetail(); if (selectedTaskId) void loadTaskDetails(selectedTaskId);
}
function renderStats(): void { if (!statsEl || !boot) return; const ts = boot.tasks; const values: [string, number, string][] = [['全部题目', ts.length, ''], ['正在处理', ts.filter(t => ['running', 'downloading'].includes(t.status)).length, 'working'], ['待处理 / 需关注', ts.filter(t => ['queued', 'ready', 'needs_input', 'failed'].includes(t.status)).length, 'attention'], ['已完成', ts.filter(t => t.status === 'completed').length, 'done']]; statsEl.replaceChildren(...values.map(([label, n, tone]) => el('div', 'fw-custom-stat', el('span', 'fw-custom-stat-label', label), el('strong', 'mono fw-custom-stat-value' + (tone ? ' fw-custom-' + tone : ''), n)))); }
function renderTaskList(): void {
  updateTaskDeletionControls();
  if (!taskListEl || !boot) return; const q = query.toLocaleLowerCase(); const tasks = boot.tasks.filter(t => (!q || (t.title + ' ' + t.description + ' ' + t.sourceUrl).toLocaleLowerCase().includes(q)) && (!statusFilter || t.status === statusFilter) && (!categoryFilter || t.category === categoryFilter));
  if (!tasks.length) { taskListEl.replaceChildren(empty(boot.tasks.length ? '没有匹配的题目' : '目录还是空的', boot.tasks.length ? '调整关键词或筛选条件后重试。' : '从一道题目开始，附件会在创建后排队下载。', button(boot.tasks.length ? '清除筛选' : '新增任务', () => { if (!boot!.tasks.length) openTaskDialog(); else { query = statusFilter = categoryFilter = ''; content.replaceChildren(); renderTasks(); } }, 'secondary', boot.tasks.length ? undefined : 'plus'))); return; }
  replaceContent(taskListEl, ...tasks.map(t => { const row = button('', () => { selectedTaskId = t.id; selectedTab = 'overview'; renderTaskList(); renderDetail(); void loadTaskDetails(t.id); }, 'ghost'); row.id = 'task-row-' + t.id; row.className = 'fw-custom-task-row' + (selectedTaskId === t.id ? ' fw-custom-selected' : ''); row.setAttribute('aria-pressed', String(selectedTaskId === t.id)); const downloaded = t.attachments.reduce((s, a) => s + a.downloadedBytes, 0), total = t.attachments.reduce((s, a) => s + a.totalBytes, 0); const percent = total > 0 ? Math.min(100, Math.round(downloaded / total * 100)) : null; row.append(el('div', 'fw-custom-task-row-top', el('span', 'fw-custom-task-category mono', categories[t.category]), badge(t.status)), el('strong', 'fw-custom-task-title', t.title), el('p', 'fw-custom-task-excerpt', t.resultSummary || t.error || t.description || '暂无题目描述'), el('div', 'fw-custom-task-row-meta', el('span', '', t.attachments.length ? t.attachments.length + ' 个附件' + (t.status === 'downloading' && percent !== null ? ' · ' + percent + '%' : '') : '无附件'), el('time', 'mono', date(t.createdAt)))); return row; }));
}
async function loadTaskDetails(id: string): Promise<void> {
  if (!taskExists(id)) return;
  taskDetailController?.abort(); const controller = new AbortController(), request = ++taskRequest; taskDetailController = controller;
  try {
    const [task, events, files] = await Promise.all([api<TaskRecord>(taskPath(id), 'GET', undefined, controller.signal), api<TaskEvent[]>(taskPath(id, '/events'), 'GET', undefined, controller.signal), api<Artifact[]>(taskPath(id, '/files'), 'GET', undefined, controller.signal)]);
    if (request !== taskRequest || !taskExists(id)) return;
    const i = boot!.tasks.findIndex(t => t.id === id); boot!.tasks[i] = task; taskData.set(id, { events, files, loaded: true });
    if (selectedTaskId === id && page === 'tasks') { renderStats(); renderTaskList(); renderDetail(); }
  } catch (e) {
    if (controller.signal.aborted || request !== taskRequest || !taskExists(id)) return;
    if (e instanceof ApiError && e.status === 404) {
      ++tasksRefreshRequest; applyTaskList(boot!.tasks.filter(t => t.id !== id));
      if (page === 'tasks') { renderStats(); renderTaskList(); renderDetail(); }
      await refreshTasks(); return;
    }
    taskData.set(id, { events: taskData.get(id)?.events || [], files: taskData.get(id)?.files || [], loaded: true, error: errorText(e) });
    if (selectedTaskId === id && page === 'tasks') renderDetail();
  } finally { if (taskDetailController === controller) taskDetailController = null; }
}
function taskExists(id: string): boolean { return boot?.tasks.some(t => t.id === id) ?? false; }
function forgetTaskCaches(ids: Iterable<string>): void {
  for (const id of ids) { taskData.delete(id); shellGrants.delete(id); targetChecksPending.delete(id); targetCheckErrors.delete(id); promptRoles.delete(id); prompts.delete(id); previews.delete(id); writeups.delete(id); }
}
function repairTaskSelection(): void {
  if (!selectedTaskId || taskExists(selectedTaskId)) return;
  selectedTaskId = boot?.tasks[0]?.id ?? null; selectedTab = 'overview'; ++taskRequest; taskDetailController?.abort();
}
function applyTaskList(tasks: TaskRecord[]): void {
  if (!boot) return; const ids = new Set(tasks.map(t => t.id)); forgetTaskCaches(boot.tasks.filter(t => !ids.has(t.id)).map(t => t.id)); boot.tasks = tasks; repairTaskSelection(); updateTaskDeletionControls();
}
function taskDeletionBlockReason(task: TaskRecord): string {
  if (targetChecksPending.has(task.id)) return '正在检查远程连通性，结束后可删除。';
  return ['queued', 'running', 'downloading'].includes(task.status) ? '题目正在排队、运行或下载，结束后可删除。' : '';
}
function updateTaskDeletionControls(): void {
  const clear = document.getElementById('clear-tasks') as HTMLButtonElement | null, help = document.getElementById('clear-tasks-help');
  const anyBusy = boot?.tasks.some(t => !!taskDeletionBlockReason(t)) ?? false;
  if (clear) clear.disabled = !boot?.tasks.length || anyBusy || deletionRequestPending;
  if (help) { help.textContent = anyBusy ? '有题目正在排队、运行、下载或检查，结束后可清空。' : ''; help.hidden = !anyBusy; }
  const t = selectedTask();
  if (t) { const remove = document.getElementById('delete-task-' + t.id) as HTMLButtonElement | null, reason = taskDeletionBlockReason(t), note = document.getElementById('delete-task-help-' + t.id); if (remove) remove.disabled = !!reason || deletionRequestPending; if (note) { note.textContent = reason; note.hidden = !reason; } }
  updateDeletionDialog?.();
}
function selectedTask(): TaskRecord | undefined { return boot?.tasks.find(t => t.id === selectedTaskId); }
function renderDetail(): void {
  if (!detailEl) return; const t = selectedTask();
  if (t && detailEl.dataset.taskId === t.id && detailEl.contains(document.activeElement) && (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLSelectElement)) { updateTaskDeletionControls(); return; }
  if (!t) { delete detailEl.dataset.taskId; detailEl.replaceChildren(empty('选择一道题目', '从左侧目录打开题目，查看下载、运行记录与产出文件。', button('新增任务', () => openTaskDialog(), 'secondary', 'plus'))); return; }
  detailEl.dataset.taskId = t.id;
  const id = t.id, cache = taskData.get(id), active = ['running', 'downloading'].includes(t.status);
  const hasTargets = (t.targetUrls ?? []).length > 0;
  const run = button(hasTargets ? '运行 Agent 测试' : '运行任务', e => busy(e.currentTarget as HTMLButtonElement, '正在提交…', async () => { await api(taskPath(id, '/run'), 'POST', { allowShell: shellGrants.get(id) ?? t.allowShell }); notify('运行请求已提交，请查看任务状态。'); await refreshTasks(); }), 'primary', 'arrow'); run.disabled = active || targetChecksPending.has(id);
  const cancel = button('取消', e => busy(e.currentTarget as HTMLButtonElement, '取消中…', async () => { await api(taskPath(id, '/cancel'), 'POST', {}); notify('取消请求已提交。'); await refreshTasks(); }), 'secondary'); cancel.disabled = !targetChecksPending.has(id) && !['queued', 'running', 'downloading'].includes(t.status);
  const retry = button('重试', e => busy(e.currentTarget as HTMLButtonElement, '提交中…', async () => { await api(taskPath(id, '/retry'), 'POST', {}); notify('重试请求已提交。'); await refreshTasks(); }), 'ghost', 'refresh'); retry.disabled = active || targetChecksPending.has(id) || (shellGrants.has(id) && shellGrants.get(id) !== t.allowShell);
  const remove = button('删除题目', () => openTaskDeletionDialog(id), 'danger'); remove.id = 'delete-task-' + id; remove.disabled = !!taskDeletionBlockReason(t) || deletionRequestPending; remove.setAttribute('aria-describedby', 'delete-task-help-' + id);
  const deleteHelp = el('p', 'help fw-custom-delete-help', taskDeletionBlockReason(t)); deleteHelp.id = 'delete-task-help-' + id; deleteHelp.hidden = !deleteHelp.textContent;
  const top = el('header', 'fw-custom-detail-header', el('div', 'fw-custom-detail-meta', el('span', 'mono', categories[t.category]), el('span', '', difficulties[t.difficulty] || '待评估'), badge(t.status)), el('h2', 'fw-custom-detail-title', t.title), el('div', 'fw-custom-detail-id mono', id + ' · ' + date(t.createdAt)), el('div', 'fw-custom-actions', run, cancel, retry, remove), deleteHelp);
  const shellCheck = checkbox('shell-' + id, '仅为此任务授权 Shell', shellGrants.get(id) ?? t.allowShell, '默认关闭。运行目录不是沙箱；授权后可按当前用户权限执行命令。' + (hasTargets ? ' Agent 进一步发送网络请求需要此授权；关闭时分析题面与已保存的检查记录。' : '') + ' 调整后点击上方运行按钮生效，重试沿用已保存权限。'); const shellInput = shellCheck.querySelector('input')!; shellInput.disabled = t.status === 'running'; shellInput.addEventListener('change', () => { shellGrants.set(id, shellInput.checked); retry.disabled = active || targetChecksPending.has(id) || shellInput.checked !== t.allowShell; });
  const tabs = el('div', 'fw-custom-tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', '任务详情视图');
  for (const [key, label] of [['overview', '题目信息'], ['events', '事件记录' + (cache?.loaded ? ' · ' + cache.events.length : '')], ['files', '文件' + (cache?.loaded ? ' · ' + cache.files.length : '')], ['prompt', 'Prompt'], ['writeup', 'WP']]) { const b = button(label, () => { selectedTab = key as Tab; renderDetail(); }, 'ghost'); b.className = 'fw-custom-tab'; b.id = 'tab-' + key; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(selectedTab === key)); b.setAttribute('aria-controls', 'task-tab-panel'); b.tabIndex = selectedTab === key ? 0 : -1; b.addEventListener('keydown', e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) { e.preventDefault(); const list = [...tabs.querySelectorAll<HTMLButtonElement>('[role=tab]')], i = list.indexOf(b), next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length; list[next].click(); document.getElementById(list[next].id)?.focus(); } }); tabs.append(b); }
  const body = el('div', 'panel-body fw-custom-detail-body'); body.id = 'task-tab-panel'; body.setAttribute('role', 'tabpanel'); body.setAttribute('aria-labelledby', 'tab-' + selectedTab); body.tabIndex = 0;
  if (selectedTab === 'overview') renderOverview(body, t); else if (selectedTab === 'events') renderEvents(body, t); else if (selectedTab === 'files') renderFiles(body, t); else if (selectedTab === 'prompt') renderPrompt(body, t); else renderWriteup(body, t);
  const nodes: Node[] = [top, el('div', 'fw-custom-shell-authorize', shellCheck)];
  if (t.error) nodes.push(el('p', 'field-error fw-custom-detail-error', t.error));
  else if (t.status === 'needs_input') nodes.push(needsInputNote(t));
  nodes.push(tabs, body); replaceContent(detailEl, ...nodes);
}
/** Explain a paused run: the model's own request, or where an unmarked reply stopped. */
function needsInputNote(t: TaskRecord): HTMLElement {
  const summary = compactOutput(t.resultSummary || ''), marker = summary.lastIndexOf('STATUS: NEEDS_INPUT');
  const ask = marker >= 0 ? summary.slice(marker + 'STATUS: NEEDS_INPUT'.length).trim() : '';
  const detail = ask ? (ask.length > 1200 ? ask.slice(0, 1200) + '\n…' : ask) : summary ? '…\n' + summary.slice(-900) : '';
  const section = el('section', 'fw-custom-needs-input', el('h3', '', ask ? '模型请求补充' : '未收到明确结论'), el('p', 'fw-custom-description', ask ? '模型要求以下信息后才能继续：' : summary ? '本轮没有输出 STATUS: DONE 或 STATUS: NEEDS_INPUT 结论，模型在下面位置结束。请检查是否需要补充附件、Shell 授权或直接重试。' : '本轮没有产生模型输出。请检查模型路由、接口与执行日志后重试。'));
  if (detail) section.append(el('pre', 'fw-custom-latest-text', detail));
  return section;
}
/** Flag-shaped tokens; placeholders such as flag{...} are ignored. */
function findFlags(text: string): string[] {
  const found = new Set<string>();
  for (const raw of text.match(FLAG_PATTERN) || []) if (!/[.…]/.test(raw) && raw.length <= 220) found.add(raw);
  return [...found];
}
function flagsFor(t: TaskRecord, events: TaskEvent[]): string[] {
  return findFlags([t.resultSummary || '', ...events.map(e => e.message), ...(fileFlags.get(t.id) ?? [])].join('\n'));
}
async function scanFlagFile(t: TaskRecord): Promise<void> {
  if (flagScans.has(t.id)) return;
  const wp = taskData.get(t.id)?.files.find(f => f.path.replace(/\\/g, '/') === 'writeup.md');
  if (!wp) return;
  flagScans.add(t.id);
  try {
    const flags = findFlags(await readFile(t.id, wp.path, wp.size));
    if (!flags.length) return;
    fileFlags.set(t.id, flags);
    if (selectedTaskId === t.id && page === 'tasks') renderDetail();
  } catch { /* WP remains readable from its own tab. */ }
}
function flagCard(flags: string[]): HTMLElement {
  const section = el('section', 'fw-custom-flag', el('div', 'fw-custom-section-heading', el('h3', '', 'Flag'), el('span', 'help', '模型给出 · 未验证')));
  for (const flag of flags.slice(0, 3)) {
    const copy = button('复制', e => busy(e.currentTarget as HTMLButtonElement, '复制中…', async () => { await copyText(flag); notify('Flag 已复制。'); }), 'ghost', 'copy');
    section.append(el('div', 'fw-custom-flag-row', el('code', 'fw-custom-flag-value', flag), copy));
  }
  return section;
}
const expandedDescriptions = new Set<string>();
/** Scraped pages carry table whitespace; collapse it before display. */
function cleanDescription(value: string): string {
  return compactOutput(value.split('\n').map(line => line.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n'));
}
/** Model progress text is half blank lines; keep every non-empty line, drop the rest. */
function compactOutput(value: string): string {
  return value.replace(/\r\n?/g, '\n').split('\n').map(line => line.replace(/[ \t]+$/g, '')).filter(line => line.trim()).join('\n').trim();
}
function renderOverview(body: HTMLElement, t: TaskRecord): void {
  const events = taskData.get(t.id)?.events ?? [], flags = flagsFor(t, events);
  if (flags.length) body.append(flagCard(flags));
  else if (taskData.get(t.id)?.loaded) void scanFlagFile(t);
  const text = cleanDescription(t.description || '') || '暂无描述。';
  const long = text.length > 480 || text.split('\n').length > 20, expanded = expandedDescriptions.has(t.id);
  const toggle = long ? button(expanded ? '收起' : '展开全文', () => { if (expanded) expandedDescriptions.delete(t.id); else expandedDescriptions.add(t.id); renderDetail(); }, 'ghost') : null;
  if (toggle) toggle.setAttribute('aria-expanded', String(expanded));
  body.append(el('div', 'fw-custom-section-heading', el('h3', '', '题目描述'), el('div', 'fw-custom-actions', el('span', 'help', t.stage ? '当前阶段：' + t.stage : '尚未开始执行'), toggle)), el('div', 'fw-custom-description' + (long && !expanded ? ' fw-custom-description-clamped' : ''), text));
  if (t.sourceUrl) body.append(el('div', 'fw-custom-source', el('span', 'help', '来源'), safeLink(t.sourceUrl)));
  if (t.difficultyReason) body.append(el('p', 'help', '难度评估（未验证）：' + t.difficultyReason));
  if (t.resultSummary) body.append(el('div', 'fw-custom-result', el('h3', '', '执行摘要'), el('div', 'fw-custom-description fw-custom-result-text', compactOutput(t.resultSummary))));
  renderRemoteTargets(body, t);
  const download = button('重试 / 续传', e => busy(e.currentTarget as HTMLButtonElement, '正在排队…', async () => { await api(taskPath(t.id, '/download'), 'POST', {}); notify('附件下载已重新排队。'); await refreshTasks(); }), 'ghost', 'refresh'); download.disabled = ['downloading', 'running'].includes(t.status);
  const check = button('检查本地附件', e => busy(e.currentTarget as HTMLButtonElement, '正在检查…', async () => { const task = await api<TaskRecord>(taskPath(t.id, '/check-files'), 'POST', {}); const i = boot!.tasks.findIndex(x => x.id === task.id); if (i >= 0) boot!.tasks[i] = task; notify('本地附件检查已完成，请查看附件状态。'); renderStats(); renderTaskList(); renderDetail(); await loadTaskDetails(t.id); }), 'ghost'); check.disabled = ['downloading', 'running'].includes(t.status);
  body.append(el('div', 'fw-custom-section-heading fw-custom-section-gap', el('h3', '', '附件 · ' + t.attachments.length), t.attachments.length ? el('div', 'fw-custom-actions', download, check) : null));
  if (!t.attachments.length) body.append(el('p', 'help', '此题目没有附件。可直接运行或查看 Prompt。'));
  else body.append(el('p', 'help', '将文件以相同名称放入任务的 attachments 目录后检查；本地文件不等于远端完整性已验证。'));
  for (const a of t.attachments) {
    const p = el('progress', 'fw-custom-progress'); if (a.totalBytes > 0) { p.max = a.totalBytes; p.value = a.downloadedBytes; } else if (a.status !== 'downloading') { p.max = 1; p.value = a.status === 'completed' ? 1 : 0; } p.setAttribute('aria-label', a.fileName + ' 下载进度');
    body.append(el('div', 'fw-custom-attachment', el('div', 'fw-custom-attachment-name', icon('file'), el('strong', '', a.fileName), badge(a.status)), p, el('div', 'fw-custom-attachment-meta mono', bytes(a.downloadedBytes) + ' / ' + (a.totalBytes > 0 ? bytes(a.totalBytes) : '大小未知'), el('span', '', a.status === 'downloading' ? bytes(a.speedBps) + '/s · ' + a.connections + ' 连接' : '')), a.error ? el('p', 'field-error', a.error) : null));
  }
  body.append(el('dl', 'fw-custom-metadata fw-custom-section-gap', el('div', '', el('dt', '', '任务目录'), el('dd', 'mono', t.workspacePath || '创建目录后显示')), el('div', '', el('dt', '', '执行模型'), el('dd', '', boot?.models.find(m => m.id === t.modelId)?.name || '尚未选择')), el('div', '', el('dt', '', '费用记录'), el('dd', 'mono', '—'))));
}
function renderRemoteTargets(body: HTMLElement, t: TaskRecord): void {
  const urls = t.targetUrls ?? []; if (!urls.length) return;
  const pending = targetChecksPending.has(t.id), section = el('section', 'fw-custom-remote-targets fw-custom-section-gap'), error = el('p', 'field-error', targetCheckErrors.get(t.id) || '');
  section.setAttribute('aria-labelledby', 'remote-targets-' + t.id); error.setAttribute('role', 'alert');
  const check = button(pending ? '正在检查…' : '测试连通性', () => checkRemoteTargets(t.id), 'secondary', 'refresh'); check.id = 'check-targets-' + t.id; check.disabled = pending || ['queued', 'running', 'downloading'].includes(t.status); if (pending) check.setAttribute('aria-busy', 'true');
  const title = el('h3', '', '远程实例 · ' + urls.length); title.id = 'remote-targets-' + t.id;
  section.append(el('div', 'fw-custom-section-heading', title, check), el('p', 'help', '检查会发送有时限的 HTTP HEAD 请求；服务不支持时尝试 GET。收到 HTTP 响应表示可达，4xx / 5xx 仍会显示原始状态码；不代表题目已解出。'));
  const list = el('ul', 'fw-custom-target-list');
  for (const url of urls) {
    const result = (t.targetChecks ?? []).find(item => item.url === url), state = result ? result.reachable ? '可达' : '未连通' : '未检查', stateClass = result ? result.reachable ? 'success' : 'danger' : 'neutral';
    const meta = el('div', 'fw-custom-target-meta', el('span', 'status status-' + stateClass, state), result?.statusCode !== undefined ? el('span', 'mono', 'HTTP ' + result.statusCode) : null, result ? el('span', 'mono', result.latencyMs + ' ms') : null, result ? el('time', '', date(result.checkedAt)) : null);
    const item = el('li', 'fw-custom-target', safeLink(url), meta);
    if (result?.error) item.append(el('p', 'field-error', result.error));
    if (result?.redirectUrl) item.append(el('div', 'fw-custom-target-redirect', el('span', 'help', '重定向地址'), safeLink(result.redirectUrl)));
    list.append(item);
  }
  section.append(list, error, el('p', 'help fw-custom-target-agent-note', '先检查连通性，再点击上方“运行 Agent 测试”。Agent 会结合已保存的检查记录分析；进一步网络测试需要为此任务授权 Shell，并按配置调用模型。'));
  body.append(section);
}
async function checkRemoteTargets(id: string): Promise<void> {
  if (targetChecksPending.has(id)) return; targetChecksPending.add(id); targetCheckErrors.delete(id); renderDetail();
  try { await api(taskPath(id, '/check-targets'), 'POST', {}); notify('连通性检查已完成，请查看各地址的结果。'); await loadTaskDetails(id); }
  catch (error) { targetCheckErrors.set(id, errorText(error)); }
  finally { targetChecksPending.delete(id); if (selectedTaskId === id && page === 'tasks') renderDetail(); }
}
type ToolTrace = { name: string; startAt: string; endAt?: string; state: 'running' | 'ok' | 'error' };
type EventRow = { kind: 'event'; event: TaskEvent } | { kind: 'tools'; rows: ToolTrace[] };

/** Pair tool start/end events by name and order so one call renders as one line. */
function toolTrace(event: TaskEvent): { phase: 'start' | 'end'; name: string; error: boolean } | null {
  if (event.kind !== 'tool') return null;
  let match = /^开始工具[：:]\s*(.+)$/.exec(event.message);
  if (match) return { phase: 'start', name: match[1], error: false };
  match = /^工具结束[：:]\s*(.+)$/.exec(event.message);
  if (match) return { phase: 'end', name: match[1], error: false };
  match = /^工具返回错误[：:]\s*(.+)$/.exec(event.message);
  return match ? { phase: 'end', name: match[1], error: true } : null;
}
function eventRows(events: TaskEvent[]): EventRow[] {
  const rows: EventRow[] = [], pending = new Map<string, ToolTrace[]>();
  let group: ToolTrace[] = [];
  const flush = () => { if (group.length) rows.push({ kind: 'tools', rows: group }); group = []; pending.clear(); };
  for (const event of events) {
    const trace = toolTrace(event);
    if (!trace) { flush(); rows.push({ kind: 'event', event }); continue; }
    if (trace.phase === 'start') { const row: ToolTrace = { name: trace.name, startAt: event.createdAt, state: 'running' }; group.push(row); const queue = pending.get(trace.name) ?? []; queue.push(row); pending.set(trace.name, queue); continue; }
    const row = pending.get(trace.name)?.shift();
    if (row) { row.endAt = event.createdAt; row.state = trace.error ? 'error' : 'ok'; }
    else group.push({ name: trace.name, startAt: event.createdAt, endAt: event.createdAt, state: trace.error ? 'error' : 'ok' });
  }
  flush();
  return rows;
}
function clock(value: string): string { const d = new Date(value); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }); }
function toolLine(row: ToolTrace, active: boolean): HTMLElement {
  const state = row.state === 'error' ? '错误' : row.state === 'ok' ? '完成' : active ? '进行中' : '未记录结束';
  let spent = '';
  if (row.endAt) { const ms = new Date(row.endAt).getTime() - new Date(row.startAt).getTime(); if (Number.isFinite(ms) && ms >= 0) spent = ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'; }
  return el('li', 'fw-custom-tool-line' + (row.state === 'error' ? ' fw-custom-tool-line-error' : ''), el('time', 'mono', clock(row.startAt)), el('span', 'mono fw-custom-tool-name', row.name), el('span', 'fw-custom-tool-state', state), spent ? el('span', 'mono', spent) : null);
}
function renderEvents(body: HTMLElement, t: TaskRecord): void {
  const cache = taskData.get(t.id); if (!cache?.loaded) { body.append(empty('正在读取事件', '从本地记录加载执行过程。')); return; } if (cache.error) body.append(el('p', 'field-error', cache.error));
  if (!cache.events.length) { body.append(empty('尚无执行记录', '运行任务后，下载、模型与工具事件会显示在这里。', button('刷新记录', () => loadTaskDetails(t.id), 'secondary', 'refresh'))); return; }
  const summary = compactOutput(t.resultSummary || ''), active = t.status === 'running';
  if (summary && !(t.status === 'needs_input' && !t.error)) {
    const tail = (summary.length > 900 ? '…\n' : '') + summary.slice(-900);
    body.append(el('section', 'fw-custom-latest-output', el('div', 'fw-custom-section-heading', el('h3', '', '最新输出'), el('span', 'help', (active ? '截至上次执行 · ' : '') + '未验证')), el('pre', 'fw-custom-latest-text', tail)));
  }
  const list = el('ol', 'fw-custom-event-list'), kinds: Record<string, string> = { info: '信息', download: '下载', model: '模型', tool: '工具', error: '错误', result: '结果' };
  for (const row of eventRows(cache.events)) {
    if (row.kind === 'event') { const e = row.event; list.append(el('li', 'fw-custom-event fw-custom-event-' + e.kind, el('div', 'fw-custom-event-meta', el('time', 'mono', date(e.createdAt)), el('span', '', kinds[e.kind] || e.kind)), el('p', 'fw-custom-description', e.message))); continue; }
    const failures = row.rows.filter(r => r.state === 'error').length, item = el('li', 'fw-custom-event fw-custom-event-tool');
    if (row.rows.length <= 2) { const lines = el('ul', 'fw-custom-tool-lines'); for (const trace of row.rows) lines.append(toolLine(trace, active)); item.append(lines); }
    else {
      const last = row.rows[row.rows.length - 1], key = row.rows[0].startAt, group = el('details', 'fw-custom-tool-group');
      const heading = el('summary', 'fw-custom-tool-group-summary', el('span', '', '工具调用 · ' + row.rows.length + ' 次'), el('span', 'mono', '最近 ' + last.name), el('span', failures ? 'fw-custom-tool-state-error' : '', failures ? failures + ' 个错误' : row.rows.some(r => r.state === 'running') && active ? '进行中' : '已完成'));
      group.open = openToolGroups.has(key);
      group.addEventListener('toggle', () => { if (group.open) openToolGroups.add(key); else openToolGroups.delete(key); });
      const lines = el('ul', 'fw-custom-tool-lines'); for (const trace of row.rows) lines.append(toolLine(trace, active));
      group.append(heading, lines); item.append(group);
    }
    list.append(item);
  }
  const scroller = el('div', 'fw-custom-event-scroll'); scroller.append(list);
  scroller.addEventListener('scroll', () => { eventScroll.set(t.id, scroller.scrollTop); eventFollow.set(t.id, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 32); });
  body.append(scroller);
  if (eventFollow.get(t.id) !== false) scroller.scrollTop = scroller.scrollHeight;
  else scroller.scrollTop = Math.min(eventScroll.get(t.id) ?? 0, scroller.scrollHeight);
  requestAnimationFrame(() => { if (eventFollow.get(t.id) !== false) scroller.scrollTop = scroller.scrollHeight; });
}
function renderFiles(body: HTMLElement, t: TaskRecord): void {
  const cache = taskData.get(t.id); if (!cache?.loaded) { body.append(empty('正在读取文件', '正在检查题目的工作目录。')); return; } if (cache.error) body.append(el('p', 'field-error', cache.error));
  if (!cache.files.length) { body.append(empty('尚无文件', '附件下载或任务执行产生文件后，可在这里查看和下载。', button('刷新文件', () => loadTaskDetails(t.id), 'secondary', 'refresh'))); return; }
  const table = el('table', 'data-table'), head = el('thead', '', el('tr', '', el('th', '', '文件'), el('th', '', '大小'), el('th', '', '操作'))), tbody = el('tbody');
  for (const f of cache.files) { const view = button('查看', e => busy(e.currentTarget as HTMLButtonElement, '读取中…', async () => { previews.set(t.id, { path: f.path, text: await readFile(t.id, f.path, f.size) }); renderDetail(); }), 'ghost'); tbody.append(el('tr', '', el('td', 'mono fw-custom-file-name', f.path), el('td', 'mono', bytes(f.size)), el('td', '', el('div', 'fw-custom-actions', view, downloadLink(t.id, f.path))))); }
  table.append(head, tbody); body.append(el('div', 'table-wrap', table)); const p = previews.get(t.id);
  if (p) body.append(el('div', 'fw-custom-file-preview', el('div', 'fw-custom-section-heading', el('h3', 'mono', p.path), button('关闭预览', () => { previews.delete(t.id); renderDetail(); }, 'ghost')), el('pre', 'mono fw-custom-code', p.text)));
}
async function readFile(id: string, path: string, size?: number): Promise<string> {
  const max = 2 * 1024 * 1024; if (size && size > max) throw new Error('文件超过 2 MiB，请下载后用本地工具查看。'); const r = await fetch(fileUrl(id, path), { credentials: 'same-origin' });
  if (!r.ok) { const result = await r.json().catch(() => null); throw new Error(result?.error || '文件读取失败，请刷新文件列表后重试。'); } if (Number(r.headers.get('content-length')) > max) throw new Error('文件超过 2 MiB，请下载后用本地工具查看。');
  const blob = await r.blob(); if (blob.size > max) throw new Error('文件超过 2 MiB，请下载后用本地工具查看。'); const text = await blob.text(); return text.includes('\0') ? '此文件包含二进制内容，请下载后用本地工具查看。' : text;
}
function renderPrompt(body: HTMLElement, t: TaskRecord): void {
  const cache = prompts.get(t.id), role = select('prompt-role-' + t.id, roleNames, promptRoles.get(t.id) || cache?.role || 'primary');
  role.addEventListener('change', () => promptRoles.set(t.id, role.value as ModelRole));
  body.append(el('p', 'help', '按当前题目资料预览所选角色的指令模板。此操作不会调用模型；执行时按难度与路由选择模型。'), el('div', 'fw-custom-inline-form', field('执行角色', role), button('生成预览', e => busy(e.currentTarget as HTMLButtonElement, '正在生成…', async () => { const result = await api<{ prompt: string; modelId: string | null; role: ModelRole }>(taskPath(t.id, '/prompt'), 'POST', { role: role.value }); prompts.set(t.id, { text: result.prompt, role: result.role, modelId: result.modelId }); renderDetail(); }), 'secondary')));
  if (cache) body.append(el('p', 'help', '角色：' + roleNames[cache.role] + ' · 角色配置模型：' + (boot?.models.find(m => m.id === cache.modelId)?.name || (cache.modelId ? '已配置模型' : '尚未配置'))), el('pre', 'mono fw-custom-code', cache.text));
  else body.append(empty('尚未生成 Prompt 预览', '选择执行角色后，生成这道题目的完整任务指令。'));
}
function renderWriteup(body: HTMLElement, t: TaskRecord): void {
  const text = writeups.get(t.id), existing = taskData.get(t.id)?.files.find(f => f.path.replace(/\\/g, '/') === 'writeup.md');
  const generate = button('生成 WP', e => busy(e.currentTarget as HTMLButtonElement, '正在生成…', async () => { const result = await api<{ path: string }>(taskPath(t.id, '/writeup'), 'POST', {}); writeups.set(t.id, await readFile(t.id, result.path)); notify('WP 已根据现有记录生成。'); await loadTaskDetails(t.id); renderDetail(); }), 'secondary'); generate.disabled = t.status === 'running' || targetChecksPending.has(t.id);
  body.append(el('div', 'fw-custom-section-heading', el('h3', '', '研究记录 / Write-up'), generate), el('p', 'help', '根据已有文件与事件整理。未完成的任务也可生成记录；内容不代表已解出题目。'));
  if (text !== undefined) body.append(el('div', 'fw-custom-actions fw-custom-section-gap', downloadLink(t.id, 'writeup.md')), el('pre', 'fw-custom-writeup', text));
  else if (existing) body.append(empty('已有 WP 文件', '打开查看本地保存的研究记录。', button('查看 WP', e => busy(e.currentTarget as HTMLButtonElement, '读取中…', async () => { writeups.set(t.id, await readFile(t.id, existing.path, existing.size)); renderDetail(); }), 'secondary')));
  else body.append(empty('尚未生成 WP', '开始执行后可整理研究过程，也可先保存已有题目信息。'));
}
function openTaskDeletionDialog(id?: string): void {
  if (!boot || deletionRequestPending) return;
  const task = id ? boot.tasks.find(t => t.id === id) : undefined;
  if (id && (!task || taskDeletionBlockReason(task))) return;
  if (!id && (!boot.tasks.length || boot.tasks.some(t => !!taskDeletionBlockReason(t)))) return;
  const snapshot = (task ? [task] : boot.tasks).map(t => ({ id: t.id, title: t.title, workspacePath: t.workspacePath }));
  let remainingIds = snapshot.map(t => t.id), submitting = false, completed = false, deletedCount = 0;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null, openerId = opener?.id;
  modal?.remove(); const current = el('dialog', 'dialog'); modal = current; current.id = 'task-deletion-dialog'; current.setAttribute('aria-labelledby', 'task-deletion-title'); current.setAttribute('aria-describedby', 'task-deletion-scope task-deletion-consequences');
  const form = el('form', 'fw-custom-dialog-form'), title = el('h2', '', task ? '删除题目' : '清空题目'); title.id = 'task-deletion-title';
  const close = button('关闭', () => { if (!submitting) current.close(); }, 'ghost', 'close'); close.setAttribute('aria-label', '关闭删除确认');
  const cancel = button('取消', () => { if (!submitting) current.close(); }, 'secondary'); cancel.id = 'cancel-task-deletion';
  const submit = button(task ? '确认删除题目' : '确认清空题目', () => undefined, 'danger'); submit.type = 'submit'; submit.id = 'confirm-task-deletion';
  const scope = el('p', '', task ? '将删除以下题目：' : '全部 ' + snapshot.length + ' 道，包含筛选外题目。'); scope.id = 'task-deletion-scope';
  const consequences = el('p', 'help', '删除题目记录、事件和附件请求信息后不可撤销。默认保留本地题目文件。'); consequences.id = 'task-deletion-consequences';
  const details = el('div', 'fw-custom-deletion-content', scope);
  if (task) details.append(el('div', 'field', el('span', 'help', '题目名称'), el('strong', 'fw-custom-deletion-name', snapshot[0].title)), el('div', 'field', el('span', 'help', '本地题目目录'), el('p', 'help mono', snapshot[0].workspacePath || '未设置本地目录')));
  else details.append(el('p', 'help', '确认范围已固定。打开此窗口后新建或导入的题目会保留。'));
  details.append(consequences);
  const deleteFiles = checkbox('deleteTaskFiles', '同时删除本地题目文件（不可恢复）', false, task ? '勾选后删除上方题目目录及其中全部文件。' : '勾选后删除此次确认范围中每道题目的本地目录及其中全部文件。');
  const filesInput = deleteFiles.querySelector('input')!; details.append(deleteFiles);
  const confirmation = task ? null : input('clearTaskConfirmation', '', 'text', '输入“清空”');
  if (confirmation) { confirmation.autocomplete = 'off'; confirmation.spellcheck = false; confirmation.required = true; details.append(field('输入“清空”以确认', confirmation, '仅在确认文字完全一致后允许提交。')); }
  const blocked = el('p', 'help'); blocked.id = 'task-deletion-blocked'; blocked.setAttribute('role', 'status');
  const err = formError(); err.id = 'task-deletion-error';
  function blockedReason(): string {
    if (!remainingIds.length) return '此次确认范围中的题目记录已全部删除。';
    if (remainingIds.some(taskId => !taskExists(taskId))) return '确认范围中有题目已被其他窗口删除，请取消后重新打开确认。';
    return remainingIds.some(taskId => { const latest = boot?.tasks.find(t => t.id === taskId); return latest && !!taskDeletionBlockReason(latest); }) ? '有题目正在排队、运行、下载或检查，结束后可删除。' : '';
  }
  function update(): void {
    const reason = blockedReason(); blocked.textContent = reason; blocked.hidden = !reason;
    submit.disabled = submitting || !!reason || (!!confirmation && confirmation.value !== '清空');
    submit.textContent = submitting ? '正在删除…' : deletedCount && remainingIds.length ? '重试删除剩余 ' + remainingIds.length + ' 道' : task ? '确认删除题目' : '确认清空题目';
    close.disabled = cancel.disabled = filesInput.disabled = submitting; if (confirmation) confirmation.disabled = submitting;
    cancel.textContent = remainingIds.length ? '取消' : '关闭';
    if (submitting) { submit.setAttribute('aria-busy', 'true'); current.setAttribute('aria-busy', 'true'); } else { submit.removeAttribute('aria-busy'); current.removeAttribute('aria-busy'); }
  }
  async function removeTasks(): Promise<void> {
    if (submitting || submit.disabled) return;
    const requestedIds = [...remainingIds], deleteLocalFiles = filesInput.checked; submitting = deletionRequestPending = true; err.textContent = ''; updateTaskDeletionControls();
    let result: TaskDeletionResult | null = null;
    try {
      const response = await fetch(task ? taskPath(snapshot[0].id) : '/api/tasks/clear', { method: task ? 'DELETE' : 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(task ? { deleteFiles: deleteLocalFiles } : { taskIds: requestedIds, deleteFiles: deleteLocalFiles }) });
      result = await response.json().catch(() => null) as TaskDeletionResult | null;
      const deletedIds = Array.isArray(result?.deletedIds) ? [...new Set(result.deletedIds.filter(taskId => typeof taskId === 'string' && requestedIds.includes(taskId)))] : [];
      if (deletedIds.length) {
        const deleted = new Set(deletedIds); deletedCount += deletedIds.length; remainingIds = remainingIds.filter(taskId => !deleted.has(taskId)); ++tasksRefreshRequest;
        forgetTaskCaches(deletedIds); if (boot) applyTaskList(boot.tasks.filter(t => !deleted.has(t.id)));
        if (page === 'tasks') { renderStats(); renderTaskList(); renderDetail(); }
      }
      if (!response.ok || !result?.ok) {
        const message = result?.error || '删除请求未完成（' + response.status + '），请重试。';
        err.textContent = result?.partial || deletedIds.length ? '此次确认已删除 ' + deletedCount + ' 道，剩余 ' + remainingIds.length + ' 道未删除。' + message : message;
        try { await refreshTasks(); } catch { err.textContent += ' 目录同步未完成，请稍后刷新。'; }
        return;
      }
      if (remainingIds.length) throw new Error('服务未确认全部题目已删除，请检查目录后重试。');
      completed = true;
      try { await refreshTasks(); } catch { globalError.textContent = '题目已删除，目录同步未完成，请稍后刷新。'; }
    } catch (e) { err.textContent = errorText(e); }
    finally {
      submitting = deletionRequestPending = false; updateTaskDeletionControls();
      if (completed) { current.close(); notify('已删除 ' + deletedCount + ' 道题目' + (result?.filesDeleted ? '及本地文件。' : '，本地文件已保留。')); }
    }
  }
  updateDeletionDialog = update; confirmation?.addEventListener('input', update);
  form.addEventListener('submit', e => { e.preventDefault(); void removeTasks(); });
  current.addEventListener('cancel', e => { if (submitting) e.preventDefault(); });
  current.addEventListener('close', () => {
    current.remove(); if (modal === current) modal = null; if (updateDeletionDialog === update) updateDeletionDialog = null;
    const previous = openerId ? document.getElementById(openerId) : opener;
    const target = completed ? (selectedTaskId ? document.getElementById('task-row-' + selectedTaskId) : document.getElementById('new-task-button')) : previous;
    const available = target?.isConnected && !(target instanceof HTMLButtonElement && target.disabled) ? target : document.getElementById('task-catalog-title') || main;
    available.focus({ preventScroll: true });
  });
  form.append(el('header', 'fw-custom-dialog-header', title, close), details, blocked, err, el('footer', 'fw-custom-dialog-footer', cancel, submit));
  current.append(form); document.body.append(current); update(); current.showModal(); (confirmation || cancel).focus();
}
function openTaskDialog(): void {
  if (deletionRequestPending) return;
  modal?.remove(); modal = el('dialog', 'dialog'); modal.setAttribute('aria-labelledby', 'new-task-title'); const form = el('form', 'fw-custom-dialog-form'), err = formError();
  const title = input('title', '', 'text', '输入题目名称'); title.required = true; title.maxLength = 240;
  const description = el('textarea', 'textarea'); description.id = 'field-description'; description.name = 'description'; description.rows = 6; description.placeholder = '保留完整题面、目标与已知条件…';
  const source = input('sourceUrl', '', 'url', 'https://'), attachments = el('textarea', 'textarea mono'); attachments.name = 'attachments'; attachments.id = 'field-attachments'; attachments.rows = 3; attachments.placeholder = '每行粘贴一个附件下载 URL';
  const targets = el('textarea', 'textarea mono'); targets.name = 'targetUrls'; targets.id = 'field-targetUrls'; targets.rows = 3; targets.placeholder = 'https://实例地址:端口/\n每行填写一个 HTTP / HTTPS 远程目标';
  const targetField = field('远程目标 URL', targets, '每行一个，最多 16 个。填写题目提供的实例地址，创建后可手动检查连通性。', true), targetError = formError(); targetError.id = targets.id + '-error'; targetField.append(targetError); targets.setAttribute('aria-describedby', targets.id + '-help ' + targetError.id);
  targets.addEventListener('input', () => { targetError.textContent = ''; targets.removeAttribute('aria-invalid'); });
  const close = button('关闭', () => modal?.close(), 'ghost', 'close'); close.setAttribute('aria-label', '关闭新增任务');
  const submit = button('创建任务', () => undefined, 'primary', 'plus'); submit.type = 'submit'; const titleEl = el('h2', '', '新增任务'); titleEl.id = 'new-task-title';
  form.append(el('header', 'fw-custom-dialog-header', el('div', '', el('p', 'fw-custom-eyebrow', 'NEW TASK'), titleEl), close), el('div', 'form-grid', field('题目名称 *', title, undefined, true), field('题目描述', description, undefined, true), field('来源 URL', source, undefined, true), field('分类', select('category', categories, 'auto')), field('难度', select('difficulty', difficulties, 'unknown')), targetField, field('附件 URL', attachments, '每行一个 HTTP / HTTPS 下载链接。创建后自动排队下载。', true), checkbox('autoRun', '下载完成后自动开始解题', true, '需先配置常规模型。关闭时，题目将等待手动运行。'), checkbox('allowShell', '为此任务授权 Shell', false, '默认关闭。运行目录不是沙箱；授权后可按当前用户权限执行命令。Agent 进一步发送网络请求需要此授权。')), err, el('footer', 'fw-custom-dialog-footer', button('取消', () => modal?.close(), 'secondary'), submit));
  form.addEventListener('submit', e => { e.preventDefault(); if (!form.reportValidity()) return; void busy(submit, '正在创建…', async () => { const data = new FormData(form), urls = String(data.get('attachments') || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean); for (const url of urls) { let u: URL; try { u = new URL(url); } catch { throw new Error('附件 URL 无效：' + url); } if (!['http:', 'https:'].includes(u.protocol)) throw new Error('附件 URL 仅支持 HTTP 或 HTTPS。'); }
    let targetUrls: string[]; try { targetUrls = [...new Set(String(data.get('targetUrls') || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(value => { let url: URL; try { url = new URL(value); } catch { throw new Error('远程目标 URL 无效：' + value); } if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('远程目标仅支持不含账号密码的 HTTP / HTTPS URL。'); return url.href; }))]; if (targetUrls.length > 16) throw new Error('单个任务最多添加 16 个远程目标。'); } catch (error) { targetError.textContent = errorText(error); targets.setAttribute('aria-invalid', 'true'); targets.focus(); return; }
    const payload: TaskInput = { title: String(data.get('title')).trim(), description: String(data.get('description') || ''), sourceUrl: String(data.get('sourceUrl') || ''), category: data.get('category') as Category, difficulty: data.get('difficulty') as TaskInput['difficulty'], targetUrls, attachments: urls.map(url => ({ url })), autoRun: data.has('autoRun'), allowShell: data.has('allowShell') }; if (!payload.title) throw new Error('请输入题目名称。'); const result = await api<TaskRecord>('/api/tasks', 'POST', payload); selectedTaskId = result.id; selectedTab = 'overview'; boot!.tasks = [result, ...boot!.tasks.filter(t => t.id !== result.id)]; modal?.close(); if (page !== 'tasks') location.hash = 'tasks'; else { renderStats(); renderTaskList(); renderDetail(); void loadTaskDetails(result.id); } notify('题目已创建。'); }, err); });
  modal.append(form); const current = modal; modal.addEventListener('close', () => { current.remove(); if (modal === current) modal = null; }); document.body.append(modal); modal.showModal(); title.focus();
}

function renderModels(): void {
  if (selectedModelId && !boot!.models.some(m => m.id === selectedModelId)) selectedModelId = null;
  modelListEl = el('div', 'fw-custom-model-list'); modelEditorEl = el('section', 'panel fw-custom-model-editor');
  const pageHeading = heading('模型配置', 'CONFIGURATION / 02', '连接服务、选择模型，再分配执行角色。', button('新增模型', () => chooseModel(null), 'primary', 'plus')); pageHeading.classList.add('fw-custom-model-page-heading');
  const count = el('span', 'help mono'); count.id = 'model-config-count';
  content.append(pageHeading, el('div', 'fw-custom-editor-layout', el('section', 'panel fw-custom-model-directory', el('header', 'panel-header', sectionTitle('已保存模型'), count), modelListEl), modelEditorEl));
  renderModelList(); renderModelEditor();
}
function chooseModel(id: string | null): void { if (modelDirty && !window.confirm('当前模型配置尚未保存，是否放弃修改？')) return; selectedModelId = id; modelDirty = false; renderModelList(); renderModelEditor(); }
function renderModelList(): void {
  if (!modelListEl || !boot) return;
  const count = document.getElementById('model-config-count'); if (count) count.textContent = boot.models.length + ' 个';
  if (!boot.models.length) { modelListEl.replaceChildren(empty('还没有模型', '添加后，可在这里切换配置。', button('填写第一个模型', () => { chooseModel(null); document.getElementById('field-name')?.focus(); }, 'secondary', 'plus'))); return; }
  modelListEl.replaceChildren(...boot.models.map(m => { const b = button('', () => chooseModel(m.id), 'ghost'); b.className = 'fw-custom-model-row' + (selectedModelId === m.id ? ' fw-custom-selected' : ''); b.setAttribute('aria-pressed', String(selectedModelId === m.id)); b.append(el('div', 'fw-custom-task-row-top', el('strong', '', m.name), el('span', 'status status-' + (m.enabled ? 'success' : 'neutral'), m.enabled ? '已启用' : '已停用')), el('span', 'mono fw-custom-model-id', m.modelId), el('span', 'help', protocols[m.protocol]), el('div', 'fw-custom-model-capabilities', m.apiKeyConfigured ? '密钥已配置' : '未配置密钥', ' · ', m.supportsTools ? '工具调用' : '纯文本', ' · ', m.concurrency + ' 并发')); return b; }));
}
function renderModelEditor(): void {
  if (!modelEditorEl || !boot) return; const m = boot.models.find(v => v.id === selectedModelId); const form = el('form', 'fw-custom-model-form'), err = formError(); const dirty = el('span', 'help', m ? '已保存配置' : '新配置');
  const name = input('name', m?.name || '', 'text', '便于识别的显示名称'); name.required = true; name.maxLength = 120;
  const base = input('baseUrl', m?.baseUrl || '', 'url', '供应商或兼容网关的 API 地址'); base.required = true;
  const modelId = input('modelId', m?.modelId || '', 'text', '供应商提供的准确模型 ID'); modelId.required = true; modelId.maxLength = 250;
  const key = input('apiKey', '', 'password', m?.apiKeyConfigured ? '已配置；留空保留现有密钥' : '输入 API Key'); key.autocomplete = 'new-password'; key.spellcheck = false;
  const protocol = select('protocol', protocols, m?.protocol || 'openai-chat');
  const discoveryStatus = el('p', 'help', '填写 Base URL 和 API Key 后获取，也可直接填写 Model ID。'); discoveryStatus.id = 'model-discovery-status'; discoveryStatus.setAttribute('role', 'status');
  const discoveryError = formError(), discoveryResults = el('div', 'fw-custom-model-discovery-results'); discoveryResults.hidden = true;
  const modelSearch = input('modelSearch', '', 'search', '按 ID 或名称筛选'); modelSearch.removeAttribute('name'); modelSearch.autocomplete = 'off';
  const discoveredModel = select('discoveredModel', {}, ''); discoveredModel.removeAttribute('name');
  discoveryResults.append(field('筛选模型', modelSearch), field('可用模型', discoveredModel, '选择后填入上方 Model ID，保存后生效。'));
  let discoveredModels: ModelDiscoveryResult['models'] = [], discoveryTruncated = false, discoveryVersion = 0, discoveryAttempted = false, discoveryController: AbortController | undefined;
  const discoveryPayload = (): ModelDiscoveryInput => { const data = new FormData(form); return { modelConfigId: m?.id, protocol: protocol.value as ModelDiscoveryInput['protocol'], baseUrl: base.value.trim(), apiKey: key.value, clearApiKey: data.has('clearApiKey'), timeoutMs: Number(data.get('timeoutMs')) }; };
  const renderDiscoveredModels = (): void => {
    const filter = modelSearch.value.trim().toLowerCase(), filtered = discoveredModels.filter(item => !filter || (item.id + ' ' + item.name).toLowerCase().includes(filter));
    discoveredModel.replaceChildren(option('', filtered.length ? '选择模型并填入 Model ID' : '没有匹配的模型'), ...filtered.map(item => option(item.id, item.name && item.name !== item.id ? item.id + ' · ' + item.name : item.id, item.id === modelId.value)));
    discoveredModel.disabled = !filtered.length;
    discoveryStatus.textContent = '已获取 ' + discoveredModels.length + ' 个模型' + (filter ? '，匹配 ' + filtered.length + ' 个' : '') + '。' + (discoveryTruncated ? '列表已截断，未列出的 ID 可手动填写。' : '');
  };
  const fetchModels = button('获取模型列表', async () => {
    if (!base.reportValidity()) return;
    const timeout = form.elements.namedItem('timeoutMs'); if (timeout instanceof HTMLInputElement && !timeout.reportValidity()) return;
    discoveryController?.abort(); const controller = discoveryController = new AbortController(), version = ++discoveryVersion, payload = discoveryPayload(), signature = JSON.stringify(payload); discoveryAttempted = true;
    const current = () => version === discoveryVersion && form.isConnected && selectedModelId === (m?.id || null) && JSON.stringify(discoveryPayload()) === signature;
    fetchModels.disabled = true; fetchModels.setAttribute('aria-busy', 'true'); fetchModels.textContent = '正在获取…'; discoveryError.textContent = ''; discoveryStatus.textContent = '正在获取模型列表…'; discoveryResults.hidden = true;
    try {
      const result = await api<ModelDiscoveryResult>('/api/models/discover', 'POST', payload, controller.signal); if (!current()) return;
      discoveredModels = result.models; discoveryTruncated = !!result.truncated; modelSearch.value = '';
      if (discoveredModels.length) { renderDiscoveredModels(); discoveryResults.hidden = false; } else discoveryStatus.textContent = '接口未返回模型，可直接填写 Model ID。';
    } catch (error) { if (current()) { discoveryError.textContent = errorText(error); discoveryStatus.textContent = '获取未完成，可检查连接信息后重试，或直接填写 Model ID。'; } }
    finally { if (current()) { fetchModels.disabled = false; fetchModels.removeAttribute('aria-busy'); fetchModels.textContent = '获取模型列表'; } }
  }, 'secondary', 'refresh');
  fetchModels.setAttribute('aria-describedby', discoveryStatus.id);
  const modelIdField = field('Model ID *', modelId, undefined, true), modelIdControl = el('div', 'fw-custom-model-id-control'); modelIdField.insertBefore(modelIdControl, modelId); modelIdControl.append(modelId, fetchModels); modelIdField.append(discoveryStatus, discoveryError, discoveryResults);
  modelSearch.addEventListener('input', renderDiscoveredModels);
  discoveredModel.addEventListener('change', () => { if (!discoveredModel.value) return; modelId.value = discoveredModel.value; modelId.dispatchEvent(new Event('input', { bubbles: true })); modelId.dispatchEvent(new Event('change', { bubbles: true })); });
  modelId.addEventListener('input', () => { discoveredModel.value = modelId.value; });
  const contextWindow = numeric('contextWindow', m?.contextWindow ?? 128000, 1024, 10000000), catalog = modelContextField(form, modelId, base, protocol, contextWindow, m);
  const submit = button('保存模型', () => undefined, 'primary', 'check'); submit.type = 'submit';
  const headerActions = el('div', 'fw-custom-actions');
  if (m) { headerActions.append(button('复制配置', e => busy(e.currentTarget as HTMLButtonElement, '复制中…', async () => { const { id, createdAt, updatedAt, apiKeyConfigured, ...config } = m; const copy = await api<ModelConfig>('/api/models', 'POST', { ...config, name: m.name + '（副本）' }); boot!.models.unshift(copy); selectedModelId = copy.id; modelDirty = false; renderModelList(); renderModelEditor(); notify('模型配置已复制，请为副本填写密钥。'); }), 'ghost', 'copy'), button('删除', e => { if (!window.confirm('删除“' + m.name + '”？引用它的模型路由也将清空。')) return; return busy(e.currentTarget as HTMLButtonElement, '删除中…', async () => { await api(modelPath(m.id), 'DELETE'); boot!.models = boot!.models.filter(v => v.id !== m.id); selectedModelId = null; modelDirty = false; renderModelList(); renderModelEditor(); notify('模型配置已删除。'); }); }, 'danger')); }
  const enabled = checkbox('enabled', '启用此模型', m?.enabled ?? true); enabled.classList.add('fw-custom-model-enabled');
  const connectionGrid = el('div', 'form-grid', field('显示名称 *', name), field('API 协议', protocol), field('Base URL *', base, '填写供应商提供的基础地址。', true), field('API Key', key, '密钥保存在本地，页面不会回显。', true));
  if (m?.apiKeyConfigured) connectionGrid.append(checkbox('clearApiKey', '清除已保存的密钥', false, '勾选并保存后移除凭据；留空 API Key 会保留现有密钥。'));
  connectionGrid.append(modelIdField);
  const connectionSection = el('section', 'fw-custom-model-section', el('div', 'fw-custom-model-section-heading', el('h3', '', '连接信息'), el('p', 'help', '每个配置独立保存，可连接同一服务中的不同模型。')), connectionGrid);
  const limitsSection = el('section', 'fw-custom-model-section', el('div', 'fw-custom-model-section-heading', el('h3', '', '模型限制'), el('p', 'help', '上下文窗口可从目录获取，也可手动填写。')), el('div', 'form-grid', catalog.field, field('输出上限（token）', numeric('maxOutputTokens', m?.maxOutputTokens ?? 4096, 32, 1000000), '单次请求允许生成的最大长度。')));
  const advancedGrid = el('div', 'form-grid', field('并发请求数', numeric('concurrency', m?.concurrency ?? 1, 1, 16)), field('请求超时（ms）', numeric('timeoutMs', m?.timeoutMs ?? 120000, 1000, 600000)), field('标签', input('tags', m?.tags.join(', ') || '', 'text', '用逗号分隔'), undefined, true), checkbox('supportsTools', '支持工具调用', m?.supportsTools ?? true, '执行器调用工具前需开启；保存后可测试。'), checkbox('supportsVision', '支持视觉输入', m?.supportsVision ?? false));
  const priceIn = (m as (ModelConfig & { inputPricePerMillion?: number }) | undefined)?.inputPricePerMillion, priceOut = (m as (ModelConfig & { outputPricePerMillion?: number }) | undefined)?.outputPricePerMillion;
  advancedGrid.append(field('输入价格（USD / 百万 token）', numeric('inputPricePerMillion', priceIn ?? '', 0, undefined, 'any', false), '可选；留空表示未知。'), field('输出价格（USD / 百万 token）', numeric('outputPricePerMillion', priceOut ?? '', 0, undefined, 'any', false), '用于费用估计，请按供应商价格填写。'));
  const advanced = el('details', 'fw-custom-model-advanced', el('summary', '', el('span', 'fw-custom-model-advanced-title', '高级配置'), el('span', 'help', '并发、能力与费用')), el('div', 'fw-custom-model-advanced-body', advancedGrid));
  const routingLink = el('a', 'fw-custom-link', '打开模型路由'); routingLink.href = '#routing';
  const routingHelp = el('p', 'help', '主要执行：' + (boot.models.find(model => model.id === boot!.routing.primaryModelId)?.name || '尚未指定') + '。未指定时，唯一启用且支持工具调用的模型会自动关联；多个可执行模型需要手动选择。 ', routingLink); routingHelp.id = 'model-routing-help';
  const testResult = el('div', 'fw-custom-test-result'); testResult.setAttribute('aria-live', 'polite');
  const test = (tools: boolean) => button(tools ? '测试工具调用' : '测试连接', e => busy(e.currentTarget as HTMLButtonElement, '正在测试…', async () => { if (!m) return; const result = await api<ModelTestResult>(modelPath(m.id, '/test'), 'POST', { tools }); tests.set(m.id, result); renderTestResult(testResult, result); }, err), 'secondary');
  const connection = test(false), tools = test(true); connection.disabled = tools.disabled = !m; if (m && tests.has(m.id)) renderTestResult(testResult, tests.get(m.id)!); else testResult.append(el('span', 'help', '未验证'));
  form.append(el('header', 'panel-header fw-custom-model-editor-header', sectionTitle(m ? m.name : '新增模型', m ? '独立配置' : '填入连接信息即可开始'), el('div', 'fw-custom-model-header-actions', enabled, headerActions)), el('div', 'panel-body fw-custom-model-form-body', connectionSection, limitsSection, advanced, routingHelp, err), el('footer', 'fw-custom-model-save-bar', dirty, submit), el('section', 'fw-custom-test-section fw-custom-model-test-section', el('div', 'fw-custom-model-test-header', el('h3', '', '连接验证'), el('div', 'fw-custom-actions', connection, tools)), el('p', 'help', '向已保存的模型发送真实请求，会消耗少量 token。请先保存修改。'), testResult));
  form.addEventListener('invalid', event => { const target = event.target; if (target instanceof HTMLElement) { const details = target.closest('details'); if (details instanceof HTMLDetailsElement) details.open = true; } }, true);
  const initialModelFields = JSON.stringify([...new FormData(form).entries()]);
  const markModelDirty = (event: Event): void => {
    if (event.target === modelSearch || event.target === discoveredModel) return;
    modelDirty = JSON.stringify([...new FormData(form).entries()]) !== initialModelFields; dirty.textContent = modelDirty ? '有未保存的修改' : m ? '已保存配置' : '新配置'; connection.disabled = tools.disabled = !m || modelDirty;
    if (discoveryAttempted && event.target instanceof HTMLElement && ['protocol', 'baseUrl', 'apiKey', 'clearApiKey', 'timeoutMs'].includes(event.target.getAttribute('name') || '')) {
      discoveryVersion++; discoveryController?.abort(); discoveredModels = []; discoveryResults.hidden = true; discoveryError.textContent = ''; discoveryStatus.textContent = '连接信息已更改，请重新获取模型列表。'; fetchModels.disabled = false; fetchModels.removeAttribute('aria-busy'); fetchModels.textContent = '获取模型列表';
    }
  };
  form.addEventListener('input', markModelDirty); form.addEventListener('change', markModelDirty);
  form.addEventListener('submit', e => { e.preventDefault(); if (!form.reportValidity()) return; void busy(submit, '正在保存…', async () => { const d = new FormData(form); const payload: Omit<ModelInput, 'inputPricePerMillion' | 'outputPricePerMillion'> & { inputPricePerMillion?: number | null; outputPricePerMillion?: number | null } = { name: String(d.get('name')).trim(), protocol: d.get('protocol') as ModelInput['protocol'], baseUrl: String(d.get('baseUrl')).trim(), modelId: String(d.get('modelId')).trim(), apiKey: String(d.get('apiKey') || ''), clearApiKey: d.has('clearApiKey'), enabled: d.has('enabled'), concurrency: Number(d.get('concurrency')), timeoutMs: Number(d.get('timeoutMs')), contextWindow: Number(d.get('contextWindow')), maxOutputTokens: Number(d.get('maxOutputTokens')), supportsTools: d.has('supportsTools'), supportsVision: d.has('supportsVision'), tags: String(d.get('tags') || '').split(/[,，]/).map(t => t.trim()).filter(Boolean) };
    for (const price of ['inputPricePerMillion', 'outputPricePerMillion'] as const) { const value = String(d.get(price) || '').trim(); payload[price] = value ? Number(value) : null; }
    if (!payload.name || !payload.modelId) throw new Error('请填写显示名称与 Model ID。'); const previousPrimary = boot!.routing.primaryModelId, saved = await api<ModelConfig>(m ? modelPath(m.id) : '/api/models', m ? 'PATCH' : 'POST', payload); boot = await api<Bootstrap>('/api/bootstrap'); selectedModelId = saved.id; modelDirty = false; renderModelList(); renderModelEditor(); notify(boot.routing.primaryModelId === saved.id ? previousPrimary === saved.id ? '模型配置已保存，当前用于主要执行。' : '模型配置已保存，已设为主要执行模型。' : boot.routing.primaryModelId ? '模型配置已保存，可在模型路由中调整主要执行模型。' : '模型配置已保存，请到模型路由选择主要执行模型。'); }, err); });
  modelEditorEl.replaceChildren(form);
  catalog.start();
}
function modelContextField(form: HTMLFormElement, modelId: HTMLInputElement, base: HTMLInputElement, protocol: HTMLSelectElement, context: HTMLInputElement, saved?: ModelConfig): { field: HTMLElement; start: () => void } {
  const status = el('p', 'help', saved ? '当前为已保存值；models.dev 查询只显示建议。' : '当前默认值未验证；填写 Model ID 后查询 models.dev。'); status.id = 'model-catalog-status'; status.setAttribute('role', 'status');
  const control = field('上下文窗口（token）', context, '可随时手动修改；目录数据来自 models.dev。'), actions = el('div', 'fw-custom-actions fw-custom-model-catalog-actions');
  let version = 0, contextRevision = 0, lastContextValue = context.value, trackedId = modelId.value.trim(), autoForCurrentId = !saved, applying = false, loading = false;
  let timer: ReturnType<typeof setTimeout> | undefined, controller: AbortController | undefined, suggestion: ModelCatalogLookupResult | undefined;
  type Lookup = { key: string; version: number; revision: number; auto: boolean; payload: { modelId: string; baseUrl: string; protocol: string } };
  let lookup: Lookup | undefined;
  const payload = () => ({ modelId: modelId.value.trim(), baseUrl: base.value.trim(), protocol: protocol.value });
  const isCurrent = (request: Lookup) => request.version === version && form.isConnected && JSON.stringify(payload()) === request.key;
  const validSuggestion = () => suggestion?.status === 'matched' && Number.isInteger(suggestion.contextWindow) && suggestion.contextWindow! >= Number(context.min) && suggestion.contextWindow! <= Number(context.max);
  const showSuggestion = (note: string): void => {
    if (!suggestion || !validSuggestion()) return;
    const provider = suggestion.providerName || suggestion.providerId, model = suggestion.modelId || modelId.value.trim();
    status.textContent = 'models.dev · ' + (provider ? provider + ' / ' : '') + model + '：' + suggestion.contextWindow!.toLocaleString('zh-CN') + ' token' + (suggestion.stale ? '（缓存）' : '') + '。' + note;
    apply.hidden = false; apply.disabled = context.value === String(suggestion.contextWindow);
  };
  const applySuggestion = (automatic: boolean): void => {
    if (!validSuggestion()) return;
    const value = String(suggestion!.contextWindow);
    if (context.value !== value) { applying = true; context.value = value; lastContextValue = value; context.dispatchEvent(new Event('input', { bubbles: true })); applying = false; showSuggestion(automatic ? '已自动填入，保存后生效。' : '已采用目录值，保存后生效。'); }
    else showSuggestion('与当前值一致。');
  };
  const apply = button('采用目录值', () => { autoForCurrentId = true; applySuggestion(false); }, 'secondary'); apply.id = 'model-catalog-apply'; apply.hidden = true; apply.setAttribute('aria-describedby', status.id);
  const refresh = button('刷新目录', () => schedule(true, true, false), 'ghost', 'refresh'); refresh.id = 'model-catalog-refresh'; refresh.disabled = !modelId.value.trim(); refresh.setAttribute('aria-describedby', status.id);
  const requestCatalog = async (request: Lookup): Promise<void> => {
    if (!isCurrent(request)) return;
    timer = undefined; controller = new AbortController(); const signal = controller.signal; loading = true; refresh.disabled = true; refresh.setAttribute('aria-busy', 'true'); refresh.textContent = '查询中…'; status.textContent = '正在查询 models.dev 上下文目录…';
    try {
      const result = await api<ModelCatalogLookupResult>('/api/model-catalog/lookup', 'POST', request.payload, signal); if (!isCurrent(request)) return;
      suggestion = result;
      if (validSuggestion()) {
        if (request.auto && autoForCurrentId && contextRevision === request.revision) applySuggestion(true);
        else showSuggestion(context.value === String(result.contextWindow) ? '与当前值一致。' : '已保留当前值，可采用目录值。');
      } else { apply.hidden = true; status.textContent = 'models.dev：' + (result.message || '未找到明确的上下文数据。') + ' 当前值已保留，可手动修改。'; }
    } catch (error) { if (isCurrent(request)) { suggestion = undefined; apply.hidden = true; status.textContent = 'models.dev 查询未完成，当前值已保留；可手动修改或刷新目录。'; } }
    finally { if (isCurrent(request)) { loading = false; refresh.disabled = false; refresh.removeAttribute('aria-busy'); refresh.textContent = '刷新目录'; } }
  };
  function schedule(immediate = false, force = false, automatic?: boolean): void {
    const query = payload(), key = JSON.stringify(query);
    if (query.modelId !== trackedId) { trackedId = query.modelId; autoForCurrentId = true; }
    if (!force && lookup?.key === key) { if (timer && immediate) { clearTimeout(timer); timer = undefined; void requestCatalog(lookup); } return; }
    if (timer) clearTimeout(timer); timer = undefined; controller?.abort(); version++; loading = false; suggestion = undefined; apply.hidden = true; refresh.removeAttribute('aria-busy'); refresh.textContent = '刷新目录'; refresh.disabled = !query.modelId;
    lookup = { key, version, revision: contextRevision, auto: automatic ?? autoForCurrentId, payload: query };
    if (!query.modelId) { status.textContent = '填写 Model ID 后查询 models.dev；当前上下文值可手动修改。'; return; }
    status.textContent = '即将查询 models.dev 上下文目录…';
    if (immediate) void requestCatalog(lookup); else { const request = lookup; timer = setTimeout(() => { void requestCatalog(request); }, 450); }
  }
  const trackContextEdit = (): void => {
    if (applying || context.value === lastContextValue) return; lastContextValue = context.value; contextRevision++; autoForCurrentId = false;
    if (suggestion && validSuggestion()) showSuggestion('已保留手动输入，可采用目录值。'); else if (loading) status.textContent = '正在查询 models.dev；将保留手动填写的上下文值。';
  };
  context.addEventListener('input', trackContextEdit); context.addEventListener('change', trackContextEdit);
  for (const input of [modelId, base, protocol]) { input.addEventListener('input', () => schedule(false)); input.addEventListener('change', () => schedule(true)); }
  actions.append(apply, refresh); control.append(status, actions);
  return { field: control, start: () => { if (modelId.value.trim()) schedule(true); } };
}
function renderTestResult(target: HTMLElement, result: ModelTestResult): void { target.replaceChildren(el('span', 'status status-' + (result.ok ? 'success' : 'danger'), result.ok ? '测试通过' : '测试失败'), el('span', 'mono', result.latencyMs + ' ms'), el('p', '', result.message)); if (result.toolCalling !== undefined) target.append(el('p', 'help', '工具调用：' + (result.toolCalling ? '已验证' : '未通过验证'))); }

function renderRouting(): void {
  const r = boot!.routing, form = el('form', 'panel fw-custom-routing-form'), err = formError(), status = el('span', 'help', '配置作用于后续执行');
  const notes: Record<ModelRole, string> = { triage: '识别题型与难度，整理执行所需的初始信息。', primary: '承担主要分析任务，并在授权范围内使用工具。', escalation: '常规执行未完成时，供执行器按策略升级。', writeup: '整理已有记录与产出，生成可复查的 WP。' };
  const roleFields = el('div', 'fw-custom-route-rows');
  roles.forEach((role, index) => {
    const current = r[(role + 'ModelId') as keyof RoutingConfig] as string | null, s = select(role + 'ModelId', { '': '未分配模型' }, '');
    for (const m of boot!.models) { const o = option(m.id, m.name + ' · ' + m.modelId + (m.enabled ? '' : '（已停用）'), m.id === current); o.disabled = !m.enabled && m.id !== current; s.append(o); } s.value = current || '';
    const label = el('label', '', roleNames[role]); label.htmlFor = s.id;
    roleFields.append(el('div', 'fw-custom-route-row', el('span', 'fw-custom-route-step mono', String(index + 1).padStart(2, '0')), el('div', 'fw-custom-route-description', label, el('p', 'help', notes[role])), el('div', 'field', s)));
  });
  const submit = button('保存路由', () => undefined, 'primary', 'check'); submit.type = 'submit';
  const limits = el('div', 'form-grid', checkbox('autoEscalate', '允许自动升级', r.autoEscalate, '常规执行未完成时，允许执行器使用升级模型。'), field('最大尝试次数', numeric('maxAttempts', r.maxAttempts, 1, 5), '限制单任务的模型执行轮次。'), field('执行时间上限（秒）', numeric('maxTaskSeconds', r.maxTaskSeconds, 30, 86400)), field('费用上限（USD）', numeric('maxTaskCostUsd', r.maxTaskCostUsd, 0.01, 10000, '0.01'), '按已填价格估计 OMP 执行费用，可能超出在途请求；分诊和 WP 请求另计。', true));
  form.append(el('header', 'panel-header', sectionTitle('角色分配', '四个角色可以复用同一模型，也可以分别配置。')), roleFields, el('section', 'panel-body fw-custom-route-limits', sectionTitle('升级与执行限制'), limits, err, el('div', 'fw-custom-form-footer', status, submit)));
  form.addEventListener('input', () => { status.textContent = '有未保存的修改'; }); form.addEventListener('change', () => { status.textContent = '有未保存的修改'; });
  form.addEventListener('submit', e => { e.preventDefault(); if (!form.reportValidity()) return; void busy(submit, '正在保存…', async () => { const d = new FormData(form), payload: Partial<RoutingConfig> = { autoEscalate: d.has('autoEscalate'), maxAttempts: Number(d.get('maxAttempts')), maxTaskSeconds: Number(d.get('maxTaskSeconds')), maxTaskCostUsd: Number(d.get('maxTaskCostUsd')) }; for (const role of roles) (payload as Record<string, unknown>)[role + 'ModelId'] = String(d.get(role + 'ModelId') || '') || null; boot!.routing = await api<RoutingConfig>('/api/routing', 'PUT', payload); status.textContent = '路由已保存'; notify('模型路由已保存。'); }, err); });
  const aside = el('aside', 'fw-custom-page-notes', el('p', 'fw-custom-eyebrow', 'EXECUTION POLICY'), el('h2', '', '按角色组织执行'), el('p', '', '任务保留独立的题目目录、事件和文件。角色路由决定下一次执行所使用的模型。'), el('hr'), el('h3', '', '先配置，再运行'), el('p', 'help', '模型未分配、凭据缺失或运行环境不可用时，任务会等待补充配置。'), el('h3', '', '费用是估计值'), el('p', 'help', '请在模型中填写输入与输出价格。供应商计费、上下文缓存及工具费用可能存在差异。'), button('管理模型', () => { location.hash = 'models'; }, 'secondary', 'arrow'));
  content.append(heading('模型路由', 'EXECUTION / 03', '把合适的模型分配到执行流程，并设置任务边界。'), el('div', 'fw-custom-settings-layout', form, aside));
}
function renderSettings(): void {
  const s = boot!.settings, form = el('form', 'panel'), err = formError(), status = el('span', 'help', '配置仅保存在本机');
  const workspace = input('workspaceRoot', s.workspaceRoot, 'text', '本地任务文件根目录'); workspace.required = true; const omp = input('ompPath', s.ompPath, 'text', 'omp 可执行文件路径，或 PATH 中的命令'); omp.required = true;
  const submit = button('保存设置', () => undefined, 'primary', 'check'); submit.type = 'submit';
  form.append(el('header', 'panel-header', sectionTitle('文件与运行环境', '创建新任务时使用保存的目录设置。')), el('div', 'panel-body', el('div', 'form-grid', field('下载与任务根目录 *', workspace, '每道题目在此目录下建立独立子目录。运行目录不是安全沙箱。', true), field('同时下载的任务数', numeric('maxConcurrentDownloads', s.maxConcurrentDownloads, 1, 12)), field('单附件连接数', numeric('downloadConnections', s.downloadConnections, 1, 8)), field('omp 路径', omp, '填写 omp 或完整路径。保存后可检查下方环境状态。', true)), err, el('div', 'fw-custom-form-footer', status, submit)));
  form.addEventListener('input', () => { status.textContent = '有未保存的修改'; });
  form.addEventListener('submit', e => { e.preventDefault(); if (!form.reportValidity()) return; void busy(submit, '正在保存…', async () => { const d = new FormData(form), payload: Partial<Settings> = { workspaceRoot: String(d.get('workspaceRoot')).trim(), maxConcurrentDownloads: Number(d.get('maxConcurrentDownloads')), downloadConnections: Number(d.get('downloadConnections')), ompPath: String(d.get('ompPath')).trim() }; boot!.settings = await api<Settings>('/api/settings', 'PUT', payload); status.textContent = '设置已保存'; notify('本地设置已保存。'); await refreshHealth(); }, err); });
  const environment = el('section', 'panel fw-custom-section-gap');
  const renderEnvironment = () => {
    const h = boot!.health;
    const details = el('dl', 'fw-custom-metadata',
      el('div', '', el('dt', '', '工作台版本'), el('dd', 'mono', h.version)),
      el('div', '', el('dt', '', 'Bun'), el('dd', 'mono', h.bunVersion)),
      el('div', '', el('dt', '', 'omp'), el('dd', '', h.omp.available ? '可用' + (h.omp.version ? ' · ' + h.omp.version : '') : '未找到，请检查路径')),
      el('div', '', el('dt', '', '附件下载'), el('dd', '', '使用内置下载器')));
    environment.replaceChildren(el('header', 'panel-header', sectionTitle('环境状态'), button('重新检查', e => busy(e.currentTarget as HTMLButtonElement, '检查中…', async () => { await refreshHealth(); renderEnvironment(); }), 'ghost', 'refresh')), el('div', 'panel-body', details));
  }; renderEnvironment();
  const pairing = el('section', 'panel'), pairingBody = el('div', 'panel-body'), pairingError = formError();
  const readPairing = button('读取配对信息', e => busy(e.currentTarget as HTMLButtonElement, '读取中…', async () => {
    const p = await api<{ token: string; endpoint: string }>('/api/pairing');
    const address = new URL(p.endpoint).origin;
    const endpoint = input('pairing-endpoint', address); endpoint.readOnly = true;
    const token = input('pairing-token', p.token, 'password'); token.readOnly = true; token.autocomplete = 'off';
    const show = button('显示 Token', () => { const visible = token.type === 'password'; token.type = visible ? 'text' : 'password'; show.textContent = visible ? '隐藏 Token' : '显示 Token'; }, 'ghost');
    const copyAddress = button('复制地址', event => busy(event.currentTarget as HTMLButtonElement, '复制中…', async () => { await copyText(address); notify('地址已复制，请粘贴到扩展的“工作台地址”。'); }), 'secondary', 'copy');
    const copyToken = button('复制 Token', event => busy(event.currentTarget as HTMLButtonElement, '复制中…', async () => { await copyText(p.token); notify('Token 已复制，请粘贴到扩展的“配对码”。'); }), 'secondary', 'copy');
    pairingBody.replaceChildren(el('p', 'help', '将地址和 Token 分别粘贴到浏览器扩展的对应输入框。Token 可提交新任务，请妥善保存。'), field('工作台地址', endpoint), field('配对 Token', token), el('div', 'fw-custom-actions', copyAddress, copyToken, show), pairingError);
  }), 'secondary', 'copy');
  pairingBody.append(el('p', 'help', '读取工作台地址和 Token，然后分别复制到浏览器扩展设置。'), readPairing, pairingError); pairing.append(el('header', 'panel-header', sectionTitle('浏览器扩展配对')), pairingBody);
  const notes = el('aside', 'fw-custom-page-notes', el('p', 'fw-custom-eyebrow', 'LOCAL WORKSPACE'), el('h2', '', '本地文件与授权'), el('p', '', '附件和研究产出保留在你指定的任务目录中。'), el('hr'), el('h3', '', 'Shell 默认关闭'), el('p', 'help', '可在单任务详情中授权。运行目录提供文件组织功能，不隔离命令或系统权限。'), el('h3', '', '附件不自动执行'), el('p', 'help', '下载完成后可查看文件、选择开始任务；请确认题面与附件来源。'));
  content.append(heading('工作台设置', 'PREFERENCES / 04', '管理本地目录、下载连接与浏览器扩展配对。'), el('div', 'fw-custom-settings-layout', el('div', 'fw-custom-settings-main', form, environment, el('div', 'fw-custom-section-gap', pairing)), notes));
}
async function copyText(text: string): Promise<void> { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; } const a = el('textarea', 'fw-custom-copy-buffer'); a.value = text; document.body.append(a); a.select(); const copied = document.execCommand('copy'); a.remove(); if (!copied) throw new Error('浏览器未允许复制，请手动复制端点与 Token。'); }
async function refreshHealth(): Promise<void> { if (!boot) return; boot.health = await api<Bootstrap['health']>('/api/health'); updateHealth(); }
async function refreshTasks(): Promise<void> { if (!boot) return; boot.tasks = await api<TaskRecord[]>('/api/tasks'); if (page === 'tasks') { renderStats(); renderTaskList(); if (selectedTaskId) await loadTaskDetails(selectedTaskId); else renderDetail(); } }
async function refreshAll(): Promise<void> { if (!boot) return; const latest = await api<Bootstrap>('/api/bootstrap'); boot = latest; updateHealth(); if (page === 'tasks') { renderStats(); renderTaskList(); if (selectedTaskId) await loadTaskDetails(selectedTaskId); } if (page === 'models') renderModelList(); }
function liveUpdates(): void {
  if ('EventSource' in window) {
    const events = new EventSource('/api/events'); events.onopen = () => { connected = true; updateConnection(); globalError.textContent = ''; void refreshAll().catch(e => { globalError.textContent = errorText(e); }); }; events.onerror = () => { connected = false; updateConnection(); };
    events.addEventListener('update', () => { if (refreshTimer) return; refreshTimer = setTimeout(() => { refreshTimer = undefined; void refreshAll().catch(e => { globalError.textContent = errorText(e); }); }, 400); });
    window.addEventListener('pagehide', () => events.close(), { once: true });
  }
  setInterval(() => { if (!connected && document.visibilityState === 'visible') void refreshAll().catch(e => { globalError.textContent = errorText(e); }); }, 8000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refreshAll().catch(e => { globalError.textContent = errorText(e); }); });
}
async function start(): Promise<void> {
  shell(); window.addEventListener('hashchange', navigate);
  try { boot = await api<Bootstrap>('/api/bootstrap'); updateHealth(); navigate(); liveUpdates(); updateConnection(); }
  catch (e) { globalError.textContent = errorText(e); content.replaceChildren(heading('工作台暂不可用', 'LOCAL SERVICE', '无法读取本地数据。请确认服务已启动，然后重试。'), empty('连接未完成', '不会用演示数据替代你的任务与配置。', button('重新连接', () => { location.reload(); }, 'primary', 'refresh'))); }
}
void start();
