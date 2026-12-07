import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createHost, PROTOCOL_VERSION } from "../src/host.mjs";

const req = (requestId, method, params = {}) => ({ protocolVersion: PROTOCOL_VERSION, requestId, method, params });

function hoverExtension(name, activationEvents, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nanti-hover-${name}-`));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name, publisher: "t", main: "./ext.js", version: "1.0.0", activationEvents }),
  );
  fs.writeFileSync(path.join(dir, "ext.js"), `const vscode = require("vscode");\nexports.activate = (ctx) => {\n${body}\n};\n`);
  return dir;
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

test("a hover provider is woken by onLanguage and answers a position", async () => {
  const dir = hoverExtension(
    "hv",
    ["onLanguage:toml"],
    `ctx.subscriptions.push(vscode.languages.registerHoverProvider("toml", {
       provideHover(doc, pos) {
         const range = doc.getWordRangeAtPosition(pos);
         if (!range) return undefined;
         return new vscode.Hover([new vscode.MarkdownString("**" + doc.getText(range) + "**"), { language: "toml", value: "a = 1" }], range);
       },
     }));`,
  );
  const host = createHost();
  await host.handle(req(1, "initialize", { workspaceFolders: [dir] }));
  await host.handle(req(2, "extension.load", { path: dir }));
  const uri = "file:///C:/w/Cargo.toml";
  const opened = await host.handle(req(3, "workspace.didOpenTextDocument", { uri, languageId: "toml", version: 1, text: "name = 1\n" }));
  assert.equal(opened.result.languageId, "toml");
  const answer = await waitFor(async () => {
    const r = await host.handle(req(4, "language.hover", { uri, line: 0, character: 2 }));
    return r.result?.contents.length ? r.result : null;
  });
  assert.deepEqual(answer.contents, ["**name**", "```toml\na = 1\n```"]);
  assert.deepEqual(answer.range, { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } });
  const none = await host.handle(req(5, "language.hover", { uri, line: 0, character: 5 }));
  assert.deepEqual(none.result.contents, []);
});

test("providers for another language, and a provider that throws, are skipped", async () => {
  const dir = hoverExtension(
    "hv2",
    ["*"],
    `ctx.subscriptions.push(vscode.languages.registerHoverProvider("rust", { provideHover: () => new vscode.Hover("rust only") }));
     ctx.subscriptions.push(vscode.languages.registerHoverProvider({ pattern: "**/*.md" }, { provideHover: () => { throw new Error("boom"); } }));
     ctx.subscriptions.push(vscode.languages.registerHoverProvider({ scheme: "file" }, { provideHover: () => new vscode.Hover({ language: "ts", value: "x" }) }));`,
  );
  const host = createHost();
  await host.handle(req(1, "initialize", { workspaceFolders: [dir] }));
  await host.handle(req(2, "extension.load", { path: dir }));
  const uri = "file:///C:/w/a.md";
  await host.handle(req(3, "workspace.didOpenTextDocument", { uri, languageId: "markdown", version: 1, text: "hello\n" }));
  const answer = await waitFor(async () => {
    const r = await host.handle(req(4, "language.hover", { uri, line: 0, character: 1 }));
    return r.result?.contents.length ? r.result : null;
  });
  assert.deepEqual(answer.contents, ["```ts\nx\n```"]);
});

test("snippets expand to plain text with the cursor on $0 or the first tabstop", async () => {
  const { expandSnippet } = await import("../src/language-features.mjs");
  const pick = (r) => ({ text: r.text, cursor: r.cursor });
  assert.deepEqual(pick(expandSnippet("fn ${1:name}(${2:args}) {\n\t$0\n}")), { text: "fn name(args) {\n\t\n}", cursor: 17 });
  assert.deepEqual(pick(expandSnippet("println!(\"$1\");")), { text: 'println!("");', cursor: 10 });
  assert.deepEqual(pick(expandSnippet("a\\$b ${1|x,y|} ${TM_FILENAME} $TM_FILENAME}")), { text: "a$b x  }", cursor: 4 });
  assert.deepEqual(pick(expandSnippet("plain")), { text: "plain", cursor: 5 });
});

test("snippet tabstops come in visit order with the range of their default text", async () => {
  const { expandSnippet } = await import("../src/language-features.mjs");
  assert.deepEqual(expandSnippet("fn ${2:name}(${1:args}) {\n\t$0\n}").stops, [
    { start: 8, end: 12 },
    { start: 3, end: 7 },
    { start: 17, end: 17 },
  ]);
  assert.deepEqual(expandSnippet("${1:a} and $1").stops, [{ start: 0, end: 1 }, { start: 6, end: 6 }]);
  assert.deepEqual(expandSnippet("plain").stops, [{ start: 5, end: 5 }]);
  assert.deepEqual(expandSnippet("x ${1|ab,c|}!").stops, [{ start: 2, end: 4 }, { start: 5, end: 5 }]);
});

test("completion providers answer with plain items; trigger characters reach the provider that asked for them", async () => {
  const dir = hoverExtension(
    "cm",
    ["onLanguage:toml"],
    `ctx.subscriptions.push(vscode.languages.registerCompletionItemProvider("toml", {
       provideCompletionItems(doc, pos, token, context) {
         const item = new vscode.CompletionItem("serde", vscode.CompletionItemKind.Module);
         item.detail = "crate";
         item.documentation = new vscode.MarkdownString("**serde** docs");
         item.insertText = new vscode.SnippetString("serde = \\"\${1:1}\\"$0");
         item.range = new vscode.Range(pos.line, 0, pos.line, pos.character);
         item.sortText = "a";
         const plain = { label: { label: "tokio", description: "async" }, insertText: "tokio" };
         const list = new vscode.CompletionList([item, plain], context.triggerKind === 1);
         return list;
       },
     }, "."));`,
  );
  const host = createHost();
  await host.handle(req(1, "initialize", { workspaceFolders: [dir] }));
  await host.handle(req(2, "extension.load", { path: dir }));
  const uri = "file:///C:/w/Cargo.toml";
  await host.handle(req(3, "workspace.didOpenTextDocument", { uri, languageId: "toml", version: 1, text: "se\n" }));
  const answer = await waitFor(async () => {
    const r = await host.handle(req(4, "language.complete", { uri, line: 0, character: 2 }));
    return r.result?.items.length ? r.result : null;
  });
  assert.equal(answer.incomplete, false);
  assert.equal(answer.items.length, 2);
  const [serde, tokio] = answer.items;
  assert.equal(serde.label, "serde");
  assert.equal(serde.kind, 8);
  assert.equal(serde.insertText, 'serde = "1"');
  assert.equal(serde.cursor, 11);
  assert.equal(serde.documentation, "**serde** docs");
  assert.deepEqual(serde.range, { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } });
  assert.equal(tokio.label, "tokio");
  assert.equal(tokio.detail, "async");
  const triggered = await host.handle(req(5, "language.complete", { uri, line: 0, character: 2, triggerCharacter: "." }));
  assert.equal(triggered.result.incomplete, true);
});

test("definition providers answer with locations; the first provider that finds something wins", async () => {
  const dir = hoverExtension(
    "df",
    ["onLanguage:toml"],
    `ctx.subscriptions.push(vscode.languages.registerDefinitionProvider("toml", { provideDefinition: () => undefined }));
     ctx.subscriptions.push(vscode.languages.registerDefinitionProvider("toml", {
       provideDefinition(doc, pos) {
         return [
           new vscode.Location(vscode.Uri.file("/w/other.toml"), new vscode.Position(3, 1)),
           { targetUri: doc.uri, targetRange: new vscode.Range(0, 0, 5, 0), targetSelectionRange: new vscode.Range(1, 2, 1, 6) },
         ];
       },
     }));`,
  );
  const host = createHost();
  await host.handle(req(1, "initialize", { workspaceFolders: [dir] }));
  await host.handle(req(2, "extension.load", { path: dir }));
  const uri = "file:///C:/w/Cargo.toml";
  await host.handle(req(3, "workspace.didOpenTextDocument", { uri, languageId: "toml", version: 1, text: "name = 1\n" }));
  const answer = await waitFor(async () => {
    const r = await host.handle(req(4, "language.definition", { uri, line: 0, character: 2 }));
    return r.result?.locations.length ? r.result : null;
  });
  assert.equal(answer.locations.length, 2);
  assert.match(answer.locations[0].uri, /other\.toml$/);
  assert.deepEqual(answer.locations[0].range, { start: { line: 3, character: 1 }, end: { line: 3, character: 1 } });
  assert.deepEqual(answer.locations[1].range, { start: { line: 1, character: 2 }, end: { line: 1, character: 6 } });
  assert.match(answer.locations[1].path, /Cargo\.toml$/);
});

test("a custom editor is resolved into a panel with the handle the caller picked", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nanti-custom-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "ce",
      publisher: "t",
      main: "./ext.js",
      version: "1.0.0",
      activationEvents: ["onCustomEditor:t.view"],
      contributes: { customEditors: [{ viewType: "t.view", displayName: "V", selector: [{ filenamePattern: "*.nanti" }] }] },
    }),
  );
  fs.writeFileSync(
    path.join(dir, "ext.js"),
    `const vscode = require("vscode");
exports.activate = (ctx) => {
  ctx.subscriptions.push(vscode.window.registerCustomEditorProvider("t.view", {
    openCustomDocument: (uri) => ({ uri, dispose() { globalThis.__closed = true; } }),
    resolveCustomEditor(doc, panel) {
      panel.webview.options = { enableScripts: true };
      panel.webview.html = "<p>" + doc.uri.path + "</p>";
      panel.webview.onDidReceiveMessage((m) => panel.webview.postMessage({ echo: m }));
    },
    saveCustomDocument: async () => { globalThis.__saved = true; },
  }));
};
`,
  );
  const notes = [];
  const host = createHost({ notify: (method, params) => notes.push({ method, params }) });
  await host.handle(req(1, "initialize", { workspaceFolders: [dir] }));
  await host.handle(req(2, "extension.load", { path: dir }));
  const opened = await host.handle(req(3, "customEditor.open", { handle: "custom-7", viewType: "t.view", uri: "file:///C:/w/a.nanti" }));
  assert.equal(opened.result.handle, "custom-7");
  assert.equal(opened.result.writable, true);
  const html = notes.find((n) => n.method === "webview.setHtml");
  assert.deepEqual(html.params, { handle: "custom-7", html: "<p>/C:/w/a.nanti</p>" });
  await host.handle(req(4, "webview.message", { handle: "custom-7", message: "hi" }));
  assert.deepEqual(notes.find((n) => n.method === "webview.postMessage").params, { handle: "custom-7", message: { echo: "hi" } });
  assert.equal((await host.handle(req(5, "customEditor.save", { handle: "custom-7" }))).result.saved, true);
  assert.equal(globalThis.__saved, true);
  await host.handle(req(6, "webview.dispose", { handle: "custom-7" }));
  assert.equal(globalThis.__closed, true);
  const missing = await host.handle(req(7, "customEditor.open", { handle: "custom-8", viewType: "nope", uri: "file:///x" }));
  assert.equal(missing.error.code, "UnknownCustomEditor");
});

test("a custom text editor gets the text document of the file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nanti-custom-text-"));
  const file = path.join(dir, "a.nanti");
  fs.writeFileSync(file, "hello text\n");
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "ct", publisher: "t", main: "./ext.js", version: "1.0.0", contributes: { customEditors: [{ viewType: "t.text", displayName: "T", selector: [{ filenamePattern: "*.nanti" }] }] } }),
  );
  fs.writeFileSync(
    path.join(dir, "ext.js"),
    `const vscode = require("vscode");
exports.activate = (ctx) => {
  ctx.subscriptions.push(vscode.window.registerCustomEditorProvider("t.text", {
    resolveCustomTextEditor(doc, panel) { panel.webview.html = doc.getText().trim(); },
  }));
};
`,
  );
  const notes = [];
  const host = createHost({ notify: (method, params) => notes.push({ method, params }) });
  await host.handle(req(1, "initialize", { workspaceFolders: [dir] }));
  await host.handle(req(2, "extension.load", { path: dir }));
  const uri = "file:///" + file.split(path.sep).join("/");
  const r = await host.handle(req(3, "customEditor.open", { handle: "custom-1", viewType: "t.text", uri }));
  assert.equal(r.result.writable, false);
  assert.equal(notes.find((n) => n.method === "webview.setHtml").params.html, "hello text");
});

test("workspace.applyEdit edits the host document and tells the IDE what changed", async () => {
  const dir = hoverExtension(
    "ae",
    ["*"],
    `ctx.subscriptions.push(vscode.commands.registerCommand("t.edit", async () => {
       const uri = vscode.Uri.parse("file:///C:/w/a.txt");
       const edit = new vscode.WorkspaceEdit();
       edit.replace(uri, new vscode.Range(0, 0, 0, 5), "HELLO");
       edit.insert(uri, new vscode.Position(1, 0), ">> ");
       const ok = await vscode.workspace.applyEdit(edit);
       return { ok, text: vscode.workspace.textDocuments[0].getText() };
     }));`,
  );
  const notes = [];
  const host = createHost({ notify: (method, params) => notes.push({ method, params }) });
  await host.handle(req(1, "initialize", { workspaceFolders: [dir] }));
  await host.handle(req(2, "extension.load", { path: dir }));
  await host.handle(req(3, "extension.activate", { id: "t.ae" }));
  const uri = "file:///C:/w/a.txt";
  await host.handle(req(4, "workspace.didOpenTextDocument", { uri, languageId: "plaintext", version: 1, text: "hello\nworld\n" }));
  const r = await host.handle(req(5, "commands.execute", { command: "t.edit" }));
  assert.deepEqual(r.result, { ok: true, text: "HELLO\n>> world\n" });
  const sent = notes.find((n) => n.method === "workspace.applyEdit").params.files[0];
  assert.equal(sent.uri, uri);
  assert.deepEqual(sent.edits[0], { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "HELLO" });
  assert.equal(sent.edits[1].newText, ">> ");
});
