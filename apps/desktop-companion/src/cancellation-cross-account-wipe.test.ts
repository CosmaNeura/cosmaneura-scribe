import { createHash, webcrypto } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProviderSessionState } from "../../capture/src/provider/native-plugin";
import {
  createDesktopClinicalPurgeHost, retryClinicalPurgePending, wipeDesktopClinicalPurgePlan,
  writeClinicalPurgePending, type DesktopClinicalPurgePlan,
} from "./desktop-clinical-purge.js";
import { DurableDesktopRecordStore } from "./durable-record-store.js";
import { DesktopProviderWorkspaceMain, type DesktopProviderMainHost } from "./provider-workspace-main.js";

/**
 * Spec for the unscoped scribe-cancellation-v1 wipe.
 *
 * Each signed-in account has its own journal and device-custody key under
 * userData/scribe-cancellation-v1. The journal name is the durable-record
 * digest of the recovery scope native-cancellation.ts derives from
 * accountIdentitySHA256, plus the profile workspace id. The key file is that
 * same digest with a `.key` suffix (device-custody.ts).
 *
 * Account deletion may remove only that account's cancellation key and
 * database files. Another account's files in the same directory must stay,
 * byte for byte, including when the purge plan has no cancellation account
 * and would otherwise fall back to deleting the directory. Visit and creation
 * stores stay scoped by clinical recovery scope and workspace id.
 *
 * The signed-in account hash is accountIdentitySHA256 on the catalog object
 * prepareClinicalPurge already loads. standalone-provider.ts sessionCatalog
 * reads native.getState() before returning that catalog; that state field has
 * to be copied onto the catalog. This file does not open the darwin factory.
 * The plan field the wipe and the pending-marker round-trip honor is
 * cancellationAccount (the same 64-hex account identity).
 */

const crypto = webcrypto as unknown as Crypto;
const workspace = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const otherWorkspace = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const clinicalA = "11111111-1111-4111-8111-111111111111";
const clinicalB = "22222222-2222-4222-8222-222222222222";
const accountA = "a".repeat(64);
const accountB = "b".repeat(64);
const revision = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const requestId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const cancellationDir = (root: string) => join(root, "scribe-cancellation-v1");

/** native-cancellation.ts records(): scope derived from the account identity hash. */
function cancellationRecoveryScope(account: string): string {
  const digest = createHash("sha256").update("scribe-cancellation-v1:" + account).digest("hex");
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}
function fileDigest(recoveryScope: string, workspaceId: string): string {
  return createHash("sha256").update(`${recoveryScope.toLowerCase()}:${workspaceId.toLowerCase()}`).digest("hex");
}
function belongs(name: string, digest: string): boolean {
  return name === `${digest}.key` || name.startsWith(`${digest}.sqlite`);
}

async function seedStore(directory: string, recoveryScope: string, workspaceId: string): Promise<void> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false,
    ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
  const store = await DurableDesktopRecordStore.open({ directory, recoveryScope, workspaceId, key });
  await store.namespace("seed").save("row", null, new Uint8Array([1]));
  store.close();
  writeFileSync(join(directory, `${fileDigest(recoveryScope, workspaceId)}.key`), "synthetic-key", { mode: 0o600 });
}

async function layout(): Promise<{ root: string; digestA: string; digestB: string }> {
  const root = await mkdtemp(join(realpathSync(tmpdir()), "scribe-cancel-wipe-"));
  await seedStore(join(root, "provider-records-v1"), clinicalA, workspace);
  await seedStore(join(root, "provider-records-v1"), clinicalA, otherWorkspace);
  await seedStore(join(root, "provider-records-v1"), clinicalB, workspace);
  await seedStore(join(root, "provider-creation-v1"), clinicalA, workspace);
  await seedStore(join(root, "provider-creation-v1"), clinicalB, workspace);
  const digestA = fileDigest(cancellationRecoveryScope(accountA), workspace);
  const digestB = fileDigest(cancellationRecoveryScope(accountB), workspace);
  await seedStore(cancellationDir(root), cancellationRecoveryScope(accountA), workspace);
  await seedStore(cancellationDir(root), cancellationRecoveryScope(accountB), workspace);
  writeFileSync(join(cancellationDir(root), "not-an-account.txt"), "leave-me", { mode: 0o600 });
  return { root, digestA, digestB };
}

