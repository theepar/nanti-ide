// Builds a list of the most downloaded Open VSX extensions per category, for compat-report.mjs --list=<file>.
//
// usage: node scripts/compat-store-list.mjs [--size=<per category>] [--out=<file>] [Category ...]
import fs from "node:fs";

const args = process.argv.slice(2);
const opt = (name, dflt) => args.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=") ?? dflt;
const size = Number(opt("size", "40"));
const out = opt("out", "");
const picked = args.filter((a) => !a.startsWith("--"));
const categories = picked.length ? picked : ["Themes", "Formatters", "Programming Languages", "Linters", "Snippets", "Other"];

const seen = new Set();
const lines = [];
for (const category of categories) {
  const url = `https://open-vsx.org/api/-/search?category=${encodeURIComponent(category)}&sortBy=downloadCount&sortOrder=desc&size=${size}`;
  const body = await fetch(url).then((r) => r.json());
  lines.push(`# ${category}`);
  for (const e of body.extensions ?? []) {
    const id = `${e.namespace}.${e.name}`;
    if (seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    lines.push(id);
  }
}
const text = lines.join("\n") + "\n";
if (out) fs.writeFileSync(out, text);
else process.stdout.write(text);
