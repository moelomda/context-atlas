import { realpathSync } from "node:fs";
import { DEFAULT_MAX_FILES } from "./config.js";
import { GROUP_LIMIT, navigationGroup, selectHandoffPaths } from "./navigation.js";
import { localFile, navigationGit, readSharedChanges } from "./navigation-git.js";

type Hint = { path: string; staged: boolean; related: { file: string; sharedChanges: number | null }[] };
type Staged = {
  fileCount: number;
  testCount: number;
  omittedStaged: number;
  moreSuggestions: boolean;
  history: { limit: number; commitsScanned: number } | null;
  tests: Hint[];
};
export type Selection = ReturnType<typeof selectHandoffPaths> & { staged?: Staged };

function indexEntries(root: string) {
  return navigationGit(root, ["ls-files", "--cached", "--stage", "-z", "--"]);
}

// The Git index provides membership only. Callers must also apply current Atlas visibility.
export function readIndex(root: string) {
  const raw = indexEntries(root);
  const paths: string[] = [];
  let count = 0;
  let start = 0;
  while (start < raw.length && count < DEFAULT_MAX_FILES) {
    const end = raw.indexOf("\0", start);
    if (end === -1) throw new Error("Incomplete Git inventory. Retry the preview.");
    const entry = raw.slice(start, end);
    start = end + 1;
    count += 1;
    // Only regular stage-zero records. Skip conflicted paths, links and submodules.
    if (!/^100(?:644|755) [0-9a-f]{40,64} 0\t/.test(entry)) continue;
    const file = entry.slice(entry.indexOf("\t") + 1);
    if (!file.includes("\uFFFD")) paths.push(file);
  }
  return { raw, paths, truncated: start < raw.length };
}

function stagedNames(root: string) {
  return navigationGit(root, [
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ita-invisible-in-index",
    "--diff-filter=AMT",
    "-z",
    "--",
  ]);
}

export function selectStagedPaths(
  root: string,
  index: ReturnType<typeof readIndex>,
  paths: string[],
  history: boolean,
  head = "HEAD",
  maxCommits?: number,
): Selection {
  // Normalize only the checkout root (e.g. /var -> /private/var on macOS).
  // Keep localFile's strict check for links anywhere below that boundary.
  let physicalRoot: string;
  try {
    physicalRoot = realpathSync.native(root);
  } catch {
    throw new Error("Cannot resolve the working tree for staged suggestions.");
  }
  const raw = stagedNames(root);
  const allowed = new Set(paths);
  const visible = index.paths.filter((file) => allowed.has(file) && localFile(physicalRoot, file));
  const inventory = new Set(visible);
  const changed = new Set(raw.split("\0").filter((file) => inventory.has(file)));
  const stagedTests = new Set([...changed].filter((file) => navigationGroup(file) === "tests"));
  const files = selectHandoffPaths("", [...changed]).files;
  const sources = files.filter((file) => navigationGroup(file) === "files");
  const shared = history && sources.length ? readSharedChanges(root, sources, inventory, head, maxCommits) : undefined;
  const ranks = sources.map((file) => ({ file, result: selectHandoffPaths(file, visible, shared) }));
  const window = ranks[0]?.result.history;
  const hints = new Map<string, Hint>();
  const hint = (path: string) => {
    const item = hints.get(path) ?? { path, staged: stagedTests.has(path), related: [] };
    hints.set(path, item);
    return item;
  };
  // Give each source a turn before filling the remaining places. A shared test appears once.
  for (let i = 0; i < GROUP_LIMIT; i++) {
    for (const { file, result } of ranks) {
      const path = result.tests[i];
      if (path) hint(path).related.push({ file, sharedChanges: shared ? (shared(file).counts.get(path) ?? 0) : null });
    }
  }
  const moreSuggestions = hints.size > GROUP_LIMIT || ranks.some(({ result }) => result.omittedMatches > 0);
  for (const test of stagedTests) hint(test);
  const tests = [...hints.values()].slice(0, GROUP_LIMIT);
  const omittedStaged = changed.size - files.length - tests.filter((test) => test.staged).length;
  if (raw !== stagedNames(root) || index.raw !== indexEntries(root)) {
    throw new Error("The Git index changed. Retry the staged preview.");
  }
  return {
    files,
    tests: tests.map((test) => test.path),
    focus: null,
    history: null,
    omittedMatches: changed.size - stagedTests.size - files.length + hints.size - tests.length,
    staged: {
      fileCount: changed.size - stagedTests.size,
      testCount: stagedTests.size,
      omittedStaged,
      moreSuggestions,
      history: window ? { limit: window.limit, commitsScanned: window.commitsScanned } : null,
      tests,
    },
  };
}
