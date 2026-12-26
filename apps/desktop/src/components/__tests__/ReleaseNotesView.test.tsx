import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReleaseNotesView } from "../ReleaseNotesView";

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
});
