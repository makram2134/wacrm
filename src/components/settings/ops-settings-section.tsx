/**
 * Ops settings section (Phase 6, coordinator wiring).
 *
 * Business hours (configurable here per the feature spec) + the
 * WhatsApp numbers switcher (multi-number inbox: one number today,
 * config-only registration for a second). Rendered in the Settings
 * page under the "ops" tab; the section is admin-gated for saving
 * (PATCH /api/ops/business-hours is admin-only) while viewing is
 * agent+.
 */
'use client';

import {
  useCallback,
  useEffect,
  useState,
  type ChangeEvent,
} from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import NumberSwitcher from '@/components/ops/number-switcher';
import type { PhoneNumberSlot } from '@/lib/ops/multi-number';

interface BusinessHoursForm {
  enabled: boolean;
  start: string;
  end: string;
  timezone: string;
}

const EMPTY_FORM: BusinessHoursForm = {
  enabled: true,
  start: '09:00',
  end: '21:00',
  timezone: 'Asia/Karachi',
};

function BusinessHoursSection() {
  const t = useTranslations('Ops.businessHours');
  const { canEditSettings } = useAuth();
  const [form, setForm] = useState<BusinessHoursForm>(EMPTY_FORM);
  const [within, setWithin] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ops/business-hours');
      if (!res.ok) {
        if (res.status === 500) setUnavailable(true);
        return;
      }
      const json = await res.json().catch(() => ({}));
      const bh = (json.business_hours ?? {}) as Partial<BusinessHoursForm>;
      setForm({
        enabled: typeof bh.enabled === 'boolean' ? bh.enabled : true,
        start: typeof bh.start === 'string' ? bh.start : '09:00',
        end: typeof bh.end === 'string' ? bh.end : '21:00',
        timezone:
          typeof bh.timezone === 'string' ? bh.timezone : 'Asia/Karachi',
      });
      if (typeof json.within === 'boolean') setWithin(json.within);
    } catch {
      // Fail-open: the form stays editable with defaults.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    setSaving(true);
    try {
      const res = await fetch('/api/ops/business-hours', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_hours: form }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('saveFailed'));
        return;
      }
      toast.success(t('saved'));
      void load();
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const setText =
    (key: 'start' | 'end' | 'timezone') =>
    (e: ChangeEvent<HTMLInputElement>) =>
      setForm((prev) => ({ ...prev, [key]: e.target.value }));

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {unavailable ? (
          <p className="text-sm text-muted-foreground">{t('notAvailable')}</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {within === null
                ? null
                : within
                  ? t('currentlyWithin')
                  : t('currentlyOutside')}
            </p>
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                checked={form.enabled}
                disabled={loading || !canEditSettings}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, enabled: e.target.checked }))
                }
              />
              {t('enabled')}
            </label>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor="ops-bh-start">{t('startLabel')}</Label>
                <Input
                  id="ops-bh-start"
                  value={form.start}
                  onChange={setText('start')}
                  disabled={loading || !canEditSettings}
                  placeholder="09:00"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ops-bh-end">{t('endLabel')}</Label>
                <Input
                  id="ops-bh-end"
                  value={form.end}
                  onChange={setText('end')}
                  disabled={loading || !canEditSettings}
                  placeholder="21:00"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ops-bh-tz">{t('timezoneLabel')}</Label>
                <Input
                  id="ops-bh-tz"
                  value={form.timezone}
                  onChange={setText('timezone')}
                  disabled={loading || !canEditSettings}
                  placeholder="Asia/Karachi"
                />
              </div>
            </div>
            {canEditSettings && (
              <Button onClick={() => void save()} disabled={loading || saving}>
                {t('save')}
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function NumbersSection() {
  const t = useTranslations('Ops.numberSwitcher');
  const [numbers, setNumbers] = useState<PhoneNumberSlot[]>([]);
  const [primaryId, setPrimaryId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [displayNumber, setDisplayNumber] = useState('');
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ops/numbers');
      if (!res.ok) return;
      const json = await res.json().catch(() => ({}));
      setNumbers(Array.isArray(json.numbers) ? json.numbers : []);
      setPrimaryId(
        typeof json.primary_phone_number_id === 'string'
          ? json.primary_phone_number_id
          : null
      );
    } catch {
      // Fail-open: the switcher renders its empty state.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function register() {
    setSaving(true);
    try {
      const res = await fetch('/api/ops/numbers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone_number_id: phoneNumberId.trim(),
          display_number: displayNumber.trim() || undefined,
          label: label.trim() || undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? 'Could not register the number.');
        return;
      }
      toast.success(json.note ?? 'Number registered (config only).');
      setPhoneNumberId('');
      setDisplayNumber('');
      setLabel('');
      setShowForm(false);
      void load();
    } catch {
      toast.error('Could not register the number.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      {loading ? null : (
        <NumberSwitcher
          numbers={numbers}
          primaryPhoneNumberId={primaryId}
          onAddNumber={() => setShowForm(true)}
        />
      )}
      {showForm && (
        <Card>
          <CardContent className="space-y-4 pt-6">
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor="ops-num-id">Meta phone_number_id</Label>
                <Input
                  id="ops-num-id"
                  value={phoneNumberId}
                  onChange={(e) => setPhoneNumberId(e.target.value)}
                  placeholder="1535147289672008"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ops-num-display">Display number</Label>
                <Input
                  id="ops-num-display"
                  value={displayNumber}
                  onChange={(e) => setDisplayNumber(e.target.value)}
                  placeholder="+92 300 1234567"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ops-num-label">Label</Label>
                <Input
                  id="ops-num-label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="Second number"
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {t('addSecondNumberHint')}
            </p>
            <div className="flex gap-2">
              <Button
                onClick={() => void register()}
                disabled={saving || !phoneNumberId.trim()}
              >
                Register number
              </Button>
              <Button variant="outline" onClick={() => setShowForm(false)}>
                Cancel
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

export function OpsSettingsSection() {
  return (
    <div className="space-y-6">
      <BusinessHoursSection />
      <NumbersSection />
    </div>
  );
}
