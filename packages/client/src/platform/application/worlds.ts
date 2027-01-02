import type { DamagedWorldSource, DamagedWorldSources, WorldInfo } from "../../modules/story-world";

type TrashedWorldInfo = WorldInfo & { deletedAt: string };

export interface WorldsGateway {
  select(id: string): void;
  list(): Promise<{ ok: boolean; worlds: WorldInfo[] }>;
  listTrash(): Promise<{ ok: boolean; worlds: TrashedWorldInfo[] }>;
  open(id: string): Promise<{ ok: boolean; world: WorldInfo }>;
  /**
   * The repeat of a create whose answer was lost, with the same key, gets the world the first
   * one made instead of a second world (T-431).
   */
  create(
    title: string,
    backupUrl: string,
    requestKey?: string,
  ): Promise<{ ok: boolean; world: WorldInfo }>;
  /** A new key for one create request. */
  createRequestKey(): string;
  /** Another title; refused with `request.invalid` when it is empty or too long. */
  rename(id: string, title: string): Promise<{ ok: boolean; world: WorldInfo }>;
  // `already`: the world was where the command wanted it before this call (a repeat after a
  // lost answer); nothing was changed.
  delete(id: string): Promise<{ ok: boolean; already?: boolean }>;
  /** `purgeInterrupted`: this call took a permanent removal back that had begun (T-435). */
  restore(id: string): Promise<{ ok: boolean; already?: boolean; purgeInterrupted?: boolean }>;
  /**
   * `deletedAt` names the trash entry meant (D-410): a request that arrives after the world was
   * restored, or restored and trashed again, changes nothing and answers `already`.
   */
  purge(id: string, deletedAt?: string): Promise<{ ok: boolean; already?: boolean }>;
  /** A fresh preview of the example world in `lang` (the server falls back to German). */
  openExample(lang: string): Promise<{ ok: boolean; world: WorldInfo }>;
  /**
   * Remove an unchanged preview when its page leaves it. Fire and forget, and sent so it
   * survives the page: the server keeps a world that has become real.
   */
  discardPreview(id: string): void;
  /** What a damaged world can be restored from, read without opening it (T-439-2). */
  damagedSources(id: string): Promise<DamagedWorldSources>;
  /** Set the damaged file aside and restore; the key makes a repeat answer the same. */
  restoreDamaged(
    id: string,
    source: DamagedWorldSource,
    ref: string,
    requestKey: string,
  ): Promise<{ ok: boolean }>;
  /** A damaged world has no trash: it is removed for good at once. */
  purgeDamaged(id: string): Promise<{ ok: boolean; already?: boolean }>;
  /**
   * Asks the server about one world without opening it for the page (T-528): "there", "gone"
   * when the server says it does not have it (`request.not_found`, also for a world in the
   * trash), "unclear" for every other answer or none. Changes nothing, removes nothing.
   */
  lookUp(id: string): Promise<WorldLookUp>;
}

export type WorldLookUp = "there" | "gone" | "unclear";
