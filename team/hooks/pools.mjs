// Chat pools (T-107): how many chats of one role exist, their titles, slots and work-state folders.
// The one implementation for bootstrap, hooks, sync and portal. No imports with side effects: this module
// must not import hooks/lib.mjs.
//
// Title rules of a chat entry in team/roles.json:
// - "numbered": the title has "{n}" (Dev {n}). Slots 1..pool are "Dev 1" … "Dev <pool>".
// - "firstPlain": slot 1 is the plain title (Critic), slots 2..pool are "Critic 2" … "Critic <pool>".
//   "Critic 1" is never a valid title, so growing a pool never renames an existing chat.
//
// Work-state folder (relative to the KB, forward slashes):
// - numbered: <role>/<role>-<n>   (dev/dev-3)
// - firstPlain: slot 1 <role>, slot k >= 2 <role>/<role>-<k>   (critic, critic/critic-2)

import path from "node:path";
import { mainCheckoutDir } from "./kb-root.mjs";

// Pool settings in team.config.json, by role. Roles without an entry always have pool 1.
// T-117 adds implementer here.
export const POOL_LIMITS = {
    dev: { key: "devPool", min: 1, max: 6, default: 6 },
    critic: { key: "criticPool", min: 1, max: 3, default: 1 },
};

// Claim maxima (T-168, I-1): slots above the pool up to this number exist only by claim --role/--title.
// They are apart from the config ranges of POOL_LIMITS; every other role has 1.
export const CLAIM_MAX = { dev: 20, critic: 6, researcher: 3 };
export const claimMax = (role) => CLAIM_MAX[role] ?? 1;

// Departments (T-147, decision 4): one rule for every department worker role, as data, so a new department needs no
// code. The pool is departments.<name>.pool in team.config.json; a lead has claim maximum 1 (the default above).
export const DEPARTMENT_WORKER_LIMITS = { min: 1, max: 6, default: 3, claimMax: 20 };

// Name of the pool setting in team.config.json (T-189, F-147s7-2), the one builder for hooks and sync: a department
// worker (department = the name of its department, else null) has departments.<name>.pool, before POOL_LIMITS;
// otherwise the POOL_LIMITS key (devPool, criticPool), null for a role without a setting.
export const poolSettingKey = (role, department = null) =>
    department ? `departments.${department}.pool` : (POOL_LIMITS[role]?.key ?? null);

// Claim maximum of a roles.json chat entry: its "max" field (sync writes it), else the role default
const chatMax = (chat) => (Number.isInteger(chat?.max) ? chat.max : claimMax(chat?.role));

// The one Implementer default (T-147, decision 2, F-147s5-7): the Implementer is the code team's lead over dev
// whenever nothing names its workers (no "manages" in its roles.json entry, no chat.manages in its head, no
// roles.json at all). implementerDefault(role, manages) → ["dev"] for role "implementer" with manages not given
// (anything but an array), else null. IMPLEMENTER_LEAD is the lead it gives: { role, manages }.
export const implementerDefault = (role, manages) =>
    role === "implementer" && !Array.isArray(manages) ? ["dev"] : null;
export const IMPLEMENTER_LEAD = Object.freeze({
    role: "implementer",
    manages: Object.freeze(implementerDefault("implementer")),
});

// The leads of roles.json (T-147, decision 8): chat entries with lead true, plus the Implementer by its default
// (roles.json of older versions or an edited implementer.md). Each lead: { ...chat, manages: [roles] }.
export function leadsOf(roles) {
    return (roles?.chats ?? [])
        .map((c) => {
            const def = implementerDefault(c.role, c.manages);
            return def ? { ...c, lead: true, manages: def } : c;
        })
        .filter((c) => c.lead === true)
        .map((c) => ({ ...c, manages: Array.isArray(c.manages) ? c.manages : [] }));
}

// The lead chat entry of a worker role (the one lead whose manages lists it), or null
export const leadOf = (roles, workerRole) =>
    leadsOf(roles).find((l) => l.manages.includes(workerRole)) ?? null;

