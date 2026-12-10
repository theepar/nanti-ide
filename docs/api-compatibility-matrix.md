# vscode API compatibility matrix

Source of truth for what the host supports. `SUPPORTED` means covered by an automated test; everything else is `MISSING` and throws `UnsupportedCapability`.

## Claude Code (`Anthropic.claude-code` 2.1.316, win32-x64) — Gate C, 2026-11-02

| Field | Value |
| --- | --- |
| Source | Open VSX, `win32-x64` build (default endpoint returns `alpine-arm64`; always request the platform) |
| Size / SHA-256 | 160417327 bytes / `58e14f6ca775035732433041c390edff77553f243bf6ee23105eccb69fe2758e` (matches Open VSX published checksum) |
| Package safety | 49 entries, 0 absolute or `..` paths (CT-007 style check before extract) |
| Entry | `main: ./extension.js` (3.4 MB bundle), `engines.vscode ^1.94.0` |
| Activation | `onStartupFinished`, `onWebviewPanel:claudeVSCodePanel` |
| Proposed APIs | `enabledApiProposals` empty → no private/proposed API declared (good for R-01) |
| UI | Webview views `claudeVSCodeSidebar`, `claudeVSCodeSidebarSecondary`, `claudeVSCodeSessionsList` → `registerWebviewViewProvider` is mandatory |
| Bundled binary | `resources/native-binary/claude.exe` (AI-12 will execute it) |
| License | All rights reserved; use per vendor terms. **Never commit or redistribute the VSIX** (R-08). |

**Run status: FAIL (not activated).** Probe run 2026-11-02 with `scripts/probe-extension.mjs` (in-process host, temp workspace, no login, no credentials; `claude.exe` was never spawned).

| Mode | Result |
| --- | --- |
| strict | Module load fails at top level: first unsupported API is `vscode.NotebookCellOutputItem.error` (module-level `NotebookCellOutputItem.error(Error("")).mime`). Proves the 3.4 MB bundle parses and runs up to that line. |
| discover (inventory only, stubs, never counts as working) | Unsupported APIs reached: `vscode.NotebookCellOutputItem.error`, `vscode.ExtensionMode.Production`, `vscode.env.remoteName`. Then `activate()` is entered and fails: `ExtensionContext.globalStorageUri` is undefined (`new b5(context)` reads `context.globalStorageUri.fsPath`). |

### After slice 1 (same day, re-run)

Slice 1 added: `ExtensionContext` (`extensionUri`, `extensionMode`, `globalStorageUri`, `storageUri`, `logUri`, persistent `globalState`/`workspaceState`; `secrets` intentionally still unsupported), `Uri.parse/joinPath/with`, `EventEmitter`, `ExtensionMode`, `NotebookCellOutputItem.error`, `env` constants (`appName` is `Nanti`, not VS Code), and `createOutputChannel({log:true})`.

| Mode | Result |
| --- | --- |
| strict | Module loads and `activate()` is entered. First failure: `vscode.workspace.getConfiguration` (called from `migrateOldConfigSettings`). |
| discover | Unsupported APIs reached: `window.onDidChangeActiveTextEditor`, `onDidChangeTextEditorSelection`, `onDidChangeVisibleTextEditors`, `window.tabGroups.all`, `workspace.getConfiguration`, `onDidChangeConfiguration`, `onDidChangeTextDocument`, `onDidChangeWorkspaceFolders`, `onDidCloseTextDocument`, `registerFileSystemProvider`, `registerTextDocumentContentProvider`. Stops at `new Set(window.tabGroups.all)` (the discover stub is not iterable; a real `tabGroups` is needed). |

Status: still **FAIL (not activated)**. Next slice (2): `workspace.getConfiguration` + `onDidChangeConfiguration` (VH-09), `ConfigurationTarget`, `window.tabGroups`, text-document/editor events (VH-04), `registerFileSystemProvider`/`registerTextDocumentContentProvider` (can start as explicit registration with unsupported behavior only if the extension tolerates it; otherwise implement).

### After slice 2 (same day, re-run)

