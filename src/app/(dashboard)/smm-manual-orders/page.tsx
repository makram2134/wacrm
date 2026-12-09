'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  Copy,
  Link2,
  Plus,
  Settings2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { createClient } from '@/lib/supabase/client';
import {
  CONVERSATION_SELECT,
  normalizeConversations,
} from '@/lib/inbox/conversations';
import type { Conversation } from '@/types';
import {
  buildManualOrderPayload,
  canSaveManualOrder,
  collectLinksFromMessages,
  isValidServiceLinkUrl,
} from '@/lib/smm/manual-order-form';
import type {
  ManualOrder,
  ManualOrderStatus,
  ServiceLinkType,
  SmmSettingsPublic,
} from '@/lib/smm/types';

type StatusFilter = 'all' | ManualOrderStatus;

const FILTERS: StatusFilter[] = [
  'all',
  'awaiting_order_id',
  'placed',
  'pending',
  'in_progress',
  'processing',
  'completed',
  'partial',
  'canceled',
];

const SERVICE_TYPE_KEYS: Record<ServiceLinkType, string> = {
  tiktok_video: 'serviceTikTokVideo',
  youtube_video: 'serviceYouTubeVideo',
  instagram_post: 'serviceInstagramPost',
  instagram_reel: 'serviceInstagramReel',
  facebook_post: 'serviceFacebookPost',
  facebook_page: 'serviceFacebookPage',
  generic_url: 'serviceGenericUrl',
};

const STATUS_KEYS: Record<ManualOrderStatus, string> = {
  awaiting_order_id: 'statusAwaitingOrderId',
  placed: 'statusPlaced',
  pending: 'statusPending',
  in_progress: 'statusInProgress',
  processing: 'statusProcessing',
  completed: 'statusCompleted',
  partial: 'statusPartial',
  canceled: 'statusCanceled',
};

const STATUS_BADGE: Record<ManualOrderStatus, string> = {
  awaiting_order_id: 'border-amber-500/40 bg-amber-500/10 text-amber-700',
  placed: 'border-sky-500/40 bg-sky-500/10 text-sky-700',
  pending: 'border-slate-500/40 bg-slate-500/10 text-slate-700',
  in_progress: 'border-blue-500/40 bg-blue-500/10 text-blue-700',
  processing: 'border-blue-500/40 bg-blue-500/10 text-blue-700',
  completed: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700',
  partial: 'border-orange-500/40 bg-orange-500/10 text-orange-700',
  canceled: 'border-red-500/40 bg-red-500/10 text-red-700',
};

/**
 * Manual – Confirmed Payment but Not Ordered (Feature 9).
 *
 * The owner's workflow, in order: open this section → copy the
 * customer's service link → place the order on the SMM panel by
 * hand → copy the Order ID from the panel → "Add Order ID" beside
 * that customer's link → paste the Order ID → Save. The status
 * runner then monitors the panel and the AI notifies the customer.
 *
 * Entries appear here automatically: when a payment is confirmed
 * for an order and the customer then sends a service link, the
 * webhook queues it (one entry per order, latest link wins).
 */
