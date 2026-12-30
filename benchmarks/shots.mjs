// Screenshots each chart of results/size.html, for the README and the website.
//
//   node benchmarks/shots.mjs                writes images/{cost,time,tokens}-{light,dark}.png
//   node benchmarks/shots.mjs <directory>    also writes {cost,time,tokens}.png there, in the website's colours
//
// Needs Chrome. Set CHROME to its path if it is not in the usual macOS place.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HERE } from "./lib.mjs";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CHARTS = ["cost", "time", "tokens"];
const WEBSITE = "--surface: #111014; --ink: #f5f1e9; --muted: #b7b2ac; --grid: #2b2930; --port: #f2a24c; --file: #8d8880;";

const page = readFileSync(path.join(HERE, "results", "size.html"), "utf-8");
const work = mkdtempSync(path.join(os.tmpdir(), "shots-"));

function shot(out, index, { theme, width, height, css = "" }) {
  const only = `<style>
main { padding: 0 20px; }
main > :not(#charts), #charts > section:not(:nth-child(${index + 1})) { display: none; }
h2 { margin-top: 16px; }
.tip { display: none !important; }
${css}
</style></head>`;
  const file = path.join(work, "page.html");
  writeFileSync(file, page.replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`).replace("</head>", only));
  execFileSync(CHROME, [
    "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=2",
    `--user-data-dir=${path.join(work, "profile")}`, `--window-size=${width},${height}`, `--screenshot=${out}`, `file://${file}`,
  ], { stdio: "ignore", timeout: 60_000 });
  console.log(out);
}

const [website] = process.argv.slice(2);
mkdirSync(path.join(HERE, "images"), { recursive: true });
CHARTS.forEach((name, index) => {
  for (const theme of ["light", "dark"]) {
    shot(path.join(HERE, "images", `${name}-${theme}.png`), index, { theme, width: 760, height: 480 });
  }
});
if (website) {
  mkdirSync(path.resolve(website), { recursive: true });
  // Narrow and with larger text: the website shows these a third of the page wide, or full width on a phone.
  const css = `:root[data-theme="dark"] { ${WEBSITE} } svg text, .legend { font-size: 14px; } .caption { font-size: 13px; }`;
  CHARTS.forEach((name, index) => {
    shot(path.join(path.resolve(website), `${name}.png`), index, { theme: "dark", width: 500, height: 500, css });
  });
}
rmSync(work, { recursive: true, force: true });
