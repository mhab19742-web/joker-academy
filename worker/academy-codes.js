/* أكاديمية الجوكر — بوت أكواد التفعيل
 * Worker مستقل تمامًا عن بوت المسابقة.
 *
 * المسارات:
 *   POST /hook          ← ويبهوك تيليجرام (سر = sha256(BOT_TOKEN))
 *   POST /api/verify    ← الأكاديمية بتنادي عليه للتحقق من الكود (CORS لـ GitHub Pages بس)
 *   GET  /setup?key=TOKEN ← يربط الويبهوك (مرة واحدة)
 *   GET  /               ← صفحة حالة صغيرة
 *
 * أوامر المطور (OWNER_ID):
 *   /code الاسم شهر      → يولّد كود فريد
 *   /codes               → آخر الأكواد وحالتها + آخر محاولات التفعيل
 *   /revoke الكود        → يلغي كود
 *   /requests            → طلبات الأكواد اللي جاية من الناس
 *
 *   POST /api/progress/save  → يحفظ إنجاز درس أو نتيجة اختبار لكود
 *   GET|POST /api/progress   → يرجّع تقدّم الكود + تواريخ الاشتراك
 *   POST /api/state/get|set  → مخزن بوت الانترفيو (سر مشترك، مفاتيح ib: بس)
 *   POST /api/cert/save      → يسجل شهادة بكود التفعيل ويرجّع رقم تحقق
 *   POST /api/cert/check     → يتحقق من شهادة برقم التحقق (اسم + مسار + تاريخ بس)
 *
 * طلب كود من الناس: /start → زرار «اطلب كود» → يختار الخطة → إشعار للمطور
 * (بالاسم واليوزرنيم والـ id والخطة وصورة البروفايل) + رد للشخص إن طلبه وصل.
 */

const PLANS = {
  week: { days: 7, ar: "أسبوع", letter: "W" },
  month: { days: 30, ar: "شهر", letter: "M" },
  year: { days: 365, ar: "سنة", letter: "Y" },
};
const WALLET_DEFAULT = "";   // رقم المحفظة (فودافون كاش أو غيره) — صاحب التطبيق بيحطه بأمر /wallet
const OWNER_USERNAME = "DarkAnubis_07"; // يوزرنيم صاحب التطبيق على تليجرام
const CONFIG_KEY = "config";
// أكواد VIP القديمة اللي كانت متحفرة في الصفحة — بقت في KV، وبتتزرع أول مرة بس
const VIP_SEED = [];   // أكواد VIP بتتعمل من البوت بأمر /vipadd            // {"wallet":"...","prices":{"week":..,"month":..,"year":..}}
const SHELF_DAYS = 180;          // صلاحية الكود قبل التفعيل
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODES_KEY = "codes";
const ALLOWED_ORIGIN = "https://mhab19742-web.github.io";
const ACADEMY_LINK = "https://mhab19742-web.github.io/joker-academy/";
const ACADEMY_NAME = "أكاديمية الجوكر";
const REQ_COOLDOWN = 2 * 60000;  // مفيش إشعار مكرر لنفس الشخص قبل دقيقتين

const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
function arNum(v) {
  return String(v == null ? "" : v).replace(/[0-9]/g, (d) => AR_DIGITS[Number(d)]);
}
function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

let CHAIN = Promise.resolve();
function serial(fn) {
  const run = CHAIN.then(fn, fn);
  CHAIN = run.then(() => {}, () => {});
  return run;
}

async function sha256hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function tg(env, method, payload) {
  if (!env.BOT_TOKEN) return { ok: false, description: "مفيش BOT_TOKEN" };
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload || {}),
      });
    } catch (err) {
      if (attempt < 2) { await sleep(1200); continue; }
      return { ok: false, description: String(err) };
    }
    let data;
    try { data = await res.json(); } catch (err) { data = { ok: false, description: "HTTP " + res.status }; }
    if (data && data.ok) return data;
    const code = (data && data.error_code) || res.status;
    if (code === 429 && attempt < 2) {
      const wait = Number((data && data.parameters && data.parameters.retry_after) || 3);
      await sleep((wait + 1) * 1000);
      continue;
    }
    return data || { ok: false, description: "فشل الاتصال" };
  }
  return { ok: false, description: "فشل الاتصال" };
}

function sendMessage(env, chatId, text, keyboard) {
  const payload = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (keyboard) payload.reply_markup = { inline_keyboard: keyboard };
  return tg(env, "sendMessage", payload);
}

function sendPhoto(env, chatId, photo, caption, keyboard) {
  const payload = { chat_id: chatId, photo, caption, parse_mode: "HTML" };
  if (keyboard) payload.reply_markup = { inline_keyboard: keyboard };
  return tg(env, "sendPhoto", payload);
}

function sendDocument(env, chatId, document, caption, keyboard) {
  const payload = { chat_id: chatId, document, caption, parse_mode: "HTML" };
  if (keyboard) payload.reply_markup = { inline_keyboard: keyboard };
  return tg(env, "sendDocument", payload);
}

async function reply(env, chatId, text, keyboard) {
  return sendMessage(env, chatId, text, keyboard);
}

// ---------------------------------------------------------------- التخزين

async function loadCodes(env) {
  let data = null;
  try { data = await env.CODES_KV.get(CODES_KEY, "json"); } catch (err) { data = null; }
  if (!data || typeof data !== "object") data = {};
  if (!data.items || typeof data.items !== "object") data.items = {};
  if (!Array.isArray(data.log)) data.log = [];
  if (!data.requests || typeof data.requests !== "object") data.requests = {};
  return data;
}

async function saveCodes(env, data) {
  if (data.log.length > 300) data.log = data.log.slice(-300);
  const reqs = Object.values(data.requests).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  if (reqs.length > 300) {
    const keep = new Set(reqs.slice(0, 300).map((r) => String(r.uid)));
    for (const k of Object.keys(data.requests)) if (!keep.has(String(k))) delete data.requests[k];
  }
  await env.CODES_KV.put(CODES_KEY, JSON.stringify(data));
}

// ---------------------------------------------------------------- الأكواد

function planFromWord(word) {
  const w = String(word || "").trim().toLowerCase();
  if (["أسبوع", "اسبوع", "week", "w", "7"].includes(w)) return "week";
  if (["شهر", "month", "m", "30"].includes(w)) return "month";
  if (["سنة", "سنه", "عام", "year", "y", "365"].includes(w)) return "year";
  return null;
}

function randomCode(plan) {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return "JK-" + (PLANS[plan] || PLANS.month).letter + "-" + out;
}

function isoDate(ms) { return new Date(ms).toISOString(); }
function arDate(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "-";
  const fmt = new Intl.DateTimeFormat("ar-EG", { timeZone: "Africa/Cairo", day: "numeric", month: "long", year: "numeric" });
  return fmt.format(d);
}

function codeStatus(item, now) {
  if (item.revoked) return "revoked";
  if (item.used) {
    if (item.active_until && now.getTime() > new Date(item.active_until).getTime()) return "expired";
    return "active";
  }
  if (item.expires && now.getTime() > new Date(item.expires).getTime()) return "expired";
  return "unused";
}

const STATUS_AR = { unused: "متستخدمش", active: "شغال", expired: "منتهي", revoked: "ملغي" };

