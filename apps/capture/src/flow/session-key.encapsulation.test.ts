import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { webcrypto } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { base64UrlEncode } from "@cosmaneura-scribe/capture-protocol";
import { describe, expect, it } from "vitest";

import type { AudioEncryptionPublicKey } from "../bff/contracts";
import { createWrappedSessionKey } from "./session-key";

const TEST_CRYPTO = webcrypto as unknown as Crypto;
const ML_KEM_1024_CIPHERTEXT_BYTES = 1568;
const RSA_OAEP_256_CIPHERTEXT_BYTES = 384;
const HYBRID_WRAPPED_BYTES = ML_KEM_1024_CIPHERTEXT_BYTES + RSA_OAEP_256_CIPHERTEXT_BYTES;
const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));

/**
 * ML-KEM-1024 oracle. The private seed stays in the child process.
 * cryptography 50.0.0 MLKEM1024PrivateKey (OpenSSL 4.0.1) generates it.
 */
const KEM_ORACLE = `
import base64, sys
from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM1024PrivateKey

def b64e(data: bytes) -> str:
    return base64.standard_b64encode(data).decode()

def b64d(data: str) -> bytes:
    return base64.standard_b64decode(data)

kem = MLKEM1024PrivateKey.generate()
sys.stdout.write(b64e(kem.public_key().public_bytes_raw()) + "\\n")
sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if line == "QUIT":
        break
    if not line.startswith("DEC "):
        sys.stdout.write("ERR\\n")
        sys.stdout.flush()
        continue
    try:
        secret = kem.decapsulate(b64d(line[4:]))
    except Exception:
        sys.stdout.write("ERR\\n")
    else:
        sys.stdout.write(b64e(secret) + "\\n")
    sys.stdout.flush()
`;

class KemOracle {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #lines: Interface;
  #stderr = "";

  private constructor(child: ChildProcessWithoutNullStreams, lines: Interface) {
    this.#child = child;
    this.#lines = lines;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.#stderr += chunk;
    });
  }

  static async start(): Promise<{ oracle: KemOracle; encapsulationKey: Uint8Array }> {
    const child = spawn(path.join(REPO_ROOT, ".venv/bin/python"), ["-c", KEM_ORACLE], {
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({ input: child.stdout });
    const oracle = new KemOracle(child, lines);
    const encoded = await oracle.#readLine();
    return { oracle, encapsulationKey: Buffer.from(encoded, "base64") };
  }

  async decapsulate(ciphertext: Uint8Array): Promise<Uint8Array | null> {
    this.#child.stdin.write(`DEC ${Buffer.from(ciphertext).toString("base64")}\n`);
    const encoded = await this.#readLine();
    if (encoded === "ERR") return null;
    return Buffer.from(encoded, "base64");
  }

  async close(): Promise<void> {
    this.#child.stdin.write("QUIT\n");
    this.#child.stdin.end();
    this.#lines.close();
    if (this.#child.exitCode === null) this.#child.kill();
  }

  #readLine(): Promise<string> {
    return new Promise((resolve, reject) => {
      const onLine = (value: string) => {
        cleanup();
        resolve(value);
      };
      const onExit = () => {
        cleanup();
        reject(new Error(`ML-KEM oracle exited: ${this.#stderr.slice(0, 200)}`));
      };
      const cleanup = () => {
        this.#lines.off("line", onLine);
        this.#child.off("exit", onExit);
      };
      this.#lines.once("line", onLine);
      this.#child.once("exit", onExit);
    });
  }
}

function bytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
  copy.set(value);
  return copy;
}

function bytesEqual(
  left: ArrayBuffer | Uint8Array<ArrayBufferLike>,
  right: ArrayBuffer | Uint8Array<ArrayBufferLike>,
): boolean {
  const a = left instanceof Uint8Array ? left : new Uint8Array(left);
  const b = right instanceof Uint8Array ? right : new Uint8Array(right);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let index = 0; index < a.byteLength; index += 1) diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return diff === 0;
}

async function aesGcmOpens(
  rawKey: Uint8Array,
  nonce: Uint8Array,
  additionalData: Uint8Array,
  ciphertext: ArrayBuffer,
  plaintext: Uint8Array,
): Promise<boolean> {
  if (rawKey.byteLength !== 32) return false;
  try {
    const keyBytes = bytes(rawKey);
    const key = await TEST_CRYPTO.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
    const opened = await TEST_CRYPTO.subtle.decrypt(
      { name: "AES-GCM", iv: bytes(nonce), additionalData: bytes(additionalData) },
      key,
      ciphertext,
    );
    return bytesEqual(opened, plaintext);
  } catch {
    return false;
  }
}

