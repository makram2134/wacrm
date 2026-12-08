"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { ArrowDown, Loader2, TrendingDown } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";

/** Price-drop shape from GET /api/sales/price-drops (Worker A contract). */
export interface SalesPriceDrop {
  service_name: string;
  old_price_rs: number;
  new_price_rs: number;
  buyers: {
    contact_id: string;
    name: string | null;
    phone: string;
    orders: number;
  }[];
}

/**
 * Price-drop panel — check which store services got cheaper and who
 * bought them before. Notifying happens from Broadcasts (linked
 * below); nothing is sent automatically from this panel.
 */
export function SalesPriceDrops() {
  const t = useTranslations("Sales.priceDrops");
  const [drops, setDrops] = useState<SalesPriceDrop[] | null>(null);
  const [checking, setChecking] = useState(false);

  const checkNow = useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch("/api/sales/price-drops", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setDrops((data.drops as SalesPriceDrop[]) ?? []);
    } catch {
      toast.error(t("loadFailed"));
      setDrops(null);
    } finally {
      setChecking(false);
    }
  }, [t]);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-foreground">
              <TrendingDown className="size-4 text-primary" />
              {t("title")}
            </CardTitle>
            <CardDescription className="mt-1 text-muted-foreground">
              {t("description")}
            </CardDescription>
          </div>
          <Button onClick={checkNow} disabled={checking} size="sm">
            {checking && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {checking ? t("checking") : t("checkNow")}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {checking ? (
          <div className="flex justify-center py-6">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : drops !== null ? (
          drops.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
              {t("empty")}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {drops.map((d) => (
                <li
                  key={d.service_name}
                  className="rounded-lg border border-border bg-card p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-foreground">
                      {d.service_name}
                    </p>
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                      <ArrowDown className="h-3 w-3" />
                      {t("oldPrice", { price: d.old_price_rs })} →{" "}
                      {t("newPrice", { price: d.new_price_rs })}
                    </span>
                  </div>
                  <p className="mt-2 text-xs font-medium text-muted-foreground">
                    {t("buyers")} ·{" "}
                    {t("buyersCount", { count: d.buyers.length })}
                  </p>
                  <ul className="mt-1 flex flex-col gap-1">
                    {d.buyers.map((b) => (
                      <li
                        key={b.contact_id}
                        className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
                      >
                        <span className="truncate text-foreground">
                          {b.name || b.phone}
                          <span className="text-muted-foreground">
                            {" "}
                            · {b.phone}
                          </span>
                        </span>
                        <span className="shrink-0 tabular-nums">
                          {t("ordersCount", { count: b.orders })}
                        </span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )
        ) : null}

        <p className="text-xs text-muted-foreground">
          {t("note")}{" "}
          <Link href="/broadcasts" className="font-medium text-primary hover:underline">
            {t("viewBroadcasts")}
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
