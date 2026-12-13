#!/usr/bin/env -S bun run
/*
 * ci-watchdog.ts — file an AFK fix issue when a watched repo's main branch
 * is red. launchd com.brain.ci-watchdog (every 30 min, always-on Mac mini).
 *
 * Why: the watched repos are public, so their in-repo autofix listeners run
 * WITHOUT a Claude token (user decision 2026-07-10 — no Claude OAuth secret
 * on a public repo). The GitHub side only reruns infra flakes; real failures
 * need a fixer with local credentials. This watchdog bridges the gap by
 * filing a `status:ready` + `owner:bot` issue on sonthanh/ai-brain — the
 * existing autonomous loop (pickup-auto → /impl) picks it up and fixes it
 * locally, where Claude is already authenticated.
 *
 * Layered with:
 *   - prevention: each repo's pre-push CI gate (hooks/pre-push-ci-gate.sh)
 *   - infra flakes: each repo's autofix-listener.yml reruns within a minute
 *   - this watchdog: anything still red on the next 30-min tick
 *
 * Only acts when the NEWEST run of a workflow on main is a completed
 * failure — a green or in-flight newer run means the failure is stale or a
 * fix is already underway. Dedupes via a seen-run-id state file AND an
 * open-issue search (survives state loss). Caps issues per repo per day so
 * a flapping workflow can't flood the loop.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface WatchedRepo {
  repo: string; // owner/name on GitHub
  short: string; // label used in issue titles
  areaLabel: string; // area:* label on the task repo
  workdir: string; // local checkout the fixer should work in
  gateCmd: string; // repo's CI-equivalent local gate
  workflows: string[]; // workflow names to watch (exact match)
  rerunCmd?: string; // schedule-only workflows: a push never re-runs them, so the fixer must
  fixHint?: string; // repo-specific guidance appended to "How to fix"
}

export const WATCHED: WatchedRepo[] = [
  {
    repo: "sonthanh/brain-os-plugin",
    short: "brain-os-plugin",
    areaLabel: "area:plugin-brain-os",
    workdir: "~/work/brain-os-plugin",
    gateCmd: "shellcheck install.sh && bunx tsc --noEmit && bun test",
    workflows: ["CI", "Release"],
  },
  {
    // Added 2026-10-03: the W40 digest died in 17s (brain-os-plugin went private, the
    // anonymous clone failed) and no agent noticed — this list only had brain-os-plugin.
    repo: "sonthanh/ai-brain",
    short: "geo-digest",
    areaLabel: "area:plugin-brain-geo",
    workdir: "~/work/brain (workflow) + ~/work/brain-geo-analysis-plugin (skill code)",
    gateCmd: "cd ~/work/brain-geo-analysis-plugin && bun test",
    workflows: ["Geo Digest"],
    rerunCmd: "gh workflow run geo-digest.yml --repo sonthanh/ai-brain",
    fixHint:
      "A failure in the setup steps (clone, secret, token, permission) is fixed with your local gh credentials — e.g. a read-only deploy key + `gh secret set` (pattern: GEO_PLUGIN_DEPLOY_KEY, OS_PLUGIN_DEPLOY_KEY in .github/workflows/geo-digest.yml). Never print a secret. A failure inside the /geo-digest agent step is a plugin-code fix in ~/work/brain-geo-analysis-plugin (edit workflows/geo-digest.mjs AND skills/geo-digest/SKILL.md together).",
  },
];

export const TASK_REPO = "sonthanh/ai-brain";
export const DAILY_ISSUE_CAP = 2; // per watched repo per UTC day
export const LOG_TAIL_CHARS = 3500;
const SEEN_KEEP = 500;

export interface RunInfo {
  id: number;
  name: string; // workflow name
  status: string; // queued | in_progress | completed | ...
  conclusion: string | null;
  created_at: string;
  head_sha: string;
  html_url: string;
  display_title?: string;
}

/**
 * Pure decision: per workflow name, act only when the newest run (by
 * created_at, any status) is a COMPLETED FAILURE not yet seen. A newer green
 * run → stale failure; a newer queued/in-progress run → fix may be landing,
 * let the next tick decide.
 */
