/**
 * Builds the A2UI generative-UI bundle for the Agent Gym console.
 *
 * The bundle is self-contained (React + @a2ui/react + @a2ui/web_core are
 * inlined) and exposes `window.AgentGymA2UI.mount(el)`. It is written into both
 * runtimes' static directories so the Python (`agentui/`) and Node
 * (`agentui-node/`) servers serve the same artifacts.
 */
import { build } from "esbuild";
import { mkdirSync, copyFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pyStatic = path.resolve(here, "..", "static");
const nodeStatic = path.resolve(here, "..", "..", "agentui-node", "static");

await build({
  entryPoints: [path.resolve(here, "src", "mount.tsx")],
  bundle: true,
  format: "iife",
  globalName: "AgentGymA2UI",
  outfile: path.join(pyStatic, "a2ui-surface.js"),
  minify: true,
  target: ["es2020"],
  jsx: "automatic",
  loader: { ".css": "css" },
  logLevel: "info",
});

// Copy the JS + the emitted CSS next to it into the Node runtime's static dir.
mkdirSync(nodeStatic, { recursive: true });
for (const file of ["a2ui-surface.js", "a2ui-surface.css"]) {
  const src = path.join(pyStatic, file);
  if (existsSync(src)) copyFileSync(src, path.join(nodeStatic, file));
}
console.log("A2UI bundle written to agentui/static and agentui-node/static");
