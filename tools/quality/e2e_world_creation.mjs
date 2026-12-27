/** A spec builds its own world only for a reason it names (T-276, D-816). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  isCallExpression,
  isIdentifier,
  isImportDeclaration,
  isPropertyAccessExpression,
} from "typescript/unstable/ast/is";
import { createSourceParser } from "./lib/ts_source.mjs";

const CREATOR = "createTestWorld";
// The fixture that defines it.
const DEFINITION = "tests/e2e/support/world-fixture.ts";

/** Specs that open branches hold; they move with the last batch of T-276. */
export const PENDING = Object.freeze([
  "tests/e2e/assistant-evidence-jump.spec.ts",
  "tests/e2e/versions-and-backups.spec.ts",
  "tests/e2e/workspaces.spec.ts",
]);

const parser = createSourceParser({
  notParsed: "Could not parse",
  syntaxErrors: "Syntax errors in",
});
export const closeWorldCreationParser = parser.close;

/** The local names `createTestWorld` goes by in this file, namespaces as `ns.createTestWorld`. */
function creatorNames(sourceFile) {
  const names = new Set([CREATOR]);
  for (const statement of sourceFile.statements) {
    if (!isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings?.name) names.add(`${bindings.name.text}.${CREATOR}`);
    for (const element of bindings?.elements ?? []) {
      if ((element.propertyName ?? element.name).text === CREATOR) names.add(element.name.text);
    }
  }
  return names;
}

function calleeName(expression) {
  if (isIdentifier(expression)) return expression.text;
  if (isPropertyAccessExpression(expression) && isIdentifier(expression.expression)) {
    return `${expression.expression.text}.${expression.name.text}`;
  }
  return "";
}

/** Whether the comment lines right above a statement name a reason. */
function explained(trivia) {
  const lines = trivia.split("\n").slice(0, -1);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const comment = /^\s*\/\/(.*)$/u.exec(lines[index])?.[1];
    if (comment === undefined) return false;
    const reason = /^\s*world:(.*)$/u.exec(comment)?.[1].trim();
    if (reason !== undefined) return reason !== "" && !/^todo\b/iu.test(reason);
  }
  return false;
}

/** The statements of `source` that create a world without a reason, as line numbers. */
export function unexplainedCalls(path, source) {
  const sourceFile = parser.parse(path, source);
  const names = creatorNames(sourceFile);
  const found = new Set();
  const visit = (node, statement) => {
    if (isCallExpression(node) && names.has(calleeName(node.expression))) {
      const rest = source.slice(statement.pos);
      const trivia = /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/u.exec(rest)[0];
      if (!explained(trivia)) {
        found.add(source.slice(0, statement.pos + trivia.length).split("\n").length);
      }
    }
    const statements = new Set(node.statements ?? []);
    node.forEachChild((child) => {
      visit(child, statements.has(child) ? child : statement);
    });
  };
  visit(sourceFile, sourceFile);
  return [...found];
}

export function checkWorldCreation(root, files, pending = PENDING) {
  const problems = [];
  const unused = new Set(pending);
  for (const file of files) {
    if (file === DEFINITION) continue;
    const path = resolve(root, file);
    const lines = unexplainedCalls(path, readFileSync(path, "utf8").replaceAll("\r\n", "\n"));
    if (!lines.length) continue;
    if (pending.includes(file)) unused.delete(file);
    else {
      for (const line of lines) {
        problems.push(
          `${file}:${line} creates a world without a reason: seed the shared world, ` +
            "or say why not in a `// world: <reason>` line right above",
        );
      }
    }
  }
  for (const file of unused) problems.push(`${file} is listed as pending but needs no entry`);
  return problems;
}
