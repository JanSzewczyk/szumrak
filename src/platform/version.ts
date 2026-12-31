import packageJson from "#package.json" with { type: "json" };

/**
 * Resolved via the `#package.json` subpath import (not `process.cwd()`), so it
 * works identically whether invoked via `npm start` (cwd = repo root) or the
 * Docker image's `tsx src/index.ts` entrypoint (cwd = /agent).
 */
export const SZUMRAK_VERSION = packageJson.version;