async function capture(root: string, digest: string): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>();
  for (const name of await readdir(cancellationDir(root))) {
    if (belongs(name, digest)) found.set(name, await readFile(join(cancellationDir(root), name)));
  }
  return found;
}
async function hasClinical(root: string, kind: "provider-records-v1" | "provider-creation-v1", scope: string, id: string): Promise<boolean> {
  const digest = fileDigest(scope, id);
  return (await readdir(join(root, kind))).some(name => belongs(name, digest));
}
function plan(account?: string): DesktopClinicalPurgePlan {
  const value = {
    recoveryScope: clinicalA,
    creationWorkspaceId: workspace,
    recordsWorkspaceIds: [workspace, otherWorkspace],
    state: "confirmed" as const,
    ...(account ? { cancellationAccount: account } : {}),
  };
  return value;
}
async function expectKept(root: string, digest: string, before: Map<string, Buffer>): Promise<void> {
  expect(before.size).toBeGreaterThan(1);
  const after = await capture(root, digest);
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  for (const [name, bytes] of before) expect(after.get(name)?.equals(bytes)).toBe(true);
}
async function expectRemoved(root: string, digest: string): Promise<void> {
  expect([...(await capture(root, digest)).keys()]).toEqual([]);
}
async function expectClinicalBoundary(root: string): Promise<void> {
  expect(await hasClinical(root, "provider-records-v1", clinicalA, workspace)).toBe(false);
  expect(await hasClinical(root, "provider-records-v1", clinicalA, otherWorkspace)).toBe(false);
  expect(await hasClinical(root, "provider-creation-v1", clinicalA, workspace)).toBe(false);
  expect(await hasClinical(root, "provider-records-v1", clinicalB, workspace)).toBe(true);
  expect(await hasClinical(root, "provider-creation-v1", clinicalB, workspace)).toBe(true);
  expect(await readFile(join(cancellationDir(root), "not-an-account.txt"), "utf8")).toBe("leave-me");
}

