import fs from "node:fs";
import { extractGlintsApplications } from "../extractors/glints.js";
import { extractJobstreetApplications } from "../extractors/jobstreet.js";
import { extractLinkedInJobs } from "../extractors/linkedin.js";
import { connectChrome } from "../lib/browser.js";
import {
  DATA_DIR,
  LATEST_FILE,
  MAX_RICH_TEXT_LENGTH,
  MAX_SOURCE_LENGTH,
  MAX_TEXT_LENGTH,
  loadConfig,
} from "../lib/config.js";
import { loadRegionsIndex, resolveRegionFromText } from "../lib/regions.js";
import { cleanCanonicalUrl, writeErr, writeOut } from "../lib/shared.js";

const parsePullArgs = (argv) => {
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

const toSafeRichTextHtml = (html, plainText) => {
  const source = html?.trim();
  if (source) return source.slice(0, MAX_RICH_TEXT_LENGTH);

  const text = plainText?.trim();
  if (!text) return null;

  const paragraphs = text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${block.replace(/\n/g, "<br />")}</p>`)
    .join("");
  return paragraphs ? paragraphs.slice(0, MAX_RICH_TEXT_LENGTH) : null;
};

const truncateText = (value, maxLength) => {
  const trimmed = String(value ?? "").trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
};

const toApplicationRecord = (item, regionsIndex, defaults) => {
  const region = resolveRegionFromText(item.location, regionsIndex);
  const salaryMin = Number.isInteger(item.salary?.min) ? item.salary.min : null;
  const salaryMax = Number.isInteger(item.salary?.max) ? item.salary.max : salaryMin;
  const currency = (item.salary?.currency || "IDR").toUpperCase().slice(0, 10);

  return {
    id: item.id,
    payload: {
      company_name: truncateText(item.companyName, MAX_TEXT_LENGTH),
      position: truncateText(item.position, MAX_TEXT_LENGTH),
      job_url: cleanCanonicalUrl(item.jobUrl),
      source: truncateText(item.source, MAX_SOURCE_LENGTH),
      employment_type: item.employmentType || "FULL_TIME",
      location_type: item.locationType ?? null,
      province_id: region.province_id,
      city_id: region.city_id,
      offered_salary_min: salaryMin,
      offered_salary_max: salaryMax,
      expected_salary_min: defaults.expectedSalaryMin ?? null,
      expected_salary_max: defaults.expectedSalaryMax ?? null,
      salary_currency: currency,
      status: item.status || "APPLIED",
      applied_at: item.appliedDate ?? null,
      deadline_at: null,
      company_description: null,
      job_description: toSafeRichTextHtml(item.jobDescriptionHtml, item.jobDescriptionText),
      personal_notes: null,
    },
    meta: {
      source: item.source,
      jobId: item.jobId ?? null,
      applicationId: item.applicationId ?? null,
      statusRaw: item.statusRaw ?? "",
      appliedText: item.appliedText ?? "",
      locationRaw: item.location ?? null,
      resolvedRegion: {
        province_name: region.province_name,
        city_name: region.city_name,
      },
      salaryText: item.salaryText ?? null,
      industry: item.industry ?? null,
      companySize: item.companySize ?? null,
      recruiter: item.recruiter ?? null,
      detailsFetchedAt: item.detailsFetchedAt ?? null,
    },
  };
};

const readPreviousSnapshot = () => {
  if (!fs.existsSync(LATEST_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(LATEST_FILE, "utf8"));
  } catch {
    return null;
  }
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
    const prevStatusRaw = prev.meta?.statusRaw ?? "";
    const prevStatus = prev.payload?.status ?? "";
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

export const runPullCommand = async (argv) => {
  const { source, ws, fetchDetails, refreshDetails } = parsePullArgs(argv);
  const includeGlints = source === "all" || source === "glints";
  const includeLinkedIn = source === "all" || source === "linkedin";
  const includeJobstreet = source === "all" || source === "jobstreet";

  if (!includeGlints && !includeLinkedIn && !includeJobstreet) {
    throw new Error(`Nilai --source tidak valid: "${source}". Gunakan: all | glints | linkedin | jobstreet`);
  }

  const config = loadConfig();
  const previous = readPreviousSnapshot();
  const previousItems = Array.isArray(previous?.items) ? previous.items : [];
  const existingMap = new Map(previousItems.map((record) => [record.id, record]));
  const extractorOptions = {
    existingMap,
    fetchDetails,
    refreshDetails,
    onProgress: writeOut,
  };

  let regionsIndex = null;
  try {
    if (config.trackerApiBase) {
      writeOut(`Memuat master wilayah dari ${config.trackerApiBase}/regions...`);
    }
    regionsIndex = await loadRegionsIndex(config.trackerApiBase);
  } catch (error) {
    writeErr(`[WARN] Gagal memuat master wilayah: ${error?.message ?? String(error)}`);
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
    if (includeJobstreet) {
      writeOut("Mengambil data lamaran Jobstreet...");
      results.push(await extractJobstreetApplications(client.withPage, extractorOptions));
    }

    const recordDefaults = {
      expectedSalaryMin: config.expectedSalaryMin,
      expectedSalaryMax: config.expectedSalaryMax,
    };

    const currentRecords = results
      .flatMap((result) => result.items)
      .map((item) => toApplicationRecord(item, regionsIndex, recordDefaults));

    const mergedRecords =
      source === "all"
        ? currentRecords
        : [
            ...previousItems.filter((rec) => (rec.payload?.source ?? "").toLowerCase() !== source),
            ...currentRecords,
          ];

    const previousScoped = previousItems.filter((rec) =>
      source === "all" ? true : (rec.payload?.source ?? "").toLowerCase() === source
    );
    const { added, statusChanged } = computeDiff(previousScoped, currentRecords);

    fs.mkdirSync(DATA_DIR, { recursive: true });
    const snapshot = {
      syncedAt: new Date().toISOString(),
      schemaVersion: "job-application-v1",
      counts: results.reduce((acc, res) => ({ ...acc, [res.source.toLowerCase()]: res.items.length }), {}),
      items: mergedRecords,
    };
    fs.writeFileSync(LATEST_FILE, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");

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
