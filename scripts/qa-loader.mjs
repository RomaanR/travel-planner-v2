// Module-resolution hook used by scripts/test-stream-protocol.mjs.
// Maps "@/..." to src/, and replaces selected specifiers with stubs registered on globalThis.__qa.mods.
import { pathToFileURL, fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let STUBS = {}; // specifier -> export names

export function initialize(data) { STUBS = data.stubs; }

export async function resolve(specifier, context, next) {
  if (specifier in STUBS) return { url: `qa-stub:${encodeURIComponent(specifier)}`, shortCircuit: true };
  if (specifier.startsWith("@/")) {
    const base = path.join(ROOT, "src", specifier.slice(2));
    for (const ext of [".ts", ".tsx", "/index.ts"]) {
      if (existsSync(base + ext)) {
        const url = pathToFileURL(base + ext).href; return next(url, context);
      }
    }
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (url.startsWith("qa-stub:")) {
    const spec = decodeURIComponent(url.slice("qa-stub:".length));
    const names = STUBS[spec];
    const src = names.map((n) => `export const ${n} = globalThis.__qa.mods[${JSON.stringify(spec)}][${JSON.stringify(n)}];`).join("\n");
    return { format: "module", source: src, shortCircuit: true };
  }
  return next(url, context);
}
