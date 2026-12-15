// Package the existing iOS entry in one Vite/rollup graph so capture-app
// evaluates once. Provider CSS still comes from the built provider library.
// No account configuration, native operation, installation or service access.
import { build } from "vite";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [output, option, providerDirectory] = process.argv.slice(2);
if (!output || option !== "--provider-dir" || !providerDirectory) {
  throw new Error("Usage: build-ios-provider-renderer.mjs NEW_OUTPUT --provider-dir BUILT_PROVIDER_DIR");
}
const destination = resolve(output), provider = resolve(providerDirectory);
const names = ["provider-capture.js", "provider-capture.css"];
const inputs = await Promise.all(names.map(name => readFile(join(provider, name))));
const hashes = Object.fromEntries(names.map((name, index) => [name, createHash("sha256").update(inputs[index]).digest("hex")]));
await mkdir(destination); // Exclusive output: never empty another build.
await build({
  configFile: join(repo, "apps/capture/standalone.vite.config.ts"),
  root: join(repo, "apps/capture/standalone"),
  build: { outDir: destination },
  resolve: {
    // Match provider.vite.config.ts: bind reviewed secure-queue source, not a cached dist.
    alias: {
      "@cosmaneura-scribe/capacitor-secure-queue": join(
        repo, "apps/capture/native-plugins/secure-queue/src/index.ts",
      ),
    },
  },
});
const assets = await readdir(join(destination, "assets"));
const workspace = assets.find(name => /^ios-workspace-.*\.js$/u.test(name));
if (!workspace) throw new Error("The existing iOS entry did not emit an ios-workspace chunk");
const workspaceSource = await readFile(join(destination, "assets", workspace), "utf8");
if (workspaceSource.includes("./provider-capture.js") || workspaceSource.includes("provider-capture.js")) {
  throw new Error("iOS workspace must not load a separate provider-capture.js copy");
}
const jsAssets = assets.filter(name => name.endsWith(".js"));
const defineMatches = [];
for (const name of jsAssets) {
  const source = await readFile(join(destination, "assets", name), "utf8");
  const matches = source.match(/customElements\.define\([`'"]cosmaneura-capture[`'"]/gu) ?? [];
  for (let i = 0; i < matches.length; i += 1) defineMatches.push(name);
}
if (defineMatches.length !== 1) {
  throw new Error(
    "cosmaneura-capture must be defined exactly once in the renderer; found "
      + JSON.stringify(defineMatches),
  );
}
// Styles only from the built provider library; JS stays in the shared Vite graph.
await writeFile(join(destination, "assets", "provider-capture.css"), inputs[1]);
const entry = join(destination, "index.html");
await writeFile(entry, (await readFile(entry, "utf8")).replace("</head>", '<link rel="stylesheet" href="./assets/provider-capture.css"></head>'));
await writeFile(join(destination, "provider-inputs.json"), JSON.stringify({
  schema: 1,
  provider_files_sha256: hashes,
  shared_module_graph: true,
  cosmaneura_capture_define_asset: defineMatches[0],
  enabled: false,
}, null, 2) + "\n");
console.log(JSON.stringify({
  renderer: destination,
  provider_files_sha256: hashes,
  cosmaneura_capture_define_asset: defineMatches[0],
}));
