// PreToolUse hook ("gatekeeper") for the app's chat management and for starting subagents.
//
// Rights matrix: see AGENTS.md, section 'Chat permissions'. In addition the code does this:
//   - Fast mode is blocked like delete, permission mode and cloud move (settings deny list);
//     every other management tool not handled below is denied for team chats.
//   - Remote Control (T-138, D-138): every chat may turn it on for itself and for chats it may manage, never off.
//   - Team chats do not manage routines (mcp__scheduled-tasks__*).
//   - Clearing checks the work state (checkWorkState) and the context size (T-145: only a compaction since the last
//     clear allows it, see context.mjs), archiving checks the dev pool (busy slots stay). This hook only checks:
//     session-start.mjs writes the clear entry once the clear has happened (F-145-1), so a rejected clear can retry.
// Branch names (D-60, D-57-1): Bash and PowerShell calls that create or rename a branch (branchTargets in
// branch-name.mjs) are denied when a name breaks the branch convention (checkBranchName). Like the user config check
// this runs before lib.mjs is loaded, so it works with a broken team config.
//
// Subagents (T-167, D-167-2): a call whose hook input has a non-empty agent_type comes from a subagent. Subagents never
// manage chats, sessions or routines and start no workflows (in every project, under every parent), and they send only
// to their parent ("main") or to agents of their own tree. Like the branch check this runs before lib.mjs is loaded:
// a broken team config still denies a subagent's management call and never blocks a main chat's SendMessage,
// Workflow call or a mcp__ccd_session__* tool other than the three below. Only the Agent lists of subagents
// (roles.json agents[]) need lib.mjs. Subagents are not stopped from running bootstrap.mjs claim, release or lock
// (D-244): the role texts forbid it, and a lock is bound to the token of its take.
// Sessions (T-169, D-169-1): start_session, dismiss_task and hand_off_to_session of main chats need the caller's role
// (checkSessionTool): only the Orchestrator and the leads with workers start, propose or hand off sessions, always in
// this project and without an app worktree; other team roles never do; chats without a role are left alone. A broken
// team config (lib.mjs ends with exit 2) or a broken registry denies the three tools for every caller (fail closed); a
// missing registry counts as "no role".
// Departments (T-147, decision 8): lead rights come from roles.json (leadsOf in pools.mjs: lead true + manages; the
// Implementer without "manages" counts as the lead of dev). A lead manages, archives and supervises only the internal
// roles of its manages; a lead without workers gets no session tools. A registry role that is not in roles.json (a
// department switched off) keeps no rights: subagents, sessions, routines, managing and clearing are denied with a text naming the role,
// and a target with such a role is not manageable. A multi-family lead (multiFamily true) clears only with
// "Open families:" present and empty (decision 7, checkWorkState).
//
// Only "deny" is printed. Allowed calls pass on silently to the normal permission check
// (which holds the matching allow rules).

import fs from "node:fs";
import path from "node:path";
import { BRANCH_HINT, IMPLICIT_HINT, branchTargets, checkBranchName } from "./branch-name.mjs";
import { WRITE_TOOLS, deny, fail, readHookInput, userConfigWrite } from "./user-config.mjs";
import {
    idPart,
    normalizeStatus,
    parseOpenFamilies,
    readFieldValues,
    readWorkState,
} from "./work-state.mjs";
import { POOL_LIMITS, leadsOf, poolFile } from "./pools.mjs";
import { contextState } from "./context.mjs";

// Write calls are checked only by the user config guard. It needs neither team.config.json nor roles.json:
// a broken team config must not block Bash/Edit/Write (otherwise no chat could repair it). lib.mjs (loads
// both files and stops with exit 2 on errors) is therefore loaded only for all other tools.
// Every unexpected error blocks (exit 2) instead of letting the call pass silently.
// Dev pool status values: busy, free, broken. Pools written before 0.4.0 use belegt, frei, defekt (F-69-5).
// Only a busy slot blocks archiving; free and broken slots may be archived.
const POOL_BUSY = ["busy", "belegt"];
// T-153: deny text for the Orchestrator's own clear_session
// T-167: tools a subagent never calls, and the agent ids a subagent may send to
const SUBAGENT_DENIED =
    /^(mcp__ccd_session_mgmt__|mcp__ccd_session__|mcp__scheduled-tasks__)|^Workflow$/;
