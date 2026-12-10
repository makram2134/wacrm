"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { canSendMessages } from "@/lib/auth/roles";
import { cn } from "@/lib/utils";
import type { Contact, Conversation, Deal, ContactNote, Tag } from "@/types";
import {
  Phone,
  Mail,
  Copy,
  Check,
  User,
  Tag as TagIcon,
  DollarSign,
  StickyNote,
  Plus,
  X,
  Camera,
  Trash2,
  Ban,
  History,
  Crown,
  BadgeCheck,
  ArrowRight,
  MoreHorizontal,
} from "lucide-react";
import { formatRs, type CustomerHistory } from "@/lib/customer-history";
import { LEAD_BAND_CHIP_CLASS, isVipContact } from "@/lib/experience/badges";
import type { ContactLeadScore } from "@/lib/experience/lead-scoring";
import { toast } from "sonner";
import {
  uploadAccountMedia,
  MEDIA_MAX_BYTES_BY_KIND,
} from "@/lib/storage/upload-media";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { format } from "date-fns";
import { useLocale, useTranslations } from "next-intl";
import { getDateLocale } from "@/i18n/date-locale";
import { contactHandle } from "@/lib/whatsapp/wa-identity";
import { addContactTag, deleteContactTag } from "@/lib/contacts/tag-api";
import {
  CHAT_LABEL_BADGE_CLASS,
  CHAT_LABEL_TEXT,
  deriveChatLabel,
  type ChatLabel,
} from "@/lib/inbox/chat-labels";

interface ContactSidebarProps {
  contact: Contact | null;
  /** The open conversation, when one is selected — supplies the
   * reply state the chat label needs (last inbound / last reply).
   * Without it the label derives from orders/deals/contact age
   * only, and PENDING (awaiting reply) cannot apply. */
  conversation?: Conversation | null;
  /** Fired after a block/unblock succeeds so the parent can refetch. */
  onContactChanged?: () => void;
}

