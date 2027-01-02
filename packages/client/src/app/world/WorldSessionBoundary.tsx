import { type ReactNode, useEffect, useState } from "react";
import { BrandMark } from "../../config/BrandMark";
import { Button, PageState } from "../../design";
import { useI18n } from "../../i18n";
import { SignInGate } from "../../modules/identity";
import { type DamagedWorldActions, WorldGate, type WorldInfo } from "../../modules/story-world";
import type { ThemePreference } from "../../shared";
import { useViewportMode } from "../workspace/useWorkspaceLayout";

/** How long the opening state waits before it offers the way back to the selection. */
const OPENING_SLOW_MS = 10_000;

/**
 * The world from the address is opening. A server that took the request and never answers must
 * not hold the author here: the selection was usable before this state existed (T-469).
 */
function OpeningWorld({ onLeave }: { onLeave?: () => void }) {
  const { t } = useI18n();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), OPENING_SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <PageState
      kind="loading"
      mark={<BrandMark />}
      actions={
        slow && onLeave ? (
          <Button appearance="secondary" onClick={onLeave}>
            {t("returnToWorldSelection")}
          </Button>
        ) : undefined
      }
    >
      <p>{t("openingWorkshop")}</p>
      {slow && <p>{t("openingSlow")}</p>}
    </PageState>
  );
}

export function WorldSessionBoundary({
  worlds,
  world,
  needsSignIn,
  authError,
  opening = false,
  onLeaveOpening,
  loadError,
  ready,
  theme,
  onTheme,
  onOpen,
  onOpenExample,
  onCreate,
  onDelete,
  onRename,
  trash,
  trashError,
  onLoadTrash,
  onRestore,
  onPurge,
  onProjectImported,
  syncAvailable = false,
  damagedWorld,
  notice,
  children,
}: {
  worlds: WorldInfo[] | null;
  world: WorldInfo | null;
  needsSignIn: boolean;
  authError: string | null;
  /** The address names a world that is not open yet; the selection must not show meanwhile. */
  opening?: boolean;
  /** Back to the selection from an opening that does not end. */
  onLeaveOpening?: () => void;
  loadError: string;
  ready: boolean;
  theme: ThemePreference;
  onTheme: (theme: ThemePreference) => void;
  onOpen: (id: string) => Promise<void>;
  onOpenExample?: (lang: string) => Promise<void>;
  onCreate: (title: string, backupUrl: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onRename?: (id: string, title: string) => Promise<void>;
  trash: (WorldInfo & { deletedAt: string })[] | null;
  trashError: string;
  onLoadTrash: () => Promise<void>;
  onRestore: (id: string) => Promise<{ purgeInterrupted: boolean } | undefined>;
  onPurge: (id: string, deletedAt?: string) => Promise<void>;
  onProjectImported?: (world: WorldInfo) => Promise<void>;
  /** Offers the sync address when creating a world; false on a hosted server (D-61). */
  syncAvailable?: boolean;
  /** The way back to a world whose file cannot be read (T-439-2). */
  damagedWorld?: DamagedWorldActions;
  notice?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const viewportMode = useViewportMode();
  const loading = (message: string) => (
    <PageState kind="loading" mark={<BrandMark />}>
      <p>{message}</p>
    </PageState>
  );

  if (needsSignIn) return <SignInGate authError={authError} />;
  if (worlds === null) return loading(t("loadingWorlds"));
  // The address names a world that is still being opened: not the selection (T-469).
  if (!world && opening) return <OpeningWorld onLeave={onLeaveOpening} />;
  if (!world)
    return (
      <WorldGate
        compact={viewportMode === "compact"}
        worlds={worlds}
        theme={theme}
        onTheme={onTheme}
        error={loadError}
        onOpen={onOpen}
        onOpenExample={onOpenExample}
        onCreate={onCreate}
        onDelete={onDelete}
        onRename={onRename}
        trash={trash}
        trashError={trashError}
        onLoadTrash={onLoadTrash}
        onRestore={onRestore}
        onPurge={onPurge}
        onProjectImported={onProjectImported}
        syncAvailable={syncAvailable}
        damagedWorld={damagedWorld}
        notice={notice}
      />
    );
  if (loadError) {
    const [prefix, suffix] = t("restartServerHint").split("{code}");
    return (
      <PageState kind="error" title={t("unreachable")}>
        <p>{loadError}</p>
        <p>
          {prefix}
          <code>python apps/web/server.py</code>
          {suffix}
        </p>
      </PageState>
    );
  }
  return ready ? children : loading(t("openingWorkshop"));
}
