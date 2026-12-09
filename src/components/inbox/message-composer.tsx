"use client";

import {
  useState,
  useRef,
  useCallback,
  useEffect,
  KeyboardEvent,
} from "react";
import {
  AudioLines,
  Send,
  LayoutTemplate,
  Paperclip,
  Image as ImageIcon,
  Video,
  FileText,
  Mic,
  Square,
  X,
  Loader2,
  Sparkles,
  ScrollText,
  Plus,
  MessageSquareDashed,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { GatedButton } from "@/components/ui/gated-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCan } from "@/hooks/use-can";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import {
  uploadAccountMedia,
  deleteAccountMedia,
  MEDIA_MAX_BYTES_BY_KIND,
} from "@/lib/storage/upload-media";
import { isAppBridgeAvailable } from "@/lib/notifications/browser-notify";
import { ReplyQuote } from "./reply-quote";
import { VoiceMessagePlayer } from "./voice-message-player";
import { useTranslations } from "next-intl";
import {
  InteractiveBuilder,
  blankButtonsPayload,
} from "@/components/interactive/interactive-builder";
import { validateInteractivePayload } from "@/lib/whatsapp/interactive";
import type { InteractiveMessagePayload, QuickReply } from "@/types";
import type { ChatVoiceMode } from "@/lib/ai/voice-mode";
import { QuickReplyPicker } from "./quick-reply-picker";

/** Media content types an agent can send from the composer. */
export type ComposerMediaKind = "image" | "video" | "document" | "audio";

/** Supabase Storage bucket holding agent-sent chat attachments (migration 023). */
export const CHAT_MEDIA_BUCKET = "chat-media";

/** Meta caps media captions at 1024 chars. Enforced here and in the send route. */
export const MEDIA_CAPTION_MAX = 1024;

/** Hard cap on a single voice recording so it can't blow the upload/
 *  transcode limits — auto-stops the recorder when reached. */
const MAX_RECORDING_SECONDS = 5 * 60;

export interface SendMediaPayload {
  kind: ComposerMediaKind;
  /** Public chat-media URL Meta fetches at send time. */
  mediaUrl: string;
  /** Storage object path — lets the caller GC the object if the send fails. */
  path: string;
  /** Optional caption (image/video/document only). */
  caption?: string;
  /** Original file name — surfaced to the recipient for documents. */
  filename?: string;
  replyToId?: string;
  /**
   * Set when the server already delivered this media (owner-composer
   * Send-as-voice combined send): the thread confirms the optimistic
   * bubble with these ids instead of posting to /api/whatsapp/send
   * again — a second POST would send the voice note TWICE.
   *
   * `messageId` is null when Meta delivered but the messages row
   * failed to persist (Worker C fire-and-forget): the note is still
   * delivered, and `whatsappMessageId` is the proof — the thread
   * confirms on `alreadySent` being present, never on `messageId`
   * being non-empty.
   */
  alreadySent?: {
    messageId: string | null;
    whatsappMessageId?: string;
  };
}

interface ReplyDraft {
  /** Internal UUID of the message being replied to — sent back through onSend. */
  id: string;
  authorLabel: string;
  preview: string;
}

// Mirrors the chat-media bucket's allowed_mime_types (migration 023) for
// the file picker so unsupported files are rejected before upload rather
// than failing with a confusing Storage error. Audio has no picker — it's
// captured via the recorder.
const PICKER_ACCEPT: Record<"image" | "video" | "document", string> = {
  image: "image/png,image/jpeg,image/webp",
  video: "video/mp4,video/3gpp",
  document:
    "application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain",
};

interface MediaDraft {
  kind: ComposerMediaKind;
  mediaUrl: string;
  /** Storage path — used to GC the object if the draft is discarded. */
  path: string;
  filename: string;
  caption: string;
}

interface MessageComposerProps {
  conversationId: string;
  sessionExpired: boolean;
  /**
   * Owner lockout while AI is ON (Part 3): the bot is effectively
   * handling this chat, so the owner can't type, send, record a voice
   * note, attach, or send a quick reply / template / interactive
   * message from here. The composer still renders (read-only) with a
   * banner saying so; the AI toggle + Take over / Resume AI banner
   * stay reachable in the thread, so the owner turns AI off to regain
   * access. The server send route enforces the same lockout (409), so
   * a stale client can't double-reply either.
   */
  aiLocked?: boolean;
  onSend: (text: string, replyToId?: string) => void;
  onSendMedia: (payload: SendMediaPayload) => void;
  onSendInteractive: (payload: InteractiveMessagePayload, replyToId?: string) => void;
  onOpenTemplates: () => void;
  replyTo?: ReplyDraft | null;
  onClearReply?: () => void;
  /**
   * External text to fill the composer with — set by the thread's
   * smart-reply chips. The nonce lets the same suggestion land twice;
   * filling never sends, the agent still presses send.
   */
  fillText?: { text: string; nonce: number } | null;
  /**
   * The thread header's current per-chat voice mode, owned by the
   * thread (Option E, male-voice race fix 2026-12-09). Send-as-voice
   * carries it in the TTS POST body as `voice_mode`, so a note sent
   * right after changing the mode is synthesised under the NEW
   * selection instead of whatever the DB still holds. Undefined
   * (other callers) → the key is omitted and the route reads the
   * stored mode, exactly as before.
   */
  voiceMode?: ChatVoiceMode;
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Worker that encodes mic input to Ogg/Opus entirely in the browser
 *  (vendored from opus-recorder into /public). Recording client-side in a
 *  Meta-accepted format means no server ffmpeg / transcode step. */
const OPUS_ENCODER_PATH = "/opus/encoderWorker.min.js";

export function MessageComposer({
  conversationId,
  sessionExpired,
  aiLocked = false,
  onSend,
  onSendMedia,
  onSendInteractive,
  onOpenTemplates,
  replyTo,
  onClearReply,
  fillText,
  voiceMode,
}: MessageComposerProps) {
  const t = useTranslations("Inbox.composer");
  const tGate = useTranslations("GatedButton");

  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [drafting, setDrafting] = useState(false);
  // TTS voice reply (Phase 4, feature 5): when on, Send posts the
  // typed reply to /api/experience/tts instead of sending text.
  // No TTS provider is configured, so the route answers 503 and
  // the text stays in the composer — nothing fake is ever sent.
  // `ttsAvailable` is fetched lazily on first toggle-on: null =
  // unknown yet, false = not configured (honest notice shown).
  const [sendAsVoice, setSendAsVoice] = useState(false);
  const [ttsAvailable, setTtsAvailable] = useState<boolean | null>(null);
  const [ttsSending, setTtsSending] = useState(false);
  // AI summary of this conversation — for the agent only. `summary`
  // is the paragraph; `summaryError` is the message to show when the
  // call failed (no AI config, provider error, empty conversation).
  // Both render in a panel inside the thread and are never sent to
  // the customer.
  const [summarizing, setSummarizing] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  // Whether the last AI draft was based on a transcribed voice note
  // ('transcribed') or the voice note could not be heard so the draft
  // fell back to the text messages only ('unheard'). Null when the
  // latest inbound was not a voice note. Agent-facing only.
  const [draftVoiceNote, setDraftVoiceNote] = useState<
    "transcribed" | "unheard" | null
  >(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Enter-to-send only on devices with a mouse/keyboard (fine pointer).
  // On touch devices (phones) Enter inserts a newline and the Send button
  // is the only way to send — there's no practical Shift+Enter on a phone,
  // so intercepting Enter there blocks multi-line messages.
  const [enterSends, setEnterSends] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(pointer: fine)");
    const apply = () => setEnterSends(mq.matches);
    apply();
    mq.addEventListener?.("change", apply);
    return () => mq.removeEventListener?.("change", apply);
  }, []);

