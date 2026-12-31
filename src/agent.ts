import { mkdir, readdir, lstat, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AgentHost, Artifact, ResolvedModel, TaskRecord } from './types';
import { buildTaskPrompt, EXECUTION_SYSTEM_PROMPT } from './prompts';
import { renderLocalWriteup, saveWriteup } from './writeup';
import { withModelSlot } from './models';

type RunContext = { controller: AbortController; process?: ReturnType<typeof Bun.spawn>; secrets: string[]; deadline: number; cancelled: boolean };
type RpcOutcome = { text: string; error?: string; needsInput: boolean };
const API_NAMES = { 'openai-chat': 'openai-completions', 'openai-responses': 'openai-responses', gemini: 'google-generative-ai', anthropic: 'anthropic-messages' } as const;
const OMITTED_NAMES = new Set(['node_modules', 'auth.json', 'models.yml', 'models.json', 'secrets.json', 'config.yml']);
const CRYPTO_TARGET = /\b(?:cryptanalysis|cryptographic\s+attack|rsa\s+(?:attack|factor|decrypt)|(?:break|crack)\s+(?:rsa|aes|sha|encryption)|discrete\s+logarithm|ecdlp|ecdh\s+attack|key\s+recovery)\b|(?:密码分析|破解(?:密码算法|加密算法|RSA|AES)|恢复私钥|求解离散对数|攻击椭圆曲线)/i;

function withoutReasoning(value: string): string {
  return value.replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '[已省略推理内容]')
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/gi, '[已省略推理内容]');
}
function redact(value: unknown, secrets: string[] = []): string {
  let result = withoutReasoning(typeof value === 'string' ? value : String(value ?? ''));
  for (const secret of secrets) if (secret) result = result.split(secret).join('[已隐藏]');
  return result.replace(/((?:authorization|api[_ -]?key|access[_ -]?token)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi, '$1[已隐藏]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [已隐藏]');
}
function assistantText(message: any): string {
  if (!message || message.role !== 'assistant') return '';
  if (typeof message.content === 'string') return withoutReasoning(message.content);
  return (Array.isArray(message.content) ? message.content : []).filter((block: any) => block.type === 'text' && typeof block.text === 'string').map((block: any) => withoutReasoning(block.text)).join('\n');
}
function bounded(value: number, fallback: number, min: number, max: number): number { return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback; }
function aborted(signal: AbortSignal): void { if (signal.aborted) throw new Error('任务已取消或超过时间限制。'); }
function nonSecretEnvironment(): Record<string, string> {
  const allowed = ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'PROGRAMDATA', 'LANG', 'LC_ALL'];
  return Object.fromEntries(allowed.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]!]));
}

/** Never traverse symlinks, hidden configuration or partial download files. */
export async function listArtifacts(workspacePath: string): Promise<Artifact[]> {
  const root = resolve(workspacePath);
  let canonicalRoot: string;
  try { canonicalRoot = await realpath(root); } catch { return []; }
  const artifacts: Artifact[] = [];
  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > 8 || artifacts.length >= 2000) return;
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const relativePath = relative(root, join(directory, entry.name)).split(sep).join('/');
      const isTaskContent = /^(?:attachments|work|artifacts)\//.test(relativePath);
      if (entry.name.startsWith('.') || OMITTED_NAMES.has(entry.name.toLowerCase()) || /\.(?:part|tmp|resume)$/i.test(entry.name) || (!isTaskContent && /\.(?:sqlite|db)(?:-wal|-shm)?$/i.test(entry.name))) continue;
      const target = join(directory, entry.name);
      const info = await lstat(target);
      if (info.isSymbolicLink()) continue;
      const canonical = await realpath(target);
      const rel = relative(canonicalRoot, canonical);
      if (rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) continue;
      if (info.isDirectory()) await visit(target, depth + 1);
      else if (info.isFile()) artifacts.push({ path: relative(root, target).split(sep).join('/'), size: info.size, updatedAt: info.mtime.toISOString() });
      if (artifacts.length >= 2000) break;
    }
  }
  await visit(root, 0);
  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}

