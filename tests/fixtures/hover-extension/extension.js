// Answers every hover on a word with a heading, a paragraph and a code block, and offers a few crate names as
// completions and jumps from a word to its first occurrence, so the hover card, the completion popup and go to
// definition have something to show.
const vscode = require("vscode");

exports.activate = (context) => {
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(["toml", "rust"], {
      provideHover(document, position) {
        const range = document.getWordRangeAtPosition(position);
        if (!range) return undefined;
        const word = document.getText(range);
        return new vscode.Hover(
          [
            new vscode.MarkdownString(`### ${word}\n\nA **${word}** in \`${document.languageId}\` at line ${position.line + 1}.`),
            { language: document.languageId, value: `${word} = "example"` },
          ],
          range,
        );
      },
    }),
  );
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider("toml", {
      provideCompletionItems(document, position) {
        const crates = [
          ["serde", "Serialization framework", "1.0"],
          ["serde_json", "JSON support for serde", "1.0"],
          ["tokio", "Async runtime", "1"],
          ["toml_edit", "Format-preserving TOML editor", "0.22"],
        ];
        const items = crates.map(([name, detail, version], i) => {
          const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Module);
          item.detail = detail;
          item.documentation = new vscode.MarkdownString(`**${name}** on crates.io`);
          item.insertText = new vscode.SnippetString(`${name} = "\${1:${version}}"`);
          item.sortText = String(i).padStart(2, "0");
          return item;
        });
        const table = new vscode.CompletionItem("dep-table", vscode.CompletionItemKind.Snippet);
        table.detail = "Dependency with features";
        table.insertText = new vscode.SnippetString('${1:name} = { version = "${2:1}", features = [${3}] }$0');
        table.sortText = "99";
        items.push(table);
        return new vscode.CompletionList(items, false);
      },
    }),
  );
  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider("toml", {
      provideDefinition(document, position) {
        const range = document.getWordRangeAtPosition(position);
        if (!range) return undefined;
        const word = document.getText(range);
        const first = document.positionAt(document.getText().indexOf(word));
        return new vscode.Location(document.uri, new vscode.Range(first, first.translate(0, word.length)));
      },
    }),
  );
};
