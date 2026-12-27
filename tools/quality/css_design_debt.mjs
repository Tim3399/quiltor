import { readFileSync } from "node:fs";
import { extname, relative } from "node:path";
import { createDebtRatchet } from "./lib/debt.mjs";
import { decodeCssEscape, normalizedPath } from "./lib/source.mjs";

export const cssDesignDebtNativeTypes = Object.freeze(["button", "input", "select", "textarea"]);
export const cssDesignOwnerClassesByComponent = Object.freeze({
  AdaptivePanel: Object.freeze(["adaptive-panel"]),
  Alert: Object.freeze(["design-alert"]),
  Button: Object.freeze(["ui-button"]),
  Checkbox: Object.freeze(["ui-checkbox"]),
  Chip: Object.freeze(["design-chip", "design-chip-item", "design-chip-list"]),
  CollapsibleGroup: Object.freeze(["collapsible-group"]),
  CommandPalette: Object.freeze(["ui-command-palette"]),
  ConfirmDialog: Object.freeze(["ui-confirm-dialog"]),
  DetailPanel: Object.freeze(["detail-panel"]),
  Dialog: Object.freeze(["ui-dialog", "ui-dialog-backdrop"]),
  Disclosure: Object.freeze(["design-disclosure"]),
  DropdownMenu: Object.freeze(["ui-dropdown-menu"]),
  EmptyState: Object.freeze(["empty-state-component"]),
  Field: Object.freeze(["ui-field"]),
  FieldHelp: Object.freeze(["ui-field-help"]),
  IconButton: Object.freeze(["icon-button"]),
  ListboxSelect: Object.freeze(["ui-select-control", "ui-select-listbox"]),
  Menu: Object.freeze(["ui-menu"]),
  PageState: Object.freeze(["page-state"]),
  Popover: Object.freeze(["ui-popover", "ui-popover-sheet"]),
  ProgressBar: Object.freeze(["progress-component"]),
  SaveStatus: Object.freeze(["save-status-component"]),
  ScrollArea: Object.freeze(["scroll-area"]),
  SegmentedControl: Object.freeze(["ui-segmented"]),
  Select: Object.freeze(["ui-select"]),
  SelectableRow: Object.freeze(["selectable-row"]),
  SelectionCard: Object.freeze(["selection-card"]),
  SelectionMenu: Object.freeze(["ui-selection-menu"]),
  Sheet: Object.freeze(["ui-sheet", "ui-sheet-backdrop"]),
  SidePanel: Object.freeze(["side-panel"]),
  StatusBar: Object.freeze(["status-bar"]),
  Tabs: Object.freeze(["design-tabs"]),
  TextArea: Object.freeze(["ui-field"]),
  TextField: Object.freeze(["ui-text-field"]),
  Toast: Object.freeze(["design-toast", "design-toast-region"]),
  ToolbarButton: Object.freeze(["ui-toolbar-button"]),
  Tooltip: Object.freeze(["ui-tooltip"]),
  UndoRedoControls: Object.freeze(["undo-redo-controls"]),
  WorkspaceToolbar: Object.freeze(["workspace-toolbar"]),
});

const currentDesignOwnerClasses = [
  ...new Set(Object.values(cssDesignOwnerClassesByComponent).flat()),
];

export const cssDesignDebtOwnerClasses = Object.freeze([
  // Product styles may add feature classes to a public component, but must
  // never reach into these colocated implementation selectors.
  ...currentDesignOwnerClasses,

  // Retired product recipes remain protected so they cannot return under the
  // guise of a feature-local component.
  "secondary-action",
  "danger-text",
  "empty-message",
  "error-box",
  "toast",
  "fatal-state",
  "loading-state",
  "loading-mark",
  "ui-sidebar",
  "ui-inspector",
  "binder",
  "inspector",
  "panel-heading",
  "panel-tabs",
  "panel-body",
  "empty-inspector",
  "ui-toolbar",
  "ui-toolbar__group",
  "context-bar",
  "context-title",
  "context-tools",
  "tool-group",
  "stats",
]);
export const cssDesignDebtBaselineUpdateCommand =
  "node tools/quality/check_css_design_debt.mjs --write-baseline";

