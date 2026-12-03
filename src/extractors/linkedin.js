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

const WORK_TYPE_MAP = Object.freeze({
  "on-site": "ON_SITE",
  onsite: "ON_SITE",
  hybrid: "HYBRID",
  remote: "REMOTE",
});

const EMPLOYMENT_TYPE_MAP = Object.freeze({
  "full-time": "FULL_TIME",
  "part-time": "PART_TIME",
  contract: "CONTRACT",
  temporary: "CONTRACT",
  internship: "INTERNSHIP",
  freelance: "FREELANCE",
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const normalizeWorkType = (rawType) => {
  if (!rawType) return null;
  return WORK_TYPE_MAP[rawType.trim().toLowerCase()] ?? null;
};

const normalizeEmploymentType = (rawType) => {
  if (!rawType) return null;
  return EMPLOYMENT_TYPE_MAP[rawType.trim().toLowerCase()] ?? null;
};

const scrapeCurrentLinkedInStage = (page) =>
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
      const visibleTitle = titleEl.querySelector('span[aria-hidden="true"]')?.innerText?.trim();
      const position = (visibleTitle || titleEl.innerText || "").trim();

      const metaText = paragraphs[1]?.innerText?.trim() ?? "";
      const [companyName = "", locationRaw = ""] = metaText.split(" · ");
      const workTypeMatch = locationRaw.match(/\(([^)]+)\)\s*$/);
      const locationTypeRaw = workTypeMatch?.[1]?.trim() ?? null;
      const location = workTypeMatch ? locationRaw.replace(workTypeMatch[0], "").trim() : locationRaw.trim();

      items.push({
        jobId,
        jobUrl: `https://www.linkedin.com/jobs/view/${jobId}/`,
        position,
        companyName: companyName.trim(),
        location: location || null,
        locationTypeRaw,
        timeText: paragraphs[2]?.innerText?.trim() ?? "",
      });
    }

    return items;
  });

const scrapeLinkedInDetailDom = (page) =>
  page.evaluate(() => {
    const main = document.querySelector("main");
    if (!main) return null;

    const findHeading = (pattern) =>
      [...main.querySelectorAll("h2, h3")].find((el) => pattern.test(el.textContent?.trim() ?? ""));

    const aboutJobHeading = findHeading(/^about the job$/i);
    let jobDescriptionHtml = null;
    let jobDescriptionText = null;
    if (aboutJobHeading) {
      const section = aboutJobHeading.parentElement?.parentElement;
      const box = section?.querySelector('[data-testid="expandable-text-box"]');
      if (box) {
        const clone = box.cloneNode(true);
        clone.querySelectorAll('[data-testid="expandable-text-button"]').forEach((btn) => btn.remove());
        jobDescriptionHtml = clone.innerHTML.trim();
        jobDescriptionText = clone.textContent?.replace(/\s+\n/g, "\n").trim() ?? null;
      }
    }

    const aboutCompanyHeading = findHeading(/^about the company$/i);
    let companyDescriptionText = null;
    let industry = null;
    let companySize = null;
    if (aboutCompanyHeading) {
      const section = aboutCompanyHeading.parentElement?.parentElement;
      const texts = [...(section?.querySelectorAll("p, span") ?? [])]
        .map((el) => el.innerText?.trim())
        .filter(Boolean);
      const metaLine = texts.find((t) => t.includes("•") && /employees|on linkedin/i.test(t));
      if (metaLine) {
        const parts = metaLine.split("•").map((part) => part.trim());
        industry = parts[0] ?? null;
        companySize = parts[1] ?? null;
      }
      const box = section?.querySelector('[data-testid="expandable-text-box"]');
      if (box) {
        const clone = box.cloneNode(true);
        clone.querySelectorAll('[data-testid="expandable-text-button"]').forEach((btn) => btn.remove());
        companyDescriptionText = clone.textContent?.trim() ?? null;
      } else {
        const longestParagraph = [...(section?.querySelectorAll("p") ?? [])]
          .map((p) => p.innerText?.trim() ?? "")
          .filter((t) => t.length > 40 && !t.includes("•"))
          .sort((a, b) => b.length - a.length)[0];
        companyDescriptionText = longestParagraph ?? null;
      }
    }

    const leafTexts = [...main.querySelectorAll("span, button")]
      .filter((el) => el.children.length === 0)
      .map((el) => el.textContent?.trim() ?? "")
      .filter(Boolean);

    const employmentTypeRaw =
      leafTexts.find((t) => /^(full-time|part-time|contract|temporary|internship|freelance)$/i.test(t)) ?? null;
    const locationTypeRaw = leafTexts.find((t) => /^(on-site|hybrid|remote)$/i.test(t)) ?? null;
    const salaryText =
      leafTexts.find((t) => /(\bRp\b|\bIDR\b|\bUSD\b|\$)\s?[\d.,]+/i.test(t) && t.length < 80) ?? null;

    const hiringHeading = findHeading(/meet the hiring team/i);
    let recruiter = null;
    if (hiringHeading) {
      const section = hiringHeading.parentElement?.parentElement;
      const profileLink = section?.querySelector('a[href*="/in/"]');
      if (profileLink) {
        recruiter = {
          name: profileLink.innerText?.trim() ?? null,
          profileUrl: profileLink.href ?? null,
        };
      }
    }

    return {
      employmentTypeRaw,
      locationTypeRaw,
      salaryText,
      industry,
      companySize,
      recruiter,
      jobDescriptionHtml,
      jobDescriptionText,
      companyDescriptionText,
    };
  });

