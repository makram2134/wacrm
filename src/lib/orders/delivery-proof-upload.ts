import { MEDIA_MAX_BYTES_BY_KIND } from "@/lib/storage/upload-media";

/**
 * Delivery-proof gallery upload (Orders page).
 *
 * Reuses the bucket the codebase already uses for proof/order media
 * (`chat-media` — same bucket the inbox composer and the Deals page
 * upload into, via the shared `uploadAccountMedia` helper) with its
 * own subfolder, so the bucket's account-scoped RLS policy applies
 * unchanged and no new bucket or migration is needed. The uploaded
 * file's public URL is written into the existing Screenshot URL
 * field, so the proof save below (POST /api/experience/
 * delivery-proof) is unchanged — a pasted URL still works exactly
 * as before.
 */
export const DELIVERY_PROOF_BUCKET = "chat-media";
export const DELIVERY_PROOF_SUBFOLDER = "delivery-proofs";

/** Images are Meta's tightest cap at 5 MB — same as every other
 * image upload in the app (inbox composer, Deals page). */
export const DELIVERY_PROOF_MAX_BYTES = MEDIA_MAX_BYTES_BY_KIND.image;

export type ProofImageFileError = "not-image" | "too-large";

/**
 * Client-side gate for a gallery-picked proof image, before any
 * bytes are uploaded. Pure so it can be unit-tested without a
 * Supabase client. Returns the error kind, or null when the file
 * is an image within the size cap.
 */
export function validateProofImageFile(file: {
  type: string;
  size: number;
}): ProofImageFileError | null {
  if (!file.type.startsWith("image/")) return "not-image";
  if (file.size > DELIVERY_PROOF_MAX_BYTES) return "too-large";
  return null;
}
