#!/usr/bin/env node
/**
 * SkyDuet Windows Real-Desktop Proactive Audit (Issue #35 / hardened in Issue #51)
 *
 * Connects to the compiled Tauri 2 + WebView2 desktop executable over CDP
 * (Chrome DevTools Protocol) using fully isolated temporary data directories
 * (`SKYDUET_DATA_DIR` + `WEBVIEW2_USER_DATA_FOLDER` under `os.tmpdir()`) so it
 * NEVER touches the user's real `%APPDATA%\com.chimelight.skyduet` or unrelated
 * `skyduet-desktop` instances.
 *
 * Verifies four proactive categories:
 *   1. Cross-window sync & concurrency races (main <-> overlay)
 *   2. Real Rust backend E2E & restart persistence (with Run 2 error guards)
 *   3. Windows native boundaries (real WASAPI IPC, AI refresh, update check, privacy, i18n, Atlas)
 *   4. 8-cycle mixed resource stress (same-page DOM, CDP heap/nodes/listeners, WebView2 memory,
 *      real overlay open/close round-trips), multi-state close (0 zombies) & isolated log health
 *
 * Usage:
 *   node scripts/win-desktop-audit.mjs [options]
 *
 * Options:
 *   --exe <path>          Override path to skyduet-desktop.exe
 *   --port-base <number>  Base CDP debugging port (default: 19301; Run 2 uses portBase + 1)
 *   --report-json <path>  Write structured JSON audit results to <path>
 *   --self-test           Run pure-logic headless self-tests (zero GUI launch, zero AppData touch)
 *   --help, -h            Show usage information
 */

import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_FILE);
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(SCRIPT_DIR, '../../..');
const DEFAULT_EXE_PATH = path.join(REPO_ROOT, 'target', 'release', 'skyduet-desktop.exe');
const INSTRUMENTS_JSON_PATH = path.join(REPO_ROOT, 'data', 'instruments.json');
const DESKTOP_PKG_URL = new URL('../package.json', import.meta.url);

const DEFAULT_PORT_BASE = 19301;

export const DEFAULT_STRESS_THRESHOLDS = Object.freeze({
  maxDomDelta: 80,
  maxHeapDeltaMb: 12,
  maxCdpNodesDelta: 100,
  maxListenersDelta: 20,
  maxMainWsDeltaMb: 80,
  maxWebView2WsDeltaMb: 180,
  maxMainHandleDelta: 200,
  maxWebView2HandleDelta: 500,
});

const I18N_NAMESPACES = [
  'common',
  'drum',
  'nav',
  'toast',
  'library',
  'studio',
  'atlas',
  'settings',
  'feedback',
  'overlay',
];

const BENIGN_FILE_EXTENSIONS = [
  'json',
  'skyduet',
  'exe',
  'md',
  'txt',
  'log',
  'toml',
  'yaml',
  'yml',
  'png',
  'webp',
  'jpg',
  'jpeg',
  'svg',
  'ico',
  'gif',
  'wav',
  'mp3',
  'ogg',
  'flac',
  'mid',
  'midi',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'css',
  'html',
  'htm',
  'zip',
  'msi',
  'dmg',
  'deb',
  'pdf',
  'csv',
  'xml',
  'ini',
  'cfg',
  'env',
  'bat',
  'ps1',
  'sh',
];

const BENIGN_EXT_SET = new Set(BENIGN_FILE_EXTENSIONS);
const RAW_I18N_KEY_RE_SOURCE = `(?<![A-Za-z0-9_./\\\\-])(?:${I18N_NAMESPACES.join('|')})\\.[a-zA-Z0-9_]+(?:\\.[a-zA-Z0-9_]+)*(?![A-Za-z0-9_-])`;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function resolveRepoPaths() {
  return {
    scriptDir: SCRIPT_DIR,
    desktopDir: DESKTOP_DIR,
    repoRoot: REPO_ROOT,
    defaultExePath: DEFAULT_EXE_PATH,
    instrumentsJsonPath: INSTRUMENTS_JSON_PATH,
    desktopPkgPath: fileURLToPath(DESKTOP_PKG_URL),
  };
}

export function parseCliArgs(argv, cwd = process.cwd()) {
  const options = {
    exePath: DEFAULT_EXE_PATH,
    exeExplicit: false,
    portBase: DEFAULT_PORT_BASE,
    reportJsonPath: null,
    selfTest: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    }
    if (arg === '--self-test') {
      options.selfTest = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--exe' || arg.startsWith('--exe=')) {
      const value = arg.startsWith('--exe=') ? arg.slice('--exe='.length) : argv[++i];
      if (!value) {
        throw new Error('Missing value for --exe');
      }
      options.exePath = path.resolve(cwd, value);
      options.exeExplicit = true;
      continue;
    }
    if (arg === '--port-base' || arg.startsWith('--port-base=')) {
      const raw = arg.startsWith('--port-base=') ? arg.slice('--port-base='.length) : argv[++i];
      if (raw === undefined || raw === '') {
        throw new Error('Missing value for --port-base');
      }
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65534) {
        throw new Error(`Invalid --port-base "${raw}": expected an integer between 1024 and 65534`);
      }
      options.portBase = parsed;
      continue;
    }
    if (arg === '--report-json' || arg.startsWith('--report-json=')) {
      const value = arg.startsWith('--report-json=')
        ? arg.slice('--report-json='.length)
        : argv[++i];
      if (!value) {
        throw new Error('Missing value for --report-json');
      }
      options.reportJsonPath = path.resolve(cwd, value);
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }

  return options;
}

export function buildIsolatedAuditDirs(tmpBase = os.tmpdir(), token = `${Date.now()}-${process.pid}`) {
  const cleanBase = String(tmpBase || '').trim();
  const cleanToken = String(token || '').trim().replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleanBase) {
    throw new Error('tmpBase is required to construct isolated audit directories');
  }
  if (!cleanToken) {
    throw new Error('token is required to construct isolated audit directories');
  }
  const rootDir = path.join(cleanBase, `skyduet-win-audit-data-${cleanToken}`);
  return resolveIsolatedAuditDirs(rootDir);
}

export function resolveIsolatedAuditDirs(rootDir) {
  const cleanRoot = String(rootDir || '').trim();
  if (!cleanRoot) {
    throw new Error('rootDir is required');
  }
  const dataDir = path.join(cleanRoot, 'data');
  const webView2UserDataDir = path.join(cleanRoot, 'webview2-user-data');
  const logPath = path.join(dataDir, 'logs', 'skyduet.log');
  return {
    rootDir: cleanRoot,
    dataDir,
    webView2UserDataDir,
    logPath,
  };
}

export function buildAuditLaunchEnv(baseEnv = {}, { port, dataDir, webView2UserDataDir } = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid CDP port "${port}": expected integer 1024..65535`);
  }
  const cleanDataDir = String(dataDir || '').trim();
  const cleanWebView2Dir = String(webView2UserDataDir || '').trim();
  if (!cleanDataDir) {
    throw new Error('dataDir is required for isolated desktop launch');
  }
  if (!cleanWebView2Dir) {
    throw new Error('webView2UserDataDir is required for isolated desktop launch');
  }
  return {
    ...baseEnv,
    SKYDUET_DATA_DIR: cleanDataDir,
    WEBVIEW2_USER_DATA_FOLDER: cleanWebView2Dir,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  };
}

function normalizeComparablePath(inputPath, platform = process.platform) {
  const raw = String(inputPath || '').trim();
  if (!raw) return '';
  // Strip Windows extended-length prefix \\?\ if returned by Rust canonicalize
  const unprefixed = raw.replace(/^\\\\\?\\/, '');
  const unified = unprefixed.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? unified.toLowerCase() : unified;
}

export function isIsolatedDataDirActive(reportedDataDir, expectedDataDir, platform = process.platform) {
  const reported = normalizeComparablePath(reportedDataDir, platform);
  const expected = normalizeComparablePath(expectedDataDir, platform);
  if (!reported || !expected) return false;
  return reported === expected;
}

export function buildTaskkillArgs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID for taskkill: ${pid}`);
  }
  return ['/F', '/T', '/PID', String(pid)];
}

export function createCleanupController({
  rootDir,
  webView2UserDataDir,
  killPidTree,
  killIsolatedWebView2,
  removeDir,
  onLog = () => {},
} = {}) {
  const spawnedPids = new Set();
  let cleaned = false;

  return {
    trackPid(pid) {
      if (Number.isInteger(pid) && pid > 0) {
        spawnedPids.add(pid);
      }
    },
    getTrackedPids() {
      return Array.from(spawnedPids);
    },
    isCleaned() {
      return cleaned;
    },
    cleanup(reason = 'finally') {
      if (cleaned) {
        return { alreadyCleaned: true, reason, killedPids: [], removedDir: false };
      }
      cleaned = true;

      const killedPids = [];
      for (const pid of spawnedPids) {
        try {
          killPidTree?.(pid);
          killedPids.push(pid);
        } catch {
          // Best-effort cleanup if tracked PID already exited
        }
      }

      if (webView2UserDataDir) {
        try {
          killIsolatedWebView2?.(webView2UserDataDir);
        } catch {
          // Best-effort cleanup of isolated WebView2 child processes
        }
      }

      let removedDir = false;
      if (rootDir) {
        try {
          removedDir = Boolean(removeDir?.(rootDir));
        } catch {
          removedDir = false;
        }
      }

      onLog(
        `[CLEANUP:${reason}] Terminated tracked PID trees (${JSON.stringify(killedPids)}) and cleaned isolated audit workspace (removed=${removedDir}).`
      );
      return { alreadyCleaned: false, reason, killedPids, removedDir };
    },
  };
}

export function evaluateWasapiAudit({
  ipcCompleted,
  ipcError = null,
  elapsedMs,
  devices,
  selectFound = true,
  selectDynamicOptionCount = 0,
  hasAudioErrorBanner = false,
  maxMs = 12000,
} = {}) {
  const reasons = [];
  if (!ipcCompleted) reasons.push('ipc_not_completed');
  if (ipcError) reasons.push(`ipc_error:${ipcError}`);
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= maxMs) {
    reasons.push(`elapsed_out_of_range:${elapsedMs}`);
  }
  if (!Array.isArray(devices)) {
    reasons.push('devices_not_array');
  } else {
    const invalidDevice = devices.some(
      (d) =>
        !d ||
        typeof d !== 'object' ||
        typeof d.id !== 'string' ||
        typeof d.name !== 'string' ||
        !d.name.trim()
    );
    if (invalidDevice) {
      reasons.push('invalid_device_shape');
    }
    if (devices.length > 0 && selectDynamicOptionCount < devices.length) {
      reasons.push(`ui_missing_devices:ui=${selectDynamicOptionCount}<ipc=${devices.length}`);
    }
  }
  if (!selectFound) {
    reasons.push('audio_select_missing');
  }
  if (hasAudioErrorBanner) {
    reasons.push('audio_error_banner_visible');
  }

  return {
    pass: reasons.length === 0,
    reasons,
    deviceCount: Array.isArray(devices) ? devices.length : -1,
    selectDynamicOptionCount,
  };
}

export function evaluateAiRefreshResult({
  completed,
  elapsedMs,
  hasTimeoutError = false,
  aiErrorText = null,
  maxMs = 25000,
} = {}) {
  const reasons = [];
  if (!completed) reasons.push('refresh_did_not_settle');
  if (hasTimeoutError) reasons.push('ipc_timeout');
  if (aiErrorText && String(aiErrorText).trim()) {
    reasons.push(`ai_error:${String(aiErrorText).trim().slice(0, 120)}`);
  }
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= maxMs) {
    reasons.push(`elapsed_exceeded:${elapsedMs}ms>=${maxMs}ms`);
  }
  return {
    pass: reasons.length === 0,
    reasons,
  };
}

