const JOBSTREET_APPLIED_URL = "https://id.jobstreet.com/id/my-activity/applied-jobs";
const JOBSTREET_JOB_BASE = "https://id.jobstreet.com/id/job";
const PAGE_DELAY_MS = 700;
const DRAWER_DELAY_MS = 500;
const DETAIL_DELAY_MS = 700;
const PAGE_WAIT_TIMEOUT_MS = 15_000;

const SHORT_MONTH_MAP = Object.freeze({
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  mei: 5,
  may: 5,
  jun: 6,
  jul: 7,
  agu: 8,
  agt: 8,
  aug: 8,
  sep: 9,
  okt: 10,
  oct: 10,
  nov: 11,
  des: 12,
  dec: 12,
});

const STATUS_MAP = Object.freeze({
  "dilamar di jobstreet": "APPLIED",
  "applied on jobstreet": "APPLIED",
  "telah membuka situs lamaran perusahaan": "APPLIED",
  "dilihat oleh perusahaan": "SCREENING",
  "viewed by employer": "SCREENING",
  "lamaran dilihat": "SCREENING",
  "masuk daftar pendek": "SCREENING",
  shortlisted: "SCREENING",
  wawancara: "INTERVIEW",
  interview: "INTERVIEW",
  ditawarkan: "OFFERING",
  diterima: "ACCEPTED",
  "tidak cocok": "REJECTED",
  "tidak sesuai": "REJECTED",
  "tidak terpilih": "REJECTED",
  unsuccessful: "REJECTED",
});

