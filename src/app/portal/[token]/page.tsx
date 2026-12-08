'use client'

// ============================================================
// /portal/[token] — PUBLIC customer portal page (no login).
//
// The link carries the token; the page fetches the contact's
// own orders from /api/experience/portal/[token] and renders
// them read-only. A bad or expired token shows the same
// friendly "invalid or expired" state — no login prompt, no
// redirect, and no other customer's data.
// ============================================================

import { useEffect, useState } from 'react'
import { useParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Loader2, Package, ShoppingBag } from 'lucide-react'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'

interface PortalOrder {
  id: string
  service_name: string
  service_category: string | null
  quantity: number
  unit_price_rs: number
  total_rs: number
  discount_rs: number
  status: 'order_placed' | 'payment_done' | 'delivered' | 'cancelled'
  created_at: string
}

interface PortalData {
  contact: { name: string | null; phone: string }
  orders: PortalOrder[]
}

export default function PortalPage() {
  const params = useParams<{ token: string }>()
  const token = params?.token
  const t = useTranslations('PortalPage')

  const [data, setData] = useState<PortalData | null>(null)
  const [state, setState] = useState<'loading' | 'notFound' | 'ready'>(
    'loading',
  )

  useEffect(() => {
    if (!token) {
      setState('notFound')
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch(
          `/api/experience/portal/${encodeURIComponent(token)}`,
        )
        if (!res.ok) throw new Error(`portal fetch failed (${res.status})`)
        const body = (await res.json()) as PortalData
        if (cancelled) return
        setData(body)
        setState('ready')
      } catch {
        if (!cancelled) setState('notFound')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [token])

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-6 p-4 lg:p-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold text-foreground">
          <ShoppingBag className="h-6 w-6" />
          {t('title')}
        </h1>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      {state === 'loading' && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('loading')}
        </p>
      )}

      {state === 'notFound' && (
        <Card>
          <CardHeader>
            <CardTitle>{t('notFound')}</CardTitle>
            <CardDescription>{t('notFoundHint')}</CardDescription>
          </CardHeader>
        </Card>
      )}

      {state === 'ready' && data && (
        <>
          <p className="text-sm text-foreground">
            {data.contact.name ?? data.contact.phone}
          </p>

          {data.orders.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('empty')}</p>
          )}

          <ul className="flex flex-col gap-3">
            {data.orders.map((order) => (
              <li key={order.id}>
                <Card>
                  <CardContent className="flex flex-col gap-1 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2 font-medium text-foreground">
                        <Package className="h-4 w-4 text-muted-foreground" />
                        {order.service_name}
                      </span>
                      <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                        {t(`status.${order.status}`)}
                      </span>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {t('quantity', { count: order.quantity })} ·{' '}
                      {t('total', { amount: `Rs ${order.total_rs}` })}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('orderedOn', {
                        date: new Date(order.created_at).toLocaleDateString(),
                      })}
                    </p>
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
