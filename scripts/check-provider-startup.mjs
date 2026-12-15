// Load the emitted iOS provider renderer in jsdom the way the Capacitor host
// does. Synthetic native config only; no device, microphone, auth or network.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { webcrypto } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SourceTextModule } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const [rendererPath, jsdomPathArg] = process.argv.slice(2);
if (!rendererPath) {
  throw new Error("Usage: check-provider-startup.mjs standalone-build [jsdom-module]");
}
const jsdomPath = jsdomPathArg ?? require.resolve("jsdom");
const { JSDOM, VirtualConsole } = await import(pathToFileURL(jsdomPath));
const html = await readFile(resolve(rendererPath, "index.html"), "utf8");
const fixtures = {
  staging: JSON.parse(await readFile(resolve(here, "fixtures/provider-startup-staging.json"), "utf8")),
  production: JSON.parse(await readFile(resolve(here, "fixtures/provider-startup-production.json"), "utf8")),
};

const deferred = () => {
  let resolvePromise, rejectPromise;
  const promise = new Promise((yes, no) => { resolvePromise = yes; rejectPromise = no; });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
};
const turn = () => new Promise(done => setTimeout(done, 10));

// Static proof: the packaged graph must define cosmaneura-capture exactly once.
const assetDir = resolve(rendererPath, "assets");
const defineAssets = [];
for (const name of await readdir(assetDir)) {
  if (!name.endsWith(".js")) continue;
  const source = await readFile(resolve(assetDir, name), "utf8");
  const matches = source.match(/customElements\.define\([`'"]cosmaneura-capture[`'"]/gu) ?? [];
  for (let i = 0; i < matches.length; i += 1) defineAssets.push(name);
}
assert.equal(defineAssets.length, 1, `expected one cosmaneura-capture define, found ${JSON.stringify(defineAssets)}`);

const results = [];
for (const [label, packagedConfiguration] of Object.entries(fixtures)) {
  const errors = [], dynamicImportErrors = [], virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", error => errors.push(String(error && error.message || error)));
  const dom = new JSDOM(html, {
    url: "capacitor://localhost/index.html",
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole,
  });
  const w = dom.window, root = w.document.getElementById("app"), pending = deferred(), calls = [];
  let defineCount = 0;
  const originalDefine = w.customElements.define.bind(w.customElements);
  w.customElements.define = (name, ...rest) => {
    if (name === "cosmaneura-capture") defineCount += 1;
    return originalDefine(name, ...rest);
  };
  Object.defineProperty(w, "crypto", { value: webcrypto });
  w.ResizeObserver = class { observe() {} disconnect() {} };
  Object.assign(w, {
    Headers, Response, TextEncoder, TextDecoder, structuredClone,
    fetch: async url => {
      const target = new URL(url, w.location.href);
      assert.equal(target.protocol, "capacitor:");
      assert.equal(target.hostname, "localhost");
      assert.match(target.pathname, /^\/assets\/[a-zA-Z0-9_-]+\.js$/u);
      return new Response(await readFile(resolve(rendererPath, "." + target.pathname)));
    },
  });
  w.CapacitorCustomPlatform = { name: "ios" };
  w.Capacitor = {
    PluginHeaders: [
      {
        name: "CosmasWorkspaceAuth",
        methods: ["getProviderConfiguration", "getState", "takeRecordingOpenRequest", "removeListener"]
          .map(name => ({ name, rtype: "promise" }))
          .concat([{ name: "addListener", rtype: "callback" }]),
      },
      { name: "IOSPCM", methods: [] },
      { name: "SecureQueue", methods: [] },
    ],
    nativeCallback(plugin, method) {
      assert.equal(plugin, "CosmasWorkspaceAuth");
      assert.equal(method, "addListener");
      return "synthetic-listener";
    },
    async nativePromise(plugin, method) {
      assert.equal(plugin, "CosmasWorkspaceAuth");
      calls.push(method);
      if (method === "getProviderConfiguration") return pending.promise;
      if (method === "getState") return { phase: "signedOut", revision: webcrypto.randomUUID() };
      if (method === "takeRecordingOpenRequest") return { version: 1, pending: false };
      if (method === "removeListener") return;
      throw new Error("unexpected native call " + plugin + "." + method);
    },
  };
  const observer = new w.MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) {
      if (node instanceof w.HTMLLinkElement && node.rel === "stylesheet") {
        node.dispatchEvent(new w.Event("load"));
      }
    }
  });
  observer.observe(w.document.head, { childList: true });
  const modules = new Map(), base = resolve(rendererPath), context = dom.getInternalVMContext();
  const load = async path => {
    path = resolve(path);
    assert.ok(path.startsWith(base + sep) && path.endsWith(".js"));
    if (modules.has(path)) return modules.get(path);
    const module = new SourceTextModule(await readFile(path, "utf8"), {
      context,
      identifier: pathToFileURL(path).href,
      initializeImportMeta(meta) { meta.url = "capacitor://localhost/" + relative(base, path); },
      importModuleDynamically: async (name, referencing) => {
        const loaded = await load(fileURLToPath(new URL(name, referencing.identifier)));
        try {
          if (loaded.status === "unlinked") await loaded.link(link);
          await loaded.evaluate();
        } catch (error) {
          dynamicImportErrors.push(
            name + ": " + (error && error.message ? error.message : String(error)),
          );
          throw error;
        }
        return loaded;
      },
    });
    modules.set(path, module);
    return module;
  };
  const link = (name, referencing) => load(fileURLToPath(new URL(name, referencing.identifier)));
  const entry = w.document.querySelector('script[type="module"]').getAttribute("src");
  const module = await load(resolve(base, entry));
  await module.link(link);
  await module.evaluate();
  await turn();
  assert.ok(root.textContent.includes("Opening Scribe"));
  assert.deepEqual(calls, ["getProviderConfiguration"]);
  pending.resolve(packagedConfiguration);
  for (
    let i = 0;
    i < 150
      && !root.querySelector('[data-session-action="sign-in"]')
      && !/could not open|Setup required/u.test(root.textContent);
    i += 1
  ) await turn();
  const signIn = root.querySelector('[data-session-action="sign-in"]');
  const heading = root.querySelector("h1")?.textContent ?? "";
  const screen = root.textContent.replace(/\s+/g, " ").trim().slice(0, 300);
  const summary = {
    label,
    heading,
    sign_in_reached: !!signIn,
    define_count: defineCount,
    define_assets: defineAssets,
    calls,
    errors,
    dynamic_import_errors: dynamicImportErrors,
    screen,
  };
  results.push(summary);
  assert.equal(dynamicImportErrors.length, 0, JSON.stringify(summary));
  assert.deepEqual(errors, [], JSON.stringify(summary));
  assert.ok(signIn, JSON.stringify(summary));
  assert.equal(signIn.textContent, "Sign in");
  assert.equal(defineCount, 1, JSON.stringify(summary));
  w.dispatchEvent(new w.Event("pagehide"));
  await turn();
  assert.ok(calls.includes("removeListener"));
  observer.disconnect();
  dom.window.close();
}

console.log(JSON.stringify({
  checks_passed: results.length,
  cosmaneura_capture_define_assets: defineAssets,
  native_session: "synthetic-signed-out",
  microphone_opened: false,
  network_used: false,
  results,
}, null, 2));
