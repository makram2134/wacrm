'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import type { DelayAlertSummary } from '@/lib/experience/delay-alerts'
import { Skeleton } from './skeleton'

/**
 * Overdue-order alerts (Phase 4, feature 7). Self-loading Client
 * Component following the SalesCoachCard pattern — in-app only,
 * no WhatsApp, no cron.
 *
 * Lists open orders past their expected delivery time
 * (created_at + the account's order_delay_hours threshold,
 * default 48h). Hides its list when there is nothing overdue.
 */
export function DelayAlertsCard() {
  const t = useTranslations('Dashboard.delayAlerts')
  const format = useFormatter()
  const [summary, setSummary] = useState<DelayAlertSummary | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetch('/api/experience/delay-alerts')
      .then((res) =>
        res.ok ? (res.json() as Promise<DelayAlertSummary>) : null
      )
      .then((body) => {
        if (!cancelled && body) setSummary(body)
        else if (!cancelled) setFailed(true)
      })
      .catch((err) => {
        if (cancelled) return
        console.error('[dashboard] delay alerts failed:', err)
        setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>
          {summary ? (
            t('description', { hours: summary.threshold_hours })
          ) : (
            <Skeleton className="h-4 w-64" />
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {failed && !summary ? (
          <div className="flex flex-col items-start gap-2 py-2">
            <p className="text-sm text-muted-foreground">{t('loadFailed')}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFailed(false)
                setAttempt((n) => n + 1)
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
        ) : summary.overdue.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('none')}</p>
        ) : (
          <div className="space-y-3">
            <p className="text-2xl leading-none font-semibold tracking-tight text-foreground tabular-nums">
              {format.number(summary.overdue.length)}
            </p>
            <ul className="space-y-2">
              {summary.overdue.slice(0, 5).map(({ order, overdue_hours }) => (
                <li
                  key={order.id}
                  className="flex flex-wrap items-center justify-between gap-2 text-sm"
                >
                  <span className="min-w-0 font-medium text-foreground">
                    {order.service_name}
                  </span>
                  <span className="shrink-0 text-amber-600 dark:text-amber-400">
                    {t('overdueHours', { hours: overdue_hours })}
                  </span>
                </li>
              ))}
            </ul>
            <Link
              href="/orders"
              className="inline-block text-sm font-medium text-primary hover:underline"
            >
              {t('viewOrders')}
            </Link>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
