// Renders thumbnail.html to a 1280x720 PNG (YouTube's recommended size, < 2 MB).
//   node tutorial/demo/thumbnail/render.mjs
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(HERE, "..", "..", "noop.js"));
const { chromium } = require("playwright");

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(path.join(HERE, "thumbnail.html")).href);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: path.join(HERE, "thumbnail.png") });
await browser.close();
console.log("wrote", path.join(HERE, "thumbnail.png"));
