"use client";

import { Toaster } from "sonner";

/**
 * Toaster wrapper — always light (redesign, 2026-12-08).
 *
 * The app is locked to the WhatsApp light theme, so sonner gets a
 * constant "light" theme: white background, charcoal text, green
 * success accent (sonner's default success icon). Colors are driven
 * off the same CSS tokens as the rest of the app. A constant theme
 * also means no hydration mismatch — the server and the client
 * render the same thing, so no client-gating is needed.
 */
export function ThemedToaster() {
  return (
    <Toaster
      theme="light"
      position="top-right"
      toastOptions={{
        style: {
          background: "var(--popover)",
          border: "1px solid var(--border)",
          color: "var(--popover-foreground)",
        },
      }}
    />
  );
}
