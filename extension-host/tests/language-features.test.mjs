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
