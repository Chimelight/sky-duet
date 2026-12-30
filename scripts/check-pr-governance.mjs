#!/usr/bin/env node
/**
 * SkyDuet Pull Request Governance Checker
 *
 * Zero external dependencies; uses only Node.js built-in modules.
 * Validates:
 *   1. Closing keyword consistency across PR title, PR body, and all PR commit messages
 *      (triage readiness, duplicate/wontfix/not_planned blocking, Related-to conflicts).
 *   2. Tiered public text hygiene scan for leaked internal batch/plan/session codenames
 *      (high-confidence hard errors + medium-risk non-blocking warnings).
 *
 * Usage:
 *   node scripts/check-pr-governance.mjs --self-test
 */

import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REF_TOKEN_SRC = '(?:[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)?#\\d+(?![A-Za-z0-9_])';
const REF_LIST_SRC = `${REF_TOKEN_SRC}(?:(?:\\s*,\\s*(?:(?:and|&)\\s+)?|\\s+(?:and|&)\\s+)${REF_TOKEN_SRC})*`;

const CLOSING_CLAUSE_RE = new RegExp(
  `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\\s*:\\s*|\\s+)(${REF_LIST_SRC})`,
  'gi'
);

const RELATED_CLAUSE_RE = new RegExp(
  `\\b(?:(?:relat(?:ed|es)\\s+to|refs?|references?|part\\s+of)(?:\\s*:\\s*|\\s+)|related\\s*:\\s*)(${REF_LIST_SRC})`,
  'gi'
);

const SINGLE_REF_RE = /(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)(?![A-Za-z0-9_])/g;

const URL_RE = /https?:\/\/[^\s"'`<>()\[\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

const HIGH_CONFIDENCE_CODENAME_RULES = Object.freeze([
  {
    id: 'en-wave-number',
    label: 'internal wave codename (wave + 1-2 digits)',
    regex: /(?<![A-Za-z0-9_-])wave[ \t-]?\d{1,2}(?![A-Za-z0-9_])/gi,
  },
  {
    id: 'temp-pr-plan',
    label: 'temporary PR plan code (PR-<UPPER> / PR <UPPER> / PR-<1-2 digits>)',
    regex:
      /(?<![A-Za-z0-9_])PR(?:(?:-[A-Z]|-\d{1,2})(?![A-Za-z0-9_])| [A-HJ-Z](?![A-Za-z0-9_/]))/g,
  },
  {
    id: 'composite-breakdown',
    label: 'composite breakdown code (W<n>-<n> / B<n>-<n>)',
    regex: /(?<![A-Za-z0-9_-])[WB]\d{1,2}-\d{1,2}(?![A-Za-z0-9_-])/g,
  },
  {
    id: 'en-session-agent-codename',
    label: 'multi-agent session/worker codename',
    regex:
      /(?<![A-Za-z0-9_-])(?:[Ss]ession|[Aa]gent)(?:-(?:[A-Z]|\d{1,2})(?![A-Za-z0-9_])|[ \t]+(?:[A-HJ-Z](?![A-Za-z0-9_/])|\d{1,2}(?![A-Za-z0-9_])))/g,
  },
  {
    id: 'en-sprint-codename',
    label: 'internal sprint codename',
    regex: /(?<![A-Za-z0-9_-])sprint[ \t-]?\d{1,2}(?![A-Za-z0-9_])/gi,
  },
  {
    id: 'zh-session-codename',
    label: 'multi-agent Chinese session codename (会话 A/1)',
    regex: /会话[ \t]*(?:[A-Z]|\d{1,2})(?![A-Za-z0-9_])/g,
  },
  {
    id: 'zh-explicit-internal-batch',
    label: 'explicit Chinese internal batch/wave/sprint codename',
    regex:
      /(?:(?:内部(?:批次|波次|计划|冲刺)|(?:发版|质量|修复|治理|开发|整改)?波次|(?:发版|质量|修复|治理|开发|整改)批次|冲刺)[ \t-]*(?:\d{1,2}|[A-Z]|[一二三四五六七八九十]+)(?![A-Za-z0-9_])|第[ \t]*(?:\d{1,2}|[一二三四五六七八九十]+)[ \t]*(?:波次|批次))/g,
  },
]);

const MEDIUM_RISK_CODENAME_RULES = Object.freeze([
  {
    id: 'neutral-batch-phase-en',
    label: 'neutral Batch/Phase numbering (verify whether public-safe)',
    regex: /(?<![A-Za-z0-9_-])(?:batch|phase)[ \t-]+\d{1,2}(?![A-Za-z0-9_])/gi,
  },
  {
    id: 'neutral-batch-wave-zh',
    label: 'neutral Chinese 第 X 批/波 phrasing (verify whether public-safe)',
    regex: /第[ \t]*(?:\d{1,2}|[一二三四五六七八九十]+)[ \t]*(?:批(?!次)|波(?!次))/g,
  },
]);

/**
 * Strip properly closed Markdown fenced code blocks (``` or ~~~).
 * Unclosed fences are preserved verbatim so a stray fence cannot bypass checks.
 */
export function stripFencedCodeBlocks(rawText) {
  const normalized = String(rawText ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const output = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let buffer = [];

  for (const line of lines) {
    if (!inFence) {
      const backtickOpen = line.match(/^ {0,3}(`{3,})[^`]*$/);
      const tildeOpen = !backtickOpen ? line.match(/^ {0,3}(~{3,}).*$/) : null;
      const openMatch = backtickOpen || tildeOpen;
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        buffer = [line];
        continue;
      }
      output.push(line);
    } else {
      buffer.push(line);
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        buffer = [];
        output.push('');
      }
    }
  }

  if (inFence && buffer.length > 0) {
    output.push(...buffer);
  }

  return output.join('\n');
}