// Pool file of a lead's worker role: <kb>/<lead role>/<worker role>-pool.json (forward slashes);
// the code team keeps <kb>/implementer/dev-pool.json by the same formula.
export const poolFile = (kb, lead, worker) =>
    `${String(kb).replace(/\\/g, "/").replace(/\/+$/, "")}/${lead}/${worker}-pool.json`;

// File name of the claim of a base title in <KB>/team/claims (I-2): "Dev 7" → "dev-7.json", "Critic 4" →
// "critic-4.json" (lowercased, whitespace → "-"; the format bootstrap.mjs writes).
export const claimFileName = (base) =>
    `${String(base).trim().toLowerCase().replace(/\s+/g, "-")}.json`;

export const NUMBERED = "numbered";
export const FIRST_PLAIN = "firstPlain";

export const ruleOfTitle = (title) => (String(title).includes("{n}") ? NUMBERED : FIRST_PLAIN);

// Errors for invalid pool values, each names the key and the range. A missing key is fine (default).
export function poolErrors(config) {
    const errors = [];
    for (const { key, min, max } of Object.values(POOL_LIMITS)) {
        if (!(key in (config ?? {}))) continue;
        const v = config[key];
        if (!Number.isInteger(v) || v < min || v > max)
            errors.push(
                `${key} must be an integer from ${min} to ${max} (found ${JSON.stringify(v)})`,
            );
    }
    return errors;
}

// Agent tree limits in team.config.json "agents" (T-167): sync writes them into the env of .claude/settings.json.
export const AGENT_LIMITS = {
    maxParallel: { min: 1, max: 100, default: 10 }, // CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS
    maxDepth: { min: 1, max: 3, default: 3 }, // CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH
};

// { maxParallel, maxDepth } from team.config.json (defaults for missing keys). Throws for an invalid value; the
// message names key and range, callers put the file name in front and exit 2.
export function agentsFromConfig(config) {
    const agents = config?.agents ?? {};
    if (typeof agents !== "object" || Array.isArray(agents))
        throw new Error(`agents must be an object (is ${JSON.stringify(agents)})`);
    const out = {};
    for (const [key, { min, max, default: def }] of Object.entries(AGENT_LIMITS)) {
        if (!(key in agents)) {
            out[key] = def;
            continue;
        }
        const v = agents[key];
        if (!Number.isInteger(v) || v < min || v > max)
            throw new Error(
                `agents.${key} must be an integer from ${min} to ${max} (is ${JSON.stringify(v)})`,
            );
        out[key] = v;
    }
    return out;
}

// agentsFromConfig as an error list (empty when valid), for the config checks of init and update
export function agentErrors(config) {
    try {
        agentsFromConfig(config);
        return [];
    } catch (e) {
        return [e.message];
    }
}

// Pool size of a role from team.config.json (default when missing). Call poolErrors first.
export function poolFromConfig(config, role) {
    const limit = POOL_LIMITS[role];
    if (!limit) return 1;
    return config?.[limit.key] ?? limit.default;
}

// Pool size of a chat entry of roles.json. Compatibility (What 11): an old roles.json has no per-chat
// pool; then dev falls back to the top-level devPool and every other role to 1.
export function poolOfChat(chat, roles) {
    if (Number.isInteger(chat?.pool) && chat.pool >= 1) return chat.pool;
    if (chat?.role === "dev" && Number.isInteger(roles?.devPool)) return roles.devPool;
    return 1;
}

// Title of a slot: numbered "Dev 3", firstPlain slot 1 "Critic", slot k "Critic k".
export function titleOfSlot(chat, slot) {
    if (ruleOfTitle(chat.title) === NUMBERED) return chat.title.replace("{n}", slot);
    return slot === 1 ? chat.title : `${chat.title} ${slot}`;
}

