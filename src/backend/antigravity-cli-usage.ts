import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { type FileHandle, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect, Schema } from "effect";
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
// AGY_CLI_DISABLE_AUTO_UPDATE is in the strings of the CLI binary; the OpenBot sets it for every other launch too.
const ANTIGRAVITY_NO_UPDATE_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } as const;
// The print mode of the CLI takes neither --gemini-dir nor --app-data-dir: it always reads
// $HOME/.gemini/antigravity-cli. The ACP login lives in <gemini dir>/antigravity-acp.
const PRINT_MODE_APP_DATA = "antigravity-cli";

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

interface TokenRead {
  readonly bytes: Buffer;
  readonly identity: string;
}

const isMissing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

/** Bytes and identity come from the same open file, so a login swapped in between cannot mix the two. */
async function readToken(tokenFile: string): Promise<TokenRead | null> {
  let handle: FileHandle;
  try {
    handle = await open(tokenFile, "r");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    const bytes = await handle.readFile();
    return { bytes, identity: [info.ino, info.size, info.mtimeMs].join(":") };
  } finally {
    await handle.close();
  }
}

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    // already gone
  }
}

/** Runs the CLI in its own process group; the whole group is killed when it exits, times out or is cancelled. */
function runCli(executable: string, env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...USAGE_ARGV], {
      cwd,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | null = null;
    const fail = (error: Error) => {
      failure ??= error;
      killGroup(child);
    };
    const timer = setTimeout(() => fail(new Error("The Antigravity CLI /usage timed out.")), USAGE_PROCESS_TIMEOUT_MS);
    const onAbort = () => fail(new Error("The Antigravity CLI /usage was cancelled."));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > USAGE_MAX_OUTPUT_BYTES) fail(new Error("The Antigravity CLI /usage output was too large."));
      else chunks.push(chunk);
    });
    child.stderr?.resume();
    child.once("error", (error) => fail(error));
    child.once("exit", () => killGroup(child));
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      killGroup(child);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`The Antigravity CLI /usage exited with code ${code}.`));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

/**
 * The print mode of the CLI looks for its login in $HOME/.gemini/antigravity-cli. Each read gets its own
 * exclusive home with only the login file copied in (owner-only), and removes that home afterwards.
 * The live account folder is never linked, so the CLI cannot write logs or conversations into it.
 * A home that cannot be removed fails the read: a login copy is never left on disk silently.
 */
async function withUsageHome<T>(token: Buffer, name: string, use: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "openbot-antigravity-usage-"));
  let result: { value: T } | { error: unknown };
  try {
    const folder = join(home, ".gemini", PRINT_MODE_APP_DATA);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, name), token, { mode: 0o600, flag: "wx" });
    result = { value: await use(home) };
  } catch (error) {
    result = { error };
  }
  try {
    await rm(home, { recursive: true, force: true });
    if (existsSync(home)) throw new Error("The usage home could not be removed.");
  } catch (cleanup) {
    throw new AntigravityUsageFailed({ cause: cleanup });
  }
  if ("error" in result) throw result.error;
  return result.value;
}

async function runUsage(
  source: AntigravityUsageSource,
  token: Buffer,
  signal: AbortSignal,
): Promise<AccountRateLimitsReadResult> {
  try {
    const stdout = await withUsageHome(token, basename(source.tokenFile), (home) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...ANTIGRAVITY_NO_UPDATE_ENV,
        ...source.env,
        HOME: home,
        USERPROFILE: home,
      };
      delete env.GEMINI_HOME;
      return runCli(source.executable, env, home, signal);
    });
    const parsed = parseAntigravityUsage(stdout);
    if (!parsed) throw new Error("The Antigravity CLI /usage output had no recognisable limits.");
    return parsed;
  } finally {
    token.fill(0);
  }
}

interface CacheEntry {
  readonly identity: string;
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

// One entry per account and executable: the identity of the login lives inside it, so old logins never pile up.
const cache = new Map<string, CacheEntry>();
const flights = new Map<string, Flight>();

export function clearAntigravityUsageCache(): void {
  cache.clear();
}

function startFlight(
  accountKey: string,
  flightKey: string,
  identity: string,
  source: AntigravityUsageSource,
  token: Buffer,
): Flight {
  const controller = new AbortController();
  const startedAt = Date.now();
  const promise = runUsage(source, token, controller.signal).then(
    (result) => {
      cache.set(accountKey, { identity, startedAt, at: Date.now(), result, failure: null });
      return result;
    },
    (failure: unknown) => {
      const kept = cache.get(accountKey);
      // A late failure never replaces a newer success, and a cancelled read is not a failure of the CLI.
      if (!controller.signal.aborted && !(kept?.result && kept.at > startedAt))
        cache.set(accountKey, { identity, startedAt, at: Date.now(), result: null, failure });
      throw failure;
    },
  );
  const flight: Flight = { promise, controller, waiters: 0 };
  flights.set(flightKey, flight);
  const settled = () => {
    if (flights.get(flightKey) === flight) flights.delete(flightKey);
  };
  promise.then(settled, settled);
  return flight;
}

function waitForFlight(flight: Flight, flightKey: string, signal: AbortSignal): Promise<AccountRateLimitsReadResult> {
  flight.waiters += 1;
  let left = false;
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      signal.removeEventListener("abort", onAbort);
      left = true;
      settle();
    };
    const onAbort = () => {
      if (left) return;
      left = true;
      flight.waiters -= 1;
      if (flight.waiters === 0) {
        flight.controller.abort();
        // A cancelled run is never shared with a later read, even while it is still cleaning up.
        if (flights.get(flightKey) === flight) flights.delete(flightKey);
      }
      reject(signal.reason);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

export const readAntigravityCliUsage = Effect.fn("Antigravity.readCliUsage")(function* (
  source: AntigravityUsageSource,
) {
  const token = yield* Effect.tryPromise({
    try: () => readToken(source.tokenFile),
    catch: (cause) => new AntigravityUsageFailed({ cause }),
  });
  if (!token) return NO_USAGE;
  const accountKey = [source.executable, source.geminiDir, source.appDataDir].join("\n");
  const flightKey = `${accountKey}\n${token.identity}`;
  const kept = cache.get(accountKey);
  if (kept && kept.identity === token.identity) {
    const age = Date.now() - kept.at;
    if (kept.result && age < USAGE_CACHE_MS) {
      token.bytes.fill(0);
      return kept.result;
    }
    if (!kept.result && age < USAGE_FAILURE_CACHE_MS) {
      token.bytes.fill(0);
      return yield* new AntigravityUsageFailed({ cause: kept.failure });
    }
  }
  const shared = flights.get(flightKey);
  const joined = shared && !shared.controller.signal.aborted ? shared : undefined;
  if (joined) token.bytes.fill(0);
  const flight = joined ?? startFlight(accountKey, flightKey, token.identity, source, token.bytes);
  return yield* Effect.tryPromise({
    try: (signal) => waitForFlight(flight, flightKey, signal),
    catch: (cause) => new AntigravityUsageFailed({ cause }),
  });
});
