import { quiltorClient } from "../../platform";
import { type DocumentFamily, listDrafts, type PageDraft } from "./draftStore";

/** Drafts as the tests of the app put them down and look for them. */

type Owner = { sub: string; worldId: string };

const INDEX = "quiltor.draft.v1:index:";

/** A draft as it was kept up to 3.26.2; the app itself writes none any more. */
export function seedV1Draft(
  owner: Owner,
  family: DocumentFamily,
  value: unknown,
  baseRevision: number | undefined,
): void {
  const { preferences } = quiltorClient.platform;
  const key = `quiltor.draft.v1:${encodeURIComponent(owner.sub)}:${encodeURIComponent(owner.worldId)}:${family}`;
  const index = `${INDEX}${encodeURIComponent(owner.sub)}`;
  preferences.set(key, JSON.stringify({ family, savedAt: Date.now(), baseRevision, value }));
  const keys = JSON.parse(preferences.get(index) ?? "[]") as string[];
  preferences.set(index, JSON.stringify([...new Set([...keys, key])]));
}

/** Every key of a draft, whoever kept it. */
export function draftKeys(): string[] {
  return quiltorClient.platform.preferences
    .keys()
    .filter((key) => key.startsWith("quiltor.draft.") && !key.includes(":index:"));
}

/** The newest draft of this account, world and family, whichever page kept it. */
export function keptDraft(owner: Owner, family: DocumentFamily): PageDraft | null {
  return (
    listDrafts({ kind: "user", sub: owner.sub }).find(
      (found) => found.worldId === owner.worldId && found.family === family,
    )?.draft ?? null
  );
}
