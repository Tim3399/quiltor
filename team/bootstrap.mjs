#!/usr/bin/env node
// Team setup with empty chats: the user creates normal chats and sends the same prompt into each
// (see team/TEAM-BEITRETEN.txt). Each chat calls "claim", gets the next free role and sets
// itself up.
//
//   node team/bootstrap.mjs claim       next free role for this chat (start instructions on stdout)
//   node team/bootstrap.mjs claim --role <role> | --title "<title>"
//                                       a named role (lowest free slot up to its maximum) or exactly one title (T-168)
//   node team/bootstrap.mjs prompt --title "<title>" | --role <role>
//                                       prints the join prompt of a sub-chat or card, writes nothing (T-169)
//   node team/bootstrap.mjs release --title "<title>"
//                                       gives a claimed slot above the pool back (T-168), or the pool slot of
//                                       an archived worker chat (T-176 P7)
//   node team/bootstrap.mjs prune [--dry-run]
//                                       removes the registry entries without a role that are older than 7 days
//                                       (T-213); only the Orchestrator chat or the user's own shell runs it
//   node team/bootstrap.mjs plan        missing roles in start order (JSON); registered chats whose role is
//                                       gone are listed on stderr (T-147)
//   node team/bootstrap.mjs deeplink    fallback: open missing chats by link (one click per chat)
//   node team/bootstrap.mjs lock <name> --take [--token <t>] | --free --token <t> | --free --force | --show;  lock --show
//                                       one owner at a time for a shared resource (T-188), names from "locks";
//                                       the take prints the token that frees it (D-243)

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    config,
    roles,
    loadRegistry,
    readRegistry,
    saveRegistry,
    withRegistryLock,
    projectTitle,
    releaseTitle,
    titleKey,
    entryKey,
    KB,
    PROJECT,
    REGISTRY,
} from "./hooks/lib.mjs";
import { mainCheckoutDir } from "./hooks/kb-root.mjs";
import {
    IMPLEMENTER_LEAD,
    NUMBERED,
    POOL_LIMITS,
    claimFileName,
    claimMax,
    leadOf,
    leadsOf,
    matchTitle,
    poolFile as workerPoolFile,
    poolOfChat,
    ruleOfTitle,
    slotName,
    titleOfSlot,
    titlesOfChat,
    workStateDir,
} from "./hooks/pools.mjs";
import { initialWorkState, workStateFile } from "./hooks/work-state.mjs";
import { LOCK_NAME, LOCK_NAME_RULE, locksOf } from "./sync-rules.mjs";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const START_DIR = path.join(KB, "team", "start");
const [command, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const names = rest.filter((a) => !a.startsWith("--")).map((a) => titleKey(a));
const WAIT_MINUTES = Number(rest.find((a) => a.startsWith("--minutes="))?.split("=")[1] ?? 15);

// Registered titles as comparison keys (T-155: "Dev 3" and "Dev 3 - <project>" are one title)
const registered = () =>
    new Set(
        Object.values(loadRegistry())
            .filter((e) => e.title)
            .map((e) => entryKey(e)),
    );

// All chats that should exist, in start order: Orchestrator, external (pooled roles first), internal, dev slots.
// Every chat entry expands to its slot titles (pools.mjs); "entry" keeps the roles.json entry for the title rules.
function allChats() {
    // Dev slots (title with {n}) come after every core role.
    // Inside the external block, roles with a pool setting (Critic) come before the others (Advisor).
    const order = (c) =>
        c.main
            ? 0
            : c.external
              ? POOL_LIMITS[c.role]
                  ? 1
                  : 1.5
              : ruleOfTitle(c.title) === NUMBERED
                ? 3
                : 2;
    return [...roles.chats]
        .sort((a, b) => order(a) - order(b))
        .flatMap((chat) =>
            titlesOfChat(chat, roles).map(({ title, slot }) => ({
                ...chat,
                title,
                slot,
                entry: chat,
            })),
        );
}

function missing({ intern = false, withMain = true } = {}) {
    const taken = registered();
    return allChats().filter((c) => {
        if (taken.has(titleKey(c.title))) return false;
        if (!withMain && c.main) return false;
        if (intern && (c.main || c.external)) return false;
        if (names.length && !names.includes(titleKey(c.title)) && !names.includes(c.role))
            return false;
        return true;
    });
}

const byTitle = (title) => allChats().find((c) => titleKey(c.title) === titleKey(title));
// Claim file name of a slot (I-2, shared with lib.mjs claimHost): "Dev 7" → dev-7.json
const claimName = (c) => claimFileName(c.title);
const fwd = (p) => p.split(path.sep).join("/");

// One slot of a roles.json chat entry, in the form allChats gives (also above the pool, T-168)
const slotChat = (entry, slot) => ({ ...entry, title: titleOfSlot(entry, slot), slot, entry });

// Claim maximum of an entry: its "max" field (department workers, T-147), else the role default
const maxOf = (entry) => (Number.isInteger(entry.max) ? entry.max : claimMax(entry.role));

// Options of claim (T-168, I-5): --role <role>, --role=<role>, --title <title>, --title=<title>; at most one of
// them. Returns { role, title } (null when not given) or { error } for anything else.
export function parseClaimArgs(argv) {
    const out = { role: null, title: null };
    const seen = new Set();
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const m = arg.match(/^--(role|title)(?:=(.*))?$/s);
        if (!m) {
            if (arg.startsWith("-")) return { error: `Unknown option "${arg}".` };
            return { error: `Unexpected argument "${arg}".` };
        }
        const key = m[1];
        let value = m[2];
        if (value === undefined) {
            value = argv[i + 1];
            if (value === undefined || value.startsWith("--"))
                return { error: `--${key} needs a value.` };
            i++;
        }
        value = value.trim();
        if (!value) return { error: `--${key} needs a value.` };
        if (seen.has(key)) return { error: `--${key} is given twice.` };
        seen.add(key);
        out[key] = value;
    }
    if (out.role && out.title) return { error: "Use either --role or --title, not both." };
    return out;
}

// The slots a named claim may take, in order, or { error }: --role all slots 1 … claim maximum (pool slots first),
// --title exactly the matching slot (with or without " - <project>").
function wantedChats({ role, title }) {
    if (role) {
        const entry = roles.chats.find((c) => c.role === role);
        if (!entry)
            return {
                error: `Unknown role "${role}". Roles: ${roles.chats.map((c) => c.role).join(", ")}.`,
            };
        const max = Math.max(maxOf(entry), poolOfChat(entry, roles));
        return { chats: Array.from({ length: max }, (_, i) => slotChat(entry, i + 1)), max };
    }
    const m = matchTitle(roles, title, { project: PROJECT, upToMax: true });
    if (!m)
        return {
            error: `"${title}" matches no slot of this project (or lies above the maximum of its role).`,
        };
    return { chats: [slotChat(m.chat, m.slot)], max: maxOf(m.chat) };
}

// 3b (T-168): an entry without a role whose title lies above the pool blocks no title
function roleLessAbovePool(e) {
    if (e?.role) return false;
    const m =
        matchTitle(roles, e?.title, { project: PROJECT, upToMax: true }) ??
        matchTitle(roles, e?.title, { project: PROJECT });
    return !!m && !m.inPool;
}
const worktreeName = (c) => slotName(c.entry, c.slot);
// Folder of a role worktree: always below the main checkout, also when claim runs elsewhere (D-60).
const worktreeDir = (c) =>
    path.join(mainCheckoutDir(REPO), ".claude", "worktrees", worktreeName(c));

