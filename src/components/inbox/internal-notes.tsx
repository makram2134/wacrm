"use client";

import { useMemo, useRef, useState } from "react";
import { AtSign, Loader2, Send, StickyNote } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useLocale, useTranslations } from "next-intl";
import { getDateLocale } from "@/i18n/date-locale";
import { Button } from "@/components/ui/button";

// Internal notes (Phase 5, feature 1) — private notes on a chat.
//
// This component is a pure presenter: the parent (message thread)
// owns the data and passes it in, and `onAddNote` does the POST to
// /api/team/notes. Notes are never visible to the customer and are
// never sent anywhere — they annotate the thread for the team only.
// @mentions are resolved to member user ids by the picker below;
// the API creates the in-app mention rows (no email ever).
//
// The coordinator wires this into message-thread.tsx; this file
// must not be imported by the thread until then.

export interface InternalNoteView {
  id: string;
  author_user_id: string;
  author_name: string;
  body: string;
  created_at: string;
  mentioned_user_ids: string[];
}

export interface NoteMember {
  user_id: string;
  full_name: string;
}

export interface InternalNotesProps {
  notes: InternalNoteView[];
  members: NoteMember[];
  currentUserId: string;
  loading?: boolean;
  onAddNote: (body: string, mentionedUserIds: string[]) => Promise<void>;
}

/** Escape a name for use inside a RegExp (names can hold dots, etc.). */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Render a note body with @mentioned names highlighted. Only names
 * that belong to the members list are highlighted, so a customer
 * name that happens to follow an @ in the text is not styled as a
 * mention.
 */
function NoteBody({
  body,
  members,
}: {
  body: string;
  members: NoteMember[];
}) {
  const parts = useMemo(() => {
    const names = members
      .map((m) => m.full_name.trim())
      .filter((name) => name.length > 0)
      .sort((a, b) => b.length - a.length);
    if (names.length === 0) return [body];
    const pattern = new RegExp(
      `(@(?:${names.map(escapeRegExp).join("|")})\\b)`,
      "g"
    );
    return body.split(pattern);
  }, [body, members]);

  return (
    <>
      {parts.map((part, i) =>
        part.startsWith("@") ? (
          <span
            key={i}
            className="rounded bg-[var(--hatch-widget-accent)]/15 px-1 font-medium text-[var(--hatch-widget-accent)]"
          >
            {part}
          </span>
        ) : (
          <span key={i}>{part}</span>
        )
      )}
    </>
  );
}

