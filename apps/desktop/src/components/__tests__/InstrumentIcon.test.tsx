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
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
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
});
