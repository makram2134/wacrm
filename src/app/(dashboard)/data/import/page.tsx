'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Upload } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';

interface ImportResultRow {
  line: number;
  ok: boolean;
  name: string;
  phone: string;
  email: string;
  company: string;
  error: string | null;
}

interface ImportResult {
  imported: number;
  failed: number;
  total: number;
  rows: ImportResultRow[];
}

/**
 * Bulk contact import (/data/import): paste or upload a CSV with
 * columns name, phone, email, company (phone required) and get a
 * per-row ok/error report back. Rows that fail validation are
 * never inserted; duplicate phones are reported, not imported.
 *
 * NOTE: the dashboard navigation entry for /data/import is not
 * added here — the shell/nav file is outside this feature's scope.
 */
export default function ImportPage() {
  const t = useTranslations('Data');
  const [csv, setCsv] = useState('');
  const [uploading, setUploading] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const runImport = async (text: string) => {
    if (!text.trim()) {
      toast.error(t('importEmpty'));
      return;
    }
    setUploading(true);
    setResult(null);
    try {
      const res = await fetch('/api/data/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csv: text }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body.error ?? t('importFailed'));
        return;
      }
      setResult(body);
      toast.success(t('importDone', { imported: body.imported, failed: body.failed }));
    } catch {
      toast.error(t('importFailed'));
    } finally {
      setUploading(false);
    }
  };

  const onFilePicked = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setCsv(text);
    await runImport(text);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <Upload className="size-6" />
          {t('importTitle')}
        </h1>
        <p className="text-muted-foreground">{t('importDescription')}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t('importUploadTitle')}</CardTitle>
          <CardDescription>{t('importUploadDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="import-csv">{t('importCsvLabel')}</Label>
            <Textarea
              id="import-csv"
              value={csv}
              onChange={(e) => setCsv(e.target.value)}
              placeholder="name,phone,email,company"
              rows={8}
              className="font-mono text-sm"
            />
          </div>
          <div className="flex flex-wrap gap-3">
            <Button onClick={() => void runImport(csv)} disabled={uploading}>
              {t('importSubmit')}
            </Button>
            <Button
              variant="outline"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
            >
              {t('importChooseFile')}
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => void onFilePicked(e.target.files?.[0])}
            />
          </div>
        </CardContent>
      </Card>

      {result && (
        <Card>
          <CardHeader>
            <CardTitle>{t('importResultsTitle')}</CardTitle>
            <CardDescription>
              {t('importResultsSummary', {
                imported: result.imported,
                failed: result.failed,
                total: result.total,
              })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {result.rows.length === 0 ? (
              <p className="text-muted-foreground">{t('importNoRows')}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('importLine')}</TableHead>
                    <TableHead>{t('importName')}</TableHead>
                    <TableHead>{t('importPhone')}</TableHead>
                    <TableHead>{t('importStatus')}</TableHead>
                    <TableHead>{t('importError')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.rows.map((row) => (
                    <TableRow key={row.line}>
                      <TableCell>{row.line}</TableCell>
                      <TableCell>{row.name}</TableCell>
                      <TableCell>{row.phone}</TableCell>
                      <TableCell>
                        <Badge variant={row.ok ? 'default' : 'destructive'}>
                          {row.ok ? t('importOk') : t('importErrorLabel')}
                        </Badge>
                      </TableCell>
                      <TableCell>{row.error ?? '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
