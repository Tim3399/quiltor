import { parseSync } from "vite";

type SyntaxNode = { type: string; [field: string]: unknown };

/** One call of `t` whose key is spelled out in the source. */
export type FilledSentence = {
  /** Both keys of `t(one ? "a" : "b")`. */
  keys: string[];
  /** The parameter names, or undefined when the call builds them from something else. */
  names: string[] | undefined;
};

export type SentenceUse = {
  sentences: FilledSentence[];
  /** The first argument, as written, of every `t(...)` whose result gets a `.replace` of its own. */
  replaced: string[];
};

const isNode = (value: unknown): value is SyntaxNode =>
  typeof value === "object" && value !== null && "type" in value;

function visit(value: unknown, enter: (node: SyntaxNode) => void) {
  if (Array.isArray(value)) for (const item of value) visit(item, enter);
  if (!isNode(value)) return;
  enter(value);
  for (const child of Object.values(value)) visit(child, enter);
}

/** The arguments from the message key on, or undefined when the node is no call of `t`. */
function messageArguments(node: unknown): SyntaxNode[] | undefined {
  if (!isNode(node) || node.type !== "CallExpression") return undefined;
  const callee = node.callee as SyntaxNode;
  const all = node.arguments as SyntaxNode[];
  if (callee.name === "t") return all;
  return callee.name === "translateUiMessage" ? all.slice(1) : undefined;
}

function spelledKeys(node: SyntaxNode): string[] | undefined {
  if (node.type === "Literal" && typeof node.value === "string") return [node.value];
  if (node.type !== "ConditionalExpression") return undefined;
  const consequent = spelledKeys(node.consequent as SyntaxNode);
  const alternate = spelledKeys(node.alternate as SyntaxNode);
  return consequent && alternate && [...consequent, ...alternate];
}

function parameterNames(node: SyntaxNode | undefined): string[] | undefined {
  if (!node) return [];
  if (node.type !== "ObjectExpression") return undefined;
  const names: string[] = [];
  for (const property of node.properties as SyntaxNode[]) {
    if (property.type !== "Property" || property.computed) return undefined;
    const key = property.key as SyntaxNode;
    names.push(String(key.name ?? key.value));
  }
  return names;
}

/** The `t(...)` call a chain of `.replace` calls starts from. */
function replacedMessage(node: SyntaxNode): SyntaxNode[] | undefined {
  if (node.type !== "CallExpression") return undefined;
  const callee = node.callee as SyntaxNode;
  if (callee.type !== "MemberExpression") return undefined;
  if (!/^replace(All)?$/.test(String((callee.property as SyntaxNode).name))) return undefined;
  const object = callee.object as SyntaxNode;
  return messageArguments(object) ?? replacedMessage(object);
}

export function sentencesIn(fileName: string, source: string): SentenceUse {
  const { program, errors } = parseSync(fileName, source);
  if (errors.length) throw new Error(`${fileName} cannot be parsed: ${errors[0].message}`);
  const use: SentenceUse = { sentences: [], replaced: [] };
  visit(program, (node) => {
    const call = messageArguments(node);
    const keys = call?.[0] && spelledKeys(call[0]);
    if (call && keys) use.sentences.push({ keys, names: parameterNames(call[1]) });
    const key = replacedMessage(node)?.[0];
    if (key) use.replaced.push(source.slice(Number(key.start), Number(key.end)));
  });
  return use;
}
