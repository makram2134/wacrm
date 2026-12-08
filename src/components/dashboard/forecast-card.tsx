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
import type { DemandForecast } from '@/lib/marketing/forecast'
import { Skeleton } from './skeleton'

/**
 * Seasonal demand forecast (feature 13). Self-loading Client
 * Component with an inline loading state, following the
 * DailyReportCard pattern — in-app only, no WhatsApp, no cron.
 *
 * The numbers are estimates from past order history, never a
 * guarantee — the disclaimer is always shown, and festival dates
 * are labelled approximate (see src/lib/marketing/forecast.ts).
 */
export function ForecastCard() {
  const t = useTranslations('Dashboard.forecast')
  const format = useFormatter()
  const [forecast, setForecast] = useState<DemandForecast | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetch('/api/marketing/forecast')
      .then((res) => (res.ok ? (res.json() as Promise<DemandForecast>) : null))
      .then((body) => {
        if (!cancelled && body) setForecast(body)
        else if (!cancelled) setFailed(true)
      })
      .catch((err) => {
        if (cancelled) return
        console.error('[dashboard] forecast failed:', err)
        setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  const festivalLabel = forecast?.nextFestival?.date
    ? format.dateTime(new Date(`${forecast.nextFestival.date}T00:00:00Z`), {
        timeZone: 'UTC',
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
          {forecast && festivalLabel
            ? t('description', { festival: forecast.nextFestival.name, date: festivalLabel })
            : !forecast && !failed
              ? <Skeleton className="h-4 w-64" />
              : t('descriptionEmpty')}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {failed && !forecast ? (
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
        ) : !forecast ? (
          <div className="space-y-2">
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : forecast.services.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('noHistory')}</p>
        ) : (
          <div className="space-y-3">
            <ul className="space-y-3">
              {forecast.services.map((service) => (
                <li key={service.service} className="space-y-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-sm font-medium text-foreground">{service.service}</span>
                    <span
                      className={
                        service.expectedUpliftPct > 0
                          ? 'text-sm font-semibold text-foreground tabular-nums'
                          : 'text-sm font-medium text-muted-foreground tabular-nums'
                      }
                    >
                      {service.expectedUpliftPct > 0 ? '+' : ''}
                      {format.number(service.expectedUpliftPct)}%
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('serviceDetail', {
                      baseline: format.number(service.baselineMonthly),
                      preFestival: format.number(service.preFestivalOrders),
                    })}
                  </p>
                  <p className="text-xs text-muted-foreground">{service.note}</p>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">{t('disclaimer')}</p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
