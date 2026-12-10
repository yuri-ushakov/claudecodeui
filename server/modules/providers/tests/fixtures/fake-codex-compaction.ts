import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const [file, behavior = 'success'] = process.argv.slice(2);
const threadId = 'native-codex';
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const write = (type: string, payload: unknown) => appendFileSync(file,
  JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
const notify = (method: string, params: unknown) => send({ method, params });
const effects = `${file}.calls`;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (typeof id !== 'number') continue;
  let result: unknown = {};
  if (method === 'initialize') {
    if (Object.keys(params.capabilities).length) throw new Error('Unexpected capability');
  } else if (method === 'thread/resume') {
    if (behavior === 'hold-resume') {
      appendFileSync(effects, 'resume\n');
      continue;
    }
    result = { thread: { id: threadId, path: behavior === 'mismatch' ? file + '.wrong' : file, status: { type: 'idle' } } };
  } else if (method === 'thread/compact/start') {
    appendFileSync(effects, 'compact\n');
    if (behavior === 'hold-compact') {
      send({ id, result });
      continue;
    }
    const turn = { id: 'compact-turn', status: 'completed' };
    notify('turn/started', { threadId, turn });
    write('compacted', { message: 'summary' });
    write('event_msg', { type: 'context_compacted' });
    write('event_msg', { type: 'token_count', info: {
      total_token_usage: { total_tokens: 880_000, input_tokens: 879_991, output_tokens: 9 },
      last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 35009 },
      model_context_window: 272_000,
    } });
    notify('item/completed', { threadId, turnId: turn.id, item: { type: 'contextCompaction' } });
    notify('turn/completed', { threadId: behavior === 'foreign' ? 'another-thread' : threadId, turn });
    if (behavior === 'foreign') {
      send({ id, result });
      process.stdin.destroy();
      break;
    }
  } else if (method === 'thread/inject_items') {
    appendFileSync(effects, 'inject\n');
    if (behavior !== 'absent') write('response_item', params.items[0]);
    if (behavior === 'duplicate') write('response_item', params.items[0]);
  } else if (method === 'hooks/list') {
    const cwd = params.cwds?.[0] ?? process.env.CLOUDCLI_TEST_ROOT;
    result = { data: [{ cwd, errors: [], warnings: [], hooks: [
      ['preCompact', '^auto$', null], ['sessionStart', '^compact$', 0],
      ['sessionStart', behavior === 'competing-hook' ? '^compact|startup$' : '^startup$', null],
    ].map(([eventName, matcher, additionalContextLimit]) => ({
      eventName, matcher, additionalContextLimit, enabled: true,
      source: 'project', sourcePath: cwd + '/.codex/hooks.json', handlerType: 'command',
      trustStatus: behavior === 'modified' ? 'modified' : 'trusted', currentHash: 'pinned-' + eventName,
    })) }] };
    if (params.threadId && process.env.CLOUDCLI_COMPACT_OWNER !== 'manual') throw new Error('Missing native marker');
  }
  send({ id, result });
}
