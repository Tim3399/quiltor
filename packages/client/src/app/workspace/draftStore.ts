import { removeAllAssistantHistory } from "../../modules/assistant";
import { isSameDocumentV1, quiltorClient } from "../../platform";

export type DocumentFamily = "manuscript" | "figures" | "storyboards";

/**
 * Unsaved work kept on this device (T-58 P7b, D-102, T-427): the server did not confirm a
 * save, or the page is going while something is unsaved. A reload or a closed tab would lose
 * what was typed since the last save.
 *
 * One draft per holder, world, document family and page. A family is the unit the autosave
 * writes, so it is the unit a draft can be restored as: a chapter cut out of the manuscript
 * could not be put back without merging it into whatever the server holds by then. The offer
 * names the chapters and elements the draft changes (see `draftChanges`), which is what the
 * author needs to decide.
 *
 * Stored through the platform's preference store, which a browser keeps across a reload, a
 * closed tab and a restart -- a per-tab session store would not. Every access
 * is guarded: with storage blocked or full, saving behaves exactly as it did before.
 */

// One draft per account, world and family, as it was kept up to 3.26.2. Read, offered and
// removed, never written any more.
const PREFIX = "quiltor.draft.v1";

export interface DraftOwner {
  /** The OIDC subject. */
  sub: string;
  worldId: string;
}

interface StoredDraft<T = unknown> {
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
  forgetMarks({ kind: "user", sub }, except);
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
/** A title is there to be recognised; a draft must not grow by it. */
const MAX_WORLD_TITLE = 200;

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
  /** What the world was called, for where nothing else can say. */
  worldTitle?: string;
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
  dropMark(key);
}

/**
 * A draft that goes takes its mark and its index entry along; an empty list or index goes as a
 * whole. After a taking over nothing of the draft is left, also when signing out again after
 * the session had ended (`leaveEndedSession`) kept it with unsaved text (D-CI-49612601438-2).
 */
function dropMark(key: string): void {
  const slot = parseKey(key);
  if (!slot) return;
  if (slot.holder.kind === "user") {
    const { sub } = slot.holder;
    const index = readIndex(sub);
    if (index.includes(key))
      writeIndex(
        sub,
        index.filter((stored) => stored !== key),
      );
  }
  const marks = readMarks(slot.holder);
  if (marks[key] === undefined) return;
  delete marks[key];
  writeMarks(slot.holder, marks);
}

/** Removes the draft kept under this key, if there is one. */
export const removeStoredDraft = removeKey;

function sameHolder(a: DraftHolder, b: DraftHolder): boolean {
  if (a.kind === "user" && b.kind === "user") return a.sub === b.sub;
  return a.kind === b.kind;
}

// What the server takes as a writer. It goes into a header: anything else from a damaged
// draft could keep every save of it from being sent.
const WRITER = /^[A-Za-z0-9-]{8,64}$/;

function isSaveMark(value: unknown): value is SaveMark {
  const mark = value as Partial<SaveMark> | null;
  return (
    typeof mark?.writer === "string" &&
    WRITER.test(mark.writer) &&
    Number.isSafeInteger(mark.seq) &&
    (mark.seq as number) > 0
  );
}

/** The newest marks a draft may carry; the oldest goes first. */
export function withSaveMark(saves: readonly SaveMark[] | undefined, mark: SaveMark): SaveMark[] {
  return [...(saves ?? []), mark].slice(-MAX_SAVES);
}

function worldTitleOf(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_WORLD_TITLE) : "";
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
    const { saves, worldTitle, ...draft } = parsed as PageDraft;
    const marks = Array.isArray(saves) ? saves.filter(isSaveMark).slice(-MAX_SAVES) : [];
    const title = worldTitleOf(worldTitle);
    return {
      ...draft,
      ...(marks.length > 0 ? { saves: marks } : {}),
      ...(title ? { worldTitle: title } : {}),
    };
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

/** Whether this holder has a draft on this device that is not this page's own. */
export function hasOtherDrafts(holder: DraftHolder, page: string): boolean {
  return storedKeys().some((key) => {
    const slot = parseKey(key);
    return slot !== null && slot.page !== page && sameHolder(slot.holder, holder);
  });
}

