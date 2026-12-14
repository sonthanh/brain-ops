import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  classifyPrecheckExit,
  claudeChildEnv,
  classifyRunOutcome,
  dedupMarker,
  isoWeekMarker,
  quotaDecision,
} from "./run-automation.ts";
import { AUTOMATIONS } from "./automations.config.ts";

describe("classifyPrecheckExit", () => {
  test("0 → run", () => expect(classifyPrecheckExit(0)).toBe("run"));
  test("semantic non-zero (10 = geo-dev no-op) → skip", () => expect(classifyPrecheckExit(10)).toBe("skip"));
  test("1 (precheck-improve skip) → skip", () => expect(classifyPrecheckExit(1)).toBe("skip"));
  test("127 command-not-found → error (must NOT masquerade as skip)", () =>
    expect(classifyPrecheckExit(127)).toBe("error"));
  test("126 not-executable → error", () => expect(classifyPrecheckExit(126)).toBe("error"));
});

describe("dedupMarker", () => {
  const iso = "2026-06-27T13:45:09.123Z";
  test("day → YYYY-MM-DD", () => expect(dedupMarker("day", iso)).toBe("2026-06-27"));
  test("hour → YYYY-MM-DDTHH", () => expect(dedupMarker("hour", iso)).toBe("2026-06-27T13"));
  test("week → YYYY-Www", () => expect(dedupMarker("week", iso)).toBe("2026-W26"));
  test("none → empty (disabled)", () => expect(dedupMarker("none", iso)).toBe(""));
});

describe("isoWeekMarker (Sat+Sun catch-up idempotency)", () => {
  // The whole point: Saturday's primary fire and Sunday's catch-up must produce the SAME marker so
  // a successful Saturday run makes Sunday dedup-skip. W30 2026 = Mon 07-20 … Sun 07-26.
  // dedup:"week" has no local consumer since geo-digest moved to GitHub Actions (2026-08-08);
  // these stay because the marker is public API and the next weekly automation will want it.
  test("Saturday and the next Sunday collapse to one marker", () => {
    expect(isoWeekMarker("2026-07-25T06:00:00Z")).toBe("2026-W30"); // Sat
    expect(isoWeekMarker("2026-07-26T07:00:00Z")).toBe("2026-W30"); // Sun (same ISO week)
  });
  test("the following Monday rolls to the next week", () => {
    expect(isoWeekMarker("2026-07-27T06:00:00Z")).toBe("2026-W31"); // Mon
  });
  test("Jan 1 2026 (a Thursday) is week 1 of week-year 2026", () => {
    expect(isoWeekMarker("2026-01-01T12:00:00Z")).toBe("2026-W01");
  });
  test("week-year rollover: 2027-01-01 (Friday) belongs to 2026-W53", () => {
    expect(isoWeekMarker("2027-01-01T12:00:00Z")).toBe("2026-W53");
  });
});

describe("quotaDecision", () => {
  const now = Date.parse("2026-06-27T13:00:00Z");
  const future = "2026-06-30T19:59:59Z"; // reset still ahead
  const past = "2026-06-26T00:00:00Z"; // already reset

  test("under threshold → run", () => {
    const d = quotaDecision({ weeklyUsage: 25, weeklyResetAt: future }, 90, now);
    expect(d.run).toBe(true);
  });
  test("at/over threshold before reset → skip", () => {
    const d = quotaDecision({ weeklyUsage: 92, weeklyResetAt: future }, 90, now);
    expect(d.run).toBe(false);
    expect(d.reason).toContain("≥ 90%");
  });
  test("over threshold but window already reset → run", () => {
    const d = quotaDecision({ weeklyUsage: 95, weeklyResetAt: past }, 90, now);
    expect(d.run).toBe(true);
  });
  test("missing usage → run (fail open)", () => {
    expect(quotaDecision(null, 90, now).run).toBe(true);
    expect(quotaDecision({}, 90, now).run).toBe(true);
  });
  test("usage present but no resetAt → run (can't prove still-capped)", () => {
    expect(quotaDecision({ weeklyUsage: 99 }, 90, now).run).toBe(true);
  });
});