// All titles of a chat entry: [{ title, slot }] for slot 1..pool.
export function titlesOfChat(chat, roles) {
    return Array.from({ length: poolOfChat(chat, roles) }, (_, i) => ({
        title: titleOfSlot(chat, i + 1),
        slot: i + 1,
    }));
}

// Display list for docs: "Critic", "Critic, Critic 2", "Dev 1 … Dev 6" (numbered with pool > 2).
export function titleList(chat, roles) {
    const t = titlesOfChat(chat, roles).map((x) => x.title);
    if (ruleOfTitle(chat.title) === NUMBERED && t.length > 2) return `${t[0]} … ${t.at(-1)}`;
    return t.join(", ");
}

// ---------- Chat titles with the project name (T-155, D-176) ----------
// A role chat is titled "<role title> - <project>" ("Dev 3 - ai-infra"); the plain "<role title>" stays valid.
// This is the one title parser: every title match goes through splitTitle/titleKey, no second regex.

export const TITLE_SEPARATOR = " - ";

// "Dev 3 - ai-infra" → { base: "Dev 3", project: "ai-infra" }; "Dev 3" → { base: "Dev 3", project: null }.
// Split at the last separator.
export function splitTitle(title) {
    const t = String(title ?? "").trim();
    const at = t.lastIndexOf(TITLE_SEPARATOR);
    if (at <= 0) return { base: t, project: null };
    const project = t.slice(at + TITLE_SEPARATOR.length).trim();
    return project ? { base: t.slice(0, at).trim(), project } : { base: t, project: null };
}

// "<base> - <project>", the plain base when the project is empty
export const fullTitle = (base, project) =>
    project ? `${base}${TITLE_SEPARATOR}${project}` : String(base);

const sameName = (a, b) => String(a).toLowerCase() === String(b ?? "").toLowerCase();

// The role part of a title for this project: the base when the suffix is missing or names this project,
// else null (another project's chat).
// F-155-1: a title ending in " - <project>" (whole suffix, case-insensitive) is cut there, so a project name
// that itself contains " - " ("my - app") works; only otherwise the last separator decides.
export function titleBase(title, project) {
    const t = String(title ?? "").trim();
    if (project) {
        const suffix = TITLE_SEPARATOR + String(project).trim();
        if (t.length > suffix.length && sameName(t.slice(-suffix.length), suffix))
            return t.slice(0, -suffix.length).trim() || null;
    }
    const s = splitTitle(t);
    if (s.project === null || (project && sameName(s.project, project))) return s.base;
    return null;
}

// F-155-2: role part of a title whose suffix names another (e.g. the former) project: the text before the first
// separator (role titles contain none); null without a suffix.
export function foreignBase(title) {
    const t = String(title ?? "").trim();
    const at = t.indexOf(TITLE_SEPARATOR);
    return at > 0 ? t.slice(0, at).trim() : null;
}

// Comparison key: "Orchestrator" and "Orchestrator - <project>" give the same key; a title with another
// project's suffix keeps its whole text (it never equals a role title of this project).
export function titleKey(title, project) {
    const base = titleBase(title, project);
    return (base ?? String(title ?? "").trim()).toLowerCase();
}

