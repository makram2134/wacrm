/**
 * SMM customer notifications (Feature 9).
 *
 * Message texts use the owner's example tone (Roman Urdu). The
 * service name is inserted only when known — the texts never
 * invent a service, an order number or a delivery promise.
 *
 * Cadence:
 * - In Progress / Processing: a reassuring update every 1–2 hours
 *   (90 minutes, the middle of the range).
 * - Completed: sent IMMEDIATELY when the panel reports Completed —
 *   never held for the next scheduled update.
 * - Notifications stop automatically once the order reaches a
 *   terminal status (completed / partial / canceled).
 *
 * 24-hour window honesty: these are free-form customer-service
 * messages, so they may only go out inside Meta's 24h
 * customer-service window. Outside the window the runner queues
 * them (never sends free-form text) — an approved template would
 * be needed to reach the customer then, and the only follow-up
 * template (ah_vision_followup_reminder) is still PENDING at Meta.
 */

export const SMM_PROGRESS_UPDATE_TEXT =
  'Sir, aapka order abhi In Progress hai. Aap pareshan na hon, aapka order successfully process ho raha hai. Hum aapko regular updates dete rahenge.'

export const SMM_COMPLETED_TEXT =
  'Sir, aapka order successfully complete ho gaya hai! Aapne humse order place kiya, uske liye bohat shukriya. Agar aap koi aur service lena chahte hain toh humein zaroor batayein. Aap future mein bhi kabhi hamari services le sakte hain.'

/** Progress updates go out every 1–2 hours — 90 minutes sits in the middle. */
export const SMM_PROGRESS_UPDATE_INTERVAL_MS = 90 * 60 * 1000

export function buildProgressUpdateText(serviceName?: string | null): string {
  if (serviceName?.trim()) {
    return (
      `Sir, aapka ${serviceName.trim()} order abhi In Progress hai. ` +
      'Aap pareshan na hon, aapka order successfully process ho raha hai. Hum aapko regular updates dete rahenge.'
    )
  }
  return SMM_PROGRESS_UPDATE_TEXT
}

export function buildCompletedText(serviceName?: string | null): string {
  if (serviceName?.trim()) {
    return (
      `Sir, aapka ${serviceName.trim()} order successfully complete ho gaya hai! ` +
      'Aapne humse order place kiya, uske liye bohat shukriya. Agar aap koi aur service lena chahte hain toh humein zaroor batayein. Aap future mein bhi kabhi hamari services le sakte hain.'
    )
  }
  return SMM_COMPLETED_TEXT
}

/**
 * True when a progress update is due: never sent one yet, or the
 * last one is at least the 1–2h interval old.
 */
export function isProgressUpdateDue(
  lastNotifiedAt: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!lastNotifiedAt) return true
  const last = new Date(lastNotifiedAt).getTime()
  if (Number.isNaN(last)) return true
  return now - last >= SMM_PROGRESS_UPDATE_INTERVAL_MS
}
