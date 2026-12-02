import { PreviewCaptureDomain, createPreviewRequestHandler } from "@cosmaneura-scribe/capture-preview-domain";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CosmosPreviewRepository } from "./cosmos-repository";

const HOST = "capture.example.azurestaticapps.net";
const ORIGIN = `https://${HOST}`;
const BOOTSTRAP = "https://function.azurewebsites.net/api/capture/preview/bootstrap";

const cosmos = vi.hoisted(() => ({
  backend: null as FakeCosmos | null,
}));

vi.mock("@azure/cosmos", () => ({
  CosmosClient: class {
    public database(): { container: () => FakeCosmos } {
      const backend = cosmos.backend;
      if (backend === null) throw new Error("cosmos test backend is not installed");
      return { container: () => backend };
    }
  },
}));

vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: class {},
}));

describe("Cosmos shared anonymous bootstrap quota", () => {
  let backend: FakeCosmos;

  beforeEach(() => {
    backend = new FakeCosmos();
    cosmos.backend = backend;
  });

  it("charges one global day document per new scope and refuses the next new scope from that caller before another charge", async () => {
    const harness = createHarness();
    await harness.expectRefusal(harness.request({ caller: null }), 403, "preview_caller_unproven");
    const first = await harness.expectNewScope("203.0.113.10");
    await harness.expectRefusal(
      harness.request({ caller: "203.0.113.10" }),
      429,
      "preview_daily_capacity_exhausted",
    );
    await harness.expectNewScope("203.0.113.11");
    await harness.expectNewScope("203.0.113.12");
    await harness.expectRefusal(
      harness.request({ caller: "203.0.113.13" }),
      429,
      "preview_daily_capacity_exhausted",
    );
    await harness.expectRefresh(first, "203.0.113.10");
    expect(backend.budgetIds()).toContain("capture-preview-bootstrap:2026-08-20");
  });

  it("keeps the charge when a second repository instance serves the next bootstrap", async () => {
    const harness = createHarness();
    await harness.expectNewScope("203.0.113.20");
    const other = createHarness();
    await other.expectRefusal(
      other.request({ caller: "203.0.113.20" }),
      429,
      "preview_daily_capacity_exhausted",
    );
    await other.expectNewScope("203.0.113.21");
  });

  it("lets only one overlapping bootstrap from the same caller address commit a scope", async () => {
    const harness = createHarness();
    backend.armStaleBudgetReads(2);
    const responses = await Promise.all([
      harness.handle(harness.request({ caller: "203.0.113.30" })),
      harness.handle(harness.request({ caller: "203.0.113.30" })),
    ]);
    expect(responses.map((response) => response.status).sort((left, right) => left - right)).toEqual([
      200,
      429,
    ]);
    expect(harness.createdScopes).toBe(1);
    await harness.expectNewScope("203.0.113.31");
    await harness.expectNewScope("203.0.113.32");
    await harness.expectRefusal(
      harness.request({ caller: "203.0.113.33" }),
      429,
      "preview_daily_capacity_exhausted",
    );
  });
});

class CosmosStatusError extends Error {
  public constructor(public readonly code: number) {
    super("cosmos request failed");
    this.name = "CosmosStatusError";
  }
}

interface StoredDocument {
  id: string;
  scopeId: string;
  _etag?: string;
}

class FakeCosmos {
  readonly #documents = new Map<string, StoredDocument>();
  #etag = 0;
  #staleReadsRemaining = 0;
  #releaseFirstRead: (() => void) | undefined;

  public armStaleBudgetReads(count: number): void {
    this.#staleReadsRemaining = count;
  }

  public budgetIds(): string[] {
    return [...this.#documents.values()]
      .filter((document) => document.id.startsWith("capture-preview-bootstrap:"))
      .map((document) => document.id)
      .sort();
  }

  public async read(): Promise<void> {
    await Promise.resolve();
  }

  public item(id: string, partition: string): {
    read: () => Promise<{ resource?: StoredDocument }>;
    replace: (
      body: StoredDocument,
      options: { accessCondition?: { type?: string; condition?: string } },
    ) => Promise<void>;
  } {
    return {
      read: () => this.#read(id, partition),
      replace: (body, options) => this.#replace(id, partition, body, options),
    };
  }

  public readonly items = {
    create: (body: StoredDocument): Promise<void> => this.#create(body),
  };

  async #read(id: string, partition: string): Promise<{ resource?: StoredDocument }> {
    const key = documentKey(partition, id);
    if (this.#staleReadsRemaining > 0 && id.startsWith("capture-preview-bootstrap:")) {
      const snapshot = this.#snapshot(key);
      this.#staleReadsRemaining -= 1;
      if (this.#releaseFirstRead === undefined) {
        await new Promise<void>((resolve) => {
          this.#releaseFirstRead = resolve;
        });
      } else {
        const release = this.#releaseFirstRead;
        this.#releaseFirstRead = undefined;
        release();
      }
      if (snapshot === undefined) throw new CosmosStatusError(404);
      return { resource: snapshot };
    }
    const snapshot = this.#snapshot(key);
    if (snapshot === undefined) throw new CosmosStatusError(404);
    return { resource: snapshot };
  }