const AGENT_ID = /^a[0-9a-f]{16,}$/;

// T-169: the session tools checked by role; every other mcp__ccd_session__* tool stays on the fast path
const SESSION_CHECKED = /^mcp__ccd_session__(start_session|dismiss_task|hand_off_to_session)$/;
const SESSION_OFFER = "Team chats get new tasks by message, not by an offer card (T-169).";
// start_session fields that leave this project or create an app worktree (value test per field)
const SESSION_PLACE = {
    cwd: (v) => v != null,
    host: (v) => v != null,
    target: (v) => v != null && v !== "local",
    environment: (v) => v != null,
    repository: (v) => v != null,
    preset: (v) => v != null,
    branch_name: (v) => v != null,
    source_branch: (v) => v != null,
    use_worktree: (v) => v === true,
    context: (v) => v === "fork",
};
const ORCHESTRATOR_NO_CLEAR =
    "The Orchestrator never clears itself (T-153): enter the new assignment as `Assignment:` and keep working; compaction is the app's job.";

let input, lib;
try {
    input = readHookInput();
    const tool = input.tool_name ?? "";
    const configWrite = userConfigWrite(tool, input.tool_input ?? {}, input.cwd);
    if (configWrite) {
        deny(
            `The user's global configuration is off limits (AGENTS.md): ${configWrite}. Write only into the project, e.g. into the repo's .claude/.`,
        );
    }
    // Branch convention: the first name that breaks it is denied. worktree-agent-<hash> of a subagent is created by
    // the harness outside any tool call; created through the shell, a worktree-… name is denied like every other
    // non-conformant name, the rename git branch -m <old> <conformant name> passes (see branchTargets).
    if (tool === "Bash" || tool === "PowerShell") {
        const implicit = new Set();
        for (const name of branchTargets(input.tool_input?.command, implicit)) {
            const reason = checkBranchName(name);
            const how = implicit.has(name) ? ` ${IMPLICIT_HINT}` : "";
            if (reason) deny(`Branch "${name}" is not allowed: ${reason}.${how} ${BRANCH_HINT}`);
        }
    }
    const agentType = typeof input.agent_type === "string" ? input.agent_type.trim() : "";
    if (WRITE_TOOLS.includes(tool)) process.exit(0);
    if (agentType) {
        if (SUBAGENT_DENIED.test(tool))
            deny(`Subagents do not manage chats or sessions (${tool}).`);
        if (tool === "SendMessage") {
            const to = String(input.tool_input?.to ?? "");
            if (to === "main" || AGENT_ID.test(to)) process.exit(0);
            deny(
                `A subagent sends only to its parent ("main") or to agents of its own tree, not to "${to}".`,
            );
        }
    } else if (
        tool === "SendMessage" ||
        tool === "Workflow" ||
        (tool.startsWith("mcp__ccd_session__") && !SESSION_CHECKED.test(tool))
    ) {
        process.exit(0);
    }
    lib = await import("./lib.mjs");
} catch (e) {
    fail(`policy.mjs aborted: ${e?.stack ?? e}`);
}
const {
    hostId,
    readRegistry,
    roleForTitle,
    holderOf,
    titleKey,
    entryKey,
    chatOf,
    agentOf,
    roles,
    workStatePath,
    taskFamily,
    KB,
    REGISTRY,
} = lib;

