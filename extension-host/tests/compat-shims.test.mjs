import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createHost, PROTOCOL_VERSION } from "../src/host.mjs";
import { createVscode } from "../src/vscode-api.mjs";
import { createContext } from "../src/context.mjs";

const req = (requestId, method, params = {}) => ({ protocolVersion: PROTOCOL_VERSION, requestId, method, params });

test("configuration objects expose settings as properties and nest dotted keys", () => {
  const { vscode } = createVscode({ notify() {}, settings: { global: { "vsicons.associations.files": [1], "todo-tree.general.tags": ["A"] } } });
  const cfg = vscode.workspace.getConfiguration("todo-tree.general");
  assert.deepEqual(cfg.tags, ["A"]);
  assert.equal(cfg.missing, undefined);
  assert.deepEqual(vscode.workspace.getConfiguration().vsicons, { associations: { files: [1] } });
  assert.equal(typeof cfg.get, "function");
});

test("built-in VS Code settings have defaults", () => {
  const { vscode } = createVscode({ notify() {} });
  assert.equal(typeof vscode.workspace.getConfiguration("search").get("exclude"), "object");
  assert.equal(vscode.workspace.getConfiguration("editor").get("tabSize"), 4);
});

test("ExtensionContext keeps the legacy storage paths", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nanti-ctx-"));
  const ctx = createContext({ dir: root, id: "a.b", manifest: {} }, { storageRoot: root, workspaceFolders: [root] });
  assert.equal(ctx.globalStoragePath, ctx.globalStorageUri.fsPath);
  assert.equal(typeof ctx.storagePath, "string");
  assert.equal(typeof ctx.logPath, "string");
});

test("coverage classes exist", () => {
  const { vscode: v } = createVscode({ notify() {} });
  const f = new v.FileCoverage(v.Uri.file("/a"), new v.TestCoverageCount(1, 2));
  assert.equal(f.statementCoverage.total, 2);
  assert.equal(typeof v.StatementCoverage, "function");
});

test("an ES-module extension can import from 'vscode'", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nanti-esm-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "esm", publisher: "t", main: "./ext.js", type: "module", version: "1.0.0" }),
  );
  fs.writeFileSync(
    path.join(dir, "ext.js"),
    'import vscode, { commands, Uri } from "vscode";\n' +
      'import * as ns from "vscode";\n' +
      'export function activate(ctx) {\n' +
      '  if (typeof ns.window.showInformationMessage !== "function" || vscode.version !== ns.version) throw new Error("bad namespace");\n' +
      '  ctx.subscriptions.push(commands.registerCommand("esm.hi", () => Uri.file("/x").fsPath));\n' +
      "}\n",
  );
  const host = createHost();
  await host.handle(req(1, "initialize", { workspaceFolders: [dir] }));
  assert.equal((await host.handle(req(2, "extension.load", { path: dir }))).result.id, "t.esm");
  const activated = await host.handle(req(3, "extension.activate", { id: "t.esm" }));
  assert.equal(activated.error, undefined, JSON.stringify(activated.error));
  assert.equal(activated.result.state, "activated");
  assert.ok((await host.handle(req(4, "commands.execute", { command: "esm.hi" }))).result.endsWith("x"));
});