export function evaluateUpdateCheckResult({
  completed,
  elapsedMs,
  upToDate = false,
  hasUpdate = false,
  errorText = null,
  maxMs = 25000,
} = {}) {
  const errStr = errorText ? String(errorText).trim() : '';
  const hasTimeoutError = /IPC_TIMEOUT|timed out|timeout|超时/i.test(errStr);
  const isRateLimited = /\bHTTP (?:403|429)\b|频率受限|rate limit/i.test(errStr);
  const validElapsed =
    typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < maxMs;

  let outcome = 'unknown';
  if (!completed || hasTimeoutError || !validElapsed) {
    outcome = 'timeout';
  } else if (upToDate && !errStr) {
    outcome = 'up_to_date';
  } else if (hasUpdate && !errStr) {
    outcome = 'update_available';
  } else if (errStr && isRateLimited) {
    outcome = 'rate_limited';
  } else if (errStr) {
    outcome = 'error';
  }

  const reasons = [];
  if (!completed) reasons.push('check_did_not_settle');
  if (hasTimeoutError) reasons.push('ipc_timeout_banner');
  if (!validElapsed) reasons.push(`elapsed_exceeded:${elapsedMs}ms>=${maxMs}ms`);
  if (outcome === 'rate_limited') reasons.push('github_api_rate_limited');
  if (outcome === 'error') reasons.push(`update_error:${errStr.slice(0, 120)}`);
  if (outcome === 'unknown') reasons.push('no_update_status_rendered');

  const pass = outcome === 'up_to_date' || outcome === 'update_available';
  return {
    pass,
    outcome,
    hasTimeoutError,
    reasons,
  };
}

export function evaluateStressMetrics({
  baseTab,
  afterTab,
  cycles = 8,
  overlayRoundTripsPassed = 0,
  baseDom,
  afterDom,
  baseCdp,
  afterCdp,
  baseProcs,
  afterProcs,
  thresholds = DEFAULT_STRESS_THRESHOLDS,
} = {}) {
  const limits = { ...DEFAULT_STRESS_THRESHOLDS, ...thresholds };
  const reasons = [];

  if (!baseTab || !afterTab || baseTab !== afterTab) {
    reasons.push(`tab_mismatch:${baseTab || 'none'}!=${afterTab || 'none'}`);
  }
  if (overlayRoundTripsPassed < cycles) {
    reasons.push(`overlay_round_trips:${overlayRoundTripsPassed}/${cycles}`);
  }

  const domDelta =
    typeof baseDom === 'number' && typeof afterDom === 'number' ? afterDom - baseDom : Number.NaN;
  if (!Number.isFinite(domDelta)) {
    reasons.push('missing_dom_metrics');
  } else if (Math.abs(domDelta) > limits.maxDomDelta) {
    reasons.push(`dom_delta:${domDelta}(limit:${limits.maxDomDelta})`);
  }

  let heapDeltaMb = Number.NaN;
  let cdpNodesDelta = Number.NaN;
  let listenersDelta = Number.NaN;
  if (!baseCdp || !afterCdp) {
    reasons.push('missing_cdp_metrics');
  } else {
    heapDeltaMb = Number(
      (((afterCdp.jsHeapUsedSize ?? 0) - (baseCdp.jsHeapUsedSize ?? 0)) / (1024 * 1024)).toFixed(2)
    );
    cdpNodesDelta = (afterCdp.nodes ?? 0) - (baseCdp.nodes ?? 0);
    listenersDelta = (afterCdp.jsEventListeners ?? 0) - (baseCdp.jsEventListeners ?? 0);
    if (!Number.isFinite(heapDeltaMb) || heapDeltaMb >= limits.maxHeapDeltaMb) {
      reasons.push(`cdp_heap_delta:${heapDeltaMb}MB(limit:<${limits.maxHeapDeltaMb}MB)`);
    }
    if (!Number.isFinite(cdpNodesDelta) || cdpNodesDelta >= limits.maxCdpNodesDelta) {
      reasons.push(`cdp_nodes_delta:${cdpNodesDelta}(limit:<${limits.maxCdpNodesDelta})`);
    }
    if (!Number.isFinite(listenersDelta) || listenersDelta > limits.maxListenersDelta) {
      reasons.push(`cdp_listeners_delta:${listenersDelta}(limit:<=${limits.maxListenersDelta})`);
    }
  }

  let mainWsDeltaMb = Number.NaN;
  let mainHandleDelta = Number.NaN;
  let webview2WsDeltaMb = Number.NaN;
  let webview2HandleDelta = Number.NaN;
  if (!baseProcs?.main || !afterProcs?.main) {
    reasons.push('missing_main_process_metrics');
  } else {
    mainWsDeltaMb = Number(((afterProcs.main.wsMb ?? 0) - (baseProcs.main.wsMb ?? 0)).toFixed(1));
    mainHandleDelta = (afterProcs.main.handles ?? 0) - (baseProcs.main.handles ?? 0);
    if (mainWsDeltaMb >= limits.maxMainWsDeltaMb) {
      reasons.push(`main_ws_delta:${mainWsDeltaMb}MB(limit:<${limits.maxMainWsDeltaMb}MB)`);
    }
    if (mainHandleDelta >= limits.maxMainHandleDelta) {
      reasons.push(`main_handle_delta:${mainHandleDelta}(limit:<${limits.maxMainHandleDelta})`);
    }
  }

  if (!baseProcs?.webview2 || !afterProcs?.webview2) {
    reasons.push('missing_webview2_process_metrics');
  } else {
    webview2WsDeltaMb = Number(
      ((afterProcs.webview2.totalWsMb ?? 0) - (baseProcs.webview2.totalWsMb ?? 0)).toFixed(1)
    );
    webview2HandleDelta =
      (afterProcs.webview2.totalHandles ?? 0) - (baseProcs.webview2.totalHandles ?? 0);
    if (webview2WsDeltaMb >= limits.maxWebView2WsDeltaMb) {
      reasons.push(
        `webview2_ws_delta:${webview2WsDeltaMb}MB(limit:<${limits.maxWebView2WsDeltaMb}MB)`
      );
    }
    if (webview2HandleDelta >= limits.maxWebView2HandleDelta) {
      reasons.push(
        `webview2_handle_delta:${webview2HandleDelta}(limit:<${limits.maxWebView2HandleDelta})`
      );
    }
  }

  return {
    pass: reasons.length === 0,
    reasons,
    deltas: {
      domDelta,
      heapDeltaMb,
      cdpNodesDelta,
      listenersDelta,
      mainWsDeltaMb,
      mainHandleDelta,
      webview2WsDeltaMb,
      webview2HandleDelta,
    },
  };
}

export function evaluateRuntimeHealth({
  mainPageErrors = [],
  mainConsoleErrors = [],
  overlayPageErrors = [],
  overlayConsoleErrors = [],
  run2PageErrors = [],
  run2ConsoleErrors = [],
  logExists = false,
  matchedBadLogs = [],
} = {}) {
  const reasons = [];
  if (mainPageErrors.length > 0) reasons.push(`run1_main_page_errors:${mainPageErrors.length}`);
  if (mainConsoleErrors.length > 0) {
    reasons.push(`run1_main_console_errors:${mainConsoleErrors.length}`);
  }
  if (overlayPageErrors.length > 0) {
    reasons.push(`run1_overlay_page_errors:${overlayPageErrors.length}`);
  }
  if (overlayConsoleErrors.length > 0) {
    reasons.push(`run1_overlay_console_errors:${overlayConsoleErrors.length}`);
  }
  if (run2PageErrors.length > 0) reasons.push(`run2_main_page_errors:${run2PageErrors.length}`);
  if (run2ConsoleErrors.length > 0) {
    reasons.push(`run2_main_console_errors:${run2ConsoleErrors.length}`);
  }
  if (!logExists) reasons.push('isolated_skyduet_log_missing');
  if (matchedBadLogs.length > 0) reasons.push(`bad_logs:${matchedBadLogs.join(',')}`);

  return {
    pass: reasons.length === 0,
    reasons,
  };
}

export function findLeakedI18nKeys(text) {
  if (!text) return [];
  const re = new RegExp(RAW_I18N_KEY_RE_SOURCE, 'g');
  const matches = text.match(re) || [];
  const leaked = [];
  const seen = new Set();
  for (const token of matches) {
    const segments = token.split('.');
    const lastSegment = segments[segments.length - 1].toLowerCase();
    if (BENIGN_EXT_SET.has(lastSegment)) {
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      leaked.push(token);
    }
  }
  return leaked;
}

export function detectPrivacyLeaks(text, identity = {}) {
  const reasons = [];
  const content = String(text || '');
  const username = (identity.username || '').trim();
  const userProfile = (identity.userProfile || '').trim();
  const homeDir = (identity.homeDir || '').trim();

  if (username) {
    const escapedUser = escapeRegex(username);
    if (
      new RegExp(`(?:Users|home)[\\\\/]+${escapedUser}(?=$|[\\\\/\\s"'\\])},:;])`, 'i').test(
        content
      )
    ) {
      reasons.push(`username_path:${username}`);
    }
  }

  for (const [label, dirPath] of [
    ['userProfile', userProfile],
    ['homeDir', homeDir],
  ]) {
    if (dirPath && dirPath.length >= 4) {
      const normalizedForward = dirPath.replace(/\\/g, '/');
      const normalizedBack = dirPath.replace(/\//g, '\\');
      const normalizedDoubleBack = normalizedBack.replace(/\\/g, '\\\\');
      const lower = content.toLowerCase();
      if (
        lower.includes(normalizedForward.toLowerCase()) ||
        lower.includes(normalizedBack.toLowerCase()) ||
        lower.includes(normalizedDoubleBack.toLowerCase())
      ) {
        reasons.push(`literal_${label}`);
      }
    }
  }

  if (/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,})\b/.test(content)) {
    reasons.push('github_token');
  }

  return {
    leaked: reasons.length > 0,
    reasons,
  };
}

