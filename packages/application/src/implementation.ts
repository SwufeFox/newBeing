import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { canonicalJson } from "@newbeing/core";

/** Directories whose executable code can change an arbitrage result. */
const HASHED_PACKAGES = ["@newbeing/core", "@newbeing/application"] as const;

interface CompiledModule { name: string; bytes: Buffer }
let previousBuild: { modules: CompiledModule[]; hash: string } | undefined;

/** Resolve the package directory, not its entry directory: `exports.import` points at
 *  `dist/index.js`, while the modules to hash live in `dist/` and its subdirectories. */
function resolvePackageRoot(specifier: string): string | undefined {
  for (const anchor of [path.join(process.cwd(), "package.json"), import.meta.url]) {
    try {
      const entry = createRequire(anchor).resolve(specifier);
      if (existsSync(entry)) return path.dirname(path.dirname(entry));
    } catch { /* try the next anchor */ }
  }
  return undefined;
}

function collectModules(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectModules(full));
    else if (entry.isFile() && entry.name.endsWith(".js")) files.push(full);
  }
  return files.sort();
}

/**
 * Fingerprint every compiled module that participates in an arbitrage run.
 *
 * The existing `researchImplementationHash()` reads only the top level of
 * `@newbeing/core/dist`, so an event engine, a matching model or a normalization
 * change under a subdirectory would not be detected. This walks the full tree and
 * includes the application layer, and returns the file list it hashed so a report
 * can state exactly which modules were bound.
 */
export function arbitrageImplementationHash(): { hash: string; components: string[] } {
  const modules: CompiledModule[] = [];
  for (const specifier of HASHED_PACKAGES) {
    const root = resolvePackageRoot(specifier);
    if (!root) throw new Error(`Executable artifact for ${specifier} is unavailable; a run cannot be reproduced without it.`);
    const dist = path.join(root, "dist");
    if (!existsSync(dist)) throw new Error(`Built artifact for ${specifier} is missing; run pnpm build:packages.`);
    for (const file of collectModules(dist)) {
      const relative = `${specifier}/${path.relative(root, file).split(path.sep).join("/")}`;
      modules.push({ name: relative, bytes: readFileSync(file) });
    }
  }
  if (modules.length === 0) throw new Error("No executable modules were found to fingerprint.");
  const components = modules.map(({ name }) => name);
  const previous = previousBuild;
  // A byte comparison catches a same-length rewrite and preserves drift checks on
  // every call. Cache one build so only changed content needs canonical encoding.
  if (previous?.modules.length === modules.length && modules.every(({ name, bytes }, index) => {
    const saved = previous.modules[index]!;
    return saved.name === name && saved.bytes.equals(bytes);
  })) return { hash: previous.hash, components };

  const digest = createHash("sha256");
  for (const { name, bytes } of modules) digest.update(canonicalJson([name, bytes.toString("utf8")]));
  const hash = digest.digest("hex");
  previousBuild = { modules, hash };
  return { hash, components };
}

/** Stable digest of an arbitrary immutable input (dataset manifest, rule source text). */
export function hashInput(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`;
}
