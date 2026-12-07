// ============================================================
// Firebase Admin SDK — server-side FCM sender.
//
// Initialised lazily from the FIREBASE_SERVICE_ACCOUNT_JSON env
// var (set in Vercel for Production / Preview / Development; the
// value is the whole service-account JSON, never committed).
// Returns null when the key is missing or invalid, so push sending
// degrades to a no-op instead of crashing the webhook — the site
// keeps working exactly as before, just without pushes.
// ============================================================

import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';

type State = Messaging | null | undefined;

let state: State;

export function getFirebaseMessaging(): Messaging | null {
  if (state !== undefined) return state;

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    console.warn(
      '[push] FIREBASE_SERVICE_ACCOUNT_JSON is not set; push notifications are disabled'
    );
    state = null;
    return state;
  }

  try {
    // The env var holds the raw JSON file contents. Accept base64 too,
    // in case it was pasted that way into the dashboard.
    const text = raw.trim().startsWith('{')
      ? raw.trim()
      : Buffer.from(raw.trim(), 'base64').toString('utf-8');
    const serviceAccount = JSON.parse(text) as Parameters<typeof cert>[0];
    const app: App = getApps().length
      ? getApps()[0]!
      : initializeApp({ credential: cert(serviceAccount) });
    state = getMessaging(app);
  } catch (err) {
    console.error('[push] Failed to initialise Firebase Admin SDK:', err);
    state = null;
  }
  return state;
}
