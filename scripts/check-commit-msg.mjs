#!/usr/bin/env node
/**
 * SkyDuet Commit Message & Author Email Governance Checker
 *
 * Zero external dependencies; uses only Node.js built-in modules.
 * Compatible with macOS, Linux, and Windows.
 *
 * Usage:
 *   node scripts/check-commit-msg.mjs --file <path> [--skip-author-check]
 *   node scripts/check-commit-msg.mjs --range <revRange>
 *   node scripts/check-commit-msg.mjs --self-test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const ALLOWED_TYPES = Object.freeze([
  'feat',
  'fix',
  'perf',
  'refactor',
  'docs',
  'test',
  'ci',
  'chore',
  'build',
  'style',
]);

export const ALLOWED_SCOPES = Object.freeze([
  'core',
  'platform',
  'desktop',
  'ui',
  'ai',
  'i18n',
  'docs',
  'test',
  'ci',
  'release',
]);

export const BLOCKED_PERSONAL_EMAIL_DOMAINS = Object.freeze([
  'gmail.com',
  'qq.com',
  '163.com',
  '126.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'yahoo.com',
  'foxmail.com',
  'sina.com',
]);

const ALLOWED_TYPE_SET = new Set(ALLOWED_TYPES);
const ALLOWED_SCOPE_SET = new Set(ALLOWED_SCOPES);

const MIN_DESC_LEN = 8;
const MAX_DESC_LEN = 100;
const RECOMMENDED_MAX_HEADER_LEN = 120;

// CJK ideographs + CJK/full-width punctuation (applied only to the subject line)
const CJK_TITLE_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const MERGE_TITLE_RE = /^Merge\s+\S+/;
const REVERT_TITLE_RE = /^Revert\s+"[^"]+"/;
const SCISSORS_LINE_RE = /^#\s*-+\s*>8\s*-+\s*$/;

// Matches local absolute user paths while avoiding web URLs (https://.../users/...)
// and preventing false drive-letter captures such as `Path:/Users/alice/foo` -> `h:/Users/alice/`.
const POSIX_HOME_PATH_RE =
  /(?:^|[\s"'`(\[=,:;]|file:\/\/)(\/(?:Users|home)\/[A-Za-z0-9._-]+\/)/gi;
const WINDOWS_USER_PATH_RE =
  /(?<![A-Za-z0-9])([A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[A-Za-z0-9._-]+(?:\\{1,2}|\/))/gi;

/**
 * Strip UTF-8 BOM, git commit-msg comments, and `git commit -v` scissors diff section.
 */
export function normalizeCommitMessage(rawText) {
  const normalized = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const kept = [];

  for (const line of lines) {
    if (SCISSORS_LINE_RE.test(line)) {
      break;
    }
    if (line.startsWith('#')) {
      continue;
    }
    kept.push(line);
  }

  while (kept.length > 0 && kept[0].trim() === '') {
    kept.shift();
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') {
    kept.pop();
  }

  return kept.join('\n');
}

/**
 * Detect leaked local absolute user paths in a text block.
 */
export function findLeakedPaths(text) {
  const found = [];
  const source = String(text ?? '');

  for (const match of source.matchAll(POSIX_HOME_PATH_RE)) {
    if (match[1]) {
      found.push(match[1]);
    }
  }
  for (const match of source.matchAll(WINDOWS_USER_PATH_RE)) {
    if (match[1]) {
      found.push(match[1]);
    }
  }

  return [...new Set(found)];
}

/**
 * Parse author email from `git var GIT_AUTHOR_IDENT` output (`Name <email> timestamp tz`).
 */
export function parseAuthorEmailFromGitIdent(identOutput) {
  const match = String(identOutput ?? '').match(
    /<([^>\r\n]*)>\s+\d+\s+[+-]\d{4}\s*$/
  );
  return match ? match[1].trim() : null;
}

/**
 * Resolve the effective author email for the current local git commit.
 * Returns null if git is unavailable or invoked outside a git repository.
 */
