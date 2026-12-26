import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const INSTRUMENTS_JSON_PATH = path.resolve(
  __dirname,
  "../../../data/instruments.json"
);
const BUILTIN_INSTRUMENTS = JSON.parse(
  fs.readFileSync(INSTRUMENTS_JSON_PATH, "utf-8")
).instruments;

interface ErrorCollector {
  pageErrors: string[];
  consoleErrors: string[];
}

function attachZeroErrorGuards(page: Page): ErrorCollector {
  const collector: ErrorCollector = {
    pageErrors: [],
    consoleErrors: [],
  };
  page.on("pageerror", (err) => {
    collector.pageErrors.push(err.message || String(err));
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      collector.consoleErrors.push(msg.text());
    }
  });
  return collector;
}

function assertZeroErrors(collector: ErrorCollector): void {
  expect(collector.pageErrors, "unexpected uncaught pageerror").toEqual([]);
  expect(collector.consoleErrors, "unexpected console.error").toEqual([]);
}

async function installMockTauriRuntime(page: Page): Promise<void> {
  await page.addInitScript((instruments: unknown[]) => {
    let nextCbId = 1;
    let nextEventId = 1;

    let settings = {
      theme: "light",
      locale: "zh-CN",
      overlayOpacity: 0.86,
      keybindPresetName: "standard_right_hand",
      keys15: [
        "Y",
        "U",
        "I",
        "O",
        "P",
        "H",
        "J",
        "K",
        "L",
        ";",
        "N",
        "M",
        ",",
        ".",
        "/",
      ],
      keys8: ["Y", "U", "I", "O", "P", "H", "J", "K"],
      humanize: {
        enabled: true,
        onsetJitterMs: 8,
        durationJitterMs: 5,
        chordSpreadMs: 3,
      },
      sync: {
        userOffsetMs: -35,
        sustainReleaseGapMs: 35,
        keyAdaptMode: "local_harmonious",
        detectedSceneKey: 0,
        detectedSceneOctave: 4,
      },
      hotkeys: {
        calibrateKey: "F7",
        toggleOverlay: "F8",
        playOrArm: "F9",
        emergencyStop: "F10",
        prevTrack: "Alt+[",
        nextTrack: "Alt+]",
        toggleGuide: "Alt+V",
      },
      targetProcessName: "Sky.exe",
      enforceFocusGuard: true,
      autoCheckUpdates: false,
      includePrereleases: true,
      developerMode: false,
    };

    const makeDemoEvents = (count: number, maxKey: number) =>
      Array.from({ length: count }, (_, idx) => ({
        timeMs: idx * 1000,
        durationMs: 420,
        keyIndex: idx % (maxKey + 1),
        sourceMidi: 60 + (idx % 12),
        wasFolded: false,
        wasAccidental: false,
        velocity: 92,
      }));

    const buildDemoAnalysis = (projectOverride?: Record<string, unknown>) => {
      const baseProject = projectOverride ?? {
        schemaVersion: "1.0",
        meta: {
          title: "SkyDuet F 大调三轨演示曲",
          sourceType: "midi",
          bpm: 120,
          durationMs: 30_000,
        },
        playMode: "duet",
        tuning: {
          targetKey: 5,
          accidentalPolicy: "nearest_diatonic",
        },
        duetClip: {
          maxLimitMs: 60_000,
          leadBufferMs: 1000,
          tailBufferMs: 1000,
          startMs: 0,
          endMs: 30_000,
        },
        tracks: [
          {
            id: "track_piano",
            name: "主旋律钢琴",
            sourceKind: "pitched",
            role: "melody",
            recordOrder: 1,
            isAnchorTrack: true,
            muted: false,
            mapping: {
              mode: "melody_15key",
              targetInstrumentId: "piano_standard",
              octaveShift: 0,
            },
            sourceNotes: [],
          },
          {
            id: "track_drums",
            name: "节奏鼓组",
            sourceKind: "gm_percussion",
            role: "percussion",
            recordOrder: 2,
            isAnchorTrack: false,
            muted: false,
            mapping: {
              mode: "gm_drum_8key",
              targetInstrumentId: "drum_standard",
              octaveShift: 0,
              drumSimplifyLevel: "medium",
            },
            sourceNotes: [],
          },
        ],
      };

      const tracks = (baseProject as { tracks: Array<Record<string, unknown>> })
        .tracks;
      const mappedTracks = tracks.map((tr) => {
        const mapping = tr.mapping as {
          targetInstrumentId: string;
          mode: string;
        };
        const isDrum =
          mapping.mode === "gm_drum_8key" ||
          mapping.mode === "melody_to_drum_8key";
        const events = makeDemoEvents(28, isDrum ? 7 : 14);
        return {
          trackId: tr.id,
          trackName: tr.name,
          instrumentId: mapping.targetInstrumentId,
          mode: mapping.mode,
          totalSourceNotes: events.length,
          mappedNotes: events.length,
          accidentalCount: 0,
          foldedCount: 0,
          foldRatio: 0,
          chosenOctaveShift: 0,
          firstNoteMs: 0,
          events,
        };
      });

      return {
        project: baseProject,
        bestKey: 5,
        bestKeyName: "F",
        bestHitRate: 0.98,
        highlights: [
          {
            rank: 1,
            startMs: 0,
            endMs: 30_000,
            totalScore: 0.95,
            densityScore: 0.92,
            chorusScore: 0.96,
            richnessScore: 0.94,
            boundaryScore: 0.98,
            reason: "全曲高潮演示段",
          },
        ],
        trimmedLeadingSilenceMs: 0,
        anchorTrackId: "track_piano",
        anchorTimeMs: 0,
        mappedTracks,
        soloMixdownReport: mappedTracks[0],
      };
    };

    let activeAnalysis: ReturnType<typeof buildDemoAnalysis> | null = null;
    let savedProjects: Array<Record<string, unknown>> = [];
    const overlayState = {
      clickThrough: false,
      lastSize: { width: 0, height: 0 },
      visibilityCalls: [] as boolean[],
    };

    (window as unknown as Record<string, unknown>).__MOCK_OVERLAY_STATE__ =
      overlayState;

    (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: () => {},
    };

    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      transformCallback: () => nextCbId++,
      unregisterCallback: () => {},
      convertFileSrc: (p: string) => p,
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        switch (cmd) {
          case "plugin:event|listen":
            return nextEventId++;
          case "plugin:event|unlisten":
            return null;
          case "list_instruments":
            return instruments;
          case "list_custom_instrument_icons":
            return {};
          case "list_sampled_instruments":
            return [];
          case "get_settings":
            return JSON.parse(JSON.stringify(settings));
          case "save_settings":
            settings = JSON.parse(JSON.stringify(args.settings));
            return JSON.parse(JSON.stringify(settings));
          case "list_audio_devices":
            return [
              { id: "default", name: "Default Output Device", isDefault: true },
            ];
          case "list_saved_projects":
            return savedProjects;
          case "get_drum_profiles":
            return {};
          case "get_custom_realm_spots":
            return [];
          case "get_active_analysis":
            return activeAnalysis;
          case "get_github_token_status":
            return { configured: false, maskedPreview: null };
          case "get_app_version":
            return "0.1.0-e2e";
          case "get_ai_transcriber_status":
            return {
              installed: false,
              installing: false,
              busy: false,
              pythonPath: null,
              uvPath: null,
              scriptDir: "",
              runtimeDir: "",
              diskUsageBytes: 0,
              hasDemucs: false,
              hasBasicPitch: false,
              hasOnnx: false,
              hasFfmpeg: false,
              gpuAvailable: false,
              message: "Not installed",
            };
          case "get_playback_snapshot":
            return {
              state: "idle",
              trackName: "",
              instrumentName: "",
              currentMs: 0,
              totalMs: 0,
              speed: 1.0,
              activeKeys: [],
              statusMessage: "",
            };
          case "get_hotkey_statuses":
            return [
              { action: "calibrate_key", shortcut: "F7", nativeRegistered: true, fallbackActive: false },
              { action: "toggle_overlay", shortcut: "F8", nativeRegistered: true, fallbackActive: false },
              { action: "play_or_arm", shortcut: "F9", nativeRegistered: true, fallbackActive: false },
              { action: "emergency_stop", shortcut: "F10", nativeRegistered: true, fallbackActive: false },
              { action: "prev_track", shortcut: "Alt+[", nativeRegistered: true, fallbackActive: false },
              { action: "next_track", shortcut: "Alt+]", nativeRegistered: true, fallbackActive: false },
              { action: "toggle_guide", shortcut: "Alt+V", nativeRegistered: true, fallbackActive: false },
            ];
          case "is_running_as_admin":
            return false;
          case "get_data_dir_path":
            return "/tmp/skyduet-e2e";
          case "load_demo_project":
            activeAnalysis = buildDemoAnalysis();
            savedProjects = [
              {
                id: "demo_f_major",
                title: "SkyDuet F 大调三轨演示曲",
                sourceType: "midi",
                durationMs: 30_000,
                trackCount: 2,
                playMode: "duet",
                bestKeyName: "F",
                favorite: false,
                updatedAtMs: Date.now(),
              },
            ];
            return activeAnalysis;
          case "analyze_project":
            activeAnalysis = buildDemoAnalysis(
              args.project as Record<string, unknown>
            );
            return activeAnalysis;
          case "load_instrument_sample_pack":
            return null;
          case "set_overlay_click_through":
            overlayState.clickThrough = Boolean(args.ignore);
            return null;
          case "set_overlay_window_size":
            overlayState.lastSize = {
              width: Number(args.width ?? 0),
              height: Number(args.height ?? 0),
            };
            return null;
          case "set_overlay_visibility":
            overlayState.visibilityCalls.push(Boolean(args.visible));
            return null;
          case "recover_overlay_window":
          case "emergency_stop_cmd":
            return null;
          case "check_for_updates":
            return {
              currentVersion: "0.1.0-e2e",
              latestVersion: "0.1.0-e2e",
              hasUpdate: false,
              isPrerelease: false,
              releaseName: "v0.1.0-e2e",
              releaseNotes: "",
              releaseUrl: "https://github.com/Chimelight/sky-duet/releases",
              publishedAt: "",
              installerAsset: null,
              portableAsset: null,
              sha256sumsUrl: null,
              checkedAt: new Date().toISOString(),
            };
          default:
            return null;
        }
      },
    };
  }, BUILTIN_INSTRUMENTS);
}

