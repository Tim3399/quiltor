import { removeAllAssistantHistory } from "../../modules/assistant";
import { quiltorClient } from "../../platform";

export type DocumentFamily = "manuscript" | "figures" | "storyboards";

/**
 * Unsaved work kept on this device when a save is refused because the session ended
 * (T-58 P7b, D-102). Keycloak may end a session while the author is typing; every save then
 * answers 401, and a reload or a closed tab would lose what was typed since the last save.
 *
 * One draft per signed-in user, world and document family. A family is the unit the autosave
 * writes, so it is the unit a draft can be restored as: a chapter cut out of the manuscript
 * could not be put back without merging it into whatever the server holds by then. The offer
 * names the chapters and elements the draft changes (see `draftChanges`), which is what the
 * author needs to decide.
 *
 * Stored through the platform's preference store, which a browser keeps across a reload, a
 * closed tab and a restart -- a per-tab session store would not. Every access
 * is guarded: with storage blocked or full, saving behaves exactly as it did before.
 */

const PREFIX = "quiltor.draft.v1";

export interface DraftOwner {
  /** The OIDC subject. Without one (local mode) nothing is ever stored. */
  sub: string;
  worldId: string;
}

export interface StoredDraft<T = unknown> {
  family: DocumentFamily;
  savedAt: number;
  /** The revision the draft was edited on; adopting it saves against exactly this one. */
  baseRevision?: number;
  value: T;
}

function storage() {
  return quiltorClient.platform.preferences;
}

function part(value: string): string {
  return encodeURIComponent(value);
}

export function draftKey(owner: DraftOwner, family: DocumentFamily): string {
  return `${PREFIX}:${part(owner.sub)}:${part(owner.worldId)}:${family}`;
}

function indexKey(sub: string): string {
  return `${PREFIX}:index:${part(sub)}`;
}

