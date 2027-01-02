# Quiltor Design-System

Dieser Ordner ist die verbindliche Quelle für Quiltors wiederverwendbare visuelle Sprache,
UI-Komponenten und deren Qualitätsvertrag.

Produktidentität: [`DESIGN.md`](../../../../DESIGN.md). Übergreifende Qualitätsregeln:
[`Frontend Styleguide`](../../../../docs/design/FRONTEND_STYLEGUIDE.md).

## Öffentliche Einstiege

Produktcode importiert React-APIs ausschließlich aus dem öffentlichen Barrel:

```tsx
import { Button, ConfirmDialog, TextField, WorkspaceToolbar } from "../../design";
```

Nicht erlaubt sind Deep Imports aus `design/primitives`, `design/components`, `design/patterns` oder
`design/internal`. Die frühere Übergangsschicht `shared/ui` ist entfernt; Importe daraus sind ohne
Ausnahme verboten. Nicht visuelle Hilfen liegen bei ihrem App-, Modul- oder Shared-Owner.

`index.css` ist der globale Einstieg für Foundations. Dazu gehört `typography.css` mit den kleinen
semantischen Text-Utilities `.muted` und `.section-label`; es enthält keine interaktiven oder
strukturellen UI-Rezepte. React-Komponenten importieren ihre colocated Styles selbst; Produkt-CSS
darf deren Darstellung nicht neu definieren.

## Schichten und Ownership

```text
app/modules -> patterns -> components -> primitives -> foundations
```

- **Foundations**: Farben, semantische Tokens, Themes, Typografie, Materialien und Motion.
- **Primitives**: dünne, zugängliche Bausteine über nativen Controls.
- **Components**: zusammengesetzte, fachneutrale UI wie Dialog, Toolbar oder SidePanel.
- **Patterns**: wiederkehrende, weiterhin fachneutrale Abläufe wie ConfirmDialog oder CommandPalette.
- **Internal**: nicht öffentliche Implementierungsdetails.

Design-Code importiert weder Produktmodule noch Plattformadapter. Übersetzte und fachliche Texte
werden immer über Props übergeben; Design-Komponenten verwenden kein `useI18n`.

Jeder öffentliche Ordner besitzt genau einen visuellen Owner. Lose Styles direkt unter
`design/components` sind verboten. Es gibt keinen Legacy-Styles-Einstieg mehr. `design/internal`
enthält ausschließlich nicht öffentliche Implementierungsdetails wie den gemeinsamen
Overlay-Fokusvertrag.

## Fünf Akzentfamilien als semantischer Vertrag

Akzentfarbe kommuniziert Bedeutung und darf nicht nur Dekoration sein. Jede Akzentfamilie besitzt
vier Rollen: `base` für graphische Fills und starke Marken, `soft` für getönte Flächen, `text` für
kleine Schrift und Icons sowie `border` für Zustandsränder und Linien.

| Familie  | Bedeutung                                           | Typische Verwendung                               |
| -------- | --------------------------------------------------- | ------------------------------------------------- |
| Gold     | Marke, aktive Auswahl und aktueller Arbeitskontext  | Selection, aktive Navigation, priorisierte Aktion |
| Rose     | Fehler, destruktive Aktion und entferntes Element   | Error, Danger, Diff-Delete, Beziehungsgraph       |
| Moss     | Erfolg, Bestätigung und hinzugefügtes Element       | SaveStatus, Success, Diff-Add, Präsenzmarke       |
| Ink Blue | Tastaturfokus, Information, Link und Editierziel    | Focus Ring, Info, Link, Drop-Fläche               |
| Copper   | ausschließlich Warning und konfliktfreie Vorwarnung | Warning Alert/Toast/Banner/Formfeedback           |

Für Text und Icons wird immer `*-text`, für bedeutungstragende Linien und Ränder `*-border` und
für getönte Hintergründe `*-soft` verwendet. `base` bleibt graphischen Fills vorbehalten.
Komponenten konsumieren bevorzugt semantische Rollen wie `--info-*`, `--success-*`,
`--warning-*`, `--error-*`, `--accent-primary-*` und `--focus-*`. Produkt-CSS verwendet direkte
Familienrollen nur in explizit geprüften Visualisierungen.

