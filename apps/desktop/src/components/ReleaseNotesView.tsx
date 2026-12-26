import React, { useMemo } from "react";

interface ReleaseNotesViewProps {
  content: string;
  emptyText: string;
  onOpenExternalUrl: (url: string) => void | Promise<void>;
}

const ALLOWED_URL_PREFIX = "https://github.com/Chimelight/sky-duet/";

type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "quote"; lines: string[] }
  | { type: "paragraph"; lines: string[] };

function isAllowedRepoUrl(url: string): boolean {
  return url.trim().startsWith(ALLOWED_URL_PREFIX);
}

function parseBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Ignore decorative horizontal rules
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      i += 1;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      blocks.push({ type: "heading", level, text: headingMatch[2].trim() });
      i += 1;
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const lineTrimmed = lines[i].trim();
        const itemMatch = lineTrimmed.match(/^[-*]\s+(.*)$/);
        if (!itemMatch) break;
        items.push(itemMatch[1].trim());
        i += 1;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const lineTrimmed = lines[i].trim();
        const itemMatch = lineTrimmed.match(/^\d+\.\s+(.*)$/);
        if (!itemMatch) break;
        items.push(itemMatch[1].trim());
        i += 1;
      }
      blocks.push({ type: "ol", items });
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const lineTrimmed = lines[i].trim();
        const quoteMatch = lineTrimmed.match(/^>\s?(.*)$/);
        if (!quoteMatch) break;
        if (quoteMatch[1].trim()) {
          quoteLines.push(quoteMatch[1].trim());
        }
        i += 1;
      }
      if (quoteLines.length > 0) {
        blocks.push({ type: "quote", lines: quoteLines });
      }
      continue;
    }

    const paragraphLines: string[] = [];
    while (i < lines.length) {
      const lineTrimmed = lines[i].trim();
      if (
        !lineTrimmed ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(lineTrimmed) ||
        /^#{1,4}\s+/.test(lineTrimmed) ||
        /^[-*]\s+/.test(lineTrimmed) ||
        /^\d+\.\s+/.test(lineTrimmed) ||
        /^>\s?/.test(lineTrimmed)
      ) {
        break;
      }
      paragraphLines.push(lineTrimmed);
      i += 1;
    }
    if (paragraphLines.length > 0) {
      blocks.push({ type: "paragraph", lines: paragraphLines });
    }
  }

  return blocks;
}

