// ============================================================
// GET /api/inbox/chat-labels?ids=<id>,<id>,…
//
// Batch labels + section membership for the chat list. The list
// fetches this (debounced, max 50 ids) for the rows on screen and
// re-derives on every load / resync, so labels stay live without
// a stored column that could go stale.
//
// Response: { labels: { [conversationId]: ChatLabel | null },
//             sections: { [conversationId]: InboxSection[] } }
// A failed orders/deals lookup degrades to [] (labels that need
// orders simply do not apply) — the list never breaks because a
// table is missing pre-migration.
// ============================================================

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { deriveChatLabel, type ChatLabel } from '@/lib/inbox/chat-labels';
import {
  sectionMembership,
  type InboxSection,
} from '@/lib/inbox/inbox-sections';
import type { Conversation } from '@/types';

const MAX_IDS = 50;

const CONVERSATION_COLUMNS =
  'id, created_at, status, unread_count, last_message_at, ' +
  'last_inbound_at, last_reply_at, contact:contacts(created_at)';

interface LabelRow {
  id: string;
  created_at: string;
  status: Conversation['status'];
  unread_count: number;
  last_message_at?: string | null;
  last_inbound_at?: string | null;
  last_reply_at?: string | null;
  contact?: { created_at: string } | null;
}

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const ids = Array.from(
      new Set(
        (new URL(request.url).searchParams.get('ids') ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      )
    ).slice(0, MAX_IDS);
    if (ids.length === 0) {
      return NextResponse.json({ labels: {}, sections: {} });
    }

    const [convRes, orderRes, dealRes] = await Promise.all([
      supabase.from('conversations').select(CONVERSATION_COLUMNS).in('id', ids),
      supabase
        .from('orders')
        .select('conversation_id, status, needs_review')
        .eq('account_id', accountId)
        .in('conversation_id', ids),
      supabase
        .from('deals')
        .select('conversation_id, status')
        .in('conversation_id', ids),
    ]);
    if (convRes.error) throw convRes.error;
    if (orderRes.error)
      console.warn('[chat-labels] orders lookup failed:', orderRes.error);
    if (dealRes.error)
      console.warn('[chat-labels] deals lookup failed:', dealRes.error);

    const ordersByConv = new Map<
      string,
      { status: string; needs_review?: boolean | null }[]
    >();
    for (const o of (orderRes.data ?? []) as {
      conversation_id: string;
      status: string;
      needs_review?: boolean | null;
    }[]) {
      const list = ordersByConv.get(o.conversation_id) ?? [];
      list.push({ status: o.status, needs_review: o.needs_review });
      ordersByConv.set(o.conversation_id, list);
    }
    const dealsByConv = new Map<string, { status?: string | null }[]>();
    for (const d of (dealRes.data ?? []) as {
      conversation_id: string;
      status?: string | null;
    }[]) {
      const list = dealsByConv.get(d.conversation_id) ?? [];
      list.push({ status: d.status });
      dealsByConv.set(d.conversation_id, list);
    }

    const now = Date.now();
    const labels: Record<string, ChatLabel | null> = {};
    const sections: Record<string, InboxSection[]> = {};
    for (const row of (convRes.data ?? []) as unknown as LabelRow[]) {
      const label = deriveChatLabel({
        conversation: {
          status: row.status,
          created_at: row.created_at,
          last_inbound_at: row.last_inbound_at,
          last_reply_at: row.last_reply_at,
          contact: row.contact ?? null,
        },
        orders: ordersByConv.get(row.id) ?? [],
        deals: dealsByConv.get(row.id) ?? [],
        now,
      });
      labels[row.id] = label;
      sections[row.id] = sectionMembership(
        {
          id: row.id,
          user_id: '',
          contact_id: '',
          status: row.status,
          unread_count: row.unread_count ?? 0,
          last_message_at: row.last_message_at ?? undefined,
          last_inbound_at: row.last_inbound_at,
          last_reply_at: row.last_reply_at,
          created_at: row.created_at,
          updated_at: row.created_at,
        },
        label,
        now
      );
    }
    return NextResponse.json({ labels, sections });
  } catch (error) {
    return toErrorResponse(error);
  }
}
