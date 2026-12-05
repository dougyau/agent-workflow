// Wrap a promise for a `step`: a rejection fails the step (and pauses the run) with its message.
// `Effect` is a global the T3 server sets before it loads workflow files and their helpers.
export const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))) });