const EMPLOYMENT_TYPE_MAP = Object.freeze({
  "full time": "FULL_TIME",
  "full-time": "FULL_TIME",
  "penuh waktu": "FULL_TIME",
  "part time": "PART_TIME",
  "part-time": "PART_TIME",
  "paruh waktu": "PART_TIME",
  contract: "CONTRACT",
  "contract/temp": "CONTRACT",
  kontrak: "CONTRACT",
  "casual/vacation": "FREELANCE",
  freelance: "FREELANCE",
  internship: "INTERNSHIP",
  magang: "INTERNSHIP",
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const parseShortDate = (rawText) => {
  if (!rawText) return null;
  const match = rawText.match(/(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})/);
  if (!match) return null;

  const [, dayStr, monthToken, yearStr] = match;
  const month = SHORT_MONTH_MAP[monthToken.slice(0, 3).toLowerCase()];
  if (!month) return null;

  return `${yearStr}-${String(month).padStart(2, "0")}-${String(Number(dayStr)).padStart(2, "0")}`;
};

const normalizeStatus = (statusText) => {
  const key = (statusText ?? "").trim().toLowerCase();
  if (STATUS_MAP[key]) return STATUS_MAP[key];
  if (key.includes("dilihat") || key.includes("viewed") || key.includes("shortlist")) return "SCREENING";
  if (key.includes("wawancara") || key.includes("interview")) return "INTERVIEW";
  if (key.includes("tidak") || key.includes("unsuccessful") || key.includes("ditolak")) return "REJECTED";
  return "APPLIED";
};

const normalizeEmploymentType = (rawType) => {
  if (!rawType) return null;
  return EMPLOYMENT_TYPE_MAP[rawType.trim().toLowerCase()] ?? null;
};

const normalizeWorkArrangement = (rawText) => {
  const text = (rawText ?? "").toLowerCase();
  if (text.includes("hybrid")) return "HYBRID";
  if (text.includes("remote") || text.includes("work from home") || text.includes("wfh")) return "REMOTE";
  if (text.includes("on-site") || text.includes("onsite") || text.includes("di lokasi") || text.includes("wfo")) {
    return "ON_SITE";
  }
  return null;
};

const parseIdrSalary = (rawSalary) => {
  if (!rawSalary) return null;
  const normalized = rawSalary.replace(/\u00a0/g, " ");
  const matches = [...normalized.matchAll(/(\d{1,3}(?:\.\d{3})+|\d{6,})/g)]
    .map((m) => Number(m[1].replace(/\./g, "")))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (matches.length === 0) return null;

  const currency = /usd|\$/i.test(normalized) ? "USD" : "IDR";
  const unit = /year|tahun/i.test(normalized) ? "YEAR" : "MONTH";
  return {
    currency,
    min: matches[0],
    max: matches[1] ?? matches[0],
    unit,
  };
};

const scrapeJobStreetListPage = (page) =>
  page.evaluate(() => {
    const cards = [...document.querySelectorAll('div[data-automation^="job-item-"]')];
    const items = cards.map((card) => {
      const automationId = card.getAttribute("data-automation") ?? "";

      const getTextWithoutSrOnly = (el) => {
        if (!el) return "";
        const clone = el.cloneNode(true);
        clone.querySelectorAll("span").forEach((span) => {
          const text = span.textContent ?? "";
          if (
            /^(Posisi Pekerjaan|Perusahaan|Lokasi)\s*$/i.test(text.trim()) ||
            /two thousand|nineteen|twenty-/i.test(text)
          ) {
            span.remove();
          }
        });
        return clone.textContent?.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim() ?? "";
      };

      const titleBtn = card.querySelector('h4 [role="button"]');
      const position = getTextWithoutSrOnly(titleBtn);

      const allSpans = [...card.querySelectorAll("span")];
      const findLabeledSpan = (prefix) => {
        const container = allSpans.find(
          (span) => span.children.length > 0 && span.textContent?.trim().startsWith(prefix)
        );
        return getTextWithoutSrOnly(container);
      };

      const companyName = findLabeledSpan("Perusahaan");
      const location = findLabeledSpan("Lokasi");

      const leafSpans = allSpans
        .filter((span) => span.children.length === 0)
        .map((span) => span.textContent?.replace(/\u00a0/g, " ").trim() ?? "")
        .filter(Boolean);

      const salaryText =
        leafSpans.find((t) => /\bRp\b|\$|per month|per bulan|per tahun/i.test(t)) ?? null;

      const statusRaw =
        leafSpans.find((t) =>
          /dilamar|dilihat|telah membuka|wawancara|interview|shortlist|ditolak|tidak|applied|viewed|unsuccessful/i.test(
            t
          )
        ) ?? "";

      const dateSpan = allSpans.find((span) => /\d{1,2}\s+[A-Za-z]{3}\s+\d{4}/.test(span.textContent ?? ""));
      const appliedText = getTextWithoutSrOnly(dateSpan);

      return {
        automationId,
        position,
        companyName,
        location: location || null,
        salaryText,
        statusRaw,
        appliedText,
      };
    });

    const pageLinks = [...document.querySelectorAll('nav[aria-label="Pagination"] a[aria-label^="Go to page "]')];
    const maxPage = pageLinks.reduce((max, link) => {
      const n = Number(link.getAttribute("aria-label")?.match(/(\d+)/)?.[1]) || 1;
      return Math.max(max, n);
    }, 1);

    return { items, totalPages: maxPage };
  });

const resolveJobIdByClickingCard = async (page, automationId, previousJobId) => {
  const selector = `div[data-automation="${automationId}"] h4 [role="button"]`;
  const button = await page.$(selector);
  if (!button) return { jobId: null, jobUrl: null };

  await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await button.click();

  await page
    .waitForFunction(
      (prevId) => {
        const dialogLink = document.querySelector('[role="dialog"] a[href*="/id/job/"]');
        const hrefId = dialogLink?.getAttribute("href")?.match(/\/id\/job\/(\d+)/)?.[1] ?? null;
        const urlId = window.location.pathname.match(/\/applied-jobs\/(\d+)/)?.[1] ?? null;
        const currentId = hrefId || urlId;
        return Boolean(currentId && currentId !== prevId);
      },
      { timeout: 5_000 },
      previousJobId
    )
    .catch(() => {});

  const resolved = await page.evaluate(() => {
    const urlMatch = window.location.pathname.match(/\/applied-jobs\/(\d+)/);
    const dialogLink = document.querySelector('[role="dialog"] a[href*="/id/job/"]');
    const href = dialogLink?.getAttribute("href") ?? "";
    const hrefMatch = href.match(/\/id\/job\/(\d+)/);
    const jobId = hrefMatch?.[1] ?? urlMatch?.[1] ?? null;
    const jobUrl = href ? new URL(href, window.location.origin).href : null;
    return { jobId, jobUrl };
  });

  const closedByButton = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) return true;
    const closeBtn =
      dialog.querySelector('button[aria-label*="Tutup" i], button[aria-label*="Close" i]') ||
      dialog.querySelector("button");
    if (closeBtn) {
      closeBtn.click();
      return true;
    }
    return false;
  });

  if (!closedByButton) {
    await page.keyboard.press("Escape").catch(() => {});
  }

  await page
    .waitForFunction(() => !document.querySelector('[role="dialog"]'), { timeout: 3_000 })
    .catch(() => {});
  await sleep(DRAWER_DELAY_MS);

  return resolved;
};

