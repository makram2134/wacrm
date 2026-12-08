"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Package, Pencil, Plus, Trash2, X } from "lucide-react";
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

/** Bundle shape from GET/POST /api/sales/bundles (Worker A contract). */
export interface SalesBundleItem {
  service_name: string;
  quantity: number;
  unit_price_rs: number;
}

export interface SalesBundle {
  id: string;
  name: string;
  items: SalesBundleItem[];
  bundle_price_rs: number;
  is_active: boolean;
}

/** Store price list entry from GET /api/orders/prices. */
interface StorePriceEntry {
  name: string;
  prices: number[];
}

interface ItemDraft {
  service_name: string;
  quantity: number;
  unit_price_rs: number;
}

interface BundleDraft {
  id?: string;
  name: string;
  bundle_price_rs: number;
  items: ItemDraft[];
}

function emptyDraft(): BundleDraft {
  return {
    name: "",
    bundle_price_rs: 0,
    items: [{ service_name: "", quantity: 1, unit_price_rs: 0 }],
  };
}

/**
 * Bundles manager — group store services into one discounted price the
 * AI can offer. Service names are validated client-side against the
 * store price list (GET /api/orders/prices); if that list can't be
 * loaded the names are plain text and only the hint shows, never a
 * hard block. Deactivate uses DELETE per the brief.
 */
