import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { createCodedError, waitForKeypress, writeOut } from "./shared.js";

const DEFAULT_TIMEOUT_MS = 25_000;
const CHROME_UNAVAILABLE_CODES = new Set(["CHROME_NOT_READY", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND"]);
const CHROME_UNAVAILABLE_PATTERN = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up/i;

const isChromeUnavailableError = (error) => {
  const code = error?.code ?? error?.cause?.code ?? "";
  if (CHROME_UNAVAILABLE_CODES.has(code)) return true;
  return CHROME_UNAVAILABLE_PATTERN.test(String(error?.message ?? ""));
};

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
    throw createCodedError(
      `DevToolsActivePort tidak ditemukan di "${portFile}". Pastikan Google Chrome terbuka dan Remote Debugging aktif di chrome://inspect/#remote-debugging.`,
      "CHROME_NOT_READY"
    );
  }

  const lines = fs
    .readFileSync(portFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw createCodedError(`Format DevToolsActivePort tidak valid: "${portFile}".`, "CHROME_NOT_READY");
  }

  const [port, wsPath] = lines;
  return `ws://127.0.0.1:${port}${wsPath}`;
};

const waitForRetryOrCancel = () =>
  waitForKeypress((str, key) => {
    if (key?.name === "return" || key?.name === "enter" || str === "\r" || str === "\n") {
      return true;
    }
    if (
      key?.name === "escape" ||
      key?.name === "backspace" ||
      (key?.ctrl && key?.name === "c") ||
      str === "\x1b" ||
      str === "\b" ||
      str === "\x7f" ||
      str === "\x03"
    ) {
      return false;
    }
    return undefined;
  });

const promptChromeReady = async () => {
  writeOut("");
  writeOut("[!] Google Chrome belum terdeteksi atau Remote Debugging belum aktif.");
  writeOut("    1. Buka Google Chrome");
  writeOut("    2. Pastikan Remote Debugging ON di chrome://inspect/#remote-debugging");
  writeOut("       (jika sudah ON, matikan lalu nyalakan lagi untuk refresh port)");
  writeOut("    Tekan [Enter] untuk coba lagi, atau [Esc] / [Backspace] untuk batal...");

  const shouldRetry = await waitForRetryOrCancel();
  if (!shouldRetry) {
    throw createCodedError("Dibatalkan oleh pengguna.", "USER_CANCELLED");
  }
  writeOut("Mencoba menghubungkan ulang ke Google Chrome...");
};

export const connectChrome = async (explicitEndpoint) => {
  let browser = null;

  while (!browser) {
    try {
      const browserWSEndpoint = resolveBrowserWsEndpoint(explicitEndpoint);
      browser = await puppeteer.connect({
        browserWSEndpoint,
        defaultViewport: null,
      });
    } catch (error) {
      if (!isChromeUnavailableError(error)) throw error;

      if (!process.stdin.isTTY) {
        throw new Error(
          "Google Chrome belum terdeteksi atau Remote Debugging belum aktif. Buka Google Chrome dan aktifkan chrome://inspect/#remote-debugging."
        );
      }

      await promptChromeReady();
    }
  }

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
