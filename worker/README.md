# worker — خدمة الأكواد + بوت التفعيل

ده نفس الوركر اللي بيشغّل أكواد التفعيل وتقدّم الطلبة، بس متظبط إنه يشتغل على حساب صاحبه.

- `academy-codes.js` — الوركر كله في ملف واحد (Cloudflare Worker، من غير مكتبات).
- التخزين: Cloudflare KV باسم `CODES_KV`.
- البوت اللي بيولّد الأكواد ويستقبل الطلبات: بوت صاحب التطبيق، مش أي بوت تاني.

## اللي لازم يتحط (مش موجود في الكود)

| الإعداد | إيه ده | فين يتحط |
| --- | --- | --- |
| `BOT_TOKEN` | توكن بوت تيليجرام من @BotFather | **سر** في الوركر: `wrangler secret put BOT_TOKEN` |
| `OWNER_ID` | رقم تيليجرام بتاع صاحب التطبيق | متغير: `[vars]` في `wrangler.toml` (اختياري لو `OWNER_USERNAME` متسجل — البوت بيحفظ الشات أول ما صاحبه يكلّمه) |
| `OWNER_USERNAME` | يوزرنيم صاحب التطبيق من غير @ (بديل لو الـ ID لسه مش معروف) | متغير في `wrangler.toml` |
| `OWNER_NAME` | الاسم اللي يظهر في رسايل البوت | متغير في `wrangler.toml` |
| `CODES_KV` | قاعدة الأكواد | ربط KV في `wrangler.toml` |

**مهم:** التوكن مايتكتبش في أي ملف في الريبو. الريبو عام، وأي حد يشوف التوكن بيقدر يتحكم في البوت.

## خطوات التشغيل (مرة واحدة)

```bash
npm i -g wrangler
wrangler login

# ١) قاعدة الأكواد
wrangler kv namespace create CODES_KV
#    حط الـ id اللي بيرجعه في wrangler.toml تحت [[kv_namespaces]]

# ٢) ملف wrangler.toml
cat > wrangler.toml <<'TOML'
name = "joker-codes"
main = "academy-codes.js"
compatibility_date = "2026-12-01"

[vars]
OWNER_ID = "123456789"
OWNER_USERNAME = "your_username"
OWNER_NAME = "اسم صاحب التطبيق"

[[kv_namespaces]]
binding = "CODES_KV"
id = "PUT_THE_ID_HERE"
TOML

# ٣) النشر
wrangler deploy

# ٤) التوكن كسر
wrangler secret put BOT_TOKEN

# ٥) ربط الويبهوك (مرة واحدة، بعد النشر)
curl "https://joker-codes.YOUR-SUBDOMAIN.workers.dev/setup?key=<BOT_TOKEN>"
```

بعد كده في `index.html`:

```js
codesBase: "https://joker-codes.YOUR-SUBDOMAIN.workers.dev"
```

وفي أول `academy-codes.js` غيّر `ALLOWED_ORIGIN` لدومين Pages بتاع التطبيق
(مثلًا `https://username.github.io`) عشان الوركر يقبل طلبات التطبيق بس.

## أوامر صاحب التطبيق في البوت

| الأمر | الوظيفة |
| --- | --- |
| `/code الاسم شهر` | يولّد كود فريد لشخص (`أسبوع` / `شهر` / `سنة`) |
| `/codes` | آخر الأكواد وحالتها |
| `/revoke الكود` | يلغي كود |
| `/requests` | طلبات الأكواد الجاية من الناس |

الناس بتفتح البوت → «🎟️ اطلب كود» → تختار الخطة → الطلب بيوصل لصاحب التطبيق،
وبيوصلها رد إن طلبها وصل.

## الردود اللي التطبيق بيفهمها

التحقق: `POST /api/verify` بجسم `{ code, name, renew }`، والرد الناجح
`{ valid: true, plan, expires_at }`. الرفض `{ valid: false, reason }`،
والـ reason واحد من: `not_found` · `already_used` · `name_mismatch` · `expired` · `revoked`.
