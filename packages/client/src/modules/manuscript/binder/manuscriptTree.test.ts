import { describe, expect, it } from "vitest";
import type { Chapter, ManuscriptStructure } from "../model";
import {
  addChapterItem,
  addFolder,
  canMoveTreeItem,
  chapterBreadcrumb,
  chaptersInBook,
  childrenOf,
  deleteFolder,
  flatManuscriptStructure,
  flattenChapterIds,
  folderDescendants,
  isChapterInBook,
  moveTreeItem,
  structureIssues,
} from "./manuscriptTree";

it("treats absent inBook as included and ignores folder names", () => {
  const manuscript = {
    chapters: [chapters[0], { ...chapters[1], inBook: false }],
    structure: {
      folders: [{ id: "archive", title: "Archiv" }],
      items: [
        { id: "archive-item", kind: "folder" as const, folderId: "archive", position: 0 },
        {
          id: "c1-item",
          kind: "chapter" as const,
          chapterId: "c1",
          parentFolderId: "archive",
          position: 0,
        },
        { id: "c2-item", kind: "chapter" as const, chapterId: "c2", position: 1 },
      ],
    },
  };
  expect(isChapterInBook(chapters[0])).toBe(true);
  expect(chaptersInBook(manuscript).map((chapter) => chapter.id)).toEqual(["c1"]);
});

const chapters: Chapter[] = ["c1", "c2", "c3"].map((id) => ({
  id,
  title: id,
  body: "",
  note: "",
}));

const structure = (): ManuscriptStructure => ({
  folders: [
    { id: "part", title: "Teil I" },
    { id: "arc", title: "Ankunft" },
  ],
  items: [
    { id: "part-item", kind: "folder", folderId: "part", position: 0 },
    { id: "c3-item", kind: "chapter", chapterId: "c3", position: 1 },
    {
      id: "arc-item",
      kind: "folder",
      folderId: "arc",
      parentFolderId: "part",
      position: 0,
    },
    {
      id: "c2-item",
      kind: "chapter",
      chapterId: "c2",
      parentFolderId: "part",
      position: 1,
    },
    {
      id: "c1-item",
      kind: "chapter",
      chapterId: "c1",
      parentFolderId: "arc",
      position: 0,
    },
  ],
});

describe("manuscript tree", () => {
  it("migrates flat chapters without changing order", () => {
    expect(flattenChapterIds(flatManuscriptStructure(chapters))).toEqual(["c1", "c2", "c3"]);
  });

  it("flattens nested folders and creates breadcrumbs", () => {
    expect(structureIssues(chapters, structure())).toEqual([]);
    expect(flattenChapterIds(structure())).toEqual(["c1", "c2", "c3"]);
    expect(chapterBreadcrumb(structure(), "c1").map((folder) => folder.title)).toEqual([
      "Teil I",
      "Ankunft",
    ]);
  });

  it("puts a new folder last, at the root and in a folder, and keeps it", () => {
    const original = structure();
    const atRoot = addFolder(original, { id: "new", title: "Neu" }, "new-item");
    expect(atRoot.folders).toContainEqual({ id: "new", title: "Neu" });
    expect(childrenOf(atRoot).map((item) => item.id)).toEqual(["part-item", "c3-item", "new-item"]);
    expect(structureIssues(chapters, atRoot)).toEqual([]);

    const inFolder = addFolder(original, { id: "new", title: "Neu" }, "new-item", "part");
    expect(inFolder.folders).toContainEqual({ id: "new", title: "Neu" });
    expect(childrenOf(inFolder, "part").at(-1)?.id).toBe("new-item");
    expect(structureIssues(chapters, inFolder)).toEqual([]);
    expect(original).toEqual(structure());
  });

  it("puts a new chapter last, at the root and in a folder", () => {
    const original = structure();
    const withNew = [...chapters, { ...chapters[0], id: "c4" }];
    const atRoot = addChapterItem(original, "c4", "c4-item");
    expect(childrenOf(atRoot).map((item) => item.id)).toEqual(["part-item", "c3-item", "c4-item"]);
    expect(structureIssues(withNew, atRoot)).toEqual([]);

    const inFolder = addChapterItem(original, "c4", "c4-item", "part");
    expect(childrenOf(inFolder, "part").at(-1)?.id).toBe("c4-item");
    expect(structureIssues(withNew, inFolder)).toEqual([]);
  });

  it("moves complete subtrees but rejects moving a folder into its descendant", () => {
    const original = structure();
    expect(folderDescendants(original, "part")).toEqual(new Set(["arc"]));
    expect(moveTreeItem(original, "part-item", "arc")).toEqual(original);

    const moved = moveTreeItem(original, "c3-item", "arc");
    expect(flattenChapterIds(moved)).toEqual(["c1", "c3", "c2"]);
  });

  it("moves chapters before and after siblings, into folders, and back to root", () => {
    const original = structure();

    const beforeSibling = moveTreeItem(original, "c3-item", undefined, "part-item");
    expect(childrenOf(beforeSibling).map((item) => item.id)).toEqual(["c3-item", "part-item"]);

    const insideFolder = moveTreeItem(beforeSibling, "c3-item", "part", "c2-item");
    expect(childrenOf(insideFolder, "part").map((item) => item.id)).toEqual([
      "arc-item",
      "c3-item",
      "c2-item",
    ]);

    const afterSibling = moveTreeItem(insideFolder, "c3-item", "part");
    expect(childrenOf(afterSibling, "part").map((item) => item.id)).toEqual([
      "arc-item",
      "c2-item",
      "c3-item",
    ]);

    const backAtRoot = moveTreeItem(afterSibling, "c3-item");
    expect(childrenOf(backAtRoot).map((item) => item.id)).toEqual(["part-item", "c3-item"]);
    expect(structureIssues(chapters, backAtRoot)).toEqual([]);
  });

  it("moves folders across levels while rejecting self, descendant, and invalid drops", () => {
    const original = structure();
    const arcAtRoot = moveTreeItem(original, "arc-item", undefined, "c3-item");
    expect(childrenOf(arcAtRoot).map((item) => item.id)).toEqual([
      "part-item",
      "arc-item",
      "c3-item",
    ]);
    expect(childrenOf(arcAtRoot, "part").map((item) => item.id)).toEqual(["c2-item"]);
    expect(structureIssues(chapters, arcAtRoot)).toEqual([]);

    expect(canMoveTreeItem(original, "part-item", "part")).toBe(false);
    expect(canMoveTreeItem(original, "part-item", "arc")).toBe(false);
    expect(canMoveTreeItem(original, "part-item", "missing")).toBe(false);
    expect(moveTreeItem(original, "part-item", "arc")).toBe(original);
    expect(moveTreeItem(original, "missing-item", "part")).toBe(original);
  });

  it("does not persist a move when the requested position is already current", () => {
    const original = structure();
    expect(canMoveTreeItem(original, "part-item", undefined, "c3-item")).toBe(false);
    expect(moveTreeItem(original, "part-item", undefined, "c3-item")).toBe(original);
    expect(canMoveTreeItem(original, "c3-item")).toBe(false);
    expect(moveTreeItem(original, "c3-item")).toBe(original);
  });

  it("deleting a folder moves its content to the parent", () => {
    const result = deleteFolder(structure(), "part");
    expect(flattenChapterIds(result)).toEqual(["c1", "c2", "c3"]);
    expect(result.folders.map((folder) => folder.id)).toEqual(["arc"]);
    expect(result.items.find((item) => item.id === "arc-item")?.parentFolderId).toBeUndefined();
  });
});
