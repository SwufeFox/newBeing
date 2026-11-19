"use client";

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, Copy, Download, ExternalLink } from "lucide-react";
import type { ExchangeId } from "@newbeing/core";
import { AkDialog } from "@swufefox/ak-ui-react";
import { Button } from "@/components/ui/button";
import { EXCHANGE_LABELS } from "@/lib/exchanges";
import { useCopy, type CopyTable } from "@/lib/i18n";
import {
  OPENMARKET_IMPORT_GUIDE_URL,
  TRADINGVIEW_EXCHANGE_PREFIX,
  downloadTextFile,
  formatTradingViewSymbol,
  formatWatchlistForOpenMarket,
  openMarketWatchlistFilename,
} from "@/lib/watchlist-export";

interface WatchlistExportCopy {
  eyebrow: string;
  title: string;
  venueLabel: string;
  symbolsLabel: string;
  fileLabel: string;
  payloadLabel: string;
  payloadHint: string;
  download: string;
  downloaded: string;
  downloadedStatus: (filename: string, count: number) => string;
  copy: string;
  copied: string;
  copiedStatus: (count: number) => string;
  copyFailedStatus: string;
  guideTitle: string;
  guideSteps: readonly [string, string, string];
  guideLink: string;
  footerNote: string;
  close: string;
}

const WATCHLIST_EXPORT_COPY: CopyTable<WatchlistExportCopy> = {
  en: {
    eyebrow: "WATCHLIST // TRADINGVIEW .TXT",
    title: "Export for OpenMarket",
    venueLabel: "Venue",
    symbolsLabel: "Symbols",
    fileLabel: "File",
    payloadLabel: "File contents",
    payloadHint: "Click to select all",
    download: "Download .txt",
    downloaded: "Downloaded",
    downloadedStatus: (filename, count) =>
      `Downloaded ${filename} (${count} ${count === 1 ? "symbol" : "symbols"}).`,
    copy: "Copy symbols",
    copied: "Copied",
    copiedStatus: (count) =>
      `Copied ${count} ${count === 1 ? "symbol" : "symbols"} to clipboard.`,
    copyFailedStatus: "Clipboard access denied. Click the file contents above and press Ctrl+C / Cmd+C.",
    guideTitle: "Import into OpenMarket",
    guideSteps: [
      "Open the Watchlist picker in OpenMarket and choose Import.",
      "Drop the downloaded .txt file or paste the copied symbols.",
      "Review the matched venue pairs and confirm the import.",
    ],
    guideLink: "OpenMarket import guide",
    footerNote: "Generated locally in your current watchlist order. Nothing is uploaded.",
    close: "Close",
  },
  zh: {
    eyebrow: "自选导出 // TRADINGVIEW .TXT",
    title: "导出至 OpenMarket",
    venueLabel: "交易所",
    symbolsLabel: "标的数",
    fileLabel: "文件名",
    payloadLabel: "文件内容",
    payloadHint: "点击全选",
    download: "下载 .txt",
    downloaded: "已下载",
    downloadedStatus: (filename, count) => `已下载 ${filename}（共 ${count} 个标的）。`,
    copy: "复制标的",
    copied: "已复制",
    copiedStatus: (count) => `已复制 ${count} 个标的到剪贴板。`,
    copyFailedStatus: "无法写入剪贴板。请点击上方文件内容后按 Ctrl+C / Cmd+C 复制。",
    guideTitle: "导入到 OpenMarket",
    guideSteps: [
      "在 OpenMarket 打开自选列表选择器，点击 Import（导入）。",
      "拖入刚下载的 .txt 文件，或粘贴已复制的标的内容。",
      "核对匹配到的交易所交易对后确认导入。",
    ],
    guideLink: "查看 OpenMarket 导入说明",
    footerNote: "仅在本地按当前自选顺序生成，不会上传任何数据。",
    close: "关闭",
  },
};

type ExportFeedback = {
  kind: "downloaded" | "copied" | "copy-error";
  message: string;
};

export interface WatchlistExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  exchange: ExchangeId;
  watchlist: readonly string[];
}