// Path comparison for the project check: realpath (if it exists), "/" instead of "\\", no trailing separator,
// case-insensitive on win32.
function normalizeDir(p) {
    let abs = path.resolve(p);
    try {
        abs = fs.realpathSync.native(abs);
    } catch {
        // does not exist: the resolved path is enough
    }
    abs = abs.split(path.sep).join("/").replace(/\/+$/, "");
    return process.platform === "win32" ? abs.toLowerCase() : abs;
}

// claim runs only in this project (D-77, D-78). Project folder of the chat: CLAUDE_PROJECT_DIR (set only in hooks),
// else the cwd from its own registry entry (written by the SessionStart hook); read only. Returns the error text or null.
function projectError() {
    let dir = process.env.CLAUDE_PROJECT_DIR;
    let source = "CLAUDE_PROJECT_DIR";
    if (!dir) {
        source = "the registry entry of this chat";
        const { reg, broken } = readRegistry();
        if (broken) {
            console.error(
                `The team registry ${REGISTRY} is broken (${broken}) and stays unchanged. Nothing was changed. The user must repair it.`,
            );
            process.exit(2);
        }
        const host = process.env.CLAUDE_CODE_HOST_SESSION_ID;
        const cwd = host ? reg[host]?.cwd : null;
        dir = typeof cwd === "string" ? cwd : "";
    }
    if (dir && normalizeDir(dir) === normalizeDir(REPO)) return null;
    return `This chat does not run in this project: ${source} is ${dir ? `"${dir}"` : "missing"}, expected is the project ${REPO}. Nothing was written. The user must create the chat in the project ${REPO}.`;
}

function startPrompt(c) {
    const state = workStateOf(c);
    const steps = [
        `Name this chat: set_session_title with session_id "self" and title "${projectTitle(c.title)}".`,
        `Never write styles, agents or settings outside this project, in particular not to ~/.claude or %APPDATA%. If set_session_output_style does not find the style, stop and tell the user.`,
        `Set your role style: set_session_output_style with session_id "self" and style "${c.style}".`,
    ];
    if (c.worktree)
        steps.push(
            `Switch into your own worktree: EnterWorktree with path "${fwd(worktreeDir(c))}". You always work there from now on.`,
        );
    steps.push(
        `Your work state is ${state}. Create it if it is missing, with the content "${workStateText(c).trim().replace(/\n+/g, " · ")}".`,
    );
    if (c.main) {
        steps.push(
            'Check with get_session (session_id "self") whether you run on Opus. If not, tell the user to choose Opus in the model menu of this chat.',
        );
    } else {
        steps.push(
            `Report to the Orchestrator with the message "${projectTitle(c.title)} ready". Its session ID is in ${fwd(KB)}/team/registry.json (entry with title "${projectTitle("Orchestrator")}" or "Orchestrator"). Send with SendMessage to this ID, with send_message if that fails. If no Orchestrator is registered yet, skip this step. The Orchestrator then finds you in the registry.`,
        );
    }
    return [
        `Team setup: this chat becomes "${c.title}" (role ${c.role}). Set yourself up now, without asking back:`,
        ...steps.map((s, i) => `${i + 1}. ${s}`),
        c.main
            ? "Then end this turn. Your role applies from your next answer on."
            : "Then do nothing else and wait for assignments. Your role applies from your next answer on. The Orchestrator sets your model.",
    ].join("\n");
}

// Timeout for the git calls of claim, like every tool spawn of agent-team (T-75): AGENT_TEAM_SPAWN_TIMEOUT_MS
// (positive integer) overrides the default of 120000 ms.
function spawnTimeoutMs() {
    const raw = process.env.AGENT_TEAM_SPAWN_TIMEOUT_MS?.trim();
    return raw && /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : 120000;
}

// git in the main checkout. Returns null or the error text (with "timed out after <n> ms (git)" on a timeout).
function git(main, ...args) {
    const ms = spawnTimeoutMs();
    const r = spawnSync("git", ["-C", main, ...args], { encoding: "utf8", timeout: ms });
    if (r.error?.code === "ETIMEDOUT")
        return `git ${args.join(" ")}: timed out after ${ms} ms (git)`;
    if (r.error) return `git ${args.join(" ")}: ${r.error.message}`;
    if (r.status !== 0)
        return `git ${args.join(" ")}: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`;
    return null;
}

// git output (stdout) or { error } (same timeout and messages as git())
function gitOut(cwd, ...args) {
    const ms = spawnTimeoutMs();
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: ms });
    if (r.error?.code === "ETIMEDOUT")
        return { error: `git ${args.join(" ")}: timed out after ${ms} ms (git)` };
    if (r.error) return { error: `git ${args.join(" ")}: ${r.error.message}` };
    if (r.status !== 0)
        return {
            error: `git ${args.join(" ")}: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`,
        };
    return { out: r.stdout };
}

// Is dir a registered worktree of the main checkout (git worktree list --porcelain)? null when git fails.
function isRegisteredWorktree(main, dir) {
    const r = gitOut(main, "worktree", "list", "--porcelain");
    if (r.error) return null;
    const want = normalizeDir(dir);
    return r.out
        .split(/\r?\n/)
        .filter((l) => l.startsWith("worktree "))
        .some((l) => normalizeDir(l.slice("worktree ".length)) === want);
}

