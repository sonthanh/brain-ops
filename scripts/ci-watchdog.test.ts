import { describe, expect, test } from "bun:test";
import {
  DAILY_ISSUE_CAP,
  ISSUE_LABELS,
  WATCHED,
  BRAIN_SILENT_HOURS,
  BRAIN_SILENT_TITLE,
  brainSilence,
  brainSilentBody,
  issueBody,
  issueTitle,
  pickActionableFailures,
  underDailyCap,
  type FiledEntry,
  type RunInfo,
} from "./ci-watchdog";

const run = (over: Partial<RunInfo>): RunInfo => ({
  id: 1,
  name: "CI",
  status: "completed",
  conclusion: "success",
  created_at: "2026-07-10T10:00:00Z",
  head_sha: "abcdef1234567890",
  html_url: "https://github.com/sonthanh/brain-os-plugin/actions/runs/1",
  display_title: "some commit",
  ...over,
});

describe("pickActionableFailures", () => {
  test("newest completed failure with nothing newer → actionable", () => {
    const runs = [
      run({ id: 2, conclusion: "failure", created_at: "2026-07-10T11:00:00Z" }),
      run({ id: 1, conclusion: "success", created_at: "2026-07-10T10:00:00Z" }),
    ];
    expect(pickActionableFailures(runs, new Set()).map((r) => r.id)).toEqual([2]);
  });

  test("newer green run → stale failure is NOT actionable", () => {
    const runs = [
      run({ id: 3, conclusion: "success", created_at: "2026-07-10T12:00:00Z" }),
      run({ id: 2, conclusion: "failure", created_at: "2026-07-10T11:00:00Z" }),
    ];
    expect(pickActionableFailures(runs, new Set())).toEqual([]);
  });

  test("newer run still in progress → wait, not actionable this tick", () => {
    const runs = [
      run({ id: 3, status: "in_progress", conclusion: null, created_at: "2026-07-10T12:00:00Z" }),
      run({ id: 2, conclusion: "failure", created_at: "2026-07-10T11:00:00Z" }),
    ];
    expect(pickActionableFailures(runs, new Set())).toEqual([]);
  });

  test("already-seen failure is skipped", () => {
    const runs = [run({ id: 2, conclusion: "failure", created_at: "2026-07-10T11:00:00Z" })];
    expect(pickActionableFailures(runs, new Set([2]))).toEqual([]);
  });

  test("workflows are independent — CI red + Release green → only CI", () => {
    const runs = [
      run({ id: 5, name: "Release", conclusion: "success", created_at: "2026-07-10T12:00:00Z" }),
      run({ id: 4, name: "CI", conclusion: "failure", created_at: "2026-07-10T11:30:00Z" }),
      run({ id: 3, name: "CI", conclusion: "success", created_at: "2026-07-10T10:00:00Z" }),
    ];
    expect(pickActionableFailures(runs, new Set()).map((r) => r.id)).toEqual([4]);
  });

  test("cancelled newest run is not actionable (only failure files an issue)", () => {
    const runs = [run({ id: 2, conclusion: "cancelled", created_at: "2026-07-10T11:00:00Z" })];
    expect(pickActionableFailures(runs, new Set())).toEqual([]);
  });
});

describe("underDailyCap", () => {
  const filed = (n: number, repo = "sonthanh/brain-os-plugin", date = "2026-07-10"): FiledEntry[] =>
    Array.from({ length: n }, (_, i) => ({ runId: i, date, issueUrl: "u", repo }));

  test("below cap → true", () => {
    expect(underDailyCap(filed(DAILY_ISSUE_CAP - 1), "sonthanh/brain-os-plugin", "2026-07-10")).toBe(true);
  });

  test("at cap → false", () => {
    expect(underDailyCap(filed(DAILY_ISSUE_CAP), "sonthanh/brain-os-plugin", "2026-07-10")).toBe(false);
  });

  test("other repo and other day do not count against the cap", () => {
    const entries = [...filed(DAILY_ISSUE_CAP, "sonthanh/other"), ...filed(DAILY_ISSUE_CAP, "sonthanh/brain-os-plugin", "2026-07-09")];
    expect(underDailyCap(entries, "sonthanh/brain-os-plugin", "2026-07-10")).toBe(true);
  });
});