const scope = Object.freeze({
  roots: Object.freeze([
    "packages/client/src/app",
    "packages/client/src/modules",
    "packages/client/src/shared",
  ]),
  extensions: Object.freeze([".css"]),
  excluded: Object.freeze([
    "**/*.test.css",
    "**/*.spec.css",
    "**/*.testSupport.css",
    "**/*.story.css",
    "**/*.stories.css",
    "**/{test,tests,__tests__}/**",
  ]),
});
const ratchet = createDebtRatchet({
  categories: Object.freeze({
    nativeTypeSelectors: cssDesignDebtNativeTypes,
    designOwnerOverrides: cssDesignDebtOwnerClasses,
  }),
  scope,
  updateCommand: cssDesignDebtBaselineUpdateCommand,
  countingUnit: "comma-separated selector branches containing the target (once per target)",
  isSourceFile: isCssDesignDebtSourceFile,
  fileKind: "CSS",
  name: ["CSS design-debt", "CSS design-debt"],
  describeChange: (change) =>
    change.category === "nativeTypeSelectors"
      ? `native type selector ${change.name}`
      : `direct design-owner override .${change.name}`,
  report: {
    matches: "CSS design debt matches the checked-in baseline.",
    failed: "CSS design-debt ratchet failed.",
    increased: "New or increased CSS design debt:",
    increaseTag: "New CSS design debt",
    reduced: "CSS debt went down; the lower ceiling has to be checked in:",
  },
});
const selectorListPseudoClasses = new Set([
  "global",
  "has",
  "host",
  "host-context",
  "is",
  "local",
  "not",
  "slotted",
  "where",
]);
const groupingAtRules = new Set([
  "container",
  "document",
  "layer",
  "media",
  "scope",
  "starting-style",
  "supports",
  "-moz-document",
]);
const declarationAtRules = new Set([
  "annotation",
  "character-variant",
  "color-profile",
  "counter-style",
  "font-face",
  "font-feature-values",
  "font-palette-values",
  "ornaments",
  "page",
  "property",
  "styleset",
  "stylistic",
  "swash",
]);

function scannerError(state, message, index = state.index) {
  const prefix = state.source.slice(0, index);
  const line = prefix.split("\n").length;
  const lastNewline = prefix.lastIndexOf("\n");
  const column = index - lastNewline;
  throw new Error(
    `CSS design-debt scanner could not parse ${state.file}:${line}:${column}: ${message}`,
  );
}

function isWhitespace(character) {
  return /\s/u.test(character);
}

function isNameStart(character) {
  return (
    character !== undefined && (/[A-Z_a-z]/u.test(character) || character.codePointAt(0) >= 0x80)
  );
}

function isNameCharacter(character) {
  return isNameStart(character) || /[\d-]/u.test(character || "");
}

function designOwnerClass(identifier) {
  return cssDesignDebtOwnerClasses.find(
    (owner) =>
      identifier === owner ||
      identifier.startsWith(`${owner}--`) ||
      identifier.startsWith(`${owner}__`),
  );
}

function skipComment(state, index) {
  const end = state.source.indexOf("*/", index + 2);
  if (end === -1) scannerError(state, "unterminated comment", index);
  return end + 2;
}

function skipString(state, index) {
  const quote = state.source[index];
  let cursor = index + 1;
  while (cursor < state.source.length) {
    const character = state.source[cursor];
    if (character === quote) return cursor + 1;
    if (character === "\n" || character === "\r" || character === "\f") {
      scannerError(state, "unescaped newline in string", cursor);
    }
    if (character === "\\") {
      if (cursor + 1 >= state.source.length) {
        scannerError(state, "unterminated escape in string", cursor);
      }
      if (state.source[cursor + 1] === "\r" && state.source[cursor + 2] === "\n") {
        cursor += 3;
      } else {
        cursor += 2;
      }
    } else {
      cursor += 1;
    }
  }
  scannerError(state, "unterminated string", index);
}

function consumeEscape(state, index) {
  if (state.source[index] !== "\\") return undefined;
  const next = state.source[index + 1];
  if (next === undefined || next === "\n" || next === "\r" || next === "\f") {
    scannerError(state, "invalid CSS escape", index);
  }
  return decodeCssEscape(state.source, index);
}

