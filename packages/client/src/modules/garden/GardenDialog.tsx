import { Button, Dialog } from "../../design";
import { useI18n } from "../../i18n";
import { GardenView } from "./GardenView";
import type { GardenState } from "./gardenText";

export function GardenDialog({
  onClose,
  onChangeMinimum,
  ...garden
}: GardenState & { onClose: () => void; onChangeMinimum: () => void }) {
  const { t } = useI18n();
  return (
    <Dialog
      title={t("writingGarden")}
      closeLabel={t("closeDialog")}
      size="wide"
      onClose={onClose}
      footer={<Button onClick={onChangeMinimum}>{t("gardenChangeMinimum")}</Button>}
    >
      <GardenView {...garden} />
    </Dialog>
  );
}
