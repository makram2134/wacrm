'use client';

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { MessageSquare, Package, Sparkles, Wallet } from 'lucide-react';

import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Skeleton } from '@/components/dashboard/skeleton';
import type { TvStats } from '@/lib/ops/tv-stats';

/** Auto-refresh interval for the big-screen view. */
export const TV_REFRESH_MS = 30_000;

/**
 * TV dashboard (/tv): big-screen view of today's orders, open
 * chats, revenue and AI-handled count. Large type, auto-refresh
 * via interval refetch. The page reads no sidebar state and
 * renders its own content — but it still lives inside the
 * dashboard layout, so a true kiosk/full-screen mode without
 * the sidebar chrome would need a layout change (out of scope
 * for this feature; the route works as-is on any big screen).
 *
 * NOTE: the dashboard navigation entry for /tv is not added
 * here — the shell/nav file is outside this feature's scope.
 */
export default function TvPage() {
  const t = useTranslations('OpsTv');
  const format = useFormatter();

  const [stats, setStats] = useState<TvStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/ops/tv');
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setStats(body);
        setLastUpdated(new Date());
        setFailed(false);
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, TV_REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    if (failed) toast.error(t('loadFailed'));
  }, [failed, t]);

  const cards = stats
    ? [
        {
          label: t('ordersToday'),
          value: format.number(stats.orders_today),
          icon: Package,
        },
        {
          label: t('revenueToday'),
          value: `Rs ${format.number(stats.revenue_today_rs)}`,
          icon: Wallet,
        },
        {
          label: t('openChats'),
          value: format.number(stats.open_chats),
          icon: MessageSquare,
        },
        {
          label: t('aiHandledToday'),
          // Plain digits, never a grouped/formatted number: the live
          // check showed a stray leading separator on this figure.
          value: String(stats.ai_handled_today),
          icon: Sparkles,
        },
      ]
    : [];

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-4xl font-bold">{t('title')}</h1>
        <p className="mt-1 text-lg text-muted-foreground">
          {t('description')}
        </p>
        {stats && (
          <p className="mt-1 text-lg text-muted-foreground">
            {t('dateLabel', {
              day: stats.date.day,
              month: stats.date.month,
              year: stats.date.year,
            })}
          </p>
        )}
      </div>

      {loading ? (
        <div className="grid gap-6 md:grid-cols-2">
          <Skeleton className="h-44 w-full" />
          <Skeleton className="h-44 w-full" />
          <Skeleton className="h-44 w-full" />
          <Skeleton className="h-44 w-full" />
        </div>
      ) : stats ? (
        <div className="grid gap-6 md:grid-cols-2">
          {cards.map((card) => (
            <Card key={card.label} className="p-2">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-2xl font-medium">
                  {card.label}
                </CardTitle>
                <card.icon className="h-8 w-8 text-[#00A884]" />
              </CardHeader>
              <CardContent>
                <div className="text-7xl font-bold tabular-nums">
                  {card.value}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <p className="text-lg text-muted-foreground">{t('loadFailed')}</p>
      )}

      <div className="space-y-1 text-base text-muted-foreground">
        <p>{t('aiHandledHint')}</p>
        <p>{t('autoRefreshNote')}</p>
        {lastUpdated && (
          <p>
            {t('lastUpdated', {
              time: format.dateTime(lastUpdated, {
                hour: 'numeric',
                minute: '2-digit',
                second: '2-digit',
              }),
            })}
          </p>
        )}
      </div>
    </div>
  );
}
