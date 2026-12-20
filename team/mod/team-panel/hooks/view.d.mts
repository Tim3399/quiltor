// Types of view.mjs for register.tsx (T-152). view.mjs stays plain JavaScript so node --test can import it;
// this file declares only its exports. The contract is in the header of view.mjs: change both together.

export type Level = "normal" | "warn" | "blocked" | "dim";
export type Row = { text: string; level: Level };
export type Section = { title: string; rows: Row[] };
export type Budget = { n: number };

export type View = {
    kind: "role" | "team";
    role: string | null;
    title: string | null;
    budget: Budget | null;
    sections: Section[];
};

export type KbPath = { path: string; source: "override" | "config" | "local" | "default" };

// status: parsed status.json, checked field by field inside view.mjs
export function buildView(
    status: unknown,
    sends: Record<string, number> | null,
    sessionId: string | null,
): View;
export function budgetOf(n: number): Budget;
export function teamProject(facts: {
    kb: string | null;
    statusExists: boolean;
    registryExists: boolean;
}): { active: boolean; reason: string | null };
export function renderText(view: View): string;
// config, local: parsed JSON of the two team config files, or null
export function resolveKb(values: {
    override?: string | null;
    config: { kbRoot?: unknown; project?: { name?: unknown } } | null;
    local: { kbRoot?: unknown } | null;
    home?: string | null;
}): KbPath | null;
export function gitdirOf(dotGitText: string | null): string | null;
export function mainCheckoutOf(
    dir: string,
    gitdir: string | null,
    commondirText: string | null,
): string;
