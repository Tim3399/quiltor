import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stageNames } from "./stage-names.mjs";

test("a stage of its own prefix shares no name with the usual one", () => {
  const usual = stageNames("t364-");
  assert.deepEqual(usual, {
    app: "t364-app",
    proxy: "t364-proxy",
    network: "t364-net",
    volume: "t364-data",
    image: "quiltor:t364-vorlauf",
  });
  const other = stageNames("t364-n8a-");
  for (const part of Object.keys(usual)) assert.notEqual(other[part], usual[part], part);
});

const FOREIGN = ["", "quiltor_quiltor-", "n8a-", "x-t364-", "t364-A-", "t364-a b-", "t364-\n"];

test("a prefix that could name anything but the stage's own objects is refused", () => {
  for (const prefix of FOREIGN) {
    assert.throws(() => stageNames(prefix), /--prefix must be t364-/, JSON.stringify(prefix));
  }
});

test("the stage refuses such a prefix before it does anything", () => {
  const stage = fileURLToPath(new URL("./versions-stufe.mjs", import.meta.url));
  // Without a PATH there is neither git nor Docker: if the check were missing, nothing is removed.
  const run = spawnSync(process.execPath, [stage, "--prefix="], {
    encoding: "utf8",
    env: { ...process.env, PATH: "", Path: "" },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--prefix must be t364-/);
});
