// Namespaces the IDE has no backend for yet (debug, tasks, tests, authentication, lm, notebooks, comments, chat).
// Registration works and returns a Disposable, so extensions that only contribute these features still activate;
// nothing registered here is ever called by the IDE, and calls that need a backend reject or return empty values.

function itemCollection() {
  const map = new Map();
  return {
    get size() {
      return map.size;
    },
    add: (item) => void map.set(item.id, item),
    delete: (id) => void map.delete(id),
    get: (id) => map.get(id),
    replace: (items) => {
      map.clear();
      for (const i of items) map.set(i.id, i);
    },
    forEach: (cb, thisArg) => map.forEach((item) => cb.call(thisArg, item, undefined)),
    [Symbol.iterator]: () => map.entries(),
  };
}

export function createExtraNamespaces({ Disposable, EventEmitter }) {
  const event = () => new EventEmitter().event;
  const registry = () => new Disposable();
  const noSession = async () => {
    throw new Error("sign-in is not supported by this host yet");
  };

  const debug = {
    activeDebugSession: undefined,
    activeDebugConsole: { append() {}, appendLine() {} },
    breakpoints: [],
    activeStackItem: undefined,
    onDidStartDebugSession: event(),
    onDidTerminateDebugSession: event(),
    onDidChangeActiveDebugSession: event(),
    onDidReceiveDebugSessionCustomEvent: event(),
    onDidChangeBreakpoints: event(),
    onDidChangeActiveStackItem: event(),
    registerDebugConfigurationProvider: registry,
    registerDebugAdapterDescriptorFactory: registry,
    registerDebugAdapterTrackerFactory: registry,
    addBreakpoints() {},
    removeBreakpoints() {},
    asDebugSourceUri: (source) => source,
  };

  const tasks = {
    taskExecutions: [],
    registerTaskProvider: registry,
    fetchTasks: async () => [],
    executeTask: async () => {
      throw new Error("running tasks from an extension is not supported by this host yet");
    },
    onDidStartTask: event(),
    onDidEndTask: event(),
    onDidStartTaskProcess: event(),
    onDidEndTaskProcess: event(),
  };

  const tests = {
    createTestController(id, label) {
      const controller = {
        id,
        label,
        items: itemCollection(),
        refreshHandler: undefined,
        resolveHandler: undefined,
        createRunProfile: (profileLabel, kind, runHandler, isDefault) => ({
          label: profileLabel,
          kind,
          isDefault: !!isDefault,
          runHandler,
          tag: undefined,
          dispose() {},
        }),
        createTestItem: (itemId, itemLabel, uri) => ({
          id: itemId,
          label: itemLabel,
          uri,
          children: itemCollection(),
          tags: [],
          canResolveChildren: false,
          busy: false,
          range: undefined,
          error: undefined,
          description: undefined,
          sortText: undefined,
          parent: undefined,
        }),
        createTestRun: () => ({
          name: undefined,
          token: { isCancellationRequested: false, onCancellationRequested: event() },
          isPersisted: false,
          enqueued() {},
          started() {},
          skipped() {},
          failed() {},
          errored() {},
          passed() {},
          appendOutput() {},
          addCoverage() {},
          end() {},
          onDidDispose: event(),
        }),
        invalidateTestResults() {},
        dispose() {},
      };
      return controller;
    },
  };

  const authentication = {
    getSession: async (_provider, _scopes, options) => {
      if (options?.createIfNone || options?.forceNewSession) return noSession();
      return undefined;
    },
    getAccounts: async () => [],
    onDidChangeSessions: event(),
    registerAuthenticationProvider: registry,
  };

  const lm = {
    tools: [],
    selectChatModels: async () => [],
    onDidChangeChatModels: event(),
    registerTool: registry,
    registerMcpServerDefinitionProvider: registry,
    registerLanguageModelChatProvider: registry,
    invokeTool: async () => {
      throw new Error("language model tools are not supported by this host yet");
    },
  };

  const notebooks = {
    createNotebookController: (id, notebookType, label) => ({
      id,
      notebookType,
      label,
      supportedLanguages: undefined,
      supportsExecutionOrder: false,
      executeHandler: undefined,
      interruptHandler: undefined,
      onDidChangeSelectedNotebooks: event(),
      createNotebookCellExecution: () => ({ start() {}, end() {}, clearOutput: async () => {}, replaceOutput: async () => {}, appendOutput: async () => {} }),
      updateNotebookAffinity() {},
      dispose() {},
    }),
    createRendererMessaging: () => ({ onDidReceiveMessage: event(), postMessage: async () => false }),
    registerNotebookCellStatusBarItemProvider: registry,
  };

  const comments = {
    createCommentController: (id, label) => ({
      id,
      label,
      options: undefined,
      commentingRangeProvider: undefined,
      createCommentThread: (uri, range, list) => ({ uri, range, comments: list ?? [], dispose() {} }),
      dispose() {},
    }),
  };

  const chat = {
    createChatParticipant: (id, requestHandler) => ({
      id,
      requestHandler,
      iconPath: undefined,
      followupProvider: undefined,
      onDidReceiveFeedback: event(),
      dispose() {},
    }),
  };

  const window = {
    registerFileDecorationProvider: registry,
    registerTerminalProfileProvider: registry,
    registerCustomEditorProvider: registry,
    onDidChangeTerminalShellIntegration: event(),
    onDidStartTerminalShellExecution: event(),
    onDidEndTerminalShellExecution: event(),
  };

  const workspace = {
    notebookDocuments: [],
    onDidOpenNotebookDocument: event(),
    onDidCloseNotebookDocument: event(),
    onDidChangeNotebookDocument: event(),
    onDidSaveNotebookDocument: event(),
    registerNotebookSerializer: registry,
  };

  return { namespaces: { debug, tasks, tests, authentication, lm, notebooks, comments, chat }, window, workspace };
}
