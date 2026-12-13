import type { readCoChanges } from "./navigation-git.js";
import { taskRelevance } from "./task-relevance.js";

export const GROUP_LIMIT = 4;
const SUPPORT = /(?:^|\/)(?:fixtures?|__fixtures__|mocks?|__mocks__|__snapshots__)\//i;
const TEST_FOLDER = /^(?:__tests__|tests?|specs?)$/i;
const GENERIC_FOLDER = /^(?:src|lib|main|packages|modules|app|__tests__|tests?|specs?)$/i;

function identifier(text: string): string {
  return (
    text
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(" ") ?? ""
  );
}

function describe(path: string) {
  const folders = path.split("/");
  const base = folders.pop() as string;
  const stem = base.replace(/\.[^.]+$/, "");
  const test = /^(?:test_|(?:test|spec)$)|[._-](?:test|spec)$/i.test(stem) || /Tests?\.(?:java|kt|cs)$/.test(base);
  const group =
    SUPPORT.test(path) || path.endsWith(".snap") ? "support" : test || folders.some((part) => TEST_FOLDER.test(part)) ? "tests" : "files";
  const name = test ? stem.replace(/^test_|[._-](?:test|spec)$/gi, "").replace(/Tests?$/, "") : stem;
  // A sibling index.ts and test.ts are usually named for their parent module.
  const directoryModule = /^(?:index|__init__|test|spec)$/i.test(name);
  const module = directoryModule ? (folders.findLast((folder) => !TEST_FOLDER.test(folder)) ?? "") : name;
  return { path, group, module, key: identifier(module), folders, directoryModule } as const;
}

type Entry = ReturnType<typeof describe>;

export function navigationGroup(file: string) {
  return describe(file).group;
}

function companionScore(start: Entry, other: Entry): number {
  if (!other.key || !start.key) return 0;
  const nearby = Math.min(2, start.folders.filter((folder) => !GENERIC_FOLDER.test(folder) && other.folders.includes(folder)).length);
  // File names can share only a test suffix, extension or package root. Require a module match.
  if (start.key === other.key) return 10 + nearby;
  const inFolder = (a: Entry, b: Entry) => b.folders.some((dir) => !GENERIC_FOLDER.test(dir) && identifier(dir) === a.key);
  if (inFolder(start, other) || inFolder(other, start)) return 5 + nearby;
  const overlap = taskRelevance(start.module, other.module);
  return overlap >= 1.25 ? overlap + nearby : 0;
}

/** Rank only the inventory supplied by the caller. Never resolve a task as a filesystem path. */
export function selectHandoffPaths(
  task: string,
  paths: string[],
  history?: (file: string, visible: ReadonlySet<string>) => ReturnType<typeof readCoChanges>,
) {
  const unique = new Set(paths);
  const relative = task.replaceAll("\\", "/").replace(/^\.\//, "");
  const start = unique.has(relative) ? describe(relative) : null;
  const focus = start?.group === "tests" ? "test" : start?.group === "files" ? "file" : null;
  if (history && !focus) throw new Error("--history requires one visible repository-relative file or test path.");
  const changes = history?.(relative, unique);
  // A missing path must not degrade into an inventory search for "src" or "ts".
  const missing = !start && /^\S+\/[^/]+\.[a-z0-9]+$/i.test(relative);
  const query = task
    .replace(/^(?:review|check|verify|inspect|change|update|fix)\s+/i, "")
    .replace(/\b([a-z]+[bcdfghjklmnpqrstvwxyz])ies\b/gi, "$& $1y");
  const phrase = ` ${identifier(query)} `;
  const matches: { path: string; group: Entry["group"]; score: number }[] = [];
  for (const path of missing ? [] : unique) {
    const item = describe(path);
    let score: number;
    if (!task) {
      // The unfiltered review comparison already narrowed the inventory to changed paths.
      score = 1;
    } else if (start) {
      if (path === relative) score = Number.POSITIVE_INFINITY;
      else {
        if (!focus || item.group === start.group || item.group === "support") continue;
        const count = changes?.counts.get(path) ?? 0;
        // A shared edit is useful even for unrelated names. Diminishing returns keep frequent edits from dominating.
        score = companionScore(start, item) + (count ? 4 + Math.log2(count) : 0);
        if (item.group === "files" && /\.(?:md|txt|json|ya?ml|lock)$/i.test(path)) score *= 0.4;
      }
    } else {
      score = taskRelevance(query, item.module, path);
      const exact = item.key && phrase.includes(` ${item.key} `);
      if (score && exact) score += 0.5;
      if (item.directoryModule && item.folders.length && !exact) score *= 0.8;
    }
    if (score > 0) matches.push({ path, group: item.group, score });
  }
  matches.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const groups: Record<Entry["group"], string[]> = { files: [], tests: [], support: [] };
  for (const match of matches) {
    const group = groups[match.group];
    if (group.length < GROUP_LIMIT) group.push(match.path);
  }
  const files = [...groups.files, ...groups.support].slice(0, GROUP_LIMIT);
  const tests = groups.tests;
  const historySummary = changes
    ? {
        limit: changes.limit,
        commitsScanned: changes.commitsScanned,
        coChanges: [...files, ...tests]
          .filter((path) => changes.counts.has(path))
          .map((path) => ({ path, count: changes.counts.get(path) as number })),
      }
    : null;
  return { files, tests, focus, history: historySummary, omittedMatches: matches.length - files.length - tests.length } as const;
}
