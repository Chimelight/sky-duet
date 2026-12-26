import React, { useEffect, useState } from "react";
import type { InstrumentProfile } from "../types";

export type InstrumentIconSize = "xs" | "sm" | "md" | "lg";

export interface InstrumentIconProps {
  instrument?: Pick<
    InstrumentProfile,
    "id" | "nameZh" | "nameEn" | "archetype" | "synthTimbre" | "iconAsset"
  > | null;
  customIconUrl?: string | null;
  size?: InstrumentIconSize;
  className?: string;
}

type FallbackCategory =
  | "drum"
  | "handpan"
  | "bowed"
  | "wind"
  | "plucked"
  | "keyboard";

const SIZE_CLASSES: Record<InstrumentIconSize, string> = {
  xs: "h-5 w-5 rounded p-0.5",
  sm: "h-7 w-7 rounded-md p-1",
  md: "h-9 w-9 rounded-lg p-1.5",
  lg: "h-11 w-11 rounded-xl p-1.5",
};

function resolveFallbackCategory(
  instrument?: InstrumentIconProps["instrument"]
): FallbackCategory {
  if (!instrument) return "keyboard";
  const timbre = (instrument.synthTimbre || "").toLowerCase();
  const id = (instrument.id || "").toLowerCase();

  if (
    instrument.archetype === "unpitched_8key_percussion" ||
    timbre.includes("drum") ||
    id.includes("drum")
  ) {
    return "drum";
  }

  if (
    instrument.archetype === "pitched_8key" ||
    timbre.includes("handpan") ||
    timbre.includes("bell") ||
    id.includes("handpan") ||
    id.includes("bell") ||
    id.includes("kalimba") ||
    id.includes("xylophone")
  ) {
    return "handpan";
  }

  if (
    timbre.includes("bowed") ||
    id.includes("violin") ||
    id.includes("cello")
  ) {
    return "bowed";
  }

  if (
    timbre.includes("flute") ||
    timbre.includes("reed") ||
    timbre.includes("brass") ||
    timbre.includes("vocal") ||
    id.includes("flute") ||
    id.includes("sax") ||
    id.includes("horn") ||
    id.includes("ocarina") ||
    id.includes("oboe") ||
    id.includes("harmonica")
  ) {
    return "wind";
  }

  if (
    timbre.includes("plucked") ||
    timbre.includes("guitar") ||
    timbre.includes("bass") ||
    id.includes("harp") ||
    id.includes("guitar") ||
    id.includes("lute") ||
    id.includes("ukulele") ||
    id.includes("contrabass")
  ) {
    return "plucked";
  }

  return "keyboard";
}

const FallbackGlyph: React.FC<{ category: FallbackCategory }> = ({
  category,
}) => {
  switch (category) {
    case "drum":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-full w-full"
          aria-hidden="true"
        >
          <ellipse cx="12" cy="9" rx="7.5" ry="3.2" />
          <path d="M4.5 9v6.2c0 1.8 3.4 3.3 7.5 3.3s7.5-1.5 7.5-3.3V9" />
          <path d="M8.5 11.8v6.2M15.5 11.8v6.2" />
          <path d="M6.5 4.2l4.8 3.3M17.5 4.2l-4.8 3.3" />
        </svg>
      );
    case "handpan":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-full w-full"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="2.3" />
          <circle cx="12" cy="6.6" r="1" fill="currentColor" stroke="none" />
          <circle cx="16.7" cy="9.3" r="1" fill="currentColor" stroke="none" />
          <circle cx="16.7" cy="14.7" r="1" fill="currentColor" stroke="none" />
          <circle cx="12" cy="17.4" r="1" fill="currentColor" stroke="none" />
          <circle cx="7.3" cy="14.7" r="1" fill="currentColor" stroke="none" />
          <circle cx="7.3" cy="9.3" r="1" fill="currentColor" stroke="none" />
        </svg>
      );
    case "bowed":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-full w-full"
          aria-hidden="true"
        >
          <path d="M15.8 4.2l4 4" />
          <path d="M17.8 6.2l-3.6 3.6" />
          <path d="M12.5 8.5c-1.8-.9-3.9-.2-4.6 1.6-.4 1-.2 2 .3 2.8-.9.8-1.5 2-1.1 3.3.5 1.8 2.4 3 4.3 2.7 1.3-.2 2.4-.9 3-1.9.8.4 1.8.4 2.7-.2 1.6-1 2.1-3.1 1-4.7-.7-1-1.7-1.6-2.8-1.7-.7-.8-1.7-1.4-2.8-1.9z" />
          <path d="M5 19L19 5" strokeWidth="1.4" strokeOpacity="0.85" />
        </svg>
      );
    case "wind":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-full w-full"
          aria-hidden="true"
        >
          <path d="M4.5 17.5L17.5 4.5l2 2L6.5 19.5z" />
          <circle cx="10.2" cy="13.8" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="12.5" cy="11.5" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="14.8" cy="9.2" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );
    case "plucked":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-full w-full"
          aria-hidden="true"
        >
          <path d="M6.5 19.5V5.5c4.5 0 7.5 1.8 11 4.5-1.5 4-4.5 7.5-11 9.5z" />
          <path d="M9.5 6.4v11.6M12.5 7.6v8.8M15.2 9.1v5.2" strokeWidth="1.35" />
        </svg>
      );
    case "keyboard":
    default:
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-full w-full"
          aria-hidden="true"
        >
          <rect x="3.5" y="5.5" width="17" height="13" rx="2" />
          <path d="M7.75 5.5v13M12 5.5v13M16.25 5.5v13" strokeWidth="1.3" />
          <path
            d="M6.8 5.5h1.9v6.8H6.8zM11.05 5.5h1.9v6.8h-1.9zM15.3 5.5h1.9v6.8h-1.9z"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );
  }
};

