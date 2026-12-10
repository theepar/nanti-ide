// Anything else throws UnsupportedCapability and is logged; never a fake success.
import { createExtraNamespaces } from "./namespaces.mjs";
import { createLanguageFeatures } from "./language-features.mjs";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { watch as fsWatch, existsSync } from "node:fs";
import { ConfigStore, CONFIGURATION_TARGET } from "./configuration.mjs";
import { createWebviewHub } from "./webview.mjs";
import * as types from "./types.mjs";
import { makeDocument, makeCancellation } from "./types.mjs";

export function globToRegExp(pattern) {
  let re = "";
  let braces = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      braces++;
      re += "(?:";
    } else if (c === "}" && braces > 0) {
      braces--;
      re += ")";
    } else if (c === "," && braces > 0) re += "|";
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const IGNORED_SEGMENTS = new Set([".git", "node_modules"]);

export class UnsupportedCapability extends Error {
  constructor(name) {
    super(`UnsupportedCapability: ${name}`);
    this.name = "UnsupportedCapability";
    this.code = "UnsupportedCapability";
  }
}

function strict(path, impl) {
  return new Proxy(impl, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol" || prop in target) return Reflect.get(target, prop, receiver);
      if (prop === "then" || prop === "default" || prop === "__esModule") return undefined;
      return unsupported(`${path}.${String(prop)}`);
    },
  });
}

// Results from a run in this mode never count as "working" (PRD 5.5).
let collector = null;
export function setDiscoveryCollector(set) {
  collector = set;
}

function stub(name) {
  const self = new Proxy(function () {}, {
    apply: () => self,
    construct: () => self,
    get(_t, prop) {
      if (prop === "then") return undefined;
      if (prop === Symbol.toPrimitive) return () => "";
      if (typeof prop === "symbol") return undefined;
      return stub(`${name}.${prop}`);
    },
  });
  return self;
}

export const unsupportedValue = (name) => unsupported(name);

function unsupported(name) {
  const fail = (n) => {
    console.error(`[host] UnsupportedCapability: ${n}`);
    if (collector) {
      collector.add(n);
      return stub(n);
    }
    throw new UnsupportedCapability(n);
  };
  return new Proxy(function () {}, {
    apply: () => fail(name),
    construct: () => fail(name),
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      return fail(`${name}.${String(prop)}`);
    },
  });
}

class Disposable {
  static from(...disposables) {
    return new Disposable(() => {
      for (const d of disposables) d?.dispose?.();
    });
  }
  constructor(fn) {
    this.fn = fn;
  }
  dispose() {
    const fn = this.fn;
    this.fn = null;
    fn?.();
  }
}

