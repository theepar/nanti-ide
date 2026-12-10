const vscode = require("vscode");

const RULES = [
  { word: "bad", severity: vscode.DiagnosticSeverity.Warning, message: "avoid this word" },
  { word: "FIXME", severity: vscode.DiagnosticSeverity.Error, message: "unresolved FIXME" },
  { word: "note", severity: vscode.DiagnosticSeverity.Information, message: "just a note" },
];

exports.activate = (context) => {
  const collection = vscode.languages.createDiagnosticCollection("sample-lint");
  const lint = (doc) => {
    const found = [];
    for (let line = 0; line < doc.lineCount; line++) {
      const text = doc.lineAt(line).text;
      for (const rule of RULES) {
        const at = text.indexOf(rule.word);
        if (at >= 0) {
          const d = new vscode.Diagnostic(new vscode.Range(line, at, line, at + rule.word.length), rule.message, rule.severity);
          d.source = "sample-lint";
          found.push(d);
        }
      }
    }
    collection.set(doc.uri, found);
  };
  context.subscriptions.push(
    collection,
    vscode.workspace.onDidOpenTextDocument(lint),
    vscode.workspace.onDidChangeTextDocument((e) => lint(e.document)),
  );
  for (const doc of vscode.workspace.textDocuments) lint(doc);
  if (vscode.window.activeTextEditor) lint(vscode.window.activeTextEditor.document);
};
