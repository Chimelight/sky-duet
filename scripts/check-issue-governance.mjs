#!/usr/bin/env node
/**
 * SkyDuet Issue & Comment Governance Checker
 *
 * Zero external dependencies; uses only Node.js built-in modules and reuses
 * authoritative primitives from check-commit-msg.mjs and check-pr-governance.mjs.
 *
 * Validates:
 *   1. Privacy leaks (all roles): local absolute user paths, personal emails,
 *      and hardcoded numeric GitHub noreply IDs (even inside code blocks).
 *   2. Issue format & hygiene (maintainer/local CLI): no bracketed title prefix,
 *      required `### 涉及模块（Module）` section, no forbidden `---` / `## `,
 *      no high-confidence repo source-line spoilers in Bug bodies, and tiered
 *      internal codename scanning.
 *   3. Comment format & hygiene (maintainer/local CLI): no forbidden `---`,
 *      `## `, or numbered `### 1.` headings, and tiered internal codename scanning.
 *
 * Usage:
 *   node scripts/check-issue-governance.mjs --issue --title "<title>" --body-file <path|-> [--labels "bug,area: ui-i18n"] [--role maintainer|external]
 *   node scripts/check-issue-governance.mjs --comment --body-file <path|-> [--role maintainer|external]
 *   node scripts/check-issue-governance.mjs --self-test
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { findLeakedPaths } from './check-commit-msg.mjs';
import {
  scanPublicTextForInternalCodenames,
  stripFencedCodeBlocks,
} from './check-pr-governance.mjs';

export const GOVERNANCE_MARKER_PREFIX = '<!-- skyduet-issue-governance:';

const URL_RE = /https?:\/\/[^\s"'`<>()\[\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;

const NUMERIC_NOREPLY_RE =
  /\b[0-9]+\+[A-Za-z0-9._-]+@users\.noreply\.github\.com\b/gi;

const PERSONAL_EMAIL_RE =
  /\b[A-Za-z0-9._%+-]+@((?:gmail|qq|163|126|outlook|hotmail|live|icloud|me|yahoo|foxmail|sina|protonmail|aliyun|msn|zoho|fastmail)\.com|(?:proton|pm)\.me|yeah\.net|(?:hotmail|gmail)\.co\.uk|live\.cn)\b/gi;

const BRACKET_TITLE_PREFIX_RE = /^\s*\[[^\]]+\]/;

const MODULE_SECTION_RE =
  /(?:^|\n)###[ \t]+涉及模块(?:[（(]Module[）)])?[ \t]*(?:\r?\n([\s\S]*?)(?=\r?\n###[ \t]+|$)|$)/;

const FORBIDDEN_HR_RE = /^[ \t]*---+[ \t]*$/m;
const FORBIDDEN_H2_RE = /^[ \t]*##(?!#)[ \t]+\S/m;
const FORBIDDEN_NUMBERED_H3_RE = /^[ \t]*###[ \t]+\d+[.、)）][ \t]*\S/m;

const GITHUB_BLOB_SOURCE_LINE_RE =
  /https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/blob\/[^/\s]+\/(?:crates|apps|skills|scripts)\/[^\s)#]+#L\d+(?:-L?\d+)?/gi;

const REPO_SOURCE_LINE_RE =
  /(?<![A-Za-z0-9_./\\-])(?:crates\/(?:skyduet-core|skyduet-platform)\/src\/|apps\/desktop\/src(?:-tauri\/src)?\/|skills\/|scripts\/)[A-Za-z0-9_./-]+\.(?:rs|ts|tsx|js|mjs|py)(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)/g;

const STACK_TRACE_LINE_RE =
  /^\s*(?:at\s+[A-Za-z0-9_$<>.\[\]]+\s+\(|File\s+"|panicked\s+at\b|stack\s+backtrace:|thread\s+'.+'\s+panicked\s+at\b|\d+:\s+0x[0-9a-f]+)/;

/**
 * Detect privacy leaks (local absolute user paths, numeric GitHub noreply IDs, personal emails).
 * Intentionally inspects inside fenced code blocks as well so unredacted pasted logs are caught,
 * while stripping HTTP(S) URLs to prevent false positives on URL path segments.
 */
export function findPrivacyLeaks(rawText) {
  const source = String(rawText ?? '');
  const withoutUrls = source.replace(URL_RE, ' ');

  const paths = findLeakedPaths(withoutUrls);
  const numericNoreply = [...new Set(source.match(NUMERIC_NOREPLY_RE) || [])];
  const personalEmails = [...new Set(source.match(PERSONAL_EMAIL_RE) || [])];

  return {
    paths,
    numericNoreply,
    personalEmails,
    hasLeaks:
      paths.length > 0 ||
      numericNoreply.length > 0 ||
      personalEmails.length > 0,
  };
}

