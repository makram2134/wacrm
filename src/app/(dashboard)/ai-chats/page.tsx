"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Bot, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { AiToggleSwitch, type AiTogglePatch } from "@/components/inbox/ai-toggle-switch";
import { useAuth } from "@/hooks/use-auth";
import { formatLastActive } from "@/lib/time/last-active";
import type { PinnedAiChat } from "@/lib/ai/ai-chats";
import { BULK_AI_CHATS_MAX_ROWS } from "@/lib/ai/autoreply-transitions";

type BulkAction = "off-selected" | "off-all" | "on-all" | "on-today";

/**
 * AI Chats manager (/ai-chats) — the answer to "which chats have AI ON?"
 *
 * Lists every conversation with AI pinned ON (`ai_autoreply_override`),
 * with a total count, a per-row switch (the same control as the inbox
 * thread header — same endpoint, same field writes), multi-select and
 * server-side bulk actions (one POST, never one request per row).
 *
 * Per-row Support mode is not passed to the switch: every row here is
 * pinned ON, and a pinned-on chat answers even in Support mode, so
 * `supportMode: false` is display-equivalent for these rows.
 */
export default function AiChatsPage() {
  const t = useTranslations("AiChats");
  const { user } = useAuth();
  const [chats, setChats] = useState<PinnedAiChat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busyAction, setBusyAction] = useState<BulkAction | null>(null);
  const [search, setSearch] = useState("");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/ai/autoreply/bulk", { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error ?? t("loadFailed"));
      setChats((body?.chats ?? []) as PinnedAiChat[]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("loadFailed"));
      setChats([]);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  // A flip in the inbox (or a bulk action in another tab) only reaches
  // this page when it reloads — it mounts fresh on navigation, but a
  // tab left open here goes stale and keeps showing the old count/list
  // (the 2026-12-07 sync discrepancy, seen from this side: the inbox
  // showed AI ON while this page showed 0). Refetch on return — tab
  // visible / window focused — so the count/list agree with the DB
  // whenever the user looks at the page again.
  useEffect(() => {
    const onReturn = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return chats ?? [];
    return (chats ?? []).filter((c) => {
      const name = c.contactName?.toLowerCase() ?? "";
      const phone = c.contactPhone?.toLowerCase() ?? "";
      return name.includes(q) || phone.includes(q);
    });
  }, [chats, search]);

  const allSelected =
    filtered.length > 0 && filtered.every((c) => selected.has(c.id));

  const toggleSelect = useCallback((id: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(
    (checked: boolean) => {
      setSelected(
        checked ? new Set(filtered.map((c) => c.id)) : new Set(),
      );
    },
    [filtered],
  );

  const runBulk = useCallback(
    async (action: BulkAction) => {
      // "Turn ON for all chats" pins AI on everywhere — the one action
      // that deserves a pause. The other actions are bounded (selected /
      // already-pinned / today's messagers) or reversible with one tap.
      if (action === "on-all") {
        const yes = window.confirm(
          t("confirmTurnOnAll", { limit: BULK_AI_CHATS_MAX_ROWS }),
        );
        if (!yes) return;
      }
      if (action === "off-all") {
        const yes = window.confirm(t("confirmTurnOffAll"));
        if (!yes) return;
      }
      setBusyAction(action);
      try {
        const res = await fetch("/api/ai/autoreply/bulk", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            ...(action === "off-selected"
              ? { conversation_ids: [...selected] }
              : {}),
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body?.error ?? t("updateFailed"));
        toast.success(
          t("bulkDone", { count: body?.updated ?? 0 }) +
            (body?.capped ? ` ${t("bulkCapped")}` : ""),
        );
        setSelected(new Set());
        await load();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("updateFailed"));
      } finally {
        setBusyAction(null);
      }
    },
    [load, selected, t],
  );

  // A row flipped OFF via its switch is no longer pinned on, so it
  // leaves this list; a row flipped ON stays, with fresh flags.
  const handleToggleChange = useCallback(
    (id: string) => (patch: AiTogglePatch) => {
      setChats((prev) => {
        if (!prev) return prev;
        if (!patch.ai_autoreply_override) {
          return prev.filter((c) => c.id !== id);
        }
        return prev.map((c) =>
          c.id === id
            ? {
                ...c,
                aiAutoreplyDisabled: patch.ai_autoreply_disabled,
                aiAutoreplyOverride: patch.ai_autoreply_override,
                assignedAgentId: patch.assigned_agent_id ?? c.assignedAgentId,
              }
            : c,
        );
      });
      setSelected((prev) => {
        if (patch.ai_autoreply_override) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    },
    [],
  );

  const loading = chats === null;
  const total = chats?.length ?? 0;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 lg:p-6">
      {/* Header */}
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <Bot className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <h1 className="text-lg font-semibold text-foreground">
            {t("title")}
          </h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
          <p className="mt-1 text-sm font-medium text-foreground">
            {t("countOn", { count: total })}
          </p>
        </div>
      </div>

      {/* Bulk actions */}
      <div className="neu-raised flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3">
        <Button
          variant="outline"
          size="sm"
          disabled={selected.size === 0 || busyAction !== null}
          onClick={() => void runBulk("off-selected")}
        >
          {t("turnOffSelected")}
          {selected.size > 0 ? ` (${selected.size})` : ""}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={total === 0 || busyAction !== null}
          onClick={() => void runBulk("off-all")}
        >
          {t("turnOffAll")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busyAction !== null}
          onClick={() => void runBulk("on-all")}
        >
          {t("turnOnAll")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busyAction !== null}
          onClick={() => void runBulk("on-today")}
        >
          {t("turnOnToday")}
        </Button>
        {busyAction !== null && (
          <span className="text-xs text-muted-foreground">
            {t("working")}
          </span>
        )}
      </div>

      {/* Search + select all */}
      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("searchPlaceholder")}
            className="border-border bg-muted pl-9 text-sm text-foreground placeholder-muted-foreground focus:border-primary/50"
          />
        </div>
        {filtered.length > 0 && (
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <Checkbox
              checked={allSelected}
              onCheckedChange={(v) => toggleSelectAll(v === true)}
              aria-label={t("selectAll")}
            />
            {t("selectAll")}
          </label>
        )}
      </div>

      {/* List */}
      <div className="neu-raised overflow-hidden rounded-xl border border-border bg-card">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        ) : error ? (
          <p className="px-4 py-12 text-center text-sm text-muted-foreground">
            {error}
          </p>
        ) : filtered.length === 0 ? (
          <p className="px-4 py-12 text-center text-sm text-muted-foreground">
            {search.trim() ? t("noResults") : t("noChats")}
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {filtered.map((chat) => {
              const displayName =
                chat.contactName || chat.contactPhone || t("unknown");
              return (
                <li
                  key={chat.id}
                  className="flex items-center gap-3 px-3 py-3"
                >
                  <Checkbox
                    checked={selected.has(chat.id)}
                    onCheckedChange={(v) =>
                      toggleSelect(chat.id, v === true)
                    }
                    aria-label={t("selectChat", { name: displayName })}
                  />
                  <Link
                    href={`/inbox?c=${chat.id}`}
                    className="min-w-0 flex-1"
                  >
                    <span className="block truncate text-sm font-medium text-foreground hover:underline">
                      {displayName}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {chat.contactName ? chat.contactPhone ?? "" : ""}
                      {chat.contactName && chat.contactPhone ? " · " : ""}
                      {t("lastActive", {
                        time: formatLastActive(chat.lastMessageAt, now),
                      })}
                    </span>
                  </Link>
                  <AiToggleSwitch
                    conversationId={chat.id}
                    disabled={chat.aiAutoreplyDisabled}
                    override={chat.aiAutoreplyOverride}
                    assignedAgentId={chat.assignedAgentId}
                    currentUserId={user?.id}
                    onChange={handleToggleChange(chat.id)}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        {t("hint", { limit: BULK_AI_CHATS_MAX_ROWS })}
      </p>
    </div>
  );
}
