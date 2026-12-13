export class TypedEmitter<M extends Record<string, unknown>> {
  private readonly listeners = new Map<keyof M, Set<(payload: never) => void>>();

  on<E extends keyof M>(event: E, cb: (payload: M[E]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const handler = cb as (payload: never) => void;
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  emit<E extends keyof M>(event: E, payload: M[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb(payload as never);
      } catch (err) {
        console.error(err);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
