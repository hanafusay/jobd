import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function layerOf(file) {
  if (file.startsWith('src/core/')) return 'core';
  if (file.startsWith('src/store/')) return 'store';
  if (file.startsWith('src/runtime/')) return 'runtime';
  if (file.startsWith('src/observe/')) return 'observe';
  if (file.startsWith('src/notify/')) return 'notify';
  if (file.startsWith('src/api/')) return 'api';
  if (file.startsWith('adapters/')) return 'adapters';
  if (file.startsWith('bin/')) return 'bin';
  if (file.startsWith('scripts/')) return 'scripts';
  return null;
}

const ALLOWED = {
  core: new Set(['core']),
  store: new Set(['core']),
  runtime: new Set(['core']),
  observe: new Set(['core']),
  notify: new Set(['core']),
  api: new Set(['core']),
  adapters: new Set([]),
  bin: new Set(['core', 'store', 'runtime', 'observe', 'notify', 'api']),
  scripts: new Set(['core', 'store', 'runtime', 'observe', 'notify', 'api']),
};

function listMjs(dir) {
  const full = join(repoRoot, dir);
  if (!statSync(full).isDirectory()) return [];
  return readdirSync(full).flatMap((name) => {
    const p = join(dir, name);
    const abs = join(repoRoot, p);
    if (statSync(abs).isDirectory()) return listMjs(p);
    return p.endsWith('.mjs') ? [p] : [];
  });
}

function importsOf(file) {
  const source = readFileSync(join(repoRoot, file), 'utf8');
  return [...source.matchAll(/(?:from\s*|import\s*\(\s*|^import\s+)['"](\.{1,2}\/[^'"]+\.mjs)['"]/gm)]
    .map(([, spec]) => relative(repoRoot, resolve(repoRoot, dirname(file), spec)));
}

const files = [
  ...listMjs('src/core'),
  ...listMjs('src/store'),
  ...listMjs('src/runtime'),
  ...listMjs('src/observe'),
  ...listMjs('src/notify'),
  ...listMjs('src/api'),
  ...listMjs('adapters'),
  ...listMjs('bin'),
];

test('layer dependency directions', () => {
  const violations = [];
  for (const file of files) {
    const from = layerOf(file);
    if (!from) continue;
    for (const target of importsOf(file)) {
      const to = layerOf(target);
      if (!to) continue;
      if (from === to) continue;
      if (!ALLOWED[from].has(to)) violations.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('src never imports adapters', () => {
  const srcFiles = files.filter((f) => f.startsWith('src/'));
  const violations = [];
  for (const file of srcFiles) {
    for (const target of importsOf(file)) {
      if (target.startsWith('adapters/')) violations.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(violations, []);
});