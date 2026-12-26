import { describe, expect, it } from "vitest";
import type { PlaybackSnapshot } from "../../types";
import { isPlaybackSnapshotEqual } from "../playbackSnapshot";

function makeSnapshot(
  overrides?: Partial<PlaybackSnapshot>
): PlaybackSnapshot {
  return {
    state: "idle",
    trackName: "Lead Piano",
    instrumentName: "Piano",
    currentMs: 1200,
    totalMs: 30000,
    speed: 1.0,
    activeKeys: [0, 4, 7],
    statusMessage: "Ready",
    ...overrides,
  };
}

describe("isPlaybackSnapshotEqual", () => {
  it("returns true for the same reference or deeply equal snapshots", () => {
    const base = makeSnapshot();
    const clone = makeSnapshot({ activeKeys: [0, 4, 7] });

    expect(isPlaybackSnapshotEqual(base, base)).toBe(true);
    expect(isPlaybackSnapshotEqual(base, clone)).toBe(true);
    expect(
      isPlaybackSnapshotEqual(
        makeSnapshot({ activeKeys: [] }),
        makeSnapshot({ activeKeys: [] })
      )
    ).toBe(true);
  });

  it("detects differences in every scalar field", () => {
    const base = makeSnapshot();

    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ state: "playing" }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ trackName: "Harmony" }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ instrumentName: "Harp" }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ currentMs: 1201 }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ totalMs: 31000 }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ speed: 1.25 }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ statusMessage: "Playing" }))
    ).toBe(false);
  });

  it("detects activeKeys length, element value, and order differences", () => {
    const base = makeSnapshot({ activeKeys: [0, 4, 7] });

    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [0, 4] }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [0, 4, 7, 11] }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [0, 4, 8] }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [4, 0, 7] }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [] }))
    ).toBe(false);
  });
});