export function SalesBundles() {
  const t = useTranslations("Sales.bundles");
  const [bundles, setBundles] = useState<SalesBundle[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<BundleDraft | null>(null);
  const [saving, setSaving] = useState(false);
  // Store service names → first-tier price, for the datalist and for
  // auto-filling a picked service's unit price. Null until the fetch
  // resolves; an empty map means the list failed to load and names
  // are validated loosely (hint only).
  const [storePrices, setStorePrices] = useState<Map<string, number> | null>(
    null,
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/sales/bundles", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setBundles(extractList<SalesBundle>(data, ["bundles", "items"]));
    } catch {
      toast.error(t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/orders/prices", { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!alive || !res.ok) return;
        const entries = (data.prices as StorePriceEntry[]) ?? [];
        setStorePrices(
          new Map(
            entries.map((e) => [e.name, e.prices?.[0] ?? 0]),
          ),
        );
      } catch {
        if (alive) setStorePrices(new Map());
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const openCreate = () => setDraft(emptyDraft());
  const openEdit = (b: SalesBundle) =>
    setDraft({
      id: b.id,
      name: b.name,
      bundle_price_rs: b.bundle_price_rs,
      items: b.items.map((i) => ({ ...i })),
    });

  const setItem = (idx: number, patch: Partial<ItemDraft>) => {
    if (!draft) return;
    const items = draft.items.map((it, i) =>
      i === idx ? { ...it, ...patch } : it,
    );
    setDraft({ ...draft, items });
  };

  // When a known service is picked from the datalist, prefill its
  // first-tier store price as the unit price (still editable).
  const onServiceChange = (idx: number, value: string) => {
    const patch: Partial<ItemDraft> = { service_name: value };
    const known = storePrices?.get(value.trim());
    if (known !== undefined && known > 0) patch.unit_price_rs = known;
    setItem(idx, patch);
  };

  const save = useCallback(async () => {
    if (!draft) return;
    if (!draft.name.trim()) {
      toast.error(t("nameRequired"));
      return;
    }
    if (!(draft.bundle_price_rs > 0)) {
      toast.error(t("priceRequired"));
      return;
    }
    if (draft.items.length === 0) {
      toast.error(t("itemRequired"));
      return;
    }
    for (const item of draft.items) {
      const name = item.service_name.trim();
      if (!name) {
        toast.error(t("itemRequired"));
        return;
      }
      // Strict match only when the store list loaded: an unknown
      // service name would never be quotable by the AI, so refuse it
      // here instead of saving a bundle that can't be sold.
      if (storePrices && storePrices.size > 0 && !storePrices.has(name)) {
        toast.error(t("serviceUnknown", { name }));
        return;
      }
      if (!(item.quantity > 0) || !(item.unit_price_rs > 0)) {
        toast.error(t("itemRequired"));
        return;
      }
    }

    const payload = {
      name: draft.name.trim(),
      bundle_price_rs: draft.bundle_price_rs,
      items: draft.items.map((i) => ({
        service_name: i.service_name.trim(),
        quantity: i.quantity,
        unit_price_rs: i.unit_price_rs,
      })),
    };

    setSaving(true);
    try {
      const res = await fetch(
        draft.id ? `/api/sales/bundles/${draft.id}` : "/api/sales/bundles",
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
  }, [draft, load, storePrices, t]);

  const deactivate = useCallback(
    async (b: SalesBundle) => {
      if (!window.confirm(t("deactivateConfirm"))) return;
      try {
        const res = await fetch(`/api/sales/bundles/${b.id}`, {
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
              <Package className="size-4 text-primary" />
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
        ) : bundles.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
            {t("empty")}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {bundles.map((b) => (
              <li
                key={b.id}
                className="flex items-start gap-3 rounded-lg border border-border bg-card p-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    {b.name}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {t("itemsSummary", { count: b.items.length })} ·{" "}
                    {b.items
                      .map((i) => `${i.service_name} ×${i.quantity}`)
                      .join(", ")}
                  </p>
                  <p className="mt-0.5 text-xs font-medium text-foreground">
                    Rs {b.bundle_price_rs}
                  </p>
                </div>
                <span
                  className={
                    b.is_active
                      ? "shrink-0 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                      : "shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                  }
                >
                  {b.is_active ? t("active") : t("inactive")}
                </span>
                <div className="flex shrink-0 gap-1">
                  <Button variant="ghost" size="icon-sm" onClick={() => openEdit(b)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  {b.is_active && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => deactivate(b)}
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
                <Label className="text-muted-foreground">{t("name")}</Label>
                <Input
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder={t("namePlaceholder")}
                  className="bg-muted text-foreground"
                />
              </div>
              <div className="grid gap-2">
                <Label className="text-muted-foreground">{t("bundlePrice")}</Label>
                <Input
                  type="number"
                  min={0}
                  value={draft.bundle_price_rs || ""}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      bundle_price_rs: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                  className="bg-muted text-foreground"
                />
              </div>
              <div className="grid gap-2">
                <Label className="text-muted-foreground">{t("items")}</Label>
                <p className="text-xs text-muted-foreground">{t("serviceHint")}</p>
                {/* Datalist of store services — the browser offers
                    completions; the save still validates the name. */}
                <datalist id="sales-bundle-services">
                  {storePrices &&
                    [...storePrices.keys()].map((name) => (
                      <option key={name} value={name} />
                    ))}
                </datalist>
                <div className="space-y-2">
                  {draft.items.map((item, idx) => (
                    <div
                      key={idx}
                      className="flex items-start gap-2 rounded-lg border border-border bg-muted/50 p-2"
                    >
                      <div className="min-w-0 flex-1">
                        <Input
                          value={item.service_name}
                          list="sales-bundle-services"
                          onChange={(e) => onServiceChange(idx, e.target.value)}
                          placeholder={t("itemServicePlaceholder")}
                          className="bg-muted text-foreground"
                        />
                        <div className="mt-2 flex gap-2">
                          <label className="flex flex-1 items-center gap-1.5 text-xs text-muted-foreground">
                            {t("itemQuantity")}
                            <Input
                              type="number"
                              min={1}
                              value={item.quantity}
                              onChange={(e) =>
                                setItem(idx, {
                                  quantity: Math.max(
                                    1,
                                    Math.round(Number(e.target.value) || 1),
                                  ),
                                })
                              }
                              className="h-8 w-16 bg-muted text-foreground"
                            />
                          </label>
                          <label className="flex flex-1 items-center gap-1.5 text-xs text-muted-foreground">
                            {t("itemUnitPrice")}
                            <Input
                              type="number"
                              min={0}
                              value={item.unit_price_rs || ""}
                              onChange={(e) =>
                                setItem(idx, {
                                  unit_price_rs: Math.max(
                                    0,
                                    Number(e.target.value) || 0,
                                  ),
                                })
                              }
                              className="h-8 w-24 bg-muted text-foreground"
                            />
                          </label>
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            items: draft.items.filter((_, i) => i !== idx),
                          })
                        }
                        disabled={draft.items.length <= 1}
                        className="text-muted-foreground hover:text-foreground"
                        aria-label={t("removeItem")}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      items: [
                        ...draft.items,
                        { service_name: "", quantity: 1, unit_price_rs: 0 },
                      ],
                    })
                  }
                  className="self-start"
                >
                  <Plus className="mr-1 h-4 w-4" />
                  {t("addItem")}
                </Button>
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
