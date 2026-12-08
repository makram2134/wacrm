"use client";

import { useCallback, useState } from "react";
import { Loader2, Megaphone, UserRoundSearch } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { extractList } from "./sales-helpers";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";

/** Inactive-contact shape from GET /api/sales/win-back (Worker A contract). */
export interface WinBackContact {
  contact_id: string;
  name: string | null;
  phone: string;
  last_message_at: string | null;
  total_orders: number;
  total_spent_rs: number;
}

/**
 * Win-back panel — list customers who went quiet, then create a
 * broadcast for them. NOTHING is sent from here: POST only creates
 * the broadcast (returns its id + audience count), which the user
 * reviews and sends from Broadcasts.
 */
export function SalesWinBack() {
  const t = useTranslations("Sales.winBack");
  const [days, setDays] = useState(30);
  const [contacts, setContacts] = useState<WinBackContact[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{
    broadcast_id: string;
    audience_count: number;
  } | null>(null);

  const showList = useCallback(async () => {
    setLoading(true);
    setCreated(null);
    try {
      const res = await fetch(`/api/sales/win-back?days=${days}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      // The route returns a bare array of rows (not {contacts: [...]}
      // as the brief's contract sketched) — extractList accepts both.
      setContacts(extractList<WinBackContact>(data, ["contacts", "audience", "items"]));
    } catch {
      toast.error(t("loadFailed"));
      setContacts(null);
    } finally {
      setLoading(false);
    }
  }, [days, t]);

  const createBroadcast = useCallback(async () => {
    if (!message.trim()) {
      toast.error(t("messageRequired"));
      return;
    }
    setCreating(true);
    try {
      const res = await fetch("/api/sales/win-back", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ days, message: message.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setCreated({
        broadcast_id: String(data.broadcast_id ?? ""),
        audience_count: Number(data.audience_count ?? 0),
      });
      toast.success(
        t("created", { count: Number(data.audience_count ?? 0) }),
      );
    } catch {
      toast.error(t("createFailed"));
    } finally {
      setCreating(false);
    }
  }, [days, message, t]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-foreground">
          <UserRoundSearch className="size-4 text-primary" />
          {t("title")}
        </CardTitle>
        <CardDescription className="text-muted-foreground">
          {t("description")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-2">
            <Label className="text-muted-foreground">{t("daysLabel")}</Label>
            <select
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
            >
              <option value={30}>{t("days30")}</option>
              <option value={60}>{t("days60")}</option>
              <option value={90}>{t("days90")}</option>
            </select>
          </div>
          <Button onClick={showList} disabled={loading}>
            {loading && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("showList")}
          </Button>
        </div>

        {loading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : contacts !== null ? (
          contacts.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
              {t("empty")}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/50 text-xs text-muted-foreground">
                    <th className="px-3 py-2 font-medium">{t("name")}</th>
                    <th className="px-3 py-2 font-medium">{t("phone")}</th>
                    <th className="px-3 py-2 font-medium">{t("lastActivity")}</th>
                    <th className="px-3 py-2 text-right font-medium">
                      {t("totalOrders")}
                    </th>
                    <th className="px-3 py-2 text-right font-medium">
                      {t("totalSpent")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {contacts.map((c) => (
                    <tr
                      key={c.contact_id}
                      className="border-b border-border last:border-0"
                    >
                      <td className="px-3 py-2 text-foreground">
                        {c.name || c.phone}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">
                        {c.phone}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">
                        {c.last_message_at
                          ? new Date(c.last_message_at).toLocaleDateString()
                          : "—"}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-foreground">
                        {c.total_orders}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-foreground">
                        Rs {c.total_spent_rs}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : null}

        {contacts !== null && contacts.length > 0 && (
          <>
            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("messageLabel")}</Label>
              <Textarea
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={t("messagePlaceholder")}
                className="min-h-24 bg-muted text-foreground"
              />
              <p className="text-xs text-muted-foreground">{t("note")}</p>
            </div>
            <Button onClick={createBroadcast} disabled={creating}>
              {creating ? (
                <>
                  <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  {t("creating")}
                </>
              ) : (
                <>
                  <Megaphone className="mr-1 h-4 w-4" />
                  {t("createBroadcast")}
                </>
              )}
            </Button>
            {created && (
              <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-300">
                {t("created", { count: created.audience_count })} ·{" "}
                {t("broadcastId", { id: created.broadcast_id })}
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
