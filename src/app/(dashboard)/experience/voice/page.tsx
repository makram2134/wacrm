"use client";

import { useState, useEffect, useCallback } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Mic, AudioLines, CalendarClock, ClipboardList, Upload } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { uploadAccountMedia } from "@/lib/storage/upload-media";
import {
  isUpcomingAppointment,
  type AppointmentStatus,
} from "@/lib/experience/appointments";
import type { VoiceOrderItem } from "@/lib/experience/voice-ordering";

/** Chat-media bucket (migration 023) — the clone sample is stored
 *  there like any other agent-uploaded audio. */
const SAMPLE_BUCKET = "chat-media";

interface ContactOption {
  id: string;
  name?: string | null;
  phone: string;
}

interface AppointmentRow {
  id: string;
  contact_id: string;
  scheduled_at: string;
  purpose: string | null;
  status: AppointmentStatus;
  contact?: { id: string; name?: string | null; phone?: string | null } | null;
}

interface OrderDraftRow {
  id: string;
  contact_id: string;
  conversation_id: string | null;
  items: VoiceOrderItem[];
  source: string;
  status: string;
  transcript: string | null;
  created_at: string;
  contact?: { id: string; name?: string | null; phone?: string | null } | null;
}

function probeAudioDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio(url);
    audio.onloadedmetadata = () => {
      URL.revokeObjectURL(url);
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) {
        reject(new Error("unreadable"));
      } else {
        resolve(audio.duration);
      }
    };
    audio.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("unreadable"));
    };
  });
}

/**
 * Experience → Voice: TTS provider status, voice-clone sample
 * status + upload slot, appointments list, and voice-order
 * drafts awaiting an agent's confirm/cancel.
 *
 * Honest limits, shown on the page itself: no TTS provider is
 * configured (replies cannot go out as voice notes yet), and the
 * voice clone cannot speak until the user sends a 1–2 minute
 * voice sample AND a provider verifies it.
 */
