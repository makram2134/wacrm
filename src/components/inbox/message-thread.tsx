"use client";

import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo, Fragment } from "react";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { usePresence } from "@/hooks/use-presence";
import { PresenceDot } from "@/components/presence/presence-dot";
import { presenceLabel } from "@/lib/presence";
import { formatLastActive } from "@/lib/time/last-active";
import { cn } from "@/lib/utils";
import type {
  Conversation,
  Message,
  MessageReaction,
  Contact,
  ConversationStatus,
  MessageTemplate,
  Profile,
  InteractiveMessagePayload,
} from "@/types";
import {
  MessageSquare,
  ChevronDown,
  Loader2,
  UserPlus,
  Check,
  Clock,
  ArrowLeft,
  RefreshCw,
  PanelRightOpen,
  PanelRightClose,
  FileText,
  Image as ImageIcon,
  Music,
  Video,
  AlertTriangle,
  StickyNote,
} from "lucide-react";
import { format, isToday, isYesterday, differenceInHours } from "date-fns";
import { useLocale, useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { MessageBubble } from "./message-bubble";
import { WA_CHAT_BG_CLASSES } from "./wa-theme";
import { VoiceMessagePlayer } from "./voice-message-player";
import { MessageActions } from "./message-actions";
import { MediaLightbox } from "./media-lightbox";
import { collectMediaGallery } from "@/lib/media/gallery";
import {
  collectPaymentToolsMessageIds,
  isPaymentProofBannerOrder,
  isToolsLinkedOrder,
} from "@/lib/payments/proof-tools";
import { useMediaBlobUrl } from "@/hooks/use-media-blob-url";
import {
  MessageComposer,
  CHAT_MEDIA_BUCKET,
  type SendMediaPayload,
} from "./message-composer";
import { deleteAccountMedia } from "@/lib/storage/upload-media";
import { TemplatePicker } from "./template-picker";
import { AiThreadBanner } from "./ai-thread-banner";
import {
  InternalNotes,
  type InternalNoteView,
  type NoteMember,
} from "./internal-notes";
import { PaymentProofBanner } from "@/components/orders/payment-proof-banner";
import {
  PaymentReceivedLabel,
  type UnclaimedPaymentProof,
} from "./payment-received-label";
import { DealDescriptionPanel } from "@/components/inbox/deal-description-panel";
import type { Order } from "@/lib/orders/types";
import { AiToggleSwitch, type AiTogglePatch } from "./ai-toggle-switch";
import { isAiToggleOn } from "@/lib/ai/toggle";
import {
  fetchAiAccountStatus,
  type AiAccountStatus,
} from "@/lib/ai/account-status-cache";
import { VoiceModeSelect } from "./voice-mode-select";
import type { ChatVoiceMode } from "@/lib/ai/voice-mode";
import { SUPPORT_TAG_NAME } from "@/lib/ai/support";
import { buildReplyPreview } from "./reply-quote";
import {
  renderTemplateBody,
  templateHeaderMediaUrl,
} from "@/lib/whatsapp/template-body";
import {
  matchMessageTemplate,
  templateNamesInMessages,
} from "@/lib/whatsapp/template-message-view";
import { contactHandle } from "@/lib/whatsapp/wa-identity";
import { resolveAssignmentResult } from "@/lib/inbox/assignment";
import {
  businessReactionOn,
  withBusinessReaction,
} from "@/lib/inbox/business-reaction";
import { toast } from "sonner";
import { fetchWithRetry } from "@/lib/fetch-retry";
import { Button } from "@/components/ui/button";
import {
  confirmedSendUpdate,
  isTempMessage,
  newTempMessageId,
} from "@/lib/inbox/optimistic-messages";

const MESSAGE_PAGE_SIZE = 200;

interface ReplyDraft {
  id: string;
  authorLabel: string;
  preview: string;
}

interface MessageThreadProps {
  conversation: Conversation | null;
  contact: Contact | null;
  messages: Message[];
  onMessagesLoaded: (messages: Message[], conversationId: string) => void;
  onOlderMessagesLoaded?: (messages: Message[]) => void;
  onNewMessage: (message: Message) => void;
  onUpdateMessage: (id: string, updates: Partial<Message>) => void;
  onStatusChange: (conversationId: string, status: ConversationStatus) => void;
  onAssignChange: (
    conversationId: string,
    assignedAgentId: string | null,
  ) => void;
  /**
   * Patches the per-chat AI state (pause flag + toggle pin + assignee)
   * after the header AI switch or the Take over / Resume AI banner
   * flips it. The page applies the patch to both its conversation
   * list and the active thread; the realtime UPDATE reconciles the
   * exact row either way. Optional so existing callers keep working.
   */
  onAiStateChange?: (conversationId: string, patch: AiTogglePatch) => void;
  /**
   * On mobile, the thread is shown full-screen with the conversation list
   * hidden. This callback lets the page deselect the active conversation
   * and reveal the list again. Rendered as a back-arrow in the header on
   * mobile only.
   */
  onBack?: () => void;
  /**
   * Increment to force the messages + reactions fetch effects to refire.
   * Parent bumps this on realtime reconnect / tab visibility → visible
   * so the open thread catches up on any events sent while the WS was
   * disconnected or the tab was throttled. Optional so existing callers
   * keep working.
   */
  resyncToken?: number;
  /**
   * Fired by the manual-refresh button in the thread header. The parent
   * typically bumps the same `resyncToken` it controls — this gives the
   * user a way to force a refetch when they suspect realtime missed an
   * event (or they're impatient). Optional so existing callers keep
   * working; the button is only rendered when this is provided.
   */
  onRefresh?: () => void;
  /**
   * Desktop-only contact-panel toggle. The page owns the open/closed
   * state (it's the one that renders the sidebar), so the thread just
   * reflects it and asks the page to flip it. Both optional so existing
   * callers keep working; the toggle button only renders when
   * `onToggleContactPanel` is wired up.
   */
  contactPanelOpen?: boolean;
  onToggleContactPanel?: () => void;
}

function formatDateSeparator(dateStr: string, t: ReturnType<typeof useTranslations>, locale: string): string {
  const date = new Date(dateStr);
  if (isToday(date)) return t("today");
  if (isYesterday(date)) return t("yesterday");
  return date.toLocaleDateString(locale, { month: "long", day: "numeric", year: "numeric" });
}

function groupMessagesByDate(messages: Message[]) {
  const groups: { date: string; messages: Message[] }[] = [];
  let currentDate = "";

  for (const msg of messages) {
    const day = format(new Date(msg.created_at), "yyyy-MM-dd");
    if (day !== currentDate) {
      currentDate = day;
      groups.push({ date: msg.created_at, messages: [msg] });
    } else {
      groups[groups.length - 1].messages.push(msg);
    }
  }

  return groups;
}

// --- Starred messages + Media tab (feature 11) -----------------------
// The gallery is derived from the messages the thread already holds
// (no extra fetch), mirroring `collectMediaGallery` — except it also
// covers audio + documents, which the lightbox can't page through
// (nothing to look at / handed to the OS instead). Those render as
// icon + label cards; images and videos open the shared lightbox.

const GALLERY_CONTENT_TYPES: Message["content_type"][] = [
  "image",
  "video",
  "document",
  "audio",
];

function ThreadTabButton({
  active,
  onClick,
  icon,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  count?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
        active
          ? "bg-[#00A884]/10 text-[#008069]"
          : "text-[#667781] hover:bg-[#F5F6F6] hover:text-[#111B21]",
      )}
    >
      {icon}
      {label}
      {typeof count === "number" && (
        <span className="rounded-full bg-[#00A884] px-1.5 py-px text-[10px] tabular-nums text-white">
          {count}
        </span>
      )}
    </button>
  );
}

