// src/ui.js — the server-rendered panel: overview, accounts, models, connect.
//
// Light theme is the default; a small switch in the header toggles dark mode
// and the choice is remembered in localStorage. The four tabs are Overview,
// Accounts, Models and Connect; About opens as a modal from the version chip
// in the header, and the old /capacity and /about paths still resolve.

import { summary, apiKey, orderedAccounts, accounts, chargeMode } from "./pool.js";
import { modelReport, fallbackChain, isFreeModel } from "./quota.js";
import { creditInfo, poolCredits } from "./credits.js";
import { storeFile } from "./store.js";

// shown on the About page and in the startup banner
export const APP_VERSION = "1.0.17";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function fmtNum(n) {
  if (!n) return "—";
  if (n >= 1000000) return (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1) + "M";
  if (n >= 1000) return Math.round(n / 1000) + "K";
  return String(n);
}

function fmtWhen(ms) {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

function fmtLeft(ms) {
  if (!ms) return "—";
  const d = ms - Date.now();
  if (d <= 0) return "expired";
  const days = Math.floor(d / 86400000);
  if (days >= 1) return `${days} day${days === 1 ? "" : "s"}`;
  const hours = Math.floor(d / 3600000);
  if (hours >= 1) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const mins = Math.max(1, Math.floor(d / 60000));
  return `${mins} min`;
}

function fmtIn(ms) {
  const d = ms - Date.now();
  if (d <= 0) return "now";
  const h = Math.floor(d / 3600000);
  if (h >= 24) return `in ${Math.floor(h / 24)}d ${h % 24}h`;
  if (h >= 1) return `in ${h}h ${Math.floor((d % 3600000) / 60000)}m`;
  return `in ${Math.max(1, Math.floor(d / 60000))}m`;
}

// parseWorkBuddyError turns the raw upstream error text (which can be a JSON
// envelope, a sentence, or a mixture) into a short readable label plus the
// full text for a tooltip.
export function parseWorkBuddyError(raw) {
  const full = String(raw || "").trim();
  if (!full) return null;
  let code = 0;
  let msg = "";
  const start = full.indexOf("{");
  if (start !== -1) {
    const end = full.lastIndexOf("}");
    if (end > start) {
      try {
        const j = JSON.parse(full.slice(start, end + 1));
        const d = j?.error?.data ?? j?.error ?? j ?? {};
        code = Number(d.code) || 0;
        msg = d.msg || d.message || j?.error?.message || "";
      } catch {}
    }
  }
  if (!msg) {
    const m = full.match(/WorkBuddy:\s*(.+?)(?:\s*\(HTTP \d+|\s*\(code \d+|$)/);
    msg = m ? m[1] : full;
  }
  const text = String(msg || full);
  const low = text.toLowerCase();

  let short = "";
  if (code === 14018 || code === 6005 || /credits? (?:are )?exhausted|insufficient credits|credit balance/.test(low)) {
    short = "Credits exhausted";
  } else if (code === 6004 || /frequency limit|rate limit|too many requests|usage exceeds/.test(low)) {
    const when = text.match(/reset at ([0-9]{4}-[0-9]{2}-[0-9]{2})[ T]([0-9]{2}:[0-9]{2}:[0-9]{2})\s*UTC([+-]\d{1,2})?/i);
    if (when) {
      let zone = "Z";
      if (when[3]) {
        const sign = when[3].startsWith("-") ? "-" : "+";
        const hours = String(Math.abs(Number.parseInt(when[3], 10))).padStart(2, "0");
        zone = `${sign}${hours}:00`;
      }
      const at = Date.parse(`${when[1]}T${when[2]}${zone}`);
      short = Number.isFinite(at) ? `Rate limited until ${fmtWhen(at)}` : "Rate limited";
    } else short = "Rate limited";
  } else if (code === 11115 || /prompt is too long/.test(low)) {
    short = "Prompt too long";
  } else if (code === 11158 || /not (?:in|part of) (?:the )?plan|paywall|not available for/.test(low)) {
    short = "Model not in plan";
  } else if (code === 11102 || code === 11103 || /model (?:not found|does not exist)/.test(low)) {
    short = "Model unavailable";
  } else if (code === 11140 || /request illegal|restricted due to unusual activity/.test(low)) {
    // the service has restricted the account; signing in again cannot help
    short = "Restricted by service";
  } else if (/sign in again|token (?:expired|invalid)|unauthorized/.test(low)) {
    short = "Sign-in needed";
  } else if (/did not answer in time|timeout|timed out/.test(low)) {
    short = "Upstream timeout";
  } else {
    short = text.length > 64 ? text.slice(0, 61).trimEnd() + "…" : text;
  }
  return { short, full: full.length > 600 ? full.slice(0, 600) + "…" : full };
}

// ---------------------------------------------------------------------------
// styles
// ---------------------------------------------------------------------------

const CSS = `
:root{color-scheme:light;--bg:#f4f6f9;--card:#ffffff;--line:#e3e7ee;--fg:#101828;--dim:#667085;--faint:#98a2b3;--accent:#2563eb;--accent-soft:#eaf0ff;--ok:#0e9f6e;--ok-soft:#e6f6ef;--bad:#d92d20;--bad-soft:#fdecea;--warn:#b54708;--warn-soft:#fef4e6;--shadow:0 1px 2px rgba(16,24,40,.05),0 1px 3px rgba(16,24,40,.06);--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace}
html[data-theme=dark]{color-scheme:dark;--bg:#0f1218;--card:#161b24;--line:#273040;--fg:#e8edf5;--dim:#9aa6b8;--faint:#6b7789;--accent:#5b8cff;--accent-soft:#1c2946;--ok:#34c38f;--ok-soft:#133026;--bad:#f97066;--bad-soft:#3a1a18;--warn:#f5b04c;--warn-soft:#382a15;--shadow:0 1px 2px rgba(0,0,0,.35)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Ubuntu,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--accent)}
.wrap{max-width:1120px;margin:0 auto;padding:0 22px 64px}
header{background:var(--card);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:20}
header .wrap{padding:0 22px}
nav{display:flex;align-items:center;gap:2px;height:56px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:15px;letter-spacing:-.01em;margin-right:18px;color:var(--fg);text-decoration:none}
.brand .dot{width:9px;height:9px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft)}
nav a.tab{color:var(--dim);text-decoration:none;padding:7px 12px;border-radius:8px;font-size:13.5px;font-weight:500}
nav a.tab:hover{background:var(--bg);color:var(--fg)}
nav a.tab.on{color:var(--accent);background:var(--accent-soft);font-weight:600}
nav .sp{flex:1}
.chip-ver{font:12px var(--mono);color:var(--dim);border:1px solid var(--line);border-radius:20px;padding:3px 10px;cursor:pointer;background:transparent}
.chip-ver:hover{color:var(--fg);border-color:var(--faint)}
.icon-btn{background:transparent;border:1px solid var(--line);color:var(--dim);width:32px;height:32px;border-radius:8px;cursor:pointer;font-size:15px;line-height:1;display:inline-flex;align-items:center;justify-content:center;padding:0}
.icon-btn:hover{color:var(--fg);background:var(--bg)}
h1{font-size:23px;margin:28px 0 4px;letter-spacing:-.02em;font-weight:700}
p.sub{color:var(--dim);margin:0 0 22px;font-size:13.5px}
h2{font-size:15px;margin:26px 0 10px;letter-spacing:-.01em;font-weight:650}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow);padding:18px 20px;margin-bottom:14px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:14px}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow);padding:15px 17px}
.kpi .lbl{font-size:12px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em;font-weight:600}
.kpi .val{font-size:21px;font-weight:700;margin-top:5px;letter-spacing:-.01em}
.kpi .val small{font-size:13px;font-weight:500;color:var(--dim)}
.kpi .meta{font-size:12.5px;color:var(--dim);margin-top:5px}
.bar{height:6px;border-radius:4px;background:var(--line);overflow:hidden;margin-top:9px}
.bar>i{display:block;height:100%;border-radius:4px;background:var(--ok)}
.bar.warn>i{background:var(--warn)}
.bar.bad>i{background:var(--bad)}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
@media(max-width:820px){.grid2{grid-template-columns:1fr}}
.kv{display:grid;grid-template-columns:150px 1fr;gap:9px 16px;font-size:13.5px;align-items:center}
.kv .k{color:var(--dim)}
code,.mono{font-family:var(--mono);font-size:12.5px}
code.inl{background:var(--bg);border:1px solid var(--line);padding:1px 6px;border-radius:5px}
.copybox{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.copybox code{background:var(--bg);border:1px solid var(--line);padding:5px 9px;border-radius:7px;word-break:break-all;flex:1;min-width:140px}
button,.btn{background:var(--accent);color:#fff;border:0;padding:8px 13px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;gap:6px;font-family:inherit;line-height:1.3}
button:hover,.btn:hover{filter:brightness(1.08)}
button:disabled{opacity:.55;cursor:default}
button.ghost,.btn.ghost{background:var(--card);color:var(--fg);border:1px solid var(--line)}
button.ghost:hover,.btn.ghost:hover{background:var(--bg);filter:none}
button.danger{background:transparent;color:var(--bad);border:1px solid var(--bad);}
button.danger:hover{background:var(--bad-soft);filter:none}
button.sm,.btn.sm{padding:4px 9px;font-size:12px;border-radius:7px}
.pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:20px;font-size:11.5px;font-weight:600;white-space:nowrap}
.pill.ok{background:var(--ok-soft);color:var(--ok)}
.pill.bad{background:var(--bad-soft);color:var(--bad)}
.pill.warn{background:var(--warn-soft);color:var(--warn)}
.pill.dim{background:var(--bg);color:var(--dim);border:1px solid var(--line)}
.pill.acc{background:var(--accent-soft);color:var(--accent)}
.tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:5px;background:var(--bg);color:var(--dim);border:1px solid var(--line);margin-right:4px}
.tag.free{background:var(--ok-soft);color:var(--ok);border-color:transparent}
.tag.think{background:var(--accent-soft);color:var(--accent);border-color:transparent}
.tag.primary{background:var(--accent-soft);color:var(--accent);border-color:transparent}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;color:var(--dim);font-weight:600;font-size:11.5px;text-transform:uppercase;letter-spacing:.04em;padding:0 10px 9px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:11px 10px;border-bottom:1px solid var(--line);vertical-align:middle}
tr:last-child td{border-bottom:0}
tbody tr:hover{background:var(--bg)}
.acts{display:flex;gap:6px;flex-wrap:wrap}
.sub2{color:var(--dim);font-size:12px;margin-top:2px}
.err{color:var(--bad);font-size:12px;margin-top:4px;cursor:help;max-width:260px}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:16px}
input[type=search],select{background:var(--card);border:1px solid var(--line);color:var(--fg);padding:8px 11px;border-radius:8px;font:inherit;font-size:13.5px;outline:none}
input[type=search]:focus,select:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
input[type=search]{flex:1;min-width:200px}
.fchip{border:1px solid var(--line);background:var(--card);color:var(--dim);border-radius:20px;padding:5px 12px;font-size:12.5px;font-weight:600;cursor:pointer}
.fchip.on{background:var(--accent-soft);color:var(--accent);border-color:transparent}
pre{background:var(--bg);border:1px solid var(--line);padding:13px 15px;border-radius:10px;overflow-x:auto;font-family:var(--mono);font-size:12px;line-height:1.6;margin:0;white-space:pre}
pre .mdl{color:var(--accent);font-weight:600}
pre.raw{max-height:60vh}
.note{color:var(--dim);font-size:12.5px;margin-top:9px}
.empty{color:var(--dim);text-align:center;padding:36px 0;font-size:13.5px}
details{margin-top:4px}
details summary{cursor:pointer;color:var(--dim);font-size:13px;font-weight:600;padding:4px 0}
details[open] summary{margin-bottom:10px}
.chips{display:flex;gap:6px;flex-wrap:wrap}
.ordchip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--card);border-radius:20px;padding:4px 11px 4px 5px;font-size:12.5px}
.ordchip b{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:var(--accent-soft);color:var(--accent);font-size:11px}
.tabs{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid var(--line);margin-bottom:14px}
.tabs button{background:transparent;color:var(--dim);border:0;border-bottom:2px solid transparent;border-radius:0;padding:8px 12px;font-size:13px}
.tabs button:hover{color:var(--fg);filter:none}
.tabs button.on{color:var(--accent);border-bottom-color:var(--accent)}
.hidden{display:none!important}
.modal-bg{position:fixed;inset:0;background:rgba(16,24,40,.45);display:none;align-items:flex-start;justify-content:center;z-index:50;padding:60px 16px 20px;overflow-y:auto}
.modal-bg.open{display:flex}
.modal{background:var(--card);border:1px solid var(--line);border-radius:16px;max-width:560px;width:100%;padding:22px 24px;box-shadow:0 20px 50px rgba(16,24,40,.25)}
.modal h3{margin:0 0 4px;font-size:17px}
.modal .close{float:right}
.linkrow{display:flex;align-items:center;gap:12px;padding:11px 6px;border-bottom:1px solid var(--line);text-decoration:none;color:var(--fg)}
.linkrow:last-child{border-bottom:0}
.linkicon{flex:0 0 32px;width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center}
.linktext{flex:1;min-width:0;display:flex;flex-direction:column}
.linkname{font-weight:600;font-size:13px}
.linkvalue{color:var(--dim);font-size:12px}
.spin{display:inline-block;width:12px;height:12px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%;animation:s .8s linear infinite;vertical-align:-2px}
@keyframes s{to{transform:rotate(360deg)}}
.footer{margin-top:34px;padding-top:16px;border-top:1px solid var(--line);display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;color:var(--faint);font-size:12px}
.footer a{color:var(--dim)}
.copy{cursor:pointer}
.modegrid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:4px}
@media(max-width:760px){.modegrid{grid-template-columns:1fr}}
.modeopt{display:flex;flex-direction:column;gap:5px;border:1.5px solid var(--line);background:var(--card);border-radius:11px;padding:11px 12px;cursor:pointer;text-align:left;font-family:inherit;color:var(--fg);transition:border-color .12s,background .12s}
.modeopt:hover{background:var(--bg);filter:none}
.modeopt.on{border-color:var(--accent);background:var(--accent-soft)}
.modeopt .mt{display:flex;align-items:center;gap:7px;font-weight:700;font-size:13.5px}
.modeopt .md{font-size:12.5px;color:var(--dim);font-weight:400;line-height:1.5}
.modeopt .ms{font-size:11.5px;color:var(--faint);font-weight:500}
.modeopt .radio{width:14px;height:14px;border-radius:50%;border:2px solid var(--faint);flex:0 0 14px;position:relative}
.modeopt.on .radio{border-color:var(--accent)}
.modeopt.on .radio:after{content:"";position:absolute;inset:2px;border-radius:50%;background:var(--accent)}
.toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:var(--fg);color:var(--bg);padding:8px 15px;border-radius:9px;font-size:13px;z-index:80;opacity:0;transition:opacity .15s;pointer-events:none}
.toast.show{opacity:1}
@media(max-width:640px){.kv{grid-template-columns:1fr}.kv .k{margin-top:6px}}
`;

// ---------------------------------------------------------------------------
// developer links (shown in the About modal)
// ---------------------------------------------------------------------------

const LINKS = [
  {
    label: "Telegram",
    value: "t.me/tscsam",
    href: "https://t.me/tscsam",
    color: "#2aabee",
    icon: '<path d="M9.8 15.3 9.6 18c.4 0 .6-.2.8-.4l1.9-1.8 3.9 2.9c.7.4 1.2.2 1.4-.7l2.6-12.2c.2-1-.4-1.4-1.1-1.1L3.3 10.2c-1 .4-1 1 .2 1.3l4.3 1.3 10-6.3c.5-.3.9-.1.5.2z"/>',
  },
  {
    label: "YouTube",
    value: "youtube.com/@tscsam",
    href: "https://youtube.com/@tscsam",
    color: "#ff0000",
    icon: '<path d="M21.6 7.2a2.5 2.5 0 0 0-1.8-1.8C18.2 5 12 5 12 5s-6.2 0-7.8.4a2.5 2.5 0 0 0-1.8 1.8A26 26 0 0 0 2 12a26 26 0 0 0 .4 4.8 2.5 2.5 0 0 0 1.8 1.8C5.8 19 12 19 12 19s6.2 0 7.8-.4a2.5 2.5 0 0 0 1.8-1.8A26 26 0 0 0 22 12a26 26 0 0 0-.4-4.8zM10 15V9l5.2 3z"/>',
  },
  {
    label: "GitHub",
    value: "github.com/TSCSAM-DEV",
    href: "https://github.com/TSCSAM-DEV",
    color: "#24292f",
    icon: '<path d="M12 2a10 10 0 0 0-3.2 19.5c.5.1.7-.2.7-.5v-1.9c-2.8.6-3.4-1.2-3.4-1.2-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.5 2.4 1.1 3 .8.1-.7.4-1.1.6-1.4-2.2-.2-4.6-1.1-4.6-5 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.7 1a9.4 9.4 0 0 1 5 0c1.9-1.3 2.7-1 2.7-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.9-2.4 4.8-4.6 5 .4.3.7.9.7 1.9v2.8c0 .3.2.6.7.5A10 10 0 0 0 12 2z"/>',
  },
  {
    label: "WebSite",
    value: "digitkey.online",
    href: "https://digitkey.online",
    color: "#1a56db",
    icon: '<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm6.9 6h-3a15.6 15.6 0 0 0-1.4-3.6A8 8 0 0 1 18.9 8zM12 4.2c.7 1 1.3 2.3 1.7 3.8h-3.4c.4-1.5 1-2.8 1.7-3.8zM4.3 14a8.2 8.2 0 0 1 0-4h3.4a17 17 0 0 0 0 4zm.8 2h3a15.6 15.6 0 0 0 1.4 3.6A8 8 0 0 1 5.1 16zm3-8h-3a8 8 0 0 1 4.4-3.6A15.6 15.6 0 0 0 8.1 8zM12 19.8c-.7-1-1.3-2.3-1.7-3.8h3.4c-.4 1.5-1 2.8-1.7 3.8zm2.1-5.8H9.9a15 15 0 0 1 0-4h4.2a15 15 0 0 1 0 4zm.4 5.6a15.6 15.6 0 0 0 1.4-3.6h3a8 8 0 0 1-4.4 3.6zm1.8-5.6a17 17 0 0 0 0-4h3.4a8.2 8.2 0 0 1 0 4z"/>',
  },
];

function aboutModal(base) {
  const rows = LINKS.map(
    (l) => `<a class="linkrow" href="${l.href}" target="_blank" rel="noopener noreferrer">
      <span class="linkicon" style="background:${l.color}">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="#fff" aria-hidden="true">${l.icon}</svg>
      </span>
      <span class="linktext"><span class="linkname">${esc(l.label)}</span><span class="linkvalue">${esc(l.value)}</span></span>
      <span style="color:var(--faint)">›</span>
    </a>`,
  ).join("");
  return `<div class="modal-bg" id="aboutModal" onclick="if(event.target===this)closeAbout()">
  <div class="modal">
    <button class="icon-btn close" onclick="closeAbout()" aria-label="Close">✕</button>
    <h3>WorkBuddy Proxy</h3>
    <p class="note" style="margin-top:0">A local OpenAI and Anthropic compatible proxy over WorkBuddy AI. It signs in through the browser and keeps the tokens on this machine.</p>
    <div class="kv" style="margin:14px 0 6px">
      <div class="k">Version</div><div class="mono">${esc(APP_VERSION)}</div>
      <div class="k">Licence</div><div>MIT</div>
      <div class="k">Runs on</div><div>Linux and Windows 10 or newer, Node.js 18 or newer</div>
      <div class="k">Panel</div><div class="mono">${esc(base)}</div>
      <div class="k">Data</div><div class="mono" style="word-break:break-all">${esc(storeFile)}</div>
    </div>
    <h2 style="margin:18px 0 6px">Developer</h2>
    <div>${rows}</div>
  </div>
</div>`;
}

const SCRIPT = `
function cp(text){
  const t=typeof text==='string'?text:text.textContent.trim();
  const done=()=>{toast('Copied');};
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(done).catch(()=>fallbackCopy(t,done));}
  else fallbackCopy(t,done);
}
function fallbackCopy(t,done){
  const ta=document.createElement('textarea');ta.value=t;ta.style.position='fixed';ta.style.opacity='0';
  document.body.appendChild(ta);ta.select();try{document.execCommand('copy')}catch(e){}document.body.removeChild(ta);done();
}
let toastTimer=null;
function toast(msg){
  let el=document.getElementById('toast');
  if(!el){el=document.createElement('div');el.id='toast';el.className='toast';document.body.appendChild(el);}
  el.textContent=msg;el.classList.add('show');
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('show'),1400);
}
function openAbout(){document.getElementById('aboutModal')?.classList.add('open')}
function closeAbout(){document.getElementById('aboutModal')?.classList.remove('open')}
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeAbout()});
function toggleTheme(){
  const root=document.documentElement;
  const next=root.getAttribute('data-theme')==='dark'?'light':'dark';
  root.setAttribute('data-theme',next);
  try{localStorage.setItem('wbp-theme',next)}catch(e){}
  const b=document.getElementById('themeBtn');if(b)b.textContent=next==='dark'?'☀':'☾';
}
(function(){
  try{const t=localStorage.getItem('wbp-theme');if(t==='dark'){document.documentElement.setAttribute('data-theme','dark');}}
  catch(e){}
  document.addEventListener('DOMContentLoaded',()=>{
    const b=document.getElementById('themeBtn');
    if(b)b.textContent=document.documentElement.getAttribute('data-theme')==='dark'?'☀':'☾';
  });
})();
`;

function shell(title, active, body, { base = "", extraHead = "", autoAbout = false } = {}) {
  const nav = [
    ["/", "Overview"],
    ["/accounts", "Accounts"],
    ["/models", "Models"],
    ["/docs", "Connect"],
  ]
    .map(([href, label]) => `<a class="tab ${active === href ? "on" : ""}" href="${href}">${label}</a>`)
    .join("");

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — WorkBuddy Proxy</title>
<style>${CSS}</style>
${extraHead}
</head><body>
<header><div class="wrap"><nav>
  <a class="brand" href="/"><span class="dot"></span>WorkBuddy Proxy</a>
  ${nav}
  <span class="sp"></span>
  <button class="chip-ver" onclick="openAbout()" title="About">v${esc(APP_VERSION)}</button>
  <button class="icon-btn" id="themeBtn" onclick="toggleTheme()" title="Light / dark">☾</button>
</nav></div></header>
<div class="wrap">
${body}
<div class="footer">
  <span>WorkBuddy Proxy v${esc(APP_VERSION)} · MIT</span>
  <span><a href="#" onclick="openAbout();return false">About &amp; developer</a> · <a href="/docs">Connect</a></span>
</div>
</div>
${aboutModal(base)}
<script>${SCRIPT}${autoAbout ? "document.addEventListener('DOMContentLoaded',()=>setTimeout(openAbout,50));" : ""}</script>
${extraHead ? "" : ""}
</body></html>`;
}

// ---------------------------------------------------------------------------
// overview
// ---------------------------------------------------------------------------

function creditSummary() {
  const live = accounts().filter((a) => !a.disabled);
  const pool = poolCredits(accounts());
  const byKind = new Map();
  for (const a of live) {
    const c = creditInfo(a);
    if (!c) continue;
    for (const g of c.groups ?? []) {
      const cur = byKind.get(g.kind) ?? { name: g.name, total: 0, remain: 0 };
      cur.total += g.total;
      cur.remain += g.remain;
      byKind.set(g.kind, cur);
    }
  }
  return { pool, byKind };
}

function creditBar(pool) {
  const pct = pool.total > 0 ? Math.round((pool.remain / pool.total) * 100) : 0;
  const cls = pct > 40 ? "" : pct > 15 ? " warn" : " bad";
  return `<div class="bar${cls}"><i style="width:${pct}%"></i></div>`;
}

// CREDIT_MODES is the three-state switch on the dashboard. Each option carries
// a short plain-language line so the choice needs no guessing.
export const CREDIT_MODES = [
  {
    id: "free",
    title: "No credits",
    desc: "Never spends credits. Only zero-credit models are called; a paid model is refused, or its zero-credit twin is used when one exists.",
    tag: "0 credit spent",
  },
  {
    id: "prefer",
    title: "Prefer credits",
    desc: "Zero-credit models first. The account's credits are spent only when no zero-credit model can answer.",
    tag: "free first, credits as fallback",
  },
  {
    id: "credit",
    title: "Credit only",
    desc: "Always uses the account's credits on the model you named, even when a zero-credit model exists.",
    tag: "always the named model",
  },
];

function modeCard() {
  const cur = chargeMode();
  const opts = CREDIT_MODES.map((m) => {
    const on = m.id === cur;
    return `<button type="button" class="modeopt ${on ? "on" : ""}" data-mode="${esc(m.id)}" onclick="setMode(this,'${esc(m.id)}')" aria-pressed="${on}">
      <span class="mt"><span class="radio"></span>${esc(m.title)}</span>
      <span class="md">${esc(m.desc)}</span>
      <span class="ms">${esc(m.tag)}</span>
    </button>`;
  }).join("");
  return `<div class="card" id="creditModeCard">
    <h2 style="margin-top:0">Credit usage</h2>
    <p class="note" style="margin-top:0">How a request chooses between zero-credit models and the account's credit balance. Applies to every client using this proxy.</p>
    <div class="modegrid">${opts}</div>
  </div>`;
}

export function renderHome({ base, models = [] }) {
  const s = summary();
  const key = apiKey();
  const order = orderedAccounts({ includeCooling: true });
  const live = s.filter((a) => !a.disabled).length;
  const usable = s.filter((a) => !a.disabled && !a.needsLogin && !a.cooling).length;
  const spent = s.reduce((n, a) => n + a.out.length, 0);
  const { pool, byKind } = creditSummary();
  const readyModels = models.filter((m) => {
    const r = modelReport(accounts(), m.id);
    return live > 0 && r.ready > 0;
  }).length;

  const ready = s.length > 0 && usable > 0;
  const statusPill = !s.length
    ? '<span class="pill bad">no account</span>'
    : ready
      ? '<span class="pill ok">Ready</span>'
      : '<span class="pill warn">Degraded</span>';

  const creditVal = pool.known
    ? `${pool.remain.toFixed(2)} <small>/ ${pool.total.toFixed(2)} left</small>`
    : '<small>not read yet</small>';
  const creditMeta = pool.known
    ? `${pool.known} of ${live} accounts read${byKind.get("plan_base") ? ` · Plan Base ${byKind.get("plan_base").remain.toFixed(2)}` : ""}${byKind.get("benefit") ? ` · Reward ${byKind.get("benefit").remain.toFixed(2)}` : ""}`
    : "credits are read when the capacity is refreshed";

  const defaultModel =
    models.find((m) => isFreeModel(m.id))?.id || models.find((m) => m.id === "deepseek-v4.1-flash")?.id || models[0]?.id || "deepseek-v4.1-flash";

  const orderChips = order.length
    ? order
        .map(
          (a, i) =>
            `<span class="ordchip"><b>${i + 1}</b>${esc(a.label)}${a.primary ? ' <span class="tag primary">primary</span>' : ""}</span>`,
        )
        .join("")
    : '<span style="color:var(--dim)">none</span>';

  const body = `
<h1>Overview</h1>
<p class="sub">A local OpenAI and Anthropic compatible proxy over WorkBuddy AI, signed in through the browser. No API key from WorkBuddy is needed.</p>

${modeCard()}

<div class="kpis">
  <div class="kpi">
    <div class="lbl">Proxy status</div>
    <div class="val">${statusPill}</div>
    <div class="meta">${live} account${live === 1 ? "" : "s"} enabled${spent ? ` · ${spent} model allowance${spent === 1 ? "" : "s"} spent` : ""}</div>
  </div>
  <div class="kpi">
    <div class="lbl">Accounts</div>
    <div class="val">${usable} <small>/ ${s.length} active</small></div>
    <div class="meta">${s.find((a) => a.primary) ? `Primary: ${esc(s.find((a) => a.primary).label)}` : "No primary account"}</div>
  </div>
  <div class="kpi">
    <div class="lbl">Credits left</div>
    <div class="val">${creditVal}</div>
    ${pool.known ? creditBar(pool) : ""}
    <div class="meta">${esc(creditMeta)}</div>
  </div>
  <div class="kpi">
    <div class="lbl">Models available</div>
    <div class="val">${readyModels} <small>/ ${models.length}</small></div>
    <div class="meta"><a href="/models">See all models and capacity</a></div>
  </div>
</div>

<div class="grid2">
  <div class="card">
    <h2 style="margin-top:0">Quick connect</h2>
    <div class="kv">
      <div class="k">OpenAI base URL</div>
      <div class="copybox"><code id="openaiBase">${esc(base)}/v1</code><button class="sm ghost" onclick="cp(document.getElementById('openaiBase'))">Copy</button></div>
      <div class="k">Anthropic base URL</div>
      <div class="copybox"><code id="anthropicBase">${esc(base)}</code><button class="sm ghost" onclick="cp(document.getElementById('anthropicBase'))">Copy</button></div>
      <div class="k">API key</div>
      <div class="copybox">
        <code id="apiKey" data-key="${esc(key)}" data-shown="0" style="flex:1">${"•".repeat(Math.min(24, Math.max(8, String(key).length)))}</code>
        <button class="sm ghost" id="showKeyBtn" onclick="toggleKey()">Show</button>
        <button class="sm ghost" onclick="cp(document.getElementById('apiKey').dataset.key)">Copy</button>
      </div>
    </div>
    <div class="note">Loopback callers are accepted without the key. The key matters for anything reaching this machine from another one.</div>
    <div style="margin-top:14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <button onclick="testConn(this)" data-model="${esc(defaultModel)}">Test connection</button>
      <span id="testResult" class="note" style="margin:0"></span>
    </div>
  </div>

  <div class="card">
    <h2 style="margin-top:0">Failover order</h2>
    <p class="note" style="margin-top:0">Primary first, then the other accounts in the order they were added. Never round-robin.</p>
    <div class="chips">${orderChips}</div>
    <h2 style="margin-top:20px">Capacity</h2>
    <div class="note" style="margin-top:0">${
      spent
        ? `${spent} model allowance${spent === 1 ? "" : "s"} spent across the pool — <a href="/models">see which models</a>.`
        : `${live} account${live === 1 ? "" : "s"} with every allowance open.`
    }</div>
    <div class="note">Capacity is metered per account and per model. A model that runs out is skipped until its reset time; its twin model is tried next.</div>
  </div>
</div>

<script>
async function setMode(btn,mode){
  const card=document.getElementById('creditModeCard');
  const prev=card?card.querySelector('.modeopt.on'):null;
  if(card)card.querySelectorAll('.modeopt').forEach(b=>b.classList.toggle('on',b===btn));
  try{
    const r=await fetch('/settings/charge-mode',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:mode})});
    if(!r.ok)throw new Error('HTTP '+r.status);
    toast('Credit mode: '+btn.querySelector('.mt').textContent.trim());
  }catch(e){
    toast('Could not save: '+e.message);
    if(prev)card.querySelectorAll('.modeopt').forEach(b=>b.classList.toggle('on',b===prev));
  }
}
function toggleKey(){
  const el=document.getElementById('apiKey');
  const btn=document.getElementById('showKeyBtn');
  const shown=el.dataset.shown==='1';
  if(shown){el.textContent='•'.repeat(Math.min(24,Math.max(8,el.dataset.key.length)));el.dataset.shown='0';btn.textContent='Show';}
  else{el.textContent=el.dataset.key;el.dataset.shown='1';btn.textContent='Hide';}
}
async function testConn(btn){
  const out=document.getElementById('testResult');
  const model=btn.dataset.model;
  const key=document.getElementById('apiKey').dataset.key;
  btn.disabled=true;out.innerHTML='<span class="spin"></span> Testing…';
  const t0=performance.now();
  try{
    const r=await fetch('/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+key},body:JSON.stringify({model:model,max_tokens:16,stream:false,messages:[{role:'user',content:'ping'}]})});
    const ms=Math.round(performance.now()-t0);
    if(r.ok){out.innerHTML='<span class="pill ok">Connected</span> <span class="mono">'+ms+' ms</span>';}
    else{let m='HTTP '+r.status;try{const j=await r.json();m=j.error&&j.error.message?j.error.message:m;}catch(e){}out.innerHTML='<span class="pill bad">Failed</span> <span class="mono">'+m.slice(0,80)+'</span>';}
  }catch(e){out.innerHTML='<span class="pill bad">Failed</span> <span class="mono">'+String(e.message||e).slice(0,80)+'</span>';}
  btn.disabled=false;
}
</script>`;

  return shell("Overview", "/", body, { base });
}

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

function statusPillOf(a) {
  if (a.disabled) return '<span class="pill dim">disabled</span>';
  if (a.needsLogin) return '<span class="pill bad">needs sign-in</span>';
  if (a.restricted) return '<span class="pill warn">restricted by service</span>';
  if (a.cooling) return `<span class="pill warn">rate-limited ${a.cooldownSeconds}s</span>`;
  if (a.credit && Number(a.credit.remain) <= 0) return '<span class="pill warn">credits empty</span>';
  if (a.out.length) return '<span class="pill warn">limited</span>';
  return '<span class="pill ok">ready</span>';
}

export function renderAccounts({ base }) {
  const s = summary();
  const order = orderedAccounts({ includeCooling: true });
  const orderIds = order.map((a) => a.id);
  const { pool, byKind } = creditSummary();
  const planBase = byKind.get("plan_base");
  const reward = byKind.get("benefit");

  const rows = s
    .map((a) => {
      const position = a.disabled ? "—" : orderIds.indexOf(a.id) + 1;
      const err = parseWorkBuddyError(a.lastError);
      const c = creditInfo(a);
      const remain = c ? c.remain : Number(a.credit?.remain) || 0;
      const total = c ? c.total : Number(a.credit?.total) || 0;
      const pct = total > 0 ? Math.round((remain / total) * 100) : 0;
      const barCls = pct > 40 ? "" : pct > 15 ? " warn" : " bad";
      // the snapshot's age: a balance is the meter's answer at that moment, and
      // a stale one was what made "84.86 / 93.60" stand in for a real zero
      const ageMs = c?.age ?? 0;
      const ageText = ageMs < 90 * 1000 ? "just now" : ageMs < 3600 * 1000 ? `${Math.round(ageMs / 60000)} min ago` : `${Math.round(ageMs / 3600000)} h ago`;
      const creditCell = c || a.credit
        ? `<span class="mono">${remain.toFixed(2)}</span> <span style="color:var(--dim)">/ ${total.toFixed(2)}</span>
           <div class="bar${barCls}" style="max-width:130px"><i style="width:${pct}%"></i></div>
           <div class="sub2">${esc(a.credit?.plan || c?.plan || "")}${c?.stale ? " · stale" : ""}</div>
           <div class="sub2" title="Last read from WorkBuddy's credit meter">read ${ageText}</div>`
        : '<span style="color:var(--dim)">—</span>';
      const outCell = a.out.length
        ? a.out
            .slice(0, 4)
            .map(
              (x) =>
                `<div class="mono">${esc(x.model)}${x.credit ? ' <span class="tag">paid only</span>' : x.blocked ? ' <span class="tag">plan</span>' : ""}${x.until ? ` <span class="sub2">· ${fmtIn(x.until)}</span>` : ""}</div>`,
            )
            .join("") + (a.out.length > 4 ? `<div class="sub2">+${a.out.length - 4} more</div>` : "")
        : '<span style="color:var(--dim)">none</span>';
      const shortId = String(a.uid || a.id || "").slice(0, 8);
      return `<tr>
      <td style="width:42px">${a.primary ? '<span class="tag primary">primary</span>' : `<span class="mono" style="color:var(--dim)">${position || ""}</span>`}</td>
      <td>
        <div style="font-weight:600">${esc(a.label)}</div>
        <div class="sub2"><span class="mono copy" title="Click to copy id" onclick="cp('${esc(a.uid || a.id)}')">${esc(shortId)}</span></div>
      </td>
      <td>${statusPillOf(a)}${a.restricted ? `<div class="sub2">re-checked ${fmtIn(a.restrictedUntil)}</div>` : ""}${err ? `<div class="err" title="${esc(err.full)}">${esc(err.short)}</div>` : ""}</td>
      <td>${creditCell}</td>
      <td>${outCell}</td>
      <td class="mono">${fmtLeft(a.expires)}<div class="sub2">${a.expires ? fmtWhen(a.expires) : ""}</div></td>
      <td class="mono">${a.requests || 0}</td>
      <td>
        <div class="acts">
          ${a.primary ? "" : `<button class="sm ghost" onclick="act('/accounts/primary',{id:'${esc(a.id)}'})">Make primary</button>`}
          ${a.cooling || a.needsLogin || a.restricted || a.out.length || err ? `<button class="sm ghost" onclick="act('/accounts/reset-cooldown',{id:'${esc(a.id)}',clearQuota:true})">Reset</button>` : ""}
          <button class="sm ghost" onclick="act('/accounts/toggle',{id:'${esc(a.id)}',disabled:${!a.disabled}})">${a.disabled ? "Enable" : "Disable"}</button>
          <button class="sm danger" onclick="if(confirm('Remove this account?'))act('/accounts/remove',{id:'${esc(a.id)}'})">Remove</button>
        </div>
      </td>
    </tr>`;
    })
    .join("");

  const body = `
<h1>Accounts</h1>
<p class="sub">Requests go to the primary account first. If it fails, the next account takes the request — never round-robin.</p>

<div class="toolbar">
  <a class="btn" href="/login">+ Add account</a>
  <span class="note" style="margin:0">Signing in the same account again just refreshes its tokens.</span>
</div>

<div class="kpis">
  <div class="kpi">
    <div class="lbl">Total credits left</div>
    <div class="val">${pool.known ? `${pool.remain.toFixed(2)} <small>/ ${pool.total.toFixed(2)}</small>` : "<small>not read yet</small>"}</div>
    ${pool.known ? creditBar(pool) : ""}
  </div>
  <div class="kpi">
    <div class="lbl">Plan Base Credits</div>
    <div class="val">${planBase ? planBase.remain.toFixed(2) : "—"} <small>${planBase ? `/ ${planBase.total.toFixed(2)}` : ""}</small></div>
    <div class="meta">Monthly plan allowance, summed across accounts</div>
  </div>
  <div class="kpi">
    <div class="lbl">Platform Reward Credits</div>
    <div class="val">${reward ? reward.remain.toFixed(2) : "—"} <small>${reward ? `/ ${reward.total.toFixed(2)}` : ""}</small></div>
    <div class="meta">Bonus pack, spent after the plan allowance</div>
  </div>
</div>

<div class="card" style="padding:8px 8px 4px">
${
  s.length
    ? `<div class="scroll"><table>
  <thead><tr><th></th><th>Account</th><th>Status</th><th>Credits</th><th>Models out</th><th>Token life</th><th>Requests</th><th></th></tr></thead>
  <tbody>${rows}</tbody>
</table></div>`
    : '<div class="empty">No account yet. Use “+ Add account” to sign in with a browser.</div>'
}
</div>

<details>
  <summary>How the order is chosen and how capacity is protected</summary>
  <div class="card">
    <div class="kv">
      <div class="k">Step 1</div><div>the <strong>primary</strong> account</div>
      <div class="k">Step 2</div><div>the remaining accounts, oldest first</div>
      <div class="k">Skip first</div><div>an account whose allowance for the requested model is spent goes behind the others, not out of the pool</div>
      <div class="k">On failure</div><div>a spent model is recorded for that model only; a dead token or a dead server rests the whole account</div>
      <div class="k">Restricted</div><div>the service itself blocked the account ("unusual activity"). Signing in again does not lift it — the account is re-checked automatically every 30 minutes, or press Reset to try at once</div>
      <div class="k">Never</div><div>round-robin, load balancing, or random choice</div>
      <div class="k">Per model</div><div>every answer reports its own remaining share; a spent model is skipped until its reset time</div>
      <div class="k">Stand-in model</div><div>when a model is out everywhere, its free or paid twin is used, since it draws on a separate allowance</div>
      <div class="k">Pacing</div><div>up to four requests per account at a time, with a small gap between them</div>
      <div class="k">Brief wait</div><div>if capacity returns within fifteen seconds, the request waits instead of failing</div>
      <div class="k">Token store</div><div class="mono">${esc(storeFile)}</div>
    </div>
  </div>
</details>

<script>
async function act(path, body){
  const r = await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(r.ok) location.reload(); else alert('Failed: '+r.status);
}
setTimeout(()=>location.reload(),30000);
</script>`;

  return shell("Accounts", "/accounts", body, { base });
}

// ---------------------------------------------------------------------------
// models (list + capacity merged)
// ---------------------------------------------------------------------------

function vendorOf(id) {
  if (id.startsWith("glm")) return "GLM";
  if (id.startsWith("gpt")) return "OpenAI";
  if (id.startsWith("grok")) return "xAI";
  if (id.startsWith("gemini")) return "Google";
  if (id.startsWith("claude")) return "Anthropic";
  if (id.startsWith("deepseek")) return "DeepSeek";
  if (id.startsWith("kimi")) return "Moonshot";
  if (id.startsWith("minimax")) return "MiniMax";
  if (id.startsWith("step")) return "StepFun";
  if (id.startsWith("hy")) return "Hunyuan";
  return "WorkBuddy";
}

function capacityCell(model, live) {
  if (!live) return '<span class="pill dim">no account</span>';
  const r = modelReport(accounts(), model);
  if (r.blocked >= live) return '<span class="pill dim">not in plan</span>';
  if (r.ready === 0) {
    return `<span class="pill bad">out</span>${r.nextResetAt ? `<div class="sub2">back ${fmtIn(r.nextResetAt)}</div>` : ""}`;
  }
  if (r.ready < live) {
    return `<span class="pill warn">${r.ready}/${live} left</span>${r.nextResetAt ? `<div class="sub2">reset ${fmtIn(r.nextResetAt)}</div>` : ""}`;
  }
  return `<span class="pill ok">${r.ready}/${live}</span>`;
}

export function renderModels({ models, base }) {
  const s = summary();
  const live = s.filter((a) => !a.disabled).length;
  const groups = new Map();
  for (const m of models) {
    const vendor = vendorOf(m.id);
    if (!groups.has(vendor)) groups.set(vendor, []);
    groups.get(vendor).push(m);
  }

  const sections = [...groups.entries()]
    .map(([vendor, list]) => {
      const rows = list
        .map((m) => {
          const chain = fallbackChain(m.id).slice(1);
          const r = modelReport(accounts(), m.id);
          const avail = live > 0 && r.ready > 0;
          const tags = [
            m.reasoning ? '<span class="tag think">thinking</span>' : "",
            isFreeModel(m.id) ? '<span class="tag free">0 credit</span>' : m.free ? '<span class="tag free">free</span>' : "",
          ].join("");
          return `<tr data-id="${esc(m.id)}" data-name="${esc(m.name)}" data-free="${isFreeModel(m.id) || m.free ? "1" : "0"}" data-think="${m.reasoning ? "1" : "0"}" data-avail="${avail ? "1" : "0"}">
        <td>
          <div class="mono copy" title="Click to copy" onclick="cp(this)" style="font-weight:600">${esc(m.id)}</div>
          <div class="sub2">${esc(m.name)}</div>
        </td>
        <td class="mono">${fmtNum(m.context)}</td>
        <td class="mono">${fmtNum(m.output)}</td>
        <td>${capacityCell(m.id, live)}</td>
        <td>${tags}</td>
        <td class="mono">${chain.length ? chain.map((t) => `${esc(t)}${isFreeModel(t) ? ' <span class="tag free">0</span>' : ""}`).join("<br>") : '<span style="color:var(--dim)">—</span>'}</td>
      </tr>`;
        })
        .join("");
      return `<div class="group" data-group="${esc(vendor)}">
      <h2>${esc(vendor)} <span class="tag">${list.length}</span></h2>
      <div class="card" style="padding:8px 8px 4px">
        <div class="scroll"><table>
          <thead><tr><th>Model id / name</th><th>Context</th><th>Max out</th><th>Capacity</th><th>Tags</th><th>Tried next when out</th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>
      </div></div>`;
    })
    .join("");

  const body = `
<h1>Models</h1>
<p class="sub">${models.length} models on this plan, read from WorkBuddy's own product config. Use the id in the <code class="inl">model</code> field exactly as written.</p>

<div class="toolbar">
  <input id="q" type="search" placeholder="Search by id or name…" autocomplete="off">
  <button class="fchip on" data-f="all" onclick="setFilter(this)">All</button>
  <button class="fchip" data-f="free" onclick="setFilter(this)">0 Credit</button>
  <button class="fchip" data-f="think" onclick="setFilter(this)">Thinking</button>
  <button class="fchip" data-f="avail" onclick="setFilter(this)">Available</button>
  <a class="btn ghost" href="/models?refresh=1">Refresh from server</a>
  <button class="btn ghost" onclick="openRaw()">Raw JSON</button>
</div>
${sections || '<div class="empty">No models reported.</div>'}
<p class="note">Context and output are token counts. "thinking" means the model exposes a reasoning channel. Click a model id to copy it.</p>

<div class="modal-bg" id="rawModal" onclick="if(event.target===this)closeRaw()">
  <div class="modal" style="max-width:720px">
    <button class="icon-btn close" onclick="closeRaw()" aria-label="Close">✕</button>
    <h3>Raw model list</h3>
    <p class="note" style="margin-top:2px">Response of <span class="mono">GET /v1/models</span></p>
    <div class="toolbar" style="margin:10px 0"><button class="sm ghost" onclick="cp(document.getElementById('rawJson'))">Copy JSON</button></div>
    <pre class="raw" id="rawJson">Loading…</pre>
  </div>
</div>

<script>
function setFilter(btn){
  document.querySelectorAll('.fchip').forEach(b=>b.classList.toggle('on',b===btn));
  applyFilter();
}
function applyFilter(){
  const q=document.getElementById('q').value.trim().toLowerCase();
  const f=document.querySelector('.fchip.on')?.dataset.f||'all';
  document.querySelectorAll('tbody tr').forEach(tr=>{
    const hitQ=!q||tr.dataset.id.toLowerCase().includes(q)||tr.dataset.name.toLowerCase().includes(q);
    const hitF=f==='all'||(f==='free'&&tr.dataset.free==='1')||(f==='think'&&tr.dataset.think==='1')||(f==='avail'&&tr.dataset.avail==='1');
    tr.style.display=hitQ&&hitF?'':'none';
  });
  document.querySelectorAll('.group').forEach(g=>{
    const any=[...g.querySelectorAll('tbody tr')].some(tr=>tr.style.display!=='none');
    g.style.display=any?'':'none';
  });
}
document.getElementById('q').addEventListener('input',applyFilter);
async function openRaw(){
  document.getElementById('rawModal').classList.add('open');
  const el=document.getElementById('rawJson');
  try{const r=await fetch('/v1/models');el.textContent=JSON.stringify(await r.json(),null,2);}
  catch(e){el.textContent='Failed to load: '+e.message;}
}
function closeRaw(){document.getElementById('rawModal').classList.remove('open')}
</script>`;

  return shell("Models", "/models", body, { base });
}

// compatibility: the old /capacity page is redirected to /models, but the
// renderer stays available for direct callers.
export function renderCapacity({ models, base }) {
  return renderModels({ models, base });
}

// ---------------------------------------------------------------------------
// connect (setup docs)
// ---------------------------------------------------------------------------

export function renderDocs({ base, models = [] }) {
  const key = apiKey();
  const ids = models.map((m) => m.id);
  const preferred = ["deepseek-v4.1-flash", "hy4flash-free", "max-model"].filter((m) => ids.includes(m));
  const rest = ids.filter((m) => !preferred.includes(m));
  const list = [...preferred, ...rest];
  const def = list[0] || "deepseek-v4.1-flash";
  const opts = list.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join("");
  const mdl = `<span class="mdl">${esc(def)}</span>`;

  const panels = [
    {
      id: "zcode",
      label: "ZCode",
      body: `<div class="kv">
        <div class="k">Provider type</div><div>OpenAI compatible</div>
        <div class="k">Base URL</div><div class="mono">${esc(base)}/v1</div>
        <div class="k">API key</div><div class="mono">${esc(key)}</div>
        <div class="k">Model id</div><div class="mono">${mdl}</div>
        <div class="k">Auth header</div><div class="mono">Authorization: Bearer ${esc(key)}</div>
      </div>
      <p class="note">Any key works for a local client on this machine. Use the exact key above if the client runs elsewhere and reaches this machine over the network.</p>`,
    },
    {
      id: "claude",
      label: "Claude Code",
      body: `<p class="note" style="margin-top:0">Claude Code speaks the Anthropic Messages API. Point it at this proxy and use the Anthropic base URL (no <span class="mono">/v1</span> suffix).</p>
      <pre>export ANTHROPIC_BASE_URL=${esc(base)}
export ANTHROPIC_AUTH_TOKEN=${esc(key)}
export ANTHROPIC_MODEL=${mdl}</pre>
      <p class="note">The proxy serves <span class="mono">POST /v1/messages</span> with the full streaming event sequence: <span class="mono">message_start</span>, <span class="mono">content_block_start</span>, <span class="mono">thinking_delta</span>, <span class="mono">text_delta</span>, <span class="mono">input_json_delta</span>, <span class="mono">content_block_stop</span>, <span class="mono">message_delta</span>, <span class="mono">message_stop</span>.</p>`,
    },
    {
      id: "cursor",
      label: "Cursor / Cline / Roo Code",
      body: `<div class="kv">
        <div class="k">Provider</div><div>OpenAI compatible</div>
        <div class="k">Base URL</div><div class="mono">${esc(base)}/v1</div>
        <div class="k">API key</div><div class="mono">${esc(key)}</div>
        <div class="k">Model</div><div class="mono">${mdl}</div>
      </div>
      <p class="note">Cline and Roo Code also accept the Anthropic format: use <span class="mono">${esc(base)}</span> as the Anthropic base URL and the same key.</p>`,
    },
    {
      id: "opencode",
      label: "OpenCode / Aider",
      body: `<pre>OPENAI_BASE_URL=${esc(base)}/v1
OPENAI_API_KEY=${esc(key)}
OPENAI_MODEL=${mdl}</pre>
      <p class="note">Aider: <span class="mono">aider --openai-api-base ${esc(base)}/v1 --openai-api-key ${esc(key)} --model ${def}</span></p>`,
    },
    {
      id: "openwebui",
      label: "Open WebUI",
      body: `<div class="kv">
        <div class="k">API URL</div><div class="mono">${esc(base)}/v1</div>
        <div class="k">API key</div><div class="mono">${esc(key)}</div>
        <div class="k">Model</div><div class="mono">${mdl}</div>
      </div>
      <p class="note">CORS is open for browser clients: every response carries <span class="mono">Access-Control-Allow-Origin: *</span> and <span class="mono">OPTIONS</span> preflight is answered.</p>`,
    },
    {
      id: "curl",
      label: "cURL & Env Vars",
      body: `<pre>curl ${esc(base)}/v1/chat/completions \\
  -H "Authorization: Bearer ${esc(key)}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${def}","messages":[{"role":"user","content":"Hello"}]}'</pre>
      <pre style="margin-top:10px">curl ${esc(base)}/v1/messages \\
  -H "x-api-key: ${esc(key)}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${def}","max_tokens":256,"messages":[{"role":"user","content":"Hello"}]}'</pre>
      <pre style="margin-top:10px">export OPENAI_BASE_URL=${esc(base)}/v1
