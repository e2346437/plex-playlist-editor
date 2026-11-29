// The main screen: playlist rail, the open playlist as a wall of song cards, and the music library to drag from.
// Server-rendered shell; a small script talks to the JSON routes in src/library.ts and the playlist routes in server.ts.
// Design source: docs/mockups/main-interface.html (approved by Eric, 2026-11-28).

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
// JSON placed inside a <script> must not be able to close the tag.
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export type MainPagePlaylist = { id: string; title: string; smart?: boolean; art?: string };
export function renderMainPage(options: { csrf: string; profileId: string; playlists: MainPagePlaylist[] }): string {
  return `<!doctype html><html lang="en" data-mode="dark"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Playlists</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700;12..96,800&family=Atkinson+Hyperlegible:wght@400;700&display=swap">
<style>${CSS}</style>
<script>try{var m=localStorage.getItem("pl-mode");if(m==="light")document.documentElement.dataset.mode="light"}catch(e){}</script>
</head><body>
<header class="top">
  <div class="brand"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3" fill="currentColor"/><circle cx="17" cy="16" r="3" fill="currentColor"/></svg>Playlists</div>
  <button class="icon-btn" id="mode" type="button" aria-label="Switch to light mode"></button>
  <a class="who" id="who" href="/profiles" aria-haspopup="dialog"><span class="avatar" id="whoAv" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg></span><span><span id="whoName">Profile</span><small>Switch profile</small></span></a>
</header>
<div class="app">
  <nav class="zone rail" aria-labelledby="railH">
    <h2 class="eyebrow" id="railH">Your playlists</h2>
    <form class="newform" id="newForm" hidden>
      <label class="sr" for="newTitle">New playlist name</label>
      <input class="field" id="newTitle" placeholder="Name it" maxlength="80" autocomplete="off">
      <button class="btn primary">Create</button>
    </form>
    <button class="btn primary" id="newBtn" type="button" style="width:100%;margin-bottom:12px"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>New playlist</button>
    <ul class="plist" id="plist">${options.playlists.map((p) => `<li><a href="#" data-l="${escapeHtml(p.id)}">${escapeHtml(p.title)}</a></li>`).join("")}</ul>
    <p class="hint" id="listHint"></p>
  </nav>
  <main class="zone main" id="main"></main>
  <aside class="zone lib" id="lib" aria-labelledby="libH"></aside>
</div>
<div id="live" class="sr" aria-live="polite"></div>
<div id="toastHost"></div>
<div id="sheetHost"></div>
<script>const csrf=${scriptJson(options.csrf)};const profileId=${scriptJson(options.profileId)};const initialPlaylists=${scriptJson(options.playlists)};
${CLIENT}</script>
</body></html>`;
}

