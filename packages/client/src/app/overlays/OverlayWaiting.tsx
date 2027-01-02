import { useEffect, useRef } from "react";
import { useI18n } from "../../i18n";

/**
 * Holds the focus while a dialog loads, so that what is typed after the shortcut does not go into
 * the text behind it (F-204s15-1). It gives the focus back in the moment the dialog takes it: the
 * dialog then knows where to return it to.
 *
 * It cannot be seen, so the page stays open to a click. Who clicks elsewhere has gone on: then
 * the dialog is no longer wanted (F-204s17-1).
 */
export function OverlayWaiting({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const place = useRef<HTMLDivElement>(null);
  const over = useRef(false);
  // As every overlay does it: the effect of a key press runs before the next key.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const element = place.current;
    over.current = false;
    element?.focus({ preventScroll: true });
    return () => {
      // The focus has gone where the author clicked, or is on its way there.
      if (over.current) return;
      over.current = true;
      const at = document.activeElement;
      if ((at === document.body || at === element) && before?.isConnected) before.focus();
    };
  }, []);

  return (
    <div
      ref={place}
      className="sr-only"
      role="dialog"
      aria-modal="true"
      aria-busy="true"
      aria-label={t("loading")}
      tabIndex={-1}
      onBlur={(event) => {
        // When the whole window loses the focus, it is still here.
        if (over.current || document.activeElement === event.currentTarget) return;
        over.current = true;
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" && event.key !== "Tab") return;
        event.preventDefault();
        if (event.key === "Tab") return;
        // What lies under it must not take the same Escape.
        event.stopPropagation();
        onClose();
      }}
    />
  );
}
