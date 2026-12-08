'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { ChartColumn } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Skeleton } from '@/components/dashboard/skeleton';
import type { ProfitReport } from '@/lib/data/profit';

/**
 * Profit report (/data/profit): revenue per service from
 * non-cancelled orders minus the MANUAL cost the admin enters
 * per service. There is no automatic cost source — costs are
 * typed in here, and services without a cost show no profit
 * (never a guessed zero) until one is entered.
 *
 * NOTE: the dashboard navigation entry for /data/profit is not
 * added here — the shell/nav file is outside this feature's scope.
 */
export default function ProfitPage() {
  const t = useTranslations('Data');
  const [report, setReport] = useState<ProfitReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [serviceName, setServiceName] = useState('');
  const [cost, setCost] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/data/profit');
      const body = await res.json().catch(() => ({}));
      if (res.ok) setReport(body);
      else toast.error(t('profitLoadFailed'));
    } catch {
      toast.error(t('profitLoadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const saveCost = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/data/profit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service_name: serviceName, cost_rs: cost }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body.error ?? t('profitSaveFailed'));
        return;
      }
      toast.success(t('profitSaved'));
      setServiceName('');
      setCost('');
      await load();
    } catch {
      toast.error(t('profitSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const formatRs = (value: number) => `Rs ${value.toLocaleString()}`;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <ChartColumn className="size-6" />
          {t('profitTitle')}
        </h1>
        <p className="text-muted-foreground">{t('profitDescription')}</p>
        <p className="mt-1 text-sm font-medium text-amber-600 dark:text-amber-400">
          {t('profitManualCostsNote')}
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t('profitSetCostTitle')}</CardTitle>
          <CardDescription>{t('profitSetCostDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-56 flex-1 space-y-1.5">
              <Label htmlFor="profit-service">{t('profitServiceLabel')}</Label>
              <Input
                id="profit-service"
                value={serviceName}
                onChange={(e) => setServiceName(e.target.value)}
                placeholder={t('profitServicePlaceholder')}
              />
            </div>
            <div className="w-40 space-y-1.5">
              <Label htmlFor="profit-cost">{t('profitCostLabel')}</Label>
              <Input
                id="profit-cost"
                type="number"
                min="0"
                step="any"
                value={cost}
                onChange={(e) => setCost(e.target.value)}
                placeholder="0"
              />
            </div>
            <Button
              onClick={saveCost}
              disabled={saving || !serviceName.trim() || cost === ''}
            >
              {t('save')}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('profitReportTitle')}</CardTitle>
          <CardDescription>{t('profitReportDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          {loading || !report ? (
            <div className="space-y-2">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          ) : report.services.length === 0 ? (
            <p className="text-muted-foreground">{t('profitNoOrders')}</p>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('profitService')}</TableHead>
                    <TableHead className="text-right">{t('profitOrders')}</TableHead>
                    <TableHead className="text-right">{t('profitRevenue')}</TableHead>
                    <TableHead className="text-right">{t('profitCostPerOrder')}</TableHead>
                    <TableHead className="text-right">{t('profitTotalCost')}</TableHead>
                    <TableHead className="text-right">{t('profitProfit')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.services.map((service) => (
                    <TableRow key={service.service_name}>
                      <TableCell className="font-medium">
                        {service.service_name}
                      </TableCell>
                      <TableCell className="text-right">{service.orders}</TableCell>
                      <TableCell className="text-right">
                        {formatRs(service.revenue_rs)}
                      </TableCell>
                      <TableCell className="text-right">
                        {service.cost_per_order_rs === null
                          ? t('profitNoCost')
                          : formatRs(service.cost_per_order_rs)}
                      </TableCell>
                      <TableCell className="text-right">
                        {service.total_cost_rs === null
                          ? t('profitNoCost')
                          : formatRs(service.total_cost_rs)}
                      </TableCell>
                      <TableCell className="text-right">
                        {service.profit_rs === null
                          ? t('profitNoCost')
                          : formatRs(service.profit_rs)}
                      </TableCell>
                    </TableRow>
                  ))}
                  <TableRow className="font-bold">
                    <TableCell>{t('profitTotal')}</TableCell>
                    <TableCell className="text-right">
                      {report.totals.orders}
                    </TableCell>
                    <TableCell className="text-right">
                      {formatRs(report.totals.revenue_rs)}
                    </TableCell>
                    <TableCell className="text-right">—</TableCell>
                    <TableCell className="text-right">
                      {formatRs(report.totals.total_cost_rs)}
                    </TableCell>
                    <TableCell className="text-right">
                      {formatRs(report.totals.profit_rs)}
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
              {report.totals.services_missing_cost.length > 0 && (
                <p className="mt-3 text-sm text-muted-foreground">
                  {t('profitMissingCosts', {
                    services: report.totals.services_missing_cost.join(', '),
                  })}
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
