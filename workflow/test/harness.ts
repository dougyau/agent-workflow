import assert from "node:assert/strict";
import { effect, Effect, Option, Schema } from "./shims.ts";

type Call = {
  name: string;
  brief?: string;
  returns?: object;
  thread?: { threadId: string };
  workspace?: { worktreePath: string };
};
type Script = Record<string, object | string | null | ((call: Call) => unknown)>;
type Definition = {
  name: string;
  version: number;
  payload: object;
  body: (payload: unknown) => ReturnType<typeof effect>;
};

function json(value: unknown) {
  const encoded = JSON.stringify(value);
  assert.ok(encoded !== undefined, "Journal values must be strict JSON");
  const copy = JSON.parse(encoded);
  assert.deepStrictEqual(copy, value, "Journal values must be strict JSON");
  return copy;
}

const pause = Symbol("pause");
const stop = Symbol("stop");

const agent = (name: string, options: Omit<Call, "name">) => effect(async (run) => {
  const answer = await agent.try(name, options).run(run);
  if (answer.outcome === "failed") throw new Error(answer.reason);
  return answer;
});

agent.try = (name: string, options: Omit<Call, "name">) => effect((run) =>
  run.record("agent", name, options, async () => {
    const answer = await run.answer({ ...options, name });
    if (answer?.outcome === "failed") return answer;
    const value = options.returns ? Schema.decodeUnknownSync(options.returns)(answer) : answer;
    return { outcome: "done", value, thread: options.thread ?? { threadId: name } };
  }));

const step = (name: string, options: { returns: object }, op: ReturnType<typeof effect>) =>
  effect((run) => run.record("step", name, options, async () =>
    Schema.decodeUnknownSync(options.returns)(await op.run(run))));
step.try = (name: string, options: { returns: object }, op: ReturnType<typeof effect>) =>
  effect(run => run.record("step", name, options, async () => {
    try { return { outcome: "done", value: await op.run(run) }; }
    catch (error) { return { outcome: "failed", reason: String(error) }; }
  }));

export const T3 = {
  workflow: (name: string, config: Omit<Definition, "name" | "body">, body: Definition["body"]) => ({ name, ...config, body }),
  agent,
  sleep: (name: string, duration: string) => effect(run => run.record("sleep", name, { duration }, () => null)),
  step,
  ask: (name: string, options: object) => effect((run) => run.record("ask", name, options, async () => {
    const value = await run.answer({ ...options, name });
    return value === null ? {} : { value };
  })),
  stop: (reason: string) => effect((run) => { run.trace.push({ kind: "stop", reason }); throw stop; }),
  title: (title: string) => effect((run) => run.record("title", "title", { title }, () => null)),
  tags: (tags: string[]) => effect((run) => run.record("tags", "tags", { tags }, () => null)),
};

// Imports capture T3 primitives once. Run-specific state travels with the effect instead.
const globals = { T3, Effect, Option, Schema };
let users = 0;
const saved = new Map<string, PropertyDescriptor | undefined>();
async function installed<T>(fn: () => Promise<T>) {
  if (users++ === 0) {
    for (const key of Object.keys(globals)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.assign(globalThis, globals);
  }
  try {
    return await fn();
  } finally {
    if (--users === 0) {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
}

export async function loadWorkflow(file: string | URL | Definition[], version?: number) {
  const exported = Array.isArray(file) ? file : await installed(async () => (await import(file.toString())).default);
  const definitions: Definition[] = [exported].flat();
  const selected = version ?? Math.max(...definitions.map((d) => d.version));
  const definition = definitions.find((d) => d.version === selected);
  if (!definition) throw new Error(`Unknown workflow version ${selected}`);
  return definition;
}

export function harness(definition: Definition, input: object, script: Script, parallel = false) {
  const { body, ...contract } = definition;
  const payload = Schema.decodeUnknownSync(contract.payload)(json(input));
  const trace: any[] = [{ kind: "workflow", ...contract }];
  const journal = new Map<string, unknown>();
  async function run(until?: { before: string } | { after: string }) {
    const claimed = new Set<string>();
    const context = {
      parallel,
      trace,
      answer(call: Call) {
        assert.ok(Object.hasOwn(script, call.name), `Unscripted call: ${call.name}`);
        const answer = script[call.name];
        return typeof answer === "function" ? answer(call) : answer;
      },
      async record(kind: string, name: string, options: object, execute: () => unknown) {
        assert.ok(!claimed.has(name), "Duplicate step: " + name);
        claimed.add(name);
        if (journal.has(name)) return json(journal.get(name));
        if (until && "before" in until && until.before === name) throw pause;
        const result = json(await execute());
        journal.set(name, result);
        if (kind === "ask" && "kind" in options) {
          const { kind: askKind, ...rest } = options;
          trace.push({ kind, name, ...rest, askKind, result });
        } else {
          trace.push({ kind, name, ...options, result });
        }
        if (until && "after" in until && until.after === name) throw pause;
        return json(result);
      },
    };
    try {
      const result = await installed(() => body(payload).run(context));
      trace.push({ kind: "return", result });
      return result;
    } catch (cause) {
      if (cause === pause) return { paused: until };
      if (cause === stop) return { stopped: trace.at(-1).reason };
      throw cause;
    }
  }
  return { trace, journal, run };
}
