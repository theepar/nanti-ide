import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module, { createRequire } from "node:module";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createVscode, HOST_VERSION } from "./vscode-api.mjs";
import { createContext } from "./context.mjs";

export const PROTOCOL_VERSION = 1;

let currentVscode = null;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode" && currentVscode) return currentVscode.forFile(parent?.filename);
  return origLoad.call(this, request, parent, isMain);
};

const ESM_SCHEME = "nanti-vscode:";
globalThis.__nantiVscodeFor = (file) => currentVscode?.forFile(file || undefined);
// ES-module extensions (`"type": "module"`, `import { window } from "vscode"`) never reach Module._load.
Module.registerHooks?.({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "vscode") return nextResolve(specifier, context);
    const parent = context.parentURL?.startsWith("file:") ? context.parentURL : "";
    return { url: `${ESM_SCHEME}//api?parent=${encodeURIComponent(parent)}`, format: "module", shortCircuit: true };
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(ESM_SCHEME)) return nextLoad(url, context);
    const parent = decodeURIComponent(new URL(url).searchParams.get("parent") ?? "");
    const file = parent ? fileURLToPath(parent) : "";
    const api = globalThis.__nantiVscodeFor(file);
    const names = Object.keys(api ?? {}).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== "default");
    const source =
      `const api = globalThis.__nantiVscodeFor(${JSON.stringify(file)});\nexport default api;\n` +
      names.map((n) => `export const ${n} = api.${n};`).join("\n");
    return { format: "module", source, shortCircuit: true };
  },
});