const scrapeJobStreetDetailDom = (page, jobId) =>
  page.evaluate((targetJobId) => {
    const getText = (sel) =>
      document.querySelector(sel)?.textContent?.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim() ?? null;
    const descEl = document.querySelector('[data-automation="jobAdDetails"]');

    let apolloJob = null;
    try {
      const rootQuery = window.SEEK_APOLLO_DATA?.ROOT_QUERY;
      if (rootQuery) {
        const key = Object.keys(rootQuery).find(
          (k) => k.startsWith("jobDetails:") && (!targetJobId || k.includes(String(targetJobId)))
        );
        apolloJob = key ? rootQuery[key]?.job ?? null : null;
      }
    } catch {
      apolloJob = null;
    }

    const workArrangements = Array.isArray(apolloJob?.workArrangements?.data)
      ? apolloJob.workArrangements.data.map((w) => w?.label?.text).filter(Boolean).join(", ")
      : null;

    const companyProfileEl =
      document.querySelector('[data-automation="company-profile-overview"]') ||
      document.querySelector('[data-automation="advertiser-description"]');

    return {
      title: getText('h1[data-automation="job-detail-title"]') ?? apolloJob?.title ?? null,
      companyName: getText('[data-automation="advertiser-name"]') ?? apolloJob?.advertiser?.name ?? null,
      location: getText('[data-automation="job-detail-location"]') ?? null,
      classification: getText('[data-automation="job-detail-classifications"]') ?? null,
      workTypeRaw: getText('[data-automation="job-detail-work-type"]') ?? null,
      workArrangementsRaw: workArrangements,
      salaryText: getText('[data-automation="job-detail-salary"]') ?? apolloJob?.salary?.label ?? null,
      datePosted: apolloJob?.listedAt?.dateTimeUtc ?? null,
      validThrough: apolloJob?.expiresAt?.dateTimeUtc ?? null,
      isExpired: apolloJob?.isExpired ?? false,
      jobDescriptionHtml: descEl?.innerHTML?.trim() ?? null,
      jobDescriptionText: descEl?.innerText?.trim() ?? null,
      companyDescriptionHtml: companyProfileEl?.innerHTML?.trim() ?? null,
      companyDescriptionText: companyProfileEl?.innerText?.trim() ?? null,
    };
  }, jobId);

const extractJobStreetJobDetail = async (page, jobId, fallbackUrl) => {
  const detailUrl = fallbackUrl || `${JOBSTREET_JOB_BASE}/${jobId}?ref=applied`;
  try {
    await page.goto(detailUrl, { waitUntil: "domcontentloaded" });
    await page
      .waitForSelector('[data-automation="jobDetailsPage"], [data-automation="jobAdDetails"]', {
        timeout: PAGE_WAIT_TIMEOUT_MS,
      })
      .catch(() => {});
    await sleep(DETAIL_DELAY_MS);

    const raw = await scrapeJobStreetDetailDom(page, jobId);
    const salaryText = raw.salaryText;

    return {
      jobUrl: `${JOBSTREET_JOB_BASE}/${jobId}`,
      employmentType: normalizeEmploymentType(raw.workTypeRaw),
      locationType: normalizeWorkArrangement(`${raw.workArrangementsRaw ?? ""} ${raw.location ?? ""}`),
      location: raw.location,
      salary: parseIdrSalary(salaryText),
      salaryText,
      industry: raw.classification,
      datePosted: raw.datePosted,
      validThrough: raw.validThrough,
      isExpired: raw.isExpired,
      jobDescriptionHtml: raw.jobDescriptionHtml,
      jobDescriptionText: raw.jobDescriptionText,
      companyDescriptionHtml: raw.companyDescriptionHtml,
      companyDescriptionText: raw.companyDescriptionText,
      detailsFetchedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      detailError: error?.message ?? "Gagal mengambil detail JobStreet",
      detailsFetchedAt: null,
    };
  }
};