// Creates the role worktree before the chat enters it by path (D-60): EnterWorktree with a name would create the
// forbidden branch worktree-<name>. Resting branch wt/<name>, based on HEAD of the main checkout. An existing
// registered worktree (any branch, also an old worktree-<name>) stays as it is; an existing folder that is not a
// registered worktree is refused (T-168, F-168-1). Returns null or the error text.
function ensureWorktree(c) {
    const main = mainCheckoutDir(REPO);
    const dir = worktreeDir(c);
    if (fs.existsSync(dir)) {
        if (isRegisteredWorktree(main, dir)) return null;
        return `The folder ${fwd(dir)} for "${c.title}" exists but is not a registered git worktree. Remove it by hand (or register it with git worktree add), then claim again.`;
    }
    const branch = `wt/${worktreeName(c)}`;
    const known = git(main, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`) === null;
    const longPathsErr = enableLongPaths(main);
    const err = known
        ? git(main, "worktree", "add", dir, branch)
        : git(main, "worktree", "add", "-b", branch, dir, "HEAD");
    if (err) {
        // A failed add can leave a half-created folder; the next claim would take it for an existing worktree.
        fs.rmSync(dir, { recursive: true, force: true });
        git(main, "worktree", "prune");
    }
    const hint = longPathsErr
        ? ` (long paths: core.longpaths could not be set, this may be the cause: ${longPathsErr})`
        : "";
    return err
        ? `The worktree for "${c.title}" could not be created (${fwd(dir)}, branch ${branch}): ${err}${hint}.`
        : null;
}

// Work state file of a slot: work-state.md, or an existing arbeitsstand.md (0.3.0 projects), in the slot folder
// (critic/critic-2/, dev/dev-3/).
const workStateOf = (c) =>
    workStateFile(fwd(path.join(KB, workStateDir(c.entry, c.slot))), (file) => fs.existsSync(file));

// On Windows a checkout with paths over MAX_PATH fails with "Filename too long" unless core.longpaths is set (T-135).
// Sets it in the local config of the repo only (never --global or --system) and only if it is not already true.
// Returns null or the error text.
function enableLongPaths(main) {
    if (process.platform !== "win32") return null;
    const r = spawnSync("git", ["-C", main, "config", "--local", "--get", "core.longpaths"], {
        encoding: "utf8",
        timeout: spawnTimeoutMs(),
    });
    if (r.stdout?.trim() === "true") return null;
    return git(main, "config", "--local", "core.longpaths", "true");
}

// Initial work state of a role (work-state.mjs); a multi-family lead also gets "Open families: –" (T-147)
const workStateText = (c) => initialWorkState(c.title, { multiFamily: c.multiFamily === true });

// Writes the initial work state of the claimed role if none exists yet. workStatePath keeps an existing
// arbeitsstand.md (0.3.0 projects); a new file is work-state.md.
function ensureWorkState(c) {
    const file = workStateOf(c);
    if (fs.existsSync(file)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, workStateText(c));
}

// The worker roles with their lead, from roles.json (T-147, decision 8). A lead without workers has no pair.
// dev always counts: without an implementer entry its pool stays in implementer/, as before T-147.
function workerPools() {
    const pairs = leadsOf(roles).flatMap((l) =>
        l.manages.map((worker) => ({ lead: l.role, worker })),
    );
    return pairs.some((p) => p.worker === "dev")
        ? pairs
        : [
              ...IMPLEMENTER_LEAD.manages.map((worker) => ({
                  lead: IMPLEMENTER_LEAD.role,
                  worker,
              })),
              ...pairs,
          ];
}
const leadRoleOf = (worker) => workerPools().find((p) => p.worker === worker)?.lead ?? null;
// poolFile of pools.mjs (imported as workerPoolFile) with the separators of this platform, for messages and writes
const poolPath = (lead, worker) => path.normalize(workerPoolFile(KB, lead, worker));
// "dev" → "Dev", "artist" → "Artist": the role title without its slot number
const baseTitle = (role) =>
    roles.chats.find((c) => c.role === role)?.title.replace(/\s*\{n\}/, "") ?? role;

// Create a worker pool if it is missing; if it exists, add the slots missing for the current pool (N-8).
// Existing slots are never rewritten or reordered; without missing slots the file is not touched. After that only
// the lead maintains it. extra: titles of claimed slots above the pool (T-168), added the same way.
// English values and keys (F-69-5, N-8): status free | busy | broken. Pools from before 0.4.0 have frei | belegt |
// defekt and the keys auftrag, seit; policy.mjs reads both status forms, no code reads assignment or since.
function ensurePool({ lead, worker }, extra) {
    const file = poolPath(lead, worker);
    const label = worker === "dev" ? "Dev" : baseTitle(worker);
    const fresh = (title) => ({
        title,
        status: "free",
        assignment: null,
        branch: null,
        since: null,
    });
    // Each title once (F-168-9): a claimed worker inside the pool is in both lists.
    const titles = [
        ...allChats()
            .filter((c) => c.role === worker)
            .map((c) => c.title),
        ...extra,
    ].filter((t, i, all) => all.findIndex((u) => u.toLowerCase() === t.toLowerCase()) === i);
    if (!fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ slots: titles.map(fresh) }, null, 2) + "\n");
        console.error(`${label} pool created: ${file}`);
        return;
    }
    let pool;
    try {
        pool = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        return; // unreadable: the lead repairs it, claim does not touch it
    }
    if (!Array.isArray(pool?.slots)) return;
    const have = new Set(pool.slots.map((s) => String(s?.title).toLowerCase()));
    const add = titles.filter((t) => !have.has(t.toLowerCase())).map(fresh);
    if (!add.length) return;
    pool.slots.push(...add);
    fs.writeFileSync(file, JSON.stringify(pool, null, 2) + "\n");
    console.error(`${label} pool grown: ${add.map((s) => s.title).join(", ")} (${file})`);
}

// One pool per lead and worker role. claimed: the chat this run claimed, if any.
function ensurePools(claimed = null) {
    for (const pair of workerPools())
        ensurePool(pair, claimed?.role === pair.worker ? [claimed.title] : []);
}

// 3b: titles above the pool count as taken only for entries with a role; inside the pool every title counts
const takenTitles = (reg) =>
    new Set(
        Object.values(reg)
            .filter((e) => e.title && !roleLessAbovePool(e))
            .map((e) => entryKey(e)),
    );

const claimDirPath = () => path.join(KB, "team", "claims");

// The claim file of a slot: null without one, else { host, expired } (expired: older than 10 minutes). Read only.
function readClaim(file) {
    if (!fs.existsSync(file)) return null;
    let old = null;
    let mtime = Date.now();
    try {
        mtime = fs.statSync(file).mtimeMs;
        old = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        // unreadable, empty or partial: a foreign claim until its mtime is 10 minutes old
    }
    const at = Date.parse(old?.at);
    return {
        host: old?.host,
        expired: Date.now() - (Number.isNaN(at) ? mtime : at) >= 10 * 60_000,
    };
}

// Why a named claim or prompt gets no slot
const noSlot = (want, named) =>
    want.title
        ? `"${named.chats[0].title}" is taken. Nothing was written.`
        : `All slots of the role ${want.role} are taken (maximum ${named.max}). Nothing was written.`;

const JOIN_COMMAND = "node team/bootstrap.mjs claim";

// Which caller role may release which slot role (F-v060s1-1); every other team role releases nothing.
// Each lead releases the worker roles it manages (T-147, decision 8).
function releaseRights() {
    const rights = new Map([["orchestrator", ["critic", "researcher"]]]);
    for (const { lead, worker } of workerPools())
        rights.set(lead, [...(rights.get(lead) ?? []), worker]);
    return rights;
}
// "the Orchestrator releases critic and researcher slots, the Implementer dev slots"
const rightsText = (rights) =>
    [...rights]
        .map(([role, slots], i) => {
            const name = roles.chats.find((c) => c.role === role)?.title ?? role;
            return `the ${name}${i ? "" : " releases"} ${slots.join(" and ")} slots`;
        })
        .join(", ");

// Join prompt of a sub-chat or card (T-169, I-2): line 1 of the join text with the claim option added.
// Read only. Returns { out } or { error }.
function joinPrompt(want) {
    const { reg, broken } = readRegistry();
    if (broken)
        return {
            error: `The team registry ${REGISTRY} is broken (${broken}). Nothing was written. The user must repair it.`,
        };
    const named = wantedChats(want);
    if (named.error) return { error: `${named.error} Nothing was written.` };
    const taken = takenTitles(reg);
    const free = named.chats.find((c) => {
        if (taken.has(titleKey(c.title))) return false;
        const claim = readClaim(path.join(claimDirPath(), claimName(c)));
        return !claim || claim.expired;
    });
    if (!free) return { error: noSlot(want, named) };
    const file = path.join(REPO, "team", "TEAM-BEITRETEN.txt");
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    } catch (e) {
        return { error: `${fwd(file)} cannot be read (${e.code ?? e.message}).` };
    }
    const line = text.split(/\r?\n/)[0];
    const count = line.split(JOIN_COMMAND).length - 1;
    if (count !== 1)
        return {
            error: `Line 1 of ${fwd(file)} must contain "${JOIN_COMMAND}" exactly once (found ${count}).`,
        };
    // --role stays a role: claim takes the lowest free slot when the chat runs, which can be later (a card)
    const option = want.role ? `--role ${free.role}` : `--title "${free.title}"`;
    return {
        out: [
            line.replace(JOIN_COMMAND, () => `${JOIN_COMMAND} ${option}`),
            "If the script ends with an error, report its output to the user and do nothing else. Never run claim without the given option.",
            "You were started as a sub-chat: do not create other chats.",
        ].join("\n"),
    };
}

// Selection for claim (D-73): runs entirely under the registry lock, so that two chats never remove the same expired
// claim and both get the role. Calls nothing that takes the lock again (registerTitle).
// Returns { out, code }: output and exit code, printed only after the lock is released. For a claimed
// role { chat, claim, code: 0 }: it is set up only after the release, because git can take time (D-60).
// want (T-168): { role, title } of claim --role/--title; without it the next free role inside the pools.
function selectRole(host, want = {}) {
    // A broken registry would look empty: every taken role would be given out again.
    const { reg, broken } = readRegistry();
    if (broken)
        return {
            out: `The team registry ${REGISTRY} is broken (${broken}). No role claimed. The user must repair it.`,
            code: 2,
        };
    const own = reg[host];
    if (own?.role) return { out: `This chat already is "${own.title}". Nothing to do.`, code: 0 };
    const claimDir = claimDirPath();
    const taken = takenTitles(reg);
    const named = want.role || want.title ? wantedChats(want) : null;
    if (named?.error) return { out: `${named.error} Nothing was written.`, code: 2 };
    for (const c of named?.chats ?? allChats()) {
        if (taken.has(titleKey(c.title))) continue;
        // The style of the chosen role must be in the project (D-77), otherwise no claim file.
        const styleFile = path.join(REPO, ".claude", "output-styles", `${c.style}.md`);
        if (!fs.existsSync(styleFile))
            return {
                out: `The role style for "${c.title}" is missing in the project: expected ${styleFile} (project ${REPO}). Nothing was written. The user must run "node team/sync.mjs" in the project.`,
                code: 2,
            };
        const file = path.join(claimDir, claimName(c));
        const old = readClaim(file);
        if (old) {
            if (old.host === host) return { chat: c, claim: file, code: 0 };
            if (!old.expired) continue;
            fs.rmSync(file, { force: true });
        }
        // Atomic (F-v031-3): write a temp file, then hard-link it to the claim name, so a reader never
        // sees an empty or partial claim. Temp files end in .tmp, never .json.
        const tmp = path.join(
            claimDir,
            `${claimName(c).replace(/\.json$/, "")}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
        );
        try {
            fs.mkdirSync(claimDir, { recursive: true });
            fs.writeFileSync(tmp, JSON.stringify({ host, at: new Date().toISOString() }));
            fs.linkSync(tmp, file);
        } catch (e) {
            // EEXIST: a claim from a process outside the lock (older version), so the role is taken.
            if (e?.code === "EEXIST") continue;
            // Anything else (EPERM, ENOTSUP, ENOSPC, EACCES, ...) is a real failure: never report it as "taken".
            return {
                out: `The claim file could not be created (${e?.code ?? e?.message}): ${file} (temp file ${tmp}). No role claimed.`,
                code: 2,
            };
        } finally {
            try {
                fs.rmSync(tmp, { force: true });
            } catch {
                // a leftover .tmp is ignored by every reader of claims/
            }
        }
        return { chat: c, claim: file, code: 0 };
    }
    if (named) return { out: noSlot(want, named), code: 2 };
    return {
        out: "All roles are taken. This chat is not needed and can be archived.",
        code: 0,
    };
}

