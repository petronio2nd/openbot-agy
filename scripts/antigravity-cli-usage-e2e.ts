import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  clearAntigravityUsageCache,
  parseAntigravityUsage,
  readAntigravityCliUsage,
} from "../src/backend/antigravity-cli-usage";

const say = (text: string) => process.stdout.write(`${text}\n`);

if (process.platform === "win32") {
  say("antigravity-cli-usage e2e skipped: the fake CLI is a POSIX script and the fork only runs on linux-x64.");
  process.exit(0);
}

const OUTPUT = [
  "Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-03T09:00:09Z",
  "Gemini Models\tFive Hour Limit Remaining\t94%\t2026-11-29T13:00:10Z",
  "Claude and GPT models\tWeekly Limit Remaining\t83%\t2026-12-05T11:42:28Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
].join("\n");

// Parsing.
const parsed = parseAntigravityUsage(`Loading...\n${OUTPUT}\nnot a usage line\nGemini Models\tMystery\tabc\tnope\n`);
assert.ok(parsed?.rateLimits);
assert.equal(parsed.rateLimits.limitId, "antigravity");
assert.deepEqual(parsed.rateLimits.primary, {
  usedPercent: 6,
  windowDurationMins: 300,
  resetsAt: Date.parse("2026-11-29T13:00:10Z") / 1000,
});
assert.deepEqual(parsed.rateLimits.secondary, {
  usedPercent: 20,
  windowDurationMins: 10_080,
  resetsAt: Date.parse("2026-12-03T09:00:09Z") / 1000,
});
assert.equal(parsed.groups?.length, 2);
const claudeGroup = parsed.groups?.find((group) => group.name === "Claude and GPT models");
assert.equal(claudeGroup?.primary?.usedPercent, 0);
assert.equal(claudeGroup?.primary?.resetsAt, null, "the 1970 reset means the window has not started");
assert.equal(claudeGroup?.secondary?.usedPercent, 17);
assert.equal(parseAntigravityUsage("nothing useful\n\nerror: boom"), null);
assert.equal(parseAntigravityUsage(""), null);

// Running the CLI. The fake only answers when the login is a real, owner-only copy in the home it was given.
const root = mkdtempSync(join(tmpdir(), "openbot-agy-usage-e2e-"));
const scratch = join(root, "tmp");
mkdirSync(scratch);
process.env.TMPDIR = scratch;
const geminiDir = join(root, "gemini");
const appData = join(geminiDir, "antigravity-acp");
const tokenFile = join(appData, "antigravity-oauth-token");
mkdirSync(appData, { recursive: true });
writeFileSync(tokenFile, "token-A");
const calls = join(root, "calls.log");
const mode = join(root, "mode");
writeFileSync(mode, "ok");
const fake = join(root, "fake-agy");
const marker = join(root, "marker");
// A descendant of the CLI that outlives its parent and tries to write into the home afterwards.
const kidScript = join(root, "kid.js");
writeFileSync(
  kidScript,
  `const fs = require("node:fs");
setTimeout(() => {
  fs.mkdirSync(process.env.HOME + "/.gemini", { recursive: true });
  fs.writeFileSync(process.env.HOME + "/.gemini/late", "x");
  fs.writeFileSync(${JSON.stringify(marker)}, "x");
}, 800);
`,
);
writeFileSync(
  fake,
  `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const mode = fs.readFileSync(${JSON.stringify(mode)}, "utf8");
const folder = path.join(process.env.HOME, ".gemini", "antigravity-cli");
const token = path.join(folder, "antigravity-oauth-token");
const entry = { noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null, pid: process.pid, argv: process.argv.slice(2), home: process.env.HOME, geminiHome: process.env.GEMINI_HOME ?? null };
try {
  entry.copy = !fs.lstatSync(folder).isSymbolicLink() && !fs.lstatSync(token).isSymbolicLink();
  entry.mode = (fs.statSync(token).mode & 0o777).toString(8);
  entry.files = fs.readdirSync(folder);
  entry.token = fs.readFileSync(token, "utf8");
} catch (error) { entry.error = String(error); }
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(entry) + "\\n");
if (mode === "fail") { process.stderr.write("boom\\n"); process.exit(3); }
if (!entry.token) { process.stdout.write("Not signed in\\n"); process.exit(0); }
const out = ${JSON.stringify(OUTPUT)}.replace("94%", entry.token === "token-B" ? "50%" : "94%");
if (mode === "child") {
  const kid = require("node:child_process").spawn(process.execPath, [${JSON.stringify(kidScript)}], { stdio: "ignore" });
  kid.unref();
  process.stdout.write(out + "\\n");
} else if (mode === "slow") setTimeout(() => process.stdout.write(out + "\\n"), 60000);
else if (mode === "wait") setTimeout(() => { process.stdout.write(out + "\\n"); }, 400);
else process.stdout.write(out + "\\n");
`,
);
chmodSync(fake, 0o755);

const source = { executable: fake, geminiDir, appDataDir: "antigravity-acp", tokenFile };
const read = (override = {}) =>
  Effect.runPromise(readAntigravityCliUsage({ ...source, ...override }).pipe(Effect.result));
