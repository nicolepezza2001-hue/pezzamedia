import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
// Tasks HQ Worker: one Durable Object ("Board") holds everything.
// Every /api call needs the password in the X-Key header (Worker secret KEY).
import { DurableObject } from "cloudflare:workers";
import Anthropic from "@anthropic-ai/sdk";

const ORIGINS = ["https://pezzamedia.com", "https://www.pezzamedia.com"];
const TRASH_MAX = 500;

function cors(req) {
  const o = req.headers.get("Origin") || "";
  const ok = ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
  return {
    "Access-Control-Allow-Origin": ok ? o : ORIGINS[0],
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Key, X-Sweep",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
const json = (data, status, req) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors(req) } });

function sameKey(a, b) {
  const x = new TextEncoder().encode(a || ""), y = new TextEncoder().encode(b || "");
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0 && x.length > 0;
}

// The two background checkers: Nicky's own Claude and her work Claude.
const SWEEPERS = ["claude", "work"];
async function sweepKey(password, who) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("tasks-hq-sweep:" + who));
  return "sw_" + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40);
}
// What a background check may do: read the board, post suggestions, answer comments,
// record its run, and tick a task done when there's clear evidence (review only).
function sweepAllowed(method, path, who) {
  const p = path.replace(/\/+$/, "");
  // Brand guide text sections: both checkers may read and write them (cards checked in the handler).
  if (/^\/api\/kits\/[\w-]+(\/sections)?$/.test(p) && (method === "GET" || (method === "PUT" && p.endsWith("/sections")))) return true;
  if (method === "GET" && ["/api/board", "/api/suggestions/log", "/api/ping"].includes(p)) return true;
  if (method === "POST" && (p === "/api/suggestions" || p === "/api/sweep" || p === "/api/events" || p === "/api/events/add" ||
    /^\/api\/suggestions\/[\w-]+\/(reply|withdraw)$/.test(p) || /^\/api\/tasks\/[\w-]+\/done$/.test(p))) return true;
  // Extra powers Nicky gave her work Claude (2026-11-18), on the sn and tmrw cards only.
  if (who === "work") {
    if (method === "POST" && (p === "/api/tasks" || /^\/api\/tasks\/[\w-]+\/resolve$/.test(p))) return true;
    if (p === "/api/calendar" && (method === "GET" || method === "POST")) return true;
    if (/^\/api\/calendar\/[\w-]+$/.test(p) && method === "PUT") return true;
    // Meeting notes (Nicky, 2026-11-20): read, add items, answer items, log a meeting.
    if (p === "/api/notes" && (method === "GET" || method === "POST")) return true;
    if (method === "POST" && (p === "/api/notes/meeting" || /^\/api\/notes\/[\w-]+\/answer$/.test(p))) return true;
    // Nicky (2026-12-07): edit meeting-notes items (sn/tmrw/both, limited fields, never delete) and move sn/tmrw task due dates.
    if (method === "PUT" && (/^\/api\/notes\/item\/[\w-]+$/.test(p) || /^\/api\/tasks\/[\w-]+$/.test(p))) return true;
  }
  // Nicky (2026-12-01): the personal Claude may add tasks straight onto Pezza Media and the personal cards.
  if (who === "claude" && method === "POST" && p === "/api/tasks") return true;
  // Nicky (2026-12-04): and edit tasks there (dates, text), same cards.
  if (who === "claude" && method === "PUT" && /^\/api\/tasks\/[\w-]+$/.test(p)) return true;
  // Nicky (2026-12-07): each Upwork application sent counts as one done on the scoreboard.
  if (who === "claude" && method === "POST" && p === "/api/stats/applied") return true;
  return false;
}
// Cards the personal Claude may add tasks to directly (never sn/tmrw, never the Jobs card).
const CLAUDE_TASK_CARDS = ["pezza", "study", "family", "tallulah", "frolic", "admin"];
// Cards each background check may change. Work Claude: the two brands only.
const WORK_CARDS = ["sn", "tmrw"];
const mayTouch = (role, project) => role === "owner" || (role === "work" ? WORK_CARDS.includes(project) : !WORK_CARDS.includes(project));

// ----- stage 7 tools -----
// Each tool keeps its own list under its own storage key ("col:<name>"), so the main board stays small.
// ----- stage 8: passkeys (Touch ID / Face ID) -----
// One passkey works on every page of pezzamedia.com (the rpID is the bare domain).
const PK_ORIGINS = ["https://pezzamedia.com", "https://www.pezzamedia.com"];
function pkOrigin(req, env) {
  const o = req.headers.get("Origin") || "";
  const ok = PK_ORIGINS.includes(o) || (env.DEV_ORIGIN && o === env.DEV_ORIGIN);
  return ok ? { origin: o, rpID: new URL(o).hostname.replace(/^www\./, "") } : null;
}

const COLS = ["proof", "calendar", "swipe", "queries", "words", "pitches", "focus"];
const COL_MAX = 3000;
// Keep a tool item to plain fields only: strings, numbers, true/false, lists of short strings.
function cleanItem(input, base = {}) {
  const out = { ...base };
  let n = 0;
  for (const [k, v] of Object.entries(input || {})) {
    if (!/^[a-zA-Z][\w]{0,30}$/.test(k) || ["id", "created", "today"].includes(k) || ++n > 40) continue;
    if (typeof v === "string") out[k] = v.slice(0, 6000);
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean" || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 40).map((x) => (typeof x === "object" && x ? cleanItem(x) : String(x).slice(0, 300)));
  }
  return out;
}
const N2T_SCHEMA = {
  type: "object", additionalProperties: false, required: ["summary", "items"],
  properties: {
    summary: { type: "string", description: "2-4 short plain sentences: what the notes are about and what was decided." },
    items: { type: "array", items: {
      type: "object", additionalProperties: false,
      required: ["project", "kind", "text", "who", "due", "quote", "alreadyOnList"],
      properties: {
        project: { type: "string", description: "card id" },
        kind: { type: "string", enum: ["task", "waiting", "repeat"] },
        text: { type: "string", description: "Starts with a verb, plain words, max ~90 characters" },
        who: { type: "string", description: "First name for waiting items, else empty" },
        due: { type: "string", description: "YYYY-MM-DD only when the notes give a real date, else empty" },
        quote: { type: "string", description: "The exact words from the notes this came from (short)" },
        alreadyOnList: { type: "string", description: "Text of the matching open task if it's already on her list, else empty" },
      },
    } },
  },
};
async function notesToTasks(env, { notes, projects, open, today }) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const system = `You read meeting notes Nicky pasted into her private task board and pull out possible tasks.
Today is ${today} (her local date). Cards (id: name, group, what it is):
${projects.map((p) => `- ${p.id}: ${p.name} (${p.group}) ${p.blurb || ""}`).join("\n")}
Rules:
- Only real actions: something she must do (task), something she asked someone else for (waiting, who = their first name), or something recurring (repeat). Skip chit-chat and FYIs.
- Personal things never go on a work card, and work things never on a personal card.
- Task text starts with a verb, plain words, max ~90 characters. Turn "next Friday" etc. into YYYY-MM-DD from today's date; no date if none is given.
- If an item is already on her open list (below), still return it but put that task's text in alreadyOnList.
- quote: the short exact words from the notes that the item came from.
Her open tasks:
${open.map((t) => `- [${t.project}] ${t.text}`).join("\n") || "(none)"}`;
  const res = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 8000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: N2T_SCHEMA } },
    system,
    messages: [{ role: "user", content: `Notes:\n${notes}` }],
  });
  if (res.stop_reason === "refusal") throw new Error("Claude declined");
  return JSON.parse(res.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    const url = new URL(req.url);
    if (url.pathname === "/" ) return json({ ok: true, app: "Tasks HQ" }, 200, req);
    if (!env.KEY) return json({ error: "Password not set on the Worker yet" }, 503, req);
    const stub = env.BOARD.get(env.BOARD.idFromName("main"));
    const ip = req.headers.get("CF-Connecting-IP") || "local";
    // Owner = the password. Background checks use their own limited key (X-Sweep),
    // derived from the password, so no extra secret is needed and they can't edit tasks.
    // Touch ID / Face ID sign-in: the only routes that work without the password.
    if (url.pathname === "/api/passkey/login/options" || url.pathname === "/api/passkey/login/verify") {
      const where = pkOrigin(req, env);
      if (!where || req.method !== "POST") return json({ error: "Not allowed here" }, 403, req);
      const body = await req.json().catch(() => ({}));
      const [status, data] = await stub.passkeyLogin(url.pathname.endsWith("options") ? "options" : "verify", body, where, ip);
      return json(data, status, req);
    }
    let role = null;
    if (sameKey(req.headers.get("X-Key"), env.KEY)) role = "owner";
    else if (req.headers.get("X-Sweep")) {
      for (const who of SWEEPERS) if (sameKey(req.headers.get("X-Sweep"), await sweepKey(env.KEY, who))) role = who;
    }
    if (!role) {
      // Only wrong guesses count towards the 10-minute lock, and the right password always works, even during a lock
      // (Nicky got logged out 2026-11-20: her work Claude's keyless calls from the same Mac were locking her out).
      const guessed = req.headers.get("X-Key") || req.headers.get("X-Sweep");
      if (await stub.tooManyFails(ip)) return json({ error: "Too many wrong tries. Wait 10 minutes." }, 429, req);
      if (guessed) await stub.fail(ip);
      const sw = req.headers.get("X-Sweep");
      return json({ error: sw ? "Wrong X-Sweep key: use the full sw_ key from your instructions, exactly as given"
        : req.headers.get("X-Key") ? "Wrong password" : "No key sent. Background checks: add the header X-Sweep with your sw_ key (never the password)" }, 401, req);
    }
    if (role !== "owner" && !sweepAllowed(req.method, url.pathname, role)) return json({ error: "The background check can't do that" }, 403, req);
    try {
      const body = ["POST", "PUT"].includes(req.method) ? await req.json().catch(() => ({})) : null;
      const [status, data] = await stub.handle(req.method, url.pathname, body, role, pkOrigin(req, env));
      return json(data, status, req);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500, req);
    }
  },
};


