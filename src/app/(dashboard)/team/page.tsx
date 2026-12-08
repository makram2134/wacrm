'use client';

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Users } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/dashboard/skeleton';
import type { ShiftStatus } from '@/lib/team/shift-status';
import type { MemberWorkload } from '@/lib/team/workload';
import type { AgentPerformance } from '@/lib/team/performance';

interface ShiftMember {
  user_id: string;
  full_name: string | null;
  email: string | null;
  account_role: string | null;
  status: ShiftStatus;
}

interface RoutingState {
  enabled: boolean;
  max_open_chats: number;
  last_user_id: string | null;
  eligible_user_ids: string[];
}

const SHIFT_STATUSES: ShiftStatus[] = ['available', 'busy', 'offline'];

/**
 * Team hub (/team): shift status, round-robin routing, workload
 * and agent performance in one place.
 *
 *   - Every agent sets their own shift status; admins may change
 *     anyone's (the per-row selector is admin-only).
 *   - Round-robin toggle + open-chat cap are admin-only.
 *   - Workload lists open chats per member against the cap.
 *   - Performance is computed from existing messages/orders —
 *     replies sent, orders created, average first-response time.
 *
 * NOTE: the dashboard navigation entry for /team is not added
 * here — the shell/nav file is outside this feature's scope.
 */
