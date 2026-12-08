"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Percent } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";

/** Shape of GET/PUT /api/sales/settings (Worker A contract). */
export interface SalesSettingsData {
  negotiation_max_discount_pct: number;
  loyalty_discount_pct: number;
  loyalty_min_delivered_orders: number;
  referral_discount_pct: number;
  referral_enabled: boolean;
}

const DEFAULTS: SalesSettingsData = {
  negotiation_max_discount_pct: 10,
  loyalty_discount_pct: 5,
  loyalty_min_delivered_orders: 2,
  referral_discount_pct: 5,
  referral_enabled: true,
};

function clampPct(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Discount settings — the caps and defaults the AI sales engine uses
 * when it negotiates, rewards loyalty and refers friends. Reads and
 * writes the account-scoped /api/sales/settings route; non-admins get
 * a read-only view, mirroring DealsSettings.
 */
export function SalesDiscountForm() {
  const t = useTranslations("Sales.settings");
  const { canEditSettings } = useAuth();

  const [settings, setSettings] = useState<SalesSettingsData>(DEFAULTS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState<SalesSettingsData | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/sales/settings", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      const s = { ...DEFAULTS, ...(data.settings ?? {}) } as SalesSettingsData;
      setSettings(s);
      setLoaded(s);
    } catch {
      toast.error(t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty =
    loaded !== null &&
    JSON.stringify(settings) !== JSON.stringify(loaded);

  async function handleSave() {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      const res = await fetch("/api/sales/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setLoaded(settings);
      toast.success(t("saved"));
    } catch {
      toast.error(t("saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  const set = <K extends keyof SalesSettingsData>(
    key: K,
    value: SalesSettingsData[K],
  ) => setSettings((prev) => ({ ...prev, [key]: value }));

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-foreground">
          <Percent className="size-4 text-primary" />
          {t("discountsTitle")}
        </CardTitle>
        <CardDescription className="text-muted-foreground">
          {t("discountsDesc")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-2">
                <Label className="text-muted-foreground">
                  {t("negotiationMaxDiscount")}
                </Label>
                <Input
                  type="number"
                  min={0}
                  max={100}
                  value={settings.negotiation_max_discount_pct}
                  onChange={(e) =>
                    set(
                      "negotiation_max_discount_pct",
                      clampPct(Number(e.target.value)),
                    )
                  }
                  disabled={!canEditSettings}
                  className="bg-muted text-foreground"
                />
                <p className="text-xs text-muted-foreground">
                  {t("negotiationMaxDiscountDesc")}
                </p>
              </div>
              <div className="grid gap-2">
                <Label className="text-muted-foreground">
                  {t("loyaltyDiscount")}
                </Label>
                <Input
                  type="number"
                  min={0}
                  max={100}
                  value={settings.loyalty_discount_pct}
                  onChange={(e) =>
                    set("loyalty_discount_pct", clampPct(Number(e.target.value)))
                  }
                  disabled={!canEditSettings}
                  className="bg-muted text-foreground"
                />
                <p className="text-xs text-muted-foreground">
                  {t("loyaltyDiscountDesc")}
                </p>
              </div>
              <div className="grid gap-2">
                <Label className="text-muted-foreground">
                  {t("loyaltyMinOrders")}
                </Label>
                <Input
                  type="number"
                  min={0}
                  value={settings.loyalty_min_delivered_orders}
                  onChange={(e) =>
                    set(
                      "loyalty_min_delivered_orders",
                      Math.max(0, Math.round(Number(e.target.value) || 0)),
                    )
                  }
                  disabled={!canEditSettings}
                  className="bg-muted text-foreground"
                />
                <p className="text-xs text-muted-foreground">
                  {t("loyaltyMinOrdersDesc")}
                </p>
              </div>
              <div className="grid gap-2">
                <Label className="text-muted-foreground">
                  {t("referralDiscount")}
                </Label>
                <Input
                  type="number"
                  min={0}
                  max={100}
                  value={settings.referral_discount_pct}
                  onChange={(e) =>
                    set("referral_discount_pct", clampPct(Number(e.target.value)))
                  }
                  disabled={!canEditSettings}
                  className="bg-muted text-foreground"
                />
                <p className="text-xs text-muted-foreground">
                  {t("referralDiscountDesc")}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2.5">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t("referralEnabled")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("referralEnabledDesc")}
                </p>
              </div>
              <Switch
                checked={settings.referral_enabled}
                onCheckedChange={(v) => set("referral_enabled", v)}
                disabled={!canEditSettings}
                aria-label={t("referralEnabled")}
              />
            </div>

            {!canEditSettings && (
              <p className="text-xs text-muted-foreground">
                {t("adminOnlyHint")}
              </p>
            )}

            {canEditSettings && (
              <Button
                onClick={handleSave}
                disabled={saving || !dirty}
                className="bg-primary text-primary-foreground hover:bg-primary/90"
              >
                {saving ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    {t("saving")}
                  </>
                ) : (
                  t("save")
                )}
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
