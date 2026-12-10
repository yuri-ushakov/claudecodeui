/**
 * Standalone Antigravity PreInvocation command for a trusted project's
 * cloudcli-post-compact registration. The runtime supplies only a file path
 * and invocation ID in the provider child environment.
 */
import { readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

async function inject(): Promise<object> {
  const file = process.env.CLOUDCLI_AGY_POST_FILE;
  const runId = process.env.CLOUDCLI_AGY_POST_RUN_ID;
  if (!file || !runId || path.basename(file) !== 'handoff.json') return {};
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 256 * 1024) return {};
  }
  const native = JSON.parse(input);
  const handoff = JSON.parse(await readFile(file, 'utf8'));
  const marker = `[cloudcli:post-compact:${handoff.compactionId}:${handoff.nonce}]\n`;
  if (handoff.version !== 1 || handoff.runId !== runId || !handoff.appSessionId
    || native.hookEventName !== 'PreInvocation' || native.conversationId !== handoff.nativeId
    || typeof native.cwd !== 'string' || await realpath(native.cwd) !== handoff.cwd
    || typeof handoff.block !== 'string' || !handoff.block.startsWith(marker)
    || Buffer.byteLength(handoff.block) > 17 * 1024) return {};

  // Only the invocation that consumes the file can emit the system step.
  await unlink(file);
  return { injectSteps: [{ systemMessage: { systemMessage: handoff.block } }] };
}

process.stdout.write(JSON.stringify(await inject().catch(() => ({}))) + '\n');
