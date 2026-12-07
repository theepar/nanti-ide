
export const WEBVIEW_ORIGIN = "https://nanti-resource.localhost";

export function createWebviewHub({ notify, Disposable, EventEmitter, Uri, workspaceFolders, openDocument }) {
  const viewProviders = new Map(); // viewType -> {provider, ownerDir, options}
  const customProviders = new Map(); // viewType -> {provider, ownerDir, options}
  const customDocs = new Map(); // handle -> {provider, doc}
  const serializers = new Map(); // viewType -> serializer (registry only; restore not wired)
  const live = new Map(); // handle -> {kind, webview, owner, dispose, setVisible}
  let seq = 0;

  function makeWebview(handle, ownerDir, initialOptions = {}) {
    const onMessage = new EventEmitter();
    let html = "";
    let options = initialOptions;
    const effectiveRoots = () =>
      (
        options.localResourceRoots ?? [...(ownerDir ? [Uri.file(ownerDir)] : []), ...workspaceFolders.map((p) => Uri.file(p))]
      ).map((u) => u.fsPath);
    const wireOptions = () => ({
      enableScripts: !!options.enableScripts,
      enableForms: options.enableForms ?? !!options.enableScripts,
      retainContextWhenHidden: !!options.retainContextWhenHidden,
      localResourceRoots: effectiveRoots(),
    });
    const webview = {
      get html() {
        return html;
      },
      set html(value) {
        html = String(value);
        notify("webview.setHtml", { handle, html });
      },
      get options() {
        return options;
      },
      set options(value) {
        options = value ?? {};
        notify("webview.setOptions", { handle, options: wireOptions() });
      },
      onDidReceiveMessage: onMessage.event,
      postMessage(message) {
        notify("webview.postMessage", { handle, message });
        return Promise.resolve(true);
      },
      asWebviewUri(uri) {
        if (uri.scheme !== "file") throw new Error("asWebviewUri supports file URIs only");
        return Uri.parse(`${WEBVIEW_ORIGIN}/file/${encodeURIComponent(uri.fsPath)}`);
      },
      cspSource: WEBVIEW_ORIGIN,
    };
    return { webview, fireMessage: (m) => onMessage.fire(m), wireOptions };
  }

  function forOwner(ownerDir) {
    function makePanel(viewType, title, showOptions, options = {}, presetHandle, onDispose) {
      const handle = presetHandle ?? `panel-${++seq}`;
      const { webview, fireMessage, wireOptions } = makeWebview(handle, ownerDir, options);
      const disposeEmitter = new EventEmitter();
      const stateEmitter = new EventEmitter();
      let panelTitle = title;
      let disposed = false;
      const panel = {
        viewType,
        webview,
        options,
        viewColumn: typeof showOptions === "object" ? showOptions?.viewColumn : showOptions,
        visible: true,
        active: true,
        get title() {
          return panelTitle;
        },
        set title(v) {
          panelTitle = String(v);
          notify("webview.setTitle", { handle, title: panelTitle });
        },
        onDidDispose: disposeEmitter.event,
        onDidChangeViewState: stateEmitter.event,
        reveal() {
          notify("webview.reveal", { handle });
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          live.delete(handle);
          onDispose?.();
          notify("webview.disposed", { handle });
          disposeEmitter.fire();
        },
      };
      live.set(handle, {
        kind: "panel",
        fireMessage,
        dispose: () => panel.dispose(),
        setVisible: (visible) => {
          panel.visible = visible;
          stateEmitter.fire({ webviewPanel: panel });
        },
      });
      notify("webview.panelCreated", {
        handle,
        viewType,
        title,
        showOptions: typeof showOptions === "object" ? { viewColumn: showOptions?.viewColumn ?? 1, preserveFocus: !!showOptions?.preserveFocus } : { viewColumn: showOptions ?? 1 },
        options: wireOptions(),
      });
      return panel;
    }

    return {
      registerCustomEditorProvider(viewType, provider, options = {}) {
        if (customProviders.has(viewType)) throw new Error(`Custom editor '${viewType}' already registered`);
        customProviders.set(viewType, { provider, ownerDir, options, makePanel });
        return new Disposable(() => customProviders.delete(viewType));
      },

      registerWebviewViewProvider(viewType, provider, options = {}) {
        if (viewProviders.has(viewType)) throw new Error(`View provider for '${viewType}' already registered`);
        viewProviders.set(viewType, { provider, ownerDir, options });
        notify("webview.viewProviderRegistered", {
          viewType,
          retainContextWhenHidden: !!options.webviewOptions?.retainContextWhenHidden,
        });
        return new Disposable(() => {
          viewProviders.delete(viewType);
          notify("webview.viewProviderUnregistered", { viewType });
        });
      },

      createWebviewPanel(viewType, title, showOptions, options = {}) {
        return makePanel(viewType, title, showOptions, options);
      },

      registerWebviewPanelSerializer(viewType, serializer) {
        if (serializers.has(viewType)) throw new Error(`Serializer for '${viewType}' already registered`);
        serializers.set(viewType, serializer);
        return new Disposable(() => serializers.delete(viewType));
      },
    };
  }

  const handlers = {
    async "webview.resolveView"({ viewType }) {
      const entry = viewProviders.get(viewType);
      if (!entry) throw Object.assign(new Error(`no view provider for ${viewType}`), { code: "UnknownView" });
      const handle = `view-${++seq}`;
      const { webview, fireMessage, wireOptions } = makeWebview(handle, entry.ownerDir, {});
      const disposeEmitter = new EventEmitter();
      const visEmitter = new EventEmitter();
      const view = {
        viewType,
        webview,
        title: undefined,
        description: undefined,
        visible: true,
        onDidDispose: disposeEmitter.event,
        onDidChangeVisibility: visEmitter.event,
        show() {
          notify("webview.reveal", { handle });
        },
      };
      live.set(handle, {
        kind: "view",
        fireMessage,
        dispose: () => {
          live.delete(handle);
          disposeEmitter.fire();
        },
        setVisible: (visible) => {
          view.visible = visible;
          visEmitter.fire();
        },
      });
      notify("webview.setOptions", { handle, options: wireOptions() });
      const token = { isCancellationRequested: false, onCancellationRequested: new EventEmitter().event };
      await entry.provider.resolveWebviewView(view, { state: undefined }, token);
      return { handle };
    },

    async "customEditor.open"({ handle, viewType, uri }) {
      const entry = customProviders.get(viewType);
      if (!entry) throw Object.assign(new Error(`no custom editor for ${viewType}`), { code: "UnknownCustomEditor" });
      const target = Uri.parse(uri);
      const provider = entry.provider;
      const token = { isCancellationRequested: false, onCancellationRequested: new EventEmitter().event };
      const title = decodeURIComponent(target.path.split("/").pop() ?? viewType);
      const panel = entry.makePanel(viewType, title, 1, {}, handle, () => {
        customDocs.get(handle)?.doc?.dispose?.();
        customDocs.delete(handle);
      });
      try {
        if (typeof provider.resolveCustomTextEditor === "function") {
          await provider.resolveCustomTextEditor(await openDocument(target), panel, token);
        } else {
          const context = { backupId: undefined, untitledDocumentData: undefined };
          const doc = provider.openCustomDocument ? await provider.openCustomDocument(target, context, token) : { uri: target, dispose() {} };
          customDocs.set(handle, { provider, doc });
          await provider.resolveCustomEditor(doc, panel, token);
        }
      } catch (e) {
        panel.dispose();
        throw e;
      }
      return { handle, writable: typeof provider.saveCustomDocument === "function" };
    },

    async "customEditor.save"({ handle }) {
      const entry = customDocs.get(handle);
      if (!entry?.provider.saveCustomDocument) return { saved: false };
      await entry.provider.saveCustomDocument(entry.doc, { isCancellationRequested: false, onCancellationRequested: new EventEmitter().event });
      return { saved: true };
    },

    "webview.message"({ handle, message }) {
      const w = live.get(handle);
      if (!w) throw Object.assign(new Error(`unknown webview ${handle}`), { code: "UnknownWebview" });
      w.fireMessage(message);
      return null;
    },

    "webview.dispose"({ handle }) {
      live.get(handle)?.dispose();
      return null;
    },

    "webview.visibility"({ handle, visible }) {
      live.get(handle)?.setVisible(!!visible);
      return null;
    },

    "webview.list": () => ({
      viewTypes: [...viewProviders.keys()],
      customEditors: [...customProviders.keys()],
      serializers: [...serializers.keys()],
      live: [...live.keys()],
    }),
  };

  return { forOwner, handlers };
}