export class AgentRunner {
  private readonly active = new Map<string, RunContext>();
  private readonly writing = new Set<string>();
  constructor(private readonly host: AgentHost, private readonly runtime: { spawn?: (command: string[], options: any) => ReturnType<typeof Bun.spawn> } = {}) {}

  cancel(taskId: string): void {
    const ctx = this.active.get(taskId);
    if (!ctx) return;
    ctx.cancelled = true;
    ctx.controller.abort();
    try { if (ctx.process?.stdin && typeof ctx.process.stdin !== 'number') { ctx.process.stdin.write(JSON.stringify({ id: 'cancel', type: 'abort' }) + '\n'); ctx.process.stdin.flush(); } } catch {}
    try { ctx.process?.kill(); } catch {}
    this.host.updateTask(taskId, { status: 'cancelled', stage: '执行已取消', error: undefined });
    this.host.addEvent(taskId, 'info', '用户取消了执行。已保存现有文件。');
  }

  async run(taskId: string, options: { allowShell?: boolean } = {}): Promise<void> {
    if (this.active.has(taskId)) throw new Error('该任务正在执行。');
    let task = this.host.getTask(taskId);
    if (!task) throw new Error('任务不存在。');
    if (task.attachments.some(file => file.status !== 'completed')) {
      this.host.updateTask(taskId, { status: 'needs_input', stage: '请先完成附件下载', error: '有附件未下载完成。' }); return;
    }
    if (task.category === 'crypto' || CRYPTO_TARGET.test(task.title + '\n' + task.description)) {
      this.host.updateTask(taskId, { status: 'needs_input', stage: '该目标不受支持', error: '本工作台不执行密码分析或针对密码保护及其数学基础的攻击。' });
      this.host.addEvent(taskId, 'info', '检测到密码分析目标，未启动模型或执行工具。'); return;
    }
    const routing = this.host.getRouting();
    const timeoutMs = bounded(routing.maxTaskSeconds, 900, 10, 86_400) * 1000;
    const ctx: RunContext = { controller: new AbortController(), secrets: [], deadline: Date.now() + timeoutMs, cancelled: false };
    this.active.set(taskId, ctx);
    const timer = setTimeout(() => { ctx.controller.abort(); try { ctx.process?.kill(); } catch {} }, timeoutMs);
    task = this.host.updateTask(taskId, { status: 'running', stage: '准备执行', allowShell: options.allowShell ?? task.allowShell, error: undefined });
    try {
      await mkdir(join(task.workspacePath, 'work'), { recursive: true });
      await mkdir(join(task.workspacePath, 'artifacts'), { recursive: true });
      if (routing.triageModelId) {
        this.host.updateTask(taskId, { stage: '估计分类与难度' });
        try {
          const model = await this.host.resolveModel(routing.triageModelId); ctx.secrets.push(model.apiKey);
          this.host.addEvent(taskId, 'model', '初步分析：' + model.name);
          const response = await this.host.requestModel(model, { system: EXECUTION_SYSTEM_PROMPT, prompt: buildTaskPrompt(task, 'triage'), maxOutputTokens: 350, signal: ctx.controller.signal });
          const json = response.text.match(/\{[\s\S]*\}/)?.[0];
          if (json) {
            const estimate = JSON.parse(json);
            const patch: Partial<TaskRecord> = {};
            if (['easy', 'medium', 'hard'].includes(estimate.difficulty)) patch.difficulty = estimate.difficulty;
            if (typeof estimate.reason === 'string') patch.difficultyReason = redact(estimate.reason, ctx.secrets).slice(0, 500);
            if (task.category === 'auto' && ['web', 'pwn', 'reverse', 'forensics', 'misc', 'crypto'].includes(estimate.category)) patch.category = estimate.category;
            task = this.host.updateTask(taskId, patch);
          }
        } catch {
          aborted(ctx.controller.signal);
          this.host.addEvent(taskId, 'info', '初步分析未返回可用分类；保留当前分类与难度继续。');
        }
        if (task.category === 'crypto') {
          this.host.updateTask(taskId, { status: 'needs_input', stage: '该目标不受支持', error: '分类结果涉及密码分析，执行已停止。' }); return;
        }
      }
      aborted(ctx.controller.signal);
      const primaryId = task.difficulty === 'hard' && routing.escalationModelId ? routing.escalationModelId : routing.primaryModelId;
      if (!primaryId) {
        this.host.updateTask(taskId, { status: 'needs_input', stage: '等待选择执行模型', error: '请在模型路由中配置主要执行模型。' });
        this.host.addEvent(taskId, 'info', '缺少主要执行模型，未启动 omp。'); return;
      }
      const candidates = [primaryId];
      if (routing.autoEscalate && routing.escalationModelId && routing.escalationModelId !== primaryId && routing.maxAttempts > 1) candidates.push(routing.escalationModelId);
      let outcome: RpcOutcome | undefined;
      for (let attempt = 0; attempt < candidates.length; attempt++) {
        aborted(ctx.controller.signal);
        const model = await this.host.resolveModel(candidates[attempt]);
        ctx.secrets.push(model.apiKey);
        if (!model.enabled) throw new Error('选定模型已停用，请调整模型路由。');
        if (!model.supportsTools) {
          this.host.updateTask(taskId, { status: 'needs_input', stage: '执行模型需要工具调用能力', error: '请测试并启用模型的工具调用能力，或选择其他执行模型。' }); return;
        }
        task = this.host.updateTask(taskId, { stage: attempt ? '使用升级模型继续' : '模型执行中', modelId: model.id });
        this.host.addEvent(taskId, 'model', (attempt ? '升级处理' : '主要执行') + '：' + model.name + '；' + (task.allowShell ? '已允许本地命令；工作目录并非隔离沙箱' : '仅文件工具；工作目录并非隔离沙箱'));
        if (model.inputPricePerMillion === undefined || model.outputPricePerMillion === undefined) this.host.addEvent(taskId, 'info', '模型计价未知；费用上限不能保证实际账单，时间和尝试次数限制仍生效。');
        try { outcome = await withModelSlot(model, ctx.controller.signal, () => this.executeOmp(task, model, ctx, Math.max(0.01, routing.maxTaskCostUsd / candidates.length))); }
        catch (error) {
          aborted(ctx.controller.signal);
          outcome = { text: '', error: redact(error instanceof Error ? error.message : 'omp 执行失败。', ctx.secrets).slice(0, 600), needsInput: true };
        }
        if (outcome.text) {
          task = this.host.updateTask(taskId, { resultSummary: redact(outcome.text, ctx.secrets).slice(0, 40_000) });
          await writeFile(join(task.workspacePath, 'artifacts', 'attempt-' + (attempt + 1) + '.md'), '# 模型输出（未独立验证）\n\n' + redact(outcome.text, ctx.secrets), 'utf8');
        }
        if (!outcome.error && !outcome.needsInput) break;
        if (attempt + 1 < candidates.length) this.host.addEvent(taskId, 'info', '本轮未完成，保留现有记录和文件并升级模型。');
      }
      aborted(ctx.controller.signal);
      if (outcome?.error) {
        this.host.updateTask(taskId, { status: 'failed', stage: '执行失败，可检查后重试', error: outcome.error });
        this.host.addEvent(taskId, 'error', outcome.error);
      } else {
        this.host.updateTask(taskId, { status: outcome?.needsInput ? 'needs_input' : 'completed', stage: outcome?.needsInput ? '执行暂停，等待补充信息' : '执行完成，结论待人工验证', error: undefined });
        this.host.addEvent(taskId, 'result', '本轮执行结束；模型结论未经独立验证。');
      }
      await this.generateWriteup(taskId);
    } catch (error) {
      if (ctx.controller.signal.aborted) {
        const message = ctx.cancelled ? '执行已取消' : '已达到任务时间上限';
        this.host.updateTask(taskId, { status: ctx.cancelled ? 'cancelled' : 'needs_input', stage: message, error: ctx.cancelled ? undefined : message });
        if (!ctx.cancelled) this.host.addEvent(taskId, 'info', message);
      } else {
        const message = redact(error instanceof Error ? error.message : '执行失败，请检查模型和 omp 设置。', ctx.secrets).slice(0, 600);
        this.host.updateTask(taskId, { status: 'failed', stage: '执行失败', error: message }); this.host.addEvent(taskId, 'error', message);
      }
    } finally {
      clearTimeout(timer);
      try { ctx.process?.kill(); } catch {}
      this.active.delete(taskId);
    }
  }

