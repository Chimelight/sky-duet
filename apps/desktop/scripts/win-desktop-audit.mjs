#!/usr/bin/env node
/**
 * SkyDuet Windows Real-Desktop Proactive Audit (Issue #35)
 *
 * Connects to the compiled Tauri 2 + WebView2 desktop executable over CDP
 * (Chrome DevTools Protocol) and verifies four proactive categories:
 *   1. Cross-window sync & concurrency races (main <-> overlay)
 *   2. Real Rust backend E2E & restart persistence
 *   3. Windows native boundaries, privacy redaction, bilingual i18n & Atlas icons
 *   4. 8-cycle mixed resource stress, multi-state close (0 zombies) & log health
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

const MANAGED_FILES = [
  'settings.json',
  'instrument_overrides.json',
  'custom_instruments.json',
  'drum_profiles.json',
  'realm_spots.json',
  path.join('projects', 'index.json'),
];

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
      'SkyDuet Windows Real-Desktop Proactive Audit (Issue #35)',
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
    { encoding: 'utf8', timeout: 20000 }
  ).trim();
}

function escapePsSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

function deriveProcessName(exePath) {
  return path.basename(exePath).replace(/\.exe$/i, '');
}

function getProcessMetrics(processName) {
  const safeName = escapePsSingleQuoted(processName);
  const out = runPs(`
$p = Get-Process -Name '${safeName}' -ErrorAction SilentlyContinue
if ($p) {
  $p | ForEach-Object { "$($_.Id)|$([math]::Round($_.WorkingSet64/1MB,1))|$($_.HandleCount)" }
}
`);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [pid, wsMb, handles] = line.split('|');
      return { pid: Number(pid), wsMb: Number(wsMb), handles: Number(handles) };
    });
}

function getOverlayWin32CountAndState() {
  const out = runPs(`
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class AuditWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  public static List<string> Find(string target) {
    var list = new List<string>();
    EnumWindows((h, l) => {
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
[AuditWin]::Find("SkyDuet Overlay") -join [Environment]::NewLine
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

function closeMainWindowByTitle() {
  return runPs(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AuditCloser {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowW(string c, string t);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static string Close() {
    IntPtr h = FindWindowW(null, "SkyDuet Studio");
    if (h == IntPtr.Zero) return "NOT_FOUND";
    return "POSTED:" + PostMessageW(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }
}
"@
[AuditCloser]::Close()
`);
}

function forceKillAuditProcesses(spawnedPids, processName) {
  const pidList = Array.from(spawnedPids || []).filter((pid) => Number.isInteger(pid) && pid > 0);
  if (pidList.length > 0) {
    try {
      runPs(
        `foreach ($pidToStop in @(${pidList.join(',')})) { Stop-Process -Id $pidToStop -Force -ErrorAction SilentlyContinue }`
      );
    } catch {
      // Ignore cleanup errors if tracked PID already exited
    }
  }
  const safeName = escapePsSingleQuoted(processName);
  try {
    runPs(
      `Get-Process -Name '${safeName}' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue`
    );
  } catch {
    // Ignore cleanup errors if process already exited
  }
}

async function waitForExit(processName, timeoutMs = 7000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const procs = getProcessMetrics(processName);
    if (procs.length === 0) return { exited: true, elapsedMs: Date.now() - t0, remaining: [] };
    await sleep(200);
  }
  return { exited: false, elapsedMs: Date.now() - t0, remaining: getProcessMetrics(processName) };
}

async function launchAndConnect(chromium, exePath, port, spawnedPids) {
  const t0 = Date.now();
  const proc = spawn(exePath, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
    stdio: 'ignore',
    windowsHide: false,
  });
  if (spawnedPids && Number.isInteger(proc.pid)) {
    spawnedPids.add(proc.pid);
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
    throw new Error('Could not locate main SkyDuet WebView2 page over CDP');
  }
  mainPage.setDefaultTimeout(10000);
  await mainPage.waitForSelector('[data-testid="nav-overlay-btn"]', { timeout: 15000 });
  return { proc, browser, mainPage, startupMs: Date.now() - t0 };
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

function readAppendedLogBytes(logPath, origSize) {
  if (!fs.existsSync(logPath)) return '';
  const buf = fs.readFileSync(logPath);
  const startOffset = buf.length < origSize ? 0 : origSize;
  return buf.subarray(startOffset).toString('utf8');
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

  if (!process.env.APPDATA) {
    console.error('[ERROR] APPDATA environment variable is not set; cannot locate SkyDuet data directory.');
    process.exit(1);
  }

  const processName = deriveProcessName(cliOptions.exePath);

  // Protect active user session: refuse to run if desktop process is already running.
  const existingProcs = getProcessMetrics(processName);
  if (existingProcs.length > 0) {
    console.error(
      `[ABORT] Detected an already-running ${processName} process (${JSON.stringify(existingProcs)}).\n` +
        'Refusing to run audit to protect your active SkyDuet session and AppData state. Close SkyDuet first and retry.'
    );
    process.exit(1);
  }

  const req = createRequire(DESKTOP_PKG_URL);
  const { chromium } = req('@playwright/test');

  const catalog = loadInstrumentsCatalog();
  const expectedInstrumentCount = catalog.instruments.length;

  const appDataDir = path.join(process.env.APPDATA, 'com.chimelight.skyduet');
  const projectsDir = path.join(appDataDir, 'projects');
  const diagDir = path.join(appDataDir, 'diagnostics');
  const logPath = path.join(appDataDir, 'logs', 'skyduet.log');

  // === Snapshot existing user data for lossless restore ===
  const fileBackups = new Map();
  for (const name of MANAGED_FILES) {
    const p = path.join(appDataDir, name);
    fileBackups.set(p, fs.existsSync(p) ? fs.readFileSync(p) : null);
  }
  const origProjects = fs.existsSync(projectsDir) ? new Set(fs.readdirSync(projectsDir)) : new Set();
  const origDiags = fs.existsSync(diagDir) ? new Set(fs.readdirSync(diagDir)) : new Set();
  const origLogSize = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;

  let auditStarted = false;
  let cleanupCompleted = false;
  const spawnedPids = new Set();

  const cleanupAndRestoreSync = (reason) => {
    if (cleanupCompleted) return;
    cleanupCompleted = true;

    if (auditStarted) {
      forceKillAuditProcesses(spawnedPids, processName);
      try {
        runPs('Start-Sleep -Milliseconds 400');
      } catch {
        // Best-effort wait for file handles to release
      }
    }

    for (const [p, buf] of fileBackups.entries()) {
      try {
        if (buf !== null) {
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, buf);
        } else if (fs.existsSync(p)) {
          fs.unlinkSync(p);
        }
      } catch (e) {
        console.error(`[CLEANUP] Restore failed for ${p}:`, e);
      }
    }

    for (const [dir, origSet] of [
      [projectsDir, origProjects],
      [diagDir, origDiags],
    ]) {
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir)) {
          if (!origSet.has(entry)) {
            try {
              fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
            } catch {
              // Best-effort cleanup of newly created temp files
            }
          }
        }
      }
    }

    console.log(
      `[CLEANUP:${reason}] Restored original AppData config files and removed temporary audit artifacts.`
    );
  };

  const onSignal = (sig) => {
    console.error(`\nReceived ${sig}; stopping audit processes and restoring AppData...`);
    cleanupAndRestoreSync(sig);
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

  try {
    // === RUN 1 ===
    auditStarted = true;
    const run1 = await launchAndConnect(chromium, cliOptions.exePath, cliOptions.portBase, spawnedPids);
    const { mainPage, browser: browser1 } = run1;
    mainPage.on('pageerror', (e) => pageErrors.push(e.message));
    mainPage.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    await mainPage.evaluate(() => {
      window.addEventListener('unhandledrejection', (e) => {
        console.error('UNHANDLED_REJECTION:' + String(e.reason));
      });
    });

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
    ovPage.on('pageerror', (e) => overlayPageErrors.push(e.message));
    ovPage.on('console', (m) => {
      if (m.type() === 'error') overlayConsoleErrors.push(m.text());
    });
    await sleep(400);

    const ovWins = getOverlayWin32CountAndState();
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
      await sleep(400);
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
    await sleep(400);
    const hiddenAfterClose = getOverlayWin32CountAndState()[0]?.visible === false;
    await mainPage.click('[data-testid="nav-overlay-btn"]');
    await sleep(400);
    const visibleAfterReopen = getOverlayWin32CountAndState()[0]?.visible === true;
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

    // Studio: Instrument picker modal + all built-in icons check
    await mainPage.getByRole('button', { name: '看图选乐器' }).click();
    await mainPage.waitForSelector('text=选择光遇乐器', { timeout: 4000 });
    await sleep(300);
    const pickerHealth = await scanPageHealth(mainPage);
    await mainPage.keyboard.press('Escape');
    await sleep(150);
    const pickerClosedByEsc = !(await mainPage
      .locator('text=选择光遇乐器')
      .isVisible()
      .catch(() => false));
    if (!pickerClosedByEsc) {
      await mainPage.locator('button[title="关闭"]').first().click();
      await sleep(200);
    }
    record(
      'StudioE2E',
      'Studio instrument picker renders all icons cleanly',
      pickerHealth.imgCount >= expectedInstrumentCount && pickerHealth.brokenImgs.length === 0,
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

    // 3.1 WASAPI device list & Steam 8-key invariant
    const settingsAudit = await mainPage.evaluate(() => {
      const selects = Array.from(document.querySelectorAll('select'));
      let audioOptions = [];
      for (const s of selects) {
        const opts = Array.from(s.options).map((o) => o.textContent?.trim() || '');
        if (opts.some((x) => x.includes('默认系统输出设备'))) {
          audioOptions = opts;
          break;
        }
      }
      const bodyText = document.body.innerText;
      const expected8 = ['Y', 'U', 'I', 'O', 'P', 'H', 'J', 'K'];
      const buttons = Array.from(document.querySelectorAll('button'));
      const drumCells = [];
      for (let i = 0; i < 8; i += 1) {
        const b = buttons.find((el) => el.textContent?.includes(`鼓${i}`));
        drumCells.push(b ? b.textContent.replace(/\s+/g, ' ').trim() : null);
      }
      const keys8Match = expected8.every((k, idx) => drumCells[idx] && drumCells[idx].includes(k));
      return {
        audioOptionsCount: audioOptions.length,
        audioSample: audioOptions.slice(0, 3),
        drumCells,
        keys8Match,
        hasSteamDefault: bodyText.includes('Steam 默认'),
      };
    });
    record(
      'WinNative',
      'WASAPI audio device enumeration',
      settingsAudit.audioOptionsCount >= 1,
      `options=${settingsAudit.audioOptionsCount}, sample=${JSON.stringify(settingsAudit.audioSample)}`
    );
    record(
      'WinNative',
      'Steam 8-key invariant [Y U I O P H J K]',
      settingsAudit.keys8Match,
      `cells=${JSON.stringify(settingsAudit.drumCells)}`
    );

    // 3.2 AI status refresh + Update check (real IPC, non-blocking)
    const aiT0 = Date.now();
    await mainPage.getByRole('button', { name: '刷新检测状态' }).click();
    await sleep(600);
    const aiElapsed = Date.now() - aiT0;
    const updT0 = Date.now();
    const checkUpdBtn = mainPage.getByRole('button', { name: '检查更新' });
    await checkUpdBtn.click();
    await sleep(150);
    await mainPage.waitForFunction(
      () => {
        const btns = Array.from(document.querySelectorAll('button'));
        return !btns.some((b) => b.textContent?.includes('正在检查...'));
      },
      undefined,
      { timeout: 28000 }
    );
    const updElapsed = Date.now() - updT0;
    record(
      'WinNative',
      'AI status refresh & real update check (non-blocking)',
      aiElapsed < 5000 && updElapsed < 28000,
      `aiRefreshMs=${aiElapsed}, updateCheckMs=${updElapsed}`
    );

    // 3.3 Privacy redaction audit in Feedback Modal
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
    await sleep(150);
    if (
      await mainPage
        .locator('text=脱敏诊断上报')
        .isVisible()
        .catch(() => false)
    ) {
      const closeBtn = mainPage
        .locator('button[title="关闭"], button[aria-label="关闭"], button:has-text("取消")')
        .first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
        await sleep(200);
      }
    }
    record(
      'Privacy',
      'Redacted diagnostic report has zero local username/path leak',
      Boolean(diagMarkdown && diagMarkdown.length > 80 && !privacyCheck.leaked),
      `len=${diagMarkdown?.length || 0}, leaked=${privacyCheck.leaked}, reasons=${JSON.stringify(privacyCheck.reasons)}, hasPlaceholder=${hasRedactedPlaceholder}`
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
    // CATEGORY 4: 8-Cycle Mixed Stress + Memory / Handle / DOM Gate
    // =========================================================================
    const baseMetrics = getProcessMetrics(processName)[0];
    const baseDom = (await scanPageHealth(mainPage)).domNodes;
    for (let c = 0; c < 8; c += 1) {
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
      await mainPage.click('[data-testid="nav-overlay-btn"]');
    }
    await sleep(600);
    const afterMetrics = getProcessMetrics(processName)[0];
    const afterDom = (await scanPageHealth(mainPage)).domNodes;
    const wsDeltaMb = Number(((afterMetrics?.wsMb || 0) - (baseMetrics?.wsMb || 0)).toFixed(1));
    const handleDelta = (afterMetrics?.handles || 0) - (baseMetrics?.handles || 0);
    const domDelta = afterDom - baseDom;
    record(
      'Stress',
      '8-cycle mixed navigation + modal + overlay resource stability',
      wsDeltaMb < 150 && handleDelta < 300 && Math.abs(domDelta) < 1500,
      `WS: ${baseMetrics?.wsMb}MB->${afterMetrics?.wsMb}MB (d=${wsDeltaMb}MB), Handles: ${baseMetrics?.handles}->${afterMetrics?.handles} (d=${handleDelta}), DOM: ${baseDom}->${afterDom} (d=${domDelta})`
    );

    // =========================================================================
    // Multi-State Close #1 (while Overlay is LOCKED & Studio audition PLAYING)
    // =========================================================================
    if (!getOverlayWin32CountAndState()[0]?.visible) {
      await mainPage.click('[data-testid="nav-overlay-btn"]');
      await sleep(400);
    }
    await ovPage.click('[data-testid="overlay-lock-btn"]');
    await mainPage.getByRole('button', { name: '编配', exact: true }).click();
    await mainPage.getByRole('button', { name: '本地混音试听' }).click();
    await sleep(300);

    const close1 = closeMainWindowByTitle();
    const exit1 = await waitForExit(processName, 7000);
    await browser1.close().catch(() => {});
    record(
      'Lifecycle',
      'Close main while audition playing & overlay click-through locked -> 0 zombies',
      exit1.exited,
      `close=${close1}, exited=${exit1.exited}, elapsedMs=${exit1.elapsedMs}, remaining=${JSON.stringify(exit1.remaining)}`
    );
    if (!exit1.exited) {
      forceKillAuditProcesses(spawnedPids, processName);
      await sleep(500);
    }

    // === RUN 2: Verify Restart Persistence & Clean Second Exit ===
    const run2Port = cliOptions.portBase + 1;
    const run2 = await launchAndConnect(chromium, cliOptions.exePath, run2Port, spawnedPids);
    const { mainPage: mainPage2, browser: browser2 } = run2;
    await ensureLanguage(mainPage2, 'zh-CN');
    await mainPage2.getByRole('button', { name: '导航', exact: true }).click();
    await mainPage2.waitForSelector('[data-testid="atlas-card-piano_standard"]', { timeout: 5000 });
    const spotSurvivedRestart = await mainPage2.locator(`text=${spotMarker}`).isVisible();
    record(
      'Persistence',
      'Custom realm spot survives full restart',
      spotShownRun1 && spotSurvivedRestart,
      `shownRun1=${spotShownRun1}, survivedRun2=${spotSurvivedRestart}`
    );

    const close2 = closeMainWindowByTitle();
    const exit2 = await waitForExit(processName, 7000);
    await browser2.close().catch(() => {});
    record(
      'Lifecycle',
      'Run 2 clean exit -> 0 zombies',
      exit2.exited,
      `relaunchMs=${run2.startupMs}, port=${run2Port}, close=${close2}, exited=${exit2.exited}, elapsedMs=${exit2.elapsedMs}`
    );

    // === Runtime Error & New Log Scan ===
    const allNewLogs = readAppendedLogBytes(logPath, origLogSize);
    const badLogPatterns = ['[ERROR]', 'panic', 'poisoned', 'deadlock', 'WindowLabelAlreadyExists'];
    const matchedBadLogs = badLogPatterns.filter((pat) =>
      allNewLogs.toLowerCase().includes(pat.toLowerCase())
    );
    record(
      'RuntimeHealth',
      'Zero JS/Overlay errors and zero ERROR/panic/poisoned/deadlock in skyduet.log',
      pageErrors.length === 0 &&
        overlayPageErrors.length === 0 &&
        consoleErrors.length === 0 &&
        overlayConsoleErrors.length === 0 &&
        matchedBadLogs.length === 0,
      `mainPageErr=${pageErrors.length}, ovPageErr=${overlayPageErrors.length}, mainConsoleErr=${consoleErrors.length}, ovConsoleErr=${overlayConsoleErrors.length}, badLogs=${JSON.stringify(matchedBadLogs)}` +
        (consoleErrors.length ? ` sampleConsole=${JSON.stringify(consoleErrors.slice(0, 3))}` : '') +
        (overlayConsoleErrors.length
          ? ` sampleOvConsole=${JSON.stringify(overlayConsoleErrors.slice(0, 3))}`
          : '')
    );
  } catch (err) {
    console.error('AUDIT_FATAL:', err);
    record('Fatal', 'Unhandled audit exception', false, String(err));
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    cleanupAndRestoreSync('finally');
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
