import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import {
  ReleaseNotesView,
  selectLocalizedReleaseNotes,
  shouldShowReleaseNotesFallbackNotice,
} from "../ReleaseNotesView";
import { SettingsPage } from "../SettingsPage";
import { makeMockSettings } from "./testFixtures";

describe("ReleaseNotesView (V3)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders markdown blocks and allowed repo commit buttons while neutralizing javascript:, non-whitelisted URLs, and raw HTML", () => {
    const onOpenExternalUrl = vi.fn();
    const markdown = [
      "## v0.2.0 更新日志",
      "### 核心修复",
      "- **多轨试听**：支持 `seek()` 与无级倍速，见提交 [`7470003`](https://github.com/Chimelight/sky-duet/commit/7470003)",
      "- 恶意协议测试：[click-xss](javascript:alert(1))",
      "- 第三方非白名单链接：[evil](https://evil.example.com)",
      "- 原始 HTML 注入：<img onerror=alert(1)> 与 <script>alert(1)</script>",
      "1. 第一步验证",
      "> 引用说明",
    ].join("\n");

    const { container } = render(
      <ReleaseNotesView
        content={markdown}
        emptyText="暂无更新日志"
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );

    // Headings, lists, quote, bold & inline code render properly
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent(
      "v0.2.0 更新日志"
    );
    expect(screen.getByRole("heading", { level: 4 })).toHaveTextContent(
      "核心修复"
    );
    expect(container.querySelector("ul")).not.toBeNull();
    expect(container.querySelector("ol")).not.toBeNull();
    expect(container.querySelector("blockquote")).not.toBeNull();
    expect(container.querySelector("strong")).toHaveTextContent("多轨试听");
    expect(
      Array.from(container.querySelectorAll("code")).map((el) => el.textContent)
    ).toEqual(expect.arrayContaining(["seek()", "7470003"]));

    // Zero raw <a> links anywhere
    expect(container.querySelectorAll("a")).toHaveLength(0);

    // Exactly ONE clickable button: the whitelisted GitHub repo commit link
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("7470003");
    expect(buttons[0]).toHaveAttribute(
      "title",
      "https://github.com/Chimelight/sky-duet/commit/7470003"
    );

    fireEvent.click(buttons[0]);
    expect(onOpenExternalUrl).toHaveBeenCalledTimes(1);
    expect(onOpenExternalUrl).toHaveBeenCalledWith(
      "https://github.com/Chimelight/sky-duet/commit/7470003"
    );

    // Non-whitelisted URL & javascript: link are NOT rendered as buttons or anchors
    const evilText = screen.getByText("evil");
    expect(evilText.tagName.toLowerCase()).toBe("span");
    fireEvent.click(evilText);
    expect(onOpenExternalUrl).toHaveBeenCalledTimes(1);

    expect(
      screen.getByText(/\[click-xss\]\(javascript:alert\(1\)\)/)
    ).toBeInTheDocument();

    // Raw HTML tags are NOT injected into DOM
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByText(/<img onerror=alert\(1\)>/)).toBeInTheDocument();
  });

  it("renders emptyText when content is blank", () => {
    const onOpenExternalUrl = vi.fn();
    render(
      <ReleaseNotesView
        content={"   \n  "}
        emptyText="暂无更新说明"
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );

    expect(screen.getByText("暂无更新说明")).toBeInTheDocument();
    expect(onOpenExternalUrl).not.toHaveBeenCalled();
  });

  it("switches immediately between zh-CN and en-US sections without leaking HTML comment markers (#85)", () => {
    const onOpenExternalUrl = vi.fn();
    const bilingual = [
      "<!-- release notes header comment -->",
      "<!-- lang:zh-CN -->",
      "## v0.3.0-alpha.5 更新说明",
      "### 新增功能",
      "- 支持更新日志随界面语言实时切换",
      "<!-- /lang:zh-CN -->",
      "",
      "<!-- lang:en-US -->",
      "## v0.3.0-alpha.5 Release Notes",
      "### Features",
      "- Release notes now switch immediately with UI language",
      "<!-- /lang:en-US -->",
    ].join("\r\n");

    const { container, rerender } = render(
      <ReleaseNotesView
        content={bilingual}
        emptyText="暂无更新说明"
        lang="zh-CN"
        fallbackNotice="该版本未提供中文更新说明，以下展示原始版本日志。"
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );

    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent(
      "v0.3.0-alpha.5 更新说明"
    );
    expect(
      screen.getByText("支持更新日志随界面语言实时切换")
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Release notes now switch immediately with UI language")
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("release-notes-fallback-notice")
    ).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("lang:zh-CN");
    expect(container.textContent).not.toContain("<!--");

    // Switching UI language to en-US immediately re-renders the English section
    rerender(
      <ReleaseNotesView
        content={bilingual}
        emptyText="No release notes."
        lang="en-US"
        fallbackNotice="English release notes are not available for this version; showing original notes."
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );

    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent(
      "v0.3.0-alpha.5 Release Notes"
    );
    expect(
      screen.getByText("Release notes now switch immediately with UI language")
    ).toBeInTheDocument();
    expect(
      screen.queryByText("支持更新日志随界面语言实时切换")
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("release-notes-fallback-notice")
    ).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("lang:en-US");
  });

  it("falls back smoothly with a gentle notice when one bilingual section is missing (#85)", () => {
    const onOpenExternalUrl = vi.fn();
    const enOnlyTagged = [
      "<!-- lang:zh-CN -->",
      "   ",
      "<!-- /lang:zh-CN -->",
      "<!-- lang:en-US -->",
      "### Features",
      "- English-only section body",
      "<!-- /lang:en-US -->",
    ].join("\n");

    const { rerender } = render(
      <ReleaseNotesView
        content={enOnlyTagged}
        emptyText="暂无更新说明"
        lang="zh-CN"
        fallbackNotice="该版本未提供中文更新说明，以下展示原始版本日志。"
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );

    expect(
      screen.getByTestId("release-notes-fallback-notice")
    ).toHaveTextContent("该版本未提供中文更新说明");
    expect(screen.getByRole("heading", { level: 4 })).toHaveTextContent(
      "新增功能"
    );
    expect(screen.getByText("English-only section body")).toBeInTheDocument();

    // When target matches the present en-US section, fallback notice disappears
    rerender(
      <ReleaseNotesView
        content={enOnlyTagged}
        emptyText="No release notes."
        lang="en-US"
        fallbackNotice="English release notes are not available."
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );
    expect(
      screen.queryByTestId("release-notes-fallback-notice")
    ).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 4 })).toHaveTextContent(
      "Features"
    );
  });

  it("localizes all 8 standard git-cliff headings in zh-CN and preserves them in en-US for legacy releases (#85)", () => {
    const onOpenExternalUrl = vi.fn();
    const legacyCliff = [
      "## [0.3.0-alpha.4] - 2026-12-30",
      "---",
      "### Features",
      "- Add calibration guide",
      "### Bug Fixes",
      "- Fix overlay focus",
      "### Performance",
      "- Reduce idle polling",
      "### Refactor",
      "- Clean module boundaries",
      "### Documentation",
      "- Update README",
      "### Testing",
      "- Add E2E gate",
      "### CI / Build",
      "- Enable release workflow",
      "### Miscellaneous",
      "- Bump lockfile",
      "#### Minor Note",
      "Plain paragraph before comment",
      "<!--",
      "multi-line internal note",
      "-->",
      "Plain paragraph after comment",
    ].join("\n");

    const { container, rerender } = render(
      <ReleaseNotesView
        content={legacyCliff}
        emptyText="暂无更新说明"
        lang="zh-CN"
        fallbackNotice="该版本未提供中文更新说明，以下展示原始版本日志。"
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );

    const zhH4s = Array.from(container.querySelectorAll("h4")).map(
      (el) => el.textContent
    );
    expect(zhH4s).toEqual([
      "新增功能",
      "问题修复",
      "性能优化",
      "架构与重构",
      "文档更新",
      "测试与验证",
      "构建与 CI",
      "其他变更",
    ]);
    expect(container.querySelector("h5")).toHaveTextContent("Minor Note");
    expect(
      screen.getByTestId("release-notes-fallback-notice")
    ).toHaveTextContent("该版本未提供中文更新说明");
    expect(container.textContent).not.toContain("multi-line internal note");
    expect(
      screen.getByText("Plain paragraph before comment")
    ).toBeInTheDocument();
    expect(
      screen.getByText("Plain paragraph after comment")
    ).toBeInTheDocument();

    // In en-US, pure-English legacy release keeps English headings and shows no fallback notice
    rerender(
      <ReleaseNotesView
        content={legacyCliff}
        emptyText="No release notes."
        lang="en-US"
        fallbackNotice="English release notes are not available."
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );

    const enH4s = Array.from(container.querySelectorAll("h4")).map(
      (el) => el.textContent
    );
    expect(enH4s).toEqual([
      "Features",
      "Bug Fixes",
      "Performance",
      "Refactor",
      "Documentation",
      "Testing",
      "CI / Build",
      "Miscellaneous",
    ]);
    expect(
      screen.queryByTestId("release-notes-fallback-notice")
    ).not.toBeInTheDocument();
  });

  it("handles comment-only content as empty and exposes accurate pure helper semantics (#85)", () => {
    const onOpenExternalUrl = vi.fn();
    render(
      <ReleaseNotesView
        content={"<!-- single line -->\n<!--\nmulti\nline\n-->"}
        emptyText="暂无更新说明"
        lang="zh-CN"
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );
    expect(screen.getByText("暂无更新说明")).toBeInTheDocument();

    // Legacy Chinese-only notes in en-US triggers fallback notice; in zh-CN does not
    const legacyZh = selectLocalizedReleaseNotes("## 更新\n- 修复问题", "en-US");
    expect(legacyZh.hasLocalizedSection).toBe(false);
    expect(shouldShowReleaseNotesFallbackNotice(legacyZh, "en-US")).toBe(true);
    expect(shouldShowReleaseNotesFallbackNotice(legacyZh, "zh-CN")).toBe(false);

    // Empty text never triggers fallback notice
    expect(
      shouldShowReleaseNotesFallbackNotice(
        selectLocalizedReleaseNotes("   ", "zh-CN"),
        "zh-CN"
      )
    ).toBe(false);
  });

  it("guards against Object.prototype heading keys, comment-only language sections, and CJK inside HTML comments (#85)", () => {
    const onOpenExternalUrl = vi.fn();

    // 1. Prototype keys (Constructor / ToString / ValueOf) must render verbatim, never native code
    const protoHeadings = [
      "### Constructor",
      "### ToString",
      "### ValueOf",
      "- Keep literal heading names",
    ].join("\n");
    const { container, rerender } = render(
      <ReleaseNotesView
        content={protoHeadings}
        emptyText="暂无更新说明"
        lang="zh-CN"
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );
    expect(
      Array.from(container.querySelectorAll("h4")).map((el) => el.textContent)
    ).toEqual(["Constructor", "ToString", "ValueOf"]);
    expect(container.textContent).not.toContain("native code");

    // 2. Comment-only target section must NOT shadow valid other-language section
    const commentPlaceholder = [
      "<!-- lang:zh-CN -->",
      "<!-- 待补充中文说明 -->",
      "<!-- /lang:zh-CN -->",
      "<!-- lang:en-US -->",
      "### Features",
      "- Available in English only",
      "<!-- /lang:en-US -->",
    ].join("\n");
    rerender(
      <ReleaseNotesView
        content={commentPlaceholder}
        emptyText="暂无更新说明"
        lang="zh-CN"
        fallbackNotice="该版本未提供中文更新说明，以下展示原始版本日志。"
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );
    expect(screen.getByText("Available in English only")).toBeInTheDocument();
    expect(
      screen.getByTestId("release-notes-fallback-notice")
    ).toBeInTheDocument();

    // 3. Legacy pure-English notes with a Chinese HTML comment must not confuse fallback detection
    const enWithZhComment = [
      "<!-- 中文内部草稿注释 -->",
      "### Features",
      "- English release notes only",
    ].join("\n");
    const zhRes = selectLocalizedReleaseNotes(enWithZhComment, "zh-CN");
    expect(shouldShowReleaseNotesFallbackNotice(zhRes, "zh-CN")).toBe(true);
    expect(shouldShowReleaseNotesFallbackNotice(zhRes, "en-US")).toBe(false);
  });

  it("re-renders ReleaseNotesView immediately inside SettingsPage when locale switches (#85)", () => {
    const bilingualBody = [
      "<!-- lang:zh-CN -->",
      "### 新增功能",
      "- 中文更新日志正文",
      "<!-- /lang:zh-CN -->",
      "<!-- lang:en-US -->",
      "### Features",
      "- English release notes body",
      "<!-- /lang:en-US -->",
    ].join("\n");

    const buildSettings = (locale: "zh-CN" | "en-US") => (
      <I18nProvider localeMode={locale}>
        <SettingsPage
          settings={makeMockSettings({ locale })}
          audioDevices={[]}
          onSaveSettings={vi.fn().mockResolvedValue(undefined)}
          onCalibrateKey={vi.fn().mockResolvedValue({
            f0Hz: 261.63,
            confidence: 0.99,
            keyIndex: 0,
            keyName: "C",
            octave: 4,
          })}
          githubTokenStatus={{ configured: false, maskedPreview: null }}
          onSaveGithubToken={vi.fn().mockResolvedValue(true)}
          onOpenFeedback={vi.fn()}
          onCopyDiagnosticSummary={vi.fn().mockResolvedValue(undefined)}
          appVersion="0.3.0-alpha.4"
          updateInfo={{
            hasUpdate: true,
            currentVersion: "0.3.0-alpha.4",
            latestVersion: "0.3.0-alpha.5",
            releaseName: "SkyDuet v0.3.0-alpha.5",
            releaseUrl:
              "https://github.com/Chimelight/sky-duet/releases/tag/v0.3.0-alpha.5",
            releaseNotes: bilingualBody,
            publishedAt: "2026-12-31T00:00:00Z",
            checkedAt: "2026-12-31T00:05:00Z",
            isPrerelease: true,
            installerAsset: null,
            portableAsset: null,
            sha256sumsUrl: null,
          }}
          updateChecking={false}
          updateError={null}
          updateProgress={null}
          focusUpdatesToken={0}
          onCheckUpdates={vi.fn().mockResolvedValue(undefined)}
          onDownloadUpdate={vi.fn().mockResolvedValue(undefined)}
          onCancelUpdate={vi.fn().mockResolvedValue(undefined)}
          onOpenExternalUrl={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    const { rerender } = render(buildSettings("zh-CN"));
    expect(screen.getByText("中文更新日志正文")).toBeInTheDocument();
    expect(
      screen.queryByText("English release notes body")
    ).not.toBeInTheDocument();

    rerender(buildSettings("en-US"));
    expect(screen.getByText("English release notes body")).toBeInTheDocument();
    expect(screen.queryByText("中文更新日志正文")).not.toBeInTheDocument();
  });
});
