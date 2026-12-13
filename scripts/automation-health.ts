#!/usr/bin/env -S bun run
// automation-health.ts — one read-only health report over every local brain job (launchd
// com.brain.*). The Brain bot in Orca (~/.orca/bots/brain) runs it on a schedule and reports
// what it says; the jobs themselves stay on launchd + run-automation.ts (setup-token, ai-brain#461).
//
// WHY a script and not the bot reading logs: the checks are mechanical (did it run since its last
// slot, how did it end, any sign-in warnings). Code does that the same way every time and costs
// nothing; the bot only reads the summary and decides what to tell the owner.
//
// Per job it reports: loaded or off, launchd's last exit code, whether it ran since its last
// scheduled slot (3 h grace — the Mac may wake late; interval jobs: 2 intervals + grace), and for
// run-automation jobs the last tick's outcome and auth warnings from cron.log.
//
// Usage: bun run scripts/automation-health.ts [--json]
// Never changes anything. Exit 0 when the report was produced, 1 only when it could not run.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export type CalendarEntry = { Minute?: number; Hour?: number; Day?: number; Weekday?: number; Month?: number };
export type Schedule = { calendar?: CalendarEntry[]; intervalSec?: number };

export interface RunLog {
  lastTickAt?: string;
  outcome: "ok" | "failed" | "skipped" | "running" | "unknown";
  authFailed: boolean;
  signInExpiring: boolean;
  tokenMissing: boolean;
  sessionLimit: boolean;
}

export interface JobFacts {
  label: string;
  loaded: boolean;
  lastExit: number | null;
  schedule: Schedule;
  lastActivity: Date | null;
  run?: RunLog;
}

export interface Assessment {
  status: "ok" | "warn" | "fail" | "off";
  reasons: string[];
}

const GRACE_MS = 3 * 60 * 60 * 1000;
const LOOKBACK_MIN = 45 * 24 * 60; // covers monthly (Day) entries

// ---------------------------------------------------------------------------
// Pure core (unit-tested in automation-health.test.ts)
// ---------------------------------------------------------------------------

function matches(e: CalendarEntry, d: Date): boolean {
  if (e.Minute !== undefined && e.Minute !== d.getMinutes()) return false;
  if (e.Hour !== undefined && e.Hour !== d.getHours()) return false;
  if (e.Day !== undefined && e.Day !== d.getDate()) return false;
  if (e.Month !== undefined && e.Month !== d.getMonth() + 1) return false;
  if (e.Weekday !== undefined && e.Weekday % 7 !== d.getDay()) return false;
  return true;
}

/** The latest time at or before `now` the job was due to start (launchd local time). */
export function lastExpectedFire(s: Schedule, now: Date): Date | null {
  if (s.intervalSec) return new Date(now.getTime() - s.intervalSec * 1000);
  if (!s.calendar?.length) return null;
  const t = new Date(now);
  t.setSeconds(0, 0);
  for (let i = 0; i < LOOKBACK_MIN; i++) {
    if (s.calendar.some((e) => matches(e, t))) return new Date(t);
    t.setMinutes(t.getMinutes() - 1);
  }
  return null;
}

/** Outcome of the LAST tick in a run-automation cron.log. Earlier ticks are history. */
export function parseRunLog(text: string): RunLog {
  const lines = text.split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\[[^\]]+\] === .* tick\b/.test(lines[i])) {
      start = i;
      break;
    }
  }
  const empty: RunLog = { outcome: "unknown", authFailed: false, signInExpiring: false, tokenMissing: false, sessionLimit: false };
  if (start < 0) return empty;
  const tick = lines.slice(start);
  const body = tick.join("\n");
  const lastTickAt = lines[start].match(/^\[([^\]]+)\]/)?.[1];
  let outcome: RunLog["outcome"] = "running";
  if (/=== .* FAILED\b/.test(body) || /\bERROR:/.test(body)) outcome = "failed";
  else if (/=== .* done OK\b/.test(body)) outcome = "ok";
  else if (/\bSKIP —|already ran this period/.test(body)) outcome = "skipped";
  return {
    lastTickAt,
    outcome,
    authFailed: /Failed to authenticate|OAuth session expired/.test(body),
    signInExpiring: /this sign-in (can end|ends between)/.test(body),
    tokenMissing: /WARN: no CLAUDE_CODE_OAUTH_TOKEN/.test(body),
    sessionLimit: /hit your session limit/.test(body),
  };
}

export function assess(job: JobFacts, now: Date): Assessment {
  if (!job.loaded) return { status: "off", reasons: ["not loaded in launchd (parked or turned off)"] };
  const fails: string[] = [];
  const warns: string[] = [];

  if (job.lastExit !== null && job.lastExit !== 0) fails.push(`launchd last exit ${job.lastExit}`);

  const due = job.schedule.intervalSec
    ? lastExpectedFire({ intervalSec: job.schedule.intervalSec * 2 }, new Date(now.getTime() - GRACE_MS))
    : lastExpectedFire(job.schedule, new Date(now.getTime() - GRACE_MS));
  if (due && (!job.lastActivity || job.lastActivity.getTime() < due.getTime())) {
    const seen = job.lastActivity ? job.lastActivity.toISOString() : "never";
    fails.push(`missed its run due ${due.toISOString()} (last activity ${seen})`);
  }

  const r = job.run;
  if (r) {
    if (r.outcome === "failed") fails.push("last run FAILED (see cron.log)");
    if (r.authFailed) fails.push("Claude sign-in failed");
    if (r.sessionLimit) warns.push("hit the Claude session limit");
    if (r.tokenMissing) warns.push("no setup-token loaded — on the expiring sign-in");
    if (r.signInExpiring) warns.push("Claude says the sign-in is about to end");
  }

  if (fails.length) return { status: "fail", reasons: [...fails, ...warns] };
  if (warns.length) return { status: "warn", reasons: warns };
  return { status: "ok", reasons: [] };
}

