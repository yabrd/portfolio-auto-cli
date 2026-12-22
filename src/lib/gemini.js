import { GEMINI_KEYS_FILE, MAX_RICH_TEXT_LENGTH, loadGeminiKeysConfig } from "./config.js";
import { createCodedError } from "./shared.js";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const GEMINI_TIMEOUT_MS = 30_000;
const MAX_INPUT_LENGTH = 20_000;
const INVALID_KEY_BODY_PATTERN = /API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED/i;

const SYSTEM_PROMPT = [
  "Kamu adalah asisten perapihan deskripsi lowongan kerja untuk tracker lamaran berbahasa Indonesia.",
  "Tugasmu: terima teks/HTML deskripsi lowongan (bisa berbahasa Inggris, Indonesia, atau campuran), lalu hasilkan HTML bersih dalam Bahasa Indonesia yang profesional dan konsisten.",
  "Aturan ketat:",
  "1. Terjemahkan seluruh kalimat berbahasa Inggris ke Bahasa Indonesia yang natural dan profesional. Pertahankan istilah teknis standar industri (misal: Backend, Frontend, Fullstack, REST API, Node.js, Vue.js, React, SQL, Docker, Git, CI/CD, Microservices, Agile).",
  "2. Gunakan struktur bagian yang rapi dengan pola heading <p><strong>...</strong></p> diikuti <p> atau <ul><li>...</li></ul>, misalnya: Deskripsi Pekerjaan, Tanggung Jawab Utama, Kualifikasi Minimum, Kualifikasi Tambahan, Benefit (hanya sertakan bagian yang memang ada pada teks sumber; DILARANG mengarang informasi baru).",
  "3. Tag HTML yang diizinkan HANYA: <p>, <br />, <strong>, <em>, <ul>, <ol>, <li>.",
  "4. Kembalikan HANYA HTML mentah tanpa markdown code fence (jangan bungkus dengan ```html) dan tanpa penjelasan tambahan.",
].join("\n");

const maskApiKey = (apiKey) => {
  const value = String(apiKey ?? "");
  return value.length <= 4 ? "***" : `...${value.slice(-4)}`;
};

const formatKeyTag = (entry) => `${entry.label} (${maskApiKey(entry.apiKey)})`;

const hasVisibleHtmlText = (html) =>
  String(html ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim().length > 0;

const requestGeminiGenerate = async (cleanedInput, entry) => {
  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(entry.model)}:generateContent`;
  const response = await fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "X-goog-api-key": entry.apiKey,
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: "user",
          parts: [{ text: cleanedInput.slice(0, MAX_INPUT_LENGTH) }],
        },
      ],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 4096,
      },
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    const error = createCodedError(`Gemini API HTTP ${response.status}: ${errText.slice(0, 200)}`, "GEMINI_HTTP_ERROR");
    error.status = response.status;
    error.body = errText;
    throw error;
  }

  const json = await response.json();
  const parts = json?.candidates?.[0]?.content?.parts ?? [];
  const output = parts
    .filter((part) => !part?.thought && typeof part?.text === "string")
    .map((part) => part.text)
    .join("");

  return output
    .trim()
    .replace(/^```(?:html)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
};

const classifyGeminiError = (error) => {
  const status = error?.status ?? 0;
  if (status === 429) {
    return { kind: "quota", disableKey: true, reason: "quota habis (429)" };
  }
  if (status === 401 || status === 403 || (status === 400 && INVALID_KEY_BODY_PATTERN.test(error?.body ?? ""))) {
    return { kind: "invalid", disableKey: true, reason: `API key tidak valid (${status})` };
  }
  if (status >= 500 || status === 0) {
    return { kind: "transient", disableKey: false, reason: status ? `server error (${status})` : "timeout/jaringan" };
  }
  return { kind: "fatal", disableKey: false, reason: `HTTP ${status}` };
};

