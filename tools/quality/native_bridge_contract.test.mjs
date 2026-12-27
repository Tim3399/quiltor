import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// The native bridge schema ties a request's payload to its operation (F-460-2): what the host
// refuses, the contract check refuses too. Each case is a registered fixture with one change,
// run through the real checker on a copy of contracts/.

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const checker = join(repository, "tools", "quality", "check_contracts.mjs");
const fixtures = "contracts/fixtures/native-bridge";
const workspaces = [];

after(() => {
  for (const workspace of workspaces) rmSync(workspace, { recursive: true, force: true });
});

function fixture(name) {
  return JSON.parse(readFileSync(join(repository, fixtures, name), "utf8"));
}

/** The checker's verdict on a copy of contracts/ in which `name` holds `content`. */
function check(name, content) {
  // The real path: the checker compares real paths, and a temp folder may sit behind a link.
  const root = mkdtempSync(join(realpathSync(tmpdir()), "quiltor-contracts-"));
  workspaces.push(root);
  cpSync(join(repository, "contracts"), join(root, "contracts"), { recursive: true });
  // The checker also wants the shipped example world.
  const world = join("src", "quiltor", "resources", "example_world");
  mkdirSync(join(root, "src", "quiltor", "resources"), { recursive: true });
  cpSync(join(repository, world), join(root, world), { recursive: true });
  writeFileSync(join(root, fixtures, name), JSON.stringify(content));
  const run = spawnSync(process.execPath, [checker, root], { encoding: "utf8" });
  return { accepted: run.status === 0, output: `${run.stdout}${run.stderr}` };
}

describe("native bridge schema", () => {
  it("accepts the registered requests and answers", () => {
    assert.equal(check("request.v1.json", fixture("request.v1.json")).accepted, true);
    assert.equal(
      check("session-reopen-request.v1.json", fixture("session-reopen-request.v1.json")).accepted,
      true,
    );
    assert.equal(
      check("session-reopen-success.v1.json", fixture("session-reopen-success.v1.json")).accepted,
      true,
    );
    for (const name of ["browser-open-request.v1.json", "browser-open-success.v1.json"]) {
      assert.equal(check(name, fixture(name)).accepted, true);
    }
  });

  it("reads the browser.open address table as the host does", () => {
    // The same table runs through the host in tests/python/test_desktop_host.py.
    const schema = JSON.parse(
      readFileSync(join(repository, "contracts/native-bridge/v1.schema.json"), "utf8"),
    );
    const rule = new RegExp(schema.$defs.browserOpenPayload.properties.url.pattern, "u");
    const addresses = fixture("browser-open-addresses.v1.json");
    assert.deepEqual(
      addresses.accepted.filter((url) => !rule.test(url)),
      [],
    );
    assert.deepEqual(
      addresses.refused.filter((url) => rule.test(url)),
      [],
    );
  });

  const refusals = [
    [
      "a file save without its payload",
      "request.v1.json",
      (request) => ({ ...request, payload: {} }),
    ],
    [
      "a file save with the payload of a session reopen",
      "request.v1.json",
      (request) => ({ ...request, payload: { code: "x" } }),
    ],
    [
      "a session reopen with the payload of a file save",
      "session-reopen-request.v1.json",
      (request) => ({ ...request, payload: fixture("request.v1.json").payload }),
    ],
    [
      "a session reopen with a payload that is not empty",
      "session-reopen-request.v1.json",
      (request) => ({ ...request, payload: { x: 1 } }),
    ],
    [
      "an operation the bridge does not have",
      "request.v1.json",
      (request) => ({ ...request, operation: "window.destroy" }),
    ],
    [
      "a session reopen answer without its code",
      "session-reopen-success.v1.json",
      (answer) => ({ ...answer, result: {} }),
    ],
    [
      "a session reopen answer with a second field",
      "session-reopen-success.v1.json",
      (answer) => ({ ...answer, result: { code: "x", path: "C:/private" } }),
    ],
    [
      "a browser open of an address that is not http or https",
      "browser-open-request.v1.json",
      (request) => ({ ...request, payload: { url: "file:///etc/hosts" } }),
    ],
    [
      "a browser open with a second field in its payload",
      "browser-open-request.v1.json",
      (request) => ({ ...request, payload: { ...request.payload, target: "_self" } }),
    ],
    [
      "a browser open answer with a second field",
      "browser-open-success.v1.json",
      (answer) => ({ ...answer, result: { ...answer.result, url: "https://example.org/" } }),
    ],
    [
      "a browser open of an address over 4096 characters",
      "browser-open-request.v1.json",
      (request) => ({ ...request, payload: { url: "https://example.org/".padEnd(4097, "a") } }),
    ],
    [
      "a browser open of an address with credentials",
      "browser-open-request.v1.json",
      (request) => ({ ...request, payload: { url: "https://user@example.org/" } }),
    ],
    [
      "a browser open with the payload of a file save",
      "browser-open-request.v1.json",
      (request) => ({ ...request, payload: fixture("request.v1.json").payload }),
    ],
  ];

  for (const [title, name, change] of refusals) {
    it(`refuses ${title}`, () => {
      const verdict = check(name, change(fixture(name)));
      assert.equal(verdict.accepted, false, "the checker took a request the host refuses");
      assert.match(verdict.output, new RegExp(name.replace(/\./g, "\\.")));
    });
  }
});
