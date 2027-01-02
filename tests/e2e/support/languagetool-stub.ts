import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubMatch {
  text: string;
  rule: string;
  category?: string;
  message: string;
  replacements?: string[];
}

export interface LanguageToolStub {
  url: string;
  /** The form fields of every check the server was asked for. */
  checks: Record<string, string>[];
  stop: () => Promise<void>;
}

/**
 * A LanguageTool that knows a list of words: it reports each of `matches` wherever its text
 * stands, a style rule only when the request enables it. Like the real one it leaves the style
 * rules out of a check that names none, and says at `/v2/configinfo` which rules it has.
 */
export async function startLanguageToolStub(
  matches: readonly StubMatch[],
  styleRules: readonly string[],
): Promise<LanguageToolStub> {
  const checks: Record<string, string>[] = [];
  const server = createServer((request, response) => {
    const answer = (document: object) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(document));
    };
    if (request.url?.startsWith("/v2/configinfo"))
      return answer({ rules: styleRules.map((ruleId) => ({ ruleId })) });
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const fields = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
      checks.push(fields);
      const text = fields.text ?? "";
      const enabled = (fields.enabledRules ?? "").split(",");
      const off = (fields.disabledCategories ?? "").split(",");
      const wanted = matches.filter(({ rule, category }) =>
        styleRules.includes(rule)
          ? enabled.includes(rule)
          : fields.enabledOnly !== "true" && !off.includes(category ?? ""),
      );
      answer({
        matches: wanted.flatMap((match) =>
          [...text.matchAll(new RegExp(match.text, "g"))].map((found) => ({
            offset: found.index,
            length: match.text.length,
            message: match.message,
            replacements: (match.replacements ?? []).map((value) => ({ value })),
            rule: { id: match.rule, category: { id: match.category, name: match.category } },
          })),
        ),
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    checks,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