export const createGeminiTranslator = ({ keysFile = GEMINI_KEYS_FILE, onLog, onWarn, onAllKeysExhausted } = {}) => {
  let config = loadGeminiKeysConfig(keysFile);
  let activeIndex = 0;
  let fallbackMode = false;
  const disabledKeys = new Map();

  const findNextUsableIndex = (excludedKeys) => {
    const total = config.keys.length;
    for (let offset = 0; offset < total; offset += 1) {
      const idx = (activeIndex + offset) % total;
      const keyValue = config.keys[idx].apiKey;
      if (!disabledKeys.has(keyValue) && !excludedKeys.has(keyValue)) {
        return idx;
      }
    }
    return -1;
  };

  const countUsableKeys = () => config.keys.filter((entry) => !disabledKeys.has(entry.apiKey)).length;

  const reload = () => {
    config = loadGeminiKeysConfig(keysFile);
    if (config.error) {
      return { usableCount: 0, error: config.error };
    }

    const activeKeySet = new Set(config.keys.map((entry) => entry.apiKey));
    for (const keyValue of [...disabledKeys.keys()]) {
      if (!activeKeySet.has(keyValue)) {
        disabledKeys.delete(keyValue);
      }
    }

    let usableCount = countUsableKeys();
    if (usableCount === 0) {
      let clearedQuotaCount = 0;
      for (const [keyValue, info] of [...disabledKeys.entries()]) {
        if (info.kind === "quota") {
          disabledKeys.delete(keyValue);
          clearedQuotaCount += 1;
        }
      }
      if (clearedQuotaCount > 0) {
        onLog?.("  [Gemini] Tidak ada key baru ditambahkan, mencoba ulang key yang sebelumnya kena limit (429)...");
        usableCount = countUsableKeys();
      }
    }

    activeIndex = 0;
    return { usableCount, error: null };
  };

  const translate = async (rawHtml) => {
    const cleanedInput = String(rawHtml ?? "").trim();
    if (!cleanedInput) {
      return { html: null, translated: false, reason: "empty_input" };
    }

    const safeFallback = cleanedInput.slice(0, MAX_RICH_TEXT_LENGTH);
    if (fallbackMode || config.keys.length === 0) {
      return { html: safeFallback, translated: false, reason: fallbackMode ? "fallback" : "no_keys" };
    }

    const transientFailedKeys = new Set();

    while (true) {
      const nextIndex = findNextUsableIndex(transientFailedKeys);

      if (nextIndex === -1) {
        if (transientFailedKeys.size > 0) {
          onWarn?.("  [WARN] Semua key aktif gagal sementara (timeout/5xx), memakai deskripsi asli.");
          return { html: safeFallback, translated: false, reason: "transient_error" };
        }

        if (typeof onAllKeysExhausted !== "function") {
          fallbackMode = true;
          onWarn?.("  [WARN] Semua Gemini API key habis/tidak valid, sisa loker memakai deskripsi asli.");
          return { html: safeFallback, translated: false, reason: "exhausted" };
        }

        while (true) {
          const action = await onAllKeysExhausted({
            keysFile: config.filePath,
            totalKeys: config.keys.length,
            disabledCount: disabledKeys.size,
          });

          if (action === "cancel") {
            throw createCodedError("Dibatalkan oleh pengguna.", "USER_CANCELLED");
          }

          if (action === "fallback") {
            fallbackMode = true;
            return { html: safeFallback, translated: false, reason: "fallback" };
          }

          const reloaded = reload();
          if (reloaded.error) {
            onWarn?.(`  [WARN] Gagal membaca ${config.filePath}: ${reloaded.error}`);
            continue;
          }
          if (reloaded.usableCount > 0) {
            onLog?.(`  [Gemini] Reload berhasil (${reloaded.usableCount} key siap digunakan), melanjutkan translate...`);
            break;
          }
          onWarn?.(`  [WARN] Belum ada key valid yang siap dipakai di ${config.filePath}.`);
        }
        continue;
      }

      activeIndex = nextIndex;
      const entry = config.keys[activeIndex];

      try {
        const formatted = await requestGeminiGenerate(cleanedInput, entry);
        if (!hasVisibleHtmlText(formatted)) {
          onWarn?.(`  [WARN] Respons Gemini (${formatKeyTag(entry)}) kosong, memakai deskripsi asli.`);
          return { html: safeFallback, translated: false, reason: "empty_output" };
        }
        return { html: formatted.slice(0, MAX_RICH_TEXT_LENGTH), translated: true, reason: null };
      } catch (error) {
        const classified = classifyGeminiError(error);

        if (classified.disableKey) {
          disabledKeys.set(entry.apiKey, { kind: classified.kind, reason: classified.reason });
          const remaining = countUsableKeys();
          if (remaining > 0) {
            const nextKeyIndex = findNextUsableIndex(transientFailedKeys);
            const nextEntry = nextKeyIndex >= 0 ? config.keys[nextKeyIndex] : null;
            onWarn?.(
              `  [Gemini] ${formatKeyTag(entry)} ${classified.reason} -> pindah ke ${nextEntry ? formatKeyTag(nextEntry) : "key berikutnya"}...`
            );
          } else {
            onWarn?.(`  [Gemini] ${formatKeyTag(entry)} ${classified.reason} (tidak ada key cadangan tersisa).`);
          }
          continue;
        }

        if (classified.kind === "transient") {
          transientFailedKeys.add(entry.apiKey);
          onWarn?.(`  [Gemini] ${formatKeyTag(entry)} ${classified.reason}, mencoba key cadangan...`);
          continue;
        }

        onWarn?.(`  [WARN] Translate gagal (${formatKeyTag(entry)} - ${classified.reason}), memakai deskripsi asli.`);
        return { html: safeFallback, translated: false, reason: "fatal_error" };
      }
    }
  };

  return {
    get keysFile() {
      return config.filePath;
    },
    get hasConfigError() {
      return Boolean(config.error);
    },
    get configError() {
      return config.error;
    },
    get hasKeys() {
      return config.keys.length > 0;
    },
    get keyCount() {
      return config.keys.length;
    },
    get defaultModel() {
      return config.defaultModel;
    },
    reload,
    translate,
  };
};