Der Schreibgarten hat zwei eigene Rollen, `--garden-leaf` (Moss) und `--garden-blossom` (Gold).
Ihre Bedeutung ist Wachstum: etwas ist gewachsen, weil geschrieben wurde. Andere Komponenten
verwenden sie nicht.

Goldene Akzente ersetzen niemals Copper-Warning oder Rose-Error/Danger. Die Kontrasttests lösen
auch Alias-Ketten auf und sichern kleine Schrift mit mindestens 4,5:1 sowie nicht-textuelle
Zustände mit mindestens 3:1 in beiden Themes und auf interaktiven Materialflächen ab. Zusätzlich
erzwingen OKLab-Farbdistanz und Hue-Abstand, dass Warning insbesondere im Light Mode klar von Gold
unterscheidbar bleibt.

## Spacing-Rhythmus und Ausnahmeratchet

Die numerische `--space-*`-Skala ist ausschließlich Geometriequelle. Öffentliche Design-CSS-Owner
verwenden für Layoutabstände semantische `--spacing-*`-Rollen aus vier geprüften Rhythmen:

| Rhythmus | Werte    | Einsatz                                      |
| -------- | -------- | -------------------------------------------- |
| Optical  | 1–4 px   | feine Icon-, Label- und Fokusbeziehungen     |
| Compact  | 6–8 px   | dichte Controls und zusammengehörige Inhalte |
| Regular  | 12–16 px | Karten, Felder und reguläre Inhaltsgruppen   |
| Section  | 24–32 px | Panels, Abschnitte und große Inhaltsflächen  |

Die bestehenden 9-/10-px-Beziehungen sind als benannte `--spacing-transition-*`-Rollen
eingefroren. Neue Transition-Rollen sind nicht erlaubt. Der Ratchet prüft alle öffentlichen
Primitive-, Component- und Pattern-CSS-Dateien für `padding`, `margin`, `gap`, logische und
physische Insets, Scroll-Insets sowie `border-spacing`. Ein direkter numerischer Token ist dort nur
zulässig, wenn er in `testing/spacingExceptions.ts` exakt mit Owner, Property, Wert, Tokenfolge,
Beziehungsname und belastbarer Begründung registriert ist. Anonyme Mengen- oder Maximalbudgets gibt
es nicht.

Die wenigen verbleibenden 18-/20-/28-px-Geometrien sind so deklarationsgenau eingefroren. Eine
Änderung an Wert oder Vorkommen schlägt fehl. Nach browsergeprüfter Normalisierung wird der Eintrag
gelöscht; neue Einträge dürfen den Ratchet nicht als bequemen Ersatz für eine semantische Rolle
verwenden. Größen-, Border- oder Transform-Geometrie außerhalb von Layoutabständen bleibt weiterhin
bei ihrem jeweils zuständigen Größenvertrag.

## Typografie-Rollen

Die numerische `--font-size-1..8`-Skala bleibt die Größenquelle in `tokens.css`.
Öffentliche Owner und Produkt-CSS wählen daraus benannte Größenrollen für Seitentitel,
Abschnittstitel, Arbeitsinhalt, Bedienung, Beschriftung, Metadaten und Zahlen. Der
[Typografie-Audit](../../../../docs/design/typography-audit.md) begründet die Zuordnung.
Arbeitsinhalte und Abschnittsüberschriften beginnen nach der geprüften Nacharbeit bei 12 px.

`legacy-micro` und `legacy-compact` kennzeichnen bestehende 9-/10-px-Verwendungen,
keine Empfehlung für neue Arbeitsinhalte. Für wiederkehrende Beziehungen stehen vollständige
Schriftrezepte aus Gewicht, Größe, Zeilenhöhe und Familie bereit:

| Rezept                 | Vertrag                  | Verwendung                               |
| ---------------------- | ------------------------ | ---------------------------------------- |
| `--font-work-body`     | 400 · 14 px / 1,55 · UI  | längere Assistentenvorschläge und Fragen |
| `--font-code`          | 400 · 12 px / 1,5 · Mono | technische Listen und Protokolle         |
| `--font-field-label`   | 500 · 12 px / 1,4 · UI   | Feld- und Bearbeitungslabels             |
| `--font-section-label` | 600 · 12 px / 1,35 · UI  | Panelköpfe und kleine Abschnittstitel    |

