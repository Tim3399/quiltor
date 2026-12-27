import { DetailPanelDeleteButton } from "./DetailPanel";

export function Delete() {
  return <DetailPanelDeleteButton label="Kapitel löschen" onClick={() => undefined} />;
}

export function DeleteBlocked() {
  return (
    <DetailPanelDeleteButton
      label="Zeitpunkt löschen"
      disabled
      disabledReason="Zwei Kapitel spielen zu diesem Zeitpunkt."
      onClick={() => undefined}
    />
  );
}
