// src/ui.js — the server-rendered pages: dashboard, model list, accounts.

import { summary, apiKey, orderedAccounts, accounts } from "./pool.js";
import { modelReport, fallbackChain, isFreeModel } from "./quota.js";
import { creditInfo, poolCredits } from "./credits.js";
import { storeFile } from "./store.js";

// shown on the About page and in the startup banner
export const APP_VERSION = "1.0.10";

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

const CSS = `
:root{color-scheme:dark light;--bg:#0d1117;--card:#161b22;--line:#30363d;--fg:#e6edf3;--dim:#8b949e;--accent:#2f81f7;--ok:#3fb950;--bad:#f85149;--warn:#d29922}
@media (prefers-color-scheme:light){:root{--bg:#ffffff;--card:#f6f8fa;--line:#d0d7de;--fg:#1f2328;--dim:#656d76;--accent:#0969da;--ok:#1a7f37;--bad:#cf222e;--warn:#9a6700}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Ubuntu,sans-serif}
.wrap{max-width:1040px;margin:0 auto;padding:0 24px 72px}
header{border-bottom:1px solid var(--line);background:var(--card);position:sticky;top:0;z-index:10}
header .wrap{padding:0 24px}
nav{display:flex;align-items:center;gap:4px;height:58px}
nav .brand{font-weight:700;margin-right:20px;letter-spacing:.01em}
nav a{color:var(--dim);text-decoration:none;padding:7px 12px;border-radius:7px;font-size:14px}
nav a:hover{background:rgba(128,128,128,.16);color:var(--fg)}
nav a.on{color:var(--fg);background:rgba(128,128,128,.18);font-weight:600}
h1{font-size:26px;margin:34px 0 6px;letter-spacing:-.01em}
h2{font-size:17px;margin:32px 0 12px;letter-spacing:-.01em}
p.sub{color:var(--dim);margin:0 0 26px;font-size:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px 22px;margin-bottom:16px}
.kv{display:grid;grid-template-columns:180px 1fr;gap:9px 18px;font-size:14px}
.kv .k{color:var(--dim)}
.kv code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;background:rgba(128,128,128,.14);padding:2px 7px;border-radius:5px;word-break:break-all}
table{width:100%;border-collapse:collapse;font-size:14px}
th{text-align:left;color:var(--dim);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.05em;padding:0 12px 10px;border-bottom:1px solid var(--line)}
td{padding:11px 12px;border-bottom:1px solid var(--line);vertical-align:middle}
tr:last-child td{border-bottom:0}
tbody tr:hover{background:rgba(128,128,128,.07)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
.pill{display:inline-block;padding:2px 9px;border-radius:20px;font-size:11.5px;font-weight:600;letter-spacing:.02em}
.pill.ok{background:rgba(63,185,80,.17);color:var(--ok)}
.pill.bad{background:rgba(248,81,73,.17);color:var(--bad)}
.pill.warn{background:rgba(210,153,34,.2);color:var(--warn)}
.pill.dim{background:rgba(128,128,128,.18);color:var(--dim)}
.bar{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
button,.btn{background:var(--accent);color:#fff;border:0;padding:9px 15px;border-radius:8px;font-size:13.5px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-block;font-family:inherit}
button:hover,.btn:hover{filter:brightness(1.1)}
button.ghost,.btn.ghost{background:transparent;color:var(--fg);border:1px solid var(--line)}
button.ghost:hover{background:rgba(128,128,128,.14)}
button.danger{background:transparent;color:var(--bad);border:1px solid rgba(248,81,73,.4)}
button.danger:hover{background:rgba(248,81,73,.12)}
button.sm{padding:5px 10px;font-size:12.5px}
pre{background:rgba(128,128,128,.12);padding:15px 17px;border-radius:10px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;line-height:1.6;margin:0;border:1px solid var(--line)}
code.inl{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;background:rgba(128,128,128,.14);padding:2px 6px;border-radius:5px}
.tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:4px;background:rgba(128,128,128,.18);color:var(--dim);margin-left:6px}
.tag.free{background:rgba(63,185,80,.16);color:var(--ok)}
.tag.primary{background:rgba(47,129,247,.18);color:var(--accent)}
.spin{display:inline-block;width:13px;height:13px;border:2px solid rgba(128,128,128,.35);border-top-color:var(--accent);border-radius:50%;animation:s .8s linear infinite;vertical-align:-2px}
@keyframes s{to{transform:rotate(360deg)}}
.note{color:var(--dim);font-size:13px;margin-top:10px}
.copy{cursor:pointer;user-select:all}
.empty{color:var(--dim);text-align:center;padding:44px 0;font-size:14px}
.linkcard{padding:6px}
.linkrow{display:flex;align-items:center;gap:14px;padding:14px 16px;border-bottom:1px solid var(--line);text-decoration:none;color:var(--fg)}
.linkrow:last-child{border-bottom:0}
.linkrow:hover{background:rgba(128,128,128,.08)}
.linkicon{flex:0 0 36px;width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center}
.linktext{flex:1;min-width:0;display:flex;flex-direction:column}
.linkname{font-weight:600;font-size:14px}
.linkvalue{color:var(--dim);font-size:13px;word-break:break-all}
.chev{color:var(--dim);font-size:20px;line-height:1}
`;

