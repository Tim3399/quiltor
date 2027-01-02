import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const partFiles = fileURLToPath(
  new URL("./packages/client/src/platform/http/partFiles.ts", import.meta.url),
);

/**
 * Puts `importPart` in the place of Vite's own preload helper, so that a part whose files did not
 * arrive can be tried again (T-709). The module belongs to Vite: the build stops when an update
 * no longer asks for it.
 */
function retryableParts(): Plugin {
  let replaced = false;
  return {
    name: "quiltor:retryable-parts",
    apply: "build",
    enforce: "pre",
    load: {
      filter: { id: /^\0vite\/preload-helper\.js$/ },
      handler() {
        replaced = true;
        return `export { importPart as __vitePreload } from ${JSON.stringify(partFiles)};`;
      },
    },
    buildEnd(error) {
      if (!error && !replaced) this.error("Vite's preload helper was not found (T-709).");
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL("./apps/web", import.meta.url)),
  plugins: [react(), retryableParts()],
  // WebLLM is reached only through a dynamic import (T-61 part 7). Without this, Vite finds it
  // mid-run, re-optimises and invalidates every lazy module a page is importing at that moment.
  optimizeDeps: { include: ["@mlc-ai/web-llm"] },
  server: {
    proxy: { "/api": process.env.QUILTOR_API_TARGET || "http://127.0.0.1:8010" },
  },
  build: {
    outDir: fileURLToPath(new URL("./dist", import.meta.url)),
    emptyOutDir: true,
  },
});
