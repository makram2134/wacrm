import { describe, it, expect } from "vitest";

import {
  DELIVERY_PROOF_BUCKET,
  DELIVERY_PROOF_MAX_BYTES,
  DELIVERY_PROOF_SUBFOLDER,
  validateProofImageFile,
} from "./delivery-proof-upload";

describe("validateProofImageFile", () => {
  it("accepts an image within the size cap", () => {
    expect(
      validateProofImageFile({ type: "image/jpeg", size: 1024 }),
    ).toBeNull();
    expect(
      validateProofImageFile({
        type: "image/png",
        size: DELIVERY_PROOF_MAX_BYTES,
      }),
    ).toBeNull();
  });

  it("rejects non-image files without uploading", () => {
    expect(
      validateProofImageFile({ type: "application/pdf", size: 1024 }),
    ).toBe("not-image");
    expect(validateProofImageFile({ type: "", size: 1024 })).toBe(
      "not-image",
    );
    expect(
      validateProofImageFile({ type: "video/mp4", size: 1024 }),
    ).toBe("not-image");
  });

  it("rejects images over the 5 MB cap", () => {
    expect(
      validateProofImageFile({
        type: "image/jpeg",
        size: DELIVERY_PROOF_MAX_BYTES + 1,
      }),
    ).toBe("too-large");
  });
});

describe("delivery-proof upload target", () => {
  it("reuses the existing chat-media bucket, not a new one", () => {
    expect(DELIVERY_PROOF_BUCKET).toBe("chat-media");
    expect(DELIVERY_PROOF_SUBFOLDER).toBe("delivery-proofs");
    expect(DELIVERY_PROOF_MAX_BYTES).toBe(5 * 1024 * 1024);
  });
});
