"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { AlertTriangle, Plus, ShoppingBag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { OrderCard } from "@/components/orders/order-card";
import { NewOrderForm } from "@/components/orders/new-order-form";
import type { Order, OrderStatus } from "@/lib/orders/types";
import { formatOrderTotal } from "@/lib/orders/format";
import { uploadAccountMedia } from "@/lib/storage/upload-media";
import {
  DELIVERY_PROOF_BUCKET,
  DELIVERY_PROOF_MAX_BYTES,
  DELIVERY_PROOF_SUBFOLDER,
  validateProofImageFile,
} from "@/lib/orders/delivery-proof-upload";
import type { PaymentAlert, PaymentAlertType } from "@/lib/payments/alerts";

type StatusFilter = "all" | OrderStatus;

const FILTERS: StatusFilter[] = [
  "all",
  "order_placed",
  "payment_done",
  "delivered",
  "cancelled",
];

/** Orders rows carry wallet_deducted_rs (Phase 2); the shared Order
 * type does not declare it yet, so read it through this extension. */
type OrderWithWallet = Order & { wallet_deducted_rs?: number | null };

interface InstallmentRow {
  id: string;
  installment_no: number;
  amount_rs: number;
  due_date: string;
  status: string;
  paid_at: string | null;
}

/** Phase 4 (Worker B): per-order experience extras. */
interface OverdueInfo {
  expected_delivery_at: string;
  overdue_hours: number;
}

interface FeedbackRow {
  order_id: string;
  rating: number;
  comment: string | null;
}

interface ProofRow {
  id: string;
  kind: string;
  media_url: string | null;
  note: string | null;
  created_at: string;
}

function renderStars(rating: number): string {
  return '★'.repeat(rating) + '☆'.repeat(Math.max(0, 5 - rating));
}

const ALERT_TYPE_KEYS: Record<PaymentAlertType, string> = {
  duplicate_screenshot: "alertTypeDuplicateScreenshot",
  amount_mismatch: "alertTypeAmountMismatch",
  sender_mismatch: "alertTypeSenderMismatch",
  fake_screenshot_suspect: "alertTypeFakeScreenshot",
};

/**
 * Per-order extras, rendered as a compact strip under the OrderCard:
 * wallet deduction (when > 0), an installments summary (when the
 * installments API returns rows), and a "Request refund" action
 * opening a small inline form (POST /api/orders/[id]/refund).
 * All fetches fail open — the strip hides what it cannot load.
 *
 * Phase 4 adds, alongside: a delivery-overdue badge (when the
 * order is in the delay-alerts list), the recorded 1–5 star
 * feedback (when present), and — for delivered orders only — the
 * attached delivery proofs plus an attach-proof form
 * (POST /api/experience/delivery-proof).
 */