async function verifyCode(env, body, now) {
  const raw = String((body && body.code) || "").trim().toUpperCase();
  const name = String((body && body.name) || "").trim();
  const renew = Boolean(body && body.renew);
  if (!raw) return { status: 400, json: { valid: false, reason: "missing_code", message: "لازم تبعت الكود." } };
  if (!name) return { status: 400, json: { valid: false, reason: "missing_name", message: "لازم تبعت الاسم." } };
  const data = await loadCodes(env);
  const item = data.items[raw];
  const log = (extra) => data.log.push(Object.assign({ code: raw, name, at: now.toISOString(), renew }, extra));
  if (!item) {
    log({ ok: false, reason: "not_found" });
    await saveCodes(env, data);
    return { status: 404, json: { valid: false, reason: "not_found", message: "الكود مش موجود." } };
  }
  if (item.revoked) {
    log({ ok: false, reason: "revoked" });
    await saveCodes(env, data);
    return { status: 403, json: { valid: false, reason: "revoked", message: "الكود ده ملغي." } };
  }
  const plan = PLANS[item.plan] || PLANS.month;
  if (item.used) {
    const sameName = String((item.used.name || "")).trim().toLowerCase() === name.toLowerCase();
    if (!renew) {
      log({ ok: false, reason: "already_used" });
      await saveCodes(env, data);
      return { status: 409, json: { valid: false, reason: "already_used", message: "الكود ده اتفعّل قبل كده.", activated_at: item.used.at, expires_at: item.active_until || null } };
    }
    if (!sameName) {
      log({ ok: false, reason: "name_mismatch" });
      await saveCodes(env, data);
      return { status: 409, json: { valid: false, reason: "name_mismatch", message: "الكود ده مسجل باسم تاني." } };
    }
    // التجديد مش بيمد الاشتراك لوحده: محتاج كود جديد من المطور أو أمر /extend منه
    if (!data.renewals || typeof data.renewals !== "object") data.renewals = {};
    const prev = data.renewals[raw] || {};
    data.renewals[raw] = {
      code: raw,
      name: String(item.used.name || name || ""),
      plan: item.plan || "month",
      at: now.toISOString(),
      count: (Number(prev.count) || 0) + 1,
      notified_at: prev.notified_at || null,
    };
    log({ ok: false, reason: "renewal_required" });
    await notifyOwnerRenewal(env, data, item, raw, name, plan, now);
    await saveCodes(env, data);
    return {
      status: 402,
      json: {
        valid: false,
        reason: "renewal_required",
        message: "التجديد محتاج كود جديد أو موافقة من الإدارة — طلبك وصل، و" + ownerName(env) + " هيتواصل معاك.",
        code: raw,
        name: item.used.name || name,
        plan: item.plan || null,
        plan_ar: plan.ar,
        current_expires_at: item.active_until || null,
      },
    };
  }
  if (item.expires && now.getTime() > new Date(item.expires).getTime()) {
    log({ ok: false, reason: "expired" });
    await saveCodes(env, data);
    return { status: 410, json: { valid: false, reason: "expired", message: "صلاحية الكود خلصت قبل التفعيل." } };
  }
  item.used = { at: now.toISOString(), name };
  item.active_until = isoDate(now.getTime() + plan.days * 86400000);
  log({ ok: true, reason: "activated", until: item.active_until });
  await notifyVerified(env, data, item, raw, plan, item.active_until, false, body, now);
  await saveCodes(env, data);
  return {
    status: 200,
    json: {
      valid: true, code: raw, name: item.name, plan: item.plan, plan_ar: plan.ar,
      renewal: false, activated_at: item.used.at, expires_at: item.active_until,
    },
  };
}

// بيدوّر على صاحب الكود في طلبات الأكواد عشان نعرف اليوزرنيم والـ id
function matchRequester(data, item, body) {
  const wanted = String((body && body.name) || item.name || "").trim().toLowerCase();
  const wantUser = String((body && body.username) || "").replace(/^@/, "").trim().toLowerCase();
  const wantId = String((body && body.tg_id) || (body && body.telegram_id) || "").trim();
  const reqs = Object.values(data.requests || {});
  if (wantId) {
    const byId = reqs.find((r) => String(r.uid) === wantId);
    if (byId) return byId;
  }
  if (wantUser) {
    const byUser = reqs.find((r) => String(r.username || "").toLowerCase() === wantUser);
    if (byUser) return byUser;
  }
  if (wanted) {
    const byName = reqs.filter((r) => String(r.name || "").trim().toLowerCase() === wanted);
    if (byName.length) return byName.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
  }
  return null;
}

// إشعار «حد فعّل كود» — بيوصل للمطور لحظة التفعيل الناجح
async function notifyVerified(env, data, item, code, plan, until, renewal, body, now) {
  const owners = await ownerChats(env);
  if (!owners.length) return false;
  const req = matchRequester(data, item, body);
  const uid = req ? String(req.uid) : String((body && (body.tg_id || body.telegram_id)) || "");
  const uname = req && req.username ? "@" + req.username : (body && body.username ? "@" + String(body.username).replace(/^@/, "") : "");
  const caption = [
    renewal ? "🔁 <b>تجديد كود — " + ACADEMY_NAME + "</b>" : "✅ <b>كود اتفعّل — " + ACADEMY_NAME + "</b>",
    "",
    "👤 <b>" + esc(item.name || (body && body.name) || "بدون اسم") + "</b>",
    "🔗 " + esc(uname || "مفيش يوزرنيم"),
    "🆔 " + (uid ? "<code>" + esc(uid) + "</code>" : "مش معروف (فعّل من الصفحة من غير ما يطلب كود من البوت)"),
    "📦 الخطة: <b>" + plan.ar + "</b>",
    "📅 ينتهي: <b>" + arDate(until) + "</b>",
    "🔑 <code>" + esc(code) + "</code>",
    "",
    "🕘 " + arDate(now.toISOString()),
  ].join("\n");
  let photo = null;
  if (uid) photo = await profilePhoto(env, uid);
  const out = await sendToOwners(env, photo, caption);
  const res = out.last || { ok: false };
  data.last_verify_notify = {
    code, uid: uid || null, at: now.toISOString(),
    ok: Boolean(res.ok), err: res.ok ? null : String(res.description || "").slice(0, 120),
    msg_id: res.ok && res.result ? res.result.message_id : null,
  };
  return Boolean(res.ok);
}