export function InternalNotes({
  notes,
  members,
  currentUserId,
  loading = false,
  onAddNote,
}: InternalNotesProps) {
  const t = useTranslations("Team.notes");
  const dateLocale = getDateLocale(useLocale());
  const [text, setText] = useState("");
  const [mentionedIds, setMentionedIds] = useState<string[]>([]);
  const [pickerQuery, setPickerQuery] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const pickerMatches = useMemo(() => {
    if (pickerQuery === null) return [];
    const query = pickerQuery.toLowerCase();
    return members
      .filter((m) => m.user_id !== currentUserId)
      .filter((m) => m.full_name.toLowerCase().includes(query))
      .slice(0, 5);
  }, [pickerQuery, members, currentUserId]);

  function handleChange(value: string) {
    setText(value);
    const cursor = textareaRef.current?.selectionStart ?? value.length;
    const beforeCursor = value.slice(0, cursor);
    // The @ trigger is the last "@word" ending at the cursor.
    const match = /(?:^|\s)@([^\s@]*)$/.exec(beforeCursor);
    setPickerQuery(match ? match[1] : null);
  }

  function pickMember(member: NoteMember) {
    const cursor = textareaRef.current?.selectionStart ?? text.length;
    const beforeCursor = text.slice(0, cursor);
    const afterCursor = text.slice(cursor);
    const replaced = beforeCursor.replace(
      /(?:^|\s)@[^\s@]*$/,
      (prefix) => `${prefix}@${member.full_name} `
    );
    setText(replaced + afterCursor);
    setMentionedIds((prev) =>
      prev.includes(member.user_id) ? prev : [...prev, member.user_id]
    );
    setPickerQuery(null);
    textareaRef.current?.focus();
  }

  async function handleSubmit() {
    const body = text.trim();
    if (!body || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onAddNote(body, mentionedIds);
      setText("");
      setMentionedIds([]);
      setPickerQuery(null);
    } catch {
      setError(t("saveFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section
      aria-label={t("title")}
      className="border-t border-[var(--hatch-widget-border)] px-4 py-3"
    >
      <div className="mb-2 flex items-center gap-2">
        <StickyNote className="h-4 w-4 text-[var(--hatch-widget-muted)]" />
        <h3 className="text-sm font-semibold text-[var(--hatch-widget-text)]">
          {t("title")}
        </h3>
        <span className="text-xs text-[var(--hatch-widget-muted)]">
          {t("privateHint")}
        </span>
      </div>

      {loading ? (
        <p className="py-2 text-sm text-[var(--hatch-widget-muted)]">
          {t("loading")}
        </p>
      ) : notes.length === 0 ? (
        <p className="py-2 text-sm text-[var(--hatch-widget-muted)]">
          {t("empty")}
        </p>
      ) : (
        <ul className="mb-3 space-y-2">
          {notes.map((note) => (
            <li
              key={note.id}
              className="rounded-lg bg-[var(--hatch-widget-surface-muted)] px-3 py-2"
            >
              <div className="mb-0.5 flex items-baseline gap-2">
                <span className="text-xs font-semibold text-[var(--hatch-widget-text)]">
                  {note.author_name || t("unknownAuthor")}
                </span>
                <span className="text-xs text-[var(--hatch-widget-muted)]">
                  {formatDistanceToNow(new Date(note.created_at), {
                    addSuffix: true,
                    locale: dateLocale,
                  })}
                </span>
              </div>
              <p className="whitespace-pre-wrap text-sm text-[var(--hatch-widget-text)]">
                <NoteBody body={note.body} members={members} />
              </p>
            </li>
          ))}
        </ul>
      )}

      <div className="relative">
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => handleChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void handleSubmit();
            }
            if (e.key === "Escape") setPickerQuery(null);
          }}
          rows={2}
          placeholder={t("composerPlaceholder")}
          aria-label={t("composerPlaceholder")}
          className="w-full resize-y rounded-lg border border-[var(--hatch-widget-border)] bg-[var(--hatch-widget-surface)] px-3 py-2 text-sm text-[var(--hatch-widget-text)] outline-none focus:border-[var(--hatch-widget-focus)]"
        />
        {pickerQuery !== null && pickerMatches.length > 0 && (
          <ul className="absolute bottom-full left-0 z-10 mb-1 w-64 overflow-hidden rounded-lg border border-[var(--hatch-widget-border)] bg-[var(--hatch-widget-surface)] shadow-[var(--hatch-widget-shadow)]">
            {pickerMatches.map((member) => (
              <li key={member.user_id}>
                <button
                  type="button"
                  onClick={() => pickMember(member)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-[var(--hatch-widget-text)] hover:bg-[var(--hatch-widget-surface-muted)]"
                >
                  <AtSign className="h-3.5 w-3.5 text-[var(--hatch-widget-muted)]" />
                  {member.full_name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {mentionedIds.length > 0 && (
        <p className="mt-1 text-xs text-[var(--hatch-widget-muted)]">
          {t("mentioning", {
            names: mentionedIds
              .map(
                (id) =>
                  members.find((m) => m.user_id === id)?.full_name ?? ""
              )
              .filter(Boolean)
              .join(", "),
          })}
        </p>
      )}
      {error !== null && (
        <p className="mt-1 text-xs text-red-500">{error}</p>
      )}

      <div className="mt-2 flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={!text.trim() || submitting}
          onClick={() => void handleSubmit()}
        >
          {submitting ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Send className="h-4 w-4" />
          )}
          {t("addNote")}
        </Button>
      </div>
    </section>
  );
}