export function ContactSidebar({ contact, conversation, onContactChanged }: ContactSidebarProps) {
  const tSidebar = useTranslations("Inbox.sidebar");
  // Phase 4 badges (VIP / Verified Buyer / lead score) live under
  // the Experience namespace; the coordinator adds the keys — until
  // then next-intl falls back to the key itself.
  const tBadges = useTranslations("Experience.badges");
  const dateLocale = getDateLocale(useLocale());
  const tThread = useTranslations("Inbox.messageThread");

  const { accountId, accountRole } = useAuth();
  const canManageContactTags = accountRole ? canSendMessages(accountRole) : false;
  const [copied, setCopied] = useState(false);
  const [deals, setDeals] = useState<Deal[]>([]);
  // Orders for the chat label (same derivation as the list rows).
  // Fail-open: a missing orders table just means no order-based label.
  const [labelOrders, setLabelOrders] = useState<
    { status: string; needs_review?: boolean | null }[]
  >([]);
  const [notes, setNotes] = useState<ContactNote[]>([]);
  const [tags, setTags] = useState<(Tag & { contact_tag_id: string })[]>([]);
  const [allTags, setAllTags] = useState<Tag[]>([]);
  const [savingTags, setSavingTags] = useState(false);
  const [newNote, setNewNote] = useState("");
  const [addingNote, setAddingNote] = useState(false);

  // Customer history (feature #10) — totals + recent orders from
  // deals/orders via /api/contacts/[id]/history. Additive only:
  // nothing else in the sidebar reads or writes this state.
  const [history, setHistory] = useState<CustomerHistory | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(false);

  // Phase 4 badges — lead score + VIP + verified buyer, one call.
  // Fail-silent: a failed fetch just means no badges, never a
  // broken sidebar. The VIP flag also rides on the contact row
  // itself, so it still shows when the score call fails.
  const [leadScore, setLeadScore] = useState<ContactLeadScore | null>(null);
  useEffect(() => {
    if (!contact) return;
    let cancelled = false;
    setLeadScore(null);
    fetch(`/api/experience/contacts/${contact.id}/lead-score`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { leadScore: ContactLeadScore };
      })
      .then((data) => {
        if (!cancelled) setLeadScore(data.leadScore);
      })
      .catch((err) => {
        console.error("Failed to load lead score:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [contact]);

  // Manual contact photo — the official WhatsApp API never sends the
  // customer's real profile photo, so agents can set one by hand. The
  // override mirrors the row until the parent refetches conversations.
  const [avatarOverride, setAvatarOverride] = useState<string | null | undefined>(undefined);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  useEffect(() => {
    setAvatarOverride(undefined);
  }, [contact?.id]);

  // Block state mirrors the contact row until the parent refetches
  // conversations (same pattern as the avatar override above).
  const [blocked, setBlocked] = useState<boolean | undefined>(undefined);
  const [blocking, setBlocking] = useState(false);
  useEffect(() => {
    setBlocked(undefined);
  }, [contact?.id]);
  const isBlocked = blocked ?? contact?.is_blocked ?? false;

  const handleBlockToggle = useCallback(async () => {
    if (!contact || blocking) return;
    const action = isBlocked ? "unblock" : "block";
    const name = contact.name || contact.phone;
    if (
      !window.confirm(
        isBlocked
          ? tSidebar("unblockConfirm")
          : tSidebar("blockConfirm", { name }),
      )
    )
      return;
    setBlocking(true);
    try {
      const res = await fetch(`/api/whatsapp/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contact_id: contact.id }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        throw new Error(payload?.error || `HTTP ${res.status}`);
      }
      setBlocked(!isBlocked);
      toast.success(isBlocked ? tSidebar("unblocked") : tSidebar("blocked"));
      onContactChanged?.();
    } catch (err) {
      const reason = err instanceof Error ? err.message : tSidebar("actionFailed");
      toast.error(tSidebar("blockFailed", { reason }));
    } finally {
      setBlocking(false);
    }
  }, [contact, blocking, isBlocked, onContactChanged, tSidebar]);

  const handleAvatarFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // Reset so picking the same file again still fires onChange.
      e.target.value = "";
      if (!file || !contact || uploadingAvatar) return;
      if (file.size > MEDIA_MAX_BYTES_BY_KIND.image) {
        toast.error(tSidebar("photoTooLarge"));
        return;
      }
      setUploadingAvatar(true);
      try {
        const { publicUrl } = await uploadAccountMedia(
          "chat-media",
          file,
          "contact-avatars",
        );
        const supabase = createClient();
        const { error } = await supabase
          .from("contacts")
          .update({ avatar_url: publicUrl })
          .eq("id", contact.id);
        if (error) throw new Error(error.message);
        setAvatarOverride(publicUrl);
        toast.success(tSidebar("photoSaved"));
      } catch (err) {
        console.error("Failed to set contact photo:", err);
        toast.error(
          err instanceof Error ? err.message : tSidebar("photoUploadFailed"),
        );
      } finally {
        setUploadingAvatar(false);
      }
    },
    [contact, uploadingAvatar, tSidebar],
  );

  const handleRemoveAvatar = useCallback(async () => {
    if (!contact || uploadingAvatar) return;
    setUploadingAvatar(true);
    try {
      const supabase = createClient();
      const { error } = await supabase
        .from("contacts")
        .update({ avatar_url: null })
        .eq("id", contact.id);
      if (error) throw new Error(error.message);
      setAvatarOverride(null);
      toast.success(tSidebar("photoSaved"));
    } catch (err) {
      console.error("Failed to remove contact photo:", err);
      toast.error(
        err instanceof Error ? err.message : tSidebar("photoUploadFailed"),
      );
    } finally {
      setUploadingAvatar(false);
    }
  }, [contact, uploadingAvatar, tSidebar]);

  const fetchContactData = useCallback(async () => {
    if (!contact) return;

    const supabase = createClient();

    // Fetch deals, notes, tags, and orders in parallel
    const [dealsRes, notesRes, tagsRes, allTagsRes, ordersRes] = await Promise.all([
      supabase
        .from("deals")
        .select("*, stage:pipeline_stages(*)")
        .eq("contact_id", contact.id)
        .order("created_at", { ascending: false }),
      supabase
        .from("contact_notes")
        .select("*")
        .eq("contact_id", contact.id)
        .order("created_at", { ascending: false }),
      supabase
        .from("contact_tags")
        .select("id, tag_id, tags(*)")
        .eq("contact_id", contact.id),
      supabase.from("tags").select("*").order("name"),
      // Orders for the chat label — fail-open (see setLabelOrders below).
      supabase
        .from("orders")
        .select("status, needs_review")
        .eq("contact_id", contact.id),
    ]);

    if (dealsRes.data) setDeals(dealsRes.data);
    if (ordersRes.data)
      setLabelOrders(
        ordersRes.data as { status: string; needs_review?: boolean | null }[],
      );
    if (notesRes.data) setNotes(notesRes.data);
    if (allTagsRes.data) setAllTags(allTagsRes.data as Tag[]);
    if (tagsRes.data) {
      const mapped = tagsRes.data
        .filter((ct: Record<string, unknown>) => ct.tags)
        .map((ct: Record<string, unknown>) => ({
          ...(ct.tags as Tag),
          contact_tag_id: ct.id as string,
        }));
      setTags(mapped);
    }
  }, [contact]);

  // Load on contact change. setContactData/setTags run inside async
  // Supabase callbacks, not synchronously in the effect body.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchContactData();
  }, [fetchContactData]);

  // Customer history — refetched whenever the selected contact
  // changes. A failed fetch shows the error state, never a crash;
  // the API itself falls back to deals-only if the orders table
  // does not exist yet.
  useEffect(() => {
    if (!contact) return;
    let cancelled = false;
    setHistory(null);
    setHistoryError(false);
    setHistoryLoading(true);
    fetch(`/api/contacts/${contact.id}/history`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as CustomerHistory;
      })
      .then((data) => {
        if (!cancelled) setHistory(data);
      })
      .catch((err) => {
        console.error("Failed to load customer history:", err);
        if (!cancelled) setHistoryError(true);
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [contact]);

  const handleToggleTag = useCallback(async (tagId: string) => {
    if (!contact || savingTags) return;
    const assignedTag = tags.find((tag) => tag.id === tagId);
    setSavingTags(true);
    try {
      if (assignedTag) await deleteContactTag(contact.id, tagId);
      else await addContactTag(contact.id, tagId);
      await fetchContactData();
    } catch (error) {
      console.error("Failed to update contact tags from inbox:", error);
      toast.error(
        error instanceof Error ? error.message : tSidebar("tagUpdateFailed"),
      );
    } finally {
      setSavingTags(false);
    }
  }, [contact, fetchContactData, savingTags, tags, tSidebar]);

  const handleCopyPhone = useCallback(async () => {
    // Copies whatever the row displays — a BSUID-only contact has no
    // phone number to copy, but its @username still identifies them.
    const handle = contact ? contactHandle(contact) : '';
    if (!handle) return;
    await navigator.clipboard.writeText(handle);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    // Dep is the whole `contact` object (not `contact?.phone`) so the
    // React Compiler's inference agrees with the manual dep list —
    // fixes the `preserve-manual-memoization` lint error.
  }, [contact]);

  const handleAddNote = useCallback(async () => {
    if (!contact || !newNote.trim()) return;
    if (!accountId) return;
    setAddingNote(true);

    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;

    const { data, error } = await supabase
      .from("contact_notes")
      .insert({
        contact_id: contact.id,
        account_id: accountId,
        user_id: user?.id,
        note_text: newNote.trim(),
      })
      .select()
      .single();

    if (!error && data) {
      setNotes((prev) => [data, ...prev]);
      setNewNote("");
    }
    setAddingNote(false);
  }, [contact, newNote, accountId]);

  if (!contact) {
    return (
      <div className="flex h-full w-70 items-center justify-center border-l border-[#E9EDEF] bg-white">
        <p className="text-sm text-[#667781]">{tThread("selectConversation")}</p>
      </div>
    );
  }

  const displayName = contact.name || contactHandle(contact);
  const initials = displayName.charAt(0).toUpperCase();
  const shownAvatarUrl = avatarOverride ?? contact.avatar_url;

  // Chat label — the same derivation as the list rows, from this
  // contact's deals + orders and the open conversation's reply
  // state (see src/lib/inbox/chat-labels).
  const chatLabel: ChatLabel | null = deriveChatLabel({
    conversation: {
      status: conversation?.status ?? "open",
      created_at: conversation?.created_at ?? contact.created_at,
      last_inbound_at: conversation?.last_inbound_at,
      last_reply_at: conversation?.last_reply_at,
      contact: { created_at: contact.created_at },
    },
    orders: labelOrders,
    deals: deals.map((d) => ({ status: d.status })),
  });

  return (
    <div className="flex h-full w-70 flex-col border-l border-[#E9EDEF] bg-white">
      <ScrollArea className="flex-1">
        <div className="p-4">
          {/* Contact Info */}
          <div className="flex flex-col items-center text-center">
            <div className="group relative flex h-28 w-28 items-center justify-center overflow-hidden rounded-full bg-[#F0F2F5] text-3xl font-semibold text-[#111B21]">
              {shownAvatarUrl ? (
                <img
                  src={shownAvatarUrl}
                  alt={displayName}
                  className="h-28 w-28 rounded-full object-cover"
                />
              ) : (
                initials
              )}
              {canManageContactTags && (
                <>
                  <button
                    type="button"
                    onClick={() => avatarInputRef.current?.click()}
                    disabled={uploadingAvatar}
                    aria-label={tSidebar("changePhoto")}
                    title={tSidebar("changePhoto")}
                    className="absolute inset-0 flex items-center justify-center rounded-full bg-black/50 text-white opacity-0 transition-opacity group-hover:opacity-100 disabled:opacity-50"
                  >
                    <Camera className="h-5 w-5" />
                  </button>
                  <input
                    ref={avatarInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={handleAvatarFile}
                  />
                </>
              )}
            </div>
            <h3 className="mt-3 text-base font-semibold text-[#111B21]">
              {displayName}
            </h3>
            {/* Chat label (same derivation as the list rows). */}
            {chatLabel && (
              <span
                className={cn(
                  "mt-1.5 inline-flex items-center rounded-full text-[10px] font-bold uppercase tracking-wide",
                  CHAT_LABEL_BADGE_CLASS[chatLabel],
                )}
              >
                {CHAT_LABEL_TEXT[chatLabel]}
              </span>
            )}
            {contact.company && (
              <p className="text-xs text-[#667781]">{contact.company}</p>
            )}
            {/* Phase 4 badges: VIP, Verified Buyer, lead-score chip.
             * The VIP flag falls back to the contact row when the
             * score call failed; verified buyer only comes from the
             * score call (it needs the orders table). */}
            {(leadScore?.isVip || isVipContact(contact) || leadScore?.isVerifiedBuyer || leadScore) && (
              <div className="mt-2 flex flex-wrap items-center justify-center gap-1">
                {(leadScore?.isVip || isVipContact(contact)) && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                    <Crown className="h-3 w-3" />
                    {tBadges("vip")}
                  </span>
                )}
                {leadScore?.isVerifiedBuyer && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                    <BadgeCheck className="h-3 w-3" />
                    {tBadges("verifiedBuyer")}
                  </span>
                )}
                {leadScore && (
                  <span
                    className={cn(
                      "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium",
                      LEAD_BAND_CHIP_CLASS[leadScore.band]
                    )}
                    title={tBadges("leadScore", { score: leadScore.score })}
                  >
                    {tBadges(`lead${leadScore.band === "hot" ? "Hot" : leadScore.band === "warm" ? "Warm" : "Cold"}`)}
                    {" · "}
                    {leadScore.score}
                  </span>
                )}
              </div>
            )}
            {canManageContactTags && shownAvatarUrl && (
              <button
                type="button"
                onClick={handleRemoveAvatar}
                disabled={uploadingAvatar}
                className="mt-1 inline-flex items-center gap-1 text-[11px] text-[#667781] hover:text-[#111B21] disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" />
                {tSidebar("removePhoto")}
              </button>
            )}
          </div>

          {/* Call / More — the reference's Video + Search actions have no
              backing capability (no video-call route, no in-thread
              search), so they are deliberately not rendered as dead
              buttons. Call is a real tel: link; More holds the existing
              copy-number + block actions. */}
          {contact.phone && (
            <div className="mt-4 flex items-center justify-center gap-10">
              <a
                href={`tel:${contact.phone.replace(/[^+0-9]/g, "")}`}
                className="flex flex-col items-center gap-1 text-[#111B21] transition-colors hover:text-[#008069]"
              >
                <Phone className="h-5 w-5 text-[#008069]" />
                <span className="text-xs">{tSidebar("call")}</span>
              </a>
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={tSidebar("more")}
                  className="flex flex-col items-center gap-1 text-[#111B21] transition-colors hover:text-[#008069]"
                >
                  <MoreHorizontal className="h-5 w-5 text-[#008069]" />
                  <span className="text-xs">{tSidebar("more")}</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="center" className="border-[#E9EDEF] bg-white">
                  <DropdownMenuItem
                    onClick={handleCopyPhone}
                    className="text-sm text-[#111B21]"
                  >
                    <Copy className="mr-2 h-4 w-4" />
                    {contactHandle(contact)}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleBlockToggle}
                    className="text-sm text-[#111B21]"
                  >
                    <Ban className="mr-2 h-4 w-4" />
                    {isBlocked ? tSidebar("unblock") : tSidebar("block")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}

          {/* About — phone / email, grouped under one heading like the
              reference. No bio field exists on the contact row, so About
              shows the contact details we actually have. */}
          <div className="mt-4 flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-[#667781]">
            <User className="h-3 w-3" />
            {tSidebar("about")}
          </div>
          <div className="mt-2 space-y-2">
            <button
              onClick={handleCopyPhone}
              style={{ cursor: "pointer" }}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-[#667781] transition-colors hover:bg-[#F5F6F6]"
            >
              <Phone className="h-4 w-4 text-[#667781]" />
              <span className="flex-1 text-left">
                {contactHandle(contact)}
              </span>
              {copied ? (
                <Check className="h-3 w-3 text-[#008069]" />
              ) : (
                <Copy className="h-3 w-3 text-[#667781]" />
              )}
            </button>

            {contact.email && (
              <div className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-[#667781]">
                <Mail className="h-4 w-4 text-[#667781]" />
                <span className="truncate">{contact.email}</span>
              </div>
            )}
          </div>

          {/* Block / unblock — Meta Block Users API. A blocked contact
           * cannot message the business. Only blockable while they
           * messaged in the last 24h; the API says so on failure. */}
          <div className="mt-3">
            {isBlocked && (
              <div className="mb-2 flex items-center gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm font-medium text-destructive">
                <Ban className="h-4 w-4" />
                {tSidebar("blocked")}
              </div>
            )}
            <Button
              variant={isBlocked ? "outline" : "destructive"}
              size="sm"
              onClick={handleBlockToggle}
              disabled={blocking}
              className="w-full"
            >
              <Ban className="mr-2 h-4 w-4" />
              {isBlocked ? tSidebar("unblock") : tSidebar("block")}
            </Button>
          </div>

          {/* Divider */}
          <div className="my-4 border-t border-[#E9EDEF]" />

          {/* History — totals + recent orders, from real deal values /
           * order totals in the DB (all Rs, nothing invented). */}
          <div>
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-[#667781]">
                <History className="h-3 w-3" />
                {tSidebar("history")}
              </span>
              {history && history.totalOrders > 0 && (
                <Link
                  href="/orders"
                  className="inline-flex items-center gap-0.5 text-xs font-medium normal-case tracking-normal text-[#008069] hover:underline"
                >
                  {tSidebar("viewAll")}
                  <ArrowRight className="h-3 w-3" />
                </Link>
              )}
            </div>
            <div className="mt-2 space-y-2">
              {historyLoading ? (
                <p className="px-1 text-xs text-[#667781]">
                  {tSidebar("historyLoading")}
                </p>
              ) : historyError ? (
                <p className="px-1 text-xs text-[#667781]">
                  {tSidebar("historyFailed")}
                </p>
              ) : !history || history.totalOrders === 0 ? (
                <p className="px-1 text-xs text-[#667781]">
                  {tSidebar("noHistory")}
                </p>
              ) : (
                <>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="rounded-lg bg-[#F0F2F5] px-3 py-2">
                      <p className="text-[10px] uppercase tracking-wider text-[#667781]">
                        {tSidebar("totalOrders")}
                      </p>
                      <p className="mt-0.5 text-sm font-semibold text-[#111B21]">
                        {history.totalOrders}
                      </p>
                    </div>
                    <div className="rounded-lg bg-[#F0F2F5] px-3 py-2">
                      <p className="text-[10px] uppercase tracking-wider text-[#667781]">
                        {tSidebar("totalSpent")}
                      </p>
                      <p className="mt-0.5 text-sm font-semibold text-[#111B21]">
                        {formatRs(history.totalSpentRs)}
                      </p>
                    </div>
                    <div className="rounded-lg bg-[#F0F2F5] px-3 py-2">
                      <p className="text-[10px] uppercase tracking-wider text-[#667781]">
                        {tSidebar("lastOrder")}
                      </p>
                      <p className="mt-0.5 text-sm font-semibold text-[#111B21]">
                        {history.lastOrderDate
                          ? format(new Date(history.lastOrderDate), "PP", {
                              locale: dateLocale,
                            })
                          : "—"}
                      </p>
                    </div>
                  </div>
                  {history.recent.map((entry, index) => (
                    <div
                      key={`${entry.kind}-${entry.title}-${entry.date}-${index}`}
                      className="rounded-lg bg-[#F0F2F5] px-3 py-2"
                    >
                      <p className="text-sm font-medium text-[#111B21]">
                        {entry.title}
                      </p>
                      <div className="mt-1 flex items-center justify-between text-xs text-[#667781]">
                        <span>{formatRs(entry.amountRs)}</span>
                        <span>
                          {format(new Date(entry.date), "PP", {
                            locale: dateLocale,
                          })}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[10px] text-[#667781]">
                        {entry.status}
                      </p>
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>

          {/* Divider */}
          <div className="my-4 border-t border-[#E9EDEF]" />

          {/* Tags */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-[#667781]">
                <TagIcon className="h-3 w-3" />
                {tSidebar("tags")}
              </div>
              {canManageContactTags && (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    disabled={savingTags}
                    style={{ cursor: savingTags ? "not-allowed" : "pointer" }}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-[#008069] transition-colors hover:bg-[#00A884]/10 disabled:opacity-50"
                  >
                    <Plus className="h-3 w-3" />
                    {tSidebar("addTags")}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56 border-[#E9EDEF] bg-white">
                    <DropdownMenuGroup>
                      <DropdownMenuLabel className="text-xs text-[#667781]">
                        {tSidebar("availableTags")}
                      </DropdownMenuLabel>
                      {allTags.length === 0 ? (
                        <DropdownMenuItem disabled className="text-xs text-[#667781]">
                          {tSidebar("noAvailableTags")}
                        </DropdownMenuItem>
                      ) : (
                        allTags.map((tag) => (
                          <DropdownMenuCheckboxItem
                            key={tag.id}
                            checked={tags.some((assigned) => assigned.id === tag.id)}
                            onCheckedChange={() => void handleToggleTag(tag.id)}
                            disabled={savingTags}
                            style={{ cursor: savingTags ? "default" : "pointer" }}
                            className="text-sm text-[#111B21]"
                          >
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: tag.color }}
                            />
                            <span className="truncate">{tag.name}</span>
                          </DropdownMenuCheckboxItem>
                        ))
                      )}
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
            <div className="mt-2 flex flex-wrap gap-1">
              {tags.length === 0 ? (
                <p className="px-1 text-xs text-[#667781]">{tSidebar("noTags")}</p>
              ) : (
                tags.map((tag) => (
                  <span
                    key={tag.contact_tag_id}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style={{
                      backgroundColor: `${tag.color}20`,
                      color: tag.color,
                    }}
                  >
                    <span>{tag.name}</span>
                    {canManageContactTags && (
                      <button
                        type="button"
                        aria-label={tSidebar("removeTag", { tag: tag.name })}
                        title={tSidebar("removeTag", { tag: tag.name })}
                        onClick={() => void handleToggleTag(tag.id)}
                        disabled={savingTags}
                        style={{ cursor: savingTags ? "default" : "pointer" }}
                        className="rounded-full opacity-70 transition-opacity hover:opacity-100 disabled:opacity-40"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))
              )}
            </div>
          </div>

          {/* Divider */}
          <div className="my-4 border-t border-[#E9EDEF]" />

          {/* Active Deals */}
          <div>
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-[#667781]">
                <DollarSign className="h-3 w-3" />
                {tSidebar("deals")}
              </span>
              {deals.length > 0 && (
                <Link
                  href="/pipelines"
                  className="inline-flex items-center gap-0.5 text-xs font-medium normal-case tracking-normal text-[#008069] hover:underline"
                >
                  {tSidebar("viewAll")}
                  <ArrowRight className="h-3 w-3" />
                </Link>
              )}
            </div>
            <div className="mt-2 space-y-2">
              {deals.length === 0 ? (
                <p className="px-1 text-xs text-[#667781]">{tSidebar("noDeals")}</p>
              ) : (
                deals.map((deal) => (
                  <div
                    key={deal.id}
                    className="rounded-lg bg-[#F0F2F5] px-3 py-2"
                  >
                    <p className="text-sm font-medium text-[#111B21]">
                      {deal.title}
                    </p>
                    <div className="mt-1 flex items-center justify-between text-xs text-[#667781]">
                      <span>
                        {deal.currency ?? "$"}
                        {deal.value.toLocaleString()}
                      </span>
                      {deal.stage && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: `${deal.stage.color}20`,
                            color: deal.stage.color,
                          }}
                        >
                          {deal.stage.name}
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Divider */}
          <div className="my-4 border-t border-[#E9EDEF]" />

          {/* Notes */}
          <div>
            <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-[#667781]">
              <StickyNote className="h-3 w-3" />
              {tSidebar("notes")}
            </div>
            <div className="mt-2">
              <div className="flex gap-2">
                <textarea
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  placeholder={tSidebar("addNotePlaceholder")}
                  rows={2}
                  className="flex-1 resize-none rounded-lg border border-[#E9EDEF] bg-[#F0F2F5] px-3 py-2 text-xs text-[#111B21] placeholder:text-[#667781] outline-none focus:border-[#00A884]/50"
                />
                <Button
                  size="sm"
                  className="h-auto bg-[#00A884] px-2 text-white hover:bg-[#008069]"
                  onClick={handleAddNote}
                  disabled={!newNote.trim() || addingNote}
                >
                  <Plus className="h-3 w-3" />
                </Button>
              </div>

              <div className="mt-2 space-y-2">
                {notes.map((note) => (
                  <div
                    key={note.id}
                    className="rounded-lg bg-[#F0F2F5] px-3 py-2"
                  >
                    <p className="whitespace-pre-wrap text-xs text-[#667781]">
                      {note.note_text}
                    </p>
                    <p className="mt-1 text-[10px] text-[#667781]">
                      {format(new Date(note.created_at), "PP HH:mm", { locale: dateLocale })}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </ScrollArea>
    </div>
  );
}
