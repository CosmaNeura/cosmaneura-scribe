import { base64UrlEncode } from "@cosmaneura-scribe/capture-protocol";
import { describe, expect, it } from "vitest";

import { SYNTHETIC_KEY_VERSION } from "./constants";
import { parseAudioKey } from "./validation";

const ML_KEM_1024_CIPHERTEXT_BYTES = 1568;
const RSA_OAEP_CIPHERTEXT_BYTES = 384;

describe("preview session audio key", () => {
  it("accepts an ML-KEM-1024 or hybrid encapsulation", () => {
    const accepted = [ML_KEM_1024_CIPHERTEXT_BYTES, ML_KEM_1024_CIPHERTEXT_BYTES + RSA_OAEP_CIPHERTEXT_BYTES]
      .some((length) => {
        try {
          parseAudioKey({
            key_version: SYNTHETIC_KEY_VERSION,
            wrapped_dek: base64UrlEncode(new Uint8Array(length)),
          });
          return true;
        } catch {
          return false;
        }
      });
    expect(accepted).toBe(true);
  });

  it("rejects a 384-byte RSA-OAEP wrap as the sole session key", () => {
    expect(() => parseAudioKey({
      key_version: SYNTHETIC_KEY_VERSION,
      wrapped_dek: "a".repeat(512),
    })).toThrow();
  });
});