// A broken registry would look empty: plan and deeplink would report every role as missing. Stop without writing.
function abortIfRegistryBroken() {
    const { broken } = readRegistry();
    if (!broken) return;
    console.error(
        `The team registry ${REGISTRY} is broken (${broken}) and stays unchanged. Nothing was changed. The user must repair it.`,
    );
    process.exit(2);
}

// Registered chats whose role roles.json no longer has (a department switched off, T-147 decision 11). On
// stderr: the stdout of plan stays the JSON list.
function reportGoneRoles() {
    const known = new Set(roles.chats.map((c) => c.role));
    const gone = Object.entries(loadRegistry()).filter(([, e]) => e?.role && !known.has(e.role));
    if (!gone.length) return;
    const list = gone.map(([id, e]) => `"${e.title}" (role ${e.role}, ${id})`).join(", ");
    console.error(
        `Registered chats whose role is gone (not in team/roles.json): ${list}. Switch the department on again, or the user archives these chats.`,
    );
}

// Pool slot of an archived worker chat (T-176 P7, D-224): inside the pool every registered title blocks the slot (3b),
// so every entry with this title loses role, slot and title (kept as releasedTitle). Under the registry lock.
// Returns the ids, or null when the registry is broken (it stays unchanged).
function releasePoolTitle(title) {
    return withRegistryLock(() => {
        const { reg, broken } = readRegistry();
        if (broken) return null;
        const ids = Object.keys(reg).filter(
            (k) => reg[k]?.title && entryKey(reg[k]) === titleKey(title),
        );
        if (!ids.length) return ids;
        const now = new Date().toISOString();
        for (const id of ids)
            reg[id] = {
                ...reg[id],
                role: null,
                slot: null,
                title: null,
                releasedTitle: reg[id].title,
                updatedAt: now,
            };
        saveRegistry(reg);
        return ids;
    });
}

// Entries without a role (T-213, D-289): null, missing or "", with or without a title. Any other value is a role, also
// one roles.json does not know. A chat that has just opened looks the same and its claim needs the entry
// (projectError), so only an entry older than PRUNE_AGE_MS goes, or one without a readable date.
const PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const noValue = (v) => v === null || v === undefined || v === "";

// { remove: [{ id, title, updatedAt }], kept }: kept counts the entries without a role that are too young
function prunable(reg) {
    const now = Date.now();
    const remove = [];
    let kept = 0;
    for (const [id, e] of Object.entries(reg)) {
        if (!noValue(e?.role)) continue;
        const at = typeof e?.updatedAt === "string" ? Date.parse(e.updatedAt) : NaN;
        if (now - at <= PRUNE_AGE_MS) kept++;
        else remove.push({ id, title: e?.title, updatedAt: e?.updatedAt });
    }
    return { remove, kept };
}

// Who may not run prune (F-213s1-2): the caller is identified as in release. Only the Orchestrator chat may; a run
// without the env is the user's own shell. Returns the error text or null.
function pruneRefusal(reg) {
    const host = process.env.CLAUDE_CODE_HOST_SESSION_ID;
    const role = host ? reg[host]?.role : null;
    if (!host || role === "orchestrator") return null;
    const who = noValue(role) ? "has no role" : `has the role ${quoted(role)}`;
    return `This chat ${who} and may not run prune: only the Orchestrator chat or the user's own shell runs it. Nothing was written.`;
}

// { remove, kept } or { error }. Dry run and a missing registry only read (no lock, nothing created); else read,
// select and save run in one lock.
function pruneRegistry(dryRun) {
    const brokenText = (why) =>
        `The team registry ${REGISTRY} is broken (${why}) and stays unchanged. The user must repair it.`;
    const first = readRegistry();
    if (first.broken) return { error: brokenText(first.broken) };
    const refusal = pruneRefusal(first.reg);
    if (refusal) return { error: refusal };
    if (dryRun || first.missing) return prunable(first.reg);
    return withRegistryLock(() => {
        const { reg, broken } = readRegistry();
        if (broken) return { error: brokenText(broken) };
        const found = prunable(reg);
        if (!found.remove.length) return found;
        for (const { id } of found.remove) delete reg[id];
        saveRegistry(reg);
        return found;
    });
}

// A registry value for one output line: JSON, with the control and format characters JSON leaves as they are escaped
const quoted = (v) =>
    JSON.stringify(v).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) =>
        c
            .split("")
            .map((u) => `\\u${u.charCodeAt(0).toString(16).padStart(4, "0")}`)
            .join(""),
    );
// IDs and dates stay bare when they are plain, else they are quoted too
const bare = (v) => (typeof v === "string" && /^[\w.:+-]+$/.test(v) ? v : quoted(v));