`--tracking-label` (0,04 em) und `--tracking-section-label` (0,06 em) ergänzen Labels und
Abschnittstitel. Großschreibung wird beim Owner gewählt, damit eingegebene Namen ihre Schreibweise
behalten. Kontextuelle Hervorhebung darf das Gewicht ändern. Seitentitel, Manuskriptsatz,
Steuerelemente mit geerbter Schrift und kompakte Statusangaben behalten ihre optische Abstimmung.
`--ui`, `--prose` und `--mono` benennen die Schriftstapel. Druck- und Zoomgeometrie bleibt beim Owner.
`testing/typographyRoles.test.ts` prüft Rollenauflösung, Mindestlesegröße und semantische Größen in
öffentlichen Komponenten; Galerie- und Produkttests prüfen die gerenderte Hierarchie und Umbruch.

## Öffentlicher Katalog

Der öffentliche Barrel umfasst 38 vollständig colocated APIs. Ihre Architektur ist stabil; ihre
visuellen Zustände werden zusätzlich durch die maschinenlesbare Auditmatrix unter
`testing/gallery/auditProfiles.ts` geratet.

### Primitives

| API                | Zweck                                                     |
| ------------------ | --------------------------------------------------------- |
| `Button`           | Beschriftete Aktionen mit Tone, Size, Loading und Pressed |
| `Checkbox`         | Native Checkbox mit Messages und sicherem Touchziel       |
| `Field`            | Label-, Description-, Hint- und Error-Vertrag             |
| `IconButton`       | Icon-only-Aktion mit verpflichtendem Accessible Name      |
| `SegmentedControl` | Zugängliche exklusive Auswahl kompakter Optionen          |
| `Select`           | Zugängliches natives Auswahlfeld                          |
| `TextArea`         | Zugänglicher nativer mehrzeiliger Textbereich             |
| `TextField`        | Zugängliches natives einzeiliges Eingabefeld              |

### Components

| API                | Zweck                                                      |
| ------------------ | ---------------------------------------------------------- |
| `AdaptivePanel`    | Responsiver Panel-Container für verfügbare Flächen         |
| `Alert`            | Semantische Status- und Fehlermeldung                      |
| `Chip`             | Kompaktes Label beziehungsweise filterbarer Zustand        |
| `Dialog`           | Modaler Dialog mit Fokus- und Größenvertrag                |
| `Disclosure`       | Ein- und ausklappbarer Inhaltsbereich                      |
| `EmptyState`       | Konsistenter leerer Zustand mit optionaler Aktion          |
| `FieldHelp`        | Hilfetext eines Felds, klappt darunter auf (sonst Tooltip) |
| `ListboxSelect`    | Tastaturbedienbare Listbox-Auswahl                         |
| `Menu`             | Menü, Eintrag, Separator, Unter- und Kontextmenü           |
| `PageState`        | Seitenfüllender Loading-, Error- oder Empty-State          |
| `DetailPanel`      | Detailbereich mit Kopf, Reitern, Fuß und Löschknopf        |
| `Popover`          | Nicht modales, positioniertes Overlay                      |
| `ProgressBar`      | Bestimmter oder unbestimmter Fortschritt; `active` = läuft |
| `SaveStatus`       | Kompakter Speicher- und Synchronisationszustand            |
| `ScrollArea`       | Semantikerhaltende, gestaltete Scrollfläche                |
| `Sheet`            | Modale Seitenfläche mit Fokusvertrag                       |
| `SidePanel`        | Binder-/Inspector-Fläche mit Default- und Fill-Breite      |
| `StatusBar`        | Gemeinsame Statuszeile für Arbeitskontext und Rückmeldung  |
| `Tabs`             | Zugängliche Tab-Navigation und Panels                      |
| `Toast`            | Flüchtige Statusmeldung und Toast-Region                   |
| `ToolbarButton`    | Einheitliche Toolbar-Aktion mit responsivem Label          |
| `Tooltip`          | Kurze Zusatzhilfe bei Hover, Fokus und Tippen              |
| `UndoRedoControls` | Gekoppelte Undo-/Redo-Aktionen                             |
| `WorkspaceToolbar` | Struktur und Gruppierung eines Workspace-Kontexts          |

### Patterns

