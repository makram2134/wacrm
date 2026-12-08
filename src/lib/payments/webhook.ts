/**
 * Payment-image webhook handler (Phase 2, features 1–4) — called
 * from `src/app/api/whatsapp/webhook/route.ts` AFTER the inbound
 * image message is stored and the orders hook has run.
 *
 * NEVER throws (fail-open): any error is logged and the handler
 * returns null, so a payment-analysis failure can never break
 * message delivery.
 *
 * What it does, in order:
 *  1. Downloads the image (20 MB cap) and hashes it (SHA-256).
 *     A failed download still records a proof row with
 *     classification 'unknown' and vision_status 'failed'.
 *  2. Runs Gemini vision on Gemini accounts only (same provider
 *     rule as voice-note transcription); other providers get
 *     vision_status 'unavailable'.
 *  3. Classifies the image and checks the extracted amount against
 *     the open order's amount due (total_rs - discount_rs, within
 *     Rs 1).
 *  4. Upserts the payment_proofs row and raises agent-facing alerts
 *     for a reused screenshot, an amount mismatch, a sender
 *     mismatch, and — when 2+ checks fail — a suspect screenshot.
 *
 * NEVER auto-confirms a payment. This only flags the order for the
 * agent; the order status stays `order_placed` until an agent
 * confirms payment. True forensic verification of a screenshot is
 * NOT possible — the checks are heuristics (hash reuse, amount and
 * sender consistency) only.
 */
import type { AiConfig } from '../ai/types';
import { aiRequestTimeoutMs } from '../ai/defaults';
import {
  analyzePaymentScreenshot,
  canUseGeminiVision,
  MAX_PAYMENT_IMAGE_BYTES,
  type PaymentVisionResult,
} from './vision';
import { classifyImage } from './classifier';
import { assessAuthenticity } from './authenticity';
import { isDuplicateAcrossOrders, sha256Hex } from './fraud';
import type {
  PaymentProof,
  PaymentProofsStore,
  VisionStatus,
} from './proofs-store';

/** The open order fields the analysis needs (a subset of `Order`). */
export interface PaymentImageOpenOrder {
  id: string;
  total_rs: number;
  discount_rs?: number | null;
  wallet_deducted_rs?: number | null;
}

/** Amount due on the order: total minus the agreed discount. */
export function orderAmountDueRs(order: PaymentImageOpenOrder): number {
  return Number(order.total_rs) - Number(order.discount_rs ?? 0);
}

export interface HandlePaymentImageAnalysisInput {
  accountId: string;
  conversationId: string;
  contactId: string;
  /** Internal UUID of the stored inbound image message. */
  messageId: string;
  /** Public URL of the inbound image (may be null when the media download failed upstream). */
  imageUrl: string | null;
  mimeType?: string | null;
  /** Open order from the orders hook, or null when there is none. */
  openOrder: PaymentImageOpenOrder | null;
  /** The contact's phone number, or null when unknown (BSUID-only contact). */
  contactPhone?: string | null;
}

