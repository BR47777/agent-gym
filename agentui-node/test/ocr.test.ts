/**
 * Tests for the Node PaddleOCR engine (`src/ocr_engine.ts`) and its RAG
 * integration (`src/rag_engine.ts`). Mirrors the Python suite in
 * `agentui/tests/test_ocr_engine.py`.
 *
 * The HTTP `service` backend is exercised against a stubbed global `fetch`, so
 * no PaddleX server is required. The Node runtime reports the `local` backend
 * as unavailable (it lives in the Python runtime).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_SERVICE_URL,
  OcrError,
  backendInfo,
  boxFrom,
  elementsFromOcr,
  extOf,
  fileType,
  linesFromResult,
  localAvailable,
  normalizePayload,
  ocrLocal,
  ocrService,
  pageText,
  runOcr,
  type OcrResult,
} from "../src/ocr_engine.js";
import { extractFile, extractImage } from "../src/rag_engine.js";

function stubFetch(payload: unknown, status = 200): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const okResult: OcrResult = {
  backend: "service",
  engine: "PaddleX-serving",
  text: "recognised",
  pages: 1,
  page_texts: ["recognised"],
  lines: [],
};

// --------------------------------------------------------------------------- //
// Helpers + normalisation                                                      //
// --------------------------------------------------------------------------- //
test("ocr: extOf handles paths and mixed case", () => {
  assert.equal(extOf("scan.PNG"), ".png");
  assert.equal(extOf("a/b/c/report.pdf"), ".pdf");
  assert.equal(extOf("noext"), "");
  assert.equal(extOf(""), "");
});

test("ocr: fileType maps pdf to 0 and images to 1", () => {
  assert.equal(fileType("invoice.pdf"), 0);
  assert.equal(fileType("scan.jpg"), 1);
  assert.equal(fileType("photo"), 1);
});

test("ocr: boxFrom accepts a 4-point polygon and a flat box", () => {
  assert.deepEqual(boxFrom([[10, 20], [110, 20], [110, 60], [10, 60]]), [10, 20, 110, 60]);
  assert.deepEqual(boxFrom([1, 2, 4, 8]), [1, 2, 4, 8]);
  assert.equal(boxFrom(null), null);
});

test("ocr: linesFromResult reads the plain PP-OCR payload and drops blanks", () => {
  const lines = linesFromResult({
    rec_texts: ["Hello world", "  ", "Second line"],
    rec_scores: [0.99, 0.5, 0.87],
    rec_polys: [
      [[0, 0], [10, 0], [10, 5], [0, 5]],
      [[0, 0]],
      [[0, 6], [9, 6], [9, 9], [0, 9]],
    ],
  });
  assert.deepEqual(lines.map((l) => l.text), ["Hello world", "Second line"]);
  assert.equal(lines[0].score, 0.99);
  assert.deepEqual(lines[0].box, [0, 0, 10, 5]);
});

test("ocr: linesFromResult falls back to dt_polys", () => {
  const lines = linesFromResult({
    rec_texts: ["Fallback"],
    rec_scores: [0.7],
    dt_polys: [[[1, 1], [5, 1], [5, 4], [1, 4]]],
  });
  assert.deepEqual(lines[0].box, [1, 1, 5, 4]);
});

test("ocr: pageText prefers lines, then markdown, then blocks", () => {
  const lines = [
    { text: "Alpha", score: 1, box: null },
    { text: "Beta", score: 1, box: null },
  ];
  assert.equal(pageText({}, lines), "Alpha\nBeta");
  assert.equal(pageText({ markdown: "# Title" }, []), "# Title");
  assert.equal(pageText({ parsing_res_list: [{ content: "block" }] }, []), "block");
  assert.equal(pageText({}, []), "");
});

test("ocr: normalizePayload returns one shape across pages", () => {
  const raw = [
    { rec_texts: ["Page one"], rec_scores: [1], rec_polys: [[[0, 0], [1, 0], [1, 1], [0, 1]]] },
    { markdown: "Page two body" },
  ];
  const out = normalizePayload(raw, "local", "PP-StructureV3");
  assert.equal(out.backend, "local");
  assert.equal(out.engine, "PP-StructureV3");
  assert.equal(out.pages, 2);
  assert.deepEqual(out.page_texts, ["Page one", "Page two body"]);
});

// --------------------------------------------------------------------------- //
// Dispatch                                                                     //
// --------------------------------------------------------------------------- //
test("ocr: runOcr rejects an unknown backend", async () => {
  await assert.rejects(() => runOcr(Buffer.from("x"), "scan.png", { backend: "bogus" }), OcrError);
});

test("ocr: the local backend is unavailable in Node", async () => {
  assert.equal(localAvailable(), false);
  await assert.rejects(() => ocrLocal(), OcrError);
  await assert.rejects(() => runOcr(Buffer.from("x"), "scan.png", { backend: "local" }), OcrError);
});

test("ocr: backendInfo advertises the service backend >= image types", () => {
  const info = backendInfo();
  assert.equal(info.service, true);
  assert.equal(info.local, false);
  assert.equal(info.default_service_url, DEFAULT_SERVICE_URL);
  assert.ok(info.image_exts.includes(".png"));
});

// --------------------------------------------------------------------------- //
// HTTP service backend (stubbed fetch)                                         //
// --------------------------------------------------------------------------- //
test("ocr: ocrService parses a PaddleX payload", async () => {
  const restore = stubFetch({
    errorCode: 0,
    result: {
      ocrResults: [
        {
          prunedResult: {
            rec_texts: ["Total: 42"],
            rec_scores: [0.98],
            rec_polys: [[[0, 0], [8, 0], [8, 3], [0, 3]]],
          },
        },
      ],
    },
  });
  try {
    const result = await ocrService(Buffer.from("raw"), "scan.png", "http://x/ocr");
    assert.equal(result.backend, "service");
    assert.equal(result.engine, "PaddleX-serving");
    assert.equal(result.text, "Total: 42");
    assert.equal(result.lines[0].score, 0.98);
  } finally {
    restore();
  }
});

test("ocr: ocrService raises on a non-zero errorCode", async () => {
  const restore = stubFetch({ errorCode: 7, errorMsg: "bad request" });
  try {
    await assert.rejects(() => ocrService(Buffer.from("raw"), "scan.png"), OcrError);
  } finally {
    restore();
  }
});

test("ocr: ocrService raises on a non-OK HTTP status", async () => {
  const restore = stubFetch({}, 500);
  try {
    await assert.rejects(() => ocrService(Buffer.from("raw"), "scan.png"), OcrError);
  } finally {
    restore();
  }
});

// --------------------------------------------------------------------------- //
// RAG integration                                                              //
// --------------------------------------------------------------------------- //
test("ocr: elementsFromOcr maps one element per page", () => {
  const elements = elementsFromOcr("dir/scan.png", {
    ...okResult,
    pages: 2,
    page_texts: ["one", "two"],
  });
  assert.deepEqual(elements.map((e) => e.source), ["scan.png", "scan.png"]);
  assert.deepEqual(elements.map((e) => e.page), [1, 2]);
  assert.ok(elements.every((e) => e.element_type === "ocr"));
});

test("ocr: extractFile requires OCR to index an image", async () => {
  await assert.rejects(() => extractFile("scan.png", Buffer.from("x")), /enable PaddleOCR/);
});

test("ocr: extractFile routes images through the OCR callable", async () => {
  const elements = await extractFile("scan.png", Buffer.from("x"), {
    ocr: async () => okResult,
  });
  assert.equal(elements.length, 1);
  assert.equal(elements[0].element_type, "ocr");
  assert.equal(elements[0].text, "recognised");
});

test("ocr: extractImage returns nothing when OCR finds no text", async () => {
  const elements = await extractImage("scan.jpg", Buffer.from("x"), async () => ({
    ...okResult,
    text: "",
    page_texts: [],
  }));
  assert.deepEqual(elements, []);
});
