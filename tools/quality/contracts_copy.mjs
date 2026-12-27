import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

// For the tests of the contract check: the real checker on a copy of contracts/ with one change.

export const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const checker = join(repository, "tools", "quality", "check_contracts.mjs");
const workspaces = [];

after(() => {
  for (const workspace of workspaces) rmSync(workspace, { recursive: true, force: true });
});

/** The checker's verdict on a copy of contracts/ in which the file at `path` holds `content`. */
export function checkContractsWith(path, content) {
  // The real path: the checker compares real paths, and a temp folder may sit behind a link.
  const root = mkdtempSync(join(realpathSync(tmpdir()), "quiltor-contracts-"));
  workspaces.push(root);
  cpSync(join(repository, "contracts"), join(root, "contracts"), { recursive: true });
  // The checker also wants the shipped example world.
  const world = join("src", "quiltor", "resources", "example_world");
  mkdirSync(join(root, "src", "quiltor", "resources"), { recursive: true });
  cpSync(join(repository, world), join(root, world), { recursive: true });
  writeFileSync(join(root, path), JSON.stringify(content));
  const run = spawnSync(process.execPath, [checker, root], { encoding: "utf8" });
  return { accepted: run.status === 0, output: `${run.stdout}${run.stderr}` };
}
