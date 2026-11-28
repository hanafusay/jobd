import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createModelCatalog, codexCandidates, parseClaudeAliases } from '../src/api/model-candidates.mjs';

test('official alias parser rejects missing or changed catalog', () => {
  assert.throws(() => parseClaudeAliases('unavailable'));
  assert.deepEqual(parseClaudeAliases('### Model aliases\n| **`sonnet`** | daily |\n| **`opus`** | complex |').map(x => x.id), ['sonnet', 'opus']);
});

test('new environments receive candidates, cache and preserve configured models', async () => {
  let calls = 0;
  const catalog = createModelCatalog({ claude: async () => { calls++; return { source: 'official', availability: 'official-aliases', options: [{ id: 'sonnet' }] }; } });
  const profile = { command: ['node', '/example/run-claude.mjs'] };
  assert.deepEqual((await catalog(profile)).models, ['sonnet']);
  assert.deepEqual((await catalog(profile, ['custom'])).models, ['sonnet', 'custom']);
  assert.equal(calls, 1);
});

test('unavailable catalog returns explicit status and existing model', async () => {
  const catalog = createModelCatalog({ codex: async () => { throw new Error('failure'); } });
  const result = await catalog({ command: ['codex'] }, ['existing']);
  assert.equal(result.modelStatus, 'unavailable');
  assert.deepEqual(result.models, ['existing']);
  assert.ok(result.modelError);
});

test('Codex model listing follows pagination and returns per-model reasoning', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  let killed = false;
  child.kill = () => { killed = true; };
  child.stdin.on('data', data => {
    const request = JSON.parse(String(data));
    if (!request.id) return;
    const result = request.method === 'initialize' ? {} : request.params.cursor
      ? { data: [{ model: 'second' }], nextCursor: null }
      : { data: [{ model: 'first', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: 'page2' };
    queueMicrotask(() => child.stdout.write(JSON.stringify({ id: request.id, result }) + '\n'));
  });
  const result = await codexCandidates({ spawnProcess: () => child });
  assert.deepEqual(result.options.map(x => x.id), ['first', 'second']);
  assert.deepEqual(result.options[0].reasoningEfforts, ['high']);
  assert.equal(killed, true);
});