function wouldStartIdentifier(state, index) {
  const character = state.source[index];
  if (isNameStart(character) || character === "\\") return true;
  if (character !== "-") return false;
  const next = state.source[index + 1];
  return isNameStart(next) || next === "-" || next === "\\";
}

function readIdentifier(state, index) {
  if (!wouldStartIdentifier(state, index)) return undefined;
  let cursor = index;
  let value = "";
  while (cursor < state.source.length) {
    const character = state.source[cursor];
    if (isNameCharacter(character)) {
      value += character;
      cursor += 1;
      continue;
    }
    if (character === "\\") {
      const escaped = consumeEscape(state, cursor);
      value += escaped.value;
      cursor = escaped.end;
      continue;
    }
    break;
  }
  return { value, end: cursor };
}

function skipTrivia(state) {
  while (state.index < state.source.length) {
    if (isWhitespace(state.source[state.index])) {
      state.index += 1;
    } else if (state.source.startsWith("/*", state.index)) {
      state.index = skipComment(state, state.index);
    } else {
      return;
    }
  }
}

function isTriviaOnly(state, start, end) {
  let cursor = start;
  while (cursor < end) {
    if (isWhitespace(state.source[cursor])) {
      cursor += 1;
    } else if (state.source.startsWith("/*", cursor)) {
      cursor = skipComment(state, cursor);
    } else {
      return false;
    }
  }
  return true;
}

function skipTriviaAt(state, start, end) {
  let cursor = start;
  while (cursor < end) {
    if (isWhitespace(state.source[cursor])) {
      cursor += 1;
    } else if (state.source.startsWith("/*", cursor)) {
      cursor = skipComment(state, cursor);
      if (cursor > end) scannerError(state, "comment crosses a structural boundary", start);
    } else {
      break;
    }
  }
  return cursor;
}

function consumeUntil(state, stopCharacters) {
  const start = state.index;
  const stack = [];
  while (state.index < state.source.length) {
    const character = state.source[state.index];
    if (state.source.startsWith("/*", state.index)) {
      state.index = skipComment(state, state.index);
      continue;
    }
    if (character === '"' || character === "'") {
      state.index = skipString(state, state.index);
      continue;
    }
    if (character === "\\") {
      state.index = consumeEscape(state, state.index).end;
      continue;
    }
    if (character === "(" || character === "[") {
      stack.push(character === "(" ? ")" : "]");
      state.index += 1;
      continue;
    }
    if (character === ")" || character === "]") {
      if (stack.at(-1) !== character) {
        scannerError(state, `unexpected ${character}`);
      }
      stack.pop();
      state.index += 1;
      continue;
    }
    if (stack.length === 0 && stopCharacters.has(character)) {
      return { start, end: state.index, delimiter: character };
    }
    state.index += 1;
  }
  if (stack.length) scannerError(state, `unterminated ${stack.at(-1) === ")" ? "(" : "["}`);
  return { start, end: state.index, delimiter: undefined };
}

function findMatchingBlock(state, openIndex, opening, closing) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const stack = [closing];
  let cursor = openIndex + 1;
  while (cursor < state.source.length) {
    const character = state.source[cursor];
    if (state.source.startsWith("/*", cursor)) {
      cursor = skipComment(state, cursor);
      continue;
    }
    if (character === '"' || character === "'") {
      cursor = skipString(state, cursor);
      continue;
    }
    if (character === "\\") {
      cursor = consumeEscape(state, cursor).end;
      continue;
    }
    if (Object.hasOwn(pairs, character)) {
      stack.push(pairs[character]);
      cursor += 1;
      continue;
    }
    if (character === ")" || character === "]" || character === "}") {
      if (stack.at(-1) !== character) scannerError(state, `unexpected ${character}`, cursor);
      stack.pop();
      if (stack.length === 0) return { close: cursor, end: cursor + 1 };
    }
    cursor += 1;
  }
  scannerError(state, `unterminated ${opening}`, openIndex);
}

