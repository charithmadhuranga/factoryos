// Renders cover.html to a 1080x1920 cover for YouTube Shorts, TikTok and Reels.
//   node tutorial/shorts/cover/render.mjs
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(HERE, "..", "..", "noop.js"));
const { chromium } = require("playwright");

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(path.join(HERE, "cover.html")).href);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: path.join(HERE, "cover.png") });
await browser.close();
console.log("wrote", path.join(HERE, "cover.png"));
