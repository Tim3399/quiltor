import { RotateCcw, X } from "lucide-react";
import type { ChangeEvent, ReactNode } from "react";
import {
  Button,
  Checkbox,
  Disclosure,
  FieldHelp,
  IconButton,
  Select,
  SidePanelBody,
  SidePanelHeader,
  TextField,
} from "../../design";
import { useI18n } from "../../i18n";
import {
  BOOK_LAYOUT_LIMITS,
  BOOK_PAGE_SIDES,
  type BookLayoutNumber,
  leavesTextArea,
} from "../../shared";
import {
  BOOK_LAYOUT_PRESETS,
  BOOK_METADATA_FIELDS,
  type BookLayoutPresetId,
  type BookLayoutSettings,
  bookLayoutMatchesPreset,
} from "./bookLayout";
import { NumberSetting } from "./NumberSetting";
import "./BookLayoutInspector.css";

/**
 * What a field accepts: the contract's limits, and on a page only what leaves room for the text.
 * Whole tenths there, and never less than the value that stands.
 */
function numberRange(settings: BookLayoutSettings, key: BookLayoutNumber) {
  const limit = BOOK_LAYOUT_LIMITS[key];
  let { min, max }: { min: number; max: number } = limit;
  for (const side of BOOK_PAGE_SIDES) {
    const fits = (value: number) => leavesTextArea({ ...settings, [key]: value }, side);
    const tenths = { min: Math.ceil(min * 10), max: Math.floor(max * 10) };
    if (key === side.page) {
      while (tenths.min < tenths.max && !fits(tenths.min / 10)) tenths.min += 1;
      min = Math.min(tenths.min / 10, settings[key]);
    } else if ((side.taken as readonly string[]).includes(key)) {
      while (tenths.max > tenths.min && !fits(tenths.max / 10)) tenths.max -= 1;
      max = Math.max(tenths.max / 10, settings[key]);
    }
  }
  return { min, max, ...("whole" in limit ? { step: 1 } : {}) };
}

interface BookLayoutInspectorProps {
  settings: BookLayoutSettings;
  onChange: (settings: BookLayoutSettings) => void;
  onClose: () => void;
}

/** The named settings whose value is a `Value`. */
type SettingOf<Value> = keyof {
  [Key in keyof BookLayoutSettings as string extends Key
    ? never
    : BookLayoutSettings[Key] extends Value
      ? Key
      : never]: Key;
};

const pageFormats = {
  "6x9": [152.4, 228.6],
  a5: [148, 210],
  "5.5x8.5": [139.7, 215.9],
} as const;