function selectorBranches(state, start, end) {
  const branches = [];
  let branchStart = start;
  const stack = [];
  let cursor = start;
  while (cursor < end) {
    const character = state.source[cursor];
    if (state.source.startsWith("/*", cursor)) {
      cursor = skipComment(state, cursor);
      continue;
    }
    if (character === '"' || character === "'") {
      cursor = skipString(state, cursor);
      continue;
    }
    if (character === "\\") {
      cursor = consumeEscape(state, cursor).end;
      continue;
    }
    if (character === "(" || character === "[") {
      stack.push(character === "(" ? ")" : "]");
    } else if (character === ")" || character === "]") {
      if (stack.at(-1) !== character) scannerError(state, `unexpected ${character}`, cursor);
      stack.pop();
    } else if (character === "{" || character === "}") {
      scannerError(state, `unexpected ${character} in selector`, cursor);
    } else if (character === "," && stack.length === 0) {
      if (isTriviaOnly(state, branchStart, cursor)) {
        scannerError(state, "empty selector in comma list", cursor);
      }
      branches.push([branchStart, cursor]);
      branchStart = cursor + 1;
    }
    cursor += 1;
  }
  if (stack.length) scannerError(state, `unterminated ${stack.at(-1) === ")" ? "(" : "["}`, end);
  if (isTriviaOnly(state, branchStart, end)) scannerError(state, "empty selector", branchStart);
  branches.push([branchStart, end]);
  return branches;
}

function collectSelectorTokens(state, start, end, found) {
  let cursor = start;
  while (cursor < end) {
    const character = state.source[cursor];
    if (isWhitespace(character)) {
      cursor += 1;
      continue;
    }
    if (state.source.startsWith("/*", cursor)) {
      cursor = skipComment(state, cursor);
      continue;
    }
    if (character === '"' || character === "'") {
      cursor = skipString(state, cursor);
      continue;
    }
    if (character === "[") {
      cursor = findMatchingBlock(state, cursor, "[", "]").end;
      continue;
    }
    if (character === ".") {
      const identifier = readIdentifier(state, cursor + 1);
      if (!identifier) scannerError(state, "class selector is missing an identifier", cursor);
      const owner = designOwnerClass(identifier.value);
      if (owner) found.designOwnerOverrides.add(owner);
      cursor = identifier.end;
      continue;
    }
    if (character === "#") {
      const identifier = readIdentifier(state, cursor + 1);
      if (!identifier) scannerError(state, "ID selector is missing an identifier", cursor);
      cursor = identifier.end;
      continue;
    }
    if (character === ":") {
      cursor += state.source[cursor + 1] === ":" ? 2 : 1;
      const identifier = readIdentifier(state, cursor);
      if (!identifier) scannerError(state, "pseudo selector is missing an identifier", cursor);
      cursor = identifier.end;
      if (state.source[cursor] === "(") {
        const block = findMatchingBlock(state, cursor, "(", ")");
        if (selectorListPseudoClasses.has(identifier.value.toLowerCase())) {
          for (const [branchStart, branchEnd] of selectorBranches(state, cursor + 1, block.close)) {
            collectSelectorTokens(state, branchStart, branchEnd, found);
          }
        }
        cursor = block.end;
      }
      continue;
    }
    if (wouldStartIdentifier(state, cursor)) {
      const identifier = readIdentifier(state, cursor);
      const name = identifier.value.toLowerCase();
      const namespacePrefix =
        state.source[identifier.end] === "|" && state.source[identifier.end + 1] !== "|";
      if (!namespacePrefix && cssDesignDebtNativeTypes.includes(name)) {
        found.nativeTypeSelectors.add(name);
      }
      cursor = identifier.end;
      continue;
    }
    if (character === "(" || character === ")" || character === "]") {
      scannerError(state, `unexpected ${character} in selector`, cursor);
    }
    if (character === "\\") {
      scannerError(state, "escaped selector token does not form an identifier", cursor);
    }
    cursor += 1;
  }
}

function analyzeSelectorList(state, start, end, debt) {
  for (const [branchStart, branchEnd] of selectorBranches(state, start, end)) {
    const found = {
      nativeTypeSelectors: new Set(),
      designOwnerOverrides: new Set(),
    };
    collectSelectorTokens(state, branchStart, branchEnd, found);
    for (const name of found.nativeTypeSelectors) debt.nativeTypeSelectors[name] += 1;
    for (const name of found.designOwnerOverrides) debt.designOwnerOverrides[name] += 1;
  }
}

