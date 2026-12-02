import { describe, expect, it } from "vitest";

import { HOSTED_MAX_CHUNKS, PREVIEW_COOKIE_NAME } from "./constants";
import { PreviewCaptureDomain } from "./domain";
import { createPreviewRequestHandler } from "./handler";
import {
  InMemoryPreviewRepository,
  type PreviewEnvelope,
  type PreviewRepository,
  type PreviewScopeState,
  type VersionedScopeState,
} from "./repository";

const HOST = "capture.example.azurestaticapps.net";
const ORIGIN = `https://${HOST}`;
const FUNCTION_BOOTSTRAP = "https://function.azurewebsites.net/api/capture/preview/bootstrap";
const BOOTSTRAP_PATH = "/api/capture/preview/bootstrap";
const DEFAULT_DAILY_CEILING = 250;

describe("shared anonymous bootstrap quota", () => {
  it("rejects a cookieless bootstrap with no single caller address before charging the shared day", async () => {
    const harness = createHarness(3);
    const anonymous = [
      "203.0.113.10, 198.51.100.2",
      "203.0.113.10 ",
      "203.0.113.010",
      "203.0.113.256",
      "203.0.113.10:443",
      "2001:db8::1",
      "unknown",
    ];
    await harness.expectRefusal(harness.bootstrap({ caller: null }), 403, "preview_caller_unproven");
    for (const caller of anonymous) {
      await harness.expectRefusal(
        harness.bootstrap({ caller }),
        403,
        "preview_caller_unproven",
      );
    }
    await harness.expectNewScope("203.0.113.10");
    await harness.expectNewScope("203.0.113.11");
    await harness.expectNewScope("203.0.113.12");
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.13" }),
      429,
      "preview_daily_capacity_exhausted",
    );
  });

  it("gives one caller address one new scope per UTC day and refuses the rest before they spend the shared budget", async () => {
    const harness = createHarness(3);
    const first = await harness.expectNewScope("203.0.113.10");
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.10" }),
      429,
      "preview_daily_capacity_exhausted",
    );
    await harness.expectRefusal(
      harness.bootstrap({
        caller: "203.0.113.10",
        cookie: `${PREVIEW_COOKIE_NAME}=${"b".repeat(43)}`,
      }),
      429,
      "preview_daily_capacity_exhausted",
    );
    await harness.expectNewScope("198.51.100.20");
    await harness.expectNewScope("198.51.100.21");
    await harness.expectRefusal(
      harness.bootstrap({ caller: "198.51.100.22" }),
      429,
      "preview_daily_capacity_exhausted",
    );
    await harness.expectRefresh(first.cookie, "203.0.113.10");
    await harness.expectRefusal(
      harness.bootstrap({ caller: "198.51.100.22" }),
      429,
      "preview_daily_capacity_exhausted",
    );

    harness.now.setTime(Date.parse("2026-08-21T00:00:00.000Z"));
    await harness.expectNewScope("203.0.113.10");
    await harness.expectNewScope("198.51.100.22");
  });

  it("keeps the caller charge on the shared repository when a second function instance handles the next request", async () => {
    const harness = createHarness(3);
    const secondInstance = harness.secondHandler();
    await harness.expectNewScope("203.0.113.40");
    await expectRefusal(
      bootstrapRequest({ caller: "203.0.113.40" }),
      secondInstance,
      harness.repository,
      429,
      "preview_daily_capacity_exhausted",
    );
    const response = await secondInstance(bootstrapRequest({ caller: "203.0.113.41" }));
    expect(response.status).toBe(200);
    expect(harness.repository.createdScopes).toBe(2);
  });

  it("charges the same caller once whether the request arrives on the static host or the linked function URL", async () => {
    const harness = createHarness(3);
    await harness.expectNewScope("203.0.113.50", {
      url: `${ORIGIN}${BOOTSTRAP_PATH}`,
      originalUrl: null,
    });
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.50" }),
      429,
      "preview_daily_capacity_exhausted",
    );
    await harness.expectNewScope("203.0.113.51");
  });

  it("stops the 251st distinct caller at the default daily ceiling and still refreshes an issued cookie", async () => {
    const harness = createHarness();
    const first = await harness.expectNewScope("203.0.113.10");
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.10" }),
      429,
      "preview_daily_capacity_exhausted",
    );
    for (let index = 1; index < DEFAULT_DAILY_CEILING; index += 1) {
      await harness.expectNewScope(address(index));
    }
    await harness.expectRefusal(
      harness.bootstrap({ caller: address(DEFAULT_DAILY_CEILING) }),
      429,
      "preview_daily_capacity_exhausted",
    );
    await harness.expectRefresh(first.cookie, "203.0.113.10");
  });

  it("admits only one of two overlapping new-scope bootstraps for the same caller address", async () => {
    const harness = createHarness(3);
    const responses = await Promise.all([
      harness.handle(harness.bootstrap({ caller: "203.0.113.60" })),
      harness.handle(harness.bootstrap({ caller: "203.0.113.60" })),
    ]);
    const statuses = responses.map((response) => response.status).sort((left, right) => left - right);
    expect(statuses).toEqual([200, 429]);
    expect(harness.repository.createdScopes).toBe(1);
    for (const response of responses) {
      if (response.status === 429) expect(response.headers.get("set-cookie")).toBeNull();
    }
    await harness.expectNewScope("203.0.113.61");
    await harness.expectNewScope("203.0.113.62");
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.63" }),
      429,
      "preview_daily_capacity_exhausted",
    );
  });

  it("does not spend a bootstrap slot on the direct function host, a bad origin, a bootstrap body, or any other route", async () => {
    const harness = createHarness(1);
    await harness.expectRefusal(
      harness.bootstrap({
        caller: "203.0.113.70",
        url: FUNCTION_BOOTSTRAP,
        originalUrl: null,
        origin: "https://function.azurewebsites.net",
      }),
      403,
      "preview_host_rejected",
    );
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.70", origin: "https://evil.example" }),
      403,
      "preview_origin_rejected",
    );
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.70", origin: null }),
      403,
      "preview_origin_required",
    );
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.70", body: "{}" }),
      413,
      "request_too_large",
    );

    const health = await harness.handle(new Request(`${ORIGIN}/api/capture/preview/health`));
    expect(health.status).toBe(200);
    expect(harness.repository.successfulClaims).toBe(0);

    const consent = await harness.handle(new Request(`${ORIGIN}/api/capture/consents`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "Idempotency-Key": "quota-consent-0001",
        "X-Forwarded-For": "203.0.113.70",
      },
      body: "{}",
    }));
    expect(consent.status).toBe(401);
    expect(harness.repository.successfulClaims).toBe(0);

    const upload = await harness.handle(new Request(
      `${ORIGIN}/api/capture/preview/uploads/${"ab".repeat(32)}/11111111-1111-4111-8111-111111111111`,
      {
        method: "PUT",
        headers: {
          Origin: ORIGIN,
          "Content-Type": "application/octet-stream",
          "X-Forwarded-For": "203.0.113.70",
          "X-Capture-Upload-Receipt": "11111111-1111-4111-8111-111111111111",
        },
        body: new Uint8Array([1]),
      },
    ));
    expect(upload.status).toBe(422);
    expect(harness.repository.successfulClaims).toBe(0);
    expect(harness.repository.createdScopes).toBe(0);

    await harness.expectNewScope("203.0.113.70");
    await harness.expectRefusal(
      harness.bootstrap({ caller: "203.0.113.71" }),
      429,
      "preview_daily_capacity_exhausted",
    );
  });
});

