import { test } from "node:test";
import assert from "node:assert/strict";

import {
  capabilities,
  MAX_CODE_CHARS,
  runCode,
  SANDBOX_IMAGE,
  SANDBOX_TIMEOUT_SECONDS,
} from "../src/sandbox_engine.js";

test("sandbox run is disposable, network-disabled, and keeps credentials out of the guest request", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ uuid: "operation-123" }), { status: 201 });
    }
    return new Response(JSON.stringify({
      status: "SUCCESS",
      metadata: {
        result: {
          state: { exit_code: 0, timed_out: false, signal: null },
          stdout: { encoding: "base64", value: Buffer.from("3.12.8\n").toString("base64") },
          stderr: { encoding: "ascii", value: "" },
        },
      },
    }));
  };

  const result = await runCode("secret-token", "project-1", "print('safe')", request);
  const submitted = JSON.parse(String(calls[0].init?.body));
  assert.equal(result.ok, true);
  assert.equal(result.stdout, "3.12.8\n");
  assert.equal(result.operation_id, "operation-123");
  assert.equal(submitted.image, SANDBOX_IMAGE);
  assert.equal(submitted.command, "python");
  assert.deepEqual(submitted.args, ["-I", "-S", "-c", "print('safe')"]);
  assert.equal(submitted.shell, false);
  assert.equal(submitted.disposable, true);
  assert.deepEqual(submitted.networking, { enabled: false });
  assert.equal(submitted.timeout, SANDBOX_TIMEOUT_SECONDS);
  assert.equal(submitted.truncate_output_at, 1_048_576);
  assert.equal(JSON.stringify(submitted).includes("secret-token"), false);
  assert.equal(new Headers(calls[0].init?.headers).get("authorization"), "Bearer secret-token");
  assert.equal(new Headers(calls[0].init?.headers).get("project"), "project-1");
});

test("sandbox run reports nonzero process exits without disguising them as success", async () => {
  let callCount = 0;
  const request: typeof fetch = async () => {
    callCount += 1;
    return callCount === 1
      ? new Response(JSON.stringify({ uuid: "operation-failed" }), { status: 201 })
      : new Response(JSON.stringify({
          status: "SUCCESS",
          metadata: { result: { state: { exit_code: 2, timed_out: false, signal: null } } },
        }));
  };
  const result = await runCode("token", "project-1", "raise SystemExit(2)", request);
  assert.equal(result.ok, false);
  assert.equal(result.exit_code, 2);
});

test("sandbox run rejects missing credentials and oversized source before submitting", async () => {
  let submitted = false;
  const request: typeof fetch = async () => {
    submitted = true;
    throw new Error("unexpected request");
  };
  await assert.rejects(runCode("", "project-1", "print(1)", request), /API key and project ID/);
  await assert.rejects(runCode("token", "project-1", "x".repeat(MAX_CODE_CHARS + 1), request), /characters/);
  assert.equal(submitted, false);
});

test("sandbox capabilities state the isolation guarantees", () => {
  const caps = capabilities();
  assert.equal(caps.networking, "Disabled for the guest VM");
  assert.equal(caps.secrets_in_guest, false);
  assert.match(String(caps.persistence), /^Disposable/);
});
