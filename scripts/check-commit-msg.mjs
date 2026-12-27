#!/usr/bin/env node
/**
 * SkyDuet Commit Message Governance Checker
 *
 * Zero external dependencies; uses only Node.js built-in modules.
 * Compatible with macOS, Linux, and Windows.
 *
 * Usage:
 *   node scripts/check-commit-msg.mjs --file <path>
 *   node scripts/check-commit-msg.mjs --title "<subject>"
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
  'tauri',
  'ui',
  'ai',
  'audio',
  'i18n',
  'deps',
  'release',
]);

const ALLOWED_TYPE_SET = new Set(ALLOWED_TYPES);
const ALLOWED_SCOPE_SET = new Set(ALLOWED_SCOPES);

const MIN_DESC_LEN = 4;
const MAX_DESC_LEN = 100;
const MAX_HEADER_LEN = 120;

// At least one Simplified/Common CJK ideograph required in core description.
const CHINESE_CHAR_RE = /[\u4e00-\u9fff]/;

// Git auto-generated or rebase-autosquash commits allowed to bypass Conventional Commits syntax.
const MERGE_TITLE_RE = /^Merge\s+\S+/;
const REVERT_TITLE_RE = /^Revert\s+(?:"[^"]+"|'[^']+')/;
const AUTOSQUASH_TITLE_RE = /^(?:fixup|squash|amend)!\s+\S+/;

// GitHub PR Squash Merge trailing PR reference, e.g. ` (#123)`.
const PR_NUMBER_SUFFIX_RE = /\s+\(#\d+\)$/;

// `git commit -v` scissors line.
const SCISSORS_LINE_RE = /^#\s*-+\s*>8\s*-+\s*$/;

// Matches local absolute user paths while avoiding web URLs (https://.../users/...)
// and preventing false drive-letter captures such as `Path:/Users/alice/foo` -> `h:/Users/alice/`.
const POSIX_HOME_PATH_RE =
  /(?:^|[\s"'`(\[=,:;：]|file:\/\/)(\/(?:Users|home)\/[A-Za-z0-9._-]+\/)/gi;
const WINDOWS_USER_PATH_RE =
  /(?<![A-Za-z0-9])([A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[A-Za-z0-9._-]+(?:\\{1,2}|\/))/gi;

/**
 * Strip UTF-8 BOM, normalize line endings, and optionally strip git comments & `-v` scissors diff.
 */
