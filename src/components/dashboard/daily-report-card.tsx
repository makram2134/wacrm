'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { formatCurrency } from '@/lib/currency'
import {
  loadDailyReport,
  REPORT_TIME_ZONE,
  type DailyReport,
} from '@/lib/dashboard/daily-report'
import { createClient } from '@/lib/supabase/client'
import { Skeleton } from './skeleton'

/**
 * Yesterday's report card (feature 8). Self-loading Client Component
 * with an inline loading state, following the dashboard's existing
 * client-side fetching pattern (see the Next.js client-side
 * data-fetching guide: inline loading states for data that is read
 * once after hydration).
 *
 * Shows the previous Asia/Karachi calendar day. The orders total is
 * formatted as PKR because `orders.total_rs` is rupees by schema
 * (migration 069) — it is not converted into the account's display
 * currency. See src/lib/dashboard/daily-report.ts for the exact
 * definition of each stat.
 */
export function DailyReportCard() {
  const t = useTranslations('Dashboard.dailyReport')
  const format = useFormatter()
  const [report, setReport] = useState<DailyReport | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  // Load once on mount and again whenever a retry is requested. State
  // is only set from the promise callbacks, never synchronously in the
  // effect body.
  useEffect(() => {
    let cancelled = false
    loadDailyReport(createClient())
      .then((data) => {
        if (!cancelled) setReport(data)
      })
      .catch((err) => {
        if (cancelled) return
        console.error('[dashboard] daily report failed:', err)
        setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  const dateLabel = report
    ? format.dateTime(new Date(report.windowStart), {
        timeZone: REPORT_TIME_ZONE,
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    : null

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>
          {dateLabel ? t('description', { date: dateLabel }) : <Skeleton className="h-4 w-64" />}
        </CardDescription>
        <CardAction>
          <Link href="/inbox" className="text-sm font-medium text-primary hover:underline">
            {t('viewInbox')}
          </Link>
        </CardAction>
      </CardHeader>
      <CardContent>
        {failed && !report ? (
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
        ) : !report ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-7 w-16" />
                <Skeleton className="h-3 w-40" />
              </div>
            ))}
          </div>
        ) : (
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <dt className="text-xs font-medium text-muted-foreground">{t('newLeads')}</dt>
              <dd className="mt-1 text-2xl leading-none font-semibold tracking-tight text-foreground tabular-nums">
                {format.number(report.newLeads)}
              </dd>
              <dd className="mt-1.5 text-xs text-muted-foreground">{t('newLeadsHint')}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted-foreground">{t('orders')}</dt>
              <dd className="mt-1 text-2xl leading-none font-semibold tracking-tight text-foreground tabular-nums">
                {format.number(report.ordersPlaced)}
                <span className="ml-2 text-sm font-medium text-muted-foreground">
                  {t('ordersTotal', { total: formatCurrency(report.ordersTotalRs, 'PKR') })}
                </span>
              </dd>
              <dd className="mt-1.5 text-xs text-muted-foreground">
                {t('ordersHint')}{' '}
                <Link href="/orders" className="font-medium text-primary hover:underline">
                  {t('viewOrders')}
                </Link>
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted-foreground">{t('unreplied')}</dt>
              <dd className="mt-1 text-2xl leading-none font-semibold tracking-tight text-foreground tabular-nums">
                {format.number(report.unreplied)}
              </dd>
              <dd className="mt-1.5 text-xs text-muted-foreground">{t('unrepliedHint')}</dd>
            </div>
          </dl>
        )}
      </CardContent>
    </Card>
  )
}
