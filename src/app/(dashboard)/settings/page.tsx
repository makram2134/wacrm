'use client';

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type ReactNode,
} from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Copy } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { useTheme } from '@/hooks/use-theme';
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
import { SettingsRail } from '@/components/settings/settings-rail';
import { SettingsOverview } from '@/components/settings/settings-overview';
import { ProfileForm } from '@/components/settings/profile-form';
import { SecurityPanel } from '@/components/settings/security-panel';
import { AppearancePanel } from '@/components/settings/appearance-panel';
import { WhatsAppConfig } from '@/components/settings/whatsapp-config';
import { TemplateManager } from '@/components/settings/template-manager';
import { QuickRepliesManager } from '@/components/settings/quick-replies-manager';
import { FieldsAndTagsPanel } from '@/components/settings/fields-and-tags-panel';
import { DealsSettings } from '@/components/settings/deals-settings';
import { SalesSettings } from '@/components/settings/sales-settings';
import { InboxSettings } from '@/components/settings/inbox-settings';
import { MembersTab } from '@/components/settings/members-tab';
import { OpsSettingsSection } from '@/components/settings/ops-settings-section';
import { ApiKeysSettings } from '@/components/settings/api-keys-settings';
import { ElevenLabsSettings } from '@/components/settings/elevenlabs-settings';
import {
  resolveSection,
  type SettingsSection,
} from '@/components/settings/settings-sections';
import { formatOrderTotal } from '@/lib/orders/format';
import { orderLinkForService, qrImageUrl } from '@/lib/sales/quick-links';
import type { StorePriceEntry } from '@/lib/store-prices';

// `useSearchParams` opts this page out of static prerendering unless it
// sits under a Suspense boundary. Without one, the production build hits
// the "missing Suspense with CSR bailout" error and the whole page bails
// to client-side rendering — shipping a settings screen whose rail never
// wires up its click handlers. You land on the section the URL carried
// (the account-menu Settings link points at `?tab=whatsapp`) and can't
// navigate away. Mirror the login/signup split: a thin wrapper supplies
// the boundary; the inner component reads the query string.
export default function SettingsPage() {
  return (
    <Suspense fallback={null}>
      <SettingsPageInner />
    </Suspense>
  );
}

interface PaymentSettingsData {
  jazzcash_number: string;
  easypaisa_number: string;
  jazzcash_link: string;
  easypaisa_link: string;
}

const EMPTY_PAYMENT_SETTINGS: PaymentSettingsData = {
  jazzcash_number: '',
  easypaisa_number: '',
  jazzcash_link: '',
  easypaisa_link: '',
};

/**
 * Payment settings (Phase 2) — the JazzCash / Easypaisa numbers and
 * links sent to customers as the payment message. Reads/writes
 * /api/sales/payment-settings. No merchant API is connected: these
 * are plain details the agent pastes into the payment message.
 */
