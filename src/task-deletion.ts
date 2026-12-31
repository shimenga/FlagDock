import { lstat, realpath, readdir, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { safeFileName } from './downloads';
import type { Store } from './db';
import type { TaskRecord } from './types';

const rootsConfig = 'taskDeletionWorkspaceRoots';
export const MAX_TASK_DELETION_IDS = 1000;
type AllowedRoot = { path: string; realPath: string };
export type TaskDeletionResult = { ok: true; deletedIds: string[]; deletedCount: number; filesDeleted: boolean };
export class TaskDeletionError extends Error {
  constructor(message: string, readonly status = 400, readonly result?: { ok: false; partial: boolean; deletedIds: string[]; deletedCount: number; filesDeleted: false; error: string }) { super(message); }
}
const samePath = (left: string, right: string) => process.platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right);
const containsPath = (parent: string, child: string) => { const path = relative(parent, child); return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)); };
function existingRoots(store: Store): AllowedRoot[] {
  const roots = store.getConfig<unknown>(rootsConfig, []);
  return Array.isArray(roots) ? roots.filter((root): root is AllowedRoot => !!root && typeof root.path === 'string' && isAbsolute(root.path) && typeof root.realPath === 'string' && isAbsolute(root.realPath)) : [];
}

// Only remember roots actually used by this installation. Older, unrecognized
// workspace parents remain eligible for record-only deletion.
export async function rememberTaskWorkspaceRoot(store: Store, path: string): Promise<void> {
  const root = resolve(path);
  try {
    const info = await lstat(root);
    const actual = await realpath(root);
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(root, actual)) return;
    const roots = existingRoots(store);
    if (!roots.some(item => samePath(item.path, root) && samePath(item.realPath, actual))) store.setConfig(rootsConfig, [...roots, { path: root, realPath: actual }]);
  } catch { /* A linked or unavailable workspace can still be used without file deletion. */ }
}

export function deletionInput(input: any, singleId?: string): { taskIds: string[]; deleteFiles: boolean } {
  if (input.deleteFiles !== undefined && typeof input.deleteFiles !== 'boolean') throw new TaskDeletionError('deleteFiles 必须是布尔值。');
  const ids: unknown = singleId === undefined ? input.taskIds : [singleId];
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_TASK_DELETION_IDS || ids.some(id => typeof id !== 'string' || !id || id.length > 200 || /[\\/\u0000-\u001f\u007f]/.test(id)) || new Set(ids).size !== ids.length) throw new TaskDeletionError(`taskIds 必须是 1 到 ${MAX_TASK_DELETION_IDS} 个不重复的有效题目 ID。`);
  return { taskIds: ids as string[], deleteFiles: input.deleteFiles === true };
}

export class TaskDeletion {
  private readonly locked = new Set<string>();
  constructor(private readonly store: Store, private readonly options: { projectRoot: string; isBusy(id: string): boolean; onDeleted(id: string): void }) {}
  hasTask(id: string): boolean { return this.locked.has(id); }

  async deleteTasks(taskIds: string[], deleteFiles: boolean): Promise<TaskDeletionResult> {
    const tasks: TaskRecord[] = [];
    for (const id of taskIds) {
      const task = this.store.getTask(id);
      if (!task) throw new TaskDeletionError('题目不存在，未删除任何题目。', 404);
      tasks.push(task);
    }
    for (const task of tasks) if (this.hasTask(task.id) || ['queued', 'downloading', 'running'].includes(task.status) || this.options.isBusy(task.id)) throw new TaskDeletionError('题目仍在执行、下载、检查或生成 WP，请等待操作完全结束后再删除。', 409);
    for (const id of taskIds) this.locked.add(id);
    const deletedIds: string[] = [];
    try {
      // Validate the whole snapshot before the first filesystem mutation.
      if (deleteFiles) await Promise.all(tasks.map(task => this.validatedDirectory(task)));
      if (!deleteFiles) {
        this.store.deleteTasks(taskIds);
        deletedIds.push(...taskIds);
        for (const id of taskIds) this.options.onDeleted(id);
      } else {
        for (let index = 0; index < tasks.length; index++) {
          try {
            // Recheck immediately before every recursive remove, including the
            // final absolute target and every descendant link boundary.
            const path = await this.validatedDirectory(tasks[index]);
            if (path) await rm(path, { recursive: true, force: true });
            this.store.deleteTasks([tasks[index].id]);
            deletedIds.push(tasks[index].id);
            this.options.onDeleted(tasks[index].id);
          } catch (error) {
            const message = `删除文件失败：${error instanceof Error ? error.message : '文件系统拒绝删除'}。已删除 ${deletedIds.length} 道题目；其余记录保留，请刷新目录后重试，或选择保留本地文件。`;
            throw new TaskDeletionError(message, 500, { ok: false, partial: deletedIds.length > 0, deletedIds: [...deletedIds], deletedCount: deletedIds.length, filesDeleted: false, error: message });
          }
        }
      }
      return { ok: true, deletedIds, deletedCount: deletedIds.length, filesDeleted: deleteFiles };
    } finally { for (const id of taskIds) this.locked.delete(id); }
  }

  private async validatedDirectory(task: TaskRecord): Promise<string | null> {
    const invalid = () => new TaskDeletionError('无法确认该题目目录属于允许的自动创建工作目录，或目录包含链接；为保护本地文件，已拒绝删除。可取消“删除本地文件”后仅删除题目记录。', 400);
    const path = task.workspacePath;
    if (typeof path !== 'string' || !isAbsolute(path)) throw invalid();
    const target = resolve(path);
    const parent = dirname(target);
    const expectedName = safeFileName(task.title).slice(0, 48) + '-' + task.id.slice(0, 8);
    if (basename(target) !== expectedName || samePath(target, parse(target).root) || containsPath(target, this.options.projectRoot) || containsPath(target, resolve(this.options.projectRoot, '.data')) || containsPath(target, this.store.dataDir) || basename(target).toLowerCase() === '.data') throw invalid();
    if (this.store.listTasks().some(other => other.id !== task.id && typeof other.workspacePath === 'string' && isAbsolute(other.workspacePath) && containsPath(target, resolve(other.workspacePath)))) throw invalid();
    const root = existingRoots(this.store).find(root => samePath(root.path, parent));
    if (!root || samePath(target, root.path)) throw invalid();
    try {
      const parentInfo = await lstat(parent);
      const actualParent = await realpath(parent);
      if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || !samePath(actualParent, parent) || !samePath(actualParent, root.realPath)) throw invalid();
      try {
        const info = await lstat(target);
        if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(target), target) || !samePath(dirname(await realpath(target)), actualParent)) throw invalid();
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
      await this.validateTree(target);
      return target;
    } catch (error) { if (error instanceof TaskDeletionError) throw error; throw invalid(); }
  }

  private async validateTree(path: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = resolve(path, entry.name);
      const info = await lstat(child);
      if (info.isSymbolicLink() || !samePath(await realpath(child), child)) throw new TaskDeletionError('题目目录包含符号链接或 junction，已保留文件。可选择仅删除题目记录。');
      if (info.isDirectory()) await this.validateTree(child);
    }
  }
}
