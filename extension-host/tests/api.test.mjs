import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createVscode } from "../src/vscode-api.mjs";

test("TextDocument: ranges, lines, offsets, words; an edit keeps the same object (VH-04)", async () => {
  const api = createVscode({ notify() {} });
  const uri = "file:///C:/w/a.ts";
  api.syncOpenDocument({ uri, languageId: "typescript", version: 1, text: "let foo = 1;\r\nbar(foo)\n" });
  const doc = await api.vscode.workspace.openTextDocument(uri);
  const { Position, Range } = api.vscode;
  assert.equal(doc.lineCount, 3);
  assert.equal(doc.eol, 2);
  assert.equal(doc.lineAt(0).text, "let foo = 1;");
  assert.equal(doc.lineAt(1).text, "bar(foo)");
  assert.equal(doc.lineAt(2).text, "");
  assert.equal(doc.lineAt(1).firstNonWhitespaceCharacterIndex, 0);
  assert.throws(() => doc.lineAt(9), /Illegal value/);
  assert.equal(doc.offsetAt(new Position(1, 4)), 18);
  assert.deepEqual(doc.positionAt(18), new Position(1, 4));
  assert.equal(doc.getText(new Range(0, 4, 1, 3)), "foo = 1;\r\nbar");
  assert.deepEqual(doc.validatePosition(new Position(99, 99)), new Position(2, 0));
  assert.deepEqual(doc.getWordRangeAtPosition(new Position(0, 5)), new Range(0, 4, 0, 7));
  assert.equal(doc.getWordRangeAtPosition(new Position(0, 9)), undefined);
  assert.deepEqual(doc.getWordRangeAtPosition(new Position(1, 5), /\w+/), new Range(1, 4, 1, 7));

  api.syncChangeDocument({ uri, version: 2, text: "x\ny\nz" });
  assert.equal(doc.lineCount, 3);
  assert.equal(doc.getText(new Range(1, 0, 2, 1)), "y\nz");
  assert.equal(doc.version, 2);
  assert.equal(doc.isDirty, true);
});

test("value types: Position and Range order, Selection, TextEdit, Diagnostic, enums, cancellation", () => {
  const { vscode: v } = createVscode({ notify() {} });
  const a = new v.Position(1, 2);
  assert.ok(a.isBefore(new v.Position(1, 3)) && a.isAfter(new v.Position(0, 9)) && a.isEqual(new v.Position(1, 2)));
  assert.deepEqual(a.translate(1, -1), new v.Position(2, 1));
  assert.throws(() => new v.Position(-1, 0), /non-negative/);
  const r = new v.Range(new v.Position(3, 0), new v.Position(1, 0));
  assert.deepEqual(r.start, new v.Position(1, 0), "a reversed range is put in order");
  assert.ok(r.contains(new v.Position(2, 4)) && !r.contains(new v.Position(4, 0)));
  assert.deepEqual(r.intersection(new v.Range(2, 0, 9, 0)), new v.Range(2, 0, 3, 0));
  assert.equal(r.intersection(new v.Range(8, 0, 9, 0)), undefined);
  const sel = new v.Selection(new v.Position(2, 0), new v.Position(1, 0));
  assert.ok(sel.isReversed && sel.start.line === 1);
  assert.equal(v.TextEdit.replace(r, "x").newText, "x");
  assert.equal(v.TextEdit.delete(r).newText, "");
  assert.equal(new v.Diagnostic(r, "bad").severity, v.DiagnosticSeverity.Error);
  assert.equal(v.DiagnosticSeverity[1], "Warning");
  assert.equal(v.EndOfLine.CRLF, 2);
  assert.equal(new v.MarkdownString("a").appendMarkdown("**b**").value, "a**b**");
  assert.equal(v.ThemeIcon.File.id, "file");
  assert.equal(v.FileSystemError.FileNotFound("x").code, "FileNotFound");
  const src = new v.CancellationTokenSource();
  let fired = 0;
  src.token.onCancellationRequested(() => fired++);
  src.cancel();
  src.cancel();
  assert.equal(src.token.isCancellationRequested, true);
  assert.equal(fired, 1);
});