Slice 2 added: `workspace.getConfiguration` (manifest defaults, global/workspace precedence, `get/has/inspect/update`; updates are forwarded to the IDE as `workspace.configuration.update` notifications), `onDidChangeConfiguration` (real events), `ConfigurationTarget`, `window.tabGroups`, editor/document state and events, `registerFileSystemProvider` / `registerTextDocumentContentProvider` (registry only), `workspace.openTextDocument` (file scheme), `RelativePattern`, `StatusBarAlignment`, and `vscode.version`.

Limitations (do not read as full support):
- Editor/document state is **empty and static** until the IDE pushes state; events exist but never fire yet. `activeTextEditor` is `undefined`, `tabGroups` has one empty group.
- `openTextDocument` reads from **disk**: unsaved IDE edits are invisible to extensions (R-10 data-loss risk for AI edits). Needs the IDE buffer bridge before AI-04/05.
- Registered file-system/content providers are stored but never called yet.

| Mode | Result |
| --- | --- |
| strict | Module loads, `activate()` runs through config, tab groups, file watchers (three `createFileSystemWatcher` calls were caught by the extension), then fails at **`vscode.window.registerWebviewViewProvider`**. This is the expected core API (VH-06). |
| discover (inventory only) | Remaining unsupported: `extensions.all`, `window.createStatusBarItem`, `window.registerUriHandler`, `window.registerWebviewPanelSerializer`, `window.registerWebviewViewProvider`, `workspace.createFileSystemWatcher`. With stubs the activation completes, which proves nothing about behavior and is **not** counted. |

Status: still **FAIL (not activated)**, but the remaining blockers are now the Gate C core: webview view/panel providers, URI handler (login), file watcher, status bar item, `extensions.all`.

**Open decision (needs ADR): `vscode.version`.** It currently returns the host's own version (`0.0.1`), per PRD 5.4/3 #6 (no spoofing). The extension passed its version check with it, but other extensions may gate features on `vscode.version >= 1.x` and degrade or refuse. If that happens, options are: (a) keep honest and accept degraded features, (b) declare an explicit, documented compat level (e.g. "implements the 1.94 API subset listed in this matrix") with the matrix as the evidence. Do not change this silently.

### After slice 3 (same day, re-run)

Slice 3 added (host): `window.registerWebviewViewProvider`, `createWebviewPanel`, `registerWebviewPanelSerializer` (registry only), `webview.asWebviewUri` (→ `https://nanti-resource.localhost/file/<enc path>`), per-extension `localResourceRoots` (default: extension dir + workspace folders), `registerUriHandler` + `uri.handle` routed by extension id (VH-07 partial), `workspace.createFileSystemWatcher` (real `fs.watch`, `.git`/`node_modules` ignored), `window.createStatusBarItem`, `window.showWarningMessage`, `extensions.getExtension/all`, built-in `setContext`, `ExtensionContext.extension`, `ExtensionContext.environmentVariableCollection` (recorded only, not applied to terminals until the terminal API exists).
Slice 3 added (IDE, `crates/ui`): WebView2 child panel in the right-hand area following window resize, `acquireVsCodeApi()` bridge, `nanti-resource` protocol with deny-by-default root enforcement (traversal and symlinks blocked via canonicalize), async host client (reader thread, timeouts).

| Check | Result |
| --- | --- |
| Probe strict (in-process, no stubs) | **`activated`**, zero unsupported APIs reached during activation |
| Probe `--resolve=claudeVSCodeSidebar` | view resolves; 9.3 KB HTML with CSP, script/style via our resource scheme, `localResourceRoots` limited to `webview/` and `resources/`; no errors shown to user |
| Live in `nanti-ui` (real WebView2, isolated profile) | panel renders Claude Code's login screen ("How do you want to log in? Claude.ai Subscription …"); webview↔extension protocol runs (`init`, `get_claude_state`, `launch_claude`, `io_message`, …); no page JS errors |
| Unsupported APIs hit in that live idle session | none |

