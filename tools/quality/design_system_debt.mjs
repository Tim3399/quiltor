import { readFileSync } from "node:fs";
import { extname, relative } from "node:path";
import {
  isIdentifier,
  isJsxAttribute,
  isJsxExpression,
  isJsxOpeningElement,
  isJsxSelfClosingElement,
  isNoSubstitutionTemplateLiteral,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isTemplateExpression,
} from "typescript/unstable/ast/is";
import { createDebtRatchet } from "./lib/debt.mjs";
import { normalizedPath } from "./lib/source.mjs";
import { createSourceParser, sourceParserContract } from "./lib/ts_source.mjs";

export const designSystemDebtControls = Object.freeze(["button", "input", "select", "textarea"]);
export const designSystemDebtLegacyClasses = Object.freeze([
  "ui-button",
  "icon-button",
  "primary",
  "field",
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
export const designSystemDebtBaselineUpdateCommand =
  "node tools/quality/check_design_system_debt.mjs --write-baseline";
export const designSystemDebtParserContract = sourceParserContract;

const scope = Object.freeze({
  roots: Object.freeze([
    "packages/client/src/app",
    "packages/client/src/modules",
    "packages/client/src/shared",
  ]),
  extensions: Object.freeze([".ts", ".tsx"]),
  excluded: Object.freeze([
    "**/*.test.ts(x)",
    "**/*.spec.ts(x)",
    "**/*.testSupport.ts(x)",
    "**/{test,tests,__tests__}/**",
  ]),
});
const parser = createSourceParser({
  notParsed: "TypeScript did not parse the current design-debt source",
  syntaxErrors: "TypeScript reported syntax errors in design-debt source",
});
const ratchet = createDebtRatchet({
  categories: Object.freeze({
    controls: designSystemDebtControls,
    legacyClasses: designSystemDebtLegacyClasses,
  }),
  scope,
  updateCommand: designSystemDebtBaselineUpdateCommand,
  isSourceFile: isDesignSystemDebtSourceFile,
  fileKind: "TS/TSX",
  name: ["Design-system debt", "design-system debt"],
  describeChange: (change) =>
    change.category === "controls"
      ? `raw JSX control <${change.name}>`
      : `direct legacy class .${change.name}`,
  report: {
    matches: "Design-system debt matches the checked-in baseline.",
    failed: "Design-system debt ratchet failed.",
    increased: "New or increased design debt:",
    increaseTag: "New design debt",
    reduced: "Debt went down; the lower ceiling has to be checked in:",
  },
});

function collectLiteralClassTokens(node, tokens) {
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
    for (const token of node.text.split(/\s+/)) {
      if (designSystemDebtLegacyClasses.includes(token)) tokens.add(token);
    }
    return;
  }
  if (isTemplateExpression(node)) {
    for (const literal of [node.head, ...node.templateSpans.map((span) => span.literal)]) {
      for (const token of literal.text.split(/\s+/)) {
        if (designSystemDebtLegacyClasses.includes(token)) tokens.add(token);
      }
    }
    for (const span of node.templateSpans) collectLiteralClassTokens(span.expression, tokens);
    return;
  }
  if (isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (isPropertyAssignment(property) || isShorthandPropertyAssignment(property)) {
        if (
          (isIdentifier(property.name) || isStringLiteral(property.name)) &&
          designSystemDebtLegacyClasses.includes(property.name.text)
        ) {
          tokens.add(property.name.text);
        }
        if (isPropertyAssignment(property)) {
          collectLiteralClassTokens(property.initializer, tokens);
        }
      } else {
        property.forEachChild((child) => collectLiteralClassTokens(child, tokens));
      }
    }
    return;
  }
  node.forEachChild((child) => collectLiteralClassTokens(child, tokens));
}

function classTokensFromAttribute(attribute) {
  if (!isJsxAttribute(attribute) || !isIdentifier(attribute.name)) return [];
  if (!["class", "className"].includes(attribute.name.text) || !attribute.initializer) return [];
  const tokens = new Set();
  if (isJsxExpression(attribute.initializer)) {
    if (attribute.initializer.expression) {
      collectLiteralClassTokens(attribute.initializer.expression, tokens);
    }
  } else {
    collectLiteralClassTokens(attribute.initializer, tokens);
  }
  return [...tokens];
}

/** Count raw intrinsic JSX controls and direct legacy class/className tokens in one source file. */
export function analyzeDesignSystemDebtSource({ file, source, onSourceFile }) {
  const sourceFile = parser.parse(file, source);
  // Optional (T-283): a second analysis on the same tree, so the file is parsed once.
  onSourceFile?.(sourceFile);
  const debt = ratchet.emptyDebt();

  function visit(node) {
    if (isJsxOpeningElement(node) || isJsxSelfClosingElement(node)) {
      if (isIdentifier(node.tagName) && designSystemDebtControls.includes(node.tagName.text)) {
        debt.controls[node.tagName.text] += 1;
      }
      for (const attribute of node.attributes.properties) {
        for (const token of classTokensFromAttribute(attribute)) {
          debt.legacyClasses[token] += 1;
        }
      }
    }
    node.forEachChild(visit);
  }

  visit(sourceFile);
  return ratchet.compactDebt(debt);
}

export const closeDesignSystemDebtParser = parser.close;

/** True only for productive TS/TSX files; test and test-support fixtures are excluded. */
export function isDesignSystemDebtSourceFile(file) {
  const path = normalizedPath(file);
  if (!scope.extensions.includes(extname(path).toLowerCase())) return false;
  const scopedPath =
    /(?:^|\/)packages\/client\/src\/(?:app|modules|shared)\/(.*)$/.exec(path)?.[1] || path;
  const segments = scopedPath.split("/");
  if (segments.some((segment) => ["test", "tests", "__tests__"].includes(segment.toLowerCase()))) {
    return false;
  }
  return !/\.(?:test|spec|testSupport)\.(?:ts|tsx)$/i.test(segments.at(-1));
}

export const discoverDesignSystemDebtFiles = ratchet.discover;
export const createDesignSystemDebtManifest = ratchet.createManifest;

export function scanDesignSystemDebt(repositoryRoot, { onSourceFile } = {}) {
  const files = {};
  const sources = ratchet.discover(repositoryRoot);
  parser.withRunSnapshot(sources, () => {
    for (const file of sources) {
      const path = normalizedPath(relative(repositoryRoot, file));
      const debt = analyzeDesignSystemDebtSource({
        file,
        source: readFileSync(file, "utf8"),
        onSourceFile: onSourceFile && ((sourceFile) => onSourceFile(path, sourceFile)),
      });
      if (ratchet.hasDebt(debt)) files[path] = debt;
    }
  });
  return ratchet.createManifest(files);
}

/** Validate the checked-in manifest strictly so a malformed allowance never passes silently. */
export const designSystemDebtManifestViolations = ratchet.manifestViolations;
export const parseDesignSystemDebtManifest = ratchet.parseManifest;
export const serializeDesignSystemDebtManifest = ratchet.serializeManifest;
/** Compare exact per-file allowances. Reductions fail closed until the baseline is ratcheted down. */
export const compareDesignSystemDebt = ratchet.compare;
export const formatDesignSystemDebtReport = ratchet.formatReport;
export const summarizeDesignSystemDebt = ratchet.summarize;
