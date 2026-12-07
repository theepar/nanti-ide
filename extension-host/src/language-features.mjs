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

const MAX_COMPLETIONS = 300;

/**
 * A snippet reduced to plain text: placeholders keep their default, and the cursor lands on `$0` or the first tabstop.
 * `stops` lists the tabstops in visit order (1, 2, ... then the final one), each as the range its default text covers.
 */
export function expandSnippet(snippet) {
  let out = "";
  let first;
  let final;
  const found = new Map();
  const mark = (n) => {
    if (n === 0) final ??= out.length;
    else if (first === undefined || n < first.n) first = { n, at: out.length };
    if (!found.has(n)) found.set(n, { start: out.length, end: out.length });
    return n;
  };
  const parse = (i, stopAtBrace) => {
    while (i < snippet.length) {
      const c = snippet[i];
      if (c === "\\" && i + 1 < snippet.length && "$}\\".includes(snippet[i + 1])) {
        out += snippet[i + 1];
        i += 2;
      } else if (c === "}" && stopAtBrace) {
        return i + 1;
      } else if (c === "$") {
        const rest = snippet.slice(i + 1);
        const bare = /^(\d+)/.exec(rest);
        const braced = /^\{(\d+)(?::|\||\})/.exec(rest);
        const variable = /^\{?([A-Za-z_][\w]*)/.exec(rest);
        if (bare) {
          mark(Number(bare[1]));
          i += 1 + bare[0].length;
        } else if (braced) {
          const fresh = !found.has(Number(braced[1]));
          const n = mark(Number(braced[1]));
          i += 2 + braced[1].length;
          if (snippet[i] === "}") i += 1;
          else if (snippet[i] === ":") i = parse(i + 1, true);
          else if (snippet[i] === "|") {
            const end = snippet.indexOf("|}", i + 1);
            const options = snippet.slice(i + 1, end < 0 ? snippet.length : end).split(",");
            out += options[0];
            i = end < 0 ? snippet.length : end + 2;
          }
          if (fresh) found.get(n).end = out.length;
        } else if (variable) {
          i += 1 + variable[0].length;
          if (variable[0].startsWith("{")) {
            const close = snippet.indexOf("}", i);
            i = close < 0 ? snippet.length : close + 1;
          }
        } else {
          out += c;
          i += 1;
        }
      } else {
        out += c;
        i += 1;
      }
    }
    return i;
  };
  parse(0, false);
  const order = [...found.keys()].filter((n) => n > 0).sort((a, b) => a - b);
  const stops = order.map((n) => found.get(n));
  stops.push(found.get(0) ?? { start: out.length, end: out.length });
  return { text: out, cursor: final ?? first?.at ?? out.length, stops };
}

const toPos = (p) => ({ line: p.line, character: p.character });

function completionRange(item) {
  const r = item.range ?? item.textEdit?.range;
  if (!r) return undefined;
  const range = r.inserting ?? r.replacing ?? r;
  return range?.start ? { start: toPos(range.start), end: toPos(range.end) } : undefined;
}

function plainDoc(doc) {
  if (!doc) return "";
  return typeof doc === "string" ? doc : String(doc.value ?? "");
}

function normalizeItem(item, n) {
  const label = typeof item.label === "string" ? item.label : String(item.label?.label ?? "");
  const description = typeof item.label === "object" ? (item.label.description ?? "") : "";
  const raw = item.textEdit?.newText ?? item.insertText ?? label;
  const snippet = typeof raw === "object" && raw !== null && "value" in raw;
  const expanded = snippet ? expandSnippet(String(raw.value)) : item.insertTextFormat === 2 ? expandSnippet(String(raw)) : { text: String(raw), cursor: undefined, stops: [] };
  return {
    id: n,
    label,
    kind: item.kind ?? 0,
    detail: item.detail ?? description,
    documentation: plainDoc(item.documentation),
    insertText: expanded.text,
    cursor: expanded.cursor,
    stops: expanded.stops.map((s) => [s.start, s.end]),
    filterText: item.filterText ?? label,
    sortText: item.sortText ?? label,
    range: completionRange(item),
    additionalEdits: (item.additionalTextEdits ?? []).map((e) => ({ range: { start: toPos(e.range.start), end: toPos(e.range.end) }, newText: e.newText })),
    preselect: !!item.preselect,
    deprecated: !!item.tags?.includes?.(1),
  };
}

export function createLanguageFeatures({ providers, documents, Position, CancellationTokenSource, Uri, globToRegExp, types }) {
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

  async function complete({ uri, line, character, triggerCharacter }) {
    const doc = documents.get(Uri.parse(uri).toString());
    if (!doc) return { items: [], incomplete: false };
    const position = new Position(line, character);
    const items = [];
    let incomplete = false;
    for (const { provider, triggerCharacters } of forDocument("CompletionItem", doc)) {
      const byCharacter = triggerCharacter && (triggerCharacters ?? []).includes(triggerCharacter);
      const context = {
        triggerKind: byCharacter ? types.CompletionTriggerKind.TriggerCharacter : types.CompletionTriggerKind.Invoke,
        triggerCharacter: byCharacter ? triggerCharacter : undefined,
      };
      const source = new CancellationTokenSource();
      try {
        const result = await withTimeout(Promise.resolve(provider.provideCompletionItems(doc, position, source.token, context)));
        if (!result) continue;
        const list = Array.isArray(result) ? result : (result.items ?? []);
        incomplete ||= !!result.isIncomplete;
        for (const item of list) {
          if (items.length >= MAX_COMPLETIONS) break;
          items.push(normalizeItem(item, items.length));
        }
      } catch (e) {
        console.error(`[host] completion provider failed: ${e?.stack ?? e}`);
      } finally {
        source.cancel();
      }
    }
    return { items, incomplete };
  }

  async function definition({ uri, line, character }) {
    const doc = documents.get(Uri.parse(uri).toString());
    if (!doc) return { locations: [] };
    const position = new Position(line, character);
    const locations = [];
    for (const { provider } of forDocument("Definition", doc)) {
      const source = new CancellationTokenSource();
      try {
        const result = await withTimeout(Promise.resolve(provider.provideDefinition(doc, position, source.token)));
        for (const loc of result ? (Array.isArray(result) ? result : [result]) : []) {
          const target = loc.targetUri ?? loc.uri;
          const range = toRange(loc.targetSelectionRange ?? loc.targetRange ?? loc.range);
          if (target && range) locations.push({ uri: String(target.toString()), path: target.fsPath, range });
        }
      } catch (e) {
        console.error(`[host] definition provider failed: ${e?.stack ?? e}`);
      } finally {
        source.cancel();
      }
      if (locations.length) break;
    }
    return { locations };
  }

  return { hover, complete, definition, match: (selector, doc) => selectorScore(selector, doc, globToRegExp) };
}
