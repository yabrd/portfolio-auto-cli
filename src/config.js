import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_ENV_FILE = path.join(ROOT_DIR, ".env");

const DEFAULT_EXPECTED_MIN = 7_000_000;
const DEFAULT_EXPECTED_MAX = 8_000_000;

export const parseSimpleEnvFile = (filePath) => {
  if (!fs.existsSync(filePath)) return {};
  const result = {};
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const rawVal = trimmed.slice(eqIndex + 1).trim();
    result[key] = rawVal.replace(/^["']|["']$/g, "");
  }
  return result;
};

export const loadConfig = () => {
  const localEnv = parseSimpleEnvFile(LOCAL_ENV_FILE);
  const merged = { ...localEnv, ...process.env };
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
    geminiModel: merged.GEMINI_MODEL?.trim() || "gemini-flash-lite-latest",
    expectedSalaryMin: Number(merged.EXPECTED_SALARY_MIN) || DEFAULT_EXPECTED_MIN,
    expectedSalaryMax: Number(merged.EXPECTED_SALARY_MAX) || DEFAULT_EXPECTED_MAX,
  };
};