| API                | Zweck                                                                     |
| ------------------ | ------------------------------------------------------------------------- |
| `CommandPalette`   | Such- und Tastaturablauf für Kommandos                                    |
| `ConfirmDialog`    | Bestätigung, optional mit Hold-to-confirm                                 |
| `DropdownMenu`     | Trigger-, Open-/Close- und Fokuskomposition für Menüs                     |
| `CollapsibleGroup` | Listengruppe mit Kopf zum Auf- und Zuklappen; Zustand liegt beim Aufrufer |
| `SelectableRow`    | Auswahlzeile mit Metadaten und Nebenaktion                                |
| `SelectionCard`    | Visuell stärkere auswählbare Karte                                        |
| `SelectionMenu`    | Auswahlablauf innerhalb eines Menüs                                       |

## Verbindlicher Folder-Vertrag

Jeder öffentliche Primitive-, Component- und Pattern-Ordner enthält exakt benannte Contract-Dateien:

```text
Component/
├── Component.tsx
├── Component.css
├── Component.test.tsx
├── Component.story.tsx
└── index.ts
```

Auch ein rein komponierender visueller Owner besitzt eine lokale CSS-Datei; sie darf dokumentiert
leer sein oder ausschließlich lokale Komposition enthalten. Der statische Public-API-Check prüft
diese fünf Dateien anhand des Ordnernamens.

Interaktive Komponenten benötigen sichere native Defaults, Accessible Name und Rolle,
Tastaturverträge sowie definiertes Fokusverhalten. Das Auditprofil ordnet relevante Stories
explizit Capabilities wie Disabled, Loading, Error, LongContent, Touch, Overlay und Scrolling zu.
Neue Folder oder Gallery-Stories ohne diese bewusste Zuordnung scheitern im Test.

## Feature-CSS

Produktnahe Styles bleiben neben ihrem fachlichen Owner. Erlaubt sind Layout,
Canvas-/Graph-Darstellungen und domänenspezifische Zustände. Nicht erlaubt sind neue allgemeine
Button-, Input-, Select-, Dialog-, Overlay- oder Fokusrezepte. Benötigt ein Feature eine fehlende
Variante, wird sie zuerst als typisierte Design-API modelliert.

Im produktiven TSX gelten absolute Nullverbote für rohe `button`-, `input`-, `select`- und
`textarea`-Controls sowie für retired Recipe-Klassen. Produkt-CSS darf weder native Control-Typen
selektieren noch colocated Design-Owner-Klassen überschreiben. Ein explizites Manifest schützt die
Owner aller 38 Folder inklusive BEM-Elementen, Modifiern und Portal-/Listen-Unterowner. Diese Regeln
besitzen keine produktive Ausnahme- oder Übergangsschicht.

## Menü- und Auswahlvertrag

Produktcode baut Aktionsmenüs nie direkt aus `Menu`, `Popover` und eigenem Open State zusammen.
Er verwendet `DropdownMenu`; dessen Trigger-Props besitzen `aria-haspopup`, `aria-expanded`,
`aria-controls`, ArrowUp-/ArrowDown-Öffnung, Escape und Fokus-Restore. `MenuItem` erhält sichtbare
Inhalte über `label` und `icon`; Löschen und andere irreversible Aktionen tragen `tone="danger"`.
Nicht interaktive Statusinhalte stehen über `DropdownMenu.header` außerhalb von `role="menu"`.

`MenuSubmenu` ist der einzige verschachtelte Menüvertrag. ArrowRight, Enter und Leertaste öffnen,
ArrowLeft kehrt zum Elternmenü zurück; das Untermenü wird an allen Viewportkanten begrenzt. Kurze
mobile Popover-/Menüinhalte werden als inhaltshohe Bottom-Sheets dargestellt. Lange Inhalte wachsen
bis höchstens 88 dVH und scrollen im expliziten Design-Owner.

Jedes solche Sheet hat einen feststehenden Kopf mit dem Namen der Fläche und einem sichtbaren
Ausweg: „Schließen“ rechts, in einem Untermenü „Zurück“ links, das nur das Untermenü schließt. Die
Beschriftungen kommen aus `OverlayLabels`, das die Anwendung in ihrer Sprache bereitstellt. Die
Fokusschleife eines Overlays umfasst nur, was Tab erreichen kann; von einem Eintrag mit
`tabindex="-1"` führt Tab zum nächsten erreichbaren Element und bleibt im Overlay.

