"use client";

import { useState, useEffect, useCallback } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useAuth } from "@/hooks/use-auth";
import { fetchAiAccountStatus } from "@/lib/ai/account-status-cache";
import { isAiToggleOn } from "@/lib/ai/toggle";
import { Switch } from "@/components/ui/switch";

/** Patch the parent applies to its conversation state after a flip. */
export interface AiTogglePatch {
  ai_autoreply_disabled: boolean;
  ai_autoreply_override: boolean;
  assigned_agent_id?: string | null;
}

interface AiToggleSwitchProps {
  conversationId: string;
  /** `conversations.ai_autoreply_disabled` — bot paused on this thread. */
  disabled: boolean;
  /** `conversations.ai_autoreply_override` — user pinned AI on here. */
  override: boolean;
  /** Current assignee; a human owner mutes the bot unless pinned on. */
  assignedAgentId?: string | null;
  /** The contact carries the Support tag (support-mode chat). */
  supportMode?: boolean;
  /** The acting agent — switching OFF assigns the thread to them. */
  currentUserId?: string | null;
  /** Called after a successful flip so the parent can patch its local
   *  conversation state (the realtime UPDATE also arrives, but this
   *  keeps the switch instant). */
  onChange?: (patch: AiTogglePatch) => void;
}

/**
 * Per-chat AI ON/OFF switch for the inbox thread header.
 *
 * One control with the Take over / Resume AI banner below — both POST
 * to the same `/api/ai/autoreply/[conversationId]` endpoint, so the
 * switch and the banner can never disagree:
 *   - ON  → bot answers this chat, even while message-level
 *           automations are active (sets `ai_autoreply_override`,
 *           clears the pause, releases any assignment).
 *   - OFF → bot never answers this chat (sets the pause, clears the
 *           pin, assigns the thread to the acting agent — Take over).
 *
 * The switch shows the *effective* state (see `src/lib/ai/toggle`),
 * not the raw pause flag: in an account with active automations a
 * merely-unpaused chat is effectively OFF until the user flips it
 * ON. Renders nothing when the account has no auto-reply configured.
 */
export function AiToggleSwitch({
  conversationId,
  disabled,
  override,
  assignedAgentId,
  supportMode = false,
  currentUserId,
  onChange,
}: AiToggleSwitchProps) {
  const t = useTranslations("Inbox.messageThread");
  const { accountId } = useAuth();
  const [status, setStatus] = useState<{
    autoReplyOn: boolean;
    hasActiveMessageAutomations: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!accountId) return;
    let alive = true;
    fetchAiAccountStatus(accountId).then(
      (s) => alive && setStatus(s),
    );
    return () => {
      alive = false;
    };
  }, [accountId]);

  // Effective ON/OFF for this thread, from the server row + the
  // account-level automation picture. Re-seeds whenever the thread
  // (or its server state via realtime) changes.
  const effectiveOn =
    status !== null &&
    isAiToggleOn({
      accountAutoReplyOn: status.autoReplyOn,
      disabled,
      assignedAgentId,
      override,
      supportMode,
      hasActiveMessageAutomations: status.hasActiveMessageAutomations,
    });
  // Optimistic local mirror so the switch flips instantly on tap;
  // re-seeds from the server state above on every thread change.
  const [on, setOn] = useState(effectiveOn);
  useEffect(() => setOn(effectiveOn), [conversationId, effectiveOn]);

  const flip = useCallback(
    async (next: boolean) => {
      setBusy(true);
      try {
        const res = await fetch(`/api/ai/autoreply/${conversationId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // OFF also assigns the thread to the acting agent, exactly
          // like "Take over" in the banner below.
          body: JSON.stringify({ paused: !next, assign_to_me: !next }),
        });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          toast.error(j?.error ?? t("aiToggleUpdateError"));
          return;
        }
        setOn(next);
        onChange?.({
          ai_autoreply_disabled: !next,
          ai_autoreply_override: next,
          assigned_agent_id: next ? null : (currentUserId ?? null),
        });
        toast.success(next ? t("aiToggleTurnedOn") : t("aiToggleTurnedOff"));
      } catch {
        toast.error(t("aiToggleUpdateError"));
      } finally {
        setBusy(false);
      }
    },
    [conversationId, currentUserId, onChange, t],
  );

  // Account has no auto-reply → nothing to show. (Still loading → nothing.)
  if (!status || !status.autoReplyOn) return null;

  return (
    <label
      className="inline-flex cursor-pointer items-center gap-1.5"
      title={on ? t("aiToggleOn") : t("aiToggleOff")}
    >
      <span className="hidden text-xs font-medium text-[#667781] sm:inline">
        {t("aiToggleLabel")}
      </span>
      <Switch
        checked={on}
        disabled={busy}
        onCheckedChange={(next) => void flip(next)}
        aria-label={t("aiToggleLabel")}
        className="data-[checked]:bg-[#00A884] data-[unchecked]:bg-[#D9DDE0]"
      />
    </label>
  );
}
