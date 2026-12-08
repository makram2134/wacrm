/**
 * Data hub (Phase 6, coordinator wiring) — links to the Phase 6
 * data pages plus export downloads and the Drive backup trigger.
 * The backup itself is honest: without Drive credentials the
 * route answers `not_configured` and the export download is the
 * fallback (see /api/data/backup).
 */
'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Button, buttonVariants } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

export default function DataHubPage() {
  const t = useTranslations('Data.hub');
  const [backingUp, setBackingUp] = useState(false);
  const [backupResult, setBackupResult] = useState<string | null>(null);

  async function runBackup() {
    setBackingUp(true);
    setBackupResult(null);
    try {
      const res = await fetch('/api/data/backup', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (json.status === 'not_configured') {
        setBackupResult(
          `${t('backupNotConfigured')} ${json.message ?? ''}`.trim()
        );
      } else if (res.ok) {
        setBackupResult(t('backupDone'));
      } else {
        setBackupResult(
          `${t('backupFailed')} ${json.message ?? json.error ?? ''}`.trim()
        );
      }
    } catch {
      setBackupResult(t('backupFailed'));
    } finally {
      setBackingUp(false);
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
        <Link href="/data/profit">
          <Card className="h-full hover:bg-muted/50">
            <CardHeader>
              <CardTitle>{t('profit')}</CardTitle>
              <CardDescription>{t('profitDesc')}</CardDescription>
            </CardHeader>
          </Card>
        </Link>
        <Link href="/data/import">
          <Card className="h-full hover:bg-muted/50">
            <CardHeader>
              <CardTitle>{t('import')}</CardTitle>
              <CardDescription>{t('importDesc')}</CardDescription>
            </CardHeader>
          </Card>
        </Link>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t('backup')}</CardTitle>
          <CardDescription>{t('backupDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <a
              href="/api/data/export?type=orders"
              className={buttonVariants({ variant: 'outline' })}
            >
              {t('exportOrders')}
            </a>
            <a
              href="/api/data/export?type=contacts"
              className={buttonVariants({ variant: 'outline' })}
            >
              {t('exportContacts')}
            </a>
            <Button onClick={() => void runBackup()} disabled={backingUp}>
              {t('backupNow')}
            </Button>
          </div>
          {backupResult && (
            <p className="text-sm text-muted-foreground">{backupResult}</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