export default function TeamPage() {
  const t = useTranslations('Team');
  const tStatus = useTranslations('Team.shiftStatus');
  const format = useFormatter();
  const { user, canManageMembers, isViewer } = useAuth();

  const [members, setMembers] = useState<ShiftMember[] | null>(null);
  const [routing, setRouting] = useState<RoutingState | null>(null);
  const [workload, setWorkload] = useState<MemberWorkload[] | null>(null);
  const [performance, setPerformance] = useState<AgentPerformance[] | null>(
    null
  );
  const [days, setDays] = useState(30);
  const [loading, setLoading] = useState(true);
  const [capInput, setCapInput] = useState('10');
  const [savingCap, setSavingCap] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const [shiftsRes, assignRes, workloadRes] = await Promise.all([
        fetch('/api/team/shifts'),
        fetch('/api/team/assign'),
        fetch('/api/team/workload'),
      ]);
      const shiftsBody = await shiftsRes.json().catch(() => ({}));
      const assignBody = await assignRes.json().catch(() => ({}));
      const workloadBody = await workloadRes.json().catch(() => ({}));
      if (shiftsRes.ok) setMembers(shiftsBody.members ?? []);
      if (assignRes.ok) {
        setRouting(assignBody);
        setCapInput(String(assignBody.max_open_chats ?? 10));
      }
      if (workloadRes.ok) setWorkload(workloadBody.members ?? []);
      if (!shiftsRes.ok || !assignRes.ok || !workloadRes.ok) {
        toast.error(t('loadFailed'));
      }
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  const loadPerformance = useCallback(
    async (windowDays: number) => {
      try {
        const res = await fetch(`/api/team/performance?days=${windowDays}`);
        const body = await res.json().catch(() => ({}));
        if (res.ok) setPerformance(body.agents ?? []);
        else toast.error(t('loadFailed'));
      } catch {
        toast.error(t('loadFailed'));
      }
    },
    [t]
  );

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    loadPerformance(days);
  }, [days, loadPerformance]);

  const myStatus = members?.find((m) => m.user_id === user?.id)?.status;

  async function changeShift(targetUserId: string, status: ShiftStatus) {
    const previous = members;
    setMembers((list) =>
      list
        ? list.map((m) => (m.user_id === targetUserId ? { ...m, status } : m))
        : list
    );
    try {
      const res = await fetch('/api/team/shifts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: targetUserId, status }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? t('saveFailed'));
      }
      toast.success(t('shiftSaved'));
      loadAll();
    } catch (error) {
      setMembers(previous ?? null);
      toast.error(error instanceof Error ? error.message : t('saveFailed'));
    }
  }

  async function toggleRouting(enabled: boolean) {
    const previous = routing;
    setRouting((r) => (r ? { ...r, enabled } : r));
    try {
      const res = await fetch('/api/team/assign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? t('saveFailed'));
      }
      toast.success(t('routingSaved'));
    } catch (error) {
      setRouting(previous);
      toast.error(error instanceof Error ? error.message : t('saveFailed'));
    }
  }

  async function saveCap() {
    const value = Number(capInput);
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      toast.error(t('capInvalid'));
      return;
    }
    setSavingCap(true);
    try {
      const res = await fetch('/api/team/workload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_open_chats: value }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? t('saveFailed'));
      }
      toast.success(t('capSaved'));
      loadAll();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('saveFailed'));
    } finally {
      setSavingCap(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Users className="text-primary h-6 w-6" />
        <h1 className="text-foreground text-2xl font-bold tracking-tight">
          {t('title')}
        </h1>
      </div>
      <p className="text-muted-foreground text-sm">{t('description')}</p>

      {loading ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{t('shiftsTitle')}</CardTitle>
              <CardDescription>{t('shiftsDescription')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {!isViewer && user && myStatus && (
                <div className="flex flex-wrap items-center gap-3">
                  <Label htmlFor="my-shift">{t('myShift')}</Label>
                  <Select
                    value={myStatus}
                    onValueChange={(v) =>
                      changeShift(user.id, v as ShiftStatus)
                    }
                  >
                    <SelectTrigger id="my-shift" className="w-44">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SHIFT_STATUSES.map((status) => (
                        <SelectItem key={status} value={status}>
                          {tStatus(status)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <span className="text-muted-foreground text-sm">
                    {t('shiftHint')}
                  </span>
                </div>
              )}

              {canManageMembers && routing && (
                <div className="flex flex-wrap items-center gap-6 border-t pt-4">
                  <div className="flex items-center gap-3">
                    <Switch
                      id="round-robin"
                      checked={routing.enabled}
                      onCheckedChange={toggleRouting}
                    />
                    <Label htmlFor="round-robin">{t('roundRobin')}</Label>
                  </div>
                  <div className="flex items-center gap-2">
                    <Label htmlFor="cap">{t('capLabel')}</Label>
                    <Input
                      id="cap"
                      type="number"
                      min={1}
                      max={100}
                      value={capInput}
                      onChange={(e) => setCapInput(e.target.value)}
                      className="w-20"
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={saveCap}
                      disabled={savingCap}
                    >
                      {t('save')}
                    </Button>
                  </div>
                  <span className="text-muted-foreground text-sm">
                    {t('eligibleCount', {
                      count: routing.eligible_user_ids.length,
                    })}
                  </span>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t('workloadTitle')}</CardTitle>
              <CardDescription>
                {t('workloadDescription', {
                  cap: routing?.max_open_chats ?? 10,
                })}
              </CardDescription>
            </CardHeader>
            <CardContent className="px-2">
              {!workload ? (
                <Skeleton className="mx-2 h-40" />
              ) : workload.length === 0 ? (
                <p className="text-muted-foreground px-2 text-sm">
                  {t('noMembers')}
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('member')}</TableHead>
                      <TableHead>{t('status')}</TableHead>
                      <TableHead className="text-right">
                        {t('openChats')}
                      </TableHead>
                      <TableHead className="text-right">{t('load')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {workload.map((member) => (
                      <TableRow key={member.user_id}>
                        <TableCell className="font-medium">
                          {member.full_name ?? member.email ?? member.user_id}
                        </TableCell>
                        <TableCell>
                          {canManageMembers && !isViewer ? (
                            <Select
                              value={member.status}
                              onValueChange={(v) =>
                                changeShift(member.user_id, v as ShiftStatus)
                              }
                            >
                              <SelectTrigger className="w-36">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {SHIFT_STATUSES.map((status) => (
                                  <SelectItem key={status} value={status}>
                                    {tStatus(status)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            tStatus(member.status)
                          )}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {format.number(member.open_chats)}
                        </TableCell>
                        <TableCell className="text-right">
                          {member.at_capacity ? (
                            <Badge variant="destructive">
                              {t('atCapacity')}
                            </Badge>
                          ) : (
                            <span className="text-muted-foreground text-sm">
                              {t('hasRoom')}
                            </span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t('performanceTitle')}</CardTitle>
              <CardDescription>{t('performanceDescription')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 px-2">
              <div className="flex items-center gap-2 px-2">
                <Label htmlFor="perf-days">{t('window')}</Label>
                <Select
                  value={String(days)}
                  onValueChange={(v) => setDays(Number(v))}
                >
                  <SelectTrigger id="perf-days" className="w-32">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[7, 30, 90].map((d) => (
                      <SelectItem key={d} value={String(d)}>
                        {t('days', { count: d })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {!performance ? (
                <Skeleton className="mx-2 h-40" />
              ) : performance.length === 0 ? (
                <p className="text-muted-foreground px-2 text-sm">
                  {t('noMembers')}
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('member')}</TableHead>
                      <TableHead className="text-right">
                        {t('repliesSent')}
                      </TableHead>
                      <TableHead className="text-right">
                        {t('ordersCreated')}
                      </TableHead>
                      <TableHead className="text-right">
                        {t('avgFirstResponse')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {performance.map((agent) => (
                      <TableRow key={agent.user_id}>
                        <TableCell className="font-medium">
                          {agent.full_name ?? agent.user_id}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {format.number(agent.replies_sent)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {format.number(agent.orders_created)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {agent.avg_first_response_minutes === null
                            ? '—'
                            : t('minutes', {
                                count: Math.round(
                                  agent.avg_first_response_minutes
                                ),
                              })}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
