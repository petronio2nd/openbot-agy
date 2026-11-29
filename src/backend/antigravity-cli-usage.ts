import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Effect, Result, Schema } from "effect";
import type {
  AccountRateLimitGroupResult,
  AccountRateLimitsReadResult,
  AccountRateLimitWindowResult,
} from "./protocol";

// The usage comes only from the Antigravity CLI itself (`-p /usage`). Nothing here talks to Google directly.
const USAGE_ARGV = ["-p", "/usage", "--print-timeout", "60s"] as const;
const USAGE_PROCESS_TIMEOUT_MS = 75_000;
const USAGE_MAX_OUTPUT_BYTES = 1_000_000;
const USAGE_CACHE_MS = 10 * 60_000;
const USAGE_FAILURE_CACHE_MS = 60_000;
const FIVE_HOUR_WINDOW_MINS = 300;
const WEEKLY_WINDOW_MINS = 10_080;
const LIMIT_ID = "antigravity";
// The print mode of the CLI takes neither --gemini-dir nor --app-data-dir: it always reads
// $HOME/.gemini/antigravity-cli. The ACP login lives in <gemini dir>/antigravity-acp.
const PRINT_MODE_APP_DATA = "antigravity-cli";

const execFileAsync = promisify(execFile);

const NO_USAGE: AccountRateLimitsReadResult = { rateLimits: null, rateLimitsByLimitId: null };

export class AntigravityUsageFailed extends Schema.TaggedError<AntigravityUsageFailed>()("AntigravityUsageFailed", {
  cause: Schema.Defect(),
}) {}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal colour codes from the CLI output.
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/gu;
const PERCENT = /^(\d+(?:\.\d+)?)\s*%$/u;

interface ParsedWindow {
  readonly kind: "primary" | "secondary";
  readonly window: AccountRateLimitWindowResult;
}

function parseWindow(label: string, percent: string, reset: string): ParsedWindow | null {
  const kind = /five[\s-]*hour|5[\s-]*h(?:our)?/iu.test(label)
    ? "primary"
    : /weekly|week/iu.test(label)
      ? "secondary"
      : null;
  const remaining = PERCENT.exec(percent.trim())?.[1];
  if (!kind || remaining === undefined) return null;
  const resetMs = Date.parse(reset.trim());
  return {
    kind,
    window: {
      usedPercent: Math.max(0, Math.min(100, 100 - Number(remaining))),
      windowDurationMins: kind === "primary" ? FIVE_HOUR_WINDOW_MINS : WEEKLY_WINDOW_MINS,
      // The epoch (1970-01-01T00:00:00Z) is the CLI's way of saying the window has not started.
      resetsAt: Number.isFinite(resetMs) && resetMs > 0 ? resetMs / 1_000 : null,
    },
  };
}

/** Parses the tab-separated `/usage` output. Unrecognised lines are ignored. */
export function parseAntigravityUsage(output: string): AccountRateLimitsReadResult | null {
  const groups = new Map<
    string,
    { primary: AccountRateLimitWindowResult | null; secondary: AccountRateLimitWindowResult | null }
  >();
  for (const line of output.replace(ANSI, "").split(/\r?\n/u)) {
    const [name, label, percent, reset] = line.split("\t").map((part) => part.trim());
    if (!name || !label || percent === undefined || reset === undefined) continue;
    const parsed = parseWindow(label, percent, reset);
    if (!parsed) continue;
    const group = groups.get(name) ?? { primary: null, secondary: null };
    group[parsed.kind] = parsed.window;
    groups.set(name, group);
  }
  const list: AccountRateLimitGroupResult[] = [...groups.entries()].map(([name, group]) => ({
    name,
    models: [],
    primary: group.primary,
    secondary: group.secondary,
  }));
  if (list.length === 0) return null;
  const main = list.find((group) => /gemini/iu.test(group.name)) ?? list[0];
  if (!main) return null;
  return {
    rateLimits: { limitId: LIMIT_ID, primary: main.primary, secondary: main.secondary },
    rateLimitsByLimitId: null,
    groups: list,
  };
}

/**
 * The CLI looks for its login in $HOME/.gemini/antigravity-cli. A private home with a link to the
 * account folder (nothing is copied) lets the print mode see the same login the ACP process uses.
 */
export function antigravityUsageHome(geminiDir: string, appDataDir: string, root = tmpdir()): string {
  const target = resolve(geminiDir, appDataDir);
  const home = join(
    root,
    `openbot-antigravity-usage-${createHash("sha256").update(target).digest("hex").slice(0, 16)}`,
  );
  const gemini = join(home, ".gemini");
  const link = join(gemini, PRINT_MODE_APP_DATA);
  mkdirSync(gemini, { recursive: true, mode: 0o700 });
  try {
    if (lstatSync(link).isSymbolicLink() && resolve(gemini, readlinkSync(link)) === target) return home;
    rmSync(link, { recursive: true, force: true });
  } catch {
    // no link yet
  }
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  return home;
}

export interface AntigravityUsageSource {
  readonly executable: string;
  readonly geminiDir: string;
  readonly appDataDir: string;
  readonly tokenFile: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const cache = new Map<string, { at: number; result: AccountRateLimitsReadResult | null; failure: unknown }>();

export function clearAntigravityUsageCache(): void {
  cache.clear();
}

async function runUsage(source: AntigravityUsageSource): Promise<AccountRateLimitsReadResult> {
  const home = antigravityUsageHome(source.geminiDir, source.appDataDir);
  const env: NodeJS.ProcessEnv = { ...process.env, ...source.env, HOME: home, USERPROFILE: home };
  delete env.GEMINI_HOME;
  const { stdout } = await execFileAsync(source.executable, [...USAGE_ARGV], {
    cwd: home,
    env,
    timeout: USAGE_PROCESS_TIMEOUT_MS,
    maxBuffer: USAGE_MAX_OUTPUT_BYTES,
    windowsHide: true,
  });
  const parsed = parseAntigravityUsage(stdout);
  if (!parsed) throw new Error("The Antigravity CLI /usage output had no recognisable limits.");
  return parsed;
}

export const readAntigravityCliUsage = Effect.fn("Antigravity.readCliUsage")(function* (
  source: AntigravityUsageSource,
) {
  if (!existsSync(source.tokenFile)) return NO_USAGE;
  const key = `${source.executable}\n${source.geminiDir}\n${source.appDataDir}`;
  const kept = cache.get(key);
  if (kept) {
    const age = Date.now() - kept.at;
    if (kept.result && age < USAGE_CACHE_MS) return kept.result;
    if (!kept.result && age < USAGE_FAILURE_CACHE_MS) return yield* new AntigravityUsageFailed({ cause: kept.failure });
  }
  const attempt = yield* Effect.tryPromise({
    try: () => runUsage(source),
    catch: (cause) => new AntigravityUsageFailed({ cause }),
  }).pipe(Effect.result);
  if (Result.isSuccess(attempt)) {
    cache.set(key, { at: Date.now(), result: attempt.success, failure: null });
    return attempt.success;
  }
  cache.set(key, { at: Date.now(), result: null, failure: attempt.failure.cause });
  return yield* attempt.failure;
});