describe("automations.config integrity", () => {
  test("every spec has an absolute workdir, a prompt, and a non-empty schedule", () => {
    for (const [id, s] of Object.entries(AUTOMATIONS)) {
      expect(s.id).toBe(id);
      expect(s.workdir.startsWith("/")).toBe(true);
      expect(s.prompt.length).toBeGreaterThan(10);
      expect(s.schedule.length).toBeGreaterThan(0);
      for (const c of s.schedule) {
        expect(c.Hour).toBeGreaterThanOrEqual(0);
        expect(c.Hour).toBeLessThanOrEqual(23);
        expect(c.Minute).toBeGreaterThanOrEqual(0);
        expect(c.Minute).toBeLessThanOrEqual(59);
      }
    }
  });
  test("no ported prompt still carries the Orca self-close teardown", () => {
    for (const s of Object.values(AUTOMATIONS)) {
      expect(s.prompt).not.toContain("orca terminal close");
      expect(s.prompt).not.toContain("ORCA_TERMINAL_HANDLE");
    }
  });
  test("every automation invoking a /geo- skill loads the geo plugin explicitly (cwd-independent)", () => {
    // geo skills are NOT in global enabledPlugins → they only resolve via cwd or --plugin-dir.
    for (const s of Object.values(AUTOMATIONS)) {
      if (/\/geo-/.test(s.prompt)) {
        expect((s.pluginDirs ?? []).some((d) => d.includes("brain-geo-analysis-plugin"))).toBe(true);
      }
    }
  });
  test("every precheck's interpreter binary exists on disk (guards the BUN_BIN 127 regression)", () => {
    // The precheck runs under launchd's PATH, which omits ~/.bun/bin. If the resolved bun path does
    // not exist, the command exits 127 and (pre-fix) was silently swallowed as an intentional skip —
    // which hid geo-dev for a week. The first token of every precheck must be an existing executable.
    for (const s of Object.values(AUTOMATIONS)) {
      if (!s.precheck) continue;
      const bin = s.precheck.split(/\s+/)[0];
      expect(bin.startsWith("/")).toBe(true);
      expect(existsSync(bin)).toBe(true);
    }
  });
  test("geo-dev waits for its background runner (else -p kills it at 600s)", () => {
    // It starts scripts/geo-dev-run.ts as a background Bash task. Missing the flag makes claude -p
    // SIGKILL it at 600s and exit "done OK" having produced nothing — the W30 digest failure.
    // geo-digest carried the same requirement; it now lives in ai-brain's geo-digest.yml, which
    // sets CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 directly on the step.
    for (const id of ["geo-dev"]) {
      const s = AUTOMATIONS[id];
      expect(s.waitForBackgroundTasks).toBe(true);
      expect(s.timeoutMs).toBeGreaterThan(45 * 60 * 1000); // long workflow needs > default cap
    }
  });
  test("geo-dev /goal runs the bun runner, not the Workflow tool (ai-brain#416)", () => {
    // The Workflow tool can be missing from a headless session; that parked geo-dev for weeks.
    const p = AUTOMATIONS["geo-dev"].prompt;
    expect(p).toContain("bun run scripts/geo-dev-run.ts");
    expect(p).toContain("do NOT use the Workflow tool");
    expect(p).not.toContain("ToolSearch select:Workflow");
  });
  test("geo-dev /goal treats a runner crash as a finished run and never waits on a human", () => {
    // The /goal Stop hook judges against this prompt, so the crash path must read as Done.
    const p = AUTOMATIONS["geo-dev"].prompt;
    expect(p).toContain("reason=runner-crash");
    expect(p).toContain("that is a finished run and meets Done below");
    expect(p).toContain("Never wait on a human reply and never park the schedule");
  });
  test("every /goal prompt stays under the 4000-char cap", () => {
    // /goal silently exits 0 when the condition is over 4000 chars.
    for (const s of Object.values(AUTOMATIONS)) expect(s.prompt.length).toBeLessThan(4000);
  });
});

// ── silent-failure detection (the W30 2026-07-26 hole) ──────────────────────
describe("classifyRunOutcome", () => {
  test("exit 0 with the artifact present is ok", () => {
    expect(classifyRunOutcome({ exitCode: 0, signalCode: null, artifactExists: true })).toBe("ok");
  });

  test("exit 0 with no artifact check declared is ok", () => {
    expect(classifyRunOutcome({ exitCode: 0, signalCode: null })).toBe("ok");
  });

  // The actual W30 shape: claude -p killed the background workflow at its 600s ceiling,
  // exited 0 after 12.2m, and left the week with a scan-log but no brief.
  test("exit 0 with the artifact MISSING is a silent failure, not ok", () => {
    expect(classifyRunOutcome({ exitCode: 0, signalCode: null, artifactExists: false })).toBe(
      "silent-failure",
    );
  });

  test("a SIGKILL timeout outranks the artifact check", () => {
    expect(
      classifyRunOutcome({ exitCode: null, signalCode: "SIGKILL", artifactExists: true }),
    ).toBe("timeout");
  });

  test("a non-zero exit is an error even when the artifact exists", () => {
    expect(classifyRunOutcome({ exitCode: 1, signalCode: null, artifactExists: true })).toBe(
      "error",
    );
  });

  test("a signal with no exit code is a timeout", () => {
    expect(classifyRunOutcome({ exitCode: null, signalCode: "SIGTERM" })).toBe("timeout");
  });
});

// The "geo-digest spec wiring" suite lived here until 2026-08-08. The job moved to GitHub
// Actions (sonthanh/ai-brain .github/workflows/geo-digest.yml) and its three invariants moved
// with it as workflow steps: the brief-exists artifact check ("Verify the brief was actually
// produced"), the background-workflow ceiling escape (CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0),
// and the no-Gmail-draft rule (still spelled out verbatim in the step's prompt).

describe("no automation still owns a job that moved to CI", () => {
  test("geo-digest is gone from the local registry — one home, no double-fire", () => {
    // Leaving it here scheduled would fire the local Saturday job 17 minutes before the cloud
    // one, burning the personal Claude quota it was moved off in the first place.
    expect(AUTOMATIONS["geo-digest"]).toBeUndefined();
  });
});

describe("claudeChildEnv (setup-token for unattended jobs, ai-brain#461)", () => {
  const { mkdtempSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "run-automation-"));

  test("passes CLAUDE_CODE_OAUTH_TOKEN from the secret file to the child", () => {
    const f = join(dir, "with.env");
    writeFileSync(f, "#export CLAUDE_CODE_OAUTH_TOKEN=old\nexport CLAUDE_CODE_OAUTH_TOKEN=tok-123\nOTHER=x\n");
    const env = claudeChildEnv({ PATH: "/bin" }, f);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-123");
    expect(env.PATH).toBe("/bin");
    expect(env.OTHER).toBeUndefined();
  });

  test("no token when the line is missing or commented out", () => {
    const f = join(dir, "commented.env");
    writeFileSync(f, "#export CLAUDE_CODE_OAUTH_TOKEN=old\n");
    expect(claudeChildEnv({ PATH: "/bin" }, f).CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(claudeChildEnv({ PATH: "/bin" }, join(dir, "missing.env")).CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });
});
