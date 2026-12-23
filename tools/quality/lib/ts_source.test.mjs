import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sourceParserContract } from "./ts_source.mjs";

test("pins the TypeScript parser client that the module imports", () => {
  assert.deepEqual(sourceParserContract, {
    package: "typescript",
    version: "7.0.2",
    api: "typescript/unstable/sync",
  });
  const source = readFileSync(new URL("./ts_source.mjs", import.meta.url), "utf8");
  const imported = [...source.matchAll(/^import \{ API \} from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.deepEqual(imported, [sourceParserContract.api]);
});
