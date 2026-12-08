'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Trash2, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

const WEEKDAY_KEYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

interface SegmentSummary {
  id: string;
  name: string;
}

interface RecurringRow {
  id: string;
  name: string;
  segment_id: string | null;
  template_name: string;
  template_language: string;
  weekday: number;
  time_of_day: string;
  timezone: string;
  next_run_at: string | null;
  last_run_at: string | null;
  is_active: boolean;
  created_at: string;
}

export default function RecurringPage() {
  const t = useTranslations('Broadcasts.recurring');
  const [rows, setRows] = useState<RecurringRow[]>([]);
  const [segments, setSegments] = useState<SegmentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [segmentId, setSegmentId] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [templateLanguage, setTemplateLanguage] = useState('en_US');
  const [weekday, setWeekday] = useState('5');
  const [timeOfDay, setTimeOfDay] = useState('18:00');
  const [isActive, setIsActive] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const fetchRows = useCallback(async () => {
    try {
      const res = await fetch('/api/marketing/recurring');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      setRows(Array.isArray(body.recurring) ? body.recurring : []);
    } catch {
      setError(t('errorLoad'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchRows();
    async function fetchSegments() {
      try {
        const res = await fetch('/api/marketing/segments');
        if (!res.ok) return;
        const body = await res.json();
        setSegments(Array.isArray(body.segments) ? body.segments : []);
      } catch {
        // Segments are optional here — the list still works without them.
      }
    }
    fetchSegments();
  }, [fetchRows]);

  async function handleCreate() {
    if (!name.trim() || !templateName.trim()) {
      toast.error(t('errorRequired'));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/marketing/recurring', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          segment_id: segmentId || null,
          template_name: templateName.trim(),
          template_language: templateLanguage.trim() || 'en_US',
          weekday: Number(weekday),
          time_of_day: timeOfDay,
          timezone: 'Asia/Karachi',
          is_active: isActive,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      toast.success(t('toastCreated'));
      setName('');
      setSegmentId('');
      setTemplateName('');
      setTemplateLanguage('en_US');
      setWeekday('5');
      setTimeOfDay('18:00');
      setIsActive(true);
      await fetchRows();
    } catch (err) {
      toast.error(
        t('toastCreateFailed', {
          error: err instanceof Error ? err.message : '',
        })
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(row: RecurringRow) {
    setTogglingId(row.id);
    try {
      const res = await fetch(`/api/marketing/recurring/${row.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: !row.is_active }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setRows((prev) =>
        prev.map((r) =>
          r.id === row.id ? { ...r, is_active: !row.is_active } : r
        )
      );
    } catch (err) {
      toast.error(
        t('toastUpdateFailed', {
          error: err instanceof Error ? err.message : '',
        })
      );
    } finally {
      setTogglingId(null);
    }
  }

  async function handleDelete(id: string) {
    setDeletingId(id);
    try {
      const res = await fetch(`/api/marketing/recurring/${id}`, {
        method: 'DELETE',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      toast.success(t('toastDeleted'));
      setRows((prev) => prev.filter((row) => row.id !== id));
    } catch (err) {
      toast.error(
        t('toastDeleteFailed', {
          error: err instanceof Error ? err.message : '',
        })
      );
    } finally {
      setDeletingId(null);
    }
  }

  const inputClass =
    'h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-1 focus:ring-primary';

  return (
    <div className="mx-auto max-w-4xl space-y-8">
      <div>
        <h1 className="text-foreground text-2xl font-bold">{t('title')}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{t('subtitle')}</p>
      </div>

      <div className="border-border bg-card/50 space-y-3 rounded-xl border p-4">
        <p className="text-foreground text-sm font-medium">
          {t('createTitle')}
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('namePlaceholder')}
            className={inputClass}
          />
          <select
            value={segmentId}
            onChange={(e) => setSegmentId(e.target.value)}
            className={inputClass}
          >
            <option value="">{t('allContacts')}</option>
            {segments.map((segment) => (
              <option key={segment.id} value={segment.id}>
                {segment.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
            placeholder={t('templateNamePlaceholder')}
            className={inputClass}
          />
          <input
            type="text"
            value={templateLanguage}
            onChange={(e) => setTemplateLanguage(e.target.value)}
            placeholder="en_US"
            className={inputClass}
          />
          <select
            value={weekday}
            onChange={(e) => setWeekday(e.target.value)}
            className={inputClass}
          >
            {WEEKDAY_KEYS.map((key, index) => (
              <option key={key} value={String(index)}>
                {t(`weekdays.${key}`)}
              </option>
            ))}
          </select>
          <input
            type="time"
            value={timeOfDay}
            onChange={(e) => setTimeOfDay(e.target.value)}
            className={inputClass}
          />
        </div>
        <label className="text-foreground flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={isActive}
            onChange={(e) => setIsActive(e.target.checked)}
            className="accent-primary h-4 w-4"
          />
          {t('active')}
        </label>
        <div>
          <Button
            type="button"
            size="sm"
            onClick={handleCreate}
            disabled={saving}
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('create')}
          </Button>
        </div>
        <p className="text-muted-foreground text-xs">
          {t('templateApprovedNote')}
        </p>
      </div>

      {loading ? (
        <Loader2 className="text-primary h-5 w-5 animate-spin" />
      ) : error ? (
        <p className="text-sm text-red-400">{error}</p>
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('noRecurringYet')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('table.name')}</TableHead>
              <TableHead>{t('table.template')}</TableHead>
              <TableHead>{t('table.schedule')}</TableHead>
              <TableHead>{t('table.nextRun')}</TableHead>
              <TableHead>{t('table.active')}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="font-medium">{row.name}</TableCell>
                <TableCell className="text-muted-foreground text-xs">
                  {row.template_name} ({row.template_language})
                </TableCell>
                <TableCell className="text-muted-foreground text-xs">
                  {t(`weekdays.${WEEKDAY_KEYS[row.weekday] ?? 'sunday'}`)}{' '}
                  {row.time_of_day} ({row.timezone})
                </TableCell>
                <TableCell className="text-muted-foreground text-xs">
                  {row.next_run_at
                    ? new Date(row.next_run_at).toLocaleString()
                    : '—'}
                </TableCell>
                <TableCell>
                  <button
                    type="button"
                    disabled={togglingId === row.id}
                    onClick={() => handleToggle(row)}
                    className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                      row.is_active
                        ? 'border-primary/30 bg-primary/10 text-primary'
                        : 'border-border bg-muted text-muted-foreground'
                    }`}
                  >
                    {row.is_active ? t('active') : t('paused')}
                  </button>
                </TableCell>
                <TableCell>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={deletingId === row.id}
                    onClick={() => handleDelete(row.id)}
                    className="text-red-400"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