const extractLinkedInJobDetail = async (page, jobUrl) => {
  try {
    await page.goto(jobUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="expandable-text-box"], main h2', { timeout: PAGE_WAIT_TIMEOUT_MS }).catch(() => {});
    await sleep(DETAIL_DELAY_MS);

    const raw = await scrapeLinkedInDetailDom(page);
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
      companyDescriptionText: raw.companyDescriptionText,
      detailsFetchedAt: new Date().toISOString(),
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
      const targetUrl = `${LINKEDIN_TRACKER_BASE}${stage.query}`;
      await page.goto(targetUrl, { waitUntil: "domcontentloaded" });

      if (page.url().includes("/login") || page.url().includes("/checkpoint")) {
        throw new Error("LinkedIn belum login atau meminta verifikasi di Chrome. Silakan cek tab LinkedIn dulu.");
      }

      await page.waitForSelector("main", { timeout: PAGE_WAIT_TIMEOUT_MS }).catch(() => {});
      await sleep(PAGE_DELAY_MS);

      const stageItems = await scrapeCurrentLinkedInStage(page);

      for (const item of stageItems) {
        if (seenIds.has(item.jobId)) continue;
        seenIds.add(item.jobId);

        const id = `linkedin:${item.jobId}`;
        const prev = existingMap.get(id);

        collected.push({
          id,
          source: "LinkedIn",
          jobId: item.jobId,
          applicationId: null,
          companyName: item.companyName,
          position: item.position,
          status: stage.mappedStatus,
          statusRaw: stage.key,
          appliedDate: prev?.appliedDate ?? null,
          appliedText: item.timeText,
          jobUrl: item.jobUrl,
          employmentType: prev?.employmentType ?? null,
          locationType: normalizeWorkType(item.locationTypeRaw) ?? prev?.locationType ?? null,
          location: item.location ?? prev?.location ?? null,
          salary: prev?.salary ?? null,
          salaryText: prev?.salaryText ?? null,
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
      const targets = collected.filter((item) => item.jobUrl && (refreshDetails || !item.detailsFetchedAt));
      for (let idx = 0; idx < targets.length; idx += 1) {
        const item = targets[idx];
        onProgress?.(`  [LinkedIn detail ${idx + 1}/${targets.length}] ${item.position} @ ${item.companyName}`);
        const detail = await extractLinkedInJobDetail(page, item.jobUrl);
        if (detail) {
          const fallbackLocationType = item.locationType;
          Object.assign(item, detail);
          if (!item.locationType && fallbackLocationType) {
            item.locationType = fallbackLocationType;
          }
        }
      }
    }

    return {
      source: "LinkedIn",
      totalCount: collected.length,
      items: collected,
    };
  });
};
