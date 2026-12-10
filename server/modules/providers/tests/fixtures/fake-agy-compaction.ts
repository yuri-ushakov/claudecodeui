import { appendFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--version') {
    console.log('1.5.28');
    return;
  }
  const nativeId = args[args.indexOf('--resume') + 1];
  const prompt = args[args.indexOf('-p') + 1];
  const file = process.env.AGY_TEST_TRANSCRIPT!;
  const plannerUsage = process.env.AGY_TEST_STREAM_ONLY
    ? { input_tokens: 150_000, cache_read_tokens: 30_000, output_tokens: 500 }
    : { input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 300 };
  const line = (value: object) => console.log(JSON.stringify(value));
  const disk = (value: object) => appendFileSync(file, JSON.stringify(value) + '\n');
  line({ event: 'init', conversation_id: nativeId, init: { model: 'fixture-model' } });
  disk({ type: 'USER_INPUT', content: '<USER_REQUEST>\n' + prompt + '\n</USER_REQUEST>' });
  if (prompt === '/compact') {
    while (process.env.AGY_TEST_GATE && !existsSync(process.env.AGY_TEST_GATE)) await setTimeout(15);
    const mode = process.env.AGY_TEST_MODE;
    if (mode !== 'empty') {
      line({ event: 'step_update', step_update: { step_type: 'checkpoint', state: 'DONE' } });
      disk({
        type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', step_index: 11,
        content: mode === 'ordinary' ? 'Regular checkpoint' : '# Resuming from a compaction\nsummary',
      });
    }
    console.error('warning: run ended with no output and no recorded error');
  } else if (prompt !== '/help') {
    const hook = execFileSync(process.execPath, [process.env.AGY_TEST_PREINVOCATION!], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', cwd: process.cwd(), conversationId: nativeId }),
      encoding: 'utf8',
    });
    const post = JSON.parse(hook).injectSteps?.[0]?.systemMessage?.systemMessage;
    if (post) disk({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', content: post });
    disk({
      type: 'PLANNER_RESPONSE', status: 'DONE', model: 'fixture-model', response: 'ok',
      ...(process.env.AGY_TEST_STREAM_ONLY ? {} : plannerUsage),
    });
    line({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', usage: plannerUsage } });
    line({ event: 'step_update', step_update: {
      step_type: 'agent_response', state: 'DONE', subagent_id: 'sub-agent',
      usage: { input_tokens: 998_000, output_tokens: 12 },
    } });
    line({ event: 'step_update', step_update: {
      step_type: 'agent_response', state: 'DONE', step_index: 9, text_delta: 'ok',
    } });
  }
  line({ event: 'result', result: { conversation_id: nativeId, status: 'SUCCESS', usage: {
    input_tokens: 900_000, cache_read_tokens: 800_000, output_tokens: 2000,
  } } });
}

main().catch(() => { process.exitCode = 1; });