// T-147 (decision 8): the leads from roles data; session tools for the Orchestrator and the leads with workers
const LEADS = leadsOf(roles);
// code team first (the Implementer), then the departments in roles.json order
const WORKER_LEADS = LEADS.filter((l) => l.manages.length).sort(
    (a, b) => Number(b.role === "implementer") - Number(a.role === "implementer"),
);
const SESSION_LEADS = ["orchestrator", ...WORKER_LEADS.map((l) => l.role)];
// "the A and the B", "the A, the B and the C"
const theList = (titles) => {
    const t = titles.map((s) => `the ${s}`);
    return t.length < 2 ? t.join("") : `${t.slice(0, -1).join(", ")} and ${t.at(-1)}`;
};
const SESSION_NON_LEAD = `Only ${theList(["Orchestrator", ...WORKER_LEADS.map((l) => l.title)])} start, propose or hand off sessions (T-169).`;
const ARCHIVE_RULE =
    WORKER_LEADS.length === 1
        ? `Only ${theList([WORKER_LEADS[0].title])} archives, and only ${WORKER_LEADS[0].manages.join(" and ")} chats.`
        : `Only a lead archives, and only the chats of its own workers (${WORKER_LEADS.map((l) => `${l.title}: ${l.manages.join(", ")}`).join("; ")}).`;
// F-147-3, F-147-6: a registry role that roles.json does not know (its department was switched off)
const unknownRoleText = (role) =>
    `The role ${role} is not in team/roles.json (its department may be switched off). This chat keeps no team rights: switch the department on again in team/team.config.json and run agent-team update, or the user archives this chat.`;
const unknownTargetText = (target) =>
    `"${target.title}" has the role ${target.role}, which is not in team/roles.json (its department may be switched off): it is not manageable. Switch the department on again, or the user archives the chat.`;

try {
    main();
} catch (e) {
    fail(`policy.mjs aborted: ${e?.stack ?? e}`);
}

