// Instantiates a built screen (its wasm with its own JS glue) under Node, so
// build.sh refuses a bundle that cannot start. It does not draw anything:
// with no document the screen's start() ends in its error path.
//
//   node kd240/web/check-wasm.mjs [dist | dist.tmp]
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

// The bundle is one of build.sh's two outputs, next to this script. The
// argument only says which: no path is taken from the command line, so
// nothing outside those two directories can be read or imported.
const here = dirname(fileURLToPath(import.meta.url));
function bundleDir(name) {
  switch (name) {
    case undefined:
    case "dist":
      return resolve(here, "dist");
    case "dist.tmp":
      return resolve(here, "dist.tmp");
    default:
      return null;
  }
}
const dir = bundleDir(process.argv[2]);
if (dir === null) {
  console.error("check-wasm: the bundle is dist or dist.tmp (kd240/web/build.sh), not a path");
  process.exit(2);
}
const bytes = readFileSync(resolve(dir, "emco_egui_bg.wasm"));
const mod = await WebAssembly.compile(bytes);
const { default: init } = await import(pathToFileURL(resolve(dir, "emco_egui.js")).href);
const out = await init({ module_or_path: bytes });
await new Promise((r) => setTimeout(r, 100));
console.log(
  `check-wasm: ${dir}: compiled (${WebAssembly.Module.imports(mod).length} imports), ` +
    `instantiated (${out.memory.buffer.byteLength / 65536} pages), start() ran`,
);
