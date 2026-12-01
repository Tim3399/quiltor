// T-283: every place product code builds its own dialog, menu, overlay, portal or styled
// surface instead of a design-system component is a finding; contracts/design-exceptions.json
// lists each one with its reason and what is to happen. register.mjs does the comparison.
//
// The TSX half runs on the syntax tree design_system_debt.mjs already parses (one parse, two
// analyses). The CSS half runs on the declarations css_design_debt.mjs walks anyway, through
// its optional declaration visitor. Scope is theirs: packages/client/src/{app,modules,shared},
// so design/ itself is never a finding.

import { SyntaxKind } from "typescript/unstable/ast";

export const designExceptionKinds = Object.freeze([
  "role",
  "anchor-button",
  "inline-style",
  "portal",
  "fixed-overlay",
]);
export const designExceptionsRegisterPath = "contracts/design-exceptions.json";

// Roles that mean "this is a dialog, menu, tooltip, tab set, switch or list box": the
// interaction the design system owns.
const OWNED_ROLES = new Set([
  "dialog",
  "alertdialog",
  "menu",
  "menuitem",
  "tooltip",
  "tablist",
  "tab",
  "switch",
  "listbox",
  "option",
]);
const BUTTON_CLASSES = new Set(["ui-button", "icon-button", "primary", "secondary-action"]);

const COLOR_PROPERTY = /^(?:color|background.*|border.*Color|fill|stroke|outline.*Color)$/;
const SPACING_PROPERTY = /^(?:margin.*|padding.*|gap|rowGap|columnGap|fontSize)$/;
const NAMED_COLORS =
  "black|white|red|green|blue|yellow|orange|purple|gray|grey|pink|brown|cyan|magenta|silver|gold|navy|teal|maroon|olive|lime|aqua|fuchsia";
const COLOR_LITERAL = new RegExp(
  `#[0-9a-f]{3,8}\\b|\\b(?:rgba?|hsla?)\\(|^(?:${NAMED_COLORS})$`,
  "i",
);
const LENGTH_LITERAL = /\d(?:px|rem|em)\b/;

const WRAPPERS = new Set([
  SyntaxKind.ParenthesizedExpression,
  SyntaxKind.AsExpression,
  SyntaxKind.SatisfiesExpression,
  SyntaxKind.NonNullExpression,
  SyntaxKind.TypeAssertionExpression,
]);

function unwrap(node) {
  let current = node;
  while (current && WRAPPERS.has(current.kind)) current = current.expression;
  return current;
}

function isFunctionLike(node) {
  return node && [SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression].includes(node.kind);
}

function wrapsFunction(node) {
  const inner = unwrap(node);
  if (isFunctionLike(inner)) return true;
  if (inner?.kind === SyntaxKind.CallExpression) return inner.arguments.some(wrapsFunction);
  return false;
}

function literalText(node) {
  const inner = unwrap(node);
  if (!inner) return null;
  if (
    inner.kind === SyntaxKind.StringLiteral ||
    inner.kind === SyntaxKind.NoSubstitutionTemplateLiteral
  ) {
    return inner.text;
  }
  return null;
}

/** String literals a value can take: a literal, or the branches of `a ? "x" : "y"`. */
function literalOptions(node) {
  const inner = unwrap(node);
  if (!inner) return [];
  const text = literalText(inner);
  if (text !== null) return [text];
  if (inner.kind === SyntaxKind.ConditionalExpression) {
    return [...literalOptions(inner.whenTrue), ...literalOptions(inner.whenFalse)];
  }
  if (inner.kind === SyntaxKind.BinaryExpression) {
    return [...literalOptions(inner.left), ...literalOptions(inner.right)];
  }
  return [];
}

function attributeValue(attribute) {
  const initializer = attribute.initializer;
  if (!initializer) return null;
  if (initializer.kind === SyntaxKind.JsxExpression) return initializer.expression ?? null;
  return initializer;
}

function propertyName(property, sourceFile) {
  const name = property.name;
  if (!name) return null;
  if (name.kind === SyntaxKind.Identifier || name.kind === SyntaxKind.StringLiteral) {
    return name.text;
  }
  if (name.kind === SyntaxKind.ComputedPropertyName) return name.getText(sourceFile);
  return null;
}

/** Why one style property is a finding, or null. */
function styleViolation(name, value) {
  const custom = name.startsWith("--");
  const text = literalText(value);
  const inner = unwrap(value);
  if (text !== null) {
    if (text.includes("var(--")) return null;
    if ((custom || COLOR_PROPERTY.test(name)) && COLOR_LITERAL.test(text.trim())) return name;
    if (SPACING_PROPERTY.test(name) && LENGTH_LITERAL.test(text)) return name;
    return null;
  }
  if (inner?.kind === SyntaxKind.NumericLiteral) {
    return SPACING_PROPERTY.test(name) && Number(inner.text) !== 0 ? name : null;
  }
  if (inner?.kind === SyntaxKind.TemplateExpression) {
    const raw = [inner.head.text, ...inner.templateSpans.map((span) => span.literal.text)].join("");
    if (raw.includes("var(--")) return null;
  }
  // A computed value at a colour property: the colour comes from code, not from a token.
  // Custom properties are excluded: they carry geometry or token picks the stylesheet reads.
  if (!custom && COLOR_PROPERTY.test(name)) return name;
  return null;
}

function objectLiteralViolations(object, sourceFile) {
  const found = [];
  for (const property of object.properties) {
    if (property.kind === SyntaxKind.PropertyAssignment) {
      const name = propertyName(property, sourceFile);
      if (name === null) continue;
      const violation = styleViolation(name, property.initializer);
      if (violation) found.push(violation);
    } else if (property.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const violation = styleViolation(property.name.text, property.name);
      if (violation) found.push(violation);
    }
  }
  return found;
}

