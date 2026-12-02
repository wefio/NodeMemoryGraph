import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { httpHandler } from "../../src/host/daemon/http-server.ts";
import type { ServerState } from "../../src/host/daemon/lifecycle.ts";
import { NMG_PROTOCOL_VERSION } from "../../src/host/daemon/protocol.ts";
import { NmgService } from "../../src/host/daemon/service.ts";
import { SqliteLocalDaemonState } from "../../src/backends/sqlite/legacy/local-daemon-state.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";
import { createTestRuntime, type TestEffectScope } from "./cordis-adapter.ts";

export interface TestWorkspace {
  path: string;
}

export interface TestDatabase {
  path: string;
  store: SqliteLocalDaemonState;
}

export interface TestDaemon {
  state: ServerState;
}

export type TestPlugin = (context: TestEffectScope, runtime: TestRuntime) => void | Promise<void>;

/** Test-only composition root. Product code never depends on Cordis. */
export class TestRuntime {
  readonly #lifecycle = createTestRuntime();
  readonly #resources = new Map<symbol, unknown>();
  #disposed = false;

  async use(plugin: TestPlugin): Promise<void> {
    if (this.#disposed) throw new Error("TestRuntime is already disposed");
    await this.#lifecycle.use((context) => plugin(context, this));
  }

  provide<T>(key: symbol, value: T): void {
    if (this.#resources.has(key)) throw new Error("test resource is already provided");
    this.#resources.set(key, value);
  }

  require<T>(key: symbol, name: string): T {
    if (!this.#resources.has(key)) throw new Error(`${name} must be loaded first`);
    return this.#resources.get(key) as T;
  }

  workspace(): TestWorkspace {
    return this.require(WORKSPACE, "testWorkspace");
  }

  database(): TestDatabase {
    return this.require(DATABASE, "testDatabase");
  }

  daemon(): TestDaemon {
    return this.require(DAEMON, "testDaemon");
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await this.#lifecycle.dispose();
    this.#resources.clear();
  }
}

const WORKSPACE = Symbol("TestWorkspace");
const DATABASE = Symbol("TestDatabase");
const DAEMON = Symbol("TestDaemon");

export function testWorkspace(): TestPlugin {
  return (context, runtime) => {
    const path = mkdtempSync(join(tmpdir(), "nmg-test-runtime-"));
    runtime.provide(WORKSPACE, { path } satisfies TestWorkspace);
    context.effect(() => () => removeTempDirectory(path), "test-workspace");
  };
}

export function testDatabase(): TestPlugin {
  return (context, runtime) => {
    const workspace = runtime.workspace();
    const path = join(workspace.path, "nmg.sqlite");
    const store = new SqliteLocalDaemonState(path);
    runtime.provide(DATABASE, { path, store } satisfies TestDatabase);
    context.effect(() => () => store.close(), "test-database");
  };
}

export function testDaemon(): TestPlugin {
  return async (context, runtime) => {
    const database = runtime.database();
    const service = new NmgService({
      databasePath: database.path,
      // Test daemons must not inherit an ambient embedding provider.
      environment: stripProviderEnv({ ...process.env }),
    });
    const token = randomBytes(32).toString("base64url");
    const server: Server = createServer(
      httpHandler(service, token, () => server.closeAllConnections?.()),
    );
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test daemon did not bind TCP");
    runtime.provide(DAEMON, {
      state: {
        pid: process.pid,
        startedAt: new Date().toISOString(),
        transport: "http",
        host: "127.0.0.1",
        port: address.port,
        token,
        protocol: NMG_PROTOCOL_VERSION,
      },
    } satisfies TestDaemon);
    context.effect(
      () => async () => {
        server.closeAllConnections?.();
        await close(server);
        service.close();
      },
      "test-daemon",
    );
  };
}

export async function withTestRuntime<T>(
  plugins: TestPlugin[],
  task: (runtime: TestRuntime) => T | Promise<T>,
): Promise<T> {
  const runtime = new TestRuntime();
  try {
    for (const plugin of plugins) await runtime.use(plugin);
    return await task(runtime);
  } finally {
    await runtime.dispose();
  }
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
