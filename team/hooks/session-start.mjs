// SessionStart hook (startup, resume, clear, compact, fork):
// registers the chat in the registry and tells it which role it has and where its work state is.
// After clear and compact this is the anchor that restores the role.
// After a clear it also writes the clear entry in compact-log.jsonl (T-145, F-145-1; see context.mjs).
// It refreshes <KB>/team/status.json (T-149, status-file.mjs), silently.

import {
    readInput,
    hostId,
    registerTitle,
    readRegistry,
    backupBrokenRegistry,
    holderOf,
    foreignProject,
    PROJECT,
    abovePool,
    workStatePath,
    chatOf,
    kbLine,
    KB,
    KB_SOURCE,
    REGISTRY,
    roles,
} from "./lib.mjs";
import { leadOf, leadsOf, poolFile, titleBase } from "./pools.mjs";
import { readSends } from "./sends.mjs";
import { clearedBeforeStart, recordClear } from "./context.mjs";
import { refreshStatus } from "./status-file.mjs";
import { LANGUAGE_RULE } from "../sync-rules.mjs";

const input = readInput();
const id = hostId();
const source = input.source ?? "startup";

let entry = null;
const { reg, broken } = readRegistry();
if (broken) {
    // Do not overwrite, only back up. Message on stderr and in the context below.
    process.stderr.write(
        `Team hook: ${REGISTRY} is broken (${broken}) and stays unchanged.${id ? ` Chat ${id} was not registered.` : ""}\n`,
    );
    backupBrokenRegistry();
} else if (id) {
    const known = reg[id];
    // T-145, F-145-1: the clear entry for the large-context rule, written here once the clear has happened (before
    // registerTitle stores the new session_id). Never blocks: recordClear reports write errors on stderr only.
    if (clearedBeforeStart(known, input)) recordClear(KB, id, known.title ?? null);
    entry = registerTitle(id, input.session_title ?? known?.title ?? null, {
        sessionId: input.session_id ?? null,
        cwd: input.cwd ?? null,
    });
}

const lines = [kbLine({ path: KB, source: KB_SOURCE })];
if (broken) {
    lines.push(
        `Attention: the team registry ${REGISTRY} is broken (${broken}) and was not changed. Managing other chats is blocked. Tell the user at the start of your next answer.`,
    );
} else if (!entry?.role) {
    lines.push(
        `Team: this chat has no team role (title: ${entry?.title ?? "unknown"}). Tools for managing other chats are blocked for it.`,
    );
} else {
    const chat = chatOf(entry.role);
    const state = workStatePath(entry);
    lines.push(
        `Team: this chat is "${entry.title}" (role ${entry.role}). Your work state: ${state}`,
    );
    // A chat above its pool (T-168 What 4): a shrunk pool (a) or a requested slot (b, c). Every team chat has a
    // claim file, so the case comes from the slot and the config range of the pool setting, not from the claim.
    const above = abovePool(entry);
    if (above) {
        const base = titleBase(entry.title, PROJECT) ?? entry.title;
        // release refuses the holder and every role but the lead of the slot (D-V060-1), so the hint names the lead
        // T-147: a department worker names its lead ("the Art Lead"); critics and the like the Orchestrator
        const leadChat = leadOf(roles, entry.role);
        const lead = leadChat ? `the ${leadChat.title}` : "the Orchestrator";
        const rel = `When it is no longer needed, ${lead} archives the chat and gives the slot back with node team/bootstrap.mjs release --title "${base}"; this chat never runs release itself`;
        const range = above.range;
        if (above.key && range && entry.slot <= range.max)
            lines.push(
                `Attention: "${entry.title}" lies above the pool (${above.key} is ${above.pool}). The chat keeps its role. ${rel}. To keep the slot instead, set ${above.key} to ${entry.slot} in team/team.config.json.`,
            );
        else {
            const pool = above.key
                ? `${above.key} is ${above.pool}`
                : `the ${entry.role} pool is ${above.pool} (no setting)`;
            lines.push(
                `Attention: "${entry.title}" is a requested slot above the pool (${pool}, maximum ${above.max}). The chat keeps its role. ${rel}.`,
            );
        }
    }
    const foreign = foreignProject(entry);
    if (foreign)
        lines.push(
            `Attention: the title names project "${foreign.old}", the current project name is "${PROJECT}". The chat keeps its role; rename it to "${foreign.base} - ${PROJECT}" (set_session_title). Tell the user at the start of your next answer.`,
        );
    const dup = holderOf(entry.title, id);
    if (dup)
        lines.push(
            `Attention: the title "${entry.title}" is also registered for ${dup}. Report this to the user.`,
        );

    const reread = {
        clear: "The context was cleared.",
        resume: "The session was resumed.",
        fork: "This is a fork of another session.",
    }[source];
    const must = [state];
    if (entry.role === "orchestrator")
        must.push(`${KB}/orchestrator/roadmap.md`, `${KB}/orchestrator/taskboard.md`);
    // T-147: every lead reads the pool file of each of its worker roles (the Implementer: implementer/dev-pool.json)
    const ownLead = leadsOf(roles).find((l) => l.role === entry.role);
    for (const worker of ownLead?.manages ?? []) must.push(poolFile(KB, ownLead.role, worker));
    if (source === "compact") {
        // After compaction details are missing: the work state is the memory (D-42/D-43).
        lines.push(
            `The context was compacted. Read your work state (${state}) first and continue with its next step.`,
        );
        if (must.length > 1)
            lines.push(
                `Then read: ${must.slice(1).join(", ")}. Do not rely on memories from the conversation.`,
            );
    } else if (reread)
        lines.push(
            `${reread} Read first: ${must.join(", ")}. Do not rely on memories from the conversation.`,
        );
    else
        lines.push(
            `Read now: ${must.join(", ")}, and continue with the next step if your work state has one.`,
        );

    lines.push(
        `Addressing: reach chats by session ID from ${KB}/team/registry.json (SendMessage to the local_… ID, send_message as fallback).`,
    );
    // The language rule, broken often right after a clear (R-8a X-2; D-66 point 3)
    lines.push(`Language: ${LANGUAGE_RULE}`);
    lines.push(
        `Sends since user input: ${id ? readSends(KB, id) : 0} (counted by the send-counter hook).`,
    );

    if (
        input.model &&
        chat?.models?.length &&
        !chat.models.some((m) => input.model.toLowerCase().includes(m.toLowerCase()))
    ) {
        lines.push(
            `Attention: this chat runs on ${input.model}, the role requires ${chat.models.join(" or ")}. Tell the user at the start of your next answer.`,
        );
    }
}

// T-149: refresh <KB>/team/status.json (registry and work state may have changed); silent, never changes the output
if (!broken) refreshStatus(KB, { roles, project: PROJECT });

process.stdout.write(
    JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: lines.join("\n") },
    }),
);
