const vscode = require("vscode");

const devices = [
  { label: "Pixel 8", description: "android emulator" },
  { label: "Chrome", description: "web" },
  { label: "Windows", description: "desktop" },
];

exports.activate = (context) => {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 10);
  item.text = "$(device-mobile) No Device";
  item.command = "nantiDevices.select";
  item.show();
  context.subscriptions.push(
    item,
    vscode.commands.registerCommand("nantiDevices.select", async () => {
      const pick = await vscode.window.showQuickPick(devices, { placeHolder: "Select a device to use" });
      if (!pick) return;
      const name = await vscode.window.showInputBox({ prompt: "Name for this run", value: pick.label });
      item.text = `$(device-mobile) ${name || pick.label}`;
    }),
    vscode.commands.registerCommand("nantiDevices.selectMany", async () => {
      const picks = await vscode.window.showQuickPick(
        devices.map((d, i) => ({ ...d, picked: i === 1 })),
        { placeHolder: "Select devices", canPickMany: true },
      );
      if (picks) item.text = `$(device-mobile) ${picks.map((p) => p.label).join("+")}`;
    }),
  );
};
