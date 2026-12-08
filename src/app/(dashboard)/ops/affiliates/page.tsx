'use client';

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Copy, Link2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Card,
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
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/dashboard/skeleton';
import type { AffiliateSummary } from '@/lib/ops/affiliates';

/**
 * Reseller / affiliate panel (/ops/affiliates): every referrer
 * (an affiliate IS a Phase 1 referrer — no separate affiliates
 * table) with their referral code + share link, referred
 * customers, and those customers' orders / revenue.
 *
 * NOTE: the dashboard navigation entry for /ops/affiliates is
 * not added here — the shell/nav file is outside this feature's
 * scope.
 */
export default function AffiliatesPage() {
  const t = useTranslations('OpsAffiliates');
  const format = useFormatter();

  const [affiliates, setAffiliates] = useState<AffiliateSummary[] | null>(
    null
  );
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/ops/affiliates');
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setAffiliates(body.affiliates ?? []);
      } else {
        toast.error(t('loadFailed'));
      }
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  const copyLink = useCallback(
    async (link: string) => {
      try {
        await navigator.clipboard.writeText(link);
        toast.success(t('copied'));
      } catch {
        toast.error(t('copyFailed'));
      }
    },
    [t]
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        <p className="text-muted-foreground">{t('description')}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t('affiliatesTitle')}</CardTitle>
          <CardDescription>{t('affiliatesDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : !affiliates || affiliates.length === 0 ? (
            <p className="text-muted-foreground">{t('noAffiliates')}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('affiliate')}</TableHead>
                  <TableHead>{t('referralCode')}</TableHead>
                  <TableHead>{t('referralLink')}</TableHead>
                  <TableHead className="text-right">{t('referred')}</TableHead>
                  <TableHead className="text-right">{t('rewarded')}</TableHead>
                  <TableHead className="text-right">
                    {t('referredOrders')}
                  </TableHead>
                  <TableHead className="text-right">
                    {t('referredRevenue')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {affiliates.map((affiliate) => (
                  <TableRow key={affiliate.referrer_contact_id}>
                    <TableCell>
                      <div className="font-medium">
                        {affiliate.name ?? t('unknownName')}
                      </div>
                      <div className="text-sm text-muted-foreground">
                        {affiliate.phone}
                      </div>
                    </TableCell>
                    <TableCell>
                      <code className="text-sm">
                        {affiliate.referral_code}
                      </code>
                    </TableCell>
                    <TableCell>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => copyLink(affiliate.referral_link)}
                      >
                        <Copy className="mr-1 h-3 w-3" />
                        {t('copyLink')}
                      </Button>
                    </TableCell>
                    <TableCell className="text-right">
                      {format.number(affiliate.referred_count)}
                    </TableCell>
                    <TableCell className="text-right">
                      {format.number(affiliate.rewarded_count)}
                    </TableCell>
                    <TableCell className="text-right">
                      {format.number(affiliate.referred_orders)}
                    </TableCell>
                    <TableCell className="text-right">
                      Rs {format.number(affiliate.referred_revenue_rs)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {affiliates && affiliates.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{t('referredTitle')}</CardTitle>
            <CardDescription>{t('referredDescription')}</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('customer')}</TableHead>
                  <TableHead>{t('referredBy')}</TableHead>
                  <TableHead>{t('status')}</TableHead>
                  <TableHead className="text-right">{t('orders')}</TableHead>
                  <TableHead className="text-right">{t('revenue')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {affiliates.flatMap((affiliate) =>
                  affiliate.referred.map((customer) => (
                    <TableRow
                      key={`${affiliate.referrer_contact_id}-${customer.contact_id}`}
                    >
                      <TableCell>
                        <div className="font-medium">
                          {customer.name ?? t('unknownName')}
                        </div>
                        <div className="text-sm text-muted-foreground">
                          {customer.phone}
                        </div>
                      </TableCell>
                      <TableCell>
                        {affiliate.name ?? affiliate.phone}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            customer.status === 'rewarded'
                              ? 'default'
                              : 'secondary'
                          }
                        >
                          {customer.status === 'rewarded'
                            ? t('rewarded')
                            : t('pending')}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        {format.number(customer.orders)}
                      </TableCell>
                      <TableCell className="text-right">
                        Rs {format.number(customer.revenue_rs)}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <p className="flex items-center gap-1 text-sm text-muted-foreground">
        <Link2 className="h-3 w-3" />
        {t('linkHint')}
      </p>
    </div>
  );
}