Auswahl-APIs bleiben semantisch getrennt:

- `Select`: natives, beschriftetes Formularfeld für dichte Einstellungen;
- `ListboxSelect`: adaptive, gestaltete Auswahl in Toolbars und Overlays;
- `SelectionMenu`: Aktionen auf einer Textauswahl;
- `CommandPalette`: durchsuchbare Befehlsauswahl;
- `DropdownMenu`: Aktionsliste; `MenuSubmenu`: verschachtelte Aktionsliste.

`check_menu_contracts.mjs` blockiert direkte produktive `<Menu>`-Nutzung, handgeschriebene
Menütrigger, unstrukturierte Einträge, destruktive Icons ohne Danger-Ton und zurückgezogene lokale
Dropdown-Rezepte.

## Aktionsränge in Workspace-Toolbars

Eine Workspace-Toolbar kennt genau drei Ränge, und jede Aktion beantwortet beim Lesen sofort,
welchen sie hat:

| Rang            | Darstellung                    | Wofür                                            |
| --------------- | ------------------------------ | ------------------------------------------------ |
| Betont          | `WorkspaceToolbarCreateButton` | Etwas Neues anlegen -- der einzige gefüllte Rang |
| Umschalter      | Ghost mit `aria-pressed`       | Panel, Modus oder Ansicht ein- und ausschalten   |
| Reguläre Aktion | `ToolbarButton` (Ghost)        | Alles Übrige: exportieren, verwalten, löschen    |

Betonung gehört dem Anlegen. Kein Export, kein Umschalter und keine destruktive Aktion trägt
`appearance="primary"`; ein Umschalter wird nie `secondary`, sondern zeigt seinen Zustand über
`aria-pressed`.

Die Reihenfolge gehört nicht der einzelnen Ansicht. `WorkspaceToolbarActions` nimmt vier Slots und
rendert sie immer in derselben Folge:

```tsx
<WorkspaceToolbarActions
  create={/* Neues anlegen */}
  view={/* Panels, Modi, Ansichtsmenüs */}
  history={/* Undo, Redo, Fassungen */}
  actions={/* exportieren, verwalten, löschen */}
/>
```

Der Strip nimmt bewusst keine `children` mehr: eine Ansicht entscheidet, was in einen Slot kommt,
nie wo der Slot sitzt. Dadurch liegt dieselbe Art von Aktion in Manuskript, Welt, Timeline, Orten
und Storyboard an derselben Stelle, und TypeScript weist die alte freie Komposition ab.
`check_action_ranks.mjs` prüft die Rangregel in jeder Datei, die einen Strip rendert; Dialoge und
Canvas-Overlays folgen ihren eigenen Verträgen und sind nicht im Geltungsbereich.

## Produktzustands-Tiefe

Ein grüner Komponenten- oder Workspace-Grundzustand deckt keine Oberfläche ab, die erst hinter
Tabs, Disclosures, Untermenüs oder einem zweiten Modal sichtbar wird. Jeder produktive Zustand ab
der zweiten Interaktionstiefe benötigt deshalb mindestens einen Browservertrag, der den echten Pfad
dorthin ausführt. Eine reine Existenzprüfung in JSDOM zählt nicht als Layoutabdeckung.

Der Browservertrag prüft am kleinsten unterstützten Viewport mindestens: vollständige Begrenzung im
Viewport, keinen horizontalen inneren oder Dokument-Overflow, bei absichtlich langen Inhalten genau
einen vertikalen Scroll-Owner, symmetrische Insets, Touchziele, geometrische Zentrierung kompakter
Inhalte sowie eine tatsächlich erfolgreiche Kernaktion. Bei persistenten Editorzuständen umfasst die
Kernaktion Speichern und Reload. Verschachtelte Modals prüfen zusätzlich, dass nur die oberste Ebene
interaktiv und für Assistenztechnologien sichtbar ist, Escape nur diese Ebene schließt und den Fokus an
ihren Auslöser zurückgibt.

## Latest-value-Refs (`useLatest`)

