import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { atlasDirectory, DEFAULT_EXCLUDED_PATHS, DEFAULT_MAX_FILES } from "./config.js";
import { isNavigationPath } from "./evidence-validation.js";
import { selectHandoffPaths, validateHandoffTask } from "./handoff.js";
import { localFile, navigationGit, readCoChanges } from "./navigation-git.js";
import { loadAtlasIgnore } from "./ignore.js";
import { isExcludedPath, isSensitivePath } from "./security.js";
import { nowIso } from "./util.js";

function previewPolicy(root: string) {
  try {
    if (!lstatSync(atlasDirectory(root), { throwIfNoEntry: false })) {
      const policy = lstatSync(path.join(root, ".atlasignore"), { throwIfNoEntry: false });
      if (policy && (!policy.isFile() || policy.isSymbolicLink() || policy.nlink !== 1)) throw new Error("Unsafe policy file");
      return loadAtlasIgnore(root);
    }
  } catch {
    // OS errors and invalid patterns can include private paths or policy text.
    throw new Error("Cannot verify Atlas state or safely read .atlasignore. Check the local policy and permissions.");
  }
  throw new Error("Atlas state already exists. Use health --brief and handoff to check the review and index.");
}

/** A bounded index inventory before init. No database or file bodies. History is opt-in. */
export function peek(candidate: string, input: string, history = false) {
  const task = validateHandoffTask(input);
  let directory: string;
  try {
    directory = realpathSync.native(candidate);
  } catch {
    throw new Error("Select an existing Git working tree with --repo.");
  }
  const top = navigationGit(directory, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
  if (!path.isAbsolute(top)) throw new Error("Select a non-bare Git working tree with --repo.");
  let root: string;
  try {
    root = realpathSync.native(top);
  } catch {
    throw new Error("Could not resolve the Git working tree. Retry from its root.");
  }
  const policy = previewPolicy(root);
  const inventory = navigationGit(root, ["ls-files", "--cached", "--stage", "-z", "--"]);
  const excluded = [...DEFAULT_EXCLUDED_PATHS];
  const paths: string[] = [];
  let count = 0;
  let start = 0;
  while (start < inventory.length && count < DEFAULT_MAX_FILES) {
    const end = inventory.indexOf("\0", start);
    if (end === -1) throw new Error("Incomplete Git inventory. Retry the preview.");
    const entry = inventory.slice(start, end);
    start = end + 1;
    count += 1;
    // Include regular stage-zero records only. Never follow submodules or symlinks.
    if (!/^100(?:644|755) [0-9a-f]{40,64} 0\t/.test(entry)) continue;
    const file = entry.slice(entry.indexOf("\t") + 1);
    if (!isNavigationPath(file) || file.includes("\uFFFD") || isSensitivePath(file) || isExcludedPath(file, excluded)) continue;
    if (!policy.matches(file) && localFile(root, file)) paths.push(file);
  }
  const selection = selectHandoffPaths(task, paths, history ? (file, visible) => readCoChanges(root, file, visible) : undefined);
  if (previewPolicy(root).hash !== policy.hash) throw new Error("The ignore policy changed. Retry the preview.");
  return {
    schemaVersion: 1,
    scope: "tracked-path-preview",
    generatedAt: nowIso(),
    task,
    health: null,
    navigation: { available: true, ...selection, scanTruncated: start < inventory.length },
  } as const;
}

export type Peek = ReturnType<typeof peek>;
