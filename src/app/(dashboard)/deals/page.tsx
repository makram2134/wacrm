// ============================================================
// Deals — "Send Deal to Customers" (Feature 8).
//
// The user creates a deal (title, description, verified store
// service + price, images, video, buttons, voice note), then
// "Send to AI" analyses the CRM + chats and ranks customers.
// Review + approve happens on the deal detail page; automatic
// sending is OFF by default (toggle below) and needs both the
// account setting and the deal's own opt-in to fire.
// ============================================================

'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useTranslations } from 'next-intl';
import { BadgePercent, ImagePlus, Loader2, Mic, Plus, Trash2 } from 'lucide-react';
import {
  AUDIO_MIME_ACCEPT,
  MEDIA_MAX_BYTES_BY_KIND,
  uploadAccountMedia,
} from '@/lib/storage/upload-media';
import { createClient } from '@/lib/supabase/client';
import type { MessageTemplate } from '@/types';
import type { StorePriceEntry } from '@/lib/store-prices';

interface DealRow {
  id: string;
  title: string;
  description: string;
  service_name: string;
  service_category: string;
  price_rs: number | null;
  template_name: string;
  status: string;
  created_at: string;
}

export default function DealsPage() {
  const t = useTranslations('Deals.page');
  const router = useRouter();
  const [deals, setDeals] = useState<DealRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [autoSend, setAutoSend] = useState(false);

  // Create form
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [prices, setPrices] = useState<StorePriceEntry[]>([]);
  const [serviceName, setServiceName] = useState('');
  const [priceRs, setPriceRs] = useState('');
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [templateName, setTemplateName] = useState('');
  const [dealAutoSend, setDealAutoSend] = useState(false);
  const [creating, setCreating] = useState(false);
  const [imageUrls, setImageUrls] = useState<string[]>([]);
  const [videoUrls, setVideoUrls] = useState<string[]>([]);
  const [voiceUrl, setVoiceUrl] = useState<string | null>(null);
  const [buttons, setButtons] = useState<{ label: string; url: string }[]>([]);
  const [uploading, setUploading] = useState(false);

  async function handleMediaUpload(file: File, kind: 'image' | 'video' | 'audio') {
    const max = MEDIA_MAX_BYTES_BY_KIND[kind];
    if (file.size > max) {
      toast.error(t('errorFileTooLarge', { maxMb: Math.round(max / 1024 / 1024) }));
      return;
    }
    setUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia('chat-media', file, 'deals');
      if (kind === 'image') setImageUrls((prev) => [...prev, publicUrl]);
      else if (kind === 'video') setVideoUrls((prev) => [...prev, publicUrl]);
      else setVoiceUrl(publicUrl);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('errorUpload'));
    } finally {
      setUploading(false);
    }
  }

  const loadDeals = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/deals');
      const data = (await res.json().catch(() => null)) as { deals?: DealRow[] } | null;
      setDeals(data?.deals ?? []);
    } catch {
      toast.error(t('errorLoad'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadDeals();
    void fetch('/api/deals/settings')
      .then((r) => r.json())
      .then((d) => setAutoSend(Boolean((d as { auto_send_enabled?: boolean }).auto_send_enabled)))
      .catch(() => undefined);
  }, [loadDeals]);

  useEffect(() => {
    if (!createOpen) return;
    void fetch('/api/orders/prices')
      .then((r) => r.json())
      .then((d) => setPrices(((d as { prices?: StorePriceEntry[] }).prices ?? []) as StorePriceEntry[]))
      .catch(() => setPrices([]));
    void (async () => {
      try {
        const supabase = createClient();
        const { data } = await supabase
          .from('message_templates')
          .select('*')
          .eq('status', 'APPROVED')
          .order('created_at', { ascending: false });
        setTemplates(data ?? []);
      } catch {
        setTemplates([]);
      }
    })();
  }, [createOpen]);

  async function toggleAutoSend(next: boolean) {
    setAutoSend(next);
    try {
      const res = await fetch('/api/deals/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ auto_send_enabled: next }),
      });
      if (!res.ok) throw new Error('save failed');
      toast.success(next ? t('toastAutoSendOn') : t('toastAutoSendOff'));
    } catch {
      setAutoSend(!next);
      toast.error(t('errorSaveSettings'));
    }
  }

  async function handleCreate() {
    const entry = prices.find((p) => p.name === serviceName);
    if (!title.trim() || !description.trim() || !entry || !templateName) {
      toast.error(t('errorMissingFields'));
      return;
    }
    setCreating(true);
    try {
      const res = await fetch('/api/deals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim(),
          service_name: entry.name,
          service_category: entry.category,
          price_rs: priceRs ? Number(priceRs) : null,
          template_name: templateName,
          image_urls: imageUrls,
          video_urls: videoUrls,
          voice_url: voiceUrl,
          buttons: buttons.filter((b) => b.label.trim() && b.url.trim()),
          auto_send: dealAutoSend,
        }),
      });
      const data = (await res.json().catch(() => null)) as { deal_id?: string; error?: string } | null;
      if (!res.ok) {
        toast.error(data?.error ?? t('errorCreate'));
        return;
      }
      toast.success(t('toastCreated'));
      setCreateOpen(false);
      setTitle('');
      setDescription('');
      setServiceName('');
      setPriceRs('');
      setTemplateName('');
      setDealAutoSend(false);
      setImageUrls([]);
      setVideoUrls([]);
      setVoiceUrl(null);
      setButtons([]);
      if (data?.deal_id) router.push(`/deals/${data.deal_id}`);
      else void loadDeals();
    } catch {
      toast.error(t('errorCreate'));
    } finally {
      setCreating(false);
    }
  }

  const selectedEntry = prices.find((p) => p.name === serviceName);

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-foreground">
            <BadgePercent className="size-6" /> {t('title')}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus className="size-4" /> {t('newDeal')}
        </Button>
      </div>

      <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-muted/40 px-4 py-3">
        <div>
          <p className="text-sm font-medium text-foreground">{t('autoSendTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('autoSendHint')}</p>
        </div>
        <Switch checked={autoSend} onCheckedChange={(v) => void toggleAutoSend(v)} aria-label={t('autoSendTitle')} />
      </div>

      {loading ? (
        <div className="flex h-48 items-center justify-center">
          <Loader2 className="size-6 animate-spin text-primary" />
        </div>
      ) : deals.length === 0 ? (
        <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-border bg-card/50">
          <BadgePercent className="mb-2 size-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t('empty')}</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border">
          <Table>
            <TableHeader>
              <TableRow className="border-border hover:bg-transparent">
                <TableHead className="text-muted-foreground">{t('columns.title')}</TableHead>
                <TableHead className="text-muted-foreground">{t('columns.service')}</TableHead>
                <TableHead className="text-muted-foreground">{t('columns.price')}</TableHead>
                <TableHead className="text-muted-foreground">{t('columns.status')}</TableHead>
                <TableHead className="text-muted-foreground">{t('columns.created')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {deals.map((deal) => (
                <TableRow key={deal.id} className="border-border">
                  <TableCell>
                    <Link href={`/deals/${deal.id}`} className="font-medium text-primary hover:underline">
                      {deal.title}
                    </Link>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{deal.service_name}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {deal.price_rs !== null ? `Rs ${deal.price_rs}` : '—'}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{deal.status}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {new Date(deal.created_at).toLocaleDateString()}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('createTitle')}</DialogTitle>
            <DialogDescription>{t('createSubtitle')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="deal-title">{t('form.title')}</Label>
              <Input id="deal-title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="deal-desc">{t('form.description')}</Label>
              <Textarea id="deal-desc" value={description} maxLength={2000} rows={3} onChange={(e) => setDescription(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>{t('form.service')}</Label>
              <Select value={serviceName} onValueChange={(v) => { setServiceName(v ?? ''); setPriceRs(''); }}>
                <SelectTrigger>
                  <SelectValue placeholder={t('form.chooseService')} />
                </SelectTrigger>
                <SelectContent>
                  {prices.map((p) => (
                    <SelectItem key={`${p.category}:${p.name}`} value={p.name}>
                      {p.category} — {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t('form.serviceHint')}</p>
            </div>
            {selectedEntry && (
              <div className="space-y-1.5">
                <Label>{t('form.price')}</Label>
                <Select value={priceRs} onValueChange={(v) => setPriceRs(v ?? '')}>
                  <SelectTrigger>
                    <SelectValue placeholder={t('form.choosePrice')} />
                  </SelectTrigger>
                  <SelectContent>
                    {selectedEntry.prices.map((p) => (
                      <SelectItem key={p} value={String(p)}>
                        Rs {p}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-1.5">
              <Label>{t('form.template')}</Label>
              <Select value={templateName} onValueChange={(v) => setTemplateName(v ?? '')}>
                <SelectTrigger>
                  <SelectValue placeholder={t('form.chooseTemplate')} />
                </SelectTrigger>
                <SelectContent>
                  {templates.map((tpl) => (
                    <SelectItem key={tpl.id} value={tpl.name}>
                      {tpl.name} — {tpl.category}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t('form.templateHint')}</p>
            </div>
            <div className="space-y-1.5">
              <Label>{t('form.media')}</Label>
              <div className="flex flex-wrap gap-2">
                {imageUrls.map((url) => (
                  <div key={url} className="relative">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={url} alt="" className="h-14 w-14 rounded-md object-cover" />
                    <button
                      onClick={() => setImageUrls((prev) => prev.filter((u) => u !== url))}
                      className="absolute -right-1 -top-1 rounded-full bg-destructive p-0.5 text-destructive-foreground"
                      aria-label={t('form.removeMedia')}
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                ))}
                {imageUrls.length < 5 && (
                  <label className="flex h-14 w-14 cursor-pointer items-center justify-center rounded-md border border-dashed border-border text-muted-foreground hover:text-foreground">
                    <ImagePlus className="size-5" />
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleMediaUpload(f, 'image');
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
                {videoUrls.map((url) => (
                  <div key={url} className="flex h-14 items-center gap-1 rounded-md border border-border px-2 text-xs">
                    <span className="max-w-24 truncate">{t('form.videoAttached')}</span>
                    <button onClick={() => setVideoUrls((prev) => prev.filter((u) => u !== url))} aria-label={t('form.removeMedia')}>
                      <Trash2 className="size-3 text-destructive" />
                    </button>
                  </div>
                ))}
                {videoUrls.length < 3 && (
                  <label className="flex h-14 cursor-pointer items-center rounded-md border border-dashed border-border px-3 text-xs text-muted-foreground hover:text-foreground">
                    {t('form.addVideo')}
                    <input
                      type="file"
                      accept="video/*"
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleMediaUpload(f, 'video');
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
                {voiceUrl ? (
                  <div className="flex h-14 items-center gap-1 rounded-md border border-border px-2 text-xs">
                    <Mic className="size-4 text-muted-foreground" />
                    <span>{t('form.voiceAttached')}</span>
                    <button onClick={() => setVoiceUrl(null)} aria-label={t('form.removeMedia')}>
                      <Trash2 className="size-3 text-destructive" />
                    </button>
                  </div>
                ) : (
                  <label className="flex h-14 cursor-pointer items-center gap-1 rounded-md border border-dashed border-border px-3 text-xs text-muted-foreground hover:text-foreground">
                    <Mic className="size-4" /> {t('form.addVoice')}
                    <input
                      type="file"
                      accept={AUDIO_MIME_ACCEPT}
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleMediaUpload(f, 'audio');
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
              </div>
              <p className="text-xs text-muted-foreground">{t('form.mediaHint')}</p>
            </div>
            <div className="space-y-1.5">
              <Label>{t('form.buttons')}</Label>
              {buttons.map((b, i) => (
                <div key={i} className="flex gap-2">
                  <Input
                    value={b.label}
                    placeholder={t('form.buttonLabel')}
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
                  <Button variant="ghost" size="icon" onClick={() => setButtons((prev) => prev.filter((_, j) => j !== i))} aria-label={t('form.removeButton')}>
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ))}
              {buttons.length < 3 && (
                <Button variant="outline" size="sm" onClick={() => setButtons((prev) => [...prev, { label: '', url: '' }])}>
                  <Plus className="size-4" /> {t('form.addButton')}
                </Button>
              )}
            </div>
            <div className="flex items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
              <div>
                <p className="text-sm font-medium text-foreground">{t('form.autoSendDeal')}</p>
                <p className="text-xs text-muted-foreground">{t('form.autoSendDealHint')}</p>
              </div>
              <Switch checked={dealAutoSend} onCheckedChange={setDealAutoSend} aria-label={t('form.autoSendDeal')} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              {t('cancel')}
            </Button>
            <Button onClick={() => void handleCreate()} disabled={creating}>
              {creating && <Loader2 className="size-4 animate-spin" />}
              {t('create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
