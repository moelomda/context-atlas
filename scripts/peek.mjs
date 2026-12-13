import "./source-loader.mjs";

// Keep the source shortcut pinned to the read-only preview, even if a task is named "init" or "approve".
process.argv.splice(2, 0, "peek");
await import("../src/cli.ts");
