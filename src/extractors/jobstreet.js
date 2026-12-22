import {
  buildApplicationDraft,
  normalizeEmploymentType,
  normalizeWorkType,
  runDetailQueue,
  sleep,
} from "../lib/shared.js";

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

const parseShortDate = (rawText) => {
  const match = String(rawText ?? "").match(/(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})/);
  if (!match) return null;
  const [, dayStr, monthToken, yearStr] = match;
  const month = SHORT_MONTH_MAP[monthToken.slice(0, 3).toLowerCase()];
  if (!month) return null;
  return `${yearStr}-${String(month).padStart(2, "0")}-${String(Number(dayStr)).padStart(2, "0")}`;
};

const normalizeStatus = (statusText) => {
  const key = String(statusText ?? "").trim().toLowerCase();
  if (STATUS_MAP[key]) return STATUS_MAP[key];
  if (key.includes("dilihat") || key.includes("viewed") || key.includes("shortlist")) return "SCREENING";
  if (key.includes("wawancara") || key.includes("interview")) return "INTERVIEW";
  if (key.includes("tidak") || key.includes("unsuccessful") || key.includes("ditolak")) return "REJECTED";
  return "APPLIED";
};

const parseIdrSalary = (rawSalary) => {
  if (!rawSalary) return null;
  const normalized = rawSalary.replace(/\u00a0/g, " ");
  const matches = [...normalized.matchAll(/(\d{1,3}(?:\.\d{3})+|\d{6,})/g)]
    .map((m) => Number(m[1].replace(/\./g, "")))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (matches.length === 0) return null;

  return {
    currency: /usd|\$/i.test(normalized) ? "USD" : "IDR",
    min: matches[0],
    max: matches[1] ?? matches[0],
    unit: /year|tahun/i.test(normalized) ? "YEAR" : "MONTH",
  };
};

const scrapeListPage = (page) =>
  page.evaluate(() => {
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

    const items = [...document.querySelectorAll('div[data-automation^="job-item-"]')].map((card) => {
      const allSpans = [...card.querySelectorAll("span")];
      const findLabeledSpan = (prefix) =>
        getTextWithoutSrOnly(
          allSpans.find((span) => span.children.length > 0 && span.textContent?.trim().startsWith(prefix))
        );

      const leafSpans = allSpans
        .filter((span) => span.children.length === 0)
        .map((span) => span.textContent?.replace(/\u00a0/g, " ").trim() ?? "")
        .filter(Boolean);

      const dateSpan = allSpans.find((span) => /\d{1,2}\s+[A-Za-z]{3}\s+\d{4}/.test(span.textContent ?? ""));

      return {
        automationId: card.getAttribute("data-automation") ?? "",
        position: getTextWithoutSrOnly(card.querySelector('h4 [role="button"]')),
        companyName: findLabeledSpan("Perusahaan"),
        location: findLabeledSpan("Lokasi") || null,
        salaryText: leafSpans.find((t) => /\bRp\b|\$|per month|per bulan|per tahun/i.test(t)) ?? null,
        statusRaw:
          leafSpans.find((t) =>
            /dilamar|dilihat|telah membuka|wawancara|interview|shortlist|ditolak|tidak|applied|viewed|unsuccessful/i.test(t)
          ) ?? "",
        appliedText: getTextWithoutSrOnly(dateSpan),
      };
    });

    const totalPages = [...document.querySelectorAll('nav[aria-label="Pagination"] a[aria-label^="Go to page "]')].reduce(
      (max, link) => Math.max(max, Number(link.getAttribute("aria-label")?.match(/(\d+)/)?.[1]) || 1),
      1
    );

    return { items, totalPages };
  });

const resolveJobIdByClickingCard = async (page, automationId, previousJobId) => {
  const button = await page.$(`div[data-automation="${automationId}"] h4 [role="button"]`);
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
    const href = document.querySelector('[role="dialog"] a[href*="/id/job/"]')?.getAttribute("href") ?? "";
    const hrefMatch = href.match(/\/id\/job\/(\d+)/);
    return {
      jobId: hrefMatch?.[1] ?? urlMatch?.[1] ?? null,
      jobUrl: href ? new URL(href, window.location.origin).href : null,
    };
  });

  const closedByButton = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) return true;
    const closeBtn =
      dialog.querySelector('button[aria-label*="Tutup" i], button[aria-label*="Close" i]') ||
      dialog.querySelector("button");
    if (!closeBtn) return false;
    closeBtn.click();
    return true;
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

