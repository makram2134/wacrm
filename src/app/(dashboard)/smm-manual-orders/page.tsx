"use client";

import { useState, useEffect, useCallback } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  Copy,
  Link2,
  Plus,
  Settings2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type {
  ManualOrder,
  ManualOrderStatus,
  ServiceLinkType,
  SmmSettingsPublic,
} from "@/lib/smm/types";

type StatusFilter = "all" | ManualOrderStatus;

const FILTERS: StatusFilter[] = [
  "all",
  "awaiting_order_id",
  "placed",
  "pending",
  "in_progress",
  "processing",
  "completed",
  "partial",
  "canceled",
];

const SERVICE_TYPE_KEYS: Record<ServiceLinkType, string> = {
  tiktok_video: "serviceTikTokVideo",
  youtube_video: "serviceYouTubeVideo",
  instagram_post: "serviceInstagramPost",
  instagram_reel: "serviceInstagramReel",
  facebook_post: "serviceFacebookPost",
  facebook_page: "serviceFacebookPage",
  generic_url: "serviceGenericUrl",
};

const STATUS_KEYS: Record<ManualOrderStatus, string> = {
  awaiting_order_id: "statusAwaitingOrderId",
  placed: "statusPlaced",
  pending: "statusPending",
  in_progress: "statusInProgress",
  processing: "statusProcessing",
  completed: "statusCompleted",
  partial: "statusPartial",
  canceled: "statusCanceled",
};

const STATUS_BADGE: Record<ManualOrderStatus, string> = {
  awaiting_order_id:
    "border-amber-500/40 bg-amber-500/10 text-amber-700",
  placed: "border-sky-500/40 bg-sky-500/10 text-sky-700",
  pending: "border-slate-500/40 bg-slate-500/10 text-slate-700",
  in_progress: "border-blue-500/40 bg-blue-500/10 text-blue-700",
  processing: "border-blue-500/40 bg-blue-500/10 text-blue-700",
  completed: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700",
  partial: "border-orange-500/40 bg-orange-500/10 text-orange-700",
  canceled: "border-red-500/40 bg-red-500/10 text-red-700",
};

/**
 * Manual – Confirmed Payment but Not Ordered (Feature 9).
 *
 * The owner's workflow, in order: open this section → copy the
 * customer's service link → place the order on the SMM panel by
 * hand → copy the Order ID from the panel → "Add Order ID" beside
 * that customer's link → paste the Order ID → Save. The status
 * runner then monitors the panel and the AI notifies the customer.
 *
 * Entries appear here automatically: when a payment is confirmed
 * for an order and the customer then sends a service link, the
 * webhook queues it (one entry per order, latest link wins).
 */