describe("issue content", () => {
  const cfg = WATCHED[0]!;
  const failed = run({ id: 42, conclusion: "failure" });

  test("title carries repo, workflow, and searchable run id", () => {
    expect(issueTitle(cfg, failed)).toBe("[autofix] brain-os-plugin: CI failed on main (run 42)");
  });

  test("body includes run url, gate command, secret-scan stop rule, and AC", () => {
    const body = issueBody(cfg, failed, "some log tail");
    expect(body).toContain(failed.html_url);
    expect(body).toContain(cfg.gateCmd);
    expect(body).toContain("some log tail");
    expect(body).toContain("secret-scan/gitleaks failure: STOP");
    expect(body).toContain("## Acceptance criteria");
  });

  test("empty log tail falls back to a read-it-yourself instruction", () => {
    const body = issueBody(cfg, failed, "");
    expect(body).toContain("gh run view 42 --repo sonthanh/brain-os-plugin --log-failed");
  });

  test("labels route into the autonomous loop", () => {
    expect(ISSUE_LABELS).toContain("status:ready");
    expect(ISSUE_LABELS).toContain("owner:bot");
    expect(ISSUE_LABELS).toContain("weight:quick");
  });
});

describe("schedule-only workflows (Geo Digest)", () => {
  // 2026-10-03: W40 Geo Digest died in 17s (brain-os-plugin went private, anonymous
  // clone failed) and nothing noticed — the watchdog only watched brain-os-plugin.
  const geo = WATCHED.find((w) => w.repo === "sonthanh/ai-brain");

  test("ai-brain Geo Digest is watched", () => {
    expect(geo).toBeDefined();
    expect(geo!.workflows).toEqual(["Geo Digest"]);
  });

  test("the fix issue tells the fixer to re-dispatch, since a push never re-runs it", () => {
    const body = issueBody(geo!, run({ id: 7, name: "Geo Digest", conclusion: "failure" }), "tail");
    expect(body).toContain("gh workflow run geo-digest.yml --repo sonthanh/ai-brain");
    expect(body).toContain("does not run on push");
  });

  test("repos without a rerun command keep the push-and-watch instruction only", () => {
    const body = issueBody(WATCHED[0]!, run({ id: 8, conclusion: "failure" }), "tail");
    expect(body).not.toContain("does not run on push");
  });
});

describe("Brain silence check", () => {
  // 2026-12-13: Orca launched Brain via the shell alias `cc`; when that fails Brain's
  // health checks stop and only Orca's run history shows it. Each health check run
  // appends one line to health-history.md, so a stale newest line = Brain is silent.
  const now = new Date("2026-12-13T22:00:00Z");

  test("newest line under the limit → not silent", () => {
    const text = "2026-12-13T09:45:57Z ok=5 warn=8\n2026-12-13T20:31:00Z ok=14 warn=0\n";
    const r = brainSilence(text, now);
    expect(r.silent).toBe(false);
    expect(r.lastAt).toBe("2026-12-13T20:31:00Z");
  });

  test("newest line older than 13h → silent, with its age", () => {
    const r = brainSilence("2026-12-13T08:30:00Z ok=14\n", now);
    expect(r.silent).toBe(true);
    expect(r.lastAt).toBe("2026-12-13T08:30:00Z");
    expect(r.ageHours).toBeCloseTo(13.5, 1);
  });

  test("uses the newest timestamp, not the last line, and skips non-timestamp lines", () => {
    const text = "# header\n2026-12-13T20:00:00Z ok\n2026-12-12T09:00:00Z ok\nnote\n";
    expect(brainSilence(text, now).lastAt).toBe("2026-12-13T20:00:00Z");
  });

  test("missing or empty file → silent with no last run", () => {
    expect(brainSilence(null, now)).toEqual({ silent: true, lastAt: null, ageHours: null });
    expect(brainSilence("", now).silent).toBe(true);
  });

  test("limit is 13h: two runs a day (09:30, 21:30) plus an hour of slack", () => {
    expect(BRAIN_SILENT_HOURS).toBe(13);
  });

  test("title starts with the deduped [brain-bot] prefix; body says how to check", () => {
    expect(BRAIN_SILENT_TITLE.startsWith("[brain-bot] Brain silent:")).toBe(true);
    const body = brainSilentBody({ silent: true, lastAt: "2026-12-13T08:30:00Z", ageHours: 13.5 });
    expect(body).toContain("2026-12-13T08:30:00Z");
    expect(body).toContain("13.5");
    expect(body).toContain("Local jobs health check");
    expect(brainSilentBody({ silent: true, lastAt: null, ageHours: null })).toContain("no line");
  });
});
