// Write guard for the user's global configuration (~/.claude, %APPDATA%). No side effects on import
// (only node:fs, node:os, node:path; reads no team configuration, installs no process handlers),
// so that policy.mjs can check ordinary write calls before lib.mjs loads team.config.json and roles.json.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const WRITE_TOOLS = ["Write", "Edit", "NotebookEdit", "Bash", "PowerShell"];
const WIN = process.platform === "win32";

// Fail closed: Claude Code treats exit 2 as a block.
export function fail(message) {
    process.stderr.write(`Team hook: ${message}
`);
    process.exit(2);
}

export function deny(reason) {
    process.stdout.write(
        JSON.stringify({
            hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: reason,
            },
        }),
    );
    process.exit(0);
}

// Strict hook input: unreadable or empty input and anything but a JSON object blocks (fail).
export function readHookInput() {
    let input;
    try {
        input = JSON.parse(fs.readFileSync(0, "utf8") || "");
    } catch (e) {
        fail(`The hook input on stdin is not readable or not valid JSON (${e.message}).`);
    }
    if (input === null || typeof input !== "object" || Array.isArray(input))
        fail("The hook input on stdin is not a JSON object.");
    return input;
}

// Roots of the user's global configuration: <home>/.claude and (if set) %APPDATA%.
// Absolute and normalized (path.resolve). os.homedir() follows HOME or USERPROFILE, tests can redirect it.
export function userConfigRoots() {
    const roots = [path.resolve(os.homedir(), ".claude")];
    if (process.env.APPDATA) roots.push(path.resolve(process.env.APPDATA));
    return roots;
}

// Work data of the harness in <home>/.claude, not configuration (D-79): projects/<one segment>/memory/** and plans/**.
// Applies only to <home>/.claude, not to %APPDATA%. The path is already normalized (path.resolve, norm).
function isWorkData(target) {
    const claude = norm(path.resolve(os.homedir(), ".claude"));
    if (!target.startsWith(claude + "/")) return false;
    return /^(projects\/[^/]+\/memory|plans)(\/|$)/.test(target.slice(claude.length + 1));
}

// Resolve a path (already with forward slashes) and make it comparable; resolves "..".
function resolved(p, cwd) {
    return norm(path.resolve(cwd || process.cwd(), fromMsys(p)));
}

// Make a path comparable: forward slashes, no trailing slash, case-insensitive on Windows.
function norm(p) {
    const n = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return WIN ? n.toLowerCase() : n;
}

// Git Bash spelling /c/Users/… is C:/Users/… on Windows
function fromMsys(p) {
    return WIN ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:") : p;
}

// Reason (text) or null: does this tool call write into the user's global configuration?
export function userConfigWrite(tool, args, cwd) {
    if (!WRITE_TOOLS.includes(tool)) return null;
    const roots = userConfigRoots();
    if (tool === "Bash" || tool === "PowerShell") {
        const command = args?.command;
        if (typeof command !== "string" || !command) return null;
        // Both readings of "\" count (T-98): path separator (PowerShell, Windows) and shell escape (Bash).
        // The plain reading first: it is cheap and decides most denies (F-v052s9-3).
        const write = shellConfigWrite(command, roots);
        if (write) return write;
        const escaped = expandBraces(evaluateEscapes(command));
        if (escaped === null)
            return "brace expansion over its limit in a command that can name the configuration";
        return escaped === command ? null : shellConfigWrite(escaped, roots);
    }
    const file = tool === "NotebookEdit" ? args?.notebook_path : args?.file_path;
    if (typeof file !== "string" || !file) return null;
    const expanded = /^~(?=[/\\]|$)/.test(file) ? os.homedir() + file.slice(1) : file;
    const target = resolved(expanded, cwd); // resolves "..", only then root and exception count
    const hit =
        roots.map(norm).some((r) => target === r || target.startsWith(r + "/")) &&
        !isWorkData(target);
    return hit ? `writing to ${file}` : null;
}

