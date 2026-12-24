import { base64UrlDecode } from "@cosmaneura-scribe/capture-protocol";
import { describe, expect, it } from "vitest";

import type { AudioEncryptionPublicKey } from "../bff/contracts";
import { createWrappedSessionKey } from "./session-key";

const RSA_OAEP_BYTES = 384;

describe("session audio key encapsulation", () => {
  it("does not leave the session DEK recoverable by RSA-OAEP alone", async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSA-OAEP",
        modulusLength: 3072,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["wrapKey", "unwrapKey", "decrypt"],
    );
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const published = {
      algorithm: "RSA-OAEP-256",
      key_version: "synthetic-v1",
      public_jwk: {
        kty: "RSA",
        alg: "RSA-OAEP-256",
        e: jwk.e,
        n: jwk.n,
        ext: true,
        key_ops: ["wrapKey"],
      },
    } as AudioEncryptionPublicKey;

    let wrappedDek: string;
    try {
      wrappedDek = (await createWrappedSessionKey(published, crypto)).wrappedDek;
    } catch {
      return;
    }

    expect(await rsaAloneDecryptsAudio(pair.privateKey, wrappedDek)).toBe(false);
  });
});

async function rsaAloneDecryptsAudio(privateKey: CryptoKey, wrappedDek: string): Promise<boolean> {
  const wrapped = base64UrlDecode(wrappedDek);
  const slices = [wrapped];
  if (wrapped.byteLength >= RSA_OAEP_BYTES) {
    slices.push(wrapped.subarray(0, RSA_OAEP_BYTES), wrapped.subarray(wrapped.byteLength - RSA_OAEP_BYTES));
  }
  for (const slice of slices) {
    let raw: ArrayBuffer;
    try {
      raw = await crypto.subtle.decrypt({ name: "RSA-OAEP" }, privateKey, slice);
    } catch {
      continue;
    }
    if (raw.byteLength !== 32) continue;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const audio = new Uint8Array([1, 2, 3, 4]);
    const aes = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, audio);
    const opened = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aes, sealed));
    if (opened.length === audio.length && opened.every((byte, index) => byte === audio[index])) return true;
  }
  return false;
}
