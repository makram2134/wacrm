// ============================================================
// Deal detail — AI review + approve (Feature 8).
//
// "Send to AI" runs the analysis; the ranked list is shown for
// review: included customers (with score + reasons, checkboxes
// to deselect) and excluded customers (with the reason they were
// left out). "Approve & Send" sends only the checked customers
// via the approved template. Nothing is sent before approval
// unless auto-send was explicitly enabled for this deal AND the
// account.
// ============================================================

'use client';

import { use, useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useTranslations } from 'next-intl';
import { Bot, Loader2, Send, Sparkles } from 'lucide-react';

interface DealDetail {
  id: string;
  title: string;
  description: string;
  service_name: string;
  service_category: string;
  price_rs: number | null;
  template_name: string;
  status: string;
}

interface Distribution {
  id: string;
  status: string;
  ai_applied: boolean;
  ai_error: string | null;
  included_count: number;
  excluded_count: number;
  broadcast_id: string | null;
  created_at: string;
}

interface RecipientRow {
  id: string;
  distribution_id: string;
  contact_id: string;
  relevance_score: number;
  reasons: string[];
  status: string;
  exclusion_reason: string | null;
  contact: { id: string; name: string | null; phone: string | null } | null;
}

export default function DealDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useTranslations('Deals.detail');
  const [deal, setDeal] = useState<DealDetail | null>(null);
  const [distributions, setDistributions] = useState<Distribution[]>([]);
  const [recipients, setRecipients] = useState<RecipientRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [sending, setSending] = useState(false);
  const [approved, setApproved] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/deals/${id}`);
      const data = (await res.json().catch(() => null)) as {
        deal?: DealDetail;
        distributions?: Distribution[];
        recipients?: RecipientRow[];
      } | null;
      if (!res.ok || !data?.deal) {
        toast.error(t('errorLoad'));
        return;
      }
      setDeal(data.deal);
      setDistributions(data.distributions ?? []);
      setRecipients(data.recipients ?? []);
      const latest = (data.distributions ?? [])[0];
      if (latest) {
        setApproved(
          new Set(
            (data.recipients ?? [])
              .filter((r) => r.distribution_id === latest.id && r.status === 'approved_pending')
              .map((r) => r.contact_id),
          ),
        );
      }
    } catch {
      toast.error(t('errorLoad'));
    } finally {
      setLoading(false);
    }
  }, [id, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const latest = distributions[0] ?? null;
  const latestRecipients = latest ? recipients.filter((r) => r.distribution_id === latest.id) : [];
  const included = latestRecipients.filter((r) => r.status === 'approved_pending' || r.status === 'sent');
  const excluded = latestRecipients.filter((r) => r.status === 'excluded');

  async function handleAnalyze() {
    setAnalyzing(true);
    try {
      const res = await fetch(`/api/deals/${id}/analyze`, { method: 'POST' });
      const data = (await res.json().catch(() => null)) as {
        error?: string;
        included?: number;
        excluded?: number;
        aiApplied?: boolean;
        aiError?: string | null;
        autoSent?: boolean;
      } | null;
      if (!res.ok) {
        toast.error(data?.error ?? t('errorAnalyze'));
        return;
      }
      toast.success(
        t('toastAnalyzed', {
          included: data?.included ?? 0,
          excluded: data?.excluded ?? 0,
          ai: data?.aiApplied ? t('aiApplied') : t('aiFallback'),
        }),
      );
      if (data?.autoSent) toast.info(t('toastAutoSent'));
      if (data?.aiError) toast.info(data.aiError);
      await load();
    } catch {
      toast.error(t('errorAnalyze'));
    } finally {
      setAnalyzing(false);
    }
  }

  async function handleApprove() {
    if (!latest) return;
    if (approved.size === 0) {
      toast.error(t('errorNothingApproved'));
      return;
    }
    setSending(true);
    try {
      const res = await fetch(`/api/deals/${id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ distribution_id: latest.id, contact_ids: [...approved] }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string; sent?: number } | null;
      if (!res.ok) {
        toast.error(data?.error ?? t('errorSend'));
        return;
      }
      toast.success(t('toastSent', { sent: data?.sent ?? approved.size }));
      await load();
    } catch {
      toast.error(t('errorSend'));
    } finally {
      setSending(false);
    }
  }

  function toggleApprove(contactId: string) {
    setApproved((prev) => {
      const next = new Set(prev);
      if (next.has(contactId)) next.delete(contactId);
      else next.add(contactId);
      return next;
    });
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center p-6">
        <Loader2 className="size-6 animate-spin text-primary" />
      </div>
    );
  }
  if (!deal) {
    return <p className="p-6 text-sm text-muted-foreground">{t('notFound')}</p>;
  }

  const sentAlready = latest?.status === 'sending' || latest?.status === 'sent';

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-semibold text-foreground">{deal.title}</h1>
        <p className="mt-1 whitespace-pre-wrap text-sm text-muted-foreground">{deal.description}</p>
        <p className="mt-2 text-sm text-foreground">
          {deal.service_name}
          {deal.price_rs !== null ? ` — Rs ${deal.price_rs}` : ''} · {t('template')}: {deal.template_name} ·{' '}
          {t('status')}: {deal.status}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => void handleAnalyze()} disabled={analyzing}>
          {analyzing ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
          {t('sendToAi')}
        </Button>
        {latest && (
          <p className="text-sm text-muted-foreground">
            {t('latestRun', {
              included: latest.included_count,
              excluded: latest.excluded_count,
              ai: latest.ai_applied ? t('aiApplied') : t('aiFallback'),
            })}
            {latest.ai_error ? ` — ${latest.ai_error}` : ''}
          </p>
        )}
      </div>

      {latest && (
        <>
          <div>
            <h2 className="mb-2 flex items-center gap-2 text-lg font-semibold text-foreground">
              <Bot className="size-5" /> {t('includedTitle', { count: included.length })}
            </h2>
            {included.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('noIncluded')}</p>
            ) : (
              <div className="overflow-hidden rounded-lg border border-border">
                <Table>
                  <TableHeader>
                    <TableRow className="border-border hover:bg-transparent">
                      <TableHead className="w-10">
                        <Checkbox
                          checked={included.length > 0 && included.every((r) => approved.has(r.contact_id))}
                          onCheckedChange={(v) =>
                            setApproved(
                              v
                                ? new Set(included.map((r) => r.contact_id))
                                : new Set(),
                            )
                          }
                          disabled={sentAlready}
                          aria-label={t('selectAll')}
                        />
                      </TableHead>
                      <TableHead className="text-muted-foreground">{t('columns.customer')}</TableHead>
                      <TableHead className="text-muted-foreground">{t('columns.score')}</TableHead>
                      <TableHead className="text-muted-foreground">{t('columns.why')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {included.map((r) => (
                      <TableRow key={r.id} className="border-border">
                        <TableCell>
                          <Checkbox
                            checked={approved.has(r.contact_id)}
                            onCheckedChange={() => toggleApprove(r.contact_id)}
                            disabled={sentAlready || r.status === 'sent'}
                            aria-label={r.contact?.name ?? r.contact_id}
                          />
                        </TableCell>
                        <TableCell>
                          <p className="font-medium text-foreground">{r.contact?.name ?? '—'}</p>
                          <p className="text-xs text-muted-foreground">{r.contact?.phone ?? ''}</p>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{r.relevance_score}</TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {(r.reasons ?? []).join(' ')}
                          {r.status === 'sent' ? ` (${t('alreadySent')})` : ''}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {!sentAlready && included.length > 0 && (
              <div className="mt-3">
                <Button onClick={() => void handleApprove()} disabled={sending || approved.size === 0}>
                  {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                  {t('approveAndSend', { count: approved.size })}
                </Button>
              </div>
            )}
          </div>

          <div>
            <h2 className="mb-2 text-lg font-semibold text-foreground">
              {t('excludedTitle', { count: excluded.length })}
            </h2>
            {excluded.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('noExcluded')}</p>
            ) : (
              <div className="overflow-hidden rounded-lg border border-border">
                <Table>
                  <TableHeader>
                    <TableRow className="border-border hover:bg-transparent">
                      <TableHead className="text-muted-foreground">{t('columns.customer')}</TableHead>
                      <TableHead className="text-muted-foreground">{t('columns.whyNot')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {excluded.map((r) => (
                      <TableRow key={r.id} className="border-border">
                        <TableCell>
                          <p className="font-medium text-foreground">{r.contact?.name ?? '—'}</p>
                          <p className="text-xs text-muted-foreground">{r.contact?.phone ?? ''}</p>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {r.exclusion_reason ?? '—'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
