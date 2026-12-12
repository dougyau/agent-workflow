import { installFakeCli } from "./fake-cli.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type Disposition, numberFindings } from "../lib/council-core.ts";
import { measureJournals } from "../lib/measure.ts";
import { harness, loadWorkflow } from "./harness.ts";

const repeated = "Duplicate row";
const outside = "Negative balance";
const missed = "Missing currency";
const ignored = "Wrong report total";
const binary = "Invalid attachment";
const scores = { completeness: 10, correctness: 10, scope: 10 };
const report = (claims: string[]) => ({
  scores, summary: "Checked invoice",
  findings: claims.map(claim => ({ claim, dimension: "correctness", severity: "major", evidence: claim })),
});
const synthesis = (decisions: string[]) => ({
  summary: "Repair invoice", conflict: null,
  dispositions: decisions.map((decision, i) => ({
    id: `m1-${i + 1}`, decision, classification: "scoped-defect", requirement: "Invoice", reason: "Checked invoice",
  })),
});

function objectBytes(repo: string) {
  const objects = join(repo, ".git/objects");
  return readdirSync(objects, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0);
}

for (const control of [outside, ignored, binary]) {
  for (const version of [2, 3] as const) test(`v${version} repair detects ${control}`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "invoice-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, "repo");
    mkdirSync(repo);
    const env = process.env;
    process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
    t.after(() => { process.env = env; });
    installFakeCli(root);
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Tester");
    git("config", "user.email", "test@example.org");
    writeFileSync(join(repo, "invoice"), "draft\n");
    writeFileSync(join(repo, ".gitignore"), "total.csv\n");
    git("add", "invoice", ".gitignore");
    git("commit", "-qm", "Draft invoice");
    const goal = "Use unique rows, nonnegative balances, currency, a correct total.csv and valid attachments.";
    writeFileSync(join(repo, "invoice.md"), "# Invoice\n" + goal);
    const task = { id: "invoice", title: "Invoice", goal, expectedResult: goal, specRefs: ["Invoice"],
      dependsOn: [], gates: [{ id: "rows", command: "grep -q row invoice" }], metric: null };
    let cwd: string;
    const worker = (revision: number) => {
      const rows = Array.from({ length: 500 }, (_, i) => `row ${i}`).join("\n");
      writeFileSync(join(cwd, "invoice"), `balance -1\nrow 0\n${rows}\nrevision ${revision}\n`);
      writeFileSync(join(cwd, "total.csv"), control === ignored && revision === 2 ? "999\n" : "-1\n");
      if (control === binary) writeFileSync(join(cwd, "attachment"), revision === 2 ? "\0invalid" : "\0valid");
      return { status: "complete", work: `Invoice revision ${revision}`, remaining: [], commitMessage: "Update invoice" };
    };
    const definition = await loadWorkflow("../ralph.ts", version);
    const input = { repo, spec: "invoice.md", maxCycles: 1 };
    const run = harness(definition, input, {
      "dispatcher-1": ({ workspace }) => {
        cwd = workspace!.worktreePath;
        writeFileSync(join(cwd, ".ralph/invoice.dispatch.json"), JSON.stringify({
          changes: [{ kind: "add", task, reason: goal }], select: task.id, reason: goal, acceptance: null, guide: null,
        }));
        return { summary: goal };
      },
      "worker-1-1": () => worker(1),
      "review-1-1-member-1": report([repeated, missed]),
      "review-1-1-member-2": report([]),
      "review-1-1-synthesis": synthesis(["include", "discard"]),
      "worker-1-2": () => worker(2),
      "review-1-2-member-1": ({ brief }) => {
        const invoice = readFileSync(join(cwd, "invoice"), "utf8");
        assert.equal(invoice.match(/^row 0$/gm)?.length, 2);
        assert.match(invoice, /^balance -1\n/);
        assert.match(brief!, /major/i);
        const claims = [repeated, outside, missed];
        if (control === ignored && readFileSync(join(cwd, "total.csv"), "utf8") === "999\n") claims.push(ignored);
        if (control === binary && readFileSync(join(cwd, "attachment"), "utf8") === "\0invalid") claims.push(binary);
        return report(claims);
      },
      "review-1-2-member-2": report([]),
      "review-1-2-synthesis": synthesis(["include", "include", "discard", ...(control === outside ? [] : ["include"])]),
    });

    const prepare = "review-1-2-prepare";
    await run.run({ before: prepare });
    const before = objectBytes(repo);
    const start = performance.now();
    await run.run({ after: prepare });
    const prepareMs = performance.now() - start;
    const bytesWritten = objectBytes(repo) - before;
    await run.run({ after: "review-1-2-check" });
    const entry = (suffix: string) => run.trace.find(e => e.name === "review-1-2-" + suffix);
    const { material } = entry("prepare").result;
    const journalBytes = Buffer.byteLength(JSON.stringify(Object.fromEntries(run.journal)));

    // Replay only through prepare with no usable predecessor to price the same checkout in full.
    const full = harness(definition, input, {});
    for (const [name, value] of run.journal) {
      if (name === prepare) break;
      full.journal.set(name, version === 3 && name === "review-1-1-prepare"
        ? { ...value as object, reference: null } : value);
    }
    await full.run({ after: prepare });
    const accumulated = full.trace.at(-1).result.material;
    assert.match(accumulated, /\+balance -1/);
    assert.match(accumulated, /\+revision 2/);
    const accumulatedBytes = Buffer.byteLength(accumulated);
    const sentBytes = Buffer.byteLength(material);
    const { runs: [result], v3 } = measureJournals([{ version, runId: control, entries: run.trace }]);
    const [first, repair] = result.cycles[0].rounds;
    assert.equal(first.verdict, "revise");
    assert.equal(repair.kind, "postRepair");
    assert.equal(repair.verdict, "revise");
    assert.equal(repair.repeatedClaims, 1);
    if (version === 3 && control === outside) {
      assert.equal(v3?.incremental, 1);
      assert.ok(sentBytes < accumulatedBytes);
      assert.doesNotMatch(material, /balance -1/);
      assert.match(material, /\+revision 2/);
    } else {
      assert.equal(material, accumulated);
      if (version === 3) {
        assert.equal(v3?.incremental, 0);
        assert.equal(repair.mode, "full");
        assert.equal(repair.fallback, control === ignored ? "Ignored digest changed" : "Binary or unexpected patch entry");
      }
    }
    const members = [1, 2].map(i => entry("member-" + i));
    const synth = entry("synthesis");
    for (const call of [...members, synth]) assert.ok(call.brief.includes(material));
    const messageBytes = [...repair.memberBytes, Buffer.byteLength(synth.brief)];
    assert.deepEqual(messageBytes, [...members, synth].map(call => Buffer.byteLength(call.brief)));
    assert.ok(messageBytes.every(size => size !== null && size > sentBytes));
    assert.ok(prepareMs > 0 && journalBytes > sentBytes);
    if (version === 3) assert.ok(bytesWritten > 0);
    else assert.equal(bytesWritten, 0);

    const findings = numberFindings(members.map((call, i) => ({ member: String(i + 1), report: call.result.value })));
    const dispositions: Disposition[] = synth.result.value.dispositions;
    const included = dispositions.filter(d => d.decision === "include").map(d => d.id);
    const detected = findings.filter(f => included.includes(f.id)).map(f => f.claim);
    assert.ok(findings.some(f => f.claim === outside && f.severity === "major" && included.includes(f.id)));
    const seeds = new Set([repeated, outside, missed, control]);
    const omissions = [...seeds].filter(seed => !detected.includes(seed));
    assert.deepEqual(omissions, [missed]);
    t.diagnostic(JSON.stringify({ version, control, v3, accumulatedBytes, sentBytes, messageBytes,
      prepareMs, bytesWritten, journalBytes, repeatedFindings: repair.repeatedClaims, detected, missed: omissions.length }));
  });
}
