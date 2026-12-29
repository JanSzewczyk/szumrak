import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { configureSync, type LogRecord } from "@logtape/logtape";
import { env } from "~/platform/env";

/**
 * agent-run.jsonl is uploaded as a CI artifact (readable by anyone with
 * repo/Actions access), so it must never carry a live credential even if the
 * .szumrak/config.json permissions denylist fails to keep the agent away from one
 * (e.g. a key hardcoded in application code rather than an env file).
 * Matches the common vendor token shapes, not a generic entropy heuristic —
 * see Notion page 12.
 */
const SECRET_PATTERNS: Array<RegExp> = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /gh[oprsu]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN[ A-Z]*PRIVATE KEY-----[\s\S]*?-----END[ A-Z]*PRIVATE KEY-----/g
];

/**
 * Full file contents (e.g. a Write tool's `content` input, or a Read tool's
 * result) dwarf this length; paths and diff-sized edits stay intact.
 */
const MAX_STRING_LENGTH = 500;

/**
 * Shorter values are skipped: redacting e.g. a 3-char value would shred
 * unrelated log text while protecting nothing worth protecting.
 */
const MIN_REGISTERED_SECRET_LENGTH = 6;

/**
 * Exact values handed to this run at runtime (skill workflow secrets, the
 * scoped GitHub token) — arbitrary vendor formats the patterns above can't
 * know about, so they're redacted verbatim instead.
 */
const registeredSecrets = new Set<string>();

export function registerSecretValues(values: Iterable<string>): void {
  for (const value of values) {
    if (value.length >= MIN_REGISTERED_SECRET_LENGTH) {
      registeredSecrets.add(value);
    }
  }
}

function redactSecrets(value: string): string {
  let redacted = value;
  for (const secret of registeredSecrets) {
    redacted = redacted.replaceAll(secret, "[REDACTED]");
  }
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, "[REDACTED]");
  }
  return redacted;
}

function truncate(value: string): string {
  if (value.length <= MAX_STRING_LENGTH) {
    return value;
  }
  return `${value.slice(0, MAX_STRING_LENGTH)}... [truncated, ${value.length} chars total]`;
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    return truncate(redactSecrets(value));
  }
  if (value instanceof Error) {
    /**
     * An Error's own fields aren't enumerable, so it would be written as `{}`. Only these four are kept:
     * the extra fields of an Octokit error hold the request with its headers.
     */
    const { name, message, stack, cause } = value;
    return sanitizeObject({ name, message, stack, cause });
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue);
  }
  if (value && typeof value === "object") {
    return sanitizeObject(value as Record<string, unknown>);
  }
  return value;
}

function sanitizeObject(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, sanitizeValue(value)]));
}

function toJsonLine({ timestamp, level, category, rawMessage, properties }: LogRecord): string {
  const recordFields = { ts: new Date(timestamp).toISOString(), level, logger: category.join("."), event: rawMessage };
  /** Spread twice: first for the order of the fields, last so that logged data can't overwrite them. */
  return JSON.stringify({ ...recordFields, ...sanitizeObject(properties), ...recordFields });
}

/**
 * The only place that configures LogTape; `index.ts` calls it before anything logs. Modules get their
 * logger with `getLogger(["szumrak", "<folder>", "<module>"])` and stay silent until this has run, so a
 * unit test needs no logger mock.
 *
 * Every record goes to stdout and to agent-run.jsonl. A sink that throws (an unwritable path) never
 * crashes the agent: LogTape reports it through its meta logger, on stdout.
 */
export function configureLogging(): void {
  /**
   * Derived from WORKSPACE_PATH by default (not hardcoded to "/workspace"), so Level 1 testing (no
   * Docker, WORKSPACE_PATH pointing at a local checkout) keeps its log too.
   */
  const logPath = env.AGENT_LOG_PATH ?? join(env.WORKSPACE_PATH, "agent-run.jsonl");

  configureSync({
    reset: true,
    sinks: {
      stdout: (record) => console.log(toJsonLine(record)),
      /**
       * Opens the file on every record instead of using a buffered file sink: `process.exit()` can follow
       * any log call, and the agent may delete the file mid-run (`git clean`).
       */
      file: (record) => appendFileSync(logPath, `${toJsonLine(record)}\n`)
    },
    loggers: [
      { category: "szumrak", lowestLevel: "debug", sinks: ["stdout", "file"] },
      { category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["stdout"] }
    ]
  });
}
