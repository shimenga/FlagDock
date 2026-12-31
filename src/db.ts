import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AttachmentInput, ModelConfig, RoutingConfig, Settings, TaskEvent, TaskRecord } from './types';

// Existing task snapshots predate remote targets. Keep their observable shape
// consistent without rewriting the user's database during a read.
function taskRecord(value: string): TaskRecord { const task=JSON.parse(value);return {...task,targetUrls:Array.isArray(task.targetUrls)?task.targetUrls:[],targetChecks:Array.isArray(task.targetChecks)?task.targetChecks:[]}; }

export class Store {
  readonly db: Database;
  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new Database(join(dataDir, 'workbench.sqlite'), { create: true });
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS models (id TEXT PRIMARY KEY, value TEXT NOT NULL, secret TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attachment_requests (task_id TEXT NOT NULL, attachment_id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(task_id,attachment_id));
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY,task_id TEXT NOT NULL,value TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_task ON events(task_id,created_at);`);
  }
  getConfig<T>(key: string, fallback: T): T { const row = this.db.query('SELECT value FROM config WHERE key=?').get(key) as {value:string}|null; return row ? JSON.parse(row.value) : fallback; }
  setConfig(key: string, value: unknown) { this.db.query('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(value)); }
  getSettings(): Settings { return this.getConfig<Settings>('settings',{workspaceRoot:join(process.cwd(),'workspace'),maxConcurrentDownloads:3,downloadConnections:4,ompPath:'omp'}); }
  getRouting(): RoutingConfig { return this.getConfig<RoutingConfig>('routing',{triageModelId:null,primaryModelId:null,escalationModelId:null,writeupModelId:null,autoEscalate:false,maxAttempts:2,maxTaskSeconds:900,maxTaskCostUsd:2}); }
  listModels(): ModelConfig[] { return (this.db.query('SELECT value FROM models ORDER BY rowid').all() as {value:string}[]).map(row=>JSON.parse(row.value)); }
  getModel(id:string): ModelConfig|undefined { const row=this.db.query('SELECT value FROM models WHERE id=?').get(id) as {value:string}|null; return row?JSON.parse(row.value):undefined; }
  getModelSecret(id:string): string { return (this.db.query('SELECT secret FROM models WHERE id=?').get(id) as {secret:string}|null)?.secret??''; }
  saveModel(model:ModelConfig,secret:string) { this.db.query('INSERT INTO models(id,value,secret) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,secret=excluded.secret').run(model.id,JSON.stringify(model),secret); }
  deleteModel(id:string) { this.db.query('DELETE FROM models WHERE id=?').run(id); }
  listTasks(): TaskRecord[] { return (this.db.query('SELECT value FROM tasks ORDER BY rowid DESC').all() as {value:string}[]).map(row=>taskRecord(row.value)); }
  getTask(id:string): TaskRecord|undefined { const row=this.db.query('SELECT value FROM tasks WHERE id=?').get(id) as {value:string}|null; return row?taskRecord(row.value):undefined; }
  saveTask(task:TaskRecord) { this.db.query('INSERT INTO tasks(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(task.id,JSON.stringify(task)); return task; }
  deleteTasks(ids:string[]):void {
    this.db.transaction((taskIds:string[])=>{for(const id of taskIds){this.db.query('DELETE FROM events WHERE task_id=?').run(id);this.db.query('DELETE FROM attachment_requests WHERE task_id=?').run(id);this.db.query('DELETE FROM tasks WHERE id=?').run(id);}})(ids);
  }
  saveAttachmentRequest(taskId:string,attachmentId:string,input:AttachmentInput) { this.db.query('INSERT INTO attachment_requests(task_id,attachment_id,value) VALUES(?,?,?) ON CONFLICT(task_id,attachment_id) DO UPDATE SET value=excluded.value').run(taskId,attachmentId,JSON.stringify(input)); }
  getAttachmentRequest(taskId:string,attachmentId:string):AttachmentInput|undefined { const row=this.db.query('SELECT value FROM attachment_requests WHERE task_id=? AND attachment_id=?').get(taskId,attachmentId) as {value:string}|null; return row?JSON.parse(row.value):undefined; }
  addEvent(taskId:string,kind:TaskEvent['kind'],message:string):TaskEvent { const event={id:crypto.randomUUID(),taskId,kind,message,createdAt:new Date().toISOString()}; this.db.query('INSERT INTO events(id,task_id,value,created_at) VALUES(?,?,?,?)').run(event.id,taskId,JSON.stringify(event),event.createdAt);return event; }
  getEvents(taskId:string):TaskEvent[] { return (this.db.query('SELECT value FROM events WHERE task_id=? ORDER BY rowid').all(taskId) as {value:string}[]).map(row=>JSON.parse(row.value)); }
  close() { this.db.close(); }
}
