#!/usr/bin/env node
/**
 * Cross-platform Git hooks installer for SkyDuet.
 *
 * Configures `git config core.hooksPath .githooks` automatically during
 * `pnpm install` (via `apps/desktop/package.json` `prepare` script) or
 * manual execution. Never fails installation when run in CI or outside git.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

function isTruthyEnv(val) {
  if (!val) return false;
  const normalized = String(val).trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

function main() {
  if (isTruthyEnv(process.env.CI) || isTruthyEnv(process.env.SKIP_GIT_HOOKS)) {
    return;
  }

  let repoRoot = '';
  try {
    repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return;
  }

  if (!repoRoot) {
    return;
  }

  const hookFile = path.join(repoRoot, '.githooks', 'commit-msg');
  if (!fs.existsSync(hookFile)) {
    return;
  }

  try {
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    process.stdout.write(
      '[setup-githooks] Configured git core.hooksPath = .githooks\n'
    );
  } catch {
    // Never break pnpm install if git config cannot be written.
  }
}

main();
