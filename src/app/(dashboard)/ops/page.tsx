/**
 * Ops hub (Phase 6, coordinator wiring) — links to the Phase 6
 * ops pages plus the webhook test-send form (the test-send API
 * had no page home until now).
 */
'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { OPS_OUTBOUND_EVENTS } from '@/lib/ops/outbound-events';

interface EndpointRow {
  id: string;
  url: string;
  events: string[];
  is_active: boolean;
}

export default function OpsHubPage() {
  const t = useTranslations('Ops.hub');
  const [endpoints, setEndpoints] = useState<EndpointRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [endpointId, setEndpointId] = useState('');
  const [event, setEvent] = useState<string>(OPS_OUTBOUND_EVENTS[0]);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = await fetch('/api/ops/webhooks');
      if (!res.ok) {
        setLoadFailed(true);
        return;
      }
      const json = await res.json().catch(() => ({}));
      const rows = Array.isArray(json.endpoints) ? json.endpoints : [];
      setEndpoints(rows);
      if (rows.length > 0) setEndpointId(rows[0].id);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function sendTest() {
    if (!endpointId) return;
    setSending(true);
    setResult(null);
    try {
      const res = await fetch('/api/ops/webhooks/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint_id: endpointId, event }),
      });
      const json = await res.json().catch(() => ({}));
      setResult(
        res.ok
          ? t('testOk')
          : `${t('testFailed')} ${json.error ?? ''}`.trim()
      );
    } catch {
      setResult(t('testFailed'));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t('title')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('description')}
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Link href="/ops/audit-log">
          <Card className="h-full hover:bg-muted/50">
            <CardHeader>
              <CardTitle>{t('auditLog')}</CardTitle>
              <CardDescription>{t('auditLogDesc')}</CardDescription>
            </CardHeader>
          </Card>
        </Link>
        <Link href="/ops/affiliates">
          <Card className="h-full hover:bg-muted/50">
            <CardHeader>
              <CardTitle>{t('affiliates')}</CardTitle>
              <CardDescription>{t('affiliatesDesc')}</CardDescription>
            </CardHeader>
          </Card>
        </Link>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t('webhooks')}</CardTitle>
          <CardDescription>{t('webhooksDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading ? null : loadFailed ? (
            <p className="text-sm text-muted-foreground">{t('loadFailed')}</p>
          ) : endpoints.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t('noEndpoints')}
            </p>
          ) : (
            <>
              <p className="text-sm font-medium">{t('testSend')}</p>
              <p className="text-sm text-muted-foreground">
                {t('testSendDesc')}
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="ops-test-endpoint"
                    className="text-sm font-medium"
                  >
                    {t('endpoint')}
                  </label>
                  <select
                    id="ops-test-endpoint"
                    className="w-full rounded-md border px-3 py-2 text-sm"
                    value={endpointId}
                    onChange={(e) => setEndpointId(e.target.value)}
                  >
                    {endpoints.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.url}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="ops-test-event"
                    className="text-sm font-medium"
                  >
                    {t('event')}
                  </label>
                  <select
                    id="ops-test-event"
                    className="w-full rounded-md border px-3 py-2 text-sm"
                    value={event}
                    onChange={(e) => setEvent(e.target.value)}
                  >
                    {OPS_OUTBOUND_EVENTS.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <Button
                onClick={() => void sendTest()}
                disabled={sending || !endpointId}
              >
                {t('send')}
              </Button>
              {result && (
                <p className="text-sm text-muted-foreground">{result}</p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
