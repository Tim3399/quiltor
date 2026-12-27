import { createContext } from "react";

/**
 * The names of the buttons that leave a sheet the design system builds itself. The product
 * supplies them in its language once; no caller of a popover or menu passes them (T-118). The
 * default is for a component on its own, outside the product (T-299).
 */
export const OverlayLabels = createContext({ close: "Close", back: "Back" });