function declarationColon(state, start, end) {
  const stack = [];
  let cursor = start;
  while (cursor < end) {
    const character = state.source[cursor];
    if (state.source.startsWith("/*", cursor)) {
      cursor = skipComment(state, cursor);
      continue;
    }
    if (character === '"' || character === "'") {
      cursor = skipString(state, cursor);
      continue;
    }
    if (character === "\\") {
      cursor = consumeEscape(state, cursor).end;
      continue;
    }
    if (character === "(" || character === "[") {
      stack.push(character === "(" ? ")" : "]");
    } else if (character === ")" || character === "]") {
      if (stack.at(-1) !== character) scannerError(state, `unexpected ${character}`, cursor);
      stack.pop();
    } else if (character === ":" && stack.length === 0) {
      return cursor;
    }
    cursor += 1;
  }
  if (stack.length) scannerError(state, `unterminated ${stack.at(-1) === ")" ? "(" : "["}`, end);
  return undefined;
}

function validateDeclaration(state, start, end) {
  if (isTriviaOnly(state, start, end)) return;
  const colon = declarationColon(state, start, end);
  if (colon === undefined) scannerError(state, "style-block statement is not a declaration", start);
  const cursor = skipTriviaAt(state, start, colon);
  const property = readIdentifier(state, cursor);
  if (!property || skipTriviaAt(state, property.end, colon) !== colon) {
    scannerError(state, "invalid declaration property", start);
  }
  if (state.visitor?.declaration) {
    state.visitor.declaration({
      property: property.value,
      value: state.source.slice(colon + 1, end).trim(),
      selectorChain: state.selectors.at(-1) ?? "",
      line: lineAt(state, start),
    });
  }
}

function lineAt(state, index) {
  let line = 1;
  for (let cursor = state.source.indexOf("\n"); cursor >= 0 && cursor < index; ) {
    line += 1;
    cursor = state.source.indexOf("\n", cursor + 1);
  }
  return line;
}

/** The selector chain of a nested rule: `&` takes the parent, otherwise a descendant. */
function enterSelector(state, start, end) {
  if (!state.visitor) return;
  const own = state.source
    .slice(start, end)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim();
  const parent = state.selectors.at(-1);
  let chain = own;
  if (parent) chain = own.includes("&") ? own.replaceAll("&", () => parent) : `${parent} ${own}`;
  state.selectors.push(chain);
}

function leaveSelector(state) {
  if (state.visitor) state.selectors.pop();
}

function customPropertyBeforeBlock(state, start, end) {
  const colon = declarationColon(state, start, end);
  if (colon === undefined) return false;
  const cursor = skipTriviaAt(state, start, colon);
  const property = readIdentifier(state, cursor);
  return Boolean(
    property?.value.startsWith("--") && skipTriviaAt(state, property.end, colon) === colon,
  );
}

function skipRawBlock(state) {
  const block = findMatchingBlock(state, state.index - 1, "{", "}");
  state.index = block.end;
}

function parseAtRule(state, context) {
  const atIndex = state.index;
  state.index += 1;
  const identifier = readIdentifier(state, state.index);
  if (!identifier) scannerError(state, "at-rule is missing a name", atIndex);
  const name = identifier.value.toLowerCase();
  state.index = identifier.end;
  const prelude = consumeUntil(state, new Set([";", "{", "}"]));
  if (prelude.delimiter === ";") {
    state.index += 1;
    return;
  }
  if (prelude.delimiter !== "{") {
    scannerError(state, `unterminated @${name} rule`, atIndex);
  }
  state.index += 1;

  if (name === "keyframes" || name.endsWith("-keyframes")) {
    skipRawBlock(state);
    return;
  }
  if (name === "nest") {
    if (context !== "style")
      scannerError(state, "@nest is only valid inside a style rule", atIndex);
    analyzeSelectorList(state, prelude.start, prelude.end, state.debt);
    enterSelector(state, prelude.start, prelude.end);
    parseStyleBlock(state);
    leaveSelector(state);
    return;
  }
  if (groupingAtRules.has(name)) {
    if (context === "rules") parseRuleList(state, true);
    else parseStyleBlock(state);
    return;
  }
  if (declarationAtRules.has(name)) {
    skipRawBlock(state);
    return;
  }
  scannerError(state, `unsupported block at-rule @${name}`, atIndex);
}