  async generateWriteup(taskId: string): Promise<string> {
    if (this.writing.has(taskId)) throw new Error('该任务正在生成 WP。');
    const task = this.host.getTask(taskId);
    if (!task) throw new Error('任务不存在。');
    this.writing.add(taskId);
    try {
      const files = await listArtifacts(task.workspacePath);
      const events = this.host.getEvents(taskId);
      let markdown = renderLocalWriteup(task, events, files);
      const modelId = this.host.getRouting().writeupModelId;
      if (modelId && task.category !== 'crypto' && !CRYPTO_TARGET.test(task.title + '\n' + task.description)) {
        try {
          const model = await this.host.resolveModel(modelId);
          const response = await this.host.requestModel(model, { system: EXECUTION_SYSTEM_PROMPT + '\n只整理记录，不能声称进行了未记录的验证。', prompt: buildTaskPrompt(task, 'writeup') + '\n以下是本地生成的事实记录，保留未验证状态：\n' + markdown.slice(0, 70_000), maxOutputTokens: Math.min(model.maxOutputTokens, 6000), signal: this.active.get(taskId)?.controller.signal });
          const text = redact(response.text, [model.apiKey]);
          if (text.trim()) markdown += '\n## 模型整理补充（未独立验证）\n\n' + text + '\n';
        } catch { this.host.addEvent(taskId, 'info', 'WP 模型整理不可用，已保留基于实际记录生成的本地 WP。'); }
      }
      const path = await saveWriteup(task.workspacePath, markdown);
      this.host.addEvent(taskId, 'result', '已生成 writeup.md，验证状态为未验证。');
      return path;
    } finally { this.writing.delete(taskId); }
  }

