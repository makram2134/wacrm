import { describe, expect, it } from "vitest";
import {
  buildMediaPath,
  MEDIA_MAX_BYTES_BY_KIND,
  AUDIO_MIME_TYPES,
  AUDIO_MIME_ACCEPT,
} from "./upload-media";

const ACCOUNT = "11111111-2222-3333-4444-555555555555";

describe("buildMediaPath", () => {
  it("namespaces under account-<id> so RLS write policies match", () => {
    const path = buildMediaPath(ACCOUNT, "photo.png", 1700000000000);
    expect(path).toBe(`account-${ACCOUNT}/1700000000000-photo.png`);
    expect(path.split("/")[0]).toBe(`account-${ACCOUNT}`);
  });

  it("lower-cases the extension and sanitizes the basename", () => {
    const path = buildMediaPath(ACCOUNT, "My Invoice (final).PDF", 1700000000000);
    expect(path).toBe(`account-${ACCOUNT}/1700000000000-My_Invoice_final_.pdf`);
  });

  it("caps the basename at 40 chars", () => {
    const long = "a".repeat(100) + ".png";
    const path = buildMediaPath(ACCOUNT, long, 1700000000000);
    const base = path.split("/")[1].replace("1700000000000-", "").replace(".png", "");
    expect(base.length).toBe(40);
  });

  it("falls back to 'file' / 'bin' for a nameless input", () => {
    const path = buildMediaPath(ACCOUNT, "", 1700000000000);
    expect(path).toBe(`account-${ACCOUNT}/1700000000000-file.bin`);
  });

  it("defaults the extension to bin when there is none", () => {
    const path = buildMediaPath(ACCOUNT, "README", 1700000000000);
    expect(path).toBe(`account-${ACCOUNT}/1700000000000-README.bin`);
  });

  it("omits the timestamp when passed null, for callers needing a stable path", () => {
    const path = buildMediaPath(ACCOUNT, "photo.png", null);
    expect(path).toBe(`account-${ACCOUNT}/photo.png`);
  });

  it("nests a subfolder below account-<id>, leaving the RLS segment first", () => {
    const path = buildMediaPath(ACCOUNT, "photo.png", null, "inbound");
    expect(path).toBe(`account-${ACCOUNT}/inbound/photo.png`);
    expect(path.split("/")[0]).toBe(`account-${ACCOUNT}`);
  });
});

describe("MEDIA_MAX_BYTES_BY_KIND", () => {
  it("caps images at Meta's tighter 5 MB limit", () => {
    expect(MEDIA_MAX_BYTES_BY_KIND.image).toBe(5 * 1024 * 1024);
  });

  it("caps video/audio/document at the 16 MB bucket limit", () => {
    expect(MEDIA_MAX_BYTES_BY_KIND.video).toBe(16 * 1024 * 1024);
    expect(MEDIA_MAX_BYTES_BY_KIND.audio).toBe(16 * 1024 * 1024);
    expect(MEDIA_MAX_BYTES_BY_KIND.document).toBe(16 * 1024 * 1024);
  });
});

describe("AUDIO_MIME_TYPES", () => {
  it("is exactly Meta's accepted outbound audio set (OGG/Opus voice notes + MP3/AAC/AMR/MP4)", () => {
    expect([...AUDIO_MIME_TYPES]).toEqual([
      "audio/ogg",
      "audio/mpeg",
      "audio/aac",
      "audio/mp4",
      "audio/amr",
    ]);
  });

  it("excludes WAV and WebM — Meta rejects both at send time", () => {
    expect(AUDIO_MIME_TYPES).not.toContain("audio/wav");
    expect(AUDIO_MIME_TYPES).not.toContain("audio/x-wav");
    expect(AUDIO_MIME_TYPES).not.toContain("audio/webm");
  });

  it("joins into the file-picker accept string used by the flow builder", () => {
    expect(AUDIO_MIME_ACCEPT).toBe(
      "audio/ogg,audio/mpeg,audio/aac,audio/mp4,audio/amr",
    );
  });
});