// Bash quoting evaluated in a form that survives "\" → "/" (T-98, F-v052s1-1, F-v052s7-1). Outside quotes: a letter,
// digit, "_", "-", "/" or dot as it is, a line continuation (\<newline>) removed, any other character in quotes
// (a\ b); "\\" and a backslash before "~" are left as they are. Inside double quotes (also $"…") only the line
// continuation is removed. ANSI-C quoting $'…' is decoded up to its first NUL (bash cuts there) and put in single
// quotes. Single quotes stay as they are. Line continuations outside quotes go first, in one left-to-right pass that
// also joins "$", continuations and the quote after them, so "$\<newline>'…'" at any depth is read as $'…'
// (F-v052s9-2, F-v052s10-2).
const QUOTED = `\\$?"(?:[^"\\\\]|\\\\[\\s\\S])*"?|\\$'(?:[^'\\\\]|\\\\[\\s\\S])*'?|'[^']*'?`;
function evaluateEscapes(command) {
    const CONTINUATION =
        /\$(?:\\\n)*(?:'(?:[^'\\]|\\[\s\S])*'?|"(?:[^"\\]|\\[\s\S])*"?)|'[^']*'?|"(?:[^"\\]|\\[\s\S])*"?|\\[\s\S]/g;
    const text = command.replace(CONTINUATION, (m) => {
        if (m === "\\\n") return "";
        return m.startsWith("$") ? m.replace(/^\$(?:\\\n)*/, "$") : m;
    });
    const ESCAPE = new RegExp(`${QUOTED}|\\\\\\\\|\\\\([^~])`, "g");
    return text.replace(ESCAPE, (m, c) => {
        if (m.startsWith("$'")) {
            const value = ansiC(m.slice(2).replace(/'$/, "")).split("\0")[0];
            return `'${value.replace(/'/g, `'"'"'`)}'`;
        }
        if (/^\$?"/.test(m))
            return m.replace(/^\$/, "").replace(/\\([\s\S])/g, (e, x) => (x === "\n" ? "" : e));
        if (c === undefined) return m;
        if (c === "\n") return "";
        if (/^[\w./-]$/.test(c)) return c;
        return c === '"' ? `'"'` : `"${c}"`;
    });
}

// Body of $'…' as bash reads it: \xHH, \uHHHH, \UHHHHHHHH, octal \NNN, \cX and the letter escapes; an unknown escape
// keeps its backslash.
function ansiC(body) {
    const LETTERS = {
        a: "\x07",
        b: "\b",
        e: "\x1b",
        E: "\x1b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
        v: "\v",
    };
    const ESC = /\\(?:([xuU])([0-9a-fA-F]+)|([0-7]{1,3})|c([\s\S])|([\s\S]))/g;
    return body.replace(ESC, (m, kind, hex, oct, ctl, ch) => {
        if (kind) {
            const digits = hex.slice(0, { x: 2, u: 4, U: 8 }[kind]);
            const code = parseInt(digits, 16);
            return (code <= 0x10ffff ? String.fromCodePoint(code) : m) + hex.slice(digits.length);
        }
        if (oct) return String.fromCharCode(parseInt(oct, 8) & 0xff);
        if (ctl) return String.fromCharCode(ctl.charCodeAt(0) & 0x1f);
        if (ch in LETTERS) return LETTERS[ch];
        return /^['"?\\]$/.test(ch) ? ch : m;
    });
}

// Brace expansion as bash does it before tilde expansion: every shell word with an unquoted {a,b} or {x..y} becomes
// its expansions, separated by spaces ({a,{b,c}} nested, ${…} untouched). Bounded (F-v052s9-3): a word longer than
// MAX_WORD, with more than MAX_BRACE expansions or beyond MAX_TEXT expanded characters stays unexpanded. Fail closed
// (F-v052s9-1, F-v052s10-1): if that happens outside a heredoc body or in a body a shell runs (bash <<EOF), and the
// whole command can name a configuration location (namesConfig), the result is null, which userConfigWrite denies.
// Bodies read by other programs are data (JSON, minified JS): expanded too, but never denied for size.
const MAX_BRACE = 256;
const MAX_WORD = 8192;
const MAX_TEXT = 1 << 22;
function expandBraces(text) {
    if (!text.includes("{")) return text;
    const WORD = /(?:"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?|[^\s"'<>;|&])+/g;
    let budget = MAX_TEXT;
    let limited = false;
    const expand = (counts) => (word) => {
        if (!word.includes("{")) return word;
        const out = word.length <= MAX_WORD && budget > 0 ? braceWords(word) : null;
        if (!out) {
            if (counts) limited = true;
            return word;
        }
        const joined = out.join(" ");
        budget -= joined.length;
        return joined;
    };
    const parts = heredocParts(text).map(([part, data]) => part.replace(WORD, expand(!data)));
    return limited && namesConfig(text) ? null : parts.join("");
}

// Can the command name a configuration location? A home or variable spelling (~, $HOME, $env:USERPROFILE, %APPDATA% …),
// the home path in either spelling, or a fragment of .claude, .codex or AppData, read with braces, commas and quotes
// removed (.cla{u,v}de → .clauvde).
function namesConfig(text) {
    const t = text
        .replace(/[{}"',]/g, "")
        .replace(/\\/g, "/")
        .toLowerCase();
    if (
        /~|\$\{?(?:env:)?(?:home|userprofile|appdata)|%(?:userprofile|appdata)%|\.cl|\.co|appd/.test(
            t,
        )
    )
        return true;
    const home = os.homedir().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    return [home, home.replace(/^([a-z]):/, "/$1")].some((h) => t.includes(h));
}

// Programs that run a heredoc body as shell commands (after sudo, env and the like).
const SHELLS = /^(?:(?:ba|da|k|z|c|tc|fi)?sh|source|\.|eval|xargs|pwsh|powershell)$/;
const PREFIXES = /^(?:sudo|command|builtin|env|exec|nohup|time|nice|-\S*|\w+=\S*)$/;
function runsShell(text, at) {
    const head = text.slice(0, at);
    const start = Math.max(...[";", "|", "&", "\n", "(", "`"].map((c) => head.lastIndexOf(c))) + 1;
    const words = head.slice(start).trim().split(/\s+/);
    const program = words.find((w) => w && !PREFIXES.test(w)) ?? "";
    return SHELLS.test(program.replace(/^.*[/\\]/, "").replace(/\.exe$/i, ""));
}

// The text in pieces [text, isDataBody]. A body starts after the line of its "<<" or "<<-" operator (outside quotes)
// and ends at the line equal to the unquoted delimiter word; without that line nothing counts as a body. A body that a
// shell runs (runsShell) is not data.
function heredocParts(text) {
    const TOKEN =
        /"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?|\\[\s\S]|<<<|<<(-?)[ \t]*((?:"[^"\n]*"|'[^'\n]*'|\\.|[^\s<>;|&()"'\\])+)|\n/g;
    const parts = [];
    const pending = [];
    let from = 0;
    let m;
    while ((m = TOKEN.exec(text))) {
        if (m[2])
            pending.push({
                tabs: m[1] === "-",
                word: m[2].replace(/["'\\]/g, ""),
                shell: runsShell(text, m.index),
            });
        if (m[0] !== "\n" || !pending.length) continue;
        let at = m.index + 1;
        const start = at;
        const data = !pending.some((p) => p.shell);
        while (pending.length) {
            const { tabs, word } = pending.shift();
            let end = -1;
            for (let line = at; line <= text.length; ) {
                const stop = text.indexOf("\n", line);
                const next = stop < 0 ? text.length : stop;
                const content = text.slice(line, next);
                if ((tabs ? content.replace(/^\t+/, "") : content) === word) {
                    end = stop < 0 ? text.length : stop + 1;
                    break;
                }
                if (stop < 0) break;
                line = stop + 1;
            }
            if (end < 0) return [[text, false]];
            at = end;
        }
        parts.push([text.slice(from, start), false], [text.slice(start, at), data]);
        from = at;
        TOKEN.lastIndex = at;
    }
    parts.push([text.slice(from), false]);
    return parts;
}

// The expansions of one word, or null when there are more than MAX_BRACE. Matching braces and top-level commas are
// found in one pass with a stack; every expansion step then works on known positions.
function braceWords(word) {
    const close = new Map();
    const commas = new Map();
    const stack = [];
    let quote = null;
    for (let i = 0; i < word.length; i++) {
        const ch = word[i];
        if (quote) {
            if (ch === "\\" && quote === '"') i++;
            else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "\\") i++;
        else if (ch === "{") stack.push({ at: i, param: word[i - 1] === "$" });
        else if (ch === "}" && stack.length) close.set(stack.pop().at, i);
        else if (ch === "," && stack.length && !stack.at(-1).param) {
            const open = stack.at(-1).at;
            if (!commas.has(open)) commas.set(open, []);
            commas.get(open).push(i);
        }
    }
    // Expansions of word[from, to): concatenation of literal runs and groups, cut off above MAX_BRACE.
    const range = (from, to) => {
        let list = [""];
        let literal = from;
        for (let i = from; i < to; i++) {
            const end = close.get(i);
            if (end === undefined || end >= to || word[i - 1] === "$") continue;
            const cuts = commas.get(i);
            let alternatives;
            if (cuts) {
                alternatives = [];
                const bounds = [i, ...cuts, end];
                for (let k = 0; k + 1 < bounds.length; k++) {
                    const sub = range(bounds[k] + 1, bounds[k + 1]);
                    if (!sub) return null;
                    alternatives.push(...sub);
                    if (alternatives.length > MAX_BRACE) return null;
                }
            } else alternatives = end - i < 48 ? sequence(word.slice(i + 1, end)) : null;
            if (!alternatives) continue;
            if (list.length * alternatives.length > MAX_BRACE) return null;
            const run = word.slice(literal, i);
            list = list.flatMap((p) => alternatives.map((a) => p + run + a));
            literal = end + 1;
            i = end;
        }
        const run = word.slice(literal, to);
        return list.map((p) => p + run);
    };
    return range(0, word.length);
}

// {1..5}, {a..e}, {10..1..3}: the elements as strings, or null if the text is no sequence.
function sequence(inner) {
    const m = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.(-?\d+))?$/.exec(inner);
    if (!m || /\d/.test(m[1]) !== /\d/.test(m[2])) return null;
    const numeric = /\d/.test(m[1]);
    const from = numeric ? Number(m[1]) : m[1].charCodeAt(0);
    const to = numeric ? Number(m[2]) : m[2].charCodeAt(0);
    const step = Math.abs(Number(m[3] ?? 1)) || 1;
    const list = [];
    for (
        let v = from;
        (from <= to ? v <= to : v >= to) && list.length <= MAX_BRACE;
        v += from <= to ? step : -step
    )
        list.push(numeric ? String(v) : String.fromCharCode(v));
    return list;
}

// Heuristic for shell commands, deliberately without a full parser. It detects targets in the config roots of:
// redirection (> >> 1> 2>), tee, cp, mv, Copy-Item, Move-Item, Set-Content,
// Add-Content, Out-File, New-Item (plus mkdir, touch); deleting with rm, del, erase, rmdir, rd, unlink, Remove-Item, ri
// (every argument, also -Path:<target>); sed -i, -i<suffix>, --in-place (every argument; a script that names a config
// root is denied too, a safe false positive; sed without -i only reads). Targets and arguments are read as shell words:
// adjacent quoted and unquoted parts form one word ("$HOME/.claude/plans"/../x), quotes are removed afterwards and ".."
// is resolved before the exception check (F-81-1).
// Spellings of the roots: ~, $HOME, ${HOME}, $env:USERPROFILE, $env:APPDATA, %APPDATA%, %USERPROFILE%, absolute
// (both slashes, case-insensitive on Windows, also /c/Users/…). Reading (cat, Get-Content, ls) stays allowed.
// Exceptions (D-79): projects/<project>/memory/** and plans/** in <Home>/.claude, checked on the resolved path
// (~/.claude/plans/../settings.json stays denied).
// The escaped reading (evaluateEscapes, expandBraces) adds bash quoting, $'…' and brace expansion; a deny needs one reading.
// Limits: paths in own variables, cd + relative path, scripts (python -c, node -e), xargs, symlinks/junctions,
// 8.3 short names, program with path (/usr/bin/cp), ; | & inside strings, globs (~/.cl?ude), command substitution.
function shellConfigWrite(command, roots) {
    if (typeof command !== "string" || !command) return null;
    const home = os.homedir();
    const sub = [
        [/(^|[\s"'=:(>|])~(?=[/\\]|$|[\s"';|&)])/g, (m, pre) => pre + home],
        [/\$\{?(?:env:)?(?:HOME|USERPROFILE)\}?|%USERPROFILE%/gi, () => home],
    ];
    if (process.env.APPDATA)
        sub.push([/\$\{?(?:env:)?APPDATA\}?|%APPDATA%/gi, () => process.env.APPDATA]);
    let text = command.replace(/\r/g, "");
    for (const [re, to] of sub) text = text.replace(re, to);
    text = norm(text);
    // Shell word: quoted parts ("…", '…', unterminated up to the end) and unquoted characters without a gap.
    const WORD = `(?:"[^"]*"?|'[^']*'?|[^\\s"'<>;|&])+`;
    const unquote = (w) => w.replace(/"([^"]*)"?|'([^']*)'?/g, (m, d, q) => d ?? q);
    const forms = roots.map(norm).flatMap((r) => [r, WIN ? r.replace(/^([a-z]):/, "/$1") : r]);
    const alt = [...new Set(forms)].map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const ROOT = `(?:${alt})(?![\\w.-])`;
    const isRoot = (t) => new RegExp(ROOT).test(t);
    if (!isRoot(text.replace(/["']/g, ""))) return null; // fast exit: no config path in the command

    // Does the word hit the config roots and, resolved, lie outside an exception (memory, plans)?
    const hits = (t) => {
        const m = new RegExp(ROOT).exec(t);
        if (!m) return false;
        return !isWorkData(resolved(t.slice(m.index).replace(/[;|&)"']+$/, "")));
    };

    // The target is one shell word (T-81, F-81-1): quoted parts may contain spaces, adjacent parts belong to it.
    for (const redirect of text.matchAll(new RegExp(`>\\|?\\s*(${WORD})`, "g"))) {
        if (hits(unquote(redirect[1]))) return `redirection "${redirect[0]}"`;
    }

    const WRITE_ALL = /^(tee|set-content|add-content|out-file|new-item|mkdir|md|touch|ni|sc|ac)$/;
    const WRITE_DEST = /^(cp|copy|copy-item|cpi|mv|move|move-item|mi)$/;
    const DELETE = /^(rm|del|erase|rmdir|rd|unlink|remove-item|ri)$/;
    // sed edits in place with -i, -i<suffix>, a short option group containing i (-ni) or --in-place[=<suffix>].
    const inPlace = (a) => /^-[a-z]*i/i.test(a) || /^--in-place(=|$)/.test(a);
    for (const segment of text.split(/[;|&\n]+/)) {
        const tokens = (segment.match(new RegExp(WORD, "g")) ?? []).map(unquote);
        // program = first word of the sub-command (after sudo, call operator or opening bracket)
        while (tokens.length && /^(sudo|command|\{|\(|\.)$/.test(tokens[0])) tokens.shift();
        if (tokens.length) tokens[0] = tokens[0].replace(/^[{(]+/, "");
        const verb = (tokens[0] ?? "").toLowerCase();
        const rest = tokens.slice(1);
        if (WRITE_ALL.test(verb)) {
            const t = rest.find(hits);
            if (t) return `${tokens[0]} ${t}`;
        } else if (DELETE.test(verb) || (verb === "sed" && rest.some(inPlace))) {
            // Every argument counts (T-79); hits finds the root mid-word, so -Path:<target> counts with its value
            // (F-79-1). A sed script that names a config root is denied too (safe false positive).
            const t = rest.find(hits);
            if (t) return `${tokens[0]} ${t}`;
        } else if (WRITE_DEST.test(verb)) {
            // Target: last positional argument, -t/--target-directory/-Destination. For mv/Move-Item the source counts too (it disappears).
            const positional = rest.filter((t) => !/^-/.test(t));
            const named = rest.findIndex((t) =>
                /^(-t|--target-directory|-destination|-dest)$/i.test(t),
            );
            const dest = named >= 0 ? rest[named + 1] : positional.at(-1);
            const moves = /^(mv|move|move-item|mi)$/.test(verb);
            const t = hits(dest ?? "") ? dest : moves ? positional.find(hits) : null;
            if (t) return `${tokens[0]} … ${t}`;
        }
    }
    return null;
}
