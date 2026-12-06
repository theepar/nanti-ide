
export const CONFIGURATION_TARGET = Object.freeze({ Global: 1, Workspace: 2, WorkspaceFolder: 3 });

const BUILTIN_DEFAULTS = {
  "files.exclude": { "**/.git": true, "**/.svn": true, "**/.hg": true, "**/.DS_Store": true, "**/Thumbs.db": true },
  "search.exclude": { "**/node_modules": true, "**/bower_components": true, "**/*.code-search": true },
  "files.associations": {},
  "files.eol": "auto",
  "files.encoding": "utf8",
  "files.autoSave": "off",
  "files.watcherExclude": { "**/.git/objects/**": true, "**/node_modules/**": true },
  "editor.tabSize": 4,
  "editor.insertSpaces": true,
  "editor.detectIndentation": true,
  "editor.formatOnSave": false,
  "editor.wordWrap": "off",
  "editor.fontSize": 14,
  "editor.rulers": [],
  "editor.defaultFormatter": null,
  "workbench.colorTheme": "Nanti Dark",
  "workbench.iconTheme": null,
  "window.zoomLevel": 0,
  "http.proxy": "",
  "http.proxyStrictSSL": true,
  "telemetry.telemetryLevel": "off",
  "terminal.integrated.defaultProfile.windows": null,
};

function nest(flat) {
  const out = {};
  for (const [k, v] of Object.entries(flat)) {
    const parts = k.split(".");
    let node = out;
    for (const part of parts.slice(0, -1)) {
      if (node[part] === null || typeof node[part] !== "object") node[part] = {};
      node = node[part];
    }
    node[parts.at(-1)] = v;
  }
  return out;
}

export class ConfigStore {
  #defaults = new Map();
  #global = new Map();
  #workspace = new Map();
  #notify;
  #onChange;

  constructor({ settings = {}, notify, onChange }) {
    this.#notify = notify;
    this.#onChange = onChange;
    for (const [k, v] of Object.entries(BUILTIN_DEFAULTS)) this.#defaults.set(k, v);
    for (const [k, v] of Object.entries(settings.global ?? {})) this.#global.set(k, v);
    for (const [k, v] of Object.entries(settings.workspace ?? {})) this.#workspace.set(k, v);
  }

  registerDefaults(configuration) {
    const sections = Array.isArray(configuration) ? configuration : configuration ? [configuration] : [];
    for (const section of sections) {
      for (const [key, prop] of Object.entries(section.properties ?? {})) {
        if (prop && "default" in prop) this.#defaults.set(key, prop.default);
      }
    }
  }

  #lookup(full) {
    if (this.#workspace.has(full)) return this.#workspace.get(full);
    if (this.#global.has(full)) return this.#global.get(full);
    return this.#defaults.get(full);
  }

  #children(full) {
    const prefix = `${full}.`;
    const out = {};
    const keys = new Set([...this.#defaults.keys(), ...this.#global.keys(), ...this.#workspace.keys()]);
    for (const k of keys) if (k.startsWith(prefix)) out[k.slice(prefix.length)] = this.#lookup(k);
    return Object.keys(out).length ? nest(out) : undefined;
  }

  section(section) {
    const full = (key) => (section ? `${section}.${key}` : key);
    const store = this;
    const api = {
      get(key, defaultValue) {
        const f = full(key);
        const v = store.#lookup(f) ?? store.#children(f) ?? (/^\[.+\]$/.test(key) ? {} : undefined);
        return v === undefined ? defaultValue : v;
      },
      has(key) {
        const f = full(key);
        return store.#lookup(f) !== undefined || store.#children(f) !== undefined;
      },
      inspect(key) {
        const f = full(key);
        return {
          key: f,
          defaultValue: store.#defaults.get(f),
          globalValue: store.#global.get(f),
          workspaceValue: store.#workspace.get(f),
        };
      },
      update(key, value, target) {
        const f = full(key);
        const scope = target === CONFIGURATION_TARGET.Workspace || target === false ? "workspace" : "global";
        const map = scope === "workspace" ? store.#workspace : store.#global;
        if (value === undefined) map.delete(f);
        else map.set(f, value);
        store.#notify("workspace.configuration.update", { key: f, value: value ?? null, scope });
        store.#onChange({ affectsConfiguration: (s) => f === s || f.startsWith(`${s}.`) || s.startsWith(`${f}.`) });
        return Promise.resolve();
      },
    };
    // VS Code configuration objects also expose every setting as a property (`config.tags`, `config()["vsicons"]`).
    return new Proxy(api, {
      get: (t, p, r) => {
        if (p in t || typeof p !== "string") return Reflect.get(t, p, r);
        return t.get(p);
      },
      has: (t, p) => p in t || (typeof p === "string" && t.has(p)),
      ownKeys: (t) => [...new Set([...Reflect.ownKeys(t), ...Object.keys(section ? (store.#children(section) ?? {}) : {})])],
      getOwnPropertyDescriptor: (t, p) =>
        p in t || typeof p !== "string"
          ? Reflect.getOwnPropertyDescriptor(t, p)
          : { configurable: true, enumerable: true, writable: true, value: t.get(p) },
    });
  }
}
