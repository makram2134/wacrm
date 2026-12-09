'use client';

// ============================================================
// ElevenLabsSettings — Settings → API keys → ElevenLabsOfficial TTS
//
// The ElevenLabsOfficial TTS key (stored encrypted, never shown
// again) and the male/female voice registry. Follows the AiConfig
// patterns in ./ai-config.tsx: password input with show/hide, a
// masked placeholder when a key is stored, fetch + toast feedback,
// admin-only editing via `canEditSettings`.
//
// Worker C owns GET /api/elevenlabs/me (plan / credits / engines)
// and GET /api/elevenlabs/library (voice picker). Both are called
// best-effort here: until those routes land, the status reads
// "unavailable" and the voice_id field accepts a pasted id — the
// section never blocks on them.
// ============================================================

import { useCallback, useEffect, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Eye, EyeOff, Loader2, Trash2 } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  ELEVENLABS_ENGINES,
  type ElevenLabsEngine,
  type ElevenLabsVoiceRow,
} from '@/lib/elevenlabs/voices';

// Keep in sync with ELEVENLABS_DEFAULT_BASE_URL in
// src/lib/elevenlabs/config.ts. This component is client-side and
// must NOT import config.ts — it pulls in the server-only encryption
// helper (node:crypto) via the decrypt import.
const DEFAULT_BASE_URL = 'https://elevenlabsofficial.com';

const MASKED_KEY = '••••••••••••••••';

type Gender = 'male' | 'female';

interface LibraryVoice {
  voice_id: string;
  name: string;
  engine?: string;
  preview_url?: string;
}

interface MeStatus {
  plan?: string;
  credits?: unknown;
  engines?: { engine: string; name?: string; unlocked?: boolean }[];
}

interface VoiceForm {
  voiceId: string;
  engine: ElevenLabsEngine;
  label: string;
  makeDefault: boolean;
  rowId: string | null;
}

const EMPTY_FORM: VoiceForm = {
  voiceId: '',
  engine: 'el',
  label: '',
  makeDefault: false,
  rowId: null,
};

function creditsText(credits: unknown): string {
  if (typeof credits === 'number' || typeof credits === 'string') {
    return String(credits);
  }
  if (credits && typeof credits === 'object') {
    return JSON.stringify(credits);
  }
  return '—';
}

