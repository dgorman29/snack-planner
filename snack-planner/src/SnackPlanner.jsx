import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import {
  Carrot, ShoppingBasket, ClipboardCheck, BookMarked, TrendingUp,
  Plus, Check, X, Link2, Loader2, Copy, Search, RefreshCw,
  ChevronDown, ChevronRight, Trash2, GripVertical, Sparkles, Clock, Pencil, Camera, ChefHat, Refrigerator,
} from "lucide-react";
import { supabase, supabaseConfigured } from "./lib/supabaseClient";
import { THEMES, loadTheme, saveTheme } from "./themes.js";

/* ---------------------------------------------------------------- storage */
/* Same keys as the original Artifact version (window.storage), now rows in
   Supabase's `household_data(household_id, key, value jsonb)`. Every row
   belongs to one household; row-level security only lets its members in. */

const KEY_CORE = "snackplan:core:v1";       // archived weeks + exposure counts + ingredient sections
const KEY_LIBRARY = "snackplan:library:v1"; // recipes; its own key so it can be shared with other households
const KEY_WEEK = "snackplan:week:v1";       // this week: suggestions, picks, prepped, list state
const KEY_NEXT = "snackplan:nextweek:v1";   // next week's plan, made ahead; becomes "this week" on Monday
const KEY_FRIDGE = "snackplan:fridge:v1";   // leftovers in the fridge, and the ones eaten or tossed
const KEY_STAPLES = "snackplan:staples:v1"; // things bought often, added to the shopping list on demand

async function loadKey(householdId, key, fallback) {
  try {
    if (!supabase) return fallback;
    const { data, error } = await supabase.from("household_data").select("value")
      .eq("household_id", householdId).eq("key", key).maybeSingle();
    if (error || !data) return fallback;
    return data.value == null ? fallback : data.value;
  } catch (e) {
    return fallback;
  }
}

async function saveKey(householdId, key, value) {
  try {
    if (!supabase) return false;
    const { error } = await supabase.from("household_data")
      .upsert({ household_id: householdId, key, value, updated_at: new Date().toISOString() });
    if (error) console.error("save failed", key, error);
    return !error;
  } catch (e) {
    console.error("save failed", key, e);
    return false;
  }
}

/* ------------------------------------------------------------------ dates */

function weekStartOf(d = new Date()) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  const dow = (x.getDay() + 6) % 7; // Monday = 0
  x.setDate(x.getDate() - dow);
  return x.toISOString().slice(0, 10);
}

// The Monday after the week that `id` starts.
function nextWeekId(id = weekStartOf()) {
  const d = new Date(id + "T12:00:00");
  d.setDate(d.getDate() + 7);
  return weekStartOf(d);
}

function prettyWeek(id) {
  const d = new Date(id + "T12:00:00");
  const end = new Date(d);
  end.setDate(end.getDate() + 6);
  const f = (x) => x.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${f(d)} – ${f(end)}`;
}

// Dinners are planned for every day of the week; days are numbered from Monday = 0.
const DINNER_DAYS = [0, 1, 2, 3, 4, 5, 6];
const todayIndex = () => (new Date().getDay() + 6) % 7;

function dayInfo(weekId, idx) {
  const d = new Date(weekId + "T12:00:00");
  d.setDate(d.getDate() + idx);
  return {
    short: d.toLocaleDateString(undefined, { weekday: "short" }),
    long: d.toLocaleDateString(undefined, { weekday: "long" }),
    date: d.getDate(),
  };
}

/* ---------------------------------------------------------------- fridge */

const HOUR = 3600000;
const FRIDGE_SOON_HOURS = 48; // yellow: eat soon
const FRIDGE_BAD_HOURS = 72;  // red: going bad
const FRIDGE_GONE_KEEP = 200; // eaten/tossed records kept for later waste stats
const emptyFridge = () => ({ items: [], gone: [] });

// A dinner ticked on the calendar counts as cooked at 6pm on its (earliest) planned
// day, never later than now. Returns null when the recipe isn't on a day.
function dinnerDayCookedAt(w, id, now = Date.now()) {
  const day = DINNER_DAYS.find((d) => (w.dinners || {})[d] === id);
  if (day == null) return null;
  const d = new Date(w.id + "T18:00:00");
  d.setDate(d.getDate() + day);
  return Math.min(now, d.getTime());
}

// Keep the cooked time of calendar-dated dinners in step with their day, so moving a
// cooked dinner to the day it was really made fixes its age in the fridge.
function redateDinners(w) {
  const cooked = w.cooked || {};
  let out = null;
  for (const [id, c] of Object.entries(cooked)) {
    if (!c.byDay || !w.prepped.includes(id)) continue;
    const at = dinnerDayCookedAt(w, id);
    if (at != null && at !== c.at) out = { ...(out || cooked), [id]: { ...c, at } };
  }
  return out ? { ...w, cooked: out } : w;
}

function fridgeLevel(cookedAt, now) {
  const hours = (now - cookedAt) / HOUR;
  return hours >= FRIDGE_BAD_HOURS ? "bad" : hours >= FRIDGE_SOON_HOURS ? "soon" : "fresh";
}

function fridgeAgeText(cookedAt, now) {
  const hours = Math.max(0, (now - cookedAt) / HOUR);
  if (hours < 1) return "just made";
  if (hours < 24) return `${Math.floor(hours)} h old`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} old`;
}

function fridgeMadeText(cookedAt, now) {
  const day = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const diff = Math.round((day(now) - day(cookedAt)) / 86400000);
  if (diff <= 0) return "Made today";
  if (diff === 1) return "Made yesterday";
  const d = new Date(cookedAt);
  return diff < 7
    ? `Made ${d.toLocaleDateString(undefined, { weekday: "short" })}`
    : `Made ${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

function weeksBetween(aId, bId) {
  if (!aId || !bId) return 999;
  const a = new Date(aId + "T12:00:00");
  const b = new Date(bId + "T12:00:00");
  return Math.round((b - a) / (7 * 86400000));
}

/* ------------------------------------------------------------ vocabulary */

const TIERS = {
  grab: { label: "Grab and go", hint: "no prep" },
  assembly: { label: "2–3 min", hint: "quick assembly" },
  batch: { label: "Weekend batch", hint: "30–45 min" },
};
const TIER_ORDER = ["grab", "assembly", "batch"];

// Optional tags stored on a snack as `tags: [...]`. Older snacks have no `tags` field.
const DINNER_TAG = "weekday-dinner";
const TAG_LABEL = { [DINNER_TAG]: "Weekday dinner" };
const hasTag = (snack, tag) => (snack.tags || []).includes(tag);

const SECTIONS = ["produce", "dairy", "pantry", "frozen", "other"];
const SECTION_LABEL = {
  produce: "Produce", dairy: "Dairy", pantry: "Pantry", frozen: "Frozen", other: "Other",
};
// Tailwind background class for each shopping-list section's label.
const SECTION_BG = {
  produce: "bg-mint", dairy: "bg-butter", pantry: "bg-peach", frozen: "bg-ice", other: "bg-lilac",
};

// `tone` is a text colour that reads on white or blush; `bg` fills the rating buttons.
const VERDICTS = {
  loved: { label: "Loved it", score: 3, tone: "#2D4A3A", bg: "bg-mint" },
  some: { label: "Ate some", score: 2, tone: "#7A4E0F", bg: "bg-butter" },
  refused: { label: "Refused", score: 1, tone: "#9A2F4B", bg: "bg-peach" },
};

// Exposures it can take before a new vegetable lands. Drives the tally meter.
const EXPOSURE_TARGET = 10;

/* Vegetables get a stable colour so the same one is recognisable at a glance
   across suggestions, the shopping list and the history tally. */
const VEG_PALETTE = [
  "#5f8f3e", "#d1762f", "#7a5ea8", "#3f8e8a", "#c0483f",
  "#9c8420", "#4a76b8", "#a8437a", "#6b7f2f", "#c25e1f",
];
function vegColor(name) {
  const s = (name || "veg").toLowerCase();
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 100000;
  return VEG_PALETTE[h % VEG_PALETTE.length];
}

/* ---------------------------------------------------------------- recipes */

let seq = 0;
const newId = () => `s${Date.now().toString(36)}${(seq++).toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

const ing = (name, qty, unit, section) => ({ name, qty, unit: unit || "", section: section || "other" });

/* ------------------------------------------------------------ snack stats */

function avgScore(snack) {
  const rs = snack.ratings || [];
  if (!rs.length) return null;
  const total = rs.reduce((a, r) => a + (VERDICTS[r.verdict]?.score || 0), 0);
  return total / rs.length;
}
function lastVerdict(snack) {
  const rs = snack.ratings || [];
  return rs.length ? rs[rs.length - 1].verdict : null;
}

// Minutes shown for a recipe: the average of its timed cooking sessions (`cookTimes`,
// in seconds) once there is one, otherwise the estimate entered or imported.
function cookMinutes(snack) {
  const t = snack.cookTimes || [];
  if (!t.length) return snack.prepMinutes || null;
  return Math.max(1, Math.round(t.reduce((a, b) => a + b, 0) / t.length / 60));
}

/* ----------------------------------------------------------- cooking session */

// "Keep screen on while cooking" (Household panel). A per-device preference,
// on unless turned off.
const KEY_AWAKE = "snackplan:awake:v1";
const canWakeLock = typeof navigator !== "undefined" && "wakeLock" in navigator;

function loadAwake() {
  try { return localStorage.getItem(KEY_AWAKE) !== "off"; } catch { return true; }
}

function saveAwake(on) {
  try { localStorage.setItem(KEY_AWAKE, on ? "on" : "off"); } catch {}
}

// Hold a screen wake lock while `enabled`. The browser drops the lock whenever
// the page is hidden, so take it again each time the app comes back.
function useWakeLock(enabled) {
  useEffect(() => {
    if (!enabled || !canWakeLock) return undefined;
    let lock = null;
    let done = false;
    async function take() {
      if (done || document.visibilityState !== "visible" || (lock && !lock.released)) return;
      try {
        const l = await navigator.wakeLock.request("screen");
        if (done) l.release().catch(() => {});
        else lock = l;
      } catch {
        // Refused (low battery mode, unsupported in this context): the screen just sleeps as usual.
      }
    }
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", take);
      lock?.release().catch(() => {});
    };
  }, [enabled]);
}

/* A session lives on this device only (not in the shared week data), so it can
   survive a reload mid-cook without showing up on someone else's phone. */

const KEY_COOKING = "snackplan:cooking:v1";
const COOKING_STALE_MS = 12 * 60 * 60 * 1000; // an older session was walked away from

function loadCooking() {
  try {
    const c = JSON.parse(localStorage.getItem(KEY_COOKING));
    if (c && c.id && Date.now() - c.startedAt < COOKING_STALE_MS && c.startedAt <= Date.now()) return c;
  } catch (e) { /* storage unavailable or unreadable */ }
  return null;
}

function saveCooking(c) {
  try {
    if (c) localStorage.setItem(KEY_COOKING, JSON.stringify(c));
    else localStorage.removeItem(KEY_COOKING);
  } catch (e) { /* storage unavailable */ }
}

function fmtClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

/* ------------------------------------------------------ suggestion engine */

function pickFromLibrary(library, currentWeekId, count, exclude = new Set()) {
  const scored = [];
  for (const s of library) {
    if (exclude.has(s.id)) continue;
    const gap = s.lastMadeWeek ? weeksBetween(s.lastMadeWeek, currentWeekId) : 999;
    const avg = avgScore(s);
    const loved = avg != null && avg >= 2.6;
    const refusedLast = lastVerdict(s) === "refused";

    // Variety rule: 3-week cooldown, shortened to 1 week for things she loves.
    const cooldown = loved ? 1 : 3;
    if (gap < cooldown) continue;

    let score = 1 + Math.random() * 0.6;
    if (loved) score += 1.1;
    if (avg != null && avg < 1.5) score += 0.15;          // never bury a refusal
    if (refusedLast && gap >= 3) score += 0.9;            // actively resurface it
    if (avg == null) score += 0.7;                        // untried library items
    score += Math.min(gap, 8) * 0.08;                     // longer gap, higher odds
    scored.push({ snack: s, score, refusedLast });
  }
  scored.sort((a, b) => b.score - a.score);

  // Spread the vegetables out rather than three squash ideas in one week.
  const out = [];
  const usedVeg = new Set();
  for (const row of scored) {
    if (out.length >= count) break;
    const veg = (row.snack.vegetable || "").toLowerCase();
    if (usedVeg.has(veg)) continue;
    usedVeg.add(veg);
    out.push({ ...row.snack, _reason: row.refusedLast ? "Worth another try" : null });
  }
  for (const row of scored) {
    if (out.length >= count) break;
    if (out.some((o) => o.id === row.snack.id)) continue;
    out.push({ ...row.snack, _reason: null });
  }
  return out;
}

/* ------------------------------------------------------------- Claude API */
/* The original Artifact version called api.anthropic.com directly from the
   browser with no key attached — that only works inside Claude's Artifact
   sandbox, which injects auth for you. Here we call a Supabase Edge
   Function instead, which holds the real Anthropic API key server-side. */

// `kind: "sort"` marks ingredient sorting, which isn't capped; any other call
// without a link or photos counts as a snack idea request (5 per 24 hours).
async function callClaude(prompt, { search = false, images, kind } = {}) {
  const url = import.meta.env.VITE_SNACK_AI_URL;
  if (!url) throw new Error("AI features aren't configured (missing VITE_SNACK_AI_URL)");

  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Not signed in");

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ prompt, search, images, kind }),
  });
  if (!res.ok) {
    // The function's own refusals (daily import limit, no household) carry a
    // sentence meant for people; `shown` marks it safe to display as is.
    const body = await res.json().catch(() => null);
    if ((res.status === 429 || res.status === 403) && body?.error) {
      throw Object.assign(new Error(body.error), { shown: true });
    }
    throw new Error(`Request failed (${res.status})`);
  }
  const data = await res.json();
  const text = (data.content || [])
    .filter((b) => b && b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  if (!text) throw new Error("Empty response");
  return text;
}

function extractJson(text) {
  let t = String(text).replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = t.search(/[[{]/);
  if (start === -1) throw new Error("No JSON found");
  const open = t[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end === -1) throw new Error("Truncated JSON");
  return JSON.parse(t.slice(start, end + 1));
}

function normalizeTier(t) {
  const s = String(t || "").toLowerCase();
  if (s.startsWith("grab") || s === "none") return "grab";
  if (s.startsWith("batch") || s.includes("weekend")) return "batch";
  return "assembly";
}

function normalizeIngredients(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => {
    if (typeof r === "string") return ing(r, null, "", guessSection(r));
    const name = String(r.name || r.item || "").trim();
    const section = SECTIONS.includes(String(r.section || "").toLowerCase())
      ? String(r.section).toLowerCase()
      : guessSection(name);
    return ing(name, r.qty ?? r.quantity ?? r.amount ?? null, r.unit || "", section);
  }).filter((r) => r.name);
}

const SECTION_HINTS = [
  [/(yogurt|cheese|milk|butter|cream|cottage|kefir|egg)/i, "dairy"],
  [/(frozen|edamame|peas\b|corn kernels)/i, "frozen"],
  [/(oat|flour|oil|syrup|spice|cinnamon|powder|bread|pita|tortilla|hummus|bean|lentil|rice|pasta|vinegar|salt|pepper\b|sugar|tahini|seed|cracker|can\b)/i, "pantry"],
  [/(cucumber|zucchini|carrot|broccoli|pepper|spinach|kale|squash|potato|apple|banana|berry|berries|tomato|avocado|beet|cauliflower|onion|garlic|lemon|lime|herb|dill|chive|parsley|pear|mango|greens|corn|celery)/i, "produce"],
];
function guessSection(name) {
  for (const [re, sec] of SECTION_HINTS) if (re.test(name)) return sec;
  return "other";
}

// The full method is stored as text, one step per line.
function joinMethod(m) {
  return (Array.isArray(m) ? m.join("\n") : String(m || "")).trim();
}

function coerceSnack(raw) {
  return {
    id: newId(),
    title: String(raw.title || raw.name || "Untitled snack").trim(),
    vegetable: String(raw.vegetable || raw.veg || "mixed").trim().toLowerCase(),
    tier: normalizeTier(raw.tier),
    prepMinutes: Number(raw.prepMinutes ?? raw.prep_time ?? raw.minutes) || null,
    ingredients: normalizeIngredients(raw.ingredients),
    steps: String(raw.steps || joinMethod(raw.method)).trim(),
    method: joinMethod(raw.method),
    url: raw.url || "",
    tags: [],
    source: "generated",
    ratings: [],
    lastMadeWeek: null,
    _reason: raw.why ? String(raw.why) : null,
  };
}

const JSON_RULES = `Return ONLY raw JSON. No markdown fences, no commentary before or after.
Quantities must be numbers (use decimals, not fractions) with a separate unit string ("" for whole items).
"section" must be one of: produce, dairy, pantry, frozen, other.
"tier" must be one of: grab (no prep), assembly (2-3 minutes), batch (30-45 minute weekend cook).`;

async function generateIdeas({ count, library, weeks, exposures, avoidTitles }) {
  const recent = weeks.slice(-3).flatMap((w) => (w.entries || []).map((e) => `${e.title} (${e.vegetable}) – ${VERDICTS[e.verdict]?.label || "not logged"}`));
  const lowExposure = Object.entries(exposures).filter(([, n]) => n < 4).map(([v]) => v);
  const winners = library.filter((s) => (avgScore(s) || 0) >= 2.6).map((s) => s.vegetable);

  const prompt = `You are helping two parents get more vegetables into their 2.5-year-old's snack rotation.

Give me ${count} NEW vegetable-forward snack ideas.

Hard requirements:
- Every idea is built around one clearly named vegetable.
- Dairy is welcome and she likes it, but it must not be the backbone of the snack — the vegetable is.
- Snacks are eaten at home and in a car seat or stroller, so they hold up at room temperature and aren't messy to hand over.
- Age-appropriate textures and safe cuts for 2.5 years old.

Context to work with:
Made in the last three weeks (avoid repeating): ${recent.length ? recent.join("; ") : "nothing logged yet"}
Vegetables she's responded well to: ${winners.length ? [...new Set(winners)].join(", ") : "unknown so far"}
Vegetables with few exposures so far (good to build on): ${lowExposure.length ? lowExposure.join(", ") : "all of them"}
Already in the library, do not repeat: ${avoidTitles.slice(0, 40).join("; ") || "none"}

${JSON_RULES}

Shape:
[{"title":"","vegetable":"","tier":"grab|assembly|batch","prepMinutes":5,"why":"one short clause on why it fits this week","steps":"1-2 sentences","ingredients":[{"name":"zucchini","qty":2,"unit":"","section":"produce"}]}]`;

  const text = await callClaude(prompt);
  const parsed = extractJson(text);
  const arr = Array.isArray(parsed) ? parsed : parsed.snacks || parsed.ideas || [];
  return arr.map(coerceSnack);
}

const METHOD_SHAPE = "every step of the recipe's method in full, in order, one step per line, no numbering, nothing left out or shortened";

async function importRecipe(url) {
  const prompt = `Search the web for this recipe page and read it: ${url}

Extract it as a snack for a 2.5-year-old, keeping the quantities so they can feed a shopping list.
"steps" is a short summary for a card; "method" is the complete recipe for cooking from.

${JSON_RULES}

Shape:
{"title":"","vegetable":"the main vegetable it's built around","tier":"grab|assembly|batch","prepMinutes":20,"steps":"1-2 sentences","method":"${METHOD_SHAPE}","ingredients":[{"name":"zucchini","qty":2,"unit":"","section":"produce"}]}`;

  const text = await callClaude(prompt, { search: true });
  const parsed = extractJson(text);
  const obj = Array.isArray(parsed) ? parsed[0] : parsed;
  const snack = coerceSnack(obj || {});
  snack.url = url;
  snack.source = "url";
  return snack;
}

// Shrink a photo before sending it: Claude reads ~1568px on the long edge
// at most, and a full-size phone photo would make the request slow and large.
function photoForClaude(file, maxEdge = 1568) {
  return new Promise((resolve, reject) => {
    const src = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(src);
      const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
      resolve({ media_type: "image/jpeg", data });
    };
    img.onerror = () => { URL.revokeObjectURL(src); reject(new Error("Couldn't open that image")); };
    img.src = src;
  });
}

const MAX_PHOTOS = 4;