export OPENAI_API_KEY=${esc(key)}
export ANTHROPIC_BASE_URL=${esc(base)}
export ANTHROPIC_AUTH_TOKEN=${esc(key)}</pre>`,
    },
  ];

  const tabButtons = panels
    .map((p, i) => `<button class="${i === 0 ? "on" : ""}" data-tab="${p.id}" onclick="showTab(this)">${esc(p.label)}</button>`)
    .join("");
  const tabPanels = panels
    .map(
      (p, i) =>
        `<div class="tabpanel ${i === 0 ? "" : "hidden"}" id="tab-${p.id}"><div class="card" style="position:relative"><button class="sm ghost" style="position:absolute;top:12px;right:12px" onclick="copyPanel('${p.id}')">Copy</button>${p.body}</div></div>`,
    )
    .join("");

  const body = `
<h1>Connect</h1>
<p class="sub">Point any OpenAI-compatible or Anthropic-compatible harness at this proxy. Pick a model and every snippet below updates.</p>

<div class="toolbar">
  <label for="modelSel" style="font-size:13px;color:var(--dim);font-weight:600">Model</label>
  <select id="modelSel" onchange="setModel(this.value)">${opts}</select>
</div>

<div class="tabs">${tabButtons}</div>
${tabPanels}

<h2>Endpoints</h2>
<div class="card" style="padding:8px 8px 4px">
  <div class="scroll"><table>
    <thead><tr><th>Path</th><th>What</th></tr></thead>
    <tbody>
      <tr><td class="mono">POST /v1/chat/completions</td><td>OpenAI chat, streamed or whole</td></tr>
      <tr><td class="mono">POST /v1/messages</td><td>Anthropic Messages API, streamed or whole</td></tr>
      <tr><td class="mono">GET /v1/models</td><td>OpenAI-style model list</td></tr>
      <tr><td class="mono">GET /health</td><td>service status, version, uptime, account counts</td></tr>
      <tr><td class="mono">GET /v1/key</td><td>the proxy API key</td></tr>
      <tr><td class="mono">GET /capacity.json</td><td>capacity and credits as JSON, for scripts</td></tr>
    </tbody>
  </table></div>