export function pickActionableFailures(runs: RunInfo[], seen: Set<number>): RunInfo[] {
  const newestByWorkflow = new Map<string, RunInfo>();
  for (const r of runs) {
    const cur = newestByWorkflow.get(r.name);
    if (!cur || new Date(r.created_at).getTime() > new Date(cur.created_at).getTime()) {
      newestByWorkflow.set(r.name, r);
    }
  }
  return [...newestByWorkflow.values()].filter(
    (r) => r.status === "completed" && r.conclusion === "failure" && !seen.has(r.id),
  );
}

export interface FiledEntry {
  runId: number;
  date: string; // YYYY-MM-DD (UTC)
  issueUrl: string;
  repo: string;
}

export function underDailyCap(filed: FiledEntry[], repo: string, todayUTC: string, cap: number = DAILY_ISSUE_CAP): boolean {
  return filed.filter((f) => f.repo === repo && f.date === todayUTC).length < cap;
}

export function issueTitle(cfg: WatchedRepo, run: RunInfo): string {
  return `[autofix] ${cfg.short}: ${run.name} failed on main (run ${run.id})`;
}

export function issueBody(cfg: WatchedRepo, run: RunInfo, logTail: string): string {
  return `## Goal

The latest **${run.name}** run on \`main\` of \`${cfg.repo}\` FAILED. Restore green by fixing the root cause.

- Run: ${run.html_url}
- Commit: \`${run.head_sha.slice(0, 8)}\` — ${run.display_title ?? "(no title)"}

## Failed log tail

\`\`\`text
${logTail || "(log unavailable — read it with: gh run view " + run.id + " --repo " + cfg.repo + " --log-failed)"}
\`\`\`

## How to fix

- Work in \`${cfg.workdir}\` (shared checkout — stage only your files, commit in one shot).
- Reproduce locally first: \`${cfg.gateCmd}\`
- Fix the ROOT CAUSE and add/extend a regression test where the failure class allows. NEVER delete or weaken an assertion just to go green — if a test encodes a wrong expectation introduced by the breaking commit, correct it and say so in the commit message.
- If this is a secret-scan/gitleaks failure: STOP. Do not patch. Relabel \`type:human-review\` and comment a diagnosis — a leaked credential needs human rotation and history rewrite.
- Push (the repo's pre-push gate reruns the same checks), then verify the new run: \`gh run watch --repo ${cfg.repo}\`.
${cfg.fixHint ? `- ${cfg.fixHint}\n` : ""}${cfg.rerunCmd ? `- **${run.name} does not run on push.** After the fix lands, start a fresh run yourself: \`${cfg.rerunCmd}\`, then watch it to green.\n` : ""}
## Acceptance criteria

- [ ] Latest ${run.name} run on \`main\` of ${cfg.repo} is green
- [ ] Root cause fixed with regression coverage (or a one-line justification why it is not testable)

_Filed by ci-watchdog (brain-ops/scripts/ci-watchdog.ts)._`;
}

export const ISSUE_LABELS = ["status:ready", "owner:bot", "weight:quick", "priority:p1"];

// ---------------------------------------------------------------------------
// Brain silence check (added 2026-12-13, Brain T3)
//
// The Orca bot "Brain" runs the "Local jobs health check" at 09:30 and 21:30
// local; each run appends one ISO-timestamped line to its health-history.md.
// If Orca cannot start Claude (2026-12-13: it launched via the shell alias
// `cc`), those runs fail and only Orca's run history shows it. A stale newest
// line means Brain went silent → file one deduped issue + notify.
// ---------------------------------------------------------------------------

export const BRAIN_HEALTH_HISTORY = "~/.orca/bots/brain/memory/health-history.md";
export const BRAIN_SILENT_HOURS = 13; // two runs a day, 12h apart, + 1h slack
export const BRAIN_SILENT_TITLE = "[brain-bot] Brain silent: no health check run in over 13 hours";
export const BRAIN_SILENT_LABELS = ["status:ready", "owner:bot"];

export interface BrainSilence {
  silent: boolean;
  lastAt: string | null;
  ageHours: number | null;
}

/** Pure: newest ISO timestamp at the start of a line decides; none → silent. */
export function brainSilence(text: string | null, now: Date, maxHours: number = BRAIN_SILENT_HOURS): BrainSilence {
  let newest: { at: string; ms: number } | null = null;
  for (const line of (text ?? "").split("\n")) {
    const at = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/)?.[1];
    if (!at) continue;
    const ms = Date.parse(at);
    if (!Number.isNaN(ms) && (!newest || ms > newest.ms)) newest = { at, ms };
  }
  if (!newest) return { silent: true, lastAt: null, ageHours: null };
  const ageHours = Math.round(((now.getTime() - newest.ms) / 3_600_000) * 10) / 10;
  return { silent: ageHours > maxHours, lastAt: newest.at, ageHours };
}