/**
 * Detect high-confidence repository source-code path + line references outside fenced code blocks
 * in Bug issue bodies (to enforce black-box symptom reporting without false-flagging stack traces).
 */
export function findBugSourceSpoilers(rawBody) {
  const withoutFences = stripFencedCodeBlocks(rawBody);
  const found = [];

  for (const line of withoutFences.split('\n')) {
    if (STACK_TRACE_LINE_RE.test(line)) {
      continue;
    }

    GITHUB_BLOB_SOURCE_LINE_RE.lastIndex = 0;
    for (const match of line.matchAll(GITHUB_BLOB_SOURCE_LINE_RE)) {
      found.push(match[0]);
    }

    const lineWithoutUrls = line.replace(URL_RE, ' ');
    REPO_SOURCE_LINE_RE.lastIndex = 0;
    for (const match of lineWithoutUrls.matchAll(REPO_SOURCE_LINE_RE)) {
      found.push(match[0]);
    }
  }

  return [...new Set(found)];
}

function collectPrivacyErrors(rawText, sourceLabel, sourceLabelZh) {
  const leaks = findPrivacyLeaks(rawText);
  const errors = [];
  const publicReminders = [];

  if (leaks.paths.length > 0) {
    errors.push(
      `Local absolute user path detected in ${sourceLabel}: ${leaks.paths.join(', ')} (检测到本机绝对用户路径泄露，请脱敏为相对路径、$HOME 或 %USERPROFILE%)`
    );
    publicReminders.push(
      `${sourceLabelZh}检测到本机绝对用户路径（具体路径已隐藏，请脱敏为相对路径、\`$HOME\` 或 \`%USERPROFILE%\`）`
    );
  }
  if (leaks.numericNoreply.length > 0) {
    errors.push(
      `Hardcoded numeric GitHub noreply ID detected in ${sourceLabel}: ${leaks.numericNoreply.join(', ')} (检测到具体数字 GitHub noreply ID，请改用泛型占位符 <id>+<username>@users.noreply.github.com)`
    );
    publicReminders.push(
      `${sourceLabelZh}检测到具体数字 GitHub noreply ID（具体内容已隐藏，请改用泛型占位符 \`<id>+<username>@users.noreply.github.com\`）`
    );
  }
  if (leaks.personalEmails.length > 0) {
    errors.push(
      `Personal email address detected in ${sourceLabel}: ${leaks.personalEmails.join(', ')} (检测到个人邮箱地址泄露，请立即脱敏移除)`
    );
    publicReminders.push(
      `${sourceLabelZh}检测到个人邮箱地址（具体邮箱已隐藏，请立即编辑脱敏移除）`
    );
  }

  return { leaks, errors, publicReminders };
}

function normalizeRole(role) {
  return String(role || 'maintainer').toLowerCase() === 'external'
    ? 'external'
    : 'maintainer';
}

function isBugIssue(labels, explicitIsBug) {
  if (typeof explicitIsBug === 'boolean') {
    return explicitIsBug;
  }
  const normalized = (labels || [])
    .map((l) => (typeof l === 'string' ? l : l?.name))
    .filter(Boolean)
    .map((name) => name.trim().toLowerCase());
  return normalized.includes('bug');
}

/**
 * Validate a GitHub Issue title and body.
 * - `role: "external"`: checks privacy leaks only (zero format friction for external players).
 * - `role: "maintainer"` (default / local CLI): checks privacy leaks + format + bug source spoiler + codenames.
 */
