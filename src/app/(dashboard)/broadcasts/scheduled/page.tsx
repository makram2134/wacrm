'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Loader2, Ban } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

interface ScheduledBroadcast {
  id: string;
  name: string;
  template_name: string;
  template_language: string;
  scheduled_at: string | null;
  status: string;
  total_recipients: number;
  created_at: string;
}

export default function ScheduledPage() {
  const t = useTranslations('Broadcasts.scheduled');
  const tStatus = useTranslations('Broadcasts.status');
  const [broadcasts, setBroadcasts] = useState<ScheduledBroadcast[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const fetchScheduled = useCallback(async () => {
    try {
      const res = await fetch('/api/marketing/scheduled');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      setBroadcasts(Array.isArray(body.broadcasts) ? body.broadcasts : []);
    } catch {
      setError(t('errorLoad'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchScheduled();
  }, [fetchScheduled]);

  async function handleCancel(id: string) {
    setCancellingId(id);
    try {
      const res = await fetch(`/api/marketing/scheduled/${id}/cancel`, {
        method: 'POST',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      toast.success(t('toastCancelled'));
      setBroadcasts((prev) => prev.filter((broadcast) => broadcast.id !== id));
    } catch (err) {
      toast.error(
        t('toastCancelFailed', {
          error: err instanceof Error ? err.message : '',
        })
      );
      // The row may have moved to `sending` since the list loaded —
      // refresh so the button state matches reality.
      await fetchScheduled();
    } finally {
      setCancellingId(null);
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-8">
      <div>
        <h1 className="text-foreground text-2xl font-bold">{t('title')}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{t('subtitle')}</p>
      </div>

      {loading ? (
        <Loader2 className="text-primary h-5 w-5 animate-spin" />
      ) : error ? (
        <p className="text-sm text-red-600">{error}</p>
      ) : broadcasts.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('noScheduledYet')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('table.name')}</TableHead>
              <TableHead>{t('table.template')}</TableHead>
              <TableHead>{t('table.scheduledAt')}</TableHead>
              <TableHead>{t('table.recipients')}</TableHead>
              <TableHead>{t('table.status')}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {broadcasts.map((broadcast) => (
              <TableRow key={broadcast.id}>
                <TableCell className="font-medium">{broadcast.name}</TableCell>
                <TableCell className="text-muted-foreground text-xs">
                  {broadcast.template_name}
                </TableCell>
                <TableCell className="text-muted-foreground text-xs">
                  {broadcast.scheduled_at
                    ? new Date(broadcast.scheduled_at).toLocaleString()
                    : '—'}
                </TableCell>
                <TableCell className="text-sm tabular-nums">
                  {broadcast.total_recipients}
                </TableCell>
                <TableCell className="text-xs">
                  {broadcast.status === 'scheduled'
                    ? tStatus('scheduled')
                    : broadcast.status === 'sending'
                      ? tStatus('sending')
                      : broadcast.status}
                </TableCell>
                <TableCell>
                  {broadcast.status === 'scheduled' ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={cancellingId === broadcast.id}
                      onClick={() => handleCancel(broadcast.id)}
                      className="border-border text-foreground"
                    >
                      {cancellingId === broadcast.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Ban className="h-4 w-4" />
                      )}
                      {t('cancel')}
                    </Button>
                  ) : (
                    <span className="text-muted-foreground text-xs">
                      {t('cannotCancelSending')}
                    </span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
