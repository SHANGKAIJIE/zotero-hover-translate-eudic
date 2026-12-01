// Probe harness: compile src/modules/lemmatize.ts to CJS and run toLemma on words.
// usage: node scripts/lemma_probe.mjs word1 word2 ...
//        node scripts/lemma_probe.mjs --file words.txt   (one word per line; "word<TAB>expected")
//        node scripts/lemma_probe.mjs --file words.txt --check   (report mismatches only)
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "scripts/.lemma_probe_out");
const args = process.argv.slice(2);
const dataDirIdx = args.indexOf("--data-dir");
const dataDir =
  dataDirIdx >= 0
    ? path.resolve(args[dataDirIdx + 1])
    : path.join(root, "src/data");
mkdirSync(out, { recursive: true });
// package.json has "type": "module"; mark the CJS output dir explicitly.
writeFileSync(path.join(out, "package.json"), '{"type":"commonjs"}\n');
execFileSync(
  process.execPath,
  [
    path.join(root, "node_modules/typescript/bin/tsc"),
    "--target",
    "ES2022",
    "--module",
    "CommonJS",
    "--moduleResolution",
    "node",
    "--resolveJsonModule",
    "--esModuleInterop",
    "--skipLibCheck",
    "--outDir",
    out,
    path.join(root, "src/modules/lemmatize.ts"),
  ],
  { stdio: "inherit" },
);
// tsc copies the JSON data files next to the compiled module only when they
// are missing, so refresh them explicitly to avoid testing a stale table.
for (const f of ["lemma_dict.json", "lemma_known.json"]) {
  mkdirSync(path.join(out, "data"), { recursive: true });
  copyFileSync(path.join(dataDir, f), path.join(out, "data", f));
}
const { toLemma } = createRequire(import.meta.url)(
  path.join(out, "modules/lemmatize.js"),
);

const check = args.includes("--check");
const fileIdx = args.indexOf("--file");
let list = [];
if (fileIdx >= 0) {
  const text = readFileSync(args[fileIdx + 1], "utf8");
  list = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [w, exp] = l.split(/\t|=>|,/).map((s) => s.trim());
      return [w, exp];
    });
} else {
  list = args
    .filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--data-dir")
    .map((w) => [w]);
}

let total = 0,
  bad = 0,
  changed = 0;
for (const [w, exp] of list) {
  const l = toLemma(w);
  const diff = l.toLowerCase() !== w.toLowerCase();
  if (diff) changed++;
  total++;
  const ok = exp ? l.toLowerCase() === exp.toLowerCase() : true;
  if (!ok) bad++;
  if (check && ok) continue;
  const mark = exp ? (ok ? "  " : "✗ ") : diff ? "-> " : "  ";
  console.log(
    `${mark}${w.padEnd(22)} ${l.padEnd(22)}${exp ? "  (expected " + exp + ")" : ""}`,
  );
}
if (check)
  console.log(
    `\n${total - bad}/${total} correct, ${bad} wrong; ${changed}/${total} changed`,
  );
if (check && bad) process.exitCode = 1;
