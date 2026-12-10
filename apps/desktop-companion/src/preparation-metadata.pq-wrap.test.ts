import { describe, expect, it } from "vitest";

import { CoreCaptureClient } from "../../capture/src/provider/core-client";
import { DesktopPreparationBff } from "./preparation-metadata.js";

const sessionId = "30000000-0000-4000-8000-000000000003";

describe("desktop preparation audio key", () => {
  it("does not adopt an RSA-OAEP-256 public key as the sole audio wrap", async () => {
    const abort = new AbortController();
    const request = async () => new Response(null, { status: 500 });
    const review = {
      schema_version: "1.0",
      session_id: sessionId,
      status: "created",
      source: null,
      working: null,
      review_queue: null,
      translation_progress: [],
    };
    const key = {
      algorithm: "RSA-OAEP-256",
      key_version: "synthetic-key",
      public_jwk: {
        kty: "RSA",
        n: "a".repeat(512),
        e: "AQAB",
        alg: "RSA-OAEP-256",
        ext: true,
        key_ops: ["wrapKey"],
      },
    };
    const capabilities = {
      protocol_version: "1.0",
      media: { media_type: "audio/wav", encoding: "pcm_s16le", channels: 1, sample_rate_hz: 16000 },
      target_chunk_duration_ms: 10000,
      max_envelope_bytes: 327680,
      max_chunks: 1000,
      remaining_aggregate_plaintext_bytes: 67108864,
      capture_lease_ttl_seconds: 900,
      reservation_window_seconds: 900,
      max_reservations_per_batch: 90,
      upload_concurrency: 2,
    };
    const bff = new DesktopPreparationBff(
      new CoreCaptureClient(
        {
          workspaceId: "10000000-0000-4000-8000-000000000001",
          appointmentRef: "appointment_01j00000000000000000000000",
          bindingRef: "scribe_capture_binding_01j00000000000000000000000",
        },
        request,
        abort.signal,
      ),
      sessionId,
      { schema_version: "1.0", review, encryption_key: key, capabilities },
    );

    let adopted: { algorithm?: string } | undefined;
    try {
      await bff.authorizePreparation(true);
      adopted = await bff.getAudioEncryptionKey();
    } catch {
      return;
    }
    expect(String(adopted?.algorithm ?? "")).toContain("ML-KEM-1024");
  });
});
