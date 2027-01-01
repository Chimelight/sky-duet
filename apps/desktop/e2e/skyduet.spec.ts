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

interface MockTauriOptions {
  updateCheckResult?: Record<string, unknown>;
  rejectCommands?: Record<string, string>;
  isRunningAsAdmin?: boolean;
}

async function installMockTauriRuntime(
  page: Page,
  options?: MockTauriOptions
): Promise<void> {
  await page.addInitScript(
    ({
      instruments,
      updateCheckResultOverride,
      rejectCommands,
      isRunningAsAdminFlag,
    }: {
      instruments: unknown[];
      updateCheckResultOverride?: Record<string, unknown>;
      rejectCommands?: Record<string, string>;
      isRunningAsAdminFlag: boolean;
    }) => {
      let nextCbId = 1;
      let nextEventId = 1;
      const callbacks = new Map<number, (payload: unknown) => void>();
      const eventListeners = new Map<
        string,
        Array<{ eventId: number; handlerId: number }>
      >();
      const ipcCounts: Record<string, number> = {};

      const emitEvent = (eventName: string, payload: unknown) => {
        const list = eventListeners.get(eventName);
        if (!list) return;
        for (const item of [...list]) {
          const cb = callbacks.get(item.handlerId);
          if (cb) {
            cb({ event: eventName, id: item.eventId, payload });
          }
        }
      };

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
        toggleClickThrough: "Alt+L",
        playOrArm: "F9",
        emergencyStop: "F10",
        prevTrack: "Alt+[",
        nextTrack: "Alt+]",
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
        schemaVersion: "1.2",
        meta: {
          title: "SkyDuet F 大调三轨演示曲",
          sourceType: "midi",
          bpm: 120,
          durationMs: 30_000,
          songId: "demo_f_major",
          songTitle: "SkyDuet F 大调三轨演示曲",
        },
        tuning: {
          targetKey: 5,
          accidentalPolicy: "nearest_diatonic",
        },
        duetClip: {
          maxLimitMs: 120_000,
          leadBufferMs: 1000,
          tailBufferMs: 1000,
          startMs: 0,
          endMs: 30_000,
          sceneMode: "shared_memory",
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
    let activeProjectId: string | null = null;
    const savedProjectSnapshots = new Map<string, Record<string, unknown>>();
    let savedProjects: Array<Record<string, unknown>> = [];
    const customInstrumentsList = [...instruments];
    const customIcons: Record<string, string> = {};
    const mockPngDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const overlayState = {
      clickThrough: false,
      lastSize: { width: 0, height: 0 },
      visibilityCalls: [] as boolean[],
    };

    (window as unknown as Record<string, unknown>).__MOCK_OVERLAY_STATE__ =
      overlayState;
    (window as unknown as Record<string, unknown>).__MOCK_IPC_COUNTS__ =
      ipcCounts;
    (window as unknown as Record<string, unknown>).__MOCK_EMIT_EVENT__ =
      emitEvent;

    (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: (eventName: string, eventId: number) => {
        const list = eventListeners.get(eventName);
        if (!list) return;
        const next = list.filter((item) => item.eventId !== eventId);
        if (next.length === 0) {
          eventListeners.delete(eventName);
        } else {
          eventListeners.set(eventName, next);
        }
      },
    };

    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      transformCallback: (cb?: (payload: unknown) => void) => {
        const id = nextCbId++;
        if (typeof cb === "function") {
          callbacks.set(id, cb);
        }
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
      convertFileSrc: (p: string) => p,
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        ipcCounts[cmd] = (ipcCounts[cmd] ?? 0) + 1;
        if (
          rejectCommands &&
          Object.prototype.hasOwnProperty.call(rejectCommands, cmd)
        ) {
          throw new Error(rejectCommands[cmd]);
        }
        switch (cmd) {
          case "plugin:event|listen": {
            const eventId = nextEventId++;
            const eventName = String(args.event ?? "");
            const handlerId = Number(args.handler ?? 0);
            const list = eventListeners.get(eventName) ?? [];
            list.push({ eventId, handlerId });
            eventListeners.set(eventName, list);
            return eventId;
          }
          case "plugin:event|unlisten": {
            const eventName = String(args.event ?? "");
            const eventId = Number(args.eventId ?? 0);
            const list = eventListeners.get(eventName);
            if (list) {
              const next = list.filter((item) => item.eventId !== eventId);
              if (next.length === 0) {
                eventListeners.delete(eventName);
              } else {
                eventListeners.set(eventName, next);
              }
            }
            return null;
          }
          case "list_instruments":
            return customInstrumentsList;
          case "register_custom_instrument": {
            const prof = args.profile as Record<string, unknown> | undefined;
            if (prof) {
              customInstrumentsList.push(prof);
              emitEvent("skyduet://instruments-updated", customInstrumentsList);
            }
            return customInstrumentsList;
          }
          case "list_custom_instrument_icons":
            return { ...customIcons };
          case "save_custom_instrument_icon": {
            const instId = String(args.instrumentId ?? "");
            const dataBase64 = String(args.dataBase64 ?? mockPngDataUrl);
            customIcons[instId] = dataBase64;
            emitEvent("skyduet://instrument-icons-updated", instId);
            return dataBase64;
          }
          case "pick_and_save_custom_instrument_icon": {
            const instId = String(args.instrumentId ?? "");
            customIcons[instId] = mockPngDataUrl;
            emitEvent("skyduet://instrument-icons-updated", instId);
            return mockPngDataUrl;
          }
          case "pick_custom_instrument_icon_file":
            return {
              fileName: "e2e_custom_bell.png",
              dataUrl: mockPngDataUrl,
            };
          case "list_sampled_instruments":
            return [];
          case "get_settings":
            return JSON.parse(JSON.stringify(settings));
          case "save_settings": {
            settings = JSON.parse(JSON.stringify(args.settings));
            const snapshotSettings = JSON.parse(JSON.stringify(settings));
            emitEvent("skyduet://settings-updated", snapshotSettings);
            return snapshotSettings;
          }
          case "list_audio_devices":
            return [
              { id: "default", name: "Default Output Device", isDefault: true },
            ];
          case "list_saved_projects":
            return savedProjects;
          case "scan_inbox_projects": {
            const w = window as unknown as {
              __MOCK_INBOX_QUEUE__?: Array<Record<string, unknown>>;
              __MOCK_INBOX_FAILED__?: string[];
              __MOCK_INBOX_ERROR__?: string | null;
            };
            if (w.__MOCK_INBOX_ERROR__) {
              const msg = w.__MOCK_INBOX_ERROR__;
              w.__MOCK_INBOX_ERROR__ = null;
              throw new Error(msg);
            }
            const queued = Array.isArray(w.__MOCK_INBOX_QUEUE__)
              ? w.__MOCK_INBOX_QUEUE__.splice(0)
              : [];
            const failed = Array.isArray(w.__MOCK_INBOX_FAILED__)
              ? w.__MOCK_INBOX_FAILED__.splice(0)
              : [];
            for (const item of queued) {
              const id = String(item.id ?? `inbox_${Date.now()}`);
              if (!savedProjects.some((p) => p.id === id)) {
                savedProjects.unshift(item);
              }
            }
            return {
              importedCount: queued.length,
              importedProjects: queued,
              failedCount: failed.length,
              failedFiles: failed,
              pendingCount: 0,
              projects: JSON.parse(JSON.stringify(savedProjects)),
            };
          }
          case "get_arranger_context_paths":
            return {
              dataDir: "%APPDATA%/com.chimelight.skyduet",
              inventoryPath: "%APPDATA%/com.chimelight.skyduet/inventory.json",
              inboxDir: "%APPDATA%/com.chimelight.skyduet/inbox",
              samplesDir: "%APPDATA%/com.chimelight.skyduet/user_samples",
              skillGuideUrl:
                "https://github.com/Chimelight/sky-duet/blob/main/skills/skyduet-arranger/SKILL.md",
            };
          case "refresh_instrument_inventory":
            return {
              schemaVersion: "1.0",
              exportedAtMs: Date.now(),
              sampledCount: 1,
              instruments: [],
              drumProfiles: {},
            };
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
              { action: "toggle_click_through", shortcut: "Alt+L", nativeRegistered: true, fallbackActive: false },
              { action: "play_or_arm", shortcut: "F9", nativeRegistered: true, fallbackActive: false },
              { action: "emergency_stop", shortcut: "F10", nativeRegistered: true, fallbackActive: false },
              { action: "prev_track", shortcut: "Alt+[", nativeRegistered: true, fallbackActive: false },
              { action: "next_track", shortcut: "Alt+]", nativeRegistered: true, fallbackActive: false },
            ];
          case "is_running_as_admin":
            return isRunningAsAdminFlag;
          case "pick_and_import_score_file": {
            const baseProj = buildDemoAnalysis().project as Record<
              string,
              unknown
            >;
            const baseMeta = baseProj.meta as {
              title: string;
              songId?: string;
              songTitle?: string;
            };
            baseMeta.title = "管理员原生导入曲目";
            baseMeta.songId = "native_imported_1";
            baseMeta.songTitle = "管理员原生导入曲目";
            activeProjectId = "native_imported_1";
            activeAnalysis = buildDemoAnalysis(baseProj);
            savedProjectSnapshots.set(
              activeProjectId,
              JSON.parse(JSON.stringify(activeAnalysis.project))
            );
            savedProjects = [
              {
                id: activeProjectId,
                title: "管理员原生导入曲目",
                songId: activeProjectId,
                songTitle: "管理员原生导入曲目",
                primaryInstruments: ["piano_standard", "drum_standard"],
                sourceType: "midi",
                durationMs: 30_000,
                trackCount: 2,
                bestKeyName: "F",
                favorite: false,
                updatedAtMs: Date.now(),
              },
              ...savedProjects.filter((p) => p.id !== activeProjectId),
            ];
            return activeAnalysis;
          }
          case "get_data_dir_path":
            return "/tmp/skyduet-e2e";
          case "read_recent_logs":
            return ["[INFO] skyduet e2e mock log line"];
          case "load_demo_project": {
            activeAnalysis = buildDemoAnalysis();
            activeProjectId = "demo_f_major";
            savedProjectSnapshots.set(
              "demo_f_major",
              JSON.parse(JSON.stringify(activeAnalysis.project))
            );
            savedProjects = [
              {
                id: "demo_f_major",
                title: "SkyDuet F 大调三轨演示曲",
                songId: "demo_f_major",
                songTitle: "SkyDuet F 大调三轨演示曲",
                primaryInstruments: ["piano_standard", "drum_standard"],
                sourceType: "midi",
                durationMs: 30_000,
                trackCount: 2,
                bestKeyName: "F",
                favorite: false,
                updatedAtMs: Date.now(),
              },
            ];
            return activeAnalysis;
          }
          case "get_active_project_path":
            return activeProjectId
              ? `/tmp/skyduet-e2e/projects/${activeProjectId}.skyduet`
              : null;
          case "load_saved_project": {
            const projectId = String(args.projectId ?? "");
            const snapshot = savedProjectSnapshots.get(projectId);
            const meta = savedProjects.find((p) => p.id === projectId);
            if (!snapshot && !meta) {
              throw new Error(`Project not found: ${projectId}`);
            }
            const proj = snapshot
              ? JSON.parse(JSON.stringify(snapshot))
              : JSON.parse(JSON.stringify(buildDemoAnalysis().project));
            if (meta && typeof meta.title === "string") {
              const pMeta = (
                proj as {
                  meta: {
                    title: string;
                    songId?: string;
                    songTitle?: string;
                    arrangementLabel?: string;
                  };
                }
              ).meta;
              pMeta.title = meta.title;
              if (typeof meta.songId === "string") pMeta.songId = meta.songId;
              if (typeof meta.songTitle === "string")
                pMeta.songTitle = meta.songTitle;
              if (typeof meta.arrangementLabel === "string") {
                pMeta.arrangementLabel = meta.arrangementLabel;
              } else {
                delete pMeta.arrangementLabel;
              }
            }
            activeProjectId = projectId;
            activeAnalysis = buildDemoAnalysis(proj);
            return activeAnalysis;
          }
          case "rename_song": {
            const songId = String(args.songId ?? "");
            const rawTitle = String(args.newSongTitle ?? "");
            const normalized = rawTitle
              .replace(/[\u0000-\u001f\u007f]/g, " ")
              .trim();
            if (!normalized) {
              throw new Error("Project title cannot be empty");
            }
            if (normalized.length > 120) {
              throw new Error("Project title exceeds 120 characters");
            }
            const matching = savedProjects.filter(
              (p) => (p.songId || p.id) === songId
            );
            if (matching.length === 0) {
              throw new Error(`Song not found: ${songId}`);
            }
            const now = Date.now();
            let updatedActive: ReturnType<typeof buildDemoAnalysis> | null =
              null;
            for (const target of matching) {
              const pid = String(target.id);
              target.title = normalized;
              target.songTitle = normalized;
              target.updatedAtMs = now;
              const existingSnap = savedProjectSnapshots.get(pid);
              const updatedProj = existingSnap
                ? JSON.parse(JSON.stringify(existingSnap))
                : JSON.parse(JSON.stringify(buildDemoAnalysis().project));
              (
                updatedProj as {
                  meta: { title: string; songTitle?: string };
                }
              ).meta.title = normalized;
              (
                updatedProj as {
                  meta: { title: string; songTitle?: string };
                }
              ).meta.songTitle = normalized;
              savedProjectSnapshots.set(pid, updatedProj);
              if (activeProjectId === pid) {
                activeAnalysis = buildDemoAnalysis(
                  JSON.parse(JSON.stringify(updatedProj))
                );
                updatedActive = activeAnalysis;
                emitEvent("skyduet://project-updated", activeAnalysis);
              }
            }
            return {
              projects: JSON.parse(JSON.stringify(savedProjects)),
              activeAnalysis: updatedActive,
            };
          }
          case "toggle_song_favorite": {
            const songId = String(args.songId ?? "");
            const matching = savedProjects.filter(
              (p) => (p.songId || p.id) === songId
            );
            const anyFav = matching.some((p) => Boolean(p.favorite));
            for (const item of matching) {
              item.favorite = !anyFav;
            }
            return JSON.parse(JSON.stringify(savedProjects));
          }
          case "update_arrangement_meta": {
            const projectId = String(args.projectId ?? "");
            const update = (args.update ?? {}) as Record<string, unknown>;
            const target = savedProjects.find((p) => p.id === projectId);
            if (!target) {
              throw new Error(`Project not found: ${projectId}`);
            }
            if (typeof update.songId === "string" && update.songId.trim()) {
              target.songId = update.songId.trim();
              const existingSibling = savedProjects.find(
                (p) => p.id !== projectId && p.songId === target.songId
              );
              if (existingSibling && typeof existingSibling.songTitle === "string") {
                target.songTitle = existingSibling.songTitle;
                target.title = existingSibling.songTitle;
              }
            }
            if ("arrangementLabel" in update) {
              const rawLbl =
                typeof update.arrangementLabel === "string"
                  ? update.arrangementLabel.trim()
                  : "";
              target.arrangementLabel = rawLbl || undefined;
            }
            target.updatedAtMs = Date.now();
            return {
              projects: JSON.parse(JSON.stringify(savedProjects)),
              activeAnalysis:
                activeProjectId === projectId ? activeAnalysis : null,
            };
          }
          case "rename_saved_project": {
            const projectId = String(args.projectId ?? "");
            const rawTitle = String(args.newTitle ?? "");
            const normalized = rawTitle
              .replace(/[\u0000-\u001f\u007f]/g, " ")
              .trim();
            if (!normalized) {
              throw new Error("Project title cannot be empty");
            }
            if (normalized.length > 120) {
              throw new Error("Project title exceeds 120 characters");
            }
            const target = savedProjects.find((p) => p.id === projectId);
            if (!target) {
              throw new Error(`Project not found: ${projectId}`);
            }
            target.title = normalized;
            target.updatedAtMs = Date.now();

            const existingSnap = savedProjectSnapshots.get(projectId);
            const updatedProj = existingSnap
              ? JSON.parse(JSON.stringify(existingSnap))
              : JSON.parse(JSON.stringify(buildDemoAnalysis().project));
            (updatedProj as { meta: { title: string } }).meta.title =
              normalized;
            savedProjectSnapshots.set(projectId, updatedProj);

            let updatedActive: ReturnType<typeof buildDemoAnalysis> | null =
              null;
            if (activeProjectId === projectId) {
              activeAnalysis = buildDemoAnalysis(
                JSON.parse(JSON.stringify(updatedProj))
              );
              updatedActive = activeAnalysis;
              emitEvent("skyduet://project-updated", activeAnalysis);
            }
            return {
              projects: JSON.parse(JSON.stringify(savedProjects)),
              activeAnalysis: updatedActive,
            };
          }
          case "analyze_project":
            activeAnalysis = buildDemoAnalysis(
              args.project as Record<string, unknown>
            );
            if (activeProjectId) {
              savedProjectSnapshots.set(
                activeProjectId,
                JSON.parse(JSON.stringify(activeAnalysis.project))
              );
            }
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
              ...(updateCheckResultOverride ?? {}),
            };
          default:
            return null;
        }
      },
    };
    },
    {
      instruments: BUILTIN_INSTRUMENTS,
      updateCheckResultOverride: options?.updateCheckResult,
      rejectCommands: options?.rejectCommands,
      isRunningAsAdminFlag: Boolean(options?.isRunningAsAdmin),
    }
  );
}

