'use client'

import { useEffect, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { formatCurrency } from '@/lib/currency'
import { REPORT_TIME_ZONE } from '@/lib/dashboard/daily-report'
import type { SalesCoach } from '@/lib/marketing/sales-coach'
import { Skeleton } from './skeleton'

interface SalesCoachResponse extends SalesCoach {
  windowStart: string
  windowEnd: string
}

/**
 * Yesterday's sales coach (feature 15). Self-loading Client
 * Component with an inline loading state, following the
 * DailyReportCard pattern — in-app only, no WhatsApp, no cron.
 *
 * Shows the previous Asia/Karachi calendar day. The tip is a
 * one-line rule-derived suggestion from yesterday's data (see
 * src/lib/marketing/sales-coach.ts), not an LLM reply.
 */
export function SalesCoachCard() {
  const t = useTranslations('Dashboard.salesCoach')
  const format = useFormatter()
  const [coach, setCoach] = useState<SalesCoachResponse | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetch('/api/marketing/sales-coach')
      .then((res) => (res.ok ? (res.json() as Promise<SalesCoachResponse>) : null))
      .then((body) => {
        if (!cancelled && body) setCoach(body)
        else if (!cancelled) setFailed(true)
      })
      .catch((err) => {
        if (cancelled) return
        console.error('[dashboard] sales coach failed:', err)
        setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  const dateLabel = coach
    ? format.dateTime(new Date(coach.windowStart), {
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
      </CardHeader>
      <CardContent>
        {failed && !coach ? (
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
        ) : !coach ? (
          <div className="space-y-2">
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : (
          <div className="space-y-3">
            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <dt className="text-xs font-medium text-muted-foreground">{t('soldYesterday')}</dt>
                <dd className="mt-1 text-2xl leading-none font-semibold tracking-tight text-foreground tabular-nums">
                  {format.number(coach.soldYesterday)}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-muted-foreground">{t('revenueYesterday')}</dt>
                <dd className="mt-1 text-2xl leading-none font-semibold tracking-tight text-foreground tabular-nums">
                  {formatCurrency(coach.revenueYesterdayRs, 'PKR')}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-muted-foreground">{t('mostAsked')}</dt>
                <dd className="mt-1 text-sm leading-snug font-medium text-foreground">
                  {coach.mostAskedService ?? t('mostAskedNone')}
                </dd>
              </div>
            </dl>
            {coach.followUpNames.length > 0 && (
              <p className="text-sm text-muted-foreground">
                {t('followUpsDue', { names: coach.followUpNames.join(', ') })}
              </p>
            )}
            <p className="text-sm text-foreground">{coach.tip}</p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