async function importRecipePhoto(images) {
  const prompt = `The attached photo${images.length > 1 ? "s show" : " shows"} a recipe (a cookbook page, recipe card or handwritten note).
Transcribe it faithfully, keeping the quantities so they can feed a shopping list. Don't invent ingredients that aren't shown.
If no image is attached, or it doesn't show a recipe, return {"error":"no recipe"} instead.

${JSON_RULES}

"steps" is a short summary for a card; "method" is the complete recipe for cooking from.

Shape:
{"title":"","vegetable":"the main vegetable it's built around","tier":"grab|assembly|batch","prepMinutes":20,"steps":"the method, condensed to a few sentences","method":"${METHOD_SHAPE}","ingredients":[{"name":"zucchini","qty":2,"unit":"","section":"produce"}]}`;

  const text = await callClaude(prompt, { images });
  const parsed = extractJson(text);
  const obj = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!obj || obj.error) throw new Error("No recipe found in the photo");
  const snack = coerceSnack(obj);
  snack.source = "photo";
  return snack;
}

// Remembered shopping-list sections are keyed by the plain lowercased name.
const sectionKey = (name) => String(name || "").trim().toLowerCase().replace(/\s+/g, " ");

async function sortIngredients(names) {
  const prompt = `Sort each grocery ingredient into the shopping-list section where you'd find it in a US supermarket.

${names.map((n) => `- ${n}`).join("\n")}

Return ONLY raw JSON, no commentary: an object mapping each ingredient exactly as written above to one of: produce, dairy, pantry, frozen, other.
Fresh fruit, vegetables and herbs are produce; eggs are dairy; canned, dried and shelf-stable goods are pantry; meat and fish are other unless frozen.`;

  const parsed = extractJson(await callClaude(prompt, { kind: "sort" }));
  const out = {};
  for (const [name, sec] of Object.entries(parsed || {})) {
    const section = String(sec || "").toLowerCase();
    if (SECTIONS.includes(section)) out[sectionKey(name)] = section;
  }
  return out;
}

// Recipes imported before the full method was kept only have the short summary.
async function fetchMethod(url) {
  const prompt = `Search the web for this recipe page and read it: ${url}

Copy out its complete method for someone cooking it right now.

Return ONLY raw JSON. No markdown fences, no commentary before or after.

Shape:
{"method":"${METHOD_SHAPE}"}`;

  const text = await callClaude(prompt, { search: true });
  const parsed = extractJson(text);
  const method = joinMethod((Array.isArray(parsed) ? parsed[0] : parsed)?.method);
  if (!method) throw new Error("No method found on that page");
  return method;
}

/* --------------------------------------------------------- shopping list */

function normName(n) {
  let s = String(n || "").trim().toLowerCase().replace(/\s+/g, " ");
  s = s.replace(/^(fresh|frozen|raw|organic)\s+/, "");
  if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss")) s = s.slice(0, -1);
  return s;
}

function parseQty(v) {
  if (typeof v === "number") return isFinite(v) ? v : null;
  if (v == null || v === "") return null;
  const s = String(v).trim();
  let m = s.match(/^(\d+)\s+(\d+)\/(\d+)$/);
  if (m) return +m[1] + +m[2] / +m[3];
  m = s.match(/^(\d+)\/(\d+)$/);
  if (m) return +m[1] / +m[2];
  const n = parseFloat(s);
  return isFinite(n) ? n : null;
}

function fmtQty(n) {
  if (n == null) return "";
  const r = Math.round(n * 100) / 100;
  return String(r);
}

function buildList(snacks) {
  const map = new Map();
  for (const s of snacks) {
    const x = s._scale || 1; // planned as a double or triple batch
    for (const item of s.ingredients || []) {
      const key = `${normName(item.name)}|${(item.unit || "").toLowerCase()}`;
      const raw = parseQty(item.qty);
      const qty = raw == null ? null : raw * x;
      const text = item.qty && x > 1 ? `${item.qty} ×${x}` : item.qty;
      if (!map.has(key)) {
        map.set(key, {
          key,
          name: item.name,
          unit: item.unit || "",
          section: SECTIONS.includes(item.section) ? item.section : guessSection(item.name),
          qty: qty,
          unparsed: qty == null && item.qty ? [String(text)] : [],
          from: [s.title],
          ids: [s.id],
        });
      } else {
        const row = map.get(key);
        if (qty != null) row.qty = (row.qty || 0) + qty;
        else if (item.qty) row.unparsed.push(String(text));
        if (!row.from.includes(s.title)) row.from.push(s.title);
        if (!row.ids.includes(s.id)) row.ids.push(s.id);
      }
    }
  }
  const rows = [...map.values()];
  rows.sort((a, b) => a.name.localeCompare(b.name));
  const grouped = {};
  for (const sec of SECTIONS) grouped[sec] = rows.filter((r) => r.section === sec);
  return { rows, grouped };
}

function rowLabel(row) {
  const parts = [];
  if (row.qty != null) parts.push(fmtQty(row.qty));
  if (row.unparsed && row.unparsed.length) parts.push(row.unparsed.join(" + "));
  if (row.unit) parts.push(row.unit);
  parts.push(row.name);
  return parts.filter(Boolean).join(" ");
}

// One ingredient as a line of text: "2 tbsp olive oil".
// An amount that isn't a number ("a pinch", "to taste") is kept as written.
function ingredientLine(i) {
  const q = parseQty(i.qty);
  const amount = q != null ? fmtQty(q) : i.qty != null ? String(i.qty).trim() : "";
  return [amount, i.unit, i.name].filter(Boolean).join(" ");
}

// Parse "one ingredient per line" text. Lines that match an existing
// ingredient exactly keep it as-is, so unchanged items keep their section.
// New lines get a keyword guess and `guessed: true`, which the app replaces
// with a section from Claude once the recipe is saved (sortNewIngredients).
function parseIngredientLines(text, previous = []) {
  const byLine = new Map(previous.map((i) => [ingredientLine(i), i]));
  return text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    if (byLine.has(l)) return byLine.get(l);
    const m = l.match(/^([\d./\s]+)?\s*(?:(tbsp|tsp|cups|cup|oz|lb|g|kg|can|head|slice|bunch)\b)?\s*(.+)$/i);
    const name = (m && m[3] ? m[3] : l).trim();
    return { ...ing(name, m && m[1] ? parseQty(m[1]) : null, m && m[2] ? m[2].toLowerCase() : "", guessSection(name)), guessed: true };
  });
}

/* --------------------------------------------------------------- UI bits */

// `compact` trims the side padding; `fill` lets pills share a row's width so a
// full row of them fits a narrow phone without scrolling.
function Pill({ active, onClick, children, compact, fill }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={!!active}
      className={`min-h-[44px] ${compact ? "px-3" : "px-4"} rounded-full border-2 border-ink text-[13px] font-extrabold whitespace-nowrap ${
        fill ? "flex-auto" : "shrink-0"
      } ${active ? "bg-butter" : "bg-white"}`}
    >
      {children}
    </button>
  );
}

function TagChip() {
  return <span className="chip bg-mint text-mintink">{TAG_LABEL[DINNER_TAG]}</span>;
}

/* Round check used on cards and rows. `size` is the tap target. */
function CheckCircle({ on, onClick, label, size = 40 }) {
  return (
    <button
      onClick={onClick} aria-label={label} aria-pressed={!!on}
      className={`rounded-full border-2 border-ink flex items-center justify-center shrink-0 ${on ? "bg-berry text-white" : "bg-white"}`}
      style={{ width: size, height: size }}
    >
      {on && <Check size={18} strokeWidth={3} />}
    </button>
  );
}

/* Square check for list rows. The button is the 44px tap target. */
function CheckBox({ on, onClick, label }) {
  return (
    <button onClick={onClick} aria-label={label} aria-pressed={!!on}
            className="w-11 h-11 flex items-center justify-center shrink-0">
      <span className={`w-6 h-6 rounded-lg border-2 border-ink flex items-center justify-center ${on ? "bg-berry text-white" : "bg-white"}`}>
        {on && <Check size={14} strokeWidth={3.4} />}
      </span>
    </button>
  );
}

function VegDot({ veg, size = 10 }) {
  return (
    <span
      className="inline-block rounded-full shrink-0 border-[1.5px] border-ink"
      style={{ width: size, height: size, backgroundColor: vegColor(veg) }}
    />
  );
}

function ExposureMeter({ count, target = EXPOSURE_TARGET, color }) {
  const cells = [];
  for (let i = 0; i < target; i++) {
    cells.push(
      <span key={i} className="rounded-sm border border-ink" style={{
        width: 9, height: 16,
        backgroundColor: i < count ? color : "#FFFFFF",
      }} />
    );
  }
  const over = count > target ? count - target : 0;
  return (
    <span className="inline-flex items-center gap-1">
      <span className="inline-flex gap-0.5">{cells}</span>
      {over > 0 && <span className="text-xs font-bold text-muted">+{over}</span>}
    </span>
  );
}

/* A dialog centered on the screen. It scrolls inside itself when the content is
   taller than the viewport, so the header and close button stay in view. */
function Sheet({ open, onClose, title, children }) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: "rgb(var(--ink) / 0.5)" }}>
      <div role="dialog" aria-modal="true" aria-label={title}
           className="bg-blush w-full rounded-[28px] border-2 border-ink shadow-sticker-lg overflow-y-auto"
           style={{ maxWidth: 520, maxHeight: "calc(100dvh - 2rem)" }}>
        <div className="sticky top-0 z-10 bg-blush flex items-center justify-between px-5 py-3 border-b-2 border-line">
          <h2 className="font-display text-xl font-semibold">{title}</h2>
          <button onClick={onClose} aria-label="Close" className="w-11 h-11 -mr-2 flex items-center justify-center rounded-full"><X size={22} /></button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}

