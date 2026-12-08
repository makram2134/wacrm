'use client';

import { useCallback, useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Plus, Trash2, Loader2, Eye } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

type RuleKind =
  | 'all'
  | 'service_buyers'
  | 'inactive_days'
  | 'tag'
  | 'has_orders'
  | 'no_orders';

interface RuleDraft {
  kind: RuleKind;
  value: string;
}

interface Segment {
  id: string;
  name: string;
  rules: { kind: RuleKind; [key: string]: unknown }[];
  created_at: string;
}

interface TagRow {
  id: string;
  name: string;
}

const RULE_KINDS: RuleKind[] = [
  'all',
  'service_buyers',
  'inactive_days',
  'tag',
  'has_orders',
  'no_orders',
];

/** Kinds whose rule carries no parameter. */
const PARAMLESS: RuleKind[] = ['all', 'no_orders'];

function ruleParam(rule: RuleDraft): unknown {
  switch (rule.kind) {
    case 'service_buyers':
      return rule.value.trim();
    case 'inactive_days':
      return Number(rule.value);
    case 'tag':
      return rule.value;
    case 'has_orders':
      return Number(rule.value);
    default:
      return undefined;
  }
}

function ruleToPayload(rule: RuleDraft): Record<string, unknown> {
  switch (rule.kind) {
    case 'all':
      return { kind: 'all' };
    case 'service_buyers':
      return { kind: 'service_buyers', service_name: ruleParam(rule) };
    case 'inactive_days':
      return { kind: 'inactive_days', days: ruleParam(rule) };
    case 'tag':
      return { kind: 'tag', tag_id: ruleParam(rule) };
    case 'has_orders':
      return { kind: 'has_orders', min_orders: ruleParam(rule) };
    case 'no_orders':
      return { kind: 'no_orders' };
  }
}

function describeRule(rule: {
  kind: RuleKind;
  [key: string]: unknown;
}): string {
  switch (rule.kind) {
    case 'all':
      return 'all';
    case 'service_buyers':
      return `service_buyers: ${String(rule.service_name ?? '')}`;
    case 'inactive_days':
      return `inactive_days: ${String(rule.days ?? '')}`;
    case 'tag':
      return `tag: ${String(rule.tag_id ?? '')}`;
    case 'has_orders':
      return `has_orders: ${String(rule.min_orders ?? '')}`;
    case 'no_orders':
      return 'no_orders';
  }
}

