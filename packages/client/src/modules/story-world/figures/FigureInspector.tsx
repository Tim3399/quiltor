import { useState } from "react";
import {
  ConfirmDialog,
  DetailPanelBody,
  DetailPanelDeleteButton,
  DetailPanelFooter,
  DetailPanelTabs,
  TabPanel,
} from "../../../design";
import { useI18n } from "../../../i18n";
import { shortcut } from "../../../shared";
import type { FigureEdge, FigureNode, FigureState } from "../model";
import { FigureCardPanel } from "./FigureCardPanel";
import { FigureProfilePanel } from "./FigureProfilePanel";
import { FigureRelationshipsPanel } from "./FigureRelationshipsPanel";
import { kindLabel } from "./relationships";
import "./FigureInspector.css";

export type FigureInspectorProps = {
  figure: FigureNode;
  state: FigureState;
  activeMomentId: string | null;
  onPatch: (patch: Partial<FigureNode>) => void;
  onState: (state: FigureState) => void;
  onDelete: () => void;
  onSelectMoment: (id: string | null) => void;
  /** Opens a relationship on the board, asked for by this entry of the list. */
  onOpenEdge: (id: string, entry: HTMLElement) => void;
  /** Kept mounted while a relationship fills the panel, so the tab is still there afterwards. */
  hidden?: boolean;
};

type InspectorTab = "card" | "profile" | "links";

export function FigureInspector({
  figure,
  state,
  activeMomentId,
  onPatch,
  onState,
  onDelete,
  onSelectMoment,
  onOpenEdge,
  hidden = false,
}: FigureInspectorProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<InspectorTab>("card");
  const [deleteEdge, setDeleteEdge] = useState<{ edge: FigureEdge; name: string } | null>(null);

  return (
    <>
      <div className="figure-inspector-content" hidden={hidden}>
        <DetailPanelTabs
          label={t("inspector")}
          value={tab}
          onValueChange={(value) => setTab(value as InspectorTab)}
          tabs={[
            { value: "card", label: t("card") },
            { value: "profile", label: t("profile") },
            { value: "links", label: t("relationships") },
          ]}
        >
          <DetailPanelBody>
            <TabPanel className="figure-inspector-tab-panel" value="card">
              <FigureCardPanel
                figure={figure}
                state={state}
                activeMomentId={activeMomentId}
                onPatch={onPatch}
                onState={onState}
                onSelectMoment={onSelectMoment}
              />
            </TabPanel>
            <TabPanel className="figure-inspector-tab-panel" value="profile">
              <FigureProfilePanel figure={figure} onPatch={onPatch} />
            </TabPanel>
            <TabPanel className="figure-inspector-tab-panel" value="links">
              <FigureRelationshipsPanel
                figure={figure}
                state={state}
                activeMomentId={activeMomentId}
                onState={onState}
                onRequestDelete={(edge, name) => setDeleteEdge({ edge, name })}
                onOpenEdge={onOpenEdge}
              />
            </TabPanel>
          </DetailPanelBody>
        </DetailPanelTabs>
        <DetailPanelFooter>
          <DetailPanelDeleteButton
            label={t("deleteKind").replace("{kind}", kindLabel(figure.type, t))}
            onClick={onDelete}
          />
        </DetailPanelFooter>
      </div>
      {deleteEdge && (
        <ConfirmDialog
          title={t("deleteConnection")}
          description={t("deleteConnectionDescription", { name: deleteEdge.name })}
          supportingText={t("undoHint", { shortcut: shortcut("Z", t) })}
          closeLabel={t("closeDialog")}
          cancelLabel={t("cancel")}
          confirmLabel={t("deleteConnection")}
          onConfirm={() =>
            onState({
              ...state,
              edges: state.edges.filter((item) => item.id !== deleteEdge.edge.id),
            })
          }
          onClose={() => setDeleteEdge(null)}
        />
      )}
    </>
  );
}