Ein Callback oder Effect, der den neuesten Wert lesen soll, ohne neu zu abonnieren, nimmt
`useLatest(value)` aus `shared/hooks/useLatest.ts`. Der Hook liegt in `shared`, nicht in
`design/internal`, weil auch Produktmodule ihn brauchen und Deep Imports in `design/internal`
verboten sind. Er weist in `useInsertionEffect` zu, nie im Render. Insertion-Effects laufen vor allen
Layout-Effects desselben Commits, deshalb sehen Event-Handler, passive Effects, Kind-Layout-Effects
und Ref-Callbacks den neuen Wert.

```ts
const onCloseRef = useLatest(onClose);
```

- **Namensregel:** Das Ergebnis heißt immer `…Ref`. `react-hooks/refs` erkennt Refs am Namen und
  meldet nur dann weiter Lesezugriffe im Render. `useLatest.lint.test.ts` prüft beides: die Regel an
  einer Probe und den Namen an jedem Aufruf unter `packages/client/src`.
- **Schreiben:** Außer dem Hook selbst gibt es eine zweite erlaubte Schreibstelle. Ein Handler darf
  den Wert vorziehen, den er gerade weitergibt, damit ein zweiter synchroner Aufruf vor dem nächsten
  Commit ihn sieht. Der nächste Commit überschreibt ihn wieder mit der Prop. Für eine Änderung auf dem
  neuesten Stand macht das `useChangeAhead(valueRef, onChange)`: `change((current) => next)`. Von Hand
  (`draftRef.current = next; onChange(next);`) nur, wo das nicht passt. Jeder andere Schreibzweck
  braucht einen eigenen `useRef`.
- **`useEffectEvent`** nur, wenn der Wert ausschließlich in Effects gelesen wird. Ein Effect-Event
  wird nicht als Prop oder Callback weitergegeben und steht nicht in einem Dependency-Array; für
  identitätsstabile Callbacks (Editor, React Flow, Loader) ist es deshalb kein Ersatz.
- **Unterdrückungen:** Jede verbleibende `eslint-disable-next-line react-hooks/...` nennt ihren
  konkreten Grund an dieser Stelle (wer liest den Wert wann, und warum genügt der Hook nicht). Ein
  wiederholter Standardtext zählt nicht als Begründung. `reportUnusedDisableDirectives` ist ein
  Fehler, eine überflüssig gewordene Unterdrückung macht Lint also rot.

## Umsetzungsstatus

Die Architektur- und Produktmigration vom 25. August 2026 ist abgeschlossen: Alle Aufrufer
verwenden den öffentlichen Design-Barrel, `shared/ui` und die Legacy-Styles sind entfernt, und die
statischen Debt-Inventare stehen auf null. Dieser historische Nachweis ist ausdrücklich kein
vollständiger visueller Abschlussnachweis.

Seit dem 26. August läuft deshalb das strengere
`Design-Component-Audit v2` (`ai/design-component-audit-2026-08.md`, ein lokales, nicht versioniertes Arbeitsdokument). Es prüft zusätzlich
semantische Farbrollen, Spacing-Rhythmus, innere und Portal-Overflows, Narrow-Container,
Hit-Targets sowie Produktkompositionen. Sein Definition-of-Done ersetzt für visuelle Konsistenz die
frühere Aussage „alle Gallery-Tests sind grün“.

Historischer Architektur-Nachweis vom 25. August 2026:

- damals 34 öffentliche Ordner mit jeweils fünf Contract-Dateien, also 170 colocated Vertragsdateien;
- 132 Vitest-Dateien mit 547 bestandenen Tests;
- 24 von 24 bestandene Gallery-Browserverträge über Desktop, Intermediate, Compact und Touch,
  jeweils in Light und Dark inklusive Axe und Overflow;
- 85 bestandene Produkt-E2Es bei 50 bewusst projektabhängig übersprungenen Kombinationen sowie
  danach 6 von 6 gezielte Produkt-Axe-Prüfungen auf dem finalen Farbstand;
- 23 bestandene Architektur- und 40 bestandene Design-System-Gates;
- null rohe Produkt-Controls, Legacy-Klassen, native Control-Selektoren,
  Design-Owner-Overrides, Design-Deep-Imports oder `shared/ui`-Importe;
- erfolgreicher TypeScript- und Production-Build.

## Definition of Done

