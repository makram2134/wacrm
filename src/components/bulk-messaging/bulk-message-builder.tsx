// ============================================================
// Bulk message campaign builder (Feature 7).
//
// Opened from the Contacts page when customers are selected.
// The user writes the offer, picks an APPROVED template (only
// approved templates are listed — free-form bulk text is never
// sent), attaches images / a voice note, adds buttons/links, and
// sees a live preview before sending.
//
// Notes on what is actually sent:
//   - The WhatsApp message is the approved template, with the
//     offer title/description filled into its {{variables}}.
//   - The voice note is STORED on the campaign, not sent with it:
//     Meta does not allow template-less audio as a
//     business-initiated message. The preview + the send result
//     both say so plainly.
// ============================================================

'use client';

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { toast } from 'sonner';
import type { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTranslations } from 'next-intl';
import { ImagePlus, Loader2, Mic, Plus, Send, Trash2, X } from 'lucide-react';
import {
  AUDIO_MIME_ACCEPT,
  MEDIA_MAX_BYTES_BY_KIND,
  uploadAccountMedia,
} from '@/lib/storage/upload-media';

interface BulkMessageBuilderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Contact ids selected on the Contacts page. */
  contactIds: string[];
  onSent?: () => void;
}

interface ButtonDraft {
  label: string;
  url: string;
}

function renderPreviewBody(template: MessageTemplate | null, title: string, description: string): string {
  const body = template?.body_text ?? '';
  if (!body) return description || title;
  return body
    .replace(/\{\{1\}\}/g, title || '{{1}}')
    .replace(/\{\{2\}\}/g, description || '{{2}}')
    .replace(/\{\{[^}]+\}\}/g, '…');
}

