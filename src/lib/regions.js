import fs from "node:fs";
import path from "node:path";
import { REGIONS_CACHE_FILE } from "./config.js";
import { normalizeText } from "./shared.js";

const FETCH_TIMEOUT_MS = 10_000;

const PROVINCE_ALIASES = Object.freeze({
  "dki jakarta": "daerah khusus ibukota jakarta",
  "jakarta raya": "daerah khusus ibukota jakarta",
  "jakarta metropolitan area": "daerah khusus ibukota jakarta",
  "greater jakarta": "daerah khusus ibukota jakarta",
  jabodetabek: "daerah khusus ibukota jakarta",
  jakarta: "daerah khusus ibukota jakarta",
  "special capital region of jakarta": "daerah khusus ibukota jakarta",
  "west java": "jawa barat",
  "central java": "jawa tengah",
  "east java": "jawa timur",
  jogja: "daerah istimewa yogyakarta",
  yogyakarta: "daerah istimewa yogyakarta",
  "di yogyakarta": "daerah istimewa yogyakarta",
  "special region of yogyakarta": "daerah istimewa yogyakarta",
});

const SUBDISTRICT_TO_CITY_ALIASES = Object.freeze({
  "bandung kota": "kota bandung",
  "kota bekasi": "kota bekasi",
  "kebayoran lama": "jakarta selatan",
  "kebayoran baru": "jakarta selatan",
  mampang: "jakarta selatan",
  setiabudi: "jakarta selatan",
  tebet: "jakarta selatan",
  pancoran: "jakarta selatan",
  cilandak: "jakarta selatan",
  kemang: "jakarta selatan",
  sudirman: "jakarta selatan",
  kuningan: "jakarta selatan",
  menteng: "jakarta pusat",
  "tanah abang": "jakarta pusat",
  gambir: "jakarta pusat",
  kemayoran: "jakarta pusat",
  "kelapa gading": "jakarta utara",
  penjaringan: "jakarta utara",
  sunter: "jakarta utara",
  pluit: "jakarta utara",
  grogol: "jakarta barat",
  kebon: "jakarta barat",
  cengkareng: "jakarta barat",
  palmerah: "jakarta barat",
  cakung: "jakarta timur",
  matraman: "jakarta timur",
  "bekasi barat": "kota bekasi",
  "bekasi timur": "kota bekasi",
  "bekasi selatan": "kota bekasi",
  "bekasi utara": "kota bekasi",
  cikarang: "kabupaten bekasi",
  serpong: "kota tangerang selatan",
  bsd: "kota tangerang selatan",
  bintaro: "kota tangerang selatan",
  ciputat: "kota tangerang selatan",
});

const stripRegionPrefix = (name) =>
  normalizeText(name).replace(/^(kota administrasi|kabupaten administrasi|kota|kabupaten|kab)\s+/i, "");

const fetchJson = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status} saat mengambil ${url}`);
  return response.json();
};

export const loadRegionsIndex = async (apiBase) => {
  if (fs.existsSync(REGIONS_CACHE_FILE)) {
    try {
      const cached = JSON.parse(fs.readFileSync(REGIONS_CACHE_FILE, "utf8"));
      if (Array.isArray(cached?.provinces) && cached.provinces.length > 0) return cached;
    } catch {
      fs.unlinkSync(REGIONS_CACHE_FILE);
    }
  }

  if (!apiBase) return null;

  const base = apiBase.replace(/\/+$/, "");
  const provJson = await fetchJson(`${base}/regions/provinces`);
  const provinces = Array.isArray(provJson?.data) ? provJson.data : [];

  const citiesByProvince = {};
  for (const prov of provinces) {
    try {
      const cityJson = await fetchJson(`${base}/regions/provinces/${prov.id}/cities`);
      citiesByProvince[prov.id] = Array.isArray(cityJson?.data) ? cityJson.data : [];
    } catch {
      citiesByProvince[prov.id] = [];
    }
  }

  const index = {
    fetchedAt: new Date().toISOString(),
    provinces,
    citiesByProvince,
  };

  fs.mkdirSync(path.dirname(REGIONS_CACHE_FILE), { recursive: true });
  fs.writeFileSync(REGIONS_CACHE_FILE, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  return index;
};

export const resolveRegionFromText = (rawLocation, regionsIndex) => {
  if (!rawLocation || !regionsIndex?.provinces?.length) {
    return { province_id: null, city_id: null, province_name: null, city_name: null };
  }

  const normalizedFull = normalizeText(rawLocation);
  const segments = rawLocation
    .split(/[,•|/\-]/)
    .map((part) => normalizeText(part))
    .filter(Boolean);
  const candidates = [...new Set([...segments, normalizedFull])];

  const allCities = Object.entries(regionsIndex.citiesByProvince ?? {}).flatMap(([provId, list]) =>
    list.map((city) => ({ ...city, provinceId: Number(provId) }))
  );

  let matchedProvince = null;
  for (const candidate of candidates) {
    const aliased = PROVINCE_ALIASES[candidate] ?? candidate;
    const found = regionsIndex.provinces.find((prov) => normalizeText(prov.nama) === aliased);
    if (found) {
      matchedProvince = found;
      break;
    }
  }

  let matchedCity = null;
  const searchPool = matchedProvince
    ? allCities.filter((city) => city.provinceId === matchedProvince.id)
    : allCities;

  for (const candidate of candidates) {
    const subAlias = SUBDISTRICT_TO_CITY_ALIASES[candidate];
    const targets = subAlias ? [subAlias, candidate] : [candidate];

    for (const target of targets) {
      const targetStripped = stripRegionPrefix(target);
      const found =
        searchPool.find((city) => normalizeText(city.nama) === target) ??
        searchPool.find((city) => stripRegionPrefix(city.nama) === targetStripped);
      if (found) {
        matchedCity = found;
        break;
      }
    }
    if (matchedCity) break;
  }

  if (!matchedCity) {
    for (const [subKey, cityAlias] of Object.entries(SUBDISTRICT_TO_CITY_ALIASES)) {
      if (!normalizedFull.includes(subKey)) continue;
      const found = searchPool.find(
        (city) => normalizeText(city.nama) === cityAlias || stripRegionPrefix(city.nama) === stripRegionPrefix(cityAlias)
      );
      if (found) {
        matchedCity = found;
        break;
      }
    }
  }

  if (matchedCity && !matchedProvince) {
    matchedProvince = regionsIndex.provinces.find((prov) => prov.id === matchedCity.provinceId) ?? null;
  }

  return {
    province_id: matchedProvince?.id ?? null,
    city_id: matchedCity?.id ?? null,
    province_name: matchedProvince?.nama ?? null,
    city_name: matchedCity?.nama ?? null,
  };
};
