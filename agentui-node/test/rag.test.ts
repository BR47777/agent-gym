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

import {
  normalizeText,
  makeChunks,
  VectorIndex,
  SparseIndex,
  buildContext,
  hybridSearch,
  tokenize,
  SEARCH_MODES,
  FUSIONS,
} from "../src/rag_engine.js";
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

// --------------------------------------------------------------------------- //
// Hybrid retrieval (dense + BM25 sparse fusion, ported from txtai)             //
// --------------------------------------------------------------------------- //
function hybridIndex(): { index: VectorIndex; sparse: SparseIndex } {
  const chunks = [
    chunk("The leave policy grants twenty annual leave days.", "a"),
    chunk("Expense claims must be filed within thirty days.", "b", 2),
    chunk("Annual performance review happens in December.", "c", 3),
  ];
  // The dense vectors put chunk c closest to the query, but the keyword
  // "leave" only appears in chunk a — the sparse signal should lift it.
  const index = new VectorIndex();
  index.add(
    [
      [1, 0, 0],
      [0, 1, 0],
      [0.8, 0.6, 0],
    ],
    chunks,
  );
  const sparse = new SparseIndex();
  sparse.add(chunks);
  return { index, sparse };
}

test("tokenize expands CJK to bigrams", () => {
  const tokens = tokenize("Leave policy 请假政策");
  assert.ok(tokens.includes("leave") && tokens.includes("policy"));
  assert.ok(tokens.includes("请假") && tokens.includes("政策"));
});

test("SparseIndex ranks the keyword match first", () => {
  const { sparse } = hybridIndex();
  const hits = sparse.search("annual leave days", 2);
  assert.ok(hits[0].text.startsWith("The leave policy"));
  assert.ok((hits[0].score ?? 0) > 0);
});

test("hybridSearch supports every mode and fusion", () => {
  const { index, sparse } = hybridIndex();
  const qvec = [0.8, 0.6, 0];
  for (const mode of SEARCH_MODES) {
    const hits = hybridSearch(index, sparse, qvec, "annual leave", 2, mode);
    assert.ok(hits.length && hits.every((h) => typeof h.text === "string" && typeof h.score === "number"));
  }
  for (const fusion of FUSIONS) {
    const hits = hybridSearch(index, sparse, qvec, "annual leave", 2, "hybrid", fusion);
    assert.ok(hits.length >= 1 && hits.length <= 2);
  }
});

test("hybridSearch falls back to dense without a sparse index", () => {
  const { index } = hybridIndex();
  const hits = hybridSearch(index, null, [1, 0, 0], "anything", 1);
  assert.ok(hits[0].text.startsWith("The leave policy"));
});