</div>
<p class="note">Loopback callers (<span class="mono">127.0.0.1</span>, <span class="mono">::1</span>) are accepted without the key, so a local client works either way. Anything reaching this machine from another one must send the key in <span class="mono">Authorization: Bearer</span> or <span class="mono">x-api-key</span>. Set <span class="mono">HOST=0.0.0.0</span> to listen on the network, <span class="mono">PORT</span> to change the port.</p>

<details>
  <summary>How capacity is used</summary>
  <div class="card">
    <div class="kv">
      <div class="k">Per model</div><div>every account has its own allowance for every model, so one model running out does not rest the account</div>
      <div class="k">Order</div><div>an account with room is tried first; one whose allowance for that model is spent goes last, never out of the pool</div>
      <div class="k">Stand-in model</div><div>when a model is out everywhere, its free/paid twin from the plan is tried next, then the plan's other zero-credit models</div>
      <div class="k">Pacing</div><div>at most four requests in flight per account, spaced slightly, so a burst does not trip the meter</div>
      <div class="k">Brief wait</div><div>if the allowance returns within fifteen seconds, the request waits rather than failing</div>
      <div class="k">Answer header</div><div class="mono">X-WorkBuddy-Model names the model that answered when it differs from the one requested</div>
    </div>
    <p class="note">Environment variables: <span class="mono">WB_TWIN=0</span> turns the stand-in model off, <span class="mono">WB_WAIT_MAX</span> sets the wait budget in milliseconds, <span class="mono">REASONING_FORMAT=tag</span> or a <span class="mono">:think-tag</span> model suffix streams reasoning inside a single <span class="mono">&lt;think&gt;…&lt;/think&gt;</span> block for older harnesses, and <span class="mono">WB_HEARTBEAT_MS</span> tunes the SSE keep-alive interval, <span class="mono">WB_STREAM_IDLE_MS</span> is how much silence after the answer began ends the attempt, <span class="mono">WB_COMPACT_CHUNK=0</span> sends large compactions as one request instead of in pieces, and <span class="mono">WB_COMPACT_BUFFER=0</span> streams compaction summaries live instead of holding them until they are whole.</p>
  </div>
