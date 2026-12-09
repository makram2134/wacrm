"use client";

import { useState } from "react";
import { Check, Copy, Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import type { Message } from "@/types";
import {
  blurOutcomeToast,
  downloadBlurredPaymentScreenshot,
} from "@/lib/media/blur-image";

/**
 * Deal-description panel (AI automation batch, Feature 1).
 *
 * Rendered under a payment-proof image in the thread. One click asks
 * the AI to read the FULL conversation, identify the deal just
 * finalized, and write a copy-ready group post (title, deal details,
 * emojis, customer number at the bottom). A Copy button puts it on
 * the clipboard — the owner writes nothing by hand.
 *
 * The same panel carries the privacy-blurred download: the payment
 * screenshot is only ever saved with the customer's number blurred
 * (auto-located, then re-read to verify). When the number can't be
 * located or the blur can't be verified, nothing is downloaded and
 * the toast points at manual region selection in the image viewer.
 */

type PanelState = "idle" | "loading" | "done" | "error";

export function DealDescriptionPanel({
  conversationId,
  message,
}: {
  conversationId: string;
  /** The payment-proof image message this panel hangs under. */
  message: Message;
}) {
  const t = useTranslations("Inbox.messageThread");
  const [state, setState] = useState<PanelState>("idle");
  const [description, setDescription] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const [blurring, setBlurring] = useState(false);

  const generate = async () => {
    if (state === "loading") return;
    setState("loading");
    setProblems([]);
    try {
      const res = await fetch(
        `/api/ai/deal-description/${conversationId}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messageId: message.id }),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        description?: string;
        problems?: string[];
        error?: string;
      };
      if (!res.ok || !json.description) {
        throw new Error(json.error || t("dealDescriptionFailed"));
      }
      setDescription(json.description);
      setProblems(json.problems ?? []);
      setState("done");
    } catch (err) {
      setState("error");
      toast.error(
        err instanceof Error ? err.message : t("dealDescriptionFailed"),
      );
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(description);
      setCopied(true);
      toast.success(t("dealDescriptionCopied"));
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t("dealDescriptionCopyFailed"));
    }
  };

  const downloadBlurred = async () => {
    if (blurring) return;
    setBlurring(true);
    try {
      const outcome = await downloadBlurredPaymentScreenshot(message);
      const toastInfo = blurOutcomeToast(outcome);
      if (outcome.status === 'failed' && outcome.error) {
        toast.error(outcome.error);
      } else {
        toast[toastInfo.kind](t(toastInfo.key));
      }
    } finally {
      setBlurring(false);
    }
  };

  return (
    <div className="mt-1 max-w-md rounded-md border border-[#E9EDEF] bg-white px-2.5 py-2 shadow-sm">
      {state === "done" ? (
        <div className="flex flex-col gap-2">
          <p className="whitespace-pre-wrap break-words text-xs text-[#111B21]">
            {description}
          </p>
          {problems.length > 0 && (
            <p className="text-[11px] text-amber-600">
              {t("dealDescriptionWarning")}: {problems.join(", ")}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={copy}
              className="flex items-center gap-1 rounded-md bg-[#00A884] px-2 py-1 text-xs font-medium text-white hover:bg-[#008069]"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copied ? t("dealDescriptionCopied") : t("dealDescriptionCopy")}
            </button>
            <button
              type="button"
              onClick={generate}
              className="rounded-md border border-[#E9EDEF] px-2 py-1 text-xs font-medium text-[#667781] hover:bg-[#F5F6F6]"
            >
              {t("dealDescriptionRegenerate")}
            </button>
            {/* The blurred download stays reachable after generating:
                Summarize and Download are two actions on the same
                receipt — generating the description must not remove
                the download until reload (live FAIL 2 quirk a). */}
            <button
              type="button"
              onClick={downloadBlurred}
              disabled={blurring}
              className="ml-auto flex items-center gap-1 rounded-md border border-[#E9EDEF] px-2 py-1 text-xs font-medium text-[#667781] hover:bg-[#F5F6F6] disabled:opacity-60"
            >
              {blurring && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {t("blurDownload")}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={generate}
              disabled={state === "loading"}
              className="flex items-center gap-1.5 text-xs font-medium text-[#008069] hover:underline disabled:opacity-60"
            >
              {state === "loading" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {state === "loading"
                ? t("dealDescriptionGenerating")
                : t("dealDescriptionSummarize")}
            </button>
            {state === "error" && (
              <span className="text-[11px] text-red-500">
                {t("dealDescriptionFailed")}
              </span>
            )}
            <button
              type="button"
              onClick={downloadBlurred}
              disabled={blurring}
              className="ml-auto flex items-center gap-1 rounded-md border border-[#E9EDEF] px-2 py-1 text-xs font-medium text-[#667781] hover:bg-[#F5F6F6] disabled:opacity-60"
            >
              {blurring && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {t("blurDownload")}
            </button>
          </div>
          <p className="text-[11px] text-[#667781]">
            {t("dealDescriptionBusinessFooterHint")}
          </p>
        </div>
      )}
    </div>
  );
}
