"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Receipt } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Order } from "@/lib/orders/types";
import { formatOrderTotal } from "@/lib/orders/format";

interface PaymentProofBannerProps {
  /** Open order_placed order whose proof image this banner is for. */
  order: Order;
  /**
   * Called after the agent resolves the proof: with the updated
   * order on Confirm payment, with null on Not payment (proof
   * detached — the banner should disappear).
   */
  onResolved?: (order: Order | null) => void;
}

/**
 * Inline card shown under a message flagged as payment proof for an
 * open order: order summary + Confirm payment / Not payment.
 * Confirming moves the order to Payment Done; Not payment detaches
 * the image as proof and leaves the order placed.
 */
export function PaymentProofBanner({
  order,
  onResolved,
}: PaymentProofBannerProps) {
  const t = useTranslations("Orders.banner");
  const [busy, setBusy] = useState<string | null>(null);

  async function resolve(action: "confirm" | "not-payment") {
    setBusy(action);
    try {
      const res = await fetch(`/api/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          action === "confirm"
            ? { status: "payment_done" }
            : { clear_payment_proof: true },
        ),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastFailed"));
        return;
      }
      toast.success(
        action === "confirm" ? t("toastConfirmed") : t("toastNotPayment"),
      );
      onResolved?.(action === "confirm" ? (json.order as Order) : null);
    } catch {
      toast.error(t("toastFailed"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
      <div className="flex items-start gap-2">
        <Receipt className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">
            {t("title")}
          </p>
          <p className="text-sm text-muted-foreground">
            {order.service_name} · {order.quantity} ×{" "}
            {formatOrderTotal(order.unit_price_rs)} ={" "}
            <span className="font-semibold text-foreground">
              {formatOrderTotal(order.total_rs)}
            </span>
          </p>
          <p className="text-xs text-muted-foreground">
            {order.contact?.name || order.contact?.phone || ""}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy !== null}
              onClick={() => void resolve("confirm")}
            >
              {busy === "confirm" ? t("updating") : t("confirmPayment")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void resolve("not-payment")}
            >
              {busy === "not-payment" ? t("updating") : t("notPayment")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