</details>

<script>
function showTab(btn){
  document.querySelectorAll('.tabs button').forEach(b=>b.classList.toggle('on',b===btn));
  document.querySelectorAll('.tabpanel').forEach(p=>p.classList.toggle('hidden',p.id!=='tab-'+btn.dataset.tab));
}
function setModel(v){
  document.querySelectorAll('.mdl').forEach(el=>el.textContent=v);
}
function copyPanel(id){
  const el=document.getElementById('tab-'+id);
  const pre=el.querySelector('pre');
  cp(pre?pre.textContent:el.querySelector('.card').innerText);
}
</script>`;

  return shell("Connect", "/docs", body, { base });
}

// ---------------------------------------------------------------------------
// about (standalone page kept for /about)
// ---------------------------------------------------------------------------

export function renderAbout({ base }) {
  const rows = LINKS.map(
    (l) => `<a class="linkrow" href="${l.href}" target="_blank" rel="noopener noreferrer">
      <span class="linkicon" style="background:${l.color}">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="#fff" aria-hidden="true">${l.icon}</svg>
      </span>
      <span class="linktext"><span class="linkname">${esc(l.label)}</span><span class="linkvalue">${esc(l.value)}</span></span>
      <span style="color:var(--faint)">›</span>
    </a>`,
  ).join("");

  const body = `
