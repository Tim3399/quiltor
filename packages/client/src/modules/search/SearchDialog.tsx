import { Clock3, Command, FileText, MapPin, PanelsTopLeft, UserRound } from "lucide-react";
import { useMemo, useState } from "react";
import { Button, CommandPalette, type CommandPaletteItem } from "../../design";
import { useI18n } from "../../i18n";
import { replaceShortcut, shortcut, type Workspace, type WorkspaceTarget } from "../../shared";
import { type Manuscript, textSearchRanges } from "../manuscript";
import type { FigureState } from "../story-world";
import { kindLabel } from "../story-world";
import type { StoryboardState } from "../storyboard";
import {
  buildWorldReferenceCandidates,
  searchWorldReferences,
  type WorldReferenceTarget,
  workspaceTargetForReference,
} from "../world-references";

export function SearchDialog({
  manuscript,
  figures,
  storyboards,
  onClose,
  onWorkspace,
  onSelect,
  onCommand,
  onShowSetAside,
  onOpenChapterTrash,
  syncAvailable = false,
  versionsAvailable = true,
}: {
  manuscript: Manuscript;
  figures: FigureState;
  storyboards: StoryboardState;
  onClose: () => void;
  onWorkspace: (value: Workspace) => void;
  onSelect: (target: WorkspaceTarget) => void;
  onCommand: (command: string) => void;
  onShowSetAside: () => void;
  onOpenChapterTrash: () => void;
  /** Offers the sync command; a hosted server has no device sync (D-61). */
  syncAvailable?: boolean;
  /** Offers the ways into the versions dialog; an example preview is neither synced nor versioned. */
  versionsAvailable?: boolean;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const items = useMemo<CommandPaletteItem[]>(() => {
    // The second line used to carry the same word "Befehl" for every entry -- the same
    // answer nine times over is no answer. It now names the keyboard shortcut where there is
    // one, and otherwise at least says whether the entry changes the view or does something.
    // Only "Version festhalten" has one today; none is invented here. The three entries that
    // open the versions dialog keep their ids and each starts on its own tab; "sync" is
    // there only where the server syncs with other devices.
    const commands: CommandPaletteItem[] = (
      [
        ["text", t("switchToManuscript"), "view"],
        ["figures", t("switchToFigures"), "view"],
        ["timeline", t("switchToTimeline"), "view"],
        ["places", t("switchToPlaces"), "view"],
        ["storyboard", t("switchToStoryboard"), "view"],
        ["focus", t("toggleFocus"), "action"],
        ["writing-goals", t("writingGoals"), "action"],
        ["writing-garden", t("writingGarden"), "action"],
        ["replace", t("searchAndReplace"), "action", replaceShortcut(t)],
        ...(versionsAvailable
          ? ([
              ["history", t("openVersions"), "action"],
              ["snapshot", t("openVersionSave"), "action", shortcut("S", t, { shift: true })],
              ["backups", t("openAutoBackups"), "action"],
              ...(syncAvailable ? ([["sync", t("openSync"), "action"]] as const) : []),
            ] as const)
          : []),
      ] as const
    ).map(([id, label, kind, shortcutLabel]) => ({
      id: `command-${id}`,
      label,
      detail: shortcutLabel ?? (kind === "view" ? t("commandView") : t("commandAction")),
      icon: <Command />,
      onSelect: () => onCommand(id),
    }));
    const needle = query.trim();
    const chaptersById = new Map(manuscript.chapters.map((chapter) => [chapter.id, chapter]));
    const candidates = buildWorldReferenceCandidates({
      manuscript,
      figures,
      storyboards: storyboards.boards,
      labels: {
        untitled: t("untitled"),
        moment: t("moment"),
        figureKind: (kind) => kindLabel(kind, t),
      },
    });
    const references: CommandPaletteItem[] = searchWorldReferences(candidates, needle, 100).map(
      (candidate) => {
        const chapter =
          candidate.target.kind === "chapter" ? chaptersById.get(candidate.target.id) : undefined;
        const matches = chapter && needle ? textSearchRanges(chapter.body, needle) : [];
        const first = matches[0];
        const matchDetail = first
          ? `${t("searchMatchCount", { count: matches.length })} · ${matchPreview(
              chapter?.body ?? "",
              first.from,
              first.to,
            )}`
          : "";
        return {
          id: candidate.id,
          label: candidate.label,
          detail: [
            candidate.documentStatus === "set_aside" ? t("chapterSetAsideStatus") : "",
            candidate.detail,
            matchDetail,
          ]
            .filter(Boolean)
            .join(" · "),
          keywords: candidate.keywords,
          icon: referenceIcon(candidate.target),
          requiresQuery: true,
          onSelect: () => {
            const target = workspaceTargetForReference(candidate.target);
            if (!target) return;
            onWorkspace(candidate.workspace);
            onSelect({
              ...target,
              ...(first ? { textSearch: { query: needle, from: first.from, to: first.to } } : {}),
            });
          },
        };
      },
    );
    return [...commands, ...references];
  }, [
    manuscript,
    figures,
    storyboards.boards,
    onCommand,
    onWorkspace,
    onSelect,
    query,
    t,
    syncAvailable,
    versionsAvailable,
  ]);
  return (
    <CommandPalette
      open
      label={t("searchCommands")}
      closeLabel={t("closeDialog")}
      inputLabel={t("searchTerm")}
      placeholder={t("searchPlaceholder")}
      emptyLabel={t("noSearchResults")}
      emptyActions={
        query.trim() ? (
          <>
            <Button appearance="secondary" size="compact" onClick={onShowSetAside}>
              {t("showSetAsideChapters")}
            </Button>
            <Button appearance="secondary" size="compact" onClick={onOpenChapterTrash}>
              {t("openChapterTrash")}
            </Button>
          </>
        ) : undefined
      }
      items={items}
      onClose={onClose}
      onQueryChange={setQuery}
    />
  );
}

function referenceIcon(target: WorldReferenceTarget) {
  switch (target.kind) {
    case "chapter":
      return <FileText />;
    case "place":
      return <MapPin />;
    case "timeline":
      return <Clock3 />;
    case "entity":
      return <UserRound />;
    case "storyboard":
      return <PanelsTopLeft />;
  }
}

function matchPreview(value: string, from: number, to: number) {
  const start = Math.max(0, from - 42),
    end = Math.min(value.length, to + 74);
  return `${start ? "…" : ""}${value.slice(start, end).replace(/\s+/g, " ").trim()}${
    end < value.length ? "…" : ""
  }`;
}
