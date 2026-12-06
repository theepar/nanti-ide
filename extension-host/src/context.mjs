import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { Uri, EXTENSION_MODE, unsupportedValue } from "./vscode-api.mjs";

export class EnvironmentVariableCollection {
  #mutators = new Map();
  persistent = true;
  description = undefined;
  #set(type, name, value, options) {
    this.#mutators.set(name, { value, type, options: options ?? { applyAtProcessCreation: true } });
  }
  replace(name, value, options) {
    this.#set(1, name, value, options);
  }
  append(name, value, options) {
    this.#set(2, name, value, options);
  }
  prepend(name, value, options) {
    this.#set(3, name, value, options);
  }
  get(name) {
    return this.#mutators.get(name);
  }
  forEach(callback, thisArg) {
    for (const [name, mutator] of this.#mutators) callback.call(thisArg, name, mutator, this);
  }
  delete(name) {
    this.#mutators.delete(name);
  }
  clear() {
    this.#mutators.clear();
  }
  getScoped() {
    return this;
  }
  [Symbol.iterator]() {
    return this.#mutators.entries();
  }
}

export class Memento {
  #file;
  #data;
  constructor(file) {
    this.#file = file;
    try {
      this.#data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      this.#data = {};
    }
  }
  keys() {
    return Object.keys(this.#data);
  }
  get(key, defaultValue) {
    return key in this.#data ? this.#data[key] : defaultValue;
  }
  update(key, value) {
    if (value === undefined) delete this.#data[key];
    else this.#data[key] = value;
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    fs.writeFileSync(this.#file, JSON.stringify(this.#data));
    return Promise.resolve();
  }
  setKeysForSync() {}
}

export function createContext(ext, { storageRoot, workspaceFolders, mode = EXTENSION_MODE.Production }) {
  const safeId = ext.id.toLowerCase();
  const globalDir = path.join(storageRoot, "global", safeId);
  const wsKey = workspaceFolders[0] ? Buffer.from(workspaceFolders[0]).toString("hex").slice(0, 32) : null;
  const wsDir = wsKey ? path.join(storageRoot, "workspace", wsKey, safeId) : null;

  const context = {
    subscriptions: [],
    extensionPath: ext.dir,
    extensionUri: Uri.file(ext.dir),
    extensionMode: mode,
    globalStorageUri: Uri.file(globalDir),
    globalStoragePath: globalDir,
    storagePath: wsDir ?? undefined,
    logPath: path.join(storageRoot, "logs", safeId),
    storageUri: wsDir ? Uri.file(wsDir) : undefined,
    logUri: Uri.file(path.join(storageRoot, "logs", safeId)),
    globalState: new Memento(path.join(globalDir, "globalState.json")),
    workspaceState: new Memento(path.join(wsDir ?? path.join(storageRoot, "no-workspace", safeId), "workspaceState.json")),
    asAbsolutePath: (rel) => path.join(ext.dir, rel),
    environmentVariableCollection: new EnvironmentVariableCollection(),
    extension: {
      id: ext.id,
      extensionPath: ext.dir,
      extensionUri: Uri.file(ext.dir),
      packageJSON: ext.manifest ?? {},
      extensionKind: 1,
      get isActive() {
        return ext.isActive?.() ?? false;
      },
      get exports() {
        return ext.getExports?.();
      },
      activate: async () => ext.getExports?.(),
    },
  };
  Object.defineProperty(context, "secrets", {
    enumerable: true,
    get: () =>
      process.platform === "win32"
        ? (secretStore ??= new SecretStorage(path.join(globalDir, "secrets.dpapi.json")))
        : unsupportedValue("vscode.ExtensionContext.secrets"),
  });
  let secretStore;
  return context;
}

const POWERSHELL = ["-NoProfile", "-NonInteractive", "-Command"];
const PROTECT = "Add-Type -AssemblyName System.Security; $t=[Console]::In.ReadToEnd(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($t),$null,'CurrentUser'))";
const UNPROTECT = "Add-Type -AssemblyName System.Security; $t=[Console]::In.ReadToEnd().Trim(); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($t),$null,'CurrentUser'))";

function dpapi(script, input) {
  const run = spawnSync("powershell.exe", [...POWERSHELL, script], { input, encoding: "utf8", windowsHide: true });
  if (run.status !== 0) throw new Error(`could not use the Windows credential protection: ${(run.stderr || "").trim().slice(0, 200)}`);
  return script === UNPROTECT ? run.stdout.replace(/\r?\n$/, "") : run.stdout.trim();
}

/** Secrets are encrypted for the current Windows user (DPAPI) before they touch the disk; the secret goes over stdin, never the command line. */
export class SecretStorage {
  #file;
  #cipher;
  #plain = new Map();
  #listeners = [];
  constructor(file) {
    this.#file = file;
    try {
      this.#cipher = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      this.#cipher = {};
    }
    this.onDidChange = (listener) => {
      this.#listeners.push(listener);
      return { dispose: () => this.#listeners.splice(this.#listeners.indexOf(listener) >>> 0, 1) };
    };
  }
  async keys() {
    return Object.keys(this.#cipher);
  }
  async get(key) {
    if (this.#plain.has(key)) return this.#plain.get(key);
    if (!(key in this.#cipher)) return undefined;
    try {
      const value = dpapi(UNPROTECT, this.#cipher[key]);
      this.#plain.set(key, value);
      return value;
    } catch {
      return undefined;
    }
  }
  async store(key, value) {
    this.#cipher[key] = dpapi(PROTECT, String(value));
    this.#plain.set(key, String(value));
    this.#save();
    for (const l of [...this.#listeners]) l({ key });
  }
  async delete(key) {
    delete this.#cipher[key];
    this.#plain.delete(key);
    this.#save();
    for (const l of [...this.#listeners]) l({ key });
  }
  #save() {
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    fs.writeFileSync(this.#file, JSON.stringify(this.#cipher));
  }
}
