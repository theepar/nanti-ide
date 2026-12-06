// Plain value types of the VS Code API. They hold data and do no work for the IDE, so they are real, not stubs.

// TypeScript enums are objects that map both ways (name -> number and number -> name).
function enumOf(members) {
  const out = {};
  for (const [name, value] of Object.entries(members)) {
    out[name] = value;
    out[value] = name;
  }
  return Object.freeze(out);
}

export const DiagnosticSeverity = enumOf({ Error: 0, Warning: 1, Information: 2, Hint: 3 });
export const DiagnosticTag = enumOf({ Unnecessary: 1, Deprecated: 2 });
export const EndOfLine = enumOf({ LF: 1, CRLF: 2 });
export const FileType = enumOf({ Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 });
export const ViewColumn = enumOf({ Active: -1, Beside: -2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 });
export const TreeItemCollapsibleState = enumOf({ None: 0, Collapsed: 1, Expanded: 2 });
export const TextEditorRevealType = enumOf({ Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 });
export const SymbolKind = enumOf({
  File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Property: 6, Field: 7, Constructor: 8,
  Enum: 9, Interface: 10, Function: 11, Variable: 12, Constant: 13, String: 14, Number: 15, Boolean: 16,
  Array: 17, Object: 18, Key: 19, Null: 20, EnumMember: 21, Struct: 22, Event: 23, Operator: 24, TypeParameter: 25,
});

export class Position {
  constructor(line, character) {
    if (line < 0) throw new Error("line must be non-negative");
    if (character < 0) throw new Error("character must be non-negative");
    this.line = line;
    this.character = character;
  }
  isBefore(other) {
    return this.compareTo(other) < 0;
  }
  isBeforeOrEqual(other) {
    return this.compareTo(other) <= 0;
  }
  isAfter(other) {
    return this.compareTo(other) > 0;
  }
  isAfterOrEqual(other) {
    return this.compareTo(other) >= 0;
  }
  isEqual(other) {
    return this.compareTo(other) === 0;
  }
  compareTo(other) {
    return this.line - other.line || this.character - other.character;
  }
  translate(lineDelta = 0, characterDelta = 0) {
    if (typeof lineDelta === "object") {
      return this.translate(lineDelta.lineDelta ?? 0, lineDelta.characterDelta ?? 0);
    }
    return new Position(this.line + lineDelta, this.character + characterDelta);
  }
  with(line = this.line, character = this.character) {
    if (typeof line === "object") return this.with(line.line ?? this.line, line.character ?? this.character);
    return new Position(line, character);
  }
}

export class Range {
  constructor(a, b, c, d) {
    let start;
    let end;
    if (typeof a === "number") {
      start = new Position(a, b);
      end = new Position(c, d);
    } else {
      start = a;
      end = b;
    }
    if (start.isAfter(end)) [start, end] = [end, start];
    this.start = start;
    this.end = end;
  }
  get isEmpty() {
    return this.start.isEqual(this.end);
  }
  get isSingleLine() {
    return this.start.line === this.end.line;
  }
  contains(x) {
    if (x instanceof Range) return this.contains(x.start) && this.contains(x.end);
    return x.isAfterOrEqual(this.start) && x.isBeforeOrEqual(this.end);
  }
  isEqual(other) {
    return this.start.isEqual(other.start) && this.end.isEqual(other.end);
  }
  intersection(other) {
    const start = this.start.isAfter(other.start) ? this.start : other.start;
    const end = this.end.isBefore(other.end) ? this.end : other.end;
    return start.isAfter(end) ? undefined : new Range(start, end);
  }
  union(other) {
    const start = this.start.isBefore(other.start) ? this.start : other.start;
    const end = this.end.isAfter(other.end) ? this.end : other.end;
    return new Range(start, end);
  }
  with(start = this.start, end = this.end) {
    if (start && typeof start === "object" && !(start instanceof Position)) {
      return this.with(start.start ?? this.start, start.end ?? this.end);
    }
    return new Range(start, end);
  }
}

export class Selection extends Range {
  constructor(a, b, c, d) {
    const anchor = typeof a === "number" ? new Position(a, b) : a;
    const active = typeof a === "number" ? new Position(c, d) : b;
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }
  get isReversed() {
    return this.anchor.isAfter(this.active);
  }
}

