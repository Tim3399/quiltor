import { useEffect } from "react";
import { I18nProvider, useI18n } from "../../../i18n";
import type { TimelineMoment } from "../model";
import { MomentEditor } from "./MomentEditor";
import { DEFAULT_TIME_SYSTEM } from "./timeSystem";
import "./TimelineWorkspace.css";

/**
 * The form of a moment for the design suite (T-710): the only moment of a timeline, which has no
 * time fields, and one of two, which has them.
 * `apps/design-gallery` opens it with `/?scene=timeline-form&theme=dark`.
 */
const FIRST: TimelineMoment = { id: "m1", title: "Ankunft", note: "Mara erreicht den Hafen." };
const SECOND: TimelineMoment = { id: "m2", title: "Abreise" };
const nothing = () => {};

function Form({ timeline, part }: { timeline: TimelineMoment[]; part: string }) {
  const { locale, t } = useI18n();
  const moment = timeline[0];
  return (
    <section data-scene-part={part}>
      <MomentEditor
        timeline={timeline}
        system={DEFAULT_TIME_SYSTEM}
        moment={moment}
        index={0}
        relativeAmount={1}
        relativeDirection="after"
        relativeBaseId={timeline[1]?.id ?? ""}
        locale={locale}
        t={t}
        onPatch={nothing}
        onStartChange={nothing}
        onEndChange={nothing}
        onClearEnd={nothing}
        onRelativeChange={nothing}
      />
    </section>
  );
}

export default function TimelineFormScene({ theme }: { theme: "light" | "dark" }) {
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }, [theme]);
  return (
    <I18nProvider>
      <main className="design-story-page" data-design-scene="timeline-form">
        <Form timeline={[FIRST]} part="without" />
        <Form timeline={[FIRST, SECOND]} part="with" />
      </main>
    </I18nProvider>
  );
}
