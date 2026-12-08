"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Pencil, Plus, Tag, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { extractList } from "./sales-helpers";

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
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** Promo code shape from GET/POST /api/sales/promo-codes (Worker A contract). */
export interface SalesPromoCode {
  id: string;
  code: string;
  discount_type: "percent" | "flat";
  discount_value: number;
  expires_at: string | null;
  max_uses: number | null;
  uses_count: number;
  is_active: boolean;
}

interface PromoDraft {
  id?: string;
  code: string;
  discount_type: "percent" | "flat";
  discount_value: number;
  expires_at: string;
  max_uses: string;
}

function emptyDraft(): PromoDraft {
  return {
    code: "",
    discount_type: "percent",
    discount_value: 0,
    expires_at: "",
    max_uses: "",
  };
}

function toDateInput(value: string | null): string {
  if (!value) return "";
  return value.slice(0, 10);
}

/**
 * Promo codes manager — codes the AI can share for a discount.
 * Deactivate uses DELETE per the brief. An empty expiry / max-uses
 * means no expiry / unlimited.
 */
export function SalesPromoCodes() {
  const t = useTranslations("Sales.promoCodes");
  const [codes, setCodes] = useState<SalesPromoCode[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<PromoDraft | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/sales/promo-codes", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setCodes(
        extractList<SalesPromoCode>(data, ["promo_codes", "codes", "items"]),
      );
    } catch {
      toast.error(t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => setDraft(emptyDraft());
  const openEdit = (c: SalesPromoCode) =>
    setDraft({
      id: c.id,
      code: c.code,
      discount_type: c.discount_type,
      discount_value: c.discount_value,
      expires_at: toDateInput(c.expires_at),
      max_uses: c.max_uses == null ? "" : String(c.max_uses),
    });

  const save = useCallback(async () => {
    if (!draft) return;
    if (!draft.code.trim()) {
      toast.error(t("codeRequired"));
      return;
    }
    if (!(draft.discount_value > 0)) {
      toast.error(t("valueRequired"));
      return;
    }
    if (
      draft.discount_type === "percent" &&
      draft.discount_value > 100
    ) {
      toast.error(t("valueRequired"));
      return;
    }

    const payload = {
      code: draft.code.trim().toUpperCase(),
      discount_type: draft.discount_type,
      discount_value: draft.discount_value,
      expires_at: draft.expires_at ? draft.expires_at : null,
      max_uses: draft.max_uses ? Math.max(1, Math.round(Number(draft.max_uses))) : null,
    };

    setSaving(true);
    try {
      const res = await fetch(
        draft.id
          ? `/api/sales/promo-codes/${draft.id}`
          : "/api/sales/promo-codes",
        {
          method: draft.id ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      toast.success(draft.id ? t("updated") : t("created"));
      setDraft(null);
      await load();
    } catch {
      toast.error(t("saveFailed"));
    } finally {
      setSaving(false);
    }
  }, [draft, load, t]);

  const deactivate = useCallback(
    async (c: SalesPromoCode) => {
      if (!window.confirm(t("deactivateConfirm"))) return;
      try {
        const res = await fetch(`/api/sales/promo-codes/${c.id}`, {
          method: "DELETE",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        toast.success(t("deactivated"));
        await load();
      } catch {
        toast.error(t("deleteFailed"));
      }
    },
    [load, t],
  );

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-foreground">
              <Tag className="size-4 text-primary" />
              {t("title")}
            </CardTitle>
            <CardDescription className="mt-1 text-muted-foreground">
              {t("description")}
            </CardDescription>
          </div>
          <Button onClick={openCreate} size="sm">
            <Plus className="mr-1 h-4 w-4" />
            {t("create")}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : codes.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
            {t("empty")}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {codes.map((c) => (
              <li
                key={c.id}
                className="flex items-start gap-3 rounded-lg border border-border bg-card p-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    {c.code}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {c.discount_type === "percent"
                      ? `${c.discount_value}%`
                      : `Rs ${c.discount_value}`}
                    {" · "}
                    {c.expires_at
                      ? new Date(c.expires_at).toLocaleDateString()
                      : t("noExpiry")}
                    {" · "}
                    {c.max_uses == null
                      ? t("usesCountUnlimited", { used: c.uses_count })
                      : t("usesCount", { used: c.uses_count, max: c.max_uses })}
                  </p>
                </div>
                <span
                  className={
                    c.is_active
                      ? "shrink-0 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                      : "shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                  }
                >
                  {c.is_active ? t("active") : t("inactive")}
                </span>
                <div className="flex shrink-0 gap-1">
                  <Button variant="ghost" size="icon-sm" onClick={() => openEdit(c)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  {c.is_active && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => deactivate(c)}
                      className="text-red-400 hover:bg-red-500/10 hover:text-red-300"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <Dialog open={!!draft} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{draft?.id ? t("edit") : t("create")}</DialogTitle>
          </DialogHeader>
          {draft && (
            <div className="max-h-[70vh] space-y-4 overflow-y-auto">
              <div className="grid gap-2">
                <Label className="text-muted-foreground">{t("code")}</Label>
                <Input
                  value={draft.code}
                  onChange={(e) => setDraft({ ...draft, code: e.target.value })}
                  placeholder={t("codePlaceholder")}
                  className="bg-muted font-mono text-foreground"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-2">
                  <Label className="text-muted-foreground">{t("discountType")}</Label>
                  <select
                    value={draft.discount_type}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        discount_type: e.target.value as PromoDraft["discount_type"],
                      })
                    }
                    className="h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
                  >
                    <option value="percent">{t("discountTypePercent")}</option>
                    <option value="flat">{t("discountTypeFlat")}</option>
                  </select>
                </div>
                <div className="grid gap-2">
                  <Label className="text-muted-foreground">{t("discountValue")}</Label>
                  <Input
                    type="number"
                    min={0}
                    max={draft.discount_type === "percent" ? 100 : undefined}
                    value={draft.discount_value || ""}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        discount_value: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                    className="bg-muted text-foreground"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-2">
                  <Label className="text-muted-foreground">{t("expiresAt")}</Label>
                  <Input
                    type="date"
                    value={draft.expires_at}
                    onChange={(e) =>
                      setDraft({ ...draft, expires_at: e.target.value })
                    }
                    className="bg-muted text-foreground"
                  />
                </div>
                <div className="grid gap-2">
                  <Label className="text-muted-foreground">
                    {t("maxUses")} ({t("unlimitedUses")})
                  </Label>
                  <Input
                    type="number"
                    min={0}
                    value={draft.max_uses}
                    onChange={(e) =>
                      setDraft({ ...draft, max_uses: e.target.value })
                    }
                    placeholder={t("unlimitedUses")}
                    className="bg-muted text-foreground"
                  />
                </div>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDraft(null)} disabled={saving}>
              {t("cancel")}
            </Button>
            <Button onClick={save} disabled={saving}>
              {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t("save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
