import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DATA_DIR = path.join(ROOT_DIR, "data");
export const LATEST_FILE = path.join(DATA_DIR, "latest.json");
export const REGIONS_CACHE_FILE = path.join(DATA_DIR, "regions-cache.json");

export const DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest";
export const MAX_RICH_TEXT_LENGTH = 50_000;
export const MAX_TEXT_LENGTH = 191;
export const MAX_URL_LENGTH = 500;
export const MAX_SOURCE_LENGTH = 100;

const LOCAL_ENV_FILE = path.join(ROOT_DIR, ".env");
const DEFAULT_EXPECTED_MIN = 7_000_000;
const DEFAULT_EXPECTED_MAX = 8_000_000;

const parseEnvFile = (filePath) => {
  if (!fs.existsSync(filePath)) return {};
  const result = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    result[key] = trimmed.slice(eqIndex + 1).trim().replace(/^["']|["']$/g, "");
  }
  return result;
};

export const loadConfig = () => {
  const merged = { ...parseEnvFile(LOCAL_ENV_FILE), ...process.env };
  const trackerOrigin = (merged.TRACKER_ORIGIN ?? "").trim().replace(/\/+$/, "");
  const trackerApiBase = (merged.TRACKER_API_BASE ?? (trackerOrigin ? `${trackerOrigin}/api` : ""))
    .trim()
    .replace(/\/+$/, "");

  return {
    trackerOrigin: trackerOrigin || null,
    trackerApiBase: trackerApiBase || null,
    trackerToken: merged.TRACKER_TOKEN?.trim() || null,
    chromeWsUrl: merged.CHROME_WS_URL?.trim() || null,
    geminiApiKey: merged.GEMINI_API_KEY?.trim() || null,
    geminiModel: merged.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
    expectedSalaryMin: Number(merged.EXPECTED_SALARY_MIN) || DEFAULT_EXPECTED_MIN,
    expectedSalaryMax: Number(merged.EXPECTED_SALARY_MAX) || DEFAULT_EXPECTED_MAX,
  };
};
