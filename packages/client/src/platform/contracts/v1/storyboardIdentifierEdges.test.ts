import { describe, expect, it } from "vitest";
import schema from "../../../../../../contracts/application-api/storyboards/v1.schema.json";
import tableValue from "../../../../../../contracts/fixtures/storyboard-identifier-edges.json";
import fixture from "../../../../../../contracts/fixtures/application-api/storyboards/wire.v1.json";
import { decodeStoryboardsV1 } from "./storyboards";

// The server reads the same table (tests/python/test_storyboard_identifier_edges.py), so a
// row that passes on both sides means schema, client and server give one verdict.
interface Row {
  case: string;
  expect: "accept" | "reject";
  value?: unknown;
  repeat?: string;
  count?: number;
}

const rows = tableValue as Row[];

function idOf(row: Row): unknown {
  return row.repeat === undefined ? row.value : row.repeat.repeat(row.count ?? 0);
}

// The rule the note reference id itself points at, not one picked by name.
function referenceIdRule(): { minLength: number; maxLength: number; pattern: string } {
  const field: { $ref?: string } = schema.$defs.noteReference.properties.id;
  const name = field.$ref?.replace("#/$defs/", "") as keyof typeof schema.$defs;
  return (schema.$defs[name] ?? field) as ReturnType<typeof referenceIdRule>;
}

function schemaAccepts(value: unknown): boolean {
  const { minLength = 0, maxLength = Infinity, pattern = "" } = referenceIdRule();
  if (typeof value !== "string") return false;
  const length = [...value].length;
  return length >= minLength && length <= maxLength && new RegExp(pattern, "u").test(value);
}

function withReferenceId(row: Row): unknown {
  const wire = structuredClone(fixture) as unknown as {
    payload: { nodes: Array<{ noteReferences: Array<{ id?: unknown }> }> };
  };
  const reference = wire.payload.nodes[3].noteReferences[0];
  if ("value" in row || row.repeat !== undefined) reference.id = idOf(row);
  else delete reference.id;
  return wire;
}

describe("storyboard identifier edges", () => {
  it("holds the 143 probe ids of the review", () => {
    expect(rows).toHaveLength(143);
  });

  it("gets the listed verdict from the schema rule", () => {
    for (const row of rows) {
      expect(schemaAccepts(idOf(row)), row.case).toBe(row.expect === "accept");
    }
  });

  it("gets the listed verdict from the client decoder", () => {
    for (const row of rows) {
      const decode = () => decodeStoryboardsV1(withReferenceId(row));
      if (row.expect === "accept") expect(decode, row.case).not.toThrow();
      else expect(decode, row.case).toThrow("noteReferences[0].id");
    }
  });
});
