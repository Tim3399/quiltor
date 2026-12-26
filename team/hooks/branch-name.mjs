// Branch naming convention (standard 1.5.0, D-60). The only definition of the allowed names: the PreToolUse
// hook (policy.mjs) and `agent-team check-branch` both use checkBranchName.
//
// No imports with side effects: like ids-shared.mjs this module must not import hooks/lib.mjs, so policy.mjs can
// check Bash calls before lib.mjs loads the team config.
//
//   main                     the only main line
//   kb                       knowledge base repo
//   task/<task-id>-<slug>    one task (T-57, V-0.4.0-A), integration branch of the implementer
//   dev/<part-id>-<slug>     one part of a dev or subagent (D-57-1, D-16F-1, D-V040-A4, D-T-127)
//   release/<x.y.z>          release preparation
//   patch/<x.y>              maintenance line of a published minor
//   wt/<role>                resting branch of a role worktree (wt/implementer, wt/dev-1)
//   release/0.1.x, release/0.2.x   old history, kept as they are (legacy)
// Slug: lowercase a-z, 0-9 and "-", at most 40 characters, names the goal.

import { classifyId } from "./ids-shared.mjs";

export const SLUG_MAX = 40;

// Deny addition for a name git derives itself (git worktree add <path>, --track <remote>/<name>), F-v052s4-6.
export const IMPLICIT_HINT =
    "Git derives this name from the path or start point: create the branch with git switch -c <name>, " +
    "git checkout -b <name> or git worktree add -b <name> <path>, or use --detach or an existing branch.";

export const BRANCH_HINT =
    "Branch names follow the branch convention (docs/standards, D-60): main, kb, task/<task-id>-<slug>, " +
    "dev/<part-id>-<slug>, release/<x.y.z>, patch/<x.y>, wt/<role>. " +
    `Slug: lowercase a-z, 0-9 and "-", at most ${SLUG_MAX} characters. Example: task/T-57-branch-convention.`;

// Tool and old prefixes that are never allowed (D-60). A subagent renames its automatic worktree-agent-<hash>
// branch at once; the harness creates that branch itself, so no hook ever sees its creation.
export const FORBIDDEN_PREFIXES = ["codex/", "claude/", "feature/", "int/", "worktree-"];

const SLUG_SEGMENT = /^[a-z0-9]+$/;
const TASK_KINDS = new Set(["T", "T-F", "V"]);
const DEV_KINDS = new Set(["D", "D-T", "D-V"]);

// "<id>-<slug>" → null when some split gives a valid ID of the wanted kinds and a valid slug, else the reason.
function idAndSlug(rest, kinds, what) {
    const parts = rest.split("-");
    let reason = `"${rest}" is not <${what}>-<slug>`;
    for (let k = parts.length - 1; k >= 1; k--) {
        const info = classifyId(parts.slice(0, k).join("-"));
        if (!info || !kinds.has(info.kind)) continue;
        if (info.kind === "D" && !info.linked) continue; // D-12 is a decision, not a dev part
        const slugParts = parts.slice(k);
        const slug = slugParts.join("-");
        if (!slugParts.every((s) => SLUG_SEGMENT.test(s)))
            reason = `slug "${slug}" may contain only lowercase a-z, 0-9 and "-"`;
        else if (slug.length > SLUG_MAX)
            reason = `slug "${slug}" has ${slug.length} characters, at most ${SLUG_MAX} are allowed`;
        else return null;
    }
    return reason;
}