  // A smart-reply chip (or any parent) filling the composer: set the
  // text and focus the textarea. Never sends — that stays the agent's
  // explicit Send press.
  useEffect(() => {
    if (!fillText) return;
    setText(fillText.text);
    textareaRef.current?.focus();
  }, [fillText]);

  // Interactive-message builder dialog + quick-reply picker.
  const [interactiveOpen, setInteractiveOpen] = useState(false);
  const [interactivePayload, setInteractivePayload] =
    useState<InteractiveMessagePayload>(blankButtonsPayload);
  const [savingQuickReply, setSavingQuickReply] = useState(false);
  const [quickReplyOpen, setQuickReplyOpen] = useState(false);

  // Media attachment state. `draft` holds an uploaded-but-not-yet-sent
  // attachment; `busy` covers the upload/transcode window.
  const [draft, setDraft] = useState<MediaDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const documentInputRef = useRef<HTMLInputElement>(null);
  // Mirror of `draft` for the unmount cleanup, which can't read render
  // state. Kept in sync below so navigating away with a staged-but-unsent
  // attachment GCs the orphaned object.
  const draftRef = useRef<MediaDraft | null>(null);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  // Best-effort GC of a staged object the user never sent. Fire-and-forget.
  const removeStaged = useCallback((path: string | undefined) => {
    if (!path) return;
    void deleteAccountMedia(CHAT_MEDIA_BUCKET, path).catch(() => {});
  }, []);

  // Voice recording state. The recorder encodes Ogg/Opus in-browser
  // (opus-recorder) so there's no server-side transcode.
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const recorderRef = useRef<import("opus-recorder").default | null>(null);
  const cancelledRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Hold-to-record (WhatsApp-style): long-press the mic to record, release
  // to stop and send. A short tap starts a normal recording instead (the
  // recording bar appears; stop/cancel from there).
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdActiveRef = useRef(false);
  // When true, finalizeRecording sends the voice note straight away instead
  // of staging it as a draft (set on hold-release, read in finalize).
  const autoSendRef = useRef(false);

