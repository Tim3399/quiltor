import { useEffect, useRef } from "react";
import { useI18n } from "../../i18n";

/**
 * Holds the focus while a dialog loads, so that what is typed after the shortcut does not go into
 * the text behind it (F-204s15-1). It gives the focus back in the moment the dialog takes it: the
 * dialog then knows where to return it to.
 */
export function OverlayWaiting({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const place = useRef<HTMLDivElement>(null);
  // As every overlay does it: the effect of a key press runs before the next key.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    place.current?.focus({ preventScroll: true });
    return () => {
      if (document.activeElement === document.body && before?.isConnected) before.focus();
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
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
        if (event.key === "Escape" || event.key === "Tab") event.preventDefault();
      }}
    />
  );
}
