import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A local JSONL protocol peer. It never contacts a model or executes a command.
const args = process.argv.slice(2);
const key = process.env.CTF_EXECUTION_MODEL_KEY ?? '';
let busy = false;
const keepAlive = setInterval(() => {}, 1000);
const emit = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + '\n');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const indexOfModel = args.indexOf('--model');
const model = indexOfModel >= 0 ? args[indexOfModel + 1] : 'unknown';
const modelName = model.split('/').pop()!.replace(/[^a-zA-Z0-9_-]/g, '_');
const artifacts = join(process.cwd(), 'artifacts');

async function recordInspection(prompt: string) {
  await mkdir(artifacts, { recursive: true });
  const config = await readFile(join(process.env.PI_CODING_AGENT_DIR!, 'models.yml'), 'utf8');
  await writeFile(join(artifacts, 'fake-inspection-' + modelName + '.json'), JSON.stringify({
    args, config, envKeyPresent: key.length > 0,
    unrelatedSecretPresent: Boolean(process.env.CTF_TEST_UNRELATED_SECRET),
    promptHasPreviousResult: prompt.includes('FIRST_PASS_EVIDENCE'),
  }, null, 2));
}

function message(text: string, extra: any[] = []) {
  emit({ type: 'message_end', message: { role: 'assistant', content: [...extra, { type: 'text', text }], stopReason: 'stop' } });
}

async function handle(frame: any) {
  if (frame.type === 'abort') { clearInterval(keepAlive); process.exit(0); }
  if (frame.type !== 'prompt' || busy) return;
  busy = true;
  const prompt = String(frame.message ?? '');
  await recordInspection(prompt);
  emit({ type: 'response', command: 'prompt', id: frame.id, success: true, data: { agentInvoked: true } });
  emit({ type: 'agent_start' });
  if (prompt.includes('case:cancel') || prompt.includes('case:agent-end-only')) {
    if (prompt.includes('case:agent-end-only')) {
      message('STATUS: DONE\nEARLY_AGENT_END');
      emit({ type: 'agent_end', messages: [] });
    } else emit({ type: 'tool_execution_start', toolCallId: 'pending', toolName: 'read', args: { ignored: key } });
    await writeFile(join(artifacts, 'fake-waiting.txt'), 'Waiting for cancellation.');
    return;
  }
  if (prompt.includes('case:exit')) {
    process.stderr.write('Fixture crashed; redaction sentinel ' + key + '\n');
    process.exit(7);
  }
  if (prompt.includes('case:error')) {
    emit({ type: 'prompt_result', id: frame.id, status: 'error', error: { message: 'Fixture provider rejected ' + key }, sessionSettled: true });
    return;
  }
  if (prompt.includes('case:upgrade') && modelName === 'cheap') {
    message('STATUS: NEEDS_INPUT\nFIRST_PASS_EVIDENCE: attachment review needs another pass.');
    await writeFile(join(artifacts, 'first-pass.txt'), 'FIRST_PASS_EVIDENCE');
    emit({ type: 'prompt_result', id: frame.id, status: 'completed', sessionSettled: true });
    return;
  }
  if (prompt.includes('case:late-settle')) {
    message('STATUS: DONE\nEARLY_REPLY');
    emit({ type: 'agent_end', messages: [] });
    emit({ type: 'prompt_result', id: frame.id, status: 'completed', sessionSettled: false });
    await writeFile(join(artifacts, 'early-phase.txt'), 'Prompt yielded; background work is not settled.');
    await sleep(250);
    await writeFile(join(artifacts, 'late-evidence.txt'), 'Produced after prompt_result.');
    message('STATUS: DONE\nLATE_SETTLED_REPLY');
    emit({ type: 'session_settled' });
    return;
  }
  if (prompt.includes('case:filter')) {
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'HIDDEN_STREAM_SENTINEL' } });
    emit({ type: 'tool_execution_start', toolCallId: 'secret-tool', toolName: 'read', args: { sensitive: key } });
    emit({ type: 'tool_execution_end', toolCallId: 'secret-tool', toolName: 'read', result: { hidden: key }, isError: false });
    message('<think>HIDDEN_TAG_SENTINEL</think>\nSTATUS: DONE\nPublic outcome. ' + key, [
      { type: 'thinking', thinking: 'HIDDEN_BLOCK_SENTINEL' },
      { type: 'redacted_thinking', data: 'HIDDEN_REDACTED_SENTINEL' },
    ]);
  } else {
    message('STATUS: DONE\nLOCAL_FIXTURE_COMPLETE');
    await writeFile(join(artifacts, 'evidence.txt'), 'A real file produced by the local protocol fixture.');
  }
  emit({ type: 'prompt_result', id: frame.id, status: 'completed', sessionSettled: true });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => { clearInterval(keepAlive); process.exit(0); });
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline: number;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    let frame: unknown;
    try { frame = JSON.parse(line); } catch { continue; }
    void handle(frame).catch(error => { process.stderr.write(String(error)); process.exit(9); });
  }
});
emit({ type: 'ready' });
