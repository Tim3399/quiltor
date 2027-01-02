import { useEffect, useState } from "react";
import { I18nProvider } from "../../i18n";
import type { WritingAssistanceStatus } from "../../platform";
import { GrammarInspectorPanel } from "./GrammarInspectorPanel";
import type { Chapter, Manuscript, WritingIssue } from "./model";
import { StyleInspectorPanel } from "./StyleInspectorPanel";
import type { StyleCheck } from "./useStyleCheck";
import "./WritingAidInspector.css";

/**
 * The style tab for the design suite, in the width of the control column: findings beside their
 * marks in the text, with the rules open, the same tab without LanguageTool, and the grammar tab
 * with its rule groups.
 * `apps/design-gallery` opens it with `/?scene=writing-style&theme=dark`.
 */
const WIDTH = 294;
const SENTENCE =
  "Als der Wind sich endlich legte und die Boote, die seit dem Morgen draußen gelegen hatten, eins nach dem anderen in den Hafen kamen, wurde auf der Mole die Lampe gelöscht.";
const body = `Mara wartete eben noch. ${SENTENCE} Eben kam Jonas.`;

const marked = { style: "eben", grammar: "Thor", repeated: "Wind" };

const current: Chapter = { id: "scene", title: "Ankunft", body, note: "" };

const finding = (category: string, text: string, message: string, at = 0): WritingIssue => {
  const from = body.indexOf(text, at);
  return {
    id: `${category}-${from}`,
    from,
    to: from + text.length,
    ruleId: "SCENE",
    category,
    message,
    replacements: [],
    style: true,
  };
};

const issues = [
  finding("ownWord", "Lampe", "Steht auf deiner Liste der Wörter, die Quiltor melden soll."),
  finding("fillerWord", "eben", "Dieses Füllwort lässt sich oft streichen."),
  finding("fillerWord", "Eben", "Dieses Füllwort lässt sich oft streichen."),
  finding("longSentence", SENTENCE, "Dieser Satz hat mehr als 25 Wörter."),
  finding(
    "passive",
    "wurde auf der Mole die Lampe gelöscht",
    "Wer handelt, sagt dieser Satz nicht.",
  ),
];

const status = (available: boolean): WritingAssistanceStatus => ({
  ok: true,
  installed: true,
  stale: false,
  version: "scene",
  grammar: {
    supported: true,
    unsupportedReason: "",
    available,
    installed: available,
    running: available,
    version: "6.6",
    javaVersion: 17,
    javaRequired: 17,
    externalConfigured: false,
    externalEnabled: false,
    download: { url: "", checksum: "", license: "LGPL" },
  },
});

function Panel({ available }: { available: boolean }) {
  const [manuscript, setManuscript] = useState<Manuscript>({
    chapters: [current],
    styleThresholds: { longSentence: 25 },
    styleGroupsOff: ["phrase"],
    styleWords: ["Lampe", "irgendwie"],
    styleIgnoredWords: ["halt"],
  });
  const [selected, setSelected] = useState<WritingIssue | null>(null);
  const style: StyleCheck = {
    // Without LanguageTool the author's own words are still found.
    issues: available ? issues : issues.slice(0, 1),
    selected,
    phase: "idle",
    error: "",
    checked: available,
    unfinished: available ? { checked: 12, total: 40 } : null,
    outdated: available,
    check: () => {},
    select: setSelected,
  };
  return (
    <div data-scene-part={available ? "findings" : "missing"} style={{ width: WIDTH }}>
      <StyleInspectorPanel
        current={current}
        manuscript={manuscript}
        status={status(available)}
        style={style}
        grammarPhase="idle"
        grammarError=""
        onInstall={() => {}}
        onReveal={() => {}}
        onSettings={(patch) => setManuscript({ ...manuscript, ...patch })}
      />
    </div>
  );
}

function Grammar() {
  const [manuscript, setManuscript] = useState<Manuscript>({
    chapters: [current],
    grammarGroupsOff: ["punctuation"],
  });
  return (
    <div data-scene-part="grammar" style={{ width: WIDTH }}>
      <GrammarInspectorPanel
        current={current}
        manuscript={manuscript}
        status={status(true)}
        issues={[]}
        checked
        selectedIssue={null}
        phase="idle"
        onCheck={() => {}}
        onInstall={() => {}}
        onSelectIssue={() => {}}
        onApplyIssue={() => {}}
        onGrammarMode={(grammarMode) => setManuscript({ ...manuscript, grammarMode })}
        onGroupsOff={(grammarGroupsOff) => setManuscript({ ...manuscript, grammarGroupsOff })}
      />
    </div>
  );
}

export default function WritingStyleScene({ theme }: { theme: "light" | "dark" }) {
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }, [theme]);
  return (
    <I18nProvider>
      <main
        className="design-story-page"
        data-design-scene="writing-style"
        data-design-theme={theme}
      >
        <p style={{ maxWidth: 640 }}>
          Mara wartete <span className="writing-issue is-style">{marked.style}</span> noch, und das{" "}
          <span className="writing-issue">{marked.grammar}</span> blieb zu.
        </p>
        {/* A long sentence with a repeated word in it, on two lines. */}
        <p data-scene-part="nested" style={{ maxWidth: 640 }}>
          <span className="writing-issue is-style">
            Der <span className="writing-issue is-style">{marked.repeated}</span> legte sich, die
            Boote kamen in den Hafen, und noch bevor das letzte fest war, drehte der{" "}
            <span className="writing-issue is-style">{marked.repeated}</span> noch einmal.
          </span>
        </p>
        <div className="design-story-row">
          <Panel available />
          <Panel available={false} />
          <Grammar />
        </div>
      </main>
    </I18nProvider>
  );
}