export function validateIssueGovernance({
  title = '',
  body = '',
  labels = [],
  isBug,
  role = 'maintainer',
} = {}) {
  const effectiveRole = normalizeRole(role);
  const cleanTitle = String(title ?? '').trim();
  const rawBody = String(body ?? '');
  const withoutFences = stripFencedCodeBlocks(rawBody);
  const bugFlag = isBugIssue(labels, isBug);

  const privacyErrors = [];
  const publicPrivacyReminders = [];
  const formatErrors = [];
  const publicFormatReminders = [];
  const codenameErrors = [];
  const publicCodenameReminders = [];
  const warnings = [];

  if (!cleanTitle && effectiveRole === 'maintainer') {
    formatErrors.push('Issue title is empty. (Issue 标题为空)');
    publicFormatReminders.push('Issue 标题为空，请补充简明标题。');
  }

  // 1. Privacy leaks (all roles, including inside fenced code blocks)
  const titlePrivacy = collectPrivacyErrors(cleanTitle, 'Issue title', 'Issue 标题');
  const bodyPrivacy = collectPrivacyErrors(rawBody, 'Issue body', 'Issue 正文');
  privacyErrors.push(...titlePrivacy.errors, ...bodyPrivacy.errors);
  publicPrivacyReminders.push(
    ...titlePrivacy.publicReminders,
    ...bodyPrivacy.publicReminders
  );

  // 2. Maintainer / local CLI format & hygiene checks
  if (effectiveRole === 'maintainer') {
    if (BRACKET_TITLE_PREFIX_RE.test(cleanTitle)) {
      formatErrors.push(
        `Bracketed title prefix is forbidden: "${cleanTitle}" (标题禁止加 [Bug]: / [Feat]: 等方括号前缀，请平实直述并由标签驱动类型)`
      );
      publicFormatReminders.push(
        'Issue 标题包含旧式方括号前缀，请改为平实直述标题并由标签驱动类型。'
      );
    }

    const moduleMatch = withoutFences.match(MODULE_SECTION_RE);
    if (!moduleMatch || !String(moduleMatch[1] || '').trim()) {
      formatErrors.push(
        'Missing non-empty `### 涉及模块（Module）` section in Issue body. (Issue 正文缺少非空的 `### 涉及模块（Module）` 表单段落)'
      );
      publicFormatReminders.push(
        'Issue 正文缺少非空的 `### 涉及模块（Module）` 表单段落。'
      );
    }

    if (FORBIDDEN_HR_RE.test(withoutFences)) {
      formatErrors.push(
        'Forbidden horizontal rule `---` detected in Issue body. (Issue 正文禁止使用 `---` 水平分隔线)'
      );
      publicFormatReminders.push('Issue 正文包含违禁水平分隔线，请移除后保存。');
    }

    if (FORBIDDEN_H2_RE.test(withoutFences)) {
      formatErrors.push(
        'Forbidden H2 heading (`## `) detected in Issue body. (Issue 正文禁止混用 `## ` 二级标题，请统一使用 `### ` 三级标题)'
      );
      publicFormatReminders.push(
        'Issue 正文混用了二级标题，请统一改用三级标题结构。'
      );
    }

    if (bugFlag) {
      const spoilers = findBugSourceSpoilers(rawBody);
      if (spoilers.length > 0) {
        formatErrors.push(
          `Bug issue body contains source-code path+line reference(s) outside fenced code blocks: ${spoilers.join(', ')} (Bug 提单正文仅记录现象与脱敏日志，禁止提前写入源码路径/行号定位)`
        );
        publicFormatReminders.push(
          'Bug 提单正文在代码块外包含仓库源码路径与行号定位，请仅保留现象、环境与脱敏日志，将源码分析留待初诊评论。'
        );
      }
    }

    for (const target of [
      { source: 'Issue title', sourceZh: 'Issue 标题', text: cleanTitle },
      { source: 'Issue body', sourceZh: 'Issue 正文', text: rawBody },
    ]) {
      const scan = scanPublicTextForInternalCodenames(
        target.text,
        target.source
      );
      if (scan.errors.length > 0) {
        publicCodenameReminders.push(
          `${target.sourceZh}检测到内部临时批次/计划/会话代号（具体命中词已隐藏，请编辑移除）。`
        );
      }
      for (const finding of scan.errors) {
        codenameErrors.push(
          `Internal codename detected in ${finding.source}: "${finding.match}" (${finding.label}). (公开 Issue 禁止包含内部批次/计划/会话代号)`
        );
      }
      for (const finding of scan.warnings) {
        warnings.push(
          `Possible internal batch/phase phrasing in ${finding.source}: "${finding.match}" (${finding.label}). (中风险提醒，非阻塞)`
        );
      }
    }
  }

  const maintainerErrors = [...formatErrors, ...codenameErrors];
  const publicMaintainerReminders = [
    ...publicFormatReminders,
    ...publicCodenameReminders,
  ];
  const errors =
    effectiveRole === 'external'
      ? [...privacyErrors]
      : [...privacyErrors, ...maintainerErrors];

  return {
    ok: errors.length === 0,
    role: effectiveRole,
    errors,
    privacyErrors,
    formatErrors,
    codenameErrors,
    maintainerErrors,
    publicPrivacyReminders,
    publicMaintainerReminders,
    warnings,
  };
}

/**
 * Validate a GitHub Issue comment body.
 * - `role: "external"`: checks privacy leaks only.
 * - `role: "maintainer"` (default / local CLI): checks privacy leaks + `---` / `## ` / `### 1.` + codenames.
 */