// إشعار «حد طلب تجديد» — من غير ما نمد الاشتراك
async function notifyOwnerRenewal(env, data, item, code, name, plan, now) {
  const owners = await ownerChats(env);
  if (!owners.length) return false;
  const entry = data.renewals && data.renewals[code];
  if (entry && entry.notified_at) {
    const gap = now.getTime() - new Date(entry.notified_at).getTime();
    if (gap < 10 * 60000) return false;   // إشعار واحد كل ١٠ دقايق بالكتير
  }
  const req = matchRequester(data, item, { name });
  const uid = req ? String(req.uid) : "";
  const uname = req && req.username ? "@" + req.username : "";
  const caption = [
    "🔁 <b>طلب تجديد — " + ACADEMY_NAME + "</b>",
    "",
    "👤 <b>" + esc(item.used.name || name || "بدون اسم") + "</b>",
    "🔗 " + esc(uname || "مفيش يوزرنيم"),
    "🆔 " + (uid ? "<code>" + esc(uid) + "</code>" : "مش معروف"),
    "📦 الخطة المطلوبة: <b>" + plan.ar + "</b>",
    "📅 اشتراكه حاليًا بينتهي: <b>" + arDate(item.active_until) + "</b>",
    "🔑 <code>" + esc(code) + "</code>",
    "",
    "التجديد مش بيحصل لوحده. لو موافق:",
    "/extend " + esc(code) + " " + plan.ar,
    "أو ابعتله كود جديد بـ /code " + esc(item.used.name || name || "الاسم") + " " + plan.ar,
  ].join("\n");
  let photo = null;
  if (uid) photo = await profilePhoto(env, uid);
  const out = await sendToOwners(env, photo, caption);
  const res = out.last || { ok: false };
  if (entry) entry.notified_at = now.toISOString();
  data.last_renewal_notify = {
    code, uid: uid || null, at: now.toISOString(),
    ok: Boolean(res.ok), msg_id: res.ok && res.result ? res.result.message_id : null,
  };
  return Boolean(res.ok);
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

async function handleVerify(env, request) {
  const origin = request.headers.get("Origin") || "";
  const headers = Object.assign({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, corsHeaders());
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return new Response(JSON.stringify({ valid: false, reason: "method_not_allowed" }), { status: 405, headers });
  if (origin && origin !== ALLOWED_ORIGIN) return new Response(JSON.stringify({ valid: false, reason: "origin_not_allowed" }), { status: 403, headers });
  let body = {};
  try { body = await request.json(); } catch (err) { body = {}; }
  const out = await serial(() => verifyCode(env, body, new Date()));
  return new Response(JSON.stringify(out.json), { status: out.status, headers });
}

// ---------------------------------------------------------------- تقدّم الطالب

const PROGRESS_PREFIX = "prog:";   // مفتاح مستقل لكل كود: prog:<CODE>
const MAX_ITEMS = 400;             // أقصى عدد دروس/اختبارات محفوظة للكود

function safeId(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.length > 64) return "";
  return raw.replace(/[^A-Za-z0-9_.:\-]/g, "").slice(0, 64);
}

function progressStore(raw) {
  const out = raw && typeof raw === "object" ? raw : {};
  if (!out.lessons || typeof out.lessons !== "object") out.lessons = {};
  if (!out.quizzes || typeof out.quizzes !== "object") out.quizzes = {};
  if (!out.updated_at) out.updated_at = null;
  return out;
}

async function loadConfig(env) {
  let cfg = null;
  try {
    const store = await loadCodes(env);
    cfg = (store && store.config) || null;
  } catch (err) { cfg = null; }
  if (!cfg) {
    try { cfg = await env.CODES_KV.get(CONFIG_KEY, "json"); } catch (err) { cfg = null; }
  }
  const out = Object.assign({ wallet: WALLET_DEFAULT, prices: {} }, cfg || {});
  if (!out.prices || typeof out.prices !== "object") out.prices = {};
  return out;
}

function priceOf(cfg, plan) {
  const v = cfg && cfg.prices ? Number(cfg.prices[plan]) : NaN;
  return Number.isFinite(v) && v > 0 ? Math.round(v) : null;
}

function paymentLines(cfg, plan) {
  const price = priceOf(cfg, plan);
  const wallet = String(cfg.wallet || WALLET_DEFAULT);
  return {
    price,
    lines: [
      price ? "💰 السعر: <b>" + arNum(price) + " جنيه</b>" : "💰 السعر: هيتبعتلك المبلغ قبل التحويل",
      "📱 المحفظة: <code>" + esc(wallet) + "</code>",
    ],
  };
}

function ownerChatUrl(cfg) {
  const uname = String((cfg && cfg.owner_username) || OWNER_USERNAME).replace(/^@/, "");
  return "https://t.me/" + uname;
}

async function loadProgress(env, code) {
  return progressStore(await env.CODES_KV.get(PROGRESS_PREFIX + code, "json"));
}

async function saveProgress(env, code, data) {
  await env.CODES_KV.put(PROGRESS_PREFIX + code, JSON.stringify(data));
}

function trimOldest(map, limit) {
  const keys = Object.keys(map);
  if (keys.length <= limit) return map;
  keys.sort((a, b) => String((map[a] || {}).updated_at || (map[a] || {}).at || "").localeCompare(String((map[b] || {}).updated_at || (map[b] || {}).at || "")));
  keys.slice(0, keys.length - limit).forEach((k) => { delete map[k]; });
  return map;
}

function subscriptionOf(item, now) {
  const plan = PLANS[item.plan] || PLANS.month;
  const activatedAt = (item.used && item.used.at) || null;
  const expiresAt = item.active_until || null;
  // بعض الأكواد القديمة محفوظة بتاريخ يوم بس — نعتبر آخر اليوم
  const endMs = expiresAt ? new Date(expiresAt.length === 10 ? expiresAt + "T23:59:59.999Z" : expiresAt).getTime() : 0;
  const active = Boolean(expiresAt) && endMs > now.getTime();
  const daysLeft = active ? Math.max(0, Math.ceil((endMs - now.getTime()) / 86400000)) : 0;
  return {
    plan: item.plan || null,
    plan_ar: plan.ar,
    plan_days: plan.days,
    activated_at: activatedAt,
    expires_at: expiresAt,
    active,
    days_left: daysLeft,
  };
}

function progressStats(p) {
  const lessons = Object.values(p.lessons || {});
  const quizzes = Object.values(p.quizzes || {});
  let score = 0;
  let total = 0;
  quizzes.forEach((q) => { score += Number(q.score) || 0; total += Number(q.total) || 0; });
  return {
    lessons_done: lessons.filter((l) => l && l.done).length,
    lessons_total_saved: lessons.length,
    quizzes_taken: quizzes.length,
    points: score,
    points_max: total,
    avg_percent: total ? Math.round((score * 100) / total) : 0,
  };
}

function progressPayload(code, item, sub, p) {
  return {
    ok: true,
    valid: true,
    code,
    name: (item.used && item.used.name) || item.name || "",
    subscription: sub,
    lessons: p.lessons || {},
    quizzes: p.quizzes || {},
    stats: progressStats(p),
    updated_at: p.updated_at || null,
  };
}

function vipStore(data) {
  if (!data.vip || typeof data.vip !== "object") data.vip = {};
  return data.vip;
}

function ensureVipSeed(data, now) {
  const vip = vipStore(data);
  let changed = false;
  VIP_SEED.forEach((code) => {
    if (!vip[code]) {
      vip[code] = { code, label: "كود VIP أصلي", created: now.toISOString(), expires: null, revoked: false, uses: 0 };
      changed = true;
    }
  });
  return changed;
}

function vipStatus(item, now) {
  if (item.revoked) return "revoked";
  if (item.expires && now.getTime() > new Date(item.expires).getTime()) return "expired";
  return "active";
}

async function verifyVip(env, body, now) {
  const code = String((body && body.code) || "").trim().toUpperCase();
  if (!code) return { status: 400, json: { ok: false, valid: false, reason: "missing_code", message: "لازم تبعت كود VIP." } };
  const data = await loadCodes(env);
  const seeded = ensureVipSeed(data, now);
  const vip = vipStore(data);
  const item = vip[code];
  if (seeded) await saveCodes(env, data);
  if (!item) return { status: 404, json: { ok: false, valid: false, reason: "not_found", message: "كود VIP مش موجود." } };
  const status = vipStatus(item, now);
  if (status === "revoked") {
    data.vip_log = (data.vip_log || []).concat([{ code, at: now.toISOString(), ok: false, reason: "revoked" }]).slice(-200);
    await saveCodes(env, data);
    return { status: 403, json: { ok: false, valid: false, reason: "revoked", message: "كود VIP ده ملغي." } };
  }
  if (status === "expired") {
    data.vip_log = (data.vip_log || []).concat([{ code, at: now.toISOString(), ok: false, reason: "expired" }]).slice(-200);
    await saveCodes(env, data);
    return { status: 410, json: { ok: false, valid: false, reason: "expired", message: "كود VIP ده انتهت صلاحيته.", expires_at: item.expires } };
  }
  item.uses = (Number(item.uses) || 0) + 1;
  item.last_used_at = now.toISOString();
  data.vip_log = (data.vip_log || []).concat([{ code, at: now.toISOString(), ok: true }]).slice(-200);
  await saveCodes(env, data);
  const endMs = item.expires ? new Date(item.expires).getTime() : 0;
  return {
    status: 200,
    json: {
      ok: true,
      valid: true,
      code,
      label: item.label || "",
      expires_at: item.expires || null,
      days_left: item.expires ? Math.max(0, Math.ceil((endMs - now.getTime()) / 86400000)) : null,
      active: true,
      server_time: now.toISOString(),
    },
  };
}

// ---------------------------------------------------------------- شهادات الأكاديمية
// كل شهادة بتتسجل بكود التفعيل بتاع صاحبها، وبترجع ليها برقم تحقق عشوائي.
// التحقق بيرجّع الاسم والمسار والتاريخ وبس — مفيش كود ولا رقم مستخدم.
const CERT_BY_CODE = "cert:by:";   // cert:by:<code>:<track> → verification id
const CERT_PREFIX = "cert:";       // cert:<id> → بيانات الشهادة

function certId() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

function normName(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}

function sameName(a, b) {
  return normName(a).toLowerCase() === normName(b).toLowerCase();
}

function certTrack(value) {
  const t = String(value == null ? "" : value).trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(t)) return "";
  return t;
}

