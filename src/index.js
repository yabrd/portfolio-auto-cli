import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectChrome } from "./browser.js";
import { loadConfig } from "./config.js";
import { extractGlintsApplications } from "./extractors/glints.js";
import { extractJobStreetApplications } from "./extractors/jobstreet.js";
import { extractLinkedInJobs } from "./extractors/linkedin.js";
import { loadRegionsIndex, toApplicationRecord } from "./mapper.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const LATEST_FILE = path.join(DATA_DIR, "latest.json");

const parseArgs = (argv) => {
  const args = {
    source: "all",
    ws: null,
    fetchDetails: true,
    refreshDetails: false,
  };

  for (const token of argv) {
    if (token.startsWith("--source=")) {
      args.source = token.slice("--source=".length).trim().toLowerCase();
    } else if (token.startsWith("--ws=")) {
      args.ws = token.slice("--ws=".length).trim();
    } else if (token === "--no-details") {
      args.fetchDetails = false;
    } else if (token === "--refresh-details") {
      args.refreshDetails = true;
    }
  }

  return args;
};

const readPreviousSnapshot = () => {
  if (!fs.existsSync(LATEST_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(LATEST_FILE, "utf8"));
  } catch {
    return null;
  }
};

const unwrapPreviousItem = (record) => {
  if (!record?.payload) return record;
  const { payload, meta = {} } = record;
  return {
    id: record.id,
    source: payload.source ?? meta.source,
    jobId: meta.jobId ?? null,
    applicationId: meta.applicationId ?? null,
    companyName: payload.company_name,
    position: payload.position,
    status: payload.status,
    statusRaw: meta.statusRaw ?? "",
    appliedDate: payload.applied_at,
    appliedText: meta.appliedText ?? "",
    jobUrl: payload.job_url,
    publicJobUrl: payload.job_url,
    employmentType: payload.employment_type,
    locationType: payload.location_type,
    location: meta.locationRaw ?? null,
    salary:
      payload.offered_salary_min !== null || payload.offered_salary_max !== null
        ? {
            currency: payload.salary_currency || "IDR",
            min: payload.offered_salary_min,
            max: payload.offered_salary_max,
            unit: "MONTH",
          }
        : null,
    salaryText: meta.salaryText ?? null,
    industry: meta.industry ?? null,
    companySize: meta.companySize ?? null,
    recruiter: meta.recruiter ?? null,
    jobDescriptionHtml: payload.job_description,
    jobDescriptionText: null,
    companyDescriptionHtml: payload.company_description,
    companyDescriptionText: null,
    detailsFetchedAt: meta.detailsFetchedAt ?? null,
  };
};

const computeDiff = (previousRecords, currentRecords) => {
  const prevMap = new Map(previousRecords.map((item) => [item.id, item]));
  const added = [];
  const statusChanged = [];

  for (const item of currentRecords) {
    const prev = prevMap.get(item.id);
    if (!prev) {
      added.push(item);
      continue;
    }
    const prevStatusRaw = prev.meta?.statusRaw ?? prev.statusRaw ?? "";
    const prevStatus = prev.payload?.status ?? prev.status ?? "";
    if (prevStatusRaw !== item.meta.statusRaw || prevStatus !== item.payload.status) {
      statusChanged.push({
        ...item,
        previousStatusRaw: prevStatusRaw,
        previousStatus: prevStatus,
      });
    }
  }

  return { added, statusChanged };
};

const writeOut = (text = "") => process.stdout.write(`${text}\n`);
const writeErr = (text = "") => process.stderr.write(`${text}\n`);