export function validateCommentGovernance({
  body = '',
  role = 'maintainer',
} = {}) {
  const effectiveRole = normalizeRole(role);
  const rawBody = String(body ?? '');
  const withoutFences = stripFencedCodeBlocks(rawBody);

  const privacyErrors = [];
  const publicPrivacyReminders = [];
  const formatErrors = [];
  const publicFormatReminders = [];
  const codenameErrors = [];
  const publicCodenameReminders = [];
  const warnings = [];

  if (!rawBody.trim() && effectiveRole === 'maintainer') {
    formatErrors.push('Comment body is empty. (评论正文为空)');
    publicFormatReminders.push('评论正文为空。');
  }

  // 1. Privacy leaks (all roles)
  const bodyPrivacy = collectPrivacyErrors(rawBody, 'Comment body', '该条评论');
  privacyErrors.push(...bodyPrivacy.errors);
  publicPrivacyReminders.push(...bodyPrivacy.publicReminders);

  // 2. Maintainer / local CLI format & hygiene checks
  if (effectiveRole === 'maintainer') {
    if (FORBIDDEN_HR_RE.test(withoutFences)) {
      formatErrors.push(
        'Forbidden horizontal rule `---` detected in Comment body. (评论区禁止使用 `---` 水平分隔线)'
      );
      publicFormatReminders.push('该条评论包含违禁水平分隔线，请移除后保存。');
    }

    if (FORBIDDEN_H2_RE.test(withoutFences)) {
      formatErrors.push(
        'Forbidden H2 heading (`## `) detected in Comment body. (评论区禁止混用 `## ` 二级标题，请统一使用 `### ` 三级标题)'
      );
      publicFormatReminders.push(
        '该条评论混用了二级标题，请统一改用三级标题结构。'
      );
    }

    if (FORBIDDEN_NUMBERED_H3_RE.test(withoutFences)) {
      formatErrors.push(
        'Forbidden numbered H3 heading (`### 1.`) detected in Comment body. (评论区禁止使用 `### 1.` 等编号三级标题，请遵守固定三级标题结构)'
      );
      publicFormatReminders.push(
        '该条评论使用了带编号的三级标题，请改为固定三级标题结构。'
      );
    }

    const scan = scanPublicTextForInternalCodenames(rawBody, 'Comment body');
    if (scan.errors.length > 0) {
      publicCodenameReminders.push(
        '该条评论检测到内部临时批次/计划/会话代号（具体命中词已隐藏，请编辑移除）。'
      );
    }
    for (const finding of scan.errors) {
      codenameErrors.push(
        `Internal codename detected in ${finding.source}: "${finding.match}" (${finding.label}). (公开评论禁止包含内部批次/计划/会话代号)`
      );
    }
    for (const finding of scan.warnings) {
      warnings.push(
        `Possible internal batch/phase phrasing in ${finding.source}: "${finding.match}" (${finding.label}). (中风险提醒，非阻塞)`
      );
    }
  }

  const maintainerErrors = [...formatErrors, ...codenameErrors];
  const publicMaintainerReminders = [
    ...publicFormatReminders,
    ...publicCodenameReminders,
  ];
  const errors =
    effectiveRole === 'external'
      ? [...privacyErrors]
      : [...privacyErrors, ...maintainerErrors];

  return {
    ok: errors.length === 0,
    role: effectiveRole,
    errors,
    privacyErrors,
    formatErrors,
    codenameErrors,
    maintainerErrors,
    publicPrivacyReminders,
    publicMaintainerReminders,
    warnings,
  };
}

/**
 * Build a concise, single merged reminder comment body with an anti-spam marker.
 * Never echoes raw leaked paths, emails, numeric noreply IDs, raw titles, or codenames.
 * Strictly avoids forbidden `---`, `## `, and `### 1.` formatting itself.
 */