/**
 * Strip balanced inline backtick code spans on a single line (CommonMark-style).
 * Unmatched backticks are left intact so stray backticks cannot suppress checks.
 */
function stripInlineCodeLine(line) {
  let result = '';
  let i = 0;
  const len = line.length;

  while (i < len) {
    if (line[i] !== '`') {
      result += line[i];
      i += 1;
      continue;
    }

    let runLen = 0;
    while (i + runLen < len && line[i + runLen] === '`') {
      runLen += 1;
    }

    let j = i + runLen;
    let foundClose = -1;
    while (j < len) {
      if (line[j] !== '`') {
        j += 1;
        continue;
      }
      let closeLen = 0;
      while (j + closeLen < len && line[j + closeLen] === '`') {
        closeLen += 1;
      }
      if (closeLen === runLen) {
        foundClose = j;
        break;
      }
      j += closeLen;
    }

    if (foundClose >= 0) {
      result += ' ';
      i = foundClose + runLen;
    } else {
      result += line.slice(i, i + runLen);
      i += runLen;
    }
  }

  return result;
}

/**
 * Strip Markdown fenced code blocks, inline backtick code spans, and HTML comments.
 */
export function stripMarkdownCode(rawText) {
  const withoutFences = stripFencedCodeBlocks(rawText);
  const withoutInline = withoutFences.split('\n').map(stripInlineCodeLine).join('\n');
  return withoutInline.replace(HTML_COMMENT_RE, ' ');
}

/**
 * Strip Markdown fenced code blocks and HTTP(S) URLs for public text codename scanning.
 */
export function stripUrlsAndFencedBlocks(rawText) {
  return stripFencedCodeBlocks(rawText).replace(URL_RE, ' ');
}

