/**
 * Number switcher (Phase 6, Worker D, feature 3) — presenter only.
 *
 * Shows the account's WhatsApp numbers: the one configured number
 * (from `whatsapp_config`, passed in as `primaryPhoneNumberId`)
 * plus any registered slots from `phone_numbers`. The coordinator
 * wires it into the inbox/settings; this component fetches nothing
 * and never invents a number.
 *
 * HONEST STATE TODAY: no second number has been provided by the
 * user, so the list shows one number and an "add second number"
 * empty state. Registering a slot stores config only — it does not
 * verify with Meta (see POST /api/ops/numbers).
 */
'use client';

import { useTranslations } from 'next-intl';

import type { PhoneNumberSlot } from '@/lib/ops/multi-number';

interface NumberSwitcherProps {
  /** Registered slots from GET /api/ops/numbers (may be empty). */
  numbers: PhoneNumberSlot[];
  /** Meta phone_number_id the account already sends through, or null. */
  primaryPhoneNumberId: string | null;
  /** Called when the user taps "add second number". */
  onAddNumber?: () => void;
  /** Called with a slot's phone_number_id when the user switches. */
  onSwitch?: (phoneNumberId: string) => void;
}

export default function NumberSwitcher({
  numbers,
  primaryPhoneNumberId,
  onAddNumber,
  onSwitch,
}: NumberSwitcherProps) {
  const t = useTranslations('Ops.numberSwitcher');

  const activeId =
    numbers.find((n) => n.is_primary && n.status === 'active')
      ?.phone_number_id ??
    numbers.find((n) => n.status === 'active')?.phone_number_id ??
    primaryPhoneNumberId;
  const hasSecond = numbers.filter((n) => n.status === 'active').length >= 2;

  return (
    <div className="rounded-lg border p-4">
      <h2 className="text-base font-semibold">{t('title')}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {hasSecond
          ? t('multipleNumbers')
          : t('singleNumberHint')}
      </p>

      <ul className="mt-3 space-y-2">
        {numbers.map((number) => {
          const isActive = number.phone_number_id === activeId;
          return (
            <li
              key={number.id}
              className="flex items-center justify-between gap-3 rounded-md border px-3 py-2"
            >
              <div>
                <div className="text-sm font-medium">{number.label}</div>
                <div className="text-xs text-muted-foreground">
                  {number.display_number ?? number.phone_number_id}
                </div>
                <div className="text-xs text-muted-foreground">
                  {number.status === 'active'
                    ? t('statusActive')
                    : number.status === 'pending'
                      ? t('statusPending')
                      : t('statusDisabled')}
                  {number.is_primary ? ` · ${t('primary')}` : ''}
                </div>
              </div>
              {isActive ? (
                <span className="rounded-full bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-800">
                  {t('active')}
                </span>
              ) : (
                number.status === 'active' && (
                  <button
                    type="button"
                    className="rounded-md border px-2 py-1 text-xs font-medium"
                    onClick={() => onSwitch?.(number.phone_number_id)}
                  >
                    {t('switch')}
                  </button>
                )
              )}
            </li>
          );
        })}

        {numbers.length === 0 && primaryPhoneNumberId && (
          <li className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
            <div>
              <div className="text-sm font-medium">{t('primary')}</div>
              <div className="text-xs text-muted-foreground">
                {primaryPhoneNumberId}
              </div>
            </div>
            <span className="rounded-full bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-800">
              {t('active')}
            </span>
          </li>
        )}

        {numbers.length === 0 && !primaryPhoneNumberId && (
          <li className="rounded-md border px-3 py-2 text-sm text-muted-foreground">
            {t('noNumberConfigured')}
          </li>
        )}
      </ul>

      {!hasSecond && (
        <div className="mt-3 rounded-md border border-dashed px-3 py-2">
          <p className="text-sm font-medium">{t('addSecondNumber')}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('addSecondNumberHint')}
          </p>
          <button
            type="button"
            className="mt-2 rounded-md border px-3 py-1.5 text-xs font-medium"
            onClick={() => onAddNumber?.()}
          >
            {t('addSecondNumber')}
          </button>
        </div>
      )}
    </div>
  );
}
