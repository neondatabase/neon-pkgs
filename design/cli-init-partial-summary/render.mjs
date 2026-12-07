// node render.mjs <in.txt> <out.png> [title]
import { readFileSync } from "node:fs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const [, , input, output, title = "Terminal — my-app (synthetic)"] = process.argv;
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const text = readFileSync(input, "utf8").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
const html = `<html><body style="margin:0;background:#1e1e1e"><div style="padding:8px 12px;background:#333;color:#ccc;font:12px sans-serif">${esc(title)}</div><pre style="margin:0;padding:16px 20px;color:#e6e6e6;font:14px/1.45 'DejaVu Sans Mono',monospace;white-space:pre">${esc(text)}</pre></body></html>`;
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome" });
const page = await browser.newPage({ viewport: { width: 820, height: 200 } });
await page.setContent(html);
await page.screenshot({ path: output, fullPage: true });
await browser.close();