function parseQualifiedRule(state) {
  const selector = consumeUntil(state, new Set([";", "{", "}"]));
  if (selector.delimiter !== "{") {
    scannerError(state, "qualified rule is missing a block", selector.start);
  }
  analyzeSelectorList(state, selector.start, selector.end, state.debt);
  state.index += 1;
  enterSelector(state, selector.start, selector.end);
  parseStyleBlock(state);
  leaveSelector(state);
}

function parseStyleBlock(state) {
  while (true) {
    skipTrivia(state);
    if (state.index >= state.source.length) scannerError(state, "unterminated style block");
    if (state.source[state.index] === "}") {
      state.index += 1;
      return;
    }
    if (state.source[state.index] === "@") {
      parseAtRule(state, "style");
      continue;
    }

    const statement = consumeUntil(state, new Set([";", "{", "}"]));
    if (statement.delimiter === ";") {
      validateDeclaration(state, statement.start, statement.end);
      state.index += 1;
      continue;
    }
    if (statement.delimiter === "}") {
      validateDeclaration(state, statement.start, statement.end);
      state.index += 1;
      return;
    }
    if (statement.delimiter !== "{") scannerError(state, "unterminated style block statement");
    state.index += 1;
    if (customPropertyBeforeBlock(state, statement.start, statement.end)) {
      skipRawBlock(state);
    } else {
      analyzeSelectorList(state, statement.start, statement.end, state.debt);
      enterSelector(state, statement.start, statement.end);
      parseStyleBlock(state);
      leaveSelector(state);
    }
  }
}

function parseRuleList(state, expectClosingBrace) {
  while (true) {
    skipTrivia(state);
    if (state.index >= state.source.length) {
      if (expectClosingBrace) scannerError(state, "unterminated at-rule block");
      return;
    }
    if (state.source[state.index] === "}") {
      if (!expectClosingBrace) scannerError(state, "unexpected }");
      state.index += 1;
      return;
    }
    if (state.source[state.index] === "@") parseAtRule(state, "rules");
    else parseQualifiedRule(state);
  }
}

/**
 * Count selector-list branches that directly reference native controls or design-owner classes.
 * A target is counted at most once per comma-separated selector branch.
 */
export function analyzeCssDesignDebtSource({ file, source, visitor }) {
  const debt = ratchet.emptyDebt();
  // `visitor.declaration({property, value, selectorChain, line})` is optional (T-283); the
  // counted debt is the same with or without it.
  const state = { file, source, index: 0, debt, visitor, selectors: [] };
  parseRuleList(state, false);
  return ratchet.compactDebt(debt);
}

/** True only for productive CSS files; test, support, and story styles are excluded. */
export function isCssDesignDebtSourceFile(file) {
  const path = normalizedPath(file);
  if (!scope.extensions.includes(extname(path).toLowerCase())) return false;
  const scopedPath =
    /(?:^|\/)packages\/client\/src\/(?:app|modules|shared)\/(.*)$/u.exec(path)?.[1] || path;
  const segments = scopedPath.split("/");
  if (segments.some((segment) => ["test", "tests", "__tests__"].includes(segment.toLowerCase()))) {
    return false;
  }
  return !/\.(?:test|spec|testSupport|story|stories)\.css$/iu.test(segments.at(-1));
}

export const discoverCssDesignDebtFiles = ratchet.discover;
export const createCssDesignDebtManifest = ratchet.createManifest;

export function scanCssDesignDebt(repositoryRoot) {
  const files = {};
  for (const file of ratchet.discover(repositoryRoot)) {
    const path = normalizedPath(relative(repositoryRoot, file));
    const debt = analyzeCssDesignDebtSource({ file: path, source: readFileSync(file, "utf8") });
    if (ratchet.hasDebt(debt)) files[path] = debt;
  }
  return ratchet.createManifest(files);
}

/** Validate strictly so malformed allowances cannot silently weaken the ratchet. */
export const cssDesignDebtManifestViolations = ratchet.manifestViolations;
export const parseCssDesignDebtManifest = ratchet.parseManifest;
export const serializeCssDesignDebtManifest = ratchet.serializeManifest;
/** Compare exact per-file ceilings. Reductions also fail until explicitly ratcheted down. */
export const compareCssDesignDebt = ratchet.compare;
export const formatCssDesignDebtReport = ratchet.formatReport;
export const summarizeCssDesignDebt = ratchet.summarize;
