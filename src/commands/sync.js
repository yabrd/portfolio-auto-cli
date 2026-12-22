import fs from "node:fs";
import path from "node:path";
import { connectChrome } from "../lib/browser.js";
import { LATEST_FILE, loadConfig } from "../lib/config.js";
import { createGeminiTranslator } from "../lib/gemini.js";
import { cleanCanonicalUrl, normalizeText, waitForKeypress, writeErr, writeOut } from "../lib/shared.js";

const FETCH_TIMEOUT_MS = 15_000;
const LINKEDIN_ALLOWED_STAGES = new Set(["applied", "interview"]);

const STATUS_RANK = Object.freeze({
  WISHLIST: 0,
  APPLIED: 1,
  SCREENING: 2,
  ASSESSMENT: 3,
  INTERVIEW: 4,
  OFFERING: 5,
  ACCEPTED: 6,
  REJECTED: 10,
  WITHDRAWN: 10,
  GHOSTED: 10,
});

const parseSyncArgs = (argv) => ({
  dryRun: !argv.includes("--apply") || argv.includes("--dry-run"),
  skipTranslate: argv.includes("--no-translate"),
  ws: argv.find((arg) => arg.startsWith("--ws="))?.slice("--ws=".length).trim() ?? null,
});

const normalizeKeyPart = (value) =>
  normalizeText(value)
    .replace(/\b(pt|cv|tbk|persero|official|indonesia)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const extractPortalJobId = (rawUrl) => {
  if (!rawUrl) return null;
  const glintsUuid = rawUrl.match(/glints\.com\/.*\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (glintsUuid) return `glints:${glintsUuid[1].toLowerCase()}`;
  const jobstreetId = rawUrl.match(/jobstreet\.com\/.*\/job\/(\d+)/i);
  if (jobstreetId) return `jobstreet:${jobstreetId[1]}`;
  const linkedinId = rawUrl.match(/linkedin\.com\/jobs\/view\/(\d+)/i);
  if (linkedinId) return `linkedin:${linkedinId[1]}`;
  return null;
};

const getAccessTokenFromChrome = async (trackerOrigin, ws) => {
  const client = await connectChrome(ws);
  try {
    return await client.withPage(async (page) => {
      await page.goto(`${trackerOrigin}/api/health`, { waitUntil: "domcontentloaded" });

      const tokenResult = await page.evaluate(async () => {
        const res = await fetch("/api/auth/refresh", { method: "POST", credentials: "include" });
        const json = await res.json().catch(() => null);
        return {
          ok: res.ok,
          status: res.status,
          token: json?.data?.access_token ?? json?.data?.accessToken ?? null,
        };
      });

      if (!tokenResult.ok || !tokenResult.token) {
        throw new Error(
          `Gagal mengambil sesi token ${trackerOrigin} (HTTP ${tokenResult.status}). Pastikan sudah login di Chrome atau isi TRACKER_TOKEN di .env.`
        );
      }

      return tokenResult.token;
    });
  } finally {
    await client.disconnect().catch(() => {});
  }
};

const trackerFetch = async (apiBase, token, endpoint, options = {}) => {
  const response = await fetch(`${apiBase}${endpoint}`, {
    ...options,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers ?? {}),
    },
  });

  const json = await response.json().catch(() => null);
  if (!response.ok) {
    const details = json?.errors ? ` (${json.errors.map((e) => `${e.field}: ${e.message}`).join("; ")})` : "";
    throw new Error(`HTTP ${response.status} ${endpoint}: ${json?.message ?? "Request gagal"}${details}`);
  }
  return json;
};

const fetchAllExistingApplications = async (apiBase, token) => {
  const all = [];
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    const json = await trackerFetch(apiBase, token, `/job-applications?page=${page}&limit=100`);
    const rows = Array.isArray(json?.data) ? json.data : [];
    all.push(...rows);
    totalPages = Number(json?.meta?.totalPages ?? json?.meta?.total_pages) || 1;
    page += 1;
  }

  return all;
};

