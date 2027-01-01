import { sendAndVerify } from "./wa-delivery.mjs";
import fs from "node:fs";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { restoreWaSessionFromStorage, backupWaSessionToStorage } from "./wa-session-storage.mjs";

// whatsapp-web.js 1.34.x re-injects its page bindings on every framenavigated,
// but puppeteer keeps bindings across navigations, so the second exposeFunction
// throws "Failed to add page binding ... already exists" and kills the process.
// Patch the helper (before requiring the lib, so Client.js destructures the
// patched reference) to tolerate that specific error.
const require = createRequire(import.meta.url);
const pupUtil = require("whatsapp-web.js/src/util/Puppeteer.js");
const origExpose = pupUtil.exposeFunctionIfAbsent;
pupUtil.exposeFunctionIfAbsent = async (page, name, fn) => {
  try {
    await origExpose(page, name, fn);
  } catch (err) {
    if (!String(err?.message || "").includes("already exists")) throw err;
  }
};
const { Client, LocalAuth } = require("whatsapp-web.js");

const CLIENT_ID = process.env.WA_CLIENT_ID || "cvb-group-list-temp";
const HEADLESS = (process.env.WA_HEADLESS || "true") !== "false";

// Persistent volume (Bunny MC, mounted 2026-08-18) survives restarts and
// redeploys, unlike the rest of the container disk. Falls back to the old
// project-relative path for local dev where the volume doesn't exist.
const WA_VOLUME_PATH = "/data/wa-session";
const WA_DATA_DIR = process.env.WA_DATA_DIR || (fs.existsSync(WA_VOLUME_PATH) ? WA_VOLUME_PATH : `${process.cwd()}/.wwebjs_auth`);
const GROUP_IDS_ENV = (process.env.WA_GROUP_IDS || "").trim();
const MESSAGE = (process.env.WA_ALERT_MESSAGE || "").trim();

function parseLocalGroupsFile() {
  const path = "whatsapp-groups.local";
  if (!fs.existsSync(path)) return [];
  const txt = readFileSync(path, "utf8");
  const lines = txt.split(/\r?\n/);
  const wanted = ["GROUP_JUNTA_CVB", "GROUP_CVB"];
  const out = [];
  for (const key of wanted) {
    const line = lines.find((l) => l.startsWith(`${key}=`));
    if (!line) continue;
    const val = line.split("=").slice(1).join("=").trim();
    if (val) out.push(val);
  }
  return out;
}

const GROUP_IDS = GROUP_IDS_ENV
  ? GROUP_IDS_ENV.split(",").map((s) => s.trim()).filter(Boolean)
  : parseLocalGroupsFile();

if (!GROUP_IDS.length) {
  console.error("Faltan grupos. Usa WA_GROUP_IDS o whatsapp-groups.local con GROUP_JUNTA_CVB/GROUP_CVB");
  process.exit(1);
}

if (!MESSAGE) {
  console.error("Falta WA_ALERT_MESSAGE");
  process.exit(1);
}

const client = new Client({
  authStrategy: new LocalAuth({ clientId: CLIENT_ID, dataPath: WA_DATA_DIR }),
  puppeteer: {
    headless: HEADLESS,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    // WA Web's first sync keeps the page busy for minutes; puppeteer's default
    // 180s protocolTimeout kills the send mid-sync. The watchdog bounds us.
    protocolTimeout: 600000,
  },
});

console.log(`Arrancando envío a ${GROUP_IDS.length} grupos (clientId=${CLIENT_ID}, headless=${HEADLESS})`);
const rootDir = process.cwd();

// Watchdog global: este proceso NUNCA debe colgarse — el dispatcher del runtime
// espera su salida y un cuelgue bloquea todos los ciclos de alertas siguientes.
const WATCHDOG_MS = Number(process.env.WA_SEND_TIMEOUT_MS || 420000);
const watchdog = setTimeout(async () => {
  console.error(`Timeout global de envío tras ${WATCHDOG_MS} ms — abortando`);
  // Close Chromium before exiting or it can outlive us holding the profile
  try { await Promise.race([client.destroy(), new Promise((r) => setTimeout(r, 5000))]); } catch {}
  process.exit(4);
}, WATCHDOG_MS);
watchdog.unref();

client.on("loading_screen", (percent, msg) => {
  console.log(`WA loading ${percent}% ${msg || ""}`);
});

client.on("authenticated", () => {
  console.log("WA autenticado");
});

client.on("qr", async () => {
  console.error("Se requiere QR: la sesión no es válida. Re-vincular con POST /api/whatsapp/start-qr");
  try { await client.destroy(); } catch {}
  process.exit(5);
});

client.on("auth_failure", async (msg) => {
  console.error("auth_failure:", msg);
  try { await client.destroy(); } catch {}
  process.exit(6);
});

client.on("ready", async () => {
  const results = [];
  try {
    for (const groupId of GROUP_IDS) {
      // A partir de aquí puede haber salido: si el proceso muere, el padre no reintenta.
      console.log(`WA_SEND_STARTED ${groupId}`);
      const result = await sendAndVerify(client, groupId, MESSAGE);
      results.push(result);
      console.log("WA", result.status, "verificado=" + result.verified, "ack=" + result.ack);
    }
    // Un cierre que falla o se cuelga no puede perder el resultado del envío
    await Promise.race([client.destroy().catch(() => {}), new Promise((r) => setTimeout(r, 15000))]);
    console.log(`WA_SEND_RESULT ${JSON.stringify({ results })}`);
    const failed = results.filter((r) => r.status === "failed");
    if (failed.length) {
      console.error("envío fallido en:", failed.map((f) => f.groupId).join(","));
      process.exit(2);
    }
    try {
      await backupWaSessionToStorage(WA_DATA_DIR, rootDir);
    } catch (e) {
      console.error("backup sesión WA warning:", e?.message || e);
    }
    process.exit(0);
  } catch (err) {
    console.error("Error envío grupos:", err?.message || err);
    try { await client.destroy(); } catch {}
    process.exit(3);
  }
});

// On the persistent volume the session directory survives restarts, so this
// almost always finds an existing session and skips the restore entirely —
// no more re-download+extract (and its corruption risk) on every single send.
// Bunny Storage restore is now only a bootstrap fallback for a fresh/empty
// volume (or the local-dev path, which has no volume at all).
if (fs.existsSync(`${WA_DATA_DIR}/session-${CLIENT_ID}`)) {
  console.log(`usando sesión existente en ${WA_DATA_DIR} (sin restore)`);
} else {
  try {
    const restored = await restoreWaSessionFromStorage(WA_DATA_DIR, rootDir);
    console.log("restore WA session:", JSON.stringify(restored));
  } catch (e) {
    console.error("restore sesión WA warning:", e?.message || e);
  }
}

// Remove stale SingletonLock left by a previous Chromium process
try {
  fs.rmSync(`${WA_DATA_DIR}/session-${CLIENT_ID}/SingletonLock`);
} catch {}

// Mark the profile as cleanly exited. A profile restored with exit_type=Crashed
// makes Chromium re-open the old WhatsApp Web tabs, and whatsapp-web.js then
// fails to inject ("page binding onQRChangedEvent already exists").
try {
  const prefsPath = `${WA_DATA_DIR}/session-${CLIENT_ID}/Default/Preferences`;
  const prefs = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
  if (prefs.profile) {
    prefs.profile.exit_type = "Normal";
    prefs.profile.exited_cleanly = true;
    fs.writeFileSync(prefsPath, JSON.stringify(prefs));
  }
} catch {}

client.initialize();
