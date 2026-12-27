/** The symbol a finding of a source file belongs to: the one rule both register scanners use. */
import { SyntaxKind } from "typescript/unstable/ast";

const WRAPPERS = new Set([
  SyntaxKind.ParenthesizedExpression,
  SyntaxKind.AsExpression,
  SyntaxKind.SatisfiesExpression,
  SyntaxKind.NonNullExpression,
  SyntaxKind.TypeAssertionExpression,
]);

/** The expression inside parentheses, `as`, `satisfies`, `!` and type assertions. */
export function unwrapExpression(node) {
  let current = node;
  while (current && WRAPPERS.has(current.kind)) current = current.expression;
  return current;
}

/** `memo(function Y…)`, `forwardRef((…) => …)`: the bound name is the symbol. */
function wrapsFunction(node) {
  const inner = unwrapExpression(node);
  if (!inner) return false;
  if ([SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression].includes(inner.kind)) return true;
  return inner.kind === SyntaxKind.CallExpression && inner.arguments.some(wrapsFunction);
}

/**
 * Visit every node of `sourceFile`. `onNode(node, at)` gets the qualified `at.symbol()` the node
 * stands in and `at.defining`, the module-level name being bound; returning false skips the
 * node's children.
 */
export function walkWithSymbols(sourceFile, onNode) {
  const scope = [];
  let defining = null;
  const at = {
    symbol: () => (scope.length ? scope.join(".") : (defining ?? "<module>")),
    get defining() {
      return defining;
    },
  };
  const nested = (name, node) => {
    scope.push(name);
    node.forEachChild(visit);
    scope.pop();
  };

  function visit(node) {
    if (onNode(node, at) === false) return;
    switch (node.kind) {
      case SyntaxKind.FunctionDeclaration:
      case SyntaxKind.ClassDeclaration:
        return nested(node.name?.text ?? "default", node);
      case SyntaxKind.MethodDeclaration:
      case SyntaxKind.GetAccessor:
      case SyntaxKind.SetAccessor:
        return nested(node.name.text ?? node.name.getText(sourceFile), node);
      case SyntaxKind.Constructor:
        return nested("constructor", node);
      case SyntaxKind.ExportAssignment:
        if (!scope.length) return nested("default", node);
        break;
      case SyntaxKind.VariableDeclaration:
        if (node.name.kind !== SyntaxKind.Identifier) break;
        if (!scope.length && node.parent.parent.parent?.kind === SyntaxKind.SourceFile) {
          defining = node.name.text;
          node.forEachChild(visit);
          defining = null;
          return;
        }
        if (wrapsFunction(node.initializer)) return nested(node.name.text, node);
        break;
    }
    node.forEachChild(visit);
  }

  visit(sourceFile);
}
