import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * The repository is public: a tracked file must not name a user's home directory or link to a
 * private claude.ai page. Write `<repo>`, `<name>` or a path outside any home instead.
 */

// One to four slashes or backslashes: plain, UNC, and escaped once or twice in a string.
const SEP = String.raw`[\\/]{1,4}`;
const NAME = "[A-Za-z0-9._-]+";
// `web_user` is the home of Emscripten's virtual file system, which the bundles in dist/ name.
const HOME = String.raw`home${SEP}(?!web_user\b)${NAME}`;
// A root path starts here, so `pages/home/Hero` or `/api/home/feed` is not one. The letter of an
// escaped newline, return or tab in a string does not count as part of a path before it.
const START = String.raw`(?<![\w.-](?<!\\[nrt]))`;

export const PATTERNS = [
  // Below a drive letter (`C:`) or an administrative share (`c$`).
  { kind: "Windows user path", regex: new RegExp(`[a-z][:$]${SEP}Users${SEP}`, "i") },
  // Also below `/c` (Git Bash) and `/mnt/c` (WSL).
  {
    kind: "macOS user path",
    regex: new RegExp(String.raw`${START}(?:(?:\/mnt)?\/[a-z])?\/Users\/${NAME}`),
  },
  // `/var/home` is the home directory of ostree systems such as Fedora Silverblue.
  { kind: "Linux home path", regex: new RegExp(String.raw`${START}(?:\/var)?\/${HOME}`) },
  {
    kind: "WSL home path",
    regex: new RegExp(String.raw`wsl(?:\$|\.localhost)${SEP}[^\\/\s]+${SEP}${HOME}`, "i"),
  },
  { kind: "claude.ai link", regex: /claude\.ai\//i },
];

/*
 * Single lines that may match, each with its reason. The line is compared exactly, so anything
 * else in the same file is still reported. Keep this list small.
 */
export const ALLOWLIST = [
  {
    file: "team/hooks/user-config.mjs",
    // Joined, so this file does not match the check itself.
    line: ["// Git Bash spelling /c/Users/… is C:", "Users/… on Windows"].join("/"),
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
  const unused = new Set(allowlist);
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
      const entry = allowlist.find((allowed) => allowed.file === file && allowed.line === line);
      if (entry) unused.delete(entry);
      else problems.push(`${file}:${index + 1}: ${hit.kind}`);
    }
  }
  for (const { file } of unused) {
    problems.push(`${file}: allowlisted line not found, remove or update the entry`);
  }
  return problems;
}
