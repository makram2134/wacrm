'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { AgentPerformance } from '@/lib/team/performance';
import { Skeleton } from './skeleton';

/**
 * Agent performance (Phase 5, feature 4). Self-loading Client
 * Component following the DelayAlertsCard pattern — in-app only.
 *
 * Shows the top agents by replies sent in the last 30 days, with
 * orders created and average first-response time. Full table lives
 * on the Team hub (/team).
 */
export function AgentPerformanceCard() {
  const t = useTranslations('Dashboard.agentPerformance');
  const format = useFormatter();
  const [agents, setAgents] = useState<AgentPerformance[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/team/performance?days=30')
      .then((res) =>
        res.ok ? (res.json() as Promise<{ agents: AgentPerformance[] }>) : null
      )
      .then((body) => {
        if (!cancelled && body) setAgents(body.agents ?? []);
        else if (!cancelled) setFailed(true);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('[dashboard] agent performance failed:', err);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const top = (agents ?? [])
    .filter((a) => a.replies_sent > 0 || a.orders_created > 0)
    .sort((a, b) => b.replies_sent - a.replies_sent)
    .slice(0, 5);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>{t('description')}</CardDescription>
        <CardAction>
          <Link
            href="/team"
            className="text-primary text-sm font-medium hover:underline"
          >
            {t('viewTeam')}
          </Link>
        </CardAction>
      </CardHeader>
      <CardContent>
        {failed && !agents ? (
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
        ) : !agents ? (
          <div className="space-y-2">
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-4 w-full" />
          </div>
        ) : top.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('none')}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('member')}</TableHead>
                <TableHead className="text-right">{t('replies')}</TableHead>
                <TableHead className="text-right">{t('orders')}</TableHead>
                <TableHead className="text-right">
                  {t('avgFirstResponse')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {top.map((agent) => (
                <TableRow key={agent.user_id}>
                  <TableCell className="font-medium">
                    {agent.full_name ?? agent.user_id}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {format.number(agent.replies_sent)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {format.number(agent.orders_created)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {agent.avg_first_response_minutes === null
                      ? '—'
                      : t('minutes', {
                          count: Math.round(agent.avg_first_response_minutes),
                        })}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
