'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import type { SlaSummary } from '@/lib/ops/sla';
import { Skeleton } from './skeleton';

/**
 * First-response SLA breaches (Phase 6, feature 3). Self-loading
 * Client Component following the DelayAlertsCard pattern —
 * presenter only, in-app only, no WhatsApp, no cron.
 *
 * Lists open chats whose first response missed the account's
 * target (default 60 minutes). Wired into the dashboard page
 * by the coordinator; this file only renders.
 */
export function SlaCard() {
  const t = useTranslations('Dashboard.sla');
  const format = useFormatter();
  const [summary, setSummary] = useState<SlaSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/ops/sla')
      .then((res) => (res.ok ? (res.json() as Promise<SlaSummary>) : null))
      .then((body) => {
        if (!cancelled && body) setSummary(body);
        else if (!cancelled) setFailed(true);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('[dashboard] sla failed:', err);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>
          {summary ? (
            t('description', { minutes: summary.target_minutes })
          ) : (
            <Skeleton className="h-4 w-64" />
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {failed && !summary ? (
          <div className="flex flex-col items-start gap-2 py-2">
            <p className="text-muted-foreground text-sm">{t('loadFailed')}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFailed(false);
                setAttempt((n) => n + 1);
              }}
            >
              {t('retry')}
            </Button>
          </div>
        ) : !summary ? (
          <div className="space-y-2">
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-4 w-full" />
          </div>
        ) : summary.breaches.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('none')}</p>
        ) : (
          <div className="space-y-3">
            <p className="text-foreground text-2xl leading-none font-semibold tracking-tight tabular-nums">
              {format.number(summary.breaches.length)}
            </p>
            <ul className="space-y-2">
              {summary.breaches.slice(0, 5).map((breach) => (
                <li
                  key={breach.conversation_id}
                  className="flex flex-wrap items-center justify-between gap-2 text-sm"
                >
                  <span className="text-foreground min-w-0 font-medium">
                    {breach.contact_name ?? t('unknownContact')}
                  </span>
                  <span className="shrink-0 text-amber-600 dark:text-amber-400">
                    {breach.state === 'waiting'
                      ? t('waitingMinutes', { minutes: breach.waited_minutes })
                      : t('answeredLateMinutes', {
                          minutes: breach.waited_minutes,
                        })}
                  </span>
                </li>
              ))}
            </ul>
            <Link
              href="/inbox"
              className="text-primary inline-block text-sm font-medium hover:underline"
            >
              {t('viewInbox')}
            </Link>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
