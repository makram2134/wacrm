'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Plus, Ticket } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { SupportTicket, TicketStatus } from '@/lib/experience/tickets';

interface ContactOption {
  id: string;
  name: string | null;
  phone: string;
}

const STATUS_FILTERS: Array<'all' | TicketStatus> = [
  'all',
  'open',
  'in_progress',
  'resolved',
];

const NEXT_STATUS: Partial<Record<TicketStatus, TicketStatus>> = {
  open: 'in_progress',
  in_progress: 'resolved',
};

/**
 * Support tickets page (/tickets): a complaint becomes a ticket
 * with status open / in_progress / resolved. List + filter +
 * create + status moves go through /api/experience/tickets.
 * The contact picker reads contacts directly through the
 * RLS-scoped browser client (same pattern as the Follow-ups
 * page). The inbox "Create ticket" action posts to the same
 * API with the message's contact/conversation.
 *
 * NOTE: the dashboard navigation entry for /tickets is not
 * added here — the shell/nav file is outside this feature's
 * scope (Worker D adds the route to middleware protectedPaths).
 */
export default function TicketsPage() {
  const t = useTranslations('Tickets.page');
  const tStatus = useTranslations('Tickets.status');
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [filter, setFilter] = useState<(typeof STATUS_FILTERS)[number]>('all');
  const [loading, setLoading] = useState(true);
  const [contacts, setContacts] = useState<ContactOption[]>([]);
  const [formOpen, setFormOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [contactId, setContactId] = useState('');
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadTickets = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (filter !== 'all') params.set('status', filter);
      const res = await fetch(`/api/experience/tickets?${params.toString()}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('loadFailed'));
        setTickets([]);
        return;
      }
      setTickets((json.tickets ?? []) as SupportTicket[]);
    } catch {
      toast.error(t('loadFailed'));
      setTickets([]);
    } finally {
      setLoading(false);
    }
  }, [filter, t]);

  useEffect(() => {
    void loadTickets();
  }, [loadTickets]);

  // Contact picker options: fail-open — the create form stays
  // usable (disabled) when contacts cannot be loaded.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const supabase = createClient();
        const { data, error } = await supabase
          .from('contacts')
          .select('id, name, phone')
          .order('name', { ascending: true })
          .limit(200);
        if (error || cancelled) return;
        setContacts((data ?? []) as ContactOption[]);
      } catch {
        // Fail-open: no contact options when the read fails.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function createTicket() {
    if (!title.trim() || !contactId) {
      toast.error(t('toastCreateInvalid'));
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/experience/tickets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), contact_id: contactId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('toastCreateFailed'));
        return;
      }
      toast.success(t('toastCreated'));
      setTitle('');
      setContactId('');
      setFormOpen(false);
      await loadTickets();
    } catch {
      toast.error(t('toastCreateFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function moveStatus(ticket: SupportTicket, next: TicketStatus) {
    setBusyId(ticket.id);
    try {
      const res = await fetch(`/api/experience/tickets/${ticket.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: next }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t('toastStatusFailed'));
        return;
      }
      toast.success(t('toastStatusUpdated'));
      setTickets((prev) =>
        filter === 'all'
          ? prev.map((row) =>
              row.id === ticket.id ? (json.ticket as SupportTicket) : row
            )
          : prev.filter((row) => row.id !== ticket.id)
      );
    } catch {
      toast.error(t('toastStatusFailed'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-foreground flex items-center gap-2 text-xl font-semibold">
            <Ticket className="text-primary h-5 w-5" />
            {t('title')}
          </h1>
          <p className="text-muted-foreground mt-1 text-sm">
            {t('description')}
          </p>
        </div>
        <Button onClick={() => setFormOpen((open) => !open)}>
          <Plus className="mr-1 h-4 w-4" />
          {t('createTicket')}
        </Button>
      </div>

      {formOpen && (
        <div className="border-border bg-card space-y-3 rounded-xl border p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="ticket-title">{t('titleLabel')}</Label>
              <Input
                id="ticket-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('titlePlaceholder')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ticket-contact">{t('contactLabel')}</Label>
              <select
                id="ticket-contact"
                value={contactId}
                onChange={(e) => setContactId(e.target.value)}
                disabled={contacts.length === 0}
                className="border-border bg-background text-foreground flex h-9 w-full rounded-md border px-3 py-1 text-sm shadow-xs outline-none disabled:opacity-50"
              >
                <option value="">{t('selectContact')}</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name ? `${c.name} (${c.phone})` : c.phone}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void createTicket()}
            >
              {busy ? t('creating') : t('createTicket')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setFormOpen(false)}
            >
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {STATUS_FILTERS.map((f) => (
          <Button
            key={f}
            size="sm"
            variant={filter === f ? 'default' : 'outline'}
            onClick={() => setFilter(f)}
          >
            {f === 'all' ? t('filterAll') : tStatus(f)}
          </Button>
        ))}
      </div>

      {loading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="bg-muted/50 h-16 animate-pulse rounded-xl"
            />
          ))}
        </div>
      ) : tickets.length === 0 ? (
        <div className="border-border flex flex-col items-center justify-center rounded-xl border border-dashed py-20">
          <Ticket className="text-muted-foreground h-12 w-12" />
          <p className="text-muted-foreground mt-4 text-sm">{t('noTickets')}</p>
        </div>
      ) : (
        <div className="border-border overflow-x-auto rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('colTitle')}</TableHead>
                <TableHead>{t('colContact')}</TableHead>
                <TableHead>{t('colStatus')}</TableHead>
                <TableHead>{t('colCreated')}</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {tickets.map((ticket) => (
                <TableRow key={ticket.id}>
                  <TableCell className="font-medium">{ticket.title}</TableCell>
                  <TableCell>
                    {ticket.contact
                      ? (ticket.contact.name ?? ticket.contact.phone)
                      : t('contactUnknown')}
                  </TableCell>
                  <TableCell>{tStatus(ticket.status)}</TableCell>
                  <TableCell>
                    {new Date(ticket.created_at).toLocaleDateString()}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                      {ticket.status !== 'resolved' && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyId !== null}
                          onClick={() =>
                            void moveStatus(
                              ticket,
                              NEXT_STATUS[ticket.status] ?? 'resolved'
                            )
                          }
                        >
                          {ticket.status === 'open'
                            ? t('startProgress')
                            : t('resolve')}
                        </Button>
                      )}
                      {ticket.status === 'resolved' && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyId !== null}
                          onClick={() => void moveStatus(ticket, 'open')}
                        >
                          {t('reopen')}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
