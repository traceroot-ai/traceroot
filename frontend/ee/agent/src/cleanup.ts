type CleanupTasks = Record<string, () => Promise<unknown>>;

/** Share one bounded drain across shutdown and module reload. */
export function createCleanup(
  drains: CleanupTasks,
  finalizers: CleanupTasks = {},
  timeoutMs = 15_000,
): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => (pending ??= clean());

  async function clean(): Promise<void> {
    const errors: unknown[] = [];
    for (const phase of [drains, finalizers]) {
      const results = await Promise.allSettled(
        Object.entries(phase).map(async ([name, run]) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.resolve().then(run),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${name} cleanup timed out`)), timeoutMs);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        }),
      );
      for (const result of results) {
        if (result.status === "rejected") errors.push(result.reason);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Agent cleanup was not confirmed");
  }
}
