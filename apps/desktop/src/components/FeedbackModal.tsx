import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bug,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileText,
  Loader2,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import type {
  DiagnosticDraft,
  DiagnosticIssueInput,
  GithubTokenStatus,
  SubmittedIssueResult,
} from "../types";
import {
  formatIpcError,
  isTauriRuntime,
  openExternalUrl,
  prepareDiagnosticIssueDraft,
  submitDiagnosticIssue,
} from "../lib/bridge";
import { useI18n, type TranslationKey } from "../lib/i18n";

interface FeedbackModalProps {
  open: boolean;
  developerMode?: boolean;
  githubTokenStatus: GithubTokenStatus;
  onClose: () => void;
  onOpenSettings: () => void;
  onSubmitted?: (result: SubmittedIssueResult) => void;
}

type ModuleId = "ai" | "ui" | "input" | "score" | "other";

const MODULE_OPTIONS: Array<{ id: ModuleId; labelKey: TranslationKey }> = [
  { id: "ai", labelKey: "feedback.moduleAi" },
  { id: "ui", labelKey: "feedback.moduleUi" },
  { id: "input", labelKey: "feedback.moduleInput" },
  { id: "score", labelKey: "feedback.moduleScore" },
  { id: "other", labelKey: "feedback.moduleOther" },
];