function extractRefsByClause(rawText, clauseRe, { repoFullName = '' } = {}) {
  const sanitized = stripMarkdownCode(rawText);
  const expectedRepo = String(repoFullName || '').trim().toLowerCase();
  const hits = [];

  clauseRe.lastIndex = 0;
  for (const clauseMatch of sanitized.matchAll(clauseRe)) {
    const rawClause = clauseMatch[0].trim();
    const listPart = clauseMatch[1] || '';

    SINGLE_REF_RE.lastIndex = 0;
    for (const refMatch of listPart.matchAll(SINGLE_REF_RE)) {
      const refRepo = refMatch[1] ? refMatch[1].toLowerCase() : '';
      const issueNumber = Number(refMatch[2]);
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
        continue;
      }
      if (refRepo) {
        if (!expectedRepo || refRepo !== expectedRepo) {
          continue;
        }
      }
      hits.push({ issueNumber, match: rawClause });
    }
  }

  return hits;
}

/**
 * Extract all closing issue references from PR title, PR body, and PR commits.
 * Returns Map<number, Array<{ source: string, match: string }>>.
 */
export function extractAllClosingReferences({
  prTitle = '',
  prBody = '',
  commits = [],
  repoFullName = '',
} = {}) {
  const byIssue = new Map();

  const record = (source, text) => {
    const hits = extractRefsByClause(text, CLOSING_CLAUSE_RE, { repoFullName });
    for (const hit of hits) {
      let list = byIssue.get(hit.issueNumber);
      if (!list) {
        list = [];
        byIssue.set(hit.issueNumber, list);
      }
      if (!list.some((item) => item.source === source && item.match === hit.match)) {
        list.push({ source, match: hit.match });
      }
    }
  };

  record('PR title', prTitle);
  record('PR body', prBody);

  for (const commit of commits || []) {
    const sha = String(commit?.sha || '').trim();
    const shortSha = sha ? sha.slice(0, 7) : 'unknown';
    const message = String(commit?.message ?? commit?.commit?.message ?? '');
    record(`commit ${shortSha}`, message);
  }

  return byIssue;
}

/**
 * Extract non-closing related issue numbers (Related to / Refs / References / Part of).
 * Returns Set<number>.
 */
export function extractRelatedReferences(rawText, { repoFullName = '' } = {}) {
  const hits = extractRefsByClause(rawText, RELATED_CLAUSE_RE, { repoFullName });
  return new Set(hits.map((h) => h.issueNumber));
}

/**
 * Scan a text block for internal batch/plan/session codenames.
 * Returns { errors: Array<Finding>, warnings: Array<Finding> }.
 */
export function scanPublicTextForInternalCodenames(rawText, sourceLabel = 'text') {
  const sanitized = stripUrlsAndFencedBlocks(rawText);
  const errors = [];
  const warnings = [];
  const seenErrors = new Set();
  const seenWarnings = new Set();

  for (const rule of HIGH_CONFIDENCE_CODENAME_RULES) {
    rule.regex.lastIndex = 0;
    for (const match of sanitized.matchAll(rule.regex)) {
      const token = match[0];
      const key = `${sourceLabel}|${rule.id}|${token}`;
      if (seenErrors.has(key)) continue;
      seenErrors.add(key);
      errors.push({
        source: sourceLabel,
        ruleId: rule.id,
        label: rule.label,
        match: token,
      });
    }
  }

  for (const rule of MEDIUM_RISK_CODENAME_RULES) {
    rule.regex.lastIndex = 0;
    for (const match of sanitized.matchAll(rule.regex)) {
      const token = match[0];
      const key = `${sourceLabel}|${rule.id}|${token}`;
      if (seenWarnings.has(key)) continue;
      seenWarnings.add(key);
      warnings.push({
        source: sourceLabel,
        ruleId: rule.id,
        label: rule.label,
        match: token,
      });
    }
  }

  return { errors, warnings };
}

function lookupIssueMeta(issuesByNumber, issueNumber) {
  if (!issuesByNumber) return undefined;
  if (issuesByNumber instanceof Map) {
    return issuesByNumber.get(issueNumber) ?? issuesByNumber.get(String(issueNumber));
  }
  return issuesByNumber[issueNumber] ?? issuesByNumber[String(issueNumber)];
}

/**
 * Run full PR governance validation (closing links consistency + public text codename scan).
 */