function shell(title, active, body) {
  const nav = [
    ["/", "Dashboard"],
    ["/accounts", "Accounts"],
    ["/capacity", "Capacity"],
    ["/models", "Models"],
    ["/docs", "Setup"],
    ["/about", "About"],
    ["/login", "Sign in"],
  ]
    .map(([href, label]) => `<a href="${href}" class="${active === href ? "on" : ""}">${label}</a>`)
    .join("");

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — WorkBuddy Proxy</title>
<style>${CSS}</style>
</head><body>
<header><div class="wrap"><nav><span class="brand">WorkBuddy Proxy</span>${nav}</nav></div></header>
<div class="wrap">
${body}
</div>
</body></html>`;
}

// ---------------------------------------------------------------------------
// about
// ---------------------------------------------------------------------------

// The developer card mirrors the app's About page: one row per place the
// author can be reached. The icons are inline SVG so the page needs no network.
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

export function renderAbout({ base }) {
  const rows = LINKS.map(
    (l) => `<a class="linkrow" href="${l.href}" target="_blank" rel="noopener noreferrer">
      <span class="linkicon" style="background:${l.color}">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="#fff" aria-hidden="true">${l.icon}</svg>
      </span>
      <span class="linktext"><span class="linkname">${esc(l.label)}</span><span class="linkvalue">${esc(l.value)}</span></span>
      <span class="chev">›</span>
    </a>`,
  ).join("");

  const body = `
<h1>About</h1>
<p class="sub">A local OpenAI-compatible proxy over WorkBuddy AI. It signs in through the browser and keeps the tokens on this machine.</p>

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
<div class="card linkcard">${rows}</div>
<p class="note" style="text-align:center">Released under the MIT licence.</p>`;

  return shell("About", "/about", body);
}

// ---------------------------------------------------------------------------
// dashboard
// ---------------------------------------------------------------------------

export function renderHome({ base }) {
  const s = summary();
  const key = apiKey();
  const order = orderedAccounts({ includeCooling: true });
  const primary = s.find((a) => a.primary);
  const live = s.filter((a) => !a.disabled).length;
  const spent = s.reduce((n, a) => n + a.out.length, 0);
  const pool = poolCredits(accounts());

  const status = !s.length
    ? '<span class="pill bad">no account</span>'
    : order.length
      ? '<span class="pill ok">ready</span>'
      : '<span class="pill warn">all accounts resting</span>';

  // Credit balance: what is left of the plan's base quota and bonus packs,
  // summed across accounts, exactly as the site's own plans-usage page shows it.
  const creditLine = (() => {
    if (!pool.known) return '<span style="color:var(--dim)">not read yet — <a href="/capacity">read it now</a></span>';
    const pct = pool.total > 0 ? Math.round((pool.remain / pool.total) * 100) : 0;
    const barColor = pct > 40 ? "var(--ok)" : pct > 15 ? "var(--warn)" : "var(--bad)";
    return `<span class="mono">${pool.remain.toFixed(2)}</span> of <span class="mono">${pool.total.toFixed(2)}</span> credits left${
      pool.known < live ? ` <span class="tag">${pool.known} of ${live} accounts read</span>` : ""
    }<div style="margin-top:7px;height:6px;border-radius:4px;background:rgba(128,128,128,.22);max-width:340px;overflow:hidden"><div style="height:100%;width:${pct}%;background:${barColor}"></div></div>`;
  })();

  const body = `
<h1>Dashboard</h1>
<p class="sub">An OpenAI-compatible endpoint over WorkBuddy AI, signed in through the browser. No API key from WorkBuddy is needed.</p>

<div class="card">
  <div class="kv">
    <div class="k">Status</div><div>${status}</div>
    <div class="k">Accounts</div><div>${s.length}${primary ? ` — primary is <strong>${esc(primary.label)}</strong>` : ""}</div>
    <div class="k">Selection order</div><div>${
      order.length
        ? order.map((a, i) => `<span class="mono">${i + 1}. ${esc(a.label)}</span>`).join(" &nbsp;→&nbsp; ")
        : '<span style="color:var(--dim)">none</span>'
    }</div>
    <div class="k">Fallback</div><div>primary first, then the other accounts in the order added</div>
    <div class="k">Credits</div><div>${creditLine}</div>
    <div class="k">Capacity</div><div>${
      spent
        ? `${spent} model allowance${spent === 1 ? "" : "s"} spent — <a href="/capacity">see which</a>`
        : `${live} account${live === 1 ? "" : "s"} with every allowance open`
    }</div>
  </div>
</div>

<h2>Connect a client</h2>
<div class="card">
  <div class="kv">
    <div class="k">Base URL</div><div><code class="copy" onclick="cp(this)">${esc(base)}/v1</code></div>
    <div class="k">API key</div><div><code class="copy" onclick="cp(this)">${esc(key)}</code></div>
    <div class="k">Model</div><div><code>deepseek-v4.1-flash</code> — see <a href="/models">all models</a></div>
  </div>
  <div class="note">Loopback callers are accepted without the key, so a local client works either way. The key matters for anything reaching this machine from another one.</div>
</div>

<h2>Quick test</h2>
<pre>curl ${esc(base)}/v1/chat/completions \\
  -H "Authorization: Bearer ${esc(key)}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"Hello"}]}'</pre>

<h2>Illustrative settings for external tools</h2>
<div class="card">
  <div class="kv">
    <div class="k">ZCode / OpenAI</div><div>provider <code>openai</code>, base URL <code>${esc(base)}/v1</code>, key above</div>
    <div class="k">Auth header</div><div><code>Authorization: Bearer &lt;key&gt;</code> or <code>x-api-key: &lt;key&gt;</code></div>
    <div class="k">Streaming</div><div>supported on <code>/v1/chat/completions</code></div>
  </div>
</div>

<script>
function cp(el){navigator.clipboard.writeText(el.textContent.trim());el.style.outline='2px solid var(--ok)';setTimeout(()=>el.style.outline='',700)}
</script>`;

  return shell("Dashboard", "/", body);
}

// ---------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------

export function renderModels({ models, base }) {
  const s = summary();
  const live = s.filter((a) => !a.disabled).length;
  const groups = new Map();
  for (const m of models) {
    const vendor = m.id.startsWith("glm")
      ? "GLM"
      : m.id.startsWith("gpt")
        ? "OpenAI"
        : m.id.startsWith("grok")
          ? "xAI"
          : m.id.startsWith("gemini")
            ? "Google"
            : m.id.startsWith("claude")
              ? "Anthropic"
              : m.id.startsWith("deepseek")
                ? "DeepSeek"
                : m.id.startsWith("kimi")
                  ? "Moonshot"
                  : m.id.startsWith("minimax")
                    ? "MiniMax"
                    : m.id.startsWith("step")
                      ? "StepFun"
                      : m.id.startsWith("hy")
                        ? "Hunyuan"
                        : "WorkBuddy";
    if (!groups.has(vendor)) groups.set(vendor, []);
    groups.get(vendor).push(m);
  }

  const sections = [...groups.entries()]
    .map(([vendor, list]) => {
      const rows = list
        .map(
          (m) => `<tr data-id="${esc(m.id)}" data-name="${esc(m.name)}">
        <td class="mono"><span class="copy" title="Click to copy" onclick="cp(this)">${esc(m.id)}</span></td>
        <td>${esc(m.name)}</td>
        <td class="mono">${fmtNum(m.context)}</td>
        <td class="mono">${fmtNum(m.output)}</td>
        <td>${healthCell(m.id, live)}</td>
        <td>${m.reasoning ? '<span class="pill dim">thinking</span>' : ""}${isFreeModel(m.id) ? '<span class="tag free">0 credit</span>' : m.free ? '<span class="tag free">free</span>' : ""}</td>
      </tr>`,
        )
        .join("");
      return `<h2 data-group="${esc(vendor)}">${esc(vendor)} <span class="tag">${list.length}</span></h2>
      <div class="card" style="padding:14px 6px">
      <table>
        <thead><tr><th>Model id</th><th>Name</th><th>Context</th><th>Max out</th><th>Capacity</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
    })
    .join("");

  const body = `
<h1>Models</h1>
<p class="sub">${models.length} models on this plan, read from WorkBuddy's own product config. Use the id in the <code class="inl">model</code> field exactly as written.</p>
<div class="bar" style="margin-bottom:22px">
  <input id="q" type="search" placeholder="Filter by id or name…" autocomplete="off"
    style="flex:1;min-width:220px;background:var(--card);border:1px solid var(--line);color:var(--fg);padding:9px 13px;border-radius:8px;font:inherit;font-size:14px">
  <a class="btn ghost" href="/models?refresh=1">Refresh from server</a>
  <a class="btn ghost" href="/v1/models">Raw JSON</a>
</div>
${sections || '<div class="empty">No models reported.</div>'}
<p class="note">Context and output are token counts. "thinking" means the model exposes a reasoning channel. Click a model id to copy it.</p>

<script>
function cp(el){navigator.clipboard.writeText(el.textContent.trim());el.style.outline='2px solid var(--ok)';setTimeout(()=>el.style.outline='',700)}
const q=document.getElementById('q');
q.addEventListener('input',()=>{
  const t=q.value.trim().toLowerCase();
  document.querySelectorAll('tbody tr').forEach(tr=>{
    const hit=!t||tr.dataset.id.toLowerCase().includes(t)||tr.dataset.name.toLowerCase().includes(t);
    tr.style.display=hit?'':'none';
  });
  document.querySelectorAll('h2[data-group]').forEach(h=>{
    const box=h.nextElementSibling;
    const any=[...box.querySelectorAll('tbody tr')].some(tr=>tr.style.display!=='none');
    h.style.display=any?'':'none';box.style.display=any?'':'none';
  });
});
</script>`;

  return shell("Models", "/models", body);
}

