import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DATA_DIR = path.join(ROOT_DIR, "data");
export const LATEST_FILE = path.join(DATA_DIR, "latest.json");
export const REGIONS_CACHE_FILE = path.join(DATA_DIR, "regions-cache.json");
export const GEMINI_KEYS_FILE = path.join(ROOT_DIR, "gemini-keys.json");

export const DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest";
export const MAX_RICH_TEXT_LENGTH = 50_000;
export const MAX_TEXT_LENGTH = 191;
export const MAX_URL_LENGTH = 500;
export const MAX_SOURCE_LENGTH = 100;

const LOCAL_ENV_FILE = path.join(ROOT_DIR, ".env");
const DEFAULT_EXPECTED_MIN = 7_000_000;
const DEFAULT_EXPECTED_MAX = 8_000_000;
const PLACEHOLDER_KEY_PATTERN = /GANTI_DENGAN_KEY|YOUR_API_KEY|REPLACE_ME/i;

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

export const loadGeminiKeysConfig = (filePath = GEMINI_KEYS_FILE) => {
  const resolvedPath = filePath || GEMINI_KEYS_FILE;
  if (!fs.existsSync(resolvedPath)) {
    return {
      filePath: resolvedPath,
      exists: false,
      defaultModel: DEFAULT_GEMINI_MODEL,
      keys: [],
      error: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  } catch (error) {
    return {
      filePath: resolvedPath,
      exists: true,
      defaultModel: DEFAULT_GEMINI_MODEL,
      keys: [],
      error: error?.message ?? "JSON tidak valid",
    };
  }

  const isTopLevelArray = Array.isArray(parsed);
  if (!isTopLevelArray && (!parsed || typeof parsed !== "object")) {
    return {
      filePath: resolvedPath,
      exists: true,
      defaultModel: DEFAULT_GEMINI_MODEL,
      keys: [],
      error: "Root JSON harus berupa objek atau array",
    };
  }

  const defaultModel = (!isTopLevelArray && typeof parsed.model === "string" && parsed.model.trim()) || DEFAULT_GEMINI_MODEL;
  const rawList = isTopLevelArray ? parsed : Array.isArray(parsed.keys) ? parsed.keys : [];
  const seenKeys = new Set();
  const keys = [];

  for (let idx = 0; idx < rawList.length; idx += 1) {
    const entry = rawList[idx];
    const isString = typeof entry === "string";
    if (!isString && (!entry || typeof entry !== "object")) continue;
    if (!isString && entry.enabled === false) continue;

    const apiKey = String(isString ? entry : entry.apiKey ?? entry.key ?? "").trim();
    if (!apiKey || PLACEHOLDER_KEY_PATTERN.test(apiKey) || seenKeys.has(apiKey)) continue;
    seenKeys.add(apiKey);

    const label = (!isString && typeof entry.label === "string" && entry.label.trim()) || `key-${keys.length + 1}`;
    const model = (!isString && typeof entry.model === "string" && entry.model.trim()) || defaultModel;
    keys.push({ label, apiKey, model });
  }

  return {
    filePath: resolvedPath,
    exists: true,
    defaultModel,
    keys,
    error: null,
  };
};

export const loadConfig = () => {
  const merged = { ...parseEnvFile(LOCAL_ENV_FILE), ...process.env };
  const trackerOrigin = (merged.TRACKER_ORIGIN ?? "").trim().replace(/\/+$/, "");
  const trackerApiBase = (merged.TRACKER_API_BASE ?? (trackerOrigin ? `${trackerOrigin}/api` : ""))
    .trim()
    .replace(/\/+$/, "");
  const rawGeminiKeysFile = merged.GEMINI_KEYS_FILE?.trim();

  return {
    trackerOrigin: trackerOrigin || null,
    trackerApiBase: trackerApiBase || null,
    trackerToken: merged.TRACKER_TOKEN?.trim() || null,
    chromeWsUrl: merged.CHROME_WS_URL?.trim() || null,
    geminiKeysFile: rawGeminiKeysFile ? path.resolve(ROOT_DIR, rawGeminiKeysFile) : GEMINI_KEYS_FILE,
    expectedSalaryMin: Number(merged.EXPECTED_SALARY_MIN) || DEFAULT_EXPECTED_MIN,
    expectedSalaryMax: Number(merged.EXPECTED_SALARY_MAX) || DEFAULT_EXPECTED_MAX,
  };
};