export function brainSilentBody(s: BrainSilence): string {
  const seen = s.lastAt
    ? `The newest line in \`${BRAIN_HEALTH_HISTORY}\` is from **${s.lastAt}** (${s.ageHours} hours ago).`
    : `\`${BRAIN_HEALTH_HISTORY}\` is missing or has no line with a timestamp.`;
  return `## Goal

The Orca bot **Brain** has not finished a "Local jobs health check" run in over ${BRAIN_SILENT_HOURS} hours. It runs at 09:30 and 21:30 local and appends one line each time.

${seen}

## How to check

- Orca → Brain → Automations → "Local jobs health check": open the latest run and read why it failed or did not start.
- Common cause: Orca cannot start Claude (agent command, sign-in, or usage limit). Check Orca's Claude agent settings.
- After a fix, run the health check once by hand and confirm a new line lands in the file.

## Acceptance criteria

- [ ] A new health-history line is written by a scheduled run
- [ ] Root cause named in a comment here

_Filed by ci-watchdog (brain-ops/scripts/ci-watchdog.ts). Close this issue once Brain runs again; the watchdog files a new one if it goes silent later._`;
}

// ---------------------------------------------------------------------------
// shell plumbing (not under test)
// ---------------------------------------------------------------------------

async function gh(args: string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if ((await proc.exited) !== 0) {
    throw new Error(`gh ${args.join(" ")} failed: ${err.trim() || out.trim()}`);
  }
  return out;
}

function notifyMac(msg: string): void {
  try {
    Bun.spawnSync(["osascript", "-e", `display notification ${JSON.stringify(msg)} with title "ci-watchdog"`]);
  } catch {
    // best-effort
  }
}

/** Telegram via ~/.config/brain/env (TG_BOT_TOKEN / TG_CHAT_ID). Best-effort. */
async function notifyTelegram(msg: string): Promise<void> {
  try {
    const envFile = join(process.env.HOME ?? "", ".config/brain/env");
    if (!existsSync(envFile)) return;
    const env = readFileSync(envFile, "utf8");
    const token = env.match(/^TG_BOT_TOKEN=(.+)$/m)?.[1]?.trim();
    const chatId = env.match(/^TG_CHAT_ID=(.+)$/m)?.[1]?.trim();
    if (!token || !chatId) return;
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: Number(chatId), text: msg }),
    });
  } catch {
    // best-effort
  }
}

interface State {
  seen: number[];
  filed: FiledEntry[];
}

