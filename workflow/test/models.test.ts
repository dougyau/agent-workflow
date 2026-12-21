// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canBalance, DEFAULTS, MODELS_FILE, ralphModelsV4, readModelsFile, reviewSettings } from "../lib/models.ts";

const haiku = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };
const luna = { instanceId: "codex", model: "gpt-6-luna" };

test("payload beats models.json beats the defaults", () => {
  const file = { ralph: { worker: luna }, review: { threshold: 9 } };
  const ralph = ralphModelsV4(file, {});
  assert.deepEqual(ralph.dispatcher, DEFAULTS.ralph.dispatcher);
  assert.deepEqual(ralph.compliance, DEFAULTS.ralph.compliance);
  assert.deepEqual(ralph.worker, luna);
  assert.equal(ralph.review.threshold, 9);
  assert.deepEqual(ralphModelsV4(file, { worker: haiku }).worker, haiku);
  const review = reviewSettings(file, { members: [haiku, luna] });
  assert.deepEqual(review.members, [haiku, luna]);
  assert.equal(review.synthesizer, null);
  assert.equal(review.threshold, 9);
  assert.equal(reviewSettings({}, { threshold: 7 }).threshold, 7);
});

test("a missing file means defaults; invalid JSON fails loudly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ralph-models-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const broken = join(dir, "models.json");
  assert.deepEqual(await readModelsFile(broken), {});
  await writeFile(broken, "{ nope");
  await assert.rejects(readModelsFile(broken), /not valid JSON/);
});

test("the repository's models.json names every role", async () => {
  const file = await readModelsFile(MODELS_FILE);
  assert.ok(file.ralph?.dispatcher && file.ralph.worker && file.ralph.compliance);
  assert.equal(file.review?.threshold, 10);
  assert.ok((file.review?.members?.length ?? 0) >= 2);
});

test("standalone and Ralph reviews use the configured reasoning effort with or without models.json", async () => {
  for (const file of [{}, await readModelsFile()]) {
    const [, astra, neon] = DEFAULTS.review.members;
    const opus = DEFAULTS.ralph.dispatcher;
    const batch = ralphModelsV4(file, {});
    assert.deepEqual(batch.dispatcher, opus);
    assert.equal(batch.adaptive, true);
    assert.deepEqual(batch.worker, DEFAULTS.ralph.worker);
    assert.deepEqual(batch.review.members, [neon]);
    assert.deepEqual(batch.final.members, [opus, astra, neon]);
    assert.deepEqual(reviewSettings(file, {}).members, batch.final.members);
    assert.deepEqual(batch.review.synthesizer, null);
    assert.deepEqual(batch.taskFallback, opus);
    assert.ok(canBalance(batch.review.members, batch.taskFallback));
    assert.ok(canBalance(batch.review.members, { ...opus, model: "claude-opus-5-5" }));
    assert.equal(canBalance(batch.review.members, haiku), false);
    assert.deepEqual(batch.compliance, opus);
    assert.deepEqual(batch.final.synthesizer, astra);
  }
});

test("v4 batch models can change independently of final review and an explicit worker stays fixed", () => {
  const [, astra, neon] = DEFAULTS.review.members;
  const models = ralphModelsV4({
    ralph: { taskMembers: [astra, neon], taskSynthesizer: neon, compliance: neon },
  }, { worker: DEFAULTS.ralph.worker });
  assert.equal(models.adaptive, false);
  assert.deepEqual(models.review.members, [astra, neon]);
  assert.equal(models.review.synthesizer, neon);
  assert.equal(models.compliance, neon);
  assert.equal(models.final.synthesizer, astra);
  assert.deepEqual(models.final.members, DEFAULTS.review.members);
});
