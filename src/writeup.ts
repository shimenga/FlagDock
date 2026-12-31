import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Artifact, TaskEvent, TaskRecord } from './types';

function clean(value: string): string {
  return value.replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '[已省略推理内容]')
    .replace(/((?:authorization|api[_ -]?key|access[_ -]?token)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi, '$1[已隐藏]');
}
function fenced(text: string): string {
  const runs = text.match(/\x60+/g) ?? [];
  const fence = String.fromCharCode(96).repeat(Math.max(3, ...runs.map(run => run.length + 1)));
  return fence + 'text\n' + text + '\n' + fence;
}

export function renderLocalWriteup(task: TaskRecord, events: TaskEvent[], files: Artifact[]): string {
  const timeline = events.slice(-150).map(event => '- ' + event.createdAt + ' [' + event.kind + '] ' + clean(event.message).replace(/[\r\n]+/g, ' ')).join('\n');
  const artifacts = files.filter(file => file.path !== 'writeup.md').map(file => '- ' + file.path.replace(/[\r\n]/g, '') + '（' + file.size + ' B）').join('\n');
  const targets = (task.targetUrls ?? []).map(url => '- ' + clean(url).replace(/[\r\n]/g, '')).join('\n');
  const checks = (task.targetChecks ?? []).map(check => '- ' + check.checkedAt + ' ' + clean(check.url) + '：' + (check.reachable ? '收到 HTTP ' + check.statusCode : clean(check.error || '未收到 HTTP 响应')) + '（' + check.latencyMs + ' ms）' + (check.reachable && check.error ? '；补充说明：' + clean(check.error) : '') + (check.redirectUrl ? '；重定向未跟随：' + clean(check.redirectUrl) : '')).join('\n');
  return [
    '# ' + task.title.replace(/[\r\n]/g, ' ').slice(0, 200) + ' — WP', '',
    '> 验证状态：未验证。本文依据本地已保存的事件与文件列表整理；模型输出不是独立验证证据。', '',
    '## 题目资料', '', '- 任务 ID：' + task.id, '- 分类：' + task.category, '- 难度：' + task.difficulty + '（估计）',
    '- 生成时间：' + new Date().toISOString(), '- 当前阶段：' + clean(task.stage), '',
    fenced(clean(task.description || '未提供题面。')), '', '## 已记录结果', '', fenced(clean(task.resultSummary || '尚无执行结果。')), '',
    '## 远程实例与连通性', '', targets || '未提供远程实例。', '', checks || '尚无实际 HTTP 连通性检查记录。', '',
    '连通性仅表示是否收到 HTTP 响应，不能据此判断题目通过、实例安全性或 flag 有效性。检查记录保存在 artifacts/remote-checks.json（执行过检查时）。', '',
    '## 实际事件记录', '', timeline || '尚无事件记录。', '', '## 现存产物', '', artifacts || '尚无产物。', '',
    '## 验证与待办', '',
    '- 仅文件存在性与记录时间由本地程序收集；不据此断言脚本正确或已取得有效 flag。',
    '- 复核脚本及运行环境后，再决定是否运行附件或提交结果。',
    '- 将实际验证命令、输出与用户确认补充到本文；没有证据的步骤保持未验证。', '',
  ].join('\n');
}

export async function saveWriteup(workspace: string, markdown: string): Promise<string> {
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'writeup.md'), markdown, 'utf8');
  return 'writeup.md';
}