async function rsaOaepPlaintext(privateKey: CryptoKey, slice: Uint8Array): Promise<Uint8Array | null> {
  try {
    const raw = await TEST_CRYPTO.subtle.decrypt({ name: "RSA-OAEP" }, privateKey, bytes(slice));
    return new Uint8Array(raw);
  } catch {
    return null;
  }
}

describe("visit audio session-key encapsulation", () => {
  it("does not let the published RSA modulus recover audio sealed under the session key", async () => {
    const { oracle, encapsulationKey } = await KemOracle.start();
    try {
      expect(encapsulationKey.byteLength).toBe(ML_KEM_1024_CIPHERTEXT_BYTES);
      const rsa = await TEST_CRYPTO.subtle.generateKey(
        {
          name: "RSA-OAEP",
          modulusLength: 3072,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["decrypt", "wrapKey"],
      );
      const exported = await TEST_CRYPTO.subtle.exportKey("jwk", rsa.publicKey);
      const published = {
        algorithm: "RSA-OAEP-256",
        key_version: "synthetic-v1",
        public_jwk: {
          kty: "RSA",
          n: exported.n,
          e: exported.e,
          alg: "RSA-OAEP-256",
          ext: true,
          key_ops: ["wrapKey"],
        },
        ml_kem_1024_encapsulation_key: base64UrlEncode(encapsulationKey),
      } as AudioEncryptionPublicKey;
      const wrapped = await createWrappedSessionKey(published, TEST_CRYPTO);
      const plaintext = Uint8Array.from(
        [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 5, 6, 7, 8],
        (byte) => byte,
      );
      const nonce = TEST_CRYPTO.getRandomValues(new Uint8Array(12));
      const additionalData = new TextEncoder().encode("synthetic-tenant/synthetic-session/0");
      const ciphertext = await TEST_CRYPTO.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData },
        wrapped.key,
        plaintext,
      );
      const wrappedBytes = Buffer.from(wrapped.wrappedDek, "base64url");
      const rsaSlices = [wrappedBytes.subarray(0, RSA_OAEP_256_CIPHERTEXT_BYTES)];
      if (wrappedBytes.byteLength >= RSA_OAEP_256_CIPHERTEXT_BYTES) {
        rsaSlices.push(wrappedBytes.subarray(wrappedBytes.byteLength - RSA_OAEP_256_CIPHERTEXT_BYTES));
      }
      let rsaOpens = false;
      for (const slice of rsaSlices) {
        if (slice.byteLength !== RSA_OAEP_256_CIPHERTEXT_BYTES) continue;
        const raw = await rsaOaepPlaintext(rsa.privateKey, slice);
        if (raw && await aesGcmOpens(raw, nonce, additionalData, ciphertext, plaintext)) rsaOpens = true;
      }
      let kemOpens = false;
      if (
        wrappedBytes.byteLength === ML_KEM_1024_CIPHERTEXT_BYTES
        || wrappedBytes.byteLength === HYBRID_WRAPPED_BYTES
      ) {
        const secret = await oracle.decapsulate(wrappedBytes.subarray(0, ML_KEM_1024_CIPHERTEXT_BYTES));
        if (secret && wrappedBytes.byteLength === ML_KEM_1024_CIPHERTEXT_BYTES) {
          kemOpens = await aesGcmOpens(secret, nonce, additionalData, ciphertext, plaintext);
        } else if (secret && wrappedBytes.byteLength === HYBRID_WRAPPED_BYTES) {
          const mask = await rsaOaepPlaintext(
            rsa.privateKey,
            wrappedBytes.subarray(ML_KEM_1024_CIPHERTEXT_BYTES),
          );
          if (mask && mask.byteLength === secret.byteLength) {
            const combined = new Uint8Array(secret.byteLength);
            for (let index = 0; index < secret.byteLength; index += 1) {
              combined[index] = (secret[index] ?? 0) ^ (mask[index] ?? 0);
            }
            kemOpens = await aesGcmOpens(combined, nonce, additionalData, ciphertext, plaintext);
          }
        }
      }
      expect.soft(rsaOpens, "factoring the published RSA modulus recovered the visit audio").toBe(false);
      expect.soft(
        kemOpens,
        "ML-KEM-1024 decapsulation did not recover the visit audio",
      ).toBe(true);
    } finally {
      await oracle.close();
    }
  }, 60_000);
});