export function ElevenLabsSettings() {
  const t = useTranslations('Settings.elevenlabs');
  const { canEditSettings } = useAuth();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);

  // --- key + base URL -------------------------------------------
  const [configured, setConfigured] = useState(false);
  const [envConfigured, setEnvConfigured] = useState(false);
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE_URL);
  const [apiKey, setApiKey] = useState('');
  const [keyEdited, setKeyEdited] = useState(false);
  const [showKey, setShowKey] = useState(false);

  // --- connection status (Worker C's /api/elevenlabs/me) --------
  const [me, setMe] = useState<MeStatus | null>(null);
  const [meState, setMeState] = useState<'loading' | 'ok' | 'unavailable'>(
    'loading'
  );

  // --- voice registry -------------------------------------------
  const [voices, setVoices] = useState<ElevenLabsVoiceRow[]>([]);
  const [forms, setForms] = useState<Record<Gender, VoiceForm>>({
    male: EMPTY_FORM,
    female: EMPTY_FORM,
  });
  const [savingVoice, setSavingVoice] = useState<Gender | null>(null);
  const [deletingVoice, setDeletingVoice] = useState<string | null>(null);

  // --- library picker (Worker C's /api/elevenlabs/library) ------
  const [library, setLibrary] = useState<Record<Gender, LibraryVoice[]>>({
    male: [],
    female: [],
  });
  const [libraryLoading, setLibraryLoading] = useState<Gender | null>(null);

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/elevenlabs/settings', {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const json = await res.json().catch(() => ({}));
      setConfigured(json.configured === true);
      setEnvConfigured(json.env_configured === true);
      if (typeof json.base_url === 'string' && json.base_url) {
        setBaseUrl(json.base_url);
      }
    } catch {
      // Fail-open: the form stays editable with defaults.
    }
  }, []);

  const loadVoices = useCallback(async () => {
    try {
      const res = await fetch('/api/elevenlabs/voices', { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json().catch(() => ({}));
      if (Array.isArray(json.voices)) {
        const rows = json.voices as ElevenLabsVoiceRow[];
        setVoices(rows);
        setForms((prev) => {
          const next = { ...prev };
          for (const gender of ['male', 'female'] as Gender[]) {
            const row = rows.find((r) => r.gender === gender);
            next[gender] = row
              ? {
                  voiceId: row.voice_id,
                  engine: ELEVENLABS_ENGINES.includes(
                    row.engine as ElevenLabsEngine
                  )
                    ? (row.engine as ElevenLabsEngine)
                    : 'el',
                  label: row.label ?? '',
                  makeDefault: row.is_default,
                  rowId: row.id,
                }
              : EMPTY_FORM;
          }
          return next;
        });
      }
    } catch {
      // Fail-open: the registry section stays editable but empty.
    }
  }, []);

  const loadMe = useCallback(async () => {
    try {
      const res = await fetch('/api/elevenlabs/me', { cache: 'no-store' });
      if (!res.ok) {
        setMeState('unavailable');
        return;
      }
      const json = await res.json().catch(() => ({}));
      setMe(json as MeStatus);
      setMeState('ok');
    } catch {
      setMeState('unavailable');
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      await Promise.all([loadSettings(), loadVoices(), loadMe()]);
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadSettings, loadVoices, loadMe]);

  async function saveSettings() {
    setSaving(true);
    try {
      const body: Record<string, unknown> = { base_url: baseUrl.trim() };
      if (keyEdited && apiKey.trim()) body.api_key = apiKey.trim();
      const res = await fetch('/api/elevenlabs/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('saveFailed'));
        return;
      }
      setConfigured(json.configured === true);
      setApiKey('');
      setKeyEdited(false);
      toast.success(t('saved'));
      void loadMe();
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  async function removeSettings() {
    setRemoving(true);
    try {
      const res = await fetch('/api/elevenlabs/settings', {
        method: 'DELETE',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('removeFailed'));
        return;
      }
      setConfigured(false);
      setApiKey('');
      setKeyEdited(false);
      setBaseUrl(DEFAULT_BASE_URL);
      toast.success(t('removed'));
      void loadMe();
    } catch {
      toast.error(t('removeFailed'));
    } finally {
      setRemoving(false);
    }
  }

  async function loadLibrary(gender: Gender) {
    setLibraryLoading(gender);
    try {
      const res = await fetch(
        `/api/elevenlabs/library?gender=${gender}&per=100`,
        { cache: 'no-store' }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(json.voices)) {
        toast.error(t('libraryLoadFailed'));
        return;
      }
      setLibrary((prev) => ({
        ...prev,
        [gender]: json.voices as LibraryVoice[],
      }));
    } catch {
      toast.error(t('libraryLoadFailed'));
    } finally {
      setLibraryLoading(null);
    }
  }

  function pickLibraryVoice(gender: Gender, voiceId: string) {
    const found = library[gender].find((v) => v.voice_id === voiceId);
    if (!found) return;
    setForms((prev) => ({
      ...prev,
      [gender]: {
        ...prev[gender],
        voiceId: found.voice_id,
        engine:
          found.engine &&
          ELEVENLABS_ENGINES.includes(found.engine as ElevenLabsEngine)
            ? (found.engine as ElevenLabsEngine)
            : prev[gender].engine,
        label: prev[gender].label || found.name,
      },
    }));
  }

  async function saveVoice(gender: Gender) {
    const form = forms[gender];
    if (!form.voiceId.trim()) {
      toast.error(t('invalidVoiceId'));
      return;
    }
    setSavingVoice(gender);
    try {
      const res = await fetch('/api/elevenlabs/voices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gender,
          voice_id: form.voiceId,
          engine: form.engine,
          label: form.label.trim() || null,
          make_default: form.makeDefault,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('voiceSaveFailed'));
        return;
      }
      toast.success(t('voiceSaved'));
      await loadVoices();
    } catch {
      toast.error(t('voiceSaveFailed'));
    } finally {
      setSavingVoice(null);
    }
  }

  async function deleteVoice(gender: Gender) {
    const rowId = forms[gender].rowId;
    if (!rowId) return;
    setDeletingVoice(rowId);
    try {
      const res = await fetch(
        `/api/elevenlabs/voices?id=${encodeURIComponent(rowId)}`,
        { method: 'DELETE' }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('voiceDeleteFailed'));
        return;
      }
      toast.success(t('voiceDeleted'));
      await loadVoices();
    } catch {
      toast.error(t('voiceDeleteFailed'));
    } finally {
      setDeletingVoice(null);
    }
  }

  const setForm = (gender: Gender) => (patch: Partial<VoiceForm>) =>
    setForms((prev) => ({ ...prev, [gender]: { ...prev[gender], ...patch } }));

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="text-primary size-6 animate-spin" />
      </div>
    );
  }

  const unlockedEngines =
    me?.engines?.filter((e) => e.unlocked !== false) ?? [];

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">
            <span className="text-muted-foreground">{t('statusLabel')} </span>
            <span className="text-foreground font-medium">
              {configured ? t('configured') : t('notConfigured')}
            </span>
            {envConfigured && (
              <span className="text-muted-foreground block text-xs">
                {t('envConfiguredNote')}
              </span>
            )}
          </p>

          {meState === 'loading' && (
            <p className="text-muted-foreground text-sm">
              {t('statusLoading')}
            </p>
          )}
          {meState === 'unavailable' && (
            <p className="text-muted-foreground text-sm">
              {t('statusUnavailable')}
            </p>
          )}
          {meState === 'ok' && me && (
            <div className="text-sm">
              <p>
                <span className="text-muted-foreground">
                  {t('statusPlan')}{' '}
                </span>
                <span className="text-foreground font-medium">
                  {me.plan ?? '—'}
                </span>
              </p>
              <p>
                <span className="text-muted-foreground">
                  {t('statusCredits')}{' '}
                </span>
                <span className="text-foreground font-medium">
                  {creditsText(me.credits)}
                </span>
              </p>
              {unlockedEngines.length > 0 && (
                <p>
                  <span className="text-muted-foreground">
                    {t('statusEngines')}{' '}
                  </span>
                  <span className="text-foreground font-medium">
                    {unlockedEngines.map((e) => e.name ?? e.engine).join(', ')}
                  </span>
                </p>
              )}
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="elevenlabs-api-key">{t('apiKeyLabel')}</Label>
            <div className="flex gap-2">
              <Input
                id="elevenlabs-api-key"
                type={showKey ? 'text' : 'password'}
                value={keyEdited ? apiKey : configured ? MASKED_KEY : apiKey}
                placeholder={t('apiKeyPlaceholder')}
                disabled={!canEditSettings}
                autoComplete="off"
                onChange={(e: ChangeEvent<HTMLInputElement>) => {
                  setApiKey(e.target.value);
                  setKeyEdited(true);
                }}
                onFocus={() => {
                  // The masked placeholder is not a key — clear it on
                  // focus so a save never stores the mask as a key.
                  if (configured && !keyEdited) {
                    setApiKey('');
                    setKeyEdited(true);
                  }
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => setShowKey((v) => !v)}
                aria-label={showKey ? t('hideKey') : t('showKey')}
              >
                {showKey ? (
                  <EyeOff className="size-4" />
                ) : (
                  <Eye className="size-4" />
                )}
              </Button>
            </div>
            <p className="text-muted-foreground text-xs">
              {t('encryptionNotice')}
            </p>
          </div>

          <div className="space-y-1">
            <Label htmlFor="elevenlabs-base-url">{t('baseUrlLabel')}</Label>
            <Input
              id="elevenlabs-base-url"
              value={baseUrl}
              placeholder={DEFAULT_BASE_URL}
              disabled={!canEditSettings}
              onChange={(e: ChangeEvent<HTMLInputElement>) =>
                setBaseUrl(e.target.value)
              }
            />
          </div>

          {canEditSettings && (
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => void saveSettings()}
                disabled={saving || removing}
              >
                {saving ? t('saving') : t('save')}
              </Button>
              {configured && (
                <Button
                  variant="outline"
                  onClick={() => void removeSettings()}
                  disabled={saving || removing}
                  className="border-red-500/40 bg-red-500/10 text-red-700 hover:border-red-500/60 hover:bg-red-500/20 hover:text-red-800"
                >
                  {removing ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Trash2 className="size-4" />
                  )}
                  {t('remove')}
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('voicesTitle')}</CardTitle>
          <CardDescription>{t('voicesDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {voices.length === 0 && (
            <p className="text-muted-foreground text-sm">
              {t('emptyRegistryNote')}
            </p>
          )}
          {(['male', 'female'] as Gender[]).map((gender) => {
            const form = forms[gender];
            const options = library[gender];
            return (
              <div key={gender} className="space-y-3">
                <h3 className="text-foreground text-sm font-medium">
                  {gender === 'male' ? t('maleVoice') : t('femaleVoice')}
                  {form.rowId && (
                    <span className="text-muted-foreground ml-2 text-xs font-normal">
                      {form.makeDefault ? t('defaultBadge') : ''}
                    </span>
                  )}
                </h3>

                {options.length === 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!canEditSettings || libraryLoading === gender}
                    onClick={() => void loadLibrary(gender)}
                  >
                    {libraryLoading === gender ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : null}
                    {t('libraryLoad')}
                  </Button>
                ) : (
                  <div className="space-y-1">
                    <Label>{t('libraryLabel')}</Label>
                    <Select
                      value=""
                      onValueChange={(v) => {
                        if (v) pickLibraryVoice(gender, v);
                      }}
                      disabled={!canEditSettings}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder={t('libraryPlaceholder')} />
                      </SelectTrigger>
                      <SelectContent>
                        {options.map((v) => (
                          <SelectItem key={v.voice_id} value={v.voice_id}>
                            {v.name} ({v.voice_id})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <p className="text-muted-foreground text-xs">
                  {t('libraryHint')}
                </p>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={`elevenlabs-${gender}-voice-id`}>
                      {t('voiceIdLabel')}
                    </Label>
                    <Input
                      id={`elevenlabs-${gender}-voice-id`}
                      value={form.voiceId}
                      placeholder={t('voiceIdPlaceholder')}
                      disabled={!canEditSettings}
                      autoComplete="off"
                      onChange={(e: ChangeEvent<HTMLInputElement>) =>
                        setForm(gender)({ voiceId: e.target.value })
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`elevenlabs-${gender}-engine`}>
                      {t('engineLabel')}
                    </Label>
                    <Select
                      value={form.engine}
                      onValueChange={(v) =>
                        setForm(gender)({
                          engine: v as ElevenLabsEngine,
                        })
                      }
                      disabled={!canEditSettings}
                    >
                      <SelectTrigger id={`elevenlabs-${gender}-engine`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {ELEVENLABS_ENGINES.map((e) => (
                          <SelectItem key={e} value={e}>
                            {e}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`elevenlabs-${gender}-label`}>
                      {t('labelLabel')}
                    </Label>
                    <Input
                      id={`elevenlabs-${gender}-label`}
                      value={form.label}
                      placeholder={t('labelPlaceholder')}
                      disabled={!canEditSettings}
                      onChange={(e: ChangeEvent<HTMLInputElement>) =>
                        setForm(gender)({ label: e.target.value })
                      }
                    />
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 pt-6 text-sm">
                    <Checkbox
                      checked={form.makeDefault}
                      disabled={!canEditSettings}
                      onCheckedChange={(checked) =>
                        setForm(gender)({ makeDefault: checked === true })
                      }
                    />
                    {t('setAsDefault')}
                  </label>
                </div>

                {canEditSettings && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      onClick={() => void saveVoice(gender)}
                      disabled={savingVoice === gender}
                    >
                      {savingVoice === gender ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : null}
                      {t('saveVoice')}
                    </Button>
                    {form.rowId && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void deleteVoice(gender)}
                        disabled={deletingVoice === form.rowId}
                        className="border-red-500/40 bg-red-500/10 text-red-700 hover:border-red-500/60 hover:bg-red-500/20 hover:text-red-800"
                      >
                        {deletingVoice === form.rowId ? (
                          <Loader2 className="size-4 animate-spin" />
                        ) : (
                          <Trash2 className="size-4" />
                        )}
                        {t('deleteVoice')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}