const CSS = String.raw`
/* Layout: wide = playlist rail | playlist as a wall of song cards | music library to drag from. Copied from docs/mockups/main-interface.html.
   Phone = one screen at a time, with a Playlist / Add songs switch inside a playlist.
   Dark is the default; the sun/moon button switches to light and is remembered. */
:root {
  --bg: #0f1311; --surface: #171c19; --raise: #1f2622; --sunk: #0b0e0c; --line: #2a332e;
  --fg: #e8ede9; --muted: #96a39b; --accent: #74c9a8; --accent-fg: #0b1d16; --accent-soft: #1d3329;
  --danger: #f08a80; --danger-soft: #3a2220; --focus: #74c9a8; --shadow: rgb(0 0 0 / .45);
  --display: "Bricolage Grotesque", "Segoe UI", system-ui, sans-serif;
  --body: "Atkinson Hyperlegible", system-ui, -apple-system, "Segoe UI", sans-serif;
  --r: 12px; --hdr: 62px; color-scheme: dark;
}
:root[data-mode="light"] {
  --bg: #f3f5f2; --surface: #ffffff; --raise: #ffffff; --sunk: #e7eae5; --line: #d8ddd6;
  --fg: #1b221e; --muted: #5a655e; --accent: #2a6b55; --accent-fg: #ffffff; --accent-soft: #d9ebe2;
  --danger: #a8322b; --danger-soft: #f7e1de; --focus: #2a6b55; --shadow: rgb(20 30 25 / .18); color-scheme: light;
}
* { box-sizing: border-box }
[hidden] { display: none !important }
html, body { background: var(--bg) }
body { color: var(--fg); font: 16px/1.45 var(--body); margin: 0 }
button, input { font: inherit; color: inherit }
button { cursor: pointer }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 8px }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap }
h1, h2, h3 { font-family: var(--display); letter-spacing: -0.015em; text-wrap: balance; margin: 0 }

body::before { content: ""; position: fixed; inset: 0 0 auto; height: env(safe-area-inset-top, 0px); z-index: 10; background: var(--surface) }
header.top { position: sticky; top: env(safe-area-inset-top, 0px); z-index: 8; background: var(--surface); border-bottom: 1px solid var(--line); height: var(--hdr);
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); display: flex; align-items: center; gap: 8px }
.brand { font: 800 1.25rem/1 var(--display); display: flex; align-items: center; gap: 8px; margin-right: auto }
.brand svg { color: var(--accent) }
.tag { font: 700 .68rem/1 var(--body); text-transform: uppercase; letter-spacing: .08em; color: var(--muted); border: 1px solid var(--line); border-radius: 6px; padding: 4px 6px }
.who { display: flex; align-items: center; gap: 8px; background: var(--raise); border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px 4px 4px; min-height: 42px }
.who small { color: var(--muted); font-size: .78rem; display: block; line-height: 1; white-space: nowrap }
@media (max-width: 520px) { .who small { display: none } .who { padding-right: 10px } .brand .tag { display: none } }
.avatar { width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center; font-weight: 700; color: #fff; flex: none }

.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; padding: 0 16px; border-radius: var(--r); border: 1px solid var(--line); background: var(--raise); font-weight: 700 }
.btn.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent) }
.btn.danger { background: var(--danger); color: var(--bg); border-color: var(--danger) }
.btn.ghost { background: transparent; border-color: transparent }
.icon-btn { width: 44px; height: 44px; display: grid; place-items: center; border-radius: var(--r); border: 0; background: transparent; color: var(--muted); flex: none }
.icon-btn:hover { background: var(--raise); color: var(--fg) }
input.field { min-height: 44px; padding: 0 12px; border: 1px solid var(--line); border-radius: var(--r); background: var(--sunk); width: 100% }
input.field::placeholder { color: var(--muted) }
.hint { color: var(--muted); font-size: .9rem; margin: 0 }
.eyebrow { font: 700 .74rem/1 var(--body); text-transform: uppercase; letter-spacing: .08em; color: var(--muted); margin: 4px 0 12px }

/* three zones */
.app { display: grid; grid-template-columns: minmax(0, 1fr) }
.zone { min-width: 0; padding-block: 16px 100px; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)) }
@media (max-width: 899px) {
  body.viewing .rail { display: none }
  body:not(.viewing) .main, body:not(.viewing) .lib { display: none }
  body.viewing[data-tab="playlist"] .lib { display: none }
  body.viewing[data-tab="library"] .main { display: none }
}
@media (min-width: 900px) {
  .app { grid-template-columns: 250px minmax(0, 1fr) 340px }
  .rail, .lib { position: sticky; top: calc(var(--hdr) + env(safe-area-inset-top, 0px)); height: calc(100vh - var(--hdr) - env(safe-area-inset-top, 0px)); overflow-y: auto; padding-bottom: 24px }
  .rail { border-right: 1px solid var(--line); background: var(--surface) }
  .lib { border-left: 1px solid var(--line); background: var(--surface); padding-left: 16px }
  .main { padding-left: 28px; padding-right: 28px }
  .back, .tabs { display: none !important }
}
@media (min-width: 1400px) { .app { grid-template-columns: 270px minmax(0, 1fr) 400px } }

/* rail */
.newform { display: flex; gap: 8px; margin-bottom: 12px }
.plist { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px }
.plist button { width: 100%; display: flex; align-items: center; gap: 12px; text-align: left; padding: 8px; border: 0; border-radius: var(--r); background: transparent }
.plist button:hover { background: var(--raise) }
.plist button[aria-current="true"] { background: var(--accent-soft) }
.plist .name { font-weight: 700; display: block; overflow-wrap: anywhere }
.plist .meta { color: var(--muted); font-size: .86rem; font-variant-numeric: tabular-nums }
.mosaic { width: 48px; height: 48px; border-radius: 8px; flex: none; display: grid; grid-template-columns: 1fr 1fr; overflow: hidden; background: var(--raise) }
.mosaic i { display: block }

/* album art: generated from the album name so each album looks distinct */
.art { position: relative; aspect-ratio: 1; width: 100%; border-radius: 10px; overflow: hidden; display: grid; place-items: end start; max-width: 100% }
.art .ini { font: 800 1.2rem/1 var(--display); color: rgb(255 255 255 / .92); padding: 8px 10px; text-shadow: 0 1px 6px rgb(0 0 0 / .35); letter-spacing: -0.02em }

/* playlist header */
.back { margin: -4px 0 8px -8px; color: var(--accent) }
.tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; background: var(--sunk); border: 1px solid var(--line); border-radius: var(--r); padding: 4px; margin-bottom: 16px }
.tabs button { min-height: 40px; border: 0; border-radius: 9px; background: transparent; font-weight: 700; color: var(--muted) }
.tabs button[aria-selected="true"] { background: var(--raise); color: var(--fg); box-shadow: 0 1px 4px var(--shadow) }
.ehead { display: flex; gap: 18px; align-items: flex-end; flex-wrap: wrap; margin-bottom: 18px }
.ehead .mosaic { width: 112px; height: 112px; border-radius: 14px; box-shadow: 0 12px 30px var(--shadow) }
.ehead .titles { flex: 1; min-width: 0 }
.ehead h1 { font-size: clamp(1.7rem, 4.5vw, 2.6rem); line-height: 1.05; overflow-wrap: anywhere; font-weight: 800 }
.ehead .meta { color: var(--muted); font-variant-numeric: tabular-nums; margin-top: 6px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap }
.saved { font-size: .8rem; padding: 3px 9px; border-radius: 999px; background: var(--accent-soft); color: var(--fg) }
.saved.busy { background: var(--raise); color: var(--muted) }
.banner { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; background: var(--danger-soft); border: 1px solid var(--danger); border-radius: var(--r); padding: 10px 12px; margin-bottom: 14px }
.banner p { margin: 0; flex: 1; min-width: 12em }

/* song cards */
.cards { list-style: none; margin: 0; padding: 0; display: grid; gap: 16px 14px; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); position: relative }
@media (max-width: 520px) { .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 10px } }
.card { position: relative; background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 8px 8px 10px; display: grid; gap: 8px; cursor: grab; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; transition: transform .12s, box-shadow .12s, opacity .12s; min-width: 0 }
.card:hover { box-shadow: 0 8px 22px var(--shadow); transform: translateY(-2px) }
.card .t { min-width: 0; padding: 0 2px }
.card .t b, .card .t span { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
.card .t b { font-size: .95rem }
.card .t span { color: var(--muted); font-size: .82rem }
.card .pos { position: absolute; top: 14px; left: 14px; min-width: 26px; height: 26px; padding: 0 7px; border-radius: 999px; background: rgb(0 0 0 / .55); color: #fff; font: 700 .8rem/26px var(--body); text-align: center; font-variant-numeric: tabular-nums }
.card .dur { position: absolute; top: 14px; right: 14px; border-radius: 999px; background: rgb(0 0 0 / .55); color: #fff; font-size: .74rem; padding: 3px 8px; font-variant-numeric: tabular-nums }
.card .more { position: absolute; right: 6px; bottom: 4px; width: 36px; height: 36px }
.card.has-more .t { padding-right: 34px }
.card.lifted { opacity: .3 }
.card.grabbed { outline: 3px dashed var(--accent); outline-offset: 2px }
.card.flash { animation: flash 1.4s ease-out }
@keyframes flash { 0% { box-shadow: 0 0 0 4px var(--accent) } 100% { box-shadow: 0 0 0 0 transparent } }
.dragghost { position: fixed; z-index: 50; pointer-events: none; width: 150px; transform: rotate(-3deg) scale(1.04); box-shadow: 0 20px 40px var(--shadow); opacity: .96 }
.dropbar { position: fixed; z-index: 40; width: 4px; border-radius: 4px; background: var(--accent); pointer-events: none; box-shadow: 0 0 0 3px var(--accent-soft) }
body.dragging, body.dragging * { cursor: grabbing !important }
body.dragging .cards-wrap { outline: 2px dashed var(--accent); outline-offset: 8px; border-radius: 16px }
.endzone { margin-top: 16px; border: 2px dashed var(--line); border-radius: 14px; padding: 18px; text-align: center; color: var(--muted) }
body.dragging .endzone { border-color: var(--accent); color: var(--fg); background: var(--accent-soft) }
.endzone b { display: block; color: var(--fg); font-size: 1.05rem; margin-bottom: 2px }

/* library */
.lib h2 { font-size: 1.2rem; margin-bottom: 4px }
.lib .search { position: relative; margin: 10px 0 14px }
.lib .search svg { position: absolute; left: 12px; top: 50%; translate: 0 -50%; color: var(--muted) }
.lib .search input { padding-left: 40px }
.albums { list-style: none; margin: 0; padding: 0; display: grid; gap: 14px 12px; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)) }
@media (max-width: 520px) { .albums { grid-template-columns: repeat(2, minmax(0, 1fr)) } }
.albums button { width: 100%; border: 0; background: transparent; text-align: left; padding: 0; display: grid; gap: 6px; border-radius: 10px }
.albums button:hover .art { box-shadow: 0 8px 20px var(--shadow) }
.albums b, .albums span { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
.albums b { font-size: .92rem } .albums span { color: var(--muted); font-size: .82rem }
.albhead { display: flex; align-items: center; gap: 12px; margin-bottom: 12px }
.albhead .art { width: 64px; flex: none }
.albhead div { min-width: 0 }
.lib .cards { grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)) }
@media (max-width: 520px) { .lib .cards { grid-template-columns: repeat(2, minmax(0, 1fr)) } }
.card .add { position: absolute; right: 12px; top: calc(100% - 88px); width: 40px; height: 40px; border-radius: 50%; border: 0; background: var(--accent); color: var(--accent-fg); display: grid; place-items: center; box-shadow: 0 4px 12px var(--shadow) }
.card .inlist { position: absolute; top: 14px; left: 14px; font-size: .72rem; font-weight: 700; background: var(--accent); color: var(--accent-fg); border-radius: 999px; padding: 3px 8px }

.menu { position: absolute; right: 4px; bottom: 42px; z-index: 6; background: var(--raise); border: 1px solid var(--line); border-radius: var(--r); box-shadow: 0 12px 30px var(--shadow); padding: 4px; min-width: 190px; display: grid }
.menu button { text-align: left; border: 0; background: transparent; padding: 10px 12px; border-radius: 8px; min-height: 44px }
.menu button:hover { background: var(--sunk) }
.menu .rm { color: var(--danger) }
.menu hr { border: 0; border-top: 1px solid var(--line); margin: 4px 0; width: 100% }

.emptybox { border: 2px dashed var(--line); border-radius: 16px; padding: 40px 20px; text-align: center; color: var(--muted) }
.emptybox b { color: var(--fg); display: block; font-size: 1.15rem; margin-bottom: 4px }
body.dragging .emptybox { border-color: var(--accent); background: var(--accent-soft) }

.toast { position: fixed; left: 50%; translate: -50% 0; bottom: calc(20px + env(safe-area-inset-bottom, 0px)); z-index: 60; background: var(--fg); color: var(--bg); border-radius: 12px; padding: 8px 8px 8px 16px; display: flex; gap: 12px; align-items: center; max-width: calc(100vw - 32px); box-shadow: 0 10px 30px var(--shadow) }
.toast button { background: transparent; border: 0; color: var(--bg); font-weight: 700; text-decoration: underline; min-height: 40px; padding: 0 10px }

.sheet-back { position: fixed; inset: 0; background: rgb(0 0 0 / .5); z-index: 70; display: grid; place-items: end center }
@media (min-width: 600px) { .sheet-back { place-items: center } }
.sheet { background: var(--surface); border: 1px solid var(--line); width: min(440px, 100%); border-radius: 18px 18px 0 0; padding: 20px 20px calc(20px + env(safe-area-inset-bottom, 0px)) }
@media (min-width: 600px) { .sheet { border-radius: 18px } }
.sheet h2 { font-size: 1.35rem; margin-bottom: 4px }
.sheet p { margin: 0 0 14px; color: var(--muted) }
.profiles { list-style: none; margin: 0 0 8px; padding: 0; display: grid; gap: 4px }
.profiles > li > button { width: 100%; display: flex; align-items: center; gap: 12px; border: 0; background: transparent; padding: 8px; border-radius: var(--r); text-align: left; min-height: 52px }
.profiles > li > button:hover { background: var(--raise) }
.profiles .cur { margin-left: auto; color: var(--accent); font-weight: 700; font-size: .86rem }
.profiles .lock { margin-left: auto; color: var(--muted); font-size: .86rem }
.pinrow { display: flex; gap: 8px; padding: 4px 8px 10px 52px; flex-wrap: wrap }
.pinrow input { width: 8em; letter-spacing: .4em; text-align: center }
.card img { -webkit-user-drag: none; user-select: none }
.card .grip { position: absolute; top: 14px; left: 48px; width: 32px; height: 26px; border-radius: 999px; background: rgb(0 0 0 / .55); color: #fff; display: grid; place-items: center; cursor: grab; touch-action: none }
.card .grip svg { transform: rotate(90deg) }
.card .grip:active { cursor: grabbing }
.selwrap { display: flex; align-items: center }
.selbar { position: sticky; top: 0; z-index: 5; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 12px; padding: 10px 12px; background: var(--raise); border: 1px solid var(--accent); border-radius: var(--r); box-shadow: 0 8px 22px var(--shadow) }
.selbar #selCount { flex: 1 1 140px; font-weight: 700 }
.selbar .btn[disabled] { opacity: .45 }
.cards.selecting .card { cursor: pointer }
.cards.selecting .more { display: none }
.cards.selecting .card.has-more .t { padding-right: 2px }
.card .chk { position: absolute; top: 14px; left: 14px; width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center; background: rgb(0 0 0 / .55); border: 2px solid #fff; color: transparent }
.card.sel { outline: 3px solid var(--accent); outline-offset: 1px; background: var(--accent-soft) }
.card.sel .chk { background: var(--accent); border-color: var(--accent); color: var(--accent-fg) }
.modes { display: flex; gap: 6px; margin: 10px 0 14px }
.modes button { flex: 1; min-height: 40px; border: 1px solid var(--line); background: var(--surface); color: var(--muted); border-radius: 999px; font-weight: 700 }
.modes button[aria-pressed=true] { background: var(--accent-soft); color: var(--accent); border-color: var(--accent) }
.sheet .err { color: var(--danger); font-size: .9rem; margin: 8px 0 }
.pinrow .err { width: 100%; color: var(--danger); font-size: .9rem; margin: 0 }
.sheet .foot { display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; border-top: 1px solid var(--line); padding-top: 12px }

.notes { margin: 40px 0 0; border: 1px solid var(--line); border-radius: 14px; background: var(--surface); padding: 4px 16px }
.notes summary { cursor: pointer; font-weight: 700; padding: 12px 0; min-height: 44px }
.notes ul { padding-left: 1.2em; margin: 0 0 12px; max-width: 65ch }
.notes li { margin-bottom: 6px }
.notes label { display: flex; gap: 8px; align-items: center; margin: 8px 0 14px }
@media (prefers-reduced-motion: reduce) { .card, .card.flash { animation: none; transition: none } .card:hover { transform: none } }

/* app additions */
a.who { text-decoration: none; color: var(--fg) }
.who .avatar { background: var(--accent-soft); color: var(--accent) }
.art img, .mosaic img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block }
.mosaic i { position: relative; overflow: hidden }
.mosaic.cover { position: relative; display: block }
.card[data-i="pending"] { opacity: .6 }
body.saving .card { cursor: progress }
`;

