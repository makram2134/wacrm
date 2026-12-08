'use client';

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Skeleton } from '@/components/dashboard/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { AuditLogEntry } from '@/lib/ops/audit-log';

const PAGE_SIZE = 50;

/**
 * Audit log (/ops/audit-log): append-only record of who did
 * what (admin actions) with timestamps. Client component that
 * pages through GET /api/ops/audit-log with a `before` cursor.
 * Read-only — nothing here writes.
 */
export default function AuditLogPage() {
  const t = useTranslations('Ops.auditLog');
  const format = useFormatter();
  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  const load = useCallback(async (before?: string) => {
    const url = new URL('/api/ops/audit-log', window.location.origin);
    url.searchParams.set('limit', String(PAGE_SIZE));
    if (before) url.searchParams.set('before', before);
    const res = await fetch(url.toString());
    if (!res.ok) throw new Error(`audit log load failed: ${res.status}`);
    const body = (await res.json()) as { entries: AuditLogEntry[] };
    return body.entries;
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    load()
      .then((rows) => {
        if (cancelled) return;
        setEntries(rows);
        setHasMore(rows.length === PAGE_SIZE);
        setFailed(false);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('[ops audit-log] load failed:', err);
        setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [load]);

  const loadMore = useCallback(async () => {
    if (entries.length === 0) return;
    setLoadingMore(true);
    try {
      const rows = await load(entries[entries.length - 1].created_at);
      setEntries((prev) => [...prev, ...rows]);
      setHasMore(rows.length === PAGE_SIZE);
    } catch (err) {
      console.error('[ops audit-log] load more failed:', err);
      setFailed(true);
    } finally {
      setLoadingMore(false);
    }
  }, [entries, load]);

  const formatDetails = (details: Record<string, unknown>): string => {
    const keys = Object.keys(details);
    if (keys.length === 0) return '—';
    return keys.map((k) => `${k}: ${String(details[k])}`).join(', ');
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="space-y-2">
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
            </div>
          ) : failed && entries.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('loadFailed')}</p>
          ) : entries.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('none')}</p>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('time')}</TableHead>
                    <TableHead>{t('action')}</TableHead>
                    <TableHead>{t('actor')}</TableHead>
                    <TableHead>{t('entity')}</TableHead>
                    <TableHead>{t('details')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((entry) => (
                    <TableRow key={entry.id}>
                      <TableCell className="text-sm whitespace-nowrap">
                        {format.dateTime(new Date(entry.created_at), {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}
                      </TableCell>
                      <TableCell className="text-sm font-medium">
                        {entry.action}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm">
                        {entry.actor_id
                          ? entry.actor_id.slice(0, 8)
                          : t('system')}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm">
                        {entry.entity_type
                          ? `${entry.entity_type}${entry.entity_id ? ` · ${entry.entity_id.slice(0, 8)}` : ''}`
                          : '—'}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm">
                        {formatDetails(entry.details)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {hasMore && (
                <div className="mt-4">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={loadMore}
                    disabled={loadingMore}
                  >
                    {loadingMore ? t('loading') : t('loadMore')}
                  </Button>
                </div>
              )}
              {failed && (
                <p className="text-muted-foreground mt-4 text-sm">
                  {t('loadFailed')}
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
