import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";

const DEFAULT_TIMEOUT_MS = 25_000;

const resolveDevToolsActivePortPath = () => {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome", "DevToolsActivePort");
  }
  return path.join(os.homedir(), ".config", "google-chrome", "DevToolsActivePort");
};

export const resolveBrowserWsEndpoint = (explicitEndpoint) => {
  const fromArg = explicitEndpoint?.trim() || process.env.CHROME_WS_URL?.trim();
  if (fromArg) return fromArg;

  const portFile = resolveDevToolsActivePortPath();
  if (!fs.existsSync(portFile)) {
    throw new Error(
      `DevToolsActivePort tidak ditemukan di "${portFile}". Pastikan Google Chrome terbuka dan Remote Debugging aktif di chrome://inspect/#remote-debugging.`
    );
  }

  const lines = fs
    .readFileSync(portFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw new Error(`Format DevToolsActivePort tidak valid: "${portFile}".`);
  }

  const [port, wsPath] = lines;
  return `ws://127.0.0.1:${port}${wsPath}`;
};

export const connectChrome = async (explicitEndpoint) => {
  const browserWSEndpoint = resolveBrowserWsEndpoint(explicitEndpoint);
  const browser = await puppeteer.connect({
    browserWSEndpoint,
    defaultViewport: null,
  });

  const withPage = async (task) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    try {
      return await task(page);
    } finally {
      await page.close().catch(() => {});
    }
  };

  return {
    browser,
    withPage,
    disconnect: () => browser.disconnect(),
  };
};
