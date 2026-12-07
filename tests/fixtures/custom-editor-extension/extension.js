// A read-only custom editor for *.nsample files: shows the file's lines and answers a ping from the page, so the
// webview, its messages and the file's text can all be seen working.
const vscode = require("vscode");
const fs = require("fs");

const page = (name, text) => `<!DOCTYPE html>
<html><body style="font-family:sans-serif;padding:24px">
<h2 id="title">${name}</h2>
<pre id="text" style="font-size:16px">${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>
<button id="ping" style="padding:8px 16px;font-size:14px">Ping the extension</button>
<p id="answer">no answer yet</p>
<script>
  const vscode = acquireVsCodeApi();
  document.getElementById("ping").onclick = () => vscode.postMessage({ type: "ping", at: 1 });
  window.addEventListener("message", (e) => { document.getElementById("answer").textContent = "extension said: " + JSON.stringify(e.data); });
</script>
</body></html>`;

exports.activate = (context) => {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider("nanti.sample", {
      openCustomDocument: (uri) => ({ uri, dispose() {} }),
      resolveCustomEditor(document, panel) {
        panel.webview.options = { enableScripts: true };
        panel.webview.html = page(document.uri.path.split("/").pop(), fs.readFileSync(document.uri.fsPath, "utf8"));
        panel.webview.onDidReceiveMessage((m) => panel.webview.postMessage({ pong: m.type }));
      },
    }),
  );
};