  private async executeOmp(task: TaskRecord, model: ResolvedModel, ctx: RunContext, costCap: number): Promise<RpcOutcome> {
    aborted(ctx.controller.signal);
    const directory = join(task.workspacePath, '.agent', 'run-' + crypto.randomUUID());
    await mkdir(directory, { recursive: true });
    const provider = 'ctf-workbench';
    const knownPrice = model.inputPricePerMillion !== undefined && model.outputPricePerMillion !== undefined;
    const definition = { providers: { [provider]: {
      api: API_NAMES[model.protocol], baseUrl: model.baseUrl, apiKey: 'CTF_EXECUTION_MODEL_KEY',
      models: [{ id: model.modelId, name: model.name, reasoning: false, supportsTools: model.supportsTools,
        input: model.supportsVision ? ['text', 'image'] : ['text'], contextWindow: model.contextWindow, maxTokens: model.maxOutputTokens,
        cost: { input: model.inputPricePerMillion ?? 0, output: model.outputPricePerMillion ?? 0, cacheRead: model.inputPricePerMillion ?? 0, cacheWrite: model.inputPricePerMillion ?? 0 } }],
    } } };
    await writeFile(join(directory, 'models.yml'), JSON.stringify(definition, null, 2), 'utf8');
    const executable = this.host.getSettings().ompPath;
    const tools = 'read,write,edit,grep,glob' + (task.allowShell ? ',bash' : '');
    const selectedModel = provider + '/' + model.modelId;
    const command = [executable, '--mode', 'rpc', '--no-ui', '--model', selectedModel, '--smol', selectedModel, '--slow', selectedModel, '--plan', selectedModel,
      '--no-session', '--no-tools', '--tools', tools, '--no-extensions', '--no-skills', '--no-rules',
      '--no-context-files', '--no-lsp', '--no-title', '--offline', '--hide-thinking', '--no-pty',
      '--approval-mode', task.allowShell ? 'yolo' : 'write', '--max-time', String(Math.max(1, Math.ceil((ctx.deadline - Date.now()) / 1000))),
      '--system-prompt', EXECUTION_SYSTEM_PROMPT];
    if (knownPrice) command.push('--max-cost', String(costCap));
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutJob: Promise<void> | undefined, stderrJob: Promise<void> | undefined;
    let finish: (result: RpcOutcome) => void = () => {};
    let settled = false, ready = false, promptEnded = false, pendingError = '', stderr = '';
    let output = '';
    const requestId = crypto.randomUUID();
    const complete = (result: RpcOutcome) => { if (!settled) { settled = true; finish(result); } };
    const currentResult = (): RpcOutcome => ({ text: output, ...(pendingError ? { error: pendingError } : {}), needsInput: Boolean(pendingError) || !/^STATUS:\s*DONE\b/im.test(output) });
    const resetTimeout = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => complete({ text: output, error: ready ? 'omp 长时间无响应，已停止本轮执行。请检查模型超时与接口。' : 'omp 未就绪，请检查可执行程序与版本。', needsInput: true }), Math.min(model.timeoutMs, Math.max(1, ctx.deadline - Date.now())));
    };
    const send = (frame: unknown) => {
      if (!proc?.stdin || typeof proc.stdin === 'number') throw new Error('omp 标准输入不可用。');
      proc.stdin.write(JSON.stringify(frame) + '\n'); proc.stdin.flush();
    };
    const onAbort = () => complete({ text: output, error: '执行已取消或超时。', needsInput: true });
    const receive = (frame: any) => {
      if (!frame || typeof frame.type !== 'string' || settled) return;
      resetTimeout();
      if (frame.type === 'ready' && !ready) { ready = true; send({ id: requestId, type: 'prompt', message: buildTaskPrompt(task) }); return; }
      if (frame.type === 'response' && frame.id === requestId && frame.success === false) { complete({ text: output, error: redact(frame.error || 'omp 拒绝任务。', ctx.secrets), needsInput: true }); return; }
      if (frame.type === 'message_end') {
        const text = assistantText(frame.message);
        if (text) output = (output + (output ? '\n\n' : '') + text).slice(-80_000);
      }
      if (frame.type === 'tool_execution_start' || frame.type === 'tool_execution_end') {
        const name = String(frame.toolName || 'tool').replace(/[^a-zA-Z0-9_ -]/g, '').slice(0, 64);
        this.host.addEvent(task.id, 'tool', (frame.type.endsWith('_start') ? '开始工具：' : frame.isError ? '工具返回错误：' : '工具结束：') + name);
      }
      if (frame.type === 'extension_ui_request' && ['select', 'input', 'confirm', 'editor', 'ask', 'form'].includes(frame.method)) {
        send({ type: 'extension_ui_response', id: frame.id, cancelled: true });
        complete({ text: output, error: 'omp 请求额外输入，本轮已暂停。请查看题面和授权后重试。', needsInput: true });
      }
      if (frame.type === 'prompt_result' && frame.id === requestId) {
        promptEnded = true;
        if (frame.status !== 'completed') pendingError = redact(frame.error?.message || (frame.status === 'aborted' ? 'omp 执行被中止。' : 'omp 执行失败。'), ctx.secrets).slice(0, 600);
        if (frame.sessionSettled === true) complete(currentResult());
      }
      if (frame.type === 'session_settled' && promptEnded) complete(currentResult());
    };
    try {
      const result = new Promise<RpcOutcome>(resolveResult => { finish = resolveResult; });
      proc = (this.runtime.spawn ?? ((cmd, options) => Bun.spawn(cmd, options)))(command, {
        cwd: task.workspacePath, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
        env: { ...nonSecretEnvironment(), ...(process.platform === 'win32' ? { USERPROFILE: join(directory, 'home'), APPDATA: join(directory, 'home', 'AppData', 'Roaming'), LOCALAPPDATA: join(directory, 'home', 'AppData', 'Local') } : {}), PI_CODING_AGENT_DIR: directory, OMP_DAEMON_DIR: join(directory, 'daemon'), OMP_DAEMON_IDLE_GRACE_MS: '100', CTF_EXECUTION_MODEL_KEY: model.apiKey || 'local-no-key', NO_COLOR: '1' },
      });
      ctx.process = proc;
      const pump = async (stream: ReadableStream<Uint8Array>, lines: boolean) => {
        const reader = stream.getReader(); const decoder = new TextDecoder(); let buffer = '';
        try { while (true) {
          const chunk = await reader.read(); if (chunk.done) break;
          const text = decoder.decode(chunk.value, { stream: true });
          if (!lines) { stderr = (stderr + text).slice(-8000); continue; }
          buffer += text; if (buffer.length > 8 * 1024 * 1024) throw new Error('omp 返回的数据帧过大。');
          let index: number;
          while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1);
            if (line.startsWith('{')) { let frame: any; try { frame = JSON.parse(line); } catch { continue; } receive(frame); }
          }
        } } finally { reader.releaseLock(); }
      };
      stdoutJob = pump(proc.stdout as ReadableStream<Uint8Array>, true).catch(error => complete({ text: output, error: redact(error.message, ctx.secrets), needsInput: true }));
      stderrJob = pump(proc.stderr as ReadableStream<Uint8Array>, false).catch(() => {});
      void proc.exited.then(code => { if (!settled) complete({ text: output, error: 'omp 在任务完成前退出（' + code + '）。' + redact(stderr, ctx.secrets).slice(-1200), needsInput: true }); });
      ctx.controller.signal.addEventListener('abort', onAbort, { once: true });
      if (ctx.controller.signal.aborted) onAbort();
      resetTimeout();
      return await result;
    } catch (error) {
      throw new Error('无法运行 omp：' + redact(error instanceof Error ? error.message : error, ctx.secrets));
    } finally {
      clearTimeout(idleTimer); ctx.controller.signal.removeEventListener('abort', onAbort);
      if (proc) {
        // EOF lets OMP dispose its session and daemon leases. Killing a settled
        // RPC child immediately can leave its detached daemon starting up.
        try { if (proc.stdin && typeof proc.stdin !== 'number') proc.stdin.end(); } catch {}
        let exitTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([proc.exited, new Promise<void>(resolveExit => { exitTimer = setTimeout(resolveExit, 1500); })]);
        clearTimeout(exitTimer);
        try { proc.kill(); } catch {}
      }
      await Promise.allSettled([stdoutJob, stderrJob, proc?.exited]);
      if (ctx.process === proc) ctx.process = undefined;
      try {
        // OMP may own an isolated daemon briefly after its RPC child exits;
        // Windows cannot remove its loaded native DLL until that daemon stops.
        // Explicit retries also work on runtimes that do not honor rm maxRetries.
        const cleanupDeadline = Date.now() + 8000;
        while (true) {
          try { await rm(directory, { recursive: true, force: true }); break; }
          catch (error) {
            if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code || '') || Date.now() >= cleanupDeadline) throw error;
            await Bun.sleep(100);
          }
        }
      } catch {
        // Preserve the execution result or original error and surface cleanup
        // failure separately instead of replacing the useful failure reason.
        this.host.addEvent(task.id, 'error', '临时执行配置未能清理，请关闭该任务的相关进程后清理任务目录中的 .agent 文件夹。');
      }
    }
  }
}
