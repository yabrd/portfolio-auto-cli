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

const EMPLOYMENT_TYPE_MAP = Object.freeze({
  full_time: "FULL_TIME",
  "penuh waktu": "FULL_TIME",
  part_time: "PART_TIME",
  "paruh waktu": "PART_TIME",
  contractor: "CONTRACT",
  contract: "CONTRACT",
  kontrak: "CONTRACT",
  freelance: "FREELANCE",
  harian: "FREELANCE",
  intern: "INTERNSHIP",
  internship: "INTERNSHIP",
  magang: "INTERNSHIP",
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const parseIndonesianDate = (rawText) => {
  if (!rawText) return null;
  const match = rawText.match(/(\w+)\s+(\d{1,2})\s+(\d{4})/i);
  if (!match) return null;

  const [, monthName, dayStr, yearStr] = match;
  const month = INDONESIAN_MONTH_MAP[monthName.toLowerCase()];
  if (!month) return null;

  const day = String(Number(dayStr)).padStart(2, "0");
  const monthPadded = String(month).padStart(2, "0");
  return `${yearStr}-${monthPadded}-${day}`;
};

const normalizeGlintsStatus = (statusText) => {
  const key = (statusText ?? "").trim().toLowerCase();
  return STATUS_MAP[key] ?? "APPLIED";
};

const normalizeEmploymentType = (rawType) => {
  if (!rawType) return null;
  const value = Array.isArray(rawType) ? rawType[0] : rawType;
  return EMPLOYMENT_TYPE_MAP[String(value).trim().toLowerCase()] ?? null;
};

const normalizeWorkArrangement = (rawText) => {
  const text = (rawText ?? "").toLowerCase();
  if (text.includes("hybrid")) return "HYBRID";
  if (text.includes("remote") || text.includes("dari rumah") || text.includes("wfh")) return "REMOTE";
  if (text.includes("di lokasi") || text.includes("on-site") || text.includes("onsite") || text.includes("wfo")) {
    return "ON_SITE";
  }
  return null;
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

const scrapeCurrentGlintsPage = (page) =>
  page.evaluate(() => {
    const header = document.querySelector(".my_application-header");
    const totalCount = Number(header?.getAttribute("data-application-count")) || 0;
    const pageInput = document.querySelector('.applications-pagination-container input[type="number"]');
    const maxPageFromInput = Number(pageInput?.getAttribute("max")) || 0;
    const pageButtons = [...document.querySelectorAll('button[class*="PaginateNumber"]')];
    const maxPageFromButtons = pageButtons.reduce((max, btn) => Math.max(max, Number(btn.textContent?.trim()) || 0), 0);
    const totalPages = Math.max(1, maxPageFromInput, maxPageFromButtons);

    const cards = [...document.querySelectorAll('[aria-label^="Application card"]')];
    const items = cards.map((card) => {
      const link = card.querySelector('a[href*="/user/applications/"]');
      const href = link?.getAttribute("href") ?? "";
      const applicationUrl = href ? new URL(href, window.location.origin).href : null;
      const applicationId = href.match(/\/user\/applications\/([^/?#]+)/)?.[1] ?? null;
      const jobEl = card.querySelector(".application_detail-job");
      const statusEl = card.querySelector('[class*="StatusTagsc__StatusTag"]');

      return {
        applicationId,
        jobId: jobEl?.getAttribute("data-job-id") ?? null,
        applicationUrl,
        position: card.querySelector('[class*="ApplicationInfosc__JobTitle"]')?.textContent?.trim() ?? "",
        companyName: card.querySelector('[class*="ApplicationInfosc__CompanyName"]')?.textContent?.trim() ?? "",
        appliedText: card.querySelector('[class*="ApplicationInfosc__ActionDate"]')?.textContent?.trim() ?? "",
        statusRaw: statusEl?.textContent?.trim() ?? "",
      };
    });

    return {
      url: window.location.href,
      totalCount,
      totalPages,
      items,
    };
  });

const scrapeGlintsDetailDom = (page) =>
  page.evaluate(() => {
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
    const companyDescEl = document.querySelector('[class*="AboutCompanySectionsc__CompanyDesc"]');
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
      companyDescriptionHtmlDom: companyDescEl?.innerHTML?.trim() ?? null,
      companyDescriptionTextDom: companyDescEl?.innerText?.trim() ?? null,
      companyMeta,
      officeAddress,
      recruiterName,
      recruiterActivity,
    };
  });

const extractGlintsJobDetail = async (page, jobId) => {
  if (!jobId) return null;
  const detailUrl = `${GLINTS_JOB_DETAIL_BASE}/${jobId}`;

  try {
    await page.goto(detailUrl, { waitUntil: "domcontentloaded" });
    await page
      .waitForSelector('script[type="application/ld+json"], [aria-label="Job Description"]', {
        timeout: PAGE_WAIT_TIMEOUT_MS,
      })
      .catch(() => {});
    await sleep(DETAIL_DELAY_MS);

    const raw = await scrapeGlintsDetailDom(page);
    const ld = raw.jobPosting;
    const address = ld?.jobLocation?.address;
    const locationParts = [address?.addressLocality, address?.addressRegion].filter(Boolean);

    return {
      publicJobUrl: raw.finalUrl,
      employmentType: normalizeEmploymentType(ld?.employmentType) ?? normalizeEmploymentType(raw.overviewText),
      locationType: normalizeWorkArrangement(raw.overviewText),
      location: locationParts.length > 0 ? locationParts.join(", ") : raw.officeAddress,
      officeAddress: address?.streetAddress || raw.officeAddress || null,
      salary: parseSalaryFromJsonLd(ld?.baseSalary),
      salaryText: raw.salaryText,
      industry: ld?.industry ?? raw.companyMeta?.[0] ?? null,
      companySize: raw.companyMeta?.[1] ?? null,
      jobBenefits: ld?.jobBenefits ?? null,
      datePosted: ld?.datePosted ?? null,
      validThrough: ld?.validThrough ?? null,
      recruiter: raw.recruiterName ? { name: raw.recruiterName, activity: raw.recruiterActivity } : null,
      jobDescriptionHtml: ld?.description ?? raw.jobDescriptionHtmlDom ?? null,
      jobDescriptionText: raw.jobDescriptionTextDom ?? null,
      companyDescriptionHtml: ld?.employerOverview ?? raw.companyDescriptionHtmlDom ?? null,
      companyDescriptionText: raw.companyDescriptionTextDom ?? null,
      detailsFetchedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      publicJobUrl: detailUrl,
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
      const snapshot = await scrapeCurrentGlintsPage(page);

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

        const canonicalFallbackUrl = item.jobId ? `${GLINTS_JOB_DETAIL_BASE}/${item.jobId}` : item.applicationUrl;
        const cachedPublicUrl = prev?.publicJobUrl?.includes("/opportunities/jobs/") ? prev.publicJobUrl : null;

        collected.push({
          id,
          source: "Glints",
          jobId: item.jobId,
          applicationId: item.applicationId,
          companyName: item.companyName,
          position: item.position,
          status: normalizeGlintsStatus(item.statusRaw),
          statusRaw: item.statusRaw,
          appliedDate: parseIndonesianDate(item.appliedText),
          appliedText: item.appliedText,
          jobUrl: cachedPublicUrl || canonicalFallbackUrl,
          publicJobUrl: cachedPublicUrl || canonicalFallbackUrl,
          applicationUrl: item.applicationUrl,
          employmentType: prev?.employmentType ?? null,
          locationType: prev?.locationType ?? null,
          location: prev?.location ?? null,
          salary: prev?.salary ?? null,
          salaryText: prev?.salaryText ?? null,
          industry: prev?.industry ?? null,
          companySize: prev?.companySize ?? null,
          officeAddress: prev?.officeAddress ?? null,
          jobBenefits: prev?.jobBenefits ?? null,
          recruiter: prev?.recruiter ?? null,
          jobDescriptionHtml: prev?.jobDescriptionHtml ?? null,
          jobDescriptionText: prev?.jobDescriptionText ?? null,
          companyDescriptionHtml: prev?.companyDescriptionHtml ?? null,
          companyDescriptionText: prev?.companyDescriptionText ?? null,
          detailsFetchedAt: prev?.detailsFetchedAt ?? null,
        });
      }
    }

    if (fetchDetails) {
      const targets = collected.filter((item) => item.jobId && (refreshDetails || !item.detailsFetchedAt));
      for (let idx = 0; idx < targets.length; idx += 1) {
        const item = targets[idx];
        onProgress?.(`  [Glints detail ${idx + 1}/${targets.length}] ${item.position} @ ${item.companyName}`);
        const detail = await extractGlintsJobDetail(page, item.jobId);
        if (detail) {
          Object.assign(item, detail);
          if (detail.publicJobUrl) item.jobUrl = detail.publicJobUrl;
        }
      }
    }

    return {
      source: "Glints",
      totalCount: totalCount || collected.length,
      totalPages,
      items: collected,
    };
  });
};