const RETRY_DELAYS_MS = [400, 1200] as const;

export const InstrumentIcon: React.FC<InstrumentIconProps> = ({
  instrument,
  customIconUrl,
  size = "md",
  className = "",
}) => {
  const [customFailed, setCustomFailed] = useState(false);
  const [customRetriesUsed, setCustomRetriesUsed] = useState(0);
  const [customRetry, setCustomRetry] = useState(0);

  const [assetFailed, setAssetFailed] = useState(false);
  const [assetRetriesUsed, setAssetRetriesUsed] = useState(0);
  const [assetRetry, setAssetRetry] = useState(0);

  const instrumentId = instrument?.id ?? "";
  const iconAsset = instrument?.iconAsset ?? null;

  useEffect(() => {
    setCustomFailed(false);
    setCustomRetriesUsed(0);
    setCustomRetry(0);
    setAssetFailed(false);
    setAssetRetriesUsed(0);
    setAssetRetry(0);
  }, [instrumentId, iconAsset, customIconUrl]);

  const showCustom = Boolean(customIconUrl && !customFailed);
  const showBuiltInAsset = Boolean(!showCustom && iconAsset && !assetFailed);

  // Bounded backoff auto-retry for transient custom icon failures
  useEffect(() => {
    if (
      !customFailed ||
      !customIconUrl ||
      customRetriesUsed >= RETRY_DELAYS_MS.length
    ) {
      return;
    }
    const delay = RETRY_DELAYS_MS[customRetriesUsed];
    const timerId = window.setTimeout(() => {
      setCustomRetriesUsed((n) => n + 1);
      setCustomRetry((n) => n + 1);
      setCustomFailed(false);
    }, delay);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [customFailed, customIconUrl, customRetriesUsed]);

  // Bounded backoff auto-retry for transient built-in asset failures
  useEffect(() => {
    if (
      !assetFailed ||
      !iconAsset ||
      showCustom ||
      assetRetriesUsed >= RETRY_DELAYS_MS.length
    ) {
      return;
    }
    const delay = RETRY_DELAYS_MS[assetRetriesUsed];
    const timerId = window.setTimeout(() => {
      setAssetRetriesUsed((n) => n + 1);
      setAssetRetry((n) => n + 1);
      setAssetFailed(false);
    }, delay);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [assetFailed, iconAsset, showCustom, assetRetriesUsed]);

  // Only subscribe to visibilitychange while degraded, so healthy icons attach 0 listeners
  const isDegraded = Boolean(
    (customIconUrl && customFailed) || (!showCustom && iconAsset && assetFailed)
  );

  useEffect(() => {
    if (!isDegraded || typeof document === "undefined") return;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (customIconUrl && customFailed) {
        setCustomRetriesUsed(0);
        setCustomRetry((n) => n + 1);
        setCustomFailed(false);
      }
      if (iconAsset && assetFailed) {
        setAssetRetriesUsed(0);
        setAssetRetry((n) => n + 1);
        setAssetFailed(false);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isDegraded, customIconUrl, customFailed, iconAsset, assetFailed]);

  const altText = instrument?.nameEn || instrument?.nameZh || "";
  const fallbackCategory = resolveFallbackCategory(instrument);

  return (
    <span
      className={`shrink-0 inline-flex items-center justify-center overflow-hidden select-none bg-slate-900/90 text-slate-50 ring-1 ring-slate-950/15 shadow-xs dark:bg-slate-800/95 dark:text-slate-100 dark:ring-white/15 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] ${SIZE_CLASSES[size]} ${className}`}
    >
      {showCustom && customIconUrl ? (
        <img
          key={`custom:${customIconUrl}:${customRetry}`}
          src={customIconUrl}
          alt={altText}
          draggable={false}
          onLoad={() => setCustomRetriesUsed(0)}
          onError={() => setCustomFailed(true)}
          className="h-full w-full object-contain pointer-events-none"
        />
      ) : showBuiltInAsset && iconAsset ? (
        <img
          key={`asset:${iconAsset}:${assetRetry}`}
          src={`/instrument-icons/${iconAsset}`}
          alt={altText}
          draggable={false}
          onLoad={() => setAssetRetriesUsed(0)}
          onError={() => setAssetFailed(true)}
          className="h-full w-full object-contain pointer-events-none"
        />
      ) : (
        <FallbackGlyph category={fallbackCategory} />
      )}
    </span>
  );
};
