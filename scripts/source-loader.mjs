import { registerHooks } from "node:module";

// Load TypeScript from a source checkout. Its NodeNext imports use the emitted .js suffix.
const source = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(source) && specifier.startsWith(".") && specifier.endsWith(".js")) {
      return next(`${specifier.slice(0, -3)}.ts`, context);
    }
    return next(specifier, context);
  },
});
