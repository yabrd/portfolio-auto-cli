import {
  buildApplicationDraft,
  normalizeEmploymentType,
  normalizeWorkType,
  runDetailQueue,
  sleep,
} from "../lib/shared.js";

const LINKEDIN_TRACKER_BASE = "https://www.linkedin.com/jobs-tracker/";
const PAGE_DELAY_MS = 700;
const DETAIL_DELAY_MS = 900;
const PAGE_WAIT_TIMEOUT_MS = 15_000;

const LINKEDIN_STAGES = Object.freeze([
  { key: "applied", query: "?stage=applied", mappedStatus: "APPLIED" },
  { key: "interview", query: "?stage=interview", mappedStatus: "INTERVIEW" },
  { key: "clicked_apply", query: "?stage=clicked_apply", mappedStatus: "WISHLIST" },
  { key: "saved", query: "", mappedStatus: "WISHLIST" },
]);

const scrapeStageList = (page) =>
  page.evaluate(() => {
    const seen = new Set();
    const items = [];

    for (const link of document.querySelectorAll('main a[href*="/jobs/view/"]')) {
      const paragraphs = [...link.querySelectorAll("p")];
      if (paragraphs.length < 2) continue;

      const jobId = link.href.match(/\/jobs\/view\/(\d+)/)?.[1];
      if (!jobId || seen.has(jobId)) continue;
      seen.add(jobId);

      const titleEl = paragraphs[0];
      const position = (titleEl.querySelector('span[aria-hidden="true"]')?.innerText?.trim() || titleEl.innerText || "").trim();
      const [companyName = "", locationRaw = ""] = (paragraphs[1]?.innerText?.trim() ?? "").split(" · ");
      const workTypeMatch = locationRaw.match(/\(([^)]+)\)\s*$/);
      const location = workTypeMatch ? locationRaw.replace(workTypeMatch[0], "").trim() : locationRaw.trim();

      items.push({
        jobId,
        jobUrl: `https://www.linkedin.com/jobs/view/${jobId}/`,
        position,
        companyName: companyName.trim(),
        location: location || null,
        locationTypeRaw: workTypeMatch?.[1]?.trim() ?? null,
        timeText: paragraphs[2]?.innerText?.trim() ?? "",
      });
    }

    return items;
  });

