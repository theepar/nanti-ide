// Asks the providers that extensions registered through `vscode.languages.register*Provider` for answers.
// The IDE sends a document position; the answer is plain data (markdown strings and ranges), never live objects.
const PROVIDER_TIMEOUT_MS = 4000;

function filterScore(filter, doc, globToRegExp) {
  if (typeof filter === "string") return filter === "*" ? 5 : filter === doc.languageId ? 10 : 0;
  if (!filter || typeof filter !== "object") return 0;
  let score = 0;
  if (filter.language) {
    if (filter.language === "*") score = Math.max(score, 5);
    else if (filter.language === doc.languageId) score = 10;
    else return 0;
  }
  if (filter.scheme) {
    if (filter.scheme === "*") score = Math.max(score, 5);
    else if (filter.scheme === doc.uri.scheme) score = 10;
    else return 0;
  }
  if (filter.pattern) {
    const pattern = typeof filter.pattern === "string" ? filter.pattern : filter.pattern.pattern;
    const re = globToRegExp(pattern.includes("/") ? pattern : `**/${pattern}`);
    if (!re.test(doc.uri.fsPath.replace(/\\/g, "/"))) return 0;
    score = 10;
  }
  return score;
}

export function selectorScore(selector, doc, globToRegExp) {
  const filters = Array.isArray(selector) ? selector : [selector];
  return Math.max(0, ...filters.map((f) => filterScore(f, doc, globToRegExp)));
}

function contentText(item) {
  if (item === null || item === undefined) return "";
  if (typeof item === "string") return item;
  if (typeof item.language === "string") return "```" + item.language + "\n" + item.value + "\n```";
  return String(item.value ?? "");
}

const toRange = (r) =>
  r ? { start: { line: r.start.line, character: r.start.character }, end: { line: r.end.line, character: r.end.character } } : undefined;

const withTimeout = (promise) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("provider timed out")), PROVIDER_TIMEOUT_MS))]);

export function createLanguageFeatures({ providers, documents, Position, CancellationTokenSource, Uri, globToRegExp }) {
  const forDocument = (kind, doc) =>
    providers.language
      .filter((p) => p.kind === kind)
      .map((p) => ({ entry: p, score: selectorScore(p.selector, doc, globToRegExp) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.entry);

  async function hover({ uri, line, character }) {
    const doc = documents.get(Uri.parse(uri).toString());
    if (!doc) return { contents: [] };
    const position = new Position(line, character);
    const contents = [];
    let range;
    for (const { provider } of forDocument("Hover", doc)) {
      const source = new CancellationTokenSource();
      try {
        const result = await withTimeout(Promise.resolve(provider.provideHover(doc, position, source.token)));
        if (!result) continue;
        for (const item of Array.isArray(result.contents) ? result.contents : [result.contents]) {
          const text = contentText(item).trim();
          if (text) contents.push(text);
        }
        range ??= toRange(result.range);
      } catch (e) {
        console.error(`[host] hover provider failed: ${e?.stack ?? e}`);
      } finally {
        source.cancel();
      }
    }
    return { contents, range };
  }

  return { hover, match: (selector, doc) => selectorScore(selector, doc, globToRegExp) };
}