export function BookLayoutInspector({ settings, onChange, onClose }: BookLayoutInspectorProps) {
  const { t } = useI18n();
  const matchedPreset = (Object.keys(BOOK_LAYOUT_PRESETS) as BookLayoutPresetId[]).find((id) =>
    bookLayoutMatchesPreset(settings, id),
  );
  const patch = (next: Partial<BookLayoutSettings>) => {
    const candidate = { ...settings, ...next };
    if (!BOOK_PAGE_SIDES.every((side) => leavesTextArea(candidate, side))) return;
    onChange(candidate);
  };
  // What a field needs to show one setting and to change it.
  const number = (key: BookLayoutNumber) => ({
    value: settings[key],
    ...numberRange(settings, key),
    onChange: (value: number) => patch({ [key]: value }),
  });
  const toggle = (key: SettingOf<boolean>) => ({
    checked: settings[key],
    onChange: (value: boolean) => patch({ [key]: value }),
  });
  const text = (key: "bookTitle" | "subtitle" | "author" | "series" | "volume") => ({
    value: settings[key],
    onChange: (value: string) => patch({ [key]: value }),
  });
  /** The options of a select are the values its setting knows. */
  const choice = (key: SettingOf<string>) => ({
    value: settings[key],
    onChange: (event: ChangeEvent<HTMLSelectElement>) => patch({ [key]: event.target.value }),
  });
  const applyPreset = (preset: BookLayoutPresetId) => {
    const metadata = Object.fromEntries(BOOK_METADATA_FIELDS.map((key) => [key, settings[key]]));
    onChange({ ...BOOK_LAYOUT_PRESETS[preset], ...metadata });
  };

  return (
    <>
      <SidePanelHeader
        className="book-layout-inspector__header"
        title={t("bookLayout")}
        actions={
          <IconButton
            label={t("closeInspector")}
            icon={<X />}
            onClick={onClose}
            title={t("closeInspector")}
          />
        }
      />
      <SidePanelBody className="book-layout-inspector">
        <section className="book-layout-inspector__preset" aria-label={t("layoutPreset")}>
          <Select
            label={t("layoutPreset")}
            value={matchedPreset ?? settings.preset}
            onChange={(event) => applyPreset(event.target.value as BookLayoutPresetId)}
          >
            <option value="quiltor-novel">{t("presetQuiltorNovel")}</option>
            <option value="classic-paperback">{t("presetClassicPaperback")}</option>
            <option value="a5-manuscript">{t("presetA5Manuscript")}</option>
          </Select>
          <Button
            className="book-layout-inspector__reset"
            size="compact"
            appearance="ghost"
            icon={<RotateCcw />}
            onClick={() => applyPreset(settings.preset)}
          >
            {t("resetLayoutPreset")}
          </Button>
        </section>

        <Disclosure summary={t("bookMetadata")} open>
          <TextSetting label={t("bookTitle")} maxLength={1000} {...text("bookTitle")} />
          <TextSetting label={t("bookSubtitle")} maxLength={1000} {...text("subtitle")} />
          <TextSetting label={t("bookAuthor")} maxLength={1000} {...text("author")} />
          <TextSetting label={t("bookSeries")} maxLength={1000} {...text("series")} />
          <TextSetting label={t("bookVolume")} maxLength={1000} {...text("volume")} />
          <Toggle label={t("showNovelLabel")} {...toggle("showNovelLabel")} />
          <Toggle label={t("showVersion")} {...toggle("showVersion")} />
          <Toggle label={t("showDate")} {...toggle("showDate")} />
        </Disclosure>

        <Disclosure summary={t("pageSetup")} open>
          <Select
            label={t("pageFormat")}
            value={settings.pageFormat}
            onChange={(event) => {
              const pageFormat = event.target.value as BookLayoutSettings["pageFormat"];
              const dimensions = pageFormat === "custom" ? null : pageFormats[pageFormat];
              patch({
                pageFormat,
                ...(dimensions ? { pageWidthMm: dimensions[0], pageHeightMm: dimensions[1] } : {}),
              });
            }}
          >
            <option value="6x9">6 × 9″</option>
            <option value="5.5x8.5">{t("pageFormatDigest")}</option>
            <option value="a5">{t("pageFormatA5")}</option>
            <option value="custom">{t("customPageFormat")}</option>
          </Select>
          <NumberSetting
            label={t("pageWidthMm")}
            {...number("pageWidthMm")}
            disabled={settings.pageFormat !== "custom"}
          />
          <NumberSetting
            label={t("pageHeightMm")}
            {...number("pageHeightMm")}
            disabled={settings.pageFormat !== "custom"}
          />
          <NumberSetting label={t("marginInnerMm")} {...number("marginInnerMm")} />
          <NumberSetting label={t("marginOuterMm")} {...number("marginOuterMm")} />
          <NumberSetting label={t("marginTopMm")} {...number("marginTopMm")} />
          <NumberSetting label={t("marginBottomMm")} {...number("marginBottomMm")} />
          <NumberSetting label={t("gutterMm")} {...number("gutterMm")} />
          <Toggle label={t("mirrorMargins")} {...toggle("mirrorMargins")} />
        </Disclosure>

        <Disclosure summary={t("bodyTypography")} open>
          <Select label={t("fontFamily")} {...choice("fontFamily")}>
            <option value="eb-garamond">{t("fontEbGaramond")}</option>
            <option value="literata">{t("fontLiterata")}</option>
            <option value="source-serif-4">{t("fontSourceSerif4")}</option>
            <option value="crimson-pro">{t("fontCrimsonPro")}</option>
            <option value="libre-baskerville">{t("fontLibreBaskerville")}</option>
          </Select>
          <NumberSetting label={t("fontSizePt")} {...number("fontSizePt")} step={0.25} />
          <FieldHelp label={t("fieldHelp", { field: t("lineHeight") })} text={t("lineHeightHelp")}>
            {(help) => (
              <NumberSetting
                label={t("lineHeight")}
                actions={help}
                {...number("lineHeight")}
                step={0.05}
              />
            )}
          </FieldHelp>
          <FieldHelp
            label={t("fieldHelp", { field: t("textAlignment") })}
            text={t("textAlignmentHelp")}
          >
            {(help) => (
              <Select label={t("textAlignment")} actions={help} {...choice("alignment")}>
                <option value="justify">{t("alignmentJustify")}</option>
                <option value="left">{t("alignmentLeft")}</option>
              </Select>
            )}
          </FieldHelp>
          <FieldHelp
            label={t("fieldHelp", { field: t("hyphenation") })}
            text={t("hyphenationHelp")}
          >
            {(help) => (
              <Toggle label={t("hyphenation")} actions={help} {...toggle("hyphenation")} />
            )}
          </FieldHelp>
          <FieldHelp
            label={t("fieldHelp", { field: t("firstLineIndent") })}
            text={t("firstLineIndentHelp")}
          >
            {(help) => (
              <Toggle label={t("firstLineIndent")} actions={help} {...toggle("firstLineIndent")} />
            )}
          </FieldHelp>
          <FieldHelp
            label={t("fieldHelp", { field: t("firstLineIndentEm") })}
            text={t("firstLineIndentEmHelp")}
          >
            {(help) => (
              <NumberSetting
                label={t("firstLineIndentEm")}
                actions={help}
                {...number("firstLineIndentEm")}
                step={0.05}
                disabled={!settings.firstLineIndent}
              />
            )}
          </FieldHelp>
          <FieldHelp
            label={t("fieldHelp", { field: t("paragraphSpacingEm") })}
            text={t("paragraphSpacingEmHelp")}
          >
            {(help) => (
              <NumberSetting
                label={t("paragraphSpacingEm")}
                actions={help}
                {...number("paragraphSpacingEm")}
                step={0.05}
              />
            )}
          </FieldHelp>
          <FieldHelp label={t("fieldHelp", { field: t("widows") })} text={t("widowsHelp")}>
            {(help) => <NumberSetting label={t("widows")} actions={help} {...number("widows")} />}
          </FieldHelp>
          <FieldHelp label={t("fieldHelp", { field: t("orphans") })} text={t("orphansHelp")}>
            {(help) => <NumberSetting label={t("orphans")} actions={help} {...number("orphans")} />}
          </FieldHelp>
        </Disclosure>

        <Disclosure summary={t("chapterLayout")}>
          <Select label={t("chapterStart")} {...choice("chapterStart")}>
            <option value="next-page">{t("chapterStartNextPage")}</option>
            <option value="right-page">{t("chapterStartRightPage")}</option>
          </Select>
          <NumberSetting label={t("chapterTopMm")} {...number("chapterTopMm")} />
          <Toggle label={t("showChapterNumber")} {...toggle("chapterNumber")} />
          <Select
            label={t("chapterNumberStyle")}
            disabled={!settings.chapterNumber}
            {...choice("chapterNumberStyle")}
          >
            <option value="number">1</option>
            <option value="padded">01</option>
            <option value="chapter">{t("chapterWordNumber")}</option>
          </Select>
          <Toggle label={t("showChapterTitle")} {...toggle("chapterTitle")} />
          <Select label={t("chapterAlignment")} {...choice("chapterAlignment")}>
            <option value="left">{t("alignmentLeft")}</option>
            <option value="center">{t("alignmentCenter")}</option>
          </Select>
          <NumberSetting
            label={t("chapterTitleSizePt")}
            {...number("chapterTitleSizePt")}
            step={0.25}
          />
          <Toggle label={t("dropCap")} {...toggle("dropCap")} />
          <Toggle label={t("chapterFirstIndent")} {...toggle("chapterFirstIndent")} />
        </Disclosure>

        <Disclosure summary={t("sceneBreaks")}>
          <TextSetting
            label={t("sceneSymbol")}
            value={settings.sceneSymbol}
            maxLength={32}
            onChange={(sceneSymbol) =>
              patch({ sceneSymbol: sceneSymbol.trim() ? sceneSymbol : "" })
            }
          />
          <NumberSetting label={t("sceneSpaceBeforeMm")} {...number("sceneSpaceBeforeMm")} />
          <NumberSetting label={t("sceneSpaceAfterMm")} {...number("sceneSpaceAfterMm")} />
        </Disclosure>

        <Disclosure summary={t("pageNumbering")}>
          <Toggle label={t("showPageNumbers")} {...toggle("pageNumbers")} />
          <Select
            label={t("pageNumberPosition")}
            disabled={!settings.pageNumbers}
            {...choice("pageNumberPosition")}
          >
            <option value="bottom-center">{t("pageNumberBottomCenter")}</option>
            <option value="bottom-outside">{t("pageNumberBottomOutside")}</option>
            <option value="top-outside">{t("pageNumberTopOutside")}</option>
          </Select>
          <Toggle label={t("hideChapterPageNumbers")} {...toggle("hideChapterPageNumbers")} />
          <Toggle label={t("hideTitlePageNumber")} {...toggle("hideTitlePageNumber")} />
          <Toggle label={t("numberFromFirstChapter")} {...toggle("numberFromFirstChapter")} />
        </Disclosure>
      </SidePanelBody>
    </>
  );
}

function TextSetting({
  label,
  value,
  maxLength,
  onChange,
}: {
  label: string;
  value: string;
  maxLength?: number;
  onChange: (value: string) => void;
}) {
  return (
    <TextField
      label={label}
      value={value}
      maxLength={maxLength}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function Toggle({
  label,
  actions,
  checked,
  onChange,
}: {
  label: string;
  actions?: ReactNode;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <Checkbox
      containerClassName="book-layout-inspector__toggle"
      label={label}
      actions={actions}
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}