// ---------------------------------------------------------------------------
// capacity
// ---------------------------------------------------------------------------

// healthCell shows how many accounts can still serve one model right now.
function healthCell(model, live) {
  if (!live) return '<span class="pill dim">no account</span>';
  const r = modelReport(accounts(), model);
  if (r.blocked >= live) return '<span class="pill dim">not in plan</span>';
  if (r.ready === 0) {
    return `<span class="pill bad">out</span>${r.nextResetAt ? `<div class="note" style="margin:4px 0 0">back ${fmtIn(r.nextResetAt)}</div>` : ""}`;
  }
  if (r.ready < live) {
    return `<span class="pill warn">${r.ready}/${live} left</span>${r.nextResetAt ? `<div class="note" style="margin:4px 0 0">reset ${fmtIn(r.nextResetAt)}</div>` : ""}`;
  }
  return `<span class="pill ok">${r.ready}/${live}</span>`;
}

function fmtIn(ms) {
  const d = ms - Date.now();
  if (d <= 0) return "now";
  const h = Math.floor(d / 3600000);
  if (h >= 24) return `in ${Math.floor(h / 24)}d ${h % 24}h`;
  if (h >= 1) return `in ${h}h ${Math.floor((d % 3600000) / 60000)}m`;
  return `in ${Math.max(1, Math.floor(d / 60000))}m`;
}

