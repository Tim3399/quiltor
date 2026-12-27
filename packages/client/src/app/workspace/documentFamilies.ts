import { quiltorClient, type VersionedDocumentGateway } from "../../platform";

/** The three documents of a world, each loaded and saved on its own. */
export const DOCUMENT_FAMILIES = ["manuscript", "figures", "storyboards"] as const;
export type DocumentFamily = (typeof DOCUMENT_FAMILIES)[number];

/** One value for each family. */
export function byFamily<V>(value: (family: DocumentFamily) => V): Record<DocumentFamily, V> {
  return {
    manuscript: value("manuscript"),
    figures: value("figures"),
    storyboards: value("storyboards"),
  };
}

/** Where a family is loaded from and saved to; its documents are of a type not said here. */
export function documentGateway(family: DocumentFamily): VersionedDocumentGateway<unknown> {
  const { manuscript, storyWorld, storyboards } = quiltorClient.application;
  return { manuscript, figures: storyWorld, storyboards }[family];
}