// Browser code. Written without template literals so it can live in a String.raw block.
const CLIENT = String.raw`
(function(){
"use strict";
var $=function(s){return document.querySelector(s)};
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function mmss(ms){var s=Math.round((ms||0)/1000);return Math.floor(s/60)+":"+String(s%60).padStart(2,"0")}
function totalText(items){var m=Math.round(items.reduce(function(a,t){return a+(t.durationMs||0)},0)/60000);return m<60?m+" min":Math.floor(m/60)+" hr "+(m%60)+" min"}
function count(n){return n+(n===1?" song":" songs")}
function say(msg){$("#live").textContent="";setTimeout(function(){$("#live").textContent=msg},30)}
var wide=function(){return matchMedia("(min-width: 900px)").matches};

// ---- light / dark: dark unless this device chose light ----
var SUN='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4.5"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
var MOON='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
function applyMode(){var dark=document.documentElement.dataset.mode!=="light";var b=$("#mode");b.innerHTML=dark?SUN:MOON;b.setAttribute("aria-label",dark?"Switch to light mode":"Switch to dark mode")}
$("#mode").onclick=function(){var next=document.documentElement.dataset.mode==="light"?"dark":"light";document.documentElement.dataset.mode=next;try{localStorage.setItem("pl-mode",next)}catch(e){}applyMode()};
applyMode();

// ---- profile: show who is signed in; switch without leaving the page (the link to /profiles is the no-script fallback) ----
var profiles=null;
function loadProfiles(){return fetch("/profiles?format=json").then(function(r){return r.ok?r.json():[]}).then(function(list){profiles=Array.isArray(list)?list:[];var me=profiles.find(function(p){return String(p.id)===String(profileId)});if(me){$("#whoName").textContent=me.title;$("#whoAv").textContent=me.title.charAt(0).toUpperCase()}return profiles},function(){profiles=[];return profiles})}
loadProfiles();
$("#who").onclick=function(e){e.preventDefault();(profiles?Promise.resolve(profiles):loadProfiles()).then(openProfiles)};
function openProfiles(list){
  if(!list.length){location.href="/profiles";return}
  $("#sheetHost").innerHTML='<div class="sheet-back" id="sb"><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sh"><h2 id="sh">Who\'s listening?</h2><p>Each profile only sees its own playlists.</p><ul class="profiles">'+
    list.map(function(p){var cur=String(p.id)===String(profileId);return '<li><button type="button" data-p="'+esc(p.id)+'"><span class="avatar" style="background:var(--accent-soft);color:var(--accent)">'+esc(p.title.charAt(0).toUpperCase())+'</span><b>'+esc(p.title)+'</b>'+(cur?'<span class="cur">Current</span>':p.hasPin?'<span class="lock">PIN</span>':"")+'</button><div class="pinrow" id="pin-'+esc(p.id)+'" hidden></div></li>'}).join("")+
    '</ul><div class="foot" style="justify-content:flex-end"><button class="btn" type="button" id="closeSheet">Close</button></div></div></div>';
  var close=function(){$("#sheetHost").innerHTML="";$("#who").focus()};
  $("#closeSheet").onclick=close;$("#sb").onclick=function(e){if(e.target.id==="sb")close()};$("#sb").onkeydown=function(e){if(e.key==="Escape")close()};
  document.querySelectorAll("[data-p]").forEach(function(b){b.onclick=function(){
    var p=list.find(function(x){return String(x.id)===b.dataset.p});if(String(p.id)===String(profileId))return close();
    if(!p.hasPin){switchTo(p,"",null);return}
    var row=document.getElementById("pin-"+p.id);row.hidden=false;
    row.innerHTML='<label class="sr" for="pinIn">PIN for '+esc(p.title)+'</label><input class="field" id="pinIn" type="password" inputmode="numeric" maxlength="8" autocomplete="off" placeholder="PIN"><button class="btn primary" type="button" id="pinGo">Switch</button><p class="err" id="pinErr" role="alert"></p>';
    $("#pinIn").focus();
    $("#pinGo").onclick=function(){var v=$("#pinIn").value;if(!v){$("#pinErr").textContent="Enter the Plex PIN for "+p.title+".";return}switchTo(p,v,$("#pinErr"))};
    $("#pinIn").onkeydown=function(e){if(e.key==="Enter")$("#pinGo").click()};
  }});
  document.querySelector("[data-p]").focus();
}
function switchTo(p,pin,errEl){
  fetch("/profiles/select",{method:"POST",redirect:"manual",headers:{"content-type":"application/json","x-csrf-token":csrf},body:JSON.stringify(pin?{userId:String(p.id),pin:pin}:{userId:String(p.id)})})
    .then(function(r){if(r.ok||r.type==="opaqueredirect"||r.status===302){location.href="/";return}
      return r.json().catch(function(){return {}}).then(function(d){var msg=(d&&d.error)||"Couldn't switch to "+p.title+". Try again.";if(errEl)errEl.textContent=msg;else{$("#sheetHost").innerHTML="";toast(msg)}})},
      function(){var msg="Couldn't reach the playlist app. Check your connection and try again.";if(errEl)errEl.textContent=msg;else toast(msg)})}

// ---- server calls ----
function api(method,url,body){
  var init={method:method,headers:{"x-csrf-token":csrf}};
  if(body!==undefined){init.headers["content-type"]="application/json";init.body=JSON.stringify(body)}
  return fetch(url,init).then(function(r){
    if(r.status===401){location.href="/auth/start";throw new Error("Sign in again to continue.")}
    return r.text().then(function(text){
      var data=null;try{data=text?JSON.parse(text):null}catch(e){}
      if(!r.ok)throw new Error((data&&data.error)||"Something went wrong talking to Plex. Try again.");
      return data;
    });
  },function(){throw new Error("Couldn't reach the playlist app. Check your connection and try again.")});
}

// ---- state ----
var S={playlists:initialPlaylists.slice(),current:null,items:[],loading:false,busy:false,
  albums:[],albumsTotal:0,albumsLoaded:false,album:null,albumTracks:[],query:"",results:[],albumResults:[],mode:"tracks",sel:{on:false,ids:{},last:null},searching:false,tab:"playlist"};

// ---- artwork: Plex cover when there is one, otherwise a tile made from the album name ----
var PAL=[["#d2603f","#6b2140"],["#3d7fc6","#1b2f63"],["#8a5cc2","#2b1d4f"],["#2f9a74","#0f3b3a"],["#d39a35","#6a3014"],["#c4508b","#401a3d"],["#5b7fc4","#26365e"],["#6e9a35","#1f3b1c"]];
function hash(s){var h=0;for(var i=0;i<s.length;i++)h=(h*31+s.charCodeAt(i))|0;return Math.abs(h)}
function tileStyle(name){var p=PAL[hash(name||"?")%PAL.length];return "background:linear-gradient(150deg,"+p[0]+","+p[1]+")"}
function initials(name){return (name||"?").split(/\s+/).filter(Boolean).map(function(w){return w[0]}).join("").slice(0,3)}
function artHTML(art,album){return '<span class="art" style="'+tileStyle(album)+'" aria-hidden="true"><span class="ini">'+esc(initials(album))+'</span>'+(art?'<img src="'+esc(art)+'" alt="" draggable="false" loading="lazy" onerror="this.remove()">':"")+'</span>'}
function mosaicHTML(items){
  var seen={},arts=[];items.forEach(function(t){var k=t.albumId||t.album;if(!seen[k]&&arts.length<4){seen[k]=1;arts.push(t)}});
  if(!arts.length)return '<span class="mosaic" aria-hidden="true"></span>';
  while(arts.length<4)arts.push(arts[arts.length%Math.max(1,arts.length)]);
  return '<span class="mosaic" aria-hidden="true">'+arts.map(function(t){return '<i style="'+tileStyle(t.album)+'">'+(t.art?'<img src="'+esc(t.art)+'" alt="" draggable="false" loading="lazy" onerror="this.remove()">':"")+'</i>'}).join("")+'</span>';
}

// Plex's own cover for a playlist, through the /art proxy; the gradient tile shows if it is missing or fails to load.
function coverHTML(p){return '<span class="mosaic cover" style="'+tileStyle(p.title)+'" aria-hidden="true"><img src="'+esc(p.art)+'" alt="" draggable="false" loading="lazy" onerror="this.remove()"></span>'}
var toastTimer;
function toast(msg,undo){clearTimeout(toastTimer);
  $("#toastHost").innerHTML='<div class="toast" role="status"><span>'+esc(msg)+'</span>'+(undo?'<button id="undoBtn" type="button">Undo</button>':"")+'</div>';
  if(undo)$("#undoBtn").onclick=function(){$("#toastHost").innerHTML="";undo()};
  toastTimer=setTimeout(function(){$("#toastHost").innerHTML=""},6000)}
function showError(msg){var b=$("#errBox");if(!b){toast(msg);return}b.hidden=false;b.innerHTML='<p><b>That change wasn\'t saved.</b> '+esc(msg)+'</p><button class="btn" id="errOk" type="button">OK</button>';$("#errOk").onclick=function(){b.hidden=true};say(msg)}
function setSaving(on){S.busy=on;document.body.classList.toggle("saving",on);var p=$("#savedPill");if(p){p.textContent=on?"Saving…":"Saved to Plex";p.classList.toggle("busy",on)}}
function guard(){if(S.busy){toast("One moment, still saving the last change.");return false}return true}

// ---- rail ----
function renderRail(){
  $("#plist").innerHTML=S.playlists.map(function(p){var cur=S.current&&S.current.id===p.id;return '<li><button type="button" data-l="'+esc(p.id)+'" aria-current="'+(cur?"true":"false")+'">'+(p.art?coverHTML(p):cur?mosaicHTML(S.items):'<span class="mosaic" style="'+tileStyle(p.title)+'" aria-hidden="true"></span>')+'<span style="min-width:0"><span class="name">'+esc(p.title)+'</span>'+(cur?'<span class="meta">'+count(S.items.length)+' · '+totalText(S.items)+'</span>':"")+'</span></button></li>'}).join("");
  $("#listHint").textContent=S.playlists.length?"":"No playlists yet. Make one with New playlist.";
  document.querySelectorAll("[data-l]").forEach(function(b){b.onclick=function(){openPlaylist(S.playlists.find(function(p){return p.id===b.dataset.l}))}});
}
function openPlaylist(p,tab){
  if(!p)return;S.current=p;S.items=[];S.sel={on:false,ids:{},last:null};S.loading=true;S.tab=tab||"playlist";
  document.body.classList.add("viewing");document.body.dataset.tab=S.tab;renderAll();if(!wide())window.scrollTo(0,0);
  api("GET","/api/playlists/"+encodeURIComponent(p.id)+"/items").then(function(items){if(S.current!==p)return;S.items=items;S.loading=false;renderAll()},
    function(e){if(S.current!==p)return;S.loading=false;renderAll();showError(e.message)});
  if(!S.albumsLoaded)loadAlbums(0);
}
function reloadPlaylists(){return api("GET","/playlists").then(function(list){S.playlists=list.map(function(p){return {id:p.id,title:p.title,smart:p.smart,art:p.art}});renderRail()})}
$("#newBtn").onclick=function(){$("#newForm").hidden=false;$("#newBtn").hidden=true;$("#newTitle").focus()};
$("#newTitle").onkeydown=function(e){if(e.key==="Escape"){$("#newForm").hidden=true;$("#newBtn").hidden=false}};
$("#newForm").onsubmit=function(e){e.preventDefault();var t=$("#newTitle").value.trim();if(!t){$("#newTitle").focus();return}
  var btn=$("#newForm button");btn.disabled=true;
  api("POST","/playlists",{title:t}).then(function(created){
    btn.disabled=false;$("#newTitle").value="";$("#newForm").hidden=true;$("#newBtn").hidden=false;
    var made=Array.isArray(created)&&created[0];return reloadPlaylists().then(function(){
      var p=made&&S.playlists.find(function(x){return x.id===made.id});
      if(!p){toast("Plex made “"+t+"”, but it isn't showing in your list yet. Reload the page in a moment.");return}
      openPlaylist(p,wide()?"playlist":"library");toast("Created "+t)})
  },function(err){btn.disabled=false;toast(err.message)})};

// ---- playlist as cards ----
var DOTS='<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';
var BACK='<button class="btn ghost back" type="button" data-back><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>All playlists</button>';
function tabsHTML(){return '<div class="tabs" role="tablist"><button type="button" role="tab" data-tab="playlist" aria-selected="'+(S.tab==="playlist")+'">Playlist</button><button type="button" role="tab" data-tab="library" aria-selected="'+(S.tab==="library")+'">Add songs</button></div>'}
function bindChrome(root){
  root.querySelectorAll("[data-back]").forEach(function(b){b.onclick=function(){document.body.classList.remove("viewing");S.current=null;renderAll()}});
  root.querySelectorAll("[data-tab]").forEach(function(b){b.onclick=function(){S.tab=b.dataset.tab;document.body.dataset.tab=S.tab;renderMain();renderLib();window.scrollTo(0,0)}});
}
function renderMain(){
  var m=$("#main");
  if(!S.current){m.innerHTML='<div class="emptybox" style="margin-top:24px"><b>Pick a playlist</b>Choose one from your playlists, or make a new one.</div>';return}
  var p=S.current,items=S.items,body;
  if(S.loading)body='<p class="hint">Loading songs from Plex…</p>';
  else if(items.length)body='<ol class="cards'+(S.sel.on?" selecting":"")+'" id="cards" aria-label="Songs in '+esc(p.title)+'">'+items.map(pcardHTML).join("")+'</ol><div class="endzone" id="endzone"><b>Drop a song here to add it to the end</b><span>'+(wide()?"Drag songs from the library on the right, or drag cards here to reorder.":"Hold a card to drag it to a new spot.")+'</span></div>';
  else body='<div class="emptybox" id="endzone"><b>Drop songs here</b>'+(wide()?"Drag songs from the library on the right, or tap + on a song.":"Open Add songs and tap + on a song.")+'</div>';
  m.innerHTML=BACK+tabsHTML()+'<div class="banner" id="errBox" role="alert" hidden></div>'+
    '<div class="ehead">'+mosaicHTML(items)+'<div class="titles"><p class="eyebrow" style="margin:0 0 6px">Playlist</p><h1 id="etitle" tabindex="-1">'+esc(p.title)+'</h1>'+
    '<div class="meta"><span>'+(S.loading?"…":count(items.length)+' · '+totalText(items))+'</span><span class="saved'+(S.busy?" busy":"")+'" id="savedPill">'+(S.busy?"Saving…":"Saved to Plex")+'</span></div></div>'+
    '<div class="selwrap">'+(items.length&&!S.loading&&!S.sel.on?'<button class="btn" type="button" id="selBtn">Select</button>':"")+'</div><div style="position:relative"><button class="icon-btn" type="button" id="plMenuBtn" aria-label="Playlist options" aria-haspopup="menu" aria-expanded="false">'+DOTS+'</button><div id="plMenu"></div></div></div>'+
    (S.sel.on?'<div class="selbar" role="toolbar" aria-label="Selected songs"><span id="selCount" aria-live="polite"></span><button class="btn" type="button" id="selAll">Select all</button><button class="btn" type="button" id="selNone">None</button><button class="btn primary" type="button" id="selCopy">Copy to…</button>'+(p.smart?"":'<button class="btn danger" type="button" id="selDel">Delete</button>')+'<button class="btn" type="button" id="selDone">Done</button></div>':"")+
    '<div class="cards-wrap" id="dropTarget">'+body+'</div>';
  bindChrome(m);$("#plMenuBtn").onclick=togglePlMenu;
  if(S.sel.on)bindSelect(m);
  else m.querySelectorAll("#cards .card").forEach(function(c){c.onpointerdown=pdown;c.onkeydown=cardKey;c.onblur=function(e){if(grab&&!c.contains(e.relatedTarget))dropKey(false)}});
  var sb=$("#selBtn");if(sb)sb.onclick=function(){setSelectMode(true)};
  m.querySelectorAll(".more").forEach(function(b){b.onclick=function(e){e.stopPropagation();cardMenu(b)}});
}
function pcardHTML(t,i){var sm=S.sel.on,on=sm&&S.sel.ids[t.itemId];return '<li class="card has-more'+(on?" sel":"")+'" data-i="'+esc(t.itemId)+'" tabindex="0"'+(sm?' role="checkbox" aria-checked="'+(!!on)+'" aria-label="'+esc(t.title)+' by '+esc(t.artist)+'. Press space to select."':' aria-label="'+(i+1)+'. '+esc(t.title)+' by '+esc(t.artist)+'. Press space to pick up and move."')+'>'+
  artHTML(t.art,t.album)+(!sm&&!(S.current&&S.current.smart)?'<span class="grip" aria-hidden="true" title="Drag to reorder"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.8"/><circle cx="15" cy="6" r="1.8"/><circle cx="9" cy="12" r="1.8"/><circle cx="15" cy="12" r="1.8"/><circle cx="9" cy="18" r="1.8"/><circle cx="15" cy="18" r="1.8"/></svg></span>':"")+(sm?'<span class="chk" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7"/></svg></span>':'<span class="pos">'+(i+1)+'</span>')+'<span class="dur">'+mmss(t.durationMs)+'</span>'+
  '<span class="t"><b>'+esc(t.title)+'</b><span>'+esc(t.artist)+'</span></span>'+
  '<button class="icon-btn more" type="button" aria-label="Options for '+esc(t.title)+'" aria-haspopup="menu" aria-expanded="false" tabindex="-1">'+DOTS+'</button></li>'}

// ---- select mode: tap cards (shift-click for a range), then copy or delete them together ----
function selIds(){return S.items.filter(function(t){return S.sel.ids[t.itemId]}).map(function(t){return t.itemId})}
function paintSel(){var n=selIds().length;
  document.querySelectorAll("#cards .card").forEach(function(c){var on=!!S.sel.ids[c.dataset.i];c.classList.toggle("sel",on);c.setAttribute("aria-checked",String(on))});
  var c=$("#selCount");if(c)c.textContent=n?n+" selected":"Tap songs to select them";
  ["#selCopy","#selDel"].forEach(function(q){var b=$(q);if(b)b.disabled=!n})}
function toggleSel(id,range){var ids=S.sel.ids;
  if(range&&S.sel.last){var a=S.items.findIndex(function(x){return x.itemId===S.sel.last}),b=S.items.findIndex(function(x){return x.itemId===id});
    if(a>=0&&b>=0){for(var i=Math.min(a,b);i<=Math.max(a,b);i++)ids[S.items[i].itemId]=1;S.sel.last=id;paintSel();return}}
  if(ids[id])delete ids[id];else ids[id]=1;S.sel.last=id;paintSel()}
function setSelectMode(on){S.sel={on:on,ids:{},last:null};renderMain();if(on){var f=$("#selDone");f&&f.focus()}else{var b=$("#selBtn");b&&b.focus()}}
function bindSelect(m){
  m.querySelectorAll("#cards .card").forEach(function(c){c.onclick=function(e){toggleSel(c.dataset.i,e.shiftKey)};
    c.onkeydown=function(e){if(e.key===" "||e.key==="Enter"){e.preventDefault();toggleSel(c.dataset.i,e.shiftKey)}}});
  $("#selAll").onclick=function(){S.items.forEach(function(t){S.sel.ids[t.itemId]=1});paintSel()};
  $("#selNone").onclick=function(){S.sel.ids={};S.sel.last=null;paintSel()};
  $("#selDone").onclick=function(){setSelectMode(false)};
  $("#selCopy").onclick=function(){var ids=selIds();if(ids.length)copyUI(ids)};
  var d=$("#selDel");if(d)d.onclick=function(){var ids=selIds();if(ids.length)removeSelectedUI(ids)};
  paintSel()}
function removeSelectedUI(ids){var p=S.current;
  $("#sheetHost").innerHTML='<div class="sheet-back" id="sb"><div class="sheet" role="alertdialog" aria-modal="true" aria-labelledby="rh" aria-describedby="rd"><h2 id="rh">Remove '+count(ids.length)+'?</h2><p id="rd">They come out of “'+esc(p.title)+'”. The songs stay in your library.</p><div class="foot" style="border:0;padding:0;justify-content:flex-end"><button class="btn" type="button" id="rNo">Keep them</button><button class="btn danger" type="button" id="rYes">Remove</button></div></div></div>';
  var close=function(){$("#sheetHost").innerHTML=""};
  $("#rNo").onclick=close;$("#rNo").focus();$("#sb").onkeydown=function(e){if(e.key==="Escape")close()};
  $("#rYes").onclick=function(){var b=$("#rYes");b.disabled=true;
    api("POST","/api/playlists/"+encodeURIComponent(p.id)+"/remove",{itemIds:ids}).then(function(items){close();if(S.current!==p)return;S.items=items;S.sel={on:false,ids:{},last:null};renderAll();toast("Removed "+count(ids.length))},
      function(e){close();if(S.current!==p)return;showError(e.message);api("GET","/api/playlists/"+encodeURIComponent(p.id)+"/items").then(function(items){if(S.current===p){S.items=items;S.sel={on:true,ids:{},last:null};renderAll()}},function(){})})}}
function togglePlMenu(){var host=$("#plMenu"),btn=$("#plMenuBtn");
  if(host.innerHTML){host.innerHTML="";btn.setAttribute("aria-expanded","false");return}
  btn.setAttribute("aria-expanded","true");
  host.innerHTML='<div class="menu" role="menu" style="top:100%;bottom:auto"><button type="button" role="menuitem" id="mCopy">Copy songs to…</button><hr><button type="button" role="menuitem" class="rm" id="mDelete">Delete playlist…</button></div>';
  $("#mDelete").onclick=function(){host.innerHTML="";deleteUI()};$("#mCopy").onclick=function(){host.innerHTML="";copyUI()};$("#mCopy").focus()}
function copyUI(ids){var p=S.current,others=S.playlists.filter(function(x){return x.id!==p.id&&!x.smart});
  $("#sheetHost").innerHTML='<div class="sheet-back" id="sb"><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="ch"><h2 id="ch">'+(ids?"Copy "+count(ids.length):"Copy songs")+' from “'+esc(p.title)+'”</h2><p>Songs are added to the end of the playlist you pick. “'+esc(p.title)+'” is not changed.</p>'+
    '<p class="err" id="cErr" role="alert"></p><label class="sr" for="cSel">Copy into</label><select class="field" id="cSel"><option value="">Choose a playlist…</option>'+others.map(function(x){return '<option value="'+esc(x.id)+'">'+esc(x.title)+'</option>'}).join("")+'<option value="__new">New playlist…</option></select>'+
    '<input class="field" id="cName" placeholder="New playlist name" maxlength="80" autocomplete="off" hidden style="margin-top:10px">'+
    '<div class="foot" style="border:0;padding:0;justify-content:flex-end;margin-top:14px"><button class="btn" type="button" id="cNo">Cancel</button><button class="btn primary" type="button" id="cGo">Copy songs</button></div></div></div>';
  var close=function(){$("#sheetHost").innerHTML="";var b=$("#plMenuBtn");b&&b.focus()};
  $("#cNo").onclick=close;$("#cSel").focus();$("#sb").onkeydown=function(e){if(e.key==="Escape")close()};
  $("#cSel").onchange=function(){var n=$("#cSel").value==="__new";$("#cName").hidden=!n;if(n)$("#cName").focus()};
  $("#cGo").onclick=function(){var v=$("#cSel").value,name=$("#cName").value.trim(),err=$("#cErr");
    if(!v){err.textContent="Choose a playlist to copy into.";return}
    if(v==="__new"&&!name){err.textContent="Name the new playlist.";$("#cName").focus();return}
    var b=$("#cGo");b.disabled=true;err.textContent="";
    api("POST","/api/playlists/"+encodeURIComponent(p.id)+"/copy",Object.assign((v==="__new"?{title:name}:{targetId:v}),ids?{itemIds:ids}:{})).then(function(r){close();if(ids)setSelectMode(false);
      return reloadPlaylists().then(function(){toast("Copied "+count(r.copied)+" to "+r.playlist.title);if(S.current&&S.current.id===r.playlist.id)openPlaylist(S.playlists.find(function(x){return x.id===r.playlist.id}))})},
      function(e){b.disabled=false;err.textContent=e.message})}}
function deleteUI(){var p=S.current;
  $("#sheetHost").innerHTML='<div class="sheet-back" id="sb"><div class="sheet" role="alertdialog" aria-modal="true" aria-labelledby="dh" aria-describedby="dd"><h2 id="dh">Delete “'+esc(p.title)+'”?</h2><p id="dd">This removes the playlist from Plex. The songs stay in your library. This can\'t be undone.</p><div class="foot" style="border:0;padding:0;justify-content:flex-end"><button class="btn" type="button" id="dNo">Keep it</button><button class="btn danger" type="button" id="dYes">Delete playlist</button></div></div></div>';
  var close=function(){$("#sheetHost").innerHTML=""};
  $("#dNo").onclick=function(){close();$("#plMenuBtn").focus()};$("#dNo").focus();
  $("#sb").onkeydown=function(e){if(e.key==="Escape")close()};
  $("#dYes").onclick=function(){var b=$("#dYes");b.disabled=true;
    api("DELETE","/playlists/"+encodeURIComponent(p.id)).then(function(){close();S.current=null;S.items=[];document.body.classList.remove("viewing");
      return reloadPlaylists().then(function(){if(wide()&&S.playlists[0])openPlaylist(S.playlists[0]);else renderAll();toast("Deleted "+p.title)})},
      function(e){close();showError(e.message)})}}

function closeMenus(){document.querySelectorAll(".card .menu").forEach(function(m){m.remove()});document.querySelectorAll(".more[aria-expanded=true]").forEach(function(b){b.setAttribute("aria-expanded","false")})}
document.addEventListener("click",function(e){if(!e.target.closest(".menu")&&!e.target.closest(".more"))closeMenus();if(!e.target.closest("#plMenu")&&!e.target.closest("#plMenuBtn")&&$("#plMenu"))$("#plMenu").innerHTML=""});
document.addEventListener("keydown",function(e){if(e.key==="Escape")closeMenus()});
function cardMenu(btn){var was=btn.getAttribute("aria-expanded")==="true";closeMenus();if(was)return;
  var card=btn.closest(".card"),idx=S.items.findIndex(function(x){return x.itemId===card.dataset.i}),n=S.items.length;
  btn.setAttribute("aria-expanded","true");var m=document.createElement("div");m.className="menu";m.setAttribute("role","menu");
  var opts=[["Move to start",0,idx>0],["Move earlier",idx-1,idx>0],["Move later",idx+1,idx<n-1],["Move to end",n-1,idx<n-1]].filter(function(o){return o[2]});
  m.innerHTML=opts.map(function(o){return '<button type="button" role="menuitem" data-to="'+o[1]+'">'+o[0]+'</button>'}).join("")+(opts.length?"<hr>":"")+'<button type="button" role="menuitem" class="rm" data-rm>Remove from playlist</button>';
  card.append(m);m.querySelector("button").focus();m.onpointerdown=function(e){e.stopPropagation()};
  m.querySelectorAll("[data-to]").forEach(function(b){b.onclick=function(){moveItem(idx,+b.dataset.to)}});
  m.querySelector("[data-rm]").onclick=function(){removeAt(idx)}}

// ---- changes: show them at once, save to Plex, put things back if Plex says no ----
function flash(itemId,focus){var c=itemId&&document.querySelector('#cards [data-i="'+CSS.escape(itemId)+'"]');if(!c)return;c.classList.add("flash");if(focus)c.focus();c.scrollIntoView({block:"nearest"})}
function commit(before,request,after){
  setSaving(true);var p=S.current;
  return request().then(function(res){if(S.current!==p)return;S.items=res.items||res;setSaving(false);renderMain();renderRail();renderLib();after&&after(res)},
    function(e){setSaving(false);if(S.current!==p)return;S.items=before;renderMain();renderRail();renderLib();showError(e.message)})}
function moveItem(from,to){if(from===to||!guard())return;var before=S.items.slice(),items=S.items.slice(),it=items.splice(from,1)[0];items.splice(to,0,it);S.items=items;renderMain();flash(it.itemId,true);
  say(it.title+" moved to position "+(to+1)+" of "+items.length+".");
  commit(before,function(){return api("POST","/api/playlists/"+encodeURIComponent(S.current.id)+"/move",{itemId:it.itemId,afterItemId:to===0?null:items[to-1].itemId})},function(){flash(it.itemId,true)})}
function addAt(track,at,quiet){if(!guard())return;var before=S.items.slice();if(at==null||at>S.items.length)at=S.items.length;
  var temp=Object.assign({},track,{itemId:"pending"});var items=S.items.slice();items.splice(at,0,temp);S.items=items;renderMain();renderLib();
  commit(before,function(){return api("POST","/api/playlists/"+encodeURIComponent(S.current.id)+"/items",at<before.length?{trackId:track.trackId,position:at}:{trackId:track.trackId})},
    function(res){flash(res.added);if(!quiet)toast("Added “"+track.title+"” at position "+(at+1),function(){var i=S.items.findIndex(function(x){return x.itemId===res.added});if(i>=0)removeAt(i,true)})})}
function removeAt(idx,quiet){if(!guard())return;var before=S.items.slice(),items=S.items.slice(),it=items.splice(idx,1)[0];S.items=items;renderMain();renderLib();
  commit(before,function(){return api("DELETE","/api/playlists/"+encodeURIComponent(S.current.id)+"/items/"+encodeURIComponent(it.itemId))},
    function(){if(!quiet)toast("Removed “"+it.title+"”",function(){addAt(it,idx,true)})})}

// ---- library: albums, an album's songs, or search ----
function loadAlbums(start){api("GET","/api/library/albums?start="+start).then(function(r){S.albums=start?S.albums.concat(r.albums):r.albums;S.albumsTotal=r.total;S.albumsLoaded=true;renderLib()},function(e){S.albumsLoaded=true;S.libError=e.message;renderLib()})}
var searchTimer,searchSeq=0;
function runSearch(){var q=S.query.trim(),seq=++searchSeq,mode=S.mode;if(q.length<2){S.results=[];S.albumResults=[];S.searching=false;renderLib();return}
  S.searching=true;api("GET","/api/library/search?q="+encodeURIComponent(q)+(mode==="albums"?"&kind=albums":"")).then(function(r){if(seq!==searchSeq)return;if(mode==="albums")S.albumResults=r;else S.results=r;S.searching=false;renderLib()},function(e){if(seq!==searchSeq)return;S.searching=false;S.results=[];S.albumResults=[];S.libError=e.message;renderLib()})}
function renderLib(){
  var L=$("#lib");if(!S.current){L.innerHTML="";return}
  var inList={};S.items.forEach(function(t){inList[t.trackId]=1});
  var q=S.query.trim(),body;
  if(q.length>=2&&!S.album){
    if(S.mode==="albums")body=S.searching&&!S.albumResults.length?'<p class="hint">Searching…</p>':S.albumResults.length?'<p class="hint" style="margin-bottom:10px">'+S.albumResults.length+(S.albumResults.length===1?" album":" albums")+' found. Tap one to see its songs.</p>'+albumListHTML(S.albumResults):'<p class="hint">No albums match “'+esc(q)+'”. Try fewer words, or the artist\'s name.</p>';
    else body=S.searching&&!S.results.length?'<p class="hint">Searching…</p>':S.results.length?'<p class="hint" style="margin-bottom:10px">'+count(S.results.length)+' found</p><ul class="cards">'+S.results.map(function(t){return lcardHTML(t,inList)}).join("")+'</ul>':'<p class="hint">No songs match “'+esc(q)+'”. Try fewer words, or the artist\'s name.</p>';
  }else if(S.album){var a=S.album;
    body='<button class="btn ghost" type="button" id="albBack" style="margin:-6px 0 6px -10px;color:var(--accent)"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>'+(q.length>=2?"Back to results":"All albums")+'</button>'+
      '<div class="albhead">'+artHTML(a.art,a.title)+'<div><h3 style="font-size:1.1rem">'+esc(a.title)+'</h3><p class="hint">'+esc(a.artist)+(a.year?" · "+a.year:"")+(S.albumTracks?" · "+count(S.albumTracks.length):"")+'</p></div></div>'+
      (S.albumTracks?'<ul class="cards">'+S.albumTracks.map(function(t){return lcardHTML(t,inList)}).join("")+'</ul>':'<p class="hint">Loading songs…</p>');
  }else if(!S.albumsLoaded){body='<p class="hint">Loading your music library…</p>'}
  else{body=S.albums.length?albumListHTML(S.albums)+(S.albums.length<S.albumsTotal?'<button class="btn" type="button" id="moreAlb" style="width:100%;margin-top:14px">Show more albums</button>':""):'<p class="hint">No albums found in the music library.</p>'}
  L.innerHTML=BACK+tabsHTML()+'<h2 id="libH">Music library</h2><p class="hint">'+(wide()?"Drag a song onto the playlist, or tap +.":"Tap + to add a song to the end of the playlist.")+'</p>'+
    (S.libError?'<p class="hint" role="alert" style="color:var(--danger);margin-top:8px">'+esc(S.libError)+'</p>':"")+
    '<div class="search"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg><label class="sr" for="lq">Search the music library</label><input class="field" id="lq" type="search" placeholder="'+(S.mode==="albums"?"Search albums or artists":"Search songs or artists")+'" autocomplete="off" value="'+esc(S.query)+'"></div>'+
    '<div class="modes" role="group" aria-label="Search for"><button type="button" data-mode="tracks" aria-pressed="'+(S.mode==="tracks")+'">Songs</button><button type="button" data-mode="albums" aria-pressed="'+(S.mode==="albums")+'">Albums</button></div>'+body;
  S.libError="";bindChrome(L);
  L.querySelectorAll("[data-mode]").forEach(function(b){b.onclick=function(){if(S.mode===b.dataset.mode)return;S.mode=b.dataset.mode;S.album=null;renderLib();if(S.query.trim().length>=2)runSearch();var m=L.querySelector('[data-mode="'+S.mode+'"]');m&&m.focus()}});
  var lq=$("#lq");lq.oninput=function(){S.query=lq.value;S.album=null;var pos=lq.selectionStart;clearTimeout(searchTimer);searchTimer=setTimeout(runSearch,250);if(S.query.trim().length<2){S.results=[];S.albumResults=[];renderLib();var n=$("#lq");n.focus();n.setSelectionRange(pos,pos)}};
  L.querySelectorAll("[data-al]").forEach(function(b){b.onclick=function(){var a=S.albums.concat(S.albumResults).find(function(x){return x.albumId===b.dataset.al});S.album=a;S.albumTracks=null;renderLib();$("#albBack").focus();
    api("GET","/api/library/albums/"+encodeURIComponent(a.albumId)+"/tracks").then(function(t){if(S.album!==a)return;S.albumTracks=t;renderLib()},function(e){if(S.album!==a)return;S.albumTracks=[];S.libError=e.message;renderLib()})}});
  var ab=$("#albBack");if(ab)ab.onclick=function(){var id=S.album.albumId;S.album=null;renderLib();var b=document.querySelector('[data-al="'+CSS.escape(id)+'"]');b&&b.focus()};
  var more=$("#moreAlb");if(more)more.onclick=function(){more.disabled=true;loadAlbums(S.albums.length)};
  L.querySelectorAll(".card").forEach(function(c){c.onpointerdown=pdown});
  L.querySelectorAll("[data-add]").forEach(function(b){b.onclick=function(){addAt(libTrack(b.dataset.add))}});
}
function libTrack(id){var list=(S.album?S.albumTracks:S.query.trim().length>=2?S.results:S.albumTracks)||[];return list.find(function(t){return t.trackId===id})}
function albumListHTML(list){return '<ul class="albums">'+list.map(function(a){return '<li><button type="button" data-al="'+esc(a.albumId)+'">'+artHTML(a.art,a.title)+'<span><b>'+esc(a.title)+'</b><span>'+esc(a.artist)+'</span></span></button></li>'}).join("")+'</ul>'}
function lcardHTML(t,inList){return '<li class="card" data-t="'+esc(t.trackId)+'">'+artHTML(t.art,t.album)+(inList[t.trackId]?'<span class="inlist">In playlist</span>':"")+'<span class="dur">'+mmss(t.durationMs)+'</span>'+
  '<span class="t"><b>'+esc(t.title)+'</b><span>'+esc(t.artist)+'</span></span>'+
  '<button class="add" type="button" data-add="'+esc(t.trackId)+'" aria-label="Add '+esc(t.title)+' to the end of the playlist"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button></li>'}

// ---- drag and drop: mouse drags at once; a finger holds for a moment first ----
var pend=null,drag=null;
// The browser's own drag of an image or link would cancel our pointer drag, so refuse it on cards.
document.addEventListener("dragstart",function(e){if(e.target&&e.target.closest&&e.target.closest(".card"))e.preventDefault()});
function canReorder(){return !!S.current&&!S.current.smart&&!S.sel.on}
function pdown(e){
  if(e.button>0||e.target.closest("button")||S.busy)return;
  var card=e.currentTarget;
  if(card.dataset.t&&!wide())return;
  if(card.dataset.i&&!canReorder())return;
  if(card.dataset.i==="pending")return;
  var grip=!!e.target.closest(".grip");
  pend={card:card,x:e.clientX,y:e.clientY,touch:e.pointerType!=="mouse"&&!grip,timer:null};
  if(pend.touch)pend.timer=setTimeout(function(){if(pend)beginDrag(pend.x,pend.y)},320);
  window.addEventListener("pointermove",pmove);window.addEventListener("pointerup",pup);window.addEventListener("pointercancel",pcancel);
}
function pmove(e){
  if(pend&&!drag){var far=Math.hypot(e.clientX-pend.x,e.clientY-pend.y)>6;
    if(pend.touch){if(far){clearTimeout(pend.timer);cleanup()}return}
    if(far)beginDrag(e.clientX,e.clientY);else return}
  if(!drag)return;
  drag.ghost.style.left=(e.clientX-drag.ox)+"px";drag.ghost.style.top=(e.clientY-drag.oy)+"px";
  drag.at=dropIndex(e.clientX,e.clientY);showBar(drag.at);
  if(e.clientY<90)window.scrollBy(0,-14);else if(e.clientY>innerHeight-70)window.scrollBy(0,14);
}
function beginDrag(x,y){
  var card=pend.card,r=card.getBoundingClientRect(),ghost=card.cloneNode(true);
  ghost.classList.add("dragghost");ghost.querySelectorAll("button,.menu").forEach(function(b){b.remove()});ghost.style.width=Math.min(r.width,170)+"px";document.body.append(ghost);
  drag={card:card,ghost:ghost,ox:Math.min(x-r.left,80),oy:Math.min(y-r.top,80),from:card.dataset.i?S.items.findIndex(function(i){return i.itemId===card.dataset.i}):null,track:card.dataset.t?libTrack(card.dataset.t):null,at:null};
  ghost.style.left=(x-drag.ox)+"px";ghost.style.top=(y-drag.oy)+"px";
  if(drag.from!=null)card.classList.add("lifted");
  document.body.classList.add("dragging");closeMenus();
  if(pend.touch&&navigator.vibrate)try{navigator.vibrate(15)}catch(e){}
  drag.at=dropIndex(x,y);showBar(drag.at);
}
document.addEventListener("touchmove",function(e){if(drag)e.preventDefault()},{passive:false});
function dropIndex(x,y){
  var zone=$("#dropTarget");if(!zone||S.loading)return null;
  var zr=zone.getBoundingClientRect(),pad=30;
  if(x<zr.left-pad||x>zr.right+pad||y<zr.top-pad||y>zr.bottom+pad)return null;
  var ez=$("#endzone");if(ez){var eb=ez.getBoundingClientRect();if(y>=eb.top-8)return S.items.length}
  var cards=[].slice.call(document.querySelectorAll("#cards .card"));if(!cards.length)return 0;
  var best=0,bd=Infinity;cards.forEach(function(c,i){var b=c.getBoundingClientRect(),cx=Math.max(b.left,Math.min(x,b.right)),cy=Math.max(b.top,Math.min(y,b.bottom)),d=Math.hypot(x-cx,(y-cy)*2);if(d<bd){bd=d;best=i}});
  var b=cards[best].getBoundingClientRect();return x<b.left+b.width/2?best:best+1;
}
function showBar(at){
  var bar=$(".dropbar");if(at==null){bar&&bar.remove();return}
  if(!bar){bar=document.createElement("div");bar.className="dropbar";document.body.append(bar)}
  var cards=[].slice.call(document.querySelectorAll("#cards .card")),b;
  if(!cards.length){b=$("#endzone").getBoundingClientRect();Object.assign(bar.style,{left:b.left+"px",top:b.top+"px",height:b.height+"px"});return}
  if(at<cards.length){b=cards[at].getBoundingClientRect();Object.assign(bar.style,{left:(b.left-9)+"px",top:b.top+"px",height:b.height+"px"})}
  else{b=cards[cards.length-1].getBoundingClientRect();Object.assign(bar.style,{left:(b.right+5)+"px",top:b.top+"px",height:b.height+"px"})}
}
function pup(){
  if(drag){var d=drag;cleanup();
    if(d.at==null){if(d.from!=null)d.card.classList.remove("lifted");return}
    if(d.track)addAt(d.track,d.at);
    else{var to=d.at;if(to>d.from)to--;if(to===d.from){d.card.classList.remove("lifted");return}moveItem(d.from,to)}
    return}
  cleanup();
}
function pcancel(){if(drag&&drag.from!=null)drag.card.classList.remove("lifted");cleanup()}
function cleanup(){if(pend)clearTimeout(pend.timer);pend=null;if(drag)drag.ghost.remove();drag=null;showBar(null);document.body.classList.remove("dragging");
  window.removeEventListener("pointermove",pmove);window.removeEventListener("pointerup",pup);window.removeEventListener("pointercancel",pcancel)}
document.addEventListener("contextmenu",function(e){if(drag||pend)e.preventDefault()});

// ---- keyboard: Space picks a card up, arrows move it, Space drops, Escape cancels ----
var grab=null;
function cardKey(e){
  var card=e.currentTarget;if(e.target!==card)return;
  if(e.key===" "||e.key==="Enter"){e.preventDefault();
    if(!grab){if(S.busy||card.dataset.i==="pending"||!canReorder())return;grab={card:card,from:S.items.findIndex(function(x){return x.itemId===card.dataset.i})};card.classList.add("grabbed");say("Picked up "+S.items[grab.from].title+". Use arrow keys to move, space to drop, escape to cancel.")}
    else dropKey(true);return}
  if(e.key==="ContextMenu"||(e.shiftKey&&e.key==="F10")){e.preventDefault();cardMenu(card.querySelector(".more"));return}
  if(!grab)return;
  if(e.key==="Escape"){e.preventDefault();dropKey(false);return}
  var list=$("#cards"),c=grab.card;
  if((e.key==="ArrowLeft"||e.key==="ArrowUp")&&c.previousElementSibling){e.preventDefault();list.insertBefore(c,c.previousElementSibling)}
  else if((e.key==="ArrowRight"||e.key==="ArrowDown")&&c.nextElementSibling){e.preventDefault();list.insertBefore(c.nextElementSibling,c)}
  else return;
  [].forEach.call(list.children,function(x,i){x.querySelector(".pos").textContent=i+1});c.focus();say("Position "+([].indexOf.call(list.children,c)+1)+" of "+list.children.length+".");
}
function dropKey(keep){var g=grab;grab=null;if(!g)return;g.card.classList.remove("grabbed");
  var to=[].indexOf.call($("#cards").children,g.card);
  if(!keep){renderMain();say("Move cancelled.");return}
  if(to===g.from){say("Dropped. No change.");return}
  moveItem(g.from,to)}

function renderAll(){renderRail();renderMain();renderLib()}
var wasWide=wide();addEventListener("resize",function(){if(wide()!==wasWide){wasWide=wide();if(wasWide&&!S.current&&S.playlists[0])openPlaylist(S.playlists[0]);else renderAll()}});
document.body.dataset.tab="playlist";
if(wide()&&S.playlists[0])openPlaylist(S.playlists[0]);else renderAll();
})();
`;
