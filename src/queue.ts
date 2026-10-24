// Local analyses and provider requests use this queue. Already-running work is not interrupted.
// Only downloads use urgentBypass: a promoted visible fetch must not wait for a stalled unread image.
export function queue(limit: number, urgentBypass = false) {
  type Task = { run: () => Promise<unknown>; resolve: (value: unknown) => void; reject: (error: Error) => void; ahead: () => boolean; cancelled: () => boolean; ready: () => boolean };
  const waiting: Task[] = [];
  let active = 0;
  function pump() {
    while (waiting.length) {
      const obsolete = waiting.findIndex((t) => t.cancelled());
      const visible = waiting.findIndex((t) => t.ready() && !t.ahead());
      const next = obsolete >= 0 ? obsolete : visible < 0 ? waiting.findIndex((t) => t.ready()) : visible;
      if (next < 0) return;
      const task = waiting[next]!;
      if (task.cancelled()) { waiting.splice(next, 1); task.reject(new Error("Prefetch cancelled")); continue; }
      if (active >= limit && !(urgentBypass && visible >= 0)) return;
      waiting.splice(next, 1);
      active++;
      void Promise.resolve().then(task.run).then(task.resolve, task.reject).finally(() => { active--; pump(); });
    }
  }
  const submit = <T>(run: () => Promise<T>, ahead = () => false, cancelled = () => false, ready = () => true): Promise<T> => {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    waiting.push({ run, ahead, cancelled, ready, resolve: (value) => resolve(value as T), reject });
    pump();
    return promise;
  };
  return Object.assign(submit, { wake: pump });
}