function OrderExtras({
  order,
  overdue,
  feedback,
}: {
  order: OrderWithWallet;
  overdue?: OverdueInfo | null;
  feedback?: FeedbackRow | null;
}) {
  const t = useTranslations("Orders.page");
  const [installments, setInstallments] = useState<InstallmentRow[] | null>(
    null
  );
  const [refundOpen, setRefundOpen] = useState(false);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [refundBusy, setRefundBusy] = useState(false);
  // Delivery proof (delivered orders only; fail-open like the rest).
  const [proofs, setProofs] = useState<ProofRow[] | null>(null);
  const [proofOpen, setProofOpen] = useState(false);
  const [proofKind, setProofKind] = useState<'screenshot' | 'note'>(
    'screenshot'
  );
  const [proofUrl, setProofUrl] = useState('');
  const [proofNote, setProofNote] = useState('');
  const [proofBusy, setProofBusy] = useState(false);
  // Gallery upload for the screenshot proof: the picked image is
  // uploaded to the shared chat-media bucket and its public URL
  // fills the URL field below, so the save path is unchanged and a
  // pasted URL still works exactly as before.
  const [proofUploading, setProofUploading] = useState(false);
  const proofFileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (order.status !== 'delivered') return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(
          `/api/experience/delivery-proof?order_id=${order.id}`
        );
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (!cancelled && Array.isArray(json.proofs)) {
          setProofs(json.proofs as ProofRow[]);
        }
      } catch {
        // Fail-open: no proof list when the API is down.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [order.id, order.status]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/orders/${order.id}/installments`);
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (!cancelled && Array.isArray(json.installments)) {
          setInstallments(json.installments as InstallmentRow[]);
        }
      } catch {
        // Fail-open: no installments summary when the API is down.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [order.id]);

  const wallet = order.wallet_deducted_rs ?? 0;
  const paidCount =
    installments?.filter((i) => i.status === "paid").length ?? 0;
  const nextDue = installments
    ?.filter((i) => i.status !== "paid")
    .sort((a, b) => a.due_date.localeCompare(b.due_date))[0];

  async function submitRefund() {
    const amount = Number(refundAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error(t("toastRefundInvalidAmount"));
      return;
    }
    setRefundBusy(true);
    try {
      const res = await fetch(`/api/orders/${order.id}/refund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount_rs: amount,
          ...(refundReason.trim() ? { reason: refundReason.trim() } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastRefundFailed"));
        return;
      }
      toast.success(t("toastRefundRequested"));
      setRefundOpen(false);
      setRefundAmount("");
      setRefundReason("");
    } catch {
      toast.error(t("toastRefundFailed"));
    } finally {
      setRefundBusy(false);
    }
  }

  /** Gallery upload for a screenshot proof: validate the picked
   * file (image only, ≤5 MB), upload it to the shared chat-media
   * bucket, and fill the Screenshot URL field with the public URL.
   * The save below is unchanged — a pasted URL still works. */
  async function handleProofImageUpload(file: File | undefined) {
    if (!file || proofUploading) return;
    const invalid = validateProofImageFile(file);
    if (invalid === 'not-image') {
      toast.error(t('proofUploadNotImage'));
      return;
    }
    if (invalid === 'too-large') {
      toast.error(
        t('proofUploadTooLarge', {
          maxMb: Math.round(DELIVERY_PROOF_MAX_BYTES / 1024 / 1024),
        })
      );
      return;
    }
    setProofUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia(
        DELIVERY_PROOF_BUCKET,
        file,
        DELIVERY_PROOF_SUBFOLDER
      );
      setProofUrl(publicUrl);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t('proofUploadFailed')
      );
    } finally {
      setProofUploading(false);
      // Let the owner pick the same file again after a failure.
      if (proofFileRef.current) proofFileRef.current.value = '';
    }
  }

  async function submitProof() {    setProofBusy(true);
    try {
      const res = await fetch('/api/experience/delivery-proof', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          order_id: order.id,
          kind: proofKind,
          ...(proofKind === 'screenshot'
            ? { media_url: proofUrl.trim() }
            : { note: proofNote.trim() }),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('toastProofFailed'));
        return;
      }
      toast.success(t('toastProofSaved'));
      setProofs((prev) => [json.proof as ProofRow, ...(prev ?? [])]);
      setProofOpen(false);
      setProofUrl('');
      setProofNote('');
    } catch {
      toast.error(t('toastProofFailed'));
    } finally {
      setProofBusy(false);
    }
  }

  return (
    <div className="border-border bg-card mt-2 rounded-xl border px-4 py-3">
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        {wallet > 0 && (
          <span>
            {t("walletDeducted", { amount: formatOrderTotal(wallet) })}
          </span>
        )}
        {installments && installments.length > 0 && (
          <span>
            {t("installmentsSummary", {
              paid: paidCount,
              total: installments.length,
            })}
            {nextDue
              ? ` · ${t('installmentsNextDue', {
                  date: new Date(nextDue.due_date).toLocaleDateString(),
                })}`
              : ""}
          </span>
        )}
        {overdue && (
          <span className="font-medium text-amber-600">
            {t('deliveryOverdue', {
              date: new Date(
                overdue.expected_delivery_at
              ).toLocaleDateString(),
              hours: overdue.overdue_hours,
            })}
          </span>
        )}
        {feedback && (
          <span>
            {t('feedbackRating', {
              stars: renderStars(feedback.rating),
              rating: feedback.rating,
            })}
            {feedback.comment ? ` · ${feedback.comment}` : ''}
          </span>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={refundBusy}
          onClick={() => setRefundOpen((open) => !open)}
        >
          {t("requestRefund")}
        </Button>
      </div>

      {order.status === 'delivered' && (
        <div className="text-muted-foreground mt-3 space-y-2 border-t pt-3 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="text-foreground font-medium">
              {t('proofTitle')}
            </span>
            {proofs && proofs.length > 0 ? (
              proofs.map((proof) => (
                <span key={proof.id}>
                  {proof.kind === 'screenshot' && proof.media_url ? (
                    <a
                      href={proof.media_url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-primary hover:underline"
                    >
                      {t('proofViewScreenshot')}
                    </a>
                  ) : (
                    proof.note
                  )}
                </span>
              ))
            ) : (
              <span>{t('proofNone')}</span>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={proofBusy}
              onClick={() => setProofOpen((open) => !open)}
            >
              {t('proofAdd')}
            </Button>
          </div>

          {proofOpen && (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`proof-kind-${order.id}`}>
                    {t('proofKindLabel')}
                  </Label>
                  <select
                    id={`proof-kind-${order.id}`}
                    value={proofKind}
                    onChange={(e) =>
                      setProofKind(
                        e.target.value as 'screenshot' | 'note'
                      )
                    }
                    className="border-border bg-background text-foreground flex h-9 w-full rounded-md border px-3 py-1 text-sm shadow-xs outline-none"
                  >
                    <option value="screenshot">
                      {t('proofKindScreenshot')}
                    </option>
                    <option value="note">{t('proofKindNote')}</option>
                  </select>
                </div>
                {proofKind === 'screenshot' ? (
                  <div className="space-y-1">
                    <Label htmlFor={`proof-url-${order.id}`}>
                      {t('proofMediaUrl')}
                    </Label>
                    <Input
                      id={`proof-url-${order.id}`}
                      value={proofUrl}
                      onChange={(e) => setProofUrl(e.target.value)}
                      placeholder={t('proofMediaUrlPlaceholder')}
                    />
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        ref={proofFileRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        aria-label={t('proofUpload')}
                        onChange={(e) =>
                          void handleProofImageUpload(
                            e.target.files?.[0]
                          )
                        }
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={proofBusy || proofUploading}
                        onClick={() => proofFileRef.current?.click()}
                      >
                        {proofUploading
                          ? t('proofUploading')
                          : t('proofUpload')}
                      </Button>
                      {proofUrl.trim() ? (
                        <a
                          href={proofUrl.trim()}
                          target="_blank"
                          rel="noreferrer"
                          className="text-primary text-xs hover:underline"
                        >
                          {t('proofViewScreenshot')}
                        </a>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <Label htmlFor={`proof-note-${order.id}`}>
                      {t('proofNote')}
                    </Label>
                    <Input
                      id={`proof-note-${order.id}`}
                      value={proofNote}
                      onChange={(e) => setProofNote(e.target.value)}
                      placeholder={t('proofNotePlaceholder')}
                    />
                  </div>
                )}
              </div>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={proofBusy}
                  onClick={() => void submitProof()}
                >
                  {proofBusy ? t('proofSaving') : t('proofSubmit')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={proofBusy}
                  onClick={() => setProofOpen(false)}
                >
                  {t('cancelRefund')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {refundOpen && (
        <div className="border-border mt-3 space-y-3 border-t pt-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`refund-amount-${order.id}`}>
                {t("refundAmount")}
              </Label>
              <Input
                id={`refund-amount-${order.id}`}
                type="number"
                min={1}
                inputMode="numeric"
                value={refundAmount}
                onChange={(e) => setRefundAmount(e.target.value)}
                placeholder={t("refundAmountPlaceholder")}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`refund-reason-${order.id}`}>
                {t("refundReason")}
              </Label>
              <Input
                id={`refund-reason-${order.id}`}
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder={t("refundReasonPlaceholder")}
              />
            </div>
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={refundBusy}
              onClick={() => void submitRefund()}
            >
              {refundBusy ? t("requestingRefund") : t("submitRefund")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={refundBusy}
              onClick={() => setRefundOpen(false)}
            >
              {t("cancelRefund")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Orders list page (/orders): filter by status, per-order actions
 * (Confirm payment / Mark delivered / Cancel via OrderCard), and a
 * New Order dialog. Data comes from /api/orders — totals are
 * server-computed from the verified store price list.
 *
 * Phase 2 adds: a "Payment alerts" section at the top when open
 * alerts exist (Resolve/Dismiss via /api/payments/alerts), and
 * per-order wallet / refund / installments extras under each card.
 * Both sections fail open — they hide when their API is unavailable.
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
  const [alerts, setAlerts] = useState<PaymentAlert[]>([]);
  const [alertBusy, setAlertBusy] = useState<string | null>(null);
  // Phase 4 (Worker B): overdue map, feedback map, pending-feedback
  // list. All fail-open — the page works without them.
  const [overdueByOrder, setOverdueByOrder] = useState<
    Record<string, OverdueInfo>
  >({});
  const [feedbackByOrder, setFeedbackByOrder] = useState<
    Record<string, FeedbackRow>
  >({});
  const [pendingFeedback, setPendingFeedback] = useState<Order[]>([]);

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

  // Payment alerts: fail-open — the section simply stays hidden
  // when the API is unavailable.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/payments/alerts");
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (!cancelled && Array.isArray(json.alerts)) {
          setAlerts(json.alerts as PaymentAlert[]);
        }
      } catch {
        // Fail-open: no alerts section when the API is down.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Delay alerts, feedback ratings, pending feedback: fail-open —
  // the badges and sections simply stay hidden when the APIs are
  // unavailable (e.g. Phase 4 migration not applied yet).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/experience/delay-alerts");
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (cancelled || !Array.isArray(json.overdue)) return;
        const map: Record<string, OverdueInfo> = {};
        for (const row of json.overdue as Array<{
          order: { id: string };
          expected_delivery_at: string;
          overdue_hours: number;
        }>) {
          map[row.order.id] = {
            expected_delivery_at: row.expected_delivery_at,
            overdue_hours: row.overdue_hours,
          };
        }
        setOverdueByOrder(map);
      } catch {
        // Fail-open.
      }
    })();
    void (async () => {
      try {
        const res = await fetch("/api/experience/feedback");
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (cancelled || !Array.isArray(json.feedback)) return;
        const map: Record<string, FeedbackRow> = {};
        for (const row of json.feedback as FeedbackRow[]) {
          map[row.order_id] = row;
        }
        setFeedbackByOrder(map);
      } catch {
        // Fail-open.
      }
    })();
    void (async () => {
      try {
        const res = await fetch("/api/experience/feedback?pending=true");
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (!cancelled && Array.isArray(json.pending)) {
          setPendingFeedback(json.pending as Order[]);
        }
      } catch {
        // Fail-open.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function resolveAlert(
    alertId: string,
    status: "resolved" | "dismissed"
  ) {
    setAlertBusy(alertId);
    try {
      const res = await fetch("/api/payments/alerts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alert_id: alertId, status }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastAlertFailed"));
        return;
      }
      toast.success(t("toastAlertUpdated"));
      setAlerts((prev) => prev.filter((a) => a.id !== alertId));
    } catch {
      toast.error(t("toastAlertFailed"));
    } finally {
      setAlertBusy(null);
    }
  }

  function handleChanged(updated: Order) {
    setOrders((prev) =>
      filter === "all"
        ? prev.map((o) => (o.id === updated.id ? updated : o))
        : prev.filter((o) => o.id !== updated.id)
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-foreground flex items-center gap-2 text-xl font-semibold">
          <ShoppingBag className="text-primary h-5 w-5" />
          {t("title")}
        </h1>
        <Button onClick={() => setFormOpen(true)}>
          <Plus className="mr-1 h-4 w-4" />
          {t("newOrder")}
        </Button>
      </div>

      {alerts.length > 0 && (
        <div className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-500/5 p-4">
          <h2 className="text-foreground flex items-center gap-2 text-sm font-semibold">
            <AlertTriangle className="h-4 w-4 text-amber-500" />
            {t("alertsTitle")}
          </h2>
          {alerts.map((alert) => (
            <div
              key={alert.id}
              className="border-border bg-card flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2"
            >
              <div className="min-w-0">
                <p className="text-foreground text-sm font-medium">
                  {t(ALERT_TYPE_KEYS[alert.alert_type])}
                </p>
                {alert.detail && (
                  <p className="text-muted-foreground text-sm">
                    {alert.detail}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 gap-2">
                <Button
                  size="sm"
                  disabled={alertBusy !== null}
                  onClick={() => void resolveAlert(alert.id, "resolved")}
                >
                  {t("alertResolve")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={alertBusy !== null}
                  onClick={() => void resolveAlert(alert.id, "dismissed")}
                >
                  {t("alertDismiss")}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {pendingFeedback.length > 0 && (
        <div className="space-y-3 rounded-xl border border-sky-500/40 bg-sky-500/5 p-4">
          <h2 className="text-foreground text-sm font-semibold">
            {t("pendingFeedbackTitle")}
          </h2>
          <p className="text-muted-foreground text-sm">
            {t("pendingFeedbackHint")}
          </p>
          {pendingFeedback.map((order) => (
            <div
              key={order.id}
              className="border-border bg-card flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2"
            >
              <div className="min-w-0">
                <p className="text-foreground text-sm font-medium">
                  {order.service_name}
                </p>
                <p className="text-muted-foreground text-sm">
                  {new Date(order.created_at).toLocaleDateString()}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}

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
              className="bg-muted/50 h-28 animate-pulse rounded-xl"
            />
          ))}
        </div>
      ) : orders.length === 0 ? (
        <div className="border-border flex flex-col items-center justify-center rounded-xl border border-dashed py-20">
          <ShoppingBag className="text-muted-foreground h-12 w-12" />
          <p className="text-muted-foreground mt-4 text-sm">{t("noOrders")}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {orders.map((order) => (
            <div key={order.id}>
              <OrderCard order={order} onChanged={handleChanged} />
              <OrderExtras
                order={order as OrderWithWallet}
                overdue={overdueByOrder[order.id] ?? null}
                feedback={feedbackByOrder[order.id] ?? null}
              />
            </div>
          ))}
        </div>
      )}

      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="border-border bg-popover sm:max-w-md">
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
                  : prev
              );
            }}
            onCancel={() => setFormOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