function loadInstrumentsCatalog() {
  const raw = fs.readFileSync(INSTRUMENTS_JSON_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  const instruments = Array.isArray(parsed.instruments) ? parsed.instruments : [];
  return { schemaVersion: parsed.schemaVersion, instruments };
}

function writeReportJson(reportPath, payload) {
  if (!reportPath) return;
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function printUsage() {
  console.log(
    [
      'SkyDuet Windows Real-Desktop Proactive Audit (Issue #35 / #51)',
      '',
      'Usage:',
      '  node scripts/win-desktop-audit.mjs [options]',
      '',
      'Options:',
      '  --exe <path>          Override skyduet-desktop.exe path',
      `  --port-base <number>  Base CDP port (default: ${DEFAULT_PORT_BASE})`,
      '  --report-json <path>  Write structured JSON report to <path>',
      '  --self-test           Run pure-logic headless self-tests (no GUI, no AppData touch)',
      '  --help, -h            Show this help message',
    ].join('\n')
  );
}

// =============================================================================
// Headless Self-Test Mode (Zero GUI launch, zero process kill, zero AppData)
// =============================================================================
function runSelfTest(cliOptions) {
  const results = [];
  const record = (category, name, pass, detail) => {
    results.push({ category, name, pass: Boolean(pass), detail });
    console.log(`[${pass ? 'PASS' : 'FAIL'}] [${category}] ${name} :: ${detail}`);
  };

  // 1. CLI parsing checks
  try {
    const def = parseCliArgs([], REPO_ROOT);
    const custom = parseCliArgs(
      ['--', '--exe', 'custom/app.exe', '--port-base=19400', '--report-json', 'out/report.json', '--self-test'],
      REPO_ROOT
    );
    let invalidPortThrew = false;
    try {
      parseCliArgs(['--port-base', '70000'], REPO_ROOT);
    } catch {
      invalidPortThrew = true;
    }
    let unknownFlagThrew = false;
    try {
      parseCliArgs(['--does-not-exist'], REPO_ROOT);
    } catch {
      unknownFlagThrew = true;
    }
    const ok =
      def.portBase === DEFAULT_PORT_BASE &&
      def.exePath === DEFAULT_EXE_PATH &&
      !def.selfTest &&
      def.reportJsonPath === null &&
      custom.exePath === path.resolve(REPO_ROOT, 'custom/app.exe') &&
      custom.portBase === 19400 &&
      custom.reportJsonPath === path.resolve(REPO_ROOT, 'out/report.json') &&
      custom.selfTest === true &&
      invalidPortThrew &&
      unknownFlagThrew;
    record(
      'SelfTest',
      'CLI argument parsing (defaults, overrides, separator, validation)',
      ok,
      `defaultPort=${def.portBase}, customPort=${custom.portBase}, invalidPortRejected=${invalidPortThrew}, unknownFlagRejected=${unknownFlagThrew}`
    );
  } catch (err) {
    record('SelfTest', 'CLI argument parsing', false, String(err));
  }

  // 2. Raw i18n key regex: benign filenames ignored, real keys caught
  {
    const benignText = [
      'Saved settings.json and projects/index.json cleanly.',
      'Imported foo.skyduet via skyduet-desktop.exe (see README.md).',
      'Paths: C:\\Temp\\settings.json, /tmp/overlay.png, atlas.icon.webp, library.backup.json, common.ts, drum.wav.',
    ].join('\n');
    const benignHits = findLeakedI18nKeys(benignText);

    const leakedText = [
      'Broken labels: settings.devMode.title, atlas.card.preview, nav.overlay,',
      'toast.demoLoaded, feedback.modal.title, common.ipcTimeout, drum.role.kick.',
      'Still ignore settings.json and foo.skyduet alongside real keys.',
    ].join('\n');
    const leakedHits = findLeakedI18nKeys(leakedText);
    const expectedLeaks = [
      'settings.devMode.title',
      'atlas.card.preview',
      'nav.overlay',
      'toast.demoLoaded',
      'feedback.modal.title',
      'common.ipcTimeout',
      'drum.role.kick',
    ];
    const allExpectedFound = expectedLeaks.every((k) => leakedHits.includes(k));
    const noExtraFalsePositives = leakedHits.length === expectedLeaks.length;
    record(
      'SelfTest',
      'Raw i18n key regex ignores benign filenames and catches leaked keys',
      benignHits.length === 0 && allExpectedFound && noExtraFalsePositives,
      `benignHits=${JSON.stringify(benignHits)}, leakedHits=${JSON.stringify(leakedHits)}`
    );
  }

  // 3. Privacy redaction detector
  {
    const cleanReport = [
      '# SkyDuet Diagnostic Report',
      '- Data dir: `%USERPROFILE%\\AppData\\Roaming\\com.chimelight.skyduet`',
      '- Home: `$HOME/.config/skyduet`',
      '- Token: `<redacted>`',
    ].join('\n');
    const cleanCheck = detectPrivacyLeaks(cleanReport, {
      username: 'alice.test',
      userProfile: 'C:\\Users\\alice.test',
      homeDir: 'C:\\Users\\alice.test',
    });

    const winLeakCheck = detectPrivacyLeaks(
      'Error reading C:\\Users\\alice.test\\AppData\\Roaming\\com.chimelight.skyduet\\settings.json',
      { username: 'alice.test', userProfile: 'C:\\Users\\alice.test' }
    );
    const jsonEscapedWinLeakCheck = detectPrivacyLeaks(
      '{"diagPath":"C:\\\\Users\\\\alice.test\\\\AppData\\\\Roaming\\\\com.chimelight.skyduet"}',
      { username: 'alice.test', userProfile: 'C:\\Users\\alice.test' }
    );
    const posixLeakCheck = detectPrivacyLeaks('Path: /home/bob_dev/sky-duet/logs', {
      username: 'bob_dev',
      homeDir: '/home/bob_dev',
    });
    const tokenLeakCheck = detectPrivacyLeaks(
      'Authorization: token ghp_1234567890abcdef1234567890abcdef1234',
      { username: 'alice.test' }
    );

    const ok =
      !cleanCheck.leaked &&
      winLeakCheck.leaked &&
      jsonEscapedWinLeakCheck.leaked &&
      posixLeakCheck.leaked &&
      tokenLeakCheck.leaked;
    record(
      'SelfTest',
      'Privacy redaction detector catches username paths (including JSON-escaped) and tokens without false positives',
      ok,
      `cleanLeaked=${cleanCheck.leaked}, winLeaked=${winLeakCheck.leaked}(${winLeakCheck.reasons.join(',')}), jsonEscapedWinLeaked=${jsonEscapedWinLeakCheck.leaked}(${jsonEscapedWinLeakCheck.reasons.join(',')}), posixLeaked=${posixLeakCheck.leaked}, tokenLeaked=${tokenLeakCheck.leaked}`
    );
  }

  // 4. Dynamic repo path resolution & Playwright module resolution
  try {
    const paths = resolveRepoPaths();
    const hasCargoToml = fs.existsSync(path.join(paths.repoRoot, 'Cargo.toml'));
    const hasDesktopPkg = fs.existsSync(paths.desktopPkgPath);
    const catalog = loadInstrumentsCatalog();
    const hasCoreInstruments = ['piano_grand', 'piano_standard', 'drum_standard'].every((id) =>
      catalog.instruments.some((inst) => inst.id === id)
    );
    const iconsCount = catalog.instruments.filter((inst) => Boolean(inst.iconAsset)).length;
    const req = createRequire(DESKTOP_PKG_URL);
    const playwrightResolved = req.resolve('@playwright/test');
    const normExe = paths.defaultExePath.replace(/\\/g, '/');
    const exeSuffixOk = normExe.endsWith('/target/release/skyduet-desktop.exe');

    const ok =
      hasCargoToml &&
      hasDesktopPkg &&
      catalog.instruments.length >= 37 &&
      iconsCount === catalog.instruments.length &&
      hasCoreInstruments &&
      Boolean(playwrightResolved) &&
      exeSuffixOk;

    record(
      'SelfTest',
      'Dynamic repo paths, instruments catalog, and @playwright/test resolution',
      ok,
      `cargoToml=${hasCargoToml}, instruments=${catalog.instruments.length}, iconAssets=${iconsCount}, exeSuffixOk=${exeSuffixOk}, playwrightResolved=${Boolean(playwrightResolved)}`
    );
  } catch (err) {
    record('SelfTest', 'Dynamic repo path resolution', false, String(err));
  }

  // 5. Isolated SKYDUET_DATA_DIR & WEBVIEW2_USER_DATA_FOLDER launch env construction
  try {
    const dirsA = buildIsolatedAuditDirs(os.tmpdir(), 'run-a');
    const dirsB = buildIsolatedAuditDirs(os.tmpdir(), 'run-b');
    const env = buildAuditLaunchEnv(
      { EXISTING: '1', SKYDUET_DATA_DIR: 'C:\\stale', WEBVIEW2_USER_DATA_FOLDER: 'C:\\stale-wv' },
      { port: 19301, dataDir: dirsA.dataDir, webView2UserDataDir: dirsA.webView2UserDataDir }
    );
    const isolatedMatch = isIsolatedDataDirActive(
      '\\\\?\\C:\\Users\\alice.test\\AppData\\Local\\Temp\\skyduet-win-audit-data-1\\data\\',
      'C:\\Users\\alice.test\\AppData\\Local\\Temp\\skyduet-win-audit-data-1\\data',
      'win32'
    );
    const fallbackRejected = !isIsolatedDataDirActive(
      'C:\\Users\\alice.test\\AppData\\Roaming\\com.chimelight.skyduet',
      'C:\\Users\\alice.test\\AppData\\Local\\Temp\\skyduet-win-audit-data-1\\data',
      'win32'
    );
    let invalidEnvThrew = false;
    try {
      buildAuditLaunchEnv({}, { port: 80, dataDir: '', webView2UserDataDir: '' });
    } catch {
      invalidEnvThrew = true;
    }
    const ok =
      dirsA.rootDir !== dirsB.rootDir &&
      dirsA.dataDir.startsWith(dirsA.rootDir) &&
      dirsA.webView2UserDataDir.startsWith(dirsA.rootDir) &&
      !dirsA.dataDir.includes('com.chimelight.skyduet') &&
      env.EXISTING === '1' &&
      env.SKYDUET_DATA_DIR === dirsA.dataDir &&
      env.WEBVIEW2_USER_DATA_FOLDER === dirsA.webView2UserDataDir &&
      env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS === '--remote-debugging-port=19301' &&
      isolatedMatch &&
      fallbackRejected &&
      invalidEnvThrew;
    record(
      'SelfTest',
      'Isolated SKYDUET_DATA_DIR & WEBVIEW2_USER_DATA_FOLDER env construction and active-dir guard',
      ok,
      `distinctRoots=${dirsA.rootDir !== dirsB.rootDir}, isolatedMatch=${isolatedMatch}, fallbackRejected=${fallbackRejected}, invalidEnvRejected=${invalidEnvThrew}`
    );
  } catch (err) {
    record('SelfTest', 'Isolated launch env construction', false, String(err));
  }

  // 6. Anti-false-green evaluators (WASAPI, AI refresh, Update check)
  try {
    const wasapiHung = evaluateWasapiAudit({
      ipcCompleted: false,
      ipcError: 'IPC_TIMEOUT',
      elapsedMs: 12000,
      devices: null,
      selectDynamicOptionCount: 0,
    });
    const wasapiHeadlessOk = evaluateWasapiAudit({
      ipcCompleted: true,
      elapsedMs: 140,
      devices: [],
      selectDynamicOptionCount: 0,
      hasAudioErrorBanner: false,
    });
    const wasapiMissingUiOptions = evaluateWasapiAudit({
      ipcCompleted: true,
      elapsedMs: 120,
      devices: [
        { id: 'dev-1', name: 'Speakers', isDefault: true },
        { id: 'dev-2', name: 'Headphones', isDefault: false },
      ],
      selectDynamicOptionCount: 0,
    });
    const wasapiRealOk = evaluateWasapiAudit({
      ipcCompleted: true,
      elapsedMs: 120,
      devices: [
        { id: 'dev-1', name: 'Speakers', isDefault: true },
        { id: 'dev-2', name: 'Headphones', isDefault: false },
      ],
      selectDynamicOptionCount: 2,
    });

    const aiSpinningFail = evaluateAiRefreshResult({ completed: false, elapsedMs: 600 });
    const aiTimeoutFail = evaluateAiRefreshResult({
      completed: true,
      elapsedMs: 25010,
      hasTimeoutError: true,
      aiErrorText: 'IPC_TIMEOUT: command "get_ai_transcriber_status" timed out',
    });
    const aiOk = evaluateAiRefreshResult({ completed: true, elapsedMs: 420 });

    const updUpToDate = evaluateUpdateCheckResult({
      completed: true,
      elapsedMs: 850,
      upToDate: true,
    });
    const updAvailable = evaluateUpdateCheckResult({
      completed: true,
      elapsedMs: 920,
      hasUpdate: true,
    });
    const updIpcTimeout = evaluateUpdateCheckResult({
      completed: true,
      elapsedMs: 25040,
      errorText: '检查更新失败：IPC_TIMEOUT: command "check_for_updates" timed out after 25000ms',
    });
    const updGenericErr = evaluateUpdateCheckResult({
      completed: true,
      elapsedMs: 400,
      errorText: '检查更新失败 (HTTP 500): GitHub API 返回异常状态码',
    });
    const updUnknown = evaluateUpdateCheckResult({
      completed: true,
      elapsedMs: 300,
    });

    const ok =
      !wasapiHung.pass &&
      wasapiHeadlessOk.pass &&
      !wasapiMissingUiOptions.pass &&
      wasapiRealOk.pass &&
      !aiSpinningFail.pass &&
      !aiTimeoutFail.pass &&
      aiOk.pass &&
      updUpToDate.pass &&
      updUpToDate.outcome === 'up_to_date' &&
      updAvailable.pass &&
      updAvailable.outcome === 'update_available' &&
      !updIpcTimeout.pass &&
      updIpcTimeout.outcome === 'timeout' &&
      !updGenericErr.pass &&
      updGenericErr.outcome === 'error' &&
      !updUnknown.pass &&
      updUnknown.outcome === 'unknown';

    record(
      'SelfTest',
      'Anti-false-green evaluators reject WASAPI hang/missing-UI, AI timeout, and Update IPC_TIMEOUT',
      ok,
      `wasapiHung=${wasapiHung.pass}, wasapiReal=${wasapiRealOk.pass}, aiTimeout=${aiTimeoutFail.pass}, updOk=${updUpToDate.outcome}/${updAvailable.outcome}, updTimeout=${updIpcTimeout.outcome}, updErr=${updGenericErr.outcome}, updUnknown=${updUnknown.outcome}`
    );
  } catch (err) {
    record('SelfTest', 'Anti-false-green evaluators', false, String(err));
  }

  // 7. Same-page DOM + CDP + WebView2 process tree stress gate
  try {
    const goodBase = {
      baseTab: '曲库',
      afterTab: '曲库',
      cycles: 8,
      overlayRoundTripsPassed: 8,
      baseDom: 210,
      afterDom: 218,
      baseCdp: { jsHeapUsedSize: 18 * 1024 * 1024, nodes: 640, jsEventListeners: 85 },
      afterCdp: { jsHeapUsedSize: 20.5 * 1024 * 1024, nodes: 660, jsEventListeners: 89 },
      baseProcs: {
        main: { pid: 100, wsMb: 42.0, handles: 410 },
        webview2: { count: 4, totalWsMb: 190.0, totalHandles: 1200, pids: [101, 102, 103, 104] },
      },
      afterProcs: {
        main: { pid: 100, wsMb: 48.5, handles: 430 },
        webview2: { count: 4, totalWsMb: 225.0, totalHandles: 1260, pids: [101, 102, 103, 104] },
      },
    };
    const stablePass = evaluateStressMetrics(goodBase);
    const mismatchTabFail = evaluateStressMetrics({ ...goodBase, baseTab: '导航', afterTab: '设置' });
    const incompleteOverlayFail = evaluateStressMetrics({ ...goodBase, overlayRoundTripsPassed: 7 });
    const domLeakFail = evaluateStressMetrics({ ...goodBase, afterDom: 350 });
    const heapLeakFail = evaluateStressMetrics({
      ...goodBase,
      afterCdp: { ...goodBase.afterCdp, jsHeapUsedSize: 35 * 1024 * 1024 },
    });
    const listenerLeakFail = evaluateStressMetrics({
      ...goodBase,
      afterCdp: { ...goodBase.afterCdp, jsEventListeners: 120 },
    });
    const webview2LeakFail = evaluateStressMetrics({
      ...goodBase,
      afterProcs: {
        ...goodBase.afterProcs,
        webview2: { count: 4, totalWsMb: 420.0, totalHandles: 1260, pids: [101, 102, 103, 104] },
      },
    });

    const ok =
      stablePass.pass &&
      !mismatchTabFail.pass &&
      !incompleteOverlayFail.pass &&
      !domLeakFail.pass &&
      !heapLeakFail.pass &&
      !listenerLeakFail.pass &&
      !webview2LeakFail.pass;

    record(
      'SelfTest',
      'Same-page DOM, CDP heap/nodes/listeners, WebView2 memory & overlay round-trip stress gate',
      ok,
      `stable=${stablePass.pass}, tabMismatchRejected=${!mismatchTabFail.pass}, overlayRejected=${!incompleteOverlayFail.pass}, domLeakRejected=${!domLeakFail.pass}, heapLeakRejected=${!heapLeakFail.pass}, listenerLeakRejected=${!listenerLeakFail.pass}, wv2LeakRejected=${!webview2LeakFail.pass}`
    );
  } catch (err) {
    record('SelfTest', 'Stress metrics gate', false, String(err));
  }

  // 8. Run 2 runtime health gate + PID-only taskkill + idempotent signal/finally temp cleanup
  try {
    const cleanHealth = evaluateRuntimeHealth({
      logExists: true,
      matchedBadLogs: [],
    });
    const run2ErrorFail = evaluateRuntimeHealth({
      run2ConsoleErrors: ['UNHANDLED_REJECTION:boom'],
      logExists: true,
      matchedBadLogs: [],
    });
    const missingLogFail = evaluateRuntimeHealth({
      logExists: false,
      matchedBadLogs: [],
    });

    const killArgs = buildTaskkillArgs(4242);
    let invalidPidThrew = false;
    try {
      buildTaskkillArgs(0);
    } catch {
      invalidPidThrew = true;
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skyduet-audit-selftest-'));
    const tempDirs = resolveIsolatedAuditDirs(tempRoot);
    fs.mkdirSync(tempDirs.dataDir, { recursive: true });
    fs.writeFileSync(path.join(tempDirs.dataDir, 'settings.json'), '{}', 'utf8');

    const killedPidsLog = [];
    const killedWvDirs = [];
    const controller = createCleanupController({
      rootDir: tempDirs.rootDir,
      webView2UserDataDir: tempDirs.webView2UserDataDir,
      killPidTree: (pid) => killedPidsLog.push(pid),
      killIsolatedWebView2: (dir) => killedWvDirs.push(dir),
      removeDir: (dir) => {
        fs.rmSync(dir, { recursive: true, force: true });
        return !fs.existsSync(dir);
      },
    });
    controller.trackPid(1111);
    controller.trackPid(2222);
    const first = controller.cleanup('SIGINT');
    const second = controller.cleanup('finally');
    const dirRemoved = !fs.existsSync(tempDirs.rootDir);

    const ok =
      cleanHealth.pass &&
      !run2ErrorFail.pass &&
      !missingLogFail.pass &&
      JSON.stringify(killArgs) === JSON.stringify(['/F', '/T', '/PID', '4242']) &&
      invalidPidThrew &&
      !first.alreadyCleaned &&
      second.alreadyCleaned &&
      JSON.stringify(killedPidsLog) === JSON.stringify([1111, 2222]) &&
      killedWvDirs.length === 1 &&
      killedWvDirs[0] === tempDirs.webView2UserDataDir &&
      dirRemoved;

    record(
      'SelfTest',
      'Run 2 runtime health gate, PID-only taskkill args, and idempotent signal/finally cleanup',
      ok,
      `cleanHealth=${cleanHealth.pass}, run2ErrRejected=${!run2ErrorFail.pass}, missingLogRejected=${!missingLogFail.pass}, taskkillArgs=${JSON.stringify(killArgs)}, killedOnce=${JSON.stringify(killedPidsLog)}, secondNoop=${second.alreadyCleaned}, dirRemoved=${dirRemoved}`
    );
  } catch (err) {
    record('SelfTest', 'Runtime health and cleanup controller', false, String(err));
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass).length;
  if (cliOptions.reportJsonPath) {
    writeReportJson(cliOptions.reportJsonPath, {
      schemaVersion: '1.0',
      mode: 'self-test',
      timestamp: new Date().toISOString(),
      platform: process.platform,
      exePath: cliOptions.exePath,
      portBase: cliOptions.portBase,
      summary: { total: results.length, passed, failed },
      results,
    });
    console.log(`Wrote JSON self-test report to ${cliOptions.reportJsonPath}`);
  }

  console.log(`\n=== SELF-TEST SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED ===`);
  process.exit(failed > 0 ? 1 : 0);
}

// =============================================================================
// Windows Live Desktop Audit Helpers
// =============================================================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runPs(script) {
  const full = `$ErrorActionPreference = 'Stop'\n${script}\nexit 0`;
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', timeout: 25000 }
  ).trim();
}

function escapePsSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

function killPidTreeWindows(pid) {
  const args = buildTaskkillArgs(pid);
  try {
    execFileSync('taskkill.exe', args, { stdio: 'ignore', timeout: 10000 });
  } catch {
    // Ignore if process already exited
  }
}

function killIsolatedWebView2Windows(webView2UserDataDir) {
  const dir = String(webView2UserDataDir || '').trim();
  if (!dir) return;
  const safeDir = escapePsSingleQuoted(dir);
  try {
    runPs(`
$needle = '${safeDir}'
$procs = Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" -ErrorAction SilentlyContinue
foreach ($p in $procs) {
  if ($null -ne $p.CommandLine -and $p.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
    Stop-Process -Id ([int]$p.ProcessId) -Force -ErrorAction SilentlyContinue
  }
}
`);
  } catch {
    // Best-effort cleanup
  }
}

function removeDirWithRetrySync(dirPath, attempts = 6) {
  if (!dirPath || !fs.existsSync(dirPath)) return true;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      if (!fs.existsSync(dirPath)) return true;
    } catch {
      // Wait briefly for Windows handle release between retries
    }
    try {
      runPs('Start-Sleep -Milliseconds 300');
    } catch {
      // Ignore sleep fallback errors
    }
  }
  return !fs.existsSync(dirPath);
}

