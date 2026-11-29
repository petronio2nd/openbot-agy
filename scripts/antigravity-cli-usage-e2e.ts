import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  antigravityUsageHome,
  clearAntigravityUsageCache,
  parseAntigravityUsage,
  readAntigravityCliUsage,
} from "../src/backend/antigravity-cli-usage";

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

// Running the CLI: the fake agy only answers when it finds the login where the print mode looks for it.
const root = mkdtempSync(join(tmpdir(), "openbot-agy-usage-e2e-"));
const geminiDir = join(root, "gemini");
const appData = join(geminiDir, "antigravity-acp");
const tokenFile = join(appData, "antigravity-oauth-token");
mkdirSync(appData, { recursive: true });
writeFileSync(tokenFile, "fake-token");
const calls = join(root, "calls.log");
const mode = join(root, "mode");
writeFileSync(mode, "ok");
const fake = join(root, "fake-agy");
writeFileSync(
  fake,
  `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.HOME, geminiHome: process.env.GEMINI_HOME ?? null }) + "\\n");
const mode = fs.readFileSync(${JSON.stringify(mode)}, "utf8");
if (mode === "fail") { process.stderr.write("boom\\n"); process.exit(3); }
const token = path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token");
if (!fs.existsSync(token)) { process.stdout.write("Not signed in\\n"); process.exit(0); }
process.stdout.write(${JSON.stringify(OUTPUT)} + "\\n");
`,
);
chmodSync(fake, 0o755);

const source = { executable: fake, geminiDir, appDataDir: "antigravity-acp", tokenFile };
const read = () => Effect.runPromise(readAntigravityCliUsage(source).pipe(Effect.result));

try {
  const home = antigravityUsageHome(geminiDir, "antigravity-acp");
  assert.ok(lstatSync(join(home, ".gemini", "antigravity-cli")).isSymbolicLink(), "linked, not copied");
  assert.equal(antigravityUsageHome(geminiDir, "antigravity-acp"), home, "stable home");

  const first = await read();
  assert.equal(first._tag, "Success", JSON.stringify(first));
  if (first._tag !== "Success") throw new Error("unreachable");
  assert.equal(first.success.rateLimits?.secondary?.usedPercent, 20);
  const logged = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(logged.length, 1);
  const call = JSON.parse(logged[0] ?? "{}");
  assert.deepEqual(call.argv, ["-p", "/usage", "--print-timeout", "60s"]);
  assert.equal(call.home, home);
  assert.equal(call.geminiHome, null);

  await read();
  assert.equal(
    readFileSync(calls, "utf8").trim().split("\n").length,
    1,
    "second read is served from the 10 minute cache",
  );

  // A failing CLI is a failed read, not a crash, and a failure is not retried at once.
  clearAntigravityUsageCache();
  writeFileSync(mode, "fail");
  const failed = await read();
  assert.equal(failed._tag, "Failure");
  const callsAfterFailure = readFileSync(calls, "utf8").trim().split("\n").length;
  assert.equal((await read())._tag, "Failure");
  assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, callsAfterFailure);

  // Without a login there is nothing to read and the CLI is not started.
  clearAntigravityUsageCache();
  writeFileSync(mode, "ok");
  const before = readFileSync(calls, "utf8").trim().split("\n").length;
  const signedOut = await Effect.runPromise(
    readAntigravityCliUsage({ ...source, tokenFile: join(root, "missing") }).pipe(Effect.result),
  );
  assert.equal(signedOut._tag, "Success");
  if (signedOut._tag === "Success") assert.equal(signedOut.success.rateLimits, null);
  assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, before);

  // Removing the link (as the home refresh does) must leave the account folder alone.
  clearAntigravityUsageCache();
  rmSync(tokenFile);
  writeFileSync(tokenFile, "fake-token");
  rmSync(join(home, ".gemini", "antigravity-cli"), { recursive: true, force: true });
  assert.equal(existsSync(tokenFile), true, "removing the link keeps the account folder");
  process.stdout.write("antigravity-cli-usage e2e passed\n");
} finally {
  rmSync(root, { recursive: true, force: true });
}
