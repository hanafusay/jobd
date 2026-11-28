import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function git(args, cwd, extraEnv = {}) {
  return execFileAsync('git', args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
  }).then((r) => r.stdout.trim());
}

export function expandHome(p) {
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

export async function repoHasDirtyWorktree(repoPath) {
  const status = await git(['status', '--porcelain'], repoPath);
  return status.length > 0;
}

export async function hasUnpushedCommits(repoPath) {
  try {
    const out = await git(['log', '@{u}..HEAD', '--oneline'], repoPath);
    return out.length > 0;
  } catch {
    return false;
  }
}

function httpsRewriteEnv(repo) {
  try {
    const url = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
    if (!url.startsWith('git@github.com:')) return {};
    const https = url.replace('git@github.com:', 'https://github.com/').replace(/\.git$/, '.git');
    return {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${https}.insteadOf`,
      GIT_CONFIG_VALUE_0: url,
    };
  } catch {
    return {};
  }
}

export async function createEphemeralWorktree(exec) {
  const wt = exec.worktree;
  if (!wt) return { cwd: exec.cwd ? expandHome(exec.cwd) : process.cwd(), cleanup: async () => ({}) };
  const repo = expandHome(wt.repo);
  const root = expandHome(wt.root ?? '~/Repositories/.jobd-worktrees');
  mkdirSync(root, { recursive: true });
  const id = randomUUID().slice(0, 8);
  const path = join(root, `${id}-worktree`);
  const baseRef = wt.baseRef ?? 'origin/main';
  if (String(baseRef).startsWith('-')) throw new Error('invalid baseRef');
  const rewriteEnv = wt.githubHttpsRewrite !== false ? httpsRewriteEnv(repo) : {};

  await git(['fetch', 'origin'], repo, rewriteEnv);
  await git(['worktree', 'add', '-B', `jobd/${id}`, path, baseRef], repo, rewriteEnv);

  const cleanup = async (force = false) => {
    const dirty = await repoHasDirtyWorktree(path);
    const unpushed = await hasUnpushedCommits(path);
    if (!force && (dirty || unpushed)) {
      return { kept: true, reason: dirty ? 'dirty-worktree' : 'unpushed-commits', path };
    }
    try {
      await git(['worktree', 'remove', '--force', path], repo);
    } catch {
      if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    }
    try { await git(['branch', '-D', `jobd/${id}`], repo); } catch { /* noop */ }
    return { kept: false, path };
  };
  return { cwd: path, cleanup, worktreeId: id };
}

export function isGitAvailable() {
  const r = spawnSync('git', ['--version'], { encoding: 'utf8' });
  return r.status === 0;
}