export function validatePrGovernance({
  prTitle = '',
  prBody = '',
  commits = [],
  issuesByNumber = new Map(),
  repoFullName = '',
} = {}) {
  const errors = [];
  const warnings = [];
  const info = [];

  const closingRefs = extractAllClosingReferences({
    prTitle,
    prBody,
    commits,
    repoFullName,
  });
  const relatedRefs = extractRelatedReferences(prBody, { repoFullName });

  if (closingRefs.size === 0) {
    info.push('No closing Issue references found in PR title, PR body, or PR commits.');
  } else {
    const passedIssues = [];

    for (const [issueNumber, sources] of closingRefs.entries()) {
      const sourceSummary = sources
        .map((s) => `${s.source} ("${s.match}")`)
        .join(', ');
      const meta = lookupIssueMeta(issuesByNumber, issueNumber);

      if (meta?.notFound) {
        info.push(
          `Skipping #${issueNumber} (404 not found; referenced in ${sourceSummary}).`
        );
        continue;
      }

      if (meta?.isPullRequest) {
        info.push(
          `Skipping #${issueNumber} (pull request, not an issue; referenced in ${sourceSummary}).`
        );
        continue;
      }

      let issueHasError = false;

      if (relatedRefs.has(issueNumber)) {
        issueHasError = true;
        errors.push(
          `Closing keyword conflict for #${issueNumber}: PR body declares it as non-closing reference (Related to / Refs / References / Part of), but closing keyword found in ${sourceSummary}. Remove the conflicting closing keyword (including from commit messages) or update the PR body.`
        );
      }

      if (meta) {
        const labels = new Set(
          (meta.labels || [])
            .map((l) => (typeof l === 'string' ? l : l?.name))
            .filter(Boolean)
        );
        const state = String(meta.state || '').toLowerCase();
        const stateReason = String(
          meta.stateReason ?? meta.state_reason ?? ''
        ).toLowerCase();

        const needsDiag = labels.has('triage: needs-diagnosis');
        const allowedBypass =
          labels.has('triage: ready') || labels.has('complexity: low');
        if (needsDiag && !allowedBypass) {
          issueHasError = true;
          errors.push(
            `Unapproved Issue #${issueNumber} (referenced in ${sourceSummary}): still labeled 'triage: needs-diagnosis' without 'triage: ready' or 'complexity: low'. Complete diagnosis and obtain maintainer approval first.`
          );
        }

        const disallowedReasons = [];
        if (labels.has('duplicate')) {
          disallowedReasons.push("labeled 'duplicate'");
        }
        if (labels.has('wontfix')) {
          disallowedReasons.push("labeled 'wontfix'");
        }
        if (state === 'closed' && stateReason === 'not_planned') {
          disallowedReasons.push("closed as 'not_planned'");
        }
        if (disallowedReasons.length > 0) {
          issueHasError = true;
          errors.push(
            `Disallowed closing target #${issueNumber} (referenced in ${sourceSummary}): Issue is ${disallowedReasons.join(' and ')}. Use 'Related to #${issueNumber}' instead of closing keywords.`
          );
        }
      }

      if (!issueHasError) {
        passedIssues.push(`#${issueNumber}`);
      }
    }

    if (passedIssues.length > 0) {
      info.push(`Closing Issue checks passed for: ${passedIssues.join(', ')}`);
    }
  }

  const textTargets = [
    { source: 'PR title', text: prTitle },
    { source: 'PR body', text: prBody },
    ...(commits || []).map((commit) => {
      const sha = String(commit?.sha || '').trim();
      const shortSha = sha ? sha.slice(0, 7) : 'unknown';
      return {
        source: `commit ${shortSha}`,
        text: String(commit?.message ?? commit?.commit?.message ?? ''),
      };
    }),
  ];

  const codenameErrors = [];
  const codenameWarnings = [];

  for (const target of textTargets) {
    const scan = scanPublicTextForInternalCodenames(target.text, target.source);
    for (const finding of scan.errors) {
      codenameErrors.push(finding);
      errors.push(
        `Internal codename detected in ${finding.source}: "${finding.match}" (${finding.label}). Remove internal batch/plan/session codenames from public PR titles, bodies, and commit messages.`
      );
    }
    for (const finding of scan.warnings) {
      codenameWarnings.push(finding);
      warnings.push(
        `Possible internal batch/phase phrasing in ${finding.source}: "${finding.match}" (${finding.label}). This reminder is non-blocking.`
      );
    }
  }

  if (codenameErrors.length === 0 && codenameWarnings.length === 0) {
    info.push('Public text codename hygiene check passed with 0 findings.');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    info,
    closingRefs,
    relatedRefs,
    codenameFindings: {
      errors: codenameErrors,
      warnings: codenameWarnings,
    },
  };
}