export default function SmmManualOrdersPage() {
  const t = useTranslations("SmmManualOrders.page");
  const [orders, setOrders] = useState<ManualOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [settings, setSettings] = useState<SmmSettingsPublic | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [panelType, setPanelType] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [dialogOrder, setDialogOrder] = useState<ManualOrder | null>(null);
  const [panelOrderId, setPanelOrderId] = useState("");
  const [savingOrderId, setSavingOrderId] = useState(false);

  const loadOrders = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (filter !== "all") params.set("status", filter);
      const res = await fetch(`/api/smm/manual-orders?${params.toString()}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastLoadFailed"));
        setOrders([]);
        return;
      }
      setOrders((json.orders ?? []) as ManualOrder[]);
    } catch {
      toast.error(t("toastLoadFailed"));
      setOrders([]);
    } finally {
      setLoading(false);
    }
  }, [filter, t]);

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch("/api/smm/settings");
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.settings) return;
      const s = json.settings as SmmSettingsPublic;
      setSettings(s);
      setBaseUrl(s.api_base_url ?? "");
      setPanelType(s.panel_type ?? "");
    } catch {
      // Fail-open — the queue works without panel settings.
    }
  }, []);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  async function copyLink(order: ManualOrder) {
    try {
      await navigator.clipboard.writeText(order.service_link);
      setCopiedId(order.id);
      toast.success(t("toastLinkCopied"));
      window.setTimeout(() => {
        setCopiedId((current) => (current === order.id ? null : current));
      }, 2000);
    } catch {
      toast.error(t("toastCopyFailed"));
    }
  }

  async function saveSettings() {
    setSavingSettings(true);
    try {
      const res = await fetch("/api/smm/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_base_url: baseUrl,
          // Empty key keeps the stored key (the API never returns it).
          api_key: apiKey === "" ? undefined : apiKey,
          panel_type: panelType,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastSettingsFailed"));
        return;
      }
      setSettings(json.settings as SmmSettingsPublic);
      setApiKey("");
      toast.success(t("toastSettingsSaved"));
    } catch {
      toast.error(t("toastSettingsFailed"));
    } finally {
      setSavingSettings(false);
    }
  }

  async function testConnection() {
    setTestingConnection(true);
    setTestResult(null);
    try {
      const res = await fetch("/api/smm/settings/test", {
        method: "POST",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTestResult(t("testFailed"));
        return;
      }
      if (json.ok) {
        setTestResult(
          json.balance
            ? t("testOkWithBalance", {
                balance: json.balance as string,
                currency: (json.currency as string | null) ?? "",
              })
            : t("testOk"),
        );
      } else if (json.configured === false) {
        setTestResult(t("testNotConfigured"));
      } else {
        setTestResult(
          json.error ? `${t("testFailed")} (${json.error as string})` : t("testFailed"),
        );
      }
    } catch {
      setTestResult(t("testFailed"));
    } finally {
      setTestingConnection(false);
    }
  }

  async function savePanelOrderId() {
    if (!dialogOrder) return;
    setSavingOrderId(true);
    try {
      const res = await fetch(`/api/smm/manual-orders/${dialogOrder.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ panel_order_id: panelOrderId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastOrderIdFailed"));
        return;
      }
      const updated = json.order as ManualOrder;
      setOrders((prev) =>
        prev.map((o) => (o.id === updated.id ? updated : o)),
      );
      setDialogOrder(null);
      setPanelOrderId("");
      toast.success(t("toastOrderIdSaved"));
    } catch {
      toast.error(t("toastOrderIdFailed"));
    } finally {
      setSavingOrderId(false);
    }
  }

  return (
    <div className="flex flex-col gap-6 p-4 lg:p-6">
      <div>
        <h1 className="text-xl font-semibold text-foreground">{t("title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>

      {/* SMM panel API settings — config-gated. Until the owner
          provides his panel's API docs, status checking stays "not
          configured" and this queue + Add Order ID work on their own. */}
      <section className="rounded-lg border border-border bg-card p-4">
        <div className="flex items-center gap-2">
          <Settings2 className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">
            {t("settingsTitle")}
          </h2>
        </div>
        {settings && !settings.configured ? (
          <p className="mt-2 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {t("notConfiguredWarning")}
          </p>
        ) : null}
        <p className="mt-2 text-xs text-muted-foreground">
          {t("settingsHint")}
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="smm-base-url">{t("apiBaseUrl")}</Label>
            <Input
              id="smm-base-url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={t("apiBaseUrlPlaceholder")}
              inputMode="url"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="smm-api-key">{t("apiKey")}</Label>
            <Input
              id="smm-api-key"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                settings?.has_api_key
                  ? t("apiKeySavedPlaceholder")
                  : t("apiKeyPlaceholder")
              }
              autoComplete="off"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="smm-panel-type">{t("panelType")}</Label>
            <Input
              id="smm-panel-type"
              value={panelType}
              onChange={(e) => setPanelType(e.target.value)}
              placeholder={t("panelTypePlaceholder")}
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button onClick={() => void saveSettings()} disabled={savingSettings}>
            {savingSettings ? t("saving") : t("saveSettings")}
          </Button>
          <Button
            variant="outline"
            onClick={() => void testConnection()}
            disabled={testingConnection || !settings?.configured}
          >
            {testingConnection ? t("testing") : t("testConnection")}
          </Button>
          {settings?.configured ? (
            <span className="text-xs font-medium text-emerald-700">
              {t("configuredBadge")}
            </span>
          ) : null}
          {testResult ? (
            <span className="text-xs text-muted-foreground">{testResult}</span>
          ) : null}
        </div>
      </section>

      {/* Status filter */}
      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Button
            key={f}
            variant={filter === f ? "default" : "outline"}
            size="sm"
            onClick={() => setFilter(f)}
          >
            {f === "all" ? t("filterAll") : t(STATUS_KEYS[f] as never)}
          </Button>
        ))}
      </div>

      {/* Queue */}
      {loading ? (
        <p className="text-sm text-muted-foreground">{t("loading")}</p>
      ) : orders.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          {t("noOrders")}
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {orders.map((order) => (
            <li
              key={order.id}
              className="rounded-lg border border-border bg-card p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold text-foreground">
                    {order.contact?.name ?? t("unknownContact")}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {order.contact?.phone ?? ""}
                    {order.service_name ? ` · ${order.service_name}` : ""}
                  </p>
                </div>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${STATUS_BADGE[order.status]}`}
                >
                  {t(STATUS_KEYS[order.status] as never)}
                </span>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <span className="rounded-md bg-muted px-2 py-1 text-xs font-medium text-muted-foreground">
                  {t(SERVICE_TYPE_KEYS[order.service_type] as never)}
                </span>
                <a
                  href={order.service_link}
                  target="_blank"
                  rel="noreferrer"
                  className="flex min-w-0 flex-1 items-center gap-1 truncate text-sm text-primary hover:underline"
                >
                  <Link2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{order.service_link}</span>
                </a>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void copyLink(order)}
                >
                  {copiedId === order.id ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedId === order.id ? t("copied") : t("copyLink")}
                </Button>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {order.panel_order_id ? (
                  <span>
                    {t("panelOrderId")}:{" "}
                    <span className="font-medium text-foreground">
                      {order.panel_order_id}
                    </span>
                  </span>
                ) : null}
                {order.last_panel_status ? (
                  <span>
                    {t("lastPanelStatus")}: {order.last_panel_status}
                  </span>
                ) : null}
                {order.last_checked_at ? (
                  <span>
                    {t("lastChecked")}:{" "}
                    {new Date(order.last_checked_at).toLocaleString()}
                  </span>
                ) : null}
              </div>

              {(order.status === "awaiting_order_id" ||
                order.status === "placed") && (
                <div className="mt-3">
                  <Button
                    size="sm"
                    onClick={() => {
                      setDialogOrder(order);
                      setPanelOrderId(order.panel_order_id ?? "");
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("addOrderId")}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* Add Order ID dialog */}
      <Dialog
        open={dialogOrder !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDialogOrder(null);
            setPanelOrderId("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("addOrderIdTitle")}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {t("addOrderIdHint")}
          </p>
          <div className="mt-2 flex flex-col gap-1.5">
            <Label htmlFor="panel-order-id">{t("panelOrderId")}</Label>
            <Input
              id="panel-order-id"
              value={panelOrderId}
              onChange={(e) => setPanelOrderId(e.target.value)}
              placeholder={t("orderIdPlaceholder")}
              autoComplete="off"
            />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setDialogOrder(null);
                setPanelOrderId("");
              }}
            >
              {t("cancel")}
            </Button>
            <Button onClick={() => void savePanelOrderId()} disabled={savingOrderId}>
              {savingOrderId ? t("saving") : t("saveOrderId")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