const uid = () => crypto.randomUUID().slice(0, 8);
const plusDaysUTC = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const KINDS = ["task", "waiting", "repeat"];
const REPEATS = ["daily", "weekdays", "weekly", "monthly", "quarterly", "yearly"];
function addPeriod(iso, repeat) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (repeat === "daily") dt.setUTCDate(dt.getUTCDate() + 1);
  else if (repeat === "weekdays") { do dt.setUTCDate(dt.getUTCDate() + 1); while ([0, 6].includes(dt.getUTCDay())); }
  else if (repeat === "weekly") dt.setUTCDate(dt.getUTCDate() + 7);
  else {
    const months = { monthly: 1, quarterly: 3, yearly: 12 }[repeat] || 1;
    const day = dt.getUTCDate();
    dt.setUTCDate(1);
    dt.setUTCMonth(dt.getUTCMonth() + months);
    const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
    dt.setUTCDate(Math.min(day, last));
  }
  return dt.toISOString().slice(0, 10);
}
// Keep only the fields a task may have, trimmed and checked.
function cleanTask(input, base = {}) {
  const t = { ...base };
  for (const k of ["text", "detail", "link", "source", "who"]) {
    if (k in input) t[k] = String(input[k] ?? "").trim().slice(0, k === "detail" ? 4000 : 500);
  }
  for (const k of ["due", "asked"]) if (k in input) t[k] = isDate(input[k]) ? input[k] : "";
  if ("kind" in input && KINDS.includes(input.kind)) t.kind = input.kind;
  if ("repeat" in input) t.repeat = REPEATS.includes(input.repeat) ? input.repeat : "";
  if ("project" in input) t.project = String(input.project);
  t.kind ||= "task";
  if (t.kind === "repeat" && !t.repeat) t.repeat = "monthly";
  return t;
}

// ----- suggestions -----
const LOG_MAX = 3000;
const norm = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
function similar(a, b) {
  const A = new Set(norm(a).split(" ").filter((w) => w.length > 2)), B = new Set(norm(b).split(" ").filter((w) => w.length > 2));
  if (!A.size || !B.size) return norm(a) === norm(b);
  let both = 0; for (const w of A) if (B.has(w)) both++;
  return both / (A.size + B.size - both) >= 0.8;
}
// Structured reply the comment fixer must return.
const FIX_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["reply", "action", "changes", "rule"],
  properties: {
    reply: { type: "string", description: "One short plain sentence saying what you changed, e.g. 'Moved to Tmrw and set due Fri 21 Nov.'" },
    action: { type: "string", enum: ["none", "accept", "dismiss"] },
    changes: {
      type: "object", additionalProperties: false,
      required: ["project", "text", "detail", "due", "kind", "who", "repeat"],
      properties: {
        project: { anyOf: [{ type: "null" }, { type: "string" }] }, text: { anyOf: [{ type: "null" }, { type: "string" }] },
        detail: { anyOf: [{ type: "null" }, { type: "string" }] },
        due: { anyOf: [{ type: "null" }, { type: "string" }], description: "YYYY-MM-DD, or empty string to clear" },
        kind: { anyOf: [{ type: "null" }, { type: "string", enum: ["task", "waiting", "repeat"] }] },
        who: { anyOf: [{ type: "null" }, { type: "string" }] },
        repeat: { anyOf: [{ type: "null" }, { type: "string", enum: ["weekly", "monthly", "quarterly", "yearly"] }] },
      },
    },
    rule: { anyOf: [{ type: "null" }, {
      type: "object", additionalProperties: false, required: ["project", "text", "detail"],
      properties: { project: { type: "string" }, text: { type: "string" }, detail: { type: "string" } },
    }] },
  },
};
async function askClaudeToFix(env, { suggestion, comment, projects, today }) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const system = `You fix one suggested task on Nicky's private task board after she comments on it.
Today is ${today} (her local date). Cards (id: name, group, what it is):
${projects.map((p) => `- ${p.id}: ${p.name} (${p.group}) ${p.blurb || ""}`).join("\n")}
Rules:
- Apply exactly what her comment asks. Leave every other field null (null = unchanged).
- Personal things never go on a work card, and work things never on a personal card.
- Task text starts with a verb, plain words, max ~90 characters. Only set a due date when there is a real one; turn "next Friday" etc. into YYYY-MM-DD from today's date.
- "waiting" means she asked someone for something: set who to their first name.
- action is "accept" only if she clearly says to add/accept it, "dismiss" only if she clearly says to drop/remove it; otherwise "none".
- If her comment states a lasting rule for a card ("always...", "never...", "from now on..."), also return it as rule, with the card id; otherwise rule is null.
- reply: one short friendly sentence in plain English saying what you changed. No jargon.`;
  const res = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: FIX_SCHEMA } },
    system,
    messages: [{ role: "user", content: `Suggestion:\n${JSON.stringify(suggestion, null, 1)}\n\nHer comment:\n${comment}` }],
  });
  if (res.stop_reason === "refusal") throw new Error("Claude declined");
  const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return JSON.parse(text);
}