test("workspace: getWorkspaceFolder, asRelativePath, findFiles and fs helpers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nanti-ws-"));
  fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "a");
  fs.writeFileSync(path.join(dir, "src", "deep", "b.ts"), "b");
  fs.writeFileSync(path.join(dir, "src", "c.js"), "c");
  fs.writeFileSync(path.join(dir, "node_modules", "x", "d.ts"), "d");
  const { vscode: v } = createVscode({ notify() {}, workspaceFolders: [dir] });
  const ws = v.workspace;
  const inside = v.Uri.file(path.join(dir, "src", "a.ts"));
  assert.equal(ws.getWorkspaceFolder(inside).uri.fsPath, dir);
  assert.equal(ws.getWorkspaceFolder(v.Uri.file(path.join(os.tmpdir(), "elsewhere.txt"))), undefined);
  assert.equal(ws.asRelativePath(inside), "src/a.ts");
  assert.equal(ws.asRelativePath(inside, true), `${path.basename(dir)}/src/a.ts`);
  assert.equal(ws.rootPath, dir);

  const names = async (include, exclude) =>
    (await ws.findFiles(include, exclude)).map((u) => path.relative(dir, u.fsPath).replace(/\\/g, "/")).sort();
  assert.deepEqual(await names("**/*.ts"), ["src/a.ts", "src/deep/b.ts"], "node_modules is skipped");
  assert.deepEqual(await names("**/*.ts", "**/deep/**"), ["src/a.ts"]);
  assert.deepEqual(await names(new v.RelativePattern(path.join(dir, "src"), "*.js")), ["src/c.js"]);
  assert.equal((await ws.findFiles("**/*.ts", undefined, 1)).length, 1);

  await ws.fs.createDirectory(v.Uri.file(path.join(dir, "made", "x")));
  assert.deepEqual(await ws.fs.readDirectory(v.Uri.file(path.join(dir, "made"))), [["x", 2]]);
  await ws.fs.rename(inside, v.Uri.file(path.join(dir, "src", "z.ts")));
  await assert.rejects(
    ws.fs.rename(v.Uri.file(path.join(dir, "src", "z.ts")), v.Uri.file(path.join(dir, "src", "c.js"))),
    /FileExists/,
  );
  await ws.fs.copy(v.Uri.file(path.join(dir, "src", "z.ts")), v.Uri.file(path.join(dir, "copy.ts")));
  assert.equal(fs.readFileSync(path.join(dir, "copy.ts"), "utf8"), "a");
  await ws.fs.delete(v.Uri.file(path.join(dir, "made")), { recursive: true });
  assert.equal(fs.existsSync(path.join(dir, "made")), false);
  fs.rmSync(dir, { recursive: true });
});

test("appRoot carries a node-pty stand-in that runs a command and reports output and exit", async () => {
  const api = createVscode({ notify() {} });
  const { createRequire } = await import("node:module");
  const pty = createRequire(import.meta.url)(path.join(api.vscode.env.appRoot, "node_modules.asar", "node-pty"));
  const term = pty.spawn(process.execPath, ["-e", "process.stdin.once('data',d=>{console.log('got '+d);process.exit(0)})"], {});
  let out = "";
  term.onData((t) => (out += t));
  const exit = new Promise((resolve) => term.onExit(resolve));
  term.write("hello\n");
  const done = await exit;
  assert.equal(done.exitCode, 0);
  assert.match(out, /got hello/);
});

test("language providers are accepted and remembered, decorations and progress run, l10n formats", async () => {
  const api = createVscode({ notify() {} });
  const { languages, window, l10n, Disposable, CodeActionKind, CompletionItem, CompletionItemKind } = api.vscode;
  const d = languages.registerHoverProvider({ language: "go" }, { provideHover() {} });
  assert.equal(api.providers.language.length, 1);
  d.dispose();
  assert.equal(api.providers.language.length, 0);
  let hits = 0;
  Disposable.from({ dispose: () => hits++ }, { dispose: () => hits++ }).dispose();
  assert.equal(hits, 2);
  assert.equal(window.createTextEditorDecorationType({ color: "red" }).options.color, "red");
  assert.equal(await window.withProgress({ location: 15 }, async (p, token) => (p.report({}), token.isCancellationRequested)), false);
  assert.equal(l10n.t("{0} of {1}", 1, 2), "1 of 2");
  assert.equal(CodeActionKind.RefactorExtract.value, "refactor.extract");
  assert.ok(CodeActionKind.Refactor.contains(CodeActionKind.RefactorExtract));
  assert.equal(new CompletionItem("x", CompletionItemKind.Snippet).kind, 14);
  const diag = languages.createDiagnosticCollection("t");
  const uri = api.vscode.Uri.file("C:/a.ts");
  diag.set(uri, [1]);
  assert.deepEqual(diag.get(uri), [1]);
  diag.delete(uri);
  assert.equal(diag.has(uri), false);
});

