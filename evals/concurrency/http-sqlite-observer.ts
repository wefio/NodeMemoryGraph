import { DatabaseSync, StatementSync } from "node:sqlite";

// HTTP masks internal errors and backfill can catch them. Observe only inside the disposable
// cache/FTS child. Preserve the original exception and never emit SQL parameters.
export const observeSqlite = `--import=${import.meta.url}`;

function trace(target: object, method: string) {
  const original = Reflect.get(target, method);
  Reflect.set(
    target,
    method,
    new Proxy(original, {
      apply(fn, receiver, args) {
        try {
          return Reflect.apply(fn, receiver, args);
        } catch (error) {
          const code = (error as { errcode?: number }).errcode;
          const kind = code !== undefined && (code & 255) === 5 ? "SQLITE_BUSY" : "sqlite";
          console.error(kind, method, error);
          throw error;
        }
      },
    }),
  );
}

if (process.env.NODE_OPTIONS === observeSqlite) {
  for (const method of ["prepare", "exec"]) trace(DatabaseSync.prototype, method);
  for (const method of ["get", "all", "run", "iterate"]) trace(StatementSync.prototype, method);
  const probe = new DatabaseSync(":memory:");
  try {
    trace(Object.getPrototypeOf(probe.prepare("SELECT 1").iterate()), "next");
  } finally {
    probe.close();
  }
  console.error("sqlite observer active");
}
