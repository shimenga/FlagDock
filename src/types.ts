export type Protocol = 'openai-chat' | 'openai-responses' | 'gemini' | 'anthropic';
export type Category = 'auto' | 'web' | 'pwn' | 'reverse' | 'forensics' | 'misc' | 'crypto';
export type Difficulty = 'unknown' | 'easy' | 'medium' | 'hard';
export type TaskStatus = 'queued' | 'downloading' | 'ready' | 'running' | 'needs_input' | 'completed' | 'failed' | 'cancelled';
export type ModelRole = 'triage' | 'primary' | 'escalation' | 'writeup';
export interface ModelInput {
  name: string; protocol: Protocol; baseUrl: string; modelId: string; apiKey?: string; clearApiKey?: boolean;
  enabled?: boolean; timeoutMs?: number; concurrency?: number; contextWindow?: number; maxOutputTokens?: number;
  supportsTools?: boolean; supportsVision?: boolean; tags?: string[];
  inputPricePerMillion?: number; outputPricePerMillion?: number;
}
export interface ModelConfig extends Omit<ModelInput, 'apiKey' | 'clearApiKey'> {
  id: string; enabled: boolean; apiKeyConfigured: boolean; timeoutMs: number; concurrency: number;
  contextWindow: number; maxOutputTokens: number; supportsTools: boolean; supportsVision: boolean; tags: string[]; createdAt: string; updatedAt: string;
}
export interface ResolvedModel extends ModelConfig { apiKey: string; }
export interface ModelDiscoveryInput {
  protocol?: Protocol; baseUrl?: string; apiKey?: string; modelConfigId?: string; clearApiKey?: boolean; timeoutMs?: number;
}
export interface DiscoveredModel { id: string; name: string; }
export interface ModelDiscoveryResult { models: DiscoveredModel[]; truncated?: boolean; }
export interface RoutingConfig { triageModelId: string | null; primaryModelId: string | null; escalationModelId: string | null; writeupModelId: string | null; autoEscalate: boolean; maxAttempts: number; maxTaskSeconds: number; maxTaskCostUsd: number; }
export interface Settings { workspaceRoot: string; maxConcurrentDownloads: number; downloadConnections: number; ompPath: string; }
export interface AttachmentInput { url: string; fileName?: string; headers?: Record<string, string>; }
export interface AttachmentRecord { id: string; url: string; fileName: string; status: 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled'; totalBytes: number; downloadedBytes: number; speedBps: number; connections: number; error?: string; }
export interface RemoteTargetCheck { url: string; reachable: boolean; statusCode?: number; latencyMs: number; checkedAt: string; error?: string; redirectUrl?: string; }
export interface TaskInput { title: string; description?: string; sourceUrl?: string; category?: Category; difficulty?: Difficulty; attachments?: AttachmentInput[]; targetUrls?: string[]; autoRun?: boolean; allowShell?: boolean; }
export interface TaskRecord { id: string; title: string; description: string; sourceUrl: string; category: Category; difficulty: Difficulty; difficultyReason: string; status: TaskStatus; stage: string; attachments: AttachmentRecord[]; targetUrls: string[]; targetChecks: RemoteTargetCheck[]; workspacePath: string; modelId: string | null; allowShell: boolean; autoRun: boolean; resultSummary: string; error?: string; createdAt: string; updatedAt: string; }
export interface TaskEvent { id: string; taskId: string; kind: 'info' | 'download' | 'model' | 'tool' | 'error' | 'result'; message: string; createdAt: string; }
export interface Artifact { path: string; size: number; updatedAt: string; }
export interface Health { status: 'ok'; version: string; bunVersion: string; omp: { available: boolean; version: string; path: string }; aria2Available: boolean; workspaceRoot: string; }
export interface Bootstrap { models: ModelConfig[]; routing: RoutingConfig; settings: Settings; tasks: TaskRecord[]; health: Health; }
export interface ModelTestResult { ok: boolean; latencyMs: number; message: string; toolCalling?: boolean; }
export interface ModelRequest { system: string; prompt: string; tools?: boolean; maxOutputTokens?: number; signal?: AbortSignal; }
export interface ModelResponse { text: string; toolCalling: boolean; inputTokens?: number; outputTokens?: number; }
export interface AgentHost {
  getTask(id: string): TaskRecord | undefined;
  updateTask(id: string, patch: Partial<TaskRecord>): TaskRecord;
  addEvent(taskId: string, kind: TaskEvent['kind'], message: string): TaskEvent;
  getEvents(taskId: string): TaskEvent[];
  getRouting(): RoutingConfig; getSettings(): Settings;
  resolveModel(id: string): Promise<ResolvedModel>;
  requestModel(model: ResolvedModel, request: ModelRequest): Promise<ModelResponse>;
}
