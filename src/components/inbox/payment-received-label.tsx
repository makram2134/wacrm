"use client";

import { useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Banknote } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Order } from "@/lib/orders/types";
import { formatOrderTotal } from "@/lib/orders/format";

/** One row from GET /api/payments/unclaimed-proofs. */
export interface UnclaimedPaymentProof {
  message_id: string;
  amount_rs: number | null;
  sender_number: string | null;
  sender_name: string | null;
  created_at: string;
}

interface PaymentReceivedLabelProps {
  /** The unclaimed payment screenshot this label is for. */
  proof: UnclaimedPaymentProof;
  /**
   * Called with the created order after a successful confirm
   * (clean or needs-review), so the thread can drop this label
   * and show the payment-proof banner for the new order instead.
   */
  onOrderCreated?: (order: Order) => void;
}

type Phase = "idle" | "confirming" | "done" | "error";

/**
 * "Payment Received" label shown under a payment screenshot that
 * has no order yet (Part 3). The label is display-only until the
 * owner acts: clicking "Send to AI to confirm this order" POSTs
 * to /api/payments/confirm-order, which creates the order. No
 * order is ever created by the screenshot arriving — only by
 * this click.
 */
export function PaymentReceivedLabel({
  proof,
  onOrderCreated,
}: PaymentReceivedLabelProps) {
  const t = useTranslations("Orders.paymentReceived");
  const [phase, setPhase] = useState<Phase>("idle");
  const [createdOrder, setCreatedOrder] = useState<Order | null>(null);
  const [needsReview, setNeedsReview] = useState(false);
  const [reviewDetail, setReviewDetail] = useState<string | null>(null);

  async function confirm() {
    setPhase("confirming");
    try {
      const res = await fetch("/api/payments/confirm-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message_id: proof.message_id }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("failed"));
        setPhase("error");
        return;
      }
      const order = json.order as Order;
      const outcome = json.outcome as string;
      setCreatedOrder(order);
      setNeedsReview(outcome === "needs_review");
      setReviewDetail(
        typeof json.reviewDetail === "string" ? json.reviewDetail : null,
      );
      toast.success(
        outcome === "needs_review" ? t("createdNeedsReview") : t("created", {
          service: order.service_name,
        }),
      );
      setPhase("done");
      onOrderCreated?.(order);
    } catch {
      toast.error(t("failed"));
      setPhase("error");
    }
  }

  return (
    <div className="rounded-xl border border-[#00A884]/40 bg-[#00A884]/10 p-3">
      <div className="flex items-start gap-2">
        <Banknote className="mt-0.5 h-4 w-4 shrink-0 text-[#00A884]" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{t("title")}</p>
          <p className="text-sm text-muted-foreground">
            {proof.amount_rs != null
              ? t("amountReceived", {
                  amount: formatOrderTotal(proof.amount_rs),
                })
              : t("noAmount")}
            {proof.sender_name ? ` · ${proof.sender_name}` : ""}
          </p>

          {phase === "done" && createdOrder ? (
            <div className="mt-2">
              <p className="text-sm text-foreground">
                {needsReview ? t("createdNeedsReview") : t("created", {
                  service: createdOrder.service_name,
                })}
              </p>
              {needsReview && reviewDetail ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {reviewDetail}
                </p>
              ) : null}
              <Link
                href="/orders"
                className="mt-1 inline-block text-sm font-medium text-[#008069] hover:underline"
              >
                {t("viewOrder")}
              </Link>
            </div>
          ) : (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={phase === "confirming"}
                onClick={() => void confirm()}
              >
                {phase === "confirming"
                  ? t("confirming")
                  : t("confirmAction")}
              </Button>
              {phase === "error" ? (
                <span className="self-center text-xs text-red-600">
                  {t("failed")}
                </span>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