Eine öffentliche Komponente ist fertig, wenn:

- ihre fachneutrale API alle benötigten Varianten ohne Feature-Klassen ausdrückt;
- alle sichtbaren Texte und Accessible Labels per Props kommen;
- die fünf Contract-Dateien vollständig sind;
- Unit-Tests DOM-Semantik, Events, Disabled State, Tastatur und Fokus abdecken;
- ihr Auditprofil alle relevanten Theme-, Viewport-, Portal-, Scroll- und Inhaltszustände benennt;
- jeder produktive Zustand ab der zweiten Interaktionstiefe durch einen geometrischen Browservertrag
  mit erfolgreicher Kernaktion abgedeckt ist;
- sie über `design/index.ts` exportiert und ausschließlich darüber konsumiert wird;
- Gallery-, Axe-, Canvas-/Portal-/Inner-Overflow-, Touch-, Narrow-Host- und relevante berechnete
  visuelle Verträge grün sind;
- ihr erster Produkteinsatz keine lokale Sonderlösung und keinen Debt-Eintrag benötigt.

## Enforcement

`npm run check:design-system` prüft unter anderem:

- keine Design-Deep-Imports und keinerlei Importe aus dem entfernten `shared/ui`;
- vollständige, exakt benannte öffentliche Component-Folder;
- keine losen CSS-Dateien unter `design/components`;
- absolute Nullbestände für rohe Controls, retired Recipe-Klassen, native Control-Selektoren und
  direkte CSS-Design-Owner-Overrides;
- keine lokale Menükomposition, manuelle Menütrigger oder unstrukturierte/destruktiv falsch
  getönte Menüeinträge im Produktcode;
- die Aktionsränge der Workspace-Toolbars: betont ist ausschließlich der Create-Vertrag, und ein
  Umschalter bleibt leise;
- genau ein öffentlicher Scrollbar-Owner: lokale `scrollbar-color`-, `scrollbar-width`- oder
  `::-webkit-scrollbar`-Rezepte sind ohne Ausnahme verboten;
- vollständiges CSS-Owner-Manifest für jeden öffentlichen Design-Folder;
- exakt fünf chromatische Familien, Theme-Parität und verbindliche semantische Rollenzuordnung;
- vier semantische Spacing-Rhythmen und ausschließlich deklarationsgenaue, begründete
  Zwischenwert-Ausnahmen statt anonymer Budgets;
- Biome über den gesamten Ordner `packages/client/src/design`;
- das Register `contracts/design-exceptions.json`: jede Abweichung der Liste unten steht dort.
  Neue, entfallene oder anders gezählte Stellen machen die Prüfung rot, in beide Richtungen.

Dass jeder Eintrag Grund und Entscheidung trägt, prüft `npm run check:contracts`.

### Eigene Lösungen: die Reihenfolge

1. Eine vorhandene Komponente verwenden.
2. Sonst eine gemeinsame Komponente in `design/` anlegen oder eine vorhandene erweitern.
3. Nur im Ausnahmefall im Produktcode selbst bauen, mit Registereintrag: `use-existing-later`
   (die Bibliothek soll die Stelle später übernehmen), `new-shared-component` (dafür fehlt noch
   eine gemeinsame Komponente) oder `custom-by-design` (bleibt absichtlich eigen).

### Was die Prüfung sieht

Geprüft werden `app/`, `modules/` und `shared/` unter `packages/client/src`. Die Liste ist
abschließend; jede Zeile hat einen Test gleicher Kennung
(`tools/quality/design_closed_list.test.mjs`).

