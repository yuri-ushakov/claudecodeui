import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { ContextCompaction } from '@/shared/index.js';
import { runOwnedProcess } from '@/shared/index.js';

import { readProjectCompactionPolicy, runProjectCompactionHook } from '../services/project-compaction-policy.service.js';

async function project(
  check: (root: string, dirs: { scratch: string; config: string }) => Promise<void>,
): Promise<void> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cloudcli-compaction-policy-'));
  const root = path.join(scratch, 'project');
  const config = path.join(root, '.cloudcli/compaction.json');
  const old = process.env.CLOUDCLI_COMPACTION_ROOTS;
  await mkdir(path.dirname(config), { recursive: true });
  await mkdir(path.join(root, '.claude'));
  await writeFile(path.join(root, '.claude/settings.json'), '{"autoCompactWindow":300000}');
  await writeFile(config, '{"version":1,"enabled":true}');
  try {
    await check(root, { scratch, config });
  } finally {
    if (old === undefined) delete process.env.CLOUDCLI_COMPACTION_ROOTS;
    else process.env.CLOUDCLI_COMPACTION_ROOTS = old;
    await rm(scratch, { recursive: true, force: true });
  }
}

test('only an explicit canonical project opt-in can authorize policy', async () => {
  await project(async (root, { scratch, config }) => {
    delete process.env.CLOUDCLI_COMPACTION_ROOTS;
    assert.equal((await readProjectCompactionPolicy(root)).reason, 'COMPACT_UNTRUSTED_PROJECT');
    for (const value of ['{}', '["relative"]', JSON.stringify([scratch])]) {
      process.env.CLOUDCLI_COMPACTION_ROOTS = value;
      assert.equal((await readProjectCompactionPolicy(root)).policy, null);
    }
    const alias = path.join(scratch, 'alias');
    await symlink(root, alias);
    process.env.CLOUDCLI_COMPACTION_ROOTS = JSON.stringify([alias]);
    assert.deepEqual((await readProjectCompactionPolicy(root)).policy, { root, configured: 300000, hooks: null });
    for (const invalid of [
      '{}', '{"version":2,"enabled":true}', '{"version":1,"enabled":false}',
      '{"version":1,"enabled":true,"hooks":{"preCompact":{"executable":"hook","args":[]}}}',
    ]) {
      await writeFile(config, invalid);
      assert.equal((await readProjectCompactionPolicy(root)).policy, null);
    }
    await writeFile(config, '{"version":1,"enabled":true}');
    for (const value of [99999, 1000001, 100000.5, '300000']) {
      await writeFile(path.join(root, '.claude/settings.json'), JSON.stringify({ autoCompactWindow: value }));
      assert.equal((await readProjectCompactionPolicy(root)).policy, null);
    }
    await rm(config);
    await writeFile(path.join(scratch, 'outside.json'), '{"version":1,"enabled":true}');
    await symlink(path.join(scratch, 'outside.json'), config);
    assert.equal((await readProjectCompactionPolicy(root)).policy, null);
  });
});

