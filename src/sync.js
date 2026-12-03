import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectChrome } from "./browser.js";
import { loadConfig } from "./config.js";
import { formatJobDescriptionToIndonesian } from "./formatter.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LATEST_FILE = path.join(ROOT_DIR, "data", "latest.json");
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

const writeOut = (text = "") => process.stdout.write(`${text}\n`);
const writeErr = (text = "") => process.stderr.write(`${text}\n`);

const parseArgs = (argv) => ({
  dryRun: !argv.includes("--apply") || argv.includes("--dry-run"),
  skipTranslate: argv.includes("--no-translate"),
  ws: argv.find((arg) => arg.startsWith("--ws="))?.slice("--ws=".length).trim() ?? null,
});

const normalizeKeyPart = (value) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/\b(pt|cv|tbk|persero|official|indonesia)\b\.?/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const normalizeUrlKey = (rawUrl) => {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "").toLowerCase();
  } catch {
    return null;
  }
};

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
        const res = await fetch("/api/auth/refresh", {
          method: "POST",
          credentials: "include",
        });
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
    totalPages = Number(json?.meta?.total_pages) || 1;
    page += 1;
  }

  return all;
};

const buildExistingIndex = (existingRows) => {
  const byUrl = new Map();
  const byPortalId = new Map();
  const byCompanyPosition = new Map();

  for (const row of existingRows) {
    const urlKey = normalizeUrlKey(row.job_url);
    if (urlKey) byUrl.set(urlKey, row);

    const portalId = extractPortalJobId(row.job_url);
    if (portalId) byPortalId.set(portalId, row);

    const cpKey = `${normalizeKeyPart(row.company_name)}::${normalizeKeyPart(row.position)}`;
    if (!byCompanyPosition.has(cpKey)) {
      byCompanyPosition.set(cpKey, row);
    }
  }

  const findMatch = (record) => {
    const urlKey = normalizeUrlKey(record.payload.job_url);
    if (urlKey && byUrl.has(urlKey)) return byUrl.get(urlKey);

    const portalId = extractPortalJobId(record.payload.job_url);
    if (portalId && byPortalId.has(portalId)) return byPortalId.get(portalId);

    const cpKey = `${normalizeKeyPart(record.payload.company_name)}::${normalizeKeyPart(record.payload.position)}`;
    if (byCompanyPosition.has(cpKey)) return byCompanyPosition.get(cpKey);

    return null;
  };

  return { findMatch };
};

const shouldUpdateStatus = (existingStatus, incomingStatus) => {
  if (!incomingStatus || existingStatus === incomingStatus) return false;
  const currentRank = STATUS_RANK[existingStatus] ?? 0;
  const incomingRank = STATUS_RANK[incomingStatus] ?? 0;
  return incomingRank > currentRank;
};

const shouldUpgradeJobUrl = (existingUrl, incomingUrl) => {
  if (!incomingUrl) return false;
  if (!existingUrl) return true;
  return existingUrl.includes("/user/applications/") && incomingUrl.includes("/opportunities/jobs/");
};

const isEligibleForSync = (record) => {
  const source = (record.payload?.source ?? "").toLowerCase();
  if (source === "linkedin") {
    return LINKEDIN_ALLOWED_STAGES.has((record.meta?.statusRaw ?? "").toLowerCase());
  }
  return true;
};

const main = async () => {
  const { dryRun, skipTranslate, ws } = parseArgs(process.argv.slice(2));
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

    const statusNeedsUpdate = shouldUpdateStatus(matched.status, record.payload.status);
    const urlNeedsUpdate = shouldUpgradeJobUrl(matched.job_url, record.payload.job_url);
    if (statusNeedsUpdate || urlNeedsUpdate) {
      const patch = {};
      if (statusNeedsUpdate) patch.status = record.payload.status;
      if (urlNeedsUpdate) patch.job_url = record.payload.job_url;
      toUpdate.push({ record, existing: matched, patch });
      continue;
    }

    skipped.push({ record, existing: matched });
  }

  writeOut("");
  writeOut("=== Rencana Sinkronisasi ===");
  writeOut(`- Total eksisting di tracker: ${existingRows.length}`);
  writeOut(`- Kandidat dari latest.json: ${eligible.length} (${filteredOut} LinkedIn belum dilamar diabaikan)`);
  writeOut(`- [CREATE] Loker baru: ${toCreate.length}`);
  writeOut(`- [UPDATE] Perubahan status/URL: ${toUpdate.length}`);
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
      const changes = Object.entries(patch)
        .map(([k, v]) => `${k}: ${existing[k] ?? "-"} -> ${v}`)
        .join(", ");
      writeOut(`  - [${record.payload.source}] ${existing.position} @ ${existing.company_name}: ${changes}`);
    }
  }

  if (dryRun) {
    writeOut('\nDry-run selesai. Jalankan "npm run sync" untuk mengeksekusi perubahan di atas.');
    return;
  }

  let createdCount = 0;
  let updatedCount = 0;

  for (let idx = 0; idx < toCreate.length; idx += 1) {
    const record = toCreate[idx];
    const nextPayload = {
      ...record.payload,
      expected_salary_min: config.expectedSalaryMin,
      expected_salary_max: config.expectedSalaryMax,
      company_description: null,
    };

    if (!skipTranslate && nextPayload.job_description && config.geminiApiKey) {
      writeOut(`  [Translate ${idx + 1}/${toCreate.length}] ${nextPayload.position} @ ${nextPayload.company_name}...`);
      try {
        nextPayload.job_description = await formatJobDescriptionToIndonesian(nextPayload.job_description, {
          apiKey: config.geminiApiKey,
          model: config.geminiModel,
        });
      } catch (error) {
        writeErr(`  [WARN] Translate gagal, pakai deskripsi asli: ${error?.message ?? String(error)}`);
      }
    }

    await trackerFetch(config.trackerApiBase, token, "/job-applications", {
      method: "POST",
      body: JSON.stringify(nextPayload),
    });
    createdCount += 1;
    writeOut(`  [CREATED] ${nextPayload.position} @ ${nextPayload.company_name}`);
  }

  for (const { existing, patch } of toUpdate) {
    await trackerFetch(config.trackerApiBase, token, `/job-applications/${existing.id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    updatedCount += 1;
    const summary = Object.entries(patch)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    writeOut(`  [UPDATED] ${existing.position} @ ${existing.company_name} (${summary})`);
  }

  writeOut(`\nSinkronisasi selesai: ${createdCount} dibuat, ${updatedCount} diperbarui, ${skipped.length} dilewati.`);
};

main().catch((error) => {
  writeErr(`[ERROR] ${error?.message ?? String(error)}`);
  process.exit(1);
});
