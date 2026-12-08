"use client";

import { useCallback, useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useAuth } from "@/hooks/use-auth";
import { Switch } from "@/components/ui/switch";
import { invalidateAiAccountStatus } from "@/lib/ai/account-status-cache";
import { cn } from "@/lib/utils";

/**
 * Dashboard-top AI chatbot ON/OFF toggle.
 *
 * Additive only: it flips the existing `ai_configs.is_active` flag
 * through the same POST /api/ai/config the Agents setup form uses,
 * re-posting the stored config unchanged otherwise. The API key is
 * never sent (the server reuses the stored key) and the system
 * prompt is re-posted verbatim — nothing about the instructions or
 * the key is touched.
 *
 * Renders only for admins/owners, and only when an AI config exists
 * (a toggle with nothing configured would have nothing to flip).
 */
export function AiChatbotToggle() {
  const t = useTranslations("Header");
  const { accountId, isAdmin, isOwner } = useAuth();
  const [isActive, setIsActive] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  // Full config snapshot so the toggle POST can re-send everything
  // except is_active unchanged.
  const [config, setConfig] = useState<{
    provider: string;
    model: string;
    base_url: string | null;
    system_prompt: string | null;
    auto_reply_enabled: boolean;
    auto_reply_max_per_conversation: number;
    handoff_agent_id: string | null;
  } | null>(null);

  useEffect(() => {
    if (!accountId || (!isAdmin && !isOwner)) return;
    let alive = true;
    fetch("/api/ai/config")
      .then((res) => res.json())
      .then((data) => {
        if (!alive) return;
        if (data?.configured) {
          setIsActive(data.is_active === true);
          setConfig({
            provider: data.provider,
            model: data.model,
            base_url: data.base_url ?? null,
            system_prompt: data.system_prompt ?? null,
            auto_reply_enabled: data.auto_reply_enabled === true,
            auto_reply_max_per_conversation:
              Number(data.auto_reply_max_per_conversation) || 3,
            handoff_agent_id: data.handoff_agent_id ?? null,
          });
        }
      })
      .catch(() => {
        // Config load is flaky (see Agents setup); a failed load just
        // hides the toggle instead of breaking the header.
      });
    return () => {
      alive = false;
    };
  }, [accountId, isAdmin, isOwner]);

  const toggle = useCallback(async () => {
    if (!config || isActive === null || busy) return;
    const next = !isActive;
    setBusy(true);
    try {
      const res = await fetch("/api/ai/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: config.provider,
          model: config.model,
          base_url: config.base_url,
          // api_key omitted on purpose: the server reuses the stored key.
          system_prompt: config.system_prompt,
          is_active: next,
          auto_reply_enabled: config.auto_reply_enabled,
          auto_reply_max_per_conversation: config.auto_reply_max_per_conversation,
          handoff_agent_id: config.handoff_agent_id,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error ?? t("aiChatbotUpdateFailed"));
        return;
      }
      setIsActive(next);
      invalidateAiAccountStatus(accountId ?? undefined);
      toast.success(next ? t("aiChatbotOn") : t("aiChatbotOff"));
    } catch {
      toast.error(t("aiChatbotUpdateFailed"));
    } finally {
      setBusy(false);
    }
  }, [config, isActive, busy, accountId, t]);

  if (!isAdmin && !isOwner) return null;
  if (isActive === null || !config) return null;

  return (
    <div
      className={cn(
        // WhatsApp-style pill (see reference inbox): light-green when
        // the bot is on, neutral grey when off; smooth transitions.
        "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors duration-150",
        isActive
          ? "border-primary/30 bg-primary/10 text-[#008069]"
          : "border-border bg-muted/60 text-muted-foreground",
      )}
    >
      <button
        type="button"
        onClick={toggle}
        disabled={busy}
        aria-pressed={isActive}
        title={t("aiChatbot")}
        className="flex items-center gap-1.5 rounded-sm transition-colors hover:text-foreground disabled:opacity-60"
      >
        <Bot className="h-4 w-4" />
        <span className="hidden sm:inline">{t("aiChatbot")}</span>
      </button>
      <Switch
        checked={isActive}
        onCheckedChange={toggle}
        disabled={busy}
        aria-label={t("aiChatbot")}
      />
    </div>
  );
}