test('hooks use a restricted environment, literal arguments and a bounded group timeout', async () => {
  await project(async (root, { scratch, config }) => {
    const hook = { executable: './hook', args: ['$(touch should-not-exist)'] };
    const outside = path.join(scratch, 'outside-hook');
    await writeFile(outside, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await symlink(outside, path.join(root, 'hook'));
    process.env.CLOUDCLI_COMPACTION_ROOTS = JSON.stringify([root]);
    await writeFile(config, JSON.stringify({ version: 1, enabled: true, hooks: { preCompact: hook, sessionStartCompact: hook } }));
    assert.equal((await readProjectCompactionPolicy(root)).policy, null);
    await rm(path.join(root, 'hook'));
    await writeFile(path.join(root, 'hook'), `#!${process.execPath}
const fs = require('node:fs');
const cp = require('node:child_process');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.writeFileSync('seen.json', JSON.stringify({
  cwd: process.cwd(), input, arg: process.argv[2], keys: Object.keys(process.env).sort(),
}));
if (input.hook_event_name === 'SessionStart') { console.log('restored context'); process.exit(0); }
const grandchild = cp.spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)']);
fs.writeFileSync('child.pid', String(grandchild.pid));
process.on('SIGTERM', () => fs.writeFileSync('term', 'yes'));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    const { policy } = await readProjectCompactionPolicy(root);
    assert.ok(policy);
    const operation = { appSessionId: 'app', id: 'compact', nonce: 'nonce', trigger: 'manual',
      epoch: 0, target: { nativeId: 'native', transcriptPath: '/tmp/test-transcript.jsonl' } } as ContextCompaction;
    const previous = process.env.COMPACTION_TEST_PRIVATE;
    const priorBus = process.env.DBUS_SESSION_BUS_ADDRESS;
    process.env.COMPACTION_TEST_PRIVATE = 'fixture';
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/tmp/fixture-bus';
    try {
      const signal = new AbortController().signal;
      assert.deepEqual(await runProjectCompactionHook(policy, 'sessionStartCompact', operation, signal), {
        code: null, payload: 'restored context\n',
      });
      const seen = JSON.parse(await readFile(path.join(root, 'seen.json'), 'utf8'));
      assert.deepEqual(seen.input, {
        session_id: 'native', app_session_id: 'app', compaction_id: 'compact',
        cwd: root, transcript_path: '/tmp/test-transcript.jsonl', hook_event_name: 'SessionStart',
        trigger: 'manual', source: 'compact',
      });
      assert.equal(seen.cwd, root);
      assert.equal(seen.arg, hook.args[0]);
      assert.deepEqual(seen.keys.filter((key: string) => !['PATH', 'HOME', 'XDG_RUNTIME_DIR'].includes(key)), [
        'CLAUDE_PROJECT_DIR', 'CLOUDCLI_APP_SESSION_ID', 'CLOUDCLI_COMPACT_ID', 'CLOUDCLI_COMPACT_TRIGGER',
        'DBUS_SESSION_BUS_ADDRESS',
      ]);
      const result = await runProjectCompactionHook(policy, 'preCompact', operation, signal, 700);
      assert.equal(result.code, 'COMPACT_HOOK_TIMEOUT');
      const pre = JSON.parse(await readFile(path.join(root, 'seen.json'), 'utf8')).input;
      assert.deepEqual(pre, {
        session_id: 'native', app_session_id: 'app', compaction_id: 'compact',
        cwd: root, transcript_path: '/tmp/test-transcript.jsonl', hook_event_name: 'PreCompact', trigger: 'manual',
      });
      assert.equal(await readFile(path.join(root, 'term'), 'utf8'), 'yes');
      const pid = Number(await readFile(path.join(root, 'child.pid'), 'utf8'));
      let writerExited = false;
      for (let attempt = 0; attempt < 25 && !writerExited; attempt += 1) {
        const proc = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null);
        writerExited = proc === null || proc.slice(proc.lastIndexOf(') ') + 2).startsWith('Z ');
        if (!writerExited) await delay(20);
      }
      assert.ok(writerExited, 'grandchild was killed with its group');
      await rm(path.join(root, 'hook'));
      await symlink(outside, path.join(root, 'hook'));
      assert.deepEqual(await runProjectCompactionHook(policy, 'preCompact', operation, signal), {
        code: 'COMPACT_HOOK_CHANGED', payload: null,
      });
    } finally {
      if (previous === undefined) delete process.env.COMPACTION_TEST_PRIVATE;
      else process.env.COMPACTION_TEST_PRIVATE = previous;
      if (priorBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
      else process.env.DBUS_SESSION_BUS_ADDRESS = priorBus;
    }
  });
});

test('an owned process that exits on TERM cancels escalation', async () => {
  const controller = new AbortController();
  let cancelledAt = 0;
  const result = await runOwnedProcess(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], {
    cwd: process.cwd(), signal: controller.signal, timeout: 5000,
    onOutput() {
      cancelledAt = performance.now();
      controller.abort();
    },
  });
  assert.equal(result.interrupted, 'CANCELLED');
  assert.ok(performance.now() - cancelledAt < 1500, 'TERM exit did not wait for the 2s escalation');
});