export function formatGovernanceReminderComment({
  marker,
  kind = 'issue',
  role = 'maintainer',
  publicPrivacyReminders = [],
  publicMaintainerReminders = [],
  holdsNeedsDiagnosis = true,
  resolved = false,
} = {}) {
  const safeMarker =
    marker || `${GOVERNANCE_MARKER_PREFIX}${kind} -->`;

  if (resolved) {
    return [
      safeMarker,
      '### 公开文本卫生复检通过',
      '',
      '此前的公开文本卫生或格式提醒项均已修正，感谢配合。',
    ].join('\n');
  }

  const lines = [safeMarker];
  const targetPrefix = kind === 'comment' ? '该条评论' : '本 Issue ';

  if (
    publicPrivacyReminders.length > 0 &&
    publicMaintainerReminders.length === 0
  ) {
    lines.push('### 隐私与敏感信息脱敏提醒', '');
    lines.push(
      `检测到${targetPrefix}可能包含本机路径或个人邮箱信息，为保护隐私建议尽快编辑脱敏（原始敏感内容已在本提醒中隐藏）：`
    );
    for (const item of publicPrivacyReminders) {
      lines.push(`- ${item}`);
    }
    return lines.join('\n');
  }

  lines.push('### 公开文本卫生与格式巡检提醒', '');
  lines.push(`检测到${targetPrefix}存在以下待修正项，请编辑更新后自动复检：`);

  for (const item of publicPrivacyReminders) {
    lines.push(`- **隐私脱敏**：${item}`);
  }
  if (normalizeRole(role) === 'maintainer') {
    for (const item of publicMaintainerReminders) {
      lines.push(`- **格式与公开卫生**：${item}`);
    }
    if (kind === 'issue') {
      lines.push(
        '',
        holdsNeedsDiagnosis
          ? '当前已保持 `triage: needs-diagnosis` 状态，修正后编辑保存会自动复检并更新本条提醒。'
          : '修正后编辑保存会自动复检并更新本条提醒。'
      );
    }
  }

  return lines.join('\n');
}