export function normalizeCommitMessage(rawText, { stripComments = true } = {}) {
  const normalized = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const kept = [];

  for (const line of lines) {
    if (stripComments) {
      if (SCISSORS_LINE_RE.test(line)) {
        break;
      }
      if (line.startsWith('#')) {
        continue;
      }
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
 * Validate a commit message (subject + optional body) or PR title.
 */
export function validateCommitMessage(rawMessage, options = {}) {
  const { stripComments = true } = options;
  const errors = [];
  const warnings = [];
  const cleaned = normalizeCommitMessage(rawMessage, { stripComments });

  if (!cleaned) {
    return {
      ok: false,
      header: '',
      errors: [
        'Commit message is empty. (提交信息为空，请填写符合 Conventional Commits 的中文标题。)',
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

  // Allow Git auto-generated and autosquash titles.
  if (
    MERGE_TITLE_RE.test(header) ||
    REVERT_TITLE_RE.test(header) ||
    AUTOSQUASH_TITLE_RE.test(header)
  ) {
    return {
      ok: errors.length === 0,
      header,
      errors,
      warnings,
    };
  }

  // Parse Conventional Commits header: type(scope)!: description
  const match = header.match(/^([a-zA-Z0-9_-]+)(?:\(([^)]*)\))?(!)?:(\s*)(.*)$/);
  if (!match) {
    errors.push(
      'Subject does not follow Conventional Commits format `<type>(<scope>): <中文描述>` or `<type>: <中文描述>`. (标题不符合 Conventional Commits 格式，注意冒号须为英文半角 `:`。)'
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
        `Invalid commit scope "${scope}". Allowed single module scopes: ${ALLOWED_SCOPES.join(', ')} (omit scope for docs/test/ci). (非法的 scope "${scope}"，仅允许白名单内的单个模块 scope；docs/test/ci 请直接省略 scope。)`
      );
    }
  }

  if (separatorSpace !== ' ') {
    errors.push(
      'Expected exactly one space after colon (`: `). (冒号后须保留且仅保留一个英文空格。)'
    );
  }

  // Strip optional PR Squash Merge trailing ` (#123)` before checking core description.
  const trimmedDescription = rawDescription.trim();
  const coreDescription = trimmedDescription
    .replace(PR_NUMBER_SUFFIX_RE, '')
    .trim();

  const coreLength = Array.from(coreDescription).length;
  if (coreLength < MIN_DESC_LEN) {
    errors.push(
      `Commit description is too short (${coreLength} chars; minimum is ${MIN_DESC_LEN}). (标题核心描述过短，至少需要 ${MIN_DESC_LEN} 个字符。)`
    );
  } else if (coreLength > MAX_DESC_LEN) {
    errors.push(
      `Commit description is too long (${coreLength} chars; maximum is ${MAX_DESC_LEN}). (标题核心描述过长，最多允许 ${MAX_DESC_LEN} 个字符。)`
    );
  }

  if (coreDescription && !CHINESE_CHAR_RE.test(coreDescription)) {
    errors.push(
      'Commit description must be written primarily in Simplified Chinese (at least one Chinese character required; English technical terms are allowed). (提交标题须以简体中文为主，至少包含一个汉字，允许自然夹带英文技术术语或代码标识，禁止纯英文描述。)'
    );
  }

  if (coreDescription.endsWith('.') || coreDescription.endsWith('。')) {
    errors.push(
      'Commit subject must not end with a trailing period `.` or `。`. (提交标题核心描述末尾不得带英文句号 `.` 或中文句号 `。`。)'
    );
  }

  const headerLength = Array.from(header).length;
  if (headerLength > MAX_HEADER_LEN) {
    errors.push(
      `Commit subject line is too long (${headerLength} chars; maximum is ${MAX_HEADER_LEN}). (整行标题超过最大长度限制 ${MAX_HEADER_LEN} 字符。)`
    );
  }

  return {
    ok: errors.length === 0,
    header,
    errors,
    warnings,
  };
}

function printFixExamples(stream = process.stderr) {
  stream.write(
    [
      '',
      'Fix examples (修正示例):',
      '  feat(core): 新增竖琴移调越界保护',
      '  fix(ui): 修复弹窗按 Esc 无法关闭',
      '  docs: 更新提交规范与本地钩子安装说明',
      '  ci: 改为校验 PR 标题与主分支合并提交',
      '',
    ].join('\n')
  );
}

function reportValidationResult(result, label = 'Commit') {
  for (const warning of result.warnings) {
    process.stderr.write(`[check-commit-msg] WARN: ${warning}\n`);
  }

  if (!result.ok) {
    process.stderr.write(`[check-commit-msg] ${label} validation failed:\n`);
    if (result.header) {
      process.stderr.write(`  Subject: ${result.header}\n`);
    }
    for (const err of result.errors) {
      process.stderr.write(`  - ${err}\n`);
    }
    printFixExamples(process.stderr);
    return 1;
  }

  process.stdout.write(`[check-commit-msg] OK: ${result.header}\n`);
  return 0;
}

function runFileCheck(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    process.stderr.write(
      `[check-commit-msg] Commit message file not found: ${resolved}\n`
    );
    return 1;
  }

  const content = fs.readFileSync(resolved, 'utf8');
  const result = validateCommitMessage(content, { stripComments: true });
  return reportValidationResult(result, 'Commit');
}

function runTitleCheck(title) {
  const result = validateCommitMessage(title, { stripComments: false });
  return reportValidationResult(result, 'Title');
}

function runRangeCheck(revRange) {
  let output;
  try {
    output = execFileSync(
      'git',
      ['log', '--no-merges', '--format=%H%x1f%an%x1f%B%x1e', revRange],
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
    const [hash = '', authorName = '', ...bodyParts] = record.split('\x1f');
    const rawBody = bodyParts.join('\x1f');
    const shortHash = hash.trim().slice(0, 8) || '<unknown>';

    const msgResult = validateCommitMessage(rawBody, { stripComments: true });

    for (const warning of msgResult.warnings) {
      process.stderr.write(
        `[check-commit-msg] WARN (${shortHash}): ${warning}\n`
      );
    }

    if (!msgResult.ok) {
      failedCount += 1;
      process.stderr.write(
        `[check-commit-msg] FAIL ${shortHash} (${authorName}): ${msgResult.header || '<empty>'}\n`
      );
      for (const err of msgResult.errors) {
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
      name: 'valid pure Chinese commit with allowed module scope',
      run: () =>
        validateCommitMessage('feat(core): 新增多轨曲谱自动拆分保护').ok ===
        true,
    },
    {
      name: 'valid Chinese commit mixed with English technical terms and keys',
      run: () =>
        validateCommitMessage('fix(ui): 修复弹窗按 Esc 无法关闭').ok === true,
    },
    {
      name: 'valid commit without scope (docs/test/ci)',
      run: () =>
        validateCommitMessage('docs: 更新说明文档与开发指南').ok === true &&
        validateCommitMessage('test: 补充移调算法边界单元测试').ok === true &&
        validateCommitMessage('ci: 调整 PR 标题门禁校验逻辑').ok === true,
    },
    {
      name: 'valid commits covering all 8 allowed module scopes',
      run: () =>
        ALLOWED_SCOPES.every(
          (scope) =>
            validateCommitMessage(`chore(${scope}): 更新模块基础配置`).ok ===
            true
        ),
    },
    {
      name: 'valid breaking commit with scope and bang',
      run: () =>
        validateCommitMessage('feat(tauri)!: 调整诊断上报 IPC 参数结构').ok ===
        true,
    },
    {
      name: 'valid breaking commit without scope',
      run: () =>
        validateCommitMessage('feat!: 重构离线配置默认存储结构').ok === true,
    },
    {
      name: 'valid PR squash merge title with (#43) suffix',
      run: () =>
        validateCommitMessage('fix(ui): 修复标题 (#43)').ok === true &&
        validateCommitMessage('feat(audio): 支持 WASAPI 回环设备切换 (#128)')
          .ok === true,
    },
    {
      name: 'reject pure English commit description',
      run: () =>
        validateCommitMessage('feat(core): add multi-track score split guard')
          .ok === false &&
        validateCommitMessage('fix(ui): close modal on Esc key (#43)').ok ===
          false,
    },
    {
      name: 'reject invalid commit type',
      run: () =>
        validateCommitMessage('update(ui): 刷新悬浮窗按钮文案').ok === false,
    },
    {
      name: 'reject uppercase commit type',
      run: () =>
        validateCommitMessage('FEAT(core): 大写类型应当被拒绝').ok === false,
    },
    {
      name: 'reject removed legacy scopes (docs/test/ci/platform/desktop)',
      run: () =>
        validateCommitMessage('docs(docs): 更新贡献说明').ok === false &&
        validateCommitMessage('test(test): 新增回归用例').ok === false &&
        validateCommitMessage('ci(ci): 优化工作流步骤').ok === false &&
        validateCommitMessage('fix(platform): 修复热键释放问题').ok === false &&
        validateCommitMessage('feat(desktop): 调整桌面窗口标题').ok === false,
    },
    {
      name: 'reject unknown or uppercase or empty scope',
      run: () =>
        validateCommitMessage('feat(overlay): 支持悬浮窗单轨独奏').ok ===
          false &&
        validateCommitMessage('feat(CORE): 大写模块名应被拒绝').ok === false &&
        validateCommitMessage('feat(): 空括号模块名应被拒绝').ok === false,
    },
    {
      name: 'reject multiple comma-separated scopes',
      run: () =>
        validateCommitMessage('feat(core,ui): 同步当前激活音轨状态').ok ===
        false,
    },
    {
      name: 'reject missing or double space after colon and full-width colon',
      run: () =>
        validateCommitMessage('feat(core):缺少冒号后空格').ok === false &&
        validateCommitMessage('feat(core):  冒号后多于一个空格').ok === false &&
        validateCommitMessage('feat(core)：使用了全角冒号').ok === false,
    },
    {
      name: 'reject empty message and comment-only message',
      run: () =>
        validateCommitMessage('').ok === false &&
        validateCommitMessage('# only comment line\n# second comment\n').ok ===
          false,
    },
    {
      name: 'enforce core description length boundaries (3 reject, 4 allow, 100 allow, 101 reject)',
      run: () =>
        validateCommitMessage(`fix(ui): ${'测'.repeat(3)}`).ok === false &&
        validateCommitMessage(`fix(ui): ${'测'.repeat(4)}`).ok === true &&
        validateCommitMessage(`feat(core): ${'测'.repeat(100)}`).ok === true &&
        validateCommitMessage(`feat(core): ${'测'.repeat(101)}`).ok === false,
    },
    {
      name: 'enforce core description length after stripping (#43) suffix',
      run: () =>
        validateCommitMessage('fix(ui): 测测测 (#43)').ok === false &&
        validateCommitMessage('fix(ui): 测测测测 (#43)').ok === true,
    },
    {
      name: 'reject header line exceeding 120 characters',
      run: () =>
        validateCommitMessage(`refactor(release)!: ${'测'.repeat(100)} (#43)`)
          .ok === false,
    },
    {
      name: 'reject trailing English period . and Chinese period 。',
      run: () =>
        validateCommitMessage('fix(ai): 退出前释放音频扒谱子进程锁.').ok ===
          false &&
        validateCommitMessage('fix(ai): 退出前释放音频扒谱子进程锁。').ok ===
          false &&
        validateCommitMessage('fix(ui): 修复悬浮窗拖拽异常。 (#43)').ok ===
          false,
    },
    {
      name: 'strip UTF-8 BOM before comment lines',
      run: () =>
        validateCommitMessage(
          '\uFEFF# leading comment with BOM\nfeat(core): 提交解析前自动剥离 UTF-8 BOM'
        ).ok === true,
    },
    {
      name: 'accept Windows CRLF multi-line commit body',
      run: () =>
        validateCommitMessage(
          'feat(tauri): 兼容 Windows CRLF 多行提交正文\r\n\r\n第一行正文说明。\r\n第二行正文说明。\r\n'
        ).ok === true,
    },
    {
      name: 'allow Git auto-generated Merge, Revert, fixup!, squash!, amend!',
      run: () =>
        validateCommitMessage(
          'Merge pull request #43 from owner/feat/governance'
        ).ok === true &&
        validateCommitMessage('Revert "feat(core): 新增实验性移调保护"').ok ===
          true &&
        validateCommitMessage("Revert 'fix(ui): 临时调整弹窗层级'").ok ===
          true &&
        validateCommitMessage('fixup! feat(core): 新增多轨曲谱拆分保护').ok ===
          true &&
        validateCommitMessage('squash! fix(ui): 修复弹窗按 Esc 无法关闭').ok ===
          true &&
        validateCommitMessage('amend! docs: 更新提交规范说明').ok === true,
    },
    {
      name: 'reject macOS /Users/foo/ absolute path leak in body',
      run: () =>
        validateCommitMessage(
          'fix(tauri): 清理诊断日志中的本机路径\n\n复现文件: /Users/foo/Desktop/test.mid'
        ).ok === false,
    },
    {
      name: 'reject Linux /home/foo/ absolute path leak in body',
      run: () =>
        validateCommitMessage(
          'ci: 规范缓存目录解析路径\n\n日志曾出现 /home/alice/work/sky-duet 路径'
        ).ok === false,
    },
    {
      name: 'reject Windows C:\\Users\\foo\\ absolute path leak in body',
      run: () =>
        validateCommitMessage(
          'fix(audio): 脱敏 Windows 诊断日志路径\n\n示例: C:\\Users\\foo\\AppData\\SkyDuet'
        ).ok === false,
    },
    {
      name: 'reject Windows C:/Users/foo/ forward-slash path leak in body',
      run: () =>
        validateCommitMessage(
          'fix(audio): 兼容正斜杠 Windows 用户目录脱敏\n\n示例: c:/users/foo/Documents/test.mid'
        ).ok === false,
    },
    {
      name: 'still block path leak on Merge or fixup! commits',
      run: () =>
        validateCommitMessage(
          'fixup! fix(ui): 修复日志显示\n\n/Users/alice/Desktop/leak.log'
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
          'docs: 补充 GitHub API 参考链接\n\n参考: https://api.github.com/users/octocat/repos'
        ).ok === true,
    },
    {
      name: 'strip comments and git commit -v scissors diff section',
      run: () =>
        validateCommitMessage(
          [
            '# Leading comment ignored',
            'chore: 接入本地 commit-msg 提交钩子校验',
            '',
            '# Please enter the commit message for your changes.',
            '# ------------------------ >8 ------------------------',
            'diff --git a/foo b/foo',
            '+/Users/ignored-in-diff/project',
          ].join('\n')
        ).ok === true,
    },
    {
      name: 'title mode does not treat leading # as git comment',
      run: () =>
        validateCommitMessage('#43 修复标题', { stripComments: false }).ok ===
        false,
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
      '  node scripts/check-commit-msg.mjs --file <path>',
      '  node scripts/check-commit-msg.mjs --title "<subject>"',
      '  node scripts/check-commit-msg.mjs --range <revRange>',
      '  node scripts/check-commit-msg.mjs --self-test',
      '',
    ].join('\n')
  );
}

function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printUsage(args.length === 0 ? process.stderr : process.stdout);
    return args.length === 0 ? 1 : 0;
  }

  if (args[0] === '--self-test' && args.length === 1) {
    return runSelfTest();
  }

  if (args[0] === '--file' && args.length === 2 && args[1]) {
    return runFileCheck(args[1]);
  }

  if (args[0] === '--title' && args.length === 2) {
    return runTitleCheck(args[1]);
  }

  if (args[0] === '--range' && args.length === 2 && args[1]) {
    return runRangeCheck(args[1]);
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
