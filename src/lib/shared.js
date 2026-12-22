import readline from "node:readline";
import { MAX_URL_LENGTH } from "./config.js";

const EMPLOYMENT_TYPE_MAP = Object.freeze({
  full_time: "FULL_TIME",
  "full time": "FULL_TIME",
  "full-time": "FULL_TIME",
  "penuh waktu": "FULL_TIME",
  part_time: "PART_TIME",
  "part time": "PART_TIME",
  "part-time": "PART_TIME",
  "paruh waktu": "PART_TIME",
  contractor: "CONTRACT",
  contract: "CONTRACT",
  "contract/temp": "CONTRACT",
  temporary: "CONTRACT",
  kontrak: "CONTRACT",
  "casual/vacation": "FREELANCE",
  freelance: "FREELANCE",
  harian: "FREELANCE",
  intern: "INTERNSHIP",
  internship: "INTERNSHIP",
  magang: "INTERNSHIP",
});

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const writeOut = (text = "") => process.stdout.write(`${text}\n`);
export const writeErr = (text = "") => process.stderr.write(`${text}\n`);

export const createCodedError = (message, code) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

export const waitForKeypress = (mapKey) =>
  new Promise((resolve) => {
    const { stdin } = process;
    const prevRawMode = Boolean(stdin.isRaw);

    readline.emitKeypressEvents(stdin);
    if (typeof stdin.setRawMode === "function") {
      stdin.setRawMode(true);
    }
    stdin.resume();

    const finish = (result) => {
      stdin.off("keypress", onKeypress);
      if (typeof stdin.setRawMode === "function") {
        stdin.setRawMode(prevRawMode);
      }
      stdin.pause();
      resolve(result);
    };

    const onKeypress = (str, key) => {
      const action = mapKey(str, key);
      if (action !== undefined) {
        finish(action);
      }
    };

    stdin.on("keypress", onKeypress);
  });

export const normalizeText = (value) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[.,()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const cleanCanonicalUrl = (rawUrl) => {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "").slice(0, MAX_URL_LENGTH);
  } catch {
    return null;
  }
};

export const normalizeEmploymentType = (rawType) => {
  if (!rawType) return null;
  const value = Array.isArray(rawType) ? rawType[0] : rawType;
  return EMPLOYMENT_TYPE_MAP[String(value).trim().toLowerCase()] ?? null;
};

export const normalizeWorkType = (rawText) => {
  const text = String(rawText ?? "").toLowerCase();
  if (text.includes("hybrid")) return "HYBRID";
  if (text.includes("remote") || text.includes("dari rumah") || text.includes("work from home") || text.includes("wfh")) {
    return "REMOTE";
  }
  if (text.includes("di lokasi") || text.includes("on-site") || text.includes("onsite") || text.includes("wfo")) {
    return "ON_SITE";
  }
  return null;
};

export const buildApplicationDraft = (base, prevRecord) => {
  const prevPayload = prevRecord?.payload ?? null;
  const prevMeta = prevRecord?.meta ?? null;
  const prevSalary =
    prevPayload && (prevPayload.offered_salary_min !== null || prevPayload.offered_salary_max !== null)
      ? {
          currency: prevPayload.salary_currency || "IDR",
          min: prevPayload.offered_salary_min,
          max: prevPayload.offered_salary_max,
          unit: "MONTH",
        }
      : null;

  return {
    id: base.id,
    source: base.source,
    jobId: base.jobId ?? null,
    applicationId: base.applicationId ?? null,
    companyName: base.companyName ?? "",
    position: base.position ?? "",
    status: base.status ?? "APPLIED",
    statusRaw: base.statusRaw ?? "",
    appliedDate: base.appliedDate ?? prevPayload?.applied_at ?? null,
    appliedText: base.appliedText ?? prevMeta?.appliedText ?? "",
    jobUrl: base.jobUrl ?? prevPayload?.job_url ?? null,
    employmentType: base.employmentType ?? prevPayload?.employment_type ?? null,
    locationType: base.locationType ?? prevPayload?.location_type ?? null,
    location: base.location ?? prevMeta?.locationRaw ?? null,
    salary: base.salary ?? prevSalary,
    salaryText: base.salaryText ?? prevMeta?.salaryText ?? null,
    industry: base.industry ?? prevMeta?.industry ?? null,
    companySize: base.companySize ?? prevMeta?.companySize ?? null,
    recruiter: base.recruiter ?? prevMeta?.recruiter ?? null,
    jobDescriptionHtml: base.jobDescriptionHtml ?? prevPayload?.job_description ?? null,
    jobDescriptionText: base.jobDescriptionText ?? null,
    detailsFetchedAt: base.detailsFetchedAt ?? prevMeta?.detailsFetchedAt ?? null,
  };
};

export const runDetailQueue = async ({ items, label, fetchDetails, refreshDetails, canFetch, onProgress, fetcher }) => {
  if (!fetchDetails) return;
  const targets = items.filter((item) => canFetch(item) && (refreshDetails || !item.detailsFetchedAt));
  for (let idx = 0; idx < targets.length; idx += 1) {
    const item = targets[idx];
    onProgress?.(`  [${label} detail ${idx + 1}/${targets.length}] ${item.position} @ ${item.companyName}`);
    await fetcher(item);
  }
};
