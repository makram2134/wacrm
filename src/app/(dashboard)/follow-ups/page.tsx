'use client';

import { useEffect, useState, useCallback } from 'react';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Loader2, Send, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

/**
 * Follow-ups list — pending / queued / sent reminders.
 *
 * Reads `follow_ups` directly through the RLS-scoped browser client
 * (same pattern as the Broadcasts page); Send now / Cancel go
 * through POST /api/follow-ups/[id]/send and .../cancel.
 *
 * Send now only works while the 24h customer-service window is
 * open — the API returns a clear 400 outside it and the row stays
 * queued. A queued row is the normal outcome until the owner
 * approves a follow-up template (only hello_world is approved and
 * it is useless as a reminder).
 */

interface FollowUpListRow {
  id: string;
  service_name: string | null;
  scheduled_for: string;
  status: string;
  sent_at: string | null;
  created_at: string;
  contacts: { name: string | null; phone: string | null } | null;
}

const STATUS_FILTERS = ['all', 'pending', 'queued', 'sent', 'skipped', 'cancelled'] as const;

export default function FollowUpsPage() {
  const t = useTranslations('FollowUps.page');
  const tStatus = useTranslations('FollowUps.status');
  const [rows, setRows] = useState<FollowUpListRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<(typeof STATUS_FILTERS)[number]>('all');
  const [busyId, setBusyId] = useState<string | null>(null);

  const fetchFollowUps = useCallback(async () => {
    try {
      const supabase = createClient();
      let query = supabase
        .from('follow_ups')
        .select('id, service_name, scheduled_for, status, sent_at, created_at, contacts(name, phone)')
        .order('scheduled_for', { ascending: false })
        .limit(200);
      if (filter !== 'all') query = query.eq('status', filter);
      const { data, error: fetchError } = await query;
      if (fetchError) throw fetchError;
      setRows((data ?? []) as unknown as FollowUpListRow[]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [filter, t]);

  useEffect(() => {
    setLoading(true);
    fetchFollowUps();
  }, [fetchFollowUps]);

  async function act(id: string, action: 'send' | 'cancel') {
    setBusyId(id);
    try {
      const res = await fetch(`/api/follow-ups/${id}/${action}`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? t(action === 'send' ? 'sendFailed' : 'cancelFailed'));
      toast.success(t(action === 'send' ? 'sentToast' : 'cancelledToast'));
      await fetchFollowUps();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t(action === 'send' ? 'sendFailed' : 'cancelFailed'));
    } finally {
      setBusyId(null);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 p-6 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t('loading')}
      </div>
    );
  }

  return (
    <div className="space-y-4 p-6">
      <div>
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-muted-foreground">{t('description')}</p>
      </div>

      <div className="flex flex-wrap gap-2">
        {STATUS_FILTERS.map((s) => (
          <Button
            key={s}
            variant={filter === s ? 'default' : 'outline'}
            size="sm"
            onClick={() => setFilter(s)}
          >
            {s === 'all' ? t('filterAll') : tStatus(s)}
          </Button>
        ))}
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('contact')}</TableHead>
              <TableHead>{t('service')}</TableHead>
              <TableHead>{t('status')}</TableHead>
              <TableHead>{t('scheduled')}</TableHead>
              <TableHead>{t('sentAt')}</TableHead>
              <TableHead>{t('actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell>{row.contacts?.name ?? row.contacts?.phone ?? '—'}</TableCell>
                <TableCell>{row.service_name ?? '—'}</TableCell>
                <TableCell>{tStatus(row.status)}</TableCell>
                <TableCell>{new Date(row.scheduled_for).toLocaleString()}</TableCell>
                <TableCell>{row.sent_at ? new Date(row.sent_at).toLocaleString() : '—'}</TableCell>
                <TableCell>
                  <div className="flex gap-2">
                    {row.status === 'queued' && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === row.id}
                        onClick={() => act(row.id, 'send')}
                      >
                        <Send className="mr-1 h-3 w-3" />
                        {t('sendNow')}
                      </Button>
                    )}
                    {(row.status === 'pending' || row.status === 'queued') && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyId === row.id}
                        onClick={() => act(row.id, 'cancel')}
                      >
                        <X className="mr-1 h-3 w-3" />
                        {t('cancel')}
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
