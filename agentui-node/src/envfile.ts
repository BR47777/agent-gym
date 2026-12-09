/**
 * Minimal `.env` loader (no third-party dependency).
 *
 * Loads `KEY=value` lines into `process.env` without overriding variables that
 * are already set, so the server can be configured (`PORT`,
 * `AGENT_GYM_RUNS_FILE`, ...) without exporting shell variables. Importing this
 * module (see server.ts) runs the loader as a side effect, before other modules
 * read `process.env`.
 */
import { readFileSync } from "node:fs";

const FILES = [".env", "../.env"];

export function loadEnv(files: string[] = FILES): void {
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const idx = line.indexOf("=");
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      if (key && process.env[key] === undefined) process.env[key] = value;
    }
  }
}

// Side effect: load configuration before other modules read process.env.
loadEnv();
