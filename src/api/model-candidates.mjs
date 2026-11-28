import { spawn } from 'node:child_process';
import { basename } from 'node:path';

const claudeUrl = 'https://code.claude.com/docs/en/model-config.md';

export function parseClaudeAliases(markdown) {
  const section = markdown.split('### Model aliases')[1]?.split('\nThe `opus`')[0] ?? '';
  const ids = [...section.matchAll(/^\| \*\*`([^`]+)`\*\* \|/gm)].map(m => m[1]);
  if (!ids.includes('sonnet') || !ids.includes('opus')) throw new Error('Claude model catalog format changed');
  return ids.map(id => ({ id, label: id, reasoningEfforts: [] }));
}

export async function claudeCandidates(fetcher = fetch) {
  const response = await fetcher(claudeUrl, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Claude model catalog unavailable');
  return { source: claudeUrl, availability: 'official-aliases', options: parseClaudeAliases(await response.text()) };
}

export function codexCandidates({ spawnProcess = spawn, executable = process.env.CODEX_CLI_PATH || 'codex', timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(executable, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '', settled = false, requestId = 1;
    const options = [], cursors = new Set();
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      if (error) reject(error);
      else resolve({ source: 'codex-app-server:model/list', availability: 'runtime-catalog', options });
    };
    const timer = setTimeout(() => finish(new Error('Codex model catalog timed out')), timeoutMs);
    const send = value => child.stdin.write(`${JSON.stringify(value)}\n`);
    child.on('error', () => finish(new Error('Codex CLI unavailable')));
    child.stdin.on('error', () => finish(new Error('Codex catalog connection closed')));
    child.on('exit', () => finish(new Error('Codex catalog process exited')));
    child.stderr.resume();
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) return finish(new Error('Codex catalog response too large'));
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id !== requestId || settled) continue;
        if (message.error) return finish(new Error('Codex model catalog request failed'));
        if (requestId === 1) {
          send({ method: 'initialized' });
          send({ id: ++requestId, method: 'model/list', params: { limit: 100, includeHidden: false } });
          continue;
        }
        const result = message.result;
        if (!Array.isArray(result?.data)) return finish(new Error('Codex model catalog format changed'));
        for (const model of result.data) {
          if (typeof model.model !== 'string') return finish(new Error('Codex model ID missing'));
          options.push({ id: model.model, label: model.displayName ?? model.model, reasoningEfforts: (model.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort), isDefault: model.isDefault ?? false });
        }
        if (!result.nextCursor) return finish();
        if (cursors.has(result.nextCursor)) return finish(new Error('Codex catalog cursor repeated'));
        cursors.add(result.nextCursor);
        send({ id: ++requestId, method: 'model/list', params: { cursor: result.nextCursor, limit: 100, includeHidden: false } });
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'jobd-model-catalog', version: '1.0.0' } } });
  });
}

export function profileRuntime(profile) {
  const command = profile.command ?? [];
  if (basename(command[0] ?? '') === 'claude' || command.some(arg => basename(arg) === 'run-claude.mjs')) return 'claude';
  if (basename(command[0] ?? '') === 'codex' || command.some(arg => basename(arg) === 'run-codex.mjs')) return 'codex';
  return null;
}

export function createModelCatalog({ claude = claudeCandidates, codex = codexCandidates, ttlMs = 300000 } = {}) {
  const cache = new Map();
  return async (profile, configured = []) => {
    const runtime = profileRuntime(profile);
    if (!runtime) return { models: configured, modelOptions: configured.map(id => ({ id, label: id })), modelSource: 'configured-jobs', modelStatus: 'unsupported-runtime' };
    let cached = cache.get(runtime);
    if (!cached || cached.until < Date.now()) {
      cached = { until: Date.now() + ttlMs, promise: (runtime === 'claude' ? claude : codex)() };
      cache.set(runtime, cached);
    }
    try {
      const catalog = await cached.promise;
      const options = [...catalog.options];
      for (const id of configured) if (!options.some(o => o.id === id)) options.push({ id, label: id, configuredOnly: true });
      return { models: options.map(o => o.id), modelOptions: options, modelSource: catalog.source, modelStatus: catalog.availability };
    } catch {
      cache.delete(runtime);
      return { models: configured, modelOptions: configured.map(id => ({ id, label: id, configuredOnly: true })), modelSource: 'configured-jobs', modelStatus: 'unavailable', modelError: 'モデル候補を取得できません。CLIの導入・ログインと通信状態を確認してください。' };
    }
  };
}
