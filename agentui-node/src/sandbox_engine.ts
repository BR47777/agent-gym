/** Nebius Token Factory Sandbox execution shared by the code-generation API. */
export const SANDBOX_API = "https://api.tokenfactory.nebius.com/sandboxes/v1";
export const SANDBOX_IMAGE = "tag:python:3.12-alpine";
export const SANDBOX_TIMEOUT_SECONDS = 30;
export const SANDBOX_POLL_TIMEOUT_MS = 60_000;
export const MAX_CODE_CHARS = 16_000;
export const MAX_OUTPUT_BYTES = 1_048_576;

const TERMINAL_STATES = new Set(["SUCCESS", "FAILED", "CANCELLED"]);

export function capabilities(): Record<string, unknown> {
  return {
    provider: "Nebius Token Factory Sandboxes (Beta)",
    image: "Python 3.12 Alpine",
    networking: "Disabled for the guest VM",
    persistence: "Disposable; filesystem changes are not saved",
    timeout_seconds: SANDBOX_TIMEOUT_SECONDS,
    max_output_bytes: MAX_OUTPUT_BYTES,
    secrets_in_guest: false,
  };
}

function decodeStream(stream: any): { text: string; truncated: boolean } {
  if (!stream || typeof stream !== "object") return { text: "", truncated: false };
  const value = typeof stream.value === "string" ? stream.value : "";
  let text: string;
  if (stream.encoding === "base64") {
    text = Buffer.from(value, "base64").toString("utf8");
  } else if (stream.encoding === undefined || stream.encoding === "ascii") {
    text = value;
  } else {
    throw new Error("Sandbox returned an unsupported output encoding");
  }
  return { text, truncated: Boolean(stream.truncated) };
}

async function responseError(response: Response): Promise<string> {
  let detail = "";
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === "string") detail = `: ${body.error.slice(0, 200)}`;
  } catch {
    // Error bodies are optional; the status is sufficient.
  }
  return `Sandbox request failed (HTTP ${response.status})${detail}`;
}

export async function runCode(
  apiKey: string,
  projectId: string,
  code: string,
  request: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const token = apiKey.trim();
  const project = projectId.trim();
  if (!token || !project) throw new Error("Nebius Sandbox API key and project ID are required");
  if (!code.trim() || code.length > MAX_CODE_CHARS) {
    throw new Error(`Code must contain 1-${MAX_CODE_CHARS} characters`);
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Project: project,
    "Content-Type": "application/json",
  };
  const submission = await request(`${SANDBOX_API}/instances`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      image: SANDBOX_IMAGE,
      command: "python",
      args: ["-I", "-S", "-c", code],
      shell: false,
      disposable: true,
      networking: { enabled: false },
      timeout: SANDBOX_TIMEOUT_SECONDS,
      truncate_output_at: MAX_OUTPUT_BYTES,
    }),
  });
  if (submission.status !== 201) throw new Error(await responseError(submission));

  let operationId: string;
  try {
    const body = await submission.json() as { uuid?: unknown };
    if (typeof body.uuid !== "string" || !body.uuid) throw new Error();
    operationId = body.uuid;
  } catch {
    throw new Error("Sandbox response did not include a valid operation ID");
  }

  const deadline = Date.now() + SANDBOX_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const statusResponse = await request(
      `${SANDBOX_API}/operations/${encodeURIComponent(operationId)}`,
      { headers, signal: AbortSignal.timeout(15_000) },
    );
    if (!statusResponse.ok) {
      throw new Error(`Could not inspect sandbox operation ${operationId} (HTTP ${statusResponse.status})`);
    }
    const operation = await statusResponse.json() as any;
    const status = operation.status;
    if (TERMINAL_STATES.has(status)) {
      if (status !== "SUCCESS") {
        throw new Error(`Sandbox operation ${operationId} ended with status ${status}`);
      }
      const result = operation.metadata?.result;
      const process = result?.state;
      if (!Number.isInteger(process?.exit_code)) {
        throw new Error(`Sandbox operation ${operationId} completed without a process exit code`);
      }
      const stdout = decodeStream(result.stdout);
      const stderr = decodeStream(result.stderr);
      return {
        operation_id: operationId,
        exit_code: process.exit_code,
        timed_out: Boolean(process.timed_out),
        signal: process.signal ?? null,
        stdout: stdout.text,
        stderr: stderr.text,
        stdout_truncated: stdout.truncated,
        stderr_truncated: stderr.truncated,
        ok: process.exit_code === 0 && !process.timed_out && (process.signal == null || process.signal === -1),
      };
    }
    if (!["PENDING", "ASSIGNED", "EXECUTING"].includes(status)) {
      throw new Error(`Sandbox operation ${operationId} returned unknown status ${String(status)}`);
    }
    const retryAfter = Number(statusResponse.headers.get("retry-after"));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(retryAfter * 1000, 1000)
      : 500;
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
  }
  throw new Error(`Sandbox operation ${operationId} is still running; inspect it before retrying`);
}