// renderCapacity is the page that answers "which model can I use right now".
export function renderCapacity({ models, base }) {
  const s = summary();
  const live = s.filter((a) => !a.disabled);

  // The credit pools, summed across accounts by the kind the meter reports:
  // plan_base is the monthly quota, benefit the bonus pack, addon a top-up.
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
  const creditCard = pool.known
    ? `<div class="card">
  <div class="kv">
    <div class="k">Credits left</div><div><span class="mono" style="font-size:18px">${pool.remain.toFixed(2)}</span> <span style="color:var(--dim)">of ${pool.total.toFixed(2)} across ${pool.known} account${pool.known === 1 ? "" : "s"}</span></div>
    ${[...byKind.entries()]
      .filter(([, g]) => g.total > 0)
      .map(
        ([kind, g]) =>
          `<div class="k">${esc(g.name || kind)}</div><div class="mono">${g.remain.toFixed(2)} <span style="color:var(--dim)">/ ${g.total.toFixed(2)}</span></div>`,
      )
      .join("")}
  </div>
  <p class="note">Read from WorkBuddy's own meter, the same numbers the plans-usage page shows. Zero-credit models do not touch this balance.</p>
</div>`
    : "";

  const accountsBlock = live.length
    ? `<div class="card" style="padding:16px 6px">
  <table>
    <thead><tr><th>Account</th><th>State</th><th>Credits left</th><th>Models out</th><th>Back at</th></tr></thead>
    <tbody>${live
      .map((a) => {
        const state = a.needsLogin
          ? '<span class="pill bad">needs sign-in</span>'
          : a.cooling
            ? `<span class="pill warn">resting ${a.cooldownSeconds}s</span>`
            : a.creditUntil
              ? '<span class="pill warn">credits empty</span>'
              : '<span class="pill ok">ready</span>';
        const out = a.out.length
          ? a.out
              .map(
                (x) =>
                  `<span class="mono">${esc(x.model)}</span>${
                    x.credit ? ' <span class="tag">paid only</span>' : x.blocked ? ' <span class="tag">plan</span>' : ""
                  }`,
              )
              .join("<br>")
          : '<span style="color:var(--dim)">none</span>';
        const c = creditInfo(a);
        const creditCell = c
          ? `<span class="mono">${c.remain.toFixed(2)}</span> <span style="color:var(--dim)">/ ${c.total.toFixed(2)}</span>${
              c.plan ? `<div class="note" style="margin:2px 0 0">${esc(c.plan)}</div>` : ""
            }`
          : '<span style="color:var(--dim)">—</span>';
        return `<tr>
        <td><div style="font-weight:600">${esc(a.label)}${a.primary ? ' <span class="tag primary">primary</span>' : ""}</div></td>
        <td>${state}</td>
        <td class="mono">${creditCell}</td>
        <td>${out}</td>
        <td class="mono">${a.resetAt ? fmtWhen(a.resetAt) : "—"}</td>
      </tr>`;
      })
      .join("")}</tbody>
  </table>
</div>`
    : '<div class="empty">No account yet. Use “Sign in” to add one.</div>';

  const rows = models
    .map((m) => {
      const chain = fallbackChain(m.id).slice(1);
      return `<tr>
      <td class="mono"><span class="copy" onclick="cp(this)">${esc(m.id)}</span>${
        isFreeModel(m.id) ? ' <span class="tag free">0 credit</span>' : ""
      }</td>
      <td>${healthCell(m.id, live.length)}</td>
      <td class="mono">${chain.length ? chain.map((t) => `${esc(t)}${isFreeModel(t) ? ' <span class="tag free">0</span>' : ""}`).join("<br>") : '<span style="color:var(--dim)">—</span>'}</td>
    </tr>`;
    })
    .join("");

  const body = `
<h1>Capacity</h1>
<p class="sub">WorkBuddy meters capacity per account and per model. This page shows what is left where, so a request lands on an account that can still answer it.</p>

<h2>Credits</h2>
${creditCard}

<h2>Accounts</h2>
${accountsBlock}

<h2>Models</h2>
<div class="card" style="padding:16px 6px">
  <table>
    <thead><tr><th>Model</th><th>Availability</th><th>Tried next when it is out</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</div>
<p class="note">A model marked “out” still appears in the list; the proxy just does not send a request there until its allowance returns. When a model is out on every account, its free/paid twin from the plan is tried, and after that the plan's other zero-credit models, because each of them draws on a separate allowance. The credit figure is read from WorkBuddy's own meter — the same one behind the plans-usage page.</p>

<script>
function cp(el){navigator.clipboard.writeText(el.textContent.trim());el.style.outline='2px solid var(--ok)';setTimeout(()=>el.style.outline='',700)}
</script>`;

  return shell("Capacity", "/capacity", body);
}

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