  // Viewers (read-only role) can browse the inbox but never send.
  // For solo users this is always true — single-owner accounts pass
  // every capability — so the disabled branch is a no-op there.
  const canSend = useCan("send-messages");
  const readOnly = !canSend;
  // Media (like free-form text) is only allowed inside the 24h window.
  // aiLocked folds in here too: while the bot handles this chat every
  // send path (attach menu, + menu, mic, send button, draft, TTS) reads
  // inputsDisabled, so one flag locks the whole composer.
  const inputsDisabled = readOnly || sessionExpired || aiLocked;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Tear down any live recording + timer on unmount so a mid-record
  // navigation doesn't leak the mic, and GC a staged-but-unsent
  // attachment so it doesn't orphan in the bucket.
  useEffect(() => {
    return () => {
      clearTimer();
      cancelledRef.current = true;
      // stop() releases the mic stream + audio context inside opus-recorder.
      void recorderRef.current?.stop().catch(() => {});
      removeStaged(draftRef.current?.path);
      // Hold-to-record cleanup: a mid-hold navigation must not leave the
      // timer behind. (The window pointerup listener self-removes on the
      // next pointerup; holdActive is false by then, so it no-ops.)
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      holdActiveRef.current = false;
      autoSendRef.current = false;
    };
  }, [clearTimer, removeStaged]);

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    // Max 4 lines (~96px)
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
  }, []);

  /**
   * Poll GET /api/elevenlabs/tts/[taskId] until an async generation
   * completes (Worker A speed audit, 2026-12-09). Each poll waits up
   * to 25 s server-side; 'unknown' means still processing — never
   * failed — so the loop just polls again. Returns the finished
   * audio (URL + storage path) or null on failure, cancel or
   * timeout; the caller keeps the text, so a retry reuses the same
   * taskId server-side instead of starting a second generation.
   * The 150 s cap covers a ~90 s cold first generation plus the
   * poll budget and the MP3→Ogg conversion.
   */
  const pollElevenLabsTask = useCallback(async (
    taskId: string,
  ): Promise<{ audioUrl: string; storagePath: string } | null> => {
    const startedAt = Date.now();
    for (;;) {
      if (cancelledRef.current) return null;
      if (Date.now() - startedAt > 150_000) {
        toast.error(t("ttsFailed"));
        return null;
      }
      let res: Response;
      try {
        res = await fetch(
          `/api/elevenlabs/tts/${encodeURIComponent(taskId)}`,
        );
      } catch {
        toast.error(t("ttsFailed"));
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t("ttsFailed"));
        return null;
      }
      if (data.status === "completed") {
        const audioUrl =
          typeof data.audioUrl === "string" ? data.audioUrl : "";
        let storagePath =
          typeof data.storage_path === "string" ? data.storage_path : "";
        if (!storagePath && audioUrl) {
          // Older deployment: derive the path from the chat-media URL.
          const marker = "/chat-media/";
          const idx = audioUrl.indexOf(marker);
          if (idx >= 0) storagePath = audioUrl.slice(idx + marker.length);
        }
        if (!audioUrl || !storagePath) {
          toast.error(t("ttsFailed"));
          return null;
        }
        return { audioUrl, storagePath };
      }
      if (data.status === "failed") {
        toast.error(data.error ?? t("ttsFailed"));
        return null;
      }
      // 'unknown' (or anything else): still processing — wait a beat
      // and poll again. The server already waited up to 25 s, so a
      // short gap is enough.
      await new Promise((r) => setTimeout(r, 1000));
    }
  }, [t]);

  const handleSendAsVoice = useCallback(async () => {
    const trimmed = text.trim();
    if (!trimmed || ttsSending || sessionExpired || aiLocked) return;

    setTtsSending(true);
    try {
      // Combined send (2026-12-09): the TTS route synthesises AND
      // sends the voice note in this one request, so the owner waits
      // for one round trip instead of two (no second auth, no second
      // conversation/guard load). The reply-to rides along so the
      // voice note quotes the same message a text send would.
      // `voice_mode` is the thread header's current selection
      // (Option E, male-voice race fix): the header saves the mode
      // asynchronously, so the send carries the selection itself —
      // a note sent right after picking male is synthesised as
      // Fenrir even though the DB still reads female.
      const res = await fetch("/api/experience/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: trimmed,
          conversation_id: conversationId,
          send: true,
          reply_to_message_id: replyTo?.id,
          voice_mode: voiceMode,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Honest 503: no TTS provider is configured. Keep the text
        // in the composer so the agent can send it as text instead
        // (toggle off) — never fall back silently, never fake audio.
        if (
          data.code === "tts_not_configured" ||
          data.code === "tts_provider_not_supported"
        ) {
          setTtsAvailable(false);
          toast.error(t("ttsNotConfigured"));
        } else {
          toast.error(data.error ?? t("ttsFailed"));
        }
        return;
      }
      // 202 (Worker A speed audit, 2026-12-09): the generation is
      // still running — a cold Explore-voice first generation can
      // take longer than the route's 40 s in-request wait. Poll
      // GET /api/elevenlabs/tts/[taskId] (each poll waits up to
      // 25 s server-side) until it completes, then send the
      // finished note with the normal two-hop path below. A retry
      // of the same text reuses this taskId server-side, so
      // polling — and retrying — never makes a second generation.
      let audioUrl =
        typeof data.audio_url === "string" ? data.audio_url : "";
      let storagePath =
        typeof data.storage_path === "string" ? data.storage_path : "";
      let deliveredMessageId: string | null =
        typeof data.message_id === "string" ? data.message_id : null;
      let deliveredWhatsappId: string | undefined =
        typeof data.whatsapp_message_id === "string"
          ? data.whatsapp_message_id
          : undefined;
      if (res.status === 202) {
        const taskId =
          typeof data.task_id === "string"
            ? data.task_id
            : typeof data.taskId === "string"
              ? data.taskId
              : "";
        if (!taskId) {
          toast.error(t("ttsFailed"));
          return;
        }
        const polled = await pollElevenLabsTask(taskId);
        if (!polled) return; // Error already toasted; text kept.
        audioUrl = polled.audioUrl;
        storagePath = polled.storagePath;
        deliveredMessageId = null;
        deliveredWhatsappId = undefined;
      }
      if (!audioUrl || !storagePath) {
        toast.error(t("ttsFailed"));
        return;
      }
      // The server already delivered the voice note when it returns
      // message_id — the thread confirms the optimistic bubble with
      // it instead of posting to /api/whatsapp/send again (a second
      // POST would send the note twice). Without message_id (older
      // deployment) fall back to the two-hop send below. A null
      // message_id WITH a whatsapp_message_id is still delivered
      // (Worker C fire-and-forget: Meta got it, the row persist
      // failed) — confirm from the whatsapp id, never re-post.
      const delivered = Boolean(deliveredWhatsappId || deliveredMessageId);
      // Sent through the existing voice:true media send, so the
      // recipient gets a real voice note (waveform + play button).
      onSendMedia({
        kind: "audio",
        mediaUrl: audioUrl,
        path: storagePath,
        caption: undefined,
        filename: undefined,
        replyToId: replyTo?.id,
        alreadySent: delivered
          ? {
              messageId: deliveredMessageId,
              whatsappMessageId: deliveredWhatsappId,
            }
          : undefined,
      });
      setText("");
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
      onClearReply?.();
    } catch {
      toast.error(t("ttsFailed"));
    } finally {
      setTtsSending(false);
    }
  }, [text, ttsSending, sessionExpired, aiLocked, conversationId, voiceMode, onSendMedia, replyTo?.id, onClearReply, t, pollElevenLabsTask]);

  const handleSend = useCallback(async () => {
    if (sendAsVoice) {
      await handleSendAsVoice();
      return;
    }
    const trimmed = text.trim();
    if (!trimmed || sending || sessionExpired || aiLocked) return;

    setSending(true);
    try {
      onSend(trimmed, replyTo?.id);
      setText("");
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    } finally {
      setSending(false);
    }
  }, [text, sending, sessionExpired, aiLocked, onSend, replyTo?.id, sendAsVoice, handleSendAsVoice]);

  // "Send as voice" toggle. The TTS status is fetched lazily on
  // first toggle-on so opening a thread costs no extra request.
  const handleToggleSendAsVoice = useCallback(async () => {
    const next = !sendAsVoice;
    setSendAsVoice(next);
    if (next && ttsAvailable === null) {
      try {
        const res = await fetch("/api/experience/tts");
        const data = await res.json().catch(() => ({}));
        setTtsAvailable(res.ok && data.configured === true);
      } catch {
        setTtsAvailable(false);
      }
    }
  }, [sendAsVoice, ttsAvailable]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey && enterSends) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend, enterSends]
  );

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      setText(e.target.value);
      adjustHeight();
    },
    [adjustHeight]
  );

  // Ask the AI assistant for a suggested reply and drop it into the
  // composer for the agent to edit + send. Read-only server-side —
  // nothing is sent until the agent hits Send.
  const handleDraft = useCallback(async () => {
    if (drafting || aiLocked) return;
    setDrafting(true);
    setDraftVoiceNote(null);
    try {
      const res = await fetch("/api/ai/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversation_id: conversationId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.code === "ai_not_configured") {
          toast.error(t("aiNotConfigured"));
        } else {
          toast.error(data.error ?? t("draftFailed"));
        }
        return;
      }
      // Surface whether the draft heard the customer's voice note:
      // the route flags 'transcribed' when the transcript fed the
      // draft and 'unheard' when it fell back to text only.
      if (data.voice_note === "transcribed" || data.voice_note === "unheard") {
        setDraftVoiceNote(data.voice_note);
      }
      const draftText = typeof data.draft === "string" ? data.draft.trim() : "";
      if (!draftText) {
        toast.error(t("draftEmpty"));
        return;
      }
      setText(draftText);
      // Let the textarea grow to fit and drop the cursor at the end so
      // the agent can tweak immediately.
      requestAnimationFrame(() => {
        adjustHeight();
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    } catch {
      toast.error(t("aiUnreachable"));
    } finally {
      setDrafting(false);
    }
  }, [drafting, aiLocked, conversationId, adjustHeight, t]);

  // ---- Interactive message + quick replies --------------------------

  // Ask the AI assistant for a one-paragraph summary of this
  // conversation — what the customer wants, whether they ordered or
  // paid, and what to say next — and show it in a panel inside the
  // thread. Read-only server-side: nothing is sent to the customer,
  // and the panel is for the agent's eyes only. A stale summary from
  // conversation A must never show on conversation B.
  const handleSummary = useCallback(async () => {
    if (summarizing) return;
    setSummarizing(true);
    setSummary(null);
    setSummaryError(null);
    try {
      const res = await fetch(`/api/ai/summary/${conversationId}`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSummaryError(
          typeof data.error === "string" && data.error
            ? data.error
            : t("summaryFailed"),
        );
        return;
      }
      const summaryText =
        typeof data.summary === "string" ? data.summary.trim() : "";
      if (!summaryText) {
        setSummaryError(t("summaryFailed"));
        return;
      }
      setSummary(summaryText);
    } catch {
      setSummaryError(t("summaryFailed"));
    } finally {
      setSummarizing(false);
    }
  }, [summarizing, conversationId, t]);

  useEffect(() => {
    setSummary(null);
    setSummaryError(null);
    setDraftVoiceNote(null);
    setSendAsVoice(false);
    setTtsAvailable(null);
  }, [conversationId]);

  const openInteractiveBuilder = useCallback(
    (seed?: InteractiveMessagePayload) => {
      setInteractivePayload(seed ?? blankButtonsPayload());
      setInteractiveOpen(true);
    },
    [],
  );

  const sendInteractive = useCallback(() => {
    if (aiLocked) return;
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    onSendInteractive(interactivePayload, replyTo?.id);
    setInteractiveOpen(false);
    onClearReply?.();
  }, [interactivePayload, aiLocked, onSendInteractive, replyTo?.id, onClearReply]);

  // Persist the current builder payload as a reusable interactive snippet.
  const saveAsQuickReply = useCallback(async () => {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    const title = window
      .prompt(t("quickReplyNamePrompt"))
      ?.trim();
    if (!title) return;
    setSavingQuickReply(true);
    try {
      const res = await fetch("/api/quick-replies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          kind: "interactive",
          interactive_payload: interactivePayload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t("quickReplySaveError"));
        return;
      }
      toast.success(t("quickReplySaved"));
    } catch {
      toast.error(t("quickReplySaveError"));
    } finally {
      setSavingQuickReply(false);
    }
  }, [interactivePayload, t]);

  // A picked quick reply: text fills the composer; interactive opens the
  // builder pre-filled so the agent can tweak before sending.
  const handlePickQuickReply = useCallback(
    (qr: QuickReply) => {
      if (aiLocked) return;
      setQuickReplyOpen(false);
      if (qr.kind === "interactive" && qr.interactive_payload) {
        openInteractiveBuilder(qr.interactive_payload);
        return;
      }
      const body = qr.content_text ?? "";
      // Separate the snippet from any existing draft with a newline so the
      // words don't run together ("Thanks" + "we'll…" → "Thankswe'll…").
      setText((prev) =>
        prev && !/\s$/.test(prev) ? `${prev}\n${body}` : `${prev}${body}`,
      );
      requestAnimationFrame(() => {
        adjustHeight();
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    },
    [openInteractiveBuilder, adjustHeight, aiLocked],
  );

  // Upload a captured file to chat-media and stage it as a draft.
  const stageUpload = useCallback(
    async (kind: ComposerMediaKind, file: File) => {
      if (aiLocked) return;
      // Per-kind ceiling mirrors Meta's caps (image 5 MB, etc.) so we
      // reject before upload rather than orphaning an object that Meta
      // would then refuse at send.
      const max = MEDIA_MAX_BYTES_BY_KIND[kind];
      if (file.size > max) {
        toast.error(
          t("fileTooLarge", {
            size: (file.size / 1024 / 1024).toFixed(1),
            kind: t(`mediaKind.${kind}`),
            max: Math.round(max / 1024 / 1024),
          }),
        );
        return;
      }
      setBusy(true);
      try {
        const { publicUrl, path } = await uploadAccountMedia(CHAT_MEDIA_BUCKET, file);
        // Replacing an existing draft? GC the previous object first.
        removeStaged(draftRef.current?.path);
        setDraft({ kind, mediaUrl: publicUrl, path, filename: file.name, caption: "" });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("uploadFailed"));
      } finally {
        setBusy(false);
      }
    },
    [removeStaged, aiLocked, t],
  );

  const handlePicked = useCallback(
    (kind: "image" | "video" | "document", file: File | undefined) => {
      if (file) void stageUpload(kind, file);
    },
    [stageUpload],
  );

  // ---- Voice recording (client-side Ogg/Opus, no server transcode) ---

  // The encoded Ogg/Opus file from opus-recorder → upload as an audio
  // draft. WhatsApp renders Ogg/Opus as a playable voice note.
  // Hold-to-record sets autoSendRef: then the note is sent straight away
  // instead of staging as a draft (WhatsApp release-to-send).
  const finalizeRecording = useCallback(
    async (bytes: Uint8Array) => {
      // Uint8Array is a valid BlobPart at runtime; the cast sidesteps the
      // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
      const file = new File([bytes as unknown as BlobPart], `voice-${Date.now()}.ogg`, {
        type: "audio/ogg",
      });
      if (file.size === 0) return; // cancelled / empty take
      if (file.size > MEDIA_MAX_BYTES_BY_KIND.audio) {
        toast.error(t("recordingTooLong"));
        return;
      }
      setBusy(true);
      try {
        const { publicUrl, path } = await uploadAccountMedia(CHAT_MEDIA_BUCKET, file);
        removeStaged(draftRef.current?.path);
        const audioDraft: MediaDraft = {
          kind: "audio",
          mediaUrl: publicUrl,
          path,
          filename: file.name,
          caption: "",
        };
        if (autoSendRef.current && !aiLocked) {
          autoSendRef.current = false;
          onSendMedia({
            kind: audioDraft.kind,
            mediaUrl: audioDraft.mediaUrl,
            path: audioDraft.path,
            // Audio takes no caption (Meta rejects it).
            caption: undefined,
            filename: undefined,
            replyToId: replyTo?.id,
          });
          onClearReply?.();
          return;
        }
        setDraft(audioDraft);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("uploadFailed"));
      } finally {
        setBusy(false);
      }
    },
    [removeStaged, t, aiLocked, onSendMedia, onClearReply, replyTo?.id],
  );

  const startRecording = useCallback(async () => {
    if (inputsDisabled || busy || recording) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
      toast.error(t("recordingUnsupported"));
      return;
    }
    try {
      // Lazy-load the encoder (≈400 KB worker) only when the user records,
      // keeping it out of the main bundle.
      const { default: Recorder } = await import("opus-recorder");
      const recorder = new Recorder({
        encoderPath: OPUS_ENCODER_PATH,
        numberOfChannels: 1,
        encoderApplication: 2048, // VOIP — tuned for speech
        encoderSampleRate: 48000,
        streamPages: false, // one callback with the complete file on stop
      });
      cancelledRef.current = false;
      recorder.ondataavailable = (bytes) => {
        if (cancelledRef.current) return;
        void finalizeRecording(bytes);
      };
      recorderRef.current = recorder;
      await recorder.start();
      setRecording(true);
      setRecordSeconds(0);
      timerRef.current = setInterval(() => setRecordSeconds((s) => s + 1), 1000);
    } catch {
      void recorderRef.current?.stop().catch(() => {});
      recorderRef.current = null;
      // In the app the usual cause is the Android Microphone permission
      // (denied at install / in the phone's Settings) — point at that
      // instead of the generic browser wording.
      toast.error(
        isAppBridgeAvailable() ? t("microphoneDeniedApp") : t("microphoneDenied"),
      );
    }
  }, [inputsDisabled, busy, recording, finalizeRecording, t]);

  const stopRecording = useCallback(() => {
    clearTimer();
    setRecording(false);
    void recorderRef.current?.stop().catch(() => {});
  }, [clearTimer]);

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    clearTimer();
    setRecording(false);
    void recorderRef.current?.stop().catch(() => {});
  }, [clearTimer]);

  // ---- Hold-to-record (WhatsApp-style mic button) -------------------

  /** Hold this long before a press counts as a hold (vs a tap). */
  const HOLD_MS = 500;

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  // Release after a hold: stop the recording and send the voice note
  // straight away. Attached to the window (not the mic button) so it
  // still fires when the recording bar has replaced the mic button.
  const handleHoldRelease = useCallback(() => {
    window.removeEventListener("pointerup", handleHoldRelease);
    window.removeEventListener("pointercancel", handleHoldRelease);
    if (!holdActiveRef.current) return;
    holdActiveRef.current = false;
    autoSendRef.current = true;
    stopRecording();
  }, [stopRecording]);

  const handleMicPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (inputsDisabled || busy || recording) return;
      // Don't let the press focus/scroll the composer or start a text
      // selection while the user holds the mic.
      e.preventDefault();
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null;
        holdActiveRef.current = true;
        window.addEventListener("pointerup", handleHoldRelease);
        window.addEventListener("pointercancel", handleHoldRelease);
        void startRecording();
      }, HOLD_MS);
    },
    [inputsDisabled, busy, recording, handleHoldRelease, startRecording],
  );

  // Released before the hold threshold: a tap — start a normal recording
  // (the recording bar appears; stop/cancel from there).
  const handleMicPointerUp = useCallback(() => {
    if (holdActiveRef.current) return; // hold release is handled on window
    clearHoldTimer();
    void startRecording();
  }, [clearHoldTimer, startRecording]);

  const handleMicPointerLeave = useCallback(() => {
    if (holdActiveRef.current) {
      handleHoldRelease();
      return;
    }
    // Pointer slipped off before the hold threshold: not a tap, not a hold.
    clearHoldTimer();
  }, [clearHoldTimer, handleHoldRelease]);

  // Auto-stop at the cap so a forgotten recording can't blow the
  // upload size limit.
  useEffect(() => {
    if (recording && recordSeconds >= MAX_RECORDING_SECONDS) {
      stopRecording();
    }
  }, [recording, recordSeconds, stopRecording]);

  // Owner lockout engaging mid-recording: cancel the take so a voice
  // note started while the bot was off can't be sent after it turns
  // on. (The send paths guard aiLocked too; this just ends the
  // recording promptly instead of leaving the mic live.)
  useEffect(() => {
    if (aiLocked && recording) cancelRecording();
  }, [aiLocked, recording, cancelRecording]);

  // ---- Draft send / discard -----------------------------------------

  const sendDraft = useCallback(() => {
    if (!draft || busy || aiLocked) return;
    onSendMedia({
      kind: draft.kind,
      mediaUrl: draft.mediaUrl,
      path: draft.path,
      // Audio takes no caption (Meta rejects it). Everything else: the
      // trimmed caption, or undefined when blank.
      caption:
        draft.kind === "audio" ? undefined : draft.caption.trim() || undefined,
      filename: draft.kind === "document" ? draft.filename : undefined,
      replyToId: replyTo?.id,
    });
    // The object is now owned by the sent message — clear without GC.
    setDraft(null);
    onClearReply?.();
  }, [draft, busy, aiLocked, onSendMedia, replyTo?.id, onClearReply]);

  // Discard GCs the staged object — it was uploaded but never sent.
  const discardDraft = useCallback(() => {
    removeStaged(draft?.path);
    setDraft(null);
  }, [draft?.path, removeStaged]);

  const setCaption = useCallback((caption: string) => {
    setDraft((d) => (d ? { ...d, caption } : d));
  }, []);

  // ---- Render --------------------------------------------------------

  return (
    <div className="border-t border-[#E9EDEF] bg-white p-3">
      {/* Owner lockout (Part 3): the bot is handling this chat. The
          composer below stays rendered but read-only; the AI toggle
          in the thread header + the Take over / Resume AI banner above
          stay reachable so the owner can turn AI off and take over. */}
      {aiLocked && (
        <div
          role="status"
          className="mb-2 flex items-center gap-2 rounded-lg border border-[#00A884]/30 bg-[#E7F8F3] px-3 py-2"
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#008069]" />
          <p className="text-xs font-medium text-[#111B21]">
            {t("aiLockout")}
          </p>
        </div>
      )}
      {replyTo && (
        <div className="mb-2">
          <ReplyQuote
            authorLabel={replyTo.authorLabel}
            preview={replyTo.preview}
            onDismiss={onClearReply}
          />
        </div>
      )}
      {sessionExpired && (
        <div className="mb-2 flex items-center justify-between rounded-lg bg-amber-500/10 px-3 py-2">
          <p className="text-xs text-amber-600">
            {t("sessionExpiredHint")}
          </p>
          <Button
            variant="ghost"
            size="sm"
            disabled={aiLocked}
            className="h-7 text-xs text-amber-600 hover:text-amber-700"
            onClick={onOpenTemplates}
          >
            <LayoutTemplate className="mr-1 h-3 w-3" />
            {t("templates")}
          </Button>
        </div>
      )}

      {/* Hidden file inputs driven by the attach menu. */}
      <input
        ref={imageInputRef}
        type="file"
        accept={PICKER_ACCEPT.image}
        className="hidden"
        onChange={(e) => {
          handlePicked("image", e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <input
        ref={videoInputRef}
        type="file"
        accept={PICKER_ACCEPT.video}
        className="hidden"
        onChange={(e) => {
          handlePicked("video", e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <input
        ref={documentInputRef}
        type="file"
        accept={PICKER_ACCEPT.document}
        className="hidden"
        onChange={(e) => {
          handlePicked("document", e.target.files?.[0]);
          e.target.value = "";
        }}
      />

      {/* AI summary panel — for the agent only. Sits inside the thread
          above the composer; it is never sent to the customer. */}
      {(summarizing || summary !== null || summaryError !== null) && (
        <div className="mb-2 rounded-xl border border-[#E9EDEF] bg-[#F0F2F5] p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 text-xs font-medium text-[#111B21]">
              <ScrollText className="h-3.5 w-3.5 text-[#008069]" />
              {t("summaryTitle")}
            </p>
            <button
              type="button"
              onClick={() => {
                setSummary(null);
                setSummaryError(null);
              }}
              aria-label={t("summaryClose")}
              title={t("summaryClose")}
              className="rounded p-1 text-[#667781] hover:bg-[#E9EDEF] hover:text-[#111B21]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          {summarizing ? (
            <p className="mt-2 flex items-center gap-2 text-sm text-[#667781]">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("summaryLoading")}
            </p>
          ) : summaryError !== null ? (
            <p className="mt-2 text-sm text-[#667781]">
              {summaryError}
            </p>
          ) : (
            <>
              <p className="mt-2 text-sm leading-relaxed text-[#111B21]">
                {summary}
              </p>
              <p className="mt-2 text-[11px] text-[#667781]">
                {t("summaryOnlyYou")}
              </p>
            </>
          )}
        </div>
      )}

      {draft ? (
        <MediaDraftPreview
          draft={draft}
          busy={busy}
          readOnly={readOnly || aiLocked}
          onCaptionChange={setCaption}
          onDiscard={discardDraft}
          onSend={sendDraft}
          t={t}
        />
      ) : recording ? (
        // Recording bar — replaces the composer while the mic is live.
        <div className="flex items-center gap-3 rounded-xl border border-[#E9EDEF] bg-[#F0F2F5] px-4 py-2.5">
          <span className="flex h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-red-500" />
          {/* Live waveform animation while recording. */}
          <span className="flex h-5 shrink-0 items-center gap-0.5" aria-hidden>
            {[0, 1, 2, 3, 4, 5, 6].map((i) => (
              <span
                key={i}
                className="w-0.5 animate-pulse rounded-full bg-[#00A884]"
                style={{
                  height: `${8 + ((i * 7) % 12)}px`,
                  animationDelay: `${i * 130}ms`,
                }}
              />
            ))}
          </span>
          <span className="flex-1 text-sm text-[#111B21]">
            {t("recording", { current: formatDuration(recordSeconds), max: formatDuration(MAX_RECORDING_SECONDS) })}
          </span>
          <button
            type="button"
            onClick={cancelRecording}
            className="rounded-md px-2 py-1 text-xs text-[#667781] hover:bg-white hover:text-[#111B21]"
          >
            {t("cancel")}
          </button>
          <Button
            size="sm"
            onClick={stopRecording}
            className="h-9 w-9 shrink-0 bg-[#00A884] p-0 hover:bg-[#008069]"
            title={t("stopAndAttach")}
          >
            <Square className="h-4 w-4" />
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          {/* Action buttons. On mobile this group wraps to its own row
              below the textarea (basis-full + order-2) so the input gets
              the full width; on sm+ it sits inline before the textarea. */}
          <div className="order-2 flex basis-full items-end gap-2 sm:order-1 sm:basis-auto">
          {/* Attach menu — photo / video / document / voice. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={inputsDisabled || busy}
              title={
                readOnly
                  ? t("readOnlyTitle")
                  : inputsDisabled
                    ? undefined
                    : t("attachMedia")
              }
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md p-0 text-[#667781] hover:text-[#111B21] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Paperclip className="h-[18px] w-[18px]" />
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="border-[#E9EDEF] bg-white">
              <DropdownMenuItem onClick={() => imageInputRef.current?.click()}>
                <ImageIcon className="mr-2 h-4 w-4" />
                {t("photo")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => videoInputRef.current?.click()}>
                <Video className="mr-2 h-4 w-4" />
                {t("video")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => documentInputRef.current?.click()}>
                <FileText className="mr-2 h-4 w-4" />
                {t("document")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void startRecording()}>
                <Mic className="mr-2 h-4 w-4" />
                {t("voiceNote")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* + menu — interactive messages + quick replies. Gated on the
              24h window like free-form text (interactive requires it). */}
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={inputsDisabled}
              title={
                readOnly
                  ? t("readOnlyTitle")
                  : inputsDisabled
                    ? undefined
                    : t("moreActions")
              }
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md p-0 text-[#667781] hover:text-[#111B21] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-[18px] w-[18px]" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="border-[#E9EDEF] bg-white">
              <DropdownMenuItem onClick={() => openInteractiveBuilder()}>
                <MessageSquareDashed className="mr-2 h-4 w-4" />
                {t("interactiveMessage")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setQuickReplyOpen(true)}>
                <Zap className="mr-2 h-4 w-4" />
                {t("quickReplies")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <GatedButton
            variant="ghost"
            size="sm"
            canAct={!readOnly && !aiLocked}
            gateReason={tGate("reasons.sendMessages")}
            title={readOnly ? undefined : t("sendTemplate")}
            className="h-9 w-9 shrink-0 p-0 text-[#667781] hover:text-[#111B21]"
            onClick={onOpenTemplates}
          >
            <LayoutTemplate className="h-[18px] w-[18px]" />
          </GatedButton>

          <GatedButton
            variant="ghost"
            size="sm"
            canAct={!readOnly && !aiLocked}
            gateReason={tGate("reasons.sendMessages")}
            disabled={drafting}
            title={readOnly ? undefined : t("draftWithAI")}
            className="h-9 w-9 shrink-0 p-0 text-[#667781] hover:text-[#008069]"
            onClick={handleDraft}
          >
            {drafting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Sparkles className="h-[18px] w-[18px]" />
            )}
          </GatedButton>

          {/* TTS voice reply (Phase 4, feature 5): send the typed
              reply as a voice note. A plain button (not send-gated):
              the send itself still goes through the gated Send
              button below. No provider is configured yet, so
              toggling this on shows the honest notice and Send
              keeps the text instead of faking audio. */}
          <button
            type="button"
            disabled={inputsDisabled}
            title={readOnly ? t("readOnlyTitle") : t("sendAsVoice")}
            aria-label={t("sendAsVoice")}
            aria-pressed={sendAsVoice}
            onClick={handleToggleSendAsVoice}
            className={cn(
              "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md p-0 hover:text-[#008069] disabled:cursor-not-allowed disabled:opacity-50",
              sendAsVoice
                ? "bg-[#00A884]/10 text-[#008069]"
                : "text-[#667781]",
            )}
          >
            <AudioLines className="h-[18px] w-[18px]" />
          </button>

          {/* AI summary — one paragraph about this chat, for the agent
              only. A plain button (not a send-gated one): it reads the
              conversation and shows a panel, it never sends anything,
              so read-only viewers can use it too. */}
          <button
            type="button"
            disabled={summarizing}
            title={t("summary")}
            aria-label={t("summary")}
            onClick={handleSummary}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md p-0 text-[#667781] hover:text-[#008069] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {summarizing ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ScrollText className="h-[18px] w-[18px]" />
            )}
          </button>
          </div>

          <textarea
            ref={textareaRef}
            value={text}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            placeholder={
              aiLocked
                ? t("aiLockout")
                : readOnly
                  ? t("readOnlyPlaceholder")
                  : sessionExpired
                    ? t("sessionExpiredPlaceholder")
                    : t("typeMessagePlaceholder")
            }
            disabled={sessionExpired || readOnly || aiLocked}
            rows={1}
            // Textarea keeps its own inline title — the GatedButton
            // wrapping pattern doesn't apply to non-button inputs.
            // The placeholder text also surfaces the read-only state.
            title={readOnly ? t("readOnlyTitle") : undefined}
            className={cn(
              "order-1 min-w-0 flex-1 resize-none rounded-3xl border border-transparent bg-[#F0F2F5] px-4 py-2.5 text-sm text-[#111B21] placeholder:text-[#667781] outline-none transition-colors focus:border-[#00A884]/40 sm:order-2",
              (sessionExpired || readOnly || aiLocked) && "cursor-not-allowed opacity-50"
            )}
          />

          {/* Right-side slot, WhatsApp-style: the mic when the input is
              empty, the send button once the user types. Tap the mic to
              record (the recording bar appears); hold it to record and
              send on release. */}
          {!text.trim() ? (
            <button
              type="button"
              disabled={inputsDisabled || busy}
              onPointerDown={handleMicPointerDown}
              onPointerUp={handleMicPointerUp}
              onPointerLeave={handleMicPointerLeave}
              onPointerCancel={handleMicPointerLeave}
              onContextMenu={(e) => e.preventDefault()}
              title={readOnly ? t("readOnlyTitle") : t("voiceNote")}
              aria-label={t("voiceNote")}
              className="order-1 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#00A884] p-0 text-white hover:bg-[#008069] disabled:cursor-not-allowed disabled:opacity-40 sm:order-3"
            >
              <Mic className="h-[18px] w-[18px]" />
            </button>
          ) : (
            <GatedButton
              size="sm"
              canAct={!readOnly && !aiLocked}
              gateReason={tGate("reasons.sendMessages")}
              disabled={sessionExpired || sending || ttsSending}
              onClick={handleSend}
              // Positioning lives on the wrapper span (the flex item) —
              // GatedButton puts className on the inner button, which
              // can't order the span (it used to land on the left).
              wrapperClassName="order-1 shrink-0 sm:order-3"
              className="h-9 w-9 bg-[#00A884] p-0 hover:bg-[#008069] disabled:opacity-40"
            >
              <Send className="h-[18px] w-[18px]" />
            </GatedButton>
          )}
        </div>
      )}

      {/* Hint sits outside the flex row so its height doesn't push
          `items-end` buttons below the textarea. Indented to line up
          under the textarea left edge. */}
      {!draft && !recording && (
        <p className="mt-1 pl-1 text-[10px] text-[#667781] sm:pl-[5.5rem]">
          {t("draftHint")}
        </p>
      )}

      {/* "Send as voice" notice — agent-facing only. While no TTS
          provider is configured this says so plainly instead of
          letting the agent believe the reply will go out spoken. */}
      {sendAsVoice && !draft && !recording && (
        <p className="mt-1 pl-1 text-[10px] text-amber-600 sm:pl-[5.5rem]">
          {ttsAvailable === false ? t("ttsNotConfigured") : t("sendAsVoiceHint")}
        </p>
      )}

      {/* Voice-note note for the AI draft above — agent-facing only.
          Shows whether the draft heard the customer's voice note or
          fell back to the text messages because it could not be heard. */}
      {draftVoiceNote !== null && (
        <p
          className={cn(
            "mt-1 pl-1 text-[10px] sm:pl-[5.5rem]",
            draftVoiceNote === "unheard"
              ? "text-amber-600"
              : "text-muted-foreground",
          )}
        >
          {draftVoiceNote === "transcribed"
            ? t("draftVoiceNoteHeard")
            : t("draftVoiceNoteUnheard")}
        </p>
      )}

      {/* Interactive-message builder dialog. */}
      <Dialog open={interactiveOpen} onOpenChange={setInteractiveOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("interactiveMessage")}</DialogTitle>
          </DialogHeader>
          <div className="max-h-[70vh] overflow-y-auto">
            <InteractiveBuilder
              value={interactivePayload}
              onChange={setInteractivePayload}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingQuickReply}
              onClick={saveAsQuickReply}
            >
              {savingQuickReply ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <Zap className="mr-1 h-4 w-4" />
              )}
              {t("saveAsQuickReply")}
            </Button>
            <Button
              disabled={aiLocked}
              onClick={sendInteractive}
              className="bg-[#00A884] text-white hover:bg-[#008069]"
            >
              <Send className="mr-1 h-4 w-4" />
              {t("send")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Quick-reply picker. */}
      <QuickReplyPicker
        open={quickReplyOpen}
        onOpenChange={setQuickReplyOpen}
        onPick={handlePickQuickReply}
      />
    </div>
  );
}

