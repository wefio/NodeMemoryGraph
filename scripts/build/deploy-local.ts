/** Explicit deployment only. npm owns the CLI, Codex uses a stable source outside it. */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { writeJsonAtomic } from "../lib/fs.ts";
import { buildCodexPlugin } from "./build-codex-plugin.ts";

const root = resolve(import.meta.dirname, "../..");
const node = process.execPath;
const win = process.platform === "win32";
const run = (exe: string, args: string[]) =>
  execFileSync(exe, args, {
    cwd: root,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
function npm(...args: string[]) {
  if (!process.env.npm_execpath) throw Error("Use npm run deploy:local");
  return run(node, [process.env.npm_execpath, ...args]);
}
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const codex = (...args: string[]) => run(win ? "codex.exe" : "codex", ["plugin", ...args]);

function installation() {
  const prefix = npm("prefix", "-g");
  const bin = win ? prefix : join(prefix, "bin");
  const command = win ? "nmg.cmd" : "nmg";
  const existing = process.env.PATH?.split(delimiter).find(
    (dir) => dir && existsSync(join(dir, command)),
  );
  const target = join(npm("root", "-g"), "node-memory-graph");
  if (existing && (!existsSync(target) || realpathSync(existing) !== realpathSync(bin)))
    throw Error("Conflicting nmg launcher in " + existing + ". Check npm prefix -g: " + prefix);
  if (!existsSync(target)) return { target };
  const previous = realpathSync(target);
  if (json(join(previous, "package.json")).name !== "node-memory-graph")
    throw Error("Unexpected package at " + target);
  if (lstatSync(target).isSymbolicLink()) {
    const marker = join(previous, ".nmg-runtime.json");
    if (!existsSync(marker) || json(marker).Runtime !== previous)
      throw Error("Refusing to replace an unmanaged link: " + target);
  }
  return { target, previous };
}

function checkRevision(revision: string) {
  if (run("git", ["status", "--porcelain"]) || run("git", ["rev-parse", "HEAD"]) !== revision)
    throw Error("Deploy from a clean checkout of a single commit");
}

function installPackage(target: string, revision: string) {
  npm("run", "build");
  npm("run", "package:check:built");
  const dir = mkdtempSync(join(tmpdir(), "nmg-pack-"));
  const marker = join(root, "dist/nmg-revision.json");
  try {
    writeJsonAtomic(marker, { revision });
    const packed = JSON.parse(npm("pack", "--ignore-scripts", "--json", "--pack-destination", dir));
    const file = Object.values<{ filename: string }>(packed)[0]!.filename;
    checkRevision(revision);
    npm(
      "install",
      "--global",
      "--ignore-scripts",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
      join(dir, file),
    );
  } finally {
    rmSync(marker, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
  const cli = join(target, "bin/nmg.mjs");
  const info = JSON.parse(run(node, [cli, "--version", "--json"]));
  if (
    lstatSync(target).isSymbolicLink() ||
    info.revision !== revision ||
    info.runtime !== realpathSync(target) ||
    !run(node, [cli, "http", "--help"]).includes("nmg http --config")
  )
    throw Error("Check the installed package at " + target);
  console.log(info);
}

async function prepareCodex(previous: string | undefined, revision: string) {
  // Packaged Windows hosts can redirect LocalAppData into a private app cache.
  const output = join(homedir(), ".local/share/nmg/codex");
  const next = join(output, "plugin");
  const legacy = previous && join(previous, "codex/plugin");
  const requested = process.env.NMG_DEPLOY_CODEX === "1";
  if (!requested && !existsSync(next) && !(legacy && existsSync(legacy))) return;
  const list = JSON.parse(codex("marketplace", "list", "--json")).marketplaces as {
    name: string;
    root: string;
  }[];
  const source = list.find((m) => m.name === "nmg-local")?.root;
  if (!source && !requested) return;
  if (source && source !== next && source !== legacy)
    throw Error("Unmanaged nmg-local marketplace: " + source);
  const built = await buildCodexPlugin({ output, revision });
  const manifest = join(built.directory, ".codex-plugin/plugin.json");
  const plugin = json(manifest);
  // A running Windows host can pin an older cache entry. Make each local
  // install sort after it, even on a rollback or a reinstall of the same SHA.
  plugin.version += `+local.${Date.now()}.${revision.slice(0, 12)}`;
  writeJsonAtomic(manifest, plugin);
  return { source, next, version: plugin.version };
}

const revision = run("git", ["rev-parse", "HEAD"]);
checkRevision(revision);
const { target, previous } = installation();
npm("run", "prompts:generate");
const status = JSON.parse(run(node, ["src/cli/main.ts", "daemon", "status", "--json"]));
if (status.running && process.env.NMG_DEPLOY_RELOAD !== "1")
  throw Error("Coordinate daemon handover before setting NMG_DEPLOY_RELOAD=1");
if (
  status.running &&
  (!status.compatible || !status.status.capabilities.includes("controlled-reload"))
)
  throw Error("The running daemon cannot hand over safely");
const plugin = await prepareCodex(previous, revision);
installPackage(target, revision);
if (status.running)
  console.log(run(node, [join(target, "bin/nmg.mjs"), "daemon", "reload", "--json"]));
if (plugin) {
  if (plugin.source !== plugin.next) {
    if (plugin.source) codex("marketplace", "remove", "nmg-local");
    codex("marketplace", "add", plugin.next);
  }
  const installed = JSON.parse(codex("add", "nmg@nmg-local", "--json"));
  if (installed.version !== plugin.version) throw Error("Codex plugin version mismatch");
  console.log(installed.installedPath);
}