const INLINE_TOKEN_RE =
  /(\[[^\]]+\]\(https?:\/\/[^\s)]+\)|\*\*[^*]+\*\*|`[^`]+`)/g;

function renderInline(
  text: string,
  onOpenExternalUrl: (url: string) => void | Promise<void>,
  keyPrefix: string,
  options?: { allowLinks?: boolean; insideLink?: boolean }
): React.ReactNode[] {
  const allowLinks = options?.allowLinks ?? true;
  const insideLink = options?.insideLink ?? false;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let tokenIdx = 0;

  const tokenRe = new RegExp(INLINE_TOKEN_RE.source, "g");
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    const start = match.index;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }

    const token = match[0];
    const tokenKey = `${keyPrefix}-${tokenIdx++}`;

    if (token.startsWith("[")) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (linkMatch) {
        const [, label, url] = linkMatch;
        if (allowLinks && isAllowedRepoUrl(url)) {
          nodes.push(
            <button
              key={tokenKey}
              type="button"
              onClick={() => void onOpenExternalUrl(url)}
              title={url}
              className="inline items-center text-[var(--accent-primary)] underline decoration-[var(--accent-primary)]/50 underline-offset-2 hover:opacity-80 transition cursor-pointer align-baseline"
            >
              {renderInline(label, onOpenExternalUrl, `${tokenKey}-lbl`, {
                allowLinks: false,
                insideLink: true,
              })}
            </button>
          );
        } else {
          nodes.push(
            <span key={tokenKey}>
              {renderInline(label, onOpenExternalUrl, `${tokenKey}-txt`, {
                allowLinks: false,
                insideLink,
              })}
            </span>
          );
        }
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const inner = token.slice(2, -2);
      nodes.push(
        <strong
          key={tokenKey}
          className={`font-semibold ${
            insideLink
              ? "text-[var(--accent-primary)]"
              : "text-[var(--text-primary)]"
          }`}
        >
          {renderInline(inner, onOpenExternalUrl, `${tokenKey}-b`, {
            allowLinks,
            insideLink,
          })}
        </strong>
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const inner = token.slice(1, -1);
      nodes.push(
        <code
          key={tokenKey}
          className={`font-mono-num text-[10.5px] px-1 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-muted)] ${
            insideLink
              ? "text-[var(--accent-primary)]"
              : "text-[var(--text-primary)]"
          }`}
        >
          {inner}
        </code>
      );
    } else {
      nodes.push(token);
    }

    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

const ReleaseNotesViewComponent: React.FC<ReleaseNotesViewProps> = ({
  content,
  emptyText,
  onOpenExternalUrl,
}) => {
  const trimmed = content.trim();
  const blocks = useMemo(
    () => (trimmed ? parseBlocks(trimmed) : []),
    [trimmed]
  );

  if (!trimmed) {
    return (
      <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-[11px] text-[var(--text-muted)]">
        {emptyText}
      </div>
    );
  }

  return (
    <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 max-h-56 overflow-y-auto space-y-2 break-words text-[var(--text-secondary,var(--text-primary))]">
      {blocks.map((block, idx) => {
        const blockKey = `rn-b-${idx}`;

        if (block.type === "heading") {
          if (block.level <= 2) {
            return (
              <h3
                key={blockKey}
                className="text-xs font-semibold text-[var(--text-primary)] pb-1 border-b border-[var(--border-subtle)] first:mt-0 mt-1"
              >
                {renderInline(block.text, onOpenExternalUrl, blockKey)}
              </h3>
            );
          }
          if (block.level === 3) {
            return (
              <h4
                key={blockKey}
                className="text-[11px] font-semibold text-[var(--text-primary)] pt-0.5"
              >
                {renderInline(block.text, onOpenExternalUrl, blockKey)}
              </h4>
            );
          }
          return (
            <h5
              key={blockKey}
              className="text-[11px] font-medium text-[var(--text-muted)]"
            >
              {renderInline(block.text, onOpenExternalUrl, blockKey)}
            </h5>
          );
        }

        if (block.type === "ul") {
          return (
            <ul
              key={blockKey}
              className="list-disc pl-4 space-y-1 text-[11px] leading-relaxed text-[var(--text-primary)]/90"
            >
              {block.items.map((item, itemIdx) => (
                <li key={`${blockKey}-li-${itemIdx}`}>
                  {renderInline(
                    item,
                    onOpenExternalUrl,
                    `${blockKey}-li-${itemIdx}`
                  )}
                </li>
              ))}
            </ul>
          );
        }

        if (block.type === "ol") {
          return (
            <ol
              key={blockKey}
              className="list-decimal pl-4 space-y-1 text-[11px] leading-relaxed text-[var(--text-primary)]/90"
            >
              {block.items.map((item, itemIdx) => (
                <li key={`${blockKey}-oli-${itemIdx}`}>
                  {renderInline(
                    item,
                    onOpenExternalUrl,
                    `${blockKey}-oli-${itemIdx}`
                  )}
                </li>
              ))}
            </ol>
          );
        }

        if (block.type === "quote") {
          return (
            <blockquote
              key={blockKey}
              className="border-l-2 border-[var(--border-subtle)] pl-2.5 text-[11px] leading-relaxed text-[var(--text-muted)] space-y-0.5"
            >
              {block.lines.map((line, lineIdx) => (
                <p key={`${blockKey}-q-${lineIdx}`}>
                  {renderInline(
                    line,
                    onOpenExternalUrl,
                    `${blockKey}-q-${lineIdx}`
                  )}
                </p>
              ))}
            </blockquote>
          );
        }

        return (
          <p
            key={blockKey}
            className="text-[11px] leading-relaxed text-[var(--text-primary)]/90"
          >
            {renderInline(
              block.lines.join(" "),
              onOpenExternalUrl,
              blockKey
            )}
          </p>
        );
      })}
    </div>
  );
};

export const ReleaseNotesView = React.memo(ReleaseNotesViewComponent);
ReleaseNotesView.displayName = "ReleaseNotesView";