| ID    | Gesehen                                                                                                                                                                                                               |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DS-01 | `role="dialog"`                                                                                                                                                                                                       |
| DS-02 | `role="alertdialog"`                                                                                                                                                                                                  |
| DS-03 | `role="menu"`                                                                                                                                                                                                         |
| DS-04 | `role="menuitem"`                                                                                                                                                                                                     |
| DS-05 | `role="tooltip"`                                                                                                                                                                                                      |
| DS-06 | `role="tablist"`                                                                                                                                                                                                      |
| DS-07 | `role="tab"`                                                                                                                                                                                                          |
| DS-08 | `role="switch"`                                                                                                                                                                                                       |
| DS-09 | `role="listbox"`                                                                                                                                                                                                      |
| DS-10 | `role="option"`                                                                                                                                                                                                       |
| DS-11 | such a role in a choice (`? "dialog" : undefined`, `\|\| "menu"`)                                                                                                                                                     |
| DS-12 | `<a` with `onClick`                                                                                                                                                                                                   |
| DS-13 | `<a` with the class `ui-button`, `icon-button`, `primary` or `secondary-action`                                                                                                                                       |
| DS-14 | a literal colour (`#ff0000`, `rgb(`, `rgba(`, `hsl(`, `hsla(`, or a basic colour name such as `red`) at `color`, `background`, `backgroundColor`, `borderColor`, `borderTopColor`, `outlineColor`, `fill` or `stroke` |
| DS-15 | a computed value at a colour property                                                                                                                                                                                 |
| DS-16 | a literal colour in a custom property                                                                                                                                                                                 |
| DS-17 | a colour inside `border` or `borderTop`                                                                                                                                                                               |
| DS-18 | a colour inside `outline`                                                                                                                                                                                             |
| DS-19 | a colour inside `boxShadow`                                                                                                                                                                                           |
| DS-20 | a colour inside `textShadow`                                                                                                                                                                                          |
| DS-21 | a length in `px`, `rem` or `em` at `margin`, `marginTop`, `padding`, `paddingLeft`, `gap`, `rowGap`, `columnGap` or `fontSize`                                                                                        |
| DS-22 | a number other than 0 at such a property                                                                                                                                                                              |
| DS-23 | `style={`: the object of the nearest declaration of that name                                                                                                                                                         |
| DS-24 | `style={` naming a module constant                                                                                                                                                                                    |
| DS-25 | either side of a choice in `style={`                                                                                                                                                                                  |
| DS-26 | `position: "fixed"` in an inline style                                                                                                                                                                                |
| DS-27 | `createPortal(`, also as `ReactDOM.createPortal`                                                                                                                                                                      |
| DS-28 | `position: fixed` in CSS, keyed by the selector chain                                                                                                                                                                 |
| DS-29 | the same in a nested rule with `&`, the parent selector taken as written                                                                                                                                              |

### Was sie nicht sieht

| Schreibweise                                                                        | Warum sie draußen bleibt                        |
| ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| `config/`, `i18n/`, `platform/` und neue Ordner neben `app/`, `modules/`, `shared/` | der Bereich ist der der Debt-Prüfung            |
| `role={ROLE}`, `role` über `{...props}`                                             | brauchte Datenfluss                             |
| ein Stil aus einem anderen Modul, aus `styles.box` oder aus `useMemo`               | brauchte Datenfluss                             |
| ein berechneter Wert in `border`, `outline`, `boxShadow`, `textShadow`              | Kurzschreibweisen mischen Maße und Farbe        |
| `borderRadius`, `lineHeight`, `width` und andere Maße                               | keine Abstände oder Schriftgrößen               |
| `createPortal` unter anderem Importnamen                                            | nirgends so geschrieben                         |
| native `<dialog>` und `popover`-Attribut                                            | über native Elemente ist noch nicht entschieden |
| `<a role="button">` ohne `onClick` und Button-Klasse                                | ohne beides ist es kein Bedienelement           |
| `position: var(--x)` in CSS                                                         | brauchte die Auflösung der Variable             |
| `caretColor`, `accentColor`, `textDecorationColor`                                  | keine der genannten Farbeigenschaften           |
| Farbnamen in einem Verlauf, `linear-gradient(red, blue)`                            | ein Farbname zählt nur als ganzer Wert          |
| Längen in `%`, `ch`, `vw` und anderen Einheiten                                     | relativ, keine festen Maße                      |
| andere Button-Klassen an `<a>`, etwa `ui-toolbar-button`                            | nur die vier Klassen der Zeile zählen           |

Die lokalen Einstiegspunkte sind:

```text
npm run check:design-system
npm run test:design
npm run design:gallery
```

Debt-Baselines dürfen keine neue Ausnahme vom Nullvertrag einführen. Screenshot-Baselines werden
erst nach stabilen Tests und bewusster visueller Prüfung aktualisiert. Ein grüner Screenshot allein
definiert kein gutes Design; die akzeptierte API und ihr zugänglicher Verhaltensvertrag tun es.