function runSelfTest() {
  // Construct synthetic path/email fixtures dynamically so static repo privacy scanners
  // never produce false positives on this self-test file itself.
  const macPath = ['', 'Users', 'alice', 'Desktop', 'skyduet.log'].join('/');
  const winPath = ['C:', 'Users', 'Bob', 'AppData', 'skyduet.log'].join('\\');
  const numericNoreply =
    ['12345678', 'octocat'].join('+') + '@users.noreply.github.com';
  const personalEmail = ['demo.user', 'gmail.com'].join('@');

  const validIssueBody = [
    '### 涉及模块（Module）',
    '',
    '工程治理 / CI / 上报反馈 (area: feedback-ops)',
    '',
    '### 背景与现象',
    '',
    '描述用户可见现象与复现步骤。',
    '',
    '### 脱敏日志',
    '',
    '```log',
    '2026-12-30T10:00:00Z [ERROR] Failed to connect audio device',
    'at launchAndConnect (apps/desktop/scripts/win-desktop-audit.mjs:1451:11)',
    '```',
  ].join('\n');

  const validCommentBody = [
    '### Issue 概要',
    '',
    '- **归属模块**：`ci`',
    '',
    '### 根因判断与技术方案',
    '',
    '- **合理性裁决**：推进（依据 `docs/ARCHITECTURE.md` 中的 `INV-7`）',
    '',
    '### 验收标准',
    '',
    '- 自测脚本全绿',
  ].join('\n');

  const cases = [
    {
      name: 'allow compliant Issue with module section, plain title, and fenced log stack trace',
      run: () => {
        const res = validateIssueGovernance({
          title: '悬浮窗切换语言后横幅显示异常',
          body: validIssueBody,
          labels: ['bug', 'area: ui-i18n'],
        });
        return res.ok === true && res.warnings.length === 0;
      },
    },
    {
      name: 'allow compliant diagnosis Comment with fixed H3 headings and table separators',
      run: () => {
        const tableComment =
          validCommentBody + '\n\n| 列A | 列B |\n| :--- | :--- |\n| 1 | 2 |\n';
        const res = validateCommentGovernance({ body: tableComment });
        return res.ok === true && res.warnings.length === 0;
      },
    },
    {
      name: 'reject bracketed title prefix on Issue for maintainer',
      run: () => {
        const res = validateIssueGovernance({
          title: '[Bug]: 悬浮窗拖动异常',
          body: validIssueBody,
          labels: ['bug'],
        });
        return (
          res.ok === false &&
          res.formatErrors.some((e) => e.includes('Bracketed title prefix'))
        );
      },
    },
    {
      name: 'reject missing or empty module section on Issue for maintainer',
      run: () => {
        const missing = validateIssueGovernance({
          title: '缺少模块段测试',
          body: '### 背景与现象\n\n仅有正文。',
          labels: ['enhancement'],
        });
        const emptySection = validateIssueGovernance({
          title: '空模块段测试',
          body: '### 涉及模块（Module）\n\n### 背景与现象\n\n正文。',
          labels: ['enhancement'],
        });
        const onlyInFence = validateIssueGovernance({
          title: '仅代码块含模块段测试',
          body: '```markdown\n### 涉及模块（Module）\n\narea: ui-i18n\n```\n\n### 背景与现象\n\n正文。',
          labels: ['enhancement'],
        });
        return (
          missing.ok === false &&
          emptySection.ok === false &&
          onlyInFence.ok === false
        );
      },
    },
    {
      name: 'reject forbidden --- and ## in Issue body, but ignore them inside fenced code blocks',
      run: () => {
        const bad = validateIssueGovernance({
          title: '排版违禁测试',
          body: `${validIssueBody}\n\n---\n\n## 二级标题\n`,
          labels: ['enhancement'],
        });
        const inFence = validateIssueGovernance({
          title: '代码块示例免误拦',
          body: `${validIssueBody}\n\n\`\`\`markdown\n---\n## 代码块内二级标题\n\`\`\`\n`,
          labels: ['enhancement'],
        });
        return (
          bad.ok === false &&
          bad.formatErrors.some((e) => e.includes('---')) &&
          bad.formatErrors.some((e) => e.includes('## ')) &&
          inFence.ok === true
        );
      },
    },
    {
      name: 'reject forbidden ---, ## , and ### 1. numbered headings in Comment body, ignoring fenced blocks',
      run: () => {
        const bad = validateCommentGovernance({
          body: '### 1. 根因分析\n\n---\n\n## 总结\n',
        });
        const badChineseNum = validateCommentGovernance({
          body: '### 2、处理建议\n\n内容',
        });
        const inFence = validateCommentGovernance({
          body: `${validCommentBody}\n\n\`\`\`markdown\n### 1. 示例\n---\n## 示例\n\`\`\`\n`,
        });
        return (
          bad.ok === false &&
          bad.formatErrors.length === 3 &&
          badChineseNum.ok === false &&
          inFence.ok === true
        );
      },
    },
    {
      name: 'reject Bug issue body with source-code path+line spoiler outside fences, but allow stack traces and non-bug enhancement issues',
      run: () => {
        const bugSpoilerRel = validateIssueGovernance({
          title: '低音轨映射八度偏高',
          body: `${validIssueBody}\n\nAt crates/skyduet-core/src/mapper.rs:210 与 apps/desktop/src/App.tsx#L1252 疑似有误。`,
          labels: ['bug'],
        });
        const bugSpoilerBlob = validateIssueGovernance({
          title: '校 Key 状态冲突',
          body: `${validIssueBody}\n\n参考 https://github.com/Chimelight/sky-duet/blob/6e51070/apps/desktop/src-tauri/src/lib.rs#L2597-L2648`,
          labels: ['bug'],
        });
        const bugSpoilerSkill = validateIssueGovernance({
          title: '编曲导出脚本报错',
          body: `${validIssueBody}\n\n问题疑似出在 skills/skyduet-arranger/scripts/render_and_compile.py:42 与 https://github.com/Chimelight/sky-duet/blob/3f16f4f/skills/skyduet-arranger/scripts/inspect_score.py#L18-L25`,
          labels: ['bug'],
        });
        const bugUnfencedStackTrace = validateIssueGovernance({
          title: '运行时报错日志粘贴',
          body: `${validIssueBody}\n\n    at launchAndConnect (apps/desktop/scripts/win-desktop-audit.mjs:1451:11)\npanicked at crates/skyduet-core/src/mapper.rs:210:9`,
          labels: ['bug'],
        });
        const enhancementRef = validateIssueGovernance({
          title: '重构脚本门禁',
          body: `${validIssueBody}\n\n计划调整 scripts/check-pr-governance.mjs:48 与 skills/skyduet-arranger/scripts/render_and_compile.py:42`,
          labels: ['enhancement'],
        });
        return (
          bugSpoilerRel.ok === false &&
          bugSpoilerRel.formatErrors.some((e) => e.includes('mapper.rs:210')) &&
          bugSpoilerBlob.ok === false &&
          bugSpoilerBlob.formatErrors.some((e) => e.includes('#L2597-L2648')) &&
          bugSpoilerSkill.ok === false &&
          bugSpoilerSkill.formatErrors.some((e) => e.includes('render_and_compile.py:42')) &&
          bugSpoilerSkill.formatErrors.some((e) => e.includes('#L18-L25')) &&
          bugUnfencedStackTrace.ok === true &&
          enhancementRef.ok === true
        );
      },
    },
    {
      name: 'detect local absolute paths, numeric noreply IDs, and personal emails even inside fenced log blocks',
      run: () => {
        const bodyWithLeaks = [
          validIssueBody,
          '```log',
          `[ERROR] failed reading ${macPath}`,
          `[WARN] fallback ${winPath}`,
          '```',
          `联系邮箱：${personalEmail} / ${numericNoreply.toUpperCase()}`,
        ].join('\n');
        const res = validateIssueGovernance({
          title: '日志路径隐私检测测试',
          body: bodyWithLeaks,
          labels: ['bug'],
        });
        return (
          res.ok === false &&
          res.privacyErrors.length === 3 &&
          res.privacyErrors.some((e) => e.includes('Local absolute user path')) &&
          res.privacyErrors.some((e) => e.includes('numeric GitHub noreply ID')) &&
          res.privacyErrors.some((e) => e.includes('Personal email'))
        );
      },
    },
    {
      name: 'allow safe placeholders, URLs with /users/, and generic noreply format without privacy false positives',
      run: () => {
        const body = [
          validIssueBody,
          '参考 https://api.github.com/users/octocat/repos 与 <id>+<username>@users.noreply.github.com，路径请写 $HOME 或 %USERPROFILE% 或 /Users/<name>/。',
        ].join('\n');
        const res = validateIssueGovernance({
          title: '隐私安全占位符校验',
          body,
          labels: ['enhancement'],
        });
        return res.ok === true && res.privacyErrors.length === 0;
      },
    },
    {
      name: 'hard-block high-confidence internal codenames in Issue and Comment for maintainer, warn on neutral Batch/Phase, 0 false positives on WAV/M1/PR #70',
      run: () => {
        const badIssue = validateIssueGovernance({
          title: 'Wave 2 收尾与 PR-A 调整',
          body: `${validIssueBody}\n\n来自会话 A 的 W2-1 拆解。`,
          labels: ['enhancement'],
        });
        const badComment = validateCommentGovernance({
          body: `${validCommentBody}\n\n待 Session B 完成 PR-12 后合入。`,
        });
        const neutralWarn = validateCommentGovernance({
          body: `${validCommentBody}\n\n按 Phase 2 推进，支持 WAV / M1 / F8 / NG-1 / INV-7 / E2E-10 / PR #70 / probe_cache / Run 2。`,
        });
        return (
          badIssue.ok === false &&
          badIssue.codenameErrors.length >= 4 &&
          badComment.ok === false &&
          badComment.codenameErrors.length === 2 &&
          neutralWarn.ok === true &&
          neutralWarn.warnings.length === 1
        );
      },
    },
    {
      name: 'external role enforces privacy only and never blocks formatting, bracket prefixes, or missing module sections',
      run: () => {
        const externalFormatOnly = validateIssueGovernance({
          title: '[Bug]: game hotkey not working',
          body: '---\n## Steps\nIt stopped working in Wave 2.\nSee crates/skyduet-core/src/mapper.rs:210',
          labels: ['bug'],
          role: 'external',
        });
        const externalWithLeak = validateIssueGovernance({
          title: '[Bug]: crash log',
          body: `My log is at ${winPath} and email is ${personalEmail}`,
          labels: ['bug'],
          role: 'external',
        });
        const externalCommentFormatOnly = validateCommentGovernance({
          body: '### 1. Extra details\n---\n## Thanks',
          role: 'external',
        });
        return (
          externalFormatOnly.ok === true &&
          externalFormatOnly.errors.length === 0 &&
          externalWithLeak.ok === false &&
          externalWithLeak.privacyErrors.length === 2 &&
          externalCommentFormatOnly.ok === true
        );
      },
    },
    {
      name: 'formatted reminder comments from real violations never echo leaked secrets/codenames and pass strict comment governance validation',
      run: () => {
        const dirtyIssue = validateIssueGovernance({
          title: '[Bug]: Wave 2 crash',
          body: `---\n## Details\nLog at ${macPath}, email ${personalEmail}, noreply ${numericNoreply}, PR-A, crates/skyduet-core/src/mapper.rs:210`,
          labels: ['bug'],
          role: 'maintainer',
        });
        const reminderMaintainer = formatGovernanceReminderComment({
          marker: `${GOVERNANCE_MARKER_PREFIX}issue -->`,
          kind: 'issue',
          role: 'maintainer',
          publicPrivacyReminders: dirtyIssue.publicPrivacyReminders,
          publicMaintainerReminders: dirtyIssue.publicMaintainerReminders,
          holdsNeedsDiagnosis: true,
        });
        const reminderNoHold = formatGovernanceReminderComment({
          marker: `${GOVERNANCE_MARKER_PREFIX}issue -->`,
          kind: 'issue',
          role: 'maintainer',
          publicPrivacyReminders: [],
          publicMaintainerReminders: dirtyIssue.publicMaintainerReminders,
          holdsNeedsDiagnosis: false,
        });
        const dirtyExternal = validateIssueGovernance({
          title: '[Bug]: crash',
          body: `Path ${winPath} and ${personalEmail}`,
          labels: ['bug'],
          role: 'external',
        });
        const reminderExternal = formatGovernanceReminderComment({
          marker: `${GOVERNANCE_MARKER_PREFIX}issue -->`,
          kind: 'issue',
          role: 'external',
          publicPrivacyReminders: dirtyExternal.publicPrivacyReminders,
          publicMaintainerReminders: dirtyExternal.publicMaintainerReminders,
        });
        const resolved = formatGovernanceReminderComment({
          marker: `${GOVERNANCE_MARKER_PREFIX}issue -->`,
          kind: 'issue',
          resolved: true,
        });

        const forbiddenEchoes = [
          macPath,
          winPath,
          personalEmail,
          numericNoreply,
          'Wave 2',
          'PR-A',
          '[Bug]: Wave 2 crash',
        ];
        const noSecretEcho = [reminderMaintainer, reminderExternal].every(
          (text) => forbiddenEchoes.every((secret) => !text.includes(secret))
        );
        return (
          dirtyIssue.ok === false &&
          noSecretEcho &&
          reminderMaintainer.includes('triage: needs-diagnosis') &&
          !reminderNoHold.includes('triage: needs-diagnosis') &&
          reminderMaintainer.includes('本 Issue 存在') &&
          validateCommentGovernance({ body: reminderMaintainer }).ok === true &&
          validateCommentGovernance({ body: reminderNoHold }).ok === true &&
          validateCommentGovernance({ body: reminderExternal }).ok === true &&
          validateCommentGovernance({ body: resolved }).ok === true
        );
      },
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

function readBodyInput({ body, bodyFile }) {
  if (bodyFile !== undefined) {
    if (bodyFile === '-') {
      return fs.readFileSync(0, 'utf8');
    }
    const resolved = path.resolve(bodyFile);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Body file not found: ${resolved}`);
    }
    return fs.readFileSync(resolved, 'utf8');
  }
  return String(body ?? '');
}

function printUsage(stream = process.stderr) {
  stream.write(
    [
      'Usage:',
      '  node scripts/check-issue-governance.mjs --issue --title "<title>" (--body-file <path|-> | --body "<text>") [--labels "bug,area: ui-i18n"] [--role maintainer|external]',
      '  node scripts/check-issue-governance.mjs --comment (--body-file <path|-> | --body "<text>") [--role maintainer|external]',
      '  node scripts/check-issue-governance.mjs --self-test',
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

  let mode = '';
  let title = '';
  let body;
  let bodyFile;
  let labels = [];
  let role = 'maintainer';

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--issue' && !mode) {
      mode = 'issue';
    } else if (arg === '--comment' && !mode) {
      mode = 'comment';
    } else if (arg === '--title' && i + 1 < args.length) {
      title = args[i + 1];
      i += 1;
    } else if (arg === '--body' && i + 1 < args.length) {
      body = args[i + 1];
      i += 1;
    } else if (arg === '--body-file' && i + 1 < args.length) {
      bodyFile = args[i + 1];
      i += 1;
    } else if (arg === '--labels' && i + 1 < args.length) {
      labels = args[i + 1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (arg === '--role' && i + 1 < args.length) {
      const candidateRole = args[i + 1].trim().toLowerCase();
      if (candidateRole !== 'maintainer' && candidateRole !== 'external') {
        process.stderr.write(
          `[check-issue-governance] Invalid --role value "${args[i + 1]}": expected "maintainer" or "external".\n`
        );
        printUsage(process.stderr);
        return 1;
      }
      role = candidateRole;
      i += 1;
    } else {
      process.stderr.write(
        `[check-issue-governance] Invalid or incomplete argument: ${arg}\n`
      );
      printUsage(process.stderr);
      return 1;
    }
  }

  if (!mode) {
    process.stderr.write(
      '[check-issue-governance] Missing mode: specify --issue, --comment, or --self-test.\n'
    );
    printUsage(process.stderr);
    return 1;
  }

  let content;
  try {
    content = readBodyInput({ body, bodyFile });
  } catch (err) {
    process.stderr.write(`[check-issue-governance] ${err.message}\n`);
    return 1;
  }

  const result =
    mode === 'issue'
      ? validateIssueGovernance({ title, body: content, labels, role })
      : validateCommentGovernance({ body: content, role });

  for (const w of result.warnings) {
    process.stderr.write(`[check-issue-governance] WARN: ${w}\n`);
  }

  if (!result.ok) {
    process.stderr.write(
      `[check-issue-governance] ${mode === 'issue' ? 'Issue' : 'Comment'} validation failed (${result.errors.length} error(s)):\n`
    );
    for (const err of result.errors) {
      process.stderr.write(`  - ${err}\n`);
    }
    return 1;
  }

  process.stdout.write(
    `[check-issue-governance] OK: ${mode === 'issue' ? `Issue "${title}"` : 'Comment'} passed governance checks.\n`
  );
  return 0;
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  process.exitCode = main(process.argv);
}
