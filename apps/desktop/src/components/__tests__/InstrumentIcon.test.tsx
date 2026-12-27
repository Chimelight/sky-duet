import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstrumentIcon } from "../InstrumentIcon";

const SAMPLE_PIANO = {
  id: "piano_standard",
  nameZh: "常规钢琴",
  nameEn: "Piano Keyboard",
  archetype: "melody_15key_nonsustain" as const,
  synthTimbre: "piano",
  iconAsset: "piano_standard.webp",
};

const SAMPLE_DRUM = {
  id: "drum_standard",
  nameZh: "常规手鼓",
  nameEn: "Drum",
  archetype: "unpitched_8key_percussion" as const,
  synthTimbre: "drum_kit",
  iconAsset: "drum_standard.webp",
};

describe("InstrumentIcon self-healing & cleanup (Issue #30)", () => {
  const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(
    document,
    "visibilityState"
  );

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    if (originalVisibilityDescriptor) {
      Object.defineProperty(
        document,
        "visibilityState",
        originalVisibilityDescriptor
      );
    } else {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("recovers from transient image load error via bounded backoff retry", () => {
    const { container } = render(<InstrumentIcon instrument={SAMPLE_PIANO} />);

    const img1 = container.querySelector("img");
    expect(img1).not.toBeNull();
    expect(img1).toHaveAttribute("src", "/instrument-icons/piano_standard.webp");

    // First transient error -> temporarily shows fallback SVG
    fireEvent.error(img1!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();

    // After 400ms backoff -> remounts <img> for retry #1
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const img2 = container.querySelector("img");
    expect(img2).not.toBeNull();
    expect(img2).not.toBe(img1);

    // Succeeds on retry #1 -> stays rendered with no pending timers
    fireEvent.load(img2!);
    expect(container.querySelector("img")).toBe(img2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers on visibilitychange after exhausting 2 auto-retries", () => {
    const { container } = render(<InstrumentIcon instrument={SAMPLE_PIANO} />);

    // Attempt 0 fails -> wait 400ms -> Attempt 1 fails -> wait 1200ms -> Attempt 2 fails
    fireEvent.error(container.querySelector("img")!);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    fireEvent.error(container.querySelector("img")!);
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    fireEvent.error(container.querySelector("img")!);

    // Exhausted retries: stays on fallback SVG with no further scheduled timers
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    // Window becomes visible again -> resets failure state and retries image
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const recoveredImg = container.querySelector("img");
    expect(recoveredImg).not.toBeNull();
    fireEvent.load(recoveredImg!);
    expect(container.querySelector("img")).toBe(recoveredImg);
  });

  it("resets error state cleanly when switching instruments and leaks zero listeners or timers on unmount", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    const { container, rerender, unmount } = render(
      <InstrumentIcon instrument={SAMPLE_PIANO} />
    );

    // Healthy icon attaches 0 visibilitychange listeners
    const initialVisAdds = addSpy.mock.calls.filter(
      ([ev]) => ev === "visibilitychange"
    ).length;
    expect(initialVisAdds).toBe(0);

    // Trigger failure -> schedules retry timer and attaches visibilitychange listener
    fireEvent.error(container.querySelector("img")!);
    expect(vi.getTimerCount()).toBe(1);
    const degradedVisAdds = addSpy.mock.calls.filter(
      ([ev]) => ev === "visibilitychange"
    ).length;
    expect(degradedVisAdds).toBe(1);

    // Switching to another instrument clears old failed state immediately
    rerender(<InstrumentIcon instrument={SAMPLE_DRUM} />);
    const drumImg = container.querySelector("img");
    expect(drumImg).not.toBeNull();
    expect(drumImg).toHaveAttribute("src", "/instrument-icons/drum_standard.webp");

    // Trigger failure again, then unmount before timer fires
    fireEvent.error(drumImg!);
    expect(vi.getTimerCount()).toBe(1);

    unmount();

    // All pending timers and visibilitychange listeners must be cleaned up
    expect(vi.getTimerCount()).toBe(0);
    const totalVisAdds = addSpy.mock.calls.filter(
      ([ev]) => ev === "visibilitychange"
    ).length;
    const totalVisRemoves = removeSpy.mock.calls.filter(
      ([ev]) => ev === "visibilitychange"
    ).length;
    expect(totalVisRemoves).toBe(totalVisAdds);
  });

  it("prioritizes customIconUrl, falls back on error, retries with backoff, and recovers on visible visibilitychange only", () => {
    const customUrl = "data:image/png;base64,iVBORw0KGgo=";
    const { container } = render(
      <InstrumentIcon instrument={SAMPLE_PIANO} customIconUrl={customUrl} />
    );

    const customImg1 = container.querySelector("img");
    expect(customImg1).toHaveAttribute("src", customUrl);
    expect(customImg1).toHaveAttribute("alt", "Piano Keyboard");

    // Successful load resets retry counter
    fireEvent.load(customImg1!);

    // First custom icon error -> falls back to built-in iconAsset while scheduling 400ms custom retry
    fireEvent.error(customImg1!);
    expect(container.querySelector("img")).toHaveAttribute(
      "src",
      "/instrument-icons/piano_standard.webp"
    );

    // Retry #1 after 400ms
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const customImg2 = container.querySelector("img");
    expect(customImg2).toHaveAttribute("src", customUrl);
    fireEvent.error(customImg2!);

    // Retry #2 after 1200ms
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    const customImg3 = container.querySelector("img");
    expect(customImg3).toHaveAttribute("src", customUrl);
    fireEvent.error(customImg3!);

    // Exhausted retries -> stays on built-in iconAsset, 0 pending timers
    expect(vi.getTimerCount()).toBe(0);
    expect(container.querySelector("img")).toHaveAttribute(
      "src",
      "/instrument-icons/piano_standard.webp"
    );

    // Hidden visibilitychange must NOT trigger recovery
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.querySelector("img")).toHaveAttribute(
      "src",
      "/instrument-icons/piano_standard.webp"
    );

    // Visible visibilitychange resets customFailed and retries customIconUrl
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const recoveredCustomImg = container.querySelector("img");
    expect(recoveredCustomImg).toHaveAttribute("src", customUrl);
    fireEvent.load(recoveredCustomImg!);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renders category-specific SVG fallback glyphs and size classes when no icon asset is available", () => {
    const fallbackCases = [
      {
        label: "null instrument (keyboard)",
        instrument: null,
        size: "xs" as const,
        expectedClass: "h-5",
      },
      {
        label: "drum",
        instrument: {
          id: "drum_custom",
          nameZh: "自定义鼓",
          nameEn: "",
          archetype: "unpitched_8key_percussion" as const,
          synthTimbre: "drum",
        },
        size: "sm" as const,
        expectedClass: "h-7",
      },
      {
        label: "handpan",
        instrument: {
          id: "handpan_steel",
          nameZh: "钢鼓",
          nameEn: "Handpan",
          archetype: "pitched_8key" as const,
          synthTimbre: "handpan",
        },
        size: "md" as const,
        expectedClass: "h-9",
      },
      {
        label: "bowed",
        instrument: {
          id: "violin_solo",
          nameZh: "小提琴",
          nameEn: "Violin",
          archetype: "melody_15key_sustain" as const,
          synthTimbre: "bowed_string",
        },
        size: "lg" as const,
        expectedClass: "h-11",
      },
      {
        label: "wind",
        instrument: {
          id: "flute_bamboo",
          nameZh: "竹笛",
          nameEn: "Flute",
          archetype: "melody_15key_sustain" as const,
          synthTimbre: "flute",
        },
        size: "md" as const,
        expectedClass: "h-9",
      },
      {
        label: "plucked",
        instrument: {
          id: "harp_angel",
          nameZh: "竖琴",
          nameEn: "Harp",
          archetype: "melody_15key_nonsustain" as const,
          synthTimbre: "plucked_harp",
        },
        size: "md" as const,
        expectedClass: "h-9",
      },
      {
        label: "keyboard",
        instrument: {
          id: "piano_grand",
          nameZh: "大钢琴",
          nameEn: "Grand Piano",
          archetype: "melody_15key_nonsustain" as const,
          synthTimbre: "piano",
        },
        size: "md" as const,
        expectedClass: "h-9",
      },
    ];

    const seenSvgs = new Set<string>();
    for (const tc of fallbackCases) {
      const { container, unmount } = render(
        <InstrumentIcon
          instrument={tc.instrument}
          size={tc.size}
          className="custom-extra-class"
        />
      );
      expect(container.querySelector("img")).toBeNull();
      const svg = container.querySelector("svg");
      expect(svg, `missing fallback svg for ${tc.label}`).not.toBeNull();
      seenSvgs.add(svg!.innerHTML);
      const wrapper = container.firstElementChild;
      expect(wrapper).toHaveClass(tc.expectedClass);
      expect(wrapper).toHaveClass("custom-extra-class");
      unmount();
    }
    // 6 distinct fallback categories (null and piano_grand share keyboard)
    expect(seenSvgs.size).toBe(6);

    // Verify alt falls back to nameZh when nameEn is empty
    const { container } = render(
      <InstrumentIcon
        instrument={{
          id: "zh_only_inst",
          nameZh: "仅中文乐器",
          nameEn: "",
          archetype: "melody_15key_nonsustain",
          synthTimbre: "piano",
          iconAsset: "piano_standard.webp",
        }}
      />
    );
    expect(container.querySelector("img")).toHaveAttribute("alt", "仅中文乐器");
  });
});