function WatchlistExportBody({
  copy,
  exchange,
  watchlist,
}: {
  copy: WatchlistExportCopy;
  exchange: ExchangeId;
  watchlist: readonly string[];
}): React.JSX.Element {
  const headingId = useId();
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const lastAnnouncementRef = useRef<string>("");
  const [feedback, setFeedback] = useState<ExportFeedback | null>(null);

  const prefix = TRADINGVIEW_EXCHANGE_PREFIX[exchange];
  const filename = openMarketWatchlistFilename(exchange);
  const formattedSymbols = useMemo(
    () => watchlist.map((symbol) => formatTradingViewSymbol(exchange, symbol)),
    [exchange, watchlist],
  );
  const payload = useMemo(
    () => formatWatchlistForOpenMarket(exchange, watchlist),
    [exchange, watchlist],
  );

  const clearFeedbackTimer = useCallback((): void => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
  }, []);

  const announce = useCallback(
    (kind: ExportFeedback["kind"], baseMessage: string, autoClearMs?: number): void => {
      clearFeedbackTimer();
      // Append a non-breaking space when repeating the exact text so assistive
      // technology announces consecutive triggers of the same action.
      const message = baseMessage === lastAnnouncementRef.current ? `${baseMessage}\u00A0` : baseMessage;
      lastAnnouncementRef.current = message;
      setFeedback({ kind, message });
      if (autoClearMs !== undefined) {
        feedbackTimerRef.current = window.setTimeout(() => {
          feedbackTimerRef.current = null;
          setFeedback(null);
        }, autoClearMs);
      }
    },
    [clearFeedbackTimer],
  );

  useEffect(() => {
    const primaryAction = actionsRef.current?.querySelector<HTMLButtonElement>("button");
    primaryAction?.focus({ preventScroll: true });
    return () => clearFeedbackTimer();
  }, [clearFeedbackTimer]);

  const handleDownload = (): void => {
    if (watchlist.length === 0) return;
    downloadTextFile(filename, payload);
    announce("downloaded", copy.downloadedStatus(filename, watchlist.length), 2400);
  };

  const handleCopy = async (): Promise<void> => {
    if (!payload) return;
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(payload);
      announce("copied", copy.copiedStatus(watchlist.length), 2400);
    } catch {
      announce("copy-error", copy.copyFailedStatus);
    }
  };

  const selectPayload = (event: React.MouseEvent<HTMLPreElement>): void => {
    const selection = window.getSelection();
    if (!selection || selection.toString().length > 0) return;
    const range = document.createRange();
    range.selectNodeContents(event.currentTarget);
    selection.removeAllRanges();
    selection.addRange(range);
  };

  return (
    <div className="watchlist-export-content">
      <dl className="watchlist-export-meta">
        <div>
          <dt>{copy.venueLabel}</dt>
          <dd>
            <span>{EXCHANGE_LABELS[exchange]}</span>
            <code className="watchlist-export-prefix">{prefix}:</code>
          </dd>
        </div>
        <div>
          <dt>{copy.symbolsLabel}</dt>
          <dd className="tabular-nums">{watchlist.length}</dd>
        </div>
        <div>
          <dt>{copy.fileLabel}</dt>
          <dd title={filename}>{filename}</dd>
        </div>
      </dl>

      <section className="watchlist-export-section" aria-labelledby={`${headingId}-payload`}>
        <div className="watchlist-export-section-head">
          <span id={`${headingId}-payload`}>{copy.payloadLabel}</span>
          <small>{copy.payloadHint}</small>
        </div>
        <pre
          className="watchlist-export-preview"
          tabIndex={0}
          aria-label={copy.payloadLabel}
          onClick={selectPayload}
        >
          <code>
            {formattedSymbols.map((entry, index) => (
              <Fragment key={`${entry}-${index}`}>
                {index > 0 ? (
                  <>
                    ,<wbr />
                  </>
                ) : null}
                <span className="watchlist-export-token">{entry}</span>
              </Fragment>
            ))}
          </code>
        </pre>
      </section>

      <div className="watchlist-export-action-group">
        <div className="watchlist-export-actions" ref={actionsRef}>
          <Button
            variant="primary"
            size="md"
            autoFocus
            disabled={watchlist.length === 0}
            onClick={handleDownload}
            icon={feedback?.kind === "downloaded" ? <Check size={13} aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
          >
            {feedback?.kind === "downloaded" ? copy.downloaded : copy.download}
          </Button>
          <Button
            variant="outline"
            size="md"
            disabled={watchlist.length === 0}
            onClick={() => void handleCopy()}
            icon={feedback?.kind === "copied" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          >
            {feedback?.kind === "copied" ? copy.copied : copy.copy}
          </Button>
        </div>

        <div
          className={`watchlist-export-status${
            feedback?.kind === "copy-error" ? " is-error" : feedback ? " is-success" : ""
          }`}
          role="status"
        >
          {feedback && (
            <>
              {feedback.kind === "copy-error" ? (
                <AlertCircle size={13} aria-hidden="true" />
              ) : (
                <Check size={13} aria-hidden="true" />
              )}
              <span>{feedback.message}</span>
            </>
          )}
        </div>
      </div>

      <section className="watchlist-export-guide" aria-labelledby={`${headingId}-guide`}>
        <div className="watchlist-export-guide-head">
          <h3 id={`${headingId}-guide`}>{copy.guideTitle}</h3>
          <a
            className="watchlist-export-guide-link"
            href={OPENMARKET_IMPORT_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span>{copy.guideLink}</span>
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        </div>
        <ol className="watchlist-export-steps">
          {copy.guideSteps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </section>
    </div>
  );
}

export function WatchlistExportDialog({
  open,
  onOpenChange,
  exchange,
  watchlist,
}: WatchlistExportDialogProps): React.JSX.Element {
  const copy = useCopy(WATCHLIST_EXPORT_COPY);

  return (
    <AkDialog
      open={open}
      onOpenChange={onOpenChange}
      eyebrow={copy.eyebrow}
      title={copy.title}
      aria-label={copy.title}
      size="md"
      tokens={{ "--ak-dialog-w": "36rem", "--ak-dialog-max-h": "88dvh" }}
      className="watchlist-export-dialog"
      footer={
        <div className="watchlist-export-footer">
          <p>{copy.footerNote}</p>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {copy.close}
          </Button>
        </div>
      }
    >
      {open && <WatchlistExportBody copy={copy} exchange={exchange} watchlist={watchlist} />}
    </AkDialog>
  );
}