/**
 * Staged-attachment preview with caption + send/discard. Declared at
 * module scope (not nested in MessageComposer) so React keeps it mounted
 * across the parent's re-renders — a nested component would remount the
 * caption input on every keystroke and drop focus.
 */
function MediaDraftPreview({
  draft,
  busy,
  readOnly,
  onCaptionChange,
  onDiscard,
  onSend,
  t,
}: {
  draft: MediaDraft;
  busy: boolean;
  readOnly: boolean;
  onCaptionChange: (caption: string) => void;
  onDiscard: () => void;
  onSend: () => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const tGate = useTranslations("GatedButton");
  return (
    <div className="rounded-xl border border-[#E9EDEF] bg-[#F0F2F5] p-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          {draft.kind === "image" && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={draft.mediaUrl}
              alt={draft.filename}
              className="max-h-40 rounded-lg object-cover"
            />
          )}
          {draft.kind === "video" && (
            <video src={draft.mediaUrl} controls className="max-h-40 rounded-lg" />
          )}
          {draft.kind === "audio" && (
            <VoiceMessagePlayer src={draft.mediaUrl} compact />
          )}
          {draft.kind === "document" && (
            <div className="flex items-center gap-2 text-sm text-[#111B21]">
              <FileText className="h-5 w-5 shrink-0 text-[#667781]" />
              <span className="truncate">{draft.filename}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onDiscard}
          aria-label={t("removeAttachment")}
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-2 flex items-end gap-2">
        {draft.kind !== "audio" && (
          <input
            value={draft.caption}
            maxLength={MEDIA_CAPTION_MAX}
            disabled={readOnly}
            onChange={(e) => onCaptionChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder={t("addCaption")}
            className="flex-1 rounded-full border border-[#E9EDEF] bg-white px-4 py-2.5 text-sm text-[#111B21] placeholder:text-[#667781] outline-none transition-colors focus:border-[#00A884]/40"
          />
        )}
        <GatedButton
          size="sm"
          canAct={!readOnly}
          gateReason={tGate("reasons.sendMessages")}
          disabled={busy}
          onClick={onSend}
          // `ml-auto` (audio has no caption input) belongs on the wrapper
          // span — the inner button can't push the span right.
          wrapperClassName={cn("shrink-0", draft.kind === "audio" && "ml-auto")}
          className="h-9 w-9 bg-[#00A884] p-0 hover:bg-[#008069] disabled:opacity-40"
        >
          <Send className="h-[18px] w-[18px]" />
        </GatedButton>
      </div>
    </div>
  );
}