function certDate(value, now) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return now.toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const d = new Date(raw + "T00:00:00Z");
    return isNaN(d.getTime()) ? "" : raw;
  }
  const d = new Date(raw);
  if (isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

async function handleCert(env, request, action) {
  const headers = Object.assign({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, corsHeaders());
  const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return out(405, { ok: false, valid: false, reason: "method_not_allowed" });
  const origin = request.headers.get("Origin") || "";
  if (origin !== ALLOWED_ORIGIN) return out(403, { ok: false, valid: false, reason: "origin_not_allowed" });
  let body = {};
  try { body = await request.json(); } catch (err) { body = {}; }
  const now = new Date();

  if (action === "check") {
    const id = String(body.id || "").trim().toUpperCase();
    if (!id) return out(400, { ok: false, valid: false, reason: "missing_id" });
    if (!/^[A-Z0-9]{6,32}$/.test(id)) return out(400, { ok: false, valid: false, reason: "bad_id" });
    const rec = await env.CODES_KV.get(CERT_PREFIX + id, "json");
    if (!rec) return out(404, { ok: false, valid: false, reason: "not_found" });
    if (rec.revoked) return out(404, { ok: false, valid: false, reason: "revoked" });
    // الرد ده مقصود إنه محدود: اسم + مسار + تاريخ + صحة الشهادة
    return out(200, {
      ok: true,
      valid: true,
      name: rec.name,
      track: rec.track,
      date: rec.date,
      issued_at: rec.issued_at,
    });
  }

  // save
  const code = String(body.code || "").trim().toUpperCase();
  if (!code) return out(400, { ok: false, valid: false, reason: "missing_code" });
  const track = certTrack(body.track);
  if (!track) return out(400, { ok: false, valid: false, reason: "bad_track" });
  const date = certDate(body.date, now);
  if (!date) return out(400, { ok: false, valid: false, reason: "bad_date" });
  const data = await loadCodes(env);
  const item = data.items[code];
  if (!item) return out(404, { ok: false, valid: false, reason: "not_found" });
  if (item.revoked) return out(403, { ok: false, valid: false, reason: "revoked" });
  if (!item.used) return out(409, { ok: false, valid: false, reason: "not_activated" });
  const owner = normName(item.used.name || item.name || "");
  const given = normName(body.name);
  if (given && owner && !sameName(given, owner)) {
    return out(409, { ok: false, valid: false, reason: "name_mismatch", message: "الشهادة بتتسجل بنفس اسم صاحب الكود." });
  }
  const name = given || owner;
  if (!name) return out(400, { ok: false, valid: false, reason: "missing_name" });
  if (name.length > 80) return out(400, { ok: false, valid: false, reason: "name_too_long" });

  const saved = await serial(async () => {
    const byKey = CERT_BY_CODE + code + ":" + track;
    const existing = await env.CODES_KV.get(byKey);
    if (existing) {
      const rec = await env.CODES_KV.get(CERT_PREFIX + existing, "json");
      if (rec && !rec.revoked) return { id: existing, rec, existing: true };
    }
    let id = certId();
    let guard = 0;
    while ((await env.CODES_KV.get(CERT_PREFIX + id)) && guard < 5) { id = certId(); guard += 1; }
    const rec = { id, name, track, date, issued_at: now.toISOString(), code };
    await env.CODES_KV.put(CERT_PREFIX + id, JSON.stringify(rec));
    await env.CODES_KV.put(byKey, id);
    data.cert_log = (data.cert_log || []).concat([{ id, code, track, at: now.toISOString() }]).slice(-200);
    await saveCodes(env, data);
    return { id, rec, existing: false };
  });

  return out(200, {
    ok: true,
    saved: true,
    existing: saved.existing,
    id: saved.id,
    name: saved.rec.name,
    track: saved.rec.track,
    date: saved.rec.date,
    issued_at: saved.rec.issued_at,
  });
}

// ---------------------------------------------------------------- مخزن بوت الانترفيو
// بوت الانترفيو (GitHub Actions) بيصفّر ملفاته مع كل تشغيل، فبيحفظ حالته هنا.
// محمي بسر مشترك، وكل مفاتيحه تحت ib: — مش بيقدر يلمس أكواد الأكاديمية ولا تقدّمها.
const STATE_PREFIX = "ib:";
const STATE_MAX_BYTES = 100000;

function stateKey(raw) {
  const key = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!/^[a-z0-9_.:-]{1,40}$/.test(key)) return "";
  return STATE_PREFIX + key;
}

function secretEquals(a, b) {
  const x = String(a || "");
  const y = String(b || "");
  if (!x || !y || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

async function handleState(env, request, action) {
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers });
  if (request.method !== "POST") return out(405, { ok: false, reason: "method_not_allowed" });
  if (!env.STATE_SECRET) return out(503, { ok: false, reason: "not_configured" });
  const given = request.headers.get("x-interview-key") || "";
  if (!secretEquals(given, env.STATE_SECRET)) return out(401, { ok: false, reason: "unauthorized" });
  let body = {};
  try { body = await request.json(); } catch (err) { body = {}; }
  const key = stateKey(body.key);
  if (!key) return out(400, { ok: false, reason: "bad_key" });

  if (action === "get") {
    const raw = await env.CODES_KV.get(key);
    if (raw === null) return out(200, { ok: true, key: String(body.key), value: null, exists: false });
    let value = null;
    try { value = JSON.parse(raw); } catch (err) { value = raw; }
    return out(200, { ok: true, key: String(body.key), value, exists: true });
  }

  let text;
  try { text = JSON.stringify(body.value === undefined ? null : body.value); } catch (err) { return out(400, { ok: false, reason: "bad_value" }); }
  if (!text || text.length > STATE_MAX_BYTES) return out(413, { ok: false, reason: "value_too_large", max_bytes: STATE_MAX_BYTES });
  await env.CODES_KV.put(key, text);
  return out(200, { ok: true, saved: true, key: String(body.key), bytes: text.length, updated_at: new Date().toISOString() });
}

async function handleVip(env, request) {
  const headers = Object.assign({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, corsHeaders());
  const fail = (status, reason, message) => new Response(JSON.stringify({ ok: false, valid: false, reason, message }), { status, headers });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return fail(405, "method_not_allowed", "POST بس.");
  const origin = request.headers.get("Origin") || "";
  if (origin !== ALLOWED_ORIGIN) return fail(403, "origin_not_allowed", "الدومين ده مش مسموح.");
  let body = {};
  try { body = await request.json(); } catch (err) { body = {}; }
  const out = await serial(() => verifyVip(env, body, new Date()));
  return new Response(JSON.stringify(out.json), { status: out.status, headers });
}

async function handleProgress(env, request, action) {
  const headers = Object.assign({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, corsHeaders());
  const fail = (status, reason) => new Response(JSON.stringify({ ok: false, valid: false, reason }), { status, headers });
  const ok = (obj) => new Response(JSON.stringify(obj), { status: 200, headers });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  const origin = request.headers.get("Origin") || "";
  if (origin !== ALLOWED_ORIGIN) return fail(403, "origin_not_allowed");
  const url = new URL(request.url);
  const isRead = action === "get";
  if (isRead ? !["GET", "POST"].includes(request.method) : request.method !== "POST") return fail(405, "method_not_allowed");

  let body = {};
  if (request.method === "POST") {
    try { body = await request.json(); } catch (err) { body = {}; }
  }
  const code = String((request.method === "GET" ? url.searchParams.get("code") : body.code) || "").trim().toUpperCase();
  if (!code) return fail(400, "missing_code");

  const now = new Date();
  const data = await loadCodes(env);
  const item = data.items[code];
  if (!item) return fail(404, "not_found");
  if (item.revoked) return fail(403, "revoked");
  if (!item.used) return fail(409, "not_activated");
  const sub = subscriptionOf(item, now);

  if (isRead) {
    const p = await loadProgress(env, code);
    return ok(progressPayload(code, item, sub, p));
  }

  if (!sub.active) return fail(403, "expired");
  const lessonId = safeId(body.lesson);
  const quizId = safeId(body.quiz);
  if (body.quiz && !quizId) return fail(400, "bad_quiz_id");
  if (body.lesson && !lessonId) return fail(400, "bad_lesson_id");
  if (!lessonId && !quizId) return fail(400, "missing_update");

  const saved = await serial(async () => {
    const p = await loadProgress(env, code);
    const stamp = now.toISOString();
    if (lessonId) {
      const prev = p.lessons[lessonId] || {};
      p.lessons[lessonId] = {
        done: body.done === undefined ? true : Boolean(body.done),
        at: prev.at || stamp,
        updated_at: stamp,
      };
      trimOldest(p.lessons, MAX_ITEMS);
    }
    if (quizId) {
      const prev = p.quizzes[quizId] || {};
      const score = Math.max(0, Math.min(1000, Math.round(Number(body.score) || 0)));
      const total = Math.max(0, Math.min(1000, Math.round(Number(body.total) || 0)));
      const percent = total ? Math.round((score * 100) / total) : 0;
      p.quizzes[quizId] = {
        score,
        total,
        percent,
        best_percent: Math.max(Number(prev.best_percent) || 0, percent),
        attempts: (Number(prev.attempts) || 0) + 1,
        at: stamp,
        updated_at: stamp,
      };
      trimOldest(p.quizzes, MAX_ITEMS);
    }
    p.updated_at = stamp;
    await saveProgress(env, code, p);
    return p;
  });

  const payload = progressPayload(code, item, sub, saved);
  payload.saved = true;
  return ok(payload);
}

// ---------------------------------------------------------------- تيليجرام

/* اسم صاحب التطبيق زي ما يظهر في رسايل البوت */
function ownerName(env) {
  return String((env && env.OWNER_NAME) || "").trim() || "صاحب التطبيق";
}

/* يوزرنيمات أصحاب التطبيق: OWNER_USERNAMES (بفاصلة) أو OWNER_USERNAME أو الثابت فوق */
function ownerUsernames(env) {
  const raw = String((env && (env.OWNER_USERNAMES || env.OWNER_USERNAME)) || OWNER_USERNAME || "");
  return raw.split(",").map(function(s){ return s.replace(/^@/, "").trim().toLowerCase(); }).filter(Boolean);
}

/* كل شاتات أصحاب التطبيق المعروفة: اللي في env + اللي اتسجلوا من البوت */
async function ownerChats(env) {
  const out = [];
  const push = function(v){ const s = String(v || "").trim(); if (s && out.indexOf(s) < 0) out.push(s); };
  push(env.OWNER_ID);
  try {
    const raw = await env.CODES_KV.get("owner_chats");
    if (raw) { const arr = JSON.parse(raw); if (Array.isArray(arr)) arr.forEach(push); }
  } catch (e) {}
  try { push(await env.CODES_KV.get("owner_chat")); } catch (e) {}   // نسخة قديمة
  return out;
}

async function ownerChatId(env) {
  const list = await ownerChats(env);
  return list[0] || "";
}

function isOwnerByUsername(env, user) {
  const u = String((user && user.username) || "").toLowerCase();
  return Boolean(u) && ownerUsernames(env).indexOf(u) >= 0;
}

async function isOwner(env, user) {
  if (!user) return false;
  if (env.OWNER_ID && String(user.id) === String(env.OWNER_ID)) return true;
  if (isOwnerByUsername(env, user)) return true;
  const id = String(user.id || "");
  if (!id) return false;
  try { return (await ownerChats(env)).indexOf(id) >= 0; } catch (e) { return false; }
}

/* أول ما صاحب تطبيق يكلّم البوت، بنسجل chat id بتاعه عشان الإشعارات توصله */
async function rememberOwner(env, user) {
  if (!user || !user.id || !isOwnerByUsername(env, user)) return;
  const id = String(user.id);
  try {
    const list = await ownerChats(env);
    if (list.indexOf(id) < 0) {
      list.push(id);
      await env.CODES_KV.put("owner_chats", JSON.stringify(list));
    }
  } catch (e) {}
}

/* بيبعت الرسالة لكل أصحاب التطبيق المعروفين */
async function sendToOwners(env, photo, caption) {
  const owners = await ownerChats(env);
  if (!owners.length) return { ok: false, sent: 0, last: null };
  let sent = 0, last = null;
  for (const chat of owners) {
    let res;
    try {
      if (photo) {
        res = await sendPhoto(env, chat, photo, caption);
        if (!res || !res.ok) res = await sendMessage(env, chat, caption);
      } else {
        res = await sendMessage(env, chat, caption);
      }
    } catch (e) { res = { ok: false, description: String(e) }; }
    if (res && res.ok) sent += 1;
    last = res || last;
  }
  return { ok: sent > 0, sent, last };
}

function mainKeyboard() {
  return [
    [{ text: "🎟️ اطلب كود", callback_data: "req:pick" }],
    [{ text: "🏫 الأكاديمية", url: ACADEMY_LINK }],
  ];
}

function planKeyboard() {
  return [
    [{ text: "أسبوع", callback_data: "req:week" }, { text: "شهر", callback_data: "req:month" }, { text: "سنة", callback_data: "req:year" }],
  ];
}

async function profilePhoto(env, uid) {
  const res = await tg(env, "getUserProfilePhotos", { user_id: uid, limit: 1 });
  if (!res.ok || !res.result || !res.result.total_count) return null;
  const photos = res.result.photos || [];
  const sizes = photos[0] || [];
  const best = sizes[sizes.length - 1];
  return best ? best.file_id : null;
}

async function notifyOwnerRequest(env, data, user, plan, now, academyName) {
  const uid = String(user.id);
  const name = String(user.first_name || "").trim() || "بدون اسم";
  const uname = user.username ? "@" + user.username : "مفيش يوزرنيم";
  const planAr = plan ? PLANS[plan].ar : "مش محدد";
  const accName = String(academyName || "").trim();
  const caption = [
    "🎟️ <b>طلب كود — " + ACADEMY_NAME + "</b>",
    "",
    "👤 <b>" + esc(name) + "</b>",
    "🔗 " + esc(uname),
    "🆔 <code>" + esc(uid) + "</code>",
    "📦 الخطة المطلوبة: <b>" + esc(planAr) + "</b>",
    academyName ? "🎓 اسمه في الأكاديمية: <b>" + esc(accName) + "</b>" : null,
    "",
    accName
      ? "اعمل الكود بالأمر ده والاسم اللي هيستخدمه: /code " + esc(accName) + " " + (PLANS[plan] ? PLANS[plan].ar : "شهر")
      : "كلّمه وابعتله الكود من هنا: /code " + esc(name) + " " + (plan || "شهر"),
  ].filter((x) => x !== null).join("\n");
  const photo = await profilePhoto(env, uid);
  const out = await sendToOwners(env, photo, caption);
  const res = out.last || { ok: false };
  data.last_notify = { uid, at: now.toISOString(), ok: Boolean(res.ok), photo: Boolean(photo), msg_id: res.ok && res.result ? res.result.message_id : null };
  return res.ok;
}

// صورة التحويل: بتتحول لصاحب التطبيق مع بيانات الطالب، والطالب بيتأكد إن الكود جاي
async function handlePaymentProof(env, message, now) {
  const user = message.from || {};
  const uid = String(user.id);
  const photos = Array.isArray(message.photo) ? message.photo : [];
  const doc = message.document && String(message.document.mime_type || "").startsWith("image/") ? message.document : null;
  const fileId = photos.length ? photos[photos.length - 1].file_id : (doc ? doc.file_id : "");
  if (!fileId) return;

  const staged = await serial(async () => {
    const store = await loadCodes(env);
    const req = store.requests[uid];
    if (!req) return { none: true };
    if (req.stage === "awaiting_name") return { needName: true };
    req.paid = { at: now.toISOString(), file: fileId, kind: doc ? "document" : "photo", forwarded: false };
    req.stage = "paid";
    await saveCodes(env, store);
    return {
      ok: true,
      plan: req.plan,
      academyName: req.academy_name || req.name || String(user.first_name || ""),
      username: req.username || "",
    };
  });

  if (staged.none) {
    await reply(env, uid, "وصلتني الصورة 📸\n\nلو عايز كود: اضغط «🎟️ اطلب كود» تحت، اختار خطتك واكتب اسمك، وبعدها ابعت صورة التحويل.");
    return;
  }
  if (staged.needName) {
    await reply(env, uid, "لسه محتاج اسمك في الأكاديمية 🙏 اكتبه الأول (زي ما هتكتبه في الأكاديمية) وبعدها ابعت صورة التحويل.");
    return;
  }

  const owners = await ownerChats(env);
  if (!owners.length) {
    await reply(env, uid, "مفيش صاحب تطبيق متسجل لسه — الصورة مش هتوصل لحد. جرّب بعد ما صاحب التطبيق يفتح البوت.");
    return;
  }
  const planAr = PLANS[staged.plan] ? PLANS[staged.plan].ar : "؟";
  const uname = staged.username ? "@" + staged.username : "مفيش يوزرنيم";
  const caption = [
    "💳 <b>إثبات تحويل — " + ACADEMY_NAME + "</b>",
    "",
    "👤 <b>" + esc(staged.academyName) + "</b>",
    "🔗 " + esc(uname),
    "🆔 <code>" + esc(uid) + "</code>",
    "📦 الخطة: <b>" + esc(planAr) + "</b>",
    "",
    "لو التحويل تمام، ابعتله الكود بالأمر ده:",
    "/code " + esc(staged.academyName) + " " + planAr,
    "",
    "🕘 " + arDate(now.toISOString()),
  ].join("\n");

  let res = null, sentCount = 0;
  for (const owner of owners) {
    let r;
    try {
      if (doc) r = await sendDocument(env, owner, fileId, caption);
      else r = await sendPhoto(env, owner, fileId, caption);
      if (!r || !r.ok) r = await sendMessage(env, owner, caption + "\n\n(الصورة مش راضية تتحول — اطلبها منه تاني)");
    } catch (e) { r = { ok: false, description: String(e) }; }
    if (r && r.ok) sentCount += 1;
    res = r || res;
  }
  if (!res) res = { ok: false };

  await serial(async () => {
    const store = await loadCodes(env);
    const req = store.requests[uid];
    if (req && req.paid) {
      req.paid.forwarded = Boolean(res.ok);
      req.paid.forward_msg_id = res.ok && res.result ? res.result.message_id : null;
    }
    store.last_payment_notify = { uid, at: now.toISOString(), ok: Boolean(res.ok) };
    await saveCodes(env, store);
  });

  await reply(env, uid, [
    "وصلت الصورة ✅",
    "",
    "👤 الاسم: <b>" + esc(staged.academyName) + "</b>",
    "📦 الخطة: <b>" + planAr + "</b>",
    "",
    ownerName(env) + " هيراجع التحويل، وكودك هيوصلك <b>هنا في الشات ده</b> أول ما يتأكد.",
    "تقدّمك في الأكاديمية محفوظ باسمك — مش هيتأثر بحاجة.",
    "",
    "🏫 " + ACADEMY_NAME + ": " + ACADEMY_LINK,
  ].join("\n"), [[{ text: "💬 شات " + ownerName(env), url: ownerChatUrl(await loadConfig(env)) }]]);
}

async function handleUpdate(env, update, now) {
  if (update.callback_query) {
    const q = update.callback_query;
    const user = q.from || {};
    const data = q.data || "";
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
    if (data === "req:pick") {
      await reply(env, user.id, "اختار الخطة اللي محتاجها:", planKeyboard());
      return;
    }
    if (data.startsWith("req:")) {
      const plan = data.slice(4);
      if (!PLANS[plan]) return;
      await serial(async () => {
        const store = await loadCodes(env);
        const uid = String(user.id);
        const prev = store.requests[uid] || {};
        store.requests[uid] = {
          uid,
          name: String(user.first_name || ""),
          username: user.username || "",
          plan,
          academy_name: prev.academy_name || "",
          stage: "awaiting_name",
          at: now.toISOString(),
          count: ((prev && prev.count) || 0) + 1,
        };
        await saveCodes(env, store);
      });
      await reply(env, user.id, "تمام، خطة <b>" + PLANS[plan].ar + "</b> ✅\n\n" +
        "اكتب اسمك <b>بالظبط زي ما هتكتبه في الأكاديمية</b> (الاسم اللي هيظهر في شهادتك):\n" +
        "<i>لو الاسم مختلف، الكود هيتقفل عليه ومش هيتفعّل.</i>");
      return;
    }
    return;
  }

  const message = update.message || {};
  const chat = message.chat || {};
  if (chat.type !== "private") return;
  const user = message.from || {};
  await rememberOwner(env, user);
  const text = String(message.text || "").trim();
  const photos = Array.isArray(message.photo) ? message.photo : [];
  const imageDoc = message.document && String(message.document.mime_type || "").startsWith("image/") ? message.document : null;
  if (!text && (photos.length || imageDoc)) {
    await handlePaymentProof(env, message, now);
    return;
  }
  if (!text) return;
  const command = text.split(/\s+/)[0].split("@")[0].toLowerCase();

  // خطوة الاسم: بعد ما اختار الخطة
  if (!command.startsWith("/")) {
    const pending = await serial(async () => {
      const store = await loadCodes(env);
      const req = store.requests[String(user.id)];
      if (!req || req.stage !== "awaiting_name") return null;
      const academyName = text.replace(/\s+/g, " ").trim().slice(0, 60);
      if (academyName.length < 2) return { tooShort: true };
      req.academy_name = academyName;
      req.name = String(user.first_name || req.name || "");
      req.username = String(user.username || req.username || "");
      req.stage = "awaiting_payment";
      req.at = now.toISOString();
      await notifyOwnerRequest(env, store, user, req.plan, now, academyName);
      await saveCodes(env, store);
      return { ok: true, plan: req.plan, academyName };
    });
    if (pending && pending.tooShort) {
      await reply(env, user.id, "الاسم قصير أوي 🙈 اكتب اسمك كامل زي ما هتكتبه في الأكاديمية.");
      return;
    }
    if (pending && pending.ok) {
      const cfg = await loadConfig(env);
      const pay = paymentLines(cfg, pending.plan);
      const chatUrl = ownerChatUrl(cfg);
      await reply(env, user.id, [
        "تمام يا <b>" + esc(pending.academyName) + "</b> ✅",
        "خطة <b>" + PLANS[pending.plan].ar + "</b> · اسمك في الأكاديمية زي ما كتبته.",
        "",
        "<b>خطوة الدفع</b> 💳",
        pay.lines[0],
        pay.lines[1],
        "",
        "حوّل المبلغ على رقم المحفظة ده، وخد <b>سكرين شوت</b> للتحويل.",
        "ابعت الصورة <b>هنا في الشات ده</b> 👇 (أو ابعت نسخة لـ " + ownerName(env) + " على التليجرام: " + chatUrl + ")",
        "",
        "أول ما " + ownerName(env) + " يتأكد من التحويل، كودك هيوصلك هنا على طول — وتقدّمك في الأكاديمية محفوظ باسمك.",
      ].join("\n"), [[{ text: "💬 ابعت الصورة لـ " + ownerName(env), url: chatUrl }]]);
      return;
    }
  }

  if (["/start", "/help"].includes(command)) {
    let hello = await isOwner(env, user)
      ? "أهلاً يا " + ownerName(env) + " 👑\n\n/code الاسم شهر — يولّد كود\n/extend الكود شهر — يمد اشتراك\n/vip — أكواد VIP\n/vipadd — كود VIP جديد\n/vipdel الكود — يلغي VIP\n/price — أسعار الاشتراك\n/wallet — رقم المحفظة\n/codes — آخر الأكواد\n/revoke الكود — يلغي كود\n/requests — طلبات الأكواد والتجديد"
      : "أهلاً بيك في بوت أكواد " + ACADEMY_NAME + " 🎟️\n\nلو محتاج كود تفعيل أو تجديد، اضغط الزرار تحت وأنا أبعت طلبك لـ " + ownerName(env) + ".";
    if (await isOwner(env, user)) {
      // لو فيه طلبات جت قبل ما يفتح البوت (الإشعار كان بيفشل) نعرضها هنا
      const store = await loadCodes(env);
      const pending = Object.values(store.requests).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 5);
      if (pending.length) {
        hello += "\n\n📥 <b>آخر الطلبات</b>";
        pending.forEach((r) => {
          hello += "\n• " + esc(r.academy_name || r.name || "بدون اسم") + (r.username ? " (@" + esc(r.username) + ")" : "") +
            " — " + (PLANS[r.plan] ? PLANS[r.plan].ar : "؟") + " · <code>" + esc(r.uid) + "</code>";
        });
        hello += "\n\nاعمل كود بـ /code الاسم الخطة";
      }
    }
    await reply(env, user.id, hello, mainKeyboard());
    return;
  }

  if (!(await isOwner(env, user))) {
    await reply(env, user.id, "لو محتاج كود، اضغط «🎟️ اطلب كود» تحت.", mainKeyboard());
    return;
  }

  if (command === "/code") {
    const rest = text.replace(/^\/code\s*/i, "").trim();
    const parts = rest.split(/\s+/).filter(Boolean);
    const plan = parts.length >= 2 ? planFromWord(parts[parts.length - 1]) : null;
    if (!plan) {
      await reply(env, user.id, "الشكل: <code>/code الاسم شهر</code>\nالخطط: أسبوع · شهر · سنة");
      return;
    }
    const person = parts.slice(0, -1).join(" ");
    const out = await serial(async () => {
      const store = await loadCodes(env);
      let code = randomCode(plan);
      let guard = 0;
      while (store.items[code] && guard < 5) { code = randomCode(plan); guard += 1; }
      store.items[code] = {
        name: person, plan, created: now.toISOString(),
        expires: isoDate(now.getTime() + SHELF_DAYS * 86400000),
        used: null, active_until: null, by: String(user.id),
      };
      // تجديد بكود جديد لنفس الاسم: ننقل تقدّمه القديم للكود الجديد
      const wanted = person.trim().toLowerCase();
      const older = Object.entries(store.items).find(([k, v]) =>
        k !== code && v && v.used && String(v.used.name || "").trim().toLowerCase() === wanted);
      if (older) {
        const prevProg = await loadProgress(env, older[0]);
        if (Object.keys(prevProg.lessons || {}).length || Object.keys(prevProg.quizzes || {}).length) {
          prevProg.carried_from = older[0];
          prevProg.carried_at = now.toISOString();
          await saveProgress(env, code, prevProg);
          store.items[code].carried_from = older[0];
        }
      }
      await saveCodes(env, store);
      return code;
    });
    // لو فيه طلب مستني بنفس اسم الأكاديمية — نبعتله الكود على طول في نفس الشات
    const delivered = await serial(async () => {
      const store = await loadCodes(env);
      const wanted = person.trim().toLowerCase();
      const target = Object.values(store.requests || {}).find((r) =>
        r && r.academy_name && String(r.academy_name).trim().toLowerCase() === wanted && !r.issued);
      if (!target) return null;
      const msgText = [
        "🎟️ <b>كودك جاهز</b>",
        "",
        "👤 الاسم: <b>" + esc(target.academy_name) + "</b>",
        "📦 الخطة: <b>" + PLANS[plan].ar + "</b> (" + arNum(PLANS[plan].days) + " يوم)",
        "🔑 الكود: <code>" + out + "</code>",
        "",
        "ادخل الأكاديمية وفعّله بنفس الاسم بالظبط:",
        ACADEMY_LINK,
        "",
        "لو الاسم مختلف، الكود مش هيتفعّل — قوللي وأنا أعدّله.",
      ].join("\n");
      const res = await sendMessage(env, target.uid, msgText);
      store.requests[target.uid].issued = { code: out, at: now.toISOString(), delivered: Boolean(res.ok) };
      await saveCodes(env, store);
      return { uid: target.uid, name: target.academy_name, ok: Boolean(res.ok) };
    });
    await reply(env, user.id, "🎟️ <b>كود جديد</b>\n👤 " + esc(person) + " — خطة <b>" + PLANS[plan].ar +
      "</b> (" + arNum(PLANS[plan].days) + " يوم)\n🔑 <code>" + out + "</code>\n📅 يصلح للتفعيل لحد " +
      arDate(isoDate(now.getTime() + SHELF_DAYS * 86400000)) +
      (delivered
        ? "\n\n📤 <b>اتبعت لـ " + esc(delivered.name) + "</b> في الشات" + (delivered.ok ? " ✅" : " — بس الإرسال فشل (يمكن عامل بلوك للبوت).")
        : "\n\nابعت الكود للشخص يدخله في الأكاديمية."));
    return;
  }

  if (command === "/vip") {
    const store = await loadCodes(env);
    const now = new Date();
    const seeded = ensureVipSeed(store, now);
    if (seeded) await saveCodes(env, store);
    const vip = Object.values(vipStore(store)).sort((a, b) => String(a.created).localeCompare(String(b.created)));
    const lines = ["🔐 <b>أكواد VIP</b>", ""];
    vip.forEach((v) => {
      const st = vipStatus(v, now);
      const badge = st === "active" ? "✅ شغال" : st === "revoked" ? "🚫 ملغي" : "⌛ منتهي";
      lines.push("<code>" + esc(v.code) + "</code> · " + badge + (v.expires ? " · لين " + arDate(v.expires) : " · بدون انتهاء") +
        (v.uses ? " · استخدم " + arNum(v.uses) + " مرة" : ""));
    });
    lines.push("", "جديد: /vipadd [أيام] [ملاحظة] · إلغاء: /vipdel الكود");
    await reply(env, user.id, lines.join("\n"));
    return;
  }

  if (command === "/vipadd") {
    const parts = text.replace(/^\/vipadd\s*/i, "").trim().split(/\s+/).filter(Boolean);
    let code = "";
    let days = 0;
    let label = "";
    if (parts.length && !/^[0-9]+$/.test(parts[0])) { code = parts.shift().toUpperCase().replace(/[^A-Z0-9-]/g, ""); }
    if (parts.length && /^[0-9]+$/.test(parts[0])) { days = Number(parts.shift()); }
    label = parts.join(" ").slice(0, 60);
    if (!code) {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      code = "VIP-" + Array.from(bytes).map((b) => ALPHABET[b % ALPHABET.length]).join("");
    }
    if (code.length < 3) {
      await reply(env, user.id, "الكود قصير أوي.");
      return;
    }
    const out = await serial(async () => {
      const store = await loadCodes(env);
      const now = new Date();
      ensureVipSeed(store, now);
      const vip = vipStore(store);
      if (vip[code] && !vip[code].revoked) return { exists: true, code };
      vip[code] = {
        code,
        label: label || "كود VIP",
        created: now.toISOString(),
        expires: days ? isoDate(now.getTime() + days * 86400000) : null,
        revoked: false,
        uses: 0,
        by: String(user.id),
      };
      await saveCodes(env, store);
      return { ok: true, code, days, expires: vip[code].expires };
    });
    if (out.exists) {
      await reply(env, user.id, "الكود ده موجود وشغال بالفعل: <code>" + esc(out.code) + "</code>\nلو عايز تلغيه: /vipdel " + esc(out.code));
      return;
    }
    await reply(env, user.id, "🔐 <b>كود VIP جديد</b>\n<code>" + esc(out.code) + "</code>\n" +
      (out.expires ? "📅 صالح لحد " + arDate(out.expires) : "📅 بدون انتهاء") +
      "\n\nابعت الكود للشخص يدخله في صفحة الأكاديمية → قسم VIP.");
    return;
  }

  if (command === "/vipdel") {
    const code = text.replace(/^\/vipdel\s*/i, "").trim().toUpperCase();
    if (!code) {
      await reply(env, user.id, "الشكل: <code>/vipdel الكود</code>");
      return;
    }
    const out = await serial(async () => {
      const store = await loadCodes(env);
      const now = new Date();
      ensureVipSeed(store, now);
      const vip = vipStore(store);
      const item = vip[code];
      if (!item) return { err: "not_found" };
      item.revoked = true;
      item.revoked_at = now.toISOString();
      await saveCodes(env, store);
      return { ok: true, code };
    });
    if (out.err === "not_found") { await reply(env, user.id, "الكود ده مش موجود."); return; }
    await reply(env, user.id, "🚫 اتلغى: <code>" + esc(out.code) + "</code> — مش هيشتغل تاني في الصفحة.");
    return;
  }

  if (command === "/price") {
    const parts = text.replace(/^\/price\s*/i, "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) {
      const cfg = await loadConfig(env);
      const lines = ["💳 <b>أسعار الاشتراك</b>", ""];
      ["week", "month", "year"].forEach((k) => {
        const v = priceOf(cfg, k);
        lines.push("• " + PLANS[k].ar + ": " + (v ? "<b>" + arNum(v) + " جنيه</b>" : "مش محدد") + "   ↪️ /price " + PLANS[k].ar + " " + (v || 250));
      });
      lines.push("", "📱 المحفظة: <code>" + esc(cfg.wallet) + "</code>", "لتغيير المحفظة: /wallet الرقم");
      await reply(env, user.id, lines.join("\n"));
      return;
    }
    const planKey = planFromWord(parts[0]);
    const amount = Number(String(parts[1] || "").replace(/[^0-9]/g, ""));
    if (!planKey || !amount) {
      await reply(env, user.id, "الشكل: <code>/price شهر 250</code>");
      return;
    }
    const out = await serial(async () => {
      const store = await loadCodes(env);
      const cfg = Object.assign({ wallet: WALLET_DEFAULT, prices: {} }, store.config || {});
      if (!cfg.prices) cfg.prices = {};
      cfg.prices[planKey] = amount;
      store.config = cfg;
      await saveCodes(env, store);
      return cfg;
    });
    await reply(env, user.id, "💰 سعر <b>" + PLANS[planKey].ar + "</b> بقى <b>" + arNum(amount) + " جنيه</b>\n\nالأسعار: " +
      ["week", "month", "year"].map((k) => PLANS[k].ar + " " + (priceOf(out, k) ? arNum(priceOf(out, k)) + "ج" : "—")).join(" · "));
    return;
  }

  if (command === "/wallet") {
    const digits = String(text.replace(/^\/wallet\s*/i, "")).replace(/[^0-9]/g, "");
    if (!/^01[0-9]{9}$/.test(digits)) {
      await reply(env, user.id, "اكتب رقم المحفظة بالشكل ده: <code>/wallet 01xxxxxxxxx</code>");
      return;
    }
    await serial(async () => {
      const store = await loadCodes(env);
      const cfg = Object.assign({ wallet: WALLET_DEFAULT, prices: {} }, store.config || {});
      cfg.wallet = digits;
      store.config = cfg;
      await saveCodes(env, store);
    });
    await reply(env, user.id, "📱 رقم المحفظة بقى <code>" + esc(digits) + "</code>");
    return;
  }

  if (command === "/extend") {
    const parts = text.replace(/^\/extend\s*/i, "").trim().split(/\s+/).filter(Boolean);
    const wanted = (parts[0] || "").toUpperCase();
    if (!wanted) {
      await reply(env, user.id, "الشكل: <code>/extend الكود شهر</code>\nمن غير الخطة بياخد خطة الكود نفسه.");
      return;
    }
    const out = await serial(async () => {
      const store = await loadCodes(env);
      const item = store.items[wanted];
      if (!item) return { err: "not_found" };
      const planKey = parts[1] ? planFromWord(parts[1]) : item.plan;
      if (!planKey) return { err: "bad_plan" };
      if (!item.used) return { err: "not_activated" };
      const stamp = new Date();
      const cur = item.active_until ? new Date(item.active_until).getTime() : 0;
      const base = cur > stamp.getTime() ? cur : stamp.getTime();
      item.active_until = isoDate(base + PLANS[planKey].days * 86400000);
      item.plan = planKey;
      item.renewals = (Number(item.renewals) || 0) + 1;
      const academyName = String(item.used.name || item.name || "");
      const req = matchRequester(store, item, { name: academyName });
      const uid = req ? String(req.uid) : "";
      if (store.renewals && store.renewals[wanted]) delete store.renewals[wanted];
      store.log.push({ code: wanted, name: academyName, at: stamp.toISOString(), action: "extend", plan: planKey, by: String(user.id) });
      await saveCodes(env, store);
      return { ok: true, code: wanted, plan: planKey, until: item.active_until, name: academyName, uid };
    });
    if (out.err === "not_found") { await reply(env, user.id, "الكود ده مش موجود."); return; }
    if (out.err === "bad_plan") { await reply(env, user.id, "الخطة تكون: أسبوع / شهر / سنة."); return; }
    if (out.err === "not_activated") { await reply(env, user.id, "الكود ده لسه مااتفعّلش — التجديد للاشتراكات الشغالة بس."); return; }
    let sentNote = "";
    if (out.uid) {
      const dm = await sendMessage(env, out.uid, [
        "🔁 <b>اتجدد اشتراكك</b>",
        "",
        "👤 <b>" + esc(out.name) + "</b>",
        "📦 الخطة: <b>" + PLANS[out.plan].ar + "</b>",
        "📅 بينتهي: <b>" + arDate(out.until) + "</b>",
        "🔑 كودك زي ما هو: <code>" + esc(out.code) + "</code>",
        "",
        "تقدّمك في الأكاديمية زي ما هو: " + ACADEMY_LINK,
      ].join("\n"));
      sentNote = dm.ok ? "\n\n📤 وبلغت الطالب في الشات." : "\n\n(مالقدرتش أبعت للطالب — يمكن عامل بلوك للبوت.)";
    }
    await reply(env, user.id, "🔁 <b>اتجدد</b>\n👤 " + esc(out.name) + "\n🔑 <code>" + esc(out.code) +
      "</code>\n📦 " + PLANS[out.plan].ar + "\n📅 بينتهي: <b>" + arDate(out.until) + "</b>" + sentNote);
    return;
  }

  if (command === "/codes") {
    const store = await loadCodes(env);
    const list = Object.keys(store.items)
      .map((c) => ({ code: c, item: store.items[c] }))
      .sort((a, b) => String(b.item.created || "").localeCompare(String(a.item.created || "")))
      .slice(0, 12);
    if (!list.length) {
      await reply(env, user.id, "مفيش أكواد لسه. اعمل واحد بـ <code>/code الاسم شهر</code>");
      return;
    }
    const lines = ["🎟️ <b>آخر الأكواد</b>", ""];
    list.forEach(({ code, item }) => {
      const status = codeStatus(item, now);
      lines.push("<code>" + code + "</code> — " + esc(item.name || "بدون اسم") + " · " +
        (PLANS[item.plan] || PLANS.month).ar + " · " + (STATUS_AR[status] || status) +
        (item.active_until ? " لحد " + arDate(item.active_until) : ""));
      if (item.used && item.used.name) lines.push("   ↳ فعّله: " + esc(item.used.name) + " · " + arDate(item.used.at));
    });
    const lastLog = store.log.slice(-5).reverse();
    if (lastLog.length) {
      lines.push("", "🕘 <b>آخر محاولات تفعيل</b>");
      lastLog.forEach((l) => lines.push((l.ok ? "✅" : "❌") + " " + esc(l.name || "-") + " · <code>" + esc(l.code) + "</code>" + (l.reason ? " · " + l.reason : "")));
    }
    await reply(env, user.id, lines.join("\n"));
    return;
  }

  if (command === "/revoke") {
    const up = (text.split(/\s+/)[1] || "").trim().toUpperCase();
    const done = await serial(async () => {
      const store = await loadCodes(env);
      if (!store.items[up]) return false;
      store.items[up].revoked = true;
      await saveCodes(env, store);
      return true;
    });
    await reply(env, user.id, done ? "✅ الكود <code>" + esc(up) + "</code> اتلغى." : "مش لاقي الكود ده.");
    return;
  }

  if (command === "/requests") {
    const store = await loadCodes(env);
    const list = Object.values(store.requests).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 15);
    if (!list.length) {
      await reply(env, user.id, "مفيش طلبات لسه.");
      return;
    }
    const lines = ["🎟️ <b>طلبات الأكواد</b>", ""];
    list.forEach((r) => {
      const shown = r.academy_name || r.name || "بدون اسم";
      const state = r.issued ? (r.issued.delivered ? "اتبعتله الكود ✅" : "الكود اتعمل بس الإرسال فشل") :
        r.stage === "awaiting_name" ? "مستني يكتب اسمه" :
        r.stage === "awaiting_payment" ? "مستني يدفع" :
        r.stage === "paid" ? "دفع — ابعتله الكود" :
        "مستني كود";
      lines.push("👤 <b>" + esc(shown) + "</b>" + (r.username ? " (@" + esc(r.username) + ")" : "") +
        " — <code>" + esc(r.uid) + "</code>");
      lines.push("   📦 " + (PLANS[r.plan] ? PLANS[r.plan].ar : "مش محدد") + " · " + arDate(r.at) + " · " + state +
        (r.count > 1 ? " · طلب " + arNum(r.count) + " مرات" : ""));
      if (r.academy_name && r.name && r.academy_name !== r.name) {
        lines.push("   ✍️ اسمه في تليجرام: " + esc(r.name));
      }
    });
    const renewals = Object.values(store.renewals || {}).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 10);
    if (renewals.length) {
      lines.push("", "🔁 <b>طلبات تجديد (مستنية موافقتك)</b>", "");
      renewals.forEach((r) => {
        const it = store.items[r.code] || {};
        lines.push("👤 <b>" + esc(r.name || "بدون اسم") + "</b> — <code>" + esc(r.code) + "</code>");
        lines.push("   📦 " + (PLANS[r.plan] ? PLANS[r.plan].ar : "؟") + " · بينتهي " + arDate(it.active_until) +
          " · " + arDate(r.at));
        lines.push("   ↪️ /extend " + esc(r.code) + " " + (PLANS[r.plan] ? PLANS[r.plan].ar : "شهر"));
      });
    }
    await reply(env, user.id, lines.join("\n"));
    return;
  }

  await reply(env, user.id, "أوامر المطور: /code · /extend · /vip · /vipadd · /vipdel · /price · /wallet · /codes · /revoke · /requests");
}

