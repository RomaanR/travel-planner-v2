import { register } from "node:module";
register("./qa-loader.mjs", { parentURL: import.meta.url, data: { stubs: globalThis.__qaStubs } });