class RecordingRepository implements PreviewRepository {
  public successfulClaims = 0;
  public createdScopes = 0;

  public constructor(private readonly inner: PreviewRepository) {}

  public async claimBootstrapSlot(bucketId: string, maximum: number): Promise<boolean> {
    const claimed = await this.inner.claimBootstrapSlot(bucketId, maximum);
    if (claimed) this.successfulClaims += 1;
    return claimed;
  }

  public async createScope(state: PreviewScopeState): Promise<void> {
    await this.inner.createScope(state);
    this.createdScopes += 1;
  }

  public health(): Promise<void> {
    return this.inner.health();
  }

  public readScope(scopeId: string): Promise<VersionedScopeState | null> {
    return this.inner.readScope(scopeId);
  }

  public replaceScope(state: PreviewScopeState, expectedEtag: string): Promise<void> {
    return this.inner.replaceScope(state, expectedEtag);
  }

  public readEnvelope(scopeId: string, objectId: string): Promise<PreviewEnvelope | null> {
    return this.inner.readEnvelope(scopeId, objectId);
  }

  public createEnvelope(envelope: PreviewEnvelope): Promise<void> {
    return this.inner.createEnvelope(envelope);
  }

  public deleteEnvelope(scopeId: string, objectId: string): Promise<void> {
    return this.inner.deleteEnvelope(scopeId, objectId);
  }
}