Not yet exercised (so NOT claimed): login round-trip, sending a prompt, edits/diff, terminals. Known next blockers: `env.openExternal` (needs a user-consent prompt per PRD 7.2 #1 before opening a browser), `env.clipboard`, `window.createTerminal` + terminal events (VH-10, AI-12), `window.showTextDocument`/`applyEdit`/real editor state (AI-04/05), `SecretStorage` (VH-08), `showQuickPick`/`showInputBox`.

Side effects found while probing (and handled):
- On activation the extension writes an IDE lock file to `~/.claude/ide/` so Claude CLI sessions can discover the "IDE". The probe now sandboxes `USERPROFILE/HOME/APPDATA/LOCALAPPDATA`; one stale lock from an unsandboxed run was removed (only that file; the user's own Antigravity locks were untouched).
- The extension itself runs `launch_claude`, which starts the bundled `claude.exe`. Redirecting `USERPROFILE` is NOT a full sandbox for that native binary: it still listed commands/skills that come from the real profile (read-only listing; no credentials entered, no prompt sent). Treat any run of the real extension as touching the real profile.

### First-run findings (before slice 1)

So the first real blockers were: `NotebookCellOutputItem.error` (needs a minimal class), `ExtensionMode` enum, `env.remoteName`, and the missing `ExtensionContext` fields (`globalStorageUri`, likely `storageUri`, `extensionUri`, `extensionMode`, `globalState`, `workspaceState`, `secrets`). Discover mode stops at the first TypeError, so more will surface after each fix; re-run after each slice.

The gap list below is from a static scan of `extension.js` for `.window/.workspace/...` accesses. A static scan can miss aliased or dynamic access and says nothing about whether calls succeed.

Probe note: bundlers (`__toESM`) copy only own keys of the `vscode` module, so unsupported top-level names must exist as own keys (they now do, via a name list in `vscode-api.mjs`); otherwise they appear as `undefined` and fail with a misleading TypeError.

### Gap list (used by the extension, not in the host)

| Namespace | Needed, MISSING |
| --- | --- |
| `window` | `registerWebviewViewProvider`, `createWebviewPanel`, `registerWebviewPanelSerializer`, `registerUriHandler`, `createTerminal`, `terminals`, `activeTerminal`, terminal shell-integration events (`onDidChangeTerminalShellIntegration`, `onDidStartTerminalShellExecution`, `onDidEndTerminalShellExecution`), `activeTextEditor`, `visibleTextEditors`, `showTextDocument`, `tabGroups`, `onDidChangeActiveTextEditor`, `onDidChangeVisibleTextEditors`, `onDidChangeTextEditorSelection`, `createTextEditorDecorationType`, `createStatusBarItem`, `setStatusBarMessage`, `showQuickPick`, `showInputBox`, `showWarningMessage`, `withProgress`, `state`, `activeNotebookEditor` |
| `workspace` | `getConfiguration`, `onDidChangeConfiguration`, `openTextDocument`, `textDocuments`, `onDidOpen/Close/Save/ChangeTextDocument`, `onWillSaveTextDocument`, `applyEdit`, `findFiles`, `asRelativePath`, `getWorkspaceFolder`, `onDidChangeWorkspaceFolders`, `createFileSystemWatcher`, `registerFileSystemProvider`, `registerTextDocumentContentProvider`, `rootPath`, `workspaceFile` |
| `env` | `openExternal`, `clipboard`, `machineId`, `sessionId`, `appName`, `uiKind`, `shell`, `remoteName`, `isTelemetryEnabled`, `onDidChangeTelemetryEnabled` |
| `commands` | `getCommands` |
| `languages` | `getDiagnostics`, `onDidChangeDiagnostics` |
| `extensions` | `getExtension`, `all` |
| `ExtensionContext` | `secrets` (SecretStorage), `globalState`, `workspaceState`, `extensionUri`, `storageUri`, `globalStorageUri` (host context only has `subscriptions`, `extensionPath`) |
| Classes/enums | `EventEmitter`, `ThemeIcon`, `Range`, `Position`, `Selection`, `WorkspaceEdit`, `Uri.parse/joinPath`, `StatusBarAlignment`, … (not visible in the scan; expect more at first activation) |

### Priority order (smallest slice that reaches a visible panel)

1. `ExtensionContext` state + `EventEmitter`/`Uri`/`Range`/`Position` basics, `workspace.getConfiguration` + change events, `extensions.getExtension`, `env.*` constants.
2. `window.registerWebviewViewProvider` + webview message bridge to a WebView2 panel (VH-06).
3. `env.openExternal` + `registerUriHandler` (login round-trip, VH-07), `SecretStorage` (VH-08).
4. Documents/editors: `openTextDocument`, `activeTextEditor`, `applyEdit`, `tabGroups` (AI-04/05).
5. Terminal API (VH-10, AI-12).

## Supported now (tested)

| API | Test |
| --- | --- |
| `commands.registerCommand/executeCommand` | `extension-host/tests/host.test.mjs` |
| `workspace.workspaceFolders`, `workspace.fs.readFile/writeFile/stat` | same |
| `window.showInformationMessage/showErrorMessage`, `createOutputChannel` | same (messages are forwarded to the IDE as notifications) |
| `Disposable`, `Uri.file` | same |

## Registry-only namespaces (2026-12-06)

`extension-host/src/namespaces.mjs` lets extensions that contribute debug, tasks, tests, authentication, language model tools, notebooks, comments and chat activate. Registration returns a Disposable and event members are real emitters, but the IDE never calls anything registered there, and calls that need a backend (`debug.startDebugging`, `tasks.executeTask`, signing in, language model calls) reject or stay `UnsupportedCapability`. Also registry-only: `registerFileDecorationProvider`, `registerTerminalProfileProvider`, `workspace.registerNotebookSerializer`.

Built-in workbench command ids under `testing.`, `workbench.action.`, `workbench.view.`, `editor.action.`, `notebook.`, `terminal.`, `breadcrumbs.`, `list.` and `search.action.` resolve to nothing instead of throwing.

Measuring: `node scripts/compat-store-list.mjs --out=list.txt` builds a list of the most downloaded Open VSX extensions per category, `node scripts/compat-report.mjs --list=list.txt` activates each one (declared `extensionDependencies` are loaded first), and `NANTI_THEME_SWEEP_DIR=<work dir> cargo test -p ui --lib sweep_unpacked` loads every colour theme in the unpacked extensions.

## Hover (2026-12-06)

`languages.registerHoverProvider` is now called. The IDE runs a second extension host (`crates/ui/src/language_host.rs`) that loads installed extensions with code that wake on `onLanguage:` or contribute `languages`, forwards document open, change, save and close, and asks `language.hover` when the pointer rests on a word in the editor for 350 ms (`crates/ui/src/views/hover.rs`). The host activates an extension when a document of one of its languages opens, answers with markdown blocks from every matching provider, and `languages.match` now exists. The card shows paragraphs and code blocks; links and emphasis are shown as plain words. Other provider kinds (completion, definition, code actions) are still registry-only. `tests/fixtures/hover-extension` is a provider that answers every word, used for the live check. Even Better TOML answers through its WASM server but returns nothing without a schema, and its schema catalog download failed in this environment.

## Completion (2026-12-06)

`languages.registerCompletionItemProvider` is now called through the same language host. Typing a word character (after 90 ms) or one of `. : < > / " ' @ #`, or pressing Ctrl+Space, sends `language.complete` (`crates/ui/src/views/completion.rs`); the host asks every provider whose selector matches, passing the trigger character only to providers that registered it, and answers plain data: label, kind, detail, first-line documentation, insert text, `sortText`, `filterText`, range and `additionalTextEdits`. Snippets are reduced to plain text (placeholders keep their default, choices take the first option, variables expand to nothing) and the host also returns the tabstops in visit order. After accepting, the first tabstop is selected, Tab and Shift+Tab walk the others (the last stop is `$0` or the end of the snippet) and Esc, a click or leaving the current stop ends the session. Typing in a placeholder moves the later stops along; mirrors (a repeated `$1`) are not kept in sync. The popup filters locally as the word grows (prefix, then substring, then scattered letters), takes Up/Down/PageUp/PageDown, accepts with Enter or Tab or a click, and closes on Esc, mouse click or leaving the word. `resolveCompletionItem` is not called, and `isIncomplete` lists are re-requested on the next keystroke. `tests/fixtures/hover-extension` also offers crate names for TOML files.

## Go to definition (2026-12-06)

`languages.registerDefinitionProvider` is now called. F12 or Ctrl+click in the editor sends `language.definition` through the language host; the first provider that returns anything wins, and `Location`, `Location[]` and `LocationLink[]` answers are accepted. The IDE jumps to the first location, opening the file when it is another one; a list of several is not shown yet, and nothing happens when no provider answers. Declaration, type definition, implementation and reference providers are still registry-only. The Rust and Go language servers keep their own paths and are not asked. The fixture extension jumps from a word to its first occurrence in a TOML file.

## Media files (2026-12-06)

Opening a `png`, `jpg`, `jpeg`, `gif`, `webp` or `bmp` file shows the picture in the tab, scaled to fit, with its name and size. The wheel zooms around the pointer (up to 32 times), dragging pans, and a double click fits it again. `pdf`, video (`mp4`, `mkv`, `webm`, `mov`, `avi`, `m4v`) and audio (`mp3`, `wav`, `ogg`, `oga`, `opus`, `flac`, `m4a`, `aac`, `weba`) files are opened as `file:` pages in a second native webview laid over the editor area (`crates/ui/src/media_webview.rs`), so the system web engine's own PDF viewer and media player do the work, with seeking and controls. The view is hidden and unloaded when another tab, a menu or the palette is in front, so playback stops. Which codecs play depends on the installed WebView2 (an `mkv` or `avi` may not). If the view cannot be created, a card with an "Open with default app" button stays visible instead. Page links inside a PDF open within the same view; new windows are refused. Nothing is read for these files, and text files have no size limit either. `svg` still opens as text. A custom editor an extension declares for a file pattern (see "Custom editors" below) takes the tab before these viewers.

## Custom editors (2026-12-07)

`window.registerCustomEditorProvider` is real. An installed extension whose manifest has `contributes.customEditors` with `priority` `default` (or none) and a `filenamePattern` selector (`*.ext`, `name.*`, `dir/*.ext`, `**/x`, `{a,b}` alternatives; catch-all patterns such as `*` are ignored) opens matching files as a tab of its own (`crates/ui/src/custom.rs`). The tab runs in the language host: `customEditor.open` activates the extension, then calls `resolveCustomTextEditor(document, panel)` with the file's text document, or `openCustomDocument(uri, ctx)` followed by `resolveCustomEditor(document, panel)`, and the panel's webview is shown in a native webview over the editor area (`crates/ui/src/custom_webview.rs`), served like the chat panel's (`asWebviewUri`, `localResourceRoots`, `acquireVsCodeApi().postMessage` both ways, VS Code theme variables). Each custom tab keeps its own page, so switching tabs hides it without losing its state; closing the tab disposes the panel and the custom document. File > Save and the palette's Save call `saveCustomDocument` when the provider has one. If the editor cannot open, the tab shows the error and an "Open as text" button. Not done: `priority: option` editors and "Reopen With", `workspace.applyEdit` from a custom text editor back into the file, `onDidChangeCustomDocument` edit history, backups, `saveCustomDocumentAs`, `revertCustomDocument`, and Ctrl+S while the page has the keyboard. `tests/fixtures/custom-editor-extension` is a small read-only viewer for `*.nsample` files.

## workspace.applyEdit (2026-12-07)

`workspace.applyEdit(edit)` applies the text edits of a `WorkspaceEdit` to `file:` documents: the host document changes at once and the IDE gets a `workspace.applyEdit` notification with the ranges. An open tab gets the edits as one undoable change; a file that is not open is rewritten on disk. File operations in the edit (`createFile`, `deleteFile`, `renameFile`), non-`file:` URIs, snippet edits and edit metadata (labels, confirmation) are ignored, and the call resolves `true` without waiting for the IDE.

## Built-in languages (2026-12-07)

- `palette::LANGUAGE_LIST` is the one registry: id, name, file patterns. 140+ languages, so no language-support extension is needed for the Select Language Mode picker, the status bar name or the `languageId` sent to extensions.
- `palette::detect_language` matches by exact file name, then path glob, then longest suffix.
- Highlighting uses a tree-sitter grammar where one exists; languages without one borrow a close grammar (`syntax::Language::approximate`, colour only, never syntax errors). Formatters, linters and language servers still come from extensions.

## Quick inputs and status bar items from extensions (2026-12-07)

- `window.showQuickPick`, `window.showInputBox` (with `validateInput`), `createQuickPick` and `createInputBox` are drawn by the IDE in the palette box. Host to IDE: `quickInput.show` / `quickInput.hide`; IDE to host: `quickInput.resolve` with `{ selected: [index] }`, `{ value }` or null when dismissed. Multi-select (`canPickMany`, `canSelectMany`, `picked`) shows a checkbox per row: Space (Ctrl+Space while a filter is typed) or a click ticks, Enter confirms with every ticked item. Not done: `onDidChangeValue` while typing, item buttons, separators are dropped.
- Status bar items of extensions in the language host are shown (left or right, by priority) with `$(icon)` markers removed; a click runs the item's command through `commands.fire`, which answers at once so a command waiting on a quick pick does not block the host.
- `showErrorMessage` / `showWarningMessage` / `showInformationMessage` from the language host go to the status bar message.
- Commands an extension contributes run from the command palette in the language host through `commands.fire` (before, picking one only opened an empty Extension tab); extensions with a webview panel keep the panel route.
- Fixture: `tests/fixtures/device-extension` (a "No Device" item that opens a device pick and an input box), checked live.

## Terminal profiles (2026-12-07)

- The arrow next to the new terminal button lists the shells found on the machine (PowerShell, Windows PowerShell when pwsh exists, Git Bash, Command Prompt, one entry per WSL distribution; the shells in /etc/shells elsewhere) and starts a terminal with the one clicked. "Select Default Profile" sets the shell that New Terminal uses; it is kept whole in `terminal.json` in the config folder. `NANTI_SHELL` still overrides everything.
- Not done: split terminal, profiles from `terminal.integrated.profiles.*` settings, extension-contributed terminal profiles.

## Big files and memory (2026-12-07)

- A file is read straight into the rope through a buffered reader, so opening needs about the size of the file and no second copy (a 383 MB file: peak 502 MB, down from 859 MB). Saving writes the rope chunk by chunk to the temporary file (no whole-text string, peak unchanged at 503 MB, down from 1 GB).
- Syntax highlighting, syntax errors and the outline skip documents over 1.5 MB without copying the text. Format on save skips documents over 8M characters.
- Find in a document over 4M characters runs on its own thread over a shared snapshot of the text, a run of whole lines at a time, stops at 10000 matches, and a new query cancels the old search; the bar shows "Searching..." meanwhile. Matches that straddle the boundary between two runs are not found.

## Text decorations and TextEditor (2026-12-10)

- `window.createTextEditorDecorationType` plus `TextEditor.setDecorations` are drawn in the editor. Host to IDE: `editor.setDecorations { uri, key, style, ranges }` (the full set of one type on one file; an empty list clears it) and `editor.clearDecorations { key }` when the type is disposed. Drawn: `backgroundColor`, `color`, `fontWeight`, `fontStyle`, `textDecoration` (underline, line-through), `border` / `borderColor` (a box), `isWholeLine`, and `after.contentText` with its colour, background and style at the end of the line (also from a range's `renderOptions.after`). Colours are CSS (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`, a few names) or a `ThemeColor` for a short list of editor colours; other theme colours are skipped. The `dark` variant wins over `light`.
- Not drawn: `before` text, gutter icons, overview ruler marks, hover messages, `rangeBehavior`, and positions follow edits only when the extension sets them again (they do, on change events).
- `TextEditor.edit`, `registerTextEditorCommand`'s edit builder, `options`, `viewColumn`, `revealRange`, `show` and `hide` now exist on the editor object; edits go through `workspace.applyEdit`.
- Fixture: `tests/fixtures/decoration-extension` marks `TODO` with a box, tints the line and adds a note after it, checked live while typing.

## Diagnostics from extensions (2026-12-10)

- `languages.createDiagnosticCollection` reports to the IDE: `diagnostics.set { owner, uri, items: [{ s, e, message, severity, source, code }] }` per file (an empty list drops the file) and `diagnostics.clear { owner }` when a collection is cleared or disposed. `languages.getDiagnostics` reads the collections back, `onDidChangeDiagnostics` fires on every change, and collections are iterable.
- The IDE merges them with the built-in syntax check in the Problems panel (also for files that are not open), the status bar count, and squiggles under the range, coloured by severity (error red, warning yellow, information blue, hint grey; the line number turns red for errors). A message shows its source as `[source]`. The language server diagnostics now carry their severity too.
- Not done: related information, tags (unnecessary, deprecated), code actions for a diagnostic, and a hover over a squiggle.
- Fixture: `tests/fixtures/diagnostics-extension` (a word linter), checked live.