// ---------------------------------------------------------------- HTTP

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (!env.CODES_KV) return new Response("ناقص ربط CODES_KV", { status: 500 });
      if (url.pathname === "/hook") {
        if (request.method !== "POST") return new Response("POST only", { status: 405 });
        const secret = await sha256hex(env.BOT_TOKEN || "");
        if ((request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "") !== secret) return new Response("forbidden", { status: 403 });
        let update = null;
        try { update = await request.json(); } catch (err) { return new Response("ok"); }
        await handleUpdate(env, update, new Date());
        return new Response("ok");
      }
      if (url.pathname === "/api/verify") return await handleVerify(env, request);
      if (url.pathname === "/api/vip" || url.pathname === "/api/vip/verify") return await handleVip(env, request);
      if (url.pathname === "/api/cert/save") return await handleCert(env, request, "save");
      if (url.pathname === "/api/cert/check") return await handleCert(env, request, "check");
      if (url.pathname === "/api/state/get") return await handleState(env, request, "get");
      if (url.pathname === "/api/state/set") return await handleState(env, request, "set");
      if (url.pathname === "/api/progress" || url.pathname === "/api/progress/get") return await handleProgress(env, request, "get");
      if (url.pathname === "/api/progress/save") return await handleProgress(env, request, "save");
      if (url.pathname === "/setup") {
        if (!env.BOT_TOKEN || url.searchParams.get("key") !== env.BOT_TOKEN) return new Response("محتاج ?key=<BOT_TOKEN>", { status: 403 });
        const secret = await sha256hex(env.BOT_TOKEN);
        const set = await tg(env, "setWebhook", {
          url: url.origin + "/hook",
          secret_token: secret,
          allowed_updates: ["message", "callback_query"],
          drop_pending_updates: true,
        });
        const me = await tg(env, "getMe");
        const lines = [
          set.ok ? "✅ الويبهوك اتربط" : "❌ فشل ربط الويبهوك: " + (set.description || "؟"),
          "البوت: @" + ((me.result && me.result.username) || "؟"),
          "الأصحاب: " + (await ownerChats(env)).length + " (" + ownerUsernames(env).join(", ") + ")",
        ];
        return new Response(lines.join("\n"), { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      return new Response(
        "<!doctype html><html lang=\"ar\" dir=\"rtl\"><meta charset=\"utf-8\"><title>academy-codes</title>" +
        "<body style=\"font-family:system-ui;padding:20px;line-height:1.9;background:#0f1720;color:#e8eef4\">" +
        "<h2>بوت أكواد " + ACADEMY_NAME + " شغال ✅</h2>تدفق الطلب: الخطة ← الاسم ← الدفع ← الكود (v6)<br>الدفع: محفظة إلكترونية<br>التحقق: POST /api/verify<br>التقدّم: POST /api/progress/save · GET /api/progress?code=<br>VIP: POST /api/vip<br>الشهادات: POST /api/cert/save · /api/cert/check<br>مخزن بوت الانترفيو: POST /api/state/get · /api/state/set (بسر)</body></html>",
        { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }
      );
    } catch (err) {
      return new Response("error: " + String(err), { status: 500 });
    }
  },
};