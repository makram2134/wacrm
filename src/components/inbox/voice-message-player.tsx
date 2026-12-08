"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, Pause, Play } from "lucide-react";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";

/**
 * WhatsApp-style voice message player — the replacement for the generic
 * `<audio controls>` element (REDESIGN_SPEC.md: "Do NOT use generic
 * HTML audio player controls").
 *
 *   - Contact avatar beside the waveform, with a blue mic badge.
 *   - Green circular play/pause button.
 *   - Waveform bars; the played portion is green, the remainder grey.
 *   - Duration (elapsed while playing, total otherwise) + speed toggle
 *     cycling 1x → 1.5x → 2x.
 *   - Clicking the waveform seeks. Starting one player pauses any other
 *     voice player on the page.
 *
 * Waveform: REAL decoded peaks when possible — the audio bytes are
 * fetched and decoded with `AudioContext.decodeAudioData`, then reduced
 * to bar peaks (cached per URL, so a re-render never re-decodes).
 * Decoding can fail (CORS on the media host, an Opus stream the browser
 * can't decode, no AudioContext): the fallback is deterministic
 * pseudo-bars derived from a hash of the URL, so the player never shows
 * a fake "playing" state — bars only advance with real playback time.
 * Playback itself is always a plain `<audio>` element driven by this
 * custom UI; no native controls are rendered.
 */

const SPEEDS = [1, 1.5, 2] as const;
const BAR_COUNT = 48;

/** url → decoded peaks, so scrolling/re-rendering never re-decodes. */
const peaksCache = new Map<string, number[]>();

function formatTime(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "0:00";
  const s = Math.floor(totalSeconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Deterministic bars from a hash of the URL (decode fallback only). */
function pseudoPeaks(seed: string, count: number): number[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const bars: number[] = [];
  let x = h >>> 0;
  for (let i = 0; i < count; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    const wave = 0.55 + 0.45 * Math.sin(i / 3.1);
    bars.push(Math.min(1, Math.max(0.12, ((x % 100) / 100) * 0.9 * wave + 0.15)));
  }
  return bars;
}

async function decodePeaks(url: string, count: number): Promise<number[]> {
  const cached = peaksCache.get(url);
  if (cached) return cached;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`voice fetch failed: ${res.status}`);
  const bytes = await res.arrayBuffer();
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctor) throw new Error("no AudioContext");
  const ctx = new Ctor();
  try {
    const decoded = await ctx.decodeAudioData(bytes);
    const data = decoded.getChannelData(0);
    const block = Math.max(1, Math.floor(data.length / count));
    const peaks: number[] = [];
    for (let i = 0; i < count; i++) {
      let max = 0;
      const start = i * block;
      for (let j = 0; j < block; j += 16) {
        const v = Math.abs(data[start + j] ?? 0);
        if (v > max) max = v;
      }
      peaks.push(Math.max(0.12, Math.min(1, max * 1.4)));
    }
    peaksCache.set(url, peaks);
    return peaks;
  } finally {
    await ctx.close().catch(() => {});
  }
}

interface VoiceMessagePlayerProps {
  /** Audio URL (plain URL — streams, like the old <audio> did). */
  src: string;
  /** Contact avatar shown beside the waveform. */
  avatarUrl?: string | null;
  /** Initial shown when there is no avatar image. */
  avatarLabel?: string;
  /** Outgoing (agent) voice note — kept for future tinting; the layout
   *  is identical either way, matching the reference. */
  isOutgoing?: boolean;
  /** Compact variant for the Media gallery tile: no avatar, full width. */
  compact?: boolean;
}

export function VoiceMessagePlayer({
  src,
  avatarUrl,
  avatarLabel,
  isOutgoing = false,
  compact = false,
}: VoiceMessagePlayerProps) {
  const t = useTranslations("Inbox.bubble");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // Peaks for this URL: cached decoded peaks when available, otherwise
  // deterministic fallback bars. Re-seeded during render when `src`
  // changes (the documented adjust-state-during-render pattern) so no
  // effect ever calls setState synchronously.
  const [peaks, setPeaks] = useState<number[]>(() =>
    peaksCache.get(src) ?? pseudoPeaks(src, BAR_COUNT),
  );
  const [peaksFor, setPeaksFor] = useState(src);
  if (peaksFor !== src) {
    setPeaksFor(src);
    setPeaks(peaksCache.get(src) ?? pseudoPeaks(src, BAR_COUNT));
  }
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speedIndex, setSpeedIndex] = useState(0);

  // Real waveform peaks when decoding works; deterministic bars
  // otherwise (never a fake playing state — progress still comes from
  // the <audio> element's real currentTime).
  useEffect(() => {
    if (peaksCache.has(src)) return;
    let alive = true;
    void decodePeaks(src, BAR_COUNT)
      .then((p) => {
        if (alive) {
          setPeaks(p);
        }
      })
      .catch(() => {
        // Fallback bars stay — playback still works via <audio>.
      });
    return () => {
      alive = false;
    };
  }, [src]);

  // Pause when another voice player on the page starts.
  useEffect(() => {
    const onOtherPlay = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (detail !== src) {
        audioRef.current?.pause();
      }
    };
    window.addEventListener("wa:voice-play", onOtherPlay);
    return () => window.removeEventListener("wa:voice-play", onOtherPlay);
  }, [src]);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
      return;
    }
    window.dispatchEvent(new CustomEvent("wa:voice-play", { detail: src }));
    void audio.play().catch(() => {
      // Playback rejected (e.g. interrupted) — the paused state below
      // already reflects reality; nothing to fake.
      setPlaying(false);
    });
  }, [playing, src]);

  const cycleSpeed = useCallback(() => {
    const next = (speedIndex + 1) % SPEEDS.length;
    setSpeedIndex(next);
    const audio = audioRef.current;
    if (audio) audio.playbackRate = SPEEDS[next];
  }, [speedIndex]);

  const seek = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const audio = audioRef.current;
      if (!audio || !duration) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const ratio = Math.min(
        1,
        Math.max(0, (event.clientX - rect.left) / rect.width),
      );
      audio.currentTime = ratio * duration;
      setCurrentTime(audio.currentTime);
    },
    [duration],
  );

  const progress = duration > 0 ? currentTime / duration : 0;
  const playedBars = Math.round(progress * BAR_COUNT);
  const speed = SPEEDS[speedIndex];
  const initial = (avatarLabel ?? "?").charAt(0).toUpperCase();

  return (
    <div
      className={cn(
        "flex items-center gap-2",
        compact ? "w-full" : "w-60 max-w-full sm:w-64",
      )}
    >
      {/* Plain <audio> element, driven by the custom UI — no native
          controls are rendered anywhere. preload="metadata" so the
          duration shows without downloading the whole note. */}
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onEnded={() => {
          setPlaying(false);
          setCurrentTime(0);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
      />

      {!compact && (
        <div className="relative h-9 w-9 shrink-0">
          <div className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-[#F0F2F5] text-sm font-medium text-[#111B21]">
            {avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={avatarUrl}
                alt={avatarLabel ?? ""}
                className="h-9 w-9 rounded-full object-cover"
              />
            ) : (
              initial
            )}
          </div>
          {/* Blue microphone indicator for a recorded voice message. */}
          <span className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-white shadow-sm ring-1 ring-[#E9EDEF]">
            <Mic className="h-2.5 w-2.5 text-[#53BDEB]" />
          </span>
        </div>
      )}

      <button
        type="button"
        onClick={togglePlay}
        aria-label={playing ? t("pauseVoice") : t("playVoice")}
        title={playing ? t("pauseVoice") : t("playVoice")}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#00A884] text-white shadow-sm transition-colors hover:bg-[#008069]"
      >
        {playing ? (
          <Pause className="h-4 w-4 fill-current" />
        ) : (
          <Play className="ml-0.5 h-4 w-4 fill-current" />
        )}
      </button>

      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div
          role="slider"
          aria-label={t("audio")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
          tabIndex={0}
          onClick={seek}
          onKeyDown={(e) => {
            const audio = audioRef.current;
            if (!audio || !duration) return;
            if (e.key === "ArrowRight") {
              audio.currentTime = Math.min(duration, audio.currentTime + 5);
            } else if (e.key === "ArrowLeft") {
              audio.currentTime = Math.max(0, audio.currentTime - 5);
            }
          }}
          className="flex h-7 cursor-pointer items-center gap-[2px] outline-none focus-visible:ring-2 focus-visible:ring-[#00A884]/50 rounded"
        >
          {peaks.map((peak, i) => (
            <span
              key={i}
              aria-hidden
              className={cn(
                "w-[3px] shrink-0 rounded-full transition-colors",
                i < playedBars
                  ? isOutgoing
                    ? "bg-[#008069]"
                    : "bg-[#00A884]"
                  : "bg-[#8696A0]/50",
              )}
              style={{ height: `${Math.round(peak * 26) + 4}px` }}
            />
          ))}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] tabular-nums text-[#667781]">
            {formatTime(playing ? currentTime : duration)}
          </span>
          <button
            type="button"
            onClick={cycleSpeed}
            aria-label={t("voiceSpeed")}
            title={t("voiceSpeed")}
            className="rounded-full px-1.5 py-px text-[11px] font-semibold tabular-nums text-[#008069] transition-colors hover:bg-[#00A884]/10"
          >
            {speed === 1 ? "1×" : speed === 1.5 ? "1.5×" : "2×"}
          </button>
        </div>
      </div>
    </div>
  );
}