export default function VoiceSettingsPage() {
  const t = useTranslations("Experience.voice");
  const supabase = createClient();

  const [ttsStatus, setTtsStatus] = useState<{
    configured: boolean;
    enabled: boolean;
    provider: string | null;
    message: string;
  } | null>(null);
  const [cloneStatus, setCloneStatus] = useState<{
    status: string;
    can_enable: boolean;
    clone_sample_url: string | null;
    label: string;
  } | null>(null);
  const [appointments, setAppointments] = useState<AppointmentRow[]>([]);
  const [drafts, setDrafts] = useState<OrderDraftRow[]>([]);
  const [contacts, setContacts] = useState<ContactOption[]>([]);

  const [uploadingSample, setUploadingSample] = useState(false);
  const [togglingClone, setTogglingClone] = useState(false);
  const [creatingAppt, setCreatingAppt] = useState(false);
  const [apptContactId, setApptContactId] = useState("");
  const [apptWhen, setApptWhen] = useState("");
  const [apptPurpose, setApptPurpose] = useState("");
  const [busyDraftId, setBusyDraftId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    const [ttsRes, cloneRes, apptRes, draftRes] = await Promise.all([
      fetch("/api/experience/tts"),
      fetch("/api/experience/voice-clone"),
      fetch("/api/experience/appointments?limit=100"),
      fetch("/api/experience/order-drafts?status=draft&limit=50"),
    ]);
    if (ttsRes.ok) setTtsStatus(await ttsRes.json().catch(() => null));
    if (cloneRes.ok) setCloneStatus(await cloneRes.json().catch(() => null));
    if (apptRes.ok) {
      const data = await apptRes.json().catch(() => ({}));
      setAppointments((data.appointments ?? []) as AppointmentRow[]);
    }
    if (draftRes.ok) {
      const data = await draftRes.json().catch(() => ({}));
      setDrafts((data.order_drafts ?? []) as OrderDraftRow[]);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    let cancelled = false;
    void supabase
      .from("contacts")
      .select("id, name, phone")
      .order("name", { ascending: true })
      .limit(200)
      .then(({ data, error }) => {
        if (!cancelled && !error) {
          setContacts((data ?? []) as ContactOption[]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [supabase]);

  const handleSampleFile = useCallback(
    async (file: File | undefined) => {
      if (!file || uploadingSample) return;
      setUploadingSample(true);
      try {
        let seconds: number;
        try {
          seconds = await probeAudioDuration(file);
        } catch {
          toast.error(t("sampleUnreadable"));
          return;
        }
        const { publicUrl } = await uploadAccountMedia(SAMPLE_BUCKET, file);
        const res = await fetch("/api/experience/voice-clone", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "sample",
            duration_seconds: Math.round(seconds),
            mime_type: file.type,
            size_bytes: file.size,
            sample_url: publicUrl,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toast.error(data.error ?? t("sampleUploadFailed"));
          return;
        }
        setCloneStatus(data);
        toast.success(t("sampleUploaded"));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("sampleUploadFailed"));
      } finally {
        setUploadingSample(false);
      }
    },
    [uploadingSample, t],
  );

  const handleToggleClone = useCallback(async () => {
    if (!cloneStatus || togglingClone) return;
    const enabling = cloneStatus.status !== "ready";
    if (enabling && !cloneStatus.can_enable) {
      toast.error(t("cloneNotReady"));
      return;
    }
    setTogglingClone(true);
    try {
      const res = await fetch("/api/experience/voice-clone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "enable", enabled: enabling }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t("cloneToggleFailed"));
        return;
      }
      setCloneStatus(data);
    } catch {
      toast.error(t("cloneToggleFailed"));
    } finally {
      setTogglingClone(false);
    }
  }, [cloneStatus, togglingClone, t]);

  const handleCreateAppointment = useCallback(async () => {
    if (!apptContactId || !apptWhen || creatingAppt) return;
    setCreatingAppt(true);
    try {
      const res = await fetch("/api/experience/appointments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contact_id: apptContactId,
          scheduled_at: new Date(apptWhen).toISOString(),
          purpose: apptPurpose.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t("appointmentCreateFailed"));
        return;
      }
      setAppointments((prev) => [data.appointment, ...prev]);
      setApptWhen("");
      setApptPurpose("");
      toast.success(t("appointmentCreated"));
    } catch {
      toast.error(t("appointmentCreateFailed"));
    } finally {
      setCreatingAppt(false);
    }
  }, [apptContactId, apptWhen, apptPurpose, creatingAppt, t]);

  const handleAppointmentStatus = useCallback(
    async (id: string, status: "completed" | "cancelled") => {
      const res = await fetch(`/api/experience/appointments/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t("appointmentUpdateFailed"));
        return;
      }
      setAppointments((prev) =>
        prev.map((a) => (a.id === id ? data.appointment : a)),
      );
    },
    [t],
  );

  const handleDraft = useCallback(
    async (id: string, action: "confirm" | "cancel") => {
      setBusyDraftId(id);
      try {
        const res = await fetch(
          `/api/experience/order-drafts/${id}/${action}`,
          { method: "POST" },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toast.error(data.error ?? t("draftActionFailed"));
          return;
        }
        setDrafts((prev) => prev.filter((d) => d.id !== id));
        toast.success(
          action === "confirm" ? t("draftConfirmed") : t("draftCancelled"),
        );
      } catch {
        toast.error(t("draftActionFailed"));
      } finally {
        setBusyDraftId(null);
      }
    },
    [t],
  );

  const upcoming = appointments.filter((a) => isUpcomingAppointment(a));
  const other = appointments.filter((a) => !isUpcomingAppointment(a));

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        {/* TTS voice reply */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AudioLines className="h-5 w-5" />
              {t("ttsTitle")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {ttsStatus === null ? (
              <p className="text-sm text-muted-foreground">{t("loading")}</p>
            ) : (
              <>
                <p className="text-sm">
                  {t("ttsProvider")}:{" "}
                  <span className="font-medium">
                    {ttsStatus.provider ?? t("ttsNoProvider")}
                  </span>
                </p>
                <p
                  className={
                    ttsStatus.configured
                      ? "text-sm text-foreground"
                      : "text-sm text-amber-600"
                  }
                >
                  {ttsStatus.message}
                </p>
              </>
            )}
          </CardContent>
        </Card>

        {/* Voice clone */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Mic className="h-5 w-5" />
              {t("cloneTitle")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {cloneStatus === null ? (
              <p className="text-sm text-muted-foreground">{t("loading")}</p>
            ) : (
              <>
                <p className="text-sm">{cloneStatus.label}</p>
                <p className="text-xs text-muted-foreground">
                  {t("cloneSampleHint")}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    htmlFor="clone-sample"
                    className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md bg-primary px-3 text-sm text-primary-foreground hover:bg-primary/90"
                  >
                    <Upload className="h-4 w-4" />
                    {uploadingSample ? t("uploading") : t("uploadSample")}
                  </label>
                  <input
                    id="clone-sample"
                    type="file"
                    accept="audio/*"
                    className="hidden"
                    disabled={uploadingSample}
                    onChange={(e) => {
                      void handleSampleFile(e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />
                  <Button
                    variant="outline"
                    disabled={
                      togglingClone ||
                      (!cloneStatus.can_enable &&
                        cloneStatus.status !== "ready")
                    }
                    onClick={handleToggleClone}
                  >
                    {cloneStatus.status === "ready"
                      ? t("cloneDisable")
                      : t("cloneEnable")}
                  </Button>
                </div>
                {cloneStatus.clone_sample_url && (
                  <audio
                    src={cloneStatus.clone_sample_url}
                    controls
                    className="w-full"
                  />
                )}
              </>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Appointments */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CalendarClock className="h-5 w-5" />
            {t("appointmentsTitle")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 md:grid-cols-[1fr_1fr_1fr_auto] md:items-end">
            <div className="space-y-1">
              <Label htmlFor="appt-contact">{t("appointmentContact")}</Label>
              <select
                id="appt-contact"
                value={apptContactId}
                onChange={(e) => setApptContactId(e.target.value)}
                className="h-9 w-full rounded-md border border-border bg-muted px-3 text-sm"
              >
                <option value="">{t("appointmentContactPlaceholder")}</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name ? `${c.name} (${c.phone})` : c.phone}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="appt-when">{t("appointmentWhen")}</Label>
              <Input
                id="appt-when"
                type="datetime-local"
                value={apptWhen}
                onChange={(e) => setApptWhen(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="appt-purpose">{t("appointmentPurpose")}</Label>
              <Input
                id="appt-purpose"
                value={apptPurpose}
                maxLength={500}
                placeholder={t("appointmentPurposePlaceholder")}
                onChange={(e) => setApptPurpose(e.target.value)}
              />
            </div>
            <Button
              disabled={!apptContactId || !apptWhen || creatingAppt}
              onClick={handleCreateAppointment}
            >
              {t("appointmentBook")}
            </Button>
          </div>

          {upcoming.length === 0 && other.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("appointmentsEmpty")}
            </p>
          ) : (
            <ul className="space-y-2">
              {[...upcoming, ...other].map((a) => (
                <li
                  key={a.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {a.contact?.name ?? a.contact?.phone ?? a.contact_id}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {new Date(a.scheduled_at).toLocaleString()}
                      {a.purpose ? ` — ${a.purpose}` : ""}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t(`appointmentStatus.${a.status}`)}
                    </p>
                  </div>
                  {a.status === "booked" && (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void handleAppointmentStatus(a.id, "completed")
                        }
                      >
                        {t("appointmentComplete")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void handleAppointmentStatus(a.id, "cancelled")
                        }
                      >
                        {t("appointmentCancel")}
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Voice-order drafts awaiting confirm */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ClipboardList className="h-5 w-5" />
            {t("draftsTitle")}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {drafts.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("draftsEmpty")}</p>
          ) : (
            <ul className="space-y-2">
              {drafts.map((d) => (
                <li
                  key={d.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {d.contact?.name ?? d.contact?.phone ?? d.contact_id}
                    </p>
                    {d.items.map((item, i) => (
                      <p key={i} className="text-xs text-muted-foreground">
                        {item.service_name} × {item.quantity} — Rs{" "}
                        {item.total_rs}
                        {item.price_tier_choice_needed
                          ? ` (${t("draftTierChoice")})`
                          : ""}
                      </p>
                    ))}
                    {d.transcript && (
                      <p className="mt-1 text-xs italic text-muted-foreground">
                        “{d.transcript}”
                      </p>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      disabled={busyDraftId === d.id}
                      onClick={() => void handleDraft(d.id, "confirm")}
                    >
                      {t("draftConfirm")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busyDraftId === d.id}
                      onClick={() => void handleDraft(d.id, "cancel")}
                    >
                      {t("draftCancel")}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