const extractJobDetail = async (page, jobId, fallbackUrl) => {
  const detailUrl = fallbackUrl || `${JOBSTREET_JOB_BASE}/${jobId}?ref=applied`;
  try {
    await page.goto(detailUrl, { waitUntil: "domcontentloaded" });
    await page
      .waitForSelector('[data-automation="jobDetailsPage"], [data-automation="jobAdDetails"]', {
        timeout: PAGE_WAIT_TIMEOUT_MS,
      })
      .catch(() => {});
    await sleep(DETAIL_DELAY_MS);

    const raw = await page.evaluate((targetJobId) => {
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

      const workArrangementsRaw = Array.isArray(apolloJob?.workArrangements?.data)
        ? apolloJob.workArrangements.data.map((w) => w?.label?.text).filter(Boolean).join(", ")
        : null;

      return {
        location: getText('[data-automation="job-detail-location"]'),
        classification: getText('[data-automation="job-detail-classifications"]'),
        workTypeRaw: getText('[data-automation="job-detail-work-type"]'),
        workArrangementsRaw,
        salaryText: getText('[data-automation="job-detail-salary"]') ?? apolloJob?.salary?.label ?? null,
        jobDescriptionHtml: descEl?.innerHTML?.trim() ?? null,
        jobDescriptionText: descEl?.innerText?.trim() ?? null,
      };
    }, jobId);

    return {
      jobUrl: `${JOBSTREET_JOB_BASE}/${jobId}`,
      employmentType: normalizeEmploymentType(raw.workTypeRaw),
      locationType: normalizeWorkType(`${raw.workArrangementsRaw ?? ""} ${raw.location ?? ""}`),
      location: raw.location,
      salary: parseIdrSalary(raw.salaryText),
      salaryText: raw.salaryText,
      industry: raw.classification,
      jobDescriptionHtml: raw.jobDescriptionHtml,
      jobDescriptionText: raw.jobDescriptionText,
      detailsFetchedAt: raw.jobDescriptionHtml || raw.jobDescriptionText ? new Date().toISOString() : null,
    };
  } catch (error) {
    return {
      detailError: error?.message ?? "Gagal mengambil detail Jobstreet",
      detailsFetchedAt: null,
    };
  }
};

export const extractJobstreetApplications = async (withPage, options = {}) => {
  const { existingMap = new Map(), fetchDetails = true, refreshDetails = false, onProgress } = options;

  return withPage(async (page) => {
    const collected = [];
    const seenIds = new Set();
    let totalPages = 1;

    for (let currentPage = 1; currentPage <= totalPages; currentPage += 1) {
      const targetUrl = currentPage === 1 ? JOBSTREET_APPLIED_URL : `${JOBSTREET_APPLIED_URL}?page=${currentPage}`;
      await page.goto(targetUrl, { waitUntil: "domcontentloaded" });

      if (page.url().includes("/login") || page.url().includes("auth.")) {
        throw new Error("Jobstreet belum login di Chrome. Silakan login Jobstreet terlebih dahulu lalu jalankan ulang.");
      }

      await page.waitForSelector('div[data-automation^="job-item-"]', { timeout: PAGE_WAIT_TIMEOUT_MS }).catch(() => {});
      await sleep(PAGE_DELAY_MS);

      const snapshot = await scrapeListPage(page);
      if (currentPage === 1) totalPages = snapshot.totalPages;

      let lastJobId = null;
      for (const card of snapshot.items) {
        const { jobId, jobUrl } = await resolveJobIdByClickingCard(page, card.automationId, lastJobId);
        if (jobId) lastJobId = jobId;
        const dedupeKey = jobId || `${card.companyName}::${card.position}`;
        if (seenIds.has(dedupeKey)) continue;
        seenIds.add(dedupeKey);

        const id = `jobstreet:${dedupeKey}`;
        const prev = existingMap.get(id);

        collected.push(
          buildApplicationDraft(
            {
              id,
              source: "Jobstreet",
              jobId,
              companyName: card.companyName,
              position: card.position,
              status: normalizeStatus(card.statusRaw),
              statusRaw: card.statusRaw,
              appliedDate: parseShortDate(card.appliedText),
              appliedText: card.appliedText,
              jobUrl: jobId ? `${JOBSTREET_JOB_BASE}/${jobId}` : jobUrl,
              location: card.location,
              salary: parseIdrSalary(card.salaryText),
              salaryText: card.salaryText,
            },
            prev
          )
        );
      }
    }

    await runDetailQueue({
      items: collected,
      label: "Jobstreet",
      fetchDetails,
      refreshDetails,
      canFetch: (item) => Boolean(item.jobId),
      onProgress,
      fetcher: async (item) => {
        const detail = await extractJobDetail(page, item.jobId, item.jobUrl);
        if (!detail) return;
        const { salary, salaryText, location } = item;
        Object.assign(item, detail);
        if (!item.salary && salary) item.salary = salary;
        if (!item.salaryText && salaryText) item.salaryText = salaryText;
        if (!item.location && location) item.location = location;
      },
    });

    return {
      source: "Jobstreet",
      totalCount: collected.length,
      totalPages,
      items: collected,
    };
  });
};
