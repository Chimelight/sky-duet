import type { PlaybackSnapshot } from "../types";

export function isPlaybackSnapshotEqual(
  a: PlaybackSnapshot,
  b: PlaybackSnapshot
): boolean {
  if (a === b) return true;
  if (
    a.state !== b.state ||
    a.trackName !== b.trackName ||
    a.instrumentName !== b.instrumentName ||
    a.currentMs !== b.currentMs ||
    a.totalMs !== b.totalMs ||
    a.speed !== b.speed ||
    a.statusMessage !== b.statusMessage ||
    a.activeKeys.length !== b.activeKeys.length
  ) {
    return false;
  }
  for (let i = 0; i < a.activeKeys.length; i += 1) {
    if (a.activeKeys[i] !== b.activeKeys[i]) {
      return false;
    }
  }
  return true;
}
