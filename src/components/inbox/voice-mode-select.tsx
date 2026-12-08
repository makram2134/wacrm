"use client";

import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { Mic, MicOff, Shuffle, VolumeX, Volume2 } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import type { ChatVoiceMode } from "@/lib/ai/voice-mode";

/**
 * Per-chat AI voice reply mode, in the inbox thread header next to
 * the AI ON/OFF switch.
 *
 *   automatic (default) — voice note in → voice note out, text in
 *     → text out. Follows the customer's message type.
 *   male / female / random — always reply in voice, with that voice
 *     (random picks male/female per reply).
 *   text_only — never send a voice note, even to a voice message.
 *   voice_only — always reply in voice, even to a text message.
 *
 * The mode is stored per conversation (`conversation_voice_settings`)
 * and read by the auto-reply dispatcher. The AI also replies in the
 * customer's own language (Hindi → Hindi, English → English, …) —
 * this replaces the old rule that voice-note replies stayed English.
 */

const MODE_ICONS: Record<ChatVoiceMode, ReactNode> = {
  male: <Mic className="h-3.5 w-3.5" />,
  female: <Mic className="h-3.5 w-3.5" />,
  random: <Shuffle className="h-3.5 w-3.5" />,
  text_only: <VolumeX className="h-3.5 w-3.5" />,
  voice_only: <Volume2 className="h-3.5 w-3.5" />,
  automatic: <MicOff className="h-3.5 w-3.5" />,
};

const MODES: ChatVoiceMode[] = [
  "automatic",
  "male",
  "female",
  "random",
  "voice_only",
  "text_only",
];

export function VoiceModeSelect({ conversationId }: { conversationId: string }) {
  const t = useTranslations("Inbox.messageThread");
  const [mode, setMode] = useState<ChatVoiceMode>("automatic");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch(`/api/ai/voice-mode/${conversationId}`)
      .then((r) => r.json())
      .then((j) => {
        if (alive && typeof j?.mode === "string") setMode(j.mode);
      })
      .catch(() => {
        // Fail-open: the select keeps showing Automatic.
      });
    return () => {
      alive = false;
    };
  }, [conversationId]);

  const change = async (next: ChatVoiceMode) => {
    const prev = mode;
    setMode(next);
    setBusy(true);
    try {
      const res = await fetch(`/api/ai/voice-mode/${conversationId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        toast.error(j?.error ?? t("voiceModeUpdateError"));
        setMode(prev);
      }
    } catch {
      toast.error(t("voiceModeUpdateError"));
      setMode(prev);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Select value={mode} onValueChange={(v) => void change(v as ChatVoiceMode)} disabled={busy}>
      <SelectTrigger
        className="h-7 w-auto gap-1.5 border-[#E9EDEF] text-xs text-[#667781] [&>svg:last-child]:hidden"
        aria-label={t("voiceModeLabel")}
        title={t("voiceModeLabel")}
      >
        {MODE_ICONS[mode]}
        <span className="hidden sm:inline">{t(`voiceMode_${mode}`)}</span>
      </SelectTrigger>
      <SelectContent>
        {MODES.map((m) => (
          <SelectItem key={m} value={m}>
            {t(`voiceMode_${m}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