function GalleryImageThumb({
  message,
  onOpen,
}: {
  message: Message;
  onOpen: () => void;
}) {
  const tBubble = useTranslations("Inbox.bubble");
  const { src, status } = useMediaBlobUrl(message.media_url);
  const [broken, setBroken] = useState(false);

  if (status === "error" || broken) {
    return (
      <div className="flex aspect-square items-center justify-center bg-[#F0F2F5]">
        <ImageIcon className="h-6 w-6 text-[#667781]" />
      </div>
    );
  }
  if (status !== "ready" || !src) {
    return (
      <div className="flex aspect-square items-center justify-center bg-[#F0F2F5]">
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-[#00A884] border-t-transparent" />
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={tBubble("viewImage")}
      className="block aspect-square w-full cursor-zoom-in overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={message.content_text || tBubble("imageAlt")}
        onError={() => setBroken(true)}
        className="h-full w-full object-cover"
      />
    </button>
  );
}

function ThreadMediaGallery({
  items,
  onOpenMedia,
}: {
  items: Message[];
  /** Opens the thread lightbox (image/video only). */
  onOpenMedia: (messageId: string) => void;
}) {
  const t = useTranslations("Inbox.messageThread");
  const tBubble = useTranslations("Inbox.bubble");

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12">
        <p className="text-sm text-[#667781]">{t("mediaEmpty")}</p>
      </div>
    );
  }

  const typeLabel = (m: Message) =>
    m.content_type === "video"
      ? tBubble("video")
      : m.content_type === "audio"
        ? tBubble("audio")
        : tBubble("document");

  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {items.map((m) => {
        const label = m.content_text || typeLabel(m);
        const when = format(new Date(m.created_at), "MMM d, HH:mm");
        const caption = (
          <div className="min-w-0 px-2 py-1.5">
            <p className="truncate text-xs font-medium text-[#111B21]">
              {label}
            </p>
            <p className="text-[10px] tabular-nums text-[#667781]">
              {when}
            </p>
          </div>
        );
        if (m.content_type === "image") {
          return (
            <div
              key={m.id}
              className="overflow-hidden rounded-lg border border-[#E9EDEF] bg-white"
            >
              <GalleryImageThumb
                message={m}
                onOpen={() => onOpenMedia(m.id)}
              />
              {caption}
            </div>
          );
        }
        if (m.content_type === "video") {
          return (
            <div
              key={m.id}
              className="overflow-hidden rounded-lg border border-[#E9EDEF] bg-white"
            >
              <button
                type="button"
                onClick={() => onOpenMedia(m.id)}
                aria-label={tBubble("expandVideo")}
                className="flex aspect-square w-full flex-col items-center justify-center gap-1 bg-[#F0F2F5] text-[#667781] transition-colors hover:bg-[#E9EDEF] hover:text-[#111B21]"
              >
                <Video className="h-7 w-7" />
                <span className="text-[10px]">{tBubble("video")}</span>
              </button>
              {caption}
            </div>
          );
        }
        if (m.content_type === "audio") {
          return (
            <div
              key={m.id}
              className="overflow-hidden rounded-lg border border-[#E9EDEF] bg-white"
            >
              <div className="flex aspect-square flex-col items-center justify-center gap-2 bg-[#F0F2F5] px-2">
                <Music className="h-7 w-7 text-[#667781]" />
                {/* Plain URL, not a blob — streams instead of buffering.
                    Custom player, no generic <audio controls>. */}
                <VoiceMessagePlayer
                  src={m.media_url ?? ""}
                  compact
                  isOutgoing={m.sender_type !== "customer"}
                />
              </div>
              {caption}
            </div>
          );
        }
        // document — handed to the OS/browser, not rendered inline.
        return (
          <div
            key={m.id}
            className="overflow-hidden rounded-lg border border-border bg-card"
          >
            <a
              href={m.media_url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex aspect-square flex-col items-center justify-center gap-1 bg-[#F0F2F5] text-[#667781] transition-colors hover:bg-[#E9EDEF] hover:text-[#111B21]"
            >
              <FileText className="h-7 w-7" />
              <span className="text-[10px]">{tBubble("document")}</span>
            </a>
            {caption}
          </div>
        );
      })}
    </div>
  );
}

const STATUS_OPTIONS: { label: string; value: ConversationStatus; color: string }[] = [
  { label: "Open", value: "open", color: "text-[#008069]" },
  { label: "Pending", value: "pending", color: "text-amber-500" },
  { label: "Closed", value: "closed", color: "text-[#667781]" },
];

// Cream WhatsApp chat background + faint doodle tile (see
// ./wa-theme.ts). Shared by the active thread and the empty state so
// swapping between them doesn't change the pattern under the eye.

export function MessageThread({
  conversation,
  contact,
  messages,
  onMessagesLoaded,
  onOlderMessagesLoaded,
  onNewMessage,
  onUpdateMessage,
  onStatusChange,
  onAssignChange,
  onAiStateChange,
  onBack,
  resyncToken = 0,
  onRefresh,
  contactPanelOpen,
  onToggleContactPanel,
}: MessageThreadProps) {
  const t = useTranslations("Inbox.messageThread");
  const locale = useLocale();
  const tTimer = useTranslations("Inbox.sessionTimer");
  const tQuote = useTranslations("Inbox.replyQuote");
  const tNotes = useTranslations("Team.notes");

  const { user, accountId, canManageMembers, isViewer } = useAuth();
  const { getPresence, getRow, now } = usePresence();
  const [loading, setLoading] = useState(false);
  // Owner lockout while AI is ON (Part 3) — account-level half of the
  // effective AI-on state. Fetched through the same 30 s module cache
  // the header AI switch uses (`fetchAiAccountStatus`), so this is
  // usually a cache hit, not a second /api/ai/config request. The
  // per-chat half comes from the conversation row + contact tags
  // (support mode) below; the two halves combine in `aiLocked`.
  // `null` = still loading → fail-open (never lock before we know).
  const [aiAccountStatus, setAiAccountStatus] =
    useState<AiAccountStatus | null>(null);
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
  // Latest-value mirror of `aiLocked` (computed further down, after
  // `supportMode`) for the send handlers above it: they run after
  // render, so the ref always holds the current value without
  // re-creating every handler on each toggle flip.
  const aiLockedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const [olderPages, setOlderPages] = useState<{
    conversationId: string;
    hasOlder: boolean;
  } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profilesVersion, setProfilesVersion] = useState(0);
  const [reactions, setReactions] = useState<MessageReaction[]>([]);
  const [sentTemplates, setSentTemplates] = useState<MessageTemplate[]>([]);
  const sentTemplateNames = useMemo(
    () => templateNamesInMessages(messages).join("\n"),
    [messages],
  );
  useEffect(() => {
    if (!sentTemplateNames) return;

    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from("message_templates")
        .select("*")
        .in("name", sentTemplateNames.split("\n"));

      if (cancelled) return;
      if (error) {
        console.error("Failed to fetch sent templates:", error);
        return;
      }
      setSentTemplates((data as MessageTemplate[]) ?? []);
    })();

    return () => {
      cancelled = true;
    };
  }, [sentTemplateNames]);
  // Purely visual spin state for the manual-refresh button. The actual
  // refetch is fire-and-forget through `onRefresh` (which bumps the
  // parent's resyncToken); the 700ms spin is just feedback so the click
  // doesn't feel like a no-op. Cleared via the timer ref on unmount.
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
      }
    };
  }, []);
  const handleRefreshClick = useCallback(() => {
    if (isRefreshing || !onRefresh) return;
    setIsRefreshing(true);
    onRefresh();
    refreshTimerRef.current = setTimeout(() => {
      setIsRefreshing(false);
      refreshTimerRef.current = null;
    }, 700);
  }, [isRefreshing, onRefresh]);
  const [replyTo, setReplyTo] = useState<ReplyDraft | null>(null);
  // Messages vs Media gallery view (feature 11). Resets to messages
  // when the active conversation changes, like the reply draft.
  const [threadTab, setThreadTab] = useState<"messages" | "media" | "notes">("messages");
  // Which attachment the media viewer is showing. Lives here rather than in
  // the bubble so the viewer can page through every image/video in the
  // thread (issue #373). Paired with the conversation it belongs to and read
  // back through that check below, so switching threads closes the viewer
  // without an effect racing the messages refetch.
  const [openMedia, setOpenMedia] = useState<{
    conversationId: string;
    messageId: string;
  } | null>(null);

  // Profiles are bounded by RLS to rows the current user is allowed to
  // see — today that's just the current user, but the dropdown keeps the
  // shape ready for shared-team workspaces without a refactor.
  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();
    supabase
      .from("profiles")
      .select("*")
      .order("full_name")
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error("Failed to fetch profiles:", error);
          return;
        }
        setProfiles((data as Profile[]) ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [profilesVersion]);

  // 24-hour session timer
  const sessionInfo = useMemo(() => {
    if (!messages.length) return { expired: false, remaining: "" };

    // Find last customer message
    const lastCustomerMsg = [...messages]
      .reverse()
      .find((m) => m.sender_type === "customer");

    if (!lastCustomerMsg) return { expired: true, remaining: tTimer("noCustomerMessages") };

    const hoursSince = differenceInHours(new Date(), new Date(lastCustomerMsg.created_at));
    const expired = hoursSince >= 24;

    if (expired) {
      return { expired: true, remaining: tTimer("expired") };
    }

    const hoursLeft = 24 - hoursSince;
    const remaining =
      hoursLeft >= 1
        ? tTimer("xhRemaining", { hours: Math.floor(hoursLeft) })
        : tTimer("xmRemaining", { minutes: Math.floor(hoursLeft * 60) });

    return { expired, remaining };
  }, [messages, tTimer]);

  // Store latest callback in a ref so fetchMessages doesn't need to
  // depend on `onMessagesLoaded` — otherwise parent re-renders cause
  // fetchMessages to change → useEffect re-fires → refetch → realtime
  // UPDATE on conversations.unread_count → parent re-renders → LOOP.
  // The ref is written inside an effect so the mutation doesn't happen
  // during render (React 19 refs rule); consumers only read `.current`
  // inside the async fetch completion, which runs after the render.
  const onMessagesLoadedRef = useRef(onMessagesLoaded);
  useEffect(() => {
    onMessagesLoadedRef.current = onMessagesLoaded;
  });

  const conversationId = conversation?.id;
  // Per-chat AI voice reply mode (Option E, male-voice race fix
  // 2026-12-09): owned HERE, not inside the header select, so the
  // composer reads the same value the header shows when it sends.
  // A voice note sent right after changing the mode carries the NEW
  // selection in its POST body instead of whatever the DB still
  // holds. Resets to the default when the active conversation
  // changes (this thread is NOT keyed by conversation in the inbox
  // page) — the select's fetch-on-mount then lifts the stored mode
  // for the new chat back up via onChange.
  const [voiceMode, setVoiceMode] = useState<ChatVoiceMode>("automatic");
  useEffect(() => {
    setVoiceMode("automatic");
  }, [conversationId]);
  const hasUnread = (conversation?.unread_count ?? 0) > 0;
  const hasOlderMessages =
    !!olderPages && olderPages.conversationId === conversationId && olderPages.hasOlder;

  const mediaMessageId =
    openMedia && openMedia.conversationId === conversationId
      ? openMedia.messageId
      : null;
  const handleMediaChange = useCallback(
    (messageId: string | null) => {
      setOpenMedia(
        messageId && conversationId ? { conversationId, messageId } : null,
      );
    },
    [conversationId],
  );

  // Fetch messages whenever the selected conversation changes. Kept
  // separate from the unread-reset effect so that incoming messages
  // arriving while the thread is open don't trigger a full refetch —
  // they only flip hasUnread, which only the reset effect listens to.
  useEffect(() => {
    if (!conversationId) return;

    const supabase = createClient();
    let cancelled = false;

    (async () => {
      setLoading(true);

      const { data, error } = await supabase
        .from("messages")
        .select("*")
        .eq("conversation_id", conversationId)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(MESSAGE_PAGE_SIZE);

      if (cancelled) return;

      if (error) {
        console.error("Failed to fetch messages:", error);
      } else {
        const newestPage = ((data ?? []) as Message[]).slice().reverse();
        setOlderPages({
          conversationId,
          hasOlder: newestPage.length === MESSAGE_PAGE_SIZE,
        });
        onMessagesLoadedRef.current(newestPage, conversationId);
      }

      if (!cancelled) setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus —
    // realtime is best-effort and any message events sent while the WS
    // was disconnected or throttled are otherwise lost.
  }, [conversationId, resyncToken]);

  // --- Orders (feature 2) — payment-proof banner state. This block
  // (+ the PaymentProofBanner render in the message list below) is
  // the ONLY orders edit in this file. Loads the conversation's open
  // order_placed orders that carry a payment-proof image, so the
  // banner renders inline under the matching message bubble.
  // `messages.length` is a dep so a proof image arriving while the
  // thread is open shows its banner without a manual refresh.
  // Fail-open: a failed fetch just means no banner, never a broken
  // thread.
  const [proofOrders, setProofOrders] = useState<Order[]>([]);
  const proofOrderByMessageId = useMemo(() => {
    const map = new Map<string, Order>();
    for (const order of proofOrders) {
      if (order.payment_proof_message_id) {
        map.set(order.payment_proof_message_id, order);
      }
    }
    return map;
  }, [proofOrders]);
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    (async () => {
      try {
        // Retried: a transient first-visit failure (cold Vercel
        // function) used to leave the banner absent until
        // messages.length changed (~90–120s on a fresh load).
        const res = await fetchWithRetry(
          `/api/orders?conversation_id=${conversationId}&status=order_placed`,
        );
        const json = await res.json().catch(() => ({}));
        if (cancelled || !res.ok) return;
        setProofOrders(
          ((json.orders ?? []) as Order[]).filter(
            (o) => o.payment_proof_message_id,
          ),
        );
      } catch {
        if (!cancelled) setProofOrders([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken, messages.length]);

  // --- Payment-screenshot tools (gate fix, 2026-12-09) — orders in
  // ANY non-cancelled status linked to a payment-proof image. The
  // banner above stays order_placed-only (proofOrders), but the
  // Summarize panel + blurred download must also appear on a paid
  // order's receipt: a payment_done order's screenshot is exactly
  // the proof the owner wants to share in groups. Same fetch shape
  // and fail-open behaviour as proofOrders (no status filter here;
  // the non-cancelled filter is `isToolsLinkedOrder`, unit-tested
  // in src/lib/payments/proof-tools.ts). This state feeds ONLY the
  // tools gate below — never the banner or the label.
  const [linkedProofOrders, setLinkedProofOrders] = useState<Order[]>([]);
  const linkedProofOrderByMessageId = useMemo(() => {
    const map = new Map<string, Order>();
    for (const order of linkedProofOrders) {
      if (order.payment_proof_message_id) {
        map.set(order.payment_proof_message_id, order);
      }
    }
    return map;
  }, [linkedProofOrders]);
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    (async () => {
      try {
        // Retried like proofOrders above (same transient
        // first-visit failure mode).
        const res = await fetchWithRetry(
          `/api/orders?conversation_id=${conversationId}`,
        );
        const json = await res.json().catch(() => ({}));
        if (cancelled || !res.ok) return;
        setLinkedProofOrders(
          ((json.orders ?? []) as Order[]).filter(isToolsLinkedOrder),
        );
      } catch {
        if (!cancelled) setLinkedProofOrders([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken, messages.length]);

  // --- Payment Received (Part 3) — unclaimed payment screenshots.
  // Same shape as the proof-orders block above: payment images
  // Gemini vision already read as payments, with no order linked
  // yet. Each one renders a "Payment Received" label under its
  // bubble with the owner-only "Send to AI to confirm this order"
  // action. Fail-open: a failed fetch just means no label, never
  // a broken thread. Confirming removes the proof from this list
  // (and adds the created order to proofOrders, so the
  // payment-proof banner takes over for that message).
  const [unclaimedProofs, setUnclaimedProofs] = useState<
    UnclaimedPaymentProof[]
  >([]);
  const unclaimedProofByMessageId = useMemo(() => {
    const map = new Map<string, UnclaimedPaymentProof>();
    for (const proof of unclaimedProofs) {
      map.set(proof.message_id, proof);
    }
    return map;
  }, [unclaimedProofs]);
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    (async () => {
      try {
        // Retried like proofOrders above (same transient
        // first-visit failure mode).
        const res = await fetchWithRetry(
          `/api/payments/unclaimed-proofs?conversation_id=${conversationId}`,
        );
        const json = await res.json().catch(() => ({}));
        if (cancelled || !res.ok) return;
        setUnclaimedProofs(
          (json.proofs ?? []) as UnclaimedPaymentProof[],
        );
      } catch {
        if (!cancelled) setUnclaimedProofs([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken, messages.length]);

  // Payment-screenshot tools (gate fix, 2026-12-09) — the message
  // ids the Summarize panel + blurred download appear for: an
  // order_placed proof order, an unclaimed proof, or ANY
  // non-cancelled order linked to the image. One set feeds the
  // panel gate, the bubble's `isPaymentProof`, and the viewer's
  // gallery flag, so the thread and the lightbox can never
  // disagree. The banner and the "Payment Received" label keep
  // their own narrower gates at the render site below.
  const paymentToolsMessageIds = useMemo(
    () =>
      collectPaymentToolsMessageIds(
        proofOrderByMessageId.keys(),
        unclaimedProofByMessageId.keys(),
        linkedProofOrderByMessageId.keys(),
      ),
    [
      proofOrderByMessageId,
      unclaimedProofByMessageId,
      linkedProofOrderByMessageId,
    ],
  );

  // Smart replies (Phase 1 — AI Sales Engine). When the latest
  // message is from the customer, fetch up to 3 suggested replies
  // once per message; tapping one fills the composer (never
  // auto-sends). Fail-silent: on error the chips just don't show.
  // `composerFill` carries a nonce so the same suggestion tapped
  // twice still lands in the composer.
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  const latestCustomerMessageId =
    lastMessage && lastMessage.sender_type === "customer"
      ? lastMessage.id
      : null;
  const [smartReplies, setSmartReplies] = useState<string[] | null>(null);
  const [smartRepliesLoading, setSmartRepliesLoading] = useState(false);
  const [smartRepliesFor, setSmartRepliesFor] = useState<string | null>(null);
  const [composerFill, setComposerFill] = useState<{
    text: string;
    nonce: number;
  } | null>(null);
  useEffect(() => {
    if (!conversationId || !latestCustomerMessageId) {
      setSmartReplies(null);
      setSmartRepliesFor(null);
      return;
    }
    if (smartRepliesFor === latestCustomerMessageId) return;
    let cancelled = false;
    setSmartRepliesLoading(true);
    (async () => {
      try {
        const res = await fetch("/api/ai/smart-replies", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversation_id: conversationId }),
        });
        if (!res.ok || cancelled) return;
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        const suggestions = Array.isArray(data.suggestions)
          ? data.suggestions
              .filter((v: unknown): v is string => typeof v === "string")
              .slice(0, 3)
          : [];
        setSmartReplies(suggestions);
        setSmartRepliesFor(latestCustomerMessageId);
      } catch {
        // Hide on error — and mark this message as attempted so a
        // failing route isn't hammered on every render.
        if (!cancelled) {
          setSmartReplies(null);
          setSmartRepliesFor(latestCustomerMessageId);
        }
      } finally {
        if (!cancelled) setSmartRepliesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, latestCustomerMessageId, smartRepliesFor]);

  // --- Team inbox intelligence (Phase 5, Worker A) ---
  // Angry-customer alert (badge in the header) + voice-note
  // transcripts under audio bubbles. Both are read-only observers:
  // the alert never auto-replies, auto-blocks, or changes AI state,
  // and a transcript is only fetched/transcribed on demand.
  // i18n keys live under Inbox.messageThread (angryAlert*,
  // transcript*); the coordinator merges them.
  interface AngryAlertBadge {
    id: string;
    level: "low" | "medium" | "high";
    score: number;
    reasons: string[];
  }
  const [angryAlert, setAngryAlert] = useState<AngryAlertBadge | null>(null);
  const [transcripts, setTranscripts] = useState<Record<string, string>>({});
  const [transcribingIds, setTranscribingIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [transcriptFailedIds, setTranscriptFailedIds] = useState<
    ReadonlySet<string>
  >(new Set());

  // Score the latest customer message whenever it changes (same
  // trigger as smart replies) and refresh the open alert for this
  // thread. Fail-silent: a missing table or a failed score just
  // means no badge. The POST dedupes on message_id, so re-scoring
  // never spawns duplicate alerts.
  useEffect(() => {
    if (!conversationId) {
      setAngryAlert(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        if (latestCustomerMessageId) {
          await fetch("/api/team/angry-alerts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ conversation_id: conversationId }),
          }).catch(() => null);
        }
        if (cancelled) return;
        const res = await fetch(
          `/api/team/angry-alerts?conversation_id=${encodeURIComponent(
            conversationId,
          )}&status=open`,
        );
        if (!res.ok || cancelled) return;
        const data = await res.json().catch(() => ({}));
        const first = Array.isArray(data.alerts) ? data.alerts[0] : null;
        setAngryAlert(
          first
            ? {
                id: first.id,
                level: first.level,
                score: first.score,
                reasons: Array.isArray(first.reasons) ? first.reasons : [],
              }
            : null,
        );
      } catch {
        if (!cancelled) setAngryAlert(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, latestCustomerMessageId]);

  // Stored transcripts for this thread. Fetched once per
  // conversation; a transcript is only created on demand via the
  // button under a voice note (POST below reuses a stored row).
  useEffect(() => {
    if (!conversationId) {
      setTranscripts({});
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/team/transcripts?conversation_id=${encodeURIComponent(
            conversationId,
          )}`,
        );
        if (!res.ok || cancelled) return;
        const data = await res.json().catch(() => ({}));
        if (cancelled || !Array.isArray(data.transcripts)) return;
        const next: Record<string, string> = {};
        for (const row of data.transcripts) {
          if (typeof row?.message_id === "string" && typeof row?.transcript === "string") {
            next[row.message_id] = row.transcript;
          }
        }
        setTranscripts(next);
      } catch {
        // Fail-silent: voice notes still play without a transcript.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  const handleTranscribe = useCallback(async (messageId: string) => {
    if (transcribingIds.has(messageId)) return;
    setTranscribingIds((prev) => new Set(prev).add(messageId));
    setTranscriptFailedIds((prev) => {
      const next = new Set(prev);
      next.delete(messageId);
      return next;
    });
    try {
      const res = await fetch("/api/team/transcripts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message_id: messageId }),
      });
      if (!res.ok) throw new Error(`transcribe failed: ${res.status}`);
      const data = await res.json().catch(() => ({}));
      if (typeof data.transcript !== "string" || !data.transcript.trim()) {
        throw new Error("empty transcript");
      }
      setTranscripts((prev) => ({ ...prev, [messageId]: data.transcript }));
    } catch (err) {
      console.error("Failed to transcribe voice note:", err);
      setTranscriptFailedIds((prev) => new Set(prev).add(messageId));
    } finally {
      setTranscribingIds((prev) => {
        const next = new Set(prev);
        next.delete(messageId);
        return next;
      });
    }
  }, [transcribingIds]);

  const handleAcknowledgeAlert = useCallback(async () => {
    if (!angryAlert) return;
    try {
      const res = await fetch("/api/team/angry-alerts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alert_id: angryAlert.id }),
      });
      if (!res.ok) throw new Error(`acknowledge failed: ${res.status}`);
      setAngryAlert(null);
    } catch (err) {
      console.error("Failed to acknowledge angry alert:", err);
      toast.error(t("angryAlertAcknowledgeFailed"));
    }
  }, [angryAlert, t]);

  // Internal notes (Phase 5, feature 7) — private team notes on this
  // chat, shown on the Notes tab. The thread owns the data: notes are
  // fetched once per conversation, members once per mount, and adding
  // a note POSTs to /api/team/notes. Fail-silent until migration 078
  // lands (the API returns an empty list / 500 "not available yet").
  // Author names resolve from the members list; unknown authors fall
  // back to the Team.notes.unknownAuthor label.
  const [internalNotes, setInternalNotes] = useState<InternalNoteView[]>([]);
  const [noteMembers, setNoteMembers] = useState<NoteMember[]>([]);
  const [notesLoading, setNotesLoading] = useState(false);

  const loadInternalNotes = useCallback(async () => {
    if (!conversationId) {
      setInternalNotes([]);
      return;
    }
    setNotesLoading(true);
    try {
      const [notesRes, membersRes] = await Promise.all([
        fetch(
          `/api/team/notes?conversation_id=${encodeURIComponent(conversationId)}`,
        ),
        fetch("/api/account/members"),
      ]);
      const notesData = await notesRes.json().catch(() => ({}));
      const membersData = await membersRes.json().catch(() => ({}));
      const members: NoteMember[] = Array.isArray(membersData.members)
        ? membersData.members
            .filter(
              (m: { user_id?: unknown; full_name?: unknown }) =>
                typeof m?.user_id === "string" &&
                typeof m?.full_name === "string",
            )
            .map((m: { user_id: string; full_name: string }) => ({
              user_id: m.user_id,
              full_name: m.full_name,
            }))
        : [];
      setNoteMembers(members);
      const byId = new Map(members.map((m) => [m.user_id, m.full_name]));
      setInternalNotes(
        Array.isArray(notesData.notes)
          ? notesData.notes
              .filter(
                (n: { id?: unknown; body?: unknown }) =>
                  typeof n?.id === "string" && typeof n?.body === "string",
              )
              .map(
                (n: {
                  id: string;
                  author_user_id?: string;
                  body: string;
                  created_at?: string;
                  mentioned_user_ids?: string[];
                }) => ({
                  id: n.id,
                  author_user_id: n.author_user_id ?? "",
                  author_name:
                    byId.get(n.author_user_id ?? "") ??
                    tNotes("unknownAuthor"),
                  body: n.body,
                  created_at: n.created_at ?? "",
                  mentioned_user_ids: n.mentioned_user_ids ?? [],
                }),
              )
          : [],
      );
    } catch {
      // Fail-silent: the Notes tab shows its empty state.
    } finally {
      setNotesLoading(false);
    }
  }, [conversationId, tNotes]);

  useEffect(() => {
    void loadInternalNotes();
  }, [conversationId, loadInternalNotes]);

  const handleAddNote = useCallback(
    async (body: string, mentionedUserIds: string[]) => {
      if (!conversationId) return;
      const res = await fetch("/api/team/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversation_id: conversationId,
          body,
          mentioned_user_ids: mentionedUserIds,
        }),
      });
      if (!res.ok) throw new Error(`add note failed: ${res.status}`);
      await loadInternalNotes();
    },
    [conversationId, loadInternalNotes],
  );

  const loadOlderMessages = useCallback(async () => {
    const oldest = messages.find((m) => !isTempMessage(m));
    if (!conversationId || !oldest || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const { data, error } = await createClient()
        .from("messages")
        .select("*")
        .eq("conversation_id", conversationId)
        .lte("created_at", oldest.created_at)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(MESSAGE_PAGE_SIZE);
      if (error) {
        console.error("Failed to fetch older messages:", error);
        toast.error(t("loadOlderFailed"));
        return;
      }
      const olderPage = ((data ?? []) as Message[]).slice().reverse();
      setOlderPages({
        conversationId,
        hasOlder: olderPage.length === MESSAGE_PAGE_SIZE,
      });
      const knownIds = new Set(messages.map((m) => m.id));
      const el = scrollRef.current;
      if (el && olderPage.some((m) => !knownIds.has(m.id))) {
        scrollAnchorRef.current = {
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
        };
      }
      onOlderMessagesLoaded?.(olderPage);
    } finally {
      setLoadingOlder(false);
    }
  }, [conversationId, loadingOlder, messages, onOlderMessagesLoaded, t]);

  // Reactions fetch — pulls the current state from the DB. Kept separate
  // from the channel subscription below so a `resyncToken` bump just
  // refetches the rows without also tearing down and rebuilding the
  // realtime channel.
  useEffect(() => {
    if (!conversationId) {
      setReactions([]);
      return;
    }
    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from("message_reactions")
        .select("*")
        .eq("conversation_id", conversationId);
      if (cancelled) return;
      if (error) {
        console.error("Failed to fetch reactions:", error);
        return;
      }
      setReactions((data as MessageReaction[]) ?? []);
    })();

    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken]);

  // Reactions realtime subscription per conversation. Subscribing here
  // (not at the page level) keeps the channel scoped to the visible
  // conversation and avoids cross-conversation chatter on a busy inbox.
  useEffect(() => {
    if (!conversationId) return;
    const supabase = createClient();

    const channel = supabase
      .channel(`reactions:${conversationId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "message_reactions",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as MessageReaction;
          setReactions((prev) => {
            if (prev.some((r) => r.id === row.id)) return prev;
            // Swap any matching optimistic temp row for the real one so
            // the pill doesn't double up after a successful POST.
            const tempIdx = prev.findIndex(
              (r) =>
                r.id.startsWith("temp-") &&
                r.message_id === row.message_id &&
                r.actor_type === row.actor_type &&
                r.actor_id === row.actor_id,
            );
            if (tempIdx >= 0) {
              const copy = prev.slice();
              copy[tempIdx] = row;
              return copy;
            }
            return [...prev, row];
          });
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "message_reactions",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as MessageReaction;
          setReactions((prev) => prev.map((r) => (r.id === row.id ? row : r)));
        },
      )
      .on(
        "postgres_changes",
        {
          event: "DELETE",
          schema: "public",
          table: "message_reactions",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const old = payload.old as Partial<MessageReaction>;
          if (!old?.id) return;
          setReactions((prev) => prev.filter((r) => r.id !== old.id));
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [conversationId]);

  // Clear any in-progress reply draft when the active conversation changes —
  // a quote pulled from conversation A shouldn't bleed into conversation B.
  useEffect(() => {
    setReplyTo(null);
    setThreadTab("messages");
  }, [conversationId]);

  // Reset the server-side unread_count to 0 whenever an unread count
  // surfaces on the active conversation — covers both (a) opening a
  // conversation that had unread messages and (b) new messages arriving
  // while the user is already viewing the thread (webhook server-bumps
  // unread_count to N+1; the realtime UPDATE propagates it into the
  // client, which re-runs this effect and flips it back to 0).
  //
  // Guarding on hasUnread prevents the eq-update loop: once unread_count
  // is 0 the condition is false, so no further UPDATE is issued.
  useEffect(() => {
    if (!conversationId || !hasUnread) return;
    const supabase = createClient();
    supabase
      .from("conversations")
      .update({ unread_count: 0 })
      .eq("id", conversationId)
      .then(({ error }) => {
        if (error) console.error("Failed to reset unread_count:", error);
      });
  }, [conversationId, hasUnread]);

  // Auto-scroll to bottom on new messages — messages view only, so a
  // new arrival doesn't yank the Media gallery to its bottom.
  useLayoutEffect(() => {
    if (threadTab !== "messages") return;
    const el = scrollRef.current;
    if (!el) return;
    const anchor = scrollAnchorRef.current;
    scrollAnchorRef.current = null;
    if (anchor) {
      el.scrollTop = el.scrollHeight - anchor.scrollHeight + anchor.scrollTop;
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, [messages, threadTab]);

  const handleSend = useCallback(
    async (text: string, replyToId?: string) => {
      // Owner lockout (Part 3): the composer is already disabled
      // while AI is ON, but a stale in-flight send must not slip
      // through either — the server route 409s it as well.
      if (!conversation || aiLockedRef.current) return;

      const tempId = newTempMessageId();

      // Optimistic update — shows the message immediately with "sending" status
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: "agent",
        content_type: "text",
        content_text: text,
        status: "sending",
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);

      try {
        const res = await fetch("/api/whatsapp/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: "text",
            content_text: text,
            reply_to_message_id: replyToId,
          }),
        });

        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = payload?.error || `HTTP ${res.status}`;
          console.error("Failed to send message:", reason);
          toast.error(t("sendFailed", { reason }));
          // Mark the optimistic bubble as failed so the user sees what happened
          onUpdateMessage(tempId, { status: "failed" });
          return;
        }

        // Success — the realtime INSERT event will replace the temp bubble
        // with the real DB row. If realtime hasn't arrived yet, at least
        // flip status to 'sent' so the UI stops showing "sending".
        onUpdateMessage(tempId, confirmedSendUpdate(payload));
      } catch (err) {
        console.error("Failed to send message:", err);
        const reason = err instanceof Error ? err.message : t("networkError");
        toast.error(t("sendFailed", { reason }));
        onUpdateMessage(tempId, { status: "failed" });
      }
    },
    [conversation, onNewMessage, onUpdateMessage, t]
  );

  const handleSendMedia = useCallback(
    async (payload: SendMediaPayload) => {
      // Owner lockout (Part 3) — see handleSend.
      if (!conversation || aiLockedRef.current) return;

      // Documents show their filename in our own bubble (and to the
      // recipient as the Meta caption when no caption was typed); other
      // kinds use the caption as-is. Audio carries no caption.
      const contentText =
        payload.kind === "document"
          ? payload.caption || payload.filename || t("documentFallback")
          : payload.caption;

      const tempId = newTempMessageId();
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: "agent",
        content_type: payload.kind,
        content_text: contentText,
        media_url: payload.mediaUrl,
        status: "sending",
        created_at: new Date().toISOString(),
        reply_to_message_id: payload.replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);

      // Combined send (owner-composer Send-as-voice): the TTS route
      // already delivered this media — confirm the optimistic bubble
      // straight away. Posting to /api/whatsapp/send again would
      // send the voice note TWICE. The gate is `alreadySent` being
      // present, NOT `messageId` being non-empty: Worker C
      // fire-and-forget can deliver with `messageId: null` (Meta
      // got it, the row persist failed) — that is still delivered,
      // and `confirmedSendUpdate` keeps the temp id with status
      // 'sent' when there is no row id yet.
      if (payload.alreadySent) {
        onUpdateMessage(
          tempId,
          confirmedSendUpdate({ message_id: payload.alreadySent.messageId }),
        );
        return;
      }

      try {
        const res = await fetch("/api/whatsapp/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: payload.kind,
            media_url: payload.mediaUrl,
            content_text: contentText,
            filename: payload.filename,
            reply_to_message_id: payload.replyToId,
          }),
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = data?.error || `HTTP ${res.status}`;
          console.error("Failed to send media:", reason);
          toast.error(t("sendFailed", { reason }));
          onUpdateMessage(tempId, { status: "failed" });
          // The upload never reached the recipient — GC the orphaned
          // object rather than leaving it in the public bucket forever.
          void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(() => {});
          return;
        }

        onUpdateMessage(tempId, confirmedSendUpdate(data));
      } catch (err) {
        console.error("Failed to send media:", err);
        const reason = err instanceof Error ? err.message : t("networkError");
        toast.error(t("sendFailed", { reason }));
        onUpdateMessage(tempId, { status: "failed" });
        void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(() => {});
      }
    },
    [conversation, onNewMessage, onUpdateMessage, t],
  );

  const handleSendInteractive = useCallback(
    async (payload: InteractiveMessagePayload, replyToId?: string) => {
      // Owner lockout (Part 3) — see handleSend.
      if (!conversation || aiLockedRef.current) return;

      const tempId = newTempMessageId();
      // Optimistic bubble — renders the buttons/list immediately via the
      // interactive_payload, same as the persisted row will.
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: "agent",
        content_type: "interactive",
        content_text: payload.body,
        interactive_payload: payload,
        status: "sending",
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      };
      onNewMessage(optimisticMsg);

      try {
        const res = await fetch("/api/whatsapp/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: "interactive",
            interactive_payload: payload,
            reply_to_message_id: replyToId,
          }),
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = data?.error || `HTTP ${res.status}`;
          console.error("Failed to send interactive message:", reason);
          toast.error(t("sendFailed", { reason }));
          onUpdateMessage(tempId, { status: "failed" });
          return;
        }

        onUpdateMessage(tempId, confirmedSendUpdate(data));
      } catch (err) {
        console.error("Failed to send interactive message:", err);
        const reason = err instanceof Error ? err.message : t("networkError");
        toast.error(t("sendFailed", { reason }));
        onUpdateMessage(tempId, { status: "failed" });
      }
    },
    [conversation, onNewMessage, onUpdateMessage, t],
  );

  const handleStatusChange = useCallback(
    async (status: ConversationStatus) => {
      if (!conversation) return;

      const supabase = createClient();
      await supabase
        .from("conversations")
        .update({ status })
        .eq("id", conversation.id);

      onStatusChange(conversation.id, status);
    },
    [conversation, onStatusChange]
  );

  const handleOpenTemplates = useCallback(() => {
    setTemplateModalOpen(true);
  }, []);

  const handleSendTemplate = useCallback(
    async (
      template: MessageTemplate,
      values: {
        body: string[];
        headerText?: string;
        buttonParams?: Record<number, string>;
      },
    ) => {
      // Owner lockout (Part 3) — see handleSend.
      if (!conversation || aiLockedRef.current) return;

      const renderedBody = renderTemplateBody(template.body_text, values.body);
      const tempId = newTempMessageId();

      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: "agent",
        content_type: "template",
        content_text: renderedBody,
        media_url: templateHeaderMediaUrl(template) ?? undefined,
        template_name: template.name,
        status: "sending",
        created_at: new Date().toISOString(),
      };
      onNewMessage(optimisticMsg);

      try {
        const res = await fetch("/api/whatsapp/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: "template",
            template_name: template.name,
            template_language: template.language,
            // Structured params drive the new send-builder path
            // (header media + URL button substitution). Body values
            // are mirrored under both shapes so the route can fall
            // back if the template row isn't found locally.
            template_message_params: {
              body: values.body,
              headerText: values.headerText,
              buttonParams: values.buttonParams,
            },
            template_params: values.body,
            content_text: renderedBody,
          }),
        });

        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = payload?.error || `HTTP ${res.status}`;
          console.error("Failed to send template:", reason);
          toast.error(t("sendTemplateFailed", { reason }));
          onUpdateMessage(tempId, { status: "failed" });
          return;
        }

        onUpdateMessage(tempId, confirmedSendUpdate(payload));
      } catch (err) {
        console.error("Failed to send template:", err);
        const reason = err instanceof Error ? err.message : t("networkError");
        toast.error(t("sendTemplateFailed", { reason }));
        onUpdateMessage(tempId, { status: "failed" });
      }
    },
    [conversation, onNewMessage, onUpdateMessage, t],
  );

  // Build a quick id → Message map so reply quotes can be rendered without
  // an extra fetch — the thread already holds the full conversation.
  const messagesById = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  // Images + videos in the thread, in order — the set the media viewer
  // pages through with ← / →. Payment-proof images are flagged so the
  // viewer offers manual blur-region selection on them.
  const mediaGallery = useMemo(
    () => collectMediaGallery(messages, paymentToolsMessageIds),
    [messages, paymentToolsMessageIds],
  );

  // Media tab (feature 11): every media message in the thread — image,
  // video, document and audio with a media_url. Derived from the same
  // messages the thread already holds, so no extra fetch.
  const threadMedia = useMemo(
    () =>
      messages.filter(
        (m) =>
          GALLERY_CONTENT_TYPES.includes(m.content_type) && Boolean(m.media_url),
      ),
    [messages],
  );

  // Bucket reactions by their target message_id for O(1) per-bubble lookup.
  const reactionsByMessageId = useMemo(() => {
    const map = new Map<string, MessageReaction[]>();
    for (const r of reactions) {
      const bucket = map.get(r.message_id);
      if (bucket) bucket.push(r);
      else map.set(r.message_id, [r]);
    }
    return map;
  }, [reactions]);

  const contactDisplayName =
    contact?.name || (contact ? contactHandle(contact) : "") || t("customer");

  // Author label for a quoted message: "You" when we sent the parent,
  // contact name when the customer sent it.
  const authorLabelFor = useCallback(
    (m: Message): string => {
      const isAgentMsg =
        m.sender_type === "agent" || m.sender_type === "bot";
      return isAgentMsg ? t("you") : contactDisplayName;
    },
    [contactDisplayName, t],
  );

  const handleStartReply = useCallback(
    (msg: Message) => {
      setReplyTo({
        id: msg.id,
        authorLabel: authorLabelFor(msg),
        preview: buildReplyPreview(msg, tQuote),
      });
    },
    [authorLabelFor],
  );

  // Single reaction-set primitive. emoji === "" removes; otherwise adds/swaps.
  // The "toggle" semantic (pill click) is computed at the call site where the
  // current reactions for the bubble are already in scope — keeps this
  // function dependency-free w.r.t. the reaction list.
  const postReaction = useCallback(
    async (messageId: string, emoji: string) => {
      if (!user?.id || !conversation) {
        console.warn("[reactions] missing user or conversation");
        return;
      }
      if (messageId.startsWith("temp-")) {
        toast.error(t("waitForSending"));
        return;
      }

      const convId = conversation.id;
      const userId = user.id;
      let snapshot: MessageReaction[] = [];

      // Functional updater — captures the freshest reactions list, never a
      // stale closure. Snapshot stored for rollback on POST failure.
      setReactions((prev) => {
        snapshot = prev;
        return withBusinessReaction(prev, {
          messageId,
          conversationId: convId,
          userId,
          emoji,
          now: new Date(),
        });
      });

      try {
        const res = await fetch("/api/whatsapp/react", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message_id: messageId, emoji }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : t("networkError");
        toast.error(t("reactionFailed", { reason }));
        setReactions(snapshot);
      }
    },
    [conversation, user?.id, t],
  );

  // Delete a message from wacrm only. Meta's Cloud API has no recall /
  // delete-for-everyone, so the message stays on the customer's phone —
  // the confirm says so plainly. Temp (not-yet-sent) messages can't be
  // deleted from the server, so they are refused like reactions are.
  const handleDeleteMessage = useCallback(
    async (messageId: string) => {
      if (messageId.startsWith("temp-")) {
        toast.error(t("waitForSending"));
        return;
      }
      if (!window.confirm(t("deleteMessageConfirm"))) return;
      try {
        const res = await fetch("/api/whatsapp/delete-message", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message_id: messageId }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
        toast.success(t("deleteMessageDone"));
        onRefresh?.();
      } catch (err) {
        const reason = err instanceof Error ? err.message : t("networkError");
        toast.error(t("deleteMessageFailed", { reason }));
      }
    },
    [onRefresh, t],
  );

  // Star / unstar a message (feature 11). Optimistic: the filled star
  // shows immediately; a failed POST rolls the flag back. Temp
  // (not-yet-sent) messages can't be starred server-side, so they are
  // refused like reactions and deletes are. Until migration 072 is
  // applied the route answers 503 and the flag rolls back — the
  // thread keeps working, the star just doesn't stick yet.
  const handleToggleStar = useCallback(
    async (message: Message) => {
      if (message.id.startsWith("temp-")) {
        toast.error(t("waitForSending"));
        return;
      }
      const next = !message.is_starred;
      onUpdateMessage(message.id, { is_starred: next });
      try {
        const res = await fetch(`/api/messages/${message.id}/star`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ starred: next }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : t("networkError");
        console.error("Failed to star message:", reason);
        toast.error(t("starFailed", { reason }));
        onUpdateMessage(message.id, { is_starred: message.is_starred });
      }
    },
    [onUpdateMessage, t],
  );

  // Create a support ticket from a message (Phase 4, feature 3).
  // Title is the message text (truncated) so the agent can rename it
  // on the Tickets page. Until migration 077 is applied the route
  // answers 503 and the toast says so instead of failing silently.
  const handleCreateTicket = useCallback(
    async (message: Message) => {
      if (!contact) return;
      const text = (message.content_text ?? "").trim();
      const title = text ? text.slice(0, 80) : `${message.content_type} message`;
      try {
        const res = await fetch("/api/experience/tickets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contact_id: contact.id,
            conversation_id: conversation?.id,
            title,
          }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
        toast.success(t("ticketCreated"));
      } catch (err) {
        const reason = err instanceof Error ? err.message : t("networkError");
        toast.error(t("ticketFailed", { reason }));
      }
    },
    [contact, conversation?.id, t],
  );

  const handleAssignChange = useCallback(
    async (agentId: string | null) => {
      if (!conversation) return;

      // Server-side assignment (POST /api/conversations/[id]/assign).
      // The route enforces who may assign whom — a direct Supabase
      // write from the browser cannot, so the old write let any agent
      // hand a chat to anyone. Only `assigned_agent_id` is written,
      // so the AI toggle / auto-reply / assign_conversation
      // automation keep working exactly as before.
      let res: Response;
      try {
        res = await fetch(`/api/conversations/${conversation.id}/assign`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ assigned_agent_id: agentId }),
        });
      } catch (err) {
        console.error("Failed to update assignment:", err);
        toast.error(t("assignmentUpdateFailed"));
        return;
      }
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload?.error || t("assignmentUpdateFailed"));
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        assigned_agent_id?: string | null;
        rejected?: boolean;
      };

      const { assignedAgentId, rejected } = resolveAssignmentResult(
        agentId,
        data?.assigned_agent_id,
      );
      if (rejected) {
        toast.error(t("assigneeNoLongerMember"));
        setProfilesVersion((v) => v + 1);
      }

      onAssignChange(conversation.id, assignedAgentId);
    },
    [conversation, onAssignChange, t],
  );

  // Support mode for the AI switch's effective state: the contact
  // carries the Support tag (see `src/lib/ai/support.ts`). The bot
  // answers in these chats even with automations active or a human
  // assigned, so the switch shows ON there. Defined up here with the
  // other hooks — the empty-state return below must never sit above
  // a hook call.
  const supportMode = useMemo(
    () =>
      contact?.tags?.some(
        (tag) => tag.name.toLowerCase() === SUPPORT_TAG_NAME.toLowerCase(),
      ) ?? false,
    [contact],
  );
  // Owner lockout while AI is ON (Part 3): the effective AI-on state
  // from `isAiToggleOn` — the same computation the header switch
  // shows. Inputs, cheapest correct sources, no new fetches:
  //   - accountAutoReplyOn + hasActiveMessageAutomations: the cached
  //     /api/ai/config status above (shared 30 s cache with the
  //     switch — no extra request in the common case).
  //   - disabled / override / assignedAgentId: the conversation row
  //     the thread already holds (realtime-patched on every flip).
  //   - supportMode: the contact tags the thread already holds.
  // While the account status is still loading (null) the composer
  // stays open — fail-open, never lock before we know. When AI is
  // effectively ON the composer locks; turning AI off (header switch
  // or Take over / Resume AI banner) or a handoff (disabled=true)
  // releases it immediately. Viewing is never locked, and the toggle
  // + banner stay reachable — they are rendered outside the composer.
  const aiLocked = useMemo(
    () =>
      aiAccountStatus !== null &&
      isAiToggleOn({
        accountAutoReplyOn: aiAccountStatus.autoReplyOn,
        disabled: conversation?.ai_autoreply_disabled ?? false,
        assignedAgentId: conversation?.assigned_agent_id ?? null,
        override: conversation?.ai_autoreply_override ?? false,
        supportMode,
        hasActiveMessageAutomations:
          aiAccountStatus.hasActiveMessageAutomations,
      }),
    [aiAccountStatus, conversation, supportMode],
  );
  aiLockedRef.current = aiLocked;
  // One patch path for the header switch and the Take over / Resume
  // AI banner below: both write the same pause flag + toggle pin,
  // so the two controls can never disagree about this thread.
  const handleAiPatch = useCallback(
    (patch: AiTogglePatch) => {
      if (!conversation) return;
      onAiStateChange?.(conversation.id, patch);
      if ("assigned_agent_id" in patch) {
        onAssignChange(conversation.id, patch.assigned_agent_id ?? null);
      }
    },
    [conversation, onAiStateChange, onAssignChange],
  );

  // Empty state — same WhatsApp-style doodle background as the active
  // thread below, so swapping between empty/selected doesn't change the
  // pattern under the user's eye.
  if (!conversation || !contact) {
    return (
      <div className={cn("flex flex-1 flex-col items-center justify-center", WA_CHAT_BG_CLASSES)}>
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[#F0F2F5]">
          <MessageSquare className="h-8 w-8 text-[#667781]" />
        </div>
        <h3 className="mt-4 text-sm font-medium text-[#667781]">
          {t("selectConversation")}
        </h3>
        <p className="mt-1 text-xs text-[#667781]">
          {t("selectConversationHint")}
        </p>
      </div>
    );
  }

  const displayName = contact.name || contactHandle(contact);
  // "Last active" — relative time of the last message in this thread.
  // Derived from the last message timestamp only; the official API
  // never sends real online/last-seen presence, so nothing here is
  // claimed to be a live presence signal.
  const lastActive = formatLastActive(conversation?.last_message_at, now);
  const messageGroups = groupMessagesByDate(messages);
  const currentStatus = STATUS_OPTIONS.find(
    (s) => s.value === conversation.status
  );
  const assignedAgentId = conversation.assigned_agent_id ?? null;
  const currentAssignee = profiles.find((p) => p.user_id === assignedAgentId);
  // Team inbox: who the dropdown offers. Admin+ sees every teammate
  // (reassigning others is admin-only); an agent sees only
  // themselves — claim / release own. A viewer gets no dropdown at
  // all. The API route enforces the same policy server-side; this
  // only keeps the UI from offering what the server would refuse.
  const assignableProfiles = canManageMembers
    ? profiles
    : profiles.filter((p) => p.user_id === user?.id);
  const canUnassignHere =
    assignedAgentId !== null &&
    (canManageMembers || assignedAgentId === user?.id);
  const assignLabel = assignedAgentId
    ? (currentAssignee?.full_name ?? t("assigned"))
    : t("assign");

  return (
    // `min-w-0` is load-bearing: the page already puts min-w-0 on the
    // thread's flex *wrapper* (issue #165), but this root keeps the
    // default `min-width: auto`, so a single wide message (long unbroken
    // URL/word) expands the whole thread past its flex share and the chat
    // paints on top of the contact sidebar at lg+ — outgoing bubbles get
    // clipped and the hover toolbar overlaps the Tags panel. Letting the
    // root shrink lets the bubbles' break-words / max-w caps apply.
    // Issue #257.
    <div className={cn("flex min-w-0 flex-1 flex-col", WA_CHAT_BG_CLASSES)}>
      {/* Header — solid card surface sits on top of the doodle so the
          name/avatar/dropdowns stay legible. */}
      <div className="flex items-center justify-between gap-2 border-b border-[#E9EDEF] bg-white px-3 py-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          {/* Back-to-list button — mobile only. Hidden on lg+ where the
              conversation list is always visible next to the thread. */}
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label={t("backToConversations")}
              className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md text-[#667781] hover:bg-[#F0F2F5] hover:text-[#111B21] lg:hidden"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#F0F2F5] text-sm font-medium text-[#111B21]">
            {contact?.avatar_url ? (
              <img
                src={contact.avatar_url}
                alt={displayName}
                className="h-9 w-9 rounded-full object-cover"
              />
            ) : (
              displayName.charAt(0).toUpperCase()
            )}
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-[#111B21]">{displayName}</h2>
            <p className="truncate text-xs text-[#667781]">
              {contactHandle(contact)}
              {lastActive && (
                <> · {t("lastActive", { time: lastActive })}</>
              )}
            </p>
          </div>
          {/* Session timer badge — hidden on the narrowest phones so
              the name + back arrow keep their room. */}
          <Badge
            variant="outline"
            className={cn(
              "ml-1 hidden gap-1 border-[#E9EDEF] text-[10px] sm:inline-flex sm:ml-2",
              sessionInfo.expired ? "text-red-500" : "text-[#008069]"
            )}
          >
            <Clock className="h-3 w-3" />
            {sessionInfo.remaining}
          </Badge>
          {/* Angry-customer alert (Phase 5, Worker A) — heuristic
              badge only: it never auto-replies, auto-blocks, or
              changes AI state. The button acknowledges (hides) it. */}
          {angryAlert && (
            <span className="ml-1 hidden items-center gap-1 sm:inline-flex">
              <Badge
                variant="outline"
                className="gap-1 border-red-500/50 text-[10px] text-red-500"
                title={t("angryAlertHint", { score: angryAlert.score })}
              >
                <AlertTriangle className="h-3 w-3" />
                {t("angryAlert")}
              </Badge>
              <button
                type="button"
                onClick={() => void handleAcknowledgeAlert()}
                className="rounded px-1 py-0.5 text-[10px] text-[#667781] hover:bg-[#F0F2F5] hover:text-[#111B21]"
              >
                {t("angryAlertAcknowledge")}
              </button>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* Per-chat AI switch — ON answers this chat automatically
              (even with message-level automations active), OFF hands it
              to a human. Same control as the Take over / Resume AI
              banner below; renders nothing when the account has no
              auto-reply configured. */}
          <AiToggleSwitch
            conversationId={conversation.id}
            disabled={conversation.ai_autoreply_disabled ?? false}
            override={conversation.ai_autoreply_override ?? false}
            assignedAgentId={assignedAgentId}
            supportMode={supportMode}
            currentUserId={user?.id}
            onChange={handleAiPatch}
          />

          {/* Per-chat AI voice reply mode (Feature 3, batch 8):
              Automatic (follow the customer's message type), Male /
              Female / Random / Voice Only / Text Only. */}
          <VoiceModeSelect
            conversationId={conversation.id}
            value={voiceMode}
            onChange={setVoiceMode}
          />

          {/* Contact-panel toggle — desktop only. The contact sidebar
              eats a chunk of horizontal width that crowds the thread on
              smaller laptops; this lets agents reclaim it when they just
              want to read and reply. Hidden on mobile, where the sidebar
              never renders as a permanent panel anyway. Issue #258. */}
          {onToggleContactPanel && (
            <button
              type="button"
              onClick={onToggleContactPanel}
              aria-label={
                contactPanelOpen ? t("hideContactPanel") : t("showContactPanel")
              }
              title={contactPanelOpen ? t("hideContact") : t("showContact")}
              aria-pressed={contactPanelOpen}
              className={cn(
                "hidden h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-[#F0F2F5] hover:text-[#111B21] lg:inline-flex",
                contactPanelOpen ? "text-[#008069]" : "text-[#667781]",
              )}
            >
              {contactPanelOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRightOpen className="h-4 w-4" />
              )}
            </button>
          )}

          {/* Manual refresh — forces a refetch of the messages + the
              conversation list (the parent bumps its resyncToken). Useful
              when realtime missed an event or the agent just wants to be
              sure nothing's stale. Only rendered when the parent wires
              up `onRefresh`. */}
          {onRefresh && (
            <button
              type="button"
              onClick={handleRefreshClick}
              disabled={isRefreshing}
              aria-label={t("refreshConversation")}
              title={t("refresh")}
              className={cn(
                "inline-flex h-7 w-7 items-center justify-center rounded-md text-[#667781] transition-colors hover:bg-[#F0F2F5] hover:text-[#111B21] disabled:opacity-60",
              )}
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", isRefreshing && "animate-spin")}
              />
            </button>
          )}

          {/* Status dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger className={cn(
                  "inline-flex items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-[#F0F2F5]",
                  currentStatus?.color ?? "text-[#667781]"
                )}>
                {currentStatus ? t(`status${currentStatus.label}`) : t("status")}
                <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-[#E9EDEF] bg-white"
            >
              {STATUS_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => handleStatusChange(opt.value)}
                  className={cn("text-sm", opt.color)}
                >
                  {t(`status${opt.label}`)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Assign dropdown — hidden for viewers (read-only).
              Admin+ picks any teammate; an agent only themselves. */}
          {!isViewer && (
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn(
                "inline-flex items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-[#F0F2F5]",
                assignedAgentId ? "text-[#008069]" : "text-[#667781]"
              )}
            >
              <UserPlus className="h-3 w-3" />
              <span className="hidden sm:inline">{assignLabel}</span>
              <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-[#E9EDEF] bg-white"
            >
              {assignableProfiles.length === 0 ? (
                <DropdownMenuItem disabled className="text-sm text-muted-foreground">
                  {t("noTeammates")}
                </DropdownMenuItem>
              ) : (
                assignableProfiles.map((p) => {
                  const isSelected = p.user_id === assignedAgentId;
                  const presence = getPresence(p.user_id);
                  return (
                    <DropdownMenuItem
                      key={p.id}
                      onClick={() => handleAssignChange(p.user_id)}
                      className={cn(
                        "text-sm",
                        isSelected ? "text-[#008069]" : "text-[#111B21]"
                      )}
                    >
                      <PresenceDot
                        status={presence}
                        label={presenceLabel(
                          presence,
                          getRow(p.user_id)?.last_seen_at ?? null,
                          now
                        )}
                        className="mr-2"
                      />
                      <span className="flex-1">
                        {p.full_name}
                        {p.user_id === user?.id ? t("me") : ""}
                      </span>
                      {isSelected && <Check className="ml-2 h-3 w-3" />}
                    </DropdownMenuItem>
                  );
                })
              )}
              {canUnassignHere && (
                <>
                  <DropdownMenuSeparator className="bg-border" />
                  <DropdownMenuItem
                    onClick={() => handleAssignChange(null)}
                    className="text-sm text-[#667781]"
                  >
                    {t("unassign")}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          )}
        </div>
      </div>

      {/* Messages / Media tabs (feature 11) — the gallery replaces the
          message list; header, AI banner and composer stay put. */}
      <div className="flex items-center gap-1 border-b border-[#E9EDEF] bg-white px-3 py-1.5">
        <ThreadTabButton
          active={threadTab === "messages"}
          onClick={() => setThreadTab("messages")}
          icon={<MessageSquare className="h-3.5 w-3.5" />}
          label={t("messagesTab")}
        />
        <ThreadTabButton
          active={threadTab === "media"}
          onClick={() => setThreadTab("media")}
          icon={<ImageIcon className="h-3.5 w-3.5" />}
          label={t("mediaTab")}
          count={threadMedia.length}
        />
        <ThreadTabButton
          active={threadTab === "notes"}
          onClick={() => setThreadTab("notes")}
          icon={<StickyNote className="h-3.5 w-3.5" />}
          label={tNotes("title")}
          count={internalNotes.length}
        />
      </div>

      {/* Messages Area */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4">
        {threadTab === "notes" ? (
          <InternalNotes
            notes={internalNotes}
            members={noteMembers}
            currentUserId={user?.id ?? ""}
            loading={notesLoading}
            onAddNote={handleAddNote}
          />
        ) : threadTab === "media" ? (
          <ThreadMediaGallery
            items={threadMedia}
            onOpenMedia={handleMediaChange}
          />
        ) : loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-[#00A884] border-t-transparent" />
          </div>
        ) : messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12">
            <p className="text-sm text-[#667781]">{t("noMessagesYet")}</p>
            <p className="text-xs text-[#667781]">
              {t("sendTemplateHint")}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {hasOlderMessages && onOlderMessagesLoaded && (
              <div className="flex justify-center">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void loadOlderMessages()}
                  disabled={loadingOlder}
                  className="border-[#E9EDEF] bg-white text-[#008069] hover:bg-[#F5F6F6] hover:text-[#008069]"
                >
                  {loadingOlder ? t("loadingOlder") : t("loadOlder")}
                </Button>
              </div>
            )}
            {messageGroups.map((group) => (
              <div key={group.date}>
                {/* Date separator */}
                <div className="mb-4 flex items-center justify-center">
                  <span className="rounded-lg bg-white px-3 py-1.5 text-[11px] font-medium text-[#667781] shadow-sm">
                    {formatDateSeparator(group.date, t, locale)}
                  </span>
                </div>
                {/* Messages */}
                <div className="space-y-2">
                  {group.messages.map((msg) => {
                    const parent = msg.reply_to_message_id
                      ? messagesById.get(msg.reply_to_message_id)
                      : null;
                    const reply = parent
                      ? {
                          authorLabel:
                            parent.sender_type === "agent" || parent.sender_type === "bot"
                              ? t("me") 
                              : contact?.name || contact?.phone || t("unknown"),
                          preview: buildReplyPreview(parent, tQuote),
                        }
                      : null;
                    const msgReactions = reactionsByMessageId.get(msg.id);
                    // Toggle is computed at the call site — no extra hook.
                    const handlePillToggle = (emoji: string) => {
                      const current = businessReactionOn(msgReactions, msg.id);
                      const next = current?.emoji === emoji ? "" : emoji;
                      void postReaction(msg.id, next);
                    };
                    // Orders (feature 2): this message is the payment-proof
                    // image for an open order — show the inline banner
                    // under its bubble. Resolving it (confirm / not
                    // payment) removes the order from this list either
                    // way: confirmed orders are payment_done, detached
                    // proofs have no proof image any more.
                    const proofOrder = proofOrderByMessageId.get(msg.id);
                    // Part 3: this message is a payment screenshot
                    // with no order yet — show the "Payment Received"
                    // label with the owner confirm action.
                    const unclaimedProof = unclaimedProofByMessageId.get(
                      msg.id,
                    );
                    // Gate fix: this message is a payment-proof image
                    // linked to an order in any non-cancelled status
                    // (payment_done, delivered, ...) — the tools gate,
                    // not the banner gate.
                    const linkedProofOrder =
                      linkedProofOrderByMessageId.get(msg.id);
                    return (
                      <Fragment key={msg.id}>
                      <MessageActions
                        message={msg}
                        onReply={() => handleStartReply(msg)}
                        onReact={(emoji) => {
                          if (emoji) void postReaction(msg.id, emoji);
                        }}
                        onDelete={() => void handleDeleteMessage(msg.id)}
                        onStar={() => void handleToggleStar(msg)}
                        onTicket={() => void handleCreateTicket(msg)}
                        starred={msg.is_starred}
                      >
                        <MessageBubble
                          message={msg}
                          avatarUrl={contact?.avatar_url}
                          avatarLabel={displayName}
                          isPaymentProof={paymentToolsMessageIds.has(msg.id)}
                          template={
                            msg.content_type === "template"
                              ? matchMessageTemplate(msg, sentTemplates)
                              : null
                          }
                          reply={reply}
                          reactions={msgReactions}
                          onToggleReaction={handlePillToggle}
                          onOpenMedia={handleMediaChange}
                        />
                      </MessageActions>
                      {/* Voice-note transcript (Phase 5, Worker A) —
                          shown under a customer's voice message. A
                          stored transcript renders as text; otherwise
                          a button transcribes on demand (Gemini, via
                          POST /api/team/transcripts) and stores the
                          result so it is never re-transcribed. */}
                      {msg.content_type === "audio" &&
                        msg.sender_type === "customer" && (
                          <div className="mt-1 max-w-md rounded-md border border-[#E9EDEF] bg-white px-2.5 py-2 shadow-sm">
                            {transcripts[msg.id] ? (
                              <p className="whitespace-pre-wrap break-words text-xs text-[#111B21]">
                                <span className="font-medium text-[#667781]">
                                  {t("transcriptLabel")}{" "}
                                </span>
                                {transcripts[msg.id]}
                              </p>
                            ) : transcribingIds.has(msg.id) ? (
                              <p className="flex items-center gap-1.5 text-xs text-[#667781]">
                                <Loader2 className="h-3 w-3 animate-spin" />
                                {t("transcribing")}
                              </p>
                            ) : (
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleTranscribe(msg.id)}
                                  className="text-xs font-medium text-[#008069] hover:underline"
                                >
                                  {t("transcribeVoiceNote")}
                                </button>
                                {transcriptFailedIds.has(msg.id) && (
                                  <span className="text-[11px] text-red-500">
                                    {t("transcriptFailed")}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      {/* Banner scope (gate fix): order_placed ONLY.
                          The predicate re-checks the status so a paid
                          order's receipt can never show the banner,
                          even though the tools gate below is wider. */}
                      {proofOrder && isPaymentProofBannerOrder(proofOrder) && (
                        <PaymentProofBanner
                          order={proofOrder}
                          onResolved={() =>
                            setProofOrders((prev) =>
                              prev.filter((o) => o.id !== proofOrder.id),
                            )
                          }
                        />
                      )}
                      {/* Payment Received (Part 3): this message is a
                          payment screenshot with no order yet. The
                          owner clicks through to confirm the order;
                          on success the label drops and the order
                          joins proofOrders, so the banner above
                          takes over for payment confirmation. */}
                      {unclaimedProof &&
                        !proofOrder &&
                        msg.content_type === "image" && (
                          <PaymentReceivedLabel
                            proof={unclaimedProof}
                            onOrderCreated={(order) => {
                              setUnclaimedProofs((prev) =>
                                prev.filter(
                                  (p) =>
                                    p.message_id !==
                                    unclaimedProof.message_id,
                                ),
                              );
                              setProofOrders((prev) => [...prev, order]);
                            }}
                          />
                        )}
                      {/* Deal description + privacy blur (AI automation
                          batch, Feature 1): same anchor as the banner —
                          this message is a payment-proof image. It shows
                          for an open order (proofOrder), for a payment
                          screenshot with no order yet (unclaimedProof),
                          AND for a receipt linked to an order in any
                          non-cancelled status (linkedProofOrder, gate
                          fix) — the Summarize button must be reachable
                          on the payment screenshot itself, not only
                          while the order is still open. The panel
                          generates the copy-ready group post and offers
                          the blurred download. */}
                      {(proofOrder || unclaimedProof || linkedProofOrder) &&
                        msg.content_type === "image" && (
                          <DealDescriptionPanel
                            conversationId={conversation.id}
                            message={msg}
                          />
                        )}
                      </Fragment>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* AI auto-reply banner — take over an active bot, or resume it
          after a handoff. Renders nothing unless the account has
          auto-reply configured. */}
      <AiThreadBanner
        conversationId={conversation.id}
        disabled={conversation.ai_autoreply_disabled ?? false}
        handoffSummary={conversation.ai_handoff_summary}
        assignedAgentId={assignedAgentId}
        currentUserId={user?.id}
        onChange={handleAiPatch}
      />

      {/* Composer — locked (read-only + banner) while AI is ON. */}
      <MessageComposer
        conversationId={conversation.id}
        sessionExpired={sessionInfo.expired}
        aiLocked={aiLocked}
        voiceMode={voiceMode}
        fillText={composerFill}
        onSend={handleSend}
        onSendMedia={handleSendMedia}
        onSendInteractive={handleSendInteractive}
        onOpenTemplates={handleOpenTemplates}
        replyTo={replyTo}
        onClearReply={() => setReplyTo(null)}
      />

      {/* Smart replies — suggestion chips under the composer. Tapping
          one fills the composer; the agent still presses send.
          Hidden while AI is ON: the composer is locked then, so a
          chip that fills it would be a dead end. */}
      {!aiLocked &&
        !sessionInfo.expired &&
        !isViewer &&
        latestCustomerMessageId &&
        (smartRepliesLoading ||
          (smartReplies && smartReplies.length > 0)) && (
          <div className="border-t border-[#E9EDEF] bg-white px-3 py-2">
            {smartRepliesLoading ? (
              <p className="flex items-center gap-1.5 text-xs text-[#667781]">
                <Loader2 className="h-3 w-3 animate-spin" />
                {t("smartRepliesLoading")}
              </p>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-[#667781]">
                  {t("smartRepliesLabel")}
                </span>
                {smartReplies?.map((suggestion, i) => (
                  <button
                    key={`${latestCustomerMessageId}-${i}`}
                    type="button"
                    onClick={() =>
                      setComposerFill({ text: suggestion, nonce: Date.now() })
                    }
                    className="max-w-full truncate rounded-full border border-[#00A884]/40 bg-[#00A884]/10 px-2.5 py-1 text-xs text-[#008069] transition-colors hover:bg-[#00A884]/20"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

      <TemplatePicker
        open={templateModalOpen}
        onOpenChange={setTemplateModalOpen}
        onSelect={handleSendTemplate}
      />

      {/* Full-size viewer for the thread's images/videos. Renders nothing
          until a bubble opens it. */}
      <MediaLightbox
        items={mediaGallery}
        activeId={mediaMessageId}
        onActiveIdChange={handleMediaChange}
        contactLabel={contactDisplayName}
      />
    </div>
  );
}
