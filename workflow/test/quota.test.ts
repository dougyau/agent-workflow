import assert from "node:assert/strict";
import { test } from "node:test";
import { quotaBudget } from "../lib/quota.ts";

test("quota budget respects the tightest fresh window", () => {
  const now = Date.now();
  const usage = { checkedAt: new Date(now).toISOString(),
    windows: [{ id: "session", usedPercent: 20 }, { id: "week", usedPercent: 49 }] };
  assert.equal(quotaBudget(usage, now).limit, 6);
  usage.windows[1].usedPercent = 50;
  assert.equal(quotaBudget(usage, now).limit, 2);
  usage.windows[1].usedPercent = 80;
  assert.equal(quotaBudget(usage, now).limit, 1);
  assert.equal(quotaBudget(usage, now + 21 * 60_000).limit, 2);
  assert.equal(quotaBudget(undefined).limit, 2);
});
