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
   * not called where it is not. Once it has succeeded, save() goes on with it.
   */
  saveExpected(
    data: T,
    expectedRevision: number,
    continues?: readonly SaveMark[],
    onSent?: (mark: SaveMark) => void,
  ): Promise<DocumentSaveResult>;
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