test.describe("SkyDuet Desktop UI E2E (E2E-1 ~ E2E-13)", () => {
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

  test("E2E-2 (#14 / #96): collapsing overlay enters compact mini bar without click-through deadlock, and lock shows read-only badge with Alt+L hint", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/?window=overlay");
    const miniBar = page.getByTestId("overlay-mini-bar");
    const expandedConsole = page.getByTestId("overlay-expanded-console");
    const expandBtn = page.getByTestId("overlay-expand-btn");
    const lockBtn = page.getByTestId("overlay-lock-btn");
    const lockBadge = page.getByTestId("overlay-lock-badge");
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

    // Independent click-through lock switches to read-only badge and shows Alt+L hint
    await lockBtn.click();
    await expect(lockBtn).toHaveCount(0);
    await expect(lockBadge).toBeVisible();
    await expect(lockHint).toBeVisible();
    await expect(lockHint).toContainText("Alt+L");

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

    // Click sidebar "悬浮窗" button to open
    const navOverlayBtn = page.getByTestId("nav-overlay-btn");
    await navOverlayBtn.click();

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
    await expect(navOverlayBtn).toHaveAttribute("aria-pressed", "true");

    // Clicking sidebar "悬浮窗" again toggles the overlay closed (#94)
    await navOverlayBtn.click();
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
      .toEqual([true, false]);
    await expect(navOverlayBtn).toHaveAttribute("aria-pressed", "false");

    // Also load demo and click Library card "悬浮窗开弹" (always opens overlay)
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
      .toEqual([true, false, true]);

    await expect(page.getByTestId("in-page-overlay-preview")).toHaveCount(0);

    assertZeroErrors(errors);
  });

  test("E2E-8 (#25): sidebar swaps Overlay into upper nav and Settings into bottom-left across zh-CN and en-US", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");
    const nav = page.locator("nav");
    await expect(nav).toBeVisible();

    const getTopY = async (locator: ReturnType<Page["locator"]>) => {
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      return box!.y;
    };

    const yLibrary = await getTopY(nav.getByRole("button", { name: "曲库" }));
    const yStudio = await getTopY(nav.getByRole("button", { name: "编配" }));
    const yAtlas = await getTopY(nav.getByRole("button", { name: "导航" }));
    const yOverlay = await getTopY(page.getByTestId("nav-overlay-btn"));
    const yGithub = await getTopY(nav.getByRole("button", { name: "GitHub" }));
    const yRecover = await getTopY(page.getByTestId("nav-recover-overlay-btn"));
    const ySettings = await getTopY(page.getByTestId("nav-settings-btn"));

    expect(yLibrary).toBeLessThan(yStudio);
    expect(yStudio).toBeLessThan(yAtlas);
    expect(yAtlas).toBeLessThan(yOverlay);
    expect(yOverlay).toBeLessThan(yGithub);
    expect(yGithub).toBeLessThan(yRecover);
    expect(yRecover).toBeLessThan(ySettings);

    // Click bottom-left Settings button and verify active highlight
    const settingsBtn = page.getByTestId("nav-settings-btn");
    await settingsBtn.click();
    await expect(settingsBtn).toHaveClass(/font-medium/);
    await expect(settingsBtn).toHaveClass(/text-\[var\(--accent-primary\)\]/);

    // Switch locale to English and verify Overlay stays in upper nav and Settings stays at bottom-left
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(page.getByTestId("nav-overlay-btn")).toHaveText("Overlay");
    await expect(page.getByTestId("nav-settings-btn")).toHaveText("Settings");

    const yLibraryEn = await getTopY(
      nav.getByRole("button", { name: "Library" })
    );
    const yStudioEn = await getTopY(
      nav.getByRole("button", { name: "Studio" })
    );
    const yAtlasEn = await getTopY(nav.getByRole("button", { name: "Atlas" }));
    const yOverlayEn = await getTopY(page.getByTestId("nav-overlay-btn"));
    const yGithubEn = await getTopY(
      nav.getByRole("button", { name: "GitHub" })
    );
    const yRecoverEn = await getTopY(
      page.getByTestId("nav-recover-overlay-btn")
    );
    const ySettingsEn = await getTopY(page.getByTestId("nav-settings-btn"));

    expect(yLibraryEn).toBeLessThan(yStudioEn);
    expect(yStudioEn).toBeLessThan(yAtlasEn);
    expect(yAtlasEn).toBeLessThan(yOverlayEn);
    expect(yOverlayEn).toBeLessThan(yGithubEn);
    expect(yGithubEn).toBeLessThan(yRecoverEn);
    expect(yRecoverEn).toBeLessThan(ySettingsEn);

    assertZeroErrors(errors);
  });

  test("E2E-9 (#26): zero idle playback snapshot polling in both windows and opacity slider does not reload custom icons", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    // 1. Main window idle check: 0 get_playback_snapshot calls over 1500ms
    await page.goto("/");
    await expect(
      page.getByRole("button", { name: "加载 F 大调三轨演示曲" })
    ).toBeVisible();
    await page.waitForTimeout(200);

    await page.evaluate(() => {
      const counts = (
        window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
      ).__MOCK_IPC_COUNTS__;
      for (const key of Object.keys(counts)) {
        counts[key] = 0;
      }
    });

    await page.waitForTimeout(1500);
    const mainIdleSnapshotCalls = await page.evaluate(
      () =>
        (
          window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
        ).__MOCK_IPC_COUNTS__["get_playback_snapshot"] ?? 0
    );
    expect(mainIdleSnapshotCalls).toBe(0);
    const mainIdleInboxScanCalls = await page.evaluate(
      () =>
        (
          window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
        ).__MOCK_IPC_COUNTS__["scan_inbox_projects"] ?? 0
    );
    expect(mainIdleInboxScanCalls).toBe(0);

    // 2. Settings opacity slider drag: 0 list_custom_instrument_icons calls
    await page.getByTestId("nav-settings-btn").click();
    const opacitySlider = page.locator('input[type="range"][min="0.45"]');
    await expect(opacitySlider).toBeVisible();

    await page.evaluate(() => {
      const counts = (
        window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
      ).__MOCK_IPC_COUNTS__;
      counts["list_custom_instrument_icons"] = 0;
    });

    for (const val of ["0.6", "0.72", "0.8", "0.9", "0.86"]) {
      await opacitySlider.fill(val);
    }
    await page.waitForTimeout(200);

    const iconReloadCalls = await page.evaluate(
      () =>
        (
          window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
        ).__MOCK_IPC_COUNTS__["list_custom_instrument_icons"] ?? 0
    );
    expect(iconReloadCalls).toBe(0);

    // 3. Standalone overlay window idle check: 0 get_playback_snapshot calls over 1500ms
    await page.goto("/?window=overlay");
    await expect(page.getByTestId("overlay-mini-bar")).toBeVisible();
    await page.waitForTimeout(200);

    await page.evaluate(() => {
      const counts = (
        window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
      ).__MOCK_IPC_COUNTS__;
      for (const key of Object.keys(counts)) {
        counts[key] = 0;
      }
    });

    await page.waitForTimeout(1500);
    const overlayIdleSnapshotCalls = await page.evaluate(
      () =>
        (
          window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
        ).__MOCK_IPC_COUNTS__["get_playback_snapshot"] ?? 0
    );
    expect(overlayIdleSnapshotCalls).toBe(0);

    // Verify overlay sleeps immediately if hidden while active
    await page.evaluate(() => {
      const emit = (
        window as unknown as {
          __MOCK_EMIT_EVENT__: (name: string, payload: unknown) => void;
        }
      ).__MOCK_EMIT_EVENT__;
      emit("skyduet://playback-snapshot", {
        state: "playing",
        trackName: "Lead",
        instrumentName: "Piano",
        currentMs: 1000,
        totalMs: 30000,
        speed: 1.0,
        activeKeys: [0],
        statusMessage: "Playing",
      });
      emit("skyduet://overlay-visibility", false);
    });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      const counts = (
        window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
      ).__MOCK_IPC_COUNTS__;
      counts["get_playback_snapshot"] = 0;
    });
    await page.waitForTimeout(400);
    const hiddenOverlayCalls = await page.evaluate(
      () =>
        (
          window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
        ).__MOCK_IPC_COUNTS__["get_playback_snapshot"] ?? 0
    );
    expect(hiddenOverlayCalls).toBe(0);

    assertZeroErrors(errors);
  });

  test("E2E-10 (#26): strict Chromium CDP heap, DOM node, and event listener leak gate across 8 stress cycles and idle soak", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page, {
      updateCheckResult: {
        currentVersion: "0.1.0-e2e",
        latestVersion: "0.2.0-rc1",
        hasUpdate: true,
        isPrerelease: true,
        releaseName: "v0.2.0-rc1",
        releaseNotes: [
          "## Highlights",
          "- **Zero Idle Polling**: Removed 24/7 `120ms` IPC loop ([Issue #26](https://github.com/Chimelight/sky-duet/issues/26))",
          "- **Sidebar Layout**: Swapped `Overlay` and `Settings` ([Issue #25](https://github.com/Chimelight/sky-duet/issues/25))",
        ].join("\n"),
        releaseUrl: "https://github.com/Chimelight/sky-duet/releases/tag/v0.2.0-rc1",
        publishedAt: "2026-12-26T00:00:00Z",
      },
    });

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    await cdp.send("HeapProfiler.enable");

    const sampleCdpMetrics = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      await cdp.send("HeapProfiler.collectGarbage");
      const { metrics } = await cdp.send("Performance.getMetrics");
      const byName = new Map(metrics.map((m) => [m.name, m.value]));
      return {
        jsHeapUsedSize: byName.get("JSHeapUsedSize") ?? 0,
        nodes: byName.get("Nodes") ?? 0,
        jsEventListeners: byName.get("JSEventListeners") ?? 0,
      };
    };

    const runStressCycle = async (round: number) => {
      // Load demo song from Library -> lands in Studio
      await page.locator("nav").getByRole("button", { name: "曲库" }).click();
      await page.getByRole("button", { name: "加载 F 大调三轨演示曲" }).click();
      await expect(page.getByTestId("audition-seek-slider")).toBeVisible();

      // Switch across all 4 tabs
      await page.locator("nav").getByRole("button", { name: "曲库" }).click();
      await page.locator("nav").getByRole("button", { name: "编配" }).click();
      await page.locator("nav").getByRole("button", { name: "导航" }).click();
      await page.getByTestId("nav-settings-btn").click();

      // Open & close Feedback modal
      await page.getByRole("button", { name: "问题反馈" }).click();
      await expect(page.locator("#feedback-title")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("#feedback-title")).toHaveCount(0);

      // Toggle Dark / Light theme + adjust overlay opacity + toggle Developer Mode
      await page.getByRole("button", { name: "深色", exact: true }).click();
      await page.getByRole("button", { name: "浅色", exact: true }).click();

      const opacitySlider = page.locator('input[type="range"][min="0.45"]');
      await opacitySlider.fill(round % 2 === 0 ? "0.74" : "0.86");

      const devToggle = page.getByTestId("developer-mode-toggle");
      await devToggle.click();
      await expect(page.getByTestId("developer-toolbox")).toBeVisible();
      await devToggle.click();
      await expect(page.getByTestId("developer-toolbox")).toHaveCount(0);

      // Trigger update check to render ReleaseNotesView with bold & repo links
      await page.getByRole("button", { name: "检查更新" }).click();
      await expect(
        page.locator('button[title="https://github.com/Chimelight/sky-duet/issues/26"]')
      ).toBeVisible();

      // Return to Library at the end of every cycle
      await page.locator("nav").getByRole("button", { name: "曲库" }).click();
    };

    await page.goto("/");
    await expect(
      page.getByRole("button", { name: "加载 F 大调三轨演示曲" })
    ).toBeVisible();

    // Stage 1: Warmup 1 cycle -> record baseline -> 8 stress cycles -> GC & assert growth bounds
    await runStressCycle(0);
    const baseline = await sampleCdpMetrics();

    for (let round = 1; round <= 8; round += 1) {
      await runStressCycle(round);
    }

    const afterStress = await sampleCdpMetrics();
    const heapGrowthMB =
      (afterStress.jsHeapUsedSize - baseline.jsHeapUsedSize) / (1024 * 1024);
    const nodeGrowth = afterStress.nodes - baseline.nodes;
    const listenerGrowth =
      afterStress.jsEventListeners - baseline.jsEventListeners;

    console.log(
      `[E2E-10 Stage 1] baseline={heapMB:${(baseline.jsHeapUsedSize / (1024 * 1024)).toFixed(2)}, nodes:${baseline.nodes}, listeners:${baseline.jsEventListeners}} afterStress={heapMB:${(afterStress.jsHeapUsedSize / (1024 * 1024)).toFixed(2)}, nodes:${afterStress.nodes}, listeners:${afterStress.jsEventListeners}} delta={heapMB:${heapGrowthMB.toFixed(2)}, nodes:${nodeGrowth}, listeners:${listenerGrowth}}`
    );

    expect(heapGrowthMB).toBeLessThan(8);
    expect(nodeGrowth).toBeLessThan(60);
    expect(listenerGrowth).toBeLessThanOrEqual(10);

    // Stage 2: Idle soak stability (2000ms)
    await page.evaluate(() => {
      const counts = (
        window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
      ).__MOCK_IPC_COUNTS__;
      counts["get_playback_snapshot"] = 0;
    });

    const idleStart = await sampleCdpMetrics();
    await page.waitForTimeout(2000);
    const idleEnd = await sampleCdpMetrics();

    const idleHeapDeltaMB =
      (idleEnd.jsHeapUsedSize - idleStart.jsHeapUsedSize) / (1024 * 1024);
    const idleNodeDelta = idleEnd.nodes - idleStart.nodes;
    const idleListenerDelta =
      idleEnd.jsEventListeners - idleStart.jsEventListeners;
    const idleSnapshotCalls = await page.evaluate(
      () =>
        (
          window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
        ).__MOCK_IPC_COUNTS__["get_playback_snapshot"] ?? 0
    );

    console.log(
      `[E2E-10 Stage 2 Idle] start={heapMB:${(idleStart.jsHeapUsedSize / (1024 * 1024)).toFixed(2)}, nodes:${idleStart.nodes}, listeners:${idleStart.jsEventListeners}} end={heapMB:${(idleEnd.jsHeapUsedSize / (1024 * 1024)).toFixed(2)}, nodes:${idleEnd.nodes}, listeners:${idleEnd.jsEventListeners}} delta={heapMB:${idleHeapDeltaMB.toFixed(2)}, nodes:${idleNodeDelta}, listeners:${idleListenerDelta}, snapshotCalls:${idleSnapshotCalls}}`
    );

    expect(idleHeapDeltaMB).toBeLessThan(2);
    expect(idleNodeDelta).toBeLessThanOrEqual(5);
    expect(idleListenerDelta).toBeLessThanOrEqual(2);
    expect(idleSnapshotCalls).toBe(0);

    await cdp.detach();
    assertZeroErrors(errors);
  });

  test("E2E-11 (#31): Atlas full-key audition modal renders 15-key (3x5) and 8-key (2x4) pads with scale sequence and clean unmount", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");
    await page.locator("nav").getByRole("button", { name: "导航" }).click();

    // 1. Open 15-key instrument audition modal (piano_standard)
    const pianoPreviewBtn = page.getByTestId("atlas-preview-piano_standard");
    await expect(pianoPreviewBtn).toBeVisible();
    await pianoPreviewBtn.click();

    const modal = page.getByTestId("audition-modal");
    await expect(modal).toBeVisible();

    // Verify all 15 clickable keys (0..14) render
    for (let idx = 0; idx < 15; idx += 1) {
      await expect(page.getByTestId(`audition-key-${idx}`)).toBeVisible();
    }
    await expect(page.getByTestId("audition-key-15")).toHaveCount(0);

    // Click several keys directly
    await page.getByTestId("audition-key-0").click();
    await page.getByTestId("audition-key-7").click();
    await page.getByTestId("audition-key-14").click();

    // Start scale sequence playback and stop it cleanly
    const seqBtn = page.getByTestId("audition-sequence-btn");
    await expect(seqBtn).toContainText("音阶连播");
    await seqBtn.click();
    await expect(seqBtn).toContainText("停止连播");
    await seqBtn.click();
    await expect(seqBtn).toContainText("音阶连播");

    // Close via Escape and verify modal unmounts cleanly
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);

    // 2. Open 8-key instrument audition modal (drum_standard)
    const drumPreviewBtn = page.getByTestId("atlas-preview-drum_standard");
    await expect(drumPreviewBtn).toBeVisible();
    await drumPreviewBtn.click();

    await expect(modal).toBeVisible();
    for (let idx = 0; idx < 8; idx += 1) {
      await expect(page.getByTestId(`audition-key-${idx}`)).toBeVisible();
    }
    await expect(page.getByTestId("audition-key-8")).toHaveCount(0);

    await page.getByTestId("audition-key-0").click();
    await page.getByTestId("audition-key-5").click();

    // Close via close button and verify modal unmounts cleanly
    await page.getByTestId("audition-close-btn").click();
    await expect(modal).toHaveCount(0);

    assertZeroErrors(errors);
  });

  test("E2E-12 (#29 & #33): overlay open failure shows explicit toast and failed log refresh recovers button state", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page, {
      rejectCommands: {
        set_overlay_visibility: "Overlay window handle missing",
        read_recent_logs: "Failed to lock diagnostic log file",
      },
    });

    await page.goto("/");
    await expect(
      page.getByRole("button", { name: "加载 F 大调三轨演示曲" })
    ).toBeVisible();

    // 1. Clicking sidebar Overlay when set_overlay_visibility rejects must surface an explicit Toast (never silent)
    await page.getByTestId("nav-overlay-btn").click();
    const toast = page.getByTestId("app-toast");
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("打开悬浮窗失败");
    await expect(toast).toContainText("Overlay window handle missing");
    await expect(page.getByTestId("in-page-overlay-preview")).toHaveCount(0);

    // 2. Settings -> Developer Mode -> Refresh Logs failure recovers button & shows error banner
    await page.getByTestId("nav-settings-btn").click();
    const devToggle = page.getByTestId("developer-mode-toggle");
    await devToggle.click();
    await expect(page.getByTestId("developer-toolbox")).toBeVisible();

    const refreshLogsBtn = page.getByTestId("refresh-logs-btn");
    await expect(refreshLogsBtn).toBeEnabled();
    await refreshLogsBtn.click();

    const diagError = page.getByTestId("diag-error-banner");
    await expect(diagError).toBeVisible();
    await expect(diagError).toContainText("读取日志失败");
    await expect(diagError).toContainText("Failed to lock diagnostic log file");

    // Button recovers to clickable state and spinner stops
    await expect(refreshLogsBtn).toBeEnabled();
    await expect(refreshLogsBtn.locator("svg.animate-spin")).toHaveCount(0);

    assertZeroErrors(errors);
  });

  test("E2E-13 (#28): inline rename works in Library card and Studio header, validates blank title, and persists across tab switches", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");

    // Load built-in demo song -> opens Studio, then navigate back to Library
    await page.getByRole("button", { name: "加载 F 大调三轨演示曲" }).click();
    await expect(page.getByTestId("studio-project-title")).toHaveText(
      "SkyDuet F 大调三轨演示曲"
    );

    await page.locator("nav").getByRole("button", { name: "曲库" }).click();
    const cardTitle = page.getByTestId("library-card-title-demo_f_major");
    await expect(cardTitle).toHaveText("SkyDuet F 大调三轨演示曲");

    // 1. Blank title validation in Library card does not call backend IPC
    await page.getByTestId("library-rename-btn-demo_f_major").click();
    const libInput = page.getByTestId("library-rename-input-demo_f_major");
    await expect(libInput).toBeVisible();
    await libInput.fill("   ");
    await libInput.press("Enter");
    await expect(
      page.getByTestId("library-rename-error-demo_f_major")
    ).toContainText("曲目名称不能为空");

    const ipcCountAfterBlank = await page.evaluate(() => {
      const counts = (
        window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
      ).__MOCK_IPC_COUNTS__;
      return (counts["rename_saved_project"] ?? 0) + (counts["rename_song"] ?? 0);
    });
    expect(ipcCountAfterBlank).toBe(0);

    // 2. Rename from Library card via Enter
    await libInput.fill("星光二重奏");
    await libInput.press("Enter");

    await expect(cardTitle).toHaveText("星光二重奏");
    await expect(page.getByTestId("app-toast")).toContainText("星光二重奏");

    // 3. Open Studio -> verify renamed title carried over
    await page.getByRole("button", { name: "进入编配台" }).click();
    const studioTitle = page.getByTestId("studio-project-title");
    await expect(studioTitle).toHaveText("星光二重奏");

    // 4. Blank title validation in Studio header
    await page.getByTestId("studio-rename-btn").click();
    const studioInput = page.getByTestId("studio-rename-input");
    await expect(studioInput).toBeVisible();
    await studioInput.fill("   ");
    await page.getByTestId("studio-rename-save").click();
    await expect(page.getByTestId("studio-rename-error")).toContainText(
      "曲目名称不能为空"
    );

    // 5. Rename from Studio header via Save button
    await studioInput.fill("暮土协奏曲");
    await page.getByTestId("studio-rename-save").click();

    await expect(studioTitle).toHaveText("暮土协奏曲");
    await expect(page.getByTestId("app-toast")).toContainText("暮土协奏曲");

    // 6. Switch back to Library -> verify persistence across tabs
    await page.locator("nav").getByRole("button", { name: "曲库" }).click();
    await expect(cardTitle).toHaveText("暮土协奏曲");

    // Switch back to Studio -> still shows renamed title
    await page.locator("nav").getByRole("button", { name: "编配" }).click();
    await expect(studioTitle).toHaveText("暮土协奏曲");

    assertZeroErrors(errors);
  });

  test("E2E-14 (#81): elevated mode shows UIPI guidance and all 3 file-picking entries invoke native dialog commands", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page, { isRunningAsAdmin: true });

    await page.goto("/");

    // 1. Elevated Library view displays UIPI drag-and-drop guidance
    const adminHint = page.getByTestId("library-admin-uipi-hint");
    await expect(adminHint).toBeVisible();
    await expect(adminHint).toContainText("请点击导入按钮选择文件");

    // 2. Entry 1: Library Import button invokes native pick_and_import_score_file and opens Studio
    await page.getByRole("button", { name: "导入曲谱 / 工程" }).click();
    await expect(page.getByTestId("studio-project-title")).toHaveText(
      "管理员原生导入曲目"
    );

    // 3. Navigate to Atlas for Entries 2 & 3
    await page.locator("nav").getByRole("button", { name: "导航" }).click();

    // Entry 2: Instrument card "更换图标" invokes pick_and_save_custom_instrument_icon
    await page.getByRole("button", { name: "更换图标" }).first().click();
    await expect(page.getByTestId("app-toast")).toContainText("自定义图标");

    // Entry 3: New instrument form two-stage native icon picker
    await page.getByRole("button", { name: "新增季节新乐器" }).click();
    await page
      .getByPlaceholder("例如：二重奏大钢琴 / 新季节竖琴")
      .fill("星光手铃");
    await page.getByRole("button", { name: "选择本地图标" }).click();
    await expect(page.getByText("e2e_custom_bell.png")).toBeVisible();

    await page.getByRole("button", { name: "保存至乐器库" }).click();
    await expect(page.getByText("星光手铃")).toBeVisible();

    const ipcCounts = await page.evaluate(
      () =>
        (
          window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
        ).__MOCK_IPC_COUNTS__
    );
    expect(ipcCounts["pick_and_import_score_file"]).toBe(1);
    expect(ipcCounts["pick_and_save_custom_instrument_icon"]).toBe(1);
    expect(ipcCounts["pick_custom_instrument_icon_file"]).toBe(1);
    expect(ipcCounts["save_custom_instrument_icon"]).toBe(1);

    assertZeroErrors(errors);
  });

  test("E2E-15 (#77): song-aggregated library groups arrangements into one card and switches versions in Studio", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");

    // 1. Seed two separate projects: Demo + Native Imported
    await page.getByRole("button", { name: "加载 F 大调三轨演示曲" }).click();
    await expect(page.getByTestId("studio-project-title")).toHaveText(
      "SkyDuet F 大调三轨演示曲"
    );

    await page.locator("nav").getByRole("button", { name: "曲库" }).click();
    await page.getByRole("button", { name: "导入曲谱 / 工程" }).click();
    await expect(page.getByTestId("studio-project-title")).toHaveText(
      "管理员原生导入曲目"
    );

    await page.locator("nav").getByRole("button", { name: "曲库" }).click();
    await expect(page.getByRole("button", { name: "全部 (2)" })).toBeVisible();
    // Old solo/duet split filter tabs must no longer exist
    await expect(page.getByRole("button", { name: "留影合奏" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "公共独奏" })).toHaveCount(0);

    // 2. Group native_imported_1 into demo_f_major with arrangement label "音乐厅 60s"
    await page.getByTestId("library-arrange-meta-btn-native_imported_1").click();
    await page
      .getByTestId("library-arrange-label-input-native_imported_1")
      .fill("音乐厅 60s");
    await page
      .getByTestId("library-arrange-song-select-native_imported_1")
      .selectOption("demo_f_major");
    await page
      .getByTestId("library-arrange-meta-save-native_imported_1")
      .click();

    // 3. Library now aggregates into 1 Song card with 2 switchable versions
    await expect(page.getByRole("button", { name: "全部 (1)" })).toBeVisible();
    await expect(
      page.getByTestId("library-version-count-demo_f_major")
    ).toContainText("2 个版本");
    await expect(
      page.getByTestId("library-version-pill-native_imported_1")
    ).toContainText("音乐厅 60s");
    await expect(
      page.getByTestId("library-version-pill-demo_f_major")
    ).toContainText("默认编配");

    // 4. Open Studio and switch arrangement via Studio header version selector
    await page.getByRole("button", { name: "进入编配台" }).click();
    await expect(page.getByTestId("studio-arrangement-switcher")).toBeVisible();
    await page
      .getByTestId("studio-arrangement-select")
      .selectOption("demo_f_major");
    await expect(page.getByTestId("studio-arrangement-select")).toHaveValue(
      "demo_f_major"
    );

    assertZeroErrors(errors);
  });

  test("E2E-16 (#79): library refresh scans inbox with zero idle polling and settings developer toolbox exposes arranger context bridge", async ({
    page,
  }) => {
    const errors = attachZeroErrorGuards(page);
    await installMockTauriRuntime(page);

    await page.goto("/");
    const refreshBtn = page.getByTestId("library-refresh-btn");
    await expect(refreshBtn).toBeVisible();

    // Queue an external inbox project and trigger manual Library refresh
    await page.evaluate(() => {
      (
        window as unknown as {
          __MOCK_INBOX_QUEUE__?: Array<Record<string, unknown>>;
        }
      ).__MOCK_INBOX_QUEUE__ = [
        {
          id: "inbox_ruantang_v12",
          title: "软糖",
          songId: "song_ruantang",
          songTitle: "软糖",
          arrangementLabel: "动态合奏版",
          primaryInstruments: ["piano_standard", "violin_triumph"],
          sourceType: "midi",
          durationMs: 112000,
          trackCount: 2,
          bestKeyName: "Ab",
          favorite: false,
          updatedAtMs: Date.now(),
        },
      ];
    });

    await refreshBtn.click();
    await expect(page.getByTestId("app-toast")).toContainText("已自动入库 1 首");
    await expect(page.getByText("软糖")).toBeVisible();
    await expect(page.getByText("动态合奏版")).toBeVisible();

    // Failed inbox file triggers warning toast (inbox/failed/)
    await page.evaluate(() => {
      (
        window as unknown as { __MOCK_INBOX_FAILED__?: string[] }
      ).__MOCK_INBOX_FAILED__ = ["corrupted.skyduet"];
    });
    await refreshBtn.click();
    await expect(page.getByTestId("app-toast")).toContainText("inbox/failed/");

    // Error during manual scan recovers button spinner & surfaces error toast
    await page.evaluate(() => {
      (
        window as unknown as { __MOCK_INBOX_ERROR__?: string | null }
      ).__MOCK_INBOX_ERROR__ = "Simulated inbox read error";
    });
    await refreshBtn.click();
    await expect(page.getByTestId("app-toast")).toContainText(
      "Simulated inbox read error"
    );
    await expect(refreshBtn).toBeEnabled();
    await expect(refreshBtn.locator("svg.animate-spin")).toHaveCount(0);

    // Debounced window focus scan picks up newly delivered arrangement automatically
    await page.waitForTimeout(1600);
    await page.evaluate(() => {
      (
        window as unknown as {
          __MOCK_INBOX_QUEUE__?: Array<Record<string, unknown>>;
        }
      ).__MOCK_INBOX_QUEUE__ = [
        {
          id: "inbox_focus_song",
          title: "晨岛微光",
          songId: "song_isle_glow",
          songTitle: "晨岛微光",
          arrangementLabel: "钢琴独奏",
          primaryInstruments: ["piano_standard"],
          sourceType: "midi",
          durationMs: 65000,
          trackCount: 1,
          bestKeyName: "C",
          favorite: false,
          updatedAtMs: Date.now(),
        },
      ];
      window.dispatchEvent(new Event("focus"));
    });
    await expect(page.getByText("晨岛微光")).toBeVisible();

    // Normal mode hides developer arranger bridge (NG-4)
    await page.getByTestId("nav-settings-btn").click();
    await expect(page.getByTestId("developer-arranger-bridge")).toHaveCount(0);

    // Enable Developer Mode -> reveals arranger context paths, copy context, inventory refresh, and Skill guide
    await page.getByTestId("developer-mode-toggle").click();
    const bridgeCard = page.getByTestId("developer-arranger-bridge");
    await expect(bridgeCard).toBeVisible();
    await expect(bridgeCard).toContainText("inventory.json");
    await expect(bridgeCard).toContainText("inbox");

    await page.evaluate(() => {
      const store = { copied: "" };
      (window as unknown as { __MOCK_CLIPBOARD__?: { copied: string } }).__MOCK_CLIPBOARD__ = store;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (txt: string) => {
            store.copied = txt;
          },
        },
      });
    });
    await page.getByTestId("copy-arranger-context-btn").click();
    await expect(page.getByTestId("app-toast")).toContainText("编曲上下文路径");
    const copiedContext = await page.evaluate(
      () =>
        (window as unknown as { __MOCK_CLIPBOARD__?: { copied: string } })
          .__MOCK_CLIPBOARD__?.copied ?? ""
    );
    expect(copiedContext).toContain("inventory.json");
    expect(copiedContext).toContain("inbox");

    await page.getByTestId("refresh-inventory-btn").click();
    await expect(page.getByTestId("app-toast")).toContainText("inventory.json");

    await page.getByTestId("open-skill-guide-btn").click();
    const openExternalCount = await page.evaluate(
      () =>
        (
          window as unknown as { __MOCK_IPC_COUNTS__: Record<string, number> }
        ).__MOCK_IPC_COUNTS__["open_external_url"] ?? 0
    );
    expect(openExternalCount).toBeGreaterThanOrEqual(1);

    assertZeroErrors(errors);
  });
});