/** Puts a draft back under its own key and time with other marks. False when it was refused. */
export function rewriteDraft(found: FoundDraft, saves: readonly SaveMark[]): boolean {
  try {
    return storage().setDurable(found.key, JSON.stringify({ ...found.draft, saves }));
  } catch {
    return false;
  }
}

/**
 * Whether the device keeps anything at all: a store that is full, or one that is blocked? A
 * blocked one shows no keys; a full one may have no room for even the shortest.
 */
export function storeIsOpen(): boolean {
  if (storedKeys().length > 0) return true;
  const key = `${PREFIX_V2}:probe`;
  try {
    const open = storage().setDurable(key, "1");
    storage().remove(key);
    return open;
  } catch {
    return false;
  }
}

/** Removes exactly one draft, as `listDrafts` found it. */
export function removeFoundDraft({ holder, worldId, family, page, key }: FoundDraft): void {
  if (page === "" && holder.kind === "user") {
    removeDraft({ sub: holder.sub, worldId }, family);
    dropMark(key);
  } else removeKey(key);
}

/** Past its lifetime: offered once more when its world opens, then it goes (T-528). */
export function isExpired(found: FoundDraft, now = Date.now()): boolean {
  return found.draft.savedAt < now - DRAFT_LIFETIME_MS;
}

// -- Seen (T-528): which drafts the author has had in front of them ------------------------------

/**
 * One small list per holder: the drafts an offer or the notice on the start page has shown,
 * each with who showed it and the page (the visit) that did, as `notice:<page>` or
 * `offer:<page>`. A draft itself is not written again for it, which could cost megabytes
 * (F-427-6). Only what was really on the screen counts, never a page in a background tab.
 */
export type ShownBy = "notice" | "offer";

function marksKey(holder: DraftHolder): string {
  const whose = holder.kind === "local" ? "local" : `user:${part(holder.sub)}`;
  return `${PREFIX_V2}:shown:${whose}`;
}

