"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  CONVERSATION_SELECT,
  matchesContactFilters,
  normalizeConversations,
} from "@/lib/inbox/conversations";
import { applyInboxFilter, type InboxFilter } from "@/lib/inbox/inbox-filters";
import {
  CHAT_LABEL_BADGE_CLASS,
  CHAT_LABEL_TEXT,
  type ChatLabel,
} from "@/lib/inbox/chat-labels";
import {
  applyInboxSection,
  countInboxSections,
  INBOX_SECTIONS,
  INBOX_SECTION_TEXT,
  type InboxSection,
} from "@/lib/inbox/inbox-sections";
import { cn } from "@/lib/utils";
import type { Conversation, ConversationStatus, Tag } from "@/types";
import { Search, ChevronDown, X, MoreVertical, Ban, Trash2, Clock, Crown, Bot } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { isVipContact, sortVipFirst } from "@/lib/experience/badges";
import { formatLastActive } from "@/lib/time/last-active";
import {
  computeSnoozeUntil,
  describeSnoozeUntil,
  isSnoozed,
  type SnoozeOption,
} from "@/lib/conversations/snooze";
import { useAuth } from "@/hooks/use-auth";
import { fetchAiAccountStatus } from "@/lib/ai/account-status-cache";
import { isSupportContact, resolveAiListStatus } from "@/lib/ai/ai-list-status";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";

interface ConversationListProps {
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  conversations: Conversation[];
  onConversationsLoaded: (conversations: Conversation[]) => void;
  /**
   * Fired after a block/unblock or chat-delete succeeds on a row, so the
   * parent can refetch the list (and clear the active thread when its
   * chat was deleted). `deleted` is true only for a chat delete.
   */
  onConversationChanged?: (conversationId: string, deleted: boolean) => void;
  /**
   * Increment to force the fetch effect below to refire. The parent
   * bumps this on realtime reconnect / tab visibility → visible so the
   * list catches up on any events sent while the WS was disconnected
   * or the tab was throttled. Optional so existing callers keep working.
   */
  resyncToken?: number;
  initialFilter?: InboxFilter;
}

const STATUS_COLORS: Record<ConversationStatus, string> = {
  open: "bg-[#00A884]",
  pending: "bg-amber-500",
  closed: "bg-[#8696A0]",
};

/**
 * Chat-label badge classes. VERIFIED is deliberately the biggest
 * and loudest: white on solid green, larger text — a completed
 * deal is the fact the owner scans the list for.
 */
const CHAT_LABEL_CLASSES: Record<ChatLabel, string> = CHAT_LABEL_BADGE_CLASS;

/** Per-browser memory of which sections the owner put under AI
 * management (localStorage — a UI preference, not server state;
 * the manage call itself always runs on click). */
const MANAGED_SECTIONS_STORAGE_KEY = "wacrm-managed-sections-v1";

function loadManagedSections(): Set<InboxSection> {
  try {
    if (typeof window === "undefined") return new Set();
    const raw = window.localStorage.getItem(MANAGED_SECTIONS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (v): v is InboxSection =>
          typeof v === "string" &&
          (INBOX_SECTIONS as readonly string[]).includes(v),
      ),
    );
  } catch {
    return new Set();
  }
}


