// Answers every hover on a word with a heading, a paragraph and a code block, so the hover card has something to show.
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
};
