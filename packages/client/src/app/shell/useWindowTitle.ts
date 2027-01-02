import { useEffect } from "react";
import { PRODUCT_NAME } from "../../config/branding";
import { useI18n } from "../../i18n";

/** The title of the window: the open world, or the product while none is open. */
export function useWindowTitle(worldTitle: string | undefined) {
  const { t } = useI18n();
  const title = worldTitle
    ? `${worldTitle} · ${PRODUCT_NAME}`
    : `${PRODUCT_NAME} · ${t("authorWorkshop")}`;
  useEffect(() => {
    document.title = title;
  }, [title]);
}