test("quick pick and input box objects exist, tabGroups.close closes nothing", async () => {
  const api = createVscode({ notify() {} });
  const pick = api.vscode.window.createQuickPick();
  let hidden = 0;
  pick.onDidHide(() => hidden++);
  pick.show();
  pick.hide();
  assert.equal(hidden, 1);
  assert.deepEqual(pick.items, []);
  pick.dispose();
  assert.equal(api.vscode.window.createInputBox().password, false);
  assert.equal(await api.vscode.window.tabGroups.close({}), false);
});

test("showQuickPick asks the IDE and returns the item picked", async () => {
  const notes = [];
  const api = createVscode({ notify: (method, params) => notes.push({ method, params }) });
  const device = { label: "Pixel 8", description: "emulator" };
  const result = api.vscode.window.showQuickPick(["a", device, { label: "sep", kind: -1 }], { placeHolder: "Pick" });
  await new Promise((r) => setImmediate(r));
  const ask = notes.find((n) => n.method === "quickInput.show").params;
  assert.equal(ask.kind, "pick");
  assert.equal(ask.placeholder, "Pick");
  assert.deepEqual(ask.items.map((i) => i.label), ["a", "Pixel 8"]);
  assert.equal(api.resolveQuick(ask.id, { selected: [1] }), true);
  assert.equal(await result, device);
  assert.equal(api.resolveQuick(ask.id, null), false);
});

test("a dismissed quick pick returns undefined and many picks return an array", async () => {
  const notes = [];
  const api = createVscode({ notify: (method, params) => notes.push({ method, params }) });
  const ids = () => notes.filter((n) => n.method === "quickInput.show").map((n) => n.params.id);
  const none = api.vscode.window.showQuickPick(["a"]);
  await new Promise((r) => setImmediate(r));
  api.resolveQuick(ids()[0], null);
  assert.equal(await none, undefined);
  const many = api.vscode.window.showQuickPick(["a", { label: "b", picked: true }], { canPickMany: true });
  await new Promise((r) => setImmediate(r));
  const asked = notes.filter((n) => n.method === "quickInput.show")[1].params;
  assert.equal(asked.multi, true);
  assert.deepEqual(asked.items.map((i) => i.picked), [false, true]);
  api.resolveQuick(ids()[1], { selected: [0, 1] });
  assert.deepEqual((await many).map((i) => i.label ?? i), ["a", "b"]);
});

test("showInputBox returns the text and asks again while validation complains", async () => {
  const notes = [];
  const api = createVscode({ notify: (method, params) => notes.push({ method, params }) });
  const shown = () => notes.filter((n) => n.method === "quickInput.show").map((n) => n.params);
  const result = api.vscode.window.showInputBox({ prompt: "Name", validateInput: (v) => (v.length < 3 ? "too short" : undefined) });
  await new Promise((r) => setImmediate(r));
  api.resolveQuick(shown()[0].id, { value: "ab" });
  await new Promise((r) => setImmediate(r));
  assert.equal(shown()[1].error, "too short");
  api.resolveQuick(shown()[1].id, { value: "abc" });
  assert.equal(await result, "abc");
});