test.describe("SkyDuet Desktop UI E2E (E2E-1 ~ E2E-7)", () => {
  test("E2E-1 (#14): overlay window keeps html/body transparent and main container translucent rgba", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/?window=overlay");
    const miniBar = page.getByTestId("overlay-mini-bar");
    await expect(miniBar).toBeVisible();

    const styles = await page.evaluate(() => {
      const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const miniBarEl = document.querySelector(
        '[data-testid="overlay-mini-bar"]'
      );
      const containerBg = miniBarEl
        ? getComputedStyle(miniBarEl).backgroundColor
        : "";
      return { htmlBg, bodyBg, containerBg };
    });

    expect(styles.htmlBg).toBe("rgba(0, 0, 0, 0)");
    expect(styles.bodyBg).toBe("rgba(0, 0, 0, 0)");
    expect(styles.containerBg).toMatch(
      /^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\.\d+\s*\)$/
    );

    assertZeroErrors(errors);
  });

  test("E2E-2 (#14): collapsing overlay enters compact mini bar without click-through deadlock, and lock toggle shows F8 hotkey", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/?window=overlay");
    const miniBar = page.getByTestId("overlay-mini-bar");
    const expandedConsole = page.getByTestId("overlay-expanded-console");
    const expandBtn = page.getByTestId("overlay-expand-btn");
    const lockBtn = page.getByTestId("overlay-lock-btn");
    const lockHint = page.getByTestId("overlay-lock-hint");

    await expect(miniBar).toBeVisible();
    await expect(expandedConsole).toBeVisible();

    const expandedHeight = await page.evaluate(
      () => document.querySelector("#root > div")?.getBoundingClientRect().height ?? 0
    );

    // Collapse to mini music player bar
    await expandBtn.click();
    await expect(expandedConsole).toBeHidden();
    await expect(miniBar).toBeVisible();

    const collapsedHeight = await page.evaluate(
      () => document.querySelector("#root > div")?.getBoundingClientRect().height ?? 0
    );
    expect(collapsedHeight).toBeGreaterThan(0);
    expect(collapsedHeight).toBeLessThan(expandedHeight);

    // Thin progress bar inside mini bar exists
    const progressBar = miniBar.locator("div.bg-blue-400");
    await expect(progressBar).toHaveCount(1);

    // Must NOT enter click-through locked state on collapse
    await expect(lockHint).toHaveCount(0);
    const clickThroughAfterCollapse = await page.evaluate(
      () =>
        (
          window as unknown as {
            __MOCK_OVERLAY_STATE__: { clickThrough: boolean };
          }
        ).__MOCK_OVERLAY_STATE__.clickThrough
    );
    expect(clickThroughAfterCollapse).toBe(false);

    // Expand button remains clickable and restores expanded console
    await expandBtn.click();
    await expect(expandedConsole).toBeVisible();

    // Independent click-through lock button shows dynamic hotkey F8
    await lockBtn.click();
    await expect(lockHint).toBeVisible();
    await expect(lockHint).toContainText("F8");

    assertZeroErrors(errors);
  });

  test("E2E-3 (#20): studio seek slider, 1.25x speed preset, and track Mute/Solo interactions work in real time", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");

    // Load built-in demo song into Studio
    await page.getByRole("button", { name: "加载 F 大调三轨演示曲" }).click();

    const seekSlider = page.getByTestId("audition-seek-slider");
    const currentTime = page.getByTestId("audition-current-time");
    const speedValue = page.getByTestId("audition-speed-value");

    await expect(seekSlider).toBeVisible();
    await expect(currentTime).toHaveText("00:00");

    // Drag/click along the seek slider to jump playhead forward
    const box = await seekSlider.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2);
    }
    await expect(currentTime).not.toHaveText("00:00");

    // Click 1.25x quick speed button
    await page.getByRole("button", { name: "1.25x", exact: true }).click();
    await expect(speedValue).toHaveText("1.25x");

    // Toggle Mute (M) and Solo (S) on first track
    const muteBtn = page.locator('button[title="静音 (M)"]').first();
    const soloBtn = page.locator('button[title="独奏试听 (S)"]').first();

    await expect(muteBtn).not.toHaveClass(/text-red-500/);
    await muteBtn.click();
    await expect(muteBtn).toHaveClass(/text-red-500/);
    await muteBtn.click();
    await expect(muteBtn).not.toHaveClass(/text-red-500/);

    await expect(soloBtn).not.toHaveClass(/text-amber-500/);
    await soloBtn.click();
    await expect(soloBtn).toHaveClass(/text-amber-500/);
    await soloBtn.click();
    await expect(soloBtn).not.toHaveClass(/text-amber-500/);

    assertZeroErrors(errors);
  });

  test("E2E-4 (#22): normal user mode hides developer tools, and developer mode toggle reveals badge, toolbox, and studio disk buttons", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");

    // Load demo project first so Studio has an active project
    await page.getByRole("button", { name: "加载 F 大调三轨演示曲" }).click();
    await expect(page.getByTestId("audition-seek-slider")).toBeVisible();

    // Default normal mode: no dev badge, no .skyduet path / reload buttons in Studio
    await expect(page.getByTestId("dev-mode-badge")).toHaveCount(0);
    await expect(page.getByTestId("studio-copy-path-btn")).toHaveCount(0);
    await expect(page.getByTestId("studio-reload-disk-btn")).toHaveCount(0);

    // Go to Settings -> developer toolbox & badge hidden
    await page.locator("nav").getByRole("button", { name: "设置" }).click();
    await expect(page.getByTestId("developer-toolbox")).toHaveCount(0);
    await expect(page.getByTestId("dev-mode-badge")).toHaveCount(0);

    // Enable Developer Mode
    const devToggle = page.getByTestId("developer-mode-toggle");
    await expect(devToggle).toHaveAttribute("aria-checked", "false");
    await devToggle.click();
    await expect(devToggle).toHaveAttribute("aria-checked", "true");

    // Badge and Developer Toolbox become visible
    await expect(page.getByTestId("dev-mode-badge")).toBeVisible();
    await expect(page.getByTestId("developer-toolbox")).toBeVisible();

    // Switch back to Studio -> .skyduet path & reload buttons become visible
    await page.locator("nav").getByRole("button", { name: "编配" }).click();
    await expect(page.getByTestId("studio-copy-path-btn")).toBeVisible();
    await expect(page.getByTestId("studio-reload-disk-btn")).toBeVisible();

    assertZeroErrors(errors);
  });

  test("E2E-5 (#17): settings keybinds show only Steam 默认 and 自定义 presets, with 8-key grid Y U I O P H J K", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");
    await page.locator("nav").getByRole("button", { name: "设置" }).click();

    const keybindsSection = page
      .locator("section")
      .filter({ hasText: "Steam PC 物理键位映射" });
    await expect(keybindsSection).toBeVisible();

    // Preset bar contains exactly 2 buttons: "Steam 默认" and "自定义"
    const presetButtons = keybindsSection
      .locator("div.inline-flex")
      .first()
      .locator("button");
    await expect(presetButtons).toHaveCount(2);
    await expect(presetButtons.nth(0)).toHaveText("Steam 默认");
    await expect(presetButtons.nth(1)).toHaveText("自定义");

    // 8-key grid displays Y U I O / P H J K in order
    const grid8Buttons = keybindsSection.locator("div.grid-cols-4 button");
    await expect(grid8Buttons).toHaveCount(8);

    const grid8KeyLabels = await grid8Buttons.evaluateAll((buttons) =>
      buttons.map((btn) => {
        const spans = btn.querySelectorAll("span");
        return (spans[1]?.textContent ?? "").trim();
      })
    );
    expect(grid8KeyLabels).toEqual(["Y", "U", "I", "O", "P", "H", "J", "K"]);

    assertZeroErrors(errors);
  });

  test("E2E-6 (#21 / #5): light/dark theme toggles .dark class & --scrollbar-thumb, and Atlas renders all 37 instrument icons cleanly", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");
    await page.locator("nav").getByRole("button", { name: "设置" }).click();

    // Switch to Dark mode
    await page.getByRole("button", { name: "深色", exact: true }).click();
    const darkState = await page.evaluate(() => ({
      isDark: document.documentElement.classList.contains("dark"),
      scrollbarThumb: getComputedStyle(document.documentElement)
        .getPropertyValue("--scrollbar-thumb")
        .trim(),
    }));
    expect(darkState.isDark).toBe(true);
    expect(darkState.scrollbarThumb.length).toBeGreaterThan(0);

    // Switch to Light mode
    await page.getByRole("button", { name: "浅色", exact: true }).click();
    const lightState = await page.evaluate(() => ({
      isDark: document.documentElement.classList.contains("dark"),
      scrollbarThumb: getComputedStyle(document.documentElement)
        .getPropertyValue("--scrollbar-thumb")
        .trim(),
    }));
    expect(lightState.isDark).toBe(false);
    expect(lightState.scrollbarThumb.length).toBeGreaterThan(0);
    expect(darkState.scrollbarThumb).not.toBe(lightState.scrollbarThumb);

    // Navigate to Atlas (导航) and verify all 37 instrument icons load without broken images
    await page.locator("nav").getByRole("button", { name: "导航" }).click();
    const iconImages = page.locator('img[src^="/instrument-icons/"]');
    await expect(iconImages).toHaveCount(37);

    // Wait for every built-in icon image to finish loading and verify naturalWidth > 0
    await expect
      .poll(async () => {
        return iconImages.evaluateAll((imgs) => {
          const elements = imgs as HTMLImageElement[];
          return elements.filter((img) => img.complete && img.naturalWidth > 0)
            .length;
        });
      })
      .toBe(37);

    assertZeroErrors(errors);
  });

  test("E2E-7 (#24): opening overlay in Tauri desktop shows only the standalone native window without duplicating an in-page preview overlay", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");

    // Click sidebar "悬浮窗" button
    await page.locator("nav").getByRole("button", { name: "悬浮窗" }).click();

    await expect
      .poll(async () => {
        return page.evaluate(() => {
          const st = (
            window as unknown as {
              __MOCK_OVERLAY_STATE__: { visibilityCalls: boolean[] };
            }
          ).__MOCK_OVERLAY_STATE__;
          return st.visibilityCalls;
        });
      })
      .toEqual([true]);

    // Must NOT render the browser-preview fallback overlay inside the main window
    await expect(page.getByTestId("in-page-overlay-preview")).toHaveCount(0);

    // Also load demo and click Library card "悬浮窗开弹"
    await page.getByRole("button", { name: "加载 F 大调三轨演示曲" }).click();
    await page.locator("nav").getByRole("button", { name: "曲库" }).click();
    await page.getByRole("button", { name: "悬浮窗开弹" }).click();

    await expect
      .poll(async () => {
        return page.evaluate(() => {
          const st = (
            window as unknown as {
              __MOCK_OVERLAY_STATE__: { visibilityCalls: boolean[] };
            }
          ).__MOCK_OVERLAY_STATE__;
          return st.visibilityCalls;
        });
      })
      .toEqual([true, true]);

    await expect(page.getByTestId("in-page-overlay-preview")).toHaveCount(0);

    assertZeroErrors(errors);
  });
});