export function ConversationList({
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  onConversationChanged,
  resyncToken = 0,
  initialFilter = "all",
}: ConversationListProps) {
  const t = useTranslations("Inbox.conversationList");
  // Snooze strings live under their own namespace (Inbox.snooze) so
  // they merge cleanly; the keys land in messages/*.json via the
  // coordinator — until then next-intl falls back to the key itself.
  const st = useTranslations("Inbox.snooze");
  const { accountId, user } = useAuth();

  // Account-level AI picture, fetched once (30s module cache, shared
  // with the thread-header switch) — the per-row indicator needs it to
  // resolve the *effective* state, and it must not be fetched per row.
  const [aiAccountStatus, setAiAccountStatus] = useState<{
    autoReplyOn: boolean;
    hasActiveMessageAutomations: boolean;
  } | null>(null);
  useEffect(() => {
    if (!accountId) return;
    let alive = true;
    fetchAiAccountStatus(accountId).then(
      (s) => alive && setAiAccountStatus(s),
    );
    return () => {
      alive = false;
    };
  }, [accountId]);

  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(() => [
    { label: t("filterAll"), value: "all" },
    { label: t("filterUnread"), value: "unread" },
    { label: t("filterWaiting"), value: "waiting" },
    { label: t("filterUnassigned"), value: "unassigned" },
    { label: t("filterMine"), value: "mine" },
    { label: t("filterExpiring"), value: "expiring" },
    { label: t("filterOpen"), value: "open" },
    { label: t("filterPending"), value: "pending" },
    { label: t("filterClosed"), value: "closed" },
  ], [t]);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<InboxFilter>(initialFilter);
  // Snoozed chats hide from the main list; the toggle below reveals
  // them in a collapsible section. `now` ticks every minute, so a
  // chat whose snooze deadline passes reappears on its own.
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const [loading, setLoading] = useState(true);

  // --- Inbox sections + chat labels + Managed by AI (2026-12-10).
  // `section` is a computed filter over live data (see
  // src/lib/inbox/inbox-sections); `labelById` is the live label
  // per conversation, fetched from the batch endpoint below.
  const [section, setSection] = useState<InboxSection | "all">("all");
  const [labelById, setLabelById] = useState<Map<string, ChatLabel | null>>(
    new Map(),
  );
  const [managedSections, setManagedSections] =
    useState<Set<InboxSection>>(loadManagedSections);
  const [managing, setManaging] = useState<InboxSection | "all" | null>(null);
  const [manageNote, setManageNote] = useState<string | null>(null);
  // Bumped after a manage run so the list refetches (labels move
  // the moment a chat is answered).
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        MANAGED_SECTIONS_STORAGE_KEY,
        JSON.stringify(Array.from(managedSections)),
      );
    } catch {
      // Private browsing / sandboxed context — managed state just
      // does not persist; the manage calls still work.
    }
  }, [managedSections]);

  // Chat labels, batched (max 50 ids per call, like the buying-
  // intent lookup). Refetches when the id set changes or after a
  // manage run. Fail-silent: rows render without a badge.
  const labelKey = useMemo(
    () => conversations.map((c) => c.id).join(","),
    [conversations],
  );
  useEffect(() => {
    if (!labelKey) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      (async () => {
        try {
          const ids = labelKey.split(",").filter(Boolean);
          const next = new Map<string, ChatLabel | null>();
          for (let i = 0; i < ids.length; i += 50) {
            const chunk = ids.slice(i, i + 50);
            const res = await fetch(
              `/api/inbox/chat-labels?ids=${encodeURIComponent(chunk.join(","))}`,
              { cache: "no-store" },
            );
            if (!res.ok || cancelled) return;
            const data = (await res.json().catch(() => ({}))) as {
              labels?: Record<string, ChatLabel | null>;
            };
            for (const [id, label] of Object.entries(data.labels ?? {})) {
              next.set(id, label);
            }
          }
          if (!cancelled) setLabelById(next);
        } catch {
          // Fail silently — rows render without the badge.
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [labelKey, refreshTick]);

  // Live section counts over the loaded list (a chat can sit in
  // several sections, so the counts overlap by design).
  const sectionCounts = useMemo(
    () => countInboxSections(conversations, now, labelById),
    [conversations, now, labelById],
  );

  // Run Managed-by-AI for one section (or "all"). The POST does the
  // work server-side through the existing dispatcher; the summary
  // comes back per chat (replied / skipped + reason).
  const runManage = useCallback(
    async (target: InboxSection | "all") => {
      if (managing) return;
      setManaging(target);
      setManageNote(null);
      try {
        const res = await fetch("/api/ai/sections/manage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ section: target }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          replied?: number;
          skipped?: number;
          processed?: number;
          total?: number;
          truncated?: boolean;
        };
        if (!res.ok) {
          throw new Error(data?.error || `HTTP ${res.status}`);
        }
        const note =
          `AI managed ${target === "all" ? "all sections" : target}: ` +
          `${data.replied ?? 0} replied, ${data.skipped ?? 0} skipped ` +
          `of ${data.processed ?? 0} processed` +
          ((data.total ?? 0) > (data.processed ?? 0)
            ? ` (${(data.total ?? 0) - (data.processed ?? 0)} more in section — run again)`
            : "");
        setManageNote(note);
        toast.success(note);
        setRefreshTick((v) => v + 1);
      } catch (err) {
        const reason = err instanceof Error ? err.message : t("actionFailed");
        setManageNote(`AI manage failed: ${reason}`);
        toast.error(t("actionFailed"));
      } finally {
        setManaging(null);
      }
    },
    [managing, t],
  );

  // A section's "Managed by AI" chip: turning it ON marks the
  // section managed AND runs the AI over it now; turning it OFF
  // just unmarks it (it never touches a chat).
  const toggleSectionManaged = useCallback(
    (s: InboxSection) => {
      setManagedSections((prev) => {
        const next = new Set(prev);
        if (next.has(s)) next.delete(s);
        else next.add(s);
        return next;
      });
      if (!managedSections.has(s)) void runManage(s);
    },
    [managedSections, runManage],
  );

  // Master control: ON manages every section (and runs the AI over
  // all of them now); OFF clears every section.
  const toggleMasterManaged = useCallback(() => {
    const allManaged = INBOX_SECTIONS.every((s) => managedSections.has(s));
    if (allManaged) {
      setManagedSections(new Set());
      return;
    }
    setManagedSections(new Set(INBOX_SECTIONS));
    void runManage("all");
  }, [managedSections, runManage]);

  // Contact-based filters (issue #272). Tags use OR logic (a conversation
  // matches if its contact carries any selected tag), consistent with
  // Broadcast audience filtering. Company is an exact match on the field.
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);

  // Keep the latest callback in a ref so the fetch effect below can
  // have a stable, empty-dep identity. Previously the fetch useCallback
  // depended on `onConversationsLoaded`, which depends on the parent's
  // `deepLinkConvId` — so every URL change (including one the parent
  // triggered via router.replace after a click) caused a fresh
  // conversations fetch. That extra refetch was the trigger for the
  // deep-link auto-select running a second time and wiping the active
  // thread's messages.
  // Mutation lives in an effect (not render) per React 19's refs rule;
  // the fetch runs once on mount so it's fine to read the slightly
  // older value — the very next render updates the ref for any
  // subsequent async completion.
  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  useEffect(() => {
    onConversationsLoadedRef.current = onConversationsLoaded;
  });

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .order("last_message_at", { ascending: false });

      if (cancelled) return;

      if (error) {
        // Supabase errors have non-enumerable properties — log fields explicitly
        console.error("Failed to fetch conversations:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        setLoading(false);
        return;
      }

      // Snooze state (feature 9, migration 071) is read separately
      // and FAIL-OPEN: the `snooze_until` column does not exist until
      // the migration is applied, and a failed select here must never
      // break the inbox — every chat just behaves as unsnoozed.
      // CONVERSATION_SELECT is deliberately NOT extended with the
      // column for the same reason. Post-migration `*` also carries
      // the column, so the explicit map below wins when present.
      let snoozeById = new Map<string, string | null>();
      try {
        const { data: snoozeRows, error: snoozeError } = await supabase
          .from("conversations")
          .select("id, snooze_until");
        if (!snoozeError && snoozeRows) {
          snoozeById = new Map(
            (snoozeRows as { id: string; snooze_until?: string | null }[]).map(
              (r) => [r.id, r.snooze_until ?? null],
            ),
          );
        }
      } catch {
        // No snooze state available — proceed with all chats visible.
      }

      const loaded = normalizeConversations(data ?? []).map((c) => ({
        ...c,
        snooze_until: snoozeById.has(c.id)
          ? snoozeById.get(c.id) ?? null
          : (c.snooze_until ?? null),
      }));
      onConversationsLoadedRef.current(loaded);
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus — catches
    // up on any events sent while the WS was disconnected or throttled.
    // `refreshTick` refetches after a Managed-by-AI run, so labels
    // move the moment a chat is answered.
  }, [resyncToken, refreshTick]);
  // Tag definitions for the filter picker — loaded once so labels/colours
  // stay stable regardless of which conversations happen to be loaded.
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase.from("tags").select("*").order("name");
      if (!cancelled && data) setTags(data as Tag[]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Team roster for the assignee chip on each row — one fetch,
  // shared by every row. GET /api/account/members returns names for
  // every member (emails are admin+-only, which the chip never
  // needs). Refetched on resyncToken so a teammate who joins (or
  // renames themselves) mid-session shows up without a reload. A
  // failed fetch just means rows render without the chip.
  const [memberNameById, setMemberNameById] = useState<Map<string, string>>(
    new Map(),
  );
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/account/members", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          members?: { user_id: string; full_name: string }[];
        };
        if (!cancelled && data.members) {
          setMemberNameById(
            new Map(
              data.members.map((m) => [m.user_id, m.full_name || ""]),
            ),
          );
        }
      } catch {
        // Roster unavailable — rows render without the assignee chip.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [resyncToken]);

  // Company options are derived from the loaded conversations — there's no
  // separate companies table, and only companies with a live conversation
  // are worth offering as an inbox filter.
  const companies = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const co = c.contact?.company?.trim();
      if (co) set.add(co);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [conversations]);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  const filtered = useMemo(() => {
    let result = applyInboxFilter(conversations, filter, now, user?.id);

    // Inbox section (computed from live data — see
    // src/lib/inbox/inbox-sections). Applied after the existing
    // filter/search so those keep behaving exactly as before.
    if (section !== "all") {
      result = applyInboxSection(result, section, now, labelById);
    }

    // Contact-based filters (tags via OR logic, exact company match).
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter((c) => {
        const name = c.contact?.name?.toLowerCase() ?? "";
        const phone = c.contact?.phone?.toLowerCase() ?? "";
        const lastMsg = c.last_message_text?.toLowerCase() ?? "";
        return name.includes(q) || phone.includes(q) || lastMsg.includes(q);
      });
    }

    return result;
  }, [conversations, filter, now, search, selectedTagIds, selectedCompany, user?.id, section, labelById]);

  // Snooze split — applied AFTER the existing filter/search, so those
  // keep behaving exactly as before. A snoozed chat is one whose
  // deadline is still in the future; a due one rejoins `visible`.
  // Phase 4 (feature 12): VIP conversations sort first within the
  // visible list, keeping last_message_at order inside each group.
  const visibleConversations = useMemo(
    () => sortVipFirst(filtered.filter((c) => !isSnoozed(c.snooze_until, now))),
    [filtered, now],
  );
  const snoozedConversations = useMemo(
    () => filtered.filter((c) => isSnoozed(c.snooze_until, now)),
    [filtered, now],
  );

  // Buying-intent badges (Phase 1 — AI Sales Engine). One batched
  // lookup for the rows on screen, debounced, max 50 ids per call.
  // Fail-silent: a failed lookup just means no badge, never a broken
  // list. Refetches only when the visible id set changes — never on
  // every render.
  const intentKey = useMemo(() => {
    const ids = visibleConversations.map((c) => c.id);
    if (showSnoozed) ids.push(...snoozedConversations.map((c) => c.id));
    return ids.slice(0, 50).join(",");
  }, [visibleConversations, snoozedConversations, showSnoozed]);
  // conversation id → matched service name, intent rows only.
  const [buyingIntent, setBuyingIntent] = useState<Map<string, string>>(
    new Map(),
  );
  useEffect(() => {
    // No visible rows → nothing to look up. The map is only ever
    // consulted for visible ids, so a stale entry can't render.
    if (!intentKey) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      (async () => {
        try {
          const res = await fetch(
            `/api/ai/buying-intent/batch?ids=${encodeURIComponent(intentKey)}`,
            { cache: "no-store" },
          );
          if (!res.ok || cancelled) return;
          const data = await res.json().catch(() => ({}));
          const results = (data.results ?? {}) as Record<
            string,
            { intent?: boolean; serviceName?: string | null }
          >;
          const next = new Map<string, string>();
          for (const [id, r] of Object.entries(results)) {
            if (r?.intent && r.serviceName) next.set(id, r.serviceName);
          }
          if (!cancelled) setBuyingIntent(next);
        } catch {
          // Fail silently — rows render without the badge.
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [intentKey]);

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
  }, []);

  const hasContactFilters = selectedTagIds.length > 0 || selectedCompany !== null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  const activeFilter = FILTER_OPTIONS.find((o) => o.value === filter);

  return (
    // w-full on mobile so the list occupies the whole viewport when it's
    // the single pane showing; fixed 320px on desktop where it shares the
    // row with the thread + contact sidebar.
    <div className="flex h-full w-full flex-col border-r border-[#E9EDEF] bg-white lg:w-80">
      {/* Search + Filter */}
      <div className="space-y-2 border-b border-[#E9EDEF] p-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-[#667781]" />
          <Input
            value={search}
            onChange={handleSearchChange}
            placeholder={t("searchPlaceholder")}
            className="rounded-full border-transparent bg-[#F0F2F5] pl-10 text-sm text-[#111B21] placeholder:text-[#667781] focus:border-[#00A884]/50 focus-visible:ring-0"
          />
        </div>

        {/* WhatsApp-style quick tabs. All / Unread are real filters wired
            to the existing filter state. Groups / Business have no
            backing data in the conversation model (no group or business
            flag), so they are deliberately not rendered as dead tabs. */}
        <div className="flex items-center gap-4 px-1 pt-1">
          <QuickTab
            active={filter === "all"}
            onClick={() => setFilter("all")}
            label={t("filterAll")}
            count={conversations.length}
          />
          <QuickTab
            active={filter === "unread"}
            onClick={() => setFilter("unread")}
            label={t("filterUnread")}
            count={conversations.filter((c) => c.unread_count > 0).length}
          />
        </div>

        {/* Inbox sections (computed from live data — the AI sorts
            customers into them automatically, nothing is assigned by
            hand) + Managed by AI per section and master. Each
            section button filters the list; its AI chip turns AI
            management for that section on (and runs it now) or off.
            The master chip does the same for ALL sections. */}
        <div className="flex items-center gap-1.5 overflow-x-auto px-1 pb-1 pt-1">
          <SectionButton
            active={section === "all"}
            onClick={() => setSection("all")}
            label={t("filterAll")}
            count={conversations.length}
          />
          {INBOX_SECTIONS.map((s) => (
            <span key={s} className="flex shrink-0 items-center">
              <SectionButton
                active={section === s}
                onClick={() => setSection(s)}
                label={INBOX_SECTION_TEXT[s]}
                count={sectionCounts[s]}
              />
              <button
                type="button"
                onClick={() => toggleSectionManaged(s)}
                disabled={managing !== null}
                aria-pressed={managedSections.has(s)}
                title={
                  managedSections.has(s)
                    ? `AI manages ${INBOX_SECTION_TEXT[s]} — click to turn off`
                    : `Managed by AI: let the AI reply to ${INBOX_SECTION_TEXT[s]} chats`
                }
                className={cn(
                  "ml-0.5 inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold transition-colors",
                  managedSections.has(s)
                    ? "bg-[#00A884] text-white"
                    : "bg-[#F0F2F5] text-[#667781] hover:text-[#008069]",
                  managing !== null && "opacity-50",
                )}
              >
                <Bot className="h-3 w-3" />
                AI
                {managing === s && (
                  <span className="h-2.5 w-2.5 animate-spin rounded-full border border-white border-t-transparent" />
                )}
              </button>
            </span>
          ))}
        </div>
        <div className="flex items-center justify-between gap-2 px-1">
          <button
            type="button"
            onClick={toggleMasterManaged}
            disabled={managing !== null}
            aria-pressed={INBOX_SECTIONS.every((s) => managedSections.has(s))}
            title="Managed by AI: let the AI manage ALL sections"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold transition-colors",
              INBOX_SECTIONS.every((s) => managedSections.has(s))
                ? "bg-[#00A884] text-white"
                : "bg-[#F0F2F5] text-[#111B21] hover:bg-[#E9EDEF]",
              managing !== null && "opacity-50",
            )}
          >
            <Bot className="h-3.5 w-3.5" />
            Managed by AI — All sections
            {managing === "all" && (
              <span className="h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
            )}
          </button>
          {manageNote && (
            <span className="truncate text-[11px] text-[#667781]" title={manageNote}>
              {manageNote}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger className="inline-flex items-center justify-center h-7 gap-1 px-2 text-xs text-[#667781] hover:text-[#111B21] rounded-md hover:bg-[#F5F6F6]">
                {activeFilter?.label ?? t("filterAll")}
                <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="border-[#E9EDEF] bg-white"
            >
              {FILTER_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    "text-sm",
                    filter === opt.value
                      ? "text-[#008069]"
                      : "text-[#111B21]"
                  )}
                >
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {tags.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-[#F5F6F6]",
                  selectedTagIds.length > 0
                    ? "text-[#008069]"
                    : "text-[#667781] hover:text-[#111B21]"
                )}
              >
                {t("tags")}
                {selectedTagIds.length > 0 && (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-[#00A884] px-1 text-[10px] font-bold text-white">
                    {selectedTagIds.length}
                  </span>
                )}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-[#E9EDEF] bg-white"
              >
                {tags.map((t) => (
                  <DropdownMenuCheckboxItem
                    key={t.id}
                    checked={selectedTagIds.includes(t.id)}
                    onCheckedChange={() => toggleTag(t.id)}
                    className="text-sm text-[#111B21]"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: t.color }}
                      />
                      <span className="truncate">{t.name}</span>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {companies.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-[#F5F6F6]",
                  selectedCompany
                    ? "text-[#008069]"
                    : "text-[#667781] hover:text-[#111B21]"
                )}
              >
                <span className="truncate">{selectedCompany ?? t("company")}</span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-[#E9EDEF] bg-white"
              >
                <DropdownMenuItem
                  onClick={() => setSelectedCompany(null)}
                  className={cn(
                    "text-sm",
                    selectedCompany === null
                      ? "text-[#008069]"
                      : "text-[#111B21]"
                  )}
                >
                  {t("allCompanies")}
                </DropdownMenuItem>
                {companies.map((co) => (
                  <DropdownMenuItem
                    key={co}
                    onClick={() => setSelectedCompany(co)}
                    className={cn(
                      "text-sm",
                      selectedCompany === co
                        ? "text-[#008069]"
                        : "text-[#111B21]"
                    )}
                  >
                    <span className="truncate">{co}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {hasContactFilters && (
          <div className="flex flex-wrap items-center gap-1">
            {selectedTagIds.map((id) => {
              const tag = tagsById.get(id);
              return (
                <button
                  key={id}
                  onClick={() => toggleTag(id)}
                  className="inline-flex items-center gap-1 rounded-full bg-[#F0F2F5] px-2 py-0.5 text-[11px] text-[#111B21] hover:bg-[#E9EDEF]"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: tag?.color ?? "var(--muted-foreground)" }}
                  />
                  <span className="max-w-24 truncate">{tag?.name ?? t("tags")}</span>
                  <X className="h-3 w-3" />
                </button>
              );
            })}
            {selectedCompany && (
              <button
                onClick={() => setSelectedCompany(null)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
              >
                <span className="max-w-24 truncate">{selectedCompany}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={clearContactFilters}
              className="px-1 text-[11px] text-[#667781] hover:text-[#111B21]"
            >
              {t("clearAll")}
            </button>
          </div>
        )}
      </div>

      {/* Conversation Items.
          `min-h-0` is load-bearing: a flex child defaults to
          min-height:auto, so without it this ScrollArea grows to fit
          every conversation instead of shrinking to the remaining
          space — the list then overflows and gets clipped by the
          parent's overflow-hidden with no scrollbar (issue #229). */}
      <ScrollArea className="min-h-0 flex-1">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-[#00A884] border-t-transparent" />
          </div>
        ) : visibleConversations.length === 0 &&
          snoozedConversations.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <p className="text-sm text-[#667781]">{t("noConversations")}</p>
          </div>
        ) : (
          <div className="flex flex-col">
            {visibleConversations.length === 0 ? (
              <div className="px-4 py-8 text-center">
                <p className="text-sm text-[#667781]">
                  {st("allSnoozed")}
                </p>
              </div>
            ) : (
              visibleConversations.map((conv) => (
                <ConversationItem
                  key={conv.id}
                  conversation={conv}
                  isActive={conv.id === activeConversationId}
                  onSelect={handleSelect}
                  onConversationChanged={onConversationChanged}
                  now={now}
                  aiAccountStatus={aiAccountStatus}
                  memberNameById={memberNameById}
                  buyingIntentService={buyingIntent.get(conv.id) ?? null}
                  chatLabel={labelById.get(conv.id) ?? null}
                  t={t}
                  st={st}
                />
              ))
            )}

            {/* Snoozed section — hidden chats live here until due,
                when they rejoin the main list on their own. */}
            {snoozedConversations.length > 0 && (
              <>
                <button
                  onClick={() => setShowSnoozed((v) => !v)}
                  className="flex items-center gap-1.5 border-t border-[#E9EDEF] px-3 py-2 text-xs text-[#667781] hover:text-[#111B21]"
                >
                  <Clock className="h-3.5 w-3.5" />
                  {showSnoozed
                    ? st("hideSnoozed")
                    : st("showSnoozed", {
                        count: snoozedConversations.length,
                      })}
                  <ChevronDown
                    className={cn(
                      "h-3 w-3 transition-transform",
                      showSnoozed && "rotate-180",
                    )}
                  />
                </button>
                {showSnoozed &&
                  snoozedConversations.map((conv) => (
                    <ConversationItem
                      key={conv.id}
                      conversation={conv}
                      isActive={conv.id === activeConversationId}
                      onSelect={handleSelect}
                      onConversationChanged={onConversationChanged}
                      now={now}
                      aiAccountStatus={aiAccountStatus}
                      memberNameById={memberNameById}
                      buyingIntentService={buyingIntent.get(conv.id) ?? null}
                  chatLabel={labelById.get(conv.id) ?? null}
                      t={t}
                      st={st}
                    />
                  ))}
              </>
            )}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}

/** Inbox-section pill button (compact, with a live count). */
function SectionButton({
  active,
  onClick,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-xs font-medium transition-colors",
        active
          ? "bg-[#00A884] text-white"
          : "bg-[#F0F2F5] text-[#111B21] hover:bg-[#E9EDEF]",
      )}
    >
      {label}
      <span
        className={cn(
          "rounded-full px-1 py-px text-[10px] font-semibold tabular-nums",
          active ? "bg-white/25 text-white" : "bg-white text-[#667781]",
        )}
      >
        {count}
      </span>
    </button>
  );
}

/** WhatsApp-style filter tab with a green underline + count badge. */
function QuickTab({
  active,
  onClick,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "flex items-center gap-1.5 border-b-2 pb-1 pt-0.5 text-sm font-medium transition-colors",
        active
          ? "border-[#00A884] text-[#008069]"
          : "border-transparent text-[#667781] hover:text-[#111B21]",
      )}
    >
      {label}
      <span
        className={cn(
          "rounded-full px-1.5 py-px text-[11px] font-semibold tabular-nums",
          active ? "bg-[#00A884] text-white" : "bg-[#F0F2F5] text-[#667781]",
        )}
      >
        {count}
      </span>
    </button>
  );
}

interface ConversationItemProps {
  conversation: Conversation;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  /** Fired after a block/unblock or chat-delete succeeds on this row. */
  onConversationChanged?: (conversationId: string, deleted: boolean) => void;
  /** Ticks every minute in the parent so "last active" stays fresh. */
  now: number;
  /**
   * Account-level AI status (auto-reply on + active message
   * automations), fetched once by the parent — the indicator resolves
   * the effective per-chat state from this plus the row's own flags.
   */
  aiAccountStatus: {
    autoReplyOn: boolean;
    hasActiveMessageAutomations: boolean;
  } | null;
  /** Team roster (user id → full name) for the assignee chip. */
  memberNameById: Map<string, string>;
  /** Matched service name when the AI flagged buying intent, else null. */
  buyingIntentService?: string | null;
  /** Live chat label (VERIFIED / PROCESSING / PENDING / NEW CUSTOMER)
   * for the badge on the row — null when the chat has none. */
  chatLabel?: ChatLabel | null;
  t: ReturnType<typeof useTranslations>;
  /** Snooze strings (Inbox.snooze namespace), passed from the parent. */
  st: ReturnType<typeof useTranslations>;
}

function ConversationItem({
  conversation,
  isActive,
  onSelect,
  onConversationChanged,
  now,
  aiAccountStatus,
  memberNameById,
  buyingIntentService,
  chatLabel,
  t,
  st,
}: ConversationItemProps) {
  const contact = conversation.contact;
  const displayName = contact?.name || contact?.phone || t("unknown");
  const initials = displayName.charAt(0).toUpperCase();
  const isBlocked = contact?.is_blocked ?? false;
  const snoozed = isSnoozed(conversation.snooze_until, now);
  const snoozeDesc = snoozed
    ? describeSnoozeUntil(conversation.snooze_until ?? "", new Date(now))
    : null;

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  const postAction = useCallback(
    async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        throw new Error(payload?.error || `HTTP ${res.status}`);
      }
      return res.json().catch(() => ({}));
    },
    [],
  );

  const handleBlockToggle = useCallback(async () => {
    if (!contact?.id) return;
    const action = isBlocked ? "unblock" : "block";
    if (
      !window.confirm(
        isBlocked ? t("unblockConfirm") : t("blockConfirm", { name: displayName }),
      )
    )
      return;
    try {
      await postAction(`/api/whatsapp/${action}`, { contact_id: contact.id });
      toast.success(isBlocked ? t("unblocked") : t("blocked"));
      onConversationChanged?.(conversation.id, false);
    } catch (err) {
      const reason = err instanceof Error ? err.message : t("actionFailed");
      toast.error(t("blockFailed", { reason }));
    }
  }, [contact, isBlocked, displayName, postAction, onConversationChanged, t, conversation.id]);

  const handleDeleteChat = useCallback(async () => {
    if (!window.confirm(t("deleteChatConfirm", { name: displayName }))) return;
    try {
      await postAction("/api/whatsapp/delete-conversation", {
        conversation_id: conversation.id,
      });
      toast.success(t("chatDeleted"));
      onConversationChanged?.(conversation.id, true);
    } catch (err) {
      const reason = err instanceof Error ? err.message : t("actionFailed");
      toast.error(t("deleteChatFailed", { reason }));
    }
  }, [displayName, postAction, onConversationChanged, t, conversation.id]);

  const handleSnooze = useCallback(async (option: SnoozeOption) => {
    try {
      await postAction(`/api/conversations/${conversation.id}/snooze`, {
        snooze_until: computeSnoozeUntil(option),
      });
      toast.success(st("snoozeSet"));
      onConversationChanged?.(conversation.id, false);
    } catch (err) {
      const reason = err instanceof Error ? err.message : t("actionFailed");
      toast.error(st("snoozeFailed", { reason }));
    }
  }, [postAction, onConversationChanged, st, t, conversation.id]);

  const handleUnsnooze = useCallback(async () => {
    try {
      await postAction(`/api/conversations/${conversation.id}/snooze`, {
        snooze_until: null,
      });
      toast.success(st("snoozeCleared"));
      onConversationChanged?.(conversation.id, false);
    } catch (err) {
      const reason = err instanceof Error ? err.message : t("actionFailed");
      toast.error(st("snoozeFailed", { reason }));
    }
  }, [postAction, onConversationChanged, st, t, conversation.id]);

  // "Last active" — relative time of the last message, in Roman Urdu
  // ("2 ghante pehle"). Derived from the last message timestamp only;
  // the official API never sends live presence, so this is a
  // last-activity label, not an online indicator.
  const timeAgo = formatLastActive(conversation.last_message_at, now);

  // Effective AI state for this row — the same logic as the thread
  // header switch (src/lib/ai/toggle.ts), so the list and the header
  // can never disagree. All row inputs ride on the list query already
  // (CONVERSATION_SELECT embeds the contact + its tags, and `*`
  // carries the AI flags); the account-wide automation flag was
  // fetched once by the parent. No per-row query.
  const aiStatus = resolveAiListStatus(aiAccountStatus, {
    disabled: conversation.ai_autoreply_disabled ?? false,
    assignedAgentId: conversation.assigned_agent_id ?? null,
    override: conversation.ai_autoreply_override ?? false,
    supportMode: isSupportContact(conversation.contact?.tags),
  });

  // Team inbox: who owns this chat. The roster lookup is best-effort
  // — an assignee the roster hasn't resolved yet (joined after the
  // fetch) simply renders no chip until the next refetch, rather
  // than a wrong initial.
  const assigneeName = conversation.assigned_agent_id
    ? (memberNameById.get(conversation.assigned_agent_id) ?? "")
    : "";
  const assigneeInitial = assigneeName.charAt(0).toUpperCase();

  return (
    // A div (not a <button>) so the row menu can nest a real button
    // inside it — a button-in-button is invalid HTML and breaks the
    // menu's click handling.
    <div
      role="button"
      tabIndex={0}
      onClick={handleClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleClick();
        }
      }}
      className={cn(
        "group/row relative flex w-full cursor-pointer items-start gap-3 px-3 py-3 text-left transition-colors hover:bg-[#F5F6F6]",
        isActive && "bg-[#E7F8F3]"
      )}
    >
      {/* Avatar */}
      <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#F0F2F5] text-sm font-medium text-[#111B21]">
        {contact?.avatar_url ? (
          <img
            src={contact.avatar_url}
            alt={displayName}
            className="h-12 w-12 rounded-full object-cover"
          />
        ) : (
          initials
        )}
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium text-[#111B21]">
              {displayName}
            </span>
            {/* Chat label — on the list item, outside the chat.
                VERIFIED renders big and prominent (solid green,
                larger bold text); the rest are tinted chips. */}
            {chatLabel && (
              <span
                className={cn(
                  "inline-flex shrink-0 items-center rounded-full text-[10px] font-bold uppercase tracking-wide",
                  CHAT_LABEL_CLASSES[chatLabel],
                )}
                title={
                  chatLabel === "verified"
                    ? "Deal completed — delivered order or won deal"
                    : chatLabel === "processing"
                      ? "Deal in progress — open order or open deal"
                      : chatLabel === "pending"
                        ? "Awaiting something — our reply or an order review"
                        : "New customer — no orders yet"
                }
              >
                {CHAT_LABEL_TEXT[chatLabel]}
              </span>
            )}
            {isVipContact(contact) && (
              <span
                className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                title={t("vipTitle")}
              >
                <Crown className="h-2.5 w-2.5" />
                {t("vip")}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <span className="text-[10px] text-[#667781]">{timeAgo}</span>
            {isBlocked && (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive"
                title={t("blockedTitle")}
              >
                <Ban className="h-2.5 w-2.5" />
                {t("blocked")}
              </span>
            )}
            {snoozed && snoozeDesc && (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                title={st("snoozed")}
              >
                <Clock className="h-2.5 w-2.5" />
                {snoozeDesc.day === "today"
                  ? st("snoozedUntilToday", { time: snoozeDesc.time })
                  : snoozeDesc.day === "tomorrow"
                    ? st("snoozedUntilTomorrow", { time: snoozeDesc.time })
                    : st("snoozedUntilDate", {
                        date: snoozeDesc.date,
                        time: snoozeDesc.time,
                      })}
              </span>
            )}
            {aiStatus === "ai" && (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-medium text-[#008069]"
                title={t("aiOnTitle")}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-[#00A884]" />
                {t("aiOn")}
              </span>
            )}
            {aiStatus === "handover" && (
              <span
                className="text-[10px] text-[#667781]"
                title={t("aiHandoverTitle")}
              >
                {t("aiHandover")}
              </span>
            )}
          </span>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p className="truncate text-xs text-[#667781]">
            {conversation.last_message_text || t("noMessagesYet")}
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
            {buyingIntentService && (
              <span
                className="inline-flex items-center rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                title={t("orderReadyTitle", { service: buyingIntentService })}
              >
                {t("orderReady")}
              </span>
            )}
            {assigneeInitial && (
              <span
                className="flex h-4 w-4 items-center justify-center rounded-full bg-[#00A884]/15 text-[9px] font-bold text-[#008069]"
                title={t("assignedTo", { name: assigneeName })}
              >
                {assigneeInitial}
              </span>
            )}
            {conversation.unread_count > 0 && (
              <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-[#00A884] px-1 text-[10px] font-bold text-white">
                {conversation.unread_count}
              </span>
            )}
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                STATUS_COLORS[conversation.status]
              )}
              title={conversation.status}
            />
          </div>
        </div>
      </div>

      {/* Row menu: block / unblock + delete chat. stopPropagation so the
       * menu never selects the row; the trigger only appears on hover
       * (and for the active row) to keep the list clean. */}
      <div
        className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 transition-opacity focus-within:opacity-100 group-hover/row:opacity-100"
        onClick={(e) => e.stopPropagation()}
      >
        <DropdownMenu>
          <DropdownMenuTrigger
            className="flex h-6 w-6 items-center justify-center rounded-md text-[#667781] hover:bg-[#E9EDEF] hover:text-[#111B21]"
            aria-label={t("rowMenu")}
          >
            <MoreVertical className="h-5 w-5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="border-[#E9EDEF] bg-white">
            <DropdownMenuItem
              onClick={() => handleSnooze("1h")}
              className="text-sm text-popover-foreground"
            >
              <Clock className="mr-2 h-4 w-4" />
              {st("snooze1h")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => handleSnooze("3h")}
              className="text-sm text-popover-foreground"
            >
              <Clock className="mr-2 h-4 w-4" />
              {st("snooze3h")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => handleSnooze("tomorrow")}
              className="text-sm text-popover-foreground"
            >
              <Clock className="mr-2 h-4 w-4" />
              {st("snoozeTomorrow")}
            </DropdownMenuItem>
            {snoozed && (
              <DropdownMenuItem
                onClick={handleUnsnooze}
                className="text-sm text-popover-foreground"
              >
                <Clock className="mr-2 h-4 w-4" />
                {st("unsnooze")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onClick={handleBlockToggle}
              className="text-sm text-popover-foreground"
            >
              <Ban className="mr-2 h-4 w-4" />
              {isBlocked ? t("unblock") : t("block")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={handleDeleteChat}
              className="text-sm text-destructive focus:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4" />
              {t("deleteChat")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