// ---------------------------------------------------------------------------
// IO shell
// ---------------------------------------------------------------------------

const HOME = homedir();
const AGENTS_DIR = process.env.BRAIN_LAUNCH_AGENTS_DIR ?? join(HOME, "Library/LaunchAgents");
const AUTOMATION_STATE = join(HOME, ".local/state/brain-automations");

function readPlist(path: string): Record<string, unknown> {
  const p = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", path], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`plutil failed on ${path}: ${p.stderr.toString().trim()}`);
  return JSON.parse(p.stdout.toString());
}

/** label → last exit code (null when it never exited yet) for every loaded job. */
function launchctlList(): Map<string, number | null> {
  const out = Bun.spawnSync(["launchctl", "list"], { stdout: "pipe" }).stdout.toString();
  const m = new Map<string, number | null>();
  for (const line of out.split("\n").slice(1)) {
    const [, status, label] = line.split("\t");
    if (label) m.set(label, /^-?\d+$/.test(status ?? "") ? Number(status) : null);
  }
  return m;
}

function newestMtime(dir: string): Date | null {
  if (!existsSync(dir)) return null;
  let best = 0;
  for (const f of readdirSync(dir)) {
    try {
      const st = statSync(join(dir, f));
      if (st.isFile() && st.mtimeMs > best) best = st.mtimeMs;
    } catch {
      /* raced with a rotate */
    }
  }
  return best ? new Date(best) : null;
}

function gatherJobs(): JobFacts[] {
  const loaded = launchctlList();
  const plists = readdirSync(AGENTS_DIR).filter((f) => f.startsWith("com.brain.") && f.endsWith(".plist")).sort();
  return plists.map((f) => {
    const pl = readPlist(join(AGENTS_DIR, f));
    const label = String(pl.Label ?? basename(f, ".plist"));
    const cal = pl.StartCalendarInterval as CalendarEntry | CalendarEntry[] | undefined;
    const schedule: Schedule = pl.StartInterval
      ? { intervalSec: Number(pl.StartInterval) }
      : { calendar: cal ? (Array.isArray(cal) ? cal : [cal]) : [] };
    const outPath = (pl.StandardOutPath ?? pl.StandardErrorPath) as string | undefined;
    const automationId = label.startsWith("com.brain.automation.") ? label.slice("com.brain.automation.".length) : null;
    const stateDir = automationId ? join(AUTOMATION_STATE, automationId) : outPath ? dirname(outPath) : null;
    const job: JobFacts = {
      label,
      loaded: loaded.has(label),
      lastExit: loaded.get(label) ?? null,
      schedule,
      lastActivity: stateDir ? newestMtime(stateDir) : null,
    };
    const cronLog = stateDir ? join(stateDir, "cron.log") : null;
    if (automationId && cronLog && existsSync(cronLog)) {
      job.run = parseRunLog(readFileSync(cronLog, "utf8"));
    }
    return job;
  });
}

function describeSchedule(s: Schedule): string {
  if (s.intervalSec) return `every ${Math.round(s.intervalSec / 60)} min`;
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return (s.calendar ?? [])
    .map((e) => `${e.Weekday !== undefined ? days[e.Weekday % 7] + " " : ""}${String(e.Hour ?? "*").padStart(2, "0")}:${String(e.Minute ?? 0).padStart(2, "0")}`)
    .join(", ");
}

function main(): number {
  const now = new Date();
  let jobs: JobFacts[];
  try {
    jobs = gatherJobs();
  } catch (e) {
    console.error(`automation-health: could not read the jobs: ${(e as Error).message}`);
    return 1;
  }
  const rows = jobs.map((j) => ({
    label: j.label,
    schedule: describeSchedule(j.schedule),
    lastActivity: j.lastActivity?.toISOString() ?? null,
    lastExit: j.lastExit,
    lastRun: j.run?.outcome ?? null,
    // Start of the run the lastRun/warnings come from. A warning repeats only if this changes.
    lastRunAt: j.run?.lastTickAt ?? null,
    ...assess(j, now),
  }));
  const count = (s: Assessment["status"]) => rows.filter((r) => r.status === s).length;
  const summary = { checkedAt: now.toISOString(), total: rows.length, ok: count("ok"), warn: count("warn"), fail: count("fail"), off: count("off") };

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ summary, jobs: rows }, null, 2));
    return 0;
  }
  const icon = { ok: "✅", warn: "⚠️", fail: "❌", off: "⏸" } as const;
  console.log(`# Local brain jobs — ${now.toLocaleString("sv-SE")}`);
  console.log(`${summary.total} jobs: ${summary.ok} ok, ${summary.warn} warn, ${summary.fail} fail, ${summary.off} off\n`);
  console.log("| | Job | Schedule | Last activity | Last run | Notes |");
  console.log("|---|---|---|---|---|---|");
  for (const r of rows) {
    const act = r.lastActivity ? new Date(r.lastActivity).toLocaleString("sv-SE").slice(0, 16) : "never";
    console.log(`| ${icon[r.status]} | ${r.label.replace("com.brain.", "")} | ${r.schedule} | ${act} | ${r.lastRun ?? "-"} | ${r.reasons.join("; ") || "-"} |`);
  }
  return 0;
}

if (import.meta.main) process.exit(main());
