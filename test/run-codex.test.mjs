import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const adapter = join(fileURLToPath(import.meta.url), '..', '..', 'adapters', 'run-codex.mjs');

function runAdapterWithFakeCodex(events, exitCode) {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-run-codex-'));
  const fake = join(dir, 'codex');
  writeFileSync(join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  writeFileSync(fake, `#!/bin/sh\ncat "${join(dir, 'events.jsonl')}"\nexit ${exitCode}\n`);
  chmodSync(fake, 0o755);
  const resultFile = join(dir, 'result.json');
  const r = spawnSync('node', [adapter], {
    encoding: 'utf8',
    env: { ...process.env, CODEX_CLI_PATH: fake, JOBD_RESULT_FILE: resultFile, JOBD_PROMPT: 'x', JOBD_MODEL: 'gpt-5.4', JOBD_CWD: dir },
  });
  return { r, envelope: JSON.parse(readFileSync(resultFile, 'utf8')) };
}

test('codex errors printed only to stdout reach the summary and the log', () => {
  const unsupported = "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account.";
  const { r, envelope } = runAdapterWithFakeCodex([
    { type: 'thread.started', thread_id: 't1' },
    { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Model metadata for `gpt-5.4` not found.' } },
    { type: 'turn.started' },
    { type: 'error', message: unsupported },
    { type: 'turn.failed', error: { message: unsupported } },
  ], 1);
  assert.equal(envelope.status, 'error');
  assert.equal(envelope.summary, unsupported);
  assert.deepEqual(envelope.warnings, []);
  assert.match(r.stderr, /not supported when using Codex with a ChatGPT account/);
  assert.match(r.stderr, /Model metadata for `gpt-5.4` not found/);
});

test('warning items do not appear on a successful run', () => {
  const { r, envelope } = runAdapterWithFakeCodex([
    { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Under-development features enabled.' } },
    { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'OK' } },
    { type: 'turn.completed', usage: {} },
  ], 0);
  assert.equal(envelope.status, 'ok');
  assert.equal(envelope.summary, 'codex run ok');
  assert.equal(r.stderr, '');
});