const buildExistingIndex = (existingRows) => {
  const byUrl = new Map();
  const byPortalId = new Map();
  const byCompanyPosition = new Map();
  const matchedIds = new Set();

  for (const row of existingRows) {
    const urlKey = cleanCanonicalUrl(row.job_url)?.toLowerCase();
    if (urlKey) byUrl.set(urlKey, row);

    const portalId = extractPortalJobId(row.job_url);
    if (portalId) byPortalId.set(portalId, row);

    const cpKey = `${normalizeKeyPart(row.company_name)}::${normalizeKeyPart(row.position)}`;
    const group = byCompanyPosition.get(cpKey) ?? [];
    group.push(row);
    byCompanyPosition.set(cpKey, group);
  }

  const findMatch = (record) => {
    const urlKey = cleanCanonicalUrl(record.payload.job_url)?.toLowerCase();
    if (urlKey && byUrl.has(urlKey)) {
      const hit = byUrl.get(urlKey);
      matchedIds.add(hit.id);
      return hit;
    }

    const portalId = extractPortalJobId(record.payload.job_url);
    if (portalId && byPortalId.has(portalId)) {
      const hit = byPortalId.get(portalId);
      matchedIds.add(hit.id);
      return hit;
    }

    const cpKey = `${normalizeKeyPart(record.payload.company_name)}::${normalizeKeyPart(record.payload.position)}`;
    const candidates = byCompanyPosition.get(cpKey);
    if (candidates?.length) {
      const hit = candidates.find((row) => !matchedIds.has(row.id)) ?? candidates[0];
      matchedIds.add(hit.id);
      return hit;
    }

    return null;
  };

  return { findMatch };
};

const shouldUpdateStatus = (existingStatus, incomingStatus) => {
  if (!incomingStatus || existingStatus === incomingStatus) return false;
  return (STATUS_RANK[incomingStatus] ?? 0) > (STATUS_RANK[existingStatus] ?? 0);
};

const shouldUpgradeJobUrl = (existingUrl, incomingUrl) => {
  if (!incomingUrl) return false;
  if (!existingUrl) return true;
  return existingUrl.includes("/user/applications/") && incomingUrl.includes("/opportunities/jobs/");
};

const shouldBackfillDescription = (existingDescription, incomingDescription) =>
  !String(existingDescription ?? "").trim() && Boolean(String(incomingDescription ?? "").trim());

const formatPatchChanges = (patch, existing) =>
  Object.entries(patch)
    .map(([key, value]) => {
      if (key === "job_description") {
        return `job_description: kosong -> diisi (${String(value ?? "").length} karakter)`;
      }
      return `${key}: ${existing[key] ?? "-"} -> ${value}`;
    })
    .join(", ");

const formatAppliedPatch = (patch) =>
  Object.entries(patch)
    .map(([key, value]) => (key === "job_description" ? "job_description=diisi" : `${key}=${value}`))
    .join(", ");

const promptAllKeysExhausted = async ({ keysFile, totalKeys, disabledCount }) => {
  if (!process.stdin.isTTY) {
    writeErr("  [WARN] Semua Gemini API key habis/tidak valid (non-TTY), sisa loker memakai deskripsi asli.");
    return "fallback";
  }

  writeOut("");
  writeOut(`[!] Semua Gemini API key di ${path.basename(keysFile)} habis atau tidak valid (${disabledCount}/${totalKeys} key).`);
  writeOut(`    File: ${keysFile}`);
  writeOut("    - Tambahkan key baru di file tersebut lalu tekan [Enter] untuk reload & lanjut");
  writeOut("    - Tekan [F] untuk lanjut simpan sisa loker pakai deskripsi asli (tanpa translate)");
  writeOut("    - Tekan [Esc] / [Backspace] untuk berhenti (sisa loker bisa di-sync ulang nanti)");

  return waitForKeypress((str, key) => {
    if (key?.name === "return" || key?.name === "enter" || str === "\r" || str === "\n") {
      return "reload";
    }
    if (key?.name === "f" || str === "f" || str === "F") {
      return "fallback";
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
      return "cancel";
    }
    return undefined;
  });
};