// Project name for titles: config.project.name of team/team.config.json, default the folder name of the main
// checkout (also from a worktree).
export function projectName(config, projectDir) {
    const name = config?.project?.name;
    if (typeof name === "string" && name.trim()) return name.trim();
    return projectDir ? path.basename(mainCheckoutDir(projectDir)) : null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Slot that a title matches by the title rule alone, ignoring the pool size; null if it matches no rule.
// numbered: "Dev 7" → 7. firstPlain: "Critic" → 1, "Critic 5" → 5, "Critic 1" → null (never valid).
// "<Title> <k>" only for roles with a pool setting (POOL_LIMITS): "Orchestrator 2" matches nothing.
// With upToMax (T-168) also for roles with a claim maximum above 1 ("Researcher 2").
export function slotByRule(chat, title, { upToMax = false } = {}) {
    const t = String(title ?? "").trim();
    if (ruleOfTitle(chat.title) === NUMBERED) {
        const re = new RegExp(`^${escapeRe(chat.title).replace("\\{n\\}", "(\\d+)")}$`, "i");
        const m = t.match(re);
        const slot = m ? Number(m[1]) : 0;
        return slot >= 1 ? slot : null;
    }
    if (t.toLowerCase() === chat.title.toLowerCase()) return 1;
    if (!POOL_LIMITS[chat.role] && !(upToMax && chatMax(chat) > 1)) return null;
    const m = t.match(new RegExp(`^${escapeRe(chat.title)} (\\d+)$`, "i"));
    const slot = m ? Number(m[1]) : 0;
    return slot >= 2 ? slot : null;
}

// title -> { role, title, slot, chat, inPool } or null. inPool is false when the title matches a title
// rule but its slot is above the pool (shrunk pool, What 10: such a registered chat keeps its role with
// a warning). With { inPoolOnly: true } only titles inside the pool match (new claims, renames).
// Keep rule for callers (N-6, N-10): inPool → role; !inPool → role only if the registry entry of that
// chat already had this role, otherwise no role.
// T-155: matches the base of the title (splitTitle); a suffix must name this project (opts.project), another
// project's suffix (or any suffix without opts.project) gives null. The returned title is the base ("Dev 3").
// opts.keepForeign (F-155-2): a suffix naming another project is ignored (registered chats after a change of
// project.name keep their role); never for new claims or renames.
// opts.upToMax (T-168, I-1): only slots up to the claim maximum of the role match (or up to its pool, if that is
// larger), and roles without a pool setting match "<Title> <k>" too; inPool stays "slot <= pool".
export function matchTitle(
    roles,
    title,
    { inPoolOnly = false, project = null, keepForeign = false, upToMax = false } = {},
) {
    if (!title) return null;
    const base = titleBase(title, project) ?? (keepForeign ? foreignBase(title) : null);
    if (!base) return null;
    for (const chat of roles?.chats ?? []) {
        const slot = slotByRule(chat, base, { upToMax });
        if (!slot) continue;
        const pool = poolOfChat(chat, roles);
        if (upToMax && slot > Math.max(chatMax(chat), pool)) continue;
        const inPool = slot <= pool;
        if (inPoolOnly && !inPool) return null;
        return { role: chat.role, title: titleOfSlot(chat, slot), slot, chat, inPool };
    }
    return null;
}

// Over-pool chat (T-168, I-8), derived, never stored: the entry has a role and its title matches that role with a
// slot above the pool (up to the claim maximum). Side-effect free: the caller passes roles.json and the project.
export function overPoolOf(roles, entry, project) {
    if (!entry?.role) return false;
    const m = matchTitle(roles, entry.title, { project, upToMax: true });
    return !!m && m.role === entry.role && !m.inPool;
}

// Work-state folder of a slot relative to the KB (forward slashes), see the header. Generic form (T-147, decision 8):
// workStateDir(role, slot, rule) with rule NUMBERED or FIRST_PLAIN (roles.json "rule"); the older form
// workStateDir(chat, slot) with a chat entry stays valid.
export function workStateDir(roleOrChat, slot, rule) {
    const chat = typeof roleOrChat === "object" && roleOrChat !== null;
    const role = chat ? roleOrChat.role : String(roleOrChat);
    const numbered = chat ? ruleOfTitle(roleOrChat.title) === NUMBERED : rule === NUMBERED;
    if (numbered) return `${role}/${role}-${slot}`;
    return !slot || slot === 1 ? role : `${role}/${role}-${slot}`;
}

// Suffix for per-slot names (worktrees): numbered always "<role>-<n>", firstPlain slot 1 just "<role>".
export const slotName = (chat, slot) =>
    ruleOfTitle(chat.title) === NUMBERED || (slot && slot > 1) ? `${chat.role}-${slot}` : chat.role;