const encodePath = (p) => encodeURI(p).replace(/[?#]/g, (c) => (c === "?" ? "%3F" : "%23"));

// Built-in commands of the workbench the IDE does not have; they resolve to nothing instead of failing activation.
const BUILTIN_COMMAND_PREFIX = /^(testing|workbench\.(action|view)|editor\.action|notebook|terminal|breadcrumbs|list|search\.action)\./;

export const EXTENSION_MODE = Object.freeze({ Production: 1, Development: 2, Test: 3 });

export class Uri {
  constructor(scheme, authority, uriPath, query, fragment) {
    this.scheme = scheme;
    this.authority = authority;
    this.path = uriPath;
    this.query = query;
    this.fragment = fragment;
  }
  get fsPath() {
    if (this.scheme !== "file") return this.path;
    try {
      return fileURLToPath(`file://${this.authority}${encodePath(this.path)}`);
    } catch {
      return process.platform === "win32" && /^\/[A-Za-z]:/.test(this.path) ? this.path.slice(1).replace(/\//g, "\\") : this.path;
    }
  }
  static file(p) {
    const u = pathToFileURL(p);
    return new Uri("file", "", decodeURIComponent(u.pathname), "", "");
  }
  static from(components) {
    return new Uri(components.scheme ?? "", components.authority ?? "", components.path ?? "", components.query ?? "", components.fragment ?? "");
  }
  static parse(value) {
    const m = /^(?:([A-Za-z][\w+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(String(value));
    const dec = (text) => {
      try {
        return decodeURIComponent(text);
      } catch {
        return text;
      }
    };
    const scheme = m[1] || "file";
    const web = scheme === "http" || scheme === "https" || scheme === "file";
    return new Uri(scheme, dec(m[2] ?? ""), dec(m[3] || (web ? "/" : "")), m[4] ?? "", m[5] ?? "");
  }
  static joinPath(base, ...segments) {
    if (base.scheme === "file") return Uri.file(path.join(base.fsPath, ...segments));
    return new Uri(base.scheme, base.authority, path.posix.join(base.path, ...segments), base.query, base.fragment);
  }
  with(change = {}) {
    return new Uri(
      change.scheme ?? this.scheme,
      change.authority ?? this.authority,
      change.path ?? this.path,
      change.query ?? this.query,
      change.fragment ?? this.fragment,
    );
  }
  toString() {
    if (this.scheme === "file") return `file://${this.authority}${encodePath(this.path)}`;
    return `${this.scheme}:${this.authority ? "//" + this.authority : ""}${encodePath(this.path)}${this.query ? "?" + this.query : ""}${this.fragment ? "#" + this.fragment : ""}`;
  }
  toJSON() {
    return { scheme: this.scheme, authority: this.authority, path: this.path, query: this.query, fragment: this.fragment, fsPath: this.fsPath };
  }
}

export class EventEmitter {
  #listeners = new Set();
  event = (listener, thisArgs, disposables) => {
    const l = thisArgs ? listener.bind(thisArgs) : listener;
    this.#listeners.add(l);
    const d = new Disposable(() => this.#listeners.delete(l));
    disposables?.push(d);
    return d;
  };
  // Arrow fields: extensions copy `fire` onto other objects and call it detached.
  fire = (data) => {
    for (const l of [...this.#listeners]) {
      try {
        l(data);
      } catch (e) {
        console.error(`[host] event listener threw: ${e?.stack ?? e}`);
      }
    }
  };
  dispose = () => {
    this.#listeners.clear();
  };
}

export const HOST_VERSION = "1.96.0";

export class RelativePattern {
  constructor(base, pattern) {
    this.baseUri = typeof base === "string" ? Uri.file(base) : (base.uri ?? base);
    this.base = this.baseUri.fsPath;
    this.pattern = pattern;
  }
}

export class NotebookCellOutputItem {
  constructor(data, mime) {
    this.data = data;
    this.mime = mime;
  }
  static error(value) {
    const payload = { name: value?.name ?? "Error", message: value?.message ?? "", stack: value?.stack };
    return new NotebookCellOutputItem(Buffer.from(JSON.stringify(payload)), "application/vnd.code.notebook.error");
  }
}

export const TerminalLocation = Object.freeze({
  Panel: 1,
  Editor: 2,
});

export const TerminalExitReason = Object.freeze({
  Unknown: 0,
  Shutdown: 1,
  Process: 2,
  User: 3,
  Extension: 4,
});

// Public top-level `vscode` exports we do not implement.
const UNSUPPORTED_TOP_LEVEL = [
  "authentication", "chat", "comments", "debug", "env", "extensions", "l10n", "languages", "lm",
  "notebooks", "scm", "tasks", "tests",
  "version", "CallHierarchyItem", "CancellationError", "CancellationTokenSource", "CodeAction",
  "CodeActionKind", "CodeLens", "Color", "ColorInformation", "ColorPresentation", "ColorThemeKind",
  "CommentMode", "CommentThreadCollapsibleState", "CompletionItem", "CompletionItemKind",
  "CompletionList", "ConfigurationTarget", "CustomExecution", "DataTransfer", "DataTransferItem",
  "DebugAdapterExecutable", "DebugAdapterInlineImplementation", "DebugAdapterNamedPipeServer",
  "DebugAdapterServer", "DecorationRangeBehavior", "Diagnostic", "DiagnosticRelatedInformation",
  "DiagnosticSeverity", "DiagnosticTag", "DocumentHighlight", "DocumentHighlightKind", "DocumentLink",
  "DocumentSymbol", "EndOfLine", "EvaluatableExpression", "EventEmitter", "ExtensionKind",
  "ExtensionMode", "ExternalUriOpenerPriority", "FileChangeType", "FileSystemError", "FileType",
  "FoldingRange", "FoldingRangeKind", "FunctionBreakpoint", "Hover", "InlayHint", "InlayHintKind",
  "InlineCompletionItem", "InlineCompletionList", "InlineCompletionTriggerKind",
  "InlineValueEvaluatableExpression", "InlineValueText", "InlineValueVariableLookup",
  "LanguageModelChatMessage", "LanguageModelChatMessageRole", "LanguageModelError",
  "LanguageModelTextPart", "LanguageModelToolCallPart", "LanguageModelToolResult",
  "LanguageModelToolResultPart", "LanguageStatusSeverity", "Location", "LocationLink", "LogLevel",
  "MarkdownString", "NotebookCellData", "NotebookCellKind", "NotebookCellOutput",
  "NotebookCellOutputItem", "NotebookCellStatusBarAlignment", "NotebookCellStatusBarItem",
  "NotebookControllerAffinity", "NotebookData", "NotebookEdit", "NotebookEditorRevealType",
  "NotebookRange", "OverviewRulerLane", "ParameterInformation", "Position", "ProcessExecution",
  "ProgressLocation", "QuickInputButtons", "QuickPickItemKind", "Range", "RelativePattern",
  "Selection", "SelectionRange", "SemanticTokens", "SemanticTokensBuilder", "SemanticTokensLegend",
  "ShellExecution", "SignatureHelp", "SignatureInformation", "SnippetString", "SnippetTextEdit",
  "SourceBreakpoint", "StatusBarAlignment", "SymbolInformation", "SymbolKind", "TabInputCustom",
  "TabInputNotebook", "TabInputNotebookDiff", "TabInputTerminal", "TabInputText", "TabInputTextDiff",
  "TabInputWebview", "Task", "TaskGroup", "TaskPanelKind", "TaskRevealKind", "TaskScope",
  "TerminalLink", "TerminalProfile", "TestMessage",
  "TestRunProfileKind", "TestRunRequest", "TestTag", "FileCoverage", "StatementCoverage", "BranchCoverage", "DeclarationCoverage", "TestCoverageCount", "TextEdit", "TextEditorCursorStyle",
  "TextEditorLineNumbersStyle", "TextEditorRevealType", "TextEditorSelectionChangeKind", "ThemeColor",
  "ThemeIcon", "TreeItem", "TreeItemCheckboxState", "TreeItemCollapsibleState", "TypeHierarchyItem",
  "UIKind", "ViewColumn", "WorkspaceEdit",
];

const LANGUAGE_PROVIDER_KINDS = [
  "CallHierarchy", "CodeActions", "CodeLens", "Color", "CompletionItem", "Declaration", "Definition", "DocumentDropEdit",
  "DocumentFormattingEdit", "DocumentHighlight", "DocumentLink", "DocumentPasteEdit", "DocumentRangeFormattingEdit",
  "DocumentRangeSemanticTokens", "DocumentSemanticTokens", "DocumentSymbol", "EvaluatableExpression", "FoldingRange",
  "Hover", "Implementation", "InlayHints", "InlineCompletionItem", "InlineValues", "LinkedEditingRange", "OnTypeFormattingEdit",
  "Reference", "Rename", "SelectionRange", "SignatureHelp", "TypeDefinition", "TypeHierarchy", "WorkspaceSymbol",
];

const LANGUAGE_BY_EXT = {
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact",
  ".ts": "typescript", ".tsx": "typescriptreact", ".json": "json", ".md": "markdown",
  ".rs": "rust", ".go": "go", ".dart": "dart", ".toml": "toml", ".yaml": "yaml", ".yml": "yaml",
};

export function createVscode({ workspaceFolders = [], notify, settings = {}, getExtensions = () => [] }) {
  const commandTable = new Map();
  const contextKeys = new Map();
  commandTable.set("setContext", (key, value) => {
    contextKeys.set(key, value);
    notify("context.set", { key, value: value ?? null });
  });
  const hub = createWebviewHub({ notify, Disposable, EventEmitter, Uri, workspaceFolders, openDocument: (uri) => vscode.workspace.openTextDocument(uri) });
  const uriHandlers = new Map(); // extension dir -> UriHandler
  const extensionDirs = new Set();
  const externalRequests = new Map();
  let externalSeq = 0;
  let statusSeq = 0;

  function openExternal(uri) {
    const value = uri instanceof Uri ? uri.toString() : String(uri ?? "");
    if (/[\u0000-\u0020\u007f]/.test(value)) return Promise.resolve(false);
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      return Promise.resolve(false);
    }
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const id = `external-${++externalSeq}`;
      const timer = setTimeout(() => {
        externalRequests.delete(id);
        resolve(false);
      }, 120_000);
      timer.unref?.();
      externalRequests.set(id, { resolve, timer });
      try {
        notify("env.openExternal", { id, url: value });
      } catch {
        clearTimeout(timer);
        externalRequests.delete(id);
        resolve(false);
      }
    });
  }

  function resolveExternal(id, approved) {
    const request = externalRequests.get(id);
    if (!request) return false;
    externalRequests.delete(id);
    clearTimeout(request.timer);
    request.resolve(approved === true);
    return true;
  }
  const emitters = {};
  const emitter = (name) => (emitters[name] ??= new EventEmitter());
  const providers = { fileSystem: new Map(), textDocumentContent: new Map(), language: [] };

  const state = { documents: new Map(), visibleEditors: [], activeEditor: undefined };

  // Quick picks and input boxes are drawn by the IDE; it answers with `quickInput.resolve`.
  const quickRequests = new Map();
  let quickSeq = 0;
  const QUICK_TIMEOUT_MS = 10 * 60 * 1000;
  const quickEntry = (i) =>
    typeof i === "string"
      ? { label: i, picked: false }
      : { label: String(i.label ?? ""), description: i.description === undefined ? undefined : String(i.description), detail: i.detail === undefined ? undefined : String(i.detail), picked: i.picked === true };

  function resolveQuick(id, result) {
    const answer = quickRequests.get(id);
    if (!answer) return false;
    quickRequests.delete(id);
    answer(result ?? null);
    return true;
  }

  function askQuick(payload) {
    return new Promise((resolve) => {
      const id = `quick-${++quickSeq}`;
      const timer = setTimeout(() => {
        quickRequests.delete(id);
        notify("quickInput.hide", { id });
        resolve(null);
      }, QUICK_TIMEOUT_MS);
      timer.unref?.();
      quickRequests.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      notify("quickInput.show", { id, ...payload });
    });
  }

  async function showQuickPick(items, options = {}) {
    const list = await items;
    const shown = (list ?? []).filter((i) => i?.kind !== -1);
    const answer = await askQuick({
      kind: "pick",
      title: options.title,
      placeholder: options.placeHolder,
      multi: options.canPickMany === true,
      items: shown.map(quickEntry),
    });
    const picked = answer?.selected?.map((i) => shown[i]).filter((i) => i !== undefined) ?? [];
    if (picked.length === 0) return undefined;
    return options.canPickMany ? picked : picked[0];
  }

  async function showInputBox(options = {}) {
    let error;
    for (;;) {
      const answer = await askQuick({
        kind: "input",
        title: options.title,
        prompt: options.prompt,
        placeholder: options.placeHolder,
        value: options.value ?? "",
        password: options.password === true,
        error,
      });
      if (answer?.value === undefined || answer.value === null) return undefined;
      const message = await options.validateInput?.(answer.value);
      const text = typeof message === "string" ? message : message?.message;
      if (!text) return answer.value;
      error = text;
    }
  }

  const makeQuickInput = (events, props, kind) => {
    const own = {};
    for (const name of events) own[name] = new EventEmitter();
    const id = `quick-${++quickSeq}`;
    let shownItems = [];
    let open = false;
    const close = () => {
      if (!open) return;
      open = false;
      quickRequests.delete(id);
      notify("quickInput.hide", { id });
    };
    const input = {
      title: undefined, step: undefined, totalSteps: undefined, enabled: true, busy: false, ignoreFocusOut: false, buttons: [],
      ...props,
      show() {
        open = true;
        shownItems = kind === "pick" ? input.items.filter((i) => i?.kind !== -1) : [];
        quickRequests.set(id, (answer) => {
          open = false;
          if (!answer) return own.onDidHide?.fire();
          if (kind === "pick") {
            const picked = (answer.selected ?? []).map((i) => shownItems[i]).filter((i) => i !== undefined);
            input.selectedItems = picked;
            input.activeItems = picked;
            own.onDidChangeSelection?.fire(picked);
          } else {
            input.value = answer.value ?? "";
            own.onDidChangeValue?.fire(input.value);
          }
          own.onDidAccept?.fire();
        });
        notify("quickInput.show", {
          id,
          kind,
          title: input.title,
          placeholder: input.placeholder,
          multi: kind === "pick" && input.canSelectMany === true,
          prompt: input.prompt,
          value: input.value,
          password: input.password === true,
          error: input.validationMessage,
          items: shownItems.map(quickEntry),
        });
      },
      hide() {
        close();
        own.onDidHide?.fire();
      },
      dispose() {
        close();
        for (const e of Object.values(own)) e.dispose();
      },
    };
    for (const name of events) input[name] = own[name].event;
    return input;
  };
  const colorOf = (c) => (c && typeof c === "object" && typeof c.id === "string" ? `theme:${c.id}` : typeof c === "string" ? c : undefined);
  const borderColorOf = (o) => colorOf(o.borderColor) ?? (typeof o.border === "string" ? o.border.trim().split(/\s+/).at(-1) : undefined);
  const textStyleOf = (o = {}) => ({
    color: colorOf(o.color),
    background: colorOf(o.backgroundColor),
    italic: o.fontStyle === "italic" || undefined,
    bold: o.fontWeight === "bold" || Number(o.fontWeight) >= 600 || undefined,
    underline: /underline/.test(o.textDecoration ?? "") || undefined,
    strike: /line-through/.test(o.textDecoration ?? "") || undefined,
    border: borderColorOf(o),
  });
  const attachmentOf = (o) => (o && typeof o.contentText === "string" ? { text: o.contentText, ...textStyleOf(o) } : undefined);
  const variantOf = (o = {}) => ({ ...o.light, ...o, ...o.dark });
  function decorationStyle(options) {
    const o = variantOf(options);
    return { ...textStyleOf(o), wholeLine: o.isWholeLine === true || undefined, before: attachmentOf(variantOf(o.before)), after: attachmentOf(variantOf(o.after)) };
  }
  const point = (p) => [p.line, p.character];
  function editBuilder(uri, edit) {
    return {
      replace: (where, text) => edit.replace(uri, where.start ? where : new types.Range(where, where), text),
      insert: (pos, text) => edit.insert(uri, pos, text),
      delete: (range) => edit.delete(uri, range),
      setEndOfLine() {},
    };
  }
  function makeEditor(doc) {
    const editor = {
      document: doc,
      selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      selections: [],
      visibleRanges: [],
      options: { tabSize: 4, insertSpaces: true },
      viewColumn: 1,
      setDecorations(type, ranges = []) {
        const typeStyle = type?.options ?? {};
        const own = variantOf(typeStyle);
        const out = [];
        for (const r of ranges) {
          const range = r?.range ?? r;
          if (!range?.start || !range?.end) continue;
          const entry = { s: point(range.start), e: point(range.end) };
          const render = variantOf(r.renderOptions);
          const after = attachmentOf({ ...variantOf(own.after), ...variantOf(render.after) });
          const before = attachmentOf({ ...variantOf(own.before), ...variantOf(render.before) });
          if (after) entry.after = after;
          if (before) entry.before = before;
          out.push(entry);
        }
        notify("editor.setDecorations", { uri: doc.uri.toString(), key: type?.key, style: decorationStyle(typeStyle), ranges: out });
      },
      async edit(callback) {
        const edit = new types.WorkspaceEdit();
        callback(editBuilder(doc.uri, edit));
        return workspace.applyEdit(edit);
      },
      revealRange() {},
      show() {},
      hide() {},
    };
    return editor;
  }
  let decorationSeq = 0;
  let termSeq = 0;
  const terminals = [];
  let activeTerminal = undefined;

  function syncOpenDocument({ uri, languageId, version, text }) {
    const parsed = typeof uri === "string" ? Uri.parse(uri) : uri;
    const key = parsed.toString();
    const doc = makeDocument({
      uri: parsed,
      languageId: languageId || LANGUAGE_BY_EXT[path.extname(parsed.fsPath).toLowerCase()] || "plaintext",
      version: version ?? 1,
      text,
    });
    state.documents.set(key, doc);
    state.activeEditor = makeEditor(doc);
    state.visibleEditors = [state.activeEditor];
    emitter("onDidOpenTextDocument").fire(doc);
    emitter("onDidChangeActiveTextEditor").fire(state.activeEditor);
    return { ok: true, languageId: doc.languageId };
  }

  function syncChangeDocument({ uri, version, text, contentChanges }) {
    const parsed = typeof uri === "string" ? Uri.parse(uri) : uri;
    const key = parsed.toString();
    let doc = state.documents.get(key);
    if (!doc) {
      return syncOpenDocument({ uri: parsed, version, text });
    }
    doc._update(text, version ?? doc.version + 1, true);
    emitter("onDidChangeTextDocument").fire({
      document: doc,
      contentChanges: contentChanges || [{ text }],
      reason: undefined,
    });
    return { ok: true };
  }

  function syncSaveDocument({ uri }) {
    const parsed = typeof uri === "string" ? Uri.parse(uri) : uri;
    const key = parsed.toString();
    const doc = state.documents.get(key);
    if (doc) {
      doc.isDirty = false;
      emitter("onDidSaveTextDocument").fire(doc);
    }
    return { ok: true };
  }

  function syncCloseDocument({ uri }) {
    const parsed = typeof uri === "string" ? Uri.parse(uri) : uri;
    const key = parsed.toString();
    const doc = state.documents.get(key);
    if (doc) {
      doc.isClosed = true;
      state.documents.delete(key);
      if (state.activeEditor?.document === doc) {
        state.activeEditor = undefined;
        state.visibleEditors = [];
        emitter("onDidChangeActiveTextEditor").fire(undefined);
      }
      emitter("onDidCloseTextDocument").fire(doc);
    }
    return { ok: true };
  }

  const config = new ConfigStore({
    settings,
    notify,
    onChange: (e) => emitter("onDidChangeConfiguration").fire(e),
  });

  const tabGroup = { tabs: [], isActive: true, viewColumn: 1, activeTab: undefined };
  const tabGroups = strict("vscode.window.tabGroups", {
    all: [tabGroup],
    activeTabGroup: tabGroup,
    onDidChangeTabs: emitter("tabGroups.onDidChangeTabs").event,
    onDidChangeTabGroups: emitter("tabGroups.onDidChangeTabGroups").event,
    // The host reports no tabs, so there is never one it could close.
    close: async () => false,
  });

  const register = (map, kind) => (scheme, provider) => {
    if (map.has(scheme)) throw new Error(`${kind} for scheme '${scheme}' already registered`);
    map.set(scheme, provider);
    return new Disposable(() => map.delete(scheme));
  };

  const BUILTIN_WORKBENCH_COMMANDS = new Set([
    "workbench.action.focusActiveEditorGroup",
    "workbench.action.newGroupRight",
    "workbench.action.newGroupBelow",
    "workbench.action.lockEditorGroup",
    "workbench.action.unlockEditorGroup",
    "workbench.action.closeActiveEditor",
    "workbench.action.keepEditor",
    "workbench.action.reopenClosedEditor",
    "workbench.action.reloadWindow",
    "workbench.action.openSettings",
  ]);

  const commands = strict("vscode.commands", {
    registerCommand(id, handler) {
      if (commandTable.has(id)) throw new Error(`command '${id}' already exists`);
      commandTable.set(id, handler);
      return new Disposable(() => commandTable.delete(id));
    },
    registerTextEditorCommand(id, handler, thisArg) {
      if (commandTable.has(id)) throw new Error(`command '${id}' already exists`);
      commandTable.set(id, (...args) => {
        const editor = state.activeEditor;
        if (!editor) return undefined;
        const edit = new types.WorkspaceEdit();
        const result = handler.call(thisArg, editor, editBuilder(editor.document.uri, edit), ...args);
        return Promise.resolve(result).then((value) => (edit.size ? workspace.applyEdit(edit).then(() => value) : value));
      });
      return new Disposable(() => commandTable.delete(id));
    },
    getCommands: async () => [...commandTable.keys(), ...BUILTIN_WORKBENCH_COMMANDS],
    async executeCommand(id, ...args) {
      const h = commandTable.get(id);
      if (h) return h(...args);
      if (typeof id === "string" && id.endsWith(".focus")) {
        const viewType = id.slice(0, -".focus".length);
        notify("webview.reveal", { viewType, preserveFocus: false });
        return undefined;
      }
      if (BUILTIN_WORKBENCH_COMMANDS.has(id) || (typeof id === "string" && BUILTIN_COMMAND_PREFIX.test(id))) {
        return undefined;
      }
      throw new Error(`command '${id}' not found`);
    },
  });

  const folders = workspaceFolders.map((p, index) => ({
    uri: Uri.file(p),
    name: p.split(/[\\/]/).filter(Boolean).pop(),
    index,
  }));

  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const within = (child, parent) => {
    const rel = path.relative(parent, child);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const folderOf = (fsPath) =>
    folders
      .filter((f) => within(fsPath, f.uri.fsPath) || same(fsPath, f.uri.fsPath))
      .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];

  async function walk(root, visit) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (IGNORED_SEGMENTS.has(e.name)) continue;
      const full = path.join(root, e.name);
      if (e.isDirectory()) {
        if ((await walk(full, visit)) === false) return false;
      } else if (visit(full) === false) return false;
    }
    return true;
  }

  const workspace = strict("vscode.workspace", {
    workspaceFolders: folders.length ? folders : undefined,
    get rootPath() {
      return workspaceFolders[0];
    },
    get name() {
      return folders[0]?.name;
    },
    isTrusted: true,
    workspaceFile: undefined,
    getWorkspaceFolder(uri) {
      return uri && uri.fsPath ? folderOf(uri.fsPath) : undefined;
    },
    asRelativePath(pathOrUri, includeWorkspaceFolder) {
      const p = typeof pathOrUri === "string" ? pathOrUri : pathOrUri.fsPath;
      const folder = folderOf(p);
      if (!folder) return p;
      const rel = path.relative(folder.uri.fsPath, p).replace(/\\/g, "/");
      const withName = includeWorkspaceFolder ?? folders.length > 1;
      return withName ? `${folder.name}/${rel}` : rel;
    },
    async findFiles(include, exclude, maxResults = 10000) {
      const roots = typeof include === "string" ? folders.map((f) => f.uri.fsPath) : [include.base];
      const pattern = typeof include === "string" ? include : include.pattern;
      const wanted = globToRegExp(pattern);
      const skipped = typeof exclude === "string" ? globToRegExp(exclude) : undefined;
      const found = [];
      for (const root of roots) {
        const keepGoing = await walk(root, (full) => {
          const rel = path.relative(root, full).replace(/\\/g, "/");
          if (!wanted.test(rel) || skipped?.test(rel)) return true;
          found.push(Uri.file(full));
          return found.length < maxResults;
        });
        if (!keepGoing) break;
      }
      return found;
    },
    getConfiguration: (section) => config.section(section),
    onDidChangeConfiguration: emitter("onDidChangeConfiguration").event,
    onDidChangeWorkspaceFolders: emitter("onDidChangeWorkspaceFolders").event,
    onDidChangeTextDocument: emitter("onDidChangeTextDocument").event,
    onDidOpenTextDocument: emitter("onDidOpenTextDocument").event,
    onDidCloseTextDocument: emitter("onDidCloseTextDocument").event,
    onDidSaveTextDocument: emitter("onDidSaveTextDocument").event,
    onWillSaveTextDocument: emitter("onWillSaveTextDocument").event,
    onDidGrantWorkspaceTrust: emitter("onDidGrantWorkspaceTrust").event,
    onDidCreateFiles: emitter("onDidCreateFiles").event,
    onDidDeleteFiles: emitter("onDidDeleteFiles").event,
    onDidRenameFiles: emitter("onDidRenameFiles").event,
    createFileSystemWatcher(glob, ignoreCreate = false, ignoreChange = false, ignoreDelete = false) {
      const pattern = typeof glob === "string" ? glob : glob.pattern;
      const roots = typeof glob === "string" ? workspaceFolders : [glob.base];
      const re = globToRegExp(pattern);
      const created = new EventEmitter();
      const changed = new EventEmitter();
      const deleted = new EventEmitter();
      const watchers = [];
      for (const root of roots) {
        try {
          watchers.push(
            fsWatch(root, { recursive: true }, (event, filename) => {
              if (!filename) return;
              const rel = String(filename).replace(/\\/g, "/");
              if (rel.split("/").some((s) => IGNORED_SEGMENTS.has(s)) || !re.test(rel)) return;
              const uri = Uri.file(path.join(root, rel));
              if (event === "rename") {
                if (existsSync(uri.fsPath)) {
                  if (!ignoreCreate) created.fire(uri);
                } else if (!ignoreDelete) deleted.fire(uri);
              } else if (!ignoreChange) changed.fire(uri);
            }),
          );
        } catch (e) {
          console.error(`[host] file watcher failed for ${root}: ${e?.message ?? e}`);
        }
      }
      return {
        ignoreCreateEvents: ignoreCreate,
        ignoreChangeEvents: ignoreChange,
        ignoreDeleteEvents: ignoreDelete,
        onDidCreate: created.event,
        onDidChange: changed.event,
        onDidDelete: deleted.event,
        dispose() {
          for (const w of watchers) w.close();
          created.dispose();
          changed.dispose();
          deleted.dispose();
        },
      };
    },
    registerFileSystemProvider: register(providers.fileSystem, "FileSystemProvider"),
    registerTextDocumentContentProvider: register(providers.textDocumentContent, "TextDocumentContentProvider"),
    get textDocuments() {
      return [...state.documents.values()];
    },
    async applyEdit(edit) {
      const files = [];
      for (const [uri, edits] of edit.entries()) {
        if (uri.scheme !== "file") return false;
        const doc = state.documents.get(uri.toString()) ?? (await workspace.openTextDocument(uri));
        const list = edits.filter((e) => e.range);
        const spans = list.map((e) => ({ from: doc.offsetAt(e.range.start), to: doc.offsetAt(e.range.end), text: e.newText ?? "" }));
        let next = doc.getText();
        for (const s of [...spans].sort((a, b) => b.from - a.from || b.to - a.to)) next = next.slice(0, s.from) + s.text + next.slice(s.to);
        doc._update(next, doc.version + 1, true);
        files.push({
          uri: uri.toString(),
          path: uri.fsPath,
          edits: list.map((e) => ({
            range: { start: { line: e.range.start.line, character: e.range.start.character }, end: { line: e.range.end.line, character: e.range.end.character } },
            newText: e.newText ?? "",
          })),
        });
      }
      if (files.length) notify("workspace.applyEdit", { files });
      return true;
    },
    async openTextDocument(arg) {
      const uri = typeof arg === "string" ? (arg.startsWith("file:") ? Uri.parse(arg) : Uri.file(arg)) : arg;
      if (!uri || typeof uri !== "object" || uri.scheme !== "file") {
        throw new UnsupportedCapability("vscode.workspace.openTextDocument(non-file or content)");
      }
      const key = uri.toString();
      if (state.documents.has(key)) {
        return state.documents.get(key);
      }
      const text = await fs.readFile(uri.fsPath, "utf8");
      const doc = makeDocument({
        uri,
        languageId: LANGUAGE_BY_EXT[path.extname(uri.fsPath).toLowerCase()] ?? "plaintext",
        version: (state.documents.get(key)?.version ?? 0) + 1,
        text,
      });
      if (!state.documents.has(key)) emitter("onDidOpenTextDocument").fire(doc);
      state.documents.set(key, doc);
      return doc;
    },
    fs: strict("vscode.workspace.fs", {
      async readFile(uri) {
        return new Uint8Array(await fs.readFile(uri.fsPath));
      },
      async writeFile(uri, content) {
        await fs.writeFile(uri.fsPath, content);
      },
      async stat(uri) {
        const s = await fs.stat(uri.fsPath);
        return { type: s.isDirectory() ? 2 : 1, size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs };
      },
      async readDirectory(uri) {
        const entries = await fs.readdir(uri.fsPath, { withFileTypes: true });
        return entries.map((e) => [e.name, e.isDirectory() ? 2 : e.isSymbolicLink() ? 64 : 1]);
      },
      async createDirectory(uri) {
        await fs.mkdir(uri.fsPath, { recursive: true });
      },
      async delete(uri, options = {}) {
        await fs.rm(uri.fsPath, { recursive: options.recursive === true, force: false });
      },
      async rename(source, target, options = {}) {
        if (!options.overwrite && existsSync(target.fsPath)) throw types.FileSystemError.FileExists(target);
        await fs.rename(source.fsPath, target.fsPath);
      },
      async copy(source, target, options = {}) {
        if (!options.overwrite && existsSync(target.fsPath)) throw types.FileSystemError.FileExists(target);
        await fs.cp(source.fsPath, target.fsPath, { recursive: true, force: options.overwrite === true });
      },
    }),
  });

  const window = strict("vscode.window", {
    tabGroups,
    get terminals() {
      return [...terminals];
    },
    get activeTerminal() {
      return activeTerminal;
    },
    onDidChangeActiveTerminal: emitter("window.onDidChangeActiveTerminal").event,
    onDidOpenTerminal: emitter("window.onDidOpenTerminal").event,
    onDidCloseTerminal: emitter("window.onDidCloseTerminal").event,
    onDidChangeTerminalState: emitter("window.onDidChangeTerminalState").event,
    createTerminal(nameOrOptions, shellPath, shellArgs) {
      const options =
        typeof nameOrOptions === "string"
          ? { name: nameOrOptions, shellPath, shellArgs }
          : (nameOrOptions ?? {});
      const id = `term-${++termSeq}`;
      const name = options.name || "Terminal";
      const cwd =
        options.cwd instanceof Uri
          ? options.cwd.fsPath
          : options.cwd
            ? String(options.cwd)
            : undefined;
      const args =
        typeof options.shellArgs === "string"
          ? [options.shellArgs]
          : options.shellArgs;
      notify("terminal.create", {
        id,
        name,
        shellPath: options.shellPath,
        shellArgs: args,
        cwd,
        env: options.env,
        hideFromUser: Boolean(options.hideFromUser),
      });

      let isDisposed = false;
      let isInteractedWith = false;
      let exitStatus = undefined;
      const term = {
        name,
        processId: Promise.resolve(process.pid),
        creationOptions: Object.freeze({ ...options }),
        get exitStatus() {
          return exitStatus;
        },
        get state() {
          return { isInteractedWith };
        },
        sendText(text, addNewLine = true) {
          if (isDisposed) return;
          isInteractedWith = true;
          notify("terminal.sendText", {
            id,
            text: String(text),
            addNewLine: Boolean(addNewLine),
          });
        },
        show(preserveFocus = false) {
          if (isDisposed) return;
          activeTerminal = term;
          emitter("window.onDidChangeActiveTerminal").fire(term);
          notify("terminal.show", { id, preserveFocus: Boolean(preserveFocus) });
        },
        hide() {
          if (isDisposed) return;
          notify("terminal.hide", { id });
        },
        dispose() {
          if (isDisposed) return;
          isDisposed = true;
          const idx = terminals.indexOf(term);
          if (idx !== -1) terminals.splice(idx, 1);
          if (activeTerminal === term) {
            activeTerminal = terminals[terminals.length - 1];
            emitter("window.onDidChangeActiveTerminal").fire(activeTerminal);
          }
          emitter("window.onDidCloseTerminal").fire(term);
          notify("terminal.dispose", { id });
        },
      };

      if (!options.hideFromUser) {
        terminals.push(term);
        activeTerminal = term;
        emitter("window.onDidOpenTerminal").fire(term);
        emitter("window.onDidChangeActiveTerminal").fire(term);
      }
      return term;
    },
    get activeTextEditor() {
      return state.activeEditor;
    },
    get visibleTextEditors() {
      return state.visibleEditors;
    },
    onDidChangeActiveTextEditor: emitter("onDidChangeActiveTextEditor").event,
    onDidChangeVisibleTextEditors: emitter("onDidChangeVisibleTextEditors").event,
    onDidChangeTextEditorSelection: emitter("onDidChangeTextEditorSelection").event,
    showInformationMessage(message) {
      notify("window.showInformationMessage", { message: String(message) });
      return Promise.resolve(undefined);
    },
    createTextEditorDecorationType(options) {
      const key = `decoration-${++decorationSeq}`;
      return { key, options, dispose: () => notify("editor.clearDecorations", { key }) };
    },
    async withProgress(options, task) {
      const source = new (makeCancellation(EventEmitter))();
      try {
        return await task({ report() {} }, source.token);
      } finally {
        source.dispose();
      }
    },
    showQuickPick,
    showInputBox,
    createQuickPick: () => makeQuickInput(["onDidChangeValue", "onDidAccept", "onDidChangeActive", "onDidChangeSelection", "onDidHide", "onDidTriggerButton", "onDidTriggerItemButton"], {
      items: [], activeItems: [], selectedItems: [], value: "", placeholder: undefined, canSelectMany: false, matchOnDescription: false, matchOnDetail: false,
    }, "pick"),
    createInputBox: () => makeQuickInput(["onDidChangeValue", "onDidAccept", "onDidHide", "onDidTriggerButton"], { value: "", placeholder: undefined, prompt: undefined, password: false, validationMessage: undefined }, "input"),
    state: { focused: true, active: true },
    onDidChangeWindowState: emitter("window.onDidChangeWindowState").event,
    onDidChangeTextEditorVisibleRanges: emitter("window.onDidChangeTextEditorVisibleRanges").event,
    showErrorMessage(message) {
      notify("window.showErrorMessage", { message: String(message) });
      return Promise.resolve(undefined);
    },
    showWarningMessage(message) {
      notify("window.showWarningMessage", { message: String(message) });
      return Promise.resolve(undefined);
    },
    createStatusBarItem(a, b, c) {
      const named = typeof a === "string";
      const id = named ? a : `statusbar-${++statusSeq}`;
      const alignment = (named ? b : a) ?? 1;
      const priority = named ? c : b;
      let visible = false;
      const item = { id, alignment, priority, text: "", tooltip: undefined, command: undefined, name: undefined, color: undefined, backgroundColor: undefined };
      const push = () =>
        notify("window.statusBarItem", {
          id,
          visible,
          alignment,
          priority: priority ?? null,
          text: String(item.text ?? ""),
          tooltip: item.tooltip === undefined ? null : String(item.tooltip?.value ?? item.tooltip),
          command: typeof item.command === "string" ? item.command : (item.command?.command ?? null),
          arguments: typeof item.command === "object" && item.command ? (item.command.arguments ?? []) : [],
          name: item.name ?? null,
        });
      return new Proxy(item, {
        set(target, prop, value) {
          target[prop] = value;
          if (visible) push();
          return true;
        },
        get(target, prop) {
          if (prop === "show") return () => ((visible = true), push());
          if (prop === "hide") return () => ((visible = false), push());
          if (prop === "dispose") return () => notify("window.statusBarItem.dispose", { id });
          return target[prop];
        },
      });
    },
    createOutputChannel(name, options) {
      const line = (text) => notify("window.outputChannel.appendLine", { name, line: String(text) });
      const channel = {
        name,
        append: (text) => notify("window.outputChannel.append", { name, text: String(text) }),
        appendLine: line,
        replace: (text) => notify("window.outputChannel.replace", { name, text: String(text) }),
        clear: () => notify("window.outputChannel.clear", { name }),
        show() {},
        hide() {},
        dispose() {},
      };
      if (options && typeof options === "object" && options.log) {
        const level = (tag) => (message, ...args) => line(`[${tag}] ${[message, ...args].map(String).join(" ")}`);
        Object.assign(channel, {
          logLevel: 2, // Info
          onDidChangeLogLevel: new EventEmitter().event,
          trace: level("trace"),
          debug: level("debug"),
          info: level("info"),
          warn: level("warn"),
          error: level("error"),
        });
      }
      return channel;
    },
    activeColorTheme: { kind: 2 },
    onDidChangeActiveColorTheme: emitter("window.onDidChangeActiveColorTheme").event,
    registerTreeDataProvider: () => new Disposable(),
    createTreeView: () => ({
      onDidChangeExpansionState: new EventEmitter().event,
      onDidChangeSelection: new EventEmitter().event,
      onDidChangeVisibility: new EventEmitter().event,
      onDidCollapseElement: new EventEmitter().event,
      onDidChangeCheckboxState: new EventEmitter().event,
      onDidExpandElement: new EventEmitter().event,
      selection: [],
      visible: false,
      message: undefined,
      title: undefined,
      description: undefined,
      badge: undefined,
      reveal: async () => {},
      dispose() {},
    }),
    registerTerminalLinkProvider: () => new Disposable(),
    onDidChangeActiveNotebookEditor: new EventEmitter().event,
    onDidStartTerminalShellExecution: new EventEmitter().event,
    onDidWriteTerminalData: new EventEmitter().event,
  });

  const env = strict("vscode.env", {
    openExternal,
    appName: "Nanti",
    appHost: "desktop",
    appRoot: path.join(path.dirname(fileURLToPath(import.meta.url)), "app-root"),
    language: "en",
    uriScheme: "nanti",
    uiKind: 1,
    remoteName: undefined,
    shell: process.env.ComSpec ?? process.env.SHELL ?? "",
    onDidChangeShell: new EventEmitter().event,
    machineId: crypto.createHash("sha256").update(os.hostname()).digest("hex"),
    sessionId: crypto.randomUUID(),
    isTelemetryEnabled: false,
    isNewAppInstall: false,
    createTelemetryLogger() {
      const changed = new EventEmitter();
      return {
        isUsageEnabled: false,
        isErrorsEnabled: false,
        onDidChangeEnableStates: changed.event,
        logUsage() {},
        logError() {},
        dispose() {},
      };
    },
    onDidChangeTelemetryEnabled: new EventEmitter().event,
  });

  const toApiExtension = (e) => ({
    id: e.id,
    extensionPath: e.dir,
    extensionUri: Uri.file(e.dir),
    isActive: e.state === "activated",
    packageJSON: e.manifest,
    exports: e.exports,
    extensionKind: 1,
    activate: async () => e.exports,
  });
  const extensions = strict("vscode.extensions", {
    getExtension: (id) => {
      const e = getExtensions().find((x) => x.id.toLowerCase() === String(id).toLowerCase());
      return e ? toApiExtension(e) : undefined;
    },
    get all() {
      return getExtensions().map(toApiExtension);
    },
    onDidChange: emitter("extensions.onDidChange").event,
  });

  const diagnosticCollections = new Set();
  let diagnosticSeq = 0;
  // Language features are registered and remembered, but the IDE does not ask these providers for anything yet.
  const languages = {
    getLanguages: async () => [...new Set(Object.values(LANGUAGE_BY_EXT))],
    onDidChangeDiagnostics: emitter("languages.onDidChangeDiagnostics").event,
    getDiagnostics(uri) {
      const merged = new Map();
      for (const c of diagnosticCollections) {
        for (const [u, list] of c) {
          if (uri && u.toString() !== uri.toString()) continue;
          merged.set(u.toString(), { uri: u, list: [...(merged.get(u.toString())?.list ?? []), ...list] });
        }
      }
      if (uri) return merged.get(uri.toString())?.list ?? [];
      return [...merged.values()].map((e) => [e.uri, e.list]);
    },
    setLanguageConfiguration: () => new Disposable(),
    createLanguageStatusItem: (id, selector) => ({
      id,
      selector,
      name: undefined,
      text: "",
      detail: undefined,
      severity: 0,
      command: undefined,
      accessibilityInformation: undefined,
      busy: false,
      dispose() {},
    }),
    createDiagnosticCollection(name) {
      const store = new Map();
      const owner = `${name ?? "diagnostics"}-${++diagnosticSeq}`;
      const send = (uri, list) => {
        notify("diagnostics.set", {
          owner,
          uri: uri.toString(),
          items: (list ?? []).filter((d) => d?.range?.start && d?.range?.end).map((d) => ({
            s: [d.range.start.line, d.range.start.character],
            e: [d.range.end.line, d.range.end.character],
            message: String(d.message ?? ""),
            severity: typeof d.severity === "number" ? d.severity : 0,
            source: d.source === undefined ? undefined : String(d.source),
            code: d.code === undefined ? undefined : String(typeof d.code === "object" ? d.code?.value : d.code),
          })),
        });
        emitter("languages.onDidChangeDiagnostics").fire({ uris: [uri] });
      };
      const collection = {
        name,
        set(target, diagnostics) {
          const entries = Array.isArray(target) ? target : [[target, diagnostics]];
          for (const [uri, list] of entries) {
            if (list === undefined) {
              store.delete(uri.toString());
              send(uri, []);
            } else {
              store.set(uri.toString(), { uri, list });
              send(uri, list);
            }
          }
        },
        get: (uri) => store.get(uri.toString())?.list,
        has: (uri) => store.has(uri.toString()),
        delete(uri) {
          if (store.delete(uri.toString())) send(uri, []);
        },
        clear() {
          const uris = [...store.values()].map((e) => e.uri);
          store.clear();
          notify("diagnostics.clear", { owner });
          if (uris.length) emitter("languages.onDidChangeDiagnostics").fire({ uris });
        },
        forEach(callback, thisArg) {
          for (const { uri, list } of store.values()) callback.call(thisArg, uri, list, collection);
        },
        dispose() {
          collection.clear();
          diagnosticCollections.delete(collection);
        },
        [Symbol.iterator]: function* () {
          for (const { uri, list } of store.values()) yield [uri, list];
        },
      };
      diagnosticCollections.add(collection);
      return collection;
    },
  };
  for (const kind of LANGUAGE_PROVIDER_KINDS) {
    languages[`register${kind}Provider`] = (selector, provider, ...triggerCharacters) => {
      const entry = { kind, selector, provider, triggerCharacters: triggerCharacters.flat() };
      providers.language.push(entry);
      return new Disposable(() => providers.language.splice(providers.language.indexOf(entry) >>> 0, 1));
    };
  }
  const l10n = {
    t(message, ...rest) {
      const text = typeof message === "string" ? message : message.message;
      const args = typeof message === "string" ? (rest.length === 1 && typeof rest[0] === "object" ? rest[0] : rest) : message.args ?? [];
      return text.replace(/\{([^{}]+)\}/g, (whole, key) => (args[key] === undefined ? whole : String(args[key])));
    },
    bundle: undefined,
    uri: undefined,
  };

  const extra = createExtraNamespaces({ Disposable, EventEmitter });
  for (const [target, members] of [[window, extra.window], [workspace, extra.workspace]]) {
    for (const [k, v] of Object.entries(members)) if (!(k in target)) target[k] = v;
  }

  const impl = {
    ...Object.fromEntries(Object.entries(extra.namespaces).map(([name, ns]) => [name, strict(`vscode.${name}`, ns)])),
    Disposable,
    languages,
    l10n,
    extensions,
    Uri,
    EventEmitter,
    ExtensionMode: EXTENSION_MODE,
    ConfigurationTarget: CONFIGURATION_TARGET,
    StatusBarAlignment: Object.freeze({ Left: 1, Right: 2 }),
    TerminalLocation,
    TerminalExitReason,
    RelativePattern,
    ...types,
    CancellationTokenSource: makeCancellation(EventEmitter),
    version: HOST_VERSION,
    NotebookCellOutputItem,
    commands,
    workspace,
    window,
    env,
  };
  for (const name of UNSUPPORTED_TOP_LEVEL) {
    if (name in impl) continue;
    Object.defineProperty(impl, name, {
      enumerable: true,
      configurable: true,
      get: () => unsupported(`vscode.${name}`),
    });
  }
  Object.assign(window, hub.forOwner(null));
  const vscode = strict("vscode", impl);
  const languageFeatures = createLanguageFeatures({
    providers,
    documents: state.documents,
    Position: types.Position,
    CancellationTokenSource: impl.CancellationTokenSource,
    types,
    Uri,
    globToRegExp,
  });
  languages.match = languageFeatures.match;

  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const facades = new Map();
  function forFile(filename) {
    if (!filename) return vscode;
    const f = norm(filename);
    const dir = [...extensionDirs].find((d) => f.startsWith(norm(d) + path.sep));
    if (!dir) return vscode;
    if (!facades.has(dir)) {
      const owned = {
        ...hub.forOwner(dir),
        registerUriHandler(handler) {
          if (uriHandlers.has(dir)) throw new Error("a URI handler is already registered for this extension");
          uriHandlers.set(dir, handler);
          return new Disposable(() => uriHandlers.delete(dir));
        },
      };
      const win = new Proxy(window, {
        get: (t, p, r) => (p in owned ? owned[p] : Reflect.get(t, p, r)),
        has: (t, p) => p in owned || p in t,
      });
      facades.set(dir, new Proxy(vscode, { get: (t, p, r) => (p === "window" ? win : Reflect.get(t, p, r)) }));
    }
    return facades.get(dir);
  }

  return {
    vscode,
    forFile,
    languageFeatures,
    providerSummary: () => providers.language.map((p) => ({ kind: p.kind, selector: p.selector })),
    registerExtensionDir: (dir) => extensionDirs.add(path.resolve(dir)),
    commandTable,
    config,
    providers,
    hub,
    uriHandlers,
    contextKeys,
    resolveExternal,
    resolveQuick,
    syncOpenDocument,
    syncChangeDocument,
    syncSaveDocument,
    syncCloseDocument,
  };
}