export async function handlePaymentImageAnalysis(
  store: PaymentProofsStore,
  aiConfig: AiConfig | null,
  input: HandlePaymentImageAnalysisInput
): Promise<PaymentProof | null> {
  try {
    const hasOpenOrder = input.openOrder != null;
    const orderDue = input.openOrder ? orderAmountDueRs(input.openOrder) : null;

    // 1. Download the image for hashing. A failure is recorded,
    //    not thrown: the proof row still lands with vision failed.
    let imageBytes: Buffer | null = null;
    let imageSha256: string | null = null;
    let fetchError: string | null = null;
    if (!input.imageUrl) {
      fetchError = 'No image URL on the message.';
    } else {
      try {
        const res = await fetch(input.imageUrl, {
          signal: AbortSignal.timeout(aiRequestTimeoutMs()),
        });
        if (!res.ok) {
          fetchError = `Image download failed (HTTP ${res.status}).`;
        } else {
          const bytes = Buffer.from(await res.arrayBuffer());
          if (bytes.length === 0) {
            fetchError = 'Downloaded image was empty.';
          } else if (bytes.length > MAX_PAYMENT_IMAGE_BYTES) {
            fetchError = 'Image exceeds the 20 MB vision cap.';
          } else {
            imageBytes = bytes;
            imageSha256 = sha256Hex(bytes);
          }
        }
      } catch (err) {
        fetchError =
          err instanceof Error ? err.message : 'Image download failed.';
      }
    }

    // 2. Gemini vision (Gemini accounts only). A failed vision call
    //    leaves vision null; the proof is still recorded.
    let vision: PaymentVisionResult | null = null;
    let visionStatus: VisionStatus = 'unavailable';
    let visionError: string | null = null;
    if (fetchError) {
      visionStatus = 'failed';
      visionError = fetchError;
    } else if (aiConfig && canUseGeminiVision(aiConfig)) {
      try {
        vision = await analyzePaymentScreenshot({
          apiKey: aiConfig.apiKey,
          model: aiConfig.model,
          baseUrl: aiConfig.baseUrl,
          imageUrl: input.imageUrl as string,
          mimeType: input.mimeType ?? undefined,
        });
        visionStatus = 'done';
      } catch (err) {
        visionStatus = 'failed';
        visionError =
          err instanceof Error ? err.message : 'Vision analysis failed.';
      }
    }

    // 3. Classify + match.
    const classification = classifyImage({
      visionIsPayment: vision ? vision.is_payment_screenshot : null,
      hasOpenOrder,
    });
    const amountRs = vision?.amount_rs ?? null;
    const senderNumber = vision?.sender_number ?? null;
    const matched =
      amountRs != null &&
      orderDue != null &&
      Math.abs(amountRs - orderDue) <= 1;

    // 4. Duplicate-hash check across OTHER orders (same-order
    //    re-sends and the current message itself do not count).
    let isDuplicate = false;
    if (imageSha256) {
      const priors = await store.findProofsByImageHash(
        input.accountId,
        imageSha256
      );
      const otherPriors = priors.filter(
        (p) => p.message_id !== input.messageId
      );
      isDuplicate = isDuplicateAcrossOrders(
        otherPriors.map((p) => p.order_id),
        input.openOrder?.id ?? null
      );
    }

    const assessment = assessAuthenticity({
      amountRs,
      orderAmountDueRs: orderDue,
      senderNumber,
      contactPhone: input.contactPhone ?? null,
      isDuplicate,
    });

    // 5. Upsert the proof row.
    const proof = await store.upsertProof({
      account_id: input.accountId,
      order_id: input.openOrder?.id ?? null,
      message_id: input.messageId,
      conversation_id: input.conversationId,
      contact_id: input.contactId,
      classification,
      amount_rs: amountRs,
      sender_number: senderNumber,
      sender_name: vision?.sender_name ?? null,
      image_sha256: imageSha256,
      image_bytes: imageBytes ? imageBytes.length : null,
      vision_status: visionStatus,
      vision_error: visionError,
      matched,
    });

    // 6. Agent-facing alerts (flags only — never auto-confirms).
    const orderId = input.openOrder?.id ?? null;
    const alert = async (
      alert_type:
        | 'duplicate_screenshot'
        | 'amount_mismatch'
        | 'sender_mismatch'
        | 'fake_screenshot_suspect',
      detail: string
    ) => {
      await store.insertAlert({
        account_id: input.accountId,
        order_id: orderId,
        message_id: input.messageId,
        alert_type,
        detail,
      });
    };

    if (isDuplicate) {
      await alert(
        'duplicate_screenshot',
        'This screenshot was already used as payment proof for another order.'
      );
    }
    const failedChecks = assessment.checks.filter((c) => !c.passed);
    for (const check of failedChecks) {
      if (check.name === 'amount_matches') {
        await alert('amount_mismatch', check.detail);
      } else if (check.name === 'sender_matches') {
        await alert('sender_mismatch', check.detail);
      }
    }
    if (failedChecks.length >= 2) {
      await alert(
        'fake_screenshot_suspect',
        'Two or more payment checks failed for this screenshot; review it before confirming payment.'
      );
    }

    return proof;
  } catch (err) {
    console.error(
      '[payments] payment image analysis failed (continuing):',
      err
    );
    return null;
  }
}