function readIndex(sub: string): string[] {
  try {
    const raw = storage().get(indexKey(sub));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

function writeIndex(sub: string, keys: readonly string[]): void {
  try {
    if (keys.length === 0) storage().remove(indexKey(sub));
    else storage().set(indexKey(sub), JSON.stringify([...new Set(keys)]));
  } catch {
    // The index only serves sign-out; a blocked store has nothing to clean up either.
  }
}

/** Keeps `value` as the draft of this family. False when the store refused it. */
export function writeDraft<T>(
  owner: DraftOwner | null,
  family: DocumentFamily,
  value: T,
  baseRevision: number | undefined,
): boolean {
  if (!owner?.sub || !owner.worldId) return false;
  const key = draftKey(owner, family);
  const draft: StoredDraft<T> = { family, savedAt: Date.now(), baseRevision, value };
  try {
    const raw = JSON.stringify(draft);
    storage().set(key, raw);
    // The browser's store swallows a refused write; only what reads back is kept.
    if (storage().get(key) !== raw) return false;
  } catch {
    return false;
  }
  writeIndex(owner.sub, [...readIndex(owner.sub), key]);
  return true;
}

export function readDraft<T>(
  owner: DraftOwner | null,
  family: DocumentFamily,
): StoredDraft<T> | null {
  if (!owner?.sub || !owner.worldId) return null;
  try {
    const raw = storage().get(draftKey(owner, family));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDraft<T>> | null;
    if (
      !parsed ||
      parsed.family !== family ||
      typeof parsed.savedAt !== "number" ||
      parsed.value === undefined ||
      (parsed.baseRevision !== undefined && !Number.isSafeInteger(parsed.baseRevision))
    ) {
      return null;
    }
    return parsed as StoredDraft<T>;
  } catch {
    return null;
  }
}

export function removeDraft(owner: DraftOwner | null, family: DocumentFamily): void {
  if (!owner?.sub || !owner.worldId) return;
  const key = draftKey(owner, family);
  try {
    storage().remove(key);
  } catch {
    // Nothing to do: the draft is either gone or unreachable.
  }
  writeIndex(
    owner.sub,
    readIndex(owner.sub).filter((stored) => stored !== key),
  );
}

/**
 * `writeDraft`, and proof that it is there: read back, it is exactly this value, and signing
 * out would find it. An older draft of the same family is no proof (F-425-1).
 */
export function keepDraft<T>(
  owner: DraftOwner | null,
  family: DocumentFamily,
  value: T,
  baseRevision: number | undefined,
): boolean {
  if (!owner || !writeDraft(owner, family, value, baseRevision)) return false;
  const kept = readDraft(owner, family);
  return (
    kept !== null &&
    kept.baseRevision === baseRevision &&
    JSON.stringify(kept.value) === JSON.stringify(value) &&
    readIndex(owner.sub).includes(draftKey(owner, family))
  );
}

/**
 * Signing out forgets every draft of this user on this device, in every world. The drafts in
 * `except` are not touched at any time; they stay, and so do their index entries.
 */
export function removeAllDrafts(sub: string | undefined, except: readonly string[] = []): void {
  if (!sub) return;
  // By key as well as by index: a draft must go even when the index was lost. What is kept is
  // kept either way, and the index names it.
  const own = storedKeys().filter((key) => {
    const slot = parseKey(key);
    return slot?.holder.kind === "user" && slot.holder.sub === sub;
  });
  const keys = [...new Set([...readIndex(sub), ...own])];
  for (const key of keys) if (!except.includes(key)) removeKey(key);
  writeIndex(
    sub,
    keys.filter((key) => except.includes(key)),
  );
}

/**
 * Signing out leaves nothing of this account's work text on the device: its drafts and
 * its assistant history (T-269 S269-6), in every world.
 */
export function forgetAccountOnDevice(
  sub: string | undefined,
  except: readonly string[] = [],
): void {
  removeAllDrafts(sub, except);
  removeAllAssistantHistory(sub);
}

// -- v2 (T-427): one draft per page, so that tabs do not overwrite each other --------------------

const PREFIX_V2 = "quiltor.draft.v2";
const FAMILIES: readonly DocumentFamily[] = ["manuscript", "figures", "storyboards"];

/** How long an undecided draft stays (D-312; the one place that says so). */
export const DRAFT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
/** How many sent saves a draft names; T-428 fills them. */
const MAX_SAVES = 4;

/** Whose drafts: a signed-in user's, or the one person of a local server. */
export type DraftHolder = { kind: "user"; sub: string } | { kind: "local" };

export interface DraftSlot {
  holder: DraftHolder;
  worldId: string;
  family: DocumentFamily;
  /** The page that wrote it; empty for a v1 draft. */
  page: string;
}

/** A save already sent when the draft was kept, named as the server knows it (T-428). */
export type SaveMark = { writer: string; seq: number };

export interface PageDraft<T = unknown> extends StoredDraft<T> {
  saves?: SaveMark[];
  /** The app that wrote it; another one may hold documents in another shape. */
  appVersion?: string;
}

export interface FoundDraft extends DraftSlot {
  key: string;
  draft: PageDraft;
}

/** Every part is encoded: a colon in an account's subject must not reach another account. */
export function pageDraftKey({ holder, worldId, family, page }: DraftSlot): string {
  const whose = holder.kind === "local" ? "local" : `user:${part(holder.sub)}`;
  return `${PREFIX_V2}:${whose}:${part(worldId)}:${family}:${part(page)}`;
}

function parseKey(key: string): DraftSlot | null {
  const [prefix, ...rest] = key.split(":");
  try {
    if (prefix === PREFIX && rest.length === 3) {
      const [sub, worldId, family] = rest;
      return slotOf({ kind: "user", sub: decodeURIComponent(sub) }, worldId, family, "");
    }
    if (prefix !== PREFIX_V2) return null;
    if (rest[0] === "local" && rest.length === 4)
      return slotOf({ kind: "local" }, rest[1], rest[2], rest[3]);
    if (rest[0] === "user" && rest.length === 5)
      return slotOf({ kind: "user", sub: decodeURIComponent(rest[1]) }, rest[2], rest[3], rest[4]);
  } catch {
    // A key nobody here wrote.
  }
  return null;
}

function slotOf(
  holder: DraftHolder,
  worldId: string,
  family: string,
  page: string,
): DraftSlot | null {
  if (!FAMILIES.includes(family as DocumentFamily)) return null;
  return {
    holder,
    worldId: decodeURIComponent(worldId),
    family: family as DocumentFamily,
    page: decodeURIComponent(page),
  };
}

function storedKeys(): string[] {
  try {
    return storage().keys();
  } catch {
    return [];
  }
}

function removeKey(key: string): void {
  try {
    storage().remove(key);
  } catch {
    // See removeDraft.
  }
}

function sameHolder(a: DraftHolder, b: DraftHolder): boolean {
  if (a.kind === "user" && b.kind === "user") return a.sub === b.sub;
  return a.kind === b.kind;
}

function isSaveMark(value: unknown): value is SaveMark {
  const mark = value as Partial<SaveMark> | null;
  return typeof mark?.writer === "string" && Number.isSafeInteger(mark.seq);
}

/** The newest marks a draft may carry; the oldest goes first. */
export function withSaveMark(saves: readonly SaveMark[] | undefined, mark: SaveMark): SaveMark[] {
  return [...(saves ?? []), mark].slice(-MAX_SAVES);
}

function readKey(key: string, family: DocumentFamily): PageDraft | null {
  try {
    const raw = storage().get(key);
    const parsed = raw ? (JSON.parse(raw) as Partial<PageDraft> | null) : null;
    if (
      !parsed ||
      parsed.family !== family ||
      typeof parsed.savedAt !== "number" ||
      parsed.value === undefined ||
      (parsed.baseRevision !== undefined && !Number.isSafeInteger(parsed.baseRevision))
    ) {
      return null;
    }
    const { saves, ...draft } = parsed as PageDraft;
    const marks = Array.isArray(saves) ? saves.filter(isSaveMark).slice(-MAX_SAVES) : [];
    return marks.length > 0 ? { ...draft, saves: marks } : draft;
  } catch {
    return null;
  }
}

/** Every readable draft of this holder, v1 ones included, the newest first. */
export function listDrafts(holder: DraftHolder): FoundDraft[] {
  const found: FoundDraft[] = [];
  for (const key of storedKeys()) {
    const slot = parseKey(key);
    if (!slot || !sameHolder(slot.holder, holder)) continue;
    const draft = readKey(key, slot.family);
    if (draft) found.push({ ...slot, key, draft });
  }
  return found.sort((a, b) => b.draft.savedAt - a.draft.savedAt);
}

/** Removes exactly one draft, as `listDrafts` found it. */
export function removeFoundDraft({ holder, worldId, family, page, key }: FoundDraft): void {
  if (page === "" && holder.kind === "user") removeDraft({ sub: holder.sub, worldId }, family);
  else removeKey(key);
}

function isExpired(found: FoundDraft, now: number): boolean {
  return found.draft.savedAt < now - DRAFT_LIFETIME_MS;
}

/** Removes this holder's drafts past their lifetime, never one of a page that is still open. */
export function removeExpiredDrafts(
  holder: DraftHolder,
  isAlive: (page: string) => boolean,
  now = Date.now(),
): void {
  for (const found of listDrafts(holder)) {
    if (isExpired(found, now) && !isAlive(found.page)) removeFoundDraft(found);
  }
}

/** Removes this holder's drafts of a world that is gone for good. */
export function removeWorldDrafts(holder: DraftHolder, worldId: string): void {
  for (const key of storedKeys()) {
    const slot = parseKey(key);
    if (slot && slot.worldId === worldId && sameHolder(slot.holder, holder)) removeKey(key);
  }
}

/**
 * Keeps this page's draft. True only when the newest value is really there.
 *
 * When it does not fit, room is made in this order and no other: this holder's expired drafts,
 * then drafts of the same world and family that hold nothing else than the server's version.
 * Anything undecided stays, as does every draft of a page still open: it is as unsaved as this
 * one. A refused write leaves this page's earlier draft in place.
 *
 * A draft with the very text that is to be kept is never removed for it: the write might fail
 * all the same. When nothing fits and such a draft of this or a closed page lies there, the text is kept
 * -- as that draft, on the revision and with the marks it carries. That is safe: adopting it
 * saves against that revision or ends in the comparison, and the text is the same.
 */
export function keepPageDraft(
  slot: DraftSlot,
  draft: Omit<PageDraft, "family" | "savedAt"> & { savedAt?: number },
  {
    isAlive,
    loaded,
    now = Date.now(),
  }: { isAlive: (page: string) => boolean; loaded?: unknown; now?: number },
): boolean {
  const key = pageDraftKey(slot);
  const content: PageDraft = { ...draft, family: slot.family, savedAt: draft.savedAt ?? now };
  let raw: string;
  try {
    raw = JSON.stringify(content);
  } catch {
    return false;
  }
  const write = () => {
    try {
      return storage().setDurable(key, raw);
    } catch {
      return false;
    }
  };
  if (write()) return true;
  const value = JSON.stringify(draft.value);
  const spare = (found: FoundDraft) =>
    found.page !== slot.page && !isAlive(found.page) && JSON.stringify(found.draft.value) !== value;
  const expired = (found: FoundDraft) => isExpired(found, now);
  for (const found of listDrafts(slot.holder))
    if (spare(found) && expired(found)) removeFoundDraft(found);
  if (write()) return true;
  const server = JSON.stringify(loaded);
  const here = (found: FoundDraft) =>
    found.worldId === slot.worldId && found.family === slot.family;
  for (const found of listDrafts(slot.holder))
    if (spare(found) && here(found) && JSON.stringify(found.draft.value) === server)
      removeFoundDraft(found);
  if (write()) return true;
  // An expired one would go before it is offered, an open page's may go with its next save.
  return listDrafts(slot.holder).some(
    (found) =>
      here(found) &&
      (found.key === key || !isAlive(found.page)) &&
      !expired(found) &&
      JSON.stringify(found.draft.value) === value,
  );
}

type Named = { id?: unknown; [key: string]: unknown };

const COLLECTIONS: Record<DocumentFamily, readonly { key: string; label: string }[]> = {
  manuscript: [{ key: "chapters", label: "title" }],
  figures: [{ key: "nodes", label: "name" }],
  storyboards: [
    { key: "boards", label: "title" },
    { key: "nodes", label: "label" },
  ],
};

function entries(document: unknown, key: string): Map<string, Named> {
  const list = (document as Record<string, unknown> | null)?.[key];
  const result = new Map<string, Named>();
  if (!Array.isArray(list)) return result;
  for (const item of list) {
    if (item && typeof item === "object" && typeof (item as Named).id === "string") {
      result.set((item as Named).id as string, item as Named);
    }
  }
  return result;
}

/**
 * What a draft changes against the version loaded now: the names of the chapters (manuscript),
 * elements (figures) or boards and cards (storyboards) that differ, were added or were
 * removed. This is what the offer shows, so the author knows what adopting it touches.
 */
export function draftChanges(
  family: DocumentFamily,
  draft: unknown,
  loaded: unknown,
  untitled: string,
): string[] {
  const names: string[] = [];
  for (const { key, label } of COLLECTIONS[family]) {
    const mine = entries(draft, key);
    const theirs = entries(loaded, key);
    for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
      const a = mine.get(id);
      const b = theirs.get(id);
      if (a && b && JSON.stringify(a) === JSON.stringify(b)) continue;
      const name = String((a ?? b)?.[label] ?? "").trim();
      names.push(name || untitled);
    }
  }
  return names;
}
