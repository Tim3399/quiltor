import { globSync } from "node:fs";
import { resolve } from "node:path";
import { checkWorldCreation, closeWorldCreationParser } from "./e2e_world_creation.mjs";
import { normalizedPath } from "./lib/source.mjs";

const root = resolve(".");
const files = globSync("tests/e2e/**/*.ts", { cwd: root }).map(normalizedPath);
const problems = checkWorldCreation(root, files);
closeWorldCreationParser();
if (problems.length) {
  console.error("Test worlds created without a reason:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`Every own test world in ${files.length} files says why.`);
