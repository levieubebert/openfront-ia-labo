// Fait jouer le bot (script Tampermonkey inchangé) dans le VRAI jeu OpenFront, lancé sur cette machine (pas openfront.io).
// Chrome sans écran piloté par Playwright ; la mémoire est le serveur du dépôt (127.0.0.1:8765).
import { chromium } from "playwright";
import { readFileSync, mkdirSync } from "fs";

const JEU = process.env.JEU_URL ?? "http://localhost:9000/";
const MINUTES = +(process.env.MINUTES ?? 60);
const SORTIE = process.env.SORTIE ?? "res-navigateur";
mkdirSync(SORTIE, { recursive: true });
let script = readFileSync(new URL("./ofia.user.js", import.meta.url), "utf8")
  .replaceAll('location.href = "https://openfront.io/"', "location.href = location.origin + '/'");

const navigateur = await chromium.launch({ headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
const ctx = await navigateur.newContext({ viewport: { width: 1000, height: 600 } });
// GM_xmlhttpRequest → requête faite par Node (comme Tampermonkey : pas de CORS)
await ctx.exposeBinding("__ofiaReq", async (_s, d) => {
  try {
    const r = await fetch(d.url, { method: d.method || "GET", headers: d.headers || {}, body: d.data });
    return { status: r.status, responseText: await r.text() };
  } catch (e) { return { status: 0, responseText: "", erreur: String(e) }; }
});
await ctx.addInitScript(`
  window.unsafeWindow = window;
  window.GM_registerMenuCommand = () => {};
  window.GM_xmlhttpRequest = (d) => { window.__ofiaReq({ url: d.url, method: d.method, headers: d.headers, data: d.data })
    .then((r) => r.status ? d.onload && d.onload(r) : d.onerror && d.onerror(r)); };
  ${script}
`);
const page = await ctx.newPage();
const journal = [];
page.on("console", (m) => { const t = m.text(); if (/OFIA|IA |Lancement|Partie|victoire|défaite|⛔|Erreur/i.test(t)) journal.push(new Date().toISOString().slice(11, 19) + " " + t.slice(0, 300)); });
page.on("pageerror", (e) => journal.push("ERREUR PAGE " + String(e).slice(0, 300)));
await page.goto(JEU, { waitUntil: "load", timeout: 180000 });
const fin = Date.now() + MINUTES * 60000;
let n = 0;
while (Date.now() < fin) {
  await page.waitForTimeout(60000); n++;
  if (n === 2 || n % 15 === 0) await page.screenshot({ path: `${SORTIE}/ecran-${String(n).padStart(3, "0")}.png` }).catch(() => {});
  const r = await fetch("http://127.0.0.1:8765/api/etat").then((x) => x.json()).catch(() => null);
  console.log(`${n} min · url ${page.url()} · parties ${JSON.stringify(r && r.parties)}`);
}
await page.screenshot({ path: `${SORTIE}/ecran-fin.png` }).catch(() => {});
console.log(journal.slice(-200).join("\n"));
await navigateur.close();
