import { runPullCommand } from "./commands/pull.js";
import { runSyncCommand } from "./commands/sync.js";
import { writeErr, writeOut } from "./lib/shared.js";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const DIM = "\x1b[2m";

const printHelp = () => {
  const lines = [
    "",
    `${BOLD}${CYAN}portfolio-auto-cli${RESET} ${DIM}— Local Job Application Extractor & Tracker Sync CLI${RESET}`,
    "",
    `${BOLD}1. Tarik Data Loker dari Chrome Lokal (0 Token AI)${RESET}`,
    `  ${YELLOW}npm run pull${RESET}             Tarik Glints + LinkedIn + Jobstreet (detail incremental)`,
    `  ${YELLOW}npm run pull:fast${RESET}        Tarik list & update status saja tanpa buka halaman detail`,
    `  ${YELLOW}npm run pull:refresh${RESET}     Paksa ambil ulang detail seluruh loker`,
    `  ${YELLOW}npm run pull:glints${RESET}      Tarik khusus Glints`,
    `  ${YELLOW}npm run pull:linkedin${RESET}    Tarik khusus LinkedIn Job Tracker`,
    `  ${YELLOW}npm run pull:jobstreet${RESET}   Tarik khusus Jobstreet Indonesia`,
    "",
    `${BOLD}2. Sinkronisasi ke Job Tracker API (Anti-Duplikat + Auto-Translate)${RESET}`,
    `  ${GREEN}npm run sync:dry${RESET}         Preview rencana CREATE / UPDATE / SKIP tanpa ubah database`,
    `  ${GREEN}npm run sync${RESET}             Eksekusi translate Gemini + POST/PATCH ke TRACKER_ORIGIN`,
    "",
    `${BOLD}3. Flag Tambahan (Opsional)${RESET}`,
    `  ${CYAN}--source=all|glints|linkedin|jobstreet${RESET}   Pilih sumber tertentu saat pull`,
    `  ${CYAN}--no-details${RESET}                             Lewati pengambilan halaman detail`,
    `  ${CYAN}--refresh-details${RESET}                        Ambil ulang detail yang sudah di-cache`,
    `  ${CYAN}--dry-run${RESET} / ${CYAN}--apply${RESET}                      Mode preview atau eksekusi saat sync`,
    `  ${CYAN}--no-translate${RESET}                           Lewati terjemahan Gemini saat sync`,
    `  ${CYAN}--ws=<ws://127.0.0.1:PORT/...>${RESET}           Override WebSocket endpoint Chrome CDP`,
    "",
    `${BOLD}4. Prasyarat Singkat${RESET}`,
    `  - Buka Google Chrome & aktifkan Remote Debugging di ${CYAN}chrome://inspect/#remote-debugging${RESET}`,
    `  - Pastikan sudah login di Glints / Jobstreet / LinkedIn (dan tracker jika pakai sync)`,
    `  - Salin ${YELLOW}.env.example${RESET} -> ${YELLOW}.env${RESET} untuk mengatur TRACKER_ORIGIN`,
    `  - Salin ${YELLOW}gemini-keys.example.json${RESET} -> ${YELLOW}gemini-keys.json${RESET} untuk multi-key auto-translate Gemini`,
    "",
  ];
  writeOut(lines.join("\n"));
};

const COMMANDS = Object.freeze({
  pull: runPullCommand,
  sync: runSyncCommand,
  help: async () => printHelp(),
});

const main = async () => {
  const [firstArg, ...rest] = process.argv.slice(2);
  if (!firstArg || firstArg === "--help" || firstArg === "-h") {
    printHelp();
    return;
  }

  const handler = COMMANDS[firstArg];
  if (!handler) {
    throw new Error(`Perintah tidak dikenal: "${firstArg}". Jalankan "npm run help" untuk melihat daftar perintah.`);
  }

  await handler(rest);
};

main().catch((error) => {
  if (error?.code === "USER_CANCELLED") {
    writeOut("Dibatalkan.");
    process.exit(0);
  }
  writeErr(`[ERROR] ${error?.message ?? String(error)}`);
  process.exit(1);
});