function getProcessTreeMetrics(rootPid, webView2UserDataDir) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return {
      main: null,
      webview2: { count: 0, totalWsMb: 0, totalHandles: 0, pids: [] },
      totalWsMb: 0,
      totalHandles: 0,
    };
  }
  const safeDir = escapePsSingleQuoted(webView2UserDataDir || '');
  const out = runPs(`
$targetPid = ${rootPid}
$needle = '${safeDir}'
$allProcs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine
$treePids = New-Object System.Collections.Generic.HashSet[int]
[void]$treePids.Add($targetPid)
$changed = $true
while ($changed) {
  $changed = $false
  foreach ($p in $allProcs) {
    $ppid = [int]$p.ParentProcessId
    $pidVal = [int]$p.ProcessId
    if ($treePids.Contains($ppid) -and -not $treePids.Contains($pidVal)) {
      [void]$treePids.Add($pidVal)
      $changed = $true
    }
  }
}

$mainProc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
if ($mainProc) {
  Write-Output ("MAIN|" + $mainProc.Id + "|" + [math]::Round($mainProc.WorkingSet64 / 1MB, 1) + "|" + $mainProc.HandleCount)
}

$wvPidSet = New-Object System.Collections.Generic.HashSet[int]
foreach ($p in $allProcs) {
  if ($p.Name -ieq 'msedgewebview2.exe') {
    $pidVal = [int]$p.ProcessId
    $inTree = $treePids.Contains($pidVal)
    $matchesDir = ($needle.Length -gt 0) -and ($null -ne $p.CommandLine) -and ($p.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
    if ($inTree -or $matchesDir) {
      [void]$wvPidSet.Add($pidVal)
    }
  }
}
foreach ($wvPid in $wvPidSet) {
  $wp = Get-Process -Id $wvPid -ErrorAction SilentlyContinue
  if ($wp) {
    Write-Output ("WV2|" + $wp.Id + "|" + [math]::Round($wp.WorkingSet64 / 1MB, 1) + "|" + $wp.HandleCount)
  }
}
`);

  let main = null;
  const wvPids = [];
  let wvWsMb = 0;
  let wvHandles = 0;

  if (out) {
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      const [kind, pidStr, wsStr, handleStr] = line.split('|');
      const entry = {
        pid: Number(pidStr),
        wsMb: Number(wsStr),
        handles: Number(handleStr),
      };
      if (kind === 'MAIN') {
        main = entry;
      } else if (kind === 'WV2') {
        wvPids.push(entry.pid);
        wvWsMb += entry.wsMb;
        wvHandles += entry.handles;
      }
    }
  }

  const totalWvWsMb = Number(wvWsMb.toFixed(1));
  const totalWsMb = Number(((main?.wsMb || 0) + totalWvWsMb).toFixed(1));
  const totalHandles = (main?.handles || 0) + wvHandles;

  return {
    main,
    webview2: {
      count: wvPids.length,
      totalWsMb: totalWvWsMb,
      totalHandles: wvHandles,
      pids: wvPids,
    },
    totalWsMb,
    totalHandles,
  };
}

function getOverlayWin32CountAndState(ownerPid) {
  const out = runPs(`
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class AuditWinPid {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  public static List<string> Find(string target, uint ownerPid) {
    var list = new List<string>();
    EnumWindows((h, l) => {
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      if (pid != ownerPid) return true;
      var sb = new StringBuilder(256);
      GetWindowTextW(h, sb, 256);
      if (sb.ToString() == target) {
        list.Add(h.ToInt64() + "|" + (IsWindowVisible(h) ? "VISIBLE" : "HIDDEN"));
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
[AuditWinPid]::Find("SkyDuet Overlay", [uint32]${ownerPid}) -join [Environment]::NewLine
`);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [hwnd, vis] = l.split('|');
      return { hwnd, visible: vis === 'VISIBLE' };
    });
}

async function waitForOverlayVisibility(ownerPid, expectedVisible, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const wins = getOverlayWin32CountAndState(ownerPid);
    if (wins.length >= 1 && wins[0].visible === expectedVisible) {
      return true;
    }
    await sleep(150);
  }
  const finalWins = getOverlayWin32CountAndState(ownerPid);
  return finalWins.length >= 1 && finalWins[0].visible === expectedVisible;
}