export class Location {
  constructor(uri, rangeOrPosition) {
    this.uri = uri;
    if (rangeOrPosition instanceof Range) this.range = rangeOrPosition;
    else if (rangeOrPosition instanceof Position) this.range = new Range(rangeOrPosition, rangeOrPosition);
  }
}

export class TextEdit {
  constructor(range, newText) {
    this.range = range;
    this.newText = newText;
  }
  static replace(range, newText) {
    return new TextEdit(range, newText);
  }
  static insert(position, newText) {
    return new TextEdit(new Range(position, position), newText);
  }
  static delete(range) {
    return new TextEdit(range, "");
  }
  static setEndOfLine(eol) {
    const edit = new TextEdit(new Range(new Position(0, 0), new Position(0, 0)), "");
    edit.newEol = eol;
    return edit;
  }
}

export class DiagnosticRelatedInformation {
  constructor(location, message) {
    this.location = location;
    this.message = message;
  }
}

export class Diagnostic {
  constructor(range, message, severity = DiagnosticSeverity.Error) {
    this.range = range;
    this.message = message;
    this.severity = severity;
  }
}

export class ThemeColor {
  constructor(id) {
    this.id = id;
  }
}

export class ThemeIcon {
  constructor(id, color) {
    this.id = id;
    this.color = color;
  }
}
ThemeIcon.File = new ThemeIcon("file");
ThemeIcon.Folder = new ThemeIcon("folder");

export class MarkdownString {
  constructor(value = "", supportThemeIcons = false) {
    this.value = value;
    this.supportThemeIcons = supportThemeIcons;
    this.isTrusted = undefined;
    this.supportHtml = undefined;
  }
  appendText(value) {
    this.value += String(value).replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, "\\$&").replace(/\r?\n/g, "\\\n");
    return this;
  }
  appendMarkdown(value) {
    this.value += value;
    return this;
  }
  appendCodeblock(code, language = "") {
    this.value += `\n\`\`\`${language}\n${code}\n\`\`\`\n`;
    return this;
  }
}

export class TreeItem {
  constructor(labelOrUri, collapsibleState = TreeItemCollapsibleState.None) {
    if (typeof labelOrUri === "string" || (labelOrUri && typeof labelOrUri === "object" && "label" in labelOrUri)) {
      this.label = labelOrUri;
    } else {
      this.resourceUri = labelOrUri;
    }
    this.collapsibleState = collapsibleState;
  }
}

export class FileSystemError extends Error {
  constructor(messageOrUri, code = "Unknown") {
    super(typeof messageOrUri === "string" ? messageOrUri : String(messageOrUri));
    this.name = `${code} (FileSystemError)`;
    this.code = code;
  }
  static FileNotFound(messageOrUri) {
    return new FileSystemError(messageOrUri, "FileNotFound");
  }
  static FileExists(messageOrUri) {
    return new FileSystemError(messageOrUri, "FileExists");
  }
  static FileNotADirectory(messageOrUri) {
    return new FileSystemError(messageOrUri, "FileNotADirectory");
  }
  static FileIsADirectory(messageOrUri) {
    return new FileSystemError(messageOrUri, "FileIsADirectory");
  }
  static NoPermissions(messageOrUri) {
    return new FileSystemError(messageOrUri, "NoPermissions");
  }
  static Unavailable(messageOrUri) {
    return new FileSystemError(messageOrUri, "Unavailable");
  }
}

export class CancellationError extends Error {
  constructor() {
    super("Canceled");
    this.name = "Canceled";
  }
}

