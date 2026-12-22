import {
  buildApplicationDraft,
  normalizeEmploymentType,
  normalizeWorkType,
  runDetailQueue,
  sleep,
} from "../lib/shared.js";

const GLINTS_BASE_URL = "https://glints.com/id/user/applications?status=All&sortBy=Most+Recent";
const GLINTS_JOB_DETAIL_BASE = "https://glints.com/id/opportunities/jobs";
const PAGE_DELAY_MS = 600;
const DETAIL_DELAY_MS = 700;
const PAGE_WAIT_TIMEOUT_MS = 15_000;

const INDONESIAN_MONTH_MAP = Object.freeze({
  januari: 1,
  februari: 2,
  maret: 3,
  april: 4,
  mei: 5,
  juni: 6,
  juli: 7,
  agustus: 8,
  september: 9,
  oktober: 10,
  november: 11,
  desember: 12,
});

const STATUS_MAP = Object.freeze({
  "chat dimulai": "APPLIED",
  "dalam peninjauan": "SCREENING",
  terkirim: "APPLIED",
  lamaran: "APPLIED",
  wawancara: "INTERVIEW",
  interview: "INTERVIEW",
  ditawarkan: "OFFERING",
  diterima: "ACCEPTED",
  "belum sesuai": "REJECTED",
  ditolak: "REJECTED",
  dibatalkan: "WITHDRAWN",
});

const parseIndonesianDate = (rawText) => {
  const match = String(rawText ?? "").match(/(\w+)\s+(\d{1,2})\s+(\d{4})/i);
  if (!match) return null;
  const [, monthName, dayStr, yearStr] = match;
  const month = INDONESIAN_MONTH_MAP[monthName.toLowerCase()];
  if (!month) return null;
  return `${yearStr}-${String(month).padStart(2, "0")}-${String(Number(dayStr)).padStart(2, "0")}`;
};

const parseSalaryFromJsonLd = (baseSalary) => {
  if (!baseSalary?.value) return null;
  const { currency = "IDR", value } = baseSalary;
  const min = Number(value.minValue ?? value.value);
  const max = Number(value.maxValue ?? value.value);
  if (!Number.isFinite(min) && !Number.isFinite(max)) return null;
  return {
    currency,
    min: Number.isFinite(min) ? min : null,
    max: Number.isFinite(max) ? max : null,
    unit: value.unitText ?? "MONTH",
  };
};