function main() {
    const tool = input.tool_name ?? "";
    const args = input.tool_input ?? {};

    const id = hostId();
    const { reg, missing, broken } = readRegistry();
    const caller = id ? reg[id] : null;
    const callerRole = caller?.role ?? null;
    const unknownCaller = callerRole && !chatOf(callerRole) ? unknownRoleText(callerRole) : null;
    const callerLead = LEADS.find((l) => l.role === callerRole) ?? null;

    const READ_ONLY = [
        "list_sessions",
        "get_session",
        "list_events",
        "search_session_transcripts",
        "send_message",
    ];
    // A chat setting itself up (team setup) stays possible without a readable registry.
    // Clearing is not part of it: without a registry the role is unknown, so clear_session blocks (see below).
    const SELF_SETUP = ["set_session_title", "set_session_output_style"];

    // ---------- Subagents ----------
    // A subagent caller (agent_type, T-167): only under a parent with a team role, its list is roles.json
    // agents[<agent_type>].subagents; a type without an entry starts nothing (fail closed). Main chats: chat.subagents.
    const agentType = typeof input.agent_type === "string" ? input.agent_type.trim() : "";
    if (tool === "Agent" && agentType) {
        if (callerRole) {
            const allowed = agentOf(agentType)?.subagents ?? [];
            const type = (args.subagent_type || "general-purpose").toLowerCase();
            if (!allowed.some((a) => String(a).toLowerCase() === type)) {
                deny(
                    `The agent ${agentType} may start only these subagents: ${allowed.length ? allowed.join(", ") : "none"}. Requested was "${type}".`,
                );
            }
        }
        process.exit(0);
    }
    if (tool === "Agent") {
        // F-147-3: a role that roles.json does not know starts no subagent (fail closed)
        if (unknownCaller) deny(unknownCaller);
        const allowed = callerRole ? (chatOf(callerRole)?.subagents ?? []) : [];
        if (callerRole && allowed.length) {
            const type = (args.subagent_type || "general-purpose").toLowerCase();
            if (!allowed.some((a) => a.toLowerCase() === type)) {
                deny(
                    `The role ${callerRole} may start only these subagents: ${allowed.join(", ")}. Requested was "${type}".`,
                );
            }
        }
        process.exit(0);
    }

    // ---------- Routines ----------
    // Team chats do not manage routines. Chats without a role are left alone.
    if (tool.startsWith("mcp__scheduled-tasks__")) {
        if (unknownCaller) deny(unknownCaller);
        if (callerRole) deny("Routines are not meant for team chats.");
        process.exit(0);
    }

    // ---------- Sessions (T-169) ----------
    if (SESSION_CHECKED.test(tool)) {
        checkSessionTool(tool, args, callerRole, broken, unknownCaller);
        process.exit(0);
    }

    // ---------- Chat management ----------
    // Everything outside chat management (e.g. ListAgents, SendMessage) passes the gatekeeper.
    if (!tool.startsWith("mcp__ccd_session_mgmt__")) process.exit(0);
    const action = tool.replace(/^mcp__ccd_session_mgmt__/, "");
    if (READ_ONLY.includes(action)) process.exit(0);

    const self = args.session_id === "self" || (id && args.session_id === id);

    if (action === "set_remote_control" && args.enabled !== true)
        deny("Only the user turns Remote Control off. Agents may only turn it on (enabled: true).");

    // Without a readable registry roles are unknown: self setup allowed, managing other chats blocked.
    if (missing || broken) {
        // With a broken registry holderOf sees nobody: a taken role title would be given out twice.
        if (broken && self && action === "set_session_title") {
            fail(
                `Rename blocked: the team registry ${REGISTRY} is broken (${broken}), taken titles cannot be checked. The user must repair it.`,
            );
        }
        if (self && (SELF_SETUP.includes(action) || action === "set_remote_control"))
            process.exit(0);
        if (self && action === "clear_session") {
            fail(
                `Clear blocked: the team registry ${REGISTRY} ${broken ? `is broken (${broken})` : "is missing"}, the role of this chat is unknown.`,
            );
        }
        deny(
            broken
                ? `The team registry ${REGISTRY} is broken (${broken}). Managing other chats is blocked until the user repairs it.`
                : `The team registry ${REGISTRY} is missing. Managing other chats is blocked until the chats have registered.`,
        );
    }
    const targetId = self ? id : args.session_id;
    const target = targetId ? reg[targetId] : null;
    const targetChat = target?.role ? chatOf(target.role) : null;
    const internal = targetChat && !targetChat.external && !targetChat.main;

    // May the caller manage this other chat?
    // Only exception for external chats: during team setup the Orchestrator may set exactly the planned model and effort.
    function mayManage() {
        if (unknownCaller) return unknownCaller;
        if (!target?.role)
            return `The target chat is not registered with a role in the team registry.`;
        if (!targetChat) return unknownTargetText(target);
        if (targetChat.external) {
            const setup =
                callerRole === "orchestrator" &&
                ((action === "set_session_model" &&
                    (targetChat.models_order ?? [targetChat.model]).includes(args.model)) ||
                    (action === "set_session_effort" && args.effort === targetChat.effort));
            if (!setup)
                return `"${target.title}" is external. Only the user changes external chats (${externalTitles()}). Exception: model and effort from team/roles.json, set by the Orchestrator during team setup.`;
            return null;
        }
        if (callerRole === "orchestrator" && internal) return null;
        if (callerLead?.manages.includes(target.role) && internal) return null;
        return `The role ${callerRole ?? "(none)"} may not manage "${target.title}".`;
    }

    switch (action) {
        case "clear_session":
            if (!self) deny('Chats clear only themselves (session_id "self").');
            // T-153: the Orchestrator is the only chat with the whole course of the project; it never clears itself.
            if (callerRole === "orchestrator") deny(ORCHESTRATOR_NO_CLEAR);
            // The rule applies to team chats. A chat without a role (no team chat) still clears itself freely.
            if (callerRole) {
                // F-147s3-1: a role gone from roles.json does not clear (its open families would be lost)
                if (unknownCaller) deny(unknownCaller);
                checkWorkState(caller, chatOf(callerRole)?.multiFamily === true);
                checkContext(id);
            }
            break;

        case "set_session_title": {
            if (!self) deny("Chats rename only themselves.");
            const wanted = roleForTitle(args.title);
            // T-155: "Dev 3" and "Dev 3 - <project>" are the same role title (titleKey); a chat that kept its role
            // under a former project's suffix compares with its role title (entryKey, F-155-4)
            if (callerRole && (!wanted || titleKey(wanted.title) !== entryKey(caller))) {
                deny(`This chat is "${caller.title}" and keeps its role title.`);
            }
            if (wanted) {
                // A chat without a role may take a free role title (team setup through the user's start message).
                // A chat that already has a role keeps it (see above). Duplicate titles are never allowed.
                const holder = holderOf(wanted.title, id);
                if (holder)
                    deny(
                        `The title "${wanted.title}" is already taken by another chat (${holder}).`,
                    );
            }
            break;
        }

        case "set_session_output_style": {
            const roleStyle = targetChat?.style;
            if (self) {
                if (unknownCaller) deny(unknownCaller);
                if (callerRole && args.style !== chatOf(callerRole).style)
                    deny(`The role ${callerRole} uses the style "${chatOf(callerRole).style}".`);
                if (!callerRole && roles.chats.some((c) => c.style === args.style))
                    deny("A role style fits only a chat with a role title. Rename first.");
                break;
            }
            const why = mayManage();
            if (why) deny(why);
            if (args.style !== roleStyle)
                deny(
                    `"${target.title}" belongs to the role ${target.role} and gets only the style "${roleStyle}".`,
                );
            break;
        }

        case "set_session_model":
        case "set_session_effort":
        case "stop_session": {
            if (self) break; // the app refuses this for its own session anyway
            const why = mayManage();
            if (why) deny(why);
            if (action === "set_session_model") {
                const allowedModels = targetChat.models ?? [];
                if (
                    allowedModels.length &&
                    !allowedModels.some((m) =>
                        String(args.model).toLowerCase().includes(m.toLowerCase()),
                    )
                ) {
                    deny(
                        `Only these models are planned for the role ${target.role}: ${allowedModels.join(", ")}.`,
                    );
                }
            }
            break;
        }

        case "set_remote_control": {
            if (self) break;
            const why = mayManage();
            if (why) deny(why);
            break;
        }

        case "archive_session": {
            if (self) deny("A chat does not archive itself.");
            if (unknownCaller) deny(unknownCaller);
            if (target?.role && !targetChat) deny(unknownTargetText(target));
            // T-147: a lead archives only the internal roles of its manages (Implementer → dev)
            if (!callerLead?.manages.includes(target?.role) || !internal) deny(ARCHIVE_RULE);
            const pool = readPool(callerLead.role, target.role);
            const slot = pool?.slots?.find(
                (s) => s.title && titleKey(s.title) === entryKey(target),
            );
            if (POOL_BUSY.includes(String(slot?.status ?? "").toLowerCase()))
                deny(
                    `"${target.title}" is listed as busy in the ${target.role} pool. Finish the work and free the slot first.`,
                );
            break;
        }

        default:
            deny(`The tool ${action} is not meant for team chats.`);
    }
    process.exit(0);
}

