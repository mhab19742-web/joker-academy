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
 * طلب كود من الناس: /start → زرار «اطلب كود» → يختار الخطة → إشعار للمطور
 * (بالاسم واليوزرنيم والـ id والخطة وصورة البروفايل) + رد للشخص إن طلبه وصل.
 */

const PLANS = {
  week: { days: 7, ar: "أسبوع", letter: "W" },
  month: { days: 30, ar: "شهر", letter: "M" },
  year: { days: 365, ar: "سنة", letter: "Y" },
};
const SHELF_DAYS = 180;          // صلاحية الكود قبل التفعيل
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODES_KEY = "codes";
/* دومين التطبيق المسموح له ينادي الوركر.
   سيبها دلوقتي على دومين GitHub Pages اللي التطبيق شغال عليه،
   ولما الريبو ينتقل لحساب صاحبه الجديد غيّرها لدومينه: https://USERNAME.github.io */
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
    const cur = item.active_until ? new Date(item.active_until) : null;
    const base = cur && cur.getTime() > now.getTime() ? cur : now;
    item.active_until = isoDate(base.getTime() + plan.days * 86400000);
    item.renewals = (item.renewals || 0) + 1;
    log({ ok: true, reason: "renewed", until: item.active_until });
    await notifyVerified(env, data, item, raw, plan, item.active_until, true, body, now);
    await saveCodes(env, data);
    return { status: 200, json: { valid: true, code: raw, name: item.name, plan: item.plan, plan_ar: plan.ar, renewal: true, expires_at: item.active_until } };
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
  const owner = await ownerChatId(env);
  if (!owner) return false;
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
  let res;
  if (photo) {
    res = await sendPhoto(env, owner, photo, caption);
    if (!res.ok) res = await sendMessage(env, owner, caption);
  } else {
    res = await sendMessage(env, owner, caption);
  }
  data.last_verify_notify = {
    code, uid: uid || null, at: now.toISOString(),
    ok: Boolean(res.ok), err: res.ok ? null : String(res.description || "").slice(0, 120),
    msg_id: res.ok && res.result ? res.result.message_id : null,
  };
  return Boolean(res.ok);
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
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

// ---------------------------------------------------------------- تيليجرام

/* شات صاحب البوت: OWNER_ID لو متسجل، وإلا آخر chat id اتسجل لصاحب البوت */
async function ownerChatId(env) {
  if (env.OWNER_ID) return String(env.OWNER_ID);
  try {
    const v = await env.CODES_KV.get("owner_chat");
    if (v) return String(v);
  } catch (e) {}
  return "";
}

/* أول ما صاحب البوت يكلّم البوت، بنحفظ الـ chat id بتاعه عشان الإشعارات توصله */
async function rememberOwner(env, user) {
  if (env.OWNER_ID || !user || !user.id) return;
  try { await env.CODES_KV.put("owner_chat", String(user.id)); } catch (e) {}
}

/* اسم صاحب التطبيق زي ما يظهر في رسايل البوت */
function ownerName(env) {
  return String((env && env.OWNER_NAME) || "").trim() || "صاحب التطبيق";
}

/* صاحب البوت: OWNER_ID (رقم تيليجرام) هو الأساس.
   OWNER_USERNAME (من غير @) بديل لو الـ ID لسه مش متسجل — الأفضل تحط الاتنين. */
