import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * The repository is public: a tracked file must not name a user's home directory or link to a
 * private claude.ai page. Write `<repo>`, `<name>` or a path outside any home instead.
 */

export const PATTERNS = [
  // Also the doubled backslashes of a JSON or JavaScript string.
  { kind: "Windows user path", regex: /[a-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)/i },
  { kind: "macOS user path", regex: /\/Users\/[A-Za-z0-9._-]+/ },
  // `web_user` is the home of Emscripten's virtual file system, which the bundles in dist/ name.
  { kind: "Linux home path", regex: /\/home\/(?!web_user\b)[A-Za-z0-9._-]+/ },
  { kind: "claude.ai link", regex: /claude\.ai\//i },
];

/* Whole files that may match, each with its reason. Keep this list small. */
export const ALLOWLIST = [
  {
    file: "team/hooks/user-config.mjs",
    reason:
      "Shipped by agent-team, so it is not edited here. A comment explains the Git Bash " +
      "spelling of a Windows user path; it names no user.",
  },
];

export function trackedFiles(root) {
  const listed = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return listed.split("\0").filter(Boolean);
}

/** One message per matching line, and one per allowlist entry that matches nothing. */
export function checkLocalPaths(root, files, allowlist = ALLOWLIST) {
  const allowed = new Set(allowlist.map((entry) => entry.file));
  const used = new Set();
  const problems = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch (error) {
      // Deleted in the working tree, or a submodule.
      if (error.code === "ENOENT" || error.code === "EISDIR") continue;
      throw error;
    }
    if (text.includes("\0")) continue; // binary
    for (const [index, line] of text.split("\n").entries()) {
      const hit = PATTERNS.find(({ regex }) => regex.test(line));
      if (!hit) continue;
      if (allowed.has(file)) used.add(file);
      else problems.push(`${file}:${index + 1}: ${hit.kind}`);
    }
  }
  for (const file of allowed) {
    if (!used.has(file))
      problems.push(`${file}: allowlisted but matches nothing, remove the entry`);
  }
  return problems;
}
