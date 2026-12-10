import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { EncryptedIndexedDbFlowStore } from "../flow/encrypted-store";
import { createWrappedSessionKey } from "../flow/session-key";
import type { ActiveCaptureState } from "../flow/types";
import { MockCaptureService } from "../mock-bff/state";
import {
  accountSelfDelete,
  type AccountSelfDeleteHost,
  type AccountSelfDeleteResult,
} from "./account-self-delete";
import { mountAccountSelfDeleteDialog } from "./account-self-delete-dialog";
import { mountProviderApplication, type ProviderApplicationHost } from "./application";
import type { ProviderSessionState } from "./native-plugin";
import {
  deleteProviderFlowDatabases,
  purgeLocalClinicalWithFlowDatabases,
} from "./purge-local-clinical";

vi.mock("./workspace", () => ({ mountProviderWorkspace: vi.fn(() => async () => undefined) }));
vi.mock("./account-self-delete-dialog", () => ({ mountAccountSelfDeleteDialog: vi.fn(() => () => undefined) }));

/**
 * Visit-flow IndexedDB names are `scribe-provider-flow:v1:${accountId}:${workspaceId}`
 * (ios-host.ts). Account deletion may delete only names with this prefix for the
 * account id the server just deleted:
 *
 *   deleteProviderFlowDatabases(factory, accountId)
 *   purgeLocalClinicalWithFlowDatabases(hostPurge, factory, accountId)
 *
 * mountProviderApplication reads `host.clinicalAccountId()` and passes that id.
 * A missing or different id must not widen the delete to every visit-flow database.
 */
const crypto = globalThis.crypto;
const accountA = "11111111-1111-4111-8111-111111111111";
const accountB = "22222222-2222-4222-8222-222222222222";
const workspaceA = "33333333-3333-4333-8333-333333333333";
const workspaceA2 = "44444444-4444-4444-8444-444444444444";
const workspaceB = "55555555-5555-4555-8555-555555555555";
const sessionA = "66666666-6666-4666-8666-666666666666";
const sessionB = "77777777-7777-4777-8777-777777777777";
const captureAppDatabase = "cosmaneura-capture-flow";

const deleteScoped = deleteProviderFlowDatabases as (
  factory: IDBFactory, accountId: string,
) => Promise<void>;
const purgeScoped = purgeLocalClinicalWithFlowDatabases as (
  hostPurge: () => Promise<void>, factory: IDBFactory | undefined, accountId: string,
) => Promise<void>;

interface SeededFlow {
  readonly name: string;
  readonly sessionId: string;
  readonly key: CryptoKey;
  readonly active: ActiveCaptureState;
}

function flowDatabaseName(accountId: string, workspaceId: string): string {
  return `scribe-provider-flow:v1:${accountId}:${workspaceId}`;
}

function recordingState(sessionId: string): ActiveCaptureState {
  const lease = {
    protocol_version: "1.0" as const,
    receipt_id: crypto.randomUUID(),
    lease_id: crypto.randomUUID(),
    session_id: sessionId,
    generation: 1,
    issued_at: "2026-09-27T12:00:00.000Z",
    expires_at: "2026-09-27T12:15:00.000Z",
  };
  return {
    schemaVersion: 3,
    channel: "mixed",
    sessionId,
    lease,
    reviewAfterUpload: true,
    captureAuthorizedUntil: lease.expires_at,
    aggregatePlaintextBudgetBytes: 402653184,
    phase: "recording",
    completeIdempotencyKey: "synthetic-complete",
    recordedChunks: 1,
    recordedPlaintextBytes: 320044,
    startedAt: lease.issued_at,
  };
}

async function openNamed(factory: IDBFactory, name: string): Promise<void> {
  const request = factory.open(name, 1);
  request.addEventListener("upgradeneeded", () => {
    if (!request.result.objectStoreNames.contains("keep")) request.result.createObjectStore("keep");
  });
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error ?? new Error("idb_open_failed")));
  });
  database.close();
}