export const extractJobStreetApplications = async (withPage, options = {}) => {
  const { existingMap = new Map(), fetchDetails = true, refreshDetails = false, onProgress } = options;

  return withPage(async (page) => {
    const collected = [];
    const seenIds = new Set();
    let totalPages = 1;

    for (let currentPage = 1; currentPage <= totalPages; currentPage += 1) {
      const targetUrl = currentPage === 1 ? JOBSTREET_APPLIED_URL : `${JOBSTREET_APPLIED_URL}?page=${currentPage}`;
      await page.goto(targetUrl, { waitUntil: "domcontentloaded" });

      if (page.url().includes("/login") || page.url().includes("auth.")) {
        throw new Error("JobStreet belum login di Chrome. Silakan login JobStreet terlebih dahulu lalu jalankan ulang.");
      }

      await page.waitForSelector('div[data-automation^="job-item-"]', { timeout: PAGE_WAIT_TIMEOUT_MS }).catch(() => {});
      await sleep(PAGE_DELAY_MS);

      const snapshot = await scrapeJobStreetListPage(page);
      if (currentPage === 1) {
        totalPages = snapshot.totalPages;
      }

      let lastJobId = null;
      for (const card of snapshot.items) {
        const { jobId, jobUrl } = await resolveJobIdByClickingCard(page, card.automationId, lastJobId);
        if (jobId) lastJobId = jobId;
        const dedupeKey = jobId || `${card.companyName}::${card.position}`;
        if (seenIds.has(dedupeKey)) continue;
        seenIds.add(dedupeKey);

        const id = `jobstreet:${dedupeKey}`;
        const prev = existingMap.get(id);

        collected.push({
          id,
          source: "Jobstreet",
          jobId,
          applicationId: null,
          companyName: card.companyName,
          position: card.position,
          status: normalizeStatus(card.statusRaw),
          statusRaw: card.statusRaw,
          appliedDate: parseShortDate(card.appliedText),
          appliedText: card.appliedText,
          jobUrl: jobId ? `${JOBSTREET_JOB_BASE}/${jobId}` : jobUrl ?? prev?.jobUrl ?? null,
          employmentType: prev?.employmentType ?? null,
          locationType: prev?.locationType ?? null,
          location: card.location ?? prev?.location ?? null,
          salary: parseIdrSalary(card.salaryText) ?? prev?.salary ?? null,
          salaryText: card.salaryText ?? prev?.salaryText ?? null,
          industry: prev?.industry ?? null,
          companySize: prev?.companySize ?? null,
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
        onProgress?.(`  [JobStreet detail ${idx + 1}/${targets.length}] ${item.position} @ ${item.companyName}`);
        const detail = await extractJobStreetJobDetail(page, item.jobId, item.jobUrl);
        if (detail) {
          const fallbackSalary = item.salary;
          const fallbackSalaryText = item.salaryText;
          const fallbackLocation = item.location;
          Object.assign(item, detail);
          if (!item.salary && fallbackSalary) item.salary = fallbackSalary;
          if (!item.salaryText && fallbackSalaryText) item.salaryText = fallbackSalaryText;
          if (!item.location && fallbackLocation) item.location = fallbackLocation;
        }
      }
    }

    return {
      source: "Jobstreet",
      totalCount: collected.length,
      totalPages,
      items: collected,
    };
  });
};