interface BootstrapOptions {
  readonly caller?: string | null;
  readonly cookie?: string;
  readonly origin?: string | null;
  readonly url?: string;
  readonly originalUrl?: string | null;
  readonly body?: BodyInit;
}

function createHarness(maxNewScopesPerDay?: number) {
  const now = new Date("2026-08-20T15:04:05.000Z");
  const repository = new RecordingRepository(new InMemoryPreviewRepository());
  const domainOptions = {
    now: () => now,
    ...(maxNewScopesPerDay === undefined ? {} : { maxNewScopesPerDay }),
  };
  const handlerOptions = {
    allowedHosts: [HOST],
    allowedHostSuffixes: [],
  };
  const handle = createPreviewRequestHandler(
    new PreviewCaptureDomain(repository, domainOptions),
    handlerOptions,
  );

  return {
    now,
    repository,
    handle,
    bootstrap(options: BootstrapOptions = {}): Request {
      return bootstrapRequest(options);
    },
    secondHandler(): (request: Request) => Promise<Response> {
      return createPreviewRequestHandler(
        new PreviewCaptureDomain(repository, domainOptions),
        handlerOptions,
      );
    },
    async expectNewScope(caller: string, options: BootstrapOptions = {}): Promise<{ cookie: string }> {
      const claims = repository.successfulClaims;
      const creates = repository.createdScopes;
      const response = await handle(bootstrapRequest({ ...options, caller }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        mode: "synthetic",
        microphone_enabled: false,
        max_chunks: HOSTED_MAX_CHUNKS,
      });
      expect(repository.createdScopes).toBe(creates + 1);
      expect(repository.successfulClaims).toBeGreaterThan(claims);
      const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
      expect(cookie).toMatch(new RegExp(`^${PREVIEW_COOKIE_NAME}=[A-Za-z0-9_-]{43}$`, "u"));
      return { cookie: cookie ?? "" };
    },
    async expectRefresh(cookie: string, caller: string): Promise<void> {
      const claims = repository.successfulClaims;
      const creates = repository.createdScopes;
      const response = await handle(bootstrapRequest({ caller, cookie }));
      expect(response.status).toBe(200);
      expect(repository.successfulClaims).toBe(claims);
      expect(repository.createdScopes).toBe(creates);
    },
    async expectRefusal(request: Request, status: number, code: string): Promise<void> {
      await expectRefusal(request, handle, repository, status, code);
    },
  };
}

function bootstrapRequest(options: BootstrapOptions = {}): Request {
  const url = options.url ?? FUNCTION_BOOTSTRAP;
  const headers = new Headers();
  if (options.origin !== null) headers.set("origin", options.origin ?? ORIGIN);
  if (options.originalUrl !== null && options.url === undefined) {
    headers.set("x-ms-original-url", options.originalUrl ?? `${ORIGIN}${BOOTSTRAP_PATH}`);
  } else if (options.originalUrl !== undefined && options.originalUrl !== null) {
    headers.set("x-ms-original-url", options.originalUrl);
  }
  if (options.caller !== undefined && options.caller !== null) {
    headers.set("x-forwarded-for", options.caller);
  }
  if (options.cookie !== undefined) headers.set("cookie", options.cookie);
  const body = options.body;
  return new Request(url, {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

async function expectRefusal(
  request: Request,
  handle: (request: Request) => Promise<Response>,
  repository: RecordingRepository,
  status: number,
  code: string,
): Promise<void> {
  const claims = repository.successfulClaims;
  const creates = repository.createdScopes;
  const response = await handle(request);
  expect(response.status).toBe(status);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(await response.json()).toEqual({
    detail: { code, message: "synthetic preview request rejected" },
  });
  expect(repository.successfulClaims).toBe(claims);
  expect(repository.createdScopes).toBe(creates);
}

function address(index: number): string {
  return `198.51.100.${String(index)}`;
}