// "<id>: removed (title "…", updated <date>)"
function pruneLine({ id, title, updatedAt }, verb) {
    const titleText = noValue(title) ? "no title" : `title ${quoted(title)}`;
    const dateText = noValue(updatedAt) ? "no date" : `updated ${bare(updatedAt)}`;
    return `${bare(id)}: ${verb} (${titleText}, ${dateText})`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(title) {
    const until = Date.now() + WAIT_MINUTES * 60_000;
    while (Date.now() < until) {
        if (registered().has(titleKey(title))) return true;
        await sleep(3000);
    }
    return false;
}

function openDeepLink(c) {
    // The start steps enter the worktree by path, so it has to exist before the chat opens (D-60).
    const err = c.worktree ? ensureWorktree(c) : null;
    if (err) {
        console.error(err);
        process.exit(2);
    }
    const file = path.join(START_DIR, `${c.title.toLowerCase().replace(/\s+/g, "-")}.md`);
    fs.mkdirSync(START_DIR, { recursive: true });
    fs.writeFileSync(file, startPrompt(c) + "\n");
    const q = `Team setup: this chat becomes "${c.title}". Read the file ${file.replace(/\\/g, "/")} and carry out its steps, without asking back.`;
    const url = `claude://code/new?q=${encodeURIComponent(q)}&folder=${encodeURIComponent(REPO)}`;
    const [cmd, cmdArgs] =
        process.platform === "win32"
            ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
            : process.platform === "darwin"
              ? ["open", [url]]
              : ["xdg-open", [url]];
    spawn(cmd, cmdArgs, { detached: true, stdio: "ignore" }).unref();
}

// ---------- Resource locks (T-188) ----------
// <KB>/team/locks/<name>.json = { name, owner, host, role, since, tokenHash }. Take and free run under the registry
// lock, so read, link and remove are one step; take creates the file through a temp file and a hard link (EEXIST =
// held). The token, not the chat, holds the lock (D-243): take prints a token and stores only its sha256; a second
// take and a free need that token, so the chat and its subagents (which share the host id) cannot both hold it.
// --show only reads (no registry lock) and never prints token or hash.

const LOCK_DIR = path.join(KB, "team", "locks");
const LOCK_USAGE =
    "Usage: lock <name> --take [--token <t>] | --free --token <t> | --free --force | --show; lock --show.";
const lockFile = (name) => path.join(LOCK_DIR, `${name}.json`);
const TOKEN = /^[0-9a-f]{8}$/;
const tokenHash = (token) => crypto.createHash("sha256").update(token).digest("hex");
// The main checkout's copy: an older worktree copy may not know `lock` (F-188-5)
const MAIN_SCRIPT = `node "${fwd(path.join(mainCheckoutDir(REPO), "team", "bootstrap.mjs"))}"`;

// Strict parse of the raw arguments (not `names`, which lowercases): { name, op, force, token } or { error }
function parseLockArgs(args) {
    const ops = [];
    let force = false;
    let token = null;
    const positional = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--take" || a === "--free" || a === "--show") ops.push(a.slice(2));
        else if (a === "--force") force = true;
        else if (a === "--token") {
            const v = args[++i];
            if (token !== null) return { error: "lock: --token is given twice." };
            if (v === undefined || !TOKEN.test(v))
                return {
                    error: `lock: --token needs the token the take printed (8 hex digits; is ${v === undefined ? "missing" : JSON.stringify(v)}).`,
                };
            token = v;
        } else if (a.startsWith("-")) return { error: `lock: unknown option "${a}".` };
        else positional.push(a);
    }
    if (ops.length !== 1)
        return {
            error: `lock needs exactly one of --take, --free, --show (found ${ops.length ? ops.map((o) => `--${o}`).join(", ") : "none"}).`,
        };
    const [op] = ops;
    if (force && op !== "free") return { error: "lock: --force goes only with --free." };
    if (token !== null && op === "show")
        return { error: "lock: --token goes only with --take or --free." };
    if (token !== null && force) return { error: "lock: --free --force needs no --token." };
    if (positional.length > 1)
        return {
            error: `lock takes one name (found ${positional.map((p) => `"${p}"`).join(", ")}).`,
        };
    const [name] = positional;
    if (name === undefined) {
        if (op === "show") return { op };
        return { error: `lock --${op} needs a lock name.` };
    }
    if (!LOCK_NAME.test(name))
        return {
            error: `lock: "${name}" is no lock name (${LOCK_NAME_RULE}).`,
        };
    const known = locksOf(config);
    if (!known.includes(name))
        return {
            error: `lock: "${name}" is not in "locks" of team/team.config.json (${known.length ? known.join(", ") : "none"}).`,
        };
    return { name, op, force, token };
}

// { state: "free" } | { state: "held", lock } | { state: "unreadable", file }. ENOENT is free; retry reads it once
// more first (a lock listed a moment ago may be in the middle of a free from an older, unlocked process). ENOTDIR
// (team/locks is no folder) is free too: no lock file exists, and a take then fails to create one.
function readLock(name, { retry = false } = {}) {
    const file = lockFile(name);
    for (let attempt = 0; ; attempt++) {
        let text;
        try {
            text = fs.readFileSync(file, "utf8");
        } catch (e) {
            if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
                if (retry && attempt === 0) continue;
                return { state: "free" };
            }
            return { state: "unreadable", file };
        }
        try {
            const lock = JSON.parse(text);
            if (lock && typeof lock === "object" && typeof lock.host === "string")
                return { state: "held", lock };
        } catch {
            // empty or broken: held, see below
        }
        return { state: "unreadable", file };
    }
}

// "held for <n> min" from the since of a lock (F-188s3-2), "" without a readable since
function heldFor(lock, now = Date.now()) {
    const since = Date.parse(lock?.since ?? "");
    if (Number.isNaN(since)) return "";
    return `, held for ${Math.max(0, Math.floor((now - since) / 60000))} min`;
}
const holderText = (lock) =>
    `"${lock.owner}" (role ${lock.role ?? "?"}, since ${lock.since ?? "?"}${heldFor(lock)})`;
const forceHint = (name) =>
    `Report it to your own lead; the owner's lead or the Orchestrator frees it with: ${MAIN_SCRIPT} lock ${name} --free --force`;
const tokenMatches = (lock, token) =>
    token !== null && typeof lock?.tokenHash === "string" && lock.tokenHash === tokenHash(token);

function showLock(name) {
    const r = readLock(name, { retry: true });
    if (r.state === "free") return `${name}: free`;
    if (r.state === "unreadable")
        return `${name}: held, the lock file ${fwd(r.file)} is unreadable or empty`;
    return `${name}: held by ${holderText(r.lock)}`;
}

// lock --show (F-188s3-3: read only, no registry lock). Lists the configured locks; a file in team/locks/ whose name
// is not one of them is no lock --free --force can free, so it is named apart, to be removed by hand (F-188s5-1).
function showLocks(opts) {
    if (opts.name) return { out: showLock(opts.name), code: 0 };
    const known = locksOf(config);
    let files = [];
    try {
        files = fs.readdirSync(LOCK_DIR).filter((f) => f.endsWith(".json"));
    } catch {
        // no folder (or no folder but a file): nothing apart from the configured locks
    }
    const lines = known.map(showLock);
    for (const f of files.sort()) {
        if (!known.includes(f.slice(0, -5)))
            lines.push(
                `${f.slice(0, -5)}: not a lock of this team (not in "locks" of team/team.config.json): remove the file ${fwd(path.join(LOCK_DIR, f))} by hand`,
            );
    }
    return { out: lines.length ? lines.join("\n") : "No locks configured.", code: 0 };
}

