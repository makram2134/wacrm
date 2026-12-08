"use client";

import { useTranslations } from "next-intl";

import { SettingsPanelHead } from "./settings-panel-head";
import { SalesDiscountForm } from "./sales-discount-form";
import { SalesBundles } from "./sales-bundles";
import { SalesPromoCodes } from "./sales-promo-codes";
import { SalesTextPairManager } from "./sales-text-pair-manager";
import { SalesWinBack } from "./sales-win-back";
import { SalesPriceDrops } from "./sales-price-drops";

/**
 * Sales settings section (Phase 1 — AI Sales Engine, Worker D).
 *
 * Discount caps the AI negotiates within, the bundles / promo codes /
 * objection replies / FAQ answers it draws on, and the win-back +
 * price-drop panels. Every panel calls its account-scoped
 * /api/sales/* route; nothing here sends a message to a customer —
 * win-back only creates a broadcast, price drops only list buyers.
 */
export function SalesSettings() {
  const t = useTranslations("Sales.settings");

  return (
    <section className="max-w-2xl animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={t("title")} description={t("description")} />
      <div className="space-y-6">
        <SalesDiscountForm />
        <SalesBundles />
        <SalesPromoCodes />
        <SalesTextPairManager kind="objections" />
        <SalesTextPairManager kind="faq" />
        <SalesWinBack />
        <SalesPriceDrops />
      </div>
    </section>
  );
}
