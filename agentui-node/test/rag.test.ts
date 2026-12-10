/**
 * Tests for the Node RAG engine (`src/rag_engine.ts`).
 *
 * Pure-function checks over the document-intelligence pipeline: whitespace
 * normalisation, ordered chunking with overlap, the cosine vector index, and
 * grounded context building. Mirrors the Python suite in
 * `agentui/tests/test_rag_engine.py`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { normalizeText, makeChunks, VectorIndex, buildContext } from "../src/rag_engine.js";
import type { Chunk, Element } from "../src/rag_engine.js";

function el(text: string): Element {
  return { source: "doc.txt", page: 1, element_type: "text", section: null, text };
}

function chunk(text: string, id = "c", page: number | null = 1): Chunk {
  return { chunk_id: id, source: "doc.txt", page, section: null, text, chars: text.length };
}

test("normalizeText collapses whitespace", () => {
  const out = normalizeText("  hello\t\tworld  \n\n\n\n next  ");
  assert.equal(out, "hello world \n\n next");
  assert.ok(!out.includes("\n\n\n"));
  assert.ok(!out.includes("  "));
});

test("makeChunks keeps a short element whole", () => {
  const chunks = makeChunks([el("Short policy text.")]);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].text, "Short policy text.");
  assert.equal(chunks[0].chars, "Short policy text.".length);
});

test("makeChunks splits a long element within the limit", () => {
  const text = Array.from(
    { length: 40 },
    (_, i) => `Sentence ${i} explains the leave policy in detail.`,
  ).join(" ");
  const chunks = makeChunks([el(text)], 120, 20);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.chars <= 120));
  assert.equal(new Set(chunks.map((c) => c.chunk_id)).size, chunks.length);
});

test("makeChunks deduplicates identical elements", () => {
  assert.equal(makeChunks([el("Same text."), el("Same text.")]).length, 1);
});

test("VectorIndex returns the closest chunk first", () => {
  const index = new VectorIndex();
  index.add([[1, 0], [0, 1]], [chunk("alpha", "a"), chunk("beta", "b", 2)]);
  assert.equal(index.size, 2);

  const hits = index.search([1, 0], 2);
  assert.equal(hits[0].text, "alpha");
  assert.ok(Math.abs((hits[0].score ?? 0) - 1) < 1e-6);
  assert.equal(hits[1].text, "beta");
});

test("buildContext labels sources with [S1]", () => {
  const context = buildContext([{ ...chunk("alpha", "a"), score: 0.5 }]);
  assert.ok(context.includes("[S1]"));
  assert.ok(context.includes("alpha"));
  assert.ok(context.includes("Document: doc.txt"));
});
