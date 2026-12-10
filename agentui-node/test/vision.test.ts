/**
 * Tests for the Node Vision engine (`src/vision_engine.ts`).
 *
 * Mirrors `agentui/tests/test_vision_engine.py`: the base64 data URL, the
 * tolerant Ultralytics parser, analytics, and the YOLO/CSV/JSON exporters,
 * plus the Nebius VLM call shape via a fake chat client. No network access.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  dataUrl, analyzeNebius, extractDetections, analytics,
  exportYoloLabels, detectionsToCsv, detectionsToJson,
} from "../src/vision_engine.js";

const ULTRALYTICS_PAYLOAD = {
  images: [{
    results: [
      { name: "person", confidence: 0.91, box: { x1: 10, y1: 20, x2: 110, y2: 220 } },
      { class: 2, confidence: 0.4, x1: 5, y1: 5, x2: 50, y2: 60 },
      { label: "tool", score: 0.7, bbox: { left: 0, top: 0, right: 10, bottom: 10 } },
    ],
  }],
};

test("dataUrl base64-encodes the bytes", () => {
  const url = dataUrl(Buffer.from("hello"), "image/png");
  assert.ok(url.startsWith("data:image/png;base64,"));
  assert.equal(url.split(",", 1)[1] ?? url.slice(url.indexOf(",") + 1), Buffer.from("hello").toString("base64"));
});

test("analyzeNebius builds a text + image_url content part", async () => {
  const calls: any[] = [];
  const client = {
    chat: { completions: { create: async (args: any) => {
      calls.push(args);
      return { choices: [{ message: { content: "a person wearing a helmet" } }] };
    } } },
  };
  const out = await analyzeNebius(client as any, "Qwen/Qwen2.5-VL-72B-Instruct", "data:image/jpeg;base64,AAAA");
  assert.equal(out.status, "ok");
  assert.equal(out.text, "a person wearing a helmet");
  const parts = calls[0].messages[0].content;
  assert.equal(parts[0].type, "text");
  assert.equal(parts[1].type, "image_url");
  assert.ok(parts[1].image_url.url.startsWith("data:image/jpeg;base64,"));
});

test("extractDetections normalizes payload variants", () => {
  const dets = extractDetections(ULTRALYTICS_PAYLOAD);
  assert.equal(dets.length, 3);
  assert.equal(dets[0].name, "person");
  assert.deepEqual(dets[0].box, { x1: 10, y1: 20, x2: 110, y2: 220 });
  assert.equal(dets[1].box.x2, 50);
  assert.equal(dets[2].name, "tool");
  assert.equal(dets[2].box.x1, 0);
});

test("extractDetections tolerates empty payloads", () => {
  assert.deepEqual(extractDetections({}), []);
  assert.deepEqual(extractDetections({ images: [] }), []);
});

test("analytics counts classes and bins confidences", () => {
  const dets = extractDetections(ULTRALYTICS_PAYLOAD);
  const a = analytics(dets, ["person", "tool", "helmet"]);
  assert.equal(a.total, 3);
  assert.equal(a.class_counts.person, 1);
  assert.equal(a.class_counts.helmet, 0);
  assert.equal(a.confidence.max, 0.91);
  assert.equal(a.histogram.reduce((s: number, b: any) => s + b.count, 0), 3);
});

test("analytics handles an empty detection list", () => {
  const a = analytics([], ["person"]);
  assert.equal(a.total, 0);
  assert.equal(a.confidence.mean, null);
  assert.deepEqual(a.class_counts, { person: 0 });
});

test("exportYoloLabels normalizes the box to the image size", () => {
  const dets = [{ name: "person", confidence: 0.9, box: { x1: 0, y1: 0, x2: 100, y2: 200 } }];
  const out = exportYoloLabels(dets, ["person", "tool"], [200, 400]);
  const fields = out.trim().split(/\s+/);
  assert.equal(fields[0], "0");
  assert.equal(fields[1], "0.250000");
  assert.equal(fields[2], "0.250000");
  assert.equal(fields[3], "0.500000");
  assert.equal(fields[4], "0.500000");
});

test("exportYoloLabels returns empty string with no detections", () => {
  assert.equal(exportYoloLabels([], ["person"], [10, 10]), "");
});

test("detectionsToCsv emits a header and one row per detection", () => {
  const dets = extractDetections(ULTRALYTICS_PAYLOAD);
  const lines = detectionsToCsv(dets).trim().split("\n");
  assert.equal(lines[0], "index,name,confidence,x1,y1,x2,y2");
  assert.equal(lines.length, 4);
});

test("detectionsToJson bundles detections, analytics and raw", () => {
  const dets = extractDetections(ULTRALYTICS_PAYLOAD);
  const data = JSON.parse(detectionsToJson(ULTRALYTICS_PAYLOAD, dets, ["person"]));
  assert.deepEqual(data.classes, ["person"]);
  assert.equal(data.detections.length, 3);
  assert.equal(data.analytics.total, 3);
  assert.ok(data.raw.images);
});
