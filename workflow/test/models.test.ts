// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS, MODELS_FILE, ralphModels, ralphModelsV4, readModelsFile, reviewSettings } from "../lib/models.ts";

const haiku = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };
const luna = { instanceId: "codex", model: "gpt-6-luna" };

test("payload beats models.json beats the defaults", () => {
  const file = { ralph: { worker: luna }, review: { threshold: 9 } };
  const ralph = ralphModels(file, {});
  assert.deepEqual(ralph.dispatcher, DEFAULTS.ralph.dispatcher);
  assert.deepEqual(ralph.compliance, DEFAULTS.ralph.compliance);
  assert.deepEqual(ralph.worker, luna);
  assert.equal(ralph.review.threshold, 9);
  assert.deepEqual(ralphModels(file, { worker: haiku }).worker, haiku);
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

test("standalone and Ralph reviews use high reasoning effort with or without models.json", async () => {
  for (const file of [{}, await readModelsFile()]) {
    const ralph = ralphModels(file, {});
    const current = ralphModels(file, {}, 3);
    assert.equal(current.review.members.length, 2);
    assert.deepEqual(ralph.review.members, current.review.members);
    assert.deepEqual(current.finalMembers, [...current.review.members, {
      instanceId: "antigravity", model: "gemini-4-neon", options: [{ id: "thought_level", value: "high" }],
    }]);
    assert.deepEqual(reviewSettings(file, {}).members, current.finalMembers);
    assert.deepEqual(ralph.review.members[1].options, [{ id: "reasoningEffort", value: "high" }]);
    assert.deepEqual(ralph.worker.options, [{ id: "reasoningEffort", value: "medium" }]);
    const batch = ralphModelsV4(file, {});
    assert.equal(batch.adaptive, true);
    assert.deepEqual(batch.worker, ralph.worker);
    assert.deepEqual(batch.review.members, current.review.members);
    assert.deepEqual(batch.final.members, current.finalMembers);
    assert.deepEqual(batch.review.synthesizer, DEFAULTS.ralph.dispatcher);
    assert.deepEqual(batch.final.synthesizer, DEFAULTS.ralph.dispatcher);
  }
});

test("v4 batch models can change independently of final review and an explicit worker stays fixed", () => {
  const [opus, astra, neon] = DEFAULTS.review.members;
  const models = ralphModelsV4({
    ralph: { taskMembers: [astra, neon], taskSynthesizer: neon, compliance: neon },
  }, { worker: DEFAULTS.ralph.worker });
  assert.equal(models.adaptive, false);
  assert.deepEqual(models.review.members, [astra, neon]);
  assert.equal(models.review.synthesizer, neon);
  assert.equal(models.compliance, neon);
  assert.equal(models.final.synthesizer, opus);
  assert.deepEqual(models.final.members, DEFAULTS.review.members);
});

test("only default reviewed v3 workers use the repair schedule", async () => {
  for (const file of [{}, await readModelsFile()]) {
    const models = ralphModels(file, {}, 3);
    assert.equal(models.worker.options?.[0].value, "low");
    assert.deepEqual(models.repairEfforts, ["medium", "high"]);
    for (const fixed of [ralphModels(file, {}, 2), ralphModels(file, { review: false }, 3),
      ralphModels(file, { worker: DEFAULTS.ralph.worker }, 3)]) {
      assert.equal(fixed.worker.options?.[0].value, "medium");
      assert.equal(fixed.repairEfforts, undefined);
    }
    assert.equal(ralphModels(file, { worker: haiku }, 3).worker, haiku);
  }
  assert.equal(ralphModels({ ralph: { adaptiveWorker: false } }, {}, 3).repairEfforts, undefined);
});