const isEligibleForSync = (record) => {
  if ((record.payload?.source ?? "").toLowerCase() === "linkedin") {
    return LINKEDIN_ALLOWED_STAGES.has((record.meta?.statusRaw ?? "").toLowerCase());
  }
  return true;
};

export const runSyncCommand = async (argv) => {
  const { dryRun, skipTranslate, ws } = parseSyncArgs(argv);
  const config = loadConfig();

  if (!config.trackerOrigin || !config.trackerApiBase) {
    throw new Error("TRACKER_ORIGIN belum diatur di .env. Salin .env.example menjadi .env lalu isi TRACKER_ORIGIN.");
  }

  if (!fs.existsSync(LATEST_FILE)) {
    throw new Error(`File ${LATEST_FILE} belum ada. Jalankan "npm run pull" terlebih dahulu.`);
  }

  const snapshot = JSON.parse(fs.readFileSync(LATEST_FILE, "utf8"));
  const allRecords = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const eligible = allRecords.filter(isEligibleForSync);
  const filteredOut = allRecords.length - eligible.length;

  writeOut(`Mode: ${dryRun ? "DRY-RUN (preview saja, tidak mengubah database)" : "APPLY (menulis ke tracker API)"}`);
  writeOut(`Target API: ${config.trackerApiBase}`);

  const token = config.trackerToken || (await getAccessTokenFromChrome(config.trackerOrigin, ws || config.chromeWsUrl));
  const existingRows = await fetchAllExistingApplications(config.trackerApiBase, token);
  const existingIndex = buildExistingIndex(existingRows);

  const toCreate = [];
  const toUpdate = [];
  const skipped = [];

  for (const record of eligible) {
    const matched = existingIndex.findMatch(record);
    if (!matched) {
      toCreate.push(record);
      continue;
    }

    const patch = {};
    if (shouldUpdateStatus(matched.status, record.payload.status)) patch.status = record.payload.status;
    if (shouldUpgradeJobUrl(matched.job_url, record.payload.job_url)) patch.job_url = record.payload.job_url;
    if (shouldBackfillDescription(matched.job_description, record.payload.job_description)) {
      patch.job_description = record.payload.job_description;
    }

    if (Object.keys(patch).length > 0) {
      toUpdate.push({ record, existing: matched, patch });
    } else {
      skipped.push({ record, existing: matched });
    }
  }

  const backfillCount = toUpdate.filter(({ patch }) => Boolean(patch.job_description)).length;

  writeOut("");
  writeOut("=== Rencana Sinkronisasi ===");
  writeOut(`- Total eksisting di tracker: ${existingRows.length}`);
  writeOut(`- Kandidat dari latest.json: ${eligible.length} (${filteredOut} LinkedIn belum dilamar diabaikan)`);
  writeOut(`- [CREATE] Loker baru: ${toCreate.length}`);
  writeOut(
    `- [UPDATE] Perubahan status/URL/deskripsi: ${toUpdate.length}${backfillCount > 0 ? ` (${backfillCount} backfill deskripsi kosong)` : ""}`
  );
  writeOut(`- [SKIP] Sudah sinkron: ${skipped.length}`);

  if (toCreate.length > 0) {
    writeOut("\n[+] Akan Ditambahkan (CREATE):");
    for (const item of toCreate) {
      const p = item.payload;
      writeOut(`  - [${p.source}] ${p.position} @ ${p.company_name} (${p.status}, applied: ${p.applied_at ?? "-"})`);
    }
  }

  if (toUpdate.length > 0) {
    writeOut("\n[~] Akan Diperbarui (UPDATE):");
    for (const { record, existing, patch } of toUpdate) {
      writeOut(
        `  - [${record.payload.source}] ${existing.position} @ ${existing.company_name}: ${formatPatchChanges(patch, existing)}`
      );
    }
  }

  if (dryRun) {
    writeOut('\nDry-run selesai. Jalankan "npm run sync" untuk mengeksekusi perubahan di atas.');
    return;
  }

  const translator = skipTranslate
    ? null
    : createGeminiTranslator({
        keysFile: config.geminiKeysFile,
        onLog: writeOut,
        onWarn: writeErr,
        onAllKeysExhausted: promptAllKeysExhausted,
      });

  if (translator?.hasConfigError) {
    throw new Error(`Format ${translator.keysFile} tidak valid: ${translator.configError}`);
  }

  if (translator && !translator.hasKeys) {
    writeErr(
      `[WARN] ${translator.keysFile} belum ada atau belum berisi API key valid. Salin gemini-keys.example.json -> gemini-keys.json. Lanjut memakai deskripsi asli.`
    );
  } else if (translator?.hasKeys) {
    writeOut(
      `Gemini auto-translate aktif (${translator.keyCount} key dari ${path.basename(translator.keysFile)}, model: ${translator.defaultModel}).`
    );
  }

  const totalTranslateJobs =
    toCreate.filter((item) => Boolean(item.payload.job_description)).length + backfillCount;
  let translateProgress = 0;
  let translatedCount = 0;
  let fallbackDescCount = 0;
  let createdCount = 0;
  let updatedCount = 0;

  const maybeTranslateDescription = async (rawDescription, label) => {
    if (!rawDescription || !translator?.hasKeys) return rawDescription;
    translateProgress += 1;
    writeOut(`  [Translate ${translateProgress}/${totalTranslateJobs}] ${label}...`);
    const result = await translator.translate(rawDescription);
    if (result.translated) {
      translatedCount += 1;
    } else if (result.html) {
      fallbackDescCount += 1;
    }
    return result.html;
  };

  for (const record of toCreate) {
    const nextPayload = {
      ...record.payload,
      expected_salary_min: config.expectedSalaryMin,
      expected_salary_max: config.expectedSalaryMax,
      company_description: null,
    };

    if (nextPayload.job_description) {
      nextPayload.job_description = await maybeTranslateDescription(
        nextPayload.job_description,
        `${nextPayload.position} @ ${nextPayload.company_name}`
      );
    }

    await trackerFetch(config.trackerApiBase, token, "/job-applications", {
      method: "POST",
      body: JSON.stringify(nextPayload),
    });
    createdCount += 1;
    writeOut(`  [CREATED] ${nextPayload.position} @ ${nextPayload.company_name}`);
  }

  for (const { existing, patch } of toUpdate) {
    const nextPatch = { ...patch };
    if (nextPatch.job_description) {
      nextPatch.job_description = await maybeTranslateDescription(
        nextPatch.job_description,
        `[Backfill] ${existing.position} @ ${existing.company_name}`
      );
    }

    await trackerFetch(config.trackerApiBase, token, `/job-applications/${existing.id}`, {
      method: "PATCH",
      body: JSON.stringify(nextPatch),
    });
    updatedCount += 1;
    writeOut(`  [UPDATED] ${existing.position} @ ${existing.company_name} (${formatAppliedPatch(nextPatch)})`);
  }

  const translateSummary =
    translator?.hasKeys && totalTranslateJobs > 0
      ? ` | Translate: ${translatedCount} berhasil, ${fallbackDescCount} deskripsi asli`
      : "";
  writeOut(
    `\nSinkronisasi selesai: ${createdCount} dibuat, ${updatedCount} diperbarui, ${skipped.length} dilewati.${translateSummary}`
  );
};
