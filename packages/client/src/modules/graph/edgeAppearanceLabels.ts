import type { MessageKey } from "../../i18n";

/** The labels of an edge's line style and colour, the same for every graph. */
export function graphEdgeAppearanceLabels(t: (key: MessageKey) => string) {
  return {
    lineStyle: t("edgeLineStyle"),
    lineStyleOptions: {
      solid: t("edgeLineSolid"),
      dashed: t("edgeLineDashed"),
      dotted: t("edgeLineDotted"),
    },
    color: t("edgeColor"),
    colorOptions: {
      auto: t("edgeColorAuto"),
      ink: t("edgeColorInk"),
      gold: t("edgeColorGold"),
      rose: t("edgeColorRose"),
      moss: t("edgeColorMoss"),
      blue: t("edgeColorBlue"),
    },
  };
}
