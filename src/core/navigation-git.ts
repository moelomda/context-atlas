import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const MAX_INVENTORY_BYTES = 16 * 1024 * 1024;

export function navigationGit(root: string, args: string[], input?: string): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  try {
    return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", root, ...args], {
      env: {
        ...env,
        // Git recognizes /dev/null on all platforms, including Git for Windows.
        // Node's Windows device path is not a portable Git configuration path.
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      encoding: "utf8",
      maxBuffer: MAX_INVENTORY_BYTES,
      timeout: 15_000,
      windowsHide: true,
      input,
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOBUFS") throw new Error("The tracked inventory exceeds the 16 MiB preview limit.");
    throw new Error("Cannot read the Git index. Check Git and select a local working tree with --repo.");
  }
}

export function localFile(root: string, file: string): boolean {
  const absolute = path.join(root, file);
  try {
    // A tracked path can be missing or replaced with a link in the working tree.
    return lstatSync(absolute).isFile() && realpathSync.native(absolute) === absolute;
  } catch {
    return false;
  }
}

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const HISTORY_LIMIT = 250;
const MAX_BATCH_FILES = 20;

/** A single bounded traversal serves every displayed starting path. */
export function readSharedChanges(
  root: string,
  files: readonly string[],
  visible: ReadonlySet<string>,
  head = "HEAD",
  maxCommits = HISTORY_LIMIT,
) {
  const limit = Math.min(HISTORY_LIMIT, maxCommits);
  const byFile = new Map(files.map((file) => [file, new Map<string, number>()]));
  try {
    if (files.some((file) => !visible.has(file)) || (head !== "HEAD" && !OBJECT_ID.test(head)) || !Number.isSafeInteger(limit) || limit < 1)
      throw new Error();
    const log = navigationGit(root, ["rev-list", `--max-count=${limit}`, head, "--"]);
    const commits = log.trim().split("\n");
    if (commits.length > limit || commits.some((id) => !OBJECT_ID.test(id))) throw new Error();
    // Only statuses and names. Skip merges, the initial tree, deleted paths, rename detection and external tools.
    const raw = navigationGit(
      root,
      [
        "diff-tree",
        "--stdin",
        "--always",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--diff-filter=AM",
        "--name-status",
        "-r",
        "-z",
      ],
      log,
    );
    const parts = raw.split("\0");
    let i = 0;
    for (const id of commits) {
      if (parts[i++] !== id) throw new Error();
      const names: string[] = [];
      while (parts[i] === "A" || parts[i] === "M") {
        const name = parts[i + 1];
        if (!name) throw new Error();
        if (names.length <= MAX_BATCH_FILES) names.push(name);
        i += 2;
      }
      if (names.length > MAX_BATCH_FILES) continue;
      for (const [file, counts] of byFile) {
        if (!names.includes(file)) continue;
        for (const name of names) {
          if (name !== file && visible.has(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
        }
      }
    }
    if (i !== parts.length - 1 || parts[i] !== "") throw new Error();
    return (file: string) => {
      const counts = byFile.get(file);
      if (!counts) throw new Error("Missing Git history query.");
      return { counts, commitsScanned: commits.length, limit };
    };
  } catch {
    // Git failures may include private paths or partial output.
    throw new Error("Cannot read bounded local Git history. Check for an available commit or retry without --history.");
  }
}

/** Use exact, currently visible names. A moved or reused path can lose or inherit history. */
export function readCoChanges(root: string, file: string, visible: ReadonlySet<string>, head = "HEAD", maxCommits = HISTORY_LIMIT) {
  return readSharedChanges(root, [file], visible, head, maxCommits)(file);
}
