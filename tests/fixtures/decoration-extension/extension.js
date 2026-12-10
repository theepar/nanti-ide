const vscode = require("vscode");

exports.activate = (context) => {
  const mark = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(255, 200, 0, 0.25)",
    color: "#ffcc00",
    fontWeight: "bold",
    border: "1px solid #ffcc00",
  });
  const note = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor("editorCodeLens.foreground"), fontStyle: "italic" },
  });
  const line = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: "rgba(229, 83, 75, 0.15)" });

  const refresh = (editor) => {
    if (!editor) return;
    const doc = editor.document;
    const found = [];
    for (let i = 0; i < doc.lineCount; i++) {
      const at = doc.lineAt(i).text.indexOf("TODO");
      if (at >= 0) found.push({ line: i, range: new vscode.Range(i, at, i, at + 4) });
    }
    editor.setDecorations(mark, found.map((f) => f.range));
    editor.setDecorations(
      note,
      found.map((f) => ({ range: doc.lineAt(f.line).range, renderOptions: { after: { contentText: "  // needs work" } } })),
    );
    editor.setDecorations(line, found.map((f) => doc.lineAt(f.line).range));
  };

  context.subscriptions.push(
    mark,
    note,
    line,
    vscode.window.onDidChangeActiveTextEditor(refresh),
    vscode.workspace.onDidChangeTextDocument(() => refresh(vscode.window.activeTextEditor)),
  );
  refresh(vscode.window.activeTextEditor);
};