test("createQuickPick shows through the IDE and fires accept with the selection", async () => {
  const notes = [];
  const api = createVscode({ notify: (method, params) => notes.push({ method, params }) });
  const pick = api.vscode.window.createQuickPick();
  pick.items = [{ label: "x" }, { label: "y" }];
  const accepted = [];
  pick.onDidAccept(() => accepted.push(pick.selectedItems[0].label));
  pick.show();
  const ask = notes.find((n) => n.method === "quickInput.show").params;
  assert.deepEqual(ask.items.map((i) => i.label), ["x", "y"]);
  api.resolveQuick(ask.id, { selected: [1] });
  assert.deepEqual(accepted, ["y"]);
  pick.show();
  pick.hide();
  assert.equal(notes.at(-1).method, "quickInput.hide");
});

test("setDecorations tells the IDE the style and the ranges, and disposing the type clears them", () => {
  const notes = [];
  const api = createVscode({ notify: (method, params) => notes.push({ method, params }) });
  const { vscode } = api;
  api.syncOpenDocument({ uri: "file:///w/a.txt", text: "hello world\nsecond" });
  const type = vscode.window.createTextEditorDecorationType({
    backgroundColor: "#ff000033",
    fontWeight: "bold",
    textDecoration: "underline",
    isWholeLine: true,
    after: { color: new vscode.ThemeColor("editorError.foreground"), margin: "0 0 0 1em" },
  });
  const editor = vscode.window.activeTextEditor;
  editor.setDecorations(type, [
    new vscode.Range(0, 0, 0, 5),
    { range: new vscode.Range(1, 0, 1, 6), renderOptions: { after: { contentText: "  oops" } } },
  ]);
  const sent = notes.find((n) => n.method === "editor.setDecorations").params;
  assert.equal(sent.uri, "file:///w/a.txt");
  assert.equal(sent.key, type.key);
  assert.equal(sent.style.background, "#ff000033");
  assert.equal(sent.style.bold, true);
  assert.equal(sent.style.underline, true);
  assert.equal(sent.style.wholeLine, true);
  assert.deepEqual(sent.ranges[0], { s: [0, 0], e: [0, 5] });
  assert.equal(sent.ranges[1].after.text, "  oops");
  assert.equal(sent.ranges[1].after.color, "theme:editorError.foreground");
  type.dispose();
  assert.deepEqual(notes.at(-1), { method: "editor.clearDecorations", params: { key: type.key } });
});

test("TextEditor.edit applies the edits it collects", async () => {
  const notes = [];
  const api = createVscode({ notify: (method, params) => notes.push({ method, params }) });
  api.syncOpenDocument({ uri: "file:///w/a.txt", text: "hello world" });
  const editor = api.vscode.window.activeTextEditor;
  const done = await editor.edit((b) => {
    b.replace(new api.vscode.Range(0, 0, 0, 5), "HELLO");
    b.insert(new api.vscode.Position(0, 11), "!");
  });
  assert.equal(done, true);
  assert.equal(editor.document.getText(), "HELLO world!");
  assert.equal(notes.find((n) => n.method === "workspace.applyEdit").params.files[0].edits.length, 2);
});

test("diagnostic collections report to the IDE and getDiagnostics reads them back", () => {
  const notes = [];
  const api = createVscode({ notify: (method, params) => notes.push({ method, params }) });
  const { vscode } = api;
  const uri = vscode.Uri.file("/w/a.txt");
  const fired = [];
  vscode.languages.onDidChangeDiagnostics((e) => fired.push(e.uris.length));
  const collection = vscode.languages.createDiagnosticCollection("lint");
  collection.set(uri, [new vscode.Diagnostic(new vscode.Range(1, 2, 1, 6), "bad word", vscode.DiagnosticSeverity.Warning)]);
  const sent = notes.find((n) => n.method === "diagnostics.set").params;
  assert.equal(sent.uri, uri.toString());
  assert.deepEqual(sent.items[0], { s: [1, 2], e: [1, 6], message: "bad word", severity: 1, source: undefined, code: undefined });
  assert.equal(vscode.languages.getDiagnostics(uri).length, 1);
  assert.equal(vscode.languages.getDiagnostics().length, 1);
  collection.delete(uri);
  assert.deepEqual(notes.at(-1).params.items, []);
  collection.set(uri, [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), "x")]);
  collection.dispose();
  assert.equal(notes.at(-1).method, "diagnostics.clear");
  assert.equal(vscode.languages.getDiagnostics(uri).length, 0);
  assert.ok(fired.length >= 3);
});
