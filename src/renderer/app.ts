// nxnative Easy for Windows and Linux: the Mac launcher's screens, rebuilt on web tech.
import type { BuildEvent, BuildRecord, CatalogGame, InitData, LibGame, PublicSettings, ScanView } from "../shared/api";
import icSearch from "lucide-static/icons/search.svg";
import icPlus from "lucide-static/icons/plus.svg";
import icBack from "lucide-static/icons/arrow-left.svg";
import icNext from "lucide-static/icons/arrow-right.svg";
import icCheck from "lucide-static/icons/check.svg";
import icSettings from "lucide-static/icons/settings.svg";
import icLibrary from "lucide-static/icons/library.svg";
import icFolder from "lucide-static/icons/folder.svg";
import icFolderOpen from "lucide-static/icons/folder-open.svg";
import icKey from "lucide-static/icons/key-round.svg";
import icPad from "lucide-static/icons/gamepad-2.svg";
import icCloud from "lucide-static/icons/cloud.svg";
import icCloudOff from "lucide-static/icons/cloud-off.svg";
import icDownload from "lucide-static/icons/download.svg";
import icPhone from "lucide-static/icons/smartphone.svg";
import icMonitor from "lucide-static/icons/monitor.svg";
import icTrash from "lucide-static/icons/trash-2.svg";
import icX from "lucide-static/icons/x.svg";
import icRetry from "lucide-static/icons/rotate-cw.svg";
import icExt from "lucide-static/icons/external-link.svg";
import icAlert from "lucide-static/icons/triangle-alert.svg";
import icPackage from "lucide-static/icons/package.svg";
import icDisk from "lucide-static/icons/hard-drive.svg";
import icCpu from "lucide-static/icons/cpu.svg";
import icCommit from "lucide-static/icons/git-commit-horizontal.svg";
import icZip from "lucide-static/icons/file-archive.svg";
import icShield from "lucide-static/icons/shield-check.svg";
import icLogin from "lucide-static/icons/log-in.svg";
import icRefresh from "lucide-static/icons/refresh-cw.svg";

import { artSrc, nx } from "./tauri-api";
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T | null;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const ic = (svg: string, cls = "") => `<span class="ic ${cls}">${svg}</span>`;
const artUrl = (g?: { artwork: string | null } | null) => (g?.artwork ? artSrc(encodeURIComponent(g.artwork.split("/").pop()!)) : "");
const UI = (f: string) => `ui/${f}`;

// ---------- language: English is the source, Spanish mirrors the Mac app's ----------
let lang: "en" | "es" = "en";
const ES: Record<string, string> = {
  "MY GAMES": "MIS JUEGOS", "Search games": "Buscar juegos", "Library": "Biblioteca", "Compatibility": "Compatibilidad", "Settings": "Configuración",
  "Add game": "Añadir juego", "Back": "Atrás", "Continue": "Continuar", "Your next adventure starts here.": "Tu próxima aventura, aquí.",
  "Add your game. Choose your screen. Play.": "Añade tu juego. Elige tu pantalla. A jugar.", "My game": "Mi juego", "Cloud builds": "Compilaciones en la nube",
  "Show folder": "Mostrar carpeta", "Elapsed": "Tiempo transcurrido", "Current stage": "Etapa actual", "PREFERENCES": "PREFERENCIAS", "General": "General",
  "Destination": "Destino", "Files": "Archivos", "Keys": "Claves", "Review": "Revisar", "Build": "Compilar", "PREPARATION": "PREPARACIÓN",
  "Where do you want to play?": "¿Dónde quieres jugar?", "Add your game": "Añade tu juego", "Your keys stay on your PC": "Tus claves se quedan en tu PC",
  "Ready to prepare": "Listo para preparar", "Building your game": "Preparando tu juego", "Prepare game": "Preparar juego",
  "Choose your platform. We will guide you through the rest.": "Elige tu plataforma. Nosotros te guiamos en el resto.",
  "Choose its folder or drop your files here. We will leave them in place.": "Elige su carpeta o suelta aquí tus archivos. Los dejaremos donde están.",
  "Select your prod.keys. We only remember its location.": "Selecciona tu prod.keys. Solo recordamos su ubicación.",
  "Review the destination before starting. Your originals and saves are preserved.": "Revisa el destino antes de empezar. Tus originales y partidas se conservan.",
  "Ready. Install it on your iPhone / iPad.": "Listo. Instálalo en tu iPhone / iPad.", "Language": "Idioma", "Notifications": "Notificaciones",
  "Choose": "Elegir", "Change": "Cambiar", "Cancel": "Cancelar", "Engine": "Motor", "Storage": "Almacenamiento", "Save the game in": "Guardar el juego en",
  "Game location": "Ubicación del juego", "DLC location": "Ubicación del DLC", "Keys location": "Ubicación de las claves", "Stop": "Detener",
  "YOUR GAME · YOUR SCREENS": "TU JUEGO · TUS PANTALLAS", "Search": "Buscar", "Not prepared yet": "Aún sin preparar", "Connect GitHub": "Conectar GitHub",
};
const t = (s: string) => (lang === "es" ? ES[s] ?? s : s);

// ---------- state ----------
type View = "library" | "compat" | "settings" | "engine" | "add";
let D!: InitData; let S!: PublicSettings;
let view: View = "library", prevView: View = "library";
let sel = ""; let hubTab: "game" | "builds" = "game"; let setTab: "general" | "github" | "storage" | "controller" = "general";
let q = ""; const compat = { q: "", f: "all" as "all" | "switch1" | "switch2" };
const add = { step: 0, dest: "ios" as "ios" | "mac", gamePath: "", dlcPath: "", titleId: "", scan: null as ScanView | null, scanErr: "", ambiguous: null as Record<string, string> | null, scanning: false, allowUnprofiled: false, setupMsg: "", setupBusy: false, drag: false };
const bld = { running: false, stage: "", frac: -1, text: "", stages: {} as Record<string, { frac: number; text: string }>, log: [] as string[], error: "", done: null as { path: string; runId: number } | null, started: 0, stopped: false };
let cloudList: { runId: number; title: string; created: string; note: string }[] | null = null; let cloudErr = "";
let storageList: { id: number; tag: string; title: string; bytes: number; files: number }[] | null = null;
let commits: { sha: string; message: string; date: string }[] | null = null; let commitsErr = "";
let connect = { token: "", busy: false, err: "" }; let popover = false; let toastTimer = 0;
const STAGE_TITLES: [string, string, string][] = [["setup", "Set up GitHub", "Configuración de GitHub"], ["scan", "Read game files", "Leer los archivos"], ["upload", "Upload to your private storage", "Subir a tu almacenamiento privado"], ["build", "Build on a Mac runner", "Compilar en un Mac de GitHub"], ["download", "Download the IPA", "Descargar el IPA"]];