// take and free. Runs under the registry lock. Returns { out, code }.
function lockCommand(opts, host) {
    const { reg, broken } = readRegistry();
    if (broken)
        return {
            out: `The team registry ${REGISTRY} is broken (${broken}): the caller cannot be identified. Nothing was written.`,
            code: 2,
        };
    const me = host ? reg[host] : null;
    const myRole = me?.role && roles.chats.some((c) => c.role === me.role) ? me.role : null;
    const { name, token } = opts;
    const file = lockFile(name);
    const current = readLock(name);

    if (opts.op === "take") {
        if (!myRole)
            return {
                out: host
                    ? "This chat has no team role, so it cannot own a lock. Nothing was written."
                    : "Not a team chat of the desktop app (CLAUDE_CODE_HOST_SESSION_ID is missing), so it cannot own a lock. Nothing was written.",
                code: 2,
            };
        if (current.state === "unreadable")
            return {
                out: `Lock ${name} is held: the lock file ${fwd(file)} is unreadable or empty. ${forceHint(name)}`,
                code: 2,
            };
        if (current.state === "held") {
            // the real holder (its token) takes again idempotently; nobody else, the same host included
            if (tokenMatches(current.lock, token))
                return {
                    out: `Lock ${name} is already yours (since ${current.lock.since}).`,
                    code: 0,
                };
            return {
                out: `Lock ${name} is held by ${holderText(current.lock)}: ${fwd(file)}. A second take is refused, also within the same chat or its subagents${token !== null ? " (the token does not match)" : ""}. Wait (lock --show) or report the wait to your own lead. Nothing was written.`,
                code: 2,
            };
        }
        const newToken = crypto.randomBytes(4).toString("hex");
        const lock = {
            name,
            owner: me.title,
            host,
            role: myRole,
            since: new Date().toISOString(),
            tokenHash: tokenHash(newToken),
        };
        try {
            fs.mkdirSync(LOCK_DIR, { recursive: true });
        } catch (e) {
            return {
                out: `The lock file could not be created (${e?.code ?? e?.message}: ${fwd(LOCK_DIR)} is no folder): ${fwd(file)}. Nothing was taken.`,
                code: 2,
            };
        }
        const tmp = path.join(
            LOCK_DIR,
            `${name}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
        );
        try {
            fs.writeFileSync(tmp, JSON.stringify(lock, null, 2) + "\n");
            fs.linkSync(tmp, file);
        } catch (e) {
            // EEXIST: created by a process outside the registry lock (an older version), so it is held
            if (e?.code === "EEXIST") {
                const now = readLock(name);
                return {
                    out:
                        now.state === "held"
                            ? `Lock ${name} is held by ${holderText(now.lock)}: ${fwd(file)}. Nothing was taken.`
                            : `Lock ${name} is held: ${fwd(file)}. ${forceHint(name)}`,
                    code: 2,
                };
            }
            return {
                out: `The lock file could not be created (${e?.code ?? e?.message}): ${fwd(file)}. Nothing was taken.`,
                code: 2,
            };
        } finally {
            try {
                fs.rmSync(tmp, { force: true });
            } catch {
                // a leftover .tmp is ignored (KB .gitignore: *.tmp)
            }
        }
        return {
            out: `Lock ${name} taken by "${me.title}" since ${lock.since}; token ${newToken}. Free it with: ${MAIN_SCRIPT} lock ${name} --free --token ${newToken}`,
            code: 0,
        };
    }

    // free
    if (current.state === "free")
        return { out: `Lock ${name} is not held. Nothing to do.`, code: 0 };
    const owner = current.state === "held" ? current.lock : null;
    if (!opts.force) {
        if (owner && tokenMatches(owner, token)) {
            fs.rmSync(file, { force: true });
            return { out: `Lock ${name} freed.`, code: 0 };
        }
        return {
            out: owner
                ? `Lock ${name} is held by ${holderText(owner)}; only the take's token frees it (--token <t>${token !== null ? "; this one does not match" : ""}); lost it: ask your lead. Nothing was removed.`
                : `Lock ${name} is held: the lock file ${fwd(file)} is unreadable or empty. ${forceHint(name)} Nothing was removed.`,
            code: 2,
        };
    }
    // --force: the Orchestrator or the owner's lead (by the role in the lock file, so also for an archived, released
    // or gone owner), never the owner itself (its subagents share its host); an unreadable file: the Orchestrator or
    // a lead with workers (T-199)
    const lead = owner ? leadOf(roles, owner.role)?.role : null;
    const allowed =
        myRole === "orchestrator" ||
        (owner
            ? myRole && myRole === lead
            : leadsOf(roles).some((l) => l.role === myRole && l.manages.length));
    if (!allowed)
        return {
            out: `Only the Orchestrator${lead ? ` or the owner's lead (${lead})` : owner ? "" : " or a lead with workers"} frees lock ${name} by force (this chat: ${me?.title ?? "no team role"}). Nothing was changed.`,
            code: 2,
        };
    fs.rmSync(file, { force: true });
    return {
        out: `Lock ${name} freed by force${owner ? `; previous owner ${holderText(owner)}` : ` (the lock file was unreadable)`}.`,
        code: 0,
    };
}

// The line for a command this copy does not know (F-188s5-3): an older copy when the main checkout's copy (another
// file) has the command; else a typo, with a hint for the closest known command (edit distance at most 2; on a tie
// the first in COMMANDS).
const COMMANDS = ["claim", "prompt", "release", "prune", "plan", "deeplink", "lock"];
function editDistance(a, b) {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++)
            row[j] = Math.min(
                prev[j] + 1,
                row[j - 1] + 1,
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        prev = row;
    }
    return prev[b.length];
}
function unknownCommandLine(command) {
    const own = path.resolve(fileURLToPath(import.meta.url));
    const main = path.resolve(mainCheckoutDir(REPO), "team", "bootstrap.mjs");
    let mainKnows = false;
    if (normalizeDir(own) !== normalizeDir(main)) {
        try {
            mainKnows = fs.readFileSync(main, "utf8").includes(`case ${JSON.stringify(command)}:`);
        } catch {
            mainKnows = false; // no main copy to compare: a typo, as far as this copy can tell
        }
    }
    if (mainKnows)
        return `unknown command ${command}: this bootstrap.mjs is older than the team; run the main checkout's copy: ${MAIN_SCRIPT} ${command} …`;
    let close = null;
    let best = 3;
    for (const c of COMMANDS) {
        const d = editDistance(c, command);
        if (d < best) {
            best = d;
            close = c;
        }
    }
    return close
        ? `unknown command ${command}: did you mean ${close}?`
        : `unknown command ${command}.`;
}

// ---------- Commands ----------

// Only as a script: an import (parseClaimArgs) runs no command.
const IS_MAIN =
    !!process.argv[1] &&
    normalizeDir(process.argv[1]) === normalizeDir(fileURLToPath(import.meta.url));