  async #create(body: StoredDocument): Promise<void> {
    const key = documentKey(body.scopeId, body.id);
    if (this.#documents.has(key)) throw new CosmosStatusError(409);
    const stored = structuredClone(body);
    stored._etag = this.#nextEtag();
    this.#documents.set(key, stored);
    await Promise.resolve();
  }

  async #replace(
    id: string,
    partition: string,
    body: StoredDocument,
    options: { accessCondition?: { type?: string; condition?: string } },
  ): Promise<void> {
    const key = documentKey(partition, id);
    const current = this.#documents.get(key);
    const condition = options.accessCondition;
    if (
      current === undefined ||
      condition?.type !== "IfMatch" ||
      condition.condition !== current._etag
    ) {
      throw new CosmosStatusError(current === undefined ? 404 : 412);
    }
    const stored = structuredClone(body);
    stored.id = id;
    stored.scopeId = partition;
    stored._etag = this.#nextEtag();
    this.#documents.set(key, stored);
    await Promise.resolve();
  }

  #snapshot(key: string): StoredDocument | undefined {
    const stored = this.#documents.get(key);
    return stored === undefined ? undefined : structuredClone(stored);
  }

  #nextEtag(): string {
    this.#etag += 1;
    return `"${String(this.#etag)}"`;
  }
}

function documentKey(partition: string, id: string): string {
  return `${partition}\u0000${id}`;
}

function createHarness(): {
  createdScopes: number;
  handle: (request: Request) => Promise<Response>;
  request: (options: { readonly caller?: string | null; readonly cookie?: string }) => Request;
  expectNewScope: (caller: string) => Promise<string>;
  expectRefresh: (cookie: string, caller: string) => Promise<void>;
  expectRefusal: (request: Request, status: number, code: string) => Promise<void>;
} {
  const repository = new CosmosPreviewRepository({
    endpoint: "https://synthetic-preview.documents.azure.com/",
    databaseId: "capture-preview",
    containerId: "workflow-state",
    managedIdentityClientId: "22222222-2222-4222-8222-222222222222",
  });
  let successfulClaims = 0;
  let createdScopes = 0;
  const claim = repository.claimBootstrapSlot.bind(repository);
  const create = repository.createScope.bind(repository);
  repository.claimBootstrapSlot = async (bucketId, maximum) => {
    const claimed = await claim(bucketId, maximum);
    if (claimed) successfulClaims += 1;
    return claimed;
  };
  repository.createScope = async (state) => {
    await create(state);
    createdScopes += 1;
  };
  const handle = createPreviewRequestHandler(
    new PreviewCaptureDomain(repository, {
      now: () => new Date("2026-08-20T15:04:05.000Z"),
      maxNewScopesPerDay: 3,
    }),
    { allowedHosts: [HOST], allowedHostSuffixes: [] },
  );

  return {
    get createdScopes() {
      return createdScopes;
    },
    handle,
    request(options) {
      const headers = new Headers({
        origin: ORIGIN,
        "x-ms-original-url": `${ORIGIN}/api/capture/preview/bootstrap`,
      });
      if (options.caller !== undefined && options.caller !== null) {
        headers.set("x-forwarded-for", options.caller);
      }
      if (options.cookie !== undefined) headers.set("cookie", options.cookie);
      return new Request(BOOTSTRAP, { method: "POST", headers });
    },
    async expectNewScope(caller) {
      const claims = successfulClaims;
      const creates = createdScopes;
      const response = await handle(this.request({ caller }));
      expect(response.status).toBe(200);
      expect(createdScopes).toBe(creates + 1);
      expect(successfulClaims).toBeGreaterThan(claims);
      const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
      expect(cookie).toMatch(/^__Host-capture_preview=[A-Za-z0-9_-]{43}$/u);
      return cookie ?? "";
    },
    async expectRefresh(cookie, caller) {
      const claims = successfulClaims;
      const creates = createdScopes;
      const response = await handle(this.request({ caller, cookie }));
      expect(response.status).toBe(200);
      expect(successfulClaims).toBe(claims);
      expect(createdScopes).toBe(creates);
    },
    async expectRefusal(request, status, code) {
      const claims = successfulClaims;
      const creates = createdScopes;
      const response = await handle(request);
      expect(response.status).toBe(status);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.json()).toEqual({
        detail: { code, message: "synthetic preview request rejected" },
      });
      expect(successfulClaims).toBe(claims);
      expect(createdScopes).toBe(creates);
    },
  };
}
