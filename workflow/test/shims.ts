// Only the schema vocabulary used by the workflows. Keep the schema itself in the trace.
type Shape = {
  type?: string;
  properties?: Record<string, Shape>;
  required?: string[];
  items?: Shape;
  anyOf?: Shape[];
  enum?: readonly unknown[];
  const?: unknown;
};

function matches(schema: Shape, value: unknown): boolean {
  if (schema.anyOf) return schema.anyOf.some((s) => matches(s, value));
  if (schema.enum) return schema.enum.includes(value);
  if ("const" in schema) return value === schema.const;
  if (schema.type === "null") return value === null;
  if (schema.items) return Array.isArray(value) && value.every((v) => matches(schema.items!, v));
  if (schema.properties) {
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.entries(schema.properties).every(([key, field]) =>
        Object.hasOwn(value, key) ? matches(field, (value as Record<string, unknown>)[key]) : !schema.required!.includes(key));
  }
  return !schema.type || typeof value === schema.type;
}

export const Schema = {
  String: { type: "string" },
  Number: { type: "number" },
  Boolean: { type: "boolean" },
  Null: { type: "null" },
  Json: {},
  Literal: (value: string) => ({ const: value }),
  Literals: (values: readonly string[]) => ({ enum: values }),
  Array: (items: Shape) => ({ type: "array", items }),
  Union: (anyOf: Shape[]) => ({ anyOf }),
  NullOr: (field: Shape) => ({ anyOf: [field, Schema.Null] }),
  optional: (field: Shape) => ({ optional: field }),
  Struct(fields: Record<string, Shape | { optional: Shape }>) {
    const required: string[] = [];
    const properties = Object.fromEntries(Object.entries(fields).map(([key, field]) => {
      if ("optional" in field) return [key, field.optional];
      required.push(key);
      return [key, field];
    }));
    return { type: "object", properties, required, additionalProperties: false };
  },
  decodeUnknownSync: (schema: Shape) => (value: unknown) => {
    if (!matches(schema, value)) throw new Error("Value does not match schema");
    return value;
  },
  toJsonSchemaDocument: (schema: Shape) => ({ schema, definitions: {} }),
};

export const Option = {
  isNone: (answer: object) => !("value" in answer),
  isSome: (answer: object) => "value" in answer,
};

// Defer every operation until yield* so a pause can split a batch of council calls.
export function effect(run: (context: any) => any) {
  return {
    run,
    *[Symbol.iterator](): Generator<unknown, any, any> { return yield this; },
    pipe(transform: Function) { return transform(this); },
  };
}

type Operation = ReturnType<typeof effect>;

const gen = (body: () => Generator<Operation>) => effect(async (context) => {
  const iterator = body();
  let next = iterator.next();
  while (!next.done) next = iterator.next(await next.value.run(context));
  return next.value;
});

const all = (operations: Operation[]) => effect(async (context) => {
  if (context.parallel) return Promise.all(operations.map(op => op.run(context)));
  const results = [];
  for (const op of operations) results.push(await op.run(context));
  return results;
});

export const Effect = {
  gen, all, uninterruptible: (op: Operation) => op,
  succeed: (value: unknown) => effect(() => value),
  catch: (recover: (cause: unknown) => Operation) => (op: Operation) => effect(async context => {
    try { return await op.run(context); } catch (error) { return recover(error).run(context); }
  }),
  fn: (body: Function) => (...args: unknown[]) => gen(() => body(...args)),
  map: (transform: Function) => (op: Operation) => effect(async (context) => transform(await op.run(context))),
  forEach: (values: unknown[], f: (value: unknown) => Operation) => all(values.map(f)),
  void: effect(() => undefined),
  tryPromise: (options: { try: () => Promise<unknown>; catch: (cause: unknown) => Error }) =>
    effect(() => options.try().catch((cause) => { throw options.catch(cause); })),
};
