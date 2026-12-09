"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { Order, OrderStatus } from "@/lib/orders/types";
import { formatOrderTotal } from "@/lib/orders/format";

const STATUS_BADGE: Record<OrderStatus, string> = {
  order_placed: "bg-[#53BDEB]/10 text-sky-700",
  payment_done: "bg-amber-500/10 text-amber-700",
  delivered: "bg-[#E7F8F3] text-[#008069]",
  cancelled: "bg-red-500/10 text-red-600",
};

interface OrderCardProps {
  order: Order;
  /** Called with the fresh order after a successful status change. */
  onChanged?: (order: Order) => void;
}

/**
 * One order row: service, contact, quantity x unit price, total,
 * status, and the actions allowed from its current status.
 * Confirming payment from here is an explicit agent confirm, so it
 * works even when no proof image is attached.
 */
export function OrderCard({ order, onChanged }: OrderCardProps) {
  const t = useTranslations("Orders.card");
  const tStatus = useTranslations("Orders.status");
  const [busy, setBusy] = useState<string | null>(null);

  async function changeStatus(status: OrderStatus, extra?: object) {
    setBusy(status);
    try {
      const res = await fetch(`/api/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, ...extra }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastStatusFailed"));
        return;
      }
      toast.success(t("toastStatusUpdated"));
      onChanged?.(json.order as Order);
    } catch {
      toast.error(t("toastStatusFailed"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium text-foreground">{order.service_name}</p>
          <p className="text-sm text-muted-foreground">
            {order.contact?.name || order.contact?.phone || t("unknownContact")}
            {order.service_category ? ` · ${order.service_category}` : ""}
          </p>
          {order.needs_review && order.review_reason ? (
            <p className="mt-1 text-xs text-red-600">{order.review_reason}</p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Badge className={cn(STATUS_BADGE[order.status])}>
            {tStatus(order.status)}
          </Badge>
          {order.needs_review ? (
            <Badge className="bg-red-500/10 text-red-600">
              {t("needsReview")}
            </Badge>
          ) : null}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
        <span>
          {t("quantity", { count: order.quantity })} ×{" "}
          {formatOrderTotal(order.unit_price_rs)}
        </span>
        <span className="font-semibold text-foreground">
          {t("total", { amount: formatOrderTotal(order.total_rs) })}
        </span>
        <span>{new Date(order.created_at).toLocaleDateString()}</span>
        {order.payment_proof_message_id && order.status === "order_placed" && (
          <span className="text-amber-500">{t("paymentProofAttached")}</span>
        )}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {order.status === "order_placed" && (
          <Button
            size="sm"
            disabled={busy !== null}
            onClick={() =>
              void changeStatus("payment_done", { confirm_payment: true })
            }
          >
            {busy === "payment_done" ? t("updating") : t("confirmPayment")}
          </Button>
        )}
        {order.status === "payment_done" && (
          <Button
            size="sm"
            disabled={busy !== null}
            onClick={() => void changeStatus("delivered")}
          >
            {busy === "delivered" ? t("updating") : t("markDelivered")}
          </Button>
        )}
        {(order.status === "order_placed" ||
          order.status === "payment_done") && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null}
            onClick={() => void changeStatus("cancelled")}
          >
            {busy === "cancelled" ? t("updating") : t("cancelOrder")}
          </Button>
        )}
      </div>
    </div>
  );
}