const catalogById = () => new Map(D.catalog.map((g) => [g.id.toUpperCase(), g]));
const lib = () => D.library;
const gameName = (id: string) => lib().find((g) => g.titleId === id)?.name ?? catalogById().get(id.toUpperCase())?.name ?? id;
const fmtSize = (n: number) => { const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return `${n.toFixed(i > 1 ? 1 : 0)} ${u[i]}`; };
const fmtClock = (ms: number) => { const s = Math.floor(ms / 1000); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`; };
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const toast = (m: string) => { document.querySelector(".toast")?.remove(); const e = document.createElement("div"); e.className = "toast"; e.textContent = m; document.body.append(e); clearTimeout(toastTimer); toastTimer = window.setTimeout(() => e.remove(), 2600); };

// ---------- shell ----------
function toolbar(): string {
  const connected = S.hasToken;
  const hasBack = view === "add" || view === "engine" || view === "settings";
  return `<div class="toolbar"><div class="tb-inner">
    <div class="brand"><img src="${UI("brand-mark.svg")}" alt=""><span class="b1">nxnative</span><span class="b2">easy</span></div>
    ${hasBack ? `<button class="tb" data-act="back">${ic(icBack)}<span class="lbl">${t("Back")}</span></button>` : ""}
    <button class="tb ${view === "library" ? "sel" : ""}" data-act="view" data-v="library" title="Ctrl+1">${ic(icLibrary)}<span class="lbl">${t("Library")}</span></button>
    <button class="tb ${view === "compat" ? "sel" : ""}" data-act="view" data-v="compat" title="Ctrl+2">${ic(icPad)}<span class="lbl">${t("Compatibility")}</span></button>
    <div class="grow"></div>
    <button class="tb chip" data-act="view" data-v="engine" title="${esc(t("Engine"))}">${ic(icCpu)}${esc(S.engine === "latest" ? "nxnative · latest" : S.engine === "pinned" ? "nxnative · tested" : "nxnative · " + S.engine.slice(0, 7))}</button>
    <button class="tb" data-act="addgame" title="Ctrl+N">${ic(icPlus)}<span class="lbl">${t("Add game")}</span></button>
    <button class="profile ${connected ? "" : "empty"}" data-act="profile" title="GitHub">${connected ? esc((S.login || "?").slice(0, 2).toUpperCase()) : ic(icLogin)}<span class="badge ${connected ? "ok" : "bad"}">${ic(connected ? icCloud : icCloudOff)}</span></button>
  </div></div>`;
}

function sidebar(): string {
  return `<aside class="sidebar">
    <div class="search ${q ? "has" : ""}">${ic(icSearch)}<input id="q" placeholder="${esc(t("Search games"))}" value="${esc(q)}" autocomplete="off" spellcheck="false"><button class="clear" data-act="clearq">${ic(icX)}</button></div>
    <div class="listhead"><span>${t("MY GAMES")}</span><span id="cnt">${lib().length}</span></div>
    <div class="games" id="games">${gameRows()}</div>
    <div class="foot"><button class="row ${view === "settings" ? "sel" : ""}" data-act="view" data-v="settings">${ic(icSettings)}<span class="name">${t("Settings")}</span></button></div>
  </aside>`;
}
function gameRows(): string {
  const f = q.trim().toLowerCase();
  const list = lib().filter((g) => !f || g.name.toLowerCase().includes(f));
  if (!list.length) return `<div class="empty">${lib().length ? esc(lang === "es" ? "Sin resultados." : "No games match.") : esc(lang === "es" ? "Aún no hay juegos." : "No games yet.")}</div>`;
  const cat = catalogById();
  return list.map((g) => { const art = artUrl(cat.get(g.titleId.toUpperCase()));
    return `<button class="row ${view === "library" && sel === g.titleId ? "sel" : ""}" data-act="pick" data-id="${g.titleId}"><span class="art">${art ? `<img src="${art}" width="30" height="30" style="object-fit:cover" alt="">` : ic(icPad)}</span><span class="name">${esc(g.name)}</span></button>`; }).join("");
}

function render() {
  const app = $("#app")!;
  if (!S.hasToken && view !== "settings" && view !== "engine") { app.innerHTML = toolbar() + `<div class="shell">${sidebar()}<main class="content scroll" id="content">${connectPage()}</main></div>`; return; }
  app.innerHTML = toolbar() + `<div class="shell">${sidebar()}<main class="content scroll" id="content">${contentHtml()}</main></div>${popover ? popoverHtml() : ""}`;
  afterContent();
}
function renderContent() { const c = $("#content"); if (!c) return render(); const top = c.scrollTop; c.innerHTML = contentHtml(); c.scrollTop = top; afterContent(); }
function renderSide() { const g = $("#games"); if (g) { g.innerHTML = gameRows(); const n = $("#cnt"); if (n) n.textContent = String(lib().length); } }
function afterContent() { const l = $(".log"); if (l) l.scrollTop = l.scrollHeight; }
function contentHtml(): string {
  switch (view) {
    case "library": return libraryHtml();
    case "compat": return compatHtml();
    case "settings": return settingsHtml();
    case "engine": return engineHtml();
    case "add": return addHtml();
  }
}

// ---------- first run: connect GitHub ----------
function connectPage(): string {
  return `<div class="connect"><div class="stack gap18">
    <div class="eyebrow">${lang === "es" ? "PRIMEROS PASOS" : "GET STARTED"}</div>
    <h1>${lang === "es" ? "Conecta tu GitHub y juega en el iPhone." : "Connect GitHub. Play on your iPhone."}</h1>
    <div class="muted">${esc(lang === "es" ? "Los Mac de GitHub preparan tu juego en la nube. Tu PC solo sube los archivos y descarga el IPA." : "GitHub's Mac servers prepare your game in the cloud. Your PC only uploads the files and downloads the IPA.")}</div>
    <div class="field"><label>${lang === "es" ? "Token de acceso de GitHub" : "GitHub access token"}</label>
      <input class="input mono" id="tok" type="password" placeholder="ghp_… / github_pat_…" value="${esc(connect.token)}" autocomplete="off" spellcheck="false"></div>
    ${connect.err ? `<div class="err">${esc(connect.err)}</div>` : ""}
    <div class="hstack gap10"><button class="btn primary" data-act="connect" ${connect.busy ? "disabled" : ""}>${connect.busy ? (lang === "es" ? "Comprobando…" : "Checking…") : t("Connect GitHub")} ${ic(icNext)}</button>
      <button class="btn" data-act="cli">${lang === "es" ? "Usar sesión de GitHub CLI" : "Use GitHub CLI login"}</button></div>
    <div class="hstack gap6"><button class="btn link" data-act="ext" data-url="https://github.com/settings/tokens/new?scopes=repo,workflow&description=nxnative+Easy">${lang === "es" ? "Crear un token" : "Create a token"} ${ic(icExt)}</button>
      <span class="meta">${esc(lang === "es" ? "Permisos: repo y workflow" : "Scopes needed: repo and workflow")}</span></div>
  </div><div class="scene" style="background-image:url(${UI("adventure-world.jpg")})"></div></div>`;
}

// ---------- library ----------
function libraryHtml(): string {
  const g = lib().find((x) => x.titleId === sel);
  if (!g) return `<div class="welcome"><img class="portal" src="${UI("portal-3d.webp")}" alt=""><div class="eyebrow">NXNATIVE EASY</div><h1>${t("Your next adventure starts here.")}</h1>
    <div class="muted" style="font-size:17px">${t("Add your game. Choose your screen. Play.")}</div>
    <button class="btn primary" data-act="addgame">${ic(icPlus)} ${t("Add game")}</button></div>`;
  return gameHub(g);
}
function gameHub(g: LibGame): string {
  const cat = catalogById().get(g.titleId.toUpperCase()); const last = g.builds[0];
  const head = last ? t("Ready. Install it on your iPhone / iPad.") : t("Not prepared yet");
  const reason = last ? (lang === "es" ? `Preparado el ${new Date(last.at).toLocaleDateString()} · motor ${last.engine.slice(0, 7)}` : `Prepared ${new Date(last.at).toLocaleDateString()} · engine ${last.engine.slice(0, 7)}`)
    : (lang === "es" ? "GitHub lo prepara en la nube. Tu PC solo sube los archivos y descarga el IPA." : "GitHub prepares it in the cloud. This PC only uploads your files and downloads the IPA.");
  return `<div class="page stack gap24">
    <div class="hub-hero"><div class="stack gap14 grow1">
      <div class="eyebrow">${t("YOUR GAME · YOUR SCREENS")}</div><h1>${esc(g.name)}</h1>
      <div class="hub-status">${esc(head)}</div><div class="muted">${esc(reason)}</div>
      <div class="hstack gap10" style="margin-top:6px">
        ${last ? `<button class="btn primary" data-act="reveal" data-p="${esc(last.ipa)}">${ic(icFolderOpen)} ${t("Show folder")}</button><button class="btn" data-act="rebuild" data-id="${g.titleId}">${ic(icRetry)} ${lang === "es" ? "Preparar de nuevo" : "Prepare again"}</button>`
          : `<button class="btn primary" data-act="rebuild" data-id="${g.titleId}">${t("Prepare game")} ${ic(icNext)}</button>`}
        <button class="btn" data-act="cloudbuild" data-id="${g.titleId}" title="${lang === "es" ? "Usa los archivos del juego que ya están en tu nube" : "Uses the game files already in your cloud storage"}">${ic(icRetry)} ${lang === "es" ? "Reconstruir desde la nube" : "Rebuild from cloud"}</button>
        <button class="btn link danger" data-act="remove" data-id="${g.titleId}">${ic(icTrash)} ${lang === "es" ? "Quitar" : "Remove"}</button></div>
    </div>${artUrl(cat) ? `<img class="art" src="${artUrl(cat)}" alt="">` : ""}</div>
    <div><div class="tabs"><button class="${hubTab === "game" ? "sel" : ""}" data-act="hubtab" data-t="game">${t("My game")}</button><button class="${hubTab === "builds" ? "sel" : ""}" data-act="hubtab" data-t="builds">${t("Cloud builds")}</button></div><hr></div>
    ${hubTab === "game" ? hubGame(g) : hubBuilds()}</div>`;
}
function hubGame(g: LibGame): string {
  const last = g.builds[0];
  return `<div class="grid2">
    <div class="card stack gap14"><div class="hstack gap10">${ic(icPhone, "accent")}<span class="title3">iPhone / iPad</span></div>
      ${last ? `<div class="kv"><span class="meta">IPA</span><span class="v selectable">${esc(baseName(last.ipa))}</span><span class="meta">${fmtSize(last.size)} · run ${last.runId}</span></div>
        <div class="muted">${esc(lang === "es" ? "Instálalo con Sideloadly o AltStore." : "Install it with Sideloadly or AltStore.")}</div>`
        : `<div class="muted">${esc(lang === "es" ? "Aún no hay IPA para este juego." : "No IPA for this game yet.")}</div>`}
      ${g.builds.length > 1 ? `<details class="disclosure"><summary>${esc(lang === "es" ? "Compilaciones anteriores" : "Earlier builds")} (${g.builds.length - 1})</summary><div class="stack gap8">${g.builds.slice(1).map((b: BuildRecord) => `<div class="hstack gap10"><span class="meta grow1">${new Date(b.at).toLocaleString()} · ${fmtSize(b.size)}</span><button class="btn link" data-act="reveal" data-p="${esc(b.ipa)}">${t("Show folder")}</button></div>`).join("")}</div></details>` : ""}</div>
    <div class="card stack gap14"><div class="hstack gap10">${ic(icFolder, "accent")}<span class="title3">${t("Files")}</span></div>
      <div class="kv"><span class="meta">${t("Game location")}</span><span class="v selectable">${esc(g.gamePath || "—")}</span></div>
      <div class="kv"><span class="meta">${t("DLC location")}</span><span class="v selectable">${esc(g.dlcPath || "—")}</span></div>
      <div class="kv"><span class="meta">Title ID</span><span class="v mono selectable">${esc(g.titleId)}</span></div></div></div>`;
}
function hubBuilds(): string {
  if (cloudList === null && !cloudErr) { void loadCloud(); return `<div class="muted">${lang === "es" ? "Cargando…" : "Loading…"}</div>`; }
  if (cloudErr) return `<div class="err">${esc(cloudErr)}</div><button class="btn" data-act="reloadcloud">${ic(icRefresh)} ${lang === "es" ? "Reintentar" : "Try again"}</button>`;
  if (!cloudList!.length) return `<div class="muted">${lang === "es" ? "No hay compilaciones en la nube." : "No builds in the cloud yet."}</div>`;
  return `<div class="stack gap10">${cloudList!.map((b) => `<div class="card flat hstack gap14"><div class="grow1"><div class="v" style="font-weight:600">${esc(b.title)}</div><div class="meta">${new Date(b.created).toLocaleString()} · run ${b.runId}${b.note ? " · " + esc(b.note) : ""}</div></div><button class="btn" data-act="dlbuild" data-run="${b.runId}">${ic(icDownload)} ${lang === "es" ? "Descargar" : "Download"}</button></div>`).join("")}</div>`;
}
async function loadCloud() { try { cloudErr = ""; cloudList = await nx.cloudBuilds(); } catch (e) { cloudErr = errText(e); } if (view === "library") renderContent(); }
const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

// ---------- compatibility ----------
function compatHtml(): string {
  const f = compat.q.trim().toLowerCase(); const added = new Set(lib().map((g) => g.titleId.toUpperCase()));
  const seen = new Set<string>();
  const list = D.catalog.filter((g) => (compat.f === "all" || g.console === compat.f) && (!f || g.name.toLowerCase().includes(f) || g.id.toLowerCase().includes(f)) && !seen.has(g.id) && seen.add(g.id));
  return `<div class="page wide stack gap24"><div class="stack gap10"><div class="eyebrow">${lang === "es" ? "COMPATIBILIDAD" : "COMPATIBILITY"}</div><h1>${lang === "es" ? "Juegos que funcionan" : "Games that work"}</h1>
    <div class="muted">${esc(lang === "es" ? `${D.catalog.length} juegos con perfil nxnative. Los de Switch 2 solo funcionan en Mac.` : `${D.catalog.length} games with an nxnative profile. Switch 2 titles only run on a Mac.`)}</div></div>
    <div class="hstack gap14"><div class="field" style="flex:1;max-width:380px"><input class="input" id="cq" placeholder="${esc(t("Search"))}…" value="${esc(compat.q)}" autocomplete="off"></div>
      <div class="segmented">${(["all", "switch1", "switch2"] as const).map((k) => `<button class="${compat.f === k ? "sel" : ""}" data-act="cfilter" data-f="${k}">${k === "all" ? (lang === "es" ? "Todos" : "All") : k === "switch1" ? "Switch" : "Switch 2"}</button>`).join("")}</div>
      <span class="meta" id="ccount">${list.length}</span></div>
    <div class="catgrid" id="catgrid">${list.map((g) => catCard(g, added.has(g.id.toUpperCase()))).join("")}</div></div>`;
}
function catCard(g: CatalogGame, added: boolean): string {
  const s2 = g.console === "switch2"; const a = artUrl(g);
  return `<div class="gcard"><div class="shot" style="${a ? `background-image:url('${a}')` : ""}">${a ? "" : ic(icPad)}</div><div class="info"><div class="nm">${esc(g.name)}</div>
    <div class="hstack gap6"><span class="pill ${s2 ? "warn" : "ok"}">${s2 ? "Switch 2 · Mac" : "Switch"}</span>${g.caption ? `<span class="pill">${esc(g.caption)}</span>` : ""}</div>
    <div class="acts">${s2 ? `<button class="btn" disabled>${esc(lang === "es" ? "Solo Mac" : "Mac only")}</button>` : added ? `<button class="btn" data-act="pick" data-id="${g.id.toUpperCase()}">${esc(lang === "es" ? "Abrir" : "Open")}</button>` : `<button class="btn" data-act="addcat" data-id="${g.id.toUpperCase()}">${ic(icPlus)} ${t("Add game")}</button>`}</div></div></div>`;
}
function refreshCompatGrid() {
  const g = $("#catgrid"); if (!g) return; const f = compat.q.trim().toLowerCase(); const added = new Set(lib().map((x) => x.titleId.toUpperCase())); const seen = new Set<string>();
  const list = D.catalog.filter((x) => (compat.f === "all" || x.console === compat.f) && (!f || x.name.toLowerCase().includes(f) || x.id.toLowerCase().includes(f)) && !seen.has(x.id) && seen.add(x.id));
  g.innerHTML = list.map((x) => catCard(x, added.has(x.id.toUpperCase()))).join(""); const c = $("#ccount"); if (c) c.textContent = String(list.length);
}

// ---------- add game: Destination / Files / Keys / Review / Build ----------
const STEPS = ["Destination", "Files", "Keys", "Review", "Build"];
const STEP_TITLE = ["Where do you want to play?", "Add your game", "Your keys stay on your PC", "Ready to prepare", "Building your game"];
const STEP_SUB = ["Choose your platform. We will guide you through the rest.", "Choose its folder or drop your files here. We will leave them in place.", "Select your prod.keys. We only remember its location.", "Review the destination before starting. Your originals and saves are preserved.", ""];
function rail(): string {
  return `<div class="rail">${STEPS.map((s, i) => `<div class="st ${i === add.step ? "cur" : i < add.step ? "done" : ""}"><span class="dot">${i < add.step ? ic(icCheck) : i + 1}</span><span class="lab">${t(s)}</span></div>${i < STEPS.length - 1 ? '<div class="bar"></div>' : ""}`).join("")}</div>`;
}
function prepArt(): string {
  const ring = (d: number, dash = false) => `<span class="ring ${dash ? "dash" : ""}" style="width:${d}px;height:${d}px"></span>`;
  switch (add.step) {
    case 0: return `<img class="portal" src="${UI("portal-3d.webp")}" alt="">`;
    case 1: return `${ring(170)}${ring(126, true)}${ic(icFolderOpen)}`;
    case 2: return `${ring(170)}${ring(126, true)}${ic(icKey)}`;
    case 3: return `${ring(170)}${ring(126, true)}${ic(icShield)}`;
    default: return meter();
  }
}
function overall(): number { const done = Object.values(bld.stages).reduce((a, s) => a + (s.frac >= 1 ? 1 : Math.max(0, s.frac)), 0); return Math.min(1, done / STAGE_TITLES.length); }
function meter(): string {
  const p = bld.done ? 1 : overall(); const r = 66, c = 2 * Math.PI * r;
  const cur = STAGE_TITLES.find(([id]) => id === bld.stage);
  return `<div class="meter" id="meter"><svg viewBox="0 0 146 146"><circle cx="73" cy="73" r="${r}" fill="none" stroke="rgba(255,255,255,.08)" stroke-width="7"/><circle cx="73" cy="73" r="${r}" fill="none" stroke="url(#g)" stroke-width="7" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p)}"/><defs><linearGradient id="g"><stop offset="0" stop-color="#8f78ff"/><stop offset="1" stop-color="#ff6e40"/></linearGradient></defs></svg>
    ${bld.error ? ic(icAlert) : bld.done ? ic(icCheck) : `<div><div class="pct">${Math.round(p * 100)}%</div></div>`}</div>`;
}
function addHtml(): string {
  const s = add.step;
  const head = bld.done && s === 4 ? `<div class="milestone"><div class="stack gap10 grow1"><div class="eyebrow">${lang === "es" ? "LISTO" : "DONE"}</div><h2>${t("Ready. Install it on your iPhone / iPad.")}</h2><div class="muted selectable">${esc(bld.done.path)}</div>
      <div class="hstack gap10"><button class="btn primary" data-act="reveal" data-p="${esc(bld.done.path)}">${ic(icFolderOpen)} ${t("Show folder")}</button><button class="btn" data-act="finish">${lang === "es" ? "Hecho" : "Done"}</button></div></div><div class="prep-art">${meter()}</div></div>`
    : `<div class="prep-head"><div class="stack gap12 grow1"><div class="eyebrow">${t("PREPARATION")} / 0${s + 1}</div><h2 class="big">${t(STEP_TITLE[s])}</h2>${STEP_SUB[s] ? `<div class="muted" style="font-size:15px">${t(STEP_SUB[s])}</div>` : s === 4 ? `<div class="muted" style="font-size:15px">${esc(gameName(add.titleId))}</div>` : ""}</div><div class="prep-art">${prepArt()}</div></div>`;
  return `<div class="page stack gap24" style="max-width:980px">${rail()}${head}${s === 0 ? stepDest() : s === 1 ? stepFiles() : s === 2 ? stepKeys() : s === 3 ? stepReview() : stepBuild()}</div>`;
}
function stepDest(): string {
  return `<div class="grid2">
    <button class="dest ${add.dest === "ios" ? "sel" : ""}" data-act="dest" data-d="ios"><span class="disc">${ic(icPhone)}</span><span class="stack gap6 grow1"><span class="nm">iPhone / iPad</span><span class="muted">${esc(lang === "es" ? "Prepara el IPA y sigue la instalación guiada." : "Prepare the IPA, then follow the guided installation.")}</span></span><span class="check">${ic(add.dest === "ios" ? icCheck : icPlus)}</span></button>
    <button class="dest" disabled><span class="disc">${ic(icMonitor)}</span><span class="stack gap6 grow1"><span class="nm">Mac</span><span class="muted">${esc(lang === "es" ? "Necesita un Mac. Esta versión prepara el iPhone / iPad." : "Needs a Mac. This PC prepares the iPhone / iPad version.")}</span></span></button></div>
    <div class="hstack" style="justify-content:flex-end"><button class="btn primary" data-act="next">${t("Continue")} ${ic(icNext)}</button></div>`;
}
function pathRow(label: string, val: string, act: string, hint: string, optional = false): string {
  return `<div class="card flat filerow"><span class="ic">${act === "pickgame" ? icFolder : act === "pickdlc" ? icPackage : icKey}</span><div class="stack gap6 grow1"><span style="font-weight:600">${label}${optional ? ` <span class="meta">(${lang === "es" ? "opcional" : "optional"})</span>` : ""}</span><span class="meta selectable" style="word-break:break-all">${val ? esc(val) : esc(hint)}</span></div>
    ${val && optional ? `<button class="btn link" data-act="clear${act.slice(4)}">${ic(icX)}</button>` : ""}<button class="btn" data-act="${act}">${val ? t("Change") : t("Choose")}</button></div>`;
}
function stepFiles(): string {
  const sc = add.scan;
  const can = !!add.gamePath && !!sc && !add.scanning && (sc.inCatalog || add.allowUnprofiled);
  return `<div class="stack gap16 dropzone ${add.drag ? "drag" : ""}" id="drop">
    ${pathRow(t("Game location"), add.gamePath, "pickgame", lang === "es" ? "Carpeta con tus .nsp / .xci, o un archivo" : "Folder with your .nsp / .xci, or a single file")}
    ${pathRow(t("DLC location"), add.dlcPath, "pickdlc", lang === "es" ? "Carpeta con el DLC y las actualizaciones" : "Folder with DLC and updates", true)}
    ${add.scanning ? `<div class="muted">${lang === "es" ? "Leyendo tus archivos…" : "Reading your files…"}</div><div class="bar ind"><i></i></div>` : ""}
    ${add.scanErr ? `<div class="err">${esc(add.scanErr)}</div>` : ""}
    ${add.ambiguous ? `<div class="card stack gap10"><div class="title3">${lang === "es" ? "Hay varios juegos aquí. Elige uno." : "Several games are here. Choose one."}</div>${Object.entries(add.ambiguous).map(([id, n]) => `<button class="btn wide" data-act="chooseid" data-id="${id}"><span>${esc(n || id)}</span><span class="meta mono">${id}</span></button>`).join("")}</div>` : ""}
    ${sc ? scanPanel(sc) : ""}
    <div class="hstack" style="justify-content:flex-end"><button class="btn primary" data-act="next" ${can ? "" : "disabled"}>${t("Continue")} ${ic(icNext)}</button></div></div>`;
}
function scanPanel(sc: ScanView): string {
  const cat = catalogById().get(sc.titleId.toUpperCase()); const a = artUrl(cat);
  return `<div class="stack gap12"><div class="identity"><div class="tile" style="${a ? `background-image:url('${a}')` : ""}">${a ? "" : ic(icPad)}</div><div class="stack gap6 grow1"><span class="title3">${esc(sc.name || sc.titleId)}</span><span class="meta mono">${sc.titleId} · ${fmtSize(sc.totalBytes)}</span></div>
      <span class="pill ${sc.inCatalog ? "ok" : "warn"}">${sc.inCatalog ? (lang === "es" ? "Tiene perfil nxnative" : "nxnative profile found") : (lang === "es" ? "Sin perfil nxnative" : "No nxnative profile")}</span></div>
    ${sc.inCatalog ? "" : `<div class="notice"><div>${esc(lang === "es" ? "Este juego no está en la lista de compatibles; la compilación probablemente fallará." : "This game is not on the compatibility list; the cloud build will most likely fail.")}</div><label class="hstack gap8" style="margin-top:8px"><button class="switch ${add.allowUnprofiled ? "on" : ""}" data-act="unprofiled"></button> ${esc(lang === "es" ? "Intentarlo igualmente" : "Try anyway")}</label></div>`}
    <div class="inv">${sc.packages.map((p) => `<div class="it">${ic(icZip)}<span class="nm" title="${esc(p.name)}">${esc(p.name)}</span><span class="pill ${p.kind === "base" ? "acc" : ""}">${esc(p.kindLabel)}</span><span class="meta">${fmtSize(p.size)}</span></div>`).join("")}${sc.skipped.map((p) => `<div class="it"><span class="nm muted">${esc(p.name)}</span><span class="meta">${esc(p.why)}</span></div>`).join("")}</div>
    ${sc.warnings.map((w) => `<div class="notice">${esc(w)}</div>`).join("")}</div>`;
}
function stepKeys(): string {
  const ok = !!S.keysPath;
  return `<div class="stack gap16">${pathRow(t("Keys location"), S.keysPath, "pickkeys", "prod.keys")}
    <div class="card flat stack gap10"><div class="hstack gap10">${ic(icShield, "accent")}<span class="title3">${lang === "es" ? "Cómo se usan" : "How they are used"}</span></div>
      <div class="muted">${esc(lang === "es" ? "Tu PC lee tus claves para identificar los juegos. Para compilar, GitHub necesita las mismas claves: se guardan como secreto cifrado en tu propio repositorio del runner y nunca se muestran." : "This PC reads your keys to identify your games. To build, GitHub needs the same keys: they are stored as an encrypted secret in your own runner repository and never shown.")}</div></div>
    ${add.setupMsg ? `<div class="${add.setupMsg.startsWith("OK") ? "notice" : "err"}">${esc(add.setupMsg)}</div>` : ""}
    <div class="hstack gap10" style="justify-content:space-between"><button class="btn" data-act="setup" ${ok && !add.setupBusy ? "" : "disabled"}>${add.setupBusy ? (lang === "es" ? "Comprobando…" : "Checking…") : `${ic(icShield)} ${lang === "es" ? "Probar la configuración de GitHub" : "Test GitHub setup"}`}</button>
      <button class="btn primary" data-act="next" ${ok ? "" : "disabled"}>${t("Continue")} ${ic(icNext)}</button></div></div>`;
}
function stepReview(): string {
  const sc = add.scan;
  const engines = `<option value="latest" ${S.engine === "latest" ? "selected" : ""}>${lang === "es" ? "Última versión de nxnative" : "Latest nxnative"}</option><option value="pinned" ${S.engine === "pinned" ? "selected" : ""}>${lang === "es" ? "Versión probada" : "Tested version"}</option>${S.engine !== "latest" && S.engine !== "pinned" ? `<option value="${esc(S.engine)}" selected>${esc(S.engine.slice(0, 10))}</option>` : ""}`;
  return `<div class="stack gap16"><div class="card stack gap14">
      <div class="hstack gap14"><span class="title3 grow1">${esc(sc?.name || gameName(add.titleId))}</span><span class="pill acc">iPhone / iPad</span></div>
      <div class="grid2"><div class="kv"><span class="meta">${t("Game location")}</span><span class="v selectable" style="word-break:break-all">${esc(add.gamePath)}</span></div><div class="kv"><span class="meta">${t("DLC location")}</span><span class="v selectable" style="word-break:break-all">${esc(add.dlcPath || "—")}</span></div>
      <div class="kv"><span class="meta">${t("Keys location")}</span><span class="v selectable" style="word-break:break-all">${esc(S.keysPath)}</span></div><div class="kv"><span class="meta">${lang === "es" ? "Tamaño a subir" : "To upload"}</span><span class="v">${sc ? fmtSize(sc.totalBytes) : "—"}</span></div></div></div>
    <div class="card flat stack gap12"><span style="font-weight:600">${t("Save the game in")}</span><div class="hstack gap10"><span class="grow1 meta selectable" style="word-break:break-all">${esc(S.outputDir)}</span><button class="btn" data-act="pickout">${t("Change")}</button></div>
      <div class="meta" id="free">${D.freeBytes != null ? `${fmtSize(D.freeBytes)} ${lang === "es" ? "libres" : "free"}` : ""}</div></div>
    <div class="card flat setrow"><div class="stack gap6"><span style="font-weight:600">${t("Engine")}</span><span class="meta">${esc(lang === "es" ? "El motor nxnative que compila el juego." : "The nxnative version that builds the game.")}</span></div><select class="input" id="eng" style="width:240px">${engines}</select></div>
    <button class="btn primary wide" data-act="start" ${bld.running ? "disabled" : ""}><span>${t("Prepare game")}</span>${ic(icNext)}</button></div>`;
}
function stepBuild(): string {
  const el = bld.started ? Date.now() - bld.started : 0; const cur = STAGE_TITLES.find(([id]) => id === bld.stage);
  const rows = STAGE_TITLES.map(([id, en, es]) => { const st = bld.stages[id]; const done = st && st.frac >= 1; const active = bld.stage === id && !done && !bld.error && !bld.done; const fail = bld.error && bld.stage === id;
    return `<div class="stg ${fail ? "fail" : done ? "done" : active ? "active" : "idle"}"><span class="mk">${fail ? "✕" : done ? "✓" : active ? "●" : "○"}</span><span class="nm">${esc(lang === "es" ? es : en)}</span><span class="dt">${esc(st?.text ?? "")}</span></div>`; }).join("");
  const sg = bld.stages[bld.stage];
  return `<div class="stack gap16"><div class="hstack gap24"><div class="kv"><span class="meta">${t("Elapsed")}</span><span class="v mono" id="el" style="font-size:20px">${fmtClock(el)}</span></div>
      <div class="kv grow1"><span class="meta">${t("Current stage")}</span><span class="v">${esc(cur ? (lang === "es" ? cur[2] : cur[1]) : "—")}</span></div></div>
    ${!bld.error && !bld.done && sg ? `<div class="bar ${sg.frac < 0 ? "ind" : ""}"><i style="width:${Math.max(0, sg.frac) * 100}%"></i></div>` : ""}
    <div class="card stack gap14"><div class="stages">${rows}</div></div>
    ${bld.error ? `<div class="err">${esc(bld.error)}</div>` : ""}
    ${bld.stopped ? `<div class="notice">${esc(lang === "es" ? "Detenido. Puedes reanudar donde lo dejaste." : "Stopped. You can resume where you left off.")}</div>` : ""}
    ${bld.running ? `<div class="meta">${esc(lang === "es" ? "Puedes cerrar esta pantalla; la compilación sigue en la nube. Tarda unos 90 minutos con juegos grandes." : "You can leave this screen; the build keeps running in the cloud. Large games take about 90 minutes.")}</div>` : ""}
    <div class="hstack gap10">${bld.running ? `<button class="btn" data-act="stop">${ic(icX)} ${t("Stop")}</button>` : `${bld.error || bld.stopped ? `<button class="btn primary" data-act="resume">${ic(icRetry)} ${lang === "es" ? "Reanudar" : "Resume"}</button>` : ""}<button class="btn" data-act="finish">${lang === "es" ? "Cerrar" : "Close"}</button>`}</div>
    ${bld.log.length ? `<details class="disclosure"><summary>${lang === "es" ? "Detalles" : "Details"}</summary><div class="log">${esc(bld.log.slice(-200).join("\n"))}</div></details>` : ""}</div>`;
}

// ---------- engine ----------
function engineHtml(): string {
  if (commits === null && !commitsErr) { void (async () => { try { commits = await nx.engineCommits(); } catch (e) { commitsErr = errText(e); } if (view === "engine") renderContent(); })(); }
  const cur = S.engine;
  const opt = (v: string, label: string, sub: string) => `<button class="dest ${cur === v ? "sel" : ""}" style="min-height:96px" data-act="eng" data-e="${v}"><span class="stack gap6 grow1"><span class="nm" style="font-size:17px">${label}</span><span class="muted">${sub}</span></span><span class="check">${ic(cur === v ? icCheck : icPlus)}</span></button>`;
  return `<div class="page stack gap24" style="max-width:900px"><div class="stack gap10"><div class="eyebrow">NXNATIVE</div><h1>${t("Engine")}</h1><div class="muted">${esc(lang === "es" ? "El motor nxnative (seedds/nxnative) compila tu juego en los Mac de GitHub." : "The nxnative engine (seedds/nxnative) builds your game on GitHub's Mac servers.")}</div></div>
    <div class="grid2">${opt("latest", lang === "es" ? "Última versión" : "Latest", lang === "es" ? "Siempre la más reciente. Puede traer cambios nuevos." : "Always the newest. May include fresh changes.")}${opt("pinned", lang === "es" ? "Versión probada" : "Tested version", lang === "es" ? "La que hemos probado con esta aplicación." : "The one this app was tested against.")}</div>
    <div class="stack gap10"><span class="title3">${lang === "es" ? "Cambios recientes" : "Recent changes"}</span>${commitsErr ? `<div class="err">${esc(commitsErr)}</div>` : commits === null ? `<div class="muted">${lang === "es" ? "Cargando…" : "Loading…"}</div>` : `<div class="card flat" style="padding:10px">${commits.map((c) => `<button class="commit" style="width:100%;background:none;border:0;text-align:left" data-act="eng" data-e="${c.sha}">${ic(icCommit)}<span class="sha">${c.sha.slice(0, 7)}</span><span class="msg">${esc(c.message)}</span><span class="meta">${new Date(c.date).toLocaleDateString()}</span>${cur === c.sha ? `<span class="pill acc">${lang === "es" ? "En uso" : "In use"}</span>` : ""}</button>`).join("")}</div>`}</div></div>`;
}

// ---------- settings ----------
function settingsHtml(): string {
  const tabs: [typeof setTab, string, string][] = [["general", t("General"), icSettings], ["github", "GitHub", icCloud], ["storage", t("Storage"), icDisk], ["controller", lang === "es" ? "Mando" : "Controller", icPad]];
  let body = "";
  if (setTab === "general") body = `<div class="card stack gap18"><div class="setrow"><div class="stack gap6"><span style="font-weight:600">${t("Language")}</span></div><select class="input" id="lang" style="width:200px"><option value="en" ${lang === "en" ? "selected" : ""}>English</option><option value="es" ${lang === "es" ? "selected" : ""}>Español</option></select></div><hr>
      <div class="setrow"><div class="stack gap6"><span style="font-weight:600">${t("Notifications")}</span><span class="meta">${esc(lang === "es" ? "Avisar cuando termine una compilación." : "Tell me when a build finishes.")}</span></div><button class="switch ${S.notifications ? "on" : ""}" data-act="notif"></button></div><hr>
      <div class="setrow"><div class="stack gap6 grow1"><span style="font-weight:600">${t("Save the game in")}</span><span class="meta selectable" style="word-break:break-all">${esc(S.outputDir)}</span></div><button class="btn" data-act="pickout">${t("Change")}</button></div><hr>
      <div class="setrow"><div class="stack gap6 grow1"><span style="font-weight:600">${t("Keys location")}</span><span class="meta selectable" style="word-break:break-all">${esc(S.keysPath || "—")}</span></div><button class="btn" data-act="pickkeys">${S.keysPath ? t("Change") : t("Choose")}</button></div></div>
      <div class="meta">nxnative Easy ${esc(D.version)} · ${esc(D.platform)}</div>`;
  if (setTab === "github") body = `<div class="card stack gap16"><div class="setrow"><div class="stack gap6"><span style="font-weight:600">${S.hasToken ? esc(S.login) : (lang === "es" ? "Sin conectar" : "Not connected")}</span><span class="meta">${S.hasToken ? `${esc(S.owner)}/${esc(S.runnerRepo)} · ${esc(S.owner)}/${esc(S.buildRepo)}` : ""}</span></div>
      <span class="pill ${S.hasToken ? "ok" : "warn"}">${S.hasToken ? (lang === "es" ? "Conectado" : "Connected") : (lang === "es" ? "Desconectado" : "Disconnected")}</span></div><hr>
      <div class="field"><label>${lang === "es" ? "Nuevo token de acceso" : "New access token"}</label><input class="input mono" id="tok" type="password" placeholder="ghp_… / github_pat_…" value="${esc(connect.token)}" autocomplete="off"></div>
      ${connect.err ? `<div class="err">${esc(connect.err)}</div>` : ""}<div class="hstack gap10"><button class="btn primary" data-act="connect" ${connect.busy ? "disabled" : ""}>${t("Connect GitHub")}</button><button class="btn" data-act="cli">${lang === "es" ? "Usar GitHub CLI" : "Use GitHub CLI login"}</button>${S.hasToken ? `<button class="btn link danger" data-act="logout">${lang === "es" ? "Desconectar" : "Disconnect"}</button>` : ""}</div></div>`;
  if (setTab === "storage") body = storageHtml();
  if (setTab === "controller") body = `<div class="card stack gap14"><div class="title3">${lang === "es" ? "Probar mando" : "Test controller"}</div><div class="muted">${esc(lang === "es" ? "Conecta un mando y pulsa botones." : "Connect a controller and press buttons.")}</div><div class="hstack gap8" id="pads">${Array.from({ length: 8 }, (_, i) => `<span class="pad" data-b="${i}">${["A", "B", "X", "Y", "L", "R", "ZL", "ZR"][i]}</span>`).join("")}</div><div class="meta" id="padname">—</div></div>`;
  return `<div><div class="settings-head"><div class="eyebrow">${t("PREFERENCES")}</div><h1 style="margin-top:12px">${t("Settings")}</h1><div class="seg-tabs">${tabs.map(([k, l, i]) => `<button class="${setTab === k ? "sel" : ""}" data-act="settab" data-t="${k}">${ic(i)} ${esc(l)}</button>`).join("")}</div></div><div class="page stack gap18" style="max-width:820px">${body}</div></div>`;
}
function storageHtml(): string {
  if (!S.hasToken) return `<div class="muted">${lang === "es" ? "Conecta GitHub primero." : "Connect GitHub first."}</div>`;
  if (storageList === null) { void (async () => { try { storageList = await nx.storage(); } catch (e) { storageList = []; toast(errText(e)); } if (view === "settings" && setTab === "storage") renderContent(); })(); return `<div class="muted">${lang === "es" ? "Cargando…" : "Loading…"}</div>`; }
  if (!storageList.length) return `<div class="muted">${esc(lang === "es" ? "No hay archivos subidos." : "Nothing uploaded.")}</div>`;
  return `<div class="stack gap10"><div class="muted">${esc(lang === "es" ? "Juegos guardados en tu repositorio privado de GitHub." : "Games stored in your private GitHub repository.")}</div>${storageList.map((r) => `<div class="card flat hstack gap14"><div class="grow1"><div style="font-weight:600">${esc(r.title || r.tag)}</div><div class="meta">${esc(r.tag)} · ${r.files} ${lang === "es" ? "archivos" : "files"} · ${fmtSize(r.bytes)}</div></div><button class="btn danger" data-act="delstore" data-id="${r.id}">${ic(icTrash)} ${lang === "es" ? "Borrar" : "Delete"}</button></div>`).join("")}</div>`;
}
function popoverHtml(): string {
  return `<div class="scrim" data-act="closepop"><div class="dialog" data-stop="1"><div class="hstack gap12"><span class="title3 grow1">GitHub</span><button class="btn iconb" data-act="closepop">${ic(icX)}</button></div>
    ${S.hasToken ? `<div class="kv"><span class="meta">${lang === "es" ? "Cuenta" : "Account"}</span><span class="v">${esc(S.login)}</span></div><div class="kv"><span class="meta">Runner</span><span class="v mono">${esc(S.owner)}/${esc(S.runnerRepo)}</span></div><div class="kv"><span class="meta">${lang === "es" ? "Almacenamiento" : "Storage"}</span><span class="v mono">${esc(S.owner)}/${esc(S.buildRepo)}</span></div>` : `<div class="muted">${lang === "es" ? "No has conectado GitHub." : "GitHub is not connected."}</div>`}
    <div class="acts"><button class="btn" data-act="gosettings">${t("Settings")}</button></div></div></div>`;
}

// ---------- actions ----------
async function refreshInit() { D = await nx.init(); S = D.settings; lang = S.language; }
function setView(v: View) { if (v === view) return; if (v !== "add") prevView = v === "settings" || v === "engine" ? view : v; view = v; popover = false; render(); if (v === "settings" && setTab === "controller") startPads(); }
function goBack() { if (view === "add" && add.step > 0 && !bld.running && add.step < 4) { add.step--; renderContent(); return; } view = prevView === "add" || prevView === "settings" || prevView === "engine" ? "library" : prevView; popover = false; render(); }
function resetAdd(id = "") { Object.assign(add, { step: 0, dest: "ios", gamePath: "", dlcPath: "", titleId: id, scan: null, scanErr: "", ambiguous: null, scanning: false, allowUnprofiled: false, setupMsg: "" }); }
async function runScan(titleId = "") {
  if (!add.gamePath) return; add.scanning = true; add.scanErr = ""; add.ambiguous = null; renderContent();
  try {
    const r = await nx.scan({ keysPath: S.keysPath, gamePath: add.gamePath, dlcPath: add.dlcPath, titleId: titleId || add.titleId });
    if (r.ok) { add.scan = r.scan; add.titleId = r.scan.titleId; } else { add.scan = null; if (r.ambiguous) add.ambiguous = r.ambiguous; else add.scanErr = r.error; }
  } catch (e) { add.scan = null; add.scanErr = errText(e); }
  add.scanning = false; if (view === "add") renderContent();
}
async function pickGame() { const p = await nx.pickFolder(lang === "es" ? "Carpeta del juego" : "Choose the game folder", add.gamePath); if (p) { add.gamePath = p; add.titleId = add.titleId && add.scan ? add.titleId : ""; add.scan = null; await runScan(); } }
async function pickDlc() { const p = await nx.pickFolder(lang === "es" ? "Carpeta del DLC" : "Choose the DLC folder", add.dlcPath); if (p) { add.dlcPath = p; if (add.gamePath) await runScan(); else renderContent(); } }
async function pickKeys() { const p = await nx.pickFile(lang === "es" ? "Selecciona prod.keys" : "Choose prod.keys", "keys", S.keysPath); if (p) { S = await nx.setSettings({ keysPath: p }); add.setupMsg = ""; if (add.scan === null && add.gamePath) void runScan(); renderContent(); } }
async function pickOut() { const p = await nx.pickFolder(lang === "es" ? "Guardar en" : "Save the game in", S.outputDir); if (p) { S = await nx.setSettings({ outputDir: p }); D.freeBytes = await nx.freeSpace(p); renderContent(); } }
function startAdd(id = "") { resetAdd(id); if (id) { const l = lib().find((g) => g.titleId === id); if (l) { add.gamePath = l.gamePath; add.dlcPath = l.dlcPath; } } add.step = id && add.gamePath ? 1 : 0; if (view !== "add") prevView = view === "settings" || view === "engine" ? prevView : view; view = "add"; popover = false; render(); if (add.gamePath) void runScan(id); }
async function startBuild() {
  Object.assign(bld, { running: true, stage: "setup", frac: -1, text: "", stages: {}, log: [], error: "", done: null, started: Date.now(), stopped: false });
  add.step = 4; renderContent(); tick();
  try { await nx.startBuild({ keysPath: S.keysPath, gamePath: add.gamePath, dlcPath: add.dlcPath, outputDir: S.outputDir, titleId: add.titleId, allowUnprofiled: add.allowUnprofiled }); }
  catch (e) { bld.running = false; bld.error = errText(e); renderContent(); }
}
async function cloudDownload(run: number) { // same progress screen as a build, so errors are seen
  resetAdd(); if (view !== "add") prevView = view; view = "add"; popover = false;
  Object.assign(bld, { running: true, stage: "download", frac: -1, text: "", stages: {}, log: [], error: "", done: null, started: Date.now(), stopped: false });
  add.step = 4; render(); tick();
  try { await nx.downloadBuild(run); }
  catch (e) { bld.running = false; bld.error = errText(e); renderContent(); }
}
async function cloudBuild(id: string) {
  resetAdd(id); if (view !== "add") prevView = view; view = "add"; popover = false;
  Object.assign(bld, { running: true, stage: "setup", frac: -1, text: "", stages: {}, log: [], error: "", done: null, started: Date.now(), stopped: false });
  add.step = 4; render(); tick();
  try { await nx.rebuildCloud(id); }
  catch (e) { bld.running = false; bld.error = errText(e); renderContent(); }
}
let tickT = 0;
function tick() { clearInterval(tickT); tickT = window.setInterval(() => { const e = $("#el"); if (!bld.running || !e) { if (!bld.running) clearInterval(tickT); return; } e.textContent = fmtClock(Date.now() - bld.started); }, 1000); }
function onBuild(e: BuildEvent) {
  if (e.type === "listed") { void refreshLibrary(); return; }
  if (e.type === "log") { bld.log.push(e.msg); const l = $(".log"); if (l) { l.textContent = bld.log.slice(-200).join("\n"); l.scrollTop = l.scrollHeight; } return; }
  if (e.type === "progress") { bld.running = true; bld.stage = e.stage; bld.frac = e.frac; bld.text = e.text; bld.stages[e.stage] = { frac: e.frac, text: e.text }; if (!bld.started) bld.started = Date.now(); }
  if (e.type === "done") { bld.running = false; bld.done = { path: e.path, runId: e.runId }; void refreshLibrary(e.titleId); }
  if (e.type === "fail") { bld.running = false; bld.error = e.error; if (!(view === "add" && add.step === 4)) toast(e.error); }
  if (e.type === "stopped") { bld.running = false; bld.stopped = true; }
  if (view === "add" && add.step === 4) renderContent();
}
async function refreshLibrary(select?: string) { const d = await nx.init(); D.library = d.library; if (select) { sel = select; } renderSide(); if (view === "library") renderContent(); }

// controller test (Gamepad API)
let padT = 0;
function startPads() { cancelAnimationFrame(padT); const loop = () => { const gp = [...(navigator.getGamepads?.() ?? [])].find(Boolean); const nm = $("#padname"); if (!nm) return; nm.textContent = gp ? gp.id : "—"; document.querySelectorAll<HTMLElement>(".pad").forEach((el) => { const i = Number(el.dataset.b); el.classList.toggle("on", !!gp?.buttons[i]?.pressed); }); padT = requestAnimationFrame(loop); }; padT = requestAnimationFrame(loop); }

async function onClick(ev: MouseEvent) {
  const el = (ev.target as HTMLElement).closest<HTMLElement>("[data-act]"); if (!el) return;
  if (el.dataset.act === "closepop" && (ev.target as HTMLElement).closest("[data-stop]") && !(ev.target as HTMLElement).closest("button[data-act=closepop]")) return;
  const d = el.dataset; const a = d.act!;
  try {
    switch (a) {
      case "view": setView(d.v as View); break;
      case "back": goBack(); break;
      case "addgame": startAdd(); break;
      case "addcat": startAdd(d.id!); break;
      case "pick": sel = d.id!; view = "library"; hubTab = "game"; cloudList = null; render(); void nx.setSettings({ selectedGame: sel }); break;
      case "clearq": q = ""; render(); break;
      case "rebuild": startAdd(d.id!); break;
      case "cloudbuild": await cloudBuild(d.id!); break;
      case "remove": { const g = lib().find((x) => x.titleId === d.id); if (g && (await ask(lang === "es" ? `¿Quitar ${g.name}?` : `Remove ${g.name}?`, lang === "es" ? "Se quita de tu biblioteca. Tus archivos no se borran." : "It leaves your library. Your files are not deleted.", [{ label: t("Cancel"), value: "no" }, { label: lang === "es" ? "Quitar" : "Remove", value: "yes", primary: true }])) === "yes") { D.library = await nx.removeGame(g.titleId); sel = ""; render(); } break; }
      case "hubtab": hubTab = d.t as typeof hubTab; renderContent(); break;
      case "reloadcloud": cloudList = null; cloudErr = ""; renderContent(); break;
      case "dlbuild": await cloudDownload(Number(d.run)); break;
      case "cfilter": compat.f = d.f as typeof compat.f; renderContent(); break;
      case "dest": add.dest = d.d as "ios"; renderContent(); break;
      case "next": add.step = Math.min(3, add.step + 1); if (add.step === 3 && !add.scan) void runScan(); renderContent(); break;
      case "pickgame": await pickGame(); break;
      case "pickdlc": await pickDlc(); break;
      case "cleardlc": add.dlcPath = ""; if (add.gamePath) await runScan(); else renderContent(); break;
      case "pickkeys": await pickKeys(); break;
      case "pickout": await pickOut(); break;
      case "chooseid": add.titleId = d.id!; await runScan(d.id!); break;
      case "unprofiled": add.allowUnprofiled = !add.allowUnprofiled; renderContent(); break;
      case "setup": add.setupBusy = true; add.setupMsg = ""; renderContent(); { const r = await nx.setupOnly(S.keysPath); add.setupMsg = r.ok ? "OK · " + (lang === "es" ? "GitHub está listo." : "GitHub is ready.") : r.error ?? "Failed"; } add.setupBusy = false; renderContent(); break;
      case "start": await startBuild(); break;
      case "stop": { const a = await ask(lang === "es" ? "¿Detener la compilación?" : "Stop this build?", lang === "es" ? "Puedes dejarla en la nube y reanudarla después, o cancelarla también en GitHub." : "You can leave it running in the cloud and resume later, or cancel it on GitHub too.", [{ label: lang === "es" ? "Seguir" : "Keep going", value: "no" }, { label: lang === "es" ? "Solo aquí" : "Stop here only", value: "local" }, { label: lang === "es" ? "Cancelar también en la nube" : "Cancel in the cloud too", value: "cloud", primary: true }]); if (a === "local") await nx.stopBuild(false); else if (a === "cloud") await nx.stopBuild(true); break; }
      case "resume": Object.assign(bld, { running: true, error: "", stopped: false, started: bld.started || Date.now() }); renderContent(); tick(); await nx.resumeBuild(); break;
      case "finish": view = bld.done ? "library" : prevView === "add" ? "library" : prevView; if (bld.done) hubTab = "game"; render(); break;
      case "eng": S = await nx.setSettings({ engine: d.e }); renderContent(); render(); break;
      case "settab": setTab = d.t as typeof setTab; if (setTab === "storage") storageList = null; renderContent(); if (setTab === "controller") startPads(); break;
      case "notif": S = await nx.setSettings({ notifications: !S.notifications }); renderContent(); break;
      case "delstore": if ((await ask(lang === "es" ? "¿Borrar estos archivos?" : "Delete these files?", lang === "es" ? "Se borran de tu almacenamiento privado de GitHub. Tendrás que subirlos de nuevo para compilar." : "They are removed from your private GitHub storage. You will have to upload them again to build.", [{ label: t("Cancel"), value: "no" }, { label: lang === "es" ? "Borrar" : "Delete", value: "yes", primary: true }])) === "yes") { await nx.deleteStorage(Number(d.id)); storageList = null; renderContent(); } break;
      case "connect": await doConnect(); break;
      case "cli": { const tk = await nx.cliToken(); if (tk) { connect.token = tk; await doConnect(); } else { connect.err = lang === "es" ? "No se encontró una sesión de GitHub CLI. Ejecuta «gh auth login» o pega un token." : "No GitHub CLI login found. Run “gh auth login”, or paste a token."; renderContent(); } break; }
      case "logout": S = await nx.setSettings({ token: "" } as never); render(); break;
      case "profile": popover = !popover; render(); break;
      case "closepop": popover = false; render(); break;
      case "gosettings": popover = false; setTab = "github"; view = "settings"; render(); break;
      case "reveal": void nx.reveal(d.p!); break;
      case "ext": void nx.openExternal(d.url!); break;
    }
  } catch (e) { toast(errText(e)); }
}
async function doConnect() {
  const tok = ($("#tok") as HTMLInputElement | null)?.value.trim() || connect.token; if (!tok) { connect.err = lang === "es" ? "Pega tu token primero." : "Paste your token first."; renderContent(); return; }
  connect.token = tok; connect.busy = true; connect.err = ""; renderContent();
  try { const r = await nx.connect(tok); if (r.ok) { await refreshInit(); connect = { token: "", busy: false, err: "" }; render(); return; } connect.err = r.error ?? (r.missing?.length ? (lang === "es" ? "Al token le faltan permisos: " : "The token is missing scopes: ") + r.missing.join(", ") : "Could not connect."); }
  catch (e) { connect.err = errText(e); }
  connect.busy = false; if (!S.hasToken) render(); else renderContent();
}
function onInput(ev: Event) {
  const el = ev.target as HTMLInputElement;
  if (el.id === "q") { q = el.value; el.closest(".search")!.classList.toggle("has", !!q); renderSide(); }
  else if (el.id === "cq") { compat.q = el.value; refreshCompatGrid(); }
  else if (el.id === "tok") connect.token = el.value;
}
async function onChange(ev: Event) {
  const el = ev.target as HTMLSelectElement;
  if (el.id === "lang") { lang = el.value as "en" | "es"; S = await nx.setSettings({ language: lang }); render(); }
  else if (el.id === "eng") S = await nx.setSettings({ engine: el.value });
}
function onKey(e: KeyboardEvent) {
  const m = e.ctrlKey || e.metaKey;
  if (m && e.key === "1") { setView("library"); e.preventDefault(); }
  else if (m && e.key === "2") { setView("compat"); e.preventDefault(); }
  else if (m && e.key === "n") { startAdd(); e.preventDefault(); }
  else if (m && e.key === ",") { setView("settings"); e.preventDefault(); }
  else if (m && e.key === "f") { ($("#q") as HTMLInputElement | null)?.focus(); e.preventDefault(); }
  else if ((m && e.key === "[") || (e.altKey && e.key === "ArrowLeft")) { goBack(); e.preventDefault(); }
  else if (e.key === "Escape" && popover) { popover = false; render(); }
}
function setupDrop() {
  nx.onFileDrop(async (phase, paths) => {
    const on = view === "add" && add.step === 1;
    if (phase === "over") { if (on && !add.drag) { add.drag = true; $("#drop")?.classList.add("drag"); } return; }
    add.drag = false; $("#drop")?.classList.remove("drag");
    if (phase !== "drop" || !on || !paths.length) return;
    add.gamePath = paths[0]; add.scan = null; await runScan();
  });
}

/** In-app confirmation (the webview's own confirm() is not available on every platform). */
function ask(title: string, body: string, buttons: { label: string; value: string; primary?: boolean }[]): Promise<string> {
  return new Promise((res) => {
    const el = document.createElement("div"); el.className = "scrim";
    el.innerHTML = `<div class="dialog" role="dialog" aria-modal="true"><span class="title3">${esc(title)}</span><div class="muted">${esc(body)}</div><div class="acts">${buttons.map((b, i) => `<button class="btn ${b.primary ? "primary" : ""}" data-i="${i}">${esc(b.label)}</button>`).join("")}</div></div>`;
    const done = (v: string) => { el.remove(); document.removeEventListener("keydown", key, true); res(v); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); done(buttons[0].value); } };
    el.addEventListener("click", (e) => { const b = (e.target as HTMLElement).closest<HTMLElement>("[data-i]"); if (b) done(buttons[Number(b.dataset.i)].value); else if (e.target === el) done(buttons[0].value); });
    document.addEventListener("keydown", key, true); document.body.append(el);
    (el.querySelector(".btn.primary") ?? el.querySelector(".btn"))?.dispatchEvent(new FocusEvent("focus")); (el.querySelector(".btn.primary") as HTMLElement | null)?.focus();
  });
}

(async function main() {
  await refreshInit(); document.documentElement.lang = lang;
  Object.assign(bld, { running: D.state?.phase === "running" });
  if (S.selectedGame && lib().some((g) => g.titleId === S.selectedGame)) sel = S.selectedGame; else if (lib().length) sel = lib()[0].titleId;
  if (S.engine === undefined) S.engine = "latest";
  document.addEventListener("click", onClick); document.addEventListener("input", onInput); document.addEventListener("change", onChange); document.addEventListener("keydown", onKey);
  nx.onBuildEvent(onBuild); setupDrop(); render();
})();
