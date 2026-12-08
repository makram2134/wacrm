"use client";

import { useState, useEffect, useCallback } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Plus, ShoppingBag } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { OrderCard } from "@/components/orders/order-card";
import { NewOrderForm } from "@/components/orders/new-order-form";
import type { Order, OrderStatus } from "@/lib/orders/types";

type StatusFilter = "all" | OrderStatus;

const FILTERS: StatusFilter[] = [
  "all",
  "order_placed",
  "payment_done",
  "delivered",
  "cancelled",
];

/**
 * Orders list page (/orders): filter by status, per-order actions
 * (Confirm payment / Mark delivered / Cancel via OrderCard), and a
 * New Order dialog. Data comes from /api/orders — totals are
 * server-computed from the verified store price list.
 *
 * NOTE: the dashboard navigation entry for /orders is not added
 * here — the shell/nav file is outside this feature's scope.
 */
export default function OrdersPage() {
  const t = useTranslations("Orders.page");
  const tStatus = useTranslations("Orders.status");
  const [orders, setOrders] = useState<Order[]>([]);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);

  const loadOrders = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (filter !== "all") params.set("status", filter);
      const res = await fetch(`/api/orders?${params.toString()}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastLoadFailed"));
        setOrders([]);
        return;
      }
      setOrders((json.orders ?? []) as Order[]);
    } catch {
      toast.error(t("toastLoadFailed"));
      setOrders([]);
    } finally {
      setLoading(false);
    }
  }, [filter, t]);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  function handleChanged(updated: Order) {
    setOrders((prev) =>
      filter === "all"
        ? prev.map((o) => (o.id === updated.id ? updated : o))
        : prev.filter((o) => o.id !== updated.id),
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-xl font-semibold text-foreground">
          <ShoppingBag className="h-5 w-5 text-primary" />
          {t("title")}
        </h1>
        <Button onClick={() => setFormOpen(true)}>
          <Plus className="mr-1 h-4 w-4" />
          {t("newOrder")}
        </Button>
      </div>

      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Button
            key={f}
            size="sm"
            variant={filter === f ? "default" : "outline"}
            onClick={() => setFilter(f)}
          >
            {f === "all" ? t("filterAll") : tStatus(f)}
          </Button>
        ))}
      </div>

      {loading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-28 animate-pulse rounded-xl bg-muted/50"
            />
          ))}
        </div>
      ) : orders.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-20">
          <ShoppingBag className="h-12 w-12 text-muted-foreground" />
          <p className="mt-4 text-sm text-muted-foreground">{t("noOrders")}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {orders.map((order) => (
            <OrderCard
              key={order.id}
              order={order}
              onChanged={handleChanged}
            />
          ))}
        </div>
      )}

      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="sm:max-w-md border-border bg-popover">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {t("newOrder")}
            </DialogTitle>
          </DialogHeader>
          <NewOrderForm
            onCreated={(order) => {
              setFormOpen(false);
              setOrders((prev) =>
                filter === "all" || filter === "order_placed"
                  ? [order, ...prev]
                  : prev,
              );
            }}
            onCancel={() => setFormOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
