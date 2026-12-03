const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest";
const GEMINI_TIMEOUT_MS = 30_000;
const MAX_RICH_TEXT_LENGTH = 50_000;

const SYSTEM_PROMPT = [
  "Kamu adalah asisten perapihan deskripsi lowongan kerja untuk tracker lamaran berbahasa Indonesia.",
  "Tugasmu: terima teks/HTML deskripsi lowongan (bisa berbahasa Inggris, Indonesia, atau campuran), lalu hasilkan HTML bersih dalam Bahasa Indonesia yang profesional dan konsisten.",
  "Aturan ketat:",
  "1. Terjemahkan seluruh kalimat berbahasa Inggris ke Bahasa Indonesia yang natural dan profesional. Pertahankan istilah teknis standar industri (misal: Backend, Frontend, Fullstack, REST API, Node.js, Vue.js, React, SQL, Docker, Git, CI/CD, Microservices, Agile).",
  "2. Gunakan struktur bagian yang rapi dengan pola heading <p><strong>...</strong></p> diikuti <p> atau <ul><li>...</li></ul>, misalnya: Deskripsi Pekerjaan, Tanggung Jawab Utama, Kualifikasi Minimum, Kualifikasi Tambahan, Benefit (hanya sertakan bagian yang memang ada pada teks sumber; DILARANG mengarang informasi baru).",
  "3. Tag HTML yang diizinkan HANYA: <p>, <br />, <strong>, <em>, <ul>, <ol>, <li>.",
  "4. Kembalikan HANYA HTML mentah tanpa markdown code fence (jangan bungkus dengan ```html) dan tanpa penjelasan tambahan.",
].join("\n");

const stripCodeFences = (raw) =>
  String(raw ?? "")
    .trim()
    .replace(/^```(?:html)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

export const formatJobDescriptionToIndonesian = async (rawHtml, { apiKey, model = DEFAULT_GEMINI_MODEL } = {}) => {
  const cleanedInput = String(rawHtml ?? "").trim();
  if (!cleanedInput) return null;
  if (!apiKey) return cleanedInput.slice(0, MAX_RICH_TEXT_LENGTH);

  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: "user",
          parts: [{ text: cleanedInput.slice(0, 20_000) }],
        },
      ],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 4096,
      },
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Gemini API HTTP ${response.status}: ${errText.slice(0, 200)}`);
  }

  const json = await response.json();
  const output = json?.candidates?.[0]?.content?.parts?.map((p) => p?.text ?? "").join("") ?? "";
  const formatted = stripCodeFences(output);

  if (!formatted) return cleanedInput.slice(0, MAX_RICH_TEXT_LENGTH);
  return formatted.slice(0, MAX_RICH_TEXT_LENGTH);
};
