import { defineConfig } from "@playwright/test";
import productConfig from "../../../playwright.config";

// The measuring point of `npm run probe`. It opens the application as the product suite does, but
// it is a tool: in tests/e2e every run of the suite would list it and skip it.
export default defineConfig(productConfig, { testDir: "." });