function closeMainWindowByPid(ownerPid) {
  return runPs(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class AuditCloserPid {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static string Close(uint ownerPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      if (pid != ownerPid) return true;
      var sb = new StringBuilder(256);
      GetWindowTextW(h, sb, 256);
      if (sb.ToString() == "SkyDuet Studio") {
        found = h;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) return "NOT_FOUND";
    return "POSTED:" + PostMessageW(found, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }
}
"@
[AuditCloserPid]::Close([uint32]${ownerPid})
`);
}

async function waitForProcessTreeExit(rootPid, webView2UserDataDir, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const metrics = getProcessTreeMetrics(rootPid, webView2UserDataDir);
    if (!metrics.main && metrics.webview2.count === 0) {
      return {
        exited: true,
        mainExited: true,
        webview2Exited: true,
        elapsedMs: Date.now() - t0,
        remainingMain: null,
        remainingWebView2: metrics.webview2,
      };
    }
    await sleep(200);
  }
  const finalMetrics = getProcessTreeMetrics(rootPid, webView2UserDataDir);
  const mainExited = !finalMetrics.main;
  const webview2Exited = finalMetrics.webview2.count === 0;
  return {
    exited: mainExited && webview2Exited,
    mainExited,
    webview2Exited,
    elapsedMs: Date.now() - t0,
    remainingMain: finalMetrics.main,
    remainingWebView2: finalMetrics.webview2,
  };
}

async function launchAndConnect(chromium, exePath, port, isolatedDirs, cleanupController) {
  const t0 = Date.now();
  const launchEnv = buildAuditLaunchEnv(process.env, {
    port,
    dataDir: isolatedDirs.dataDir,
    webView2UserDataDir: isolatedDirs.webView2UserDataDir,
  });
  const proc = spawn(exePath, [], {
    env: launchEnv,
    stdio: 'ignore',
    windowsHide: false,
  });
  if (cleanupController && Number.isInteger(proc.pid)) {
    cleanupController.trackPid(proc.pid);
  }

  const deadline = Date.now() + 20000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.some((t) => t.type === 'page')) {
          ready = true;
          break;
        }
      }
    } catch {
      // Wait for WebView2 CDP endpoint to bind
    }
    await sleep(200);
  }
  if (!ready) {
    throw new Error(`WebView2 CDP endpoint did not become ready on port ${port} within 20s`);
  }

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const mainPage = browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => !p.url().includes('window=overlay'));
  if (!mainPage) {
    await browser.close().catch(() => {});
    throw new Error('Could not locate main SkyDuet WebView2 page over CDP');
  }
  mainPage.setDefaultTimeout(10000);
  await mainPage.waitForSelector('[data-testid="nav-overlay-btn"]', { timeout: 15000 });
  return { proc, browser, mainPage, startupMs: Date.now() - t0 };
}

async function attachPageErrorGuards(page, pageErrorsArr, consoleErrorsArr) {
  page.on('pageerror', (e) => pageErrorsArr.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrorsArr.push(m.text());
  });
  await page.evaluate(() => {
    if (!window.__SKYDUET_AUDIT_REJECTION_GUARD__) {
      window.__SKYDUET_AUDIT_REJECTION_GUARD__ = true;
      window.addEventListener('unhandledrejection', (e) => {
        console.error('UNHANDLED_REJECTION:' + String(e.reason));
      });
    }
  });
}

async function sampleCdpMetrics(cdp) {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const { metrics } = await cdp.send('Performance.getMetrics');
  const byName = new Map(metrics.map((m) => [m.name, m.value]));
  return {
    jsHeapUsedSize: byName.get('JSHeapUsedSize') ?? 0,
    nodes: byName.get('Nodes') ?? 0,
    jsEventListeners: byName.get('JSEventListeners') ?? 0,
  };
}

async function getOverlayPage(browser, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ov = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().includes('window=overlay'));
    if (ov) {
      ov.setDefaultTimeout(10000);
      await ov.waitForSelector('[data-testid="overlay-mini-bar"]', { timeout: 6000 });
      return ov;
    }
    await sleep(200);
  }
  return null;
}

async function scanPageHealth(page) {
  const snapshot = await page.evaluate(() => {
    const text = document.body.innerText || '';
    const imgs = Array.from(document.querySelectorAll('img'));
    const brokenImgs = imgs
      .filter((img) => !img.complete || img.naturalWidth <= 0)
      .map((img) => img.getAttribute('src'));
    const domNodes = document.querySelectorAll('*').length;
    return { text, imgCount: imgs.length, brokenImgs, domNodes };
  });
  const rawKeys = findLeakedI18nKeys(snapshot.text);
  return {
    rawKeys,
    imgCount: snapshot.imgCount,
    brokenImgs: snapshot.brokenImgs,
    domNodes: snapshot.domNodes,
  };
}

async function ensureLanguage(mainPage, targetLang) {
  const settingsBtn = mainPage.getByRole('button', { name: /^(设置|Settings)$/ });
  await settingsBtn.waitFor({ state: 'visible', timeout: 6000 });
  const curLang = await mainPage.evaluate(() => document.documentElement.lang || '');
  const isZhLabel = await mainPage
    .getByRole('button', { name: '设置', exact: true })
    .isVisible()
    .catch(() => false);
  if (curLang === targetLang && (targetLang !== 'zh-CN' || isZhLabel)) return;
  await settingsBtn.click();
  await mainPage.waitForSelector('[data-testid="developer-mode-toggle"]', { timeout: 6000 });
  const langBtnName = targetLang === 'zh-CN' ? '简体中文' : 'English';
  await mainPage.getByRole('button', { name: langBtnName, exact: true }).click();
  await mainPage.waitForFunction(
    (expected) => document.documentElement.lang === expected,
    targetLang,
    { timeout: 6000 }
  );
  await sleep(350);
}

async function waitTwoAnimationFrames(page) {
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })
  );
}

// =============================================================================
// Full Live Desktop Audit
// =============================================================================
async function runLiveAudit(cliOptions) {
  if (process.platform !== 'win32') {
    console.error(
      `[SKIP/ERROR] Windows real-desktop audit requires win32 (current platform: ${process.platform}). Use --self-test for headless script checks.`
    );
    process.exit(1);
  }

  if (!fs.existsSync(cliOptions.exePath)) {
    console.error(
      `[ERROR] Desktop executable not found at: ${cliOptions.exePath}\n` +
        'Build it first with `pnpm tauri build --no-bundle` (from apps/desktop) or pass --exe <path>.'
    );
    process.exit(1);
  }

  const req = createRequire(DESKTOP_PKG_URL);
  const { chromium } = req('@playwright/test');

  const catalog = loadInstrumentsCatalog();
  const expectedInstrumentCount = catalog.instruments.length;

  // Create unique isolated temp workspace for SKYDUET_DATA_DIR & WEBVIEW2_USER_DATA_FOLDER
  const isolatedRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), `skyduet-win-audit-data-${Date.now()}-`)
  );
  const isolatedDirs = resolveIsolatedAuditDirs(isolatedRoot);
  fs.mkdirSync(isolatedDirs.dataDir, { recursive: true });
  fs.mkdirSync(isolatedDirs.webView2UserDataDir, { recursive: true });

  const cleanupController = createCleanupController({
    rootDir: isolatedDirs.rootDir,
    webView2UserDataDir: isolatedDirs.webView2UserDataDir,
    killPidTree: killPidTreeWindows,
    killIsolatedWebView2: killIsolatedWebView2Windows,
    removeDir: removeDirWithRetrySync,
    onLog: (msg) => console.log(msg),
  });

  const onSignal = (sig) => {
    console.error(`\nReceived ${sig}; stopping tracked audit PID trees and cleaning temp workspace...`);
    cleanupController.cleanup(sig);
    process.exit(sig === 'SIGTERM' ? 143 : 130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const results = [];
  const record = (category, name, pass, detail) => {
    results.push({ category, name, pass: Boolean(pass), detail });
    console.log(`[${pass ? 'PASS' : 'FAIL'}] [${category}] ${name} :: ${detail}`);
  };

  const pageErrors = [];
  const consoleErrors = [];
  const overlayPageErrors = [];
  const overlayConsoleErrors = [];
  const run2PageErrors = [];
  const run2ConsoleErrors = [];

  let browser1 = null;
  let browser2 = null;
  let cdpSession = null;

  try {
    // === RUN 1 ===
    const run1 = await launchAndConnect(
      chromium,
      cliOptions.exePath,
      cliOptions.portBase,
      isolatedDirs,
      cleanupController
    );
    browser1 = run1.browser;
    const { mainPage } = run1;
    await attachPageErrorGuards(mainPage, pageErrors, consoleErrors);

    // Verify backend actually honored SKYDUET_DATA_DIR instead of touching real %APPDATA%
    const reportedDataDir = await mainPage.evaluate(async () => {
      if (!window.__TAURI_INTERNALS__?.invoke) {
        return null;
      }
      return window.__TAURI_INTERNALS__.invoke('get_data_dir_path', {});
    });
    const isolatedActive = isIsolatedDataDirActive(
      reportedDataDir,
      isolatedDirs.dataDir,
      process.platform
    );
    record(
      'Isolation',
      'Backend honors SKYDUET_DATA_DIR isolated directory (zero %APPDATA% touch)',
      isolatedActive,
      `isolatedActive=${isolatedActive}, reportedMatchesExpected=${isolatedActive}`
    );
    if (!isolatedActive) {
      throw new Error(
        `Backend did not honor SKYDUET_DATA_DIR (reported="${reportedDataDir}", expected="${isolatedDirs.dataDir}"). Aborting to protect user %APPDATA%.`
      );
    }

    // Normalize initial UI language to zh-CN so fresh en-US CI runners follow the exact deterministic flow
    await ensureLanguage(mainPage, 'zh-CN');
    await mainPage.getByRole('button', { name: '曲库', exact: true }).click();
    await sleep(250);

    record(
      'Lifecycle',
      'Cold launch #1 ready',
      true,
      `startupMs=${run1.startupMs}, pid=${run1.proc.pid}, port=${cliOptions.portBase}`
    );

    // =========================================================================
    // CATEGORY 1: Cross-Window Sync & Concurrency Races
    // =========================================================================
    // 1.1 Rapid 5x clicks on Overlay button
    for (let i = 0; i < 5; i += 1) {
      await mainPage.click('[data-testid="nav-overlay-btn"]');
      await sleep(80);
    }
    const ovPage = await getOverlayPage(browser1, 8000);
    if (!ovPage) throw new Error('Overlay page did not open after rapid 5x clicks');
    await attachPageErrorGuards(ovPage, overlayPageErrors, overlayConsoleErrors);
    await sleep(400);

    const ovWins = getOverlayWin32CountAndState(run1.proc.pid);
    const ovPagesCount = browser1
      .contexts()
      .flatMap((c) => c.pages())
      .filter((p) => p.url().includes('window=overlay')).length;
    const dupErrToast = await mainPage
      .locator('text=打开悬浮窗失败')
      .isVisible()
      .catch(() => false);
    record(
      'CrossWindow',
      'Rapid 5x Overlay clicks race guard',
      ovWins.length === 1 && ovPagesCount === 1 && !dupErrToast,
      `win32OverlayCount=${ovWins.length}, cdpOverlayPages=${ovPagesCount}, openFailToast=${dupErrToast}`
    );

    // 1.2 Ensure overlay is visible
    if (!ovWins[0]?.visible) {
      await mainPage.click('[data-testid="nav-overlay-btn"]');
      await waitForOverlayVisibility(run1.proc.pid, true, 4000);
    }

    // 1.3 Overlay click-through lock + main window recover
    await ovPage.click('[data-testid="overlay-lock-btn"]');
    await ovPage.waitForSelector('[data-testid="overlay-lock-hint"]', { timeout: 3000 });
    const lockHintVisible = await ovPage.locator('[data-testid="overlay-lock-hint"]').isVisible();
    await mainPage.click('[data-testid="nav-recover-overlay-btn"]');
    await sleep(500);
    const lockHintAfterRecover = await ovPage
      .locator('[data-testid="overlay-lock-hint"]')
      .isVisible();
    const expandedAfterRecover = await ovPage
      .locator('[data-testid="overlay-expanded-console"]')
      .isVisible();
    const recoverToast = await mainPage
      .locator('text=已解除悬浮窗穿透并切回展开态')
      .isVisible()
      .catch(() => false);
    record(
      'CrossWindow',
      'Overlay click-through lock & main recover',
      lockHintVisible && !lockHintAfterRecover && expandedAfterRecover,
      `lockHintBefore=${lockHintVisible}, lockHintAfter=${lockHintAfterRecover}, expandedAfter=${expandedAfterRecover}, recoverToast=${recoverToast}`
    );

    // 1.4 Overlay guide toggle + close/reopen lifecycle
    const guideBtn = ovPage.getByRole('button', { name: '跟练', exact: true });
    await guideBtn.click();
    await sleep(250);
    const guideShown = await ovPage.locator('text=实时落键提示').isVisible();
    await guideBtn.click();
    await sleep(250);
    const guideHidden = !(await ovPage.locator('text=实时落键提示').isVisible());
    await ovPage.click('button[title="关闭悬浮窗"]');
    const hiddenAfterClose = await waitForOverlayVisibility(run1.proc.pid, false, 4000);
    await mainPage.click('[data-testid="nav-overlay-btn"]');
    const visibleAfterReopen = await waitForOverlayVisibility(run1.proc.pid, true, 4000);
    record(
      'CrossWindow',
      'Overlay guide toggle & close/reopen lifecycle',
      guideShown && guideHidden && hiddenAfterClose && visibleAfterReopen,
      `guideShown=${guideShown}, guideHidden=${guideHidden}, hiddenAfterClose=${hiddenAfterClose}, visibleAfterReopen=${visibleAfterReopen}`
    );

    // =========================================================================
    // CATEGORY 2: Real Rust Backend E2E (Library -> Studio -> Overlay Sync)
    // =========================================================================
    await mainPage.getByRole('button', { name: '曲库', exact: true }).click();
    await mainPage.getByRole('button', { name: '加载 F 大调三轨演示曲' }).click();
    await mainPage.waitForSelector('text=演奏轴列表', { timeout: 6000 });
    await sleep(500);

    // Check cross-window project sync in Overlay
    const ovTextAfterDemo = await ovPage.evaluate(() => document.body.innerText);
    const ovSyncedProject =
      !ovTextAfterDemo.includes('未加载曲目') &&
      (ovTextAfterDemo.includes('SkyDuet 演示曲') || ovTextAfterDemo.includes('Piano Main'));
    record(
      'CrossWindow',
      'Main demo load syncs live to native Overlay',
      ovSyncedProject,
      `ovNoProject=${ovTextAfterDemo.includes('未加载曲目')}, ovSnippet="${ovTextAfterDemo.replace(/\s+/g, ' ').slice(0, 120)}"`
    );

    // Studio: Solo <-> Duet mode toggle
    await mainPage.getByRole('button', { name: /公共独奏/ }).click();
    await sleep(300);
    const soloBanner = await mainPage.locator('text=公共现场完整独奏模式').isVisible();
    await mainPage.getByRole('button', { name: /留影合奏/ }).click();
    await sleep(300);
    const soloBannerGone = !(await mainPage.locator('text=公共现场完整独奏模式').isVisible());
    record(
      'StudioE2E',
      'Solo <-> Duet mode toggle',
      soloBanner && soloBannerGone,
      `soloBanner=${soloBanner}, backToDuet=${soloBannerGone}`
    );

    // Studio: Duplicate track (3 -> 4)
    const headerBeforeDup = await mainPage.locator('text=/演奏轴列表（共 \\d+ 轨/').textContent();
    await mainPage.getByRole('button', { name: '复制轴', exact: true }).click();
    await sleep(400);
    const headerAfterDup = await mainPage.locator('text=/演奏轴列表（共 \\d+ 轨/').textContent();
    record(
      'StudioE2E',
      'Duplicate track via real Rust backend',
      headerBeforeDup !== headerAfterDup && Boolean(headerAfterDup?.includes('共 4 轨')),
      `before="${(headerBeforeDup || '').trim().slice(0, 20)}" -> after="${(headerAfterDup || '').trim().slice(0, 20)}"`
    );

    // Studio: Instrument picker modal + all built-in icons check + strict Escape close (NO silent fallback click)
    await mainPage.getByRole('button', { name: '看图选乐器' }).click();
    await mainPage.waitForSelector('text=选择光遇乐器', { timeout: 4000 });
    await sleep(300);
    const pickerHealth = await scanPageHealth(mainPage);
    await mainPage.keyboard.press('Escape');
    const pickerClosedByEsc = await mainPage
      .locator('text=选择光遇乐器')
      .waitFor({ state: 'hidden', timeout: 2500 })
      .then(() => true)
      .catch(() => false);
    record(
      'StudioE2E',
      'Studio instrument picker renders all icons cleanly and closes on Escape',
      pickerHealth.imgCount >= expectedInstrumentCount &&
        pickerHealth.brokenImgs.length === 0 &&
        pickerClosedByEsc,
      `imgs=${pickerHealth.imgCount}, expected>=${expectedInstrumentCount}, broken=${pickerHealth.brokenImgs.length}, closedByEsc=${pickerClosedByEsc}`
    );

    // Studio: Local Web Audio audition + speed slider + stop
    const tBeforePlay = await mainPage.textContent('[data-testid="audition-current-time"]');
    await mainPage.getByRole('button', { name: '本地混音试听' }).click();
    await sleep(1400);
    const tDuringPlay = await mainPage.textContent('[data-testid="audition-current-time"]');
    await mainPage.locator('[data-testid="audition-speed-slider"]').fill('1.25');
    const speedVal = await mainPage.textContent('[data-testid="audition-speed-value"]');
    await mainPage.getByRole('button', { name: '停止试听' }).click();
    await sleep(200);
    record(
      'StudioE2E',
      'Local Web Audio audition playback + speed change + stop',
      tBeforePlay !== tDuringPlay && Boolean(speedVal?.includes('1.25')),
      `time: "${(tBeforePlay || '').trim()}" -> "${(tDuringPlay || '').trim()}", speed="${(speedVal || '').trim()}"`
    );

    // Enable Developer Mode in Settings -> test Studio reload from disk
    await mainPage.getByRole('button', { name: '设置', exact: true }).click();
    await mainPage.waitForSelector('[data-testid="developer-mode-toggle"]', { timeout: 5000 });
    if (!(await mainPage.locator('[data-testid="developer-toolbox"]').isVisible())) {
      await mainPage.click('[data-testid="developer-mode-toggle"]');
      await mainPage.waitForSelector('[data-testid="developer-toolbox"]', { timeout: 4000 });
    }
    await mainPage.getByRole('button', { name: '编配', exact: true }).click();
    await mainPage.waitForSelector('[data-testid="studio-reload-disk-btn"]', { timeout: 4000 });
    await mainPage.click('[data-testid="studio-reload-disk-btn"]');
    await sleep(500);
    const reloadOk = await mainPage
      .locator('text=已从磁盘重载')
      .isVisible()
      .catch(() => false);
    record('StudioE2E', 'Developer Mode reload project from disk', reloadOk, `reloadToast=${reloadOk}`);

    // =========================================================================
    // CATEGORY 3: Windows Native Boundaries, Privacy, Bilingual i18n & Atlas
    // =========================================================================
    await mainPage.getByRole('button', { name: '设置', exact: true }).click();
    await sleep(300);

    // 3.1 Real WASAPI audio device enumeration IPC + UI consistency (NO static default <option> fake green)
    const wasapiIpc = await mainPage.evaluate(async () => {
      const t0 = performance.now();
      if (!window.__TAURI_INTERNALS__?.invoke) {
        return {
          ipcCompleted: false,
          ipcError: 'missing_tauri_internals',
          elapsedMs: Math.round(performance.now() - t0),
          devices: null,
        };
      }
      let timerId = null;
      try {
        const devices = await Promise.race([
          window.__TAURI_INTERNALS__.invoke('list_audio_devices', {}),
          new Promise((_, reject) => {
            timerId = window.setTimeout(
              () => reject(new Error('IPC_TIMEOUT: list_audio_devices exceeded 12000ms')),
              12000
            );
          }),
        ]);
        return {
          ipcCompleted: true,
          ipcError: null,
          elapsedMs: Math.round(performance.now() - t0),
          devices,
        };
      } catch (err) {
        return {
          ipcCompleted: false,
          ipcError: String(err),
          elapsedMs: Math.round(performance.now() - t0),
          devices: null,
        };
      } finally {
        if (timerId !== null) window.clearTimeout(timerId);
      }
    });

    if (wasapiIpc.ipcCompleted && Array.isArray(wasapiIpc.devices) && wasapiIpc.devices.length > 0) {
      await mainPage
        .waitForFunction(
          (minDynamic) => {
            const selects = Array.from(document.querySelectorAll('select'));
            for (const s of selects) {
              const opts = Array.from(s.options);
              if (opts.some((o) => (o.textContent || '').includes('默认系统输出设备'))) {
                return opts.filter((o) => o.value !== '').length >= minDynamic;
              }
            }
            return false;
          },
          wasapiIpc.devices.length,
          { timeout: 4000 }
        )
        .catch(() => {});
    }

    const settingsAudit = await mainPage.evaluate(() => {
      const selects = Array.from(document.querySelectorAll('select'));
      let selectFound = false;
      let dynamicOptions = [];
      for (const s of selects) {
        const opts = Array.from(s.options);
        if (opts.some((o) => (o.textContent || '').includes('默认系统输出设备'))) {
          selectFound = true;
          dynamicOptions = opts
            .filter((o) => o.value !== '')
            .map((o) => o.textContent?.trim() || '');
          break;
        }
      }
      const bodyText = document.body.innerText || '';
      const hasAudioErrorBanner =
        /IPC_TIMEOUT.*list_audio_devices|枚举音频设备.*(?:失败|异常|超时)/i.test(bodyText);
      const expected8 = ['Y', 'U', 'I', 'O', 'P', 'H', 'J', 'K'];
      const buttons = Array.from(document.querySelectorAll('button'));
      const drumCells = [];
      for (let i = 0; i < 8; i += 1) {
        const b = buttons.find((el) => el.textContent?.includes(`鼓${i}`));
        drumCells.push(b ? b.textContent.replace(/\s+/g, ' ').trim() : null);
      }
      const keys8Match = expected8.every((k, idx) => drumCells[idx] && drumCells[idx].includes(k));
      return {
        selectFound,
        selectDynamicOptionCount: dynamicOptions.length,
        dynamicSample: dynamicOptions.slice(0, 3),
        hasAudioErrorBanner,
        drumCells,
        keys8Match,
      };
    });

    const wasapiEval = evaluateWasapiAudit({
      ipcCompleted: wasapiIpc.ipcCompleted,
      ipcError: wasapiIpc.ipcError,
      elapsedMs: wasapiIpc.elapsedMs,
      devices: wasapiIpc.devices,
      selectFound: settingsAudit.selectFound,
      selectDynamicOptionCount: settingsAudit.selectDynamicOptionCount,
      hasAudioErrorBanner: settingsAudit.hasAudioErrorBanner,
    });
    record(
      'WinNative',
      'WASAPI audio device enumeration (real IPC completion + UI sync)',
      wasapiEval.pass,
      `ipcCompleted=${wasapiIpc.ipcCompleted}, ipcMs=${wasapiIpc.elapsedMs}, devices=${wasapiEval.deviceCount}, uiDynamicOptions=${settingsAudit.selectDynamicOptionCount}, sample=${JSON.stringify(settingsAudit.dynamicSample)}, reasons=${JSON.stringify(wasapiEval.reasons)}`
    );
    record(
      'WinNative',
      'Steam 8-key invariant [Y U I O P H J K]',
      settingsAudit.keys8Match,
      `cells=${JSON.stringify(settingsAudit.drumCells)}`
    );

    // 3.2a AI status refresh: wait for button busy state (disabled / animate-spin) to genuinely settle
    const aiRefreshBtn = mainPage.getByRole('button', { name: '刷新检测状态', exact: true });
    await aiRefreshBtn.waitFor({ state: 'visible', timeout: 5000 });
    const aiT0 = Date.now();
    await aiRefreshBtn.click();
    await waitTwoAnimationFrames(mainPage);
    const aiObservedBusy = await aiRefreshBtn.evaluate(
      (btn) => Boolean(btn.disabled) || Boolean(btn.querySelector('.animate-spin'))
    );
    const aiSettled = await mainPage
      .waitForFunction(
        () => {
          const btn = Array.from(document.querySelectorAll('button')).find(
            (b) => (b.textContent || '').trim() === '刷新检测状态'
          );
          if (!btn) return false;
          return !btn.disabled && !btn.querySelector('.animate-spin');
        },
        undefined,
        { timeout: 28000 }
      )
      .then(() => true)
      .catch(() => false);
    const aiElapsed = Date.now() - aiT0;
    const aiStateSnapshot = await mainPage.evaluate(() => {
      const bodyText = document.body.innerText || '';
      const errMatch = bodyText.match(/最近错误：([^\n]+)/);
      const hasTimeoutError = /IPC_TIMEOUT.*get_ai_transcriber_status/i.test(bodyText);
      return {
        aiErrorText: errMatch ? errMatch[1].trim() : null,
        hasTimeoutError,
      };
    });
    const aiEval = evaluateAiRefreshResult({
      completed: aiSettled,
      elapsedMs: aiElapsed,
      hasTimeoutError: aiStateSnapshot.hasTimeoutError,
      aiErrorText: aiStateSnapshot.aiErrorText,
    });
    record(
      'WinNative',
      'AI status refresh settles cleanly without timeout',
      aiEval.pass,
      `settled=${aiSettled}, observedBusy=${aiObservedBusy}, elapsedMs=${aiElapsed}, reasons=${JSON.stringify(aiEval.reasons)}`
    );

    // 3.2b Update check: wait for completion and verify normal outcome vs IPC_TIMEOUT / error
    const updT0 = Date.now();
    const checkUpdBtn = mainPage.getByRole('button', { name: '检查更新', exact: true });
    await checkUpdBtn.waitFor({ state: 'visible', timeout: 5000 });
    await checkUpdBtn.click();
    await waitTwoAnimationFrames(mainPage);
    const updSettled = await mainPage
      .waitForFunction(
        () => {
          const btns = Array.from(document.querySelectorAll('button'));
          if (btns.some((b) => (b.textContent || '').includes('正在检查...'))) {
            return false;
          }
          const btn = btns.find((b) => (b.textContent || '').trim() === '检查更新');
          if (!btn) return false;
          return !btn.disabled && !btn.querySelector('.animate-spin');
        },
        undefined,
        { timeout: 28000 }
      )
      .then(() => true)
      .catch(() => false);
    const updElapsed = Date.now() - updT0;
    await sleep(150);
    const updStateSnapshot = await mainPage.evaluate(() => {
      const sections = Array.from(document.querySelectorAll('section'));
      const updSection = sections.find((s) => (s.textContent || '').includes('软件更新'));
      const sectionText = updSection ? updSection.innerText : document.body.innerText || '';
      const upToDate = /当前已是最新版本/.test(sectionText);
      const hasUpdate = /发现新版本\s+v/.test(sectionText);
      const errMatch = sectionText.match(/检查更新失败[：:]\s*([^\n]+)/);
      const bodyTimeout = /IPC_TIMEOUT.*check_for_updates/i.test(document.body.innerText || '');
      return {
        upToDate,
        hasUpdate,
        errorText: errMatch
          ? errMatch[1].trim()
          : bodyTimeout
            ? 'IPC_TIMEOUT: check_for_updates'
            : null,
      };
    });
    const updEval = evaluateUpdateCheckResult({
      completed: updSettled,
      elapsedMs: updElapsed,
      upToDate: updStateSnapshot.upToDate,
      hasUpdate: updStateSnapshot.hasUpdate,
      errorText: updStateSnapshot.errorText,
    });
    record(
      'WinNative',
      'Update check returns valid status with zero IPC_TIMEOUT',
      updEval.pass,
      `settled=${updSettled}, outcome=${updEval.outcome}, elapsedMs=${updElapsed}, hasTimeout=${updEval.hasTimeoutError}, reasons=${JSON.stringify(updEval.reasons)}`
    );

    // 3.3 Privacy redaction audit in Feedback Modal (strict Escape close)
    const fbTrigger = mainPage
      .getByRole('button', { name: /一键脱敏上报问题到 GitHub Issue|问题反馈/ })
      .first();
    await fbTrigger.click();
    await mainPage.waitForSelector('text=脱敏诊断上报', { timeout: 4000 });
    await mainPage.getByRole('button', { name: '生成并预览脱敏报告' }).click();
    await mainPage.waitForSelector('pre', { timeout: 28000 });
    const diagMarkdown = await mainPage.locator('pre').first().textContent();
    const privacyCheck = detectPrivacyLeaks(diagMarkdown, {
      username: os.userInfo().username,
      userProfile: process.env.USERPROFILE || '',
      homeDir: os.homedir(),
    });
    const hasRedactedPlaceholder = Boolean(
      diagMarkdown &&
        (diagMarkdown.includes('%USERPROFILE%') ||
          diagMarkdown.includes('$HOME') ||
          diagMarkdown.length > 100)
    );
    await mainPage.keyboard.press('Escape');
    const feedbackClosedByEsc = await mainPage
      .locator('text=脱敏诊断上报')
      .waitFor({ state: 'hidden', timeout: 2500 })
      .then(() => true)
      .catch(() => false);
    record(
      'Privacy',
      'Redacted diagnostic report has zero local username/path leak and modal closes on Escape',
      Boolean(diagMarkdown && diagMarkdown.length > 80 && !privacyCheck.leaked && feedbackClosedByEsc),
      `len=${diagMarkdown?.length || 0}, leaked=${privacyCheck.leaked}, reasons=${JSON.stringify(privacyCheck.reasons)}, hasPlaceholder=${hasRedactedPlaceholder}, closedByEsc=${feedbackClosedByEsc}`
    );

    // 3.4 Bilingual i18n zero-raw-key & Cross-window language + theme sync
    const zhIssues = [];
    for (const tab of ['曲库', '编配', '导航', '设置']) {
      await mainPage.getByRole('button', { name: tab, exact: true }).click();
      await sleep(250);
      const h = await scanPageHealth(mainPage);
      if (h.rawKeys.length) zhIssues.push({ tab, rawKeys: h.rawKeys });
    }
    const ovHealthZh = await scanPageHealth(ovPage);
    record(
      'i18n',
      'zh-CN full 4-tab + Overlay zero raw i18n key sweep',
      zhIssues.length === 0 && ovHealthZh.rawKeys.length === 0,
      `mainIssues=${JSON.stringify(zhIssues)}, overlayRawKeys=${JSON.stringify(ovHealthZh.rawKeys)}`
    );

    // Switch to English + Dark theme -> check cross-window language sync & zero raw keys
    await mainPage.getByRole('button', { name: 'English', exact: true }).click();
    await sleep(400);
    await mainPage.getByRole('button', { name: 'Dark', exact: true }).click();
    await sleep(300);
    const isDarkMain = await mainPage.evaluate(() =>
      document.documentElement.classList.contains('dark')
    );
    const ovTextEn = await ovPage.evaluate(() => document.body.innerText);
    const ovSwitchedEn =
      ovTextEn.includes('Idle') ||
      ovTextEn.includes('Guide') ||
      ovTextEn.includes('Stop') ||
      ovTextEn.includes('Play');
    const enIssues = [];
    for (const tab of ['Library', 'Studio', 'Atlas', 'Settings']) {
      await mainPage.getByRole('button', { name: tab, exact: true }).click();
      await sleep(250);
      const h = await scanPageHealth(mainPage);
      if (h.rawKeys.length) enIssues.push({ tab, rawKeys: h.rawKeys });
    }
    const ovHealthEn = await scanPageHealth(ovPage);
    record(
      'i18n',
      'en-US full 4-tab + Overlay live sync & Dark theme',
      isDarkMain && enIssues.length === 0 && ovHealthEn.rawKeys.length === 0 && ovSwitchedEn,
      `isDark=${isDarkMain}, ovSwitchedEn=${ovSwitchedEn}, mainIssues=${JSON.stringify(enIssues)}, ovRawKeys=${JSON.stringify(ovHealthEn.rawKeys)}`
    );

    // Switch back to zh-CN
    await mainPage.getByRole('button', { name: '简体中文', exact: true }).click();
    await sleep(350);

    // 3.5 Atlas: All 37 icons loaded + 15-key & 8-key audition modals
    await mainPage.getByRole('button', { name: '导航', exact: true }).click();
    await mainPage.waitForSelector('[data-testid="atlas-card-drum_standard"]', { timeout: 5000 });
    await mainPage
      .waitForFunction(
        (minCount) => {
          const cards = document.querySelectorAll('[data-testid^="atlas-card-"]');
          if (cards.length < minCount) return false;
          const imgs = Array.from(document.querySelectorAll('[data-testid^="atlas-card-"] img'));
          return imgs.length >= minCount && imgs.every((img) => img.complete);
        },
        expectedInstrumentCount,
        { timeout: 8000 }
      )
      .catch(() => {});
    const atlasIconAudit = await mainPage.evaluate(() => {
      const cards = document.querySelectorAll('[data-testid^="atlas-card-"]');
      const imgs = Array.from(document.querySelectorAll('[data-testid^="atlas-card-"] img'));
      const broken = imgs
        .filter((img) => !img.complete || img.naturalWidth <= 0)
        .map((img) => img.getAttribute('src'));
      return { cardCount: cards.length, imgCount: imgs.length, broken };
    });
    record(
      'Atlas',
      `All ${expectedInstrumentCount} Atlas instrument icons render (complete && naturalWidth > 0)`,
      atlasIconAudit.cardCount >= expectedInstrumentCount &&
        atlasIconAudit.imgCount >= expectedInstrumentCount &&
        atlasIconAudit.broken.length === 0,
      `cards=${atlasIconAudit.cardCount}, imgs=${atlasIconAudit.imgCount}, broken=${JSON.stringify(atlasIconAudit.broken)}`
    );

    // 15-key audition modal
    await mainPage.click('[data-testid="atlas-preview-piano_grand"]');
    await mainPage.waitForSelector('[data-testid="audition-modal"]', { timeout: 3000 });
    const keys15Count = await mainPage.locator('[data-testid^="audition-key-"]').count();
    await mainPage.click('[data-testid="audition-key-0"]');
    await mainPage.keyboard.press('Escape');
    await mainPage.waitForSelector('[data-testid="audition-modal"]', {
      state: 'detached',
      timeout: 3000,
    });

    // 8-key audition modal
    await mainPage.click('[data-testid="atlas-preview-drum_standard"]');
    await mainPage.waitForSelector('[data-testid="audition-modal"]', { timeout: 3000 });
    const keys8Count = await mainPage.locator('[data-testid^="audition-key-"]').count();
    await mainPage.click('[data-testid="audition-key-0"]');
    await mainPage.keyboard.press('Escape');
    await mainPage.waitForSelector('[data-testid="audition-modal"]', {
      state: 'detached',
      timeout: 3000,
    });
    record(
      'Atlas',
      '15-key & 8-key Atlas audition modals render, play, and close cleanly',
      keys15Count === 15 && keys8Count === 8,
      `pianoGrandKeys=${keys15Count}, drumStandardKeys=${keys8Count}`
    );

    // =========================================================================
    // CATEGORY 2B: Atlas Persistence (Drum Calibration + Custom Realm Spot)
    // =========================================================================
    await mainPage
      .locator('[data-testid="atlas-card-drum_standard"]')
      .getByRole('button', { name: '标定 8 键' })
      .click();
    await mainPage.waitForSelector('text=8 键鼓听感标定向导', { timeout: 4000 });
    await mainPage.getByRole('button', { name: '保存并生成 GM 鼓件映射' }).click();
    await sleep(400);
    const drumSavedToast = await mainPage
      .locator('text=已保存 8 键鼓听感档案与默认 GM 映射')
      .isVisible()
      .catch(() => false);
    record(
      'Persistence',
      '8-key drum calibration wizard save',
      drumSavedToast,
      `drumSavedToast=${drumSavedToast}`
    );

    const spotMarker = '__AUDIT_PERSIST_SPOT_2026__';
    const spotInput = mainPage.locator('input[placeholder*="打卡点"]').first();
    await spotInput.fill(spotMarker);
    await mainPage.getByRole('button', { name: '+ 收藏点位' }).click();
    await sleep(400);
    const spotShownRun1 = await mainPage.locator(`text=${spotMarker}`).isVisible();

    // =========================================================================
    // CATEGORY 4: 8-Cycle Mixed Stress (Same-Page DOM + CDP + WebView2 + Real Overlay Round-Trip)
    // =========================================================================
    const STRESS_CYCLES = 8;
    const STRESS_BASELINE_TAB = '曲库';

    // Normalize state before baseline: hide overlay & settle on Library tab
    if (getOverlayWin32CountAndState(run1.proc.pid)[0]?.visible) {
      await ovPage.click('button[title="关闭悬浮窗"]');
      await waitForOverlayVisibility(run1.proc.pid, false, 4000);
    }
    await mainPage.getByRole('button', { name: STRESS_BASELINE_TAB, exact: true }).click();
    await mainPage.getByRole('button', { name: '加载 F 大调三轨演示曲' }).waitFor({
      state: 'visible',
      timeout: 5000,
    });
    await waitTwoAnimationFrames(mainPage);
    await sleep(350);

    cdpSession = await mainPage.context().newCDPSession(mainPage);
    await cdpSession.send('Performance.enable');
    await cdpSession.send('HeapProfiler.enable');

    const baseDom = (await scanPageHealth(mainPage)).domNodes;
    const baseCdp = await sampleCdpMetrics(cdpSession);
    const baseProcs = getProcessTreeMetrics(run1.proc.pid, isolatedDirs.webView2UserDataDir);

    let overlayRoundTripsPassed = 0;
    for (let c = 0; c < STRESS_CYCLES; c += 1) {
      await mainPage.getByRole('button', { name: '曲库', exact: true }).click();
      await mainPage.getByRole('button', { name: '编配', exact: true }).click();
      await mainPage.getByRole('button', { name: '导航', exact: true }).click();
      await mainPage.click('[data-testid="atlas-preview-piano_grand"]');
      await mainPage.waitForSelector('[data-testid="audition-modal"]', { timeout: 3000 });
      await mainPage.click('[data-testid="audition-key-0"]');
      await mainPage.keyboard.press('Escape');
      await mainPage.waitForSelector('[data-testid="audition-modal"]', {
        state: 'detached',
        timeout: 3000,
      });
      await mainPage.getByRole('button', { name: '设置', exact: true }).click();

      // Real overlay open -> hide round-trip
      await mainPage.click('[data-testid="nav-overlay-btn"]');
      const opened = await waitForOverlayVisibility(run1.proc.pid, true, 4000);
      let closed = false;
      if (opened) {
        await ovPage.click('button[title="关闭悬浮窗"]');
        closed = await waitForOverlayVisibility(run1.proc.pid, false, 4000);
      }
      if (opened && closed) {
        overlayRoundTripsPassed += 1;
      }
    }

    // Return to the exact same baseline tab (Library) with overlay hidden before sampling
    await mainPage.getByRole('button', { name: STRESS_BASELINE_TAB, exact: true }).click();
    await mainPage.getByRole('button', { name: '加载 F 大调三轨演示曲' }).waitFor({
      state: 'visible',
      timeout: 5000,
    });
    await waitTwoAnimationFrames(mainPage);
    await sleep(500);

    const afterDom = (await scanPageHealth(mainPage)).domNodes;
    const afterCdp = await sampleCdpMetrics(cdpSession);
    const afterProcs = getProcessTreeMetrics(run1.proc.pid, isolatedDirs.webView2UserDataDir);

    await cdpSession.detach().catch(() => {});
    cdpSession = null;

    const stressEval = evaluateStressMetrics({
      baseTab: STRESS_BASELINE_TAB,
      afterTab: STRESS_BASELINE_TAB,
      cycles: STRESS_CYCLES,
      overlayRoundTripsPassed,
      baseDom,
      afterDom,
      baseCdp,
      afterCdp,
      baseProcs,
      afterProcs,
    });
    record(
      'Stress',
      '8-cycle mixed navigation + modal + real overlay open/close + CDP & WebView2 resource gate',
      stressEval.pass,
      `tab=${STRESS_BASELINE_TAB}, overlayRoundTrips=${overlayRoundTripsPassed}/${STRESS_CYCLES}, ` +
        `DOM=${baseDom}->${afterDom}(d=${stressEval.deltas.domDelta}), ` +
        `CDPHeap=${(baseCdp.jsHeapUsedSize / (1024 * 1024)).toFixed(2)}->${(afterCdp.jsHeapUsedSize / (1024 * 1024)).toFixed(2)}MB(d=${stressEval.deltas.heapDeltaMb}MB), ` +
        `CDPNodes=${baseCdp.nodes}->${afterCdp.nodes}(d=${stressEval.deltas.cdpNodesDelta}), ` +
        `CDPListeners=${baseCdp.jsEventListeners}->${afterCdp.jsEventListeners}(d=${stressEval.deltas.listenersDelta}), ` +
        `MainWS=${baseProcs.main?.wsMb}->${afterProcs.main?.wsMb}MB(d=${stressEval.deltas.mainWsDeltaMb}MB), ` +
        `MainHandles=${baseProcs.main?.handles}->${afterProcs.main?.handles}(d=${stressEval.deltas.mainHandleDelta}), ` +
        `WV2(${afterProcs.webview2.count})WS=${baseProcs.webview2.totalWsMb}->${afterProcs.webview2.totalWsMb}MB(d=${stressEval.deltas.webview2WsDeltaMb}MB), ` +
        `WV2Handles=${baseProcs.webview2.totalHandles}->${afterProcs.webview2.totalHandles}(d=${stressEval.deltas.webview2HandleDelta}), ` +
        `reasons=${JSON.stringify(stressEval.reasons)}`
    );

    // =========================================================================
    // Multi-State Close #1 (while Overlay is LOCKED & Studio audition PLAYING)
    // =========================================================================
    if (!getOverlayWin32CountAndState(run1.proc.pid)[0]?.visible) {
      await mainPage.click('[data-testid="nav-overlay-btn"]');
      await waitForOverlayVisibility(run1.proc.pid, true, 4000);
    }
    await ovPage.click('[data-testid="overlay-lock-btn"]');
    await mainPage.getByRole('button', { name: '编配', exact: true }).click();
    await mainPage.getByRole('button', { name: '本地混音试听' }).click();
    await sleep(300);

    const close1 = closeMainWindowByPid(run1.proc.pid);
    await browser1.close().catch(() => {});
    browser1 = null;
    const exit1 = await waitForProcessTreeExit(
      run1.proc.pid,
      isolatedDirs.webView2UserDataDir,
      10000
    );
    record(
      'Lifecycle',
      'Close main while audition playing & overlay click-through locked -> 0 zombies',
      exit1.exited,
      `pid=${run1.proc.pid}, close=${close1}, exited=${exit1.exited}, mainExited=${exit1.mainExited}, wv2Exited=${exit1.webview2Exited}, elapsedMs=${exit1.elapsedMs}, remainingMain=${JSON.stringify(exit1.remainingMain)}, remainingWv2=${JSON.stringify(exit1.remainingWebView2)}`
    );
    if (!exit1.exited) {
      killPidTreeWindows(run1.proc.pid);
      killIsolatedWebView2Windows(isolatedDirs.webView2UserDataDir);
      await sleep(500);
    }

    // === RUN 2: Verify Restart Persistence, Runtime Error Guards & Clean Second Exit ===
    const run2Port = cliOptions.portBase + 1;
    const run2 = await launchAndConnect(
      chromium,
      cliOptions.exePath,
      run2Port,
      isolatedDirs,
      cleanupController
    );
    browser2 = run2.browser;
    const { mainPage: mainPage2 } = run2;
    await attachPageErrorGuards(mainPage2, run2PageErrors, run2ConsoleErrors);

    await ensureLanguage(mainPage2, 'zh-CN');
    await mainPage2.getByRole('button', { name: '导航', exact: true }).click();
    await mainPage2.waitForSelector('[data-testid="atlas-card-piano_standard"]', { timeout: 5000 });
    const spotSurvivedRestart = await mainPage2.locator(`text=${spotMarker}`).isVisible();
    record(
      'Persistence',
      'Custom realm spot survives full restart (in isolated SKYDUET_DATA_DIR)',
      spotShownRun1 && spotSurvivedRestart,
      `shownRun1=${spotShownRun1}, survivedRun2=${spotSurvivedRestart}`
    );

    const close2 = closeMainWindowByPid(run2.proc.pid);
    await browser2.close().catch(() => {});
    browser2 = null;
    const exit2 = await waitForProcessTreeExit(
      run2.proc.pid,
      isolatedDirs.webView2UserDataDir,
      10000
    );
    record(
      'Lifecycle',
      'Run 2 clean exit -> 0 zombies',
      exit2.exited,
      `pid=${run2.proc.pid}, relaunchMs=${run2.startupMs}, port=${run2Port}, close=${close2}, exited=${exit2.exited}, mainExited=${exit2.mainExited}, wv2Exited=${exit2.webview2Exited}, elapsedMs=${exit2.elapsedMs}`
    );
    if (!exit2.exited) {
      killPidTreeWindows(run2.proc.pid);
      killIsolatedWebView2Windows(isolatedDirs.webView2UserDataDir);
      await sleep(500);
    }

    // === Runtime Error (Run 1 + Overlay + Run 2) & Isolated Log Scan ===
    const logExists = fs.existsSync(isolatedDirs.logPath);
    const allIsolatedLogs = logExists ? fs.readFileSync(isolatedDirs.logPath, 'utf8') : '';
    const badLogPatterns = ['[ERROR]', 'panic', 'poisoned', 'deadlock', 'WindowLabelAlreadyExists'];
    const matchedBadLogs = badLogPatterns.filter((pat) =>
      allIsolatedLogs.toLowerCase().includes(pat.toLowerCase())
    );
    const healthEval = evaluateRuntimeHealth({
      mainPageErrors: pageErrors,
      mainConsoleErrors: consoleErrors,
      overlayPageErrors,
      overlayConsoleErrors,
      run2PageErrors,
      run2ConsoleErrors,
      logExists,
      matchedBadLogs,
    });
    record(
      'RuntimeHealth',
      'Zero Run1/Overlay/Run2 JS errors and zero ERROR/panic/poisoned/deadlock in isolated skyduet.log',
      healthEval.pass,
      `run1MainPageErr=${pageErrors.length}, run1MainConsoleErr=${consoleErrors.length}, ` +
        `ovPageErr=${overlayPageErrors.length}, ovConsoleErr=${overlayConsoleErrors.length}, ` +
        `run2PageErr=${run2PageErrors.length}, run2ConsoleErr=${run2ConsoleErrors.length}, ` +
        `logExists=${logExists}, badLogs=${JSON.stringify(matchedBadLogs)}, reasons=${JSON.stringify(healthEval.reasons)}` +
        (consoleErrors.length ? ` sampleRun1Console=${JSON.stringify(consoleErrors.slice(0, 3))}` : '') +
        (overlayConsoleErrors.length
          ? ` sampleOvConsole=${JSON.stringify(overlayConsoleErrors.slice(0, 3))}`
          : '') +
        (run2ConsoleErrors.length
          ? ` sampleRun2Console=${JSON.stringify(run2ConsoleErrors.slice(0, 3))}`
          : '')
    );
  } catch (err) {
    console.error('AUDIT_FATAL:', err);
    record('Fatal', 'Unhandled audit exception', false, String(err));
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (cdpSession) {
      await cdpSession.detach().catch(() => {});
      cdpSession = null;
    }
    if (browser1) {
      await browser1.close().catch(() => {});
      browser1 = null;
    }
    if (browser2) {
      await browser2.close().catch(() => {});
      browser2 = null;
    }
    cleanupController.cleanup('finally');
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass).length;
  if (cliOptions.reportJsonPath) {
    writeReportJson(cliOptions.reportJsonPath, {
      schemaVersion: '1.0',
      mode: 'live',
      timestamp: new Date().toISOString(),
      platform: process.platform,
      exePath: cliOptions.exePath,
      portBase: cliOptions.portBase,
      summary: { total: results.length, passed, failed },
      results,
    });
    console.log(`Wrote JSON audit report to ${cliOptions.reportJsonPath}`);
  }

  console.log(`\n=== PROACTIVE AUDIT SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED ===`);
  process.exit(failed > 0 ? 1 : 0);
}

// =============================================================================
// Entry Point
// =============================================================================
async function main() {
  let cliOptions;
  try {
    cliOptions = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[CLI ERROR] ${err.message}`);
    printUsage();
    process.exit(1);
  }

  if (cliOptions.help) {
    printUsage();
    process.exit(0);
  }

  if (cliOptions.selfTest) {
    runSelfTest(cliOptions);
    return;
  }

  await runLiveAudit(cliOptions);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_FILE);
if (isDirectEntry) {
  void main();
}
