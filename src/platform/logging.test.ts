import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { getLogger, resetSync } from "@logtape/logtape";

vi.mock("node:fs", () => ({
  appendFileSync: vi.fn()
}));

const log = getLogger(["szumrak", "test"]);

describe("logging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Every test below spies on console.log; restoring here (rather than a
   * per-test consoleSpy.mockRestore()) means a test can't forget to and
   * silence console.log for whichever test happens to run next.
   */
  afterEach(() => {
    resetSync();
    vi.restoreAllMocks();
  });

  describe("configureLogging", () => {
    test("writes a JSON line to console.log containing timestamp, event and data", async () => {
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      log.info("agent_start", { task: "do the thing" });

      expect(consoleSpy).toHaveBeenCalledTimes(1);
      const written = JSON.parse(consoleSpy.mock.calls[0]?.[0] as string);
      expect(written).toMatchObject({ event: "agent_start", task: "do the thing" });
      expect(typeof written.ts).toBe("string");
      expect(new Date(written.ts).toISOString()).toBe(written.ts);
    });

    test("defaults data to an empty object when omitted", async () => {
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      log.info("no_changes");

      const written = JSON.parse(consoleSpy.mock.calls[0]?.[0] as string);
      expect(written).toEqual({ ts: written.ts, level: "info", logger: "szumrak.test", event: "no_changes" });
    });

    test("appends the same entry (plus newline) to the log file at the derived LOG_PATH", async () => {
      process.env.WORKSPACE_PATH = "/workspace";
      delete process.env.AGENT_LOG_PATH;
      vi.resetModules();
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      vi.spyOn(console, "log").mockImplementation(() => {});

      log.info("git", { args: ["status"] });

      expect(appendFileSync).toHaveBeenCalledTimes(1);
      const [path, contents] = vi.mocked(appendFileSync).mock.calls.at(0) ?? [];
      expect(path).toBe(join("/workspace", "agent-run.jsonl"));
      expect(contents).toMatch(/\n$/);
      expect(JSON.parse((contents as string).trim())).toMatchObject({ event: "git", args: ["status"] });
    });

    test("uses env.AGENT_LOG_PATH instead of the workspace default when set", async () => {
      process.env.WORKSPACE_PATH = "/workspace";
      process.env.AGENT_LOG_PATH = "/custom/run.jsonl";
      vi.resetModules();
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      vi.spyOn(console, "log").mockImplementation(() => {});

      log.info("agent_end");

      const [path] = vi.mocked(appendFileSync).mock.calls.at(0) ?? [];
      expect(path).toBe("/custom/run.jsonl");

      delete process.env.AGENT_LOG_PATH;
    });

    test("reports a failed file write on stdout without throwing and still logs the event", async () => {
      vi.resetModules();
      vi.mocked(appendFileSync).mockImplementationOnce(() => {
        throw new Error("EACCES: permission denied");
      });
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      expect(() => log.info("agent_end", { succeeded: true })).not.toThrow();
      const events = consoleSpy.mock.calls.map(([line]) => JSON.parse(line as string));
      expect(events).toContainEqual(expect.objectContaining({ event: "agent_end", succeeded: true }));
      expect(events).toContainEqual(
        expect.objectContaining({
          logger: "logtape.meta",
          error: expect.objectContaining({ message: "EACCES: permission denied" })
        })
      );
    });

    test("writes an error with its stack and cause, without its extra fields", async () => {
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const error = Object.assign(new Error("Request failed", { cause: new Error("ECONNRESET") }), {
        request: { headers: { authorization: "bearer app-jwt" } }
      });

      log.error("fatal_error", { error });

      const written = JSON.parse(consoleSpy.mock.calls[0]?.[0] as string);
      expect(written.level).toBe("error");
      expect(written.error).toMatchObject({ name: "Error", message: "Request failed" });
      expect(written.error.stack).toContain("logging.test.ts");
      expect(written.error.cause.message).toBe("ECONNRESET");
      expect(JSON.stringify(written)).not.toContain("app-jwt");
    });

    test("keeps the record's own fields when the data uses the same names", async () => {
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      log.info("agent_result", { level: "fatal", event: "other", logger: "x", ts: "y", succeeded: true });

      const written = JSON.parse(consoleSpy.mock.calls[0]?.[0] as string);
      expect(written).toMatchObject({ level: "info", event: "agent_result", logger: "szumrak.test", succeeded: true });
      expect(written.ts).not.toBe("y");
    });

    test("redacts a secret value registered at runtime", async () => {
      const { configureLogging, registerSecretValues } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      registerSecretValues(["jira-t0ken"]);

      log.info("tool_call", { input: "curl -H jira-t0ken" });

      const written = JSON.parse(consoleSpy.mock.calls[0]?.[0] as string);
      expect(written.input).toBe("curl -H [REDACTED]");
    });

    test.each([
      ["Anthropic key", "sk-ant-api03-abc123def456ghi789"],
      ["AWS access key", "AKIAABCDEFGHIJKLMNOP"],
      ["GitHub PAT (classic prefix)", "ghp_abcdefghijklmnopqrstuvwxyz012345678"],
      ["GitHub fine-grained PAT", "github_pat_11ABCDEFG0abcdefghijklmnop_qrstuvwxyz0123456789"],
      ["Google API key", "AIzaSyAbcdefghijklmnopqrstuvwxyz012345"],
      ["Slack token", ["xoxb", "1234567890", "abcdefghijklmnop"].join("-")],
      ["PEM private key block", "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----"]
    ])("redacts a %s found anywhere in the logged data", async (_label, secret) => {
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      log.info("tool_call", { input: { nested: [{ content: `before ${secret} after` }] } });

      const written = JSON.parse(consoleSpy.mock.calls[0]?.[0] as string);
      expect(JSON.stringify(written)).not.toContain(secret);
      expect(written.input.nested[0].content).toBe("before [REDACTED] after");
    });

    test("truncates strings longer than the length cap instead of logging full file content", async () => {
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const fullFileContent = "x".repeat(1000);

      log.info("tool_call", { input: { file_path: "src/foo.ts", content: fullFileContent } });

      const written = JSON.parse(consoleSpy.mock.calls[0]?.[0] as string);
      expect(written.input.file_path).toBe("src/foo.ts");
      expect(written.input.content).toBe(`${"x".repeat(500)}... [truncated, 1000 chars total]`);
    });

    test("leaves short strings and non-string values unchanged", async () => {
      const { configureLogging } = await import("~/platform/logging");
      configureLogging();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      log.info("tool_call", { input: { path: "src/foo.ts", count: 3, ok: true, missing: null } });

      const written = JSON.parse(consoleSpy.mock.calls[0]?.[0] as string);
      expect(written.input).toEqual({ path: "src/foo.ts", count: 3, ok: true, missing: null });
    });
  });
});