if (IS_MAIN)
    switch (command) {
        // A fresh, empty chat claims the next free role and gets its start instructions.
        // Order: Orchestrator, external (Critic, Advisor), internal. The registry lock around the whole selection
        // and one claim file per title (atomic via temp file and hard link) prevent double claims. Claims without
        // registration expire after 10 minutes.
        case "claim": {
            // Host check first (T-80): without a desktop session id the project check cannot be the cause to report.
            const host = process.env.CLAUDE_CODE_HOST_SESSION_ID;
            if (!host) {
                console.log(
                    "Not a team chat of the desktop app (CLAUDE_CODE_HOST_SESSION_ID is missing). Aborted.",
                );
                process.exit(2);
            }
            const wrongProject = projectError();
            if (wrongProject) {
                console.error(wrongProject);
                process.exit(2);
            }
            // Options (T-168, What 1): strict; anything not understood stops before the first write.
            const want = parseClaimArgs(rest);
            if (want.error) {
                console.error(
                    `${want.error} Nothing was written. Usage: claim [--role <role> | --title "<title>"].`,
                );
                process.exit(2);
            }
            // Lock timeout: exit 2 with the "locked" message from withRegistryLock, no claim (fail closed).
            const { out, code, chat, claim } = withRegistryLock(() => selectRole(host, want));
            if (chat) {
                // Worktree first (D-60): if git fails, the claim is withdrawn and nothing else is written.
                // TEAM_CLAIM_NO_WORKTREE=1: test/selftest only, like TEAM_KB_OVERRIDE (no worktree in the real project).
                const skip = process.env.TEAM_CLAIM_NO_WORKTREE === "1";
                const err = chat.worktree && !skip ? ensureWorktree(chat) : null;
                if (err) {
                    fs.rmSync(claim, { force: true });
                    console.error(`${err} No role was claimed.`);
                    process.exit(2);
                }
                ensureWorkState(chat);
            }
            // Pools only after a successful selection: if claim fails, everything stays untouched (D-77).
            // A claimed worker slot above the pool gets its own pool slot (T-168, What 4).
            if (!code) ensurePools(chat);
            if (chat) {
                console.log(startPrompt(chat));
                break;
            }
            console.log(out);
            if (code) process.exit(code);
            break;
        }

        // Prints the join prompt for a sub-chat or card (T-169, I-2); writes nothing.
        case "prompt": {
            const want = parseClaimArgs(rest);
            if (want.error || (!want.role && !want.title)) {
                console.error(
                    `${want.error ?? "prompt needs --role or --title."} Nothing was written. Usage: prompt --title "<title>" | --role <role>.`,
                );
                process.exit(2);
            }
            const { out, error } = joinPrompt(want);
            if (error) {
                console.error(error);
                process.exit(2);
            }
            console.log(out);
            break;
        }

        // Gives a claimed slot above the pool back (T-168, What 5), or a broken pool worker slot whose chat is archived
        // (T-176 P7). Refusals first, before any write; the claim file goes last, so a run that stops halfway is
        // repeated by calling release again.
        case "release": {
            const exit = (msg) => {
                console.error(`${msg} Nothing more was changed.`);
                process.exit(2);
            };
            const opts = parseClaimArgs(rest);
            if (opts.error || !opts.title || opts.role)
                exit(`${opts.error ?? "release needs --title."} Usage: release --title "<title>".`);
            const { broken } = readRegistry();
            if (broken)
                exit(
                    `The team registry ${REGISTRY} is broken (${broken}) and stays unchanged. The user must repair it.`,
                );
            // R1: a slot above the pool, up to the maximum, or a pool worker slot (T-176 P7)
            const m = matchTitle(roles, opts.title, { project: PROJECT, upToMax: true });
            if (!m) exit(`"${opts.title}" matches no slot of this project.`);
            const c = slotChat(m.chat, m.slot);
            // R0 (F-v060s1-1): the caller, identified like the policy hook (host session id → registry entry → role).
            // A team role may release only its own kind of slot: the Orchestrator critic and researcher slots, a lead
            // the slots of its workers. No chat releases the title it holds. A chat without a role and a run without
            // the env (the user's terminal) pass, as the hook leaves role-less chats alone.
            const host = process.env.CLAUDE_CODE_HOST_SESSION_ID;
            const caller = host ? loadRegistry()[host] : null;
            if (caller?.role) {
                const rights = releaseRights();
                const may = rights.get(caller.role) ?? [];
                if (!may.includes(c.role))
                    exit(
                        `The role ${caller.role} ("${caller.title}") may not release "${c.title}": ${rightsText(rights)}.`,
                    );
            }
            const ownClaim = readClaim(path.join(KB, "team", "claims", claimName(c)));
            if (
                (caller?.title && entryKey(caller) === titleKey(c.title)) ||
                (host && ownClaim?.host === host)
            )
                exit(`This chat holds "${c.title}" itself; a chat never releases its own slot.`);
            const lead = leadRoleOf(c.role); // null: not a worker, so no pool file and no worktree step
            const worker = lead !== null;
            const inPool = m.inPool;
            if (inPool && !worker) {
                const workers = workerPools().map((p) => p.worker);
                exit(
                    `"${m.title}" lies inside the pool; only requested slots above the pool and pool ${workers.join(" and ")} slots of archived chats are released.`,
                );
            }
            // R2: claimed (a pool worker slot: claimed or registered, chats of older versions have no claim file)
            const claimFile = path.join(KB, "team", "claims", claimName(c));
            const holders = inPool
                ? Object.values(loadRegistry()).filter(
                      (e) => e?.title && entryKey(e) === titleKey(c.title),
                  )
                : [];
            if (!fs.existsSync(claimFile) && !holders.length)
                exit(`"${c.title}" is not claimed (${fwd(claimFile)} is missing).`);

            const poolFile = worker ? poolPath(lead, c.role) : null;
            const main = mainCheckoutDir(REPO);
            const dir = worktreeDir(c);
            const releasing = `${dir}.releasing`;
            let registered = false;
            let pruned = false;
            let hadWorktree = false;
            let branchState = "gone";
            let slotRemoved = false; // above the pool: the pool write really removed the slot (F-181-1)
            let pool = null;
            if (worker) {
                // R3: its pool slot is not busy
                try {
                    pool = JSON.parse(fs.readFileSync(poolFile, "utf8"));
                } catch {
                    pool = null; // missing or unreadable: no slot to check or remove
                }
                const slot = (Array.isArray(pool?.slots) ? pool.slots : []).find(
                    (s) => String(s?.title).toLowerCase() === c.title.toLowerCase(),
                );
                if (slot && ["busy", "belegt"].includes(slot.status))
                    exit(`"${c.title}" is listed as busy in ${fwd(poolFile)}.`);
                // R3b: a pool slot is released only for an archived chat. The script cannot ask the app whether a
                // chat is archived; a lead archives only broken workers, so the slot must be broken.
                // No exemption for a free slot (T-180, F-180-1): a live free worker whose folder was deleted looks the
                // same. A run that stopped early leaves the slot broken (written last), so the rerun passes here.
                if (inPool && !["broken", "defekt"].includes(slot?.status))
                    exit(
                        `"${c.title}" is a pool slot; release frees it only after its chat is archived. Set its status to "broken" in ${fwd(poolFile)} and archive the chat first.`,
                    );
                // A registered worktree whose folder is gone (prunable, F-168-10) counts as registered as well.
                registered = isRegisteredWorktree(main, dir) === true;
                hadWorktree = registered || fs.existsSync(dir);
                if (fs.existsSync(dir)) {
                    // R4: no uncommitted changes
                    if (registered) {
                        const st = gitOut(dir, "status", "--porcelain");
                        if (st.error)
                            exit(`The worktree ${fwd(dir)} cannot be checked: ${st.error}.`);
                        if (st.out.trim())
                            exit(
                                `The worktree ${fwd(dir)} has uncommitted changes. Commit or remove them first.`,
                            );
                    }
                    // R5: lock probe, a held folder (Windows) cannot be renamed. A leftover .releasing (p3 N-1) is
                    // checked first; while it exists the probe uses a name of its own.
                    if (fs.existsSync(releasing) && fs.readdirSync(releasing).length)
                        exit(`remove ${fwd(releasing)} by hand, then run release again.`);
                    const probe = fs.existsSync(releasing)
                        ? `${releasing}.${process.pid}`
                        : releasing;
                    try {
                        fs.renameSync(dir, probe);
                    } catch (e) {
                        exit(
                            `The folder ${fwd(dir)} is in use (${e.code ?? e.message}). Close what holds it, then run release again.`,
                        );
                    }
                    fs.renameSync(probe, dir);
                }
                // (2) worktree: registered → git worktree remove (never forced), folder gone → git worktree prune;
                // else empty folder removed, else by hand
                if (registered && !fs.existsSync(dir)) {
                    const err = git(main, "worktree", "prune");
                    if (err) exit(`The missing worktree ${fwd(dir)} could not be pruned: ${err}.`);
                    pruned = true;
                } else if (registered) {
                    const err = git(main, "worktree", "remove", dir);
                    if (err) exit(`The worktree ${fwd(dir)} could not be removed: ${err}.`);
                }
                for (const d of [dir, releasing]) {
                    if (!fs.existsSync(d)) continue;
                    if (fs.readdirSync(d).length)
                        exit(`remove ${fwd(d)} by hand, then run release again.`);
                    fs.rmdirSync(d);
                }
                // (3) resting branch; a missing branch is fine, a refused delete only warns
                const branch = `wt/${worktreeName(c)}`;
                if (git(main, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`) === null) {
                    const err = git(main, "branch", "-d", branch);
                    if (err) {
                        console.error(`Warning: ${err}. Delete the branch ${branch} by hand.`);
                        branchState = "kept";
                    } else branchState = "removed";
                }
            }
            // (5) work state reset (folder kept), (6) registry, (7) claim file last
            const state = workStateOf(c);
            fs.mkdirSync(path.dirname(state), { recursive: true });
            fs.writeFileSync(state, workStateText(c));
            let regText = "";
            if (inPool) {
                const ids = releasePoolTitle(c.title);
                if (ids === null)
                    exit(
                        `The team registry ${REGISTRY} is broken and stays unchanged. The user must repair it.`,
                    );
                if (ids.length)
                    regText = `registry entry ${ids.join(", ")} has no role and no title any more, `;
            } else {
                const released = releaseTitle(c.title);
                if (released) regText = `registry entry ${released.id} has no role any more, `;
            }
            // (4) pool slot: above the pool removed, inside the pool free again. Written after the registry step,
            // as the last write before the claim file (T-180, F-176-2): a run that stops earlier leaves the slot
            // broken, so calling release again works.
            if (worker && Array.isArray(pool?.slots)) {
                const same = (s) => String(s?.title).toLowerCase() === c.title.toLowerCase();
                const slots = inPool
                    ? pool.slots.map((s) =>
                          same(s)
                              ? {
                                    ...s,
                                    status: "free",
                                    assignment: null,
                                    branch: null,
                                    since: null,
                                }
                              : s,
                      )
                    : pool.slots.filter((s) => !same(s));
                slotRemoved = !inPool && slots.length < pool.slots.length;
                if (JSON.stringify(slots) !== JSON.stringify(pool.slots))
                    fs.writeFileSync(poolFile, JSON.stringify({ ...pool, slots }, null, 2) + "\n");
            }
            fs.rmSync(claimFile, { force: true });
            // names only what this run did: a rerun finds worktree and branch already gone, a refused delete keeps
            // the branch (F-180-2)
            const wt = pruned ? "missing worktree pruned" : hadWorktree ? "worktree" : null;
            const brText = {
                removed: "branch removed",
                kept: "branch kept",
                gone: "branch already gone",
            }[branchState];
            const slotText = inPool
                ? "pool slot free"
                : slotRemoved
                  ? "pool slot removed"
                  : "pool slot not listed";
            const done = !worker
                ? ""
                : wt && branchState === "removed" && (inPool || slotRemoved)
                  ? inPool
                      ? `, ${wt} and branch removed, ${slotText}`
                      : `, ${wt}, branch and pool slot removed`
                  : !wt && branchState === "gone"
                    ? `, worktree and branch already gone, ${slotText}`
                    : `, ${wt ? (pruned ? wt : "worktree removed") : "worktree already gone"}, ${brText}, ${slotText}`;
            console.log(
                `Released "${c.title}": ${regText}work state reset, claim file removed${done}.`,
            );
            break;
        }

        case "plan": {
            abortIfRegistryBroken();
            ensurePools();
            reportGoneRoles();
            const list = missing({ intern: flags.has("--intern"), withMain: false });
            console.log(
                JSON.stringify(
                    list.map((c) => ({
                        title: c.title,
                        role: c.role,
                        models: c.models_order,
                        effort: c.effort,
                        external: c.external,
                    })),
                    null,
                    2,
                ),
            );
            break;
        }

        case "deeplink": {
            abortIfRegistryBroken();
            ensurePools();
            const list = missing({ intern: flags.has("--intern") });
            if (!list.length) {
                console.log("All wanted role chats are already registered.");
                break;
            }
            if (flags.has("--print")) {
                for (const c of list) console.log(`\n--- ${c.title} ---\n${startPrompt(c)}`);
                break;
            }
            // The app keeps only one open, unsent input field: open chats one after the other.
            console.log(
                `Opening ${list.length} chat(s) one after the other: ${list.map((c) => c.title).join(", ")}`,
            );
            for (const [i, c] of list.entries()) {
                console.log(
                    `\n[${i + 1}/${list.length}] ${c.title}: confirm the folder and send the message …`,
                );
                openDeepLink(c);
                if (!(await waitFor(c.title))) {
                    console.log("No registration, aborted. Start again later.");
                    process.exit(1);
                }
            }
            console.log("All chats are set up.");
            break;
        }

        // Removes the registry entries without a role that are older than 7 days (T-213); exit 2 = refused, nothing
        // written.
        case "prune": {
            if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--dry-run")) {
                console.error(
                    `prune: unexpected argument ${rest.map((a) => JSON.stringify(a)).join(" ")}. Nothing was written. Usage: prune [--dry-run].`,
                );
                process.exit(2);
            }
            const dryRun = rest.length === 1;
            const { remove, kept, error } = pruneRegistry(dryRun);
            if (error) {
                console.error(error);
                process.exit(2);
            }
            const verb = dryRun ? "would be removed" : "removed";
            for (const entry of remove) console.log(pruneLine(entry, verb));
            console.log(
                remove.length
                    ? `${remove.length} ${remove.length === 1 ? "entry" : "entries"} ${verb}.`
                    : "No registry entry without a role is older than 7 days. Nothing to remove.",
            );
            if (kept)
                console.log(
                    `${kept} ${kept === 1 ? "entry" : "entries"} without a role ${kept === 1 ? "stays" : "stay"}: younger than 7 days.`,
                );
            break;
        }

        // A shared resource with one owner at a time (T-188); take and free under the registry lock, show reads only
        case "lock": {
            const opts = parseLockArgs(rest);
            if (opts.error) {
                console.error(`${opts.error} Nothing was written. ${LOCK_USAGE}`);
                process.exit(2);
            }
            const { out, code } =
                opts.op === "show"
                    ? showLocks(opts)
                    : withRegistryLock(() =>
                          lockCommand(opts, process.env.CLAUDE_CODE_HOST_SESSION_ID || null),
                      );
            (code ? console.error : console.log)(out);
            if (code) process.exit(code);
            break;
        }

        default:
            // A command this copy does not know: a typo or a command of a newer copy (an old worktree); the line says
            // which, so "missing" is never read as "held" or "refused" (T-188, F-188s1-2, F-188s5-3).
            if (command) console.error(unknownCommandLine(command));
            console.log(
                'Commands: claim [--role <role> | --title "<title>"] | prompt --role <role> | --title "<title>" | release --title "<title>" | prune [--dry-run] | plan [--intern] | deeplink [--intern] [--print] | lock <name> --take [--token <t>] | --free --token <t> | --free --force | --show',
            );
            process.exit(command ? 2 : 0);
    }