const main = async () => {
  const { source, ws, fetchDetails, refreshDetails } = parseArgs(process.argv.slice(2));
  const includeGlints = source === "all" || source === "glints";
  const includeLinkedIn = source === "all" || source === "linkedin";
  const includeJobStreet = source === "all" || source === "jobstreet";

  if (!includeGlints && !includeLinkedIn && !includeJobStreet) {
    throw new Error(`Nilai --source tidak valid: "${source}". Gunakan: all | glints | linkedin | jobstreet`);
  }

  const config = loadConfig();
  const previous = readPreviousSnapshot();
  const previousFlat = (previous?.items ?? []).map(unwrapPreviousItem);
  const existingMap = new Map(previousFlat.map((item) => [item.id, item]));
  const extractorOptions = {
    existingMap,
    fetchDetails,
    refreshDetails,
    onProgress: writeOut,
  };

  let regionsIndex = null;
  if (config.trackerApiBase) {
    try {
      writeOut(`Memuat master wilayah dari ${config.trackerApiBase}/regions...`);
      regionsIndex = await loadRegionsIndex(config.trackerApiBase);
    } catch (error) {
      writeErr(`[WARN] Gagal memuat master wilayah: ${error?.message ?? String(error)}`);
    }
  } else {
    regionsIndex = await loadRegionsIndex(null);
  }

  const client = await connectChrome(ws || config.chromeWsUrl);

  try {
    const results = [];

    if (includeGlints) {
      writeOut("Mengambil data lamaran Glints...");
      results.push(await extractGlintsApplications(client.withPage, extractorOptions));
    }

    if (includeLinkedIn) {
      writeOut("Mengambil data Job Tracker LinkedIn...");
      results.push(await extractLinkedInJobs(client.withPage, extractorOptions));
    }

    if (includeJobStreet) {
      writeOut("Mengambil data lamaran Jobstreet...");
      results.push(await extractJobStreetApplications(client.withPage, extractorOptions));
    }

    const recordDefaults = {
      expectedSalaryMin: config.expectedSalaryMin,
      expectedSalaryMax: config.expectedSalaryMax,
    };

    const currentRecords = results
      .flatMap((result) => result.items)
      .map((item) => toApplicationRecord(item, regionsIndex, recordDefaults));

    const previousRecordsNormalized = (previous?.items ?? []).map((record) =>
      record?.payload ? record : toApplicationRecord(record, regionsIndex, recordDefaults)
    );

    const mergedRecords =
      source === "all"
        ? currentRecords
        : [
            ...previousRecordsNormalized.filter((rec) => (rec.payload?.source ?? "").toLowerCase() !== source),
            ...currentRecords,
          ];

    const previousScoped = previousRecordsNormalized.filter((rec) =>
      source === "all" ? true : (rec.payload?.source ?? "").toLowerCase() === source
    );
    const { added, statusChanged } = computeDiff(previousScoped, currentRecords);

    fs.mkdirSync(DATA_DIR, { recursive: true });
    const payload = {
      syncedAt: new Date().toISOString(),
      schemaVersion: "job-application-v1",
      counts: results.reduce((acc, res) => ({ ...acc, [res.source.toLowerCase()]: res.items.length }), {}),
      items: mergedRecords,
    };
    fs.writeFileSync(LATEST_FILE, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

    const withDescCount = currentRecords.filter((rec) => Boolean(rec.payload.job_description)).length;
    const withRegionCount = currentRecords.filter((rec) => Boolean(rec.payload.province_id)).length;

    writeOut("");
    writeOut("=== Ringkasan Tarik Data Loker ===");
    for (const res of results) {
      writeOut(`- ${res.source}: ${res.items.length} item`);
    }
    writeOut(`- Detail deskripsi lengkap: ${withDescCount}/${currentRecords.length} item`);
    writeOut(`- Lokasi terpetakan ke province_id/city_id: ${withRegionCount}/${currentRecords.length} item`);
    writeOut(`- Baru sejak snapshot terakhir: ${added.length}`);
    writeOut(`- Perubahan status: ${statusChanged.length}`);
    writeOut(`- Tersimpan di: ${LATEST_FILE}`);

    if (added.length > 0) {
      writeOut("\n[+] Item Baru:");
      for (const item of added) {
        writeOut(`  - [${item.payload.source}] ${item.payload.position} @ ${item.payload.company_name} (${item.payload.status})`);
      }
    }

    if (statusChanged.length > 0) {
      writeOut("\n[~] Perubahan Status:");
      for (const item of statusChanged) {
        writeOut(
          `  - [${item.payload.source}] ${item.payload.position} @ ${item.payload.company_name}: ${item.previousStatusRaw} -> ${item.meta.statusRaw}`
        );
      }
    }
  } finally {
    await client.disconnect().catch(() => {});
  }
};

main().catch((error) => {
  writeErr(`[ERROR] ${error?.message ?? String(error)}`);
  process.exit(1);
});