const extractJobDetail = async (page, jobUrl) => {
  try {
    await page.goto(jobUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="expandable-text-box"], main h2', { timeout: PAGE_WAIT_TIMEOUT_MS }).catch(() => {});
    await sleep(DETAIL_DELAY_MS);

    const raw = await page.evaluate(() => {
      const main = document.querySelector("main");
      if (!main) return null;

      const findHeading = (pattern) =>
        [...main.querySelectorAll("h2, h3")].find((el) => pattern.test(el.textContent?.trim() ?? ""));

      let jobDescriptionHtml = null;
      let jobDescriptionText = null;
      const aboutJobBox = findHeading(/^about the job$/i)?.parentElement?.parentElement?.querySelector(
        '[data-testid="expandable-text-box"]'
      );
      if (aboutJobBox) {
        const clone = aboutJobBox.cloneNode(true);
        clone.querySelectorAll('[data-testid="expandable-text-button"]').forEach((btn) => btn.remove());
        jobDescriptionHtml = clone.innerHTML.trim();
        jobDescriptionText = clone.textContent?.replace(/\s+\n/g, "\n").trim() ?? null;
      }

      let industry = null;
      let companySize = null;
      const aboutCompanySection = findHeading(/^about the company$/i)?.parentElement?.parentElement;
      if (aboutCompanySection) {
        const metaLine = [...aboutCompanySection.querySelectorAll("p, span")]
          .map((el) => el.innerText?.trim())
          .find((t) => t && t.includes("•") && /employees|on linkedin/i.test(t));
        if (metaLine) {
          const parts = metaLine.split("•").map((part) => part.trim());
          industry = parts[0] ?? null;
          companySize = parts[1] ?? null;
        }
      }

      const leafTexts = [...main.querySelectorAll("span, button")]
        .filter((el) => el.children.length === 0)
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean);

      const profileLink = findHeading(/meet the hiring team/i)?.parentElement?.parentElement?.querySelector('a[href*="/in/"]');

      return {
        employmentTypeRaw:
          leafTexts.find((t) => /^(full-time|part-time|contract|temporary|internship|freelance)$/i.test(t)) ?? null,
        locationTypeRaw: leafTexts.find((t) => /^(on-site|hybrid|remote)$/i.test(t)) ?? null,
        salaryText: leafTexts.find((t) => /(\bRp\b|\bIDR\b|\bUSD\b|\$)\s?[\d.,]+/i.test(t) && t.length < 80) ?? null,
        industry,
        companySize,
        recruiter: profileLink
          ? { name: profileLink.innerText?.trim() ?? null, profileUrl: profileLink.href ?? null }
          : null,
        jobDescriptionHtml,
        jobDescriptionText,
      };
    });

    if (!raw) return null;

    return {
      employmentType: normalizeEmploymentType(raw.employmentTypeRaw),
      locationType: normalizeWorkType(raw.locationTypeRaw),
      salaryText: raw.salaryText,
      industry: raw.industry,
      companySize: raw.companySize,
      recruiter: raw.recruiter,
      jobDescriptionHtml: raw.jobDescriptionHtml,
      jobDescriptionText: raw.jobDescriptionText,
      detailsFetchedAt: raw.jobDescriptionHtml || raw.jobDescriptionText ? new Date().toISOString() : null,
    };
  } catch (error) {
    return {
      detailError: error?.message ?? "Gagal mengambil detail LinkedIn",
      detailsFetchedAt: null,
    };
  }
};

export const extractLinkedInJobs = async (withPage, options = {}) => {
  const { existingMap = new Map(), fetchDetails = true, refreshDetails = false, onProgress } = options;

  return withPage(async (page) => {
    const collected = [];
    const seenIds = new Set();

    for (const stage of LINKEDIN_STAGES) {
      await page.goto(`${LINKEDIN_TRACKER_BASE}${stage.query}`, { waitUntil: "domcontentloaded" });

      if (page.url().includes("/login") || page.url().includes("/checkpoint")) {
        throw new Error("LinkedIn belum login atau meminta verifikasi di Chrome. Silakan cek tab LinkedIn dulu.");
      }

      await page.waitForSelector("main", { timeout: PAGE_WAIT_TIMEOUT_MS }).catch(() => {});
      await sleep(PAGE_DELAY_MS);

      for (const item of await scrapeStageList(page)) {
        if (seenIds.has(item.jobId)) continue;
        seenIds.add(item.jobId);

        const id = `linkedin:${item.jobId}`;
        const prev = existingMap.get(id);

        collected.push(
          buildApplicationDraft(
            {
              id,
              source: "LinkedIn",
              jobId: item.jobId,
              companyName: item.companyName,
              position: item.position,
              status: stage.mappedStatus,
              statusRaw: stage.key,
              appliedText: item.timeText,
              jobUrl: item.jobUrl,
              locationType: normalizeWorkType(item.locationTypeRaw),
              location: item.location,
            },
            prev
          )
        );
      }
    }

    await runDetailQueue({
      items: collected,
      label: "LinkedIn",
      fetchDetails,
      refreshDetails,
      canFetch: (item) => Boolean(item.jobUrl),
      onProgress,
      fetcher: async (item) => {
        const detail = await extractJobDetail(page, item.jobUrl);
        if (!detail) return;
        const fallbackLocationType = item.locationType;
        Object.assign(item, detail);
        if (!item.locationType && fallbackLocationType) item.locationType = fallbackLocationType;
      },
    });

    return {
      source: "LinkedIn",
      totalCount: collected.length,
      items: collected,
    };
  });
};
