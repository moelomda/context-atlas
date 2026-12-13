import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { atlasDirectory, DEFAULT_EXCLUDED_PATHS } from "./config.js";
import { isNavigationPath } from "./evidence-validation.js";
import { selectHandoffPaths, validateHandoffTask } from "./handoff.js";
import { localFile, navigationGit, readCoChanges } from "./navigation-git.js";
import { readIndex, selectStagedPaths, type Selection } from "./staged.js";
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
export function peek(candidate: string, input: string, { history = false, staged = false }: { history?: boolean; staged?: boolean } = {}) {
  if (staged && input) throw new Error("--staged takes no task.");
  const task = staged ? "Tests for staged changes" : validateHandoffTask(input);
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
  const inventory = readIndex(root);
  const excluded = [...DEFAULT_EXCLUDED_PATHS];
  const paths: string[] = [];
  for (const file of inventory.paths) {
    if (!isNavigationPath(file) || isSensitivePath(file) || isExcludedPath(file, excluded)) continue;
    if (!policy.matches(file) && (staged || localFile(root, file))) paths.push(file);
  }
  const selection: Selection = staged
    ? selectStagedPaths(root, inventory, paths, history)
    : selectHandoffPaths(task, paths, history ? (file, visible) => readCoChanges(root, file, visible) : undefined);
  if (previewPolicy(root).hash !== policy.hash) throw new Error("The ignore policy changed. Retry the preview.");
  return {
    schemaVersion: 1,
    scope: "tracked-path-preview",
    generatedAt: nowIso(),
    task,
    health: null,
    navigation: { available: true, ...selection, scanTruncated: inventory.truncated },
  } as const;
}

export type Peek = ReturnType<typeof peek>;