function positionsFixed(object, sourceFile) {
  return object.properties.some(
    (property) =>
      property.kind === SyntaxKind.PropertyAssignment &&
      propertyName(property, sourceFile) === "position" &&
      literalOptions(property.initializer).includes("fixed"),
  );
}

function moduleObjectLiterals(sourceFile) {
  // `const style = {...}` anywhere in the module, by name; the first binding wins.
  const objects = new Map();
  const visit = (node) => {
    if (
      node.kind === SyntaxKind.VariableDeclaration &&
      node.name.kind === SyntaxKind.Identifier &&
      !objects.has(node.name.text)
    ) {
      const value = unwrap(node.initializer);
      if (value?.kind === SyntaxKind.ObjectLiteralExpression) objects.set(node.name.text, value);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return objects;
}

function styleObjectsOf(expression, objects) {
  const inner = unwrap(expression);
  if (!inner) return [];
  if (inner.kind === SyntaxKind.ObjectLiteralExpression) return [inner];
  if (inner.kind === SyntaxKind.Identifier && objects.has(inner.text)) {
    return [objects.get(inner.text)];
  }
  if (inner.kind === SyntaxKind.ConditionalExpression) {
    return [
      ...styleObjectsOf(inner.whenTrue, objects),
      ...styleObjectsOf(inner.whenFalse, objects),
    ];
  }
  return [];
}

/** Findings of one TSX/TS source, on the tree design_system_debt.mjs parsed. */
export function analyzeDesignExceptionsSource({ file, sourceFile }) {
  const findings = [];
  const scope = [];
  let defining = null;
  const objects = moduleObjectLiterals(sourceFile);
  const symbol = () => (scope.length ? scope.join(".") : (defining ?? "<module>"));
  const add = (node, kind, pattern) => {
    findings.push({
      file,
      symbol: symbol(),
      kind,
      pattern,
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
    });
  };
  const nested = (name, node) => {
    scope.push(name);
    node.forEachChild(visit);
    scope.pop();
  };

  function jsxElement(node) {
    const tag = node.tagName.kind === SyntaxKind.Identifier ? node.tagName.text : null;
    let anchorButton = false;
    for (const attribute of node.attributes.properties) {
      if (attribute.kind !== SyntaxKind.JsxAttribute) continue;
      if (attribute.name.kind !== SyntaxKind.Identifier) continue;
      const name = attribute.name.text;
      const value = attributeValue(attribute);
      if (name === "role") {
        for (const role of new Set(literalOptions(value))) {
          if (OWNED_ROLES.has(role)) add(attribute, "role", `role="${role}"`);
        }
      } else if (name === "style" && value) {
        const styles = styleObjectsOf(value, objects);
        const violations = new Set(
          styles.flatMap((object) => objectLiteralViolations(object, sourceFile)),
        );
        if (violations.size)
          add(attribute, "inline-style", `style:${[...violations].sort().join(",")}`);
        // An own overlay placed inline is the same deviation as `position: fixed` in CSS.
        if (styles.some((object) => positionsFixed(object, sourceFile))) {
          add(attribute, "fixed-overlay", "position: fixed");
        }
      } else if (tag === "a" && name === "onClick") {
        anchorButton = true;
      } else if (tag === "a" && (name === "className" || name === "class")) {
        const classes = literalOptions(value).flatMap((text) => text.split(/\s+/));
        if (classes.some((token) => BUTTON_CLASSES.has(token))) anchorButton = true;
      }
    }
    if (anchorButton) add(node, "anchor-button", "<a> as button");
  }

  function visit(node) {
    switch (node.kind) {
      case SyntaxKind.FunctionDeclaration:
      case SyntaxKind.ClassDeclaration:
        return nested(node.name?.text ?? "default", node);
      case SyntaxKind.MethodDeclaration:
        return nested(node.name.text ?? node.name.getText(sourceFile), node);
      case SyntaxKind.ExportAssignment:
        if (!scope.length) return nested("default", node);
        break;
      case SyntaxKind.VariableDeclaration:
        if (node.name.kind === SyntaxKind.Identifier) {
          if (!scope.length && node.parent.parent.parent?.kind === SyntaxKind.SourceFile) {
            defining = node.name.text;
            node.forEachChild(visit);
            defining = null;
            return;
          }
          if (wrapsFunction(node.initializer)) return nested(node.name.text, node);
        }
        break;
      case SyntaxKind.JsxOpeningElement:
      case SyntaxKind.JsxSelfClosingElement:
        jsxElement(node);
        break;
      case SyntaxKind.CallExpression: {
        const callee = node.expression;
        const name =
          callee.kind === SyntaxKind.Identifier
            ? callee.text
            : callee.kind === SyntaxKind.PropertyAccessExpression
              ? callee.name.text
              : null;
        if (name === "createPortal") add(node, "portal", "createPortal");
        break;
      }
    }
    node.forEachChild(visit);
  }

  visit(sourceFile);
  return findings;
}

/**
 * A CSS declaration visitor for css_design_debt.mjs: `position: fixed` is a finding in the
 * full selector chain of its rule. At-rules (@media, @supports) are passed through and are
 * not part of the key.
 */
export function createFixedOverlayVisitor(file, findings) {
  return {
    declaration({ property, value, selectorChain, line }) {
      if (property.toLowerCase() !== "position") return;
      if (!/^fixed\b/i.test(value.replace(/\/\*.*?\*\//gs, "").trim())) return;
      findings.push({
        file,
        symbol: selectorChain || "<root>",
        kind: "fixed-overlay",
        pattern: "position: fixed",
        line,
      });
    },
  };
}