export const FeedbackModal: React.FC<FeedbackModalProps> = ({
  open,
  developerMode = false,
  githubTokenStatus,
  onClose,
  onOpenSettings,
  onSubmitted,
}) => {
  const { t } = useI18n();
  const [category, setCategory] = useState<"bug" | "enhancement">("bug");
  const [moduleId, setModuleId] = useState<ModuleId>("score");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");

  const [draft, setDraft] = useState<DiagnosticDraft | null>(null);
  const [draftSignature, setDraftSignature] = useState<string>("");
  const [previewExpanded, setPreviewExpanded] = useState(true);

  const [preparing, setPreparing] = useState(false);
  const [openingBrowser, setOpeningBrowser] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submittedResult, setSubmittedResult] =
    useState<SubmittedIssueResult | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const formatError = useCallback(
    (err: unknown) =>
      formatIpcError(
        err,
        (command, seconds) => t("common.ipcTimeout", { command, seconds }),
        () => t("common.desktopRuntimeRequired")
      ),
    [t]
  );

  const busy = preparing || openingBrowser || submitting;

  const moduleLabel = useMemo(() => {
    const opt =
      MODULE_OPTIONS.find((item) => item.id === moduleId) ?? MODULE_OPTIONS[0];
    return t(opt.labelKey);
  }, [moduleId, t]);

  const currentInput: DiagnosticIssueInput = useMemo(
    () => ({
      title,
      category,
      module: moduleLabel,
      description,
    }),
    [title, category, moduleLabel, description]
  );

  const currentSignature = useMemo(
    () => JSON.stringify(currentInput),
    [currentInput]
  );

  const draftOutdated = Boolean(draft && draftSignature !== currentSignature);

  const handleClose = useCallback(() => {
    if (submitting) return;
    setErrorMsg(null);
    onClose();
  }, [onClose, submitting]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, handleClose]);

  if (!open) return null;

  const prepareDraft = async (): Promise<DiagnosticDraft | null> => {
    if (!isTauriRuntime()) {
      setErrorMsg(t("feedback.desktopOnlyError"));
      return null;
    }
    setPreparing(true);
    setErrorMsg(null);
    setSubmittedResult(null);
    try {
      const nextDraft = await prepareDiagnosticIssueDraft(currentInput);
      if (!mountedRef.current) return null;
      setDraft(nextDraft);
      setDraftSignature(currentSignature);
      setPreviewExpanded(true);
      return nextDraft;
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(t("feedback.prepareFailed", { error: formatError(err) }));
      }
      return null;
    } finally {
      if (mountedRef.current) {
        setPreparing(false);
      }
    }
  };

  const handleOpenInBrowser = async () => {
    if (!isTauriRuntime()) {
      setErrorMsg(t("feedback.desktopOnlyError"));
      return;
    }
    setErrorMsg(null);
    setOpeningBrowser(true);
    try {
      let targetDraft = draft;
      if (!targetDraft || draftOutdated) {
        targetDraft = await prepareDiagnosticIssueDraft(currentInput);
        if (!mountedRef.current) return;
        setDraft(targetDraft);
        setDraftSignature(currentSignature);
        setPreviewExpanded(true);
      }
      await openExternalUrl(targetDraft.githubNewIssueUrl);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(t("toast.openExternalFailed", { error: formatError(err) }));
      }
    } finally {
      if (mountedRef.current) {
        setOpeningBrowser(false);
      }
    }
  };

  const handleDirectSubmit = async () => {
    if (!isTauriRuntime()) {
      setErrorMsg(t("feedback.desktopOnlyError"));
      return;
    }
    if (!title.trim()) {
      setErrorMsg(t("feedback.titleRequiredError"));
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    setSubmittedResult(null);
    try {
      const result = await submitDiagnosticIssue(currentInput);
      if (!mountedRef.current) return;
      setSubmittedResult(result);
      onSubmitted?.(result);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(t("feedback.submitFailed", { error: formatError(err) }));
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleOpenSubmittedIssue = async () => {
    if (!submittedResult) return;
    try {
      await openExternalUrl(submittedResult.htmlUrl);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(t("toast.openExternalFailed", { error: formatError(err) }));
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          handleClose();
        }
      }}
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] flex items-center justify-center shrink-0">
              <Bug className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold truncate">
                {t("feedback.title")}
              </h3>
              <p className="text-[11px] text-[var(--text-muted)] truncate">
                {t("feedback.subtitle")}
              </p>
            </div>
          </div>
          <button
            onClick={handleClose}
            disabled={submitting}
            className="p-1.5 rounded hover:bg-[var(--bg-muted)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
            title={t("common.close")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {/* Submission Success Banner */}
          {submittedResult && (
            <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="font-semibold text-emerald-600 dark:text-emerald-400">
                    {t("feedback.submitSuccessTitle", {
                      number: submittedResult.number,
                    })}
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                    {t("feedback.submitSuccessDesc")}
                  </div>
                </div>
              </div>
              <button
                onClick={() => void handleOpenSubmittedIssue()}
                className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 text-white px-3 py-1.5 font-medium hover:bg-emerald-500 transition cursor-pointer shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                {t("feedback.viewOnGithubBtn")}
              </button>
            </div>
          )}

          {/* Error Banner */}
          {errorMsg && (
            <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 flex items-start justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                <span className="text-red-600 dark:text-red-400 break-words">
                  {errorMsg}
                </span>
              </div>
              <button
                onClick={() => setErrorMsg(null)}
                className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                title={t("common.close")}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Category + Module Row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div className="space-y-1.5">
              <label className="text-[var(--text-muted)] block font-medium">
                {t("feedback.categoryLabel")}
              </label>
              <div className="grid grid-cols-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setCategory("bug")}
                  className={`inline-flex items-center justify-center gap-1.5 py-1.5 rounded text-xs transition cursor-pointer ${
                    category === "bug"
                      ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Bug className="w-3.5 h-3.5" />
                  {t("feedback.categoryBug")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setCategory("enhancement")}
                  className={`inline-flex items-center justify-center gap-1.5 py-1.5 rounded text-xs transition cursor-pointer ${
                    category === "enhancement"
                      ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  {t("feedback.categoryEnhancement")}
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="feedback-module"
                className="text-[var(--text-muted)] block font-medium"
              >
                {t("feedback.moduleLabel")}
              </label>
              <select
                id="feedback-module"
                disabled={busy}
                value={moduleId}
                onChange={(e) => setModuleId(e.target.value as ModuleId)}
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent-primary)]"
              >
                {MODULE_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {t(opt.labelKey)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Short Title */}
          <div className="space-y-1.5">
            <label
              htmlFor="feedback-title"
              className="text-[var(--text-muted)] block font-medium"
            >
              {t("feedback.titleLabel")}
            </label>
            <input
              id="feedback-title"
              type="text"
              disabled={busy}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                category === "bug"
                  ? t("feedback.titlePlaceholderBug")
                  : t("feedback.titlePlaceholderEnhancement")
              }
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          {/* Description */}
          <div className="space-y-1.5">
            <label
              htmlFor="feedback-desc"
              className="text-[var(--text-muted)] block font-medium"
            >
              {t("feedback.descLabel")}
            </label>
            <textarea
              id="feedback-desc"
              rows={4}
              disabled={busy}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={
                category === "bug"
                  ? t("feedback.descPlaceholderBug")
                  : t("feedback.descPlaceholderEnhancement")
              }
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs leading-relaxed resize-y outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          {/* Token Availability Status Hint (Developer Mode only) */}
          {developerMode && (
            <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
              <span className="flex items-center gap-1.5 min-w-0">
                <ShieldCheck
                  className={`w-3.5 h-3.5 shrink-0 ${
                    githubTokenStatus.configured
                      ? "text-emerald-500"
                      : "text-[var(--text-muted)]"
                  }`}
                />
                <span className="truncate">
                  {githubTokenStatus.configured
                    ? t("feedback.tokenReadyHint", {
                        preview: githubTokenStatus.maskedPreview ?? "****",
                      })
                    : t("feedback.tokenMissingHint")}
                </span>
              </span>
              {!githubTokenStatus.configured && (
                <button
                  type="button"
                  onClick={() => {
                    handleClose();
                    onOpenSettings();
                  }}
                  className="text-[var(--accent-primary)] hover:underline font-medium cursor-pointer shrink-0"
                >
                  {t("feedback.configureTokenLink")}
                </button>
              )}
            </div>
          )}

          {/* Generated Redacted Report Preview */}
          {draft && (
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="px-3.5 py-2.5 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-card)]">
                <div className="flex items-center gap-2 min-w-0">
                  <FileText className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                  <span className="font-medium text-[var(--text-primary)]">
                    {t("feedback.previewHeader")}
                  </span>
                  <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--text-muted)] font-mono-num">
                    {t("feedback.previewLogLines", {
                      count: draft.redactedLogLines,
                    })}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setPreviewExpanded((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {previewExpanded ? (
                    <>
                      {t("feedback.previewCollapse")}
                      <ChevronUp className="w-3.5 h-3.5" />
                    </>
                  ) : (
                    <>
                      {t("feedback.previewExpand")}
                      <ChevronDown className="w-3.5 h-3.5" />
                    </>
                  )}
                </button>
              </div>

              <div className="px-3.5 py-2 space-y-1 border-b border-[var(--border-subtle)] text-[11px]">
                <div className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>{t("feedback.previewPrivacyNote")}</span>
                </div>
                <div className="flex items-center gap-1.5 text-[var(--text-muted)] min-w-0">
                  <span className="shrink-0">
                    {t("feedback.previewSavedPath")}
                  </span>
                  <span
                    className="font-mono-num truncate text-[var(--text-primary)]"
                    title={draft.savedReportPath}
                  >
                    {draft.savedReportPath}
                  </span>
                </div>
                {draftOutdated && (
                  <div className="text-amber-600 dark:text-amber-400">
                    {t("feedback.previewOutdated")}
                  </div>
                )}
              </div>

              {previewExpanded && (
                <pre className="p-3.5 max-h-56 overflow-auto font-mono-num text-[11px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-primary)]/90">
                  {draft.bodyMarkdown}
                </pre>
              )}
            </div>
          )}
        </div>

        {/* Footer Action Flow */}
        <div className="shrink-0 px-5 py-3.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-wrap items-center justify-between gap-2 text-xs">
          <button
            type="button"
            disabled={busy}
            onClick={() => void prepareDraft()}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
          >
            {preparing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <FileText className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            )}
            {preparing ? t("feedback.preparingBtn") : t("feedback.prepareBtn")}
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleOpenInBrowser()}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition cursor-pointer disabled:opacity-50 ${
                developerMode && githubTokenStatus.configured
                  ? "border border-[var(--border-subtle)] bg-[var(--bg-card)] hover:bg-[var(--bg-muted)]"
                  : "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] hover:opacity-90"
              }`}
            >
              {openingBrowser ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ExternalLink className="w-3.5 h-3.5" />
              )}
              {openingBrowser
                ? t("feedback.openingBrowserBtn")
                : t("feedback.openBrowserBtn")}
            </button>

            {developerMode && (
              <button
                type="button"
                disabled={busy || !githubTokenStatus.configured}
                onClick={() => void handleDirectSubmit()}
                title={
                  githubTokenStatus.configured
                    ? undefined
                    : t("feedback.submitNeedsTokenTooltip")
                }
                className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 font-medium transition ${
                  githubTokenStatus.configured
                    ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] hover:opacity-90 cursor-pointer disabled:opacity-50"
                    : "border border-[var(--border-subtle)] bg-[var(--bg-muted)] text-[var(--text-muted)] cursor-not-allowed opacity-60"
                }`}
              >
                {submitting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                {submitting
                  ? t("feedback.submittingBtn")
                  : t("feedback.submitDirectBtn")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