export function BulkMessageBuilder({ open, onOpenChange, contactIds, onSent }: BulkMessageBuilderProps) {
  const t = useTranslations('BulkMessaging.builder');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [imageUrls, setImageUrls] = useState<string[]>([]);
  const [voiceUrl, setVoiceUrl] = useState<string | null>(null);
  const [buttons, setButtons] = useState<ButtonDraft[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);

  const template = templates.find((tpl) => tpl.name === templateName) ?? null;

  useEffect(() => {
    if (!open) return;
    async function fetchTemplates() {
      setTemplatesLoading(true);
      try {
        const supabase = createClient();
        const { data, error } = await supabase
          .from('message_templates')
          .select('*')
          .eq('status', 'APPROVED')
          .order('created_at', { ascending: false });
        if (error) throw error;
        setTemplates(data ?? []);
      } catch {
        toast.error(t('errorLoadTemplates'));
      } finally {
        setTemplatesLoading(false);
      }
    }
    fetchTemplates();
  }, [open, t]);

  async function handleUpload(file: File, kind: 'image' | 'audio') {
    const max = MEDIA_MAX_BYTES_BY_KIND[kind];
    if (file.size > max) {
      toast.error(t('errorFileTooLarge', { maxMb: Math.round(max / 1024 / 1024) }));
      return;
    }
    setUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia('chat-media', file, 'bulk-messages');
      if (kind === 'image') setImageUrls((prev) => [...prev, publicUrl]);
      else setVoiceUrl(publicUrl);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('errorUpload'));
    } finally {
      setUploading(false);
    }
  }

  async function handleSend() {
    if (!title.trim() || !description.trim() || !templateName) {
      toast.error(t('errorMissingFields'));
      return;
    }
    setSending(true);
    try {
      const res = await fetch('/api/bulk-messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim(),
          template_name: templateName,
          contact_ids: contactIds,
          image_urls: imageUrls,
          voice_url: voiceUrl,
          buttons: buttons.filter((b) => b.label.trim() && b.url.trim()),
        }),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        toast.error(typeof data?.error === 'string' ? data.error : t('errorSend'));
        return;
      }
      const skipped = data?.skipped as { blocked?: number; optedOut?: number; invalidPhone?: number } | undefined;
      const skippedTotal =
        (skipped?.blocked ?? 0) + (skipped?.optedOut ?? 0) + (skipped?.invalidPhone ?? 0);
      toast.success(
        t('toastSent', { sent: Number(data?.sendable ?? 0), skipped: skippedTotal }),
      );
      if (data?.voice_note_stored_not_sent) {
        toast.info(t('toastVoiceNotSent'));
      }
      setTitle('');
      setDescription('');
      setTemplateName('');
      setImageUrls([]);
      setVoiceUrl(null);
      setButtons([]);
      onOpenChange(false);
      onSent?.();
    } catch {
      toast.error(t('errorSend'));
    } finally {
      setSending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>
            {t('subtitle', { count: contactIds.length })}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-6 md:grid-cols-2">
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="bulk-title">{t('offerTitle')}</Label>
              <Input
                id="bulk-title"
                value={title}
                maxLength={120}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('offerTitlePlaceholder')}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bulk-desc">{t('offerDescription')}</Label>
              <Textarea
                id="bulk-desc"
                value={description}
                maxLength={2000}
                rows={4}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('offerDescriptionPlaceholder')}
              />
            </div>
            <div className="space-y-1.5">
              <Label>{t('template')}</Label>
              <Select value={templateName} onValueChange={(v) => setTemplateName(v ?? '')} disabled={templatesLoading}>
                <SelectTrigger>
                  <SelectValue placeholder={templatesLoading ? t('loadingTemplates') : t('chooseTemplate')} />
                </SelectTrigger>
                <SelectContent>
                  {templates.map((tpl) => (
                    <SelectItem key={tpl.id} value={tpl.name}>
                      {tpl.name} — {tpl.category}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t('templateHint')}</p>
            </div>

            <div className="space-y-1.5">
              <Label>{t('images')}</Label>
              <div className="flex flex-wrap gap-2">
                {imageUrls.map((url) => (
                  <div key={url} className="relative">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={url} alt="" className="h-16 w-16 rounded-md object-cover" />
                    <button
                      onClick={() => setImageUrls((prev) => prev.filter((u) => u !== url))}
                      className="absolute -right-1 -top-1 rounded-full bg-destructive p-0.5 text-destructive-foreground"
                      aria-label={t('removeImage')}
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                ))}
                {imageUrls.length < 5 && (
                  <label className="flex h-16 w-16 cursor-pointer items-center justify-center rounded-md border border-dashed border-border text-muted-foreground hover:text-foreground">
                    <ImagePlus className="size-5" />
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleUpload(f, 'image');
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>{t('voiceMessage')}</Label>
              {voiceUrl ? (
                <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm">
                  <Mic className="size-4 text-muted-foreground" />
                  <span className="flex-1 truncate">{t('voiceAttached')}</span>
                  <button onClick={() => setVoiceUrl(null)} aria-label={t('removeVoice')}>
                    <Trash2 className="size-4 text-destructive" />
                  </button>
                </div>
              ) : (
                <label className="flex cursor-pointer items-center gap-2 rounded-md border border-dashed border-border px-3 py-2 text-sm text-muted-foreground hover:text-foreground">
                  <Mic className="size-4" />
                  {t('attachVoice')}
                  <input
                    type="file"
                    accept={AUDIO_MIME_ACCEPT}
                    className="hidden"
                    disabled={uploading}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleUpload(f, 'audio');
                      e.target.value = '';
                    }}
                  />
                </label>
              )}
              <p className="text-xs text-muted-foreground">{t('voiceHint')}</p>
            </div>

            <div className="space-y-1.5">
              <Label>{t('buttons')}</Label>
              {buttons.map((b, i) => (
                <div key={i} className="flex gap-2">
                  <Input
                    value={b.label}
                    placeholder={t('buttonLabel')}
                    onChange={(e) =>
                      setButtons((prev) => prev.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))
                    }
                  />
                  <Input
                    value={b.url}
                    placeholder="https://…"
                    onChange={(e) =>
                      setButtons((prev) => prev.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)))
                    }
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setButtons((prev) => prev.filter((_, j) => j !== i))}
                    aria-label={t('removeButton')}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ))}
              {buttons.length < 3 && (
                <Button variant="outline" size="sm" onClick={() => setButtons((prev) => [...prev, { label: '', url: '' }])}>
                  <Plus className="size-4" /> {t('addButton')}
                </Button>
              )}
              <p className="text-xs text-muted-foreground">{t('buttonsHint')}</p>
            </div>
          </div>

          {/* Live preview */}
          <div className="space-y-1.5">
            <Label>{t('preview')}</Label>
            <div className="rounded-xl border border-border bg-[#ECE5DD] p-3 dark:bg-[#0B141A]">
              <div className="max-w-xs rounded-lg bg-white p-3 shadow-sm dark:bg-[#1F2C34]">
                {imageUrls[0] && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={imageUrls[0]} alt="" className="mb-2 w-full rounded-md object-cover" />
                )}
                <p className="whitespace-pre-wrap text-sm text-foreground">
                  {renderPreviewBody(template, title, description)}
                </p>
                {buttons.filter((b) => b.label.trim()).length > 0 && (
                  <div className="mt-2 space-y-1 border-t border-border pt-2">
                    {buttons
                      .filter((b) => b.label.trim())
                      .map((b, i) => (
                        <p key={i} className="text-center text-sm font-medium text-[#00A884]">
                          {b.label}
                        </p>
                      ))}
                  </div>
                )}
                <p className="mt-1 text-right text-[10px] text-muted-foreground">
                  {new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </p>
              </div>
              {voiceUrl && (
                <p className="mt-2 text-xs text-muted-foreground">{t('previewVoiceNote')}</p>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t('previewHint')}</p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('cancel')}
          </Button>
          <Button onClick={() => void handleSend()} disabled={sending || uploading || contactIds.length === 0}>
            {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
            {t('send', { count: contactIds.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