const scrapeListPage = (page) =>
  page.evaluate(() => {
    const header = document.querySelector(".my_application-header");
    const totalCount = Number(header?.getAttribute("data-application-count")) || 0;
    const maxPageFromInput = Number(document.querySelector('.applications-pagination-container input[type="number"]')?.getAttribute("max")) || 0;
    const maxPageFromButtons = [...document.querySelectorAll('button[class*="PaginateNumber"]')].reduce(
      (max, btn) => Math.max(max, Number(btn.textContent?.trim()) || 0),
      0
    );

    const items = [...document.querySelectorAll('[aria-label^="Application card"]')].map((card) => {
      const href = card.querySelector('a[href*="/user/applications/"]')?.getAttribute("href") ?? "";
      return {
        applicationId: href.match(/\/user\/applications\/([^/?#]+)/)?.[1] ?? null,
        jobId: card.querySelector(".application_detail-job")?.getAttribute("data-job-id") ?? null,
        applicationUrl: href ? new URL(href, window.location.origin).href : null,
        position: card.querySelector('[class*="ApplicationInfosc__JobTitle"]')?.textContent?.trim() ?? "",
        companyName: card.querySelector('[class*="ApplicationInfosc__CompanyName"]')?.textContent?.trim() ?? "",
        appliedText: card.querySelector('[class*="ApplicationInfosc__ActionDate"]')?.textContent?.trim() ?? "",
        statusRaw: card.querySelector('[class*="StatusTagsc__StatusTag"]')?.textContent?.trim() ?? "",
      };
    });

    return {
      totalCount,
      totalPages: Math.max(1, maxPageFromInput, maxPageFromButtons),
      items,
    };
  });

const extractJobDetail = async (page, jobId) => {
  const detailUrl = `${GLINTS_JOB_DETAIL_BASE}/${jobId}`;
  try {
    await page.goto(detailUrl, { waitUntil: "domcontentloaded" });
    await page
      .waitForSelector('script[type="application/ld+json"], [aria-label="Job Description"]', {
        timeout: PAGE_WAIT_TIMEOUT_MS,
      })
      .catch(() => {});
    await sleep(DETAIL_DELAY_MS);

    const raw = await page.evaluate(() => {
      let jobPosting = null;
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const parsed = JSON.parse(script.textContent || "");
          const list = Array.isArray(parsed) ? parsed : [parsed];
          const found = list.find((entry) => entry?.["@type"] === "JobPosting");
          if (found) {
            jobPosting = found;
            break;
          }
        } catch {
          continue;
        }
      }

      const overviewInfos = [...document.querySelectorAll('[class*="TopFoldExperimentsc__JobOverViewInfo"]')]
        .map((el) => el.innerText?.trim())
        .filter(Boolean);
      const reqText = document.querySelector('[class*="Opportunitysc__JobRequirementsContainer"]')?.innerText?.trim() ?? "";
      const salaryText =
        document.querySelector('[class*="TopFoldExperimentsc__SalaryJobOverview"]')?.innerText?.trim() ||
        document.querySelector('[class*="BasicSalary"]')?.innerText?.trim() ||
        null;
      const descEl =
        document.querySelector('[aria-label="Job Description"] [class*="DraftjsReadersc__ContentContainer"]') ||
        document.querySelector('[aria-label="Job Description"]');
      const companyMeta = [...document.querySelectorAll('[class*="AboutCompanySectionsc__CompanyIndustryAndSize"]')]
        .map((el) => el.innerText?.trim())
        .filter(Boolean);
      const officeAddress =
        document.querySelector('[class*="AboutCompanySectionsc__AddressWrapper"]')?.innerText?.trim() ?? null;
      const recruiterName =
        document.querySelector('[class*="ManagedBysc__CreatorName"]')?.innerText?.trim() ?? null;
      const recruiterActivity =
        document.querySelector('[class*="ManagedBysc__CreatorLastActive"]')?.innerText?.trim() ?? null;

      return {
        finalUrl: window.location.href,
        jobPosting,
        overviewText: [...overviewInfos, reqText].join(" | "),
        salaryText,
        jobDescriptionHtmlDom: descEl?.innerHTML?.trim() ?? null,
        jobDescriptionTextDom: descEl?.innerText?.trim() ?? null,
        companyMeta,
        officeAddress,
        recruiterName,
        recruiterActivity,
      };
    });

    const ld = raw.jobPosting;
    const address = ld?.jobLocation?.address;
    const locationParts = [address?.addressLocality, address?.addressRegion].filter(Boolean);

    const jobDescriptionHtml = ld?.description ?? raw.jobDescriptionHtmlDom ?? null;
    const jobDescriptionText = raw.jobDescriptionTextDom ?? null;

    return {
      jobUrl: raw.finalUrl,
      employmentType: normalizeEmploymentType(ld?.employmentType) ?? normalizeEmploymentType(raw.overviewText),
      locationType: normalizeWorkType(raw.overviewText),
      location: locationParts.length > 0 ? locationParts.join(", ") : raw.officeAddress,
      salary: parseSalaryFromJsonLd(ld?.baseSalary),
      salaryText: raw.salaryText,
      industry: ld?.industry ?? raw.companyMeta?.[0] ?? null,
      companySize: raw.companyMeta?.[1] ?? null,
      recruiter: raw.recruiterName ? { name: raw.recruiterName, activity: raw.recruiterActivity } : null,
      jobDescriptionHtml,
      jobDescriptionText,
      detailsFetchedAt: jobDescriptionHtml || jobDescriptionText ? new Date().toISOString() : null,
    };
  } catch (error) {
    return {
      jobUrl: detailUrl,
      detailError: error?.message ?? "Gagal mengambil detail Glints",
      detailsFetchedAt: null,
    };
  }
};

export const extractGlintsApplications = async (withPage, options = {}) => {
  const { existingMap = new Map(), fetchDetails = true, refreshDetails = false, onProgress } = options;

  return withPage(async (page) => {
    const collected = [];
    const seenKeys = new Set();
    let totalPages = 1;
    let totalCount = 0;

    for (let currentPage = 1; currentPage <= totalPages; currentPage += 1) {
      const targetUrl = currentPage === 1 ? GLINTS_BASE_URL : `${GLINTS_BASE_URL}&page=${currentPage}`;
      await page.goto(targetUrl, { waitUntil: "domcontentloaded" });

      if (page.url().includes("/login")) {
        throw new Error("Glints belum login di Chrome. Silakan login Glints terlebih dahulu lalu jalankan ulang.");
      }

      await page
        .waitForSelector('[aria-label^="Application card"], .my_application-header', {
          timeout: PAGE_WAIT_TIMEOUT_MS,
        })
        .catch(() => {});
      await sleep(PAGE_DELAY_MS);

      const snapshot = await scrapeListPage(page);
      if (currentPage === 1) {
        totalPages = snapshot.totalPages;
        totalCount = snapshot.totalCount;
      }

      for (const item of snapshot.items) {
        const dedupeKey = item.applicationId || item.jobId || `${item.companyName}::${item.position}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const id = `glints:${dedupeKey}`;
        const prev = existingMap.get(id);
        const cachedJobUrl = prev?.payload?.job_url?.includes("/opportunities/jobs/") ? prev.payload.job_url : null;
        const canonicalFallback = item.jobId ? `${GLINTS_JOB_DETAIL_BASE}/${item.jobId}` : item.applicationUrl;

        collected.push(
          buildApplicationDraft(
            {
              id,
              source: "Glints",
              jobId: item.jobId,
              applicationId: item.applicationId,
              companyName: item.companyName,
              position: item.position,
              status: STATUS_MAP[item.statusRaw.trim().toLowerCase()] ?? "APPLIED",
              statusRaw: item.statusRaw,
              appliedDate: parseIndonesianDate(item.appliedText),
              appliedText: item.appliedText,
              jobUrl: cachedJobUrl || canonicalFallback,
            },
            prev
          )
        );
      }
    }

    await runDetailQueue({
      items: collected,
      label: "Glints",
      fetchDetails,
      refreshDetails,
      canFetch: (item) => Boolean(item.jobId),
      onProgress,
      fetcher: async (item) => {
        const detail = await extractJobDetail(page, item.jobId);
        if (detail) Object.assign(item, detail);
      },
    });

    return {
      source: "Glints",
      totalCount: totalCount || collected.length,
      totalPages,
      items: collected,
    };
  });
};