export default function SmmManualOrdersPage() {
  const t = useTranslations('SmmManualOrders.page');
  const [orders, setOrders] = useState<ManualOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [settings, setSettings] = useState<SmmSettingsPublic | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [panelType, setPanelType] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [dialogOrder, setDialogOrder] = useState<ManualOrder | null>(null);
  const [panelOrderId, setPanelOrderId] = useState('');
  const [savingOrderId, setSavingOrderId] = useState(false);
  // "Add manual order" dialog — the manual create entry point. The
  // per-entry "Add Order ID" dialog above is untouched.
  const [createOpen, setCreateOpen] = useState(false);
  const [createConversations, setCreateConversations] = useState<
    Conversation[]
  >([]);
  const [createConversationsLoading, setCreateConversationsLoading] =
    useState(false);
  const [createConversationsError, setCreateConversationsError] =
    useState(false);
  const [createConvSearch, setCreateConvSearch] = useState('');
  const [createSelectedConversation, setCreateSelectedConversation] =
    useState<Conversation | null>(null);
  const [createLinks, setCreateLinks] = useState<string[]>([]);
  const [createLinksLoading, setCreateLinksLoading] = useState(false);
  const [createLinksError, setCreateLinksError] = useState(false);
  const [createLink, setCreateLink] = useState('');
  const [createPanelOrderId, setCreatePanelOrderId] = useState('');
  const [createSaving, setCreateSaving] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const loadOrders = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (filter !== 'all') params.set('status', filter);
      const res = await fetch(`/api/smm/manual-orders?${params.toString()}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('toastLoadFailed'));
        setOrders([]);
        return;
      }
      setOrders((json.orders ?? []) as ManualOrder[]);
    } catch {
      toast.error(t('toastLoadFailed'));
      setOrders([]);
    } finally {
      setLoading(false);
    }
  }, [filter, t]);

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/smm/settings');
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.settings) return;
      const s = json.settings as SmmSettingsPublic;
      setSettings(s);
      setBaseUrl(s.api_base_url ?? '');
      setPanelType(s.panel_type ?? '');
    } catch {
      // Fail-open — the queue works without panel settings.
    }
  }, []);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  // Create dialog: load the chat picker when it opens — the inbox
  // conversation-list pattern (client Supabase, CONVERSATION_SELECT,
  // most recent first), capped at 50.
  useEffect(() => {
    if (!createOpen) return;
    let cancelled = false;
    (async () => {
      setCreateConversationsLoading(true);
      setCreateConversationsError(false);
      try {
        const supabase = createClient();
        const { data, error } = await supabase
          .from('conversations')
          .select(CONVERSATION_SELECT)
          .order('last_message_at', { ascending: false })
          .limit(50);
        if (cancelled) return;
        if (error) throw error;
        setCreateConversations(normalizeConversations(data ?? []));
      } catch {
        if (!cancelled) setCreateConversationsError(true);
      } finally {
        if (!cancelled) setCreateConversationsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [createOpen]);

  // Create dialog: once a chat is picked, pull its recent messages —
  // the message-thread pattern (client Supabase `.from("messages")`,
  // newest first, 50) — and derive the one-tap link list from them.
  useEffect(() => {
    if (!createOpen || !createSelectedConversation) {
      setCreateLinks([]);
      return;
    }
    let cancelled = false;
    (async () => {
      setCreateLinksLoading(true);
      setCreateLinksError(false);
      try {
        const supabase = createClient();
        const { data, error } = await supabase
          .from('messages')
          .select('content_text')
          .eq('conversation_id', createSelectedConversation.id)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(50);
        if (cancelled) return;
        if (error) throw error;
        setCreateLinks(
          collectLinksFromMessages(
            (data ?? []) as { content_text?: string | null }[]
          )
        );
      } catch {
        if (!cancelled) setCreateLinksError(true);
      } finally {
        if (!cancelled) setCreateLinksLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [createOpen, createSelectedConversation]);

  const createFilteredConversations = useMemo(() => {
    const q = createConvSearch.trim().toLowerCase();
    if (!q) return createConversations;
    const digits = q.replace(/\D/g, '');
    return createConversations.filter((c) => {
      const name = (c.contact?.name ?? '').toLowerCase();
      const phone = (c.contact?.phone ?? '').toLowerCase();
      return (
        name.includes(q) ||
        phone.includes(q) ||
        (digits !== '' && phone.replace(/\D/g, '').includes(digits))
      );
    });
  }, [createConversations, createConvSearch]);

  const createLinkInvalid =
    createLink.trim() !== '' && !isValidServiceLinkUrl(createLink);

  function resetCreateForm() {
    setCreateSelectedConversation(null);
    setCreateConvSearch('');
    setCreateLinks([]);
    setCreateLink('');
    setCreatePanelOrderId('');
    setCreateError(null);
  }

  async function saveManualOrder() {
    if (!createSelectedConversation) return;
    if (!canSaveManualOrder(createSelectedConversation.id, createLink)) return;
    setCreateSaving(true);
    setCreateError(null);
    try {
      const res = await fetch('/api/smm/manual-orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          buildManualOrderPayload(
            createSelectedConversation.id,
            createLink,
            createPanelOrderId
          )
        ),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409) {
          setCreateError(
            json.error
              ? `${t('createDuplicate')} (${json.error as string})`
              : t('createDuplicate')
          );
        } else {
          setCreateError(
            (json.error as string | undefined) ?? t('createFailed')
          );
        }
        return;
      }
      toast.success(t('createSuccess'));
      setCreateOpen(false);
      resetCreateForm();
      await loadOrders();
    } catch {
      setCreateError(t('createFailed'));
    } finally {
      setCreateSaving(false);
    }
  }

  async function copyLink(order: ManualOrder) {
    try {
      await navigator.clipboard.writeText(order.service_link);
      setCopiedId(order.id);
      toast.success(t('toastLinkCopied'));
      window.setTimeout(() => {
        setCopiedId((current) => (current === order.id ? null : current));
      }, 2000);
    } catch {
      toast.error(t('toastCopyFailed'));
    }
  }

  async function saveSettings() {
    setSavingSettings(true);
    try {
      const res = await fetch('/api/smm/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_base_url: baseUrl,
          // Empty key keeps the stored key (the API never returns it).
          api_key: apiKey === '' ? undefined : apiKey,
          panel_type: panelType,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('toastSettingsFailed'));
        return;
      }
      setSettings(json.settings as SmmSettingsPublic);
      setApiKey('');
      toast.success(t('toastSettingsSaved'));
    } catch {
      toast.error(t('toastSettingsFailed'));
    } finally {
      setSavingSettings(false);
    }
  }

  async function testConnection() {
    setTestingConnection(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/smm/settings/test', {
        method: 'POST',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTestResult(t('testFailed'));
        return;
      }
      if (json.ok) {
        setTestResult(
          json.balance
            ? t('testOkWithBalance', {
                balance: json.balance as string,
                currency: (json.currency as string | null) ?? '',
              })
            : t('testOk')
        );
      } else if (json.configured === false) {
        setTestResult(t('testNotConfigured'));
      } else {
        setTestResult(
          json.error
            ? `${t('testFailed')} (${json.error as string})`
            : t('testFailed')
        );
      }
    } catch {
      setTestResult(t('testFailed'));
    } finally {
      setTestingConnection(false);
    }
  }

  async function savePanelOrderId() {
    if (!dialogOrder) return;
    setSavingOrderId(true);
    try {
      const res = await fetch(`/api/smm/manual-orders/${dialogOrder.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ panel_order_id: panelOrderId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('toastOrderIdFailed'));
        return;
      }
      const updated = json.order as ManualOrder;
      setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
      setDialogOrder(null);
      setPanelOrderId('');
      toast.success(t('toastOrderIdSaved'));
    } catch {
      toast.error(t('toastOrderIdFailed'));
    } finally {
      setSavingOrderId(false);
    }
  }

  return (
    <div className="flex flex-col gap-6 p-4 lg:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-foreground text-xl font-semibold">
            {t('title')}
          </h1>
          <p className="text-muted-foreground mt-1 text-sm">{t('subtitle')}</p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus className="h-3.5 w-3.5" />
          {t('addManualOrder')}
        </Button>
      </div>

      {/* SMM panel API settings — config-gated. Until the owner
          provides his panel's API docs, status checking stays "not
          configured" and this queue + Add Order ID work on their own. */}
      <section className="border-border bg-card rounded-lg border p-4">
        <div className="flex items-center gap-2">
          <Settings2 className="text-muted-foreground h-4 w-4" />
          <h2 className="text-foreground text-sm font-semibold">
            {t('settingsTitle')}
          </h2>
        </div>
        {settings && !settings.configured ? (
          <p className="mt-2 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {t('notConfiguredWarning')}
          </p>
        ) : null}
        <p className="text-muted-foreground mt-2 text-xs">
          {t('settingsHint')}
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="smm-base-url">{t('apiBaseUrl')}</Label>
            <Input
              id="smm-base-url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={t('apiBaseUrlPlaceholder')}
              inputMode="url"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="smm-api-key">{t('apiKey')}</Label>
            <Input
              id="smm-api-key"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                settings?.has_api_key
                  ? t('apiKeySavedPlaceholder')
                  : t('apiKeyPlaceholder')
              }
              autoComplete="off"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="smm-panel-type">{t('panelType')}</Label>
            <Input
              id="smm-panel-type"
              value={panelType}
              onChange={(e) => setPanelType(e.target.value)}
              placeholder={t('panelTypePlaceholder')}
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button onClick={() => void saveSettings()} disabled={savingSettings}>
            {savingSettings ? t('saving') : t('saveSettings')}
          </Button>
          <Button
            variant="outline"
            onClick={() => void testConnection()}
            disabled={testingConnection || !settings?.configured}
          >
            {testingConnection ? t('testing') : t('testConnection')}
          </Button>
          {settings?.configured ? (
            <span className="text-xs font-medium text-emerald-700">
              {t('configuredBadge')}
            </span>
          ) : null}
          {testResult ? (
            <span className="text-muted-foreground text-xs">{testResult}</span>
          ) : null}
        </div>
      </section>

      {/* Status filter */}
      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Button
            key={f}
            variant={filter === f ? 'default' : 'outline'}
            size="sm"
            onClick={() => setFilter(f)}
          >
            {f === 'all' ? t('filterAll') : t(STATUS_KEYS[f] as never)}
          </Button>
        ))}
      </div>

      {/* Queue */}
      {loading ? (
        <p className="text-muted-foreground text-sm">{t('loading')}</p>
      ) : orders.length === 0 ? (
        <p className="border-border text-muted-foreground rounded-lg border border-dashed p-6 text-center text-sm">
          {t('noOrders')}
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {orders.map((order) => (
            <li
              key={order.id}
              className="border-border bg-card rounded-lg border p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-foreground text-sm font-semibold">
                    {order.contact?.name ?? t('unknownContact')}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {order.contact?.phone ?? ''}
                    {order.service_name ? ` · ${order.service_name}` : ''}
                  </p>
                </div>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${STATUS_BADGE[order.status]}`}
                >
                  {t(STATUS_KEYS[order.status] as never)}
                </span>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <span className="bg-muted text-muted-foreground rounded-md px-2 py-1 text-xs font-medium">
                  {t(SERVICE_TYPE_KEYS[order.service_type] as never)}
                </span>
                <a
                  href={order.service_link}
                  target="_blank"
                  rel="noreferrer"
                  className="text-primary flex min-w-0 flex-1 items-center gap-1 truncate text-sm hover:underline"
                >
                  <Link2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{order.service_link}</span>
                </a>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void copyLink(order)}
                >
                  {copiedId === order.id ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedId === order.id ? t('copied') : t('copyLink')}
                </Button>
              </div>

              <div className="text-muted-foreground mt-3 flex flex-wrap items-center gap-2 text-xs">
                {order.panel_order_id ? (
                  <span>
                    {t('panelOrderId')}:{' '}
                    <span className="text-foreground font-medium">
                      {order.panel_order_id}
                    </span>
                  </span>
                ) : null}
                {order.last_panel_status ? (
                  <span>
                    {t('lastPanelStatus')}: {order.last_panel_status}
                  </span>
                ) : null}
                {order.last_checked_at ? (
                  <span>
                    {t('lastChecked')}:{' '}
                    {new Date(order.last_checked_at).toLocaleString()}
                  </span>
                ) : null}
              </div>

              {(order.status === 'awaiting_order_id' ||
                order.status === 'placed') && (
                <div className="mt-3">
                  <Button
                    size="sm"
                    onClick={() => {
                      setDialogOrder(order);
                      setPanelOrderId(order.panel_order_id ?? '');
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t('addOrderId')}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* Add Order ID dialog */}
      <Dialog
        open={dialogOrder !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDialogOrder(null);
            setPanelOrderId('');
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('addOrderIdTitle')}</DialogTitle>
          </DialogHeader>
          <p className="text-muted-foreground text-sm">{t('addOrderIdHint')}</p>
          <div className="mt-2 flex flex-col gap-1.5">
            <Label htmlFor="panel-order-id">{t('panelOrderId')}</Label>
            <Input
              id="panel-order-id"
              value={panelOrderId}
              onChange={(e) => setPanelOrderId(e.target.value)}
              placeholder={t('orderIdPlaceholder')}
              autoComplete="off"
            />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setDialogOrder(null);
                setPanelOrderId('');
              }}
            >
              {t('cancel')}
            </Button>
            <Button
              onClick={() => void savePanelOrderId()}
              disabled={savingOrderId}
            >
              {savingOrderId ? t('saving') : t('saveOrderId')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Add manual order dialog — three steps in one form: pick the
          customer chat, pick (or paste) the service link, optionally
          add the panel Order ID. Entries created here appear in the
          queue above immediately after saving. */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) resetCreateForm();
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('createTitle')}</DialogTitle>
          </DialogHeader>

          {/* Step 1 — customer chat picker */}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="create-conv-search">{t('createStepChat')}</Label>
            <Input
              id="create-conv-search"
              value={createConvSearch}
              onChange={(e) => setCreateConvSearch(e.target.value)}
              placeholder={t('createSearchPlaceholder')}
              autoComplete="off"
            />
            {createConversationsLoading ? (
              <p className="text-muted-foreground text-xs">
                {t('createLoadingChats')}
              </p>
            ) : createConversationsError ? (
              <p className="text-xs text-red-700">{t('createChatsFailed')}</p>
            ) : createFilteredConversations.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                {t('createNoChats')}
              </p>
            ) : (
              <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
                {createFilteredConversations.map((c) => {
                  const selected = createSelectedConversation?.id === c.id;
                  return (
                    <li key={c.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setCreateSelectedConversation(c);
                          setCreateLink('');
                          setCreateError(null);
                        }}
                        className={`flex w-full flex-col rounded-md border px-3 py-2 text-left ${
                          selected
                            ? 'border-primary bg-primary/5'
                            : 'border-border hover:bg-muted'
                        }`}
                      >
                        <span className="text-foreground text-sm font-medium">
                          {c.contact?.name ||
                            c.contact?.phone ||
                            t('unknownContact')}
                        </span>
                        <span className="text-muted-foreground text-xs">
                          {c.contact?.phone ?? ''}
                          {c.last_message_at
                            ? ` · ${new Date(c.last_message_at).toLocaleString()}`
                            : ''}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Step 2 — service link picker + paste fallback */}
          {createSelectedConversation ? (
            <div className="flex flex-col gap-1.5">
              <Label>{t('createStepLink')}</Label>
              {createLinksLoading ? (
                <p className="text-muted-foreground text-xs">
                  {t('createLoadingLinks')}
                </p>
              ) : createLinksError ? (
                <p className="text-xs text-red-700">{t('createLinksFailed')}</p>
              ) : createLinks.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  {t('createNoLinks')}
                </p>
              ) : (
                <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                  {createLinks.map((url) => (
                    <li key={url}>
                      <button
                        type="button"
                        onClick={() => {
                          setCreateLink(url);
                          setCreateError(null);
                        }}
                        className={`flex w-full items-center gap-1 truncate rounded-md border px-3 py-2 text-left text-sm ${
                          createLink === url
                            ? 'border-primary bg-primary/5 text-foreground'
                            : 'border-border text-primary hover:bg-muted'
                        }`}
                      >
                        <Link2 className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{url}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <Label htmlFor="create-paste-link">
                {t('createPasteLinkLabel')}
              </Label>
              <Input
                id="create-paste-link"
                value={createLink}
                onChange={(e) => {
                  setCreateLink(e.target.value);
                  setCreateError(null);
                }}
                placeholder={t('createPasteLinkPlaceholder')}
                inputMode="url"
                autoComplete="off"
              />
              {createLinkInvalid ? (
                <p className="text-xs text-red-700">{t('createInvalidLink')}</p>
              ) : null}
            </div>
          ) : null}

          {/* Step 3 — panel Order ID, optional */}
          {createSelectedConversation ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="create-panel-order-id">
                {t('createStepOrderId')}
              </Label>
              <Input
                id="create-panel-order-id"
                value={createPanelOrderId}
                onChange={(e) => setCreatePanelOrderId(e.target.value)}
                placeholder={t('orderIdPlaceholder')}
                autoComplete="off"
              />
              <p className="text-muted-foreground text-xs">
                {t('createOrderIdHint')}
              </p>
            </div>
          ) : null}

          {createError ? (
            <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-700">
              {createError}
            </p>
          ) : null}

          <div className="mt-4 flex justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setCreateOpen(false);
                resetCreateForm();
              }}
            >
              {t('cancel')}
            </Button>
            <Button
              onClick={() => void saveManualOrder()}
              disabled={
                createSaving ||
                !canSaveManualOrder(
                  createSelectedConversation?.id ?? null,
                  createLink
                )
              }
            >
              {createSaving ? t('saving') : t('createSave')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