// I-1 of T-169: start_session, dismiss_task and hand_off_to_session by the caller's role. Denies or returns.
function checkSessionTool(tool, args, callerRole, broken, unknownCaller) {
    if (broken)
        deny(
            `The team registry ${REGISTRY} is broken (${broken}). Starting, proposing and handing off sessions is blocked until the user repairs it.`,
        );
    if (!callerRole) return;
    if (unknownCaller) deny(unknownCaller);
    const action = tool.replace(/^mcp__ccd_session__/, "");
    if (!SESSION_LEADS.includes(callerRole)) {
        if (action === "start_session" && args.initiation === "offer") deny(SESSION_OFFER);
        deny(SESSION_NON_LEAD);
    }
    if (action !== "start_session") return;
    const place = Object.keys(SESSION_PLACE).filter((k) => SESSION_PLACE[k](args[k]));
    if (place.length)
        deny(
            `Team sessions start in this project, without an app worktree (T-169): leave out ${place.join(", ")}.`,
        );
    if (args.initiation == null && args.proposal_id == null)
        deny(
            'start_session: initiation missing (T-169). Pass initiation "user_asked", "own_initiative" or "offer", or the proposal_id of a card.',
        );
}

// A team chat clears itself only when its work state is free and already names the next assignment,
// that assignment belongs to another task family than "Assignment:", and the family of "Assignment:" is
// listed as "Completed:". Without an "Assignment:" with a recognizable ID (first assignment) the last two
// conditions do not apply. Otherwise exit 2 with what is missing. When in doubt the hook blocks; a stuck
// chat goes through the user.
// A multi-family lead (T-147, decision 7) holds several families at once: in place of the last two conditions it
// clears only when "Open families:" is present and lists no family ("–", "none" or empty); a missing field or a
// value without recognizable family IDs blocks (fail closed). A work state of any other role that has the line gets
// the same check in addition to the usual rules (F-147s3-1).
// English and German keys are read (work-state.mjs); the English value wins. Messages are English (T-61).
function checkWorkState(entry, multiFamily = false) {
    const file = workStatePath(entry);
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    } catch (e) {
        fail(`Clear blocked: no readable work state at ${file} (${e.message}).`);
    }
    const fields = readWorkState(text);
    // Only the own line of an assignment field carries its ID (a following block is no ID source).
    const firstLine = (name) => fields[name]?.value.split("\n")[0];
    const missing = [];
    if (normalizeStatus(fields.Status?.value) !== "free") missing.push('"Status: free"');
    const next = idPart(firstLine("New assignment"));
    const nextFamily = taskFamily(next);
    if (!nextFamily)
        missing.push(
            'a line "New assignment:" with an assignment ID (e.g. T-12, Review T-16 round 1, V-0.3.0)',
        );
    if (multiFamily && !fields["Open families"])
        missing.push('"Open families:" (a multi-family lead clears only with no open family)');
    if (missing.length)
        fail(`Clear blocked: the work state ${file} is missing ${missing.join(" and ")}.`);

    // F-147s3-1: the line counts whenever it is there, whatever roles.json says (fail closed)
    if (multiFamily || fields["Open families"]) {
        const value = firstLine("Open families").trim();
        const open = parseOpenFamilies(value, taskFamily);
        if (!open)
            fail(
                `Clear blocked: "Open families: ${value}" has no recognizable family IDs (e.g. T-12, T-20 or –), so the work state ${file} counts as having open families.`,
            );
        if (open.length)
            fail(
                `Clear blocked: the work state ${file} has open families ${open.join(", ")}. A multi-family lead clears only when every family is completed ("Open families: –").`,
            );
    }
    if (multiFamily) return;

    const family = taskFamily(idPart(firstLine("Assignment")));
    if (!family) return; // no current assignment ("–", "none", empty, no line): like the first assignment
    if (family === nextFamily) {
        fail(
            `Clear blocked: "New assignment: ${next}" belongs to the same task family ${family} as "Assignment:". Enter it as the new "Assignment:" and keep working without clearing.`,
        );
    }
    // "Completed:" is a single-line field: only the rest of each "Completed:" line counts.
    const done = readFieldValues(text, "Completed").map(taskFamily);
    if (!done.includes(family)) {
        fail(
            `Clear blocked: the work state ${file} is missing "Completed: ${family}". Without the sender's completion notice the context of ${family} is kept.`,
        );
    }
}