const DEFAULT_PROJECTS = [
  { id: "sn", name: "Simply Nootropics", group: "work", blurb: "Day job: senior content strategist.",
    logo: "logos/sn.png", color: "#A9D3EE", dashboard: "", order: 1 },
  { id: "tmrw", name: "Tmrw", group: "work", blurb: "Klaviyo, Tmrw Lab, blogs, PR.",
    logo: "logos/tmrw.png", color: "#2755C4", dashboard: "", order: 2 },
  { id: "pezza", name: "Pezza Media", group: "work", blurb: "Freelance clients and invoices.",
    logo: "logos/pezza.png", color: "#E8D8D5", dashboard: "", order: 3 },
  { id: "jobs", name: "Looking for a job", group: "work", special: "jobs", blurb: "Job picks, proposals, outreach.",
    icon: "💼", color: "#C2D9BC", dashboard: "/jobs/", order: 4 },
  { id: "study", name: "Study", group: "personal", blurb: "My StudyHub.", icon: "📚", color: "#F3D9A4", dashboard: "https://frolickingnicky.com/hub/", order: 11 },
  { id: "family", name: "Family research", group: "personal", blurb: "Family history digging.", icon: "🌳", color: "#B8D8C8", dashboard: "", order: 12 },
  { id: "tallulah", name: "Tallulah writing", group: "personal", blurb: "Tallulah Has Nothing.", icon: "✍️", color: "#D9C6EC", dashboard: "", order: 13 },
  { id: "frolic", name: "Frolicking Nicky", group: "personal", blurb: "Travel, fun and adventures.", icon: "🌸", color: "#F6C6D0", dashboard: "", order: 14 },
  { id: "admin", name: "Life Admin", group: "personal", special: "admin", blurb: "Tax, accountant, bills and habits.", icon: "🗂️", color: "#E6D3B3", dashboard: "", order: 15 },
];
const SEED_VERSION = 4;

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.fails = new Map();
  }
  async load() {
    if (this.data) return this.data;
    let d = await this.ctx.storage.get("board");
    if (!d) {
      d = { version: 1, created: new Date().toISOString(), projects: DEFAULT_PROJECTS, tasks: [], notes: [],
            suggestions: [], suggestionLog: [], trash: [], lastSweep: null, settings: {} };
      await this.ctx.storage.put("board", d);
    }
    for (const k of ["projects", "tasks", "notes", "suggestions", "suggestionLog", "trash", "habits"]) d[k] ||= [];
    d.settings ||= {};
    // 2026-11-18: Nicky chose her own tree picture for Family research, so drop the older icon pick once.
    if ((d.settings.iconsV || 1) < 2) { if (d.settings.icons) delete d.settings.icons.family; d.settings.iconsV = 2; }
    if (!d.stats) {
      // First run of the scoreboard: count what was already ticked.
      d.stats = { days: {} };
      for (const t of d.tasks) if (t.done && t.doneDay) d.stats.days[t.doneDay] = (d.stats.days[t.doneDay] || 0) + 1;
    }
    if ((d.settings.seedVersion || 1) < SEED_VERSION) {
      // Add new default cards and refresh the default ones; projects Nicky added herself are kept.
      for (const def of DEFAULT_PROJECTS) {
        const i = d.projects.findIndex((x) => x.id === def.id);
        if (i >= 0) d.projects[i] = { ...d.projects[i], ...def }; else d.projects.push(def);
      }
      d.settings.seedVersion = SEED_VERSION;
      await this.ctx.storage.put("board", d);
    }
    this.data = d;
    return d;
  }
  async save() {
    this.data.updated = new Date().toISOString();
    await this.ctx.storage.put("board", this.data);
  }
  tooManyFails(ip) {
    const f = this.fails.get(ip);
    return !!f && f.n >= 10 && Date.now() - f.t < 600000;
  }
  fail(ip) {
    const f = this.fails.get(ip);
    if (!f || Date.now() - f.t > 600000) this.fails.set(ip, { n: 1, t: Date.now() });
    else f.n++;
  }
  trashItem(kind, item) {
    this.data.trash.unshift({ tid: uid(), kind, item, deleted: new Date().toISOString() });
    this.data.trash.length = Math.min(this.data.trash.length, TRASH_MAX);
  }

  // Passkey sign-in (no password). On success the Worker hands back the password, so the page signs in as usual.
  async passkeyLogin(step, body, where, ip) {
    // No lock here: a passkey can't be guessed, and Touch ID must still work while wrong passwords are blocked.
    const creds = (await this.ctx.storage.get("passkeys")) || [];
    if (!creds.length) return [404, { error: "No Touch ID set up yet. Sign in with your password, then tap Set up Touch ID." }];
    if (step === "options") {
      const opts = await generateAuthenticationOptions({ rpID: where.rpID, userVerification: "required", allowCredentials: [] });
      // Several pages/devices can be waiting at once (the pages fetch this ahead of the tap), so keep a few.
      const list = ((await this.ctx.storage.get("pk:logins")) || []).filter((c) => c.exp > Date.now()).slice(-19);
      list.push({ challenge: opts.challenge, exp: Date.now() + 300000 });
      await this.ctx.storage.put("pk:logins", list);
      return [200, opts];
    }
    let sent = "";
    try { sent = JSON.parse(new TextDecoder().decode(isoBase64URL.toBuffer(body.response.response.clientDataJSON))).challenge; } catch (e) {}
    const list = (await this.ctx.storage.get("pk:logins")) || [];
    const ch = list.find((c) => c.challenge === sent && c.exp > Date.now());
    const cred = creds.find((c) => c.id === body?.response?.id);
    if (!ch || !cred) { return [401, { error: "That didn't work. Try again or use your password." }]; }
    let v;
    try {
      v = await verifyAuthenticationResponse({ response: body.response, expectedChallenge: ch.challenge, expectedOrigin: where.origin, expectedRPID: where.rpID,
        credential: { id: cred.id, publicKey: isoBase64URL.toBuffer(cred.publicKey), counter: cred.counter || 0, transports: cred.transports }, requireUserVerification: true });
    } catch (e) { v = null; }
    await this.ctx.storage.put("pk:logins", list.filter((c) => c !== ch));
    if (!v?.verified) { return [401, { error: "That didn't work. Try again or use your password." }]; }
    cred.counter = v.authenticationInfo.newCounter; cred.lastUsed = new Date().toISOString();
    await this.ctx.storage.put("passkeys", creds);
    return [200, { key: this.env.KEY }];
  }

  async handle(method, path, body, role = "owner", where = null) {
    const d = await this.load();
    const p = path.replace(/\/+$/, "");
    if (p === "/api/ping") return [200, { ok: true }];
    if (p === "/api/board" && method === "GET" && role === "work") {
      // Work Claude sees only Simply Nootropics and Tmrw, never the personal cards.
      const mine = (x) => WORK_CARDS.includes(x.project);
      return [200, { projects: d.projects.filter((x) => WORK_CARDS.includes(x.id)).map(({ id, name, group, blurb }) => ({ id, name, group, blurb })),
        tasks: d.tasks.filter(mine).map(({ id, project, kind, who, text, due, asked, repeat, done, doneDay, detail, link, source, addedBy, created }) =>
          ({ id, project, kind, who: who || "", text, due: due || "", asked: asked || "", repeat: repeat || "", done: !!done, doneDay: doneDay || "", detail: detail || "", link: link || "", source: source || "", addedBy: addedBy || "", created })),
        notes: d.notes.filter(mine), suggestions: d.suggestions.filter(mine), sweeps: d.sweeps || {}, updated: d.updated || d.created }];
    }
    if (p === "/api/board" && method === "GET") {
      return [200, { projects: d.projects, tasks: d.tasks, notes: d.notes, suggestions: d.suggestions, habits: d.habits,
                     lastSweep: d.lastSweep, sweeps: d.sweeps || {}, stats: d.stats || { days: {} }, updated: d.updated || d.created, settings: d.settings }];
    }
    if (p === "/api/export" && method === "GET") {
      const tools = { kits: (await this.ctx.storage.get("kits")) || {}, meetings: (await this.ctx.storage.get("meet")) || {} };
      for (const c of COLS) tools[c] = (await this.ctx.storage.get("col:" + c)) || [];
      return [200, { exported: new Date().toISOString(), ...d, tools }];
    }

    // Projects: POST upserts by id, DELETE moves to trash.
    if (p === "/api/projects" && method === "POST") {
      if (!body?.id || !body?.name) return [400, { error: "id and name are required" }];
      const i = d.projects.findIndex((x) => x.id === body.id);
      const pr = { group: "work", color: "#E8D8D5", order: 99, ...(i >= 0 ? d.projects[i] : {}), ...body };
      if (i >= 0) d.projects[i] = pr; else d.projects.push(pr);
      await this.save();
      return [200, pr];
    }
    const m = p.match(/^\/api\/projects\/([\w-]+)$/);
    if (m && method === "DELETE") {
      const i = d.projects.findIndex((x) => x.id === m[1]);
      if (i < 0) return [404, { error: "No such project" }];
      this.trashItem("project", d.projects.splice(i, 1)[0]);
      await this.save();
      return [200, { ok: true }];
    }
    if (p === "/api/trash" && method === "GET") return [200, d.trash];
    const board = (extra = {}) => [200, { projects: d.projects, tasks: d.tasks, notes: d.notes, suggestions: d.suggestions, habits: d.habits,
                                lastSweep: d.lastSweep, sweeps: d.sweeps || {}, stats: d.stats || { days: {} }, updated: d.updated, settings: d.settings, ...extra }];
    const hasProject = (id) => d.projects.some((x) => x.id === id);
    const today = isDate(body?.today) ? body.today : new Date().toISOString().slice(0, 10);

    // ----- Upwork applications on the scoreboard (Nicky, 2026-12-07) -----
    // Each job marked "sent" on Jobs HQ counts as one done on its day. Idempotent per job id;
    // on:false (skipped or unmarked) takes it back off. Skipped jobs never count.
    if (p === "/api/stats/applied" && method === "POST") {
      if (role === "work") return [403, { error: "Not allowed." }];
      const items = Array.isArray(body?.items) ? body.items.slice(0, 500) : [body || {}];
      d.stats ||= { days: {} };
      d.stats.applied ||= {};
      let changed = 0;
      for (const it of items) {
        const job = String(it?.job || "");
        if (!/^[\w.-]{1,100}$/.test(job)) continue;
        const day = isDate(it?.day) ? it.day : today;
        const had = d.stats.applied[job];
        if (it?.on === false) {
          if (had) { if (d.stats.days[had]) d.stats.days[had]--; delete d.stats.applied[job]; changed++; }
        } else if (!had) {
          d.stats.applied[job] = day; d.stats.days[day] = (d.stats.days[day] || 0) + 1; changed++;
        }
      }
      if (changed) { d.updated = new Date().toISOString(); await this.save(); }
      return [200, { ok: true, changed, stats: { days: d.stats.days } }];
    }

    // ----- tasks (kinds: task, waiting, repeat) -----
    if (p === "/api/tasks" && method === "POST") {
      const t = cleanTask(body);
      if (!t.text) return [400, { error: "The task needs some text" }];
      if (!hasProject(t.project)) return [400, { error: "Unknown card" }];
      if (!mayTouch(role, t.project)) return [403, { error: role === "work" ? "Work Claude can only add to Simply Nootropics and Tmrw" : "That card is off limits for this check" }];
      if (role === "claude" && !CLAUDE_TASK_CARDS.includes(t.project)) return [403, { error: "Claude can add tasks to Pezza Media, Study, Family, Tallulah, Frolic and Life Admin only" }];
      if (role !== "owner") {
        if (d.tasks.some((x) => !x.done && x.project === t.project && similar(x.text, t.text))) return [409, { error: "Already on the list" }];
        t.addedBy = role;
      }
      if (t.kind === "waiting" && !t.asked) t.asked = today;
      Object.assign(t, { id: uid(), created: new Date().toISOString(), done: false });
      d.tasks.push(t);
      await this.save();
      return board();
    }
    let tm = p.match(/^\/api\/tasks\/([\w-]+)(?:\/(done|chased|resolve|progress|snooze))?$/);
    if (tm) {
      const t = d.tasks.find((x) => x.id === tm[1]);
      if (!t) return [404, { error: "That task isn't there any more" }];
      if (!mayTouch(role, t.project)) return [403, { error: "That card is off limits for this check" }];
      if (tm[2] === "resolve" && method === "POST") {
        // Close a waiting-on item because the person delivered, keeping the evidence.
        if (t.kind !== "waiting") return [400, { error: "Only waiting-on items can be resolved" }];
        if (t.done) return [200, { ok: true, already: true }];
        t.done = true; t.doneAt = new Date().toISOString(); t.doneDay = today;
        t.resolution = { answer: String(body?.answer || "").slice(0, 1000), source: String(body?.source || "").slice(0, 200), link: String(body?.link || "").slice(0, 500) };
        if (role !== "owner") t.closedBy = role;
        d.stats ||= { days: {} };
        await this.save();
        return role === "owner" ? board() : [200, { ok: true, id: t.id }];
      }
      if (!tm[2] && method === "PUT" && role === "work") {
        // Work Claude may only move the due date of sn/tmrw tasks (Nicky, 2026-12-07).
        const extra = Object.keys(body || {}).filter((k) => k !== "due" && k !== "today");
        if (extra.length || !("due" in body)) return [403, { error: "Work Claude can only change the due date" }];
        if (body.due && !isDate(body.due)) return [400, { error: "Due must be YYYY-MM-DD" }];
        if (t.kind !== "waiting" && (body.due || "") !== (t.due || "")) delete t.snoozeUntil;
        t.due = body.due || ""; if (!t.due) delete t.due;
        t.editedBy = "work"; t.edited = new Date().toISOString();
        await this.save(); return [200, { ok: true, id: t.id }];
      }
      if (!tm[2] && method === "PUT") {
        const next = cleanTask(body, t);
        if (role === "claude" && !(CLAUDE_TASK_CARDS.includes(t.project) && CLAUDE_TASK_CARDS.includes(next.project)))
          return [403, { error: "Claude can edit tasks on Pezza Media, Study, Family, Tallulah, Frolic and Life Admin only" }];
        if (!next.text) return [400, { error: "The task needs some text" }];
        if (!hasProject(next.project)) return [400, { error: "Unknown card" }];
        // Changing the date by hand ends a snooze on a task.
        if (t.kind !== "waiting" && next.due !== t.due) delete t.snoozeUntil;
        Object.assign(t, next, { edited: new Date().toISOString() });
      } else if (!tm[2] && method === "DELETE") {
        d.tasks.splice(d.tasks.indexOf(t), 1);
        this.trashItem("task", t);
        await this.save();
        return board({ trashed: d.trash[0].tid });
      } else if (tm[2] === "chased" && method === "POST") {
        // Waiting-on items restart their 5-day clock; a normal task just remembers when she chased.
        if (t.kind === "waiting") t.asked = today;
        t.chasedAt = today; delete t.snoozeUntil;
        t.chasedCount = (t.chasedCount || 0) + 1;
      } else if (tm[2] === "snooze" && method === "POST") {
        // Waiting-on items: back to Waiting on others for N days, not counted as a chase (Nicky, 2026-11-25).
        // Tasks and repeats: the due date moves forward N days so the row drops into Coming up (Nicky, 2026-11-26).
        const n = [1, 3, 5, 7].includes(+body?.days) ? +body.days : 3;
        if (t.kind === "waiting") t.snoozeUntil = plusDaysUTC(today, n);
        else { const base = t.due && t.due > today ? t.due : today; t.due = t.snoozeUntil = plusDaysUTC(base, n); }
      } else if (tm[2] === "progress" && method === "POST") {
        if (body?.on === false) { delete t.progress; delete t.progressAt; } else { t.progress = true; t.progressAt = today; }
      } else if (tm[2] === "done" && method === "POST") {
        const done = body?.done !== false;
        // A background check may only tick things done, with its evidence; never untick.
        if (role !== "owner" && !done) return [403, { error: "The background check can't untick tasks" }];
        if (done && !t.done) {
          t.done = true;
          if (role !== "owner") { t.doneBy = role; t.doneWhy = String(body?.why || "").slice(0, 300); }
          t.doneAt = new Date().toISOString();
          t.doneDay = today;
          // Scoreboard: count finished items per day (kept even if the task is later deleted).
          d.stats ||= { days: {} };
          d.stats.days[today] = (d.stats.days[today] || 0) + 1;
          if (t.kind === "repeat" && t.repeat && !t.nextId) {
            const copy = { ...t, id: uid(), created: new Date().toISOString(), done: false,
                           due: addPeriod(t.due || today, t.repeat), prevId: t.id };
            for (const k of ["doneAt", "doneDay", "nextId", "edited", "snoozeUntil", "progress", "progressAt", "chasedAt"]) delete copy[k];
            t.nextId = copy.id;
            d.tasks.push(copy);
          }
        } else if (!done && t.done) {
          t.done = false;
          if (t.doneDay && d.stats?.days?.[t.doneDay]) d.stats.days[t.doneDay]--;
          delete t.doneAt; delete t.doneDay;
          // Unticking a repeat removes the copy it made, unless that copy was already changed or ticked.
          const next = t.nextId && d.tasks.find((x) => x.id === t.nextId);
          if (next && !next.done && !next.edited) d.tasks.splice(d.tasks.indexOf(next), 1);
          delete t.nextId;
        }
      } else return [405, { error: "Not allowed" }];
      await this.save();
      return board();
    }

    // ----- habits (Life Admin): "avoid" = days since the last slip, "daily" = a tick per day with a streak -----
    if (p === "/api/habits" && method === "POST") {
      const name = String(body?.name || "").trim().slice(0, 80);
      if (!name) return [400, { error: "The habit needs a name" }];
      const kind = body?.kind === "avoid" ? "avoid" : "daily";
      const h = { id: uid(), name, kind, created: new Date().toISOString(), since: today };
      if (kind === "avoid") { h.lastSlip = isDate(body?.lastSlip) ? body.lastSlip : today; h.slips = []; }
      else h.days = [];
      d.habits.push(h);
      await this.save();
      return board();
    }
    const hm = p.match(/^\/api\/habits\/([\w-]+)(?:\/(slip|unslip|tick))?$/);
    if (hm) {
      const h = d.habits.find((x) => x.id === hm[1]);
      if (!h) return [404, { error: "That habit isn't there any more" }];
      if (!hm[2] && method === "PUT") {
        if ("name" in body) h.name = String(body.name || "").trim().slice(0, 80) || h.name;
        if (h.kind === "avoid" && isDate(body?.lastSlip)) h.lastSlip = body.lastSlip;
      } else if (!hm[2] && method === "DELETE") {
        d.habits.splice(d.habits.indexOf(h), 1);
        this.trashItem("habit", h);
        await this.save();
        return board({ trashed: d.trash[0].tid });
      } else if (hm[2] === "slip" && method === "POST" && h.kind === "avoid") {
        // Keep the old date so Undo can put it back.
        h.slips = [...(h.slips || []), h.lastSlip].slice(-200);
        h.lastSlip = today;
      } else if (hm[2] === "unslip" && method === "POST" && h.kind === "avoid") {
        if (!h.slips?.length) return [400, { error: "Nothing to undo" }];
        h.lastSlip = h.slips.pop();
      } else if (hm[2] === "tick" && method === "POST" && h.kind === "daily") {
        const day = isDate(body?.day) ? body.day : today;
        const set = new Set(h.days || []);
        if (body?.done === false) set.delete(day); else set.add(day);
        h.days = [...set].sort().slice(-800);
      } else return [405, { error: "Not allowed" }];
      await this.save();
      return board();
    }

    // ----- Meeting notes: things to raise, prep per call, notes after the call (storage key "meet") -----
    // POST /api/notes from the main page with {project, text} and no person is still an "Always remember" rule (handled below).
    const isRule = p === "/api/notes" && method === "POST" && role === "owner" && body && "project" in body && !("person" in body);
    if (!isRule && (p === "/api/notes" || p.startsWith("/api/notes/meeting") || p.startsWith("/api/notes/planned") || p === "/api/notes/prep" || /^\/api\/notes\/item\/[\w-]+$/.test(p) || /^\/api\/notes\/[\w-]+\/(answer|raise|reopen)$/.test(p))) {
      const M = (await this.ctx.storage.get("meet")) || { items: [], meetings: [], prep: {} };
      M.items ||= []; M.meetings ||= []; M.prep ||= {}; M.planned ||= [];
      const saveM = () => this.ctx.storage.put("meet", M);
      // Brands: sn, tmrw, both (sn + tmrw), personal (Nicky, 2026-11-20). Work Claude sees and adds sn / tmrw / both only.
      const WB = ["sn", "tmrw", "both"];
      const BR = role === "owner" ? [...WB, "personal"] : WB;
      const seeItem = (x) => role === "owner" || WB.includes(x.brand);
      const seeMeet = (x) => role === "owner" || !x.brand || WB.includes(x.brand);
      const str = (v, n) => String(v ?? "").trim().slice(0, n);
      const all = () => [200, { items: M.items.filter(seeItem), meetings: M.meetings.filter(seeMeet).slice().sort((a, b) => b.date.localeCompare(a.date)),
        prep: role === "owner" ? M.prep : {}, planned: M.planned.filter((x) => !x.done && seeMeet(x)),
        people: [...new Set([...M.items.map((x) => x.person), ...M.planned.filter((x) => !x.done).map((x) => x.person)].filter(Boolean))].sort() }];
      if (p === "/api/notes" && method === "GET") return all();
      if (p === "/api/notes" && method === "POST") {
        const it = { text: str(body?.text, 500), person: str(body?.person, 80), brand: BR.includes(body?.brand) ? body.brand : "",
          source: str(body?.source, 200), link: str(body?.link, 500), detail: str(body?.detail, 2000) };
        if (!it.text || !it.person) return [400, { error: "Needs the text and who to raise it with" }];
        if (role !== "owner" && !it.brand) return [403, { error: "Work Claude can only add Simply Nootropics (sn), Tmrw (tmrw) or both items" }];
        if (M.items.some((x) => x.status !== "answered" && norm(x.person) === norm(it.person) && similar(x.text, it.text))) return [409, { error: "Already on the list for " + it.person }];
        const n = { id: uid(), ...it, status: "open", added: isDate(body?.date) ? body.date : today, created: new Date().toISOString(), addedBy: role === "owner" ? "" : role };
        M.items.push(n); await saveM();
        return role === "owner" ? all() : [200, { ok: true, id: n.id }];
      }
      if (p === "/api/notes/meeting" && method === "POST") {
        const mt = { date: isDate(body?.date) ? body.date : today, title: str(body?.title, 200), notes: str(body?.notes, 100000), link: str(body?.link, 500),
          person: str(body?.person, 80), brand: BR.includes(body?.brand) ? body.brand : "", event: str(body?.event, 300) };
        if (!mt.title) return [400, { error: "Needs a title" }];
        const same = M.meetings.find((x) => x.date === mt.date && norm(x.title) === norm(mt.title));
        if (same && !seeMeet(same)) return [403, { error: "That meeting is off limits for this check" }];
        let id;
        if (same) { for (const k of Object.keys(mt)) if (mt[k] || k === "notes") same[k] = mt[k] || same[k]; same.edited = new Date().toISOString(); id = same.id; }
        else { id = uid(); M.meetings.push({ id, ...mt, created: new Date().toISOString(), addedBy: role === "owner" ? "" : role }); }
        M.meetings.sort((a, b) => b.date.localeCompare(a.date)); M.meetings.length = Math.min(M.meetings.length, 300);
        await saveM();
        return role === "owner" ? all() : [200, { ok: true, id }];
      }
      // Planned meetings whose date isn't fixed yet (Nicky, 2026-11-20): {title, person, when (free text), date (optional), brand}.
      const pm = p.match(/^\/api\/notes\/planned(?:\/([\w-]+))?$/);
      if (pm && role === "owner") {
        const clean = (b, base = {}) => {
          const x = { ...base };
          for (const [k, n] of [["title", 200], ["person", 80], ["when", 120]]) if (k in (b || {})) x[k] = str(b[k], n);
          if ("date" in (b || {})) x.date = isDate(b.date) ? b.date : "";
          if ("brand" in (b || {})) x.brand = BR.includes(b.brand) ? b.brand : "";
          return x;
        };
        if (!pm[1] && method === "POST") {
          const x = clean(body);
          if (!x.title) return [400, { error: "Give the meeting a name" }];
          M.planned.push({ id: uid(), ...x, created: new Date().toISOString() }); await saveM(); return all();
        }
        const x = M.planned.find((y) => y.id === pm[1]);
        if (!x) return [404, { error: "That planned meeting isn't there any more" }];
        if (method === "PUT") { Object.assign(x, clean(body)); if (body?.done) x.done = true; await saveM(); return all(); }
        if (method === "DELETE") { M.planned = M.planned.filter((y) => y !== x); delete M.prep["planned:" + x.id]; await saveM(); return all(); }
      }
      const dm = p.match(/^\/api\/notes\/meeting\/([\w-]+)$/);
      if (dm && method === "DELETE" && role === "owner") { M.meetings = M.meetings.filter((x) => x.id !== dm[1]); await saveM(); return all(); }
      if (p === "/api/notes/prep" && method === "PUT" && role === "owner") {
        const k = str(body?.key, 300); if (!k) return [400, { error: "Which call?" }];
        if (str(body?.text, 20000)) M.prep[k] = { text: str(body.text, 20000), at: new Date().toISOString() }; else delete M.prep[k];
        await saveM(); return all();
      }
      const am = p.match(/^\/api\/notes\/([\w-]+)\/(answer|raise|reopen)$/);
      if (am && method === "POST") {
        const it = M.items.find((x) => x.id === am[1]);
        if (!it) return [404, { error: "That item isn't there any more" }];
        if (!seeItem(it)) return [403, { error: "That item is off limits for this check" }];
        if (role !== "owner" && am[2] !== "answer") return [403, { error: "Not allowed" }];
        if (am[2] === "raise") { it.status = "raised"; it.raisedOn = isDate(body?.date) ? body.date : today; }
        if (am[2] === "reopen") { it.status = "open"; delete it.answer; delete it.raisedOn; delete it.answeredOn; }
        if (am[2] === "answer") {
          it.status = "answered"; it.answeredOn = isDate(body?.date) ? body.date : today;
          it.answer = { text: str(body?.answer, 2000), source: str(body?.source, 200), link: str(body?.link, 500), meeting: str(body?.meeting, 20), by: role === "owner" ? "nicky" : role };
        }
        await saveM();
        return role === "owner" ? all() : [200, { ok: true, id: it.id }];
      }
      const im = p.match(/^\/api\/notes\/item\/([\w-]+)$/);
      if (im && role === "work" && method === "PUT") {
        const it = M.items.find((x) => x.id === im[1]);
        if (!it || !WB.includes(it.brand)) return [404, { error: "That item isn't there any more" }];
        const allowed = ["text", "person", "brand", "link", "detail"];
        const extra = Object.keys(body || {}).filter((k) => !allowed.includes(k) && k !== "today");
        if (extra.length) return [403, { error: "Work Claude can only change text, person, brand, link and detail" }];
        if ("brand" in body && !WB.includes(body.brand)) return [403, { error: "Brand must be sn, tmrw or both" }];
        for (const [k, n] of [["text", 500], ["person", 80], ["link", 500], ["detail", 2000]]) if (k in body) it[k] = str(body[k], n) || (k === "text" || k === "person" ? it[k] : "");
        if ("brand" in body) it.brand = body.brand;
        it.editedBy = "work"; it.edited = new Date().toISOString();
        await saveM(); return [200, { ok: true, id: it.id }];
      }
      if (im && role === "owner") {
        const it = M.items.find((x) => x.id === im[1]);
        if (!it) return [404, { error: "That item isn't there any more" }];
        if (method === "DELETE") { M.items = M.items.filter((x) => x !== it); await saveM(); return all(); }
        if (method === "PUT") {
          for (const [k, n] of [["text", 500], ["person", 80], ["source", 200], ["link", 500], ["detail", 2000]]) if (k in body) it[k] = str(body[k], n) || (k === "text" || k === "person" ? it[k] : "");
          if ("brand" in body) it.brand = BR.includes(body.brand) ? body.brand : "";
          await saveM(); return all();
        }
      }
      return [405, { error: "Not allowed" }];
    }

    // ----- Always remember notes -----
    if (p === "/api/notes" && method === "POST") {
      const text = String(body?.text || "").trim().slice(0, 300);
      if (!text) return [400, { error: "The note needs some text" }];
      if (!hasProject(body.project)) return [400, { error: "Unknown card" }];
      d.notes.push({ id: uid(), project: body.project, text, detail: String(body.detail || "").trim().slice(0, 4000),
                     source: String(body.source || "").slice(0, 300), created: new Date().toISOString() });
      await this.save();
      return board();
    }
    const nm = p.match(/^\/api\/notes\/([\w-]+)$/);
    if (nm) {
      const n = d.notes.find((x) => x.id === nm[1]);
      if (!n) return [404, { error: "That note isn't there any more" }];
      if (method === "PUT") {
        if ("text" in body) n.text = String(body.text || "").trim().slice(0, 300) || n.text;
        if ("detail" in body) n.detail = String(body.detail || "").trim().slice(0, 4000);
        n.edited = new Date().toISOString();
      } else if (method === "DELETE") {
        d.notes.splice(d.notes.indexOf(n), 1);
        this.trashItem("note", n);
        await this.save();
        return board({ trashed: d.trash[0].tid });
      } else return [405, { error: "Not allowed" }];
      await this.save();
      return board();
    }

    // ----- suggestions (Claude never adds tasks itself; Nicky taps Add) -----
    if (p === "/api/suggestions/log" && method === "GET") return [200, { log: d.suggestionLog, open: d.suggestions }];
    if (p === "/api/suggestions" && method === "POST") {
      const items = Array.isArray(body?.items) ? body.items : [body];
      const result = { posted: [], skipped: [] };
      for (const raw of items) {
        const t = cleanTask(raw || {});
        t.why = String(raw?.why || "").trim().slice(0, 300);
        if (!t.text || !hasProject(t.project)) { result.skipped.push({ text: t.text, reason: "missing text or unknown card" }); continue; }
        const dup = [...d.suggestions, ...d.suggestionLog, ...d.tasks.filter((x) => !x.done)].find((x) => similar(x.text, t.text));
        if (dup) { result.skipped.push({ text: t.text, reason: "already suggested or on the list" }); continue; }
        if (t.kind === "waiting" && !t.asked) t.asked = today;
        Object.assign(t, { id: uid(), created: new Date().toISOString(), by: role === "owner" ? String(raw?.by || "claude").slice(0, 40) : role, comments: [] });
        d.suggestions.push(t);
        result.posted.push({ id: t.id, project: t.project, text: t.text });
      }
      if (result.posted.length) await this.save();
      return [200, result];
    }
    const wm = p.match(/^\/api\/suggestions\/([\w-]+)\/withdraw$/);
    if (wm && method === "POST") {
      const sg = d.suggestions.find((x) => x.id === wm[1]);
      if (!sg) return [404, { error: "That suggestion has already been handled" }];
      if (role !== "owner" && sg.by !== role) return [403, { error: "A check can only withdraw its own suggestions" }];
      d.suggestions.splice(d.suggestions.indexOf(sg), 1);
      d.suggestionLog.unshift({ ...sg, status: "withdrawn", why2: String(body?.why || "").slice(0, 300), closed: new Date().toISOString() });
      d.suggestionLog.length = Math.min(d.suggestionLog.length, LOG_MAX);
      await this.save();
      return [200, { ok: true }];
    }
    const sm = p.match(/^\/api\/suggestions\/([\w-]+)\/(add|dismiss|comment|reply)$/);
    if (sm && method === "POST") {
      const sg = d.suggestions.find((x) => x.id === sm[1]);
      if (!sg) return [404, { error: "That suggestion has already been handled" }];
      const close = (status) => {
        d.suggestions.splice(d.suggestions.indexOf(sg), 1);
        d.suggestionLog.unshift({ ...sg, status, closed: new Date().toISOString() });
        d.suggestionLog.length = Math.min(d.suggestionLog.length, LOG_MAX);
      };
      const addTask = () => {
        const t = cleanTask(sg);
        if (t.kind === "waiting" && !t.asked) t.asked = today;
        Object.assign(t, { id: uid(), created: new Date().toISOString(), done: false, fromSuggestion: sg.id });
        d.tasks.push(t);
        close("added");
        return t.id;
      };
      if (sm[2] === "add") { const id = addTask(); await this.save(); return board({ added: id }); }
      if (sm[2] === "dismiss") { close("dismissed"); await this.save(); return board(); }
      if (sm[2] === "reply") {
        // Used by the background sweep to answer a comment the instant fix couldn't handle.
        const c = sg.comments.find((x) => x.id === body?.comment);
        if (!c) return [404, { error: "No such comment" }];
        c.reply = String(body.reply || "").slice(0, 500); c.pending = false;
        if (body.changes) Object.assign(sg, cleanTask(body.changes, sg));
        await this.save();
        return board();
      }
      // comment: save it first, then try the instant fix.
      const text = String(body?.text || "").trim().slice(0, 1000);
      if (!text) return [400, { error: "Type a comment first" }];
      const c = { id: uid(), text, at: new Date().toISOString(), pending: true };
      sg.comments.push(c);
      await this.save();
      if (!this.env.ANTHROPIC_API_KEY) {
        c.reply = "Saved. The next background check will sort this out (instant fixes switch on once the Anthropic key is added).";
        await this.save();
        return board();
      }
      try {
        const before = { project: sg.project, kind: sg.kind, text: sg.text, detail: sg.detail, due: sg.due, who: sg.who, repeat: sg.repeat, why: sg.why, source: sg.source };
        const fix = await askClaudeToFix(this.env, { suggestion: before, comment: text, projects: d.projects, today });
        const ch = {};
        for (const [k, v] of Object.entries(fix.changes || {})) if (v !== null && v !== undefined) ch[k] = v;
        if (ch.project && !hasProject(ch.project)) delete ch.project;
        Object.assign(sg, cleanTask(ch, sg));
        if (fix.rule?.text && hasProject(fix.rule.project)) {
          d.notes.push({ id: uid(), project: fix.rule.project, text: fix.rule.text.slice(0, 300), detail: (fix.rule.detail || "").slice(0, 4000),
                         source: "Your comment", created: new Date().toISOString() });
          fix.reply += " I also pinned it as a rule.";
        }
        c.reply = fix.reply; c.pending = false;
        let added;
        if (fix.action === "accept") added = addTask();
        else if (fix.action === "dismiss") close("dismissed");
        await this.save();
        return board({ fixed: sg.id, added, action: fix.action });
      } catch (e) {
        c.reply = "Saved. I couldn't fix it instantly, so the next background check will.";
        await this.save();
        return board();
      }
    }

    // ----- settings and sweep bookkeeping -----
    if (p === "/api/settings" && method === "PUT") {
      if ("claudeFolder" in body) d.settings.claudeFolder = String(body.claudeFolder || "").trim().slice(0, 300);
      // Her card icon picks: { jobs: 0-3, study: 0-3, ... }
      if (body.icons && typeof body.icons === "object") {
        d.settings.icons ||= {};
        for (const [k, v] of Object.entries(body.icons)) if (/^[\w-]{1,30}$/.test(k) && [0, 1, 2, 3, 4].includes(v)) d.settings.icons[k] = v;
      }
      // Her animation picks: { tick: 0-3, add: 0-3, ... }
      if (body.anims && typeof body.anims === "object") {
        d.settings.anims ||= {};
        for (const [k, v] of Object.entries(body.anims)) if (/^[a-z]{2,12}$/.test(k) && [0, 1, 2, 3].includes(v)) d.settings.anims[k] = v;
      }
      await this.save();
      return [200, d.settings];
    }
    if (p === "/api/sweep" && method === "POST") {
      const who = role === "owner" ? (SWEEPERS.includes(body?.by) ? body.by : "claude") : role;
      const kind = body?.kind === "review" ? "review" : "sweep";
      const at = new Date().toISOString();
      d.sweeps = d.sweeps || {};
      const prev = d.sweeps[who] || {};
      // lastSweep = how far the checker has read; it only moves forward.
      const upTo = body?.lastSweep && !isNaN(Date.parse(body.lastSweep)) ? new Date(body.lastSweep).toISOString() : at;
      d.sweeps[who] = { ...prev, at, kind, lastSweep: prev.lastSweep && prev.lastSweep > upTo ? prev.lastSweep : upTo,
                        summary: String(body?.summary || "").slice(0, 1000), failed: String(body?.failed || "").slice(0, 300) };
      if (who === "claude") d.lastSweep = d.sweeps[who].lastSweep;
      d.sweepLog = [{ at, who, kind, summary: d.sweeps[who].summary, failed: d.sweeps[who].failed }, ...(d.sweepLog || [])].slice(0, 300);
      await this.save();
      return [200, { lastSweep: d.sweeps[who].lastSweep, sweeps: d.sweeps }];
    }

    // ----- calendar of everything (main page) -----
    // Google Calendar events come from the background checks: each checker replaces its own events
    // for the dates it read ("claude" = personal calendar, "work" = work calendar).
    if (p === "/api/events" && method === "POST") {
      const from = isDate(body?.from) ? body.from : today, to = isDate(body?.to) ? body.to : from;
      const who = role === "owner" ? (body?.who === "work" ? "work" : "claude") : role;
      const all = (await this.ctx.storage.get("events")) || [];
      const keep = all.filter((e) => e.who !== who || e.date < from || e.date > to);
      const items = (Array.isArray(body?.items) ? body.items : []).slice(0, 500).map((x) => cleanItem(x))
        .filter((x) => isDate(x.date) && x.title && x.date >= from && x.date <= to)
        .map((x) => ({ id: uid(), who, date: x.date, time: String(x.time || "").slice(0, 5), end: String(x.end || "").slice(0, 5),
                       title: String(x.title).slice(0, 200), where: String(x.where || "").slice(0, 200), link: String(x.link || "").slice(0, 500),
                       calendar: String(x.calendar || "").slice(0, 60), project: hasProject(x.project) ? x.project : "" }));
      const next = [...keep, ...items].filter((e) => e.date >= plusDaysUTC(today, -60)).slice(-3000);
      await this.ctx.storage.put("events", next);
      return [200, { saved: items.length }];
    }
    // One-off calendar entries (Nicky adds them, or a check adds a booking it found, e.g. Cal.com).
    // Kept as who "nicky" / "booking", so the daily calendar syncs (which replace only "claude"/"work") never wipe them.
    if (p === "/api/events/add" && method === "POST") {
      const x = cleanItem(body || {});
      if (!isDate(x.date) || !x.title) return [400, { error: "Needs a date and a title" }];
      if (x.project && !hasProject(x.project)) return [400, { error: "Unknown card" }];
      if (role !== "owner" && x.project && !mayTouch(role, x.project)) return [403, { error: "That card is off limits for this check" }];
      const all = (await this.ctx.storage.get("events")) || [];
      const title = String(x.title).slice(0, 200), time = String(x.time || "").slice(0, 5);
      if (all.some((e) => e.date === x.date && e.time === time && norm(e.title) === norm(title))) return [200, { ok: true, already: true }];
      const ev = { id: uid(), who: role === "owner" ? "nicky" : "booking", by: role, date: x.date, time, end: String(x.end || "").slice(0, 5), title,
        where: String(x.where || "").slice(0, 200), link: String(x.link || "").slice(0, 500), calendar: String(x.calendar || "").slice(0, 60),
        project: x.project || "", group: x.group === "personal" ? "personal" : x.group === "work" ? "work" : "" };
      all.push(ev);
      await this.ctx.storage.put("events", all);
      return [200, { ok: true, id: ev.id }];
    }
    const evm = p.match(/^\/api\/events\/([\w-]+)$/);
    if (evm && method === "DELETE") {
      const all = (await this.ctx.storage.get("events")) || [];
      const e = all.find((y) => y.id === evm[1]);
      if (!e) return [404, { error: "That event isn't there any more" }];
      if (!["nicky", "booking"].includes(e.who)) return [400, { error: "This one comes from Google Calendar; change it there" }];
      await this.ctx.storage.put("events", all.filter((y) => y !== e));
      return [200, { ok: true }];
    }
    if (p === "/api/agenda" && method === "GET") {
      const col = async (c) => (await this.ctx.storage.get("col:" + c)) || [];
      const [posts, pitches, queries] = await Promise.all([col("calendar"), col("pitches"), col("queries")]);
      return [200, {
        events: (await this.ctx.storage.get("events")) || [],
        posts: posts.filter((x) => isDate(x.date)).map(({ id, date, title, project, channel, status }) => ({ id, date, title, project, channel, status })),
        pitches: pitches.filter((x) => isDate(x.followUp) && !["won", "lost", "replied"].includes(x.status)).map(({ id, followUp, who, company, project }) => ({ id, date: followUp, who, company, project })),
        queries: queries.filter((x) => isDate(x.followUp) && !["rejected", "offer"].includes(x.status)).map(({ id, followUp, name, kind }) => ({ id, date: followUp, name, kind })),
      }];
    }

    // ----- stage 8: set up / list / remove passkeys (password needed) -----
    if (p === "/api/passkeys" && method === "GET") {
      const creds = (await this.ctx.storage.get("passkeys")) || [];
      return [200, { passkeys: creds.map(({ id, label, created, lastUsed }) => ({ id, label, created, lastUsed })) }];
    }
    if (p === "/api/passkey/register/options" && method === "POST") {
      if (!where) return [403, { error: "Set up Touch ID from pezzamedia.com" }];
      const creds = (await this.ctx.storage.get("passkeys")) || [];
      const opts = await generateRegistrationOptions({
        rpName: "Tasks HQ", rpID: where.rpID, userName: "nicky", userDisplayName: "Nicky",
        userID: new TextEncoder().encode("tasks-hq-nicky"), attestationType: "none",
        excludeCredentials: creds.map((c) => ({ id: c.id, transports: c.transports })),
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      });
      await this.ctx.storage.put("pk:reg", { challenge: opts.challenge, exp: Date.now() + 300000 });
      return [200, opts];
    }
    if (p === "/api/passkey/register/verify" && method === "POST") {
      if (!where) return [403, { error: "Set up Touch ID from pezzamedia.com" }];
      const ch = await this.ctx.storage.get("pk:reg");
      if (!ch || ch.exp < Date.now()) return [400, { error: "That took too long. Try again." }];
      let v;
      try { v = await verifyRegistrationResponse({ response: body?.response, expectedChallenge: ch.challenge, expectedOrigin: where.origin, expectedRPID: where.rpID, requireUserVerification: true }); }
      catch (e) { return [400, { error: "Touch ID setup didn't work: " + String(e.message || e).slice(0, 120) }]; }
      await this.ctx.storage.delete("pk:reg");
      if (!v.verified) return [400, { error: "Touch ID setup didn't work. Try again." }];
      const c = v.registrationInfo.credential;
      const creds = (await this.ctx.storage.get("passkeys")) || [];
      creds.push({ id: c.id, publicKey: isoBase64URL.fromBuffer(c.publicKey), counter: c.counter, transports: c.transports || [],
                   label: String(body?.label || "This device").slice(0, 60), created: new Date().toISOString() });
      await this.ctx.storage.put("passkeys", creds.slice(-20));
      return [200, { ok: true }];
    }
    const pkm = p.match(/^\/api\/passkeys\/([\w-]+)$/);
    if (pkm && method === "DELETE") {
      const creds = ((await this.ctx.storage.get("passkeys")) || []).filter((c) => c.id !== pkm[1]);
      await this.ctx.storage.put("passkeys", creds);
      return [200, { ok: true }];
    }

    // ----- content calendar for the brands: /api/calendar (brand = sn / tmrw) -----
    if (p === "/api/calendar" || p.startsWith("/api/calendar/")) {
      const list = (await this.ctx.storage.get("col:calendar")) || [];
      const put = () => this.ctx.storage.put("col:calendar", list);
      const brandOf = (x) => x.brand || x.project || "";
      const out = (x) => ({ id: x.id, date: x.date, brand: brandOf(x), channel: x.channel, title: x.title, status: x.status, link: x.link, source: x.source, addedBy: x.addedBy || "" });
      const ok = (b) => role === "owner" || WORK_CARDS.includes(b);
      const clean = (raw, base = {}) => {
        const it = { ...base };
        for (const k of ["title", "channel", "status", "link", "source", "note"]) if (k in (raw || {})) it[k] = String(raw[k] ?? "").slice(0, k === "note" ? 2000 : 500);
        if ("date" in (raw || {}) && isDate(raw.date)) it.date = raw.date;
        if ("brand" in (raw || {})) { it.brand = String(raw.brand); it.project = it.brand; }
        return it;
      };
      if (p === "/api/calendar" && method === "GET") {
        const from = isDate(body?.from) ? body.from : "";
        return [200, { items: list.filter((x) => ok(brandOf(x))).map(out) }];
      }
      if (p === "/api/calendar" && method === "POST") {
        const items = Array.isArray(body?.items) ? body.items : [body];
        const res = { added: [], updated: [], skipped: [] };
        for (const raw of items) {
          const it = clean(raw);
          if (!it.date || !it.title || !ok(it.brand)) { res.skipped.push({ title: it.title, reason: "needs date, title and brand sn or tmrw" }); continue; }
          // Same brand + date + title = the same item: update it instead of adding a copy.
          const same = list.find((x) => brandOf(x) === it.brand && x.date === it.date && norm(x.title) === norm(it.title));
          if (same) { Object.assign(same, it, { edited: new Date().toISOString() }); res.updated.push(same.id); continue; }
          const n = { ...it, id: uid(), created: new Date().toISOString(), addedBy: role === "owner" ? "" : role };
          list.push(n); res.added.push(n.id);
        }
        await put();
        return [200, res];
      }
      const cid = p.split("/")[3];
      const x = list.find((y) => y.id === cid);
      if (!x) return [404, { error: "That calendar item isn't there any more" }];
      if (!ok(brandOf(x))) return [403, { error: "That item is off limits for this check" }];
      if (method === "PUT") {
        const it = clean(body, x);
        if (!ok(brandOf(it))) return [403, { error: "Brand must be sn or tmrw" }];
        Object.assign(x, it, { edited: new Date().toISOString() });
        await put();
        return [200, { item: out(x) }];
      }
      return [405, { error: "Not allowed" }];
    }

    // ----- brand guides: text sections per card -----
    const GUIDE = ["voice", "spelling", "banned", "formats", "compliance", "usage", "content"];
    const gm = p.match(/^\/api\/kits\/([\w-]+)(\/sections)?$/);
    if (gm && (method === "GET" || (gm[2] && method === "PUT"))) {
      if (!hasProject(gm[1])) return [400, { error: "Unknown card" }];
      if (!mayTouch(role, gm[1])) return [403, { error: "That card is off limits for this check" }];
      const kits = (await this.ctx.storage.get("kits")) || {};
      const k = kits[gm[1]] || {};
      if (method === "GET") return [200, { card: gm[1], colours: k.colours || [], fonts: k.fonts || [], notes: k.notes || "", checked: !!k.checked, sections: k.sections || {} }];
      const sec = { ...(k.sections || {}) };
      for (const key of GUIDE) if (body?.sections && key in body.sections) {
        sec[key] = { text: String(body.sections[key] ?? "").slice(0, 20000), by: role === "owner" ? "nicky" : role, at: new Date().toISOString() };
      }
      kits[gm[1]] = { ...k, sections: sec, updated: new Date().toISOString() };
      await this.ctx.storage.put("kits", kits);
      return [200, { card: gm[1], sections: sec }];
    }

    // ----- stage 7: tool lists -----
    const cm = p.match(/^\/api\/col\/([a-z]+)(?:\/([\w-]+))?$/);
    if (cm) {
      if (!COLS.includes(cm[1])) return [404, { error: "Unknown tool" }];
      const key = "col:" + cm[1];
      const list = (await this.ctx.storage.get(key)) || [];
      const put = async () => { await this.ctx.storage.put(key, list); this.data.updated = new Date().toISOString(); };
      if (!cm[2] && method === "GET") return [200, { items: list }];
      if (!cm[2] && method === "POST") {
        if (list.length >= COL_MAX) return [400, { error: "This tool is full" }];
        const it = { ...cleanItem(body), id: uid(), created: new Date().toISOString() };
        list.push(it); await put();
        return [200, { items: list, added: it.id }];
      }
      const i = list.findIndex((x) => x.id === cm[2]);
      if (i < 0) return [404, { error: "That isn't there any more" }];
      if (method === "PUT") { list[i] = { ...cleanItem(body, list[i]), edited: new Date().toISOString() }; await put(); return [200, { items: list }]; }
      if (method === "DELETE") {
        const [it] = list.splice(i, 1);
        this.trashItem("col", { col: cm[1], ...it });
        await put(); await this.save();
        return [200, { items: list, trashed: d.trash[0].tid }];
      }
      return [405, { error: "Not allowed" }];
    }
    // Brand kits: one object per card.
    if (p === "/api/kits" && method === "GET") return [200, { kits: (await this.ctx.storage.get("kits")) || {} }];
    const km = p.match(/^\/api\/kits\/([\w-]+)$/);
    if (km && method === "PUT") {
      if (!hasProject(km[1])) return [400, { error: "Unknown card" }];
      const kits = (await this.ctx.storage.get("kits")) || {};
      kits[km[1]] = { ...cleanItem(body), sections: (kits[km[1]] || {}).sections || {}, updated: new Date().toISOString() };
      await this.ctx.storage.put("kits", kits);
      return [200, { kits }];
    }
    // Uploaded files (brand logos). Shrunk in the browser first; max ~1.5 MB each.
    if (p === "/api/files" && method === "POST") {
      const data = String(body?.data || "");
      if (!/^data:image\/(png|jpeg|webp|svg\+xml);base64,/.test(data)) return [400, { error: "Only images (PNG, JPG, WebP, SVG)" }];
      if (data.length > 1500000) return [400, { error: "That file is too big" }];
      const id = uid();
      await this.ctx.storage.put("file:" + id, { name: String(body.name || "").slice(0, 120), data, created: new Date().toISOString() });
      return [200, { id }];
    }
    const fm = p.match(/^\/api\/files\/([\w-]+)$/);
    if (fm && method === "GET") { const f = await this.ctx.storage.get("file:" + fm[1]); return f ? [200, f] : [404, { error: "Missing file" }]; }
    if (fm && method === "DELETE") { await this.ctx.storage.delete("file:" + fm[1]); return [200, { ok: true }]; }
    // Little numbers for the Tools cards on the main page.
    if (p === "/api/tools/summary" && method === "GET") {
      const out = {};
      for (const c of COLS) out[c] = (await this.ctx.storage.get("col:" + c)) || [];
      const kits = (await this.ctx.storage.get("kits")) || {};
      return [200, { counts: Object.fromEntries(COLS.map((c) => [c, out[c].length])),
        words: out.words.slice().sort((a, b) => String(a.date).localeCompare(String(b.date))).pop() || null,
        pitchesDue: out.pitches.filter((x) => x.followUp && !["won", "lost", "replied"].includes(x.status)).map((x) => x.followUp),
        queriesOpen: out.queries.filter((x) => ["sent", "partial", "full"].includes(x.status)).length,
        calendar: out.calendar.map((x) => x.date).filter(Boolean),
        focus: out.focus.map((x) => [x.day, x.minutes || 0]),
        kitsChecked: Object.values(kits).filter((k) => k.checked).length, kits: Object.keys(kits).length,
        meetOpen: (((await this.ctx.storage.get("meet")) || {}).items || []).filter((x) => x.status === "open").length }];
    }
    // Notes -> Tasks: Claude reads pasted notes and returns possible tasks. Nothing is added here.
    if (p === "/api/notes-to-tasks" && method === "POST") {
      const notes = String(body?.notes || "").trim().slice(0, 60000);
      if (!notes) return [400, { error: "Paste some notes first" }];
      if (!this.env.ANTHROPIC_API_KEY) return [503, { error: "The Claude key isn't set on the Worker" }];
      const open = d.tasks.filter((t) => !t.done).map((t) => ({ project: t.project, text: t.text }));
      const out = await notesToTasks(this.env, { notes, projects: d.projects, open, today });
      out.items = (out.items || []).filter((x) => hasProject(x.project)).map((x) => ({ ...x, due: isDate(x.due) ? x.due : "" }));
      return [200, out];
    }

    // ----- restore from trash -----
    const rm = p.match(/^\/api\/trash\/([\w-]+)\/restore$/);
    if (rm && method === "POST") {
      const i = d.trash.findIndex((x) => x.tid === rm[1]);
      if (i < 0) return [404, { error: "Not in the bin" }];
      const [entry] = d.trash.splice(i, 1);
      if (entry.kind === "col") {
        const { col, ...it } = entry.item;
        const key = "col:" + col, list = (await this.ctx.storage.get(key)) || [];
        if (!list.some((x) => x.id === it.id)) list.push(it);
        await this.ctx.storage.put(key, list); await this.save();
        return board();
      }
      const list = { task: d.tasks, note: d.notes, project: d.projects, habit: d.habits }[entry.kind];
      if (!list) return [400, { error: "Can't restore that kind yet" }];
      if (!list.some((x) => x.id === entry.item.id)) list.push(entry.item);
      await this.save();
      return board();
    }
    return [404, { error: "Not found" }];
  }
}