function runSelfTest() {
  const cases = [
    {
      name: 'allow closing a triage: ready open issue across PR body and commit body',
      run: () => {
        const res = validatePrGovernance({
          prTitle: 'ci: 强化 PR 治理门禁',
          prBody: '更新门禁逻辑。\n\nFixes #71',
          commits: [{ sha: '1111111abcdef', message: 'ci: 强化门禁\n\nFixes #71' }],
          issuesByNumber: {
            71: { state: 'open', labels: ['enhancement', 'triage: ready'] },
          },
        });
        return res.ok === true && res.warnings.length === 0;
      },
    },
    {
      name: 'allow closing a needs-diagnosis issue when complexity: low bypass is present',
      run: () => {
        const res = validatePrGovernance({
          prTitle: 'docs: 补充文档说明',
          prBody: 'Fixes #68',
          commits: [],
          issuesByNumber: {
            68: {
              state: 'open',
              labels: ['triage: needs-diagnosis', 'complexity: low'],
            },
          },
        });
        return res.ok === true;
      },
    },
    {
      name: 'block unapproved needs-diagnosis issue referenced only in commit body',
      run: () => {
        const res = validatePrGovernance({
          prTitle: 'fix(tauri): 修复同步逻辑',
          prBody: '修复一处状态同步问题。',
          commits: [{ sha: 'deadbeef1234', message: 'fix(tauri): 修复\n\nFixes #41' }],
          issuesByNumber: {
            41: { state: 'open', labels: ['triage: needs-diagnosis'] },
          },
        });
        return (
          res.ok === false &&
          res.errors.some(
            (e) => e.includes('#41') && e.includes('commit deadbee')
          )
        );
      },
    },
    {
      name: 'block lingering commit body Fixes #65 conflicting with PR body Related to #65 and duplicate label',
      run: () => {
        const res = validatePrGovernance({
          prTitle: 'fix(ui): 修复悬浮窗同步竞态',
          prBody: '修复同步问题。\n\nFixes #66\nRelated to #65',
          commits: [
            {
              sha: 'a1b2c3d4e5f6',
              message: 'fix(ui): 修复同步问题\n\nFixes #66\nFixes #65',
            },
          ],
          issuesByNumber: {
            66: { state: 'open', labels: ['bug', 'triage: ready'] },
            65: {
              state: 'closed',
              stateReason: 'not_planned',
              labels: ['duplicate'],
            },
          },
        });
        return (
          res.ok === false &&
          res.errors.some(
            (e) =>
              e.includes('conflict for #65') && e.includes('commit a1b2c3d')
          ) &&
          res.errors.some(
            (e) =>
              e.includes('Disallowed closing target #65') &&
              e.includes('duplicate') &&
              e.includes('not_planned') &&
              e.includes('commit a1b2c3d')
          )
        );
      },
    },
    {
      name: 'block Related-to conflict for Refs, References, Part of, Relates to, and Related:',
      run: () => {
        const variants = [
          'Refs #65',
          'References: #65',
          'Part of #65',
          'Relates to #65',
          'Related: #65',
        ];
        return variants.every((prBody) => {
          const res = validatePrGovernance({
            prTitle: 'fix(ui): 清理状态',
            prBody,
            commits: [{ sha: '99887766', message: 'fix(ui): 清理\n\nCloses #65' }],
            issuesByNumber: {
              65: { state: 'open', labels: ['triage: ready'] },
            },
          });
          return (
            res.ok === false &&
            res.errors.some(
              (e) =>
                e.includes('conflict for #65') && e.includes('commit 9988776')
            )
          );
        });
      },
    },
    {
      name: 'block closing keyword pointing to wontfix issue or closed not_planned issue without duplicate label',
      run: () => {
        const resWontfix = validatePrGovernance({
          prTitle: 'fix(core): 调整策略',
          prBody: 'Resolves #80',
          commits: [],
          issuesByNumber: {
            80: { state: 'open', labels: ['wontfix'] },
          },
        });
        const resNotPlanned = validatePrGovernance({
          prTitle: 'fix(core): 调整策略',
          prBody: 'Fixes #81',
          commits: [],
          issuesByNumber: {
            81: { state: 'closed', state_reason: 'not_planned', labels: [] },
          },
        });
        return (
          resWontfix.ok === false &&
          resWontfix.errors.some((e) => e.includes('wontfix')) &&
          resNotPlanned.ok === false &&
          resNotPlanned.errors.some((e) => e.includes('not_planned'))
        );
      },
    },
    {
      name: 'allow Related to #65 on duplicate/wontfix/not_planned issue when no closing keyword exists',
      run: () => {
        const res = validatePrGovernance({
          prTitle: 'fix(ui): 修复悬浮窗同步竞态',
          prBody: 'Fixes #66\nRelated to #65',
          commits: [
            { sha: 'abc1234', message: 'fix(ui): 修复同步\n\nFixes #66\nRelated to #65' },
          ],
          issuesByNumber: {
            66: { state: 'open', labels: ['triage: ready'] },
            65: { state: 'closed', stateReason: 'not_planned', labels: ['duplicate'] },
          },
        });
        return res.ok === true;
      },
    },
    {
      name: 'skip 404 and pull request numbers cleanly',
      run: () => {
        const res = validatePrGovernance({
          prTitle: 'ci: 更新门禁',
          prBody: 'Fixes #70\nFixes #9999\nRelated to #70',
          commits: [],
          issuesByNumber: {
            70: { state: 'closed', isPullRequest: true, labels: ['duplicate'] },
            9999: { notFound: true },
          },
        });
        return (
          res.ok === true &&
          res.info.some((line) => line.includes('#70') && line.includes('pull request')) &&
          res.info.some((line) => line.includes('#9999') && line.includes('404'))
        );
      },
    },
    {
      name: 'ignore closing and related keywords inside fenced code blocks, inline backticks, and HTML comments',
      run: () => {
        const prBody = [
          '支持跳过代码示例，例如 `Fixes #65` 和 `` `Closes #65` ``。',
          '<!-- Fixes #65 -->',
          '```markdown',
          'Fixes #65',
          'Closes #41',
          '```',
          '~~~text',
          'Resolves #65',
          '~~~',
          'Fixes #71',
        ].join('\n');
        const res = validatePrGovernance({
          prTitle: 'ci: 强化治理校验',
          prBody,
          commits: [
            {
              sha: 'cafe001',
              message: 'ci: 补齐说明\n\n示例 `Fixes #65` 不应触发。\n\nFixes #71',
            },
          ],
          issuesByNumber: {
            71: { state: 'open', labels: ['triage: ready'] },
            65: { state: 'closed', stateReason: 'not_planned', labels: ['duplicate'] },
            41: { state: 'open', labels: ['triage: needs-diagnosis'] },
          },
        });
        return res.ok === true && res.closingRefs.size === 1 && res.closingRefs.has(71);
      },
    },
    {
      name: 'unclosed stray backtick or stray fence cannot hide real closing keywords',
      run: () => {
        const res = validatePrGovernance({
          prTitle: 'fix(ui): 修复',
          prBody: 'stray ` backtick on line 1\n```\nunclosed fence\nFixes #65',
          commits: [],
          issuesByNumber: {
            65: { state: 'closed', stateReason: 'not_planned', labels: ['duplicate'] },
          },
        });
        return res.ok === false && res.closingRefs.has(65);
      },
    },
    {
      name: 'support multiple issues in one clause and same-repo vs foreign-repo references',
      run: () => {
        const refs = extractAllClosingReferences({
          prTitle: 'fix(core): 修复边界',
          prBody:
            'Fixes #66, #67 and #68\nCloses Chimelight/sky-duet#71 & other-org/other-repo#99',
          commits: [],
          repoFullName: 'Chimelight/sky-duet',
        });
        return (
          refs.has(66) &&
          refs.has(67) &&
          refs.has(68) &&
          refs.has(71) &&
          !refs.has(99)
        );
      },
    },
    {
      name: 'hard-block English wave numbers in PR title, body, and commit messages',
      run: () => {
        const res = validatePrGovernance({
          prTitle: 'fix(ui): 修复 Wave 2 遗留问题',
          prBody: '收尾 wave-3 改动',
          commits: [{ sha: 'f00ba12', message: 'fix(ui): 完成 wave2 修复' }],
        });
        return (
          res.ok === false &&
          res.codenameFindings.errors.some(
            (f) => f.source === 'PR title' && f.match === 'Wave 2'
          ) &&
          res.codenameFindings.errors.some(
            (f) => f.source === 'PR body' && f.match === 'wave-3'
          ) &&
          res.codenameFindings.errors.some(
            (f) => f.source === 'commit f00ba12' && f.match === 'wave2'
          )
        );
      },
    },
    {
      name: 'hard-block case-sensitive temporary PR plan codes (PR-A, PR B, PR-12) without blocking PR #70, lowercase, PR I, or PR A/B',
      run: () => {
        const blocked = validatePrGovernance({
          prTitle: 'ci: 对齐 PR-A/PR-B 与 PR-I 门禁',
          prBody: '依赖 PR B 与 PR-12 的前置调整',
          commits: [],
        });
        const allowed = validatePrGovernance({
          prTitle: 'ci: 同步 PR #70 后的治理校验',
          prBody:
            'PR Squash Merge 与 PR CI 均保持兼容；The PR I opened yesterday fixes the issue. 在 PR A/B 对比测试中验证通过；允许 pr-a、pr-1、PR 70、PR_TITLE、probe_cache。',
          commits: [],
        });
        return (
          blocked.ok === false &&
          blocked.codenameFindings.errors.length === 5 &&
          allowed.ok === true &&
          allowed.warnings.length === 0
        );
      },
    },
    {
      name: 'hard-block composite breakdown codes (W2-1, B1-2) without blocking W1/B1/lowercase',
      run: () => {
        const blocked = validatePrGovernance({
          prTitle: 'fix(core): 完成 W2-1 与 B1-2',
          prBody: '拆分任务 W1-10',
          commits: [],
        });
        const allowed = validatePrGovernance({
          prTitle: 'fix(core): 兼容 W1 与 B1 快捷键及 w1-2 样式',
          prBody: '遵循 NG-1、INV-7、E2E-10 规范，不阻断 W1-2-3 格式。',
          commits: [],
        });
        return (
          blocked.ok === false &&
          blocked.codenameFindings.errors.length === 3 &&
          allowed.ok === true &&
          allowed.warnings.length === 0
        );
      },
    },
    {
      name: 'hard-block multi-agent session/sprint codenames and explicit Chinese internal batch phrases',
      run: () => {
        const blocked = validatePrGovernance({
          prTitle: 'ci: 同步会话 A 与波次 2 整改',
          prBody:
            '包含 Session A、Agent B、Sprint 2、内部批次 1、内部计划A、第二波次、第 2 批次、开发批次 1、冲刺 2。',
          commits: [],
        });
        const allowed = validatePrGovernance({
          prTitle: 'ci: 强化公开文本内部代号检查',
          prBody:
            '本校验用于拦截内部批次代号、波次编号与多会话代号。In this session a user can open Agent Marketplace, keep 当前会话 active, set user-agent 2, or wrap wave\n2 across lines. In the session I tested on Windows, it crashed. The agent I ran caught a race condition. Session A/B comparison passed.',
          commits: [],
        });
        return (
          blocked.ok === false &&
          blocked.codenameFindings.errors.length === 11 &&
          blocked.warnings.length === 0 &&
          allowed.ok === true &&
          allowed.warnings.length === 0
        );
      },
    },
    {
      name: 'warn (non-blocking) on neutral Batch/Phase and Chinese 第 X 批/波 without matching 第 X 轮/Round/Run',
      run: () => {
        const warned = validatePrGovernance({
          prTitle: 'docs: 更新路线图说明',
          prBody: '按 Batch 2、Phase 3、第 2 批、第三波逐步落地。',
          commits: [],
        });
        const clean = validatePrGovernance({
          prTitle: 'test: 补充第 2 轮回归验证',
          prBody: '8 轮资源稳定性测试、Round 2 与 Run 2 全部通过，batch size 16 正常。',
          commits: [],
        });
        return (
          warned.ok === true &&
          warned.warnings.length === 4 &&
          clean.ok === true &&
          clean.warnings.length === 0
        );
      },
    },
    {
      name: 'zero false positives on WAV, M1, B1, F8, C4, P0-P3, T1-T9, NG-1, INV-7, E2E-10, PR #70, probe_cache, Run 2',
      run: () => {
        const text = [
          '支持 WAV / WAV16 / waveform 音频解码与 probe_cache 缓存。',
          '芯片 M1~M4、优先级 P0~P3、音轨 T1~T9、单码 W1 / B1、音高 C4、热键 F8 均正常。',
          '遵循 NG-1~NG-6、INV-1~INV-7，通过 E2E-9 / E2E-10 与 Run 2 / Round 2 / 第 2 轮检查。',
          '参考 PR #70 的修复记录。',
          'Co-authored-by: Gemini-Neon-High@Antigravity <noreply@google.com>',
        ].join('\n');
        const res = validatePrGovernance({
          prTitle: 'fix(audio): 修复 WAV 与 probe_cache 在 M1/F8/PR #70 场景的兼容',
          prBody: text,
          commits: [{ sha: '1234567', message: `fix(audio): 兼容 WAV 与 Run 2\n\n${text}` }],
        });
        return res.ok === true && res.warnings.length === 0;
      },
    },
    {
      name: 'strip URLs (stopping before CJK punctuation) and closed fenced code blocks, but not unclosed fences',
      run: () => {
        const clean = validatePrGovernance({
          prTitle: 'docs: 补充外部链接与代码示例',
          prBody: [
            '历史参考链接：https://github.com/Chimelight/sky-duet/tree/fix/wave2-core-storage',
            '```text',
            'Wave 2 / PR-A / W2-1 / Session A / Batch 2',
            '```',
          ].join('\n'),
          commits: [],
        });
        const afterChinesePunct = validatePrGovernance({
          prTitle: 'docs: 校验中文标点后紧接代号',
          prBody: '详见https://example.com/path，Wave2 与https://example.com/a。PR-A',
          commits: [],
        });
        const unclosed = validatePrGovernance({
          prTitle: 'docs: 测试未闭合代码块',
          prBody: '```\nWave 2 leaked after unclosed fence',
          commits: [],
        });
        return (
          clean.ok === true &&
          clean.warnings.length === 0 &&
          afterChinesePunct.ok === false &&
          afterChinesePunct.codenameFindings.errors.some((f) => f.match === 'Wave2') &&
          afterChinesePunct.codenameFindings.errors.some((f) => f.match === 'PR-A') &&
          unclosed.ok === false &&
          unclosed.codenameFindings.errors.some((f) => f.match === 'Wave 2')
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

function printUsage(stream = process.stderr) {
  stream.write(
    [
      'Usage:',
      '  node scripts/check-pr-governance.mjs --self-test',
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

  process.stderr.write(
    `[check-pr-governance] Invalid arguments: ${args.join(' ')}\n`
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