export function resolveLocalAuthorEmail() {
  try {
    const out = execFileSync('git', ['var', 'GIT_AUTHOR_IDENT'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseAuthorEmailFromGitIdent(out);
  } catch {
    return null;
  }
}

/**
 * Validate a commit message (subject + body).
 */
export function validateCommitMessage(rawMessage) {
  const errors = [];
  const warnings = [];
  const cleaned = normalizeCommitMessage(rawMessage);

  if (!cleaned) {
    return {
      ok: false,
      header: '',
      errors: [
        'Commit message is empty. (提交信息为空，请填写符合 Conventional Commits 的英文标题。)',
      ],
      warnings,
    };
  }

  const [headerLine] = cleaned.split('\n');
  const header = headerLine.trim();

  // Always check the full message (subject + body) for local path leaks.
  const leakedPaths = findLeakedPaths(cleaned);
  if (leakedPaths.length > 0) {
    errors.push(
      `Local absolute user path detected: ${leakedPaths.join(', ')}. (检测到本机绝对用户路径泄露，请改用相对路径或占位符。)`
    );
  }

  // Allow Git auto-generated Merge and Revert titles.
  if (MERGE_TITLE_RE.test(header) || REVERT_TITLE_RE.test(header)) {
    return {
      ok: errors.length === 0,
      header,
      errors,
      warnings,
    };
  }

  // Reject Chinese characters and full-width punctuation in the commit subject line.
  if (CJK_TITLE_RE.test(header)) {
    errors.push(
      'Commit subject must be in English and must not contain Chinese characters or full-width punctuation. (提交标题须统一使用英文及半角标点，禁止包含中文字符或全角标点。)'
    );
  }

  // Parse Conventional Commits header: type(scope)!: description
  const match = header.match(/^([a-zA-Z0-9_-]+)(?:\(([^)]*)\))?(!)?:(\s*)(.*)$/);
  if (!match) {
    errors.push(
      'Subject does not follow Conventional Commits format `<type>(<scope>): <description>`. (标题不符合 Conventional Commits 格式。)'
    );
    return {
      ok: false,
      header,
      errors,
      warnings,
    };
  }

  const [, type, scope, , separatorSpace, rawDescription] = match;

  if (!ALLOWED_TYPE_SET.has(type)) {
    errors.push(
      `Invalid commit type "${type}". Allowed types: ${ALLOWED_TYPES.join(', ')}. (非法的提交类型 "${type}"。)`
    );
  }

  if (scope !== undefined) {
    if (!scope || !ALLOWED_SCOPE_SET.has(scope)) {
      errors.push(
        `Invalid commit scope "${scope}". Allowed single scopes: ${ALLOWED_SCOPES.join(', ')}. (非法的 scope "${scope}"，仅允许白名单内的单个 scope。)`
      );
    }
  }

  if (separatorSpace !== ' ') {
    errors.push(
      'Expected exactly one space after colon (`: `). (冒号后须保留且仅保留一个英文空格。)'
    );
  }

  const description = rawDescription.trim();
  if (description.length < MIN_DESC_LEN) {
    errors.push(
      `Commit description is too short (${description.length} chars; minimum is ${MIN_DESC_LEN}). (标题描述过短，至少需要 ${MIN_DESC_LEN} 个字符。)`
    );
  } else if (description.length > MAX_DESC_LEN) {
    errors.push(
      `Commit description is too long (${description.length} chars; maximum is ${MAX_DESC_LEN}). (标题描述过长，最多允许 ${MAX_DESC_LEN} 个字符。)`
    );
  }

  if (description.endsWith('.')) {
    errors.push(
      'Commit subject must not end with a trailing period `.`. (提交标题末尾不得加英文句号 `.`。)'
    );
  }

  if (header.length > RECOMMENDED_MAX_HEADER_LEN) {
    warnings.push(
      `Commit subject is ${header.length} chars (recommended <= ${RECOMMENDED_MAX_HEADER_LEN}). (整行标题超过建议长度 ${RECOMMENDED_MAX_HEADER_LEN} 字符。)`
    );
  }

  return {
    ok: errors.length === 0,
    header,
    errors,
    warnings,
  };
}

/**
 * Validate commit author email against personal email domain leakage.
 */
export function validateAuthorEmail(rawEmail) {
  const email = String(rawEmail ?? '').trim().toLowerCase();
  const atIndex = email.lastIndexOf('@');

  if (!email || atIndex <= 0 || atIndex === email.length - 1) {
    return {
      ok: false,
      errors: [
        `Invalid author email "${rawEmail ?? ''}". (提交作者邮箱格式无效，请配置 GitHub noreply 邮箱。)`,
      ],
    };
  }

  const domain = email.slice(atIndex + 1);

  if (
    domain === 'users.noreply.github.com' ||
    domain.endsWith('.users.noreply.github.com') ||
    domain.endsWith('.local')
  ) {
    return { ok: true, errors: [] };
  }

  const blocked = BLOCKED_PERSONAL_EMAIL_DOMAINS.find(
    (d) => domain === d || domain.endsWith(`.${d}`)
  );

  if (blocked) {
    return {
      ok: false,
      errors: [
        `Personal email domain "${domain}" is not allowed in commit history. Use a GitHub noreply address (*@users.noreply.github.com) instead. (禁止使用个人邮箱域名 "${domain}"，请改为 GitHub noreply 邮箱。)`,
      ],
    };
  }

  return { ok: true, errors: [] };
}

function printFixExamples(stream = process.stderr) {
  stream.write(
    [
      '',
      'Fix examples (修正示例):',
      '  feat(core): add harmonic transposition guard for harp',
      '  fix(platform): release hotkey hook cleanly on exit',
      '  docs: update commit governance hook instructions',
      '  git config user.email "<id>+<username>@users.noreply.github.com"',
      '',
    ].join('\n')
  );
}

function runFileCheck(filePath, { skipAuthorCheck = false } = {}) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    process.stderr.write(
      `[check-commit-msg] Commit message file not found: ${resolved}\n`
    );
    return 1;
  }

  const content = fs.readFileSync(resolved, 'utf8');
  const result = validateCommitMessage(content);
  const allErrors = [...result.errors];

  if (!skipAuthorCheck) {
    const localAuthorEmail = resolveLocalAuthorEmail();
    if (localAuthorEmail !== null) {
      const emailResult = validateAuthorEmail(localAuthorEmail);
      allErrors.push(...emailResult.errors);
    }
  }

  for (const warning of result.warnings) {
    process.stderr.write(`[check-commit-msg] WARN: ${warning}\n`);
  }

  if (allErrors.length > 0) {
    process.stderr.write('[check-commit-msg] Commit validation failed:\n');
    if (result.header) {
      process.stderr.write(`  Subject: ${result.header}\n`);
    }
    for (const err of allErrors) {
      process.stderr.write(`  - ${err}\n`);
    }
    printFixExamples(process.stderr);
    return 1;
  }

  process.stdout.write(`[check-commit-msg] OK: ${result.header}\n`);
  return 0;
}

