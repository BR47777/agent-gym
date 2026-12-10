/**
 * Tests for the Node Nebius model registry (`src/model_registry.ts`).
 *
 * Mirrors `agentui/tests/test_model_registry.py`: the tolerant classifier,
 * capability grouping, preferred defaults and the on-disk catalog cache.
 * No network access.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CAP_CHAT, CAP_REASONING, CAP_TOOLS, CAP_VISION, CAP_EMBEDDING, CAP_RERANK, CAP_IMAGE,
  classifyModel, buildCatalog, saveCatalog, loadCatalog, getCatalog, fetchModels, dig, flatten,
} from "../src/model_registry.js";

const RAW = [
  { id: "Qwen/Qwen3-30B-A3B-Instruct-2507", context_length: 32768,
    capabilities: { function_calling: true } },
  { id: "Qwen/Qwen3-Embedding-8B", owned_by: "Qwen" },
  { id: "Qwen/Qwen2.5-VL-72B-Instruct", architecture: { input_modalities: ["text", "image"] } },
  { id: "acme/rerank-v1" },
  { id: "" },
  "not-a-dict",
];

function tmpFile(name = "models.json"): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agm-")), name);
}

test("dig finds a nested key", () => {
  assert.equal(dig({ a: { b: [{ c: 7 }] } }, "c"), 7);
  assert.equal(dig({ a: 1 }, "missing"), undefined);
});

test("flatten lower-cases keys and values", () => {
  const flat = flatten({ Capabilities: { vision: true, list: ["Alpha"] } });
  assert.ok(flat.includes("capabilities"));
  assert.ok(flat.includes("vision"));
  assert.ok(flat.includes("alpha"));
});

test("classifyModel detects embeddings by id", () => {
  assert.ok(classifyModel({ id: "Qwen/Qwen3-Embedding-8B" }).includes(CAP_EMBEDDING));
});

test("classifyModel detects vision by id hint", () => {
  const caps = classifyModel({ id: "Qwen/Qwen2.5-VL-72B-Instruct" });
  assert.ok(caps.includes(CAP_VISION));
  assert.ok(caps.includes(CAP_CHAT));
});

test("classifyModel detects vision by input modality", () => {
  const caps = classifyModel({ id: "acme/omni-x", architecture: { input_modalities: ["text", "image"] } });
  assert.ok(caps.includes(CAP_VISION));
});

test("classifyModel detects tool-calling + reasoning", () => {
  const caps = classifyModel({ id: "acme/reasoner", capabilities: { function_calling: true, reasoning: true } });
  assert.ok(caps.includes(CAP_TOOLS));
  assert.ok(caps.includes(CAP_REASONING));
});

test("classifyModel isolates a reranker", () => {
  assert.deepEqual(classifyModel({ id: "acme/rerank-v2" }), [CAP_RERANK]);
});

test("classifyModel detects image generation from output modality", () => {
  assert.deepEqual(classifyModel({ id: "acme/draw", architecture: { output_modalities: ["image"] } }), [CAP_IMAGE]);
});

test("buildCatalog groups models and picks preferred defaults", () => {
  const catalog = buildCatalog(RAW);
  assert.equal(catalog.count, 4);
  assert.equal(catalog.counts[CAP_EMBEDDING], 1);
  assert.equal(catalog.counts[CAP_VISION], 1);
  assert.equal(catalog.counts[CAP_TOOLS], 1);
  assert.equal(catalog.defaults[CAP_EMBEDDING], "Qwen/Qwen3-Embedding-8B");
  assert.equal(catalog.defaults[CAP_VISION], "Qwen/Qwen2.5-VL-72B-Instruct");
  assert.equal(catalog.defaults[CAP_CHAT], "Qwen/Qwen3-30B-A3B-Instruct-2507");
});

test("defaults fall back to the first model when none is preferred", () => {
  const catalog = buildCatalog([{ id: "acme/rerank-v9" }]);
  assert.equal(catalog.defaults[CAP_RERANK], "acme/rerank-v9");
});

test("saveCatalog + loadCatalog round-trip", () => {
  const file = tmpFile();
  const catalog = buildCatalog(RAW);
  saveCatalog(catalog, file);
  assert.ok(fs.existsSync(file));
  assert.equal(loadCatalog(file).count, catalog.count);
});

test("loadCatalog returns null for missing or invalid files", () => {
  assert.equal(loadCatalog(tmpFile("nope.json")), null);
  const bad = tmpFile("bad.json");
  fs.writeFileSync(bad, "{ not json", "utf8");
  assert.equal(loadCatalog(bad), null);
});

test("fetchModels requires an API key", async () => {
  await assert.rejects(() => fetchModels(""), /required/i);
});

test("getCatalog reads the cache without touching the network", async () => {
  const file = tmpFile();
  saveCatalog(buildCatalog(RAW), file);
  const catalog = await getCatalog("ignored-key", "", file);
  assert.equal(catalog.cached, true);
  assert.equal(catalog.count, 4);
});
