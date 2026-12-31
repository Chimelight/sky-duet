import type {
  OverlayBannerEvent,
  PlaybackSnapshot,
  PlaybackState,
  SamplerProgressEvent,
} from "../types";
import type { SupportedLang, TranslationKey } from "./i18n";

export type TranslateFn = (
  key: TranslationKey,
  vars?: Record<string, string | number>
) => string;

const CJK_RE = /[\u4e00-\u9fff]/;

export function containsCjk(value: string): boolean {
  return CJK_RE.test(value);
}

function isStringRecordEqual(
  a?: Record<string, string>,
  b?: Record<string, string>
): boolean {
  if (a === b) return true;
  const aKeys = a ? Object.keys(a) : [];
  const bKeys = b ? Object.keys(b) : [];
  if (aKeys.length !== bKeys.length) return false;
  if (aKeys.length === 0) return true;
  if (!a || !b) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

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
    (a.statusCode ?? undefined) !== (b.statusCode ?? undefined) ||
    !isStringRecordEqual(a.statusParams, b.statusParams) ||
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

export function formatPlaybackStateLabel(
  state: PlaybackState,
  t: TranslateFn
): string {
  switch (state) {
    case "playing":
      return t("overlay.status.playing");
    case "armed":
      return t("overlay.status.armed");
    case "paused":
      return t("overlay.status.paused");
    case "calibrating":
      return t("overlay.status.calibrating");
    default:
      return t("overlay.status.idle");
  }
}

export const KNOWN_OVERLAY_STATUS_CODES = [
  "idle",
  "playing",
  "paused",
  "calibrating",
  "armed_waiting",
  "armed_cancelled",
  "armed_timeout",
  "armed_timeout_octave_mismatch",
  "armed_stream_failed",
  "playback_finished",
  "emergency_stopped",
  "key_test_countdown",
  "key_test_pressing",
  "key_test_cancelled",
  "key_test_stopped",
  "key_test_completed",
] as const;

export const KNOWN_OVERLAY_BANNER_CODES = [
  "focus_target_failed",
  "key_test_cancelled",
  "key_test_stopped",
  "key_test_completed",
  "calibrate_audio_capture_failed",
  "calibrate_silent_audio",
  "calibrate_noisy_audio",
  "calibrate_success",
  "sampler_cancelled",
  "sampler_failed",
  "sampler_save_failed",
  "sampler_completed",
  "armed_stream_failed",
  "armed_anchor_unpitched",
  "armed_anchor_invalid_pitch",
  "armed_timeout_octave_mismatch",
  "overlay_recovered",
] as const;

function resolveLocalizedInstrumentParam(
  params: Record<string, string> | undefined,
  t: TranslateFn,
  lang: SupportedLang
): string {
  if (lang === "en-US") {
    if (params?.instrumentEn && !containsCjk(params.instrumentEn)) {
      return params.instrumentEn;
    }
    if (params?.instrument && !containsCjk(params.instrument)) {
      return params.instrument;
    }
    return t("overlay.unknownInstrument");
  }
  return params?.instrument || t("overlay.unknownInstrument");
}

function canShowRawErrorDetail(
  detail: string | undefined,
  lang: SupportedLang
): detail is string {
  if (!detail || !detail.trim()) return false;
  return lang === "zh-CN" || !containsCjk(detail);
}

export function formatPlaybackSnapshotStatus(
  snapshot: PlaybackSnapshot,
  t: TranslateFn,
  lang: SupportedLang
): string {
  const params = snapshot.statusParams;
  switch (snapshot.statusCode) {
    case "idle":
      return t("overlay.status.idle");
    case "playing":
      return t("overlay.status.playing");
    case "paused":
      return t("overlay.status.paused");
    case "calibrating":
      return t("overlay.status.calibrating");
    case "armed_waiting":
      return t("overlay.status.armedWaiting");
    case "armed_cancelled":
      return t("overlay.status.armedCancelled");
    case "armed_timeout":
      return t("overlay.status.armedTimeout");
    case "armed_timeout_octave_mismatch":
      return t("overlay.status.armedTimeoutOctaveMismatch", {
        delta: params?.delta ?? "+1",
        detectedHz: params?.detectedHz ?? "0",
        targetHz: params?.targetHz ?? "0",
      });
    case "armed_stream_failed":
      return canShowRawErrorDetail(params?.error, lang)
        ? t("overlay.status.armedStreamFailed", { error: params.error })
        : t("overlay.status.armedStreamFailedGeneric");
    case "playback_finished":
      return t("overlay.status.playbackFinished");
    case "emergency_stopped":
      return t("overlay.status.emergencyStopped");
    case "key_test_countdown":
      return t("overlay.status.keyTestCountdown", {
        seconds: params?.seconds ?? "1",
      });
    case "key_test_pressing":
      return t("overlay.status.keyTestPressing", {
        current: params?.current ?? "1",
        total: params?.total ?? "15",
        key: params?.key ?? "",
      });
    case "key_test_cancelled":
      return t("overlay.status.keyTestCancelled");
    case "key_test_stopped":
      return t("overlay.status.keyTestStopped");
    case "key_test_completed":
      return t("overlay.status.keyTestCompleted", {
        keyCount: params?.keyCount ?? "15",
      });
    default: {
      if (
        snapshot.statusMessage &&
        (lang === "zh-CN" || !containsCjk(snapshot.statusMessage))
      ) {
        return snapshot.statusMessage;
      }
      return formatPlaybackStateLabel(snapshot.state, t);
    }
  }
}

export function formatOverlayBanner(
  payload: OverlayBannerEvent,
  t: TranslateFn,
  lang: SupportedLang
): string {
  const params = payload.params;
  switch (payload.code) {
    case "focus_target_failed":
      return t("overlay.banner.focusTargetFailed", {
        process: params?.process ?? "Sky.exe",
      });
    case "key_test_cancelled":
      return t("overlay.status.keyTestCancelled");
    case "key_test_stopped":
      return t("overlay.status.keyTestStopped");
    case "key_test_completed":
      return t("overlay.status.keyTestCompleted", {
        keyCount: params?.keyCount ?? "15",
      });
    case "calibrate_audio_capture_failed":
      return canShowRawErrorDetail(params?.error, lang)
        ? t("overlay.banner.calibrateAudioCaptureFailed", {
            error: params.error,
          })
        : t("overlay.banner.calibrateAudioCaptureFailedGeneric");
    case "calibrate_silent_audio":
      return t("overlay.banner.calibrateSilentAudio", {
        peak: params?.peak ?? "0.0000",
      });
    case "calibrate_noisy_audio":
      return t("overlay.banner.calibrateNoisyAudio", {
        confidence: params?.confidence ?? "0",
      });
    case "calibrate_success":
      return t("overlay.banner.calibrateSuccess", {
        key: params?.key ?? "C",
        octave: params?.octave ?? "4",
        hz: params?.hz ?? "0.0",
        confidence: params?.confidence ?? "0",
      });
    case "sampler_cancelled":
      return t("overlay.banner.samplerCancelled");
    case "sampler_failed":
      return canShowRawErrorDetail(params?.error, lang)
        ? t("overlay.banner.samplerFailed", { error: params.error })
        : t("overlay.banner.samplerFailedGeneric");
    case "sampler_save_failed":
      return canShowRawErrorDetail(params?.error, lang)
        ? t("overlay.banner.samplerSaveFailed", { error: params.error })
        : t("overlay.banner.samplerSaveFailedGeneric");
    case "sampler_completed":
      return t("overlay.banner.samplerCompleted", {
        keyCount: params?.keyCount ?? "15",
        sampleRate: params?.sampleRate ?? "48000",
        sustain:
          params?.sustain === "true"
            ? t("overlay.banner.sustainYes")
            : t("overlay.banner.sustainNo"),
      });
    case "armed_stream_failed":
      return canShowRawErrorDetail(params?.error, lang)
        ? t("overlay.status.armedStreamFailed", { error: params.error })
        : t("overlay.status.armedStreamFailedGeneric");
    case "armed_anchor_unpitched":
      return t("overlay.banner.armedAnchorUnpitched", {
        instrument: resolveLocalizedInstrumentParam(params, t, lang),
      });
    case "armed_anchor_invalid_pitch":
      return t("overlay.banner.armedAnchorInvalidPitch", {
        instrument: resolveLocalizedInstrumentParam(params, t, lang),
      });
    case "armed_timeout_octave_mismatch":
      return t("overlay.status.armedTimeoutOctaveMismatch", {
        delta: params?.delta ?? "+1",
        detectedHz: params?.detectedHz ?? "0",
        targetHz: params?.targetHz ?? "0",
      });
    case "overlay_recovered":
      return t("overlay.banner.overlayRecovered");
    default: {
      if (payload.text && (lang === "zh-CN" || !containsCjk(payload.text))) {
        return payload.text;
      }
      return t("overlay.banner.fallbackNotice");
    }
  }
}

export function formatSamplerProgress(
  progress: SamplerProgressEvent,
  t: TranslateFn
): string {
  switch (progress.phase) {
    case "probing":
      return t("overlay.samplerPhase.probing");
    case "done":
    case "completed":
      return t("overlay.samplerPhase.done", { total: progress.totalKeys });
    case "error":
      return t("overlay.samplerPhase.error");
    default:
      return t("overlay.samplerProgress", {
        current: progress.currentKey,
        total: progress.totalKeys,
      });
  }
}