export function createHost({ notify = () => {} } = {}) {
  let vscodeApi = null;
  let workspaceFolders = [];
  let storageRoot = path.join(os.tmpdir(), "nanti-ext-storage");
  const extensions = new Map();

  function ext(id) {
    const e = extensions.get(id);
    if (!e) throw Object.assign(new Error(`unknown extension ${id}`), { code: "UnknownExtension" });
    return e;
  }

  async function activate(id, e) {
    try {
      currentVscode = vscodeApi;
      const req = createRequire(pathToFileURL(e.main));
      delete req.cache[req.resolve(e.main)]; // fresh module per activation
      e.module = req(e.main);
      e.context = createContext(
        { dir: e.dir, id, manifest: e.manifest, isActive: () => e.state === "activated", getExports: () => e.exports },
        { storageRoot, workspaceFolders },
      );
      e.exports = await e.module.activate?.(e.context);
      e.state = "activated"; // only after entry point loaded AND activate() resolved
    } catch (err) {
      e.state = "failed";
      console.error(`[host] activation of ${id} failed: ${err?.stack ?? err}`);
      throw Object.assign(new Error(String(err?.message ?? err)), { code: err?.code ?? "ActivationFailed" });
    }
    return { id, state: e.state };
  }

  // The IDE only knows a few file types; an extension's `contributes.languages` names the rest.
  function contributedLanguage(uri) {
    const file = decodeURIComponent(String(uri).split("/").pop() ?? "").toLowerCase();
    for (const e of extensions.values()) {
      for (const l of e.manifest.contributes?.languages ?? []) {
        if ((l.filenames ?? []).some((f) => f.toLowerCase() === file)) return l.id;
        if ((l.extensions ?? []).some((x) => file.endsWith(x.toLowerCase()))) return l.id;
      }
    }
    return undefined;
  }

  // Starts, in the background, every loaded extension that asked to be woken by `event` (or by startup).
  function activateByEvent(event) {
    for (const [id, e] of extensions) {
      if (e.state !== "installed" || e.activation) continue;
      const wanted = [
        ...(e.manifest.activationEvents ?? []),
        ...(e.manifest.contributes?.languages ?? []).map((l) => `onLanguage:${l.id}`),
      ];
      if (wanted.includes(event) || wanted.includes("*") || wanted.includes("onStartupFinished")) {
        handlers["extension.activate"]({ id }).catch(() => {});
      }
    }
  }

  const handlers = {
    initialize(params = {}) {
      workspaceFolders = params.workspaceFolders ?? [];
      storageRoot = params.storageRoot ?? path.join(os.tmpdir(), "nanti-ext-storage");
      vscodeApi = createVscode({
        workspaceFolders,
        notify,
        settings: params.settings ?? {},
        getExtensions: () => [...extensions].map(([id, e]) => ({ id, ...e })),
      });
      currentVscode = vscodeApi;
      return { protocolVersion: PROTOCOL_VERSION, hostVersion: HOST_VERSION };
    },
    ping: (params) => ({ echo: params }),
    "env.openExternal.resolve"({ id, approved }) {
      if (!vscodeApi) throw new Error("host not initialized");
      return { resolved: vscodeApi.resolveExternal(id, approved) };
    },
    "quickInput.resolve"({ id, result }) {
      if (!vscodeApi) throw new Error("host not initialized");
      return { resolved: vscodeApi.resolveQuick(id, result) };
    },
    shutdown: () => null,

    "extension.load"({ path: dir }) {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      if (!manifest.name || !manifest.publisher) throw new Error("manifest needs name and publisher");
      if (!manifest.main) throw new Error("manifest has no 'main' (not a Node extension)");
      const id = `${manifest.publisher}.${manifest.name}`;
      extensions.set(id, { dir, manifest, main: path.resolve(dir, manifest.main), state: "installed" });
      vscodeApi?.config.registerDefaults(manifest.contributes?.configuration);
      vscodeApi?.registerExtensionDir(dir);
      return {
        id,
        state: "installed",
        activationEvents: manifest.activationEvents ?? [],
        commands: manifest.contributes?.commands ?? [],
      };
    },

    "extension.activate"({ id }) {
      const e = ext(id);
      if (e.state === "activated") return { id, state: e.state };
      e.activation ??= activate(id, e).finally(() => {
        if (e.state === "failed") e.activation = null;
      });
      return e.activation;
    },

    async "extension.deactivate"({ id }) {
      const e = ext(id);
      await e.module?.deactivate?.();
      for (const d of e.context?.subscriptions ?? []) d.dispose();
      e.state = "installed";
      return { id, state: e.state };
    },

    "extension.state": ({ id }) => ({ id, state: ext(id).state }),

    async "customEditor.open"(params) {
      if (!vscodeApi) throw new Error("host not initialized");
      const owner = [...extensions].find(([, e]) => (e.manifest.contributes?.customEditors ?? []).some((c) => c.viewType === params.viewType));
      if (owner) await handlers["extension.activate"]({ id: owner[0] });
      return vscodeApi.hub.handlers["customEditor.open"](params);
    },

    async "commands.execute"({ command, args = [] }) {
      if (!vscodeApi) throw new Error("host not initialized");
      return (await vscodeApi.vscode.commands.executeCommand(command, ...args)) ?? null;
    },

    // Starts a command and answers at once: a command that opens a quick pick would otherwise hold the host's queue.
    "commands.fire"({ command, args = [] }) {
      if (!vscodeApi) throw new Error("host not initialized");
      activateByEvent(`onCommand:${command}`);
      void (async () => {
        for (let i = 0; i < 20 && !vscodeApi.commandTable.has(command); i++) await new Promise((r) => setTimeout(r, 100));
        await vscodeApi.vscode.commands.executeCommand(command, ...args);
      })().catch((e) => notify("window.showErrorMessage", { message: String(e?.message ?? e) }));
      return { started: true };
    },

    "workspace.didOpenTextDocument"(params) {
      const languageId =
        !params.languageId || params.languageId === "plaintext" ? (contributedLanguage(params.uri) ?? params.languageId) : params.languageId;
      const synced = vscodeApi?.syncOpenDocument({ ...params, languageId }) ?? null;
      if (synced?.languageId) activateByEvent(`onLanguage:${synced.languageId}`);
      return synced;
    },
    "language.complete": (params) => {
      if (!vscodeApi) throw new Error("host not initialized");
      return vscodeApi.languageFeatures.complete(params);
    },
    "language.definition": (params) => {
      if (!vscodeApi) throw new Error("host not initialized");
      return vscodeApi.languageFeatures.definition(params);
    },
    "language.providers": () => (vscodeApi?.providerSummary() ?? []),
    "language.hover": (params) => {
      if (!vscodeApi) throw new Error("host not initialized");
      return vscodeApi.languageFeatures.hover(params);
    },
    "workspace.didChangeTextDocument": (params) => vscodeApi?.syncChangeDocument(params) ?? null,
    "workspace.didSaveTextDocument": (params) => vscodeApi?.syncSaveDocument(params) ?? null,
    "workspace.didCloseTextDocument": (params) => vscodeApi?.syncCloseDocument(params) ?? null,
    async "uri.handle"({ uri }) {
      if (!vscodeApi) throw new Error("host not initialized");
      const parsed = vscodeApi.vscode.Uri.parse(uri);
      const target = extensions.get([...extensions.keys()].find((id) => id.toLowerCase() === parsed.authority.toLowerCase()));
      const handler = target && vscodeApi.uriHandlers.get(path.resolve(target.dir));
      if (!handler) throw Object.assign(new Error(`no URI handler for '${parsed.authority}'`), { code: "NoUriHandler" });
      await handler.handleUri(parsed);
      return null;
    },
  };

  async function handle(msg) {
    const { requestId, method, params } = msg;
    if (msg.protocolVersion !== PROTOCOL_VERSION) {
      return {
        requestId,
        error: { code: "ProtocolMismatch", message: `expected ${PROTOCOL_VERSION}, got ${msg.protocolVersion}` },
      };
    }
    const fn = handlers[method] ?? vscodeApi?.hub.handlers[method];
    if (!fn) {
      console.error(`[host] UnsupportedCapability: ${method}`);
      return { requestId, error: { code: "UnsupportedCapability", message: method } };
    }
    try {
      return { requestId, result: await fn(params) };
    } catch (e) {
      return { requestId, error: { code: e?.code ?? "HandlerError", message: String(e?.message ?? e) } };
    }
  }

  return { handle };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // An extension bug must not take the whole host down (PRD VH-11): log and keep serving.
  process.on("unhandledRejection", (e) => console.error(`[host] unhandled rejection: ${e?.stack ?? e}`));
  process.on("uncaughtException", (e) => console.error(`[host] uncaught exception: ${e?.stack ?? e}`));
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  const host = createHost({ notify: (method, params) => send({ method, params }) });
  const rl = readline.createInterface({ input: process.stdin });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error("[host] dropped malformed line");
      return;
    }
    if (msg.method === "env.openExternal.resolve" || msg.method === "quickInput.resolve") {
      void host.handle(msg).then(send);
      return;
    }
    chain = chain.then(async () => {
      send(await host.handle(msg));
      if (msg.method === "shutdown") rl.close();
    });
  });
  rl.on("close", () => chain.then(() => process.exit(0)));
}
