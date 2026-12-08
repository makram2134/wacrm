'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Loader2,
  Network,
  KeyRound,
  Plus,
  Trash2,
  Eye,
  EyeOff,
  ShieldAlert,
} from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTranslations } from 'next-intl';
import type { AiProvider } from '@/lib/ai/types';
import { MANAGER_DOMAIN_LABELS, type ManagerDomain } from '@/lib/ai/domains';

/**
 * HEAD → MANAGER → AGENT hierarchy, managed from Settings → AI.
 *
 * One card with three sections:
 *   1. HEAD — its routing + oversight instructions (its "mind"),
 *      editable. Shows whether the stored text is the default.
 *   2. API KEYS — up to 6 pool keys, encrypted at rest, never
 *      shown. Health per key (last used, last error, cooling down).
 *   3. MANAGERS → AGENTS — one manager per domain, each with its
 *      editable instructions and its single-purpose agents. Each
 *      agent shows its ONE instruction (editable) and its own key
 *      (reassignable; "no key" = pool rotation / primary key).
 *
 * Honest note, shown in the card: multiple keys distribute usage
 * across keys — they do NOT make token limits unlimited.
 */

interface PoolKeyRow {
  id: string;
  label: string;
  provider: AiProvider;
  model: string | null;
  base_url: string | null;
  is_active: boolean;
  last_used_at: string | null;
  last_error: string | null;
  cooldown_until: string | null;
}

interface ManagerRow {
  id: string;
  domain: ManagerDomain;
  name: string;
  instructions: string;
  is_active: boolean;
}

interface AgentRow {
  id: string;
  manager_id: string;
  name: string;
  instruction: string;
  api_key_id: string | null;
  is_active: boolean;
  last_used_at: string | null;
  last_error: string | null;
  cooldown_until: string | null;
}

const NO_KEY = '__no_key__';