export function makeCancellation(EventEmitter) {
  return class CancellationTokenSource {
    #emitter = new EventEmitter();
    #cancelled = false;
    token = {
      isCancellationRequested: false,
      onCancellationRequested: this.#emitter.event,
    };
    cancel() {
      if (this.#cancelled) return;
      this.#cancelled = true;
      this.token.isCancellationRequested = true;
      this.#emitter.fire(undefined);
    }
    dispose() {
      this.#emitter.dispose();
    }
  };
}

const DEFAULT_WORD = /(-?\d*\.\d\w*)|([^`~!@#%^&*()\-=+[{\]}\\|;:'",.<>/?\s]+)/g;

function lineStartsOf(text) {
  const starts = [0];
  const re = /\r\n|\r|\n/g;
  let m;
  while ((m = re.exec(text))) starts.push(m.index + m[0].length);
  return starts;
}

/** A TextDocument over a text snapshot; `_update` swaps the snapshot the way an edit does, keeping the object identity. */
export function makeDocument({ uri, fileName, languageId, version = 1, text = "", isDirty = false }) {
  let content = text;
  let starts = lineStartsOf(content);

  const lineText = (line) => {
    const end = line + 1 < starts.length ? starts[line + 1] : content.length;
    return content.slice(starts[line], end).replace(/(\r\n|\r|\n)$/, "");
  };

  const doc = {
    uri,
    fileName: fileName ?? uri.fsPath,
    languageId,
    version,
    isDirty,
    isUntitled: false,
    isClosed: false,
    get eol() {
      return content.includes("\r\n") ? EndOfLine.CRLF : EndOfLine.LF;
    },
    get lineCount() {
      return starts.length;
    },
    validatePosition(position) {
      const line = Math.min(Math.max(position.line, 0), starts.length - 1);
      const character = Math.min(Math.max(position.character, 0), lineText(line).length);
      return new Position(line, character);
    },
    validateRange(range) {
      return new Range(doc.validatePosition(range.start), doc.validatePosition(range.end));
    },
    offsetAt(position) {
      const p = doc.validatePosition(position);
      return starts[p.line] + p.character;
    },
    positionAt(offset) {
      const clamped = Math.min(Math.max(offset, 0), content.length);
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= clamped) lo = mid;
        else hi = mid - 1;
      }
      return new Position(lo, Math.min(clamped - starts[lo], lineText(lo).length));
    },
    getText(range) {
      if (range === undefined) return content;
      const r = doc.validateRange(range);
      return content.slice(doc.offsetAt(r.start), doc.offsetAt(r.end));
    },
    lineAt(lineOrPosition) {
      const line = typeof lineOrPosition === "number" ? lineOrPosition : lineOrPosition.line;
      if (!Number.isInteger(line) || line < 0 || line >= starts.length) throw new Error("Illegal value for `line`");
      const text = lineText(line);
      const last = line === starts.length - 1;
      return {
        lineNumber: line,
        text,
        range: new Range(line, 0, line, text.length),
        rangeIncludingLineBreak: last ? new Range(line, 0, line, text.length) : new Range(line, 0, line + 1, 0),
        firstNonWhitespaceCharacterIndex: text.search(/\S|$/),
        isEmptyOrWhitespace: text.trim() === "",
      };
    },
    getWordRangeAtPosition(position, regex = DEFAULT_WORD) {
      const p = doc.validatePosition(position);
      const text = lineText(p.line);
      const re = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
      let m;
      while ((m = re.exec(text))) {
        if (m[0] === "") {
          re.lastIndex++;
          continue;
        }
        if (m.index <= p.character && p.character <= m.index + m[0].length) {
          return new Range(p.line, m.index, p.line, m.index + m[0].length);
        }
        if (m.index > p.character) break;
      }
      return undefined;
    },
    async save() {
      return false;
    },
    _update(nextText, nextVersion, nextDirty) {
      content = nextText;
      starts = lineStartsOf(content);
      doc.version = nextVersion;
      doc.isDirty = nextDirty;
    },
  };
  return doc;
}

export const ProgressLocation = enumOf({ SourceControl: 1, Window: 10, Notification: 15 });
export const DecorationRangeBehavior = enumOf({ OpenOpen: 0, ClosedClosed: 1, OpenClosed: 2, ClosedOpen: 3 });
export const OverviewRulerLane = enumOf({ Left: 1, Center: 2, Right: 4, Full: 7 });
export const CompletionItemTag = enumOf({ Deprecated: 1 });
export const CompletionTriggerKind = enumOf({ Invoke: 0, TriggerCharacter: 1, TriggerForIncompleteCompletions: 2 });
export const CompletionItemKind = enumOf({
  Text: 0, Method: 1, Function: 2, Constructor: 3, Field: 4, Variable: 5, Class: 6, Interface: 7, Module: 8,
  Property: 9, Unit: 10, Value: 11, Enum: 12, Keyword: 13, Snippet: 14, Color: 15, File: 16, Reference: 17,
  Folder: 18, EnumMember: 19, Constant: 20, Struct: 21, Event: 22, Operator: 23, TypeParameter: 24, User: 25, Issue: 26,
});
export const InlayHintKind = enumOf({ Type: 1, Parameter: 2 });
export const SymbolTag = enumOf({ Deprecated: 1 });
export const UIKind = enumOf({ Desktop: 1, Web: 2 });
export const CodeActionTriggerKind = enumOf({ Invoke: 1, Automatic: 2 });
export const LogLevel = enumOf({ Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 });
export const QuickInputButtonLocation = enumOf({ Title: 1, Inline: 2, Input: 3 });
export const QuickPickItemKind = enumOf({ Separator: -1, Default: 0 });
export const TreeItemCheckboxState = enumOf({ Unchecked: 0, Checked: 1 });
export const FoldingRangeKind = enumOf({ Comment: 1, Imports: 2, Region: 3 });
export const DocumentHighlightKind = enumOf({ Text: 0, Read: 1, Write: 2 });
export const IndentAction = enumOf({ None: 0, Indent: 1, IndentOutdent: 2, Outdent: 3 });
export const SignatureHelpTriggerKind = enumOf({ Invoke: 1, TriggerCharacter: 2, ContentChange: 3 });
export const LanguageStatusSeverity = enumOf({ Information: 0, Warning: 1, Error: 2 });
export const TaskScope = enumOf({ Global: 1, Workspace: 2 });
export const TaskRevealKind = enumOf({ Always: 1, Silent: 2, Never: 3 });
export const TaskPanelKind = enumOf({ Shared: 1, Dedicated: 2, New: 3 });
export const TestRunProfileKind = enumOf({ Run: 1, Debug: 2, Coverage: 3 });
export const ColorThemeKind = enumOf({ Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 });
export const ExtensionKind = enumOf({ UI: 1, Workspace: 2 });
export const FileChangeType = enumOf({ Changed: 1, Created: 2, Deleted: 3 });
export const TextEditorCursorStyle = enumOf({ Line: 1, Block: 2, Underline: 3, LineThin: 4, BlockOutline: 5, UnderlineThin: 6 });
export const TextEditorLineNumbersStyle = enumOf({ Off: 0, On: 1, Relative: 2, Interval: 3 });
export const TextEditorSelectionChangeKind = enumOf({ Keyboard: 1, Mouse: 2, Command: 3 });
export const CommentMode = enumOf({ Editing: 0, Preview: 1 });
export const CommentThreadCollapsibleState = enumOf({ Collapsed: 0, Expanded: 1 });
export const InlineCompletionTriggerKind = enumOf({ Invoke: 0, Automatic: 1 });
export const QuickInputButtons = Object.freeze({ Back: Object.freeze({ iconPath: new ThemeIcon("arrow-left"), tooltip: "Back" }) });

export class CodeActionKind {
  constructor(value) {
    this.value = value;
  }
  append(part) {
    return new CodeActionKind(this.value ? `${this.value}.${part}` : part);
  }
  contains(other) {
    return this.value === other.value || other.value.startsWith(`${this.value}.`);
  }
  intersects(other) {
    return this.contains(other) || other.contains(this);
  }
}
for (const [name, value] of Object.entries({
  Empty: "", QuickFix: "quickfix", Refactor: "refactor", RefactorExtract: "refactor.extract",
  RefactorInline: "refactor.inline", RefactorMove: "refactor.move", RefactorRewrite: "refactor.rewrite",
  Source: "source", SourceOrganizeImports: "source.organizeImports", SourceFixAll: "source.fixAll", Notebook: "notebook",
})) CodeActionKind[name] = new CodeActionKind(value);

export class CodeAction {
  constructor(title, kind) {
    this.title = title;
    this.kind = kind;
  }
}
export class CodeLens {
  constructor(range, command) {
    this.range = range;
    this.command = command;
  }
  get isResolved() {
    return !!this.command;
  }
}
export class CompletionItem {
  constructor(label, kind) {
    this.label = label;
    this.kind = kind;
  }
}
export class CompletionList {
  constructor(items = [], isIncomplete = false) {
    this.items = items;
    this.isIncomplete = isIncomplete;
  }
}
export class DocumentLink {
  constructor(range, target) {
    this.range = range;
    this.target = target;
  }
}
export class Hover {
  constructor(contents, range) {
    this.contents = Array.isArray(contents) ? contents : [contents];
    this.range = range;
  }
}
export class InlayHint {
  constructor(position, label, kind) {
    this.position = position;
    this.label = label;
    this.kind = kind;
  }
}
export class SymbolInformation {
  constructor(name, kind, containerName, location) {
    this.name = name;
    this.kind = kind;
    this.containerName = containerName ?? "";
    this.location = location;
  }
}
export class CallHierarchyItem {
  constructor(kind, name, detail, uri, range, selectionRange) {
    Object.assign(this, { kind, name, detail, uri, range, selectionRange });
  }
}
export class TypeHierarchyItem {
  constructor(kind, name, detail, uri, range, selectionRange) {
    Object.assign(this, { kind, name, detail, uri, range, selectionRange });
  }
}
export class SnippetString {
  constructor(value = "") {
    this.value = value;
  }
  appendText(string) {
    this.value += String(string).replace(/[$}\\`]/g, "\\$&");
    return this;
  }
  appendTabstop(number = 1) {
    this.value += `$${number}`;
    return this;
  }
  appendPlaceholder(value, number = 1) {
    if (typeof value === "function") {
      const nested = new SnippetString();
      value(nested);
      this.value += `\${${number}:${nested.value}}`;
    } else {
      this.value += `\${${number}:${String(value)}}`;
    }
    return this;
  }
  appendChoice(values, number = 1) {
    this.value += `\${${number}|${values.join(",")}|}`;
    return this;
  }
  appendVariable(name, defaultValue) {
    if (defaultValue === undefined) {
      this.value += `$${name}`;
    } else if (typeof defaultValue === "function") {
      const nested = new SnippetString();
      defaultValue(nested);
      this.value += `\${${name}:${nested.value}}`;
    } else {
      this.value += `\${${name}:${String(defaultValue)}}`;
    }
    return this;
  }
}
export class SemanticTokensLegend {
  constructor(tokenTypes = [], tokenModifiers = []) {
    this.tokenTypes = tokenTypes;
    this.tokenModifiers = tokenModifiers;
  }
}
export class SemanticTokens {
  constructor(data, resultId) {
    this.data = data;
    this.resultId = resultId;
  }
}
export class SemanticTokensBuilder {
  constructor(legend) {
    this.legend = legend;
    this._data = [];
  }
  push() {}
  build(resultId) {
    return new SemanticTokens(new Uint32Array(this._data), resultId);
  }
}
export class WorkspaceEdit {
  #edits = new Map();
  get size() {
    return this.#edits.size;
  }
  replace(uri, range, newText) {
    this.set(uri, [...(this.get(uri) ?? []), TextEdit.replace(range, newText)]);
  }
  insert(uri, position, newText) {
    this.set(uri, [...(this.get(uri) ?? []), TextEdit.insert(position, newText)]);
  }
  delete(uri, range) {
    this.set(uri, [...(this.get(uri) ?? []), TextEdit.delete(range)]);
  }
  has(uri) {
    return this.#edits.has(uri.toString());
  }
  set(uri, edits) {
    this.#edits.set(uri.toString(), { uri, edits: edits ?? [] });
  }
  get(uri) {
    return this.#edits.get(uri.toString())?.edits ?? [];
  }
  entries() {
    return [...this.#edits.values()].map((e) => [e.uri, e.edits]);
  }
  createFile() {}
  deleteFile() {}
  renameFile() {}
}
export class ParameterInformation {
  constructor(label, documentation) {
    this.label = label;
    this.documentation = documentation;
  }
}
export class SignatureInformation {
  constructor(label, documentation) {
    this.label = label;
    this.documentation = documentation;
    this.parameters = [];
  }
}
export class SignatureHelp {
  constructor() {
    this.signatures = [];
    this.activeSignature = 0;
    this.activeParameter = 0;
  }
}
export class FoldingRange {
  constructor(start, end, kind) {
    this.start = start;
    this.end = end;
    this.kind = kind;
  }
}
export class DocumentHighlight {
  constructor(range, kind = DocumentHighlightKind.Text) {
    this.range = range;
    this.kind = kind;
  }
}
export class DocumentSymbol {
  constructor(name, detail, kind, range, selectionRange) {
    Object.assign(this, { name, detail, kind, range, selectionRange, children: [] });
  }
}
export class SelectionRange {
  constructor(range, parent) {
    this.range = range;
    this.parent = parent;
  }
}
export class EvaluatableExpression {
  constructor(range, expression) {
    this.range = range;
    this.expression = expression;
  }
}
export class InlineCompletionItem {
  constructor(insertText, range, command) {
    this.insertText = insertText;
    this.range = range;
    this.command = command;
  }
}
export class InlineCompletionList {
  constructor(items = []) {
    this.items = items;
  }
}
export class TaskGroup {
  static Clean = new TaskGroup("clean", "Clean");
  static Build = new TaskGroup("build", "Build");
  static Rebuild = new TaskGroup("rebuild", "Rebuild");
  static Test = new TaskGroup("test", "Test");
  constructor(id, label) {
    this.id = id;
    this.label = label;
  }
}
export class Task {
  constructor(taskDefinition, scope, name, source, execution, problemMatchers) {
    Object.assign(this, {
      definition: taskDefinition,
      scope,
      name,
      source,
      execution,
      problemMatchers: Array.isArray(problemMatchers) ? problemMatchers : problemMatchers ? [problemMatchers] : [],
      presentationOptions: {},
      runOptions: {},
    });
  }
}
export class ProcessExecution {
  constructor(process, args, options) {
    this.process = process;
    this.args = Array.isArray(args) ? args : [];
    this.options = Array.isArray(args) ? options : args;
  }
}
export class ShellExecution {
  constructor(commandLineOrCommand, argsOrOptions, options) {
    if (Array.isArray(argsOrOptions)) {
      this.command = commandLineOrCommand;
      this.args = argsOrOptions;
      this.options = options;
    } else {
      this.commandLine = commandLineOrCommand;
      this.options = argsOrOptions;
    }
  }
}
export class CustomExecution {
  constructor(callback) {
    this.callback = callback;
  }
}
export class TestCoverageCount {
  constructor(covered, total) {
    this.covered = covered;
    this.total = total;
  }
}
export class StatementCoverage {
  constructor(executed, location, branches = []) {
    Object.assign(this, { executed, location, branches });
  }
}
export class BranchCoverage {
  constructor(executed, location, label) {
    Object.assign(this, { executed, location, label });
  }
}
export class DeclarationCoverage {
  constructor(name, executed, location) {
    Object.assign(this, { name, executed, location });
  }
}
export class FileCoverage {
  static fromDetails(uri, details) {
    const file = new FileCoverage(uri, new TestCoverageCount(0, 0));
    file.detailedCoverage = details;
    return file;
  }
  constructor(uri, statementCoverage, branchCoverage, declarationCoverage, includesTests = []) {
    Object.assign(this, { uri, statementCoverage, branchCoverage, declarationCoverage, includesTests });
  }
}
export const SyntaxTokenType = enumOf({ Other: 0, Comment: 1, String: 2, RegEx: 3 });
export const DebugConfigurationProviderTriggerKind = enumOf({ Initial: 1, Dynamic: 2 });
export const DebugConsoleMode = enumOf({ Separate: 0, MergeWithParent: 1 });
export class TestTag {
  constructor(id) {
    this.id = id;
  }
}
export class TestMessage {
  constructor(message) {
    this.message = message;
  }
  static diff(message, expected, actual) {
    const m = new TestMessage(message);
    Object.assign(m, { expectedOutput: expected, actualOutput: actual });
    return m;
  }
}
export class TestRunRequest {
  constructor(include, exclude, profile, continuous, preserveFocus = true) {
    Object.assign(this, { include, exclude, profile, continuous, preserveFocus });
  }
}
export class FileDecoration {
  constructor(badge, tooltip, color) {
    Object.assign(this, { badge, tooltip, color, propagate: false });
  }
}