async function seedFlow(
  factory: IDBFactory, accountId: string, workspaceId: string, sessionId: string,
): Promise<SeededFlow> {
  const name = flowDatabaseName(accountId, workspaceId);
  const store = await EncryptedIndexedDbFlowStore.open({
    databaseName: name, indexedDB: factory, crypto,
  });
  try {
    const wrapped = await createWrappedSessionKey(
      new MockCaptureService({ requirePreparation: false }).audioEncryptionKey(),
      crypto,
    );
    await store.putSessionKeyCandidate({
      schemaVersion: 2,
      sessionId,
      keyVersion: wrapped.keyVersion,
      wrappedDek: wrapped.wrappedDek,
      idempotencyKey: `bind-${sessionId.slice(0, 8)}`,
      state: "pending",
    }, wrapped.key);
    const active = recordingState(sessionId);
    await store.putActiveCaptureState(active);
    return { name, sessionId, key: wrapped.key, active };
  } finally {
    store.close();
  }
}

async function databaseNames(factory: IDBFactory): Promise<string[]> {
  const rows = await factory.databases();
  return rows.map(row => row.name).filter((name): name is string => typeof name === "string").sort();
}

async function expectSameKey(left: CryptoKey, right: CryptoKey): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new Uint8Array([1, 2, 3, 4]);
  const encrypted = async (key: CryptoKey): Promise<Uint8Array> => new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain),
  );
  expect(await encrypted(left)).toEqual(await encrypted(right));
}

async function expectVisitIntact(factory: IDBFactory, seeded: SeededFlow): Promise<void> {
  const store = await EncryptedIndexedDbFlowStore.open({
    databaseName: seeded.name, indexedDB: factory, crypto,
  });
  try {
    const key = await store.getSessionKey(seeded.sessionId);
    if (key === null) throw new Error("session_key_missing");
    await expectSameKey(seeded.key, key);
    expect(await store.getActiveCaptureState()).toEqual(seeded.active);
  } finally {
    store.close();
  }
}

interface Device {
  readonly factory: IDBFactory;
  readonly deleting: SeededFlow;
  readonly deletingOtherWorkspace: string;
  readonly colleague: SeededFlow;
  readonly kept: readonly string[];
}

async function seedSharedDevice(): Promise<Device> {
  const factory = new IDBFactory();
  const deleting = await seedFlow(factory, accountA, workspaceA, sessionA);
  const colleague = await seedFlow(factory, accountB, workspaceB, sessionB);
  const deletingOtherWorkspace = flowDatabaseName(accountA, workspaceA2);
  await openNamed(factory, deletingOtherWorkspace);
  const otherVersion = `scribe-provider-flow:v2:${accountA}:${workspaceA}`;
  await openNamed(factory, otherVersion);
  await openNamed(factory, captureAppDatabase);
  return {
    factory,
    deleting,
    deletingOtherWorkspace,
    colleague,
    kept: [colleague.name, otherVersion, captureAppDatabase].sort(),
  };
}

const deleted: AccountSelfDeleteResult = {
  outcome: "deleted", status: "deleted", practiceLeftOwnerless: false, clerkIdentityRemoved: true,
};

class Surface extends EventTarget {
  readonly nodes = new Map<string, Surface>();
  readonly dataset: Record<string, string> = {};
  readonly classList = { add: vi.fn() };
  readonly style = { setProperty: vi.fn() };
  textContent = "";
  markup = "";
  set innerHTML(value: string) {
    this.markup = value;
    for (const name of ["session-actions", "session-title", "session-message", "session-recovery", "provider-workflow", "provider-name"]) {
      if (value.includes(`data-${name}`)) this.nodes.set(`[data-${name}]`, new Surface());
    }
    if (value.includes('class="provider-session-header"')) this.nodes.set(".provider-session-header", new Surface());
  }
  get innerHTML() { return this.markup; }
  querySelector(selector: string) { return this.nodes.get(selector) ?? null; }
  setAttribute() {}
  getBoundingClientRect() { return { bottom: 0 }; }
  replaceChildren() { this.markup = ""; }
  closest(selector: string) { return selector === "button[data-session-action]" ? this : null; }
}

interface DeletingHost extends ProviderApplicationHost {
  clinicalAccountId(): Promise<string>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
  vi.unstubAllGlobals();
  vi.mocked(mountAccountSelfDeleteDialog).mockClear();
});