function PaymentSettingsSection() {
  const t = useTranslations('Settings');
  const { canEditSettings } = useAuth();
  const [settings, setSettings] = useState<PaymentSettingsData>(
    EMPTY_PAYMENT_SETTINGS
  );
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/sales/payment-settings');
      if (!res.ok) return;
      const json = await res.json().catch(() => ({}));
      const data = (json.settings ?? json) as Partial<PaymentSettingsData>;
      setSettings({
        jazzcash_number:
          typeof data.jazzcash_number === 'string' ? data.jazzcash_number : '',
        easypaisa_number:
          typeof data.easypaisa_number === 'string'
            ? data.easypaisa_number
            : '',
        jazzcash_link:
          typeof data.jazzcash_link === 'string' ? data.jazzcash_link : '',
        easypaisa_link:
          typeof data.easypaisa_link === 'string' ? data.easypaisa_link : '',
      });
    } catch {
      // Fail-open: the form stays editable with empty fields.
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
      const res = await fetch('/api/sales/payment-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('paymentSettingsSaveFailed'));
        return;
      }
      toast.success(t('paymentSettingsSaved'));
    } catch {
      toast.error(t('paymentSettingsSaveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const set =
    (key: keyof PaymentSettingsData) => (e: ChangeEvent<HTMLInputElement>) =>
      setSettings((prev) => ({ ...prev, [key]: e.target.value }));

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('paymentSettingsTitle')}</CardTitle>
        <CardDescription>{t('paymentSettingsNote')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="payment-jazzcash-number">
              {t('paymentSettingsJazzcashNumber')}
            </Label>
            <Input
              id="payment-jazzcash-number"
              value={settings.jazzcash_number}
              onChange={set('jazzcash_number')}
              disabled={loading || !canEditSettings}
              placeholder={t('paymentSettingsNumberPlaceholder')}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="payment-easypaisa-number">
              {t('paymentSettingsEasypaisaNumber')}
            </Label>
            <Input
              id="payment-easypaisa-number"
              value={settings.easypaisa_number}
              onChange={set('easypaisa_number')}
              disabled={loading || !canEditSettings}
              placeholder={t('paymentSettingsNumberPlaceholder')}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="payment-jazzcash-link">
              {t('paymentSettingsJazzcashLink')}
            </Label>
            <Input
              id="payment-jazzcash-link"
              value={settings.jazzcash_link}
              onChange={set('jazzcash_link')}
              disabled={loading || !canEditSettings}
              placeholder={t('paymentSettingsLinkPlaceholder')}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="payment-easypaisa-link">
              {t('paymentSettingsEasypaisaLink')}
            </Label>
            <Input
              id="payment-easypaisa-link"
              value={settings.easypaisa_link}
              onChange={set('easypaisa_link')}
              disabled={loading || !canEditSettings}
              placeholder={t('paymentSettingsLinkPlaceholder')}
            />
          </div>
        </div>
        {canEditSettings && (
          <Button onClick={() => void save()} disabled={loading || saving}>
            {saving ? t('paymentSettingsSaving') : t('paymentSettingsSave')}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Quick order links (Phase 2, feature 15) — one wa.me order link
 * per verified store service, with a Copy button and a 200x200 QR
 * image. The business number comes from /api/whatsapp/config
 * (display_phone_number); the services + prices from
 * /api/orders/prices. Both fetches fail open: without a connected
 * number there is nothing to link to, and without prices the list
 * stays hidden.
 */
function QuickOrderLinksSection() {
  const t = useTranslations('Settings');
  const [businessPhone, setBusinessPhone] = useState<string | null>(null);
  const [prices, setPrices] = useState<StorePriceEntry[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/whatsapp/config');
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        const number = json?.phone_info?.display_phone_number as unknown;
        if (!cancelled && typeof number === 'string' && number) {
          setBusinessPhone(number);
        }
      } catch {
        // Fail-open: no links without a business number.
      }
    })();
    void (async () => {
      try {
        const res = await fetch('/api/orders/prices');
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (!cancelled && Array.isArray(json.prices)) {
          setPrices(json.prices as StorePriceEntry[]);
        }
      } catch {
        // Fail-open: the list stays hidden when prices are unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function copyLink(link: string) {
    try {
      await navigator.clipboard.writeText(link);
      toast.success(t('quickLinksCopied'));
    } catch {
      toast.error(t('quickLinksCopyFailed'));
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('quickLinksTitle')}</CardTitle>
        <CardDescription>{t('quickLinksDescription')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!businessPhone && (
          <p className="text-muted-foreground text-sm">
            {t('quickLinksNoWhatsApp')}
          </p>
        )}
        {businessPhone && prices === null && (
          <p className="text-muted-foreground text-sm">
            {t('quickLinksNoPrices')}
          </p>
        )}
        {businessPhone &&
          prices?.map((entry) => {
            const unitPrice = entry.prices[0];
            if (unitPrice === undefined) return null;
            const link = orderLinkForService({
              businessPhone,
              serviceName: entry.name,
              quantity: 1,
              unitPriceRs: unitPrice,
            });
            return (
              <div
                key={entry.name}
                className="border-border flex flex-wrap items-start gap-4 rounded-lg border p-3"
              >
                {/* QR codes are generated per link by an external service;
                    next/image would need a remote-pattern allowlist for
                    a one-off generated image. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={qrImageUrl(link)}
                  width={200}
                  height={200}
                  alt={t('quickLinksQrAlt', { service: entry.name })}
                  className="border-border h-[200px] w-[200px] shrink-0 rounded-md border bg-white"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-foreground font-medium">{entry.name}</p>
                  <p className="text-muted-foreground text-sm">
                    {formatOrderTotal(unitPrice)}
                    {entry.category ? ` · ${entry.category}` : ''}
                  </p>
                  <p className="text-muted-foreground mt-1 text-sm break-all">
                    {link}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2"
                    onClick={() => void copyLink(link)}
                  >
                    <Copy className="mr-1 h-4 w-4" />
                    {t('quickLinksCopy')}
                  </Button>
                </div>
              </div>
            );
          })}
      </CardContent>
    </Card>
  );
}

function SettingsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { defaultCurrency } = useAuth();
  const { mode } = useTheme();
  const t = useTranslations('Settings');

  // The URL (`?tab=`) is the single source of truth for the active
  // section — deep-linkable, and it keeps the existing links in the
  // app sidebar/header working. Legacy tab values (tags, custom-fields)
  // resolve onto their new home; unknown/empty → the Overview landing.
  const section = resolveSection(searchParams.get('tab'));

  const go = (next: SettingsSection) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    router.replace(`/settings?${params.toString()}`, { scroll: false });
  };

  // Cheap, fetch-free rail hints. The Overview landing carries the
  // full live status/counts; the rail just surfaces the two that are
  // already in context.
  const hints: Partial<Record<SettingsSection, ReactNode>> = useMemo(
    () => ({
      appearance: mode.charAt(0).toUpperCase() + mode.slice(1),
      deals: defaultCurrency,
    }),
    [mode, defaultCurrency]
  );

  const panel: Record<SettingsSection, ReactNode> = {
    overview: <SettingsOverview onSelect={go} />,
    profile: <ProfileForm />,
    security: <SecurityPanel />,
    appearance: <AppearancePanel />,
    whatsapp: <WhatsAppConfig />,
    templates: <TemplateManager />,
    'quick-replies': <QuickRepliesManager />,
    fields: <FieldsAndTagsPanel />,
    inbox: <InboxSettings />,
    deals: <DealsSettings />,
    sales: (
      <>
        <SalesSettings />
        <div className="mt-6 space-y-6">
          <PaymentSettingsSection />
          <QuickOrderLinksSection />
        </div>
      </>
    ),
    members: <MembersTab />,
    ops: <OpsSettingsSection />,
    api: (
      <>
        <ApiKeysSettings />
        <div className="mt-6">
          <ElevenLabsSettings />
        </div>
      </>
    ),
  };

  return (
    <div>
      <div>
        <h1 className="text-foreground text-2xl font-bold tracking-tight">
          {t('pageTitle')}
        </h1>
        <p className="text-muted-foreground mt-1 text-sm">{t('pageDesc')}</p>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[236px_minmax(0,1fr)] lg:items-start">
        <SettingsRail active={section} onSelect={go} hints={hints} />
        <div className="min-w-0">{panel[section]}</div>
      </div>
    </div>
  );
}