// null when the name follows the convention, else a one-line reason (without BRANCH_HINT).
export function checkBranchName(name) {
    if (typeof name !== "string" || !name) return "empty branch name";
    if (name === "main" || name === "kb") return null;
    const forbidden = FORBIDDEN_PREFIXES.find((p) => name.startsWith(p));
    if (forbidden) return `the prefix "${forbidden}" is not allowed`;
    if (/^release\/0\.[12]\.x$/.test(name)) return null; // legacy history (D-60)
    if (/^release\/\d+\.\d+\.\d+$/.test(name)) return null;
    if (/^patch\/\d+\.\d+$/.test(name)) return null;
    if (/^wt\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return null;
    if (name.startsWith("task/")) return idAndSlug(name.slice(5), TASK_KINDS, "task-id");
    if (name.startsWith("dev/")) return idAndSlug(name.slice(4), DEV_KINDS, "part-id");
    return `"${name}" matches none of the allowed forms`;
}

// Splits a shell command into simple commands (at ; & && | || and line breaks), each a list of shell words.
// Like user-config.mjs a word joins adjacent quoted and unquoted parts ("task/"T-1-x is task/T-1-x), quotes are
// removed; an unterminated quote runs to the end. Separators inside quotes do not split. The word after a
// redirection (> >> < 2>) is dropped. No full shell parser: no escapes, variables, subshells or bash -c "…".
function simpleCommands(command) {
    const commands = [];
    let words = [];
    let word = null; // null = no word started (an empty "" still starts one)
    let skipNext = false;
    const endWord = () => {
        if (word !== null && !skipNext) words.push(word);
        else if (word !== null) skipNext = false;
        word = null;
    };
    const endCommand = () => {
        endWord();
        if (words.length) commands.push(words);
        words = [];
        skipNext = false;
    };
    for (let i = 0; i < command.length; i++) {
        const c = command[i];
        if (c === '"' || c === "'") {
            const close = command.indexOf(c, i + 1);
            const end = close < 0 ? command.length : close;
            word = (word ?? "") + command.slice(i + 1, end);
            i = end;
        } else if (/\s/.test(c) && c !== "\n") endWord();
        else if (c === "\n" || c === ";" || c === "&" || c === "|") endCommand();
        else if (c === ">" || c === "<") {
            if (/^\d$/.test(word ?? "")) word = null; // 2> : the digit belongs to the redirection
            endWord();
            // >&2, 2>&1: a file descriptor, not a command separator and no word
            if (command[i + 1] === "&") for (i++; /\d|-/.test(command[i + 1] ?? ""); i++);
            else skipNext = true;
        } else word = (word ?? "") + c;
    }
    endCommand();
    return commands;
}

// Heredoc text (T-100). A body is data only when nothing in the call can run it, so withoutHeredocText is strict: any
// construct it does not read for sure (escapes, comments, substitutions, brackets, <<<, unterminated heredoc, …) returns
// the command unchanged, and the body is then checked line by line like before. The hook does not know the tool, so it
// also has to be right for PowerShell, where << is no heredoc and an unquoted << does not parse.
const HEREDOC_MARK = "\0heredoc";
// Programs that run nothing; with git also the runners, as long as every heredoc goes into a git message.
const DATA_PROGRAMS = new Set(
    "cat cd echo grep head ls mkdir printf pwd tail tee true wc".split(" "),
);
const RUNNERS = new Set("cargo dotnet go node npm pnpm py python python3 yarn".split(" "));
const MESSAGE_SUBS = new Set(["commit", "merge", "notes", "tag"]);
const GIT_SUBS = new Set(
    (
        "add branch checkout commit diff fetch log merge mv notes push restore rev-parse rm show status switch tag " +
        "worktree"
    ).split(" "),
);

// End of the terminator line of a heredoc whose body starts at start; -1 = none, or a body that does not stay text.
function heredocEnd(text, start, { word, dash, quoted }) {
    for (let at = start; at < text.length; ) {
        const nl = text.indexOf("\n", at);
        const end = nl < 0 ? text.length : nl;
        const line = text.slice(at, end);
        if ((dash ? line.replace(/^\t+/, "") : line) === word) return end;
        // an unquoted delimiter expands the body: substitutions run commands, "\" joins lines
        if (!quoted && (/`|\$[({[]/.test(line) || line.endsWith("\\"))) return -1;
        at = end + 1;
    }
    return -1;
}

// Does every command of the call only handle data? Then no heredoc body can be run as a command.
function onlyData(commands) {
    const usesGit = commands.some((words) => words[0] === "git");
    return commands.every((words) => {
        const heredoc = words.some((w) => w.includes(HEREDOC_MARK));
        if (words[0] !== "git")
            return DATA_PROGRAMS.has(words[0])
                ? !(usesGit && heredoc)
                : usesGit && !heredoc && RUNNERS.has(words[0]);
        let i = 1;
        while (words[i] === "-C") i += 2;
        return (heredoc ? MESSAGE_SUBS : GIT_SUBS).has(words[i]);
    });
}

// The command without the text of its heredocs, also in -m "$(cat <<'EOF' … EOF)"; unchanged when in doubt.
function withoutHeredocText(command) {
    if (!command.includes("<<")) return command;
    const OPENER =
        /<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))(?=[ \t\n;&|<>]|$)/y;
    const QUOTED_CAT = /"\$\(cat <<[ \t]*'([A-Za-z_]\w*)'\n/y;
    const pending = [];
    let out = "";
    for (let i = 0; i < command.length; ) {
        const c = command[i];
        QUOTED_CAT.lastIndex = i;
        OPENER.lastIndex = i;
        const cat = c === '"' ? QUOTED_CAT.exec(command) : null;
        if (cat) {
            if (pending.length) return command;
            const end = heredocEnd(command, QUOTED_CAT.lastIndex, { word: cat[1], quoted: true });
            const close = end < 0 ? null : /^\n[ \t\n]*\)"/.exec(command.slice(end));
            if (!close) return command;
            out += HEREDOC_MARK;
            i = end + close[0].length;
        } else if (c === '"' || c === "'") {
            const close = command.indexOf(c, i + 1);
            const part = command.slice(i, close + 1);
            // no nested quotes or escapes; a body starts at the first line break outside quotes only
            if (close < 0 || (c === '"' && /[\\`]|\$[({[]/.test(part))) return command;
            if (c === "'" && /[\\`]/.test(part)) return command;
            if (pending.length && part.includes("\n")) return command;
            if (command[i - 1] === "@") return command; // PowerShell here-string
            out += part;
            i = close + 1;
        } else if (c === "<" && command[i + 1] === "<") {
            const open = OPENER.exec(command);
            if (!open) return command;
            const word = open[2] ?? open[3] ?? open[4];
            pending.push({ word, dash: open[1] === "-", quoted: open[4] === undefined });
            out += ` ${HEREDOC_MARK} `;
            i = OPENER.lastIndex;
        } else if (c === "\n" && pending.length) {
            let end = i;
            for (const heredoc of pending.splice(0)) {
                end = heredocEnd(command, end + 1, heredoc);
                if (end < 0) return command;
            }
            out += "\n";
            i = end + 1;
        } else {
            // escapes, comments, brackets, variables as program, stop-parsing, PowerShell's typographic quotes
            if (/[\\`#(){}[\]\0\u2018-\u201f]/.test(c) || command.startsWith("--%", i))
                return command;
            out += c;
            i++;
        }
    }
    return !pending.length && onlyData(simpleCommands(out)) ? out : command;
}

// git global options that take the next word as value (git -C <dir>, git -c <key=value> …).
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
// git branch options that list, delete or change something else: such a call creates no branch.
const BRANCH_OTHER =
    /^(-[dDarlvu]+|--(delete|all|remotes|list|verbose|show-current|contains|no-contains|merged|no-merged|points-at|sort|format|column|no-column|set-upstream-to|unset-upstream|edit-description|abbrev|no-abbrev|omit-empty|ignore-case)(=.*)?|-vv)$/;
// git branch options whose value is the next word (in a listing or upstream call).
const BRANCH_VALUED = new Set([
    "-u",
    "--set-upstream-to",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--sort",
    "--format",
]);

// Short flags without a value that may stand before -b/-c in one group (-qb name): checkout, switch, worktree add.
const FLAGS = "[qftdlmp23]*";

// Value of a short option with the value attached or in the next word (-b name, -bname, -qb name).
// null = not this option.
function shortValue(args, i, letters) {
    const m = new RegExp(`^-${FLAGS}[${letters.join("")}](.*)$`).exec(args[i]);
    if (!m) return null;
    return m[1] ? { name: m[1], next: i } : { name: args[i + 1], next: i + 1 };
}

// Value of a long option (--create name, --create=name). null = not this option.
function longValue(args, i, names) {
    const a = args[i];
    const eq = a.indexOf("=");
    const key = eq < 0 ? a : a.slice(0, eq);
    if (!names.includes(key)) return null;
    return eq < 0 ? { name: args[i + 1], next: i + 1 } : { name: a.slice(eq + 1), next: i };
}

// Names after the given short and long options, up to "--".
function optionTargets(args, letters, longs) {
    const names = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--") break;
        const hit = shortValue(args, i, letters) ?? longValue(args, i, longs);
        if (!hit) continue;
        if (hit.name !== undefined) names.push(hit.name);
        i = hit.next;
    }
    return names;
}

// Arguments that are no options (up to a comment); the next word of an option in valued is its value. The closing
// bracket of a subshell, "(git … --detach)", does not belong to the last word. dashdash = false: "--" ends the list.
function positionals(args, valued, dashdash) {
    const found = { words: [], options: [] };
    for (let i = 0; i < args.length && !args[i].startsWith("#"); i++) {
        const a = i === args.length - 1 ? args[i].replace(/\)+$/, "") : args[i];
        if (a === "--") {
            if (dashdash) found.words.push(...args.slice(i + 1));
            break;
        }
        if (!/^-./.test(a)) {
            if (a) found.words.push(a);
            continue;
        }
        found.options.push(a);
        if (valued.includes(a)) i++;
    }
    return found;
}

// git checkout|switch -t|--track <remote>/<name> without -b/-c: git derives <name> from the start point.
function trackTargets(args) {
    const { words, options } = positionals(args, ["--conflict", "--pathspec-from-file"], false);
    if (!words.length || !options.some((o) => /^-[a-z23]*t|^--track(=|$)/.test(o))) return [];
    const ref = words[0].replace(/^refs\//, "").replace(/^remotes\//, "");
    const slash = ref.indexOf("/");
    return slash < 0 ? [] : [ref.slice(slash + 1)];
}

// git worktree add <path> without commit-ish, -b/-B and --detach: git creates a branch named like the last path segment.
function worktreePathTargets(args) {
    const { words, options } = positionals(args, ["--reason"], true);
    if (words.length !== 1 || options.some((o) => /^-[a-z]*d|^--detach$/.test(o))) return [];
    return [
        words[0]
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .pop(),
    ];
}

// git branch: create (<name> [<start>]), rename or copy (-m|-M|--move|-c|-C|--copy [<old>] <new>); else nothing.
function branchCommandTargets(args) {
    let move = false;
    const positional = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--") {
            positional.push(...args.slice(i + 1));
            break;
        }
        if (/^-[mMcC]$|^--(move|copy)$/.test(a)) move = true;
        else if (BRANCH_VALUED.has(a)) return [];
        else if (BRANCH_OTHER.test(a)) return [];
        else if (a === "-t" || a === "--track" || /^--track=/.test(a)) continue;
        else if (!a.startsWith("-")) positional.push(a);
    }
    if (move) return positional.length ? [positional.at(-1)] : [];
    return positional.length ? [positional[0]] : [];
}

// Branch names a shell command creates or renames to, in order of appearance (used by policy.mjs):
// git checkout -b|-B|--orphan <name>, git switch -c|-C|--create|--force-create|--orphan <name> (also --create=<name>),
// git branch <name> [<start>], git branch -m|-M|--move|-c|-C|--copy [<old>] <new>,
// git worktree add -b|-B <name> <path>, git worktree add <path> (the last path segment is the branch),
// git checkout|switch -t|--track <remote>/<name>; short flags may be grouped (-qb, -qc); also behind git -C <dir> / git -c k=v and in ; && || | chains.
// Listing, deleting and other forms of git branch, and git checkout <existing>, create nothing and return no name.
// Subagent exception (D-57-1): the harness creates worktree-agent-<hash> itself, outside any tool call, so no hook
// sees it. Every worktree-… name created through the shell is checked like any other name (and denied);
// git branch -m worktree-agent-<hash> <new> returns only <new>, so the immediate rename to a conformant name passes.
// Text in quotes and in heredocs that go into a git message or only into a file or the output is not checked.
// Limits: names in variables, git aliases, bash -c "…" / pwsh -Command "…", scripts that call git.
// implicit (optional Set) receives the names git derives itself (worktree path, --track start point), so policy.mjs can
// say how to pass (F-v052s4-6).
export function branchTargets(command, implicit) {
    if (typeof command !== "string" || !command) return [];
    const derived = (list) => {
        for (const name of list) implicit?.add(name);
        return list;
    };
    const names = [];
    const text = command.replace(/\r/g, "");
    // a "\r" can make a terminator line differ from the one the shell sees: then no heredoc is taken out
    for (const words of simpleCommands(text === command ? withoutHeredocText(text) : text)) {
        let i = 0;
        // Program: first word after sudo/command/env assignments/call operators and opening brackets.
        while (i < words.length && /^(sudo|command|env|\.|\{|\(+|\w+=.*)$/.test(words[i])) i++;
        if (i >= words.length) continue;
        const program = words[i].replace(/^[({]+/, "");
        if (!/^git(\.exe)?$/i.test(program.split(/[\\/]/).pop())) continue;
        i++;
        while (i < words.length && words[i].startsWith("-")) {
            if (GIT_VALUED.has(words[i])) i++;
            i++;
        }
        const sub = words[i];
        const args = words.slice(i + 1);
        if (sub === "checkout" || sub === "switch") {
            const created =
                sub === "checkout"
                    ? optionTargets(args, ["b", "B"], ["--orphan"])
                    : optionTargets(args, ["c", "C"], ["--create", "--force-create", "--orphan"]);
            names.push(...(created.length ? created : derived(trackTargets(args))));
        } else if (sub === "branch") names.push(...branchCommandTargets(args));
        else if (sub === "worktree" && args[0] === "add") {
            const created = optionTargets(args.slice(1), ["b", "B"], []);
            names.push(...(created.length ? created : derived(worktreePathTargets(args.slice(1)))));
        }
    }
    return names.filter((n) => typeof n === "string" && n !== "");
}