async function shell(result: AccountSelfDeleteResult | "hold"): Promise<{
  host: DeletingHost;
  device: Device;
  queuePurge: ReturnType<typeof vi.fn<() => Promise<void>>>;
  releaseDelete: (value: AccountSelfDeleteResult) => void;
  dialog: () => AccountSelfDeleteHost;
  clickDelete: () => Promise<void>;
}> {
  vi.stubGlobal("Element", Surface);
  vi.stubGlobal("document", Object.assign(new EventTarget(), {
    visibilityState: "visible", body: new Surface(),
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const device = await seedSharedDevice();
  vi.stubGlobal("indexedDB", device.factory);
  let state: ProviderSessionState = { phase: "ready", revision: crypto.randomUUID() };
  let releaseDelete: (value: AccountSelfDeleteResult) => void = () => undefined;
  const deleteAccount = vi.fn((): Promise<AccountSelfDeleteResult> => {
    if (result === "hold") return new Promise(resolve => { releaseDelete = resolve; });
    return Promise.resolve(result);
  });
  const queuePurge = vi.fn(async () => undefined);
  const host: DeletingHost = {
    clinicalAccountId: async () => accountA,
    connect: vi.fn(async (signal: AbortSignal) => ({
      dispose: async () => undefined,
      workspace: { signal, listEncounters: vi.fn(), openEncounter: vi.fn(), createEncounter: vi.fn() },
    })),
    accountSelfDelete: { deleteAccount },
    purgeLocalClinicalData: queuePurge,
    session: {
      getState: async () => state,
      signIn: async () => state,
      signOut: async () => {
        state = { phase: "signedOut", revision: crypto.randomUUID() };
        return state;
      },
      addListener: async () => ({ remove: async () => undefined }),
    },
  };
  const root = new Surface();
  cleanups.push(mountProviderApplication(root as unknown as HTMLElement, host));
  const settle = async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve(); };
  await settle();
  return {
    host,
    device,
    queuePurge,
    releaseDelete: value => releaseDelete(value),
    dialog: () => {
      const mounted = vi.mocked(mountAccountSelfDeleteDialog).mock.calls.at(-1)?.[1];
      if (!mounted) throw new Error("delete_dialog_not_opened");
      return mounted;
    },
    clickDelete: async () => {
      const target = new Surface();
      target.dataset.sessionAction = "delete-account";
      const event = new Event("click");
      Object.defineProperty(event, "target", { value: target });
      root.dispatchEvent(event);
      await settle();
    },
  };
}

describe("account deletion visit-flow databases", () => {
  it("deletes only the deleting account's flow databases and session keys", async () => {
    const device = await seedSharedDevice();
    const queuePurge = vi.fn(async () => undefined);
    await purgeScoped(queuePurge, device.factory, accountA);
    expect(queuePurge).toHaveBeenCalledOnce();
    await deleteScoped(device.factory, accountA);
    expect(await databaseNames(device.factory)).toEqual(device.kept);
    expect(await databaseNames(device.factory)).not.toContain(device.deleting.name);
    expect(await databaseNames(device.factory)).not.toContain(device.deletingOtherWorkspace);
    await expectVisitIntact(device.factory, device.colleague);
  });

  it("keeps a colleague's visit after the server accepts this account's deletion", async () => {
    const opened = await shell("hold");
    const before = await databaseNames(opened.device.factory);
    await opened.clickDelete();
    const dialog = accountSelfDelete(opened.dialog(), () => undefined);
    dialog.confirm("DELETE");
    const pending = dialog.submit();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(await databaseNames(opened.device.factory)).toEqual(before);
    expect(opened.queuePurge).not.toHaveBeenCalled();
    opened.releaseDelete(deleted);
    await pending;
    expect(opened.queuePurge).toHaveBeenCalledOnce();
    expect(await databaseNames(opened.device.factory)).toEqual(opened.device.kept);
    await expectVisitIntact(opened.device.factory, opened.device.colleague);
  });

  it.each([
    { outcome: "unauthorized" },
    { outcome: "gone" },
  ] as const)("does not delete any visit-flow database on $outcome", async (result) => {
    const opened = await shell(result);
    const before = await databaseNames(opened.device.factory);
    await opened.clickDelete();
    const dialog = accountSelfDelete(opened.dialog(), () => undefined);
    dialog.confirm("DELETE");
    await dialog.submit();
    expect(opened.queuePurge).not.toHaveBeenCalled();
    expect(await databaseNames(opened.device.factory)).toEqual(before);
    await expectVisitIntact(opened.device.factory, opened.device.colleague);
    await expectVisitIntact(opened.device.factory, opened.device.deleting);
  });
});