// T-145: a chat with a small context (no compaction since its last clear) gains nothing from clearing and starts the
// new assignment at once. Only a check: the clear entry is written by session-start.mjs when the clear has happened
// (F-145-1), so a clear the app rejects or the user declines leaves the context large and the retry is allowed.
function checkContext(id) {
    const state = contextState(KB, id);
    if (!state.large) {
        fail(
            `Clear blocked: Context is small (compaction ${state.compactedAt ?? "none"}, last clear ${state.clearedAt ?? "never"}). Do not clear: enter the new assignment as "Assignment:", set "Status: working", delete "New assignment:", "New assignment (verbatim):" and "Completed:", and start at once without READY/START.`,
        );
    }
}

// Base titles of the external chats for messages, "…" marks a role with a pool: "Critic…, Advisor".
function externalTitles() {
    return roles.chats
        .filter((c) => c.external)
        .sort((a, b) => Number(!POOL_LIMITS[a.role]) - Number(!POOL_LIMITS[b.role]))
        .map((c) => (POOL_LIMITS[c.role] ? `${c.title}…` : c.title))
        .join(", ");
}

// Pool file of a lead's worker role (pools.mjs poolFile: implementer/dev-pool.json for the code team)
function readPool(lead, worker) {
    try {
        return JSON.parse(fs.readFileSync(poolFile(KB, lead, worker), "utf8"));
    } catch {
        return null;
    }
}