<h1>About</h1>
<p class="sub">A local OpenAI and Anthropic compatible proxy over WorkBuddy AI. It signs in through the browser and keeps the tokens on this machine.</p>

<div class="card">
  <div class="kv">
    <div class="k">Version</div><div class="mono">${esc(APP_VERSION)}</div>
    <div class="k">Licence</div><div>MIT</div>
    <div class="k">Runs on</div><div>Linux and Windows 10 or newer, with Node.js 18 or newer</div>
    <div class="k">Panel</div><div class="mono">${esc(base)}</div>
    <div class="k">Data</div><div class="mono">${esc(storeFile)}</div>
  </div>
</div>

<h2>Developer</h2>
<p class="sub">Built by tscsam. Reach out any time.</p>
<div class="card">${rows}</div>
<p class="note" style="text-align:center">Released under the MIT licence.</p>`;

  return shell("About", "", body, { base });
}

// ---------------------------------------------------------------------------
// sign-in
// ---------------------------------------------------------------------------

export function renderLogin({ url }) {
  const body = `
<h1>Sign in</h1>
<p class="sub">This is the same sign-in WorkBuddy's own desktop app opens. Nothing is pasted; the page finishes by itself.</p>

<div class="card">
  <p style="margin-top:0">Open the sign-in page and use your account:</p>
  <a class="btn" href="${esc(url)}" target="_blank" rel="noopener">Open WorkBuddy sign-in</a>
  <p class="note">If no window opened, copy this address into a browser:</p>
  <pre style="margin-top:8px">${esc(url)}</pre>
</div>

<div class="card" id="st">
  <div style="display:flex;align-items:center;gap:9px"><span class="spin"></span><span id="msg">Waiting for you to finish signing in…</span></div>
</div>

<p class="note"><a href="/accounts">Back to accounts</a></p>

<script>
async function tick(){
  try{
    const r=await fetch('/login/status',{cache:'no-store'});
    const j=await r.json();
    if(j.done){document.getElementById('msg').textContent='Signed in'+(j.account?': '+j.account:'');location.replace('/accounts');return}
    if(j.error){document.getElementById('msg').textContent=j.error;document.querySelector('.spin')?.remove();return}
  }catch(e){}
  setTimeout(tick,1500);
}
tick();
</script>`;

  return shell("Sign in", "", body);
}

export function renderLoggedOut({ base }) {
  const body = `
<h1>Signed out</h1>
<p class="sub">Nothing was removed: accounts are managed one by one on the accounts page.</p>
<div class="toolbar"><a class="btn" href="/accounts">Manage accounts</a><a class="btn ghost" href="/login">Sign in again</a></div>`;
  return shell("Signed out", "", body, { base });
}
