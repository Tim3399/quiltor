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
/*
 * Where a home directory may stand. A `home` or `Users` folder further down a path is an
 * ordinary folder (`pages/home/Hero`, `/api/home/feed`, `src/components/Users/Table.tsx`), so a
 * home counts only at the start of a path or below one of the known roots that hold homes.
 * The letter of an escaped newline, return or tab in a string does not belong to a path.
 * Binary files have no path start: they pack strings back to back (a SQLite row, the source
 * locations in a compiled program), so there every home marker counts wherever it stands.
 */
const START = String.raw`(?<![\w.-](?<!\\[nrt]))`;
// macOS volumes: `/Volumes/<disk>`, and `/System/Volumes/Data`, where `/Users` really lives.
const VOLUME = String.raw`(?:\/System)?\/Volumes\/[^\/\s]+`;

/** The patterns; `start` is what a home must follow. */
const patterns = (start) => [
  // Below a drive letter (`C:`) or an administrative share (`c$`).
  { kind: "Windows user path", regex: new RegExp(`[a-z][:$]${SEP}Users${SEP}`, "i") },
  {
    kind: "Windows user path",
    // A drive as a folder of its own (`/c/Users`) is a mount of a Windows disk wherever it
    // stands: Git Bash `/c`, WSL `/mnt/c`, Cygwin `/cygdrive/c`, Docker Desktop `/host_mnt/c`
    // and `/run/desktop/mnt/host/c`.
    regex: new RegExp(String.raw`\/[A-Za-z]\/Users\/${NAME}`),
  },
  {
    kind: "macOS user path",
    regex: new RegExp(String.raw`${start}(?:${VOLUME})?\/Users\/${NAME}`),
  },
  // `/var/home` on ostree systems such as Fedora Silverblue, `/export/home` on Solaris and NFS.
  {
    kind: "Linux home path",
    regex: new RegExp(String.raw`${start}(?:\/var|\/export)?\/${HOME}`),
  },
  {
    kind: "WSL home path",
    regex: new RegExp(String.raw`wsl(?:\$|\.localhost)${SEP}[^\\/\s]+${SEP}${HOME}`, "i"),
  },
  { kind: "claude.ai link", regex: /claude\.ai\//i },
];

export const PATTERNS = patterns(START);
export const BINARY_PATTERNS = patterns("");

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

/**
 * One message per matching line of a text file, one per binary file that matches anywhere, and
 * one per allowlist entry that matches nothing. A file with a NUL byte is binary, as for git;
 * its bytes are read as latin1, so every ASCII path in it stays readable (`git grep -a` sees it
 * too). The allowlist holds text lines only.
 */
export function checkLocalPaths(root, files, allowlist = ALLOWLIST) {
  const unused = new Set(allowlist);
  const problems = [];
  for (const file of files) {
    let bytes;
    try {
      bytes = readFileSync(join(root, file));
    } catch (error) {
      // Deleted in the working tree, or a submodule.
      if (error.code === "ENOENT" || error.code === "EISDIR") continue;
      throw error;
    }
    if (bytes.includes(0)) {
      const hit = BINARY_PATTERNS.find(({ regex }) => regex.test(bytes.toString("latin1")));
      if (hit) problems.push(`${file}: ${hit.kind} (binary)`);
      continue;
    }
    const text = bytes.toString("utf8");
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
