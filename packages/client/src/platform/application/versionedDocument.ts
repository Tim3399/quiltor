import type { WorldInfo } from "../../modules/story-world";

export interface VersionedDocument<T> {
  document: T;
  revision: number;
}

/** Which save of which line of work: how the server recognises a writer's last save (T-428). */
export interface SaveMark {
  writer: string;
  seq: number;
}

export interface VersionedDocumentGateway<T> {
  load(): Promise<T>;
  peek(): Promise<VersionedDocument<T>>;
  adoptPersisted(versioned: VersionedDocument<T>): T;
  save(data: T): Promise<DocumentSaveResult>;
  /**
   * `continues` names earlier saves the data contains, from a page that is gone: a draft
   * taken over after a reload goes on from a save whose answer never arrived. The save is a
   * line of work of its own; `onSent` gets its mark in the same step in which it is sent, and is
   * not called where it is not. save() goes on with it only once the caller says so with
   * `goOn()` on the result: the caller shows the text it saved, or does not.
   */
  saveExpected(
    data: T,
    expectedRevision: number,
    continues?: readonly SaveMark[],
    onSent?: (mark: SaveMark) => void,
  ): Promise<ExpectedSaveResult>;
  /**
   * Begins a new line of work on the version the page stands on: what was sent before is not
   * what the page goes on from (T-427-3, an abandoned takeover).
   */
  leaveLine(): void;
  /**
   * The mark of the last save() of the line of work this page goes on with, answered or not:
   * what the text on the page contains. Undefined where nothing has been sent since the version
   * below it changed -- loaded, adopted, saved against an expected one, or refused by a conflict.
   * It is set synchronously: once save() has returned its promise, this is the mark of that very
   * save. A save whose data cannot be encoded is never sent and leaves it unchanged.
   */
  saveMark(): SaveMark | undefined;
  /**
   * The revision the next plain save() expects: the one last loaded or saved. A draft kept
   * when a save fails remembers it, so adopting the draft later cannot overwrite a version
   * that arrived in between (T-58 P7b). Undefined where the transport does not know one.
   */
  revision(): number | undefined;
}

export interface ExpectedSaveResult extends DocumentSaveResult {
  /**
   * The page goes on from what was saved: its next save() expects this revision, under this
   * save's line. False, and nothing changes, where another version or world came meanwhile.
   * Calling it again returns the same answer and changes nothing. Absent in a transport without
   * lines of work.
   */
  goOn?: () => boolean;
}

interface DocumentSaveResult {
  ok: boolean;
  zeit: string;
  revision: number;
  warnings?: Array<"backup.mirror_failed">;
  /** Present once: the save that made a preview of the example world a real world. */
  world?: WorldInfo;
  /** Present when this save made a backup and its copy was checked (T-439). */
  health?: "ok" | "damaged";
}
