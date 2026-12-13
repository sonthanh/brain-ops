import { describe, expect, test } from "bun:test";
import { assess, lastExpectedFire, parseRunLog, type JobFacts } from "./automation-health.ts";

// Local-time helper: the schedules are launchd local time.
const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi);

describe("lastExpectedFire", () => {
  test("daily calendar entry: today's slot once it has passed", () => {
    const now = at(2026, 12, 13, 10, 0);
    expect(lastExpectedFire({ calendar: [{ Hour: 8, Minute: 0 }] }, now)).toEqual(at(2026, 12, 13, 8, 0));
  });

  test("daily calendar entry: yesterday's slot before today's", () => {
    const now = at(2026, 12, 13, 7, 0);
    expect(lastExpectedFire({ calendar: [{ Hour: 8, Minute: 0 }] }, now)).toEqual(at(2026, 12, 12, 8, 0));
  });

  test("weekday entry (Sunday = 0 or 7) picks the last matching day", () => {
    // 2026-12-13 is a Sunday.
    const now = at(2026, 12, 13, 10, 0);
    expect(lastExpectedFire({ calendar: [{ Hour: 9, Minute: 0, Weekday: 1 }] }, now)).toEqual(at(2026, 12, 7, 9, 0));
    expect(lastExpectedFire({ calendar: [{ Hour: 2, Minute: 0, Weekday: 7 }] }, now)).toEqual(at(2026, 12, 13, 2, 0));
  });

  test("several entries: the latest one wins", () => {
    const now = at(2026, 12, 13, 14, 0);
    const s = { calendar: [{ Hour: 7, Minute: 0 }, { Hour: 13, Minute: 0 }, { Hour: 19, Minute: 0 }] };
    expect(lastExpectedFire(s, now)).toEqual(at(2026, 12, 13, 13, 0));
  });

  test("interval job: now minus the interval", () => {
    const now = at(2026, 12, 13, 10, 0);
    expect(lastExpectedFire({ intervalSec: 1800 }, now)).toEqual(at(2026, 12, 13, 9, 30));
  });
});

describe("parseRunLog", () => {
  test("reads only the last tick: OK after an earlier failure", () => {
    const log = [
      "[2026-12-12T06:00:00.000Z] === Story doctor tick (model=opus dry_run=false) ===",
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      "[2026-12-12T06:01:00.000Z] === Story doctor FAILED exit=1 ===",
      "[2026-12-13T06:00:00.000Z] === Story doctor tick (model=opus dry_run=false) ===",
      "[2026-12-13T06:00:53.889Z] === Story doctor done OK in 0.8m ===",
    ].join("\n");
    const r = parseRunLog(log);
    expect(r.lastTickAt).toBe("2026-12-13T06:00:00.000Z");
    expect(r.outcome).toBe("ok");
    expect(r.authFailed).toBe(false);
  });

  test("flags failure, expiring sign-in and missing token in the last tick", () => {
    const log = [
      "[2026-12-13T06:00:00.000Z] === Vault lint tick (model=sonnet dry_run=false) ===",
      "[2026-12-13T06:00:00.100Z] WARN: no CLAUDE_CODE_OAUTH_TOKEN in /x — using the interactive sign-in",
      "Warning: this sign-in can end at any time from now until 2026-12-14.",
      "You've hit your session limit · resets 1pm",
      "[2026-12-13T06:02:00.000Z] === Vault lint FAILED exit=1 ===",
    ].join("\n");
    const r = parseRunLog(log);
    expect(r.outcome).toBe("failed");
    expect(r.tokenMissing).toBe(true);
    expect(r.signInExpiring).toBe(true);
    expect(r.sessionLimit).toBe(true);
  });

  test("precheck skip and dedup skip count as skipped, not failed", () => {
    expect(parseRunLog("[2026-12-13T06:00:00.000Z] === X tick ===\n[2026-12-13T06:00:01.000Z] SKIP — precheck exited 10 (intentional skip)").outcome).toBe("skipped");
    expect(parseRunLog("[2026-12-13T06:00:00.000Z] === X tick ===\n[2026-12-13T06:00:01.000Z] already ran this period (2026-12-13) — skipping").outcome).toBe("skipped");
  });

  test("a tick with no end line yet is running", () => {
    expect(parseRunLog("[2026-12-13T06:00:00.000Z] === X tick ===\ninvoking claude -p").outcome).toBe("running");
  });
});

describe("assess", () => {
  const now = at(2026, 12, 13, 12, 0);
  const base: JobFacts = {
    label: "com.brain.automation.auto-journal",
    loaded: true,
    lastExit: 0,
    schedule: { calendar: [{ Hour: 8, Minute: 0 }] },
    lastActivity: at(2026, 12, 13, 8, 1),
  };

  test("healthy job is ok", () => {
    expect(assess(base, now)).toEqual({ status: "ok", reasons: [] });
  });

  test("unloaded job is off, not a failure", () => {
    expect(assess({ ...base, loaded: false }, now).status).toBe("off");
  });

  test("non-zero launchd exit is a failure", () => {
    const a = assess({ ...base, lastExit: 1 }, now);
    expect(a.status).toBe("fail");
    expect(a.reasons.join()).toContain("exit 1");
  });

  test("no activity since the last expected run (past the grace) is a miss", () => {
    const a = assess({ ...base, lastActivity: at(2026, 12, 12, 8, 1) }, now);
    expect(a.status).toBe("fail");
    expect(a.reasons.join()).toContain("missed");
  });

  test("inside the grace window a not-yet-logged run is not a miss", () => {
    expect(assess({ ...base, lastActivity: at(2026, 12, 12, 8, 1) }, at(2026, 12, 13, 9, 0)).status).toBe("ok");
  });

  test("interval job silent for over 2 intervals plus grace is a miss", () => {
    const job = { ...base, label: "com.brain.ci-watchdog", schedule: { intervalSec: 1800 }, lastActivity: at(2026, 12, 13, 6, 0) };
    expect(assess(job, now).status).toBe("fail");
    expect(assess({ ...job, lastActivity: at(2026, 12, 13, 11, 40) }, now).status).toBe("ok");
  });

  test("run-log problems: failed → fail; expiring sign-in / missing token → warn", () => {
    const failed = assess({ ...base, run: { outcome: "failed", authFailed: false, signInExpiring: false, tokenMissing: false, sessionLimit: false } }, now);
    expect(failed.status).toBe("fail");
    const warn = assess({ ...base, run: { outcome: "ok", authFailed: false, signInExpiring: true, tokenMissing: true, sessionLimit: false } }, now);
    expect(warn.status).toBe("warn");
    expect(warn.reasons.length).toBe(2);
  });
});
