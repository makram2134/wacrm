"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, MessageSquareQuote, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { extractList } from "./sales-helpers";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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

/**
 * One manager for both Objections and FAQ — both are trigger → reply
 * pairs with the same CRUD shape, only the field names and the API
 * path differ:
 *   objections: {id, trigger, reply, is_active}   → /api/sales/objections
 *   faq:        {id, question, answer, is_active} → /api/sales/faq
 *
 * Deactivate is a PUT flipping is_active (the row stays for audit);
 * DELETE exists on the route but is a hard delete, which the brief
 * does not ask for here. The 3 suggested objections are placeholder
 * examples only — nothing is ever auto-inserted.
 */
export function SalesTextPairManager({
  kind,
}: {
  kind: "objections" | "faq";
}) {
  const t = useTranslations(`Sales.${kind}`);
  const endpoint = `/api/sales/${kind}`;
  const keyField = kind === "objections" ? "trigger" : "question";
  const valueField = kind === "objections" ? "reply" : "answer";

  const [items, setItems] = useState<
    { id: string; is_active: boolean; [k: string]: unknown }[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<{
    id?: string;
    key: string;
    value: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(endpoint, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setItems(extractList(data, [kind, "items"]));
    } catch {
      toast.error(t("loadFailed"));
    } finally {
      setLoading(false);
    }
    // `endpoint`/`kind` are derived from the `kind` prop, which never
    // changes for a mounted instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => setDraft({ key: "", value: "" });
  const openEdit = (item: { id: string; [k: string]: unknown }) =>
    setDraft({
      id: item.id,
      key: String(item[keyField] ?? ""),
      value: String(item[valueField] ?? ""),
    });

  const save = useCallback(async () => {
    if (!draft) return;
    if (!draft.key.trim()) {
      toast.error(t("keyRequired"));
      return;
    }
    if (!draft.value.trim()) {
      toast.error(t("valueRequired"));
      return;
    }
    const payload = {
      [keyField]: draft.key.trim(),
      [valueField]: draft.value.trim(),
    };
    setSaving(true);
    try {
      const res = await fetch(
        draft.id ? `${endpoint}/${draft.id}` : endpoint,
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, load, t]);

  const deactivate = useCallback(
    async (item: { id: string }) => {
      if (!window.confirm(t("deactivateConfirm"))) return;
      try {
        const res = await fetch(`${endpoint}/${item.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ is_active: false }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        toast.success(t("deactivated"));
        await load();
      } catch {
        toast.error(t("deleteFailed"));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [load, t],
  );

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-foreground">
              <MessageSquareQuote className="size-4 text-primary" />
              {t("title")}
            </CardTitle>
            <CardDescription className="mt-1 text-muted-foreground">
              {t("description")}
            </CardDescription>
            {kind === "objections" && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t("seedHint")}
              </p>
            )}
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
        ) : items.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
            {t("empty")}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {items.map((item) => (
              <li
                key={item.id}
                className="flex items-start gap-3 rounded-lg border border-border bg-card p-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    {String(item[keyField] ?? "")}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {String(item[valueField] ?? "")}
                  </p>
                </div>
                <span
                  className={
                    item.is_active
                      ? "shrink-0 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                      : "shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                  }
                >
                  {item.is_active ? t("active") : t("inactive")}
                </span>
                <div className="flex shrink-0 gap-1">
                  <Button variant="ghost" size="icon-sm" onClick={() => openEdit(item)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  {item.is_active && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => deactivate(item)}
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
                <Label className="text-muted-foreground">{t("keyLabel")}</Label>
                <Input
                  value={draft.key}
                  onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                  placeholder={t("keyPlaceholder")}
                  className="bg-muted text-foreground"
                />
              </div>
              <div className="grid gap-2">
                <Label className="text-muted-foreground">{t("valueLabel")}</Label>
                <Textarea
                  value={draft.value}
                  onChange={(e) => setDraft({ ...draft, value: e.target.value })}
                  placeholder={t("valuePlaceholder")}
                  className="min-h-28 bg-muted text-foreground"
                />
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
