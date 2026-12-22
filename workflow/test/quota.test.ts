import assert from "node:assert/strict";
import { test } from "node:test";
import { preferOpus, quotaLimit } from "../lib/quota.ts";

test("ordinary review protects Neon below half only when Opus has more headroom", () => {
  const now = Date.now();
  const checkedAt = new Date(now).toISOString();
  const gemini = { id: "gemini-weekly", usedPercent: 50 };
  const claude = { id: "seven_day", usedPercent: 10 };
  const session = { id: "five_hour", usedPercent: 0 };
  const providers = [
    { instanceId: "antigravity", usageLimits: { checkedAt, windows: [gemini, { id: "3p-weekly", usedPercent: 100 }] } },
    { instanceId: "claudeAgent", usageLimits: { checkedAt, windows: [claude, session, { id: "seven_day_fable", usedPercent: 100 }] } },
  ];
  assert.equal(preferOpus(providers, now), false);
  gemini.usedPercent = 96;
  claude.usedPercent = 54;
  assert.equal(preferOpus(providers, now), true);
  session.usedPercent = 97;
  assert.equal(preferOpus(providers, now), false);
  session.usedPercent = 0;
  assert.equal(preferOpus(providers, now + 21 * 60_000), false);
  assert.equal(preferOpus(providers.slice(0, 1), now), false);
});

test("worker concurrency respects the tightest fresh quota and host capacity", () => {
  const now = Date.now();
  const usage = { checkedAt: new Date(now).toISOString(),
    windows: [{ id: "session", usedPercent: 20 }, { id: "week", usedPercent: 49 }] };
  assert.equal(quotaLimit(usage, 6, now), 6);
  assert.equal(quotaLimit(usage, 3, now), 3);
  assert.equal(quotaLimit(usage, 1, now), 1);
  usage.windows[1].usedPercent = 50;
  assert.equal(quotaLimit(usage, 3, now), 2);
  usage.windows[1].usedPercent = 80;
  assert.equal(quotaLimit(usage, 3, now), 1);
  assert.equal(quotaLimit(usage, 3, now + 21 * 60_000), 2);
  assert.equal(quotaLimit(undefined, 3), 2);
});
