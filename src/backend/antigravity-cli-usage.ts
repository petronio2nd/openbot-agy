import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { Effect, Option, Schema } from "effect";
import type {
  AccountRateLimitGroupResult,
  AccountRateLimitsReadResult,
  AccountRateLimitWindowResult,
} from "./protocol";

// The usage comes only from the Antigravity CLI itself (`-p /usage`). Nothing here talks to Google directly.
// The runtime gives the read 30 s, so the CLI gets 20 s of its own and the process 25 s.
const USAGE_ARGV = ["-p", "/usage", "--print-timeout", "20s"] as const;
const USAGE_PROCESS_TIMEOUT_MS = 25_000;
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

export interface AntigravityUsageSource {
  readonly executable: string;
  readonly geminiDir: string;
  readonly appDataDir: string;
  readonly tokenFile: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * The print mode of the CLI looks for its login in $HOME/.gemini/antigravity-cli. Each read gets its own
 * exclusive home with only the login file copied in (owner-only), and removes that home afterwards.
 * The live account folder is never linked, so the CLI cannot write logs or conversations into it.
 */
async function withUsageHome<T>(tokenFile: string, use: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "openbot-antigravity-usage-"));
  try {
    const folder = join(home, ".gemini", PRINT_MODE_APP_DATA);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const copy = join(folder, basename(tokenFile));
    await copyFile(tokenFile, copy);
    await chmod(copy, 0o600);
    return await use(home);
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runUsage(source: AntigravityUsageSource, signal: AbortSignal): Promise<AccountRateLimitsReadResult> {
  const stdout = await withUsageHome(source.tokenFile, async (home) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...source.env, HOME: home, USERPROFILE: home };
    delete env.GEMINI_HOME;
    const result = await execFileAsync(source.executable, [...USAGE_ARGV], {
      cwd: home,
      env,
      timeout: USAGE_PROCESS_TIMEOUT_MS,
      maxBuffer: USAGE_MAX_OUTPUT_BYTES,
      windowsHide: true,
      signal,
    });
    return result.stdout;
  });
  const parsed = parseAntigravityUsage(stdout);
  if (!parsed) throw new Error("The Antigravity CLI /usage output had no recognisable limits.");
  return parsed;
}

interface CacheEntry {
  readonly startedAt: number;
  readonly at: number;
  readonly result: AccountRateLimitsReadResult | null;
  readonly failure: unknown;
}

interface Flight {
  readonly promise: Promise<AccountRateLimitsReadResult>;
  readonly controller: AbortController;
  waiters: number;
}

const cache = new Map<string, CacheEntry>();
const flights = new Map<string, Flight>();

export function clearAntigravityUsageCache(): void {
  cache.clear();
}

function startFlight(key: string, source: AntigravityUsageSource): Flight {
  const controller = new AbortController();
  const startedAt = Date.now();
  const promise = runUsage(source, controller.signal).then(
    (result) => {
      cache.set(key, { startedAt, at: Date.now(), result, failure: null });
      return result;
    },
    (failure: unknown) => {
      const kept = cache.get(key);
      // A late failure never replaces a newer success, and a cancelled read is not a failure of the CLI.
      if (!controller.signal.aborted && !(kept?.result && kept.at > startedAt))
        cache.set(key, { startedAt, at: Date.now(), result: null, failure });
      throw failure;
    },
  );
  promise.catch(() => undefined);
  const flight: Flight = { promise, controller, waiters: 0 };
  flights.set(key, flight);
  void promise
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
    });
  return flight;
}

function waitForFlight(flight: Flight, signal: AbortSignal): Promise<AccountRateLimitsReadResult> {
  flight.waiters += 1;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    flight.waiters -= 1;
    if (flight.waiters === 0) flight.controller.abort();
  };
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      leave();
      reject(signal.reason);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        left = true;
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        left = true;
        reject(error);
      },
    );
  });
}

export const readAntigravityCliUsage = Effect.fn("Antigravity.readCliUsage")(function* (
  source: AntigravityUsageSource,
) {
  const token = yield* Effect.tryPromise({
    try: () => stat(source.tokenFile),
    catch: (cause) => new AntigravityUsageFailed({ cause }),
  }).pipe(Effect.option);
  if (Option.isNone(token)) return NO_USAGE;
  // The login file's identity is part of the key: a new login in the same folder is a new reading.
  const key = [
    source.executable,
    source.geminiDir,
    source.appDataDir,
    token.value.ino,
    token.value.size,
    token.value.mtimeMs,
  ].join("\n");
  const kept = cache.get(key);
  if (kept) {
    const age = Date.now() - kept.at;
    if (kept.result && age < USAGE_CACHE_MS) return kept.result;
    if (!kept.result && age < USAGE_FAILURE_CACHE_MS) return yield* new AntigravityUsageFailed({ cause: kept.failure });
  }
  return yield* Effect.tryPromise({
    try: (signal) => waitForFlight(flights.get(key) ?? startFlight(key, source), signal),
    catch: (cause) => new AntigravityUsageFailed({ cause }),
  });
});
