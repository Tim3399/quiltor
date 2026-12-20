import { resolve } from "node:path";
import { checkLocalPaths, trackedFiles } from "./local_paths.mjs";

const root = resolve(".");
const files = trackedFiles(root);
const problems = checkLocalPaths(root, files);
if (problems.length) {
  console.error("Local paths or private links in tracked files:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`No local path or claude.ai link in ${files.length} tracked files.`);