describe("cross-account cancellation wipe", () => {
  it("deletes only the named account's cancellation journal and key", async () => {
    const { root, digestA, digestB } = await layout();
    const beforeB = await capture(root, digestB);
    try {
      wipeDesktopClinicalPurgePlan(root, plan(accountA));
      await expectRemoved(root, digestA);
      await expectKept(root, digestB, beforeB);
      await expectClinicalBoundary(root);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("does not wipe the cancellation directory when the plan has no cancellation account", async () => {
    const { root, digestA, digestB } = await layout();
    const beforeA = await capture(root, digestA), beforeB = await capture(root, digestB);
    try {
      wipeDesktopClinicalPurgePlan(root, plan());
      await expectKept(root, digestA, beforeA);
      await expectKept(root, digestB, beforeB);
      await expectClinicalBoundary(root);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("persists the cancellation account across a confirmed retry", async () => {
    const { root, digestA, digestB } = await layout();
    const beforeB = await capture(root, digestB);
    try {
      writeClinicalPurgePending(root, plan(accountA));
      const other = {
        recoveryScope: clinicalB,
        creationWorkspaceId: workspace,
        recordsWorkspaceIds: [workspace],
        state: "prepared" as const,
        cancellationAccount: accountB,
      };
      writeClinicalPurgePending(root, other);
      expect(retryClinicalPurgePending(root)).toBe(true);
      await expectRemoved(root, digestA);
      await expectKept(root, digestB, beforeB);
      await expectClinicalBoundary(root);
      expect(await readFile(join(cancellationDir(root), "not-an-account.txt"), "utf8")).toBe("leave-me");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("scopes the wipe prepareClinicalPurge runs after the catalog names the account", async () => {
    const { root, digestA, digestB } = await layout();
    const beforeB = await capture(root, digestB);
    try {
      const host = createDesktopClinicalPurgeHost({
        userDataDirectory: root, creationWorkspaceId: workspace,
        loadCatalog: async () => ({
          recoveryScope: clinicalA, accountIdentitySHA256: accountA,
          encounters: [{ workspaceId: workspace }, { workspaceId: otherWorkspace }],
        }),
      });
      await (await host.prepareClinicalPurge())();
      await expectRemoved(root, digestA);
      await expectKept(root, digestB, beforeB);
      await expectClinicalBoundary(root);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("scopes a sent-marker replay from the stored account when the catalog is down", async () => {
    const { root, digestA, digestB } = await layout();
    const beforeB = await capture(root, digestB);
    try {
      const first = createDesktopClinicalPurgeHost({
        userDataDirectory: root, creationWorkspaceId: workspace,
        loadCatalog: async () => ({
          recoveryScope: clinicalA, accountIdentitySHA256: accountA,
          encounters: [{ workspaceId: workspace }, { workspaceId: otherWorkspace }],
        }),
      });
      await first.prepareClinicalPurge();
      first.markClinicalPurgeSent();
      const second = createDesktopClinicalPurgeHost({
        userDataDirectory: root, creationWorkspaceId: workspace, recoveryScope: () => clinicalA,
        loadCatalog: async () => { throw new Error("catalog_down"); },
      });
      await (await second.prepareClinicalPurge())();
      await expectRemoved(root, digestA);
      await expectKept(root, digestB, beforeB);
      await expectClinicalBoundary(root);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["deleted", "already_deleted"] as const)(
    "delete_account %s removes only the deleting account's cancellation files",
    async status => {
      const { root, digestA, digestB } = await layout();
      const beforeB = await capture(root, digestB);
      const clinical = createDesktopClinicalPurgeHost({
        userDataDirectory: root, creationWorkspaceId: workspace, recoveryScope: () => clinicalA,
        loadCatalog: async () => ({
          recoveryScope: clinicalA, accountIdentitySHA256: accountA,
          encounters: [{ workspaceId: workspace }, { workspaceId: otherWorkspace }],
        }),
      });
      const state: ProviderSessionState = { phase: "ready", revision, accountIdentitySHA256: accountA };
      const host: DesktopProviderMainHost = {
        session: {
          getState: async () => state, signIn: async () => state, signOut: async () => state,
          deleteAccount: async () => ({ status, practiceLeftOwnerless: false, clerkIdentityRemoved: true }),
          addListener: async () => ({ remove: async () => undefined }),
        },
        connect: async () => { throw new Error("connect is not part of account deletion"); },
        cancellation: {
          status: async () => null,
          load: async () => { throw new Error("unused"); },
          submit: async () => { throw new Error("unused"); },
        },
        prepareClinicalPurge: clinical.prepareClinicalPurge,
        abandonClinicalPurge: clinical.abandonClinicalPurge,
        markClinicalPurgeSent: clinical.markClinicalPurgeSent,
        confirmClinicalPurge: clinical.confirmClinicalPurge,
        resolvePreparedPurge: clinical.resolvePreparedPurge,
        hasPendingPurge: clinical.hasPendingPurge,
      };
      const main = new DesktopProviderWorkspaceMain(host, () => ({ dispose: async () => undefined }));
      await main.initialize();
      try {
        await expect(main.request({
          method: "delete_account", payload: { confirm: "DELETE" }, requestId, connectionId: null, encounterId: null,
        })).resolves.toMatchObject({
          ok: true, result: { status, practiceLeftOwnerless: false, clerkIdentityRemoved: true },
        });
        await expectRemoved(root, digestA);
        await expectKept(root, digestB, beforeB);
        await expectClinicalBoundary(root);
      } finally { await main.dispose(); await rm(root, { recursive: true, force: true }); }
    },
  );

  it("delete_account without a cancellation account still leaves the other journal", async () => {
    const { root, digestB } = await layout();
    const beforeB = await capture(root, digestB);
    const clinical = createDesktopClinicalPurgeHost({
      userDataDirectory: root, creationWorkspaceId: workspace, recoveryScope: () => clinicalA,
      loadCatalog: async () => ({
        recoveryScope: clinicalA,
        encounters: [{ workspaceId: workspace }, { workspaceId: otherWorkspace }],
      }),
    });
    const state: ProviderSessionState = { phase: "ready", revision, accountIdentitySHA256: accountA };
    const host: DesktopProviderMainHost = {
      session: {
        getState: async () => state, signIn: async () => state, signOut: async () => state,
        deleteAccount: async () => ({ status: "deleted", practiceLeftOwnerless: false, clerkIdentityRemoved: true }),
        addListener: async () => ({ remove: async () => undefined }),
      },
      connect: async () => { throw new Error("connect is not part of account deletion"); },
      cancellation: {
        status: async () => null,
        load: async () => { throw new Error("unused"); },
        submit: async () => { throw new Error("unused"); },
      },
      prepareClinicalPurge: clinical.prepareClinicalPurge,
      abandonClinicalPurge: clinical.abandonClinicalPurge,
      markClinicalPurgeSent: clinical.markClinicalPurgeSent,
      confirmClinicalPurge: clinical.confirmClinicalPurge,
      resolvePreparedPurge: clinical.resolvePreparedPurge,
    };
    const main = new DesktopProviderWorkspaceMain(host, () => ({ dispose: async () => undefined }));
    await main.initialize();
    try {
      await main.request({
        method: "delete_account", payload: { confirm: "DELETE" }, requestId, connectionId: null, encounterId: null,
      });
      await expectKept(root, digestB, beforeB);
      await expectClinicalBoundary(root);
    } finally { await main.dispose(); await rm(root, { recursive: true, force: true }); }
  });
});