if (import.meta.main) {
  const dryRun = process.argv.includes("--dry-run");
  const forceIdx = process.argv.indexOf("--force-run-id");
  const forceRunId = forceIdx >= 0 ? Number(process.argv[forceIdx + 1]) : null;

  const stateDir = join(process.env.HOME ?? "", ".local/state/ci-watchdog");
  mkdirSync(stateDir, { recursive: true });
  const stateFile = join(stateDir, "state.json");
  const logFile = join(stateDir, "watchdog.log");
  const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    appendFileSync(logFile, line + "\n");
  };

  const state: State = existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, "utf8"))
    : { seen: [], filed: [] };
  const seen = new Set(state.seen);
  const todayUTC = new Date().toISOString().slice(0, 10);

  // Brain silence check — own try, so a failure here never blocks the CI watch below.
  try {
    const historyPath = BRAIN_HEALTH_HISTORY.replace(/^~/, process.env.HOME ?? "");
    const silence = brainSilence(existsSync(historyPath) ? readFileSync(historyPath, "utf8") : null, new Date());
    if (!silence.silent) {
      log(`ok — Brain: last health check ${silence.lastAt} (${silence.ageHours}h ago)`);
    } else {
      const open = await gh([
        "issue", "list", "-R", TASK_REPO, "--state", "open",
        "--search", `"[brain-bot] Brain silent:" in:title`,
        "--json", "number,title", "--jq", `[.[] | select(.title | startswith("[brain-bot] Brain silent:"))] | length`,
      ]);
      if (Number(open.trim()) > 0) {
        log(`dup — Brain silent (last ${silence.lastAt ?? "none"}); an open issue already exists`);
      } else if (dryRun) {
        log(`DRY-RUN — would file on ${TASK_REPO}: "${BRAIN_SILENT_TITLE}" (last ${silence.lastAt ?? "none"})`);
      } else {
        const issueUrl = (
          await gh([
            "issue", "create", "-R", TASK_REPO,
            "--title", BRAIN_SILENT_TITLE,
            "--body", brainSilentBody(silence),
            ...BRAIN_SILENT_LABELS.flatMap((l) => ["--label", l]),
          ])
        ).trim();
        log(`FILED — ${issueUrl} Brain silent (last ${silence.lastAt ?? "none"})`);
        const msg = `🔇 Brain has not run its health check in over ${BRAIN_SILENT_HOURS}h (last: ${silence.lastAt ?? "none"}). Check Orca → Brain → Automations: ${issueUrl}`;
        notifyMac(msg);
        await notifyTelegram(msg);
      }
    }
  } catch (e) {
    log(`ERROR — Brain silence check: ${e instanceof Error ? e.message : String(e)}`);
  }

  try {
    for (const cfg of WATCHED) {
      const raw = await gh([
        "api",
        `repos/${cfg.repo}/actions/runs?branch=main&per_page=25`,
        "--jq",
        "[.workflow_runs[] | {id, name, status, conclusion, created_at, head_sha, html_url, display_title}]",
      ]);
      const runs: RunInfo[] = (JSON.parse(raw) as RunInfo[]).filter((r) => cfg.workflows.includes(r.name));

      let actionable = pickActionableFailures(runs, seen);
      if (forceRunId) {
        const forced = runs.find((r) => r.id === forceRunId);
        actionable = forced ? [forced] : actionable;
        if (!forced) log(`--force-run-id ${forceRunId}: not found in recent runs of ${cfg.repo}`);
      }
      if (actionable.length === 0) {
        log(`ok — ${cfg.repo}: latest main runs green, in-flight, or already handled`);
        continue;
      }

      for (const run of actionable) {
        if (!forceRunId && !underDailyCap(state.filed, cfg.repo, todayUTC)) {
          log(`CAP — ${cfg.repo}: daily issue cap (${DAILY_ISSUE_CAP}) reached; ${run.name} run ${run.id} left for tomorrow/human`);
          await notifyTelegram(`🛑 ci-watchdog: ${cfg.short} ${run.name} still failing but daily issue cap reached — look manually: ${run.html_url}`);
          break;
        }

        // Dedupe against open issues (survives state-file loss).
        const existing = await gh([
          "issue", "list", "-R", TASK_REPO, "--state", "open",
          "--search", `"run ${run.id}" in:title`,
          "--json", "number", "--jq", "length",
        ]);
        if (Number(existing.trim()) > 0) {
          log(`dup — ${cfg.repo} run ${run.id} already has an open issue; marking seen`);
          seen.add(run.id);
          continue;
        }

        let logTail = "";
        try {
          const failedLog = await gh(["run", "view", String(run.id), "--repo", cfg.repo, "--log-failed"]);
          logTail = failedLog.slice(-LOG_TAIL_CHARS);
        } catch {
          // body carries the fallback instruction
        }

        const title = issueTitle(cfg, run);
        if (dryRun) {
          log(`DRY-RUN — would file on ${TASK_REPO}: "${title}" (labels: ${[...ISSUE_LABELS, cfg.areaLabel].join(",")})`);
          continue;
        }

        const issueUrl = (
          await gh([
            "issue", "create", "-R", TASK_REPO,
            "--title", title,
            "--body", issueBody(cfg, run, logTail),
            ...[...ISSUE_LABELS, cfg.areaLabel].flatMap((l) => ["--label", l]),
          ])
        ).trim();

        seen.add(run.id);
        state.filed.push({ runId: run.id, date: todayUTC, issueUrl, repo: cfg.repo });
        log(`FILED — ${issueUrl} for ${cfg.repo} ${run.name} run ${run.id}`);
        const msg = `🔧 ci-watchdog: ${cfg.short} ${run.name} failed on main — filed fix issue for the autonomous loop: ${issueUrl}`;
        notifyMac(msg);
        await notifyTelegram(msg);
      }
    }

    state.seen = [...seen].slice(-SEEN_KEEP);
    if (!dryRun) writeFileSync(stateFile, JSON.stringify(state, null, 2));
  } catch (e) {
    log(`ERROR — ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