function Empty({ icon: Icon, children, action }) {
  return (
    <div className="text-center py-12 px-6">
      <span className="w-16 h-16 mx-auto mb-4 rounded-full bg-butter border-2 border-ink shadow-sticker-sm flex items-center justify-center">
        <Icon size={28} />
      </span>
      <p className="text-[15px] font-semibold text-muted leading-relaxed">{children}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------- app */

// One record per week id. Rating a recipe records its week straight away (see
// logVerdict), so archiving that week at rollover, or archiving it twice when two
// devices roll over at once, must merge into the existing record, not add another.
// Entries already recorded win; archived entries only fill in the missing ones.
function mergeWeeks(wks) {
  const out = [];
  const byId = new Map();
  for (const w of wks) {
    const prev = byId.get(w.id);
    if (!prev) { const copy = { ...w, entries: [...(w.entries || [])] }; byId.set(w.id, copy); out.push(copy); continue; }
    for (const e of w.entries || []) {
      const i = prev.entries.findIndex((x) => x.snackId === e.snackId);
      if (i === -1) prev.entries.push(e);
      else if (!prev.entries[i].verdict && e.verdict) prev.entries[i] = e;
    }
  }
  return out;
}

const emptyWeek = (id) => ({
  id,
  suggestions: [],
  selected: [],
  dinners: {},   // day index (Mon = 0) -> library snack id; every planned dinner is also in `selected`
  prepped: [],
  cooked: {},    // recipe id -> { at: ms, byDay }: when it was cooked; byDay = dated from its dinner day
  logs: {},
  libraryOnly: false,
  checked: {},
  have: {},
  manual: [],
  scale: {},     // recipe id -> 2 or 3 when it's planned as a double or triple batch (missing = 1x)
});

// How many batches of a recipe a week plans: 1, 2 or 3.
const scaleOf = (w, id) => w.scale?.[id] || 1;

// Forget the batch size of recipes leaving the week.
function dropScale(w, ids) {
  if (!w.scale || !ids.some((id) => id in w.scale)) return w;
  const scale = { ...w.scale };
  for (const id of ids) delete scale[id];
  return { ...w, scale };
}

// A recipe as the shopping list sees it: with the week's batch size attached.
const withScale = (w) => (s) => (scaleOf(w, s.id) > 1 ? { ...s, _scale: scaleOf(w, s.id) } : s);

// Take a recipe out of a week entirely: chosen, prepped, and any dinner day it held.
function withoutRecipe(w, id) {
  return {
    ...dropScale(w, [id]),
    dinners: Object.fromEntries(Object.entries(w.dinners || {}).filter(([, v]) => v !== id)),
    selected: w.selected.filter((x) => x !== id),
    prepped: w.prepped.filter((x) => x !== id),
  };
}

// A week's suggestions, refreshed with any library edits made since.
function poolOf(w, library) {
  const byId = new Map(library.map((s) => [s.id, s]));
  return (w.suggestions || []).map((s) => byId.get(s.id) ? { ...byId.get(s.id), _reason: s._reason } : s);
}

// The recipes chosen for a week (dinners and snacks).
function chosenOf(w, library, pool) {
  const byId = new Map([...library, ...pool].map((s) => [s.id, s]));
  return (w.selected || []).map((id) => byId.get(id)).filter(Boolean);
}

function SnackPlannerApp({ household, userId, onHouseholdChange, onSignOut }) {
  const [tab, setTab] = useState("week");
  const [weekMode, setWeekMode] = useState("dinners"); // "dinners" | "snacks"
  const [ready, setReady] = useState(false);
  const [storageOk, setStorageOk] = useState(true);

  const [library, setLibrary] = useState([]);
  const [weeks, setWeeks] = useState([]);
  const [exposures, setExposures] = useState({});
  const [week, setWeek] = useState(() => emptyWeek(weekStartOf()));
  const [nextWeek, setNextWeek] = useState(() => emptyWeek(nextWeekId()));
  const [listView, setListView] = useState(loadListView); // shopping list filters, per device
  const [planWhich, setPlanWhich] = useState("this"); // which week the Week tab (and Library buttons) plan: "this" | "next"
  const [staples, setStaples] = useState([]); // { id, name, section }: regular buys, shared by the household
  const [fridge, setFridge] = useState(emptyFridge); // { items: leftovers in the fridge, gone: eaten/tossed }
  const [now, setNow] = useState(() => Date.now()); // ticks so fridge ages and colors stay current
  const [sectionMemory, setSectionMemory] = useState({}); // ingredient name -> section, learned from Claude
  const [cooking, setCooking] = useState(loadCooking); // { id, startedAt } while a recipe is being cooked
  const [householdOpen, setHouseholdOpen] = useState(false);

  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);

  /* ------- load once ------- */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!supabaseConfigured) setStorageOk(false);
      const hid = household.id;
      const [core, storedLib, storedWeek, storedNext, storedFridge, storedStaples] = await Promise.all([
        loadKey(hid, KEY_CORE, null),
        loadKey(hid, KEY_LIBRARY, null),
        loadKey(hid, KEY_WEEK, null),
        loadKey(hid, KEY_NEXT, null),
        loadKey(hid, KEY_FRIDGE, null),
        loadKey(hid, KEY_STAPLES, []),
      ]);
      if (cancelled) return;

      // Libraries saved before households lived inside the core blob.
      const savedLib = Array.isArray(storedLib) ? storedLib : core?.library;
      let lib = savedLib || []; // new households start with an empty library
      const savedWeeks = core?.weeks || [];
      let wks = mergeWeeks(savedWeeks);
      if (wks.length !== savedWeeks.length) firstRun.current = false; // save the cleaned-up history
      const thisWeekId = weekStartOf();
      let cur = storedWeek && storedWeek.id === thisWeekId ? { ...emptyWeek(thisWeekId), ...storedWeek } : null;

      // Roll the calendar over: archive last week's record, start clean.
      if (!cur && storedWeek && storedWeek.id) {
        const entries = (storedWeek.prepped || []).map((sid) => {
          const s = lib.find((x) => x.id === sid) || (storedWeek.suggestions || []).find((x) => x.id === sid);
          return s ? {
            snackId: sid, title: s.title, vegetable: s.vegetable,
            tier: s.tier, verdict: storedWeek.logs?.[sid] || null,
          } : null;
        }).filter(Boolean);
        if (entries.length || (storedWeek.selected || []).length) {
          wks = mergeWeeks([...wks, { id: storedWeek.id, entries }]);
          firstRun.current = false; // the archived week is new, so save it straight away
        }
        cur = null;
      }
      // Next week's plan, made ahead, becomes this week once its Monday arrives.
      if (!cur && storedNext && storedNext.id === thisWeekId) cur = { ...emptyWeek(thisWeekId), ...storedNext };
      const nextId = nextWeekId(thisWeekId);
      const nxt = storedNext && storedNext.id === nextId ? { ...emptyWeek(nextId), ...storedNext } : emptyWeek(nextId);

      setLibrary(lib);
      setWeeks(wks);
      setExposures(core?.exposures || computeExposures(wks));
      setWeek(upgradeMarks(cur || emptyWeek(thisWeekId), lib));
      setNextWeek(upgradeMarks(nxt, lib));
      setStaples(Array.isArray(storedStaples) ? storedStaples : []);
      setFridge({
        items: Array.isArray(storedFridge?.items) ? storedFridge.items : [],
        gone: Array.isArray(storedFridge?.gone) ? storedFridge.gone : [],
      });
      setSectionMemory(core?.sections || {});
      setReady(true);
    })();
    return () => { cancelled = true; };
  }, []);

  /* ------- persist ------- */
  const firstRun = useRef(true);
  useEffect(() => {
    if (!ready) return;
    // The first run after loading would only re-save what was just loaded, unless
    // the load archived last week (see the rollover above), which must be saved.
    if (firstRun.current) { firstRun.current = false; return; }
    saveKey(household.id, KEY_CORE, { weeks, exposures, sections: sectionMemory });
  }, [weeks, exposures, sectionMemory, ready]);

  useEffect(() => { if (ready) saveKey(household.id, KEY_LIBRARY, library); }, [library, ready]);
  useEffect(() => { if (ready) saveKey(household.id, KEY_WEEK, week); }, [week, ready]);
  useEffect(() => { if (ready) saveKey(household.id, KEY_NEXT, nextWeek); }, [nextWeek, ready]);
  useEffect(() => { if (ready) saveKey(household.id, KEY_FRIDGE, fridge); }, [fridge, ready]);
  useEffect(() => { if (ready) saveKey(household.id, KEY_STAPLES, staples); }, [staples, ready]);

  // Fridge ages are worked out from `now`; refresh it every few minutes and whenever
  // the app comes back to the foreground, so colors change without a reload.
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, 5 * 60000);
    const onVisible = () => { if (document.visibilityState === "visible") tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, []);

  // This week's leftovers follow the week: a recipe unmarked as cooked (or taken out
  // of the week) leaves the fridge, and a dinner moved to another day takes its new date.
  useEffect(() => {
    if (!ready) return;
    setFridge((f) => {
      let changed = false;
      const items = f.items.flatMap((i) => {
        if (i.weekId !== week.id) return [i];
        if (!week.prepped.includes(i.recipeId)) { changed = true; return []; }
        const at = week.cooked?.[i.recipeId]?.at;
        if (at && at !== i.cookedAt) { changed = true; return [{ ...i, cookedAt: at }]; }
        return [i];
      });
      return changed ? { ...f, items } : f;
    });
  }, [ready, week.id, week.prepped, week.cooked]);

  // A session whose recipe has since been deleted can't be finished; drop it.
  useEffect(() => {
    if (ready && cooking && !library.some((s) => s.id === cooking.id)) cookLater();
  }, [ready, cooking, library]);

  function computeExposures(wks, extra = []) {
    const out = {};
    for (const w of wks) for (const e of w.entries || []) {
      if (!e.vegetable) continue;
      out[e.vegetable] = (out[e.vegetable] || 0) + 1;
    }
    for (const e of extra) out[e.vegetable] = (out[e.vegetable] || 0) + 1;
    return out;
  }

  const flash = useCallback((msg) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2200);
  }, []);

  /* ------- suggestions ------- */

  // The week being planned on the Week tab. Cooking, prepping and rating always
  // apply to this week; next week can only be planned.
  const isNext = planWhich === "next";
  const plan = isNext ? nextWeek : week;
  const setPlan = isNext ? setNextWeek : setWeek;

  const suggestionPool = useMemo(() => poolOf(week, library), [week.suggestions, library]);
  const nextPool = useMemo(() => poolOf(nextWeek, library), [nextWeek.suggestions, library]);
  const planPool = isNext ? nextPool : suggestionPool;

  const selectedSnacks = useMemo(() => chosenOf(week, library, suggestionPool), [week.selected, library, suggestionPool]);
  const nextSelected = useMemo(() => chosenOf(nextWeek, library, nextPool), [nextWeek.selected, library, nextPool]);
  const planSelected = isNext ? nextSelected : selectedSnacks;

  // Tagged recipes are dinners; everything else is a snack. Snack suggestions never include dinners.
  const dinnerLibrary = useMemo(() => library.filter((s) => hasTag(s, DINNER_TAG)), [library]);
  const snackLibrary = useMemo(() => library.filter((s) => !hasTag(s, DINNER_TAG)), [library]);
  const plannedCount = DINNER_DAYS.filter((d) => library.some((s) => s.id === plan.dinners?.[d])).length;
  const snackCount = planSelected.filter((s) => !hasTag(s, DINNER_TAG)).length;

  async function buildWeek({ append = false } = {}) {
    setError(null);
    const week = plan, setWeek = setPlan; // suggestions go to the week being planned
    const libOnly = week.libraryOnly;
    const existing = append ? (week.suggestions || []) : [];
    const exclude = new Set(existing.map((s) => s.id));
    const total = 6;
    const need = append ? 3 : total;

    if (libOnly) {
      const picks = pickFromLibrary(snackLibrary, week.id, need, exclude);
      setWeek((w) => ({ ...w, suggestions: [...existing, ...picks] }));
      if (!picks.length) setError("Everything in the library was made too recently. Turn off library-only or add a recipe.");
      return;
    }

    const libCount = Math.ceil(need / 2);
    const picks = pickFromLibrary(snackLibrary, week.id, libCount, exclude);
    setWeek((w) => ({ ...w, suggestions: [...existing, ...picks] }));

    setBusy("ideas");
    try {
      const ideas = await generateIdeas({
        count: need - picks.length,
        library, weeks, exposures,
        avoidTitles: [...library.map((s) => s.title), ...existing.map((s) => s.title)],
      });
      setWeek((w) => ({ ...w, suggestions: [...existing, ...picks, ...ideas] }));
    } catch (e) {
      console.error("generateIdeas failed", e);
      setError(e.shown
        ? `${e.message} The library picks are below, and "Library only" still works.`
        : `Couldn't get new ideas (${e.message}). The library picks are below — try again, or add a recipe by URL.`);
    } finally {
      setBusy(null);
    }
  }

  // Plan a recipe as a single, double or triple batch for the week being planned.
  function setRecipeScale(id, x) {
    setPlan((w) => {
      const scale = { ...(w.scale || {}) };
      if (x > 1) scale[id] = x;
      else delete scale[id];
      return { ...w, scale };
    });
  }

  function toggleSelected(snack) {
    setPlan((w) => {
      const has = w.selected.includes(snack.id);
      return { ...(has ? dropScale(w, [snack.id]) : w), selected: has ? w.selected.filter((x) => x !== snack.id) : [...w.selected, snack.id],
               prepped: has ? w.prepped.filter((x) => x !== snack.id) : w.prepped };
    });
    // A generated idea earns its place in the library the moment it's chosen.
    if (!library.some((s) => s.id === snack.id) && !plan.selected.includes(snack.id)) {
      const { _reason, ...clean } = snack;
      setLibrary((lib) => [...lib, clean]);
    }
  }

  // The round checks. A dinner on a day counts as cooked on that day; anything else
  // counts as cooked now. Unmarking also takes it out of the fridge (see the sync above).
  function togglePrepped(id) {
    if (week.prepped.includes(id)) {
      setWeek((w) => {
        const cooked = { ...(w.cooked || {}) };
        delete cooked[id];
        return { ...w, prepped: w.prepped.filter((x) => x !== id), cooked };
      });
      return;
    }
    const dayAt = dinnerDayCookedAt(week, id);
    markCooked(id, dayAt ?? Date.now(), dayAt != null);
  }

  function markCooked(id, at, byDay) {
    setWeek((w) => (w.prepped.includes(id) ? w : {
      ...w, prepped: [...w.prepped, id], cooked: { ...(w.cooked || {}), [id]: { at, byDay } },
    }));
    const s = [...library, ...suggestionPool].find((x) => x.id === id);
    if (s && leftoversByDefault(s)) putInFridge(id, at);
  }

  /* ------- fridge ------- */

  // Dinners and weekend batch snacks leave leftovers unless the Log says otherwise.
  function leftoversByDefault(s) {
    return hasTag(s, DINNER_TAG) || s.tier === "batch" || Object.values(week.dinners || {}).includes(s.id);
  }

  function cookedAtFor(id) {
    return week.cooked?.[id]?.at ?? dinnerDayCookedAt(week, id) ?? Date.now();
  }

  // Put this week's leftovers of a recipe in the fridge. Leftovers already eaten or
  // tossed only come back when `restore` is set (the Log's "Put back").
  function putInFridge(id, at, restore = false) {
    const s = [...library, ...suggestionPool].find((x) => x.id === id);
    if (!s) return;
    const mine = (i) => i.recipeId === id && i.weekId === week.id;
    setFridge((f) => {
      if (f.items.some(mine)) return f;
      if (!restore && f.gone.some(mine)) return f;
      const item = {
        id: newId(), recipeId: id, weekId: week.id, title: s.title, vegetable: s.vegetable,
        dinner: hasTag(s, DINNER_TAG) || Object.values(week.dinners || {}).includes(id), cookedAt: at,
      };
      return { items: [...f.items, item], gone: f.gone.filter((g) => !mine(g)) };
    });
  }

  // The Log's "Leftovers in the fridge" box.
  function setLeftovers(id, on) {
    if (on) { putInFridge(id, cookedAtFor(id), true); return; }
    setFridge((f) => ({ ...f, items: f.items.filter((i) => !(i.recipeId === id && i.weekId === week.id)) }));
  }

  // Eaten or tossed: out of the fridge, kept on record for later waste stats.
  function clearFromFridge(itemId, outcome) {
    const item = fridge.items.find((i) => i.id === itemId);
    if (!item) return;
    setFridge((f) => ({
      items: f.items.filter((i) => i.id !== itemId),
      gone: [{ ...item, outcome, goneAt: Date.now() }, ...f.gone.filter((g) => g.id !== itemId)].slice(0, FRIDGE_GONE_KEEP),
    }));
    flash(outcome === "tossed" ? `Tossed ${item.title}` : `Ate the ${item.title}`);
  }

  /* ------- cooking ------- */

  function startCooking(id) {
    const c = { id, startedAt: Date.now() };
    saveCooking(c);
    setCooking(c);
  }

  // "Cook later" drops the start time; only a start-to-finish session is timed.
  function cookLater() {
    saveCooking(null);
    setCooking(null);
  }

  // "Finished" records the session's length on the recipe and marks it cooked.
  function finishCooking() {
    if (!cooking) return;
    const seconds = Math.max(1, Math.round((Date.now() - cooking.startedAt) / 1000));
    const { id } = cooking;
    setLibrary((lib) => lib.map((s) => (s.id === id ? { ...s, cookTimes: [...(s.cookTimes || []), seconds] } : s)));
    if (!week.prepped.includes(id)) markCooked(id, Date.now(), false);
    saveCooking(null);
    setCooking(null);
    flash(`Cooked in ${Math.max(1, Math.round(seconds / 60))} min`);
  }

  function logVerdict(snackId, verdict) {
    setWeek((w) => ({ ...w, logs: { ...w.logs, [snackId]: verdict } }));
    setLibrary((lib) => lib.map((s) => {
      if (s.id !== snackId) return s;
      const others = (s.ratings || []).filter((r) => r.weekId !== week.id);
      return { ...s, ratings: [...others, { weekId: week.id, verdict }], lastMadeWeek: week.id };
    }));
    const snack = [...library, ...suggestionPool].find((s) => s.id === snackId);
    if (snack) {
      setExposures((ex) => {
        const already = week.logs?.[snackId];
        if (already) return ex;
        return { ...ex, [snack.vegetable]: (ex[snack.vegetable] || 0) + 1 };
      });
      setWeeks((wks) => {
        const idx = wks.findIndex((w) => w.id === week.id);
        const entry = { snackId, title: snack.title, vegetable: snack.vegetable, tier: snack.tier, verdict };
        if (idx === -1) return [...wks, { id: week.id, entries: [entry] }];
        const copy = [...wks];
        const entries = (copy[idx].entries || []).filter((e) => e.snackId !== snackId);
        copy[idx] = { ...copy[idx], entries: [...entries, entry] };
        return copy;
      });
    }
  }

  function addToLibrary(snack) {
    setLibrary((lib) => [...lib, snack]);
    flash(`Saved ${snack.title}`);
    sortNewIngredients(snack.id, snack.ingredients);
  }

  // Hand-typed ingredients start with a keyword guess. Replace it with a
  // remembered section, or ask Claude once for names it hasn't seen. If
  // Claude can't be reached, the keyword guess stays.
  async function sortNewIngredients(snackId, ingredients) {
    const fresh = (ingredients || []).filter((i) => i.guessed);
    if (!fresh.length) return;
    const unknown = [...new Set(fresh.map((i) => i.name).filter((n) => !sectionMemory[sectionKey(n)]))];
    let learned = {};
    if (unknown.length) {
      try {
        learned = await sortIngredients(unknown);
        setSectionMemory((m) => ({ ...m, ...learned }));
      } catch (e) {
        console.error("sortIngredients failed", e);
      }
    }
    const lookup = { ...sectionMemory, ...learned };
    setLibrary((lib) => lib.map((s) => s.id !== snackId ? s : {
      ...s,
      ingredients: (s.ingredients || []).map((i) => {
        if (!i.guessed) return i;
        const { guessed, ...rest } = i;
        const section = lookup[sectionKey(i.name)];
        return section ? { ...rest, section } : rest;
      }),
    }));
  }

  // Shopping list drag and drop: put an ingredient in another section everywhere
  // it appears in the library, and remember it for ingredients typed later.
  function moveIngredientSection(name, section) {
    const n = normName(name);
    setLibrary((lib) => lib.map((s) => (s.ingredients || []).some((i) => normName(i.name) === n && i.section !== section)
      ? { ...s, ingredients: s.ingredients.map((i) => (normName(i.name) === n ? { ...i, section } : i)) }
      : s));
    setSectionMemory((m) => ({ ...m, [sectionKey(name)]: section }));
  }

  function toggleLibraryTag(id, tag) {
    setLibrary((lib) => lib.map((s) => {
      if (s.id !== id) return s;
      const tags = s.tags || [];
      return { ...s, tags: tags.includes(tag) ? tags.filter((t) => t !== tag) : [...tags, tag] };
    }));
  }

  // Edits flow to the Week tab too, since suggestions are looked up by id.
  function updateLibrarySnack(id, patch) {
    setLibrary((lib) => lib.map((s) => (s.id === id ? { ...s, ...patch } : s)));
    flash("Saved changes");
    sortNewIngredients(id, patch.ingredients);
  }

  // Pin a specific library snack to this week, and show it on the Week tab even
  // if it wasn't among the suggestions. Tapping again takes it back out.
  function toggleInWeek(snack) {
    const inWeek = plan.selected.includes(snack.id);
    const which = isNext ? "next week" : "this week";
    setPlan((w) => {
      if (inWeek) return withoutRecipe(w, snack.id);
      const shown = w.suggestions.some((s) => s.id === snack.id);
      return {
        ...w,
        selected: [...w.selected, snack.id],
        suggestions: shown ? w.suggestions : [{ ...snack, _reason: "Added from library" }, ...w.suggestions],
      };
    });
    flash(inWeek ? `Removed ${snack.title} from ${which}` : `Added ${snack.title} to ${which}`);
  }

  /* ------- dinners ------- */

  // Put a dinner on a day (replacing whatever was there). It joins `selected` so
  // the shopping list and Log pick it up like any other chosen recipe.
  // `scale` (from the Library's day picker) sets the batch size as it's added.
  function assignDinner(day, snack, scale) {
    setPlan((w) => {
      const dinners = { ...(w.dinners || {}), [day]: snack.id };
      const prev = (w.dinners || {})[day];
      let next = { ...w, dinners };
      if (scale) {
        const sc = { ...(w.scale || {}) };
        if (scale > 1) sc[snack.id] = scale;
        else delete sc[snack.id];
        next = { ...next, scale: sc };
      }
      if (!next.selected.includes(snack.id)) next = { ...next, selected: [...next.selected, snack.id] };
      if (prev && prev !== snack.id && !Object.values(dinners).includes(prev)) {
        next = { ...dropScale(next, [prev]), selected: next.selected.filter((x) => x !== prev), prepped: next.prepped.filter((x) => x !== prev) };
      }
      return redateDinners(next);
    });
  }

  function clearDinner(day) {
    setPlan((w) => {
      const prev = (w.dinners || {})[day];
      if (!prev) return w;
      const dinners = { ...w.dinners };
      delete dinners[day];
      return Object.values(dinners).includes(prev)
        ? redateDinners({ ...w, dinners })
        : { ...dropScale(w, [prev]), dinners, selected: w.selected.filter((x) => x !== prev), prepped: w.prepped.filter((x) => x !== prev) };
    });
  }

  // Empty every weekday. The dinners also leave the week's chosen and cooked lists;
  // ratings already logged stay in History and on the recipes.
  function clearDinnersWeek() {
    setPlan((w) => {
      const ids = new Set(Object.values(w.dinners || {}));
      return {
        ...dropScale(w, [...ids]),
        dinners: {},
        selected: w.selected.filter((x) => !ids.has(x)),
        prepped: w.prepped.filter((x) => !ids.has(x)),
      };
    });
    flash(isNext ? "Cleared next week's dinners" : "Cleared the week's dinners");
  }

  // Fill every empty weekday from the library's dinners, using the same cooldown and
  // variety rules as snack suggestions.
  function fillDinners() {
    const week = plan, setWeek = setPlan;
    const dinners = week.dinners || {};
    const empty = DINNER_DAYS.filter((d) => !library.some((s) => s.id === dinners[d]));
    const planned = new Set(Object.values(dinners));
    const picks = pickFromLibrary(dinnerLibrary, week.id, empty.length, planned);
    if (!picks.length) {
      setError("No dinners left to suggest. Everything tagged Weekday dinner is already planned or was made too recently. Add more dinners to the library.");
      return;
    }
    setError(null);
    setWeek((w) => {
      const next = { ...(w.dinners || {}) };
      const selected = [...w.selected];
      empty.slice(0, picks.length).forEach((day, i) => {
        next[day] = picks[i].id;
        if (!selected.includes(picks[i].id)) selected.push(picks[i].id);
      });
      return { ...w, dinners: next, selected };
    });
    flash(picks.length < empty.length ? `Filled ${picks.length} of ${empty.length} empty days` : "Filled the empty days");
  }

  function removeFromLibrary(id) {
    setLibrary((lib) => lib.filter((s) => s.id !== id));
    const drop = (w) => ({ ...withoutRecipe(w, id), suggestions: w.suggestions.filter((s) => s.id !== id) });
    setWeek(drop);
    setNextWeek(drop);
  }

  const needsLogging = useMemo(
    () => week.prepped.filter((id) => !week.logs?.[id]).length,
    [week.prepped, week.logs]
  );

  const goingBad = fridge.items.filter((i) => fridgeLevel(i.cookedAt, now) === "bad").length;

  const shopLists = [
    { id: "this", label: "This week", snacks: selectedSnacks.map(withScale(week)), week, setWeek },
    { id: "next", label: "Next week", snacks: nextSelected.map(withScale(nextWeek)), week: nextWeek, setWeek: setNextWeek },
  ];

  if (!ready) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-blush">
        <Loader2 className="animate-spin text-muted" size={22} />
      </div>
    );
  }

  const TABS = [
    { id: "week", label: "Week", icon: Carrot, badge: 0 },
    { id: "list", label: "List", icon: ShoppingBasket, badge: 0 },
    { id: "log", label: "Log", icon: ClipboardCheck, badge: needsLogging },
    { id: "fridge", label: "Fridge", icon: Refrigerator, badge: goingBad },
    { id: "library", label: "Library", icon: BookMarked, badge: 0 },
    { id: "history", label: "History", icon: TrendingUp, badge: 0 },
  ];

  return (
    <div className="min-h-screen bg-blush text-ink">
      <div className="mx-auto pb-32" style={{ maxWidth: 560 }}>

        <header className="px-5 pt-7 pb-4">
          <div className="flex items-end justify-between gap-3">
            <div>
              <div className="text-[13px] font-extrabold text-muted mb-1.5">
                {prettyWeek(tab === "week" || tab === "library" ? plan.id : week.id)}
                <button onClick={() => setHouseholdOpen(true)} className="ml-3 text-xs font-bold underline">
                  {household.name}
                </button>
              </div>
              <h1 className="font-display text-[34px] leading-none font-semibold tracking-tight">
                {tab === "week" && "Our week"}
                {tab === "list" && "Shopping list"}
                {tab === "log" && "How'd it go?"}
                {tab === "fridge" && "In the fridge"}
                {tab === "library" && "Library"}
                {tab === "history" && "History"}
              </h1>
            </div>
            {tab === "week" && weekMode === "dinners" && (
              <span className="rounded-full bg-butter border-2 border-ink shadow-sticker-sm px-3 py-1.5 text-[13px] font-extrabold whitespace-nowrap">
                {plannedCount} of {DINNER_DAYS.length} planned
              </span>
            )}
            {tab === "week" && weekMode === "snacks" && snackCount > 0 && (
              <span className="rounded-full bg-butter border-2 border-ink shadow-sticker-sm px-3 py-1.5 text-[13px] font-extrabold whitespace-nowrap">
                {snackCount} snack{snackCount === 1 ? "" : "s"} chosen
              </span>
            )}
            {tab === "list" && shopLists.some((l) => listView.show.includes(l.id) && hasListItems(l)) && (
              <button onClick={() => copyList(shopLists, listView, flash)} className="btn-plain shadow-sticker-sm text-sm shrink-0">
                <Copy size={15} /> Copy
              </button>
            )}
            {tab === "fridge" && fridge.items.length > 0 && (
              <span className="rounded-full bg-butter border-2 border-ink shadow-sticker-sm px-3 py-1.5 text-[13px] font-extrabold whitespace-nowrap">
                {fridge.items.length} leftover{fridge.items.length === 1 ? "" : "s"}
              </span>
            )}
            {tab === "log" && needsLogging > 0 && (
              <span className="rounded-full bg-butter border-2 border-ink shadow-sticker-sm px-3 py-1.5 text-[13px] font-extrabold whitespace-nowrap">
                {needsLogging} to rate
              </span>
            )}
          </div>
        </header>

        {!storageOk && (
          <div className="mx-5 mb-3 rounded-2xl border-2 border-ink bg-butter px-4 py-3 text-sm font-bold">
            Supabase isn't configured, so nothing will be saved between visits. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.
          </div>
        )}

        {error && (
          <div className="mx-5 mb-3 rounded-2xl border-2 border-ink bg-peach px-4 py-3 text-sm font-bold flex items-start gap-2">
            <span className="flex-1">{error}</span>
            <button onClick={() => setError(null)} aria-label="Dismiss" className="w-8 h-8 -m-1 flex items-center justify-center"><X size={16} /></button>
          </div>
        )}

        {tab === "week" && (
          <WeekView
            mode={weekMode} setMode={setWeekMode}
            planWhich={planWhich} setPlanWhich={setPlanWhich}
            week={plan} setWeek={setPlan} pool={planPool} busy={busy}
            library={library} dinnerLibrary={dinnerLibrary}
            onBuild={buildWeek} onToggleSelect={toggleSelected} onTogglePrepped={togglePrepped}
            onStartCooking={isNext ? null : startCooking}
            onAssignDinner={assignDinner} onClearDinner={clearDinner} onFillDinners={fillDinners}
            onClearDinnersWeek={clearDinnersWeek} onScale={setRecipeScale}
            onGoToLibrary={() => setTab("library")}
            selectedCount={plan.selected.length} onGoToList={() => setTab("list")}
          />
        )}

        {tab === "list" && (
          <ShoppingView
            lists={shopLists} view={listView} setView={setListView}
            onMoveIngredient={moveIngredientSection}
            staples={staples} setStaples={setStaples} sectionMemory={sectionMemory}
            onGoToWeek={(which) => { if (which === "this" || which === "next") setPlanWhich(which); setTab("week"); }}
          />
        )}

        {tab === "log" && (
          <LogView
            week={week} pool={[...library, ...suggestionPool]}
            onTogglePrepped={togglePrepped} onLog={logVerdict}
            fridge={fridge} onLeftovers={setLeftovers}
            onGoToWeek={() => setTab("week")}
          />
        )}

        {tab === "fridge" && (
          <FridgeView items={fridge.items} now={now} onClear={clearFromFridge} />
        )}

        {tab === "library" && (
          <LibraryView
            library={library} onAdd={addToLibrary} onRemove={removeFromLibrary} onUpdate={updateLibrarySnack}
            week={plan} isNext={isNext} selectedIds={plan.selected} onToggleInWeek={toggleInWeek} onToggleTag={toggleLibraryTag}
            onAssignDinner={assignDinner} onCookNow={startCooking}
            householdName={household.name} showShared={household.show_shared}
            busy={busy} setBusy={setBusy} flash={flash}
          />
        )}

        {tab === "history" && (
          <HistoryView weeks={weeks} exposures={exposures} library={library} />
        )}
      </div>

      {cooking && library.some((s) => s.id === cooking.id) && (
        <CookingScreen
          snack={library.find((s) => s.id === cooking.id)} startedAt={cooking.startedAt}
          initialScale={scaleOf(week, cooking.id)}
          onFinish={finishCooking} onLater={cookLater} onSaveMethod={updateLibrarySnack}
        />
      )}

      <Sheet open={householdOpen} onClose={() => setHouseholdOpen(false)} title="Household">
        <HouseholdPanel household={household} userId={userId} onChange={onHouseholdChange} onSignOut={onSignOut} flash={flash} />
      </Sheet>

      {toast && (
        <div className="fixed left-0 right-0 flex justify-center z-[70] px-5" style={{ bottom: 100 }}>
          <div className="px-4 py-2.5 rounded-full text-sm font-bold bg-ink text-white shadow-sticker">
            {toast}
          </div>
        </div>
      )}

      <nav className="fixed bottom-0 left-0 right-0 px-5 pb-4 z-30 pointer-events-none">
        <div className="mx-auto flex items-center gap-0.5 p-1.5 rounded-[28px] bg-ink pointer-events-auto" style={{ maxWidth: 520 }}>
          {TABS.map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button key={t.id} onClick={() => setTab(t.id)}
                      aria-label={t.label} aria-current={active ? "page" : undefined}
                      className={`relative min-h-[48px] rounded-[22px] flex items-center justify-center gap-1.5 ${
                        active ? "flex-[1.6] bg-peach text-ink" : "flex-1 text-blush"
                      }`}>
                <Icon size={active ? 20 : 22} strokeWidth={active ? 2.2 : 1.9} />
                {active && <span className="font-display text-sm font-semibold">{t.label}</span>}
                {t.badge > 0 && (
                  <span className="absolute -top-1 right-1 rounded-full bg-berry text-white border-2 border-ink flex items-center justify-center text-[10px] font-extrabold"
                        style={{ minWidth: 20, height: 20 }}>
                    {t.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

/* -------------------------------------------------------------- week view */

function WeekView({
  mode, setMode, planWhich, setPlanWhich, week, setWeek, pool, busy, library, dinnerLibrary,
  onBuild, onToggleSelect, onTogglePrepped, onStartCooking, onAssignDinner, onClearDinner, onFillDinners,
  onClearDinnersWeek, onScale, onGoToLibrary, selectedCount, onGoToList,
}) {
  const isNext = planWhich === "next";
  // "Chosen" filters the snack list, but sits up here beside the week pills so the
  // snack tier filters below fit on one line.
  const [chosenOnly, setChosenOnly] = useState(false);
  const snackPool = useMemo(() => pool.filter((s) => !hasTag(s, DINNER_TAG)), [pool]);
  // Every snack chosen this week, even one a later "New set" dropped from the suggestions.
  const chosen = useMemo(() => {
    const byId = new Map([...library, ...pool].map((s) => [s.id, s]));
    return week.selected.map((id) => byId.get(id)).filter((s) => s && !hasTag(s, DINNER_TAG));
  }, [week.selected, library, pool]);
  const showChosen = mode === "snacks" && (snackPool.length > 0 || chosen.length > 0);
  return (
    <div>
      <div className="px-5 mb-3 flex gap-2">
        {[["this", "This week"], ["next", "Next week"]].map(([id, label]) => (
          <Pill key={id} compact active={planWhich === id} onClick={() => setPlanWhich(id)}>{label}</Pill>
        ))}
        {showChosen && (
          <span className="ml-auto">
            <Pill compact active={chosenOnly} onClick={() => setChosenOnly((v) => !v)}>
              Chosen ({chosen.length})
            </Pill>
          </span>
        )}
      </div>
      <div className="px-5 mb-4">
        <div className="flex p-[3px] bg-white border-2 border-ink rounded-[18px] shadow-sticker">
          {[["dinners", "Dinners"], ["snacks", "Snacks"]].map(([id, label]) => (
            <button key={id} onClick={() => setMode(id)} aria-pressed={mode === id}
                    className={`flex-1 min-h-[44px] rounded-[14px] font-display text-base font-semibold ${
                      mode === id ? "bg-berry text-white" : "text-ink"
                    }`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {mode === "dinners" ? (
        <DinnersView
          week={week} isNext={isNext} library={library} dinnerLibrary={dinnerLibrary}
          onAssign={onAssignDinner} onClear={onClearDinner} onFill={onFillDinners}
          onClearWeek={onClearDinnersWeek} onScale={onScale}
          onTogglePrepped={onTogglePrepped} onStartCooking={onStartCooking} onGoToLibrary={onGoToLibrary}
        />
      ) : (
        <SnacksView
          week={week} isNext={isNext} setWeek={setWeek} pool={snackPool} chosen={chosen} chosenOnly={chosenOnly} busy={busy}
          onBuild={onBuild} onToggleSelect={onToggleSelect} onTogglePrepped={onTogglePrepped}
          onStartCooking={onStartCooking} onScale={onScale}
        />
      )}

      {selectedCount > 0 && (
        <div className="px-5">
          <button
            onClick={onGoToList}
            className="sticker w-full mt-4 min-h-[56px] px-4 font-display text-base font-semibold flex items-center gap-2.5"
          >
            <ShoppingBasket size={22} />
            <span className="flex-1 text-left">See the shopping list</span>
            <ChevronRight size={20} />
          </button>
        </div>
      )}
    </div>
  );
}

/* ---- batch size: plan a recipe as a double or triple batch */

// 1x / 2x / 3x, as on the cooking screen. Multiplies the recipe's ingredients on
// the shopping list and opens the cooking screen at that size.
function ScalePicker({ value, onChange, label = "Batch" }) {
  return (
    <div className="flex items-center gap-1.5" role="group" aria-label={`${label} size`}>
      <span className="text-xs font-extrabold mr-auto pr-1">{label}</span>
      {/* Not <Pill>: its butter "on" colour vanishes on the butter Tonight card and sheet header. */}
      {[1, 2, 3].map((x) => (
        <button key={x} onClick={() => onChange(x)} aria-pressed={value === x}
                className={`min-h-[44px] min-w-[44px] px-3 rounded-full border-2 border-ink text-[13px] font-extrabold ${
                  value === x ? "bg-berry text-white shadow-sticker-sm" : "bg-white"
                }`}>
          {x}×
        </button>
      ))}
    </div>
  );
}

const ScaleChip = ({ x }) => (x > 1 ? <span className="chip bg-white border-2 border-ink">×{x}</span> : null);

/* ---- dinners: Tonight card, one tile per weekday, and a picker */

const TILE_BG = ["bg-peach", "bg-mint", "bg-butter"];

function DinnersView({ week, isNext, library, dinnerLibrary, onAssign, onClear, onFill, onClearWeek, onScale, onTogglePrepped, onStartCooking, onGoToLibrary }) {
  const [pickDay, setPickDay] = useState(null); // weekday being filled or swapped
  const [confirmClear, setConfirmClear] = useState(false);
  const byId = useMemo(() => new Map(library.map((s) => [s.id, s])), [library]);
  const dinners = week.dinners || {};
  const dinnerOf = (d) => byId.get(dinners[d]) || null;

  const today = todayIndex();
  // Next week has no "tonight": every day is a tile, and nothing can be marked cooked yet.
  const tonight = !isNext && DINNER_DAYS.includes(today) ? today : null;
  const tileDays = DINNER_DAYS.filter((d) => d !== tonight);
  const emptyCount = DINNER_DAYS.filter((d) => !dinnerOf(d)).length;
  const plannedCount = DINNER_DAYS.length - emptyCount;

  function cookedNote(s) {
    const v = week.logs?.[s.id];
    return v ? <span className={`chip text-ink ${VERDICTS[v].bg}`}>{VERDICTS[v].label}</span> : null;
  }

  return (
    <div className="px-5">
      {!dinnerLibrary.length && (
        <div className="sticker bg-butter p-4 mb-4">
          <p className="text-[15px] font-bold leading-relaxed">
            Dinners come from your library. Add a recipe and tag it Weekday dinner, then plan it here.
          </p>
          <button onClick={onGoToLibrary} className="btn-primary mt-3">Open the library</button>
        </div>
      )}

      {!!dinnerLibrary.length && emptyCount > 0 && (
        <button onClick={onFill} className="btn-plain shadow-sticker-sm w-full mb-4">
          <Sparkles size={16} /> Fill empty days from my library
        </button>
      )}

      {tonight !== null && (() => {
        const s = dinnerOf(tonight);
        const info = dayInfo(week.id, tonight);
        const cooked = !!s && week.prepped.includes(s.id);
        if (!s) {
          return (
            <article className="sticker bg-butter shadow-sticker-lg p-3.5 mb-4 flex flex-col gap-3">
              <span className="self-start bg-white border-2 border-ink rounded-full px-3 py-0.5 font-display text-sm font-semibold">
                Tonight · {info.short} {info.date}
              </span>
              <h2 className="font-display text-2xl font-semibold leading-tight">Nothing planned for tonight</h2>
              <button onClick={() => setPickDay(tonight)} className="btn-primary w-full">Pick a dinner</button>
            </article>
          );
        }
        return (
          <article className="sticker bg-butter shadow-sticker-lg p-3.5 mb-4 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="bg-white border-2 border-ink rounded-full px-3 py-0.5 font-display text-sm font-semibold">
                Tonight · {info.short} {info.date}
              </span>
              <TagChip />
            </div>
            <div className="flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <h2 className="font-display text-2xl font-semibold leading-tight">{s.title}</h2>
                <div className="flex items-center gap-2 flex-wrap mt-1.5 text-xs font-extrabold">
                  {!!cookMinutes(s) && <span className="inline-flex items-center gap-1"><Clock size={12} /> {cookMinutes(s)} min</span>}
                  <ScaleChip x={scaleOf(week, s.id)} />
                  {cookedNote(s)}
                </div>
              </div>
              <svg width="64" height="64" viewBox="0 0 64 64" fill="none" stroke="rgb(var(--ink))" strokeWidth="2.2"
                   strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
                <circle cx="32" cy="32" r="27" fill="#FFFFFF" /><circle cx="32" cy="32" r="17" />
                <path d="M26 35c0-6 4-10 10-10 0 6-4 10-10 10z" fill="#9BCFA8" /><path d="M26 35l7-7" />
              </svg>
            </div>
            {!cooked && <ScalePicker value={scaleOf(week, s.id)} onChange={(x) => onScale(s.id, x)} />}
            <div className="flex gap-2">
              <button onClick={() => setPickDay(tonight)} className="btn-plain flex-1">Swap dinner</button>
              {cooked ? (
                <button onClick={() => onTogglePrepped(s.id)} aria-pressed className="btn bg-white text-ink flex-1">
                  <Check size={16} strokeWidth={3} /> Cooked
                </button>
              ) : (
                <button onClick={() => onStartCooking(s.id)} className="btn-primary flex-1">Start Cooking</button>
              )}
            </div>
          </article>
        );
      })()}

      <div className="grid grid-cols-2 gap-3">
        {tileDays.map((d) => {
          const s = dinnerOf(d);
          const info = dayInfo(week.id, d);
          if (!s) {
            return (
              <button key={d} onClick={() => setPickDay(d)} aria-label={`Add a dinner for ${info.long}`}
                      className="min-h-[148px] border-2 border-dashed border-dim rounded-[22px] p-2.5 pl-3 flex flex-col items-start gap-1.5 text-left">
                <span className="bg-white border-2 border-ink rounded-full px-2.5 py-0.5 font-display text-sm font-semibold">
                  {info.short} {info.date}
                </span>
                <span className="m-auto flex flex-col items-center gap-1.5 font-display text-[15px] font-semibold">
                  <span className="w-10 h-10 rounded-full bg-berry text-white flex items-center justify-center">
                    <Plus size={20} strokeWidth={2.6} />
                  </span>
                  Add a dinner
                </span>
              </button>
            );
          }
          const cooked = !isNext && week.prepped.includes(s.id);
          return (
            <article key={d}
                     className={`min-h-[148px] border-2 border-ink rounded-[22px] shadow-sticker p-2.5 pl-3 flex flex-col gap-1.5 ${cooked ? "bg-white" : TILE_BG[d % TILE_BG.length]}`}>
              <div className="flex items-center justify-between">
                <span className={`border-2 border-ink rounded-full px-2.5 py-0.5 font-display text-sm font-semibold ${cooked ? "bg-peach" : "bg-white"}`}>
                  {info.short} {info.date}
                </span>
                {!isNext && (
                  <CheckCircle on={cooked} onClick={() => onTogglePrepped(s.id)} size={40}
                               label={cooked ? `Unmark ${info.long} dinner as cooked` : `Mark ${info.long} dinner as cooked`} />
                )}
              </div>
              <button onClick={() => setPickDay(d)} aria-label={`${s.title}, ${info.long}. Change dinner`}
                      className="text-left font-display text-[15px] font-semibold leading-tight">
                {s.title}
              </button>
              <div className="mt-auto text-xs font-extrabold flex items-center gap-1.5 flex-wrap">
                {cookedNote(s) || (!!cookMinutes(s) && <span>{cookMinutes(s)} min</span>)}
                <ScaleChip x={scaleOf(week, s.id)} />
              </div>
            </article>
          );
        })}
      </div>

      {plannedCount > 0 && (
        confirmClear ? (
          <div className="sticker bg-peach p-3.5 mt-4">
            <p className="text-[15px] font-bold">
              Clear {plannedCount === 1 ? "the planned dinner" : `all ${plannedCount} planned dinners`}?
            </p>
            <div className="flex gap-2 mt-3">
              <button onClick={() => setConfirmClear(false)} className="btn-plain flex-1">Keep them</button>
              <button onClick={() => { onClearWeek(); setConfirmClear(false); }} className="btn-primary flex-1">
                {isNext ? "Clear next week" : "Clear week"}
              </button>
            </div>
          </div>
        ) : (
          <button onClick={() => setConfirmClear(true)}
                  className="mt-4 w-full min-h-[48px] rounded-[18px] border-2 border-dashed border-dim font-display text-[15px] font-semibold flex items-center justify-center gap-1.5">
            <Trash2 size={16} /> {isNext ? "Clear next week" : "Clear week"}
          </button>
        )
      )}

      <Sheet
        open={pickDay !== null} onClose={() => setPickDay(null)}
        title={pickDay === null ? "" : `Dinner for ${dayInfo(week.id, pickDay).long}`}
      >
        {pickDay !== null && (
          <DinnerPicker
            dinners={dinnerLibrary} week={week} day={pickDay} current={dinnerOf(pickDay)} onScale={onScale}
            onPick={(s) => { onAssign(pickDay, s); setPickDay(null); }}
            onClear={() => { onClear(pickDay); setPickDay(null); }}
            onGoToLibrary={() => { setPickDay(null); onGoToLibrary(); }}
          />
        )}
      </Sheet>
    </div>
  );
}

function DinnerPicker({ dinners, week, day, current, onScale, onPick, onClear, onGoToLibrary }) {
  if (!dinners.length) {
    return (
      <div className="text-center">
        <p className="text-[15px] font-bold text-muted leading-relaxed">
          No dinners in the library yet. Add a recipe and tag it Weekday dinner.
        </p>
        <button onClick={onGoToLibrary} className="btn-primary mt-4">Open the library</button>
      </div>
    );
  }

  // Dinners already planned on another day sink to the bottom.
  const plannedDay = (id) => DINNER_DAYS.find((d) => (week.dinners || {})[d] === id);
  const sorted = [...dinners].sort((a, b) => {
    const pa = plannedDay(a.id) != null ? 1 : 0;
    const pb = plannedDay(b.id) != null ? 1 : 0;
    return pa - pb || a.title.localeCompare(b.title);
  });

  return (
    <div className="space-y-2.5">
      {current && (
        <div className="sticker bg-butter px-4 py-3 mb-1">
          <p className="font-display text-base font-semibold leading-tight mb-2">{current.title}</p>
          <ScalePicker value={scaleOf(week, current.id)} onChange={(x) => onScale(current.id, x)} label="How much to make" />
          <p className="text-xs font-bold text-muted mt-2">Or pick a different dinner below.</p>
        </div>
      )}
      {sorted.map((s) => {
        const pd = plannedDay(s.id);
        const isCurrent = current && current.id === s.id;
        const last = lastVerdict(s);
        return (
          <button key={s.id} onClick={() => onPick(s)}
                  className={`sticker w-full text-left px-4 py-3 flex items-center gap-3 ${isCurrent ? "bg-mint" : ""}`}>
            <div className="flex-1 min-w-0">
              <span className="font-display text-base font-semibold leading-tight block">{s.title}</span>
              <span className="flex items-center gap-2 flex-wrap mt-1 text-xs font-extrabold">
                {!!cookMinutes(s) && <span>{cookMinutes(s)} min</span>}
                {last && <span style={{ color: VERDICTS[last].tone }}>{VERDICTS[last].label.toLowerCase()} last time</span>}
                {s.lastMadeWeek && <span className="text-muted">made week of {prettyWeek(s.lastMadeWeek)}</span>}
              </span>
            </div>
            {isCurrent
              ? <Check size={20} strokeWidth={3} />
              : pd != null && <span className="chip bg-butter">{dayInfo(week.id, pd).short}</span>}
          </button>
        );
      })}
      {current && (
        <button onClick={onClear} className="btn-plain w-full mt-2">
          Clear {dayInfo(week.id, day).long}
        </button>
      )}
    </div>
  );
}

/* ---- snacks: the suggestion list */

// `pool` is already snacks only; `chosen` and `chosenOnly` come from WeekView,
// which shows the Chosen pill beside the week pills.
function SnacksView({ week, isNext, setWeek, pool, chosen, chosenOnly, busy, onBuild, onToggleSelect, onTogglePrepped, onStartCooking, onScale }) {
  const [tierFilter, setTierFilter] = useState([]);

  const base = chosenOnly ? chosen : pool;
  const shown = base.filter((s) => !tierFilter.length || tierFilter.includes(s.tier));

  function toggleTier(t) {
    setTierFilter((f) => (f.includes(t) ? f.filter((x) => x !== t) : [...f, t]));
  }

  return (
    <div className="px-5">
      <div className="flex items-center justify-between gap-3 mb-4">
        <button
          onClick={() => setWeek((w) => ({ ...w, libraryOnly: !w.libraryOnly }))}
          role="switch" aria-checked={!!week.libraryOnly}
          className="min-h-[44px] flex items-center gap-2 text-sm font-extrabold"
        >
          <span
            className={`rounded-full border-2 border-ink flex items-center p-0.5 transition-colors ${week.libraryOnly ? "bg-berry justify-end" : "bg-peach justify-start"}`}
            style={{ width: 46, height: 28 }}
          >
            <span className="bg-white rounded-full border-2 border-ink block" style={{ width: 20, height: 20 }} />
          </span>
          Library only
        </button>

        <button
          onClick={() => onBuild({ append: false })}
          disabled={busy === "ideas"}
          className="btn-primary"
          style={{ opacity: busy === "ideas" ? 0.6 : 1 }}
        >
          {busy === "ideas" ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}
          {pool.length ? "New set" : "Suggest snacks"}
        </button>
      </div>

      {(pool.length > 0 || chosen.length > 0) && (
        <div className="flex gap-2 mb-4 py-1">
          {TIER_ORDER.map((t) => (
            <Pill key={t} compact fill active={tierFilter.includes(t)} onClick={() => toggleTier(t)}>
              {TIERS[t].label}
            </Pill>
          ))}
        </div>
      )}

      {!base.length && (
        <Empty icon={Carrot}>
          {chosenOnly
            ? `No snacks chosen for ${isNext ? "next" : "this"} week yet. Turn off the Chosen filter and tick the ones you want.`
            : "Nothing planned yet. Suggestions pull half from your library and half from new ideas, skipping anything you made in the last few weeks."}
        </Empty>
      )}

      <div className="space-y-3.5">
        {shown.map((s) => (
          <SnackCard
            key={s.id} snack={s}
            selected={week.selected.includes(s.id)}
            prepped={week.prepped.includes(s.id)}
            onSelect={() => onToggleSelect(s)}
            onPrepped={() => onTogglePrepped(s.id)}
            onStartCooking={onStartCooking && (() => onStartCooking(s.id))}
            scale={scaleOf(week, s.id)} onScale={(x) => onScale(s.id, x)}
          />
        ))}
      </div>

      {busy === "ideas" && (
        <div className="flex items-center gap-2 justify-center py-6 text-sm font-bold text-muted">
          <Loader2 size={16} className="animate-spin" /> Thinking up new ideas
        </div>
      )}

      {pool.length > 0 && !chosenOnly && busy !== "ideas" && (
        <button
          onClick={() => onBuild({ append: true })}
          className="w-full mt-4 min-h-[48px] rounded-[18px] border-2 border-dashed border-dim font-display text-[15px] font-semibold flex items-center justify-center gap-1.5"
        >
          <Plus size={16} /> More ideas
        </button>
      )}

    </div>
  );
}

function SnackCard({ snack, selected, prepped, onSelect, onPrepped, onStartCooking, scale = 1, onScale }) {
  const [open, setOpen] = useState(false);
  const avg = avgScore(snack);
  const last = lastVerdict(snack);

  return (
    <div className={`border-2 border-ink rounded-[22px] shadow-sticker ${selected ? "bg-mint" : "bg-white"}`}>
      <div className="flex items-start gap-3 p-3.5">
        <CheckCircle on={selected} onClick={onSelect}
                     label={selected ? `Remove ${snack.title} from this week` : `Choose ${snack.title}`} />

        <div className="flex-1 min-w-0">
          <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="text-left w-full">
            <div className="flex items-start justify-between gap-2">
              <h3 className="font-display text-base font-semibold leading-tight">{snack.title}</h3>
              {open ? <ChevronDown size={18} className="shrink-0 mt-0.5" />
                    : <ChevronRight size={18} className="shrink-0 mt-0.5" />}
            </div>
            <div className="flex items-center gap-2 flex-wrap mt-1.5 text-xs font-extrabold">
              <span className="inline-flex items-center gap-1.5">
                <VegDot veg={snack.vegetable} /> {snack.vegetable}
              </span>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <Clock size={12} />
                {snack.tier === "grab" ? "grab and go"
                  : cookMinutes(snack) ? `${cookMinutes(snack)} min` : (TIERS[snack.tier]?.label.toLowerCase() || "no prep time")}
              </span>
              {hasTag(snack, DINNER_TAG) && <TagChip />}
              {selected && <ScaleChip x={scale} />}
              {last && (
                <>
                  <span>·</span>
                  <span style={{ color: VERDICTS[last].tone }}>{VERDICTS[last].label.toLowerCase()} last time</span>
                </>
              )}
            </div>
            {snack._reason && (
              <p className="text-xs font-extrabold mt-2 inline-flex items-center gap-1 chip bg-butter">
                <Sparkles size={12} /> {snack._reason}
              </p>
            )}
            {!snack._reason && last === "refused" && (
              <p className="text-xs font-bold mt-1.5 text-muted">
                Back for another go — it can take ten tries.
              </p>
            )}
          </button>

          {open && (
            <div className="mt-3">
              {snack.steps && <p className="text-[13px] font-semibold leading-relaxed">{snack.steps}</p>}
              {!!(snack.ingredients || []).length && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {snack.ingredients.map((i, n) => (
                    <span key={n} className="chip bg-white">{ingredientLine(i)}</span>
                  ))}
                </div>
              )}
              {snack.url && (
                <a href={snack.url} target="_blank" rel="noreferrer"
                   className="inline-flex items-center gap-1 text-xs font-extrabold mt-2 underline">
                  <Link2 size={12} /> recipe
                </a>
              )}
              {selected && onScale && !prepped && (
                <div className="mt-3"><ScalePicker value={scale} onChange={onScale} /></div>
              )}
            </div>
          )}

          {selected && onStartCooking && (prepped ? (
            <button onClick={onPrepped} aria-pressed className="btn mt-3 w-full text-sm bg-berry text-white shadow-sticker-sm">
              <Check size={15} strokeWidth={3} /> Prepped
            </button>
          ) : (
            <button onClick={onStartCooking} className="btn mt-3 w-full text-sm bg-white text-ink">Start Cooking</button>
          ))}
        </div>
      </div>
    </div>
  );
}

/* --------------------------------------------------------- cooking screen */

// Full-screen recipe with the ingredients first. The only ways out are Finished
// (records the time) and Cook Later (forgets the start).
function CookingScreen({ snack, startedAt, initialScale = 1, onFinish, onLater, onSaveMethod }) {
  const [now, setNow] = useState(Date.now());
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState(null);
  const [scale, setScale] = useState(initialScale); // 1x, 2x or 3x the ingredient quantities; starts at the planned batch size
  const [awake] = useState(loadAwake);
  useWakeLock(awake);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const stepLines = (snack.method || "").split("\n")
    .map((l) => l.replace(/^\s*(?:step\s*)?\d+\s*[.):-]\s+/i, "").trim())
    .filter(Boolean);

  async function loadFull() {
    setLoading(true);
    setErr(null);
    try {
      onSaveMethod(snack.id, { method: await fetchMethod(snack.url) });
    } catch (e) {
      setErr(e.shown ? e.message : `Couldn't load the full recipe (${e.message}).`);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] bg-blush overflow-y-auto" role="dialog" aria-modal="true" aria-label={`Cooking ${snack.title}`}>
      <div className="mx-auto px-5 pt-6 pb-40" style={{ maxWidth: 560 }}>
        <div className="flex items-center justify-between gap-3 mb-3">
          <span className="rounded-full bg-butter border-2 border-ink shadow-sticker-sm px-3 py-1.5 text-[13px] font-extrabold inline-flex items-center gap-1.5">
            <Clock size={14} /> <span className="tabular-nums">{fmtClock(now - startedAt)}</span>
          </span>
          {!!cookMinutes(snack) && <span className="text-xs font-extrabold text-muted">usually {cookMinutes(snack)} min</span>}
        </div>
        <h1 className="font-display text-[30px] leading-tight font-semibold">{snack.title}</h1>

        <div className="flex items-center justify-between gap-3 mt-6 mb-2">
          <h2 className="font-display text-xl font-semibold">Ingredients</h2>
          {!!(snack.ingredients || []).length && (
            <div className="flex gap-1.5" role="group" aria-label="Recipe size">
              {[1, 2, 3].map((x) => (
                <Pill key={x} compact active={scale === x} onClick={() => setScale(x)}>{x}×</Pill>
              ))}
            </div>
          )}
        </div>
        {(snack.ingredients || []).length ? (
          <>
            <ul className="sticker p-4 space-y-2">
              {snack.ingredients.map((i, n) => {
                const q = parseQty(i.qty);
                return (
                  <li key={n} className="text-[15px] font-bold leading-snug">
                    {ingredientLine(scale === 1 || !i.qty ? i : { ...i, qty: q != null ? q * scale : `${i.qty} ×${scale}` })}
                  </li>
                );
              })}
            </ul>
            {scale > 1 && (
              <p className="text-xs font-extrabold text-muted mt-2">
                Quantities are {scale}×. Amounts written in the method below aren't changed.
              </p>
            )}
          </>
        ) : (
          <p className="text-[15px] font-bold text-muted">No ingredients listed.</p>
        )}

        <h2 className="font-display text-xl font-semibold mt-6 mb-2">Method</h2>
        {stepLines.length ? (
          <ol className="space-y-3">
            {stepLines.map((l, n) => (
              <li key={n} className="sticker p-3.5 flex gap-3">
                <span className="shrink-0 w-7 h-7 rounded-full bg-peach border-2 border-ink flex items-center justify-center font-display text-sm font-semibold">{n + 1}</span>
                <span className="text-[15px] font-semibold leading-relaxed">{l}</span>
              </li>
            ))}
          </ol>
        ) : (
          <div className="sticker p-4">
            {snack.steps
              ? <p className="text-[15px] font-semibold leading-relaxed whitespace-pre-line">{snack.steps}</p>
              : <p className="text-[15px] font-bold text-muted">No method saved for this recipe.</p>}
            {snack.url && (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button onClick={loadFull} disabled={loading} className="btn-plain" style={{ opacity: loading ? 0.6 : 1 }}>
                  {loading ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />} Load the full recipe
                </button>
                <a href={snack.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-extrabold underline">
                  <Link2 size={12} /> open recipe page
                </a>
              </div>
            )}
            {err && <p className="text-xs font-bold mt-2">{err}</p>}
          </div>
        )}
      </div>

      <div className="fixed bottom-0 left-0 right-0 px-5 pb-4 pt-3 bg-blush border-t-2 border-line">
        <div className="mx-auto flex gap-3" style={{ maxWidth: 520 }}>
          <button onClick={onLater} className="btn-plain flex-1 min-h-[52px]">Cook Later</button>
          <button onClick={onFinish} className="btn-primary flex-1 min-h-[52px]">Finished</button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------- shopping view */

// Which weeks the list shows and whether bought items are hidden. A per-device
// preference, so it lives in localStorage rather than the shared data.
const KEY_LIST_VIEW = "snackplan:listview:v1";

function loadListView() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY_LIST_VIEW));
    if (v && Array.isArray(v.show) && v.show.length) {
      return { show: v.show, hideBought: !!v.hideBought, staplesOpen: v.staplesOpen !== false };
    }
  } catch {}
  return { show: ["this", "next"], hideBought: false, staplesOpen: true };
}

function saveListView(v) {
  try { localStorage.setItem(KEY_LIST_VIEW, JSON.stringify(v)); } catch {}
}

const hasListItems = (entry) => entry.snacks.length > 0 || (entry.week.manual || []).length > 0;

/* A tick or "have it" mark on a recipe ingredient is stored per week as the ids of
   the recipes it covered when it was made (week.checked / week.have: key -> ids).
   It stops counting as soon as a recipe outside that set needs the ingredient, so
   adding a recipe brings the row back: you may need a second can. Removing a recipe
   keeps it. Marks saved before this were plain `true`; upgradeMarks converts them on
   load, and until then they count as covering everything. */
const markIds = (mark) => (Array.isArray(mark) ? mark : []);
const covers = (mark, ids) => mark === true || ids.every((id) => markIds(mark).includes(id));

function setMark(marks, key, ids) {
  const next = { ...(marks || {}) };
  if (ids) next[key] = ids;
  else delete next[key];
  return next;
}

function upgradeMarks(w, library) {
  const rows = new Map(buildList(chosenOf(w, library, poolOf(w, library))).rows.map((r) => [r.key, r]));
  const fix = (marks) => Object.fromEntries(Object.entries(marks || {}).flatMap(([k, v]) =>
    Array.isArray(v) ? [[k, v]] : v && rows.has(k) ? [[k, rows.get(k).ids]] : []));
  return { ...w, checked: fix(w.checked), have: fix(w.have) };
}

/* The shopping list is one combined list over the visible weeks. Ticks, "have it"
   and hand-added items are still stored per week (so they survive a week being
   hidden, and nothing carries into a new week): a combined row is ticked when every
   visible week that needs it has it ticked, and ticking it ticks it in each of them. */
function combineLists(lists, view) {
  const visible = lists.filter((l) => view.show.includes(l.id));
  const { rows, grouped } = buildList(visible.flatMap((l) => l.snacks));
  const rowsOf = new Map(visible.map((l) => [l.id, new Map(buildList(l.snacks).rows.map((r) => [r.key, r]))]));
  const weeksFor = (row) => visible.filter((l) => rowsOf.get(l.id).has(row.key));
  const idsIn = (l, row) => rowsOf.get(l.id).get(row.key).ids;
  const marked = (field) => (row) => weeksFor(row).every((l) => covers(l.week[field]?.[row.key], idsIn(l, row)));
  const isChecked = marked("checked");
  const isHave = marked("have");
  // For a row that was ticked or marked "have it" before a recipe was added: the
  // titles of the recipes its mark doesn't cover yet.
  const titleOf = new Map(visible.flatMap((l) => l.snacks.map((s) => [s.id, s.title])));
  const neededAgainFor = (row) => {
    const ws = weeksFor(row);
    const markOf = (l) => [...markIds(l.week.checked?.[row.key]), ...markIds(l.week.have?.[row.key])];
    if (!ws.some((l) => markOf(l).length)) return [];
    const titles = new Set();
    for (const l of ws) for (const id of idsIn(l, row)) if (!markOf(l).includes(id)) titles.add(titleOf.get(id));
    return [...titles].filter(Boolean);
  };
  const manual = visible.flatMap((l) => (l.week.manual || []).map((m) => ({ ...m, list: l })));
  const recipeCount = new Set(visible.flatMap((l) => l.snacks.map((s) => s.id))).size;
  // "Chili ×2" for each recipe planned as a bigger batch, so bigger amounts make sense.
  const scaled = [...new Set(visible.flatMap((l) => l.snacks.filter((s) => s._scale > 1).map((s) => `${s.title} ×${s._scale}`)))];
  return { visible, rows, grouped, weeksFor, idsIn, isChecked, isHave, neededAgainFor, manual, recipeCount, scaled };
}

// The still-to-buy items of the visible weeks, copied as plain text.
async function copyList(lists, view, flash) {
  const { visible, grouped, isChecked, isHave, manual } = combineLists(lists, view);
  const lines = [`Shopping list — ${visible.map((l) => prettyWeek(l.week.id)).join(" and ")}`, ""];
  for (const sec of SECTIONS) {
    const items = (grouped[sec] || []).filter((r) => !isHave(r) && !isChecked(r));
    const extra = manual.filter((m) => m.section === sec && !m.checked);
    if (!items.length && !extra.length) continue;
    lines.push(SECTION_LABEL[sec]);
    for (const r of items) lines.push(`- ${rowLabel(r)}`);
    for (const m of extra) lines.push(`- ${m.name}`);
    lines.push("");
  }
  const plainText = lines.length > 2 ? lines.join("\n").trim() : "Nothing left to buy.";
  try {
    await navigator.clipboard.writeText(plainText);
    flash("List copied");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = plainText;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); flash("List copied"); }
    catch { flash("Copy didn't work — select the text instead"); }
    document.body.removeChild(ta);
  }
}

/* Staples: things the household buys often, kept in one shared list. Tapping "Add"
   puts one on the shopping list as a hand-added item (in the earliest week shown);
   a staple whose name is already a hand-added item shows "On list", and tapping that
   takes it back off. One a visible recipe already needs shows "In recipes". */
function StaplesPanel({ staples, setStaples, sectionMemory, visible, rows, isHave, manual, open, onToggleOpen }) {
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState(null);

  const manualNames = new Set(manual.map((m) => normName(m.name)));
  const recipeNames = new Set(rows.filter((r) => !isHave(r)).map((r) => normName(r.name)));
  const statusOf = (s) => {
    const n = normName(s.name);
    return manualNames.has(n) ? "added" : recipeNames.has(n) ? "recipe" : "off";
  };
  const sorted = [...staples].sort((a, b) =>
    SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) || a.name.localeCompare(b.name));
  const offList = sorted.filter((s) => statusOf(s) === "off");

  const toItem = (s) => ({ id: newId(), name: s.name, section: s.section, checked: false, staple: s.id });
  function addToList(items) {
    if (!items.length || !visible.length) return;
    visible[0].setWeek((w) => ({ ...w, manual: [...(w.manual || []), ...items.map(toItem)] }));
  }
  function takeOff(s) {
    const n = normName(s.name);
    for (const l of visible) {
      if ((l.week.manual || []).some((m) => normName(m.name) === n)) {
        l.setWeek((w) => ({ ...w, manual: (w.manual || []).filter((m) => normName(m.name) !== n) }));
      }
    }
  }

  function addStaple() {
    const name = draft.trim().replace(/\s+/g, " ");
    if (!name) return;
    if (staples.some((s) => normName(s.name) === normName(name))) {
      setNote(`${name} is already a staple.`);
      return;
    }
    const section = sectionMemory[sectionKey(name)] || guessSection(name);
    setStaples((list) => [...list, { id: newId(), name, section }]);
    setDraft("");
    setNote(null);
  }
  function cycleSection(s) {
    const next = SECTIONS[(SECTIONS.indexOf(s.section) + 1) % SECTIONS.length];
    setStaples((list) => list.map((x) => (x.id === s.id ? { ...x, section: next } : x)));
  }
  function removeStaple(s) {
    setStaples((list) => list.filter((x) => x.id !== s.id));
  }

  return (
    <div className="mt-6">
      <div className="flex items-center justify-between gap-2">
        <button onClick={onToggleOpen} aria-expanded={open}
                className="min-h-[44px] flex items-center gap-1.5 font-display text-lg font-semibold px-1">
          {open ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
          Staples
          {staples.length > 0 && <span className="text-[13px] font-sans font-extrabold text-muted">({staples.length})</span>}
        </button>
        {open && offList.length > 0 && (
          <button onClick={() => addToList(offList)} className="btn-plain shadow-sticker-sm text-sm shrink-0">
            <Plus size={15} /> Add all ({offList.length})
          </button>
        )}
      </div>

      {open && (
        <>
          {staples.length === 0 ? (
            <p className="px-1 mt-1 text-[13px] font-bold text-muted leading-relaxed">
              Things you buy most weeks, like milk or bread. Save them here once, then put them on the list with a tap.
            </p>
          ) : (
            <div className="sticker mt-1 overflow-hidden divide-y-2 divide-line">
              {sorted.map((s) => {
                const status = statusOf(s);
                return (
                  <div key={s.id} className="flex items-center min-h-[52px] pl-1.5 pr-1.5 gap-1">
                    <button onClick={() => cycleSection(s)} className="min-h-[44px] px-1 shrink-0"
                            aria-label={`${s.name} is in ${SECTION_LABEL[s.section]}. Change section`}>
                      <span className={`${SECTION_BG[s.section]} border-2 border-ink rounded-full px-2 py-0.5 text-[11px] font-extrabold`}>
                        {SECTION_LABEL[s.section]}
                      </span>
                    </button>
                    <span className="flex-1 min-w-0 text-[15px] font-extrabold truncate">{s.name}</span>
                    {status === "off" && (
                      <button onClick={() => addToList([s])} aria-label={`Add ${s.name} to the list`}
                              className="min-h-[44px] px-2.5 flex items-center gap-1 text-xs font-extrabold text-berry shrink-0">
                        <Plus size={14} strokeWidth={3} /> Add
                      </button>
                    )}
                    {status === "added" && (
                      <button onClick={() => takeOff(s)} aria-label={`Take ${s.name} off the list`}
                              className="min-h-[44px] px-2.5 flex items-center gap-1 text-xs font-extrabold text-muted shrink-0">
                        <Check size={14} strokeWidth={3} /> On list
                      </button>
                    )}
                    {status === "recipe" && (
                      <span className="px-2.5 text-xs font-extrabold text-muted shrink-0">In recipes</span>
                    )}
                    <button onClick={() => removeStaple(s)} aria-label={`Remove ${s.name} from staples`}
                            className="w-11 h-11 flex items-center justify-center shrink-0 text-muted">
                      <Trash2 size={16} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="flex gap-2 mt-3">
            <input
              value={draft}
              onChange={(e) => { setDraft(e.target.value); setNote(null); }}
              onKeyDown={(e) => { if (e.key === "Enter") addStaple(); }}
              placeholder="Add a staple"
              aria-label="Add a staple"
              className="field flex-1 min-w-0"
            />
            <button onClick={addStaple} aria-label="Save staple" className="btn-plain w-12 px-0 shrink-0">
              <Plus size={22} strokeWidth={2.6} />
            </button>
          </div>
          {note && <p className="px-1 mt-1.5 text-[13px] font-bold text-muted">{note}</p>}
        </>
      )}
    </div>
  );
}

/* Drag and drop between shopping list sections, with pointer events so it works
   with touch (HTML5 drag and drop doesn't on iPad/iPhone). Dragging starts from
   a row's grip handle; the section under the finger lights up, and the page
   scrolls when the finger nears the top or bottom edge. */
const DRAG_EDGE = 90; // px from the top/bottom edge where the page starts scrolling

function useSectionDrag(onDrop) {
  const [drag, setDrag] = useState(null); // { id, label, from, over, x, y, offY, left, width }
  const live = useRef(null);
  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;

  useEffect(() => {
    if (!drag) return undefined;
    let raf = 0;
    const sectionAt = (x, y) => document.elementFromPoint(x, y)?.closest("[data-drop-section]")?.dataset.dropSection || null;
    const tick = () => {
      const d = live.current;
      if (!d) return;
      const bottom = window.innerHeight - DRAG_EDGE - 60; // clear of the tab bar
      const dy = d.y < DRAG_EDGE ? -(DRAG_EDGE - d.y) / 6 : d.y > bottom ? (d.y - bottom) / 6 : 0;
      if (dy) {
        window.scrollBy(0, Math.max(-16, Math.min(16, dy)));
        const over = sectionAt(d.x, d.y);
        if (over !== d.over) setDrag((cur) => cur && { ...cur, over });
      }
      raf = requestAnimationFrame(tick);
    };
    const move = (e) => {
      e.preventDefault();
      const over = sectionAt(e.clientX, e.clientY);
      setDrag((cur) => {
        if (!cur) return cur;
        const next = { ...cur, x: e.clientX, y: e.clientY, over };
        live.current = next;
        return next;
      });
    };
    const end = (e) => {
      const d = live.current;
      if (e.type === "pointerup" && d?.over && d.over !== d.from) dropRef.current(d.id, d.over);
      live.current = null;
      setDrag(null);
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [!!drag]); // eslint-disable-line react-hooks/exhaustive-deps

  function start(e, id, label, from) {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.releasePointerCapture?.(e.pointerId); // let elementFromPoint see what's under the finger
    const row = e.currentTarget.closest("[data-drag-row]").getBoundingClientRect();
    const d = { id, label, from, over: from, x: e.clientX, y: e.clientY, offY: e.clientY - row.top, left: row.left, width: row.width };
    live.current = d;
    setDrag(d);
  }

  return { drag, start };
}

// The grip on each shopping row. Drag it to another section; with a keyboard,
// the up and down arrows move the item one section at a time.
function DragHandle({ label, section, onStart, onStep }) {
  return (
    <button
      onPointerDown={onStart}
      onKeyDown={(e) => {
        const i = SECTIONS.indexOf(section) + (e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0);
        if (i !== SECTIONS.indexOf(section) && i >= 0 && i < SECTIONS.length) { e.preventDefault(); onStep(SECTIONS[i]); }
      }}
      aria-label={`Move ${label} to another section (drag, or use the up and down arrow keys)`}
      className="w-9 h-11 flex items-center justify-center shrink-0 text-muted cursor-grab select-none"
      style={{ touchAction: "none", WebkitTouchCallout: "none" }}
    >
      <GripVertical size={18} />
    </button>
  );
}

function ShoppingView({ lists, view, setView, staples, setStaples, sectionMemory, onGoToWeek, onMoveIngredient }) {
  const { visible, rows, grouped, weeksFor, idsIn, isChecked, isHave, neededAgainFor, manual, recipeCount, scaled } = combineLists(lists, view);
  const [showHave, setShowHave] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftSection, setDraftSection] = useState("produce");

  function update(v) {
    setView(v);
    saveListView(v);
  }
  function toggleWeek(id) {
    const on = view.show.includes(id);
    if (on && view.show.length === 1) return; // always show at least one week
    update({ ...view, show: on ? view.show.filter((x) => x !== id) : lists.map((l) => l.id).filter((x) => x === id || view.show.includes(x)) });
  }

  // Marking records the recipes the row covers right now; unmarking clears it.
  function toggleMark(field, row, on) {
    for (const l of weeksFor(row)) {
      const ids = on ? idsIn(l, row) : null;
      l.setWeek((w) => ({ ...w, [field]: setMark(w[field], row.key, ids) }));
    }
  }
  const toggleCheck = (row) => toggleMark("checked", row, !isChecked(row));
  const toggleHave = (row) => toggleMark("have", row, !isHave(row));

  // Hand-added items go to the earliest week shown.
  function addManual() {
    const text = draft.trim();
    if (!text || !visible.length) return;
    visible[0].setWeek((w) => ({
      ...w,
      manual: [...(w.manual || []), { id: newId(), name: text, section: draftSection, checked: false }],
    }));
    setDraft("");
  }
  function toggleManual(m) {
    m.list.setWeek((w) => ({ ...w, manual: (w.manual || []).map((x) => (x.id === m.id ? { ...x, checked: !x.checked } : x)) }));
  }
  function removeManual(m) {
    m.list.setWeek((w) => ({ ...w, manual: (w.manual || []).filter((x) => x.id !== m.id) }));
  }

  // Ids are "row:<key>" for recipe ingredients and "manual:<id>" for hand-added items.
  function moveTo(id, section) {
    const [kind, ref] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
    if (kind === "row") {
      const row = rows.find((r) => r.key === ref);
      if (row) onMoveIngredient(row.name, section);
    } else {
      const m = manual.find((x) => x.id === ref);
      if (m) m.list.setWeek((w) => ({ ...w, manual: (w.manual || []).map((x) => (x.id === m.id ? { ...x, section } : x)) }));
    }
  }
  const { drag, start: startDrag } = useSectionDrag(moveTo);

  const staplesPanel = (
    <StaplesPanel
      staples={staples} setStaples={setStaples} sectionMemory={sectionMemory}
      visible={visible} rows={rows} isHave={isHave} manual={manual}
      open={view.staplesOpen} onToggleOpen={() => update({ ...view, staplesOpen: !view.staplesOpen })}
    />
  );

  if (!lists.some(hasListItems)) {
    return (
      <>
        <Empty icon={ShoppingBasket} action={
          <button onClick={onGoToWeek} className="btn-primary">
            Plan a week
          </button>
        }>
          Plan dinners or choose snacks on the Week tab, for this week or next, and the list builds itself, with repeat ingredients added up.
        </Empty>
        <div className="px-5">{staplesPanel}</div>
      </>
    );
  }

  const haveRows = rows.filter(isHave);
  const boughtCount = rows.filter((r) => !isHave(r) && isChecked(r)).length + manual.filter((m) => m.checked).length;
  const empty = !visible.some(hasListItems);

  return (
    <div className="px-5">
      <div className="flex flex-wrap gap-2 mb-2 py-1">
        {lists.map((l) => (
          <Pill key={l.id} active={view.show.includes(l.id)} onClick={() => toggleWeek(l.id)}>{l.label}</Pill>
        ))}
        <Pill active={view.hideBought} onClick={() => update({ ...view, hideBought: !view.hideBought })}>
          Hide bought
        </Pill>
      </div>
      <p className="mb-4 px-1 text-[13px] font-extrabold text-muted">
        {recipeCount} recipe{recipeCount === 1 ? "" : "s"}
        {scaled.length > 0 && ` · ${scaled.join(", ")}`}
        {view.hideBought && boughtCount > 0 && ` · ${boughtCount} bought item${boughtCount === 1 ? "" : "s"} hidden`}
      </p>

      {empty && (
        <div className="sticker bg-butter p-3.5 mb-4">
          <p className="text-[15px] font-bold">
            Nothing planned for {visible.length > 1 ? "these weeks" : visible[0].label.toLowerCase()} yet.
          </p>
          <button onClick={() => onGoToWeek(visible[0].id)} className="btn-primary mt-3">Plan it</button>
        </div>
      )}

      <div className="space-y-4">
        {SECTIONS.map((sec) => {
          const items = (grouped[sec] || []).filter((r) => !isHave(r) && !(view.hideBought && isChecked(r)));
          const extra = manual.filter((m) => m.section === sec && !(view.hideBought && m.checked));
          // While dragging, empty sections show too so there's somewhere to drop.
          if (!items.length && !extra.length && !drag) return null;
          const target = drag && drag.over === sec && drag.from !== sec;
          const dimmed = (id) => (drag && drag.id === id ? { opacity: 0.35 } : undefined);
          return (
            <div key={sec} data-drop-section={sec}>
              <h3 className={`inline-block ${SECTION_BG[sec]} border-2 border-ink rounded-full px-3 py-0.5 font-display text-sm font-semibold mb-2`}>
                {SECTION_LABEL[sec]}
              </h3>
              <div className={`sticker overflow-hidden divide-y-2 divide-line ${target ? SECTION_BG[sec] : ""}`}
                   style={target ? { outline: "3px dashed rgb(var(--ink))", outlineOffset: 3 } : undefined}>
                {!items.length && !extra.length && (
                  <div className="min-h-[52px] flex items-center justify-center text-xs font-extrabold text-muted">Drop here</div>
                )}
                {items.map((r) => {
                  const done = isChecked(r);
                  const again = done ? [] : neededAgainFor(r);
                  return (
                    <div key={r.key} data-drag-row className="flex items-center min-h-[52px] pl-1 pr-1.5" style={dimmed(`row:${r.key}`)}>
                      <DragHandle label={r.name} section={sec}
                                  onStart={(e) => startDrag(e, `row:${r.key}`, rowLabel(r), sec)}
                                  onStep={(to) => moveTo(`row:${r.key}`, to)} />
                      <CheckBox on={done} onClick={() => toggleCheck(r)} label={`Check off ${r.name}`} />
                      <div className="flex-1 min-w-0 py-2">
                        <span className={`text-[15px] font-extrabold block ${done ? "line-through text-muted" : ""}`}>
                          {rowLabel(r)}
                        </span>
                        {r.from.length > 1 && (
                          <span className="text-xs font-bold text-muted block">for {r.from.length} recipes</span>
                        )}
                        {again.length > 0 && (
                          <span className="text-xs font-extrabold text-berry block">needed again for {again.join(", ")}</span>
                        )}
                      </div>
                      <button onClick={() => toggleHave(r)} className="min-h-[44px] px-2.5 text-xs font-extrabold text-muted shrink-0">
                        have it
                      </button>
                    </div>
                  );
                })}
                {extra.map((m) => (
                  <div key={m.id} data-drag-row className="flex items-center min-h-[52px] pl-1 pr-1.5" style={dimmed(`manual:${m.id}`)}>
                    <DragHandle label={m.name} section={sec}
                                onStart={(e) => startDrag(e, `manual:${m.id}`, m.name, sec)}
                                onStep={(to) => moveTo(`manual:${m.id}`, to)} />
                    <CheckBox on={m.checked} onClick={() => toggleManual(m)} label={`Check off ${m.name}`} />
                    <span className={`flex-1 min-w-0 text-[15px] font-extrabold ${m.checked ? "line-through text-muted" : ""}`}>{m.name}</span>
                    <button onClick={() => removeManual(m)} aria-label={`Remove ${m.name}`} className="w-11 h-11 flex items-center justify-center shrink-0 text-muted">
                      <Trash2 size={16} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {drag && (
        <div className="fixed z-[70] pointer-events-none sticker flex items-center gap-2 min-h-[52px] px-3 text-[15px] font-extrabold shadow-sticker-lg"
             style={{ left: drag.left, width: drag.width, top: drag.y - drag.offY, transform: "rotate(-1.5deg)" }}>
          <GripVertical size={18} className="text-muted shrink-0" />
          <span className="truncate">{drag.label}</span>
        </div>
      )}

      <div className="mt-5">
        <div className="flex gap-2">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") addManual(); }}
            placeholder="Add something else"
            aria-label="Add something else"
            className="field flex-1 min-w-0"
          />
          <button onClick={addManual} aria-label="Add item"
                  className="btn-primary w-12 px-0 shrink-0">
            <Plus size={22} strokeWidth={2.6} />
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5 mt-2">
          {SECTIONS.map((s) => (
            <button key={s} onClick={() => setDraftSection(s)} aria-pressed={draftSection === s}
                    className={`min-h-[40px] px-3 rounded-full text-xs font-extrabold shrink-0 border-2 ${
                      draftSection === s ? `${SECTION_BG[s]} border-ink` : "border-transparent text-muted"
                    }`}>
              {SECTION_LABEL[s]}
            </button>
          ))}
        </div>
      </div>

      {staplesPanel}

      {haveRows.length > 0 && (
        <div className="mt-5">
          <button onClick={() => setShowHave((v) => !v)} aria-expanded={showHave}
                  className="min-h-[44px] flex items-center gap-1.5 text-[13px] font-extrabold text-muted px-1">
            {showHave ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            {haveRows.length} already at home
          </button>
          {showHave && (
            <div className="sticker mt-1 divide-y-2 divide-line overflow-hidden">
              {haveRows.map((r) => (
                <div key={r.key} className="flex items-center justify-between pl-4 pr-1.5 min-h-[52px]">
                  <span className="text-[15px] font-bold text-muted">{rowLabel(r)}</span>
                  <button onClick={() => toggleHave(r)} className="min-h-[44px] px-2.5 text-xs font-extrabold text-berry">
                    add back
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* --------------------------------------------------------------- log view */

function LogView({ week, pool, onTogglePrepped, onLog, fridge, onLeftovers, onGoToWeek }) {
  const byId = new Map(pool.map((s) => [s.id, s]));
  // Chosen recipes, plus any cooked off-plan from the Library ("Cook Now").
  const ids = [...week.selected, ...week.prepped.filter((id) => !week.selected.includes(id))];
  const chosen = ids.map((id) => byId.get(id)).filter(Boolean);

  if (!chosen.length) {
    return (
      <Empty icon={ClipboardCheck} action={
        <button onClick={onGoToWeek} className="btn-primary">
          Plan this week
        </button>
      }>
        Once you've planned dinners or picked snacks for the week, rate them here. Ratings steer next week's suggestions.
      </Empty>
    );
  }

  return (
    <div className="px-5 space-y-3.5">
      {chosen.map((s) => {
        const prepped = week.prepped.includes(s.id);
        const verdict = week.logs?.[s.id];
        const dinner = hasTag(s, DINNER_TAG);
        const done = dinner ? "cooked" : "prepped";
        const dayIdx = DINNER_DAYS.find((d) => (week.dinners || {})[d] === s.id);
        return (
          <div key={s.id} className={`sticker p-3.5 ${prepped ? "" : "bg-peach"}`}>
            <div className="flex items-center gap-3">
              <CheckCircle on={prepped} onClick={() => onTogglePrepped(s.id)} size={36}
                           label={prepped ? `Unmark ${s.title} as ${done}` : `Mark ${s.title} as ${done}`} />
              <div className="min-w-0 flex-1">
                <h3 className="font-display text-base font-semibold leading-tight">{s.title}</h3>
                <p className="text-xs font-extrabold mt-1 inline-flex items-center gap-1.5">
                  <VegDot veg={s.vegetable} /> {s.vegetable}
                  {dayIdx != null && <><span>·</span>{dayInfo(week.id, dayIdx).short} dinner</>}
                </p>
              </div>
            </div>

            {prepped ? (<>
              <div className="flex gap-2 mt-3">
                {Object.entries(VERDICTS).map(([k, v]) => {
                  const on = verdict === k;
                  return (
                    <button key={k} onClick={() => onLog(s.id, k)} aria-pressed={on}
                            className={`btn flex-1 min-h-[48px] px-1 text-sm ${on ? `${v.bg} shadow-sticker-sm` : "bg-white"}`}>
                      {v.label}
                    </button>
                  );
                })}
              </div>
              <LeftoversRow week={week} recipeId={s.id} fridge={fridge} onLeftovers={onLeftovers} />
            </>) : (
              <p className="text-[13px] font-bold mt-3">Mark it {done} to rate it.</p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* The Log's leftovers box: ticked while this week's leftovers are in the fridge. Once
   they've been eaten or tossed it says so, with "Put back" for a mistaken tap. */
function LeftoversRow({ week, recipeId, fridge, onLeftovers }) {
  const mine = (i) => i.recipeId === recipeId && i.weekId === week.id;
  const inFridge = fridge.items.some(mine);
  const gone = !inFridge && fridge.gone.find(mine);
  if (gone) {
    return (
      <div className="flex items-center gap-2 mt-2 text-[13px] font-bold">
        <Refrigerator size={16} className="shrink-0" />
        <span className="flex-1">Leftovers {gone.outcome === "tossed" ? "tossed" : "eaten"}</span>
        <button onClick={() => onLeftovers(recipeId, true)} className="min-h-[44px] px-2 underline">Put back</button>
      </div>
    );
  }
  return (
    <button onClick={() => onLeftovers(recipeId, !inFridge)} aria-pressed={inFridge}
            className="flex items-center gap-2.5 mt-2 -mb-1 min-h-[44px] text-[13px] font-bold text-left">
      <span className={`w-6 h-6 rounded-lg border-2 border-ink flex items-center justify-center shrink-0 ${inFridge ? "bg-berry text-white" : "bg-white"}`}>
        {inFridge && <Check size={14} strokeWidth={3.4} />}
      </span>
      Leftovers in the fridge
    </button>
  );
}

/* ------------------------------------------------------------ fridge view */

const FRIDGE_LOOK = {
  fresh: { card: "", chip: null },
  soon: { card: "bg-butter", chip: "Eat soon" },
  bad: { card: "bg-tomato", chip: "Going bad" },
};

function FridgeView({ items, now, onClear }) {
  if (!items.length) {
    return (
      <Empty icon={Refrigerator}>
        Nothing in the fridge. Dinners and weekend batch snacks show up here when you mark them cooked. For anything else, tick "Leftovers in the fridge" in the Log.
      </Empty>
    );
  }
  const sorted = [...items].sort((a, b) => a.cookedAt - b.cookedAt);
  return (
    <div className="px-5 space-y-3.5">
      <p className="text-[13px] font-bold text-muted">Oldest first. Yellow after 2 days, red after 3.</p>
      {sorted.map((i) => {
        const look = FRIDGE_LOOK[fridgeLevel(i.cookedAt, now)];
        return (
          <div key={i.id} className={`sticker p-3.5 ${look.card}`}>
            <div className="flex items-start gap-2">
              <h3 className="font-display text-base font-semibold leading-tight flex-1 min-w-0">{i.title}</h3>
              {look.chip && <span className="chip bg-white border-2 border-ink shrink-0">{look.chip}</span>}
            </div>
            <p className="text-xs font-extrabold mt-1.5 flex flex-wrap items-center gap-1.5">
              <VegDot veg={i.vegetable} /> {i.dinner ? "Dinner" : "Snack"}
              <span>·</span>{fridgeMadeText(i.cookedAt, now)}
              <span>·</span>{fridgeAgeText(i.cookedAt, now)}
            </p>
            <div className="flex gap-2 mt-3">
              <button onClick={() => onClear(i.id, "eaten")} className="btn-plain flex-1 shadow-sticker-sm">
                <Check size={16} strokeWidth={2.6} /> Eaten
              </button>
              <button onClick={() => onClear(i.id, "tossed")} className="btn-plain flex-1">
                <Trash2 size={16} /> Tossed
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ----------------------------------------------------------- library view */

function LibraryView({ library, onAdd, onRemove, onUpdate, week, isNext, selectedIds, onToggleInWeek, onToggleTag, onAssignDinner, onCookNow, householdName, showShared, busy, setBusy, flash }) {
  const [q, setQ] = useState("");
  // Kind filters: none on shows everything; each one narrows to that kind.
  const [kinds, setKinds] = useState([]); // subset of ["dinner", "snack"]
  // With "Show other households' libraries" on (Household panel), sharing households'
  // recipes join ours; the Other households pill narrows the list to just theirs.
  const [onlyOthers, setOnlyOthers] = useState(false);
  const shared = useSharedLibraries(!!showShared);
  const [sheet, setSheet] = useState(null); // "url" | "manual"
  const [editing, setEditing] = useState(null); // snack being edited
  const [dayFor, setDayFor] = useState(null); // dinner waiting for a day
  const [dayScale, setDayScale] = useState(1); // batch size to plan it at
  const [url, setUrl] = useState("");
  const [importDinner, setImportDinner] = useState(false);
  const [importError, setImportError] = useState(null);
  const photoInput = useRef(null);
  const importing = busy === "import" || busy === "photo";

  const toggleKind = (k) => setKinds((ks) => (ks.includes(k) ? ks.filter((x) => x !== k) : [...ks, k]));
  // Search covers the title, vegetable, ingredients and the household the recipe came from.
  const matches = (s, from) => {
    const dinner = hasTag(s, DINNER_TAG);
    if (kinds.length && !kinds.includes(dinner ? "dinner" : "snack")) return false;
    if (!q.trim()) return true;
    const t = `${s.title} ${s.vegetable} ${(s.ingredients || []).map((i) => i.name).join(" ")} ${from || ""}`.toLowerCase();
    return t.includes(q.trim().toLowerCase());
  };
  const filtered = showShared && onlyOthers ? []
    : library.filter((s) => matches(s, s.copiedFrom ? s.copiedFrom.householdName : householdName));

  // Other households' recipes. Mixed with ours, any we've already copied are left out
  // (our copy is listed instead); on their own, they show as "In our library".
  const copied = new Set(library.map((s) => s.copiedFrom && `${s.copiedFrom.householdId}:${s.copiedFrom.id}`).filter(Boolean));
  const sharedRecipes = showShared && Array.isArray(shared)
    ? shared.flatMap((h) => (h.recipes || [])
        .map((s) => ({ h, s, copied: copied.has(`${h.household_id}:${s.id}`) }))
        .filter(({ h, s, copied }) => (onlyOthers || !copied) && matches(s, h.household_name)))
    : [];
  const sharedLoading = showShared && shared === null;

  function copyShared(h, s) {
    const { cookTimes, ...rest } = s;
    onAdd({
      ...rest,
      id: newId(),
      source: "shared",
      copiedFrom: { householdId: h.household_id, householdName: h.household_name, id: s.id },
      prepMinutes: cookMinutes(s) || s.prepMinutes || null, // their time becomes our estimate
      ratings: [],
      lastMadeWeek: null,
    });
  }

  async function doImport() {
    const link = url.trim();
    if (!link) return;
    setImportError(null);
    setBusy("import");
    try {
      const snack = await importRecipe(link);
      // A dinner doesn't need the snack timing Claude guessed, so it starts without one.
      onAdd({ ...snack, tags: importDinner ? [DINNER_TAG] : [], tier: importDinner ? null : snack.tier });
      setUrl("");
      setImportDinner(false);
      setSheet(null);
    } catch (e) {
      setImportError(e.shown ? e.message : "Couldn't read that page. Keep the link and fill in the details yourself.");
    } finally {
      setBusy(null);
    }
  }

  async function doPhotoImport(e) {
    const files = [...(e.target.files || [])].slice(0, MAX_PHOTOS);
    e.target.value = ""; // so picking the same photo again still fires
    if (!files.length) return;
    setImportError(null);
    setBusy("photo");
    try {
      const images = await Promise.all(files.map((f) => photoForClaude(f)));
      const snack = await importRecipePhoto(images);
      onAdd({ ...snack, tags: importDinner ? [DINNER_TAG] : [], tier: importDinner ? null : snack.tier });
      setImportDinner(false);
      setSheet(null);
    } catch (err) {
      console.error("photo import failed", err);
      setImportError(err.shown ? err.message : "Couldn't read a recipe from that photo. Try a closer, well-lit shot of the whole recipe, or enter it by hand.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="px-5">
      <div className="flex gap-2 mb-3">
        <div className="flex-1 min-w-0 flex items-center gap-2 bg-white border-2 border-ink rounded-2xl px-3.5 min-h-[48px]">
          <Search size={18} className="text-muted shrink-0" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Recipe, veg or household"
                 aria-label="Search recipes, vegetables or household"
                 className="flex-1 min-w-0 py-2.5 text-[15px] font-bold outline-none bg-transparent" />
          {q && <button onClick={() => setQ("")} aria-label="Clear search" className="w-8 h-8 flex items-center justify-center text-muted"><X size={16} /></button>}
        </div>
        <button onClick={() => { setSheet("url"); setImportError(null); }} aria-label="Add a recipe"
                className="btn-primary w-12 px-0 min-h-[48px] shrink-0">
          <Plus size={22} strokeWidth={2.6} />
        </button>
      </div>

      <div className="flex flex-wrap gap-2 mb-4">
        <Pill compact active={kinds.includes("dinner")} onClick={() => toggleKind("dinner")}>Dinners</Pill>
        <Pill compact active={kinds.includes("snack")} onClick={() => toggleKind("snack")}>Snacks</Pill>
        {showShared && <Pill compact active={onlyOthers} onClick={() => setOnlyOthers((o) => !o)}>Other households</Pill>}
      </div>

      {isNext && (
        <p className="mb-3 text-xs font-bold text-muted">
          Adding to next week. Switch back to this week on the Week tab.
        </p>
      )}

      {!filtered.length && !sharedRecipes.length && !sharedLoading && (
        <Empty icon={BookMarked}>{library.length || (showShared && onlyOthers) || q.trim()
          ? "Nothing matches that. Try a vegetable name or switch the filter."
          : "No recipes yet. Add one above, from a link, a photo or by hand."}</Empty>
      )}

      <div className="space-y-3">
        {filtered.map((s) => (
          <LibraryCard
            key={s.id} snack={s}
            inWeek={(selectedIds || []).includes(s.id)} isNext={isNext}
            onToggleInWeek={() => (
              hasTag(s, DINNER_TAG) && !(selectedIds || []).includes(s.id) ? (setDayScale(1), setDayFor(s)) : onToggleInWeek(s)
            )}
            onToggleTag={() => onToggleTag(s.id, DINNER_TAG)}
            onCookNow={() => onCookNow(s.id)}
            onEdit={() => setEditing(s)}
            onRemove={() => onRemove(s.id)}
          />
        ))}
        {sharedRecipes.map(({ h, s, copied }) => (
          <SharedRecipeCard key={`${h.household_id}:${s.id}`} snack={s} householdName={h.household_name}
                            copied={copied} onCopy={() => copyShared(h, s)} />
        ))}
      </div>

      {sharedLoading && <div className="flex justify-center py-6"><Loader2 className="animate-spin text-muted" size={22} /></div>}
      {showShared && shared === "failed" && (
        <p className="mt-3 text-xs font-bold text-muted">Couldn't load other households' recipes. Try again in a bit.</p>
      )}
      {showShared && Array.isArray(shared) && !shared.length && (
        <p className="mt-3 text-xs font-bold text-muted">No other household is sharing its library yet.</p>
      )}

      <Sheet open={!!dayFor} onClose={() => setDayFor(null)} title={isNext ? "Which day next week?" : "Which day?"}>
        {dayFor && (
          <div className="space-y-2.5">
            <div className="mb-1"><ScalePicker value={dayScale} onChange={setDayScale} label="How much to make" /></div>
            {DINNER_DAYS.map((d) => {
              const info = dayInfo(week.id, d);
              const current = library.find((s) => s.id === (week.dinners || {})[d]);
              return (
                <button key={d}
                        onClick={() => {
                          onAssignDinner(d, dayFor, dayScale);
                          flash(`Added ${dayFor.title}${dayScale > 1 ? ` ×${dayScale}` : ""} to ${info.long}`);
                          setDayFor(null);
                        }}
                        className="sticker w-full text-left px-4 py-3 flex items-center gap-3">
                  <span className="bg-peach border-2 border-ink rounded-full px-2.5 py-0.5 font-display text-sm font-semibold shrink-0">
                    {info.short} {info.date}
                  </span>
                  <span className="flex-1 min-w-0 truncate text-[15px] font-bold">
                    {current ? current.title : "Free"}
                  </span>
                  {current && <span className="text-xs font-extrabold text-muted shrink-0">swap</span>}
                </button>
              );
            })}
          </div>
        )}
      </Sheet>

      <Sheet open={!!editing} onClose={() => setEditing(null)} title="Edit snack">
        {editing && (
          <EditForm
            key={editing.id} snack={editing}
            onSave={(patch) => { onUpdate(editing.id, patch); setEditing(null); }}
          />
        )}
      </Sheet>

      <Sheet open={sheet === "url"} onClose={() => setSheet(null)} title="Add a recipe">
        <p className="text-sm font-semibold text-muted leading-relaxed mb-3">
          Paste a link or snap a photo, and the ingredients and quantities get pulled in so they feed the shopping list.
        </p>
        <input
          value={url} onChange={(e) => setUrl(e.target.value)}
          placeholder="https://"
          aria-label="Recipe link"
          className="field"
        />
        <div className="flex gap-2 mt-3">
          <Pill active={importDinner} onClick={() => setImportDinner((v) => !v)}>{TAG_LABEL[DINNER_TAG]}</Pill>
        </div>
        {importError && (
          <div className="mt-3 rounded-2xl border-2 border-ink bg-peach px-3.5 py-2.5 text-[13px] font-bold">
            {importError}
          </div>
        )}
        <div className="flex gap-2 mt-4">
          <button onClick={() => setSheet("manual")} className="btn-plain flex-1">
            Enter by hand
          </button>
          <button onClick={doImport} disabled={importing || !url.trim()}
                  className="btn-primary flex-1"
                  style={{ opacity: importing || !url.trim() ? 0.5 : 1 }}>
            {busy === "import" ? <><Loader2 size={16} className="animate-spin" /> Reading</> : "Pull it in"}
          </button>
        </div>
        <input ref={photoInput} type="file" accept="image/*" multiple onChange={doPhotoImport} className="hidden" />
        <button onClick={() => photoInput.current?.click()} disabled={importing}
                className="btn-plain w-full mt-2" style={{ opacity: importing ? 0.5 : 1 }}>
          {busy === "photo"
            ? <><Loader2 size={16} className="animate-spin" /> Reading the photo</>
            : <><Camera size={16} /> From a photo</>}
        </button>
        <p className="text-xs font-semibold text-muted mt-2 text-center">
          Up to {MAX_PHOTOS} photos, for recipes that run over more than one page.
        </p>
      </Sheet>

      <Sheet open={sheet === "manual"} onClose={() => setSheet(null)} title="Add by hand">
        <ManualForm
          initialUrl={url}
          onSave={(snack) => { onAdd(snack); setUrl(""); setSheet(null); }}
        />
      </Sheet>
    </div>
  );
}

/* Other households' libraries, read live each time this view opens. Recipes can
   only be copied: a copy is ours to edit, rate and time, and starts with no
   ratings or cook times of its own. */
// Other households' shared libraries, fetched each time the toggle is turned on.
// null while loading, "failed", or [{ household_id, household_name, recipes }].
function useSharedLibraries(on) {
  const [shared, setShared] = useState(null);
  useEffect(() => {
    if (!on) return;
    let cancelled = false;
    setShared(null);
    supabase.rpc("shared_libraries").then(({ data, error }) => {
      if (cancelled) return;
      if (error) { console.error("shared_libraries failed", error); setShared("failed"); return; }
      setShared(data || []);
    });
    return () => { cancelled = true; };
  }, [on]);
  return shared;
}

function SharedRecipeCard({ snack: s, householdName, copied, onCopy }) {
  const [open, setOpen] = useState(false);
  const method = String(s.method || "").split("\n").map((l) => l.trim()).filter(Boolean);

  return (
    <div className={`sticker px-4 py-3.5 ${open ? "bg-butter" : ""}`}>
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="text-left w-full">
        <div className="flex items-start justify-between gap-2">
          <h3 className="font-display text-base font-semibold leading-tight">{s.title}</h3>
          {open ? <ChevronDown size={20} className="shrink-0" />
                : <ChevronRight size={20} className="shrink-0" />}
        </div>
        <div className="flex items-center gap-2 flex-wrap mt-1.5 text-xs font-extrabold">
          {s.vegetable && <span className="inline-flex items-center gap-1.5"><VegDot veg={s.vegetable} /> {s.vegetable}</span>}
          {hasTag(s, DINNER_TAG) && <><span>·</span><span>{TAG_LABEL[DINNER_TAG]}</span></>}
          {TIERS[s.tier] && <><span>·</span><span>{TIERS[s.tier].label}</span></>}
          {!!cookMinutes(s) && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1"><Clock size={12} /> {cookMinutes(s)} min</span>
            </>
          )}
        </div>
        <p className="text-xs font-bold text-muted mt-1">From {householdName}</p>
      </button>

      {open && (
        <div className="mt-3">
          {s.steps
            ? <p className="text-[13px] font-semibold leading-relaxed">{s.steps}</p>
            : <p className="text-[13px] font-bold text-muted">No description yet.</p>}
          {!!(s.ingredients || []).length && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {s.ingredients.map((i, n) => (
                <span key={n} className="chip bg-white">{ingredientLine(i)}</span>
              ))}
            </div>
          )}
          {!!method.length && (
            <ol className="mt-3 space-y-1.5 list-decimal pl-5 text-[13px] font-semibold leading-relaxed">
              {method.map((line, n) => <li key={n}>{line}</li>)}
            </ol>
          )}
          {s.url && (
            <a href={s.url} target="_blank" rel="noreferrer"
               className="inline-flex items-center gap-1 text-xs font-extrabold mt-2 underline">
              <Link2 size={12} /> recipe
            </a>
          )}
        </div>
      )}

      <div className="flex gap-2 mt-3">
        <button onClick={onCopy} disabled={copied}
                className={`btn text-sm ${copied ? "bg-berry text-white shadow-sticker-sm" : "bg-white text-ink"}`}>
          {copied ? <><Check size={15} strokeWidth={3} /> In our library</>
                  : <><Copy size={15} /> Copy to our library</>}
        </button>
      </div>
    </div>
  );
}

function LibraryCard({ snack: s, inWeek, isNext, onToggleInWeek, onToggleTag, onCookNow, onEdit, onRemove }) {
  const [open, setOpen] = useState(false);
  const last = lastVerdict(s);
  const dinner = hasTag(s, DINNER_TAG);

  return (
    <div className={`sticker px-4 py-3.5 ${open ? "bg-butter" : ""}`}>
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="text-left w-full">
        <div className="flex items-start justify-between gap-2">
          <h3 className="font-display text-base font-semibold leading-tight">{s.title}</h3>
          {open ? <ChevronDown size={20} className="shrink-0" />
                : <ChevronRight size={20} className="shrink-0" />}
        </div>
        <div className="flex items-center gap-2 flex-wrap mt-1.5 text-xs font-extrabold">
          <span className="inline-flex items-center gap-1.5"><VegDot veg={s.vegetable} /> {s.vegetable}</span>
          {TIERS[s.tier] && (
            <>
              <span>·</span>
              <span>{TIERS[s.tier].label}</span>
            </>
          )}
          {!!cookMinutes(s) && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1"><Clock size={12} /> {cookMinutes(s)} min</span>
            </>
          )}
          {last && (
            <>
              <span>·</span>
              <span style={{ color: VERDICTS[last].tone }}>{VERDICTS[last].label.toLowerCase()}</span>
            </>
          )}
        </div>
        <p className="text-xs font-bold text-muted mt-1">
          {s.copiedFrom?.householdName && `From ${s.copiedFrom.householdName} · `}
          {s.lastMadeWeek ? `Made week of ${prettyWeek(s.lastMadeWeek)}` : "Not made yet"}
          {(s.ratings || []).length > 1 && ` · ${s.ratings.length} times`}
        </p>
      </button>

      {open && (
        <div className="mt-3">
          {s.steps
            ? <p className="text-[13px] font-semibold leading-relaxed">{s.steps}</p>
            : <p className="text-[13px] font-bold text-muted">No description yet.</p>}
          {!!(s.ingredients || []).length && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {s.ingredients.map((i, n) => (
                <span key={n} className="chip bg-white">{ingredientLine(i)}</span>
              ))}
            </div>
          )}
          {s.url && (
            <a href={s.url} target="_blank" rel="noreferrer"
               className="inline-flex items-center gap-1 text-xs font-extrabold mt-2 underline">
              <Link2 size={12} /> recipe
            </a>
          )}
        </div>
      )}

      <div className="flex gap-2 mt-3 flex-wrap items-center">
        <button onClick={onToggleInWeek} aria-pressed={inWeek}
                className={`btn text-sm ${inWeek ? "bg-berry text-white shadow-sticker-sm" : "bg-white text-ink"}`}>
          {inWeek ? <><Check size={15} strokeWidth={3} /> {isNext ? "In next week" : "In this week"}</>
                  : <><Plus size={15} strokeWidth={2.6} /> {dinner ? "Add to a day" : isNext ? "Add to next week" : "Add to this week"}</>}
        </button>
        {open && (
          <button onClick={onToggleTag} aria-pressed={dinner}
                  className={`min-h-[44px] px-3 rounded-2xl border-2 text-[13px] font-extrabold ${
                    dinner ? "bg-mint text-mintink border-ink" : "bg-transparent text-muted border-dim"
                  }`}>
            {TAG_LABEL[DINNER_TAG]}
          </button>
        )}
        <button onClick={onCookNow} className="btn text-sm bg-white text-ink">
          <ChefHat size={15} strokeWidth={2.4} /> Cook Now
        </button>
        {open && (
          <button onClick={onEdit} className="btn-plain text-sm">
            <Pencil size={14} /> Edit
          </button>
        )}
        <button onClick={onRemove} aria-label={`Delete ${s.title}`}
                className="w-11 h-11 ml-auto flex items-center justify-center rounded-2xl border-2 border-ink bg-white shrink-0">
          <Trash2 size={16} />
        </button>
      </div>
    </div>
  );
}

// A bare "example.com/recipe" would otherwise become a relative link.
function cleanUrl(raw) {
  const u = String(raw || "").trim();
  return u && !/^https?:\/\//i.test(u) ? `https://${u}` : u;
}

/* The snack timing tag. Snacks need one; dinners don't, so for a dinner tapping the
   selected tag again clears it. */
function TierPills({ tier, setTier, optional }) {
  return (
    <div>
      <div className="flex gap-2 flex-wrap">
        {TIER_ORDER.map((t) => (
          <Pill key={t} active={tier === t} onClick={() => setTier(tier === t && optional ? null : t)}>
            {TIERS[t].label}
          </Pill>
        ))}
      </div>
      {optional && (
        <p className="text-xs font-bold text-muted mt-1.5">Snack timing is optional for dinners. Tap the selected one to clear it.</p>
      )}
    </div>
  );
}

function EditForm({ snack, onSave }) {
  const dinner = hasTag(snack, DINNER_TAG);
  const [title, setTitle] = useState(snack.title || "");
  const [url, setUrl] = useState(snack.url || "");
  const [tier, setTier] = useState(snack.tier || null);
  const [steps, setSteps] = useState(snack.steps || "");
  const [method, setMethod] = useState(snack.method || "");
  const [minutes, setMinutes] = useState(snack.prepMinutes ? String(snack.prepMinutes) : "");
  const [lines, setLines] = useState((snack.ingredients || []).map(ingredientLine).join("\n"));

  function save() {
    if (!title.trim()) return;
    const n = Math.round(Number(minutes));
    onSave({
      title: title.trim(), url: cleanUrl(url), steps: steps.trim(), method: method.trim(),
      prepMinutes: n > 0 ? n : null,
      tier: dinner ? tier : tier || "assembly",
      ingredients: parseIngredientLines(lines, snack.ingredients || []),
    });
  }

  return (
    <div className="space-y-3">
      <label className="block">
        <span className="text-xs font-extrabold text-muted">Name</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Recipe name"
               className="field mt-1" />
      </label>
      <label className="block">
        <span className="text-xs font-extrabold text-muted">Recipe link (optional)</span>
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://"
               type="url" inputMode="url" className="field mt-1" />
      </label>
      <div>
        <span className="text-xs font-extrabold text-muted block mb-1">Snack timing</span>
        <TierPills tier={tier} setTier={setTier} optional={dinner} />
      </div>
      <label className="block">
        <span className="text-xs font-extrabold text-muted">Description</span>
        <textarea value={steps} onChange={(e) => setSteps(e.target.value)} rows={4}
                  placeholder="How to make it"
                  className="field mt-1 resize-none" />
      </label>
      <label className="block">
        <span className="text-xs font-extrabold text-muted">Full recipe (shown while cooking, one step per line)</span>
        <textarea value={method} onChange={(e) => setMethod(e.target.value)} rows={6}
                  placeholder="Every step, in full"
                  className="field mt-1 resize-none" />
      </label>
      <label className="block">
        <span className="text-xs font-extrabold text-muted">Time to prepare (minutes)</span>
        <input value={minutes} onChange={(e) => setMinutes(e.target.value)} placeholder="e.g. 10"
               type="number" inputMode="numeric" min="0"
               className="field mt-1" />
        {!!(snack.cookTimes || []).length && (
          <span className="text-xs font-bold text-muted block mt-1.5">
            Shown as {cookMinutes(snack)} min, the average of {snack.cookTimes.length} timed {snack.cookTimes.length === 1 ? "session" : "sessions"}. This is only the estimate until then.
          </span>
        )}
      </label>
      <label className="block">
        <span className="text-xs font-extrabold text-muted">Ingredients (one per line)</span>
        <textarea value={lines} onChange={(e) => setLines(e.target.value)} rows={6}
                  placeholder={"2 zucchini\n1 cup yogurt"}
                  className="field mt-1 resize-none" />
      </label>
      <button onClick={save} disabled={!title.trim()}
              className="btn-primary w-full"
              style={{ opacity: title.trim() ? 1 : 0.5 }}>
        Save changes
      </button>
    </div>
  );
}

function ManualForm({ initialUrl, onSave }) {
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState(initialUrl || "");
  const [veg, setVeg] = useState("");
  const [tier, setTier] = useState("assembly");
  const [steps, setSteps] = useState("");
  const [lines, setLines] = useState("");
  const [dinner, setDinner] = useState(false);

  // A dinner starts with no snack timing; turning the tag off gives a snack its default back.
  function toggleDinner() {
    const next = !dinner;
    setDinner(next);
    setTier(next ? null : tier || "assembly");
  }

  function save() {
    if (!title.trim()) return;
    const ingredients = parseIngredientLines(lines);
    onSave({
      id: newId(), title: title.trim(), vegetable: veg.trim().toLowerCase() || "mixed",
      tier: dinner ? tier : tier || "assembly", prepMinutes: null, ingredients,
      steps: steps.trim(), url: cleanUrl(url),
      tags: dinner ? [DINNER_TAG] : [],
      source: "manual", ratings: [], lastMadeWeek: null,
    });
  }

  return (
    <div className="space-y-3">
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Recipe name"
             aria-label="Recipe name" className="field" />
      <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Recipe link (optional)"
             aria-label="Recipe link (optional)" type="url" inputMode="url" className="field" />
      <input value={veg} onChange={(e) => setVeg(e.target.value)} placeholder="Main vegetable"
             aria-label="Main vegetable" className="field" />
      <div className="flex gap-2">
        <Pill active={dinner} onClick={toggleDinner}>{TAG_LABEL[DINNER_TAG]}</Pill>
      </div>
      <TierPills tier={tier} setTier={setTier} optional={dinner} />
      <textarea value={steps} onChange={(e) => setSteps(e.target.value)} rows={3}
                placeholder="Description: how to make it"
                aria-label="Description: how to make it"
                className="field resize-none" />
      <textarea value={lines} onChange={(e) => setLines(e.target.value)} rows={5}
                placeholder={"One ingredient per line\n2 zucchini\n1 cup yogurt"}
                aria-label="Ingredients, one per line"
                className="field resize-none" />
      <button onClick={save} disabled={!title.trim()}
              className="btn-primary w-full"
              style={{ opacity: title.trim() ? 1 : 0.5 }}>
        Save to library
      </button>
    </div>
  );
}

/* ----------------------------------------------------------- history view */

function HistoryView({ weeks, exposures, library }) {
  const vegStats = useMemo(() => {
    const map = {};
    for (const w of weeks) {
      for (const e of w.entries || []) {
        if (!e.vegetable) continue;
        if (!map[e.vegetable]) map[e.vegetable] = { veg: e.vegetable, tries: [], count: 0 };
        map[e.vegetable].count += 1;
        if (e.verdict) map[e.vegetable].tries.push(VERDICTS[e.verdict].score);
      }
    }
    return Object.values(map).map((v) => {
      const t = v.tries;
      const recent = t.slice(-3);
      const earlier = t.slice(0, Math.max(0, t.length - 3));
      const recentAvg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
      const earlierAvg = earlier.length ? earlier.reduce((a, b) => a + b, 0) / earlier.length : null;
      const warming = recentAvg != null && earlierAvg != null && recentAvg > earlierAvg + 0.3;
      return { ...v, recentAvg, warming, exposures: exposures[v.veg] ?? v.count };
    }).sort((a, b) => b.exposures - a.exposures);
  }, [weeks, exposures]);

  const past = [...weeks].reverse();

  if (!vegStats.length && !past.length) {
    return (
      <Empty icon={TrendingUp}>
        Once you've logged a week, vegetable-by-vegetable exposure counts show up here.
      </Empty>
    );
  }

  return (
    <div className="px-5">
      <section className="mb-7">
        <h2 className="font-display text-xl font-semibold mb-1">Exposures by vegetable</h2>
        <p className="text-[13px] font-semibold text-muted leading-relaxed mb-3">
          Acceptance often takes ten or more calm tries. A short bar isn't a no yet.
        </p>
        <div className="sticker divide-y-2 divide-line overflow-hidden">
          {vegStats.map((v) => (
            <div key={v.veg} className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[15px] font-extrabold inline-flex items-center gap-2 min-w-0">
                  <VegDot veg={v.veg} /> <span className="truncate">{v.veg}</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  {v.warming && <span className="chip bg-mint text-mintink">warming up</span>}
                  <ExposureMeter count={v.exposures} color={vegColor(v.veg)} />
                </span>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h2 className="font-display text-xl font-semibold mb-3">Past weeks</h2>
        <div className="space-y-3.5">
          {past.map((w) => (
            <div key={w.id} className="sticker px-4 py-3.5">
              <h3 className="inline-block bg-butter border-2 border-ink rounded-full px-3 py-0.5 font-display text-sm font-semibold mb-2.5">{prettyWeek(w.id)}</h3>
              <ul className="space-y-1.5">
                {(w.entries || []).map((e, i) => (
                  <li key={i} className="flex items-center justify-between gap-3 text-[15px]">
                    <span className="font-bold truncate">{e.title}</span>
                    {e.verdict && (
                      <span className={`chip shrink-0 text-ink ${VERDICTS[e.verdict].bg}`}>
                        {VERDICTS[e.verdict].label}
                      </span>
                    )}
                  </li>
                ))}
                {!(w.entries || []).length && <li className="text-sm font-bold text-muted">Nothing logged</li>}
              </ul>
            </div>
          ))}
          {!past.length && <p className="text-sm font-bold text-muted">This is your first week.</p>}
        </div>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------- auth */

function LoginForm() {
  const [mode, setMode] = useState("signin"); // "signin" | "signup"
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [sentTo, setSentTo] = useState(null); // email a confirmation link went to
  const signup = mode === "signup";

  async function submit(e) {
    e.preventDefault();
    if (!supabase) return;
    setBusy(true);
    setError(null);
    if (!signup) {
      const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (error) setError("That email and password didn't work.");
    } else {
      // The confirmation link brings them back here, already signed in.
      const { data, error } = await supabase.auth.signUp({
        email: email.trim(), password,
        options: { emailRedirectTo: window.location.origin + import.meta.env.BASE_URL },
      });
      if (error) {
        setError(/not allowed|disabled/i.test(error.message) ? "New accounts aren't open yet. Ask whoever runs this app to make you one." : error.message);
      } else if (!data.session) {
        setSentTo(email.trim());
      }
    }
    setBusy(false);
  }

  function switchMode() {
    setMode(signup ? "signin" : "signup");
    setError(null);
  }

  if (sentTo) {
    return (
      <div className="min-h-screen flex items-center justify-center px-5 bg-blush text-ink">
        <div className="sticker w-full p-6" style={{ maxWidth: 360 }}>
          <h1 className="font-display text-2xl font-semibold mb-2">Check your email</h1>
          <p className="text-sm font-semibold text-muted leading-relaxed">
            We sent a link to <b className="text-ink">{sentTo}</b>. Open it on this device to finish making your account.
          </p>
          <button onClick={() => { setSentTo(null); setMode("signin"); }} className="btn-plain w-full mt-4">Back to sign in</button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-5 bg-blush">
      <form onSubmit={submit} className="sticker w-full p-6" style={{ maxWidth: 360 }}>
        <div className="flex items-center gap-3 mb-5">
          <img
            src={`${import.meta.env.BASE_URL}icon.svg`} alt=""
            className="w-11 h-11 rounded-2xl border-2 border-ink"
          />
          <h1 className="font-display text-2xl font-semibold">Morsel</h1>
        </div>
        {!supabaseConfigured && (
          <p className="mb-3 text-[13px] font-bold text-muted">
            Supabase isn't configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.
          </p>
        )}
        <input
          type="email" autoComplete="email" required value={email}
          onChange={(e) => setEmail(e.target.value)} placeholder="Email" aria-label="Email"
          className="field mb-3"
        />
        <input
          type="password" autoComplete={signup ? "new-password" : "current-password"} required
          minLength={signup ? 8 : undefined} value={password}
          onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Password"
          className="field"
        />
        {error && (
          <div className="mt-3 rounded-2xl border-2 border-ink bg-peach px-3.5 py-2.5 text-[13px] font-bold">
            {error}
          </div>
        )}
        <button
          type="submit" disabled={busy || !supabaseConfigured}
          className="btn-primary w-full mt-4"
          style={{ opacity: busy || !supabaseConfigured ? 0.6 : 1 }}
        >
          {busy ? <Loader2 size={16} className="animate-spin" /> : signup ? "Create account" : "Sign in"}
        </button>
        <button type="button" onClick={switchMode} className="mt-4 w-full text-center text-xs font-bold underline">
          {signup ? "I already have an account" : "New here? Create an account"}
        </button>
      </form>
    </div>
  );
}

/* -------------------------------------------------------------- households */
/* Each login belongs to one household; all plans, lists and the library are
   the household's. Creating, joining and leaving go through database functions
   (migration 0003) so nobody can add themselves to a household without a code. */

async function loadHousehold(userId) {
  const { data: me, error } = await supabase.from("household_members")
    .select("household_id, show_shared").eq("user_id", userId).maybeSingle();
  if (error) throw error;
  if (!me) return null;
  const [{ data: h, error: hErr }, { data: members, error: mErr }] = await Promise.all([
    supabase.from("households").select("id, name, share_library, created_by").eq("id", me.household_id).single(),
    supabase.from("household_members").select("user_id, email").eq("household_id", me.household_id).order("joined_at"),
  ]);
  if (hErr || mErr) throw hErr || mErr;
  return { ...h, show_shared: me.show_shared, members: members || [] };
}

// Database errors raised by the household functions are written for people.
const householdError = (e) => e?.message || "Something went wrong. Try again.";

function HouseholdSetup({ userId, onDone, onSignOut }) {
  const [approved, setApproved] = useState(null); // null while checking
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(null); // "create" | "join"
  const [error, setError] = useState(null);

  // Only approved accounts can start a household (approval is ticked by hand in
  // Supabase); anyone can join one with a member's invite code.
  const checkApproval = useCallback(async () => {
    const { data } = await supabase.from("profiles").select("approved").eq("user_id", userId).maybeSingle();
    setApproved(!!data?.approved);
  }, [userId]);
  useEffect(() => { checkApproval(); }, [checkApproval]);

  async function run(kind) {
    setBusy(kind);
    setError(null);
    const { error } = kind === "create"
      ? await supabase.rpc("create_household", { household_name: name })
      : await supabase.rpc("join_household", { invite_code: code });
    if (error) { setError(householdError(error)); setBusy(null); return; }
    onDone();
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-5 bg-blush text-ink">
      <div className="sticker w-full p-6" style={{ maxWidth: 380 }}>
        <div className="flex items-center gap-3 mb-2">
          <span className="w-11 h-11 rounded-2xl bg-butter border-2 border-ink flex items-center justify-center">
            <Carrot size={24} />
          </span>
          <h1 className="font-display text-2xl font-semibold">Set up your household</h1>
        </div>
        <p className="text-sm font-semibold text-muted leading-relaxed mb-5">
          Your household shares one weekly plan, shopping list and library.
        </p>

        {approved === null && <div className="flex justify-center py-3"><Loader2 className="animate-spin text-muted" size={20} /></div>}
        {approved === false && (
          <div className="rounded-2xl border-2 border-ink bg-butter px-4 py-3 text-[13px] font-bold leading-relaxed">
            Starting a new household needs your account to be approved first. You can join a household with an invite code right away.
            <button onClick={checkApproval} className="block mt-1.5 text-xs underline">Check again</button>
          </div>
        )}
        {approved && <>
        <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) run("create"); }}>
          <label className="block text-xs font-extrabold mb-1.5" htmlFor="hh-name">Start a new one</label>
          <input id="hh-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60}
                 placeholder="Household name, e.g. The Parkers" className="field" />
          <button type="submit" disabled={!!busy || !name.trim()} className="btn-primary w-full mt-3"
                  style={{ opacity: busy || !name.trim() ? 0.5 : 1 }}>
            {busy === "create" ? <Loader2 size={16} className="animate-spin" /> : "Create household"}
          </button>
        </form>
        </>}

        <form onSubmit={(e) => { e.preventDefault(); if (code.trim()) run("join"); }} className="mt-6">
          <label className="block text-xs font-extrabold mb-1.5" htmlFor="hh-code">{approved ? "Or join one with an invite code" : "Join with an invite code"}</label>
          <input id="hh-code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())}
                 placeholder="8-character code" autoCapitalize="characters" className="field font-mono tracking-widest" />
          <button type="submit" disabled={!!busy || !code.trim()} className="btn-plain w-full mt-3"
                  style={{ opacity: busy || !code.trim() ? 0.5 : 1 }}>
            {busy === "join" ? <Loader2 size={16} className="animate-spin" /> : "Join household"}
          </button>
        </form>

        {error && (
          <div className="mt-4 rounded-2xl border-2 border-ink bg-peach px-3.5 py-2.5 text-[13px] font-bold">{error}</div>
        )}
        <button onClick={onSignOut} className="mt-5 text-xs font-bold underline">Sign out</button>
      </div>
    </div>
  );
}

function HouseholdToggle({ on, onClick, busy, disabled, title, children }) {
  return (
    <button onClick={onClick} disabled={disabled} aria-pressed={on}
            className="w-full text-left flex items-start gap-3 py-2.5">
      <span className={`mt-0.5 w-11 h-6 shrink-0 rounded-full border-2 border-ink relative ${on ? "bg-mint" : "bg-white"}`}>
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-ink transition-all ${on ? "left-5" : "left-0.5"}`} />
      </span>
      <span>
        <span className="block text-[15px] font-extrabold">
          {title} {busy && <Loader2 size={13} className="inline animate-spin" />}
        </span>
        <span className="block text-xs font-semibold text-muted leading-relaxed">{children}</span>
      </span>
    </button>
  );
}

// Whether the cooking screen keeps the display awake. This device only.
function KeepAwakeToggle() {
  const [on, setOn] = useState(loadAwake);
  const toggle = () => { saveAwake(!on); setOn(!on); };
  return (
    <>
      <h3 className="text-xs font-extrabold mt-5">This device</h3>
      <HouseholdToggle on={on} onClick={toggle} title="Keep screen on while cooking">
        {canWakeLock
          ? "Stops the screen dimming or locking while the cooking screen is open."
          : "This browser can't keep the screen on, so the screen will sleep as usual."}
      </HouseholdToggle>
    </>
  );
}

// Colour theme for this device only. Applies instantly; see themes.js.
function ThemePicker() {
  const [theme, setTheme] = useState(loadTheme);
  const pick = (id) => { saveTheme(id); setTheme(id); };
  return (
    <>
      <h3 className="text-xs font-extrabold mt-5">Theme</h3>
      <p className="text-xs font-semibold text-muted mb-2">Just for this device.</p>
      <div className="grid grid-cols-5 gap-2" role="radiogroup" aria-label="Colour theme">
        {THEMES.map((t) => {
          const on = t.id === theme;
          return (
            <button key={t.id} role="radio" aria-checked={on} onClick={() => pick(t.id)}
                    className="flex flex-col items-center gap-1 min-h-[44px] rounded-2xl py-1.5">
              <span className={`relative w-10 h-10 rounded-full border-2 border-ink overflow-hidden ${on ? "shadow-sticker-sm" : ""}`}
                    style={{ background: `linear-gradient(135deg, ${t.colors.blush} 50%, ${t.colors.berry} 50%)` }}>
                {on && (
                  <span className="absolute inset-0 flex items-center justify-center">
                    <span className="w-5 h-5 rounded-full bg-white border-2 border-ink flex items-center justify-center">
                      <Check size={11} strokeWidth={3} />
                    </span>
                  </span>
                )}
              </span>
              <span className={`text-[11px] leading-tight text-center ${on ? "font-extrabold" : "font-bold text-muted"}`}>{t.name}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function HouseholdPanel({ household, userId, onChange, onSignOut, flash }) {
  const [name, setName] = useState(household.name);
  const [invite, setInvite] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [removing, setRemoving] = useState(null); // member waiting for "Yes, remove"
  const lastOne = household.members.length <= 1;
  const isCreator = household.created_by === userId; // only the creator can remove members

  async function act(kind, fn) {
    setBusy(kind);
    setError(null);
    const { data, error } = await fn();
    setBusy(null);
    if (error) { setError(householdError(error)); return null; }
    return { data };
  }

  async function saveName() {
    const n = name.trim();
    if (!n || n === household.name) return;
    if (await act("name", () => supabase.rpc("update_household", { new_name: n }))) {
      onChange();
      flash("Renamed");
    }
  }

  async function toggleShowShared() {
    if (await act("show", () => supabase.rpc("set_show_shared", { show: !household.show_shared }))) onChange();
  }

  async function toggleShare() {
    const on = !household.share_library;
    if (await act("share", () => supabase.rpc("update_household", { share: on }))) onChange();
  }

  async function makeInvite() {
    const res = await act("invite", () => supabase.rpc("create_household_invite"));
    if (res) setInvite(res.data);
  }

  async function removeMember(m) {
    if (await act("remove", () => supabase.rpc("remove_household_member", { member_id: m.user_id }))) {
      setRemoving(null);
      onChange();
      flash(`Removed ${m.email || "them"}`);
    }
  }

  async function leave() {
    if (await act("leave", () => supabase.rpc("leave_household"))) onChange();
  }

  return (
    <div>
      <label className="block text-xs font-extrabold mb-1.5" htmlFor="hh-rename">Name</label>
      <div className="flex gap-2">
        <input id="hh-rename" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} className="field flex-1" />
        <button onClick={saveName} disabled={!!busy || !name.trim() || name.trim() === household.name}
                className="btn-plain shrink-0" style={{ opacity: !name.trim() || name.trim() === household.name ? 0.5 : 1 }}>
          Save
        </button>
      </div>

      <h3 className="text-xs font-extrabold mt-5 mb-1.5">Members</h3>
      <ul className="space-y-1">
        {household.members.map((m) => (
          <li key={m.user_id} className="flex items-center gap-2 min-h-[40px]">
            <span className="flex-1 min-w-0 text-sm font-bold truncate">
              {m.email || "Member"}{m.user_id === userId && <span className="text-muted"> (you)</span>}
              {m.user_id === household.created_by && <span className="text-muted"> · created it</span>}
            </span>
            {isCreator && m.user_id !== userId && (removing === m.user_id ? (
              <>
                <button onClick={() => setRemoving(null)} className="text-xs font-bold underline shrink-0">Cancel</button>
                <button onClick={() => removeMember(m)} disabled={!!busy}
                        className="btn text-xs bg-berry text-white shrink-0 min-h-[36px] px-3">
                  {busy === "remove" ? <Loader2 size={14} className="animate-spin" /> : "Yes, remove"}
                </button>
              </>
            ) : (
              <button onClick={() => setRemoving(m.user_id)} className="text-xs font-bold underline shrink-0">Remove</button>
            ))}
          </li>
        ))}
      </ul>
      {removing && (
        <p className="text-xs font-bold text-muted mt-1">
          They lose access to this household's plans and library straight away. Everything they added stays here.
        </p>
      )}

      <div className="mt-3">
        {invite ? (
          <div className="rounded-2xl border-2 border-ink bg-white px-4 py-3">
            <div className="font-mono text-2xl font-bold tracking-[0.3em] text-center">{invite}</div>
            <p className="text-xs font-semibold text-muted text-center mt-1">
              Works for 7 days. They sign in, choose "Join household" and type it in.
            </p>
            <button onClick={() => navigator.clipboard?.writeText(invite).then(() => flash("Code copied"))}
                    className="btn-plain w-full mt-2 text-sm"><Copy size={14} /> Copy code</button>
          </div>
        ) : (
          <button onClick={makeInvite} disabled={!!busy} className="btn-plain w-full text-sm">
            {busy === "invite" ? <Loader2 size={16} className="animate-spin" /> : <><Plus size={15} /> Invite someone</>}
          </button>
        )}
      </div>

      <h3 className="text-xs font-extrabold mt-5">Sharing</h3>
      <HouseholdToggle on={household.share_library} onClick={toggleShare} busy={busy === "share"} disabled={!!busy} title="Share our library">
        Other households can see our recipes and cook times and copy them. Our ratings and plans stay private.
      </HouseholdToggle>
      <HouseholdToggle on={household.show_shared} onClick={toggleShowShared} busy={busy === "show"} disabled={!!busy} title="Show other households' libraries">
        Mixes recipes from households that share theirs into the Library tab, with an "Other households" filter. Just for you.
      </HouseholdToggle>

      <KeepAwakeToggle />
      <ThemePicker />

      {error && (
        <div className="mt-3 rounded-2xl border-2 border-ink bg-peach px-3.5 py-2.5 text-[13px] font-bold">{error}</div>
      )}

      <div className="flex gap-2 mt-6">
        <button onClick={onSignOut} className="btn-plain flex-1 text-sm">Sign out</button>
        {!confirmLeave ? (
          <button onClick={() => setConfirmLeave(true)} className="btn-plain flex-1 text-sm">Leave household</button>
        ) : (
          <button onClick={leave} disabled={!!busy} className="btn flex-1 text-sm bg-berry text-white">
            {busy === "leave" ? <Loader2 size={16} className="animate-spin" /> : lastOne ? "Leave and delete everything" : "Yes, leave"}
          </button>
        )}
      </div>
      {confirmLeave && (
        <p className="text-xs font-bold text-muted mt-2">
          {lastOne
            ? "You're the only member, so leaving deletes this household's library, plans and history for good."
            : `You'll lose access to this household's plans and library. The others keep them.${
                isCreator ? " The longest-standing member takes over removing members." : ""}`}
        </p>
      )}
    </div>
  );
}

export default function SnackPlanner() {
  const [session, setSession] = useState(undefined);
  const [household, setHousehold] = useState(undefined); // undefined while loading, null when the login has none
  const [householdFailed, setHouseholdFailed] = useState(false);
  const userId = session?.user?.id;

  useEffect(() => {
    if (!supabase) { setSession(null); return; }
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  const refreshHousehold = useCallback(async () => {
    if (!userId) return;
    try {
      setHousehold(await loadHousehold(userId));
      setHouseholdFailed(false);
    } catch (e) {
      console.error("loading household failed", e);
      setHouseholdFailed(true);
    }
  }, [userId]);

  useEffect(() => { setHousehold(undefined); refreshHousehold(); }, [refreshHousehold]);

  const signOut = () => supabase.auth.signOut();

  if (session === undefined || (session && household === undefined && !householdFailed)) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-blush">
        <Loader2 className="animate-spin text-muted" size={22} />
      </div>
    );
  }
  if (!session) return <LoginForm />;
  if (householdFailed && household === undefined) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 px-5 bg-blush text-ink">
        <p className="text-sm font-bold text-center">Couldn't load your household. Check your connection.</p>
        <button onClick={refreshHousehold} className="btn-plain text-sm"><RefreshCw size={14} /> Try again</button>
        <button onClick={signOut} className="text-xs font-bold underline">Sign out</button>
      </div>
    );
  }
  if (!household) return <HouseholdSetup userId={userId} onDone={refreshHousehold} onSignOut={signOut} />;
  return (
    <SnackPlannerApp key={household.id} household={household} userId={userId}
                     onHouseholdChange={refreshHousehold} onSignOut={signOut} />
  );
}