function runRangeCheck(revRange) {
  let output;
  try {
    output = execFileSync(
      'git',
      ['log', '--no-merges', '--format=%H%x1f%an%x1f%ae%x1f%B%x1e', revRange],
      {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : String(err);
    process.stderr.write(
      `[check-commit-msg] Failed to read git log for range "${revRange}": ${stderr}\n`
    );
    return 1;
  }

  const records = output
    .split('\x1e')
    .map((entry) => entry.replace(/^\n+/, ''))
    .filter((entry) => entry.trim().length > 0);

  if (records.length === 0) {
    process.stdout.write(
      `[check-commit-msg] No non-merge commits found in range "${revRange}"; skipping.\n`
    );
    return 0;
  }

  let failedCount = 0;

  for (const record of records) {
    const [hash = '', authorName = '', authorEmail = '', ...bodyParts] =
      record.split('\x1f');
    const rawBody = bodyParts.join('\x1f');
    const shortHash = hash.trim().slice(0, 8) || '<unknown>';

    const msgResult = validateCommitMessage(rawBody);
    const emailResult = validateAuthorEmail(authorEmail);
    const allErrors = [...msgResult.errors, ...emailResult.errors];

    for (const warning of msgResult.warnings) {
      process.stderr.write(
        `[check-commit-msg] WARN (${shortHash}): ${warning}\n`
      );
    }

    if (allErrors.length > 0) {
      failedCount += 1;
      process.stderr.write(
        `[check-commit-msg] FAIL ${shortHash} (${authorName} <${authorEmail}>): ${msgResult.header || '<empty>'}\n`
      );
      for (const err of allErrors) {
        process.stderr.write(`  - ${err}\n`);
      }
    }
  }

  if (failedCount > 0) {
    printFixExamples(process.stderr);
    process.stderr.write(
      `[check-commit-msg] ${failedCount}/${records.length} commit(s) failed governance checks.\n`
    );
    return 1;
  }

  process.stdout.write(
    `[check-commit-msg] Checked ${records.length} commit(s) in range "${revRange}": all passed.\n`
  );
  return 0;
}

function runSelfTest() {
  const cases = [
    {
      name: 'valid commit with allowed scope',
      run: () =>
        validateCommitMessage('feat(core): add multi-track score split guard')
          .ok === true,
    },
    {
      name: 'valid commit without scope',
      run: () =>
        validateCommitMessage('docs: document git hook installation steps')
          .ok === true,
    },
    {
      name: 'valid breaking commit with scope and bang',
      run: () =>
        validateCommitMessage('feat(platform)!: drop legacy polling fallback')
          .ok === true,
    },
    {
      name: 'valid breaking commit without scope',
      run: () =>
        validateCommitMessage('refactor!: standardize diagnostic payload schema')
          .ok === true,
    },
    {
      name: 'reject invalid commit type',
      run: () =>
        validateCommitMessage('update(ui): refresh overlay button labels')
          .ok === false,
    },
    {
      name: 'reject uppercase commit type',
      run: () =>
        validateCommitMessage('FEAT(core): uppercase type should fail').ok ===
        false,
    },
    {
      name: 'reject invalid commit scope',
      run: () =>
        validateCommitMessage('feat(overlay): allow solo mixdown selection')
          .ok === false,
    },
    {
      name: 'reject uppercase commit scope',
      run: () =>
        validateCommitMessage('feat(CORE): uppercase scope should fail').ok ===
        false,
    },
    {
      name: 'reject multiple scopes',
      run: () =>
        validateCommitMessage('feat(core,ui): synchronize active track state')
          .ok === false,
    },
    {
      name: 'reject missing space after colon',
      run: () =>
        validateCommitMessage('feat(core):missing space after colon').ok ===
        false,
    },
    {
      name: 'reject double space after colon',
      run: () =>
        validateCommitMessage('feat(core):  double space after colon').ok ===
        false,
    },
    {
      name: 'reject empty message and comment-only message',
      run: () =>
        validateCommitMessage('').ok === false &&
        validateCommitMessage('# only comment line\n# second comment\n').ok ===
          false,
    },
    {
      name: 'reject Chinese characters in commit title',
      run: () =>
        validateCommitMessage('fix(ui): 修复悬浮窗拖拽失效问题').ok === false,
    },
    {
      name: 'reject full-width CJK punctuation in title but allow in body',
      run: () =>
        validateCommitMessage('fix(ui): update overlay，dialog layout').ok ===
          false &&
        validateCommitMessage(
          'fix(ui): update overlay dialog layout\n\n补充说明：正文允许中文与全角标点。'
        ).ok === true,
    },
    {
      name: 'enforce exact description length boundaries (7 reject, 8 allow, 100 allow, 101 reject)',
      run: () =>
        validateCommitMessage(`fix(ui): ${'a'.repeat(7)}`).ok === false &&
        validateCommitMessage(`fix(ui): ${'a'.repeat(8)}`).ok === true &&
        validateCommitMessage(`feat(core): ${'a'.repeat(100)}`).ok === true &&
        validateCommitMessage(`feat(core): ${'a'.repeat(101)}`).ok === false,
    },
    {
      name: 'reject trailing period in subject',
      run: () =>
        validateCommitMessage('fix(ai): release sidecar lock before exit.')
          .ok === false,
    },
    {
      name: 'strip UTF-8 BOM before comment lines',
      run: () =>
        validateCommitMessage(
          '\uFEFF# leading comment with BOM\nfeat(core): strip utf8 bom before parsing'
        ).ok === true,
    },
    {
      name: 'accept Windows CRLF multi-line commit body',
      run: () =>
        validateCommitMessage(
          'feat(desktop): preserve crlf commit body support\r\n\r\nLine one of body.\r\nLine two of body.\r\n'
        ).ok === true,
    },
    {
      name: 'reject macOS /Users/foo/ absolute path leak in body',
      run: () =>
        validateCommitMessage(
          'fix(desktop): sanitize diagnostic log path\n\nRepro file: /Users/foo/Desktop/test.mid'
        ).ok === false,
    },
    {
      name: 'reject Linux /home/foo/ absolute path leak in body',
      run: () =>
        validateCommitMessage(
          'fix(ci): resolve cache path cleanly\n\nSaw /home/alice/work/sky-duet in logs'
        ).ok === false,
    },
    {
      name: 'reject Windows C:\\Users\\foo\\ absolute path leak in body',
      run: () =>
        validateCommitMessage(
          'fix(platform): redact windows log paths\n\nExample: C:\\Users\\foo\\AppData\\SkyDuet'
        ).ok === false,
    },
    {
      name: 'reject Windows C:/Users/foo/ forward-slash path leak in body',
      run: () =>
        validateCommitMessage(
          'fix(platform): handle forward-slash user paths\n\nExample: c:/users/foo/Documents/test.mid'
        ).ok === false,
    },
    {
      name: 'avoid dirty drive-letter capture on Path:/Users/alice/foo',
      run: () => {
        const hits = findLeakedPaths('Path:/Users/alice/foo');
        return hits.length === 1 && hits[0] === '/Users/alice/';
      },
    },
    {
      name: 'allow URLs containing /users/ segment without false positive',
      run: () =>
        validateCommitMessage(
          'docs(ci): link github api user endpoint\n\nRef: https://api.github.com/users/octocat/repos'
        ).ok === true,
    },
    {
      name: 'reject empty author email and subdomain of blocked personal domain',
      run: () =>
        validateAuthorEmail('').ok === false &&
        validateAuthorEmail('user@sub.gmail.com').ok === false,
    },
    {
      name: 'reject personal gmail.com author email',
      run: () => validateAuthorEmail('developer@gmail.com').ok === false,
    },
    {
      name: 'reject personal qq.com author email',
      run: () => validateAuthorEmail('123456789@qq.com').ok === false,
    },
    {
      name: 'allow GitHub noreply author email',
      run: () =>
        validateAuthorEmail('123456+octocat@users.noreply.github.com').ok ===
        true,
    },
    {
      name: 'allow .local internal AI attribution emails',
      run: () =>
        validateAuthorEmail('assistant@ai.local').ok === true &&
        validateAuthorEmail('agent@skyduet.local').ok === true &&
        validateAuthorEmail('worker@agy.local').ok === true,
    },
    {
      name: 'parse author email from git var GIT_AUTHOR_IDENT output',
      run: () =>
        parseAuthorEmailFromGitIdent(
          'Octocat <12345+octocat@users.noreply.github.com> 1798369258 +0800'
        ) === '12345+octocat@users.noreply.github.com' &&
        parseAuthorEmailFromGitIdent('NoEmail <> 1798369258 +0800') === '',
    },
    {
      name: 'allow Git auto-generated Merge title',
      run: () =>
        validateCommitMessage(
          'Merge pull request #42 from owner/feat/governance'
        ).ok === true,
    },
    {
      name: 'allow Git auto-generated Revert title',
      run: () =>
        validateCommitMessage(
          'Revert "feat(core): add experimental harmonic guard"'
        ).ok === true,
    },
    {
      name: 'strip comments and git commit -v scissors diff section',
      run: () =>
        validateCommitMessage(
          [
            '# Leading comment ignored',
            'chore(ci): add local commit-msg hook check',
            '',
            '# Please enter the commit message for your changes.',
            '# ------------------------ >8 ------------------------',
            'diff --git a/foo b/foo',
            '+/Users/ignored-in-diff/project',
          ].join('\n')
        ).ok === true,
    },
  ];

  let passed = 0;
  for (const tc of cases) {
    let ok = false;
    try {
      ok = Boolean(tc.run());
    } catch {
      ok = false;
    }
    const status = ok ? 'PASS' : 'FAIL';
    process.stdout.write(`[self-test] ${status}: ${tc.name}\n`);
    if (ok) {
      passed += 1;
    }
  }

  process.stdout.write(
    `[self-test] Summary: ${passed}/${cases.length} passed.\n`
  );
  return passed === cases.length ? 0 : 1;
}

function printUsage(stream = process.stderr) {
  stream.write(
    [
      'Usage:',
      '  node scripts/check-commit-msg.mjs --file <path> [--skip-author-check]',
      '  node scripts/check-commit-msg.mjs --range <revRange>',
      '  node scripts/check-commit-msg.mjs --self-test',
      '',
    ].join('\n')
  );
}

function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printUsage(args.length === 0 ? process.stderr : process.stdout);
    return args.length === 0 ? 1 : 0;
  }

  if (args[0] === '--self-test' && args.length === 1) {
    return runSelfTest();
  }

  if (args[0] === '--range' && args[1] && args.length === 2) {
    return runRangeCheck(args[1]);
  }

  if (args.includes('--file')) {
    let filePath = null;
    let skipAuthorCheck = false;

    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--file') {
        if (filePath !== null || !args[i + 1] || args[i + 1].startsWith('--')) {
          process.stderr.write(
            `[check-commit-msg] Invalid --file usage: ${args.join(' ')}\n`
          );
          printUsage(process.stderr);
          return 1;
        }
        filePath = args[i + 1];
        i += 1;
      } else if (args[i] === '--skip-author-check') {
        skipAuthorCheck = true;
      } else {
        process.stderr.write(
          `[check-commit-msg] Unknown argument: ${args[i]}\n`
        );
        printUsage(process.stderr);
        return 1;
      }
    }

    return runFileCheck(filePath, { skipAuthorCheck });
  }

  process.stderr.write(
    `[check-commit-msg] Invalid arguments: ${args.join(' ')}\n`
  );
  printUsage(process.stderr);
  return 1;
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  process.exitCode = main(process.argv);
}