export default function SegmentsPage() {
  const t = useTranslations('Broadcasts.segments');
  const [segments, setSegments] = useState<Segment[]>([]);
  const [tags, setTags] = useState<TagRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [rules, setRules] = useState<RuleDraft[]>([{ kind: 'all', value: '' }]);
  const [saving, setSaving] = useState(false);
  const [previewCounts, setPreviewCounts] = useState<
    Record<string, number | null>
  >({});
  const [loadingPreview, setLoadingPreview] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const fetchSegments = useCallback(async () => {
    try {
      const res = await fetch('/api/marketing/segments');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      setSegments(Array.isArray(body.segments) ? body.segments : []);
    } catch {
      setError(t('errorLoad'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchSegments();
    async function fetchTags() {
      const supabase = createClient();
      const { data } = await supabase.from('tags').select('*').order('name');
      setTags((data ?? []) as TagRow[]);
    }
    fetchTags();
  }, [fetchSegments]);

  function updateRule(index: number, patch: Partial<RuleDraft>) {
    setRules((prev) =>
      prev.map((rule, i) => (i === index ? { ...rule, ...patch } : rule))
    );
  }

  async function handleCreate() {
    if (!name.trim()) {
      toast.error(t('errorNameRequired'));
      return;
    }
    const payload = rules.map(ruleToPayload);
    setSaving(true);
    try {
      const res = await fetch('/api/marketing/segments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), rules: payload }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      toast.success(t('toastCreated'));
      setName('');
      setRules([{ kind: 'all', value: '' }]);
      await fetchSegments();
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

  async function handlePreview(id: string) {
    setLoadingPreview(id);
    try {
      const res = await fetch(`/api/marketing/segments/${id}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setPreviewCounts((prev) => ({ ...prev, [id]: body.memberCount ?? null }));
    } catch (err) {
      toast.error(
        t('toastPreviewFailed', {
          error: err instanceof Error ? err.message : '',
        })
      );
    } finally {
      setLoadingPreview(null);
    }
  }

  async function handleDelete(id: string) {
    setDeletingId(id);
    try {
      const res = await fetch(`/api/marketing/segments/${id}`, {
        method: 'DELETE',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      toast.success(t('toastDeleted'));
      setSegments((prev) => prev.filter((segment) => segment.id !== id));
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
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('namePlaceholder')}
          className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-primary h-9 w-full rounded-lg border px-2.5 text-sm outline-none focus:ring-1"
        />
        {rules.map((rule, index) => (
          <div key={index} className="flex items-center gap-2">
            <select
              value={rule.kind}
              onChange={(e) =>
                updateRule(index, {
                  kind: e.target.value as RuleKind,
                  value: '',
                })
              }
              className="border-border bg-muted text-foreground focus:border-primary focus:ring-primary h-9 rounded-lg border px-2.5 text-sm outline-none focus:ring-1"
            >
              {RULE_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`ruleKind.${kind}`)}
                </option>
              ))}
            </select>
            {!PARAMLESS.includes(rule.kind) &&
              (rule.kind === 'tag' ? (
                <select
                  value={rule.value}
                  onChange={(e) => updateRule(index, { value: e.target.value })}
                  className="border-border bg-muted text-foreground focus:border-primary focus:ring-primary h-9 flex-1 rounded-lg border px-2.5 text-sm outline-none focus:ring-1"
                >
                  <option value="">{t('selectTag')}</option>
                  {tags.map((tag) => (
                    <option key={tag.id} value={tag.id}>
                      {tag.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type={rule.kind === 'service_buyers' ? 'text' : 'number'}
                  min={1}
                  value={rule.value}
                  onChange={(e) => updateRule(index, { value: e.target.value })}
                  placeholder={
                    rule.kind === 'service_buyers'
                      ? t('serviceNamePlaceholder')
                      : rule.kind === 'inactive_days'
                        ? t('daysPlaceholder')
                        : t('minOrdersPlaceholder')
                  }
                  className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-primary h-9 flex-1 rounded-lg border px-2.5 text-sm outline-none focus:ring-1"
                />
              ))}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                setRules((prev) => prev.filter((_, i) => i !== index))
              }
              disabled={rules.length === 1}
              className="text-muted-foreground"
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        ))}
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              setRules((prev) => [...prev, { kind: 'all', value: '' }])
            }
            className="border-border text-foreground"
          >
            <Plus className="h-4 w-4" />
            {t('addRule')}
          </Button>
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
        <p className="text-muted-foreground text-xs">{t('rulesAndNote')}</p>
      </div>

      {loading ? (
        <Loader2 className="text-primary h-5 w-5 animate-spin" />
      ) : error ? (
        <p className="text-sm text-red-400">{error}</p>
      ) : segments.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('noSegmentsYet')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('table.name')}</TableHead>
              <TableHead>{t('table.rules')}</TableHead>
              <TableHead>{t('table.members')}</TableHead>
              <TableHead>{t('table.created')}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {segments.map((segment) => (
              <TableRow key={segment.id}>
                <TableCell className="font-medium">{segment.name}</TableCell>
                <TableCell className="text-muted-foreground text-xs">
                  {segment.rules.length === 0
                    ? t('ruleKind.all')
                    : segment.rules.map(describeRule).join(' + ')}
                </TableCell>
                <TableCell>
                  {previewCounts[segment.id] !== undefined ? (
                    <span className="text-sm tabular-nums">
                      {previewCounts[segment.id] ?? '—'}
                    </span>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={loadingPreview === segment.id}
                      onClick={() => handlePreview(segment.id)}
                      className="text-primary"
                    >
                      {loadingPreview === segment.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                      {t('preview')}
                    </Button>
                  )}
                </TableCell>
                <TableCell className="text-muted-foreground text-xs">
                  {new Date(segment.created_at).toLocaleString()}
                </TableCell>
                <TableCell>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={deletingId === segment.id}
                    onClick={() => handleDelete(segment.id)}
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