function isOwner(env, user) {
  if (!user) return false;
  if (env.OWNER_ID && String(user.id) === String(env.OWNER_ID)) return true;
  const u = String(env.OWNER_USERNAME || "").replace(/^@/, "").toLowerCase();
  return Boolean(u) && String(user.username || "").toLowerCase() === u;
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

async function notifyOwnerRequest(env, data, user, plan, now) {
  const uid = String(user.id);
  const name = String(user.first_name || "").trim() || "بدون اسم";
  const uname = user.username ? "@" + user.username : "مفيش يوزرنيم";
  const planAr = plan ? PLANS[plan].ar : "مش محدد";
  const caption = [
    "🎟️ <b>طلب كود — " + ACADEMY_NAME + "</b>",
    "",
    "👤 <b>" + esc(name) + "</b>",
    "🔗 " + esc(uname),
    "🆔 <code>" + esc(uid) + "</code>",
    "📦 الخطة المطلوبة: <b>" + esc(planAr) + "</b>",
    "",
    "كلّمه وابعتله الكود من هنا: /code " + esc(name) + " " + (plan || "شهر"),
  ].join("\n");
  const ownerChat = await ownerChatId(env);
  if (!ownerChat) return false;
  const photo = await profilePhoto(env, uid);
  let res;
  if (photo) {
    res = await sendPhoto(env, ownerChat, photo, caption);
    if (!res.ok) res = await sendMessage(env, ownerChat, caption);
  } else {
    res = await sendMessage(env, ownerChat, caption);
  }
  data.last_notify = { uid, at: now.toISOString(), ok: Boolean(res.ok), photo: Boolean(photo), msg_id: res.ok && res.result ? res.result.message_id : null };
  return res.ok;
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
        const prev = store.requests[uid];
        const fresh = !prev || now.getTime() - new Date(prev.at).getTime() > REQ_COOLDOWN;
        store.requests[uid] = {
          uid, name: String(user.first_name || ""), username: user.username || "",
          plan, at: now.toISOString(), count: ((prev && prev.count) || 0) + 1,
        };
        if (fresh) await notifyOwnerRequest(env, store, user, plan, now);
        await saveCodes(env, store);
      });
      await reply(env, user.id, "✅ طلبك وصل لـ " + ownerName(env) + " وهيكلمك على التليجرام قريب.\n\n🏫 " + ACADEMY_NAME + ": " + ACADEMY_LINK);
      return;
    }
    return;
  }

  const message = update.message || {};
  const chat = message.chat || {};
  if (chat.type !== "private") return;
  const user = message.from || {};
  const text = String(message.text || "").trim();
  if (!text) return;
  if (isOwner(env, user)) await rememberOwner(env, user);
  const command = text.split(/\s+/)[0].split("@")[0].toLowerCase();

  if (["/start", "/help"].includes(command)) {
    let hello = isOwner(env, user)
      ? "أهلاً يا " + ownerName(env) + " 👑\n\n/code الاسم شهر — يولّد كود\n/codes — آخر الأكواد\n/revoke الكود — يلغي كود\n/requests — طلبات الأكواد"
      : "أهلاً بيك في بوت أكواد " + ACADEMY_NAME + " 🎟️\n\nلو محتاج كود تفعيل أو تجديد، اضغط الزرار تحت وأنا أبعت طلبك لـ " + ownerName(env) + ".";
    if (isOwner(env, user)) {
      // لو فيه طلبات جت قبل ما يفتح البوت (الإشعار كان بيفشل) نعرضها هنا
      const store = await loadCodes(env);
      const pending = Object.values(store.requests).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 5);
      if (pending.length) {
        hello += "\n\n📥 <b>آخر الطلبات</b>";
        pending.forEach((r) => {
          hello += "\n• " + esc(r.name || "بدون اسم") + (r.username ? " (@" + esc(r.username) + ")" : "") +
            " — " + (PLANS[r.plan] ? PLANS[r.plan].ar : "؟") + " · <code>" + esc(r.uid) + "</code>";
        });
        hello += "\n\nاعمل كود بـ /code الاسم الخطة";
      }
    }
    await reply(env, user.id, hello, mainKeyboard());
    return;
  }

  if (!isOwner(env, user)) {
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
      await saveCodes(env, store);
      return code;
    });
    await reply(env, user.id, "🎟️ <b>كود جديد</b>\n👤 " + esc(person) + " — خطة <b>" + PLANS[plan].ar +
      "</b> (" + arNum(PLANS[plan].days) + " يوم)\n🔑 <code>" + out + "</code>\n📅 يصلح للتفعيل لحد " +
      arDate(isoDate(now.getTime() + SHELF_DAYS * 86400000)) + "\n\nابعت الكود للشخص يدخله في الأكاديمية.");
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
      lines.push("👤 <b>" + esc(r.name || "بدون اسم") + "</b>" + (r.username ? " (@" + esc(r.username) + ")" : "") +
        " — <code>" + esc(r.uid) + "</code>");
      lines.push("   📦 " + (PLANS[r.plan] ? PLANS[r.plan].ar : "مش محدد") + " · " + arDate(r.at) +
        (r.count > 1 ? " · طلب " + arNum(r.count) + " مرات" : ""));
    });
    await reply(env, user.id, lines.join("\n"));
    return;
  }

  await reply(env, user.id, "أوامر المطور: /code · /codes · /revoke · /requests");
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
          "المطور: " + (env.OWNER_ID || (env.OWNER_USERNAME ? "@" + env.OWNER_USERNAME : "مش محدد")),
        ];
        return new Response(lines.join("\n"), { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      return new Response(
        "<!doctype html><html lang=\"ar\" dir=\"rtl\"><meta charset=\"utf-8\"><title>academy-codes</title>" +
        "<body style=\"font-family:system-ui;padding:20px;line-height:1.9;background:#0f1720;color:#e8eef4\">" +
        "<h2>بوت أكواد " + ACADEMY_NAME + " شغال ✅</h2>التحقق: POST /api/verify</body></html>",
        { headers: { "content-type": "text/html; charset=utf-8" } }
      );
    } catch (err) {
      return new Response("error: " + String(err), { status: 500 });
    }
  },
};
