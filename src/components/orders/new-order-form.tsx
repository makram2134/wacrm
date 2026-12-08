"use client";

import { useState, useEffect, useMemo } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { StorePriceEntry } from "@/lib/store-prices";
import type { Order } from "@/lib/orders/types";
import { formatOrderTotal } from "@/lib/orders/format";

interface ContactOption {
  id: string;
  name?: string | null;
  phone: string;
}

interface NewOrderFormProps {
  /** Prefill when creating from an open conversation. */
  contactId?: string;
  conversationId?: string;
  onCreated?: (order: Order) => void;
  onCancel?: () => void;
}

/**
 * Agent new-order form. The service list comes from the verified
 * store price list (GET /api/orders/prices); the total is computed
 * live from the verified unit price and quantity, and the server
 * re-validates everything — the client never supplies a total.
 */
export function NewOrderForm({
  contactId,
  conversationId,
  onCreated,
  onCancel,
}: NewOrderFormProps) {
  const t = useTranslations("Orders.form");
  const supabase = createClient();

  const [contacts, setContacts] = useState<ContactOption[]>([]);
  const [prices, setPrices] = useState<StorePriceEntry[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [selectedContactId, setSelectedContactId] = useState(contactId ?? "");
  const [serviceQuery, setServiceQuery] = useState("");
  const [selectedService, setSelectedService] = useState<StorePriceEntry | null>(null);
  const [selectedTier, setSelectedTier] = useState<number | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [contactsRes, pricesRes] = await Promise.all([
        supabase
          .from("contacts")
          .select("id, name, phone")
          .order("name", { ascending: true })
          .limit(200),
        fetch("/api/orders/prices"),
      ]);
      if (cancelled) return;
      if (!contactsRes.error) {
        setContacts((contactsRes.data ?? []) as ContactOption[]);
      }
      if (pricesRes.ok) {
        const json = await pricesRes.json().catch(() => null);
        if (json?.prices) setPrices(json.prices as StorePriceEntry[]);
        else setLoadError(true);
      } else {
        setLoadError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [supabase]);

  const filteredServices = useMemo(() => {
    const q = serviceQuery.trim().toLowerCase();
    if (!q) return prices;
    return prices.filter((entry) =>
      `${entry.category} ${entry.name}`.toLowerCase().includes(q),
    );
  }, [prices, serviceQuery]);

  const unitPrice =
    selectedService === null
      ? null
      : selectedService.prices.length === 1
        ? selectedService.prices[0]
        : selectedTier;
  const total = unitPrice === null ? null : unitPrice * quantity;
  const canSubmit =
    selectedContactId !== "" &&
    selectedService !== null &&
    unitPrice !== null &&
    Number.isInteger(quantity) &&
    quantity >= 1 &&
    quantity <= 999 &&
    !creating;

  function pickService(entry: StorePriceEntry) {
    setSelectedService(entry);
    setSelectedTier(entry.prices.length === 1 ? entry.prices[0] : null);
    setServiceQuery(entry.name);
  }

  async function handleCreate() {
    if (!canSubmit || !selectedService || unitPrice === null) return;
    setCreating(true);
    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contact_id: selectedContactId,
          conversation_id: conversationId ?? null,
          service_name: selectedService.name,
          service_category: selectedService.category,
          quantity,
          unit_price_rs: unitPrice,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? t("toastCreateFailed"));
        return;
      }
      toast.success(t("toastOrderCreated"));
      onCreated?.(json.order as Order);
    } catch {
      toast.error(t("toastCreateFailed"));
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="space-y-4">
      {loadError && (
        <p className="text-sm text-destructive">{t("loadFailed")}</p>
      )}

      <div>
        <Label>{t("contactLabel")}</Label>
        <select
          value={selectedContactId}
          onChange={(e) => setSelectedContactId(e.target.value)}
          className="mt-1 w-full rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
        >
          <option value="">{t("selectContact")}</option>
          {contacts.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name ? `${c.name} (${c.phone})` : c.phone}
            </option>
          ))}
        </select>
      </div>

      <div>
        <Label>{t("serviceLabel")}</Label>
        <Input
          value={serviceQuery}
          onChange={(e) => {
            setServiceQuery(e.target.value);
            if (selectedService && e.target.value !== selectedService.name) {
              setSelectedService(null);
              setSelectedTier(null);
            }
          }}
          placeholder={t("searchServices")}
          className="mt-1"
        />
        {serviceQuery.trim() !== "" && selectedService === null && (
          <div className="mt-1 max-h-48 overflow-y-auto rounded-lg border border-border bg-popover">
            {filteredServices.length === 0 && (
              <p className="px-3 py-2 text-sm text-muted-foreground">
                {t("noServicesFound")}
              </p>
            )}
            {filteredServices.slice(0, 20).map((entry) => (
              <button
                key={`${entry.category}::${entry.name}`}
                type="button"
                onClick={() => pickService(entry)}
                className="block w-full px-3 py-2 text-left text-sm text-popover-foreground hover:bg-muted"
              >
                {entry.name} —{" "}
                {entry.prices.map((p) => formatOrderTotal(p)).join(" / ")}
              </button>
            ))}
          </div>
        )}
      </div>

      {selectedService !== null && selectedService.prices.length > 1 && (
        <div>
          <Label>{t("unitPriceLabel")}</Label>
          <div className="mt-1 flex flex-wrap gap-2">
            {selectedService.prices.map((price) => (
              <Button
                key={price}
                type="button"
                size="sm"
                variant={selectedTier === price ? "default" : "outline"}
                onClick={() => setSelectedTier(price)}
              >
                {formatOrderTotal(price)}
              </Button>
            ))}
          </div>
        </div>
      )}

      <div>
        <Label>{t("quantityLabel")}</Label>
        <Input
          type="number"
          min={1}
          max={999}
          value={quantity}
          onChange={(e) => setQuantity(Number.parseInt(e.target.value, 10) || 1)}
          className="mt-1"
        />
      </div>

      <div className="rounded-lg bg-muted px-3 py-2 text-sm">
        {total === null ? (
          <span className="text-muted-foreground">{t("totalPending")}</span>
        ) : (
          <span className="font-semibold text-foreground">
            {t("total", { amount: formatOrderTotal(total) })}
          </span>
        )}
      </div>

      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button variant="outline" onClick={onCancel}>
            {t("cancel")}
          </Button>
        )}
        <Button onClick={() => void handleCreate()} disabled={!canSubmit}>
          {creating ? t("creating") : t("createOrder")}
        </Button>
      </div>
    </div>
  );
}