export function AiHierarchyCard() {
  const { accountId, accountRole, profileLoading } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const t = useTranslations('Settings.aiConfig');

  const [loading, setLoading] = useState(true);
  const [available, setAvailable] = useState(true);
  const [seeding, setSeeding] = useState(false);

  const [headInstructions, setHeadInstructions] = useState('');
  const [headIsDefault, setHeadIsDefault] = useState(true);
  const [savingHead, setSavingHead] = useState(false);

  const [keys, setKeys] = useState<PoolKeyRow[]>([]);
  const [newKeyLabel, setNewKeyLabel] = useState('');
  const [newKeyProvider, setNewKeyProvider] = useState<AiProvider>('openai_compatible');
  const [newKeyModel, setNewKeyModel] = useState('');
  const [newKeyBaseUrl, setNewKeyBaseUrl] = useState('');
  const [newKeyValue, setNewKeyValue] = useState('');
  const [showNewKey, setShowNewKey] = useState(false);
  const [addingKey, setAddingKey] = useState(false);

  const [managers, setManagers] = useState<ManagerRow[]>([]);
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [managerDrafts, setManagerDrafts] = useState<Record<string, string>>({});
  const [savingManager, setSavingManager] = useState<string | null>(null);
  const [agentDrafts, setAgentDrafts] = useState<Record<string, string>>({});
  const [savingAgent, setSavingAgent] = useState<string | null>(null);
  const [newAgentManagerId, setNewAgentManagerId] = useState('');
  const [newAgentName, setNewAgentName] = useState('');
  const [newAgentInstruction, setNewAgentInstruction] = useState('');
  const [newAgentKeyId, setNewAgentKeyId] = useState(NO_KEY);
  const [addingAgent, setAddingAgent] = useState(false);

  const loadedAccountIdRef = useRef<string | null>(null);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    try {
      const [headRes, keysRes, managersRes, agentsRes] = await Promise.all([
        fetch('/api/ai/head'),
        fetch('/api/ai/keys'),
        fetch('/api/ai/managers'),
        fetch('/api/ai/agents'),
      ]);
      const head = await headRes.json().catch(() => ({}));
      const keysJson = await keysRes.json().catch(() => ({}));
      const managersJson = await managersRes.json().catch(() => ({}));
      const agentsJson = await agentsRes.json().catch(() => ({}));
      if (headRes.ok) {
        setHeadInstructions(head.instructions ?? '');
        setHeadIsDefault(head.is_default ?? true);
      }
      if (keysRes.ok) {
        setKeys(keysJson.keys ?? []);
        setAvailable(keysJson.pool_available !== false);
      }
      if (managersRes.ok) {
        setManagers(managersJson.managers ?? []);
        setAvailable((prev) => prev && managersJson.hierarchy_available !== false);
      }
      if (agentsRes.ok) setAgents(agentsJson.agents ?? []);
    } catch {
      toast.error(t('hierarchy.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void fetchAll();
  }, [accountId, fetchAll]);

  const handleSaveHead = async () => {
    if (!headInstructions.trim()) {
      toast.error(t('hierarchy.headInstructionsRequired'));
      return;
    }
    setSavingHead(true);
    try {
      const res = await fetch('/api/ai/head', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instructions: headInstructions.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setHeadIsDefault(false);
        toast.success(t('hierarchy.saveSuccess'));
      } else {
        toast.error(data.error ?? t('hierarchy.saveFailed'));
      }
    } catch {
      toast.error(t('hierarchy.saveFailed'));
    } finally {
      setSavingHead(false);
    }
  };

  const handleAddKey = async () => {
    if (!newKeyLabel.trim() || newKeyValue.trim().length < 10) {
      toast.error(t('hierarchy.keyFormInvalid'));
      return;
    }
    setAddingKey(true);
    try {
      const res = await fetch('/api/ai/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: newKeyLabel.trim(),
          provider: newKeyProvider,
          model: newKeyModel.trim() || null,
          base_url: newKeyProvider === 'openai_compatible' ? newKeyBaseUrl.trim() : null,
          api_key: newKeyValue.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setKeys((prev) => [...prev, data.key]);
        setNewKeyLabel('');
        setNewKeyModel('');
        setNewKeyBaseUrl('');
        setNewKeyValue('');
        toast.success(t('hierarchy.keyAdded'));
      } else {
        toast.error(data.error ?? t('hierarchy.saveFailed'));
      }
    } catch {
      toast.error(t('hierarchy.saveFailed'));
    } finally {
      setAddingKey(false);
    }
  };

  const handleDeleteKey = async (id: string) => {
    const res = await fetch(`/api/ai/keys?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setKeys((prev) => prev.filter((k) => k.id !== id));
      toast.success(t('hierarchy.keyRemoved'));
    } else {
      const data = await res.json().catch(() => ({}));
      toast.error(data.error ?? t('hierarchy.saveFailed'));
    }
  };

  const handleSeed = async () => {
    setSeeding(true);
    try {
      const res = await fetch('/api/ai/managers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seed_defaults: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        toast.success(t('hierarchy.seedSuccess'));
        await fetchAll();
      } else {
        toast.error(data.error ?? t('hierarchy.saveFailed'));
      }
    } catch {
      toast.error(t('hierarchy.saveFailed'));
    } finally {
      setSeeding(false);
    }
  };

  const handleSaveManager = async (manager: ManagerRow) => {
    const draft = managerDrafts[manager.id] ?? manager.instructions;
    if (!draft.trim()) {
      toast.error(t('hierarchy.managerInstructionsRequired'));
      return;
    }
    setSavingManager(manager.id);
    try {
      const res = await fetch('/api/ai/managers', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: manager.id, instructions: draft.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setManagers((prev) =>
          prev.map((m) => (m.id === manager.id ? data.manager : m)),
        );
        toast.success(t('hierarchy.saveSuccess'));
      } else {
        toast.error(data.error ?? t('hierarchy.saveFailed'));
      }
    } catch {
      toast.error(t('hierarchy.saveFailed'));
    } finally {
      setSavingManager(null);
    }
  };

  const handleDeleteManager = async (id: string) => {
    const res = await fetch(`/api/ai/managers?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setManagers((prev) => prev.filter((m) => m.id !== id));
      setAgents((prev) => prev.filter((a) => a.manager_id !== id));
      toast.success(t('hierarchy.managerRemoved'));
    } else {
      const data = await res.json().catch(() => ({}));
      toast.error(data.error ?? t('hierarchy.saveFailed'));
    }
  };

  const handleSaveAgentInstruction = async (agent: AgentRow) => {
    const draft = agentDrafts[agent.id] ?? agent.instruction;
    if (!draft.trim()) {
      toast.error(t('hierarchy.agentInstructionRequired'));
      return;
    }
    setSavingAgent(agent.id);
    try {
      const res = await fetch('/api/ai/agents', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: agent.id, instruction: draft.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setAgents((prev) =>
          prev.map((a) => (a.id === agent.id ? data.agent : a)),
        );
        toast.success(t('hierarchy.saveSuccess'));
      } else {
        toast.error(data.error ?? t('hierarchy.saveFailed'));
      }
    } catch {
      toast.error(t('hierarchy.saveFailed'));
    } finally {
      setSavingAgent(null);
    }
  };

  const handleReassignAgentKey = async (agent: AgentRow, keyId: string) => {
    const res = await fetch('/api/ai/agents', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: agent.id,
        api_key_id: keyId === NO_KEY ? null : keyId,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      setAgents((prev) =>
        prev.map((a) => (a.id === agent.id ? data.agent : a)),
      );
      toast.success(t('hierarchy.saveSuccess'));
    } else {
      toast.error(data.error ?? t('hierarchy.saveFailed'));
    }
  };

  const handleDeleteAgent = async (id: string) => {
    const res = await fetch(`/api/ai/agents?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setAgents((prev) => prev.filter((a) => a.id !== id));
      toast.success(t('hierarchy.agentRemoved'));
    } else {
      const data = await res.json().catch(() => ({}));
      toast.error(data.error ?? t('hierarchy.saveFailed'));
    }
  };

  const handleAddAgent = async () => {
    if (!newAgentManagerId || !newAgentName.trim() || !newAgentInstruction.trim()) {
      toast.error(t('hierarchy.agentFormInvalid'));
      return;
    }
    setAddingAgent(true);
    try {
      const res = await fetch('/api/ai/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manager_id: newAgentManagerId,
          name: newAgentName.trim(),
          instruction: newAgentInstruction.trim(),
          api_key_id: newAgentKeyId === NO_KEY ? null : newAgentKeyId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setAgents((prev) => [...prev, data.agent]);
        setNewAgentName('');
        setNewAgentInstruction('');
        setNewAgentKeyId(NO_KEY);
        toast.success(t('hierarchy.agentAdded'));
      } else {
        toast.error(data.error ?? t('hierarchy.saveFailed'));
      }
    } catch {
      toast.error(t('hierarchy.saveFailed'));
    } finally {
      setAddingAgent(false);
    }
  };

  if (loading || profileLoading) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('loading')}
      </div>
    );
  }

  const disabled = !canEdit;
  const keyHealth = (key: PoolKeyRow) => {
    if (key.cooldown_until && new Date(key.cooldown_until).getTime() > Date.now()) {
      return t('hierarchy.keyCoolingDown');
    }
    if (key.last_error) return t('hierarchy.keyLastError', { error: key.last_error });
    return t('hierarchy.keyHealthy');
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Network className="h-4 w-4 text-primary" /> {t('hierarchy.title')}
          </CardTitle>
          <CardDescription>{t('hierarchy.description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-300">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            {t('hierarchy.honestLimits')}
          </p>
          {!available && (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
              {t('hierarchy.notInstalled')}
            </p>
          )}
          {!canEdit && (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
              {t('adminOnlyConfig')}
            </p>
          )}

          {/* HEAD */}
          <div className="space-y-2">
            <Label htmlFor="head-instructions">
              {t('hierarchy.headTitle')}{' '}
              <span className="font-normal text-muted-foreground">
                {headIsDefault
                  ? t('hierarchy.headIsDefault')
                  : t('hierarchy.headCustom')}
              </span>
            </Label>
            <Textarea
              id="head-instructions"
              value={headInstructions}
              onChange={(e) => setHeadInstructions(e.target.value)}
              rows={7}
              disabled={disabled}
            />
            <div className="flex justify-end">
              <Button onClick={handleSaveHead} disabled={disabled || savingHead} size="sm">
                {savingHead && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t('save')}
              </Button>
            </div>
          </div>

          {/* API KEYS */}
          <div className="space-y-3 border-t border-border pt-4">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-primary" />
              <p className="text-sm font-medium">
                {t('hierarchy.keysTitle')} ({keys.length}/6)
              </p>
            </div>
            {keys.length === 0 && (
              <p className="text-sm text-muted-foreground">{t('hierarchy.noKeys')}</p>
            )}
            {keys.map((key) => (
              <div
                key={key.id}
                className="flex items-start justify-between gap-3 rounded-md border border-border p-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {key.label}{' '}
                    <span className="font-normal text-muted-foreground">
                      · {key.provider}
                      {key.model ? ` · ${key.model}` : ''}
                    </span>
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {keyHealth(key)}
                    {key.last_used_at &&
                      ` · ${t('hierarchy.keyLastUsed', { time: key.last_used_at })}`}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleDeleteKey(key.id)}
                  disabled={disabled}
                  className="text-destructive hover:text-destructive"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="new-key-label">{t('hierarchy.keyLabel')}</Label>
                <Input
                  id="new-key-label"
                  value={newKeyLabel}
                  onChange={(e) => setNewKeyLabel(e.target.value)}
                  placeholder="Gemini key 2"
                  disabled={disabled || keys.length >= 6}
                />
              </div>
              <div className="space-y-2">
                <Label>{t('provider')}</Label>
                <Select
                  value={newKeyProvider}
                  onValueChange={(v) => setNewKeyProvider(v as AiProvider)}
                  disabled={disabled || keys.length >= 6}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="openai">OpenAI</SelectItem>
                    <SelectItem value="anthropic">Anthropic (Claude)</SelectItem>
                    <SelectItem value="openai_compatible">
                      {t('providerOpenAiCompatible')}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="new-key-model">{t('model')}</Label>
                <Input
                  id="new-key-model"
                  value={newKeyModel}
                  onChange={(e) => setNewKeyModel(e.target.value)}
                  placeholder="gemini-2.5-flash"
                  disabled={disabled || keys.length >= 6}
                />
              </div>
              {newKeyProvider === 'openai_compatible' && (
                <div className="space-y-2">
                  <Label htmlFor="new-key-base-url">{t('baseUrl')}</Label>
                  <Input
                    id="new-key-base-url"
                    value={newKeyBaseUrl}
                    onChange={(e) => setNewKeyBaseUrl(e.target.value)}
                    placeholder="https://generativelanguage.googleapis.com/v1beta/openai/"
                    disabled={disabled || keys.length >= 6}
                    autoComplete="off"
                  />
                </div>
              )}
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="new-key-value">{t('apiKey')}</Label>
                <div className="relative">
                  <Input
                    id="new-key-value"
                    type={showNewKey ? 'text' : 'password'}
                    value={newKeyValue}
                    onChange={(e) => setNewKeyValue(e.target.value)}
                    placeholder={t('hierarchy.keyPlaceholder')}
                    disabled={disabled || keys.length >= 6}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNewKey((s) => !s)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    tabIndex={-1}
                  >
                    {showNewKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
                <p className="text-xs text-muted-foreground">{t('encryptionNotice')}</p>
              </div>
            </div>
            <div className="flex justify-end">
              <Button
                onClick={handleAddKey}
                disabled={disabled || addingKey || keys.length >= 6}
                size="sm"
              >
                {addingKey ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Plus className="mr-2 h-4 w-4" />
                )}
                {t('hierarchy.addKey')}
              </Button>
            </div>
          </div>

          {/* MANAGERS + AGENTS */}
          <div className="space-y-4 border-t border-border pt-4">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm font-medium">{t('hierarchy.managersTitle')}</p>
              {managers.length === 0 && (
                <Button onClick={handleSeed} disabled={disabled || seeding} size="sm">
                  {seeding && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {t('hierarchy.seedDefaults')}
                </Button>
              )}
            </div>
            {managers.length === 0 && (
              <p className="text-sm text-muted-foreground">
                {t('hierarchy.noManagers')}
              </p>
            )}
            {managers.map((manager) => {
              const managerAgents = agents.filter((a) => a.manager_id === manager.id);
              return (
                <div
                  key={manager.id}
                  className="space-y-3 rounded-md border border-border p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium">
                        {manager.name}{' '}
                        <span className="font-normal text-muted-foreground">
                          · {MANAGER_DOMAIN_LABELS[manager.domain] ?? manager.domain}
                        </span>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t('hierarchy.managerAgents', { count: managerAgents.length })}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void handleDeleteManager(manager.id)}
                      disabled={disabled}
                      className="text-destructive hover:text-destructive"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                  <div className="space-y-2">
                    <Label>{t('hierarchy.managerInstructions')}</Label>
                    <Textarea
                      value={managerDrafts[manager.id] ?? manager.instructions}
                      onChange={(e) =>
                        setManagerDrafts((prev) => ({
                          ...prev,
                          [manager.id]: e.target.value,
                        }))
                      }
                      rows={4}
                      disabled={disabled}
                    />
                    <div className="flex justify-end">
                      <Button
                        onClick={() => void handleSaveManager(manager)}
                        disabled={disabled || savingManager === manager.id}
                        size="sm"
                        variant="outline"
                      >
                        {savingManager === manager.id && (
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        )}
                        {t('save')}
                      </Button>
                    </div>
                  </div>

                  {managerAgents.map((agent) => {
                    const key = keys.find((k) => k.id === agent.api_key_id);
                    return (
                      <div
                        key={agent.id}
                        className="space-y-2 rounded-md border border-border bg-muted/30 p-3"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <p className="text-sm font-medium">
                            {agent.name}{' '}
                            <span className="font-normal text-muted-foreground">
                              · {t('hierarchy.agentKey', {
                                key: key ? key.label : t('hierarchy.agentNoKey'),
                              })}
                            </span>
                          </p>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void handleDeleteAgent(agent.id)}
                            disabled={disabled}
                            className="text-destructive hover:text-destructive"
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                        {agent.last_error && (
                          <p className="text-xs text-destructive">
                            {t('hierarchy.agentLastError', { error: agent.last_error })}
                          </p>
                        )}
                        <Label>{t('hierarchy.agentInstruction')}</Label>
                        <Textarea
                          value={agentDrafts[agent.id] ?? agent.instruction}
                          onChange={(e) =>
                            setAgentDrafts((prev) => ({
                              ...prev,
                              [agent.id]: e.target.value,
                            }))
                          }
                          rows={3}
                          disabled={disabled}
                        />
                        <div className="flex flex-wrap items-end justify-between gap-2">
                          <div className="space-y-1">
                            <Label>{t('hierarchy.agentKeyLabel')}</Label>
                            <Select
                              value={agent.api_key_id ?? NO_KEY}
                              onValueChange={(v) =>
                                void handleReassignAgentKey(agent, v ?? NO_KEY)
                              }
                              disabled={disabled}
                            >
                              <SelectTrigger className="w-56">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value={NO_KEY}>
                                  {t('hierarchy.agentNoKey')}
                                </SelectItem>
                                {keys.map((k) => (
                                  <SelectItem key={k.id} value={k.id}>
                                    {k.label} · {k.provider}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <Button
                            onClick={() => void handleSaveAgentInstruction(agent)}
                            disabled={disabled || savingAgent === agent.id}
                            size="sm"
                            variant="outline"
                          >
                            {savingAgent === agent.id && (
                              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                            )}
                            {t('save')}
                          </Button>
                        </div>
                      </div>
                    );
                  })}

                  {/* Add agent under this manager */}
                  <div className="space-y-2 rounded-md border border-dashed border-border p-3">
                    <p className="text-sm font-medium">{t('hierarchy.addAgent')}</p>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Input
                        value={newAgentManagerId === manager.id ? newAgentName : ''}
                        onChange={(e) => {
                          setNewAgentManagerId(manager.id);
                          setNewAgentName(e.target.value);
                        }}
                        placeholder={t('hierarchy.agentNamePlaceholder')}
                        disabled={disabled}
                      />
                      <Select
                        value={
                          newAgentManagerId === manager.id ? newAgentKeyId : NO_KEY
                        }
                        onValueChange={(v) => {
                          setNewAgentManagerId(manager.id);
                          setNewAgentKeyId(v ?? NO_KEY);
                        }}
                        disabled={disabled}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_KEY}>
                            {t('hierarchy.agentNoKey')}
                          </SelectItem>
                          {keys.map((k) => (
                            <SelectItem key={k.id} value={k.id}>
                              {k.label} · {k.provider}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <Textarea
                      value={
                        newAgentManagerId === manager.id ? newAgentInstruction : ''
                      }
                      onChange={(e) => {
                        setNewAgentManagerId(manager.id);
                        setNewAgentInstruction(e.target.value);
                      }}
                      placeholder={t('hierarchy.agentInstructionPlaceholder')}
                      rows={2}
                      disabled={disabled}
                    />
                    <div className="flex justify-end">
                      <Button
                        onClick={handleAddAgent}
                        disabled={
                          disabled || addingAgent || newAgentManagerId !== manager.id
                        }
                        size="sm"
                      >
                        {addingAgent && newAgentManagerId === manager.id && (
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        )}
                        <Plus className="mr-2 h-4 w-4" />
                        {t('hierarchy.addAgent')}
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