export function renderAccounts({ base }) {
  const s = summary();
  const order = orderedAccounts({ includeCooling: true });
  const orderIds = order.map((a) => a.id);

  const rows = s
    .map((a) => {
      const state = a.disabled
        ? '<span class="pill dim">disabled</span>'
        : a.needsLogin
          ? '<span class="pill bad">needs sign-in</span>'
          : a.cooling
            ? `<span class="pill warn">resting ${a.cooldownSeconds}s</span>`
            : '<span class="pill ok">ready</span>';

      const position = a.disabled ? "—" : orderIds.indexOf(a.id) + 1;

      const outList = a.out.length
        ? `<div class="note" style="margin:6px 0 0">out: ${a.out
            .slice(0, 4)
            .map((x) => `<span class="mono">${esc(x.model)}</span>`)
            .join(", ")}${a.out.length > 4 ? ` +${a.out.length - 4}` : ""}</div>`
        : "";

      return `<tr>
      <td style="width:34px">${a.primary ? '<span class="tag primary">primary</span>' : `<span style="color:var(--dim)">${position || ""}</span>`}</td>
      <td>
        <div style="font-weight:600">${esc(a.label)}</div>
        <div class="mono" style="color:var(--dim)">${esc(a.uid || "—")}</div>
      </td>
      <td>${state}${a.lastError ? `<div class="note" style="margin:5px 0 0;max-width:280px">${esc(a.lastError.slice(0, 120))}</div>` : ""}${outList}</td>
      <td class="mono">${fmtLeft(a.expires)}</td>
      <td class="mono">${a.requests || 0}</td>
      <td>
        <div class="bar">
          ${a.primary ? "" : `<button class="sm ghost" onclick="act('/accounts/primary',{id:'${a.id}'})">Make primary</button>`}
          ${a.cooling || a.needsLogin || a.out.length ? `<button class="sm ghost" onclick="act('/accounts/reset-cooldown',{id:'${a.id}',clearQuota:true})">Reset</button>` : ""}
          <button class="sm ghost" onclick="act('/accounts/toggle',{id:'${a.id}',disabled:${!a.disabled}})">${a.disabled ? "Enable" : "Disable"}</button>
          <button class="sm danger" onclick="if(confirm('Remove this account?'))act('/accounts/remove',{id:'${a.id}'})">Remove</button>
        </div>
      </td>
    </tr>`;
    })
    .join("");

  const body = `
<h1>Accounts</h1>
<p class="sub">Requests go to the primary account first. If it fails, the next account in the list takes the request — never round-robin.</p>

<div class="bar" style="margin-bottom:20px">
  <a class="btn" href="/login">Add account</a>
  <span class="note" style="margin:0">Signing in the same account again just refreshes its tokens.</span>
</div>

<div class="card" style="padding:16px 6px">
${
  s.length
    ? `<table>
  <thead><tr><th></th><th>Account</th><th>State</th><th>Token life</th><th>Requests</th><th></th></tr></thead>
  <tbody>${rows}</tbody>
</table>`
    : '<div class="empty">No account yet. Use “Add account” to sign in with a browser.</div>'
}
</div>

<h2>How the order is chosen</h2>
<div class="card">
  <div class="kv">
    <div class="k">Step 1</div><div>the <strong>primary</strong> account</div>
    <div class="k">Step 2</div><div>the remaining accounts, oldest first</div>
    <div class="k">Skip first</div><div>an account whose allowance for the requested model is already spent goes behind the others, not out of the pool</div>
    <div class="k">On failure</div><div>a spent model is recorded for that model only; a dead token or a dead server rests the whole account</div>
    <div class="k">Never</div><div>round-robin, load balancing, or random choice</div>
  </div>
</div>

<h2>Protecting the allowance</h2>
<div class="card">
  <div class="kv">
    <div class="k">Per model</div><div>every answer reports its own remaining share; a spent model is skipped until its reset time</div>
    <div class="k">Stand-in model</div><div>when a model is out everywhere, its free or paid twin is used, since it draws on a separate allowance</div>
    <div class="k">Pacing</div><div>up to four requests per account at a time, with a small gap between them</div>
    <div class="k">Brief wait</div><div>if capacity returns within fifteen seconds, the request waits instead of failing</div>
    <div class="k">Ledger</div><div><a href="/capacity">Capacity</a> shows what is out where and when it returns</div>
  </div>
</div>

<h2>Token store</h2>
<div class="card">
  <div class="kv">
    <div class="k">File</div><div><code>${esc(storeFile)}</code></div>
    <div class="k">Permissions</div><div>readable by your user only</div>
    <div class="k">Renewal</div><div>automatic, before the access token ends</div>
  </div>
</div>

<script>
async function act(path, body){
  const r = await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(r.ok) location.reload(); else alert('Failed: '+r.status);
}
setTimeout(()=>location.reload(),30000);
</script>`;

  return shell("Accounts", "/accounts", body);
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
  <pre>${esc(url)}</pre>
</div>

<div class="card" id="st">
  <div class="bar"><span class="spin"></span><span id="msg">Waiting for you to finish signing in…</span></div>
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

  return shell("Sign in", "/login", body);
}