const log = () =>
  existsSync(calls)
    ? readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const homes = () => readdirSync(scratch).filter((name) => name.startsWith("openbot-antigravity-usage-"));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

try {
  // Happy path: argv literal, own home with a copy (not a link) of the token only, home removed afterwards.
  const first = await read();
  assert.equal(first._tag, "Success", JSON.stringify(first));
  if (first._tag !== "Success") throw new Error("unreachable");
  assert.equal(first.success.rateLimits?.primary?.usedPercent, 6);
  const [call] = log();
  assert.deepEqual(call.argv, ["-p", "/usage", "--print-timeout", "20s"]);
  assert.equal(call.copy, true, "copied, not linked");
  assert.equal(call.mode, "600");
  assert.deepEqual(call.files, ["antigravity-oauth-token"]);
  assert.equal(call.geminiHome, null);
  assert.ok(call.home.startsWith(join(scratch, "openbot-antigravity-usage-")));
  assert.deepEqual(homes(), [], "the home of the read is removed");
  assert.equal(readFileSync(tokenFile, "utf8"), "token-A");
  assert.deepEqual(readdirSync(appData), ["antigravity-oauth-token"], "nothing is written into the account folder");

  await read();
  assert.equal(log().length, 1, "second read is served from the cache");

  // A new login in the same folder is a new reading.
  writeFileSync(tokenFile, "token-B");
  const later = new Date(Date.now() + 5_000);
  utimesSync(tokenFile, later, later);
  const swapped = await read();
  assert.equal(log().length, 2, "changed token, new CLI run");
  assert.equal(swapped._tag === "Success" && swapped.success.rateLimits?.primary?.usedPercent, 50);
  assert.equal(log()[1].token, "token-B");

  // Concurrent reads of one key share one run.
  clearAntigravityUsageCache();
  writeFileSync(mode, "wait");
  const before = log().length;
  const both = await Promise.all([read(), read()]);
  assert.equal(both[0]._tag, "Success");
  assert.equal(both[1]._tag, "Success");
  assert.equal(log().length, before + 1, "two concurrent reads, one execution");
  assert.deepEqual(homes(), []);

  // A failing CLI is a failed read, not a crash; it is not retried at once and leaves no home behind.
  clearAntigravityUsageCache();
  writeFileSync(mode, "fail");
  assert.equal((await read())._tag, "Failure");
  const afterFailure = log().length;
  assert.equal((await read())._tag, "Failure");
  assert.equal(log().length, afterFailure);
  assert.deepEqual(homes(), []);

  // Cancelling the read (the runtime deadline) stops the process and removes the home.
  clearAntigravityUsageCache();
  writeFileSync(mode, "slow");
  const controller = new AbortController();
  const slow = Effect.runPromise(readAntigravityCliUsage(source).pipe(Effect.result), { signal: controller.signal });
  await sleep(600);
  const running = log().at(-1);
  assert.ok(running && alive(running.pid), "the slow CLI is running");
  controller.abort();
  await slow.catch(() => undefined);
  await sleep(500);
  assert.equal(alive(running.pid), false, "cancelling the read kills the CLI");
  assert.deepEqual(homes(), []);

  // A new read right after a cancelled one does not inherit the cancellation.
  clearAntigravityUsageCache();
  writeFileSync(mode, "slow");
  const first2 = new AbortController();
  const cancelled = Effect.runPromise(readAntigravityCliUsage(source).pipe(Effect.result), {
    signal: first2.signal,
  }).catch(() => undefined);
  await sleep(600);
  first2.abort();
  writeFileSync(mode, "ok");
  const again = await read();
  assert.equal(again._tag, "Success", "the new read is its own execution");
  await cancelled;
  assert.deepEqual(homes(), []);

  // A descendant that outlives the CLI is killed before the home is removed and cannot recreate it.
  clearAntigravityUsageCache();
  writeFileSync(mode, "child");
  assert.equal((await read())._tag, "Success");
  await sleep(1500);
  assert.equal(existsSync(marker), false, "the descendant did not survive");
  assert.deepEqual(homes(), [], "nothing was recreated under the temp folder");

  // The updater is switched off for the CLI.
  assert.equal(log().at(-1).noUpdate, "true");

  // Any error other than a missing login is a failed read, not "no usage".
  clearAntigravityUsageCache();
  writeFileSync(mode, "ok");
  const calls0 = log().length;
  chmodSync(appData, 0o000);
  try {
    assert.equal((await read())._tag, "Failure", "EACCES is a failure");
  } finally {
    chmodSync(appData, 0o755);
  }
  assert.equal(log().length, calls0);

  // Without a login there is nothing to read and the CLI is not started.
  clearAntigravityUsageCache();
  writeFileSync(mode, "ok");
  const count = log().length;
  const signedOut = await read({ tokenFile: join(root, "missing") });
  assert.equal(signedOut._tag, "Success");
  if (signedOut._tag === "Success") assert.equal(signedOut.success.rateLimits, null);
  assert.equal(log().length, count);
  assert.ok(statSync(tokenFile).isFile() && !lstatSync(tokenFile).isSymbolicLink());
  say("antigravity-cli-usage e2e passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