function readMarks(holder: DraftHolder): Record<string, string> {
  try {
    const raw = storage().get(marksKey(holder));
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

function writeMarks(holder: DraftHolder, marks: Record<string, string>): void {
  try {
    if (Object.keys(marks).length === 0) storage().remove(marksKey(holder));
    else storage().set(marksKey(holder), JSON.stringify(marks));
  } catch {
    // Unmarked, a draft is only kept longer.
  }
}

/** Who showed a draft, and in which page; a mark of another shape counts as an offer's. */
function shownBy(mark: string): { by: ShownBy; page: string } {
  const [by, ...rest] = mark.split(":");
  return by === "notice" && rest.length > 0
    ? { by, page: rest.join(":") }
    : { by: "offer", page: by === "offer" ? rest.join(":") : mark };
}

/**
 * These drafts are on the screen now, in the visit `page`, shown `by` the offer or the notice;
 * marks of drafts gone are dropped. The first mark stays, except that the notice's replaces an
 * offer's: only the notice may let a draft of a gone world go (F-528-1).
 */
export function markSeen(
  holder: DraftHolder,
  keys: readonly string[],
  page: string,
  by: ShownBy,
): void {
  const stored = new Set(storedKeys());
  const marks = Object.fromEntries(
    Object.entries(readMarks(holder)).filter(([key]) => stored.has(key)),
  );
  for (const key of keys) {
    if (!stored.has(key)) continue;
    const earlier = marks[key];
    if (earlier === undefined || (by === "notice" && shownBy(earlier).by === "offer"))
      marks[key] = `${by}:${page}`;
  }
  writeMarks(holder, marks);
}

/** The marks as they are now, to be passed to `removeSeenDraftsOfGoneWorlds` (F-528-4). */
export function readSeen(holder: DraftHolder): Readonly<Record<string, string>> {
  return readMarks(holder);
}

/** Whether this draft has been on the screen, in any visit. */
export function wasSeen(holder: DraftHolder, key: string): boolean {
  return readMarks(holder)[key] !== undefined;
}

function forgetMarks(holder: DraftHolder, except: readonly string[]): void {
  const marks = readMarks(holder);
  writeMarks(
    holder,
    Object.fromEntries(Object.entries(marks).filter(([key]) => except.includes(key))),
  );
}

/**
 * Removes this holder's expired drafts of worlds the server has just said are gone -- only those
 * the notice showed in another visit than `page` whose page is closed by now (F-528-1: an
 * offer's mark, or a tab still open beside this one, is no such visit), and never one of a
 * page still open.
 */
export function removeSeenDraftsOfGoneWorlds(
  holder: DraftHolder,
  gone: ReadonlySet<string>,
  page: string,
  isAlive: (page: string) => boolean,
  now = Date.now(),
  marks: Readonly<Record<string, string>> = readMarks(holder),
): void {
  for (const found of listDrafts(holder)) {
    const mark = marks[found.key];
    const seen = mark === undefined ? undefined : shownBy(mark);
    if (
      gone.has(found.worldId) &&
      isExpired(found, now) &&
      !isAlive(found.page) &&
      seen?.by === "notice" &&
      seen.page !== page &&
      !isAlive(seen.page)
    )
      removeFoundDraft(found);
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
 * When it does not fit, room is made in this order and no other: this holder's expired drafts
 * the author has already had on the screen, the oldest first and one at a time (T-528), then
 * drafts of the same world and family that hold nothing else than the server's version. An
 * expired draft never shown is unread text: it stays.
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
    measured,
  }: {
    isAlive: (page: string) => boolean;
    loaded?: unknown;
    now?: number;
    /** How many characters the draft takes; what it costs to keep grows with it. */
    measured?: (characters: number) => void;
  },
): boolean {
  const key = pageDraftKey(slot);
  const { worldTitle, ...rest } = draft;
  const title = worldTitleOf(worldTitle);
  const content: PageDraft = {
    ...rest,
    ...(title ? { worldTitle: title } : {}),
    family: slot.family,
    savedAt: draft.savedAt ?? now,
  };
  let raw: string;
  try {
    raw = JSON.stringify(content);
  } catch {
    return false;
  }
  measured?.(raw.length);
  const write = () => {
    try {
      return storage().setDurable(key, raw);
    } catch {
      return false;
    }
  };
  if (write()) return true;
  const value = JSON.stringify(draft.value);
  const expired = (found: FoundDraft) => isExpired(found, now);
  const here = (found: FoundDraft) =>
    found.worldId === slot.worldId && found.family === slot.family;
  // Read once: in a full store this is megabytes, and it happens at every try (F-427-6). Only
  // the drafts of this very text matter at the end, and none of those is ever removed here.
  const others = listDrafts(slot.holder).map((found) => ({
    found,
    text: JSON.stringify(found.draft.value),
  }));
  const spare = others.filter(
    ({ found, text }) => found.page !== slot.page && !isAlive(found.page) && text !== value,
  );
  const marks = readMarks(slot.holder);
  const seenAndExpired = spare
    .filter(({ found }) => expired(found) && marks[found.key] !== undefined)
    .sort((a, b) => a.found.draft.savedAt - b.found.draft.savedAt);
  for (const { found } of seenAndExpired) {
    removeFoundDraft(found);
    if (write()) return true;
  }
  for (const { found } of spare)
    if (!expired(found) && here(found) && isSameDocumentV1(found.family, found.draft.value, loaded))
      removeFoundDraft(found);
  if (write()) return true;
  // An expired one goes once it is answered, an open page's may go with its next save.
  return others.some(
    ({ found, text }) =>
      here(found) &&
      (found.key === key || !isAlive(found.page)) &&
      !expired(found) &&
      text === value,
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
 * An entry as the author sees it: keys in one order, and mentions without their ids. Every load
 * gives the mentions found in the text ids of their own, so a draft of an earlier page would
 * otherwise differ in every chapter that names a figure (D-F-R2-3).
 */
function comparable(entry: Named): string {
  return JSON.stringify(entry, (key, value) => {
    if (key === "mentions" && Array.isArray(value))
      return value.map((mention) =>
        mention && typeof mention === "object" ? { ...mention, id: undefined } : mention,
      );
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
    return value;
  });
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
      if (a && b && comparable(a) === comparable(b)) continue;
      const name = String((a ?? b)?.[label] ?? "").trim();
      names.push(name || untitled);
    }
  }
  return names;
}
