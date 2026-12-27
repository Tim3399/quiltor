import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkContractsWith, repository } from "./contracts_copy.mjs";

// What a differential corpus expects the runtimes to accept, the published schema has to accept
// too (T-652). Each test gives the manuscript corpus one entry its schema refuses.

const path = "contracts/fixtures/application-api/manuscript/differential.v1.json";
const corpus = JSON.parse(readFileSync(join(repository, path), "utf8"));

function refused(part, entry) {
  const { accepted, output } = checkContractsWith(path, {
    ...corpus,
    [part]: [...corpus[part], entry],
  });
  assert.equal(accepted, false);
  const lines = output.split("\n").filter((line) => line.startsWith("contracts/"));
  assert.equal(lines.length, 1, output);
  assert.ok(lines[0].startsWith(`${path} ${entry.id}: `), output);
}

describe("the accepted side of a differential corpus", () => {
  it("is refused where the schema refuses a case", () => {
    refused("cases", {
      id: "test-blank-scene-symbol",
      operation: "set",
      path: "/payload/bookLayout/sceneSymbol",
      value: "   ",
      expect: "accept",
    });
  });

  it("is refused where the schema requires a value that may be absent", () => {
    refused("optionalPresence", {
      id: "test-absent-chapters",
      path: "/payload/chapters",
      absent: "accept",
      null: "reject",
    });
  });
});

describe("the names of a map in a schema", () => {
  it("are checked by propertyNames, not passed over", () => {
    const fixture = "contracts/fixtures/application-api/manuscript/wire.v1.json";
    const wire = JSON.parse(readFileSync(join(repository, fixture), "utf8"));
    const withDays = (writingDays) =>
      checkContractsWith(fixture, { ...wire, payload: { ...wire.payload, writingDays } });
    const { accepted, output } = withDays({ today: 5 });
    assert.equal(accepted, false);
    assert.match(output, /writingDays name "today" does not match/);
    assert.equal(withDays(wire.payload.writingDays).accepted, true);
  });
});