export function renderLoggedOut({ base }) {
  const body = `
<h1>Signed out</h1>
<p class="sub">Nothing was removed: accounts are managed one by one on the accounts page.</p>
<div class="bar"><a class="btn" href="/accounts">Manage accounts</a><a class="btn ghost" href="/login">Sign in again</a></div>`;
  return shell("Signed out", "/accounts", body);
}

// ---------------------------------------------------------------------------
// setup docs
// ---------------------------------------------------------------------------

export function renderDocs({ base }) {
  const key = apiKey();
  const body = `
<h1>Setup</h1>
<p class="sub">Point any OpenAI-compatible client at this proxy.</p>

<div class="card">
  <div class="kv">
    <div class="k">Base URL</div><div><code>${esc(base)}/v1</code></div>
    <div class="k">API key</div><div><code>${esc(key)}</code></div>
    <div class="k">Model</div><div><code>deepseek-v4.1-flash</code></div>
  </div>
</div>

<h2>ZCode custom provider</h2>
<div class="card">
  <div class="kv">
    <div class="k">Provider type</div><div>OpenAI compatible</div>
    <div class="k">Base URL</div><div><code>${esc(base)}/v1</code></div>
    <div class="k">API key</div><div><code>${esc(key)}</code></div>
    <div class="k">Model id</div><div><code>deepseek-v4.1-flash</code></div>
    <div class="k">Auth header</div><div><code>Authorization: Bearer ${esc(key)}</code></div>
  </div>
  <p class="note">Any key works for a local client on this machine. Use the exact key above if the client runs elsewhere and reaches this machine over the network.</p>
</div>

<h2>Open WebUI</h2>
<div class="card">
  <div class="kv">
    <div class="k">URL</div><div><code>${esc(base)}/v1</code></div>
    <div class="k">Key</div><div><code>${esc(key)}</code></div>
  </div>
</div>

<h2>Environment variables</h2>
<pre>OPENAI_BASE_URL=${esc(base)}/v1
OPENAI_API_KEY=${esc(key)}</pre>

<h2>Endpoints</h2>
<div class="card">
  <table>
    <thead><tr><th>Path</th><th>What</th></tr></thead>
    <tbody>
      <tr><td class="mono">GET /v1/models</td><td>OpenAI-style model list</td></tr>
      <tr><td class="mono">POST /v1/chat/completions</td><td>chat, streamed or whole</td></tr>
      <tr><td class="mono">GET /v1/key</td><td>the proxy API key</td></tr>
      <tr><td class="mono">GET /health</td><td>health and account count</td></tr>
      <tr><td class="mono">GET /capacity</td><td>which model still has room on which account</td></tr>
      <tr><td class="mono">GET /capacity.json</td><td>the same as JSON, for scripts</td></tr>
    </tbody>
  </table>
</div>

<h2>How capacity is used</h2>
<div class="card">
  <div class="kv">
    <div class="k">Per model</div><div>every account has its own allowance for every model, so one model running out does not rest the account</div>
    <div class="k">Order</div><div>an account with room is tried first; one whose allowance for that model is spent goes last, never out of the pool</div>
    <div class="k">Stand-in model</div><div>when a model is out everywhere, its free/paid twin from the plan is tried next, then the plan's other zero-credit models</div>
    <div class="k">Pacing</div><div>at most four requests in flight per account, spaced slightly, so a burst does not trip the meter</div>
    <div class="k">Brief wait</div><div>if the allowance returns within fifteen seconds, the request waits rather than failing</div>
    <div class="k">Answer header</div><div><code>X-WorkBuddy-Model</code> names the model that answered when it differs from the one requested</div>
  </div>
  <p class="note">Two environment variables tune this: <code>WB_TWIN=0</code> turns the stand-in model off, and <code>WB_WAIT_MAX</code> sets the wait budget in milliseconds.</p>
</div>

<h2>Run in the background</h2>
<pre>systemctl --user enable --now workbuddy-proxy</pre>
<p class="note">The unit file ships in the project folder; copy it to <code>~/.config/systemd/user/</code> first.</p>`;

  return shell("Setup", "/docs", body);
}
