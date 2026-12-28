# worker — خدمة الأكواد + بوت التفعيل

ده الوركر اللي بيشغّل أكواد التفعيل، وتقدّم الطلبة، والشهادات، وقسم VIP، وطلبات التجديد.

- `academy-codes.js` — الوركر كله في ملف واحد (Cloudflare Worker، ES module، من غير مكتبات).
- التخزين: Cloudflare KV باسم `CODES_KV`.
- البوت اللي بيولّد الأكواد ويستقبل الطلبات: بوت صاحب التطبيق.

## اللي لازم يتحط (مش موجود في الكود)

| الإعداد | إيه ده | فين يتحط |
| --- | --- | --- |
| `BOT_TOKEN` | توكن بوت تيليجرام من @BotFather | **سر**: `wrangler secret put BOT_TOKEN` |
| `STATE_SECRET` | مفتاح عشوائي طويل لحماية مسارات الحالة | **سر**: `wrangler secret put STATE_SECRET` |
| `CODES_KV` | قاعدة البيانات | ربط KV في `wrangler.toml` |
| `OWNER_ID` | رقم تيليجرام لصاحب تطبيق (اختياري) | متغير `[vars]` |
| `OWNER_USERNAMES` | يوزرنيمات الأصحاب، مفصولة بفاصلة | متغير `[vars]` |
| `OWNER_NAME` | الاسم اللي يظهر في رسايل البوت | متغير `[vars]` |

**مهم:** التوكن مايتكتبش في أي ملف في الريبو. الريبو عام، وأي حد يشوف التوكن بيقدر يتحكم في البوت.

## أكتر من صاحب للتطبيق

البوت بيدعم أكتر من صاحب: حط يوزرنيماتهم في `OWNER_USERNAMES` مفصولة بفاصلة
(مثلًا `DarkAnubis_07,someone_else`). أول مرة كل واحد فيهم يكلّم البوت، بيتحفظ chat id
بتاعه في `owner_chats` في الـ KV، وكل إشعار (طلب كود، تجديد، إثبات تحويل) بيتحول لكل
الأصحاب المعروفين، وأي واحد فيهم يقدر يعمل كود أو يمدد اشتراك.

شرط أساسي: كل صاحب لازم يفتح البوت ويبعتله رسالة مرة واحدة على الأقل — من غير chat id
مفيش طريقة تبعتله.

## خطوات التشغيل (مرة واحدة)

```bash
npm i -g wrangler
wrangler login

# ١) قاعدة الأكواد
wrangler kv namespace create CODES_KV
#    حط الـ id اللي بيرجعه في wrangler.toml تحت [[kv_namespaces]]

# ٢) ملف wrangler.toml
cat > wrangler.toml <<'TOML'
name = "ahmed-codes"
main = "academy-codes.js"
compatibility_date = "2026-12-01"

[vars]
OWNER_USERNAME = "DarkAnubis_07"
OWNER_NAME = "احمد الديب"

[[kv_namespaces]]
binding = "CODES_KV"
id = "PUT_THE_ID_HERE"
TOML

# ٣) النشر
wrangler deploy

# ٤) الأسرار
wrangler secret put BOT_TOKEN
wrangler secret put STATE_SECRET

# ٥) ربط الويبهوك (مرة واحدة، بعد النشر)
curl "https://ahmed-codes.YOUR-SUBDOMAIN.workers.dev/setup?key=<BOT_TOKEN>"
```

بعد كده في `index.html`: `codesBase` بيتحط على لينك الوركر، و`ALLOWED_ORIGIN` جوه الوركر
بيتحط على دومين GitHub Pages بتاع التطبيق.

## أوامر صاحب التطبيق في البوت

| الأمر | الوظيفة |
| --- | --- |
| `/code الاسم شهر` | يولّد كود فريد لشخص (`أسبوع` / `شهر` / `سنة`) |
| `/extend الكود شهر` | يمد اشتراك موجود |
| `/price` | أسعار الاشتراك |
| `/wallet` | رقم المحفظة اللي بيتبعت عليه (فودافون كاش أو غيره) |
| `/vip` · `/vipadd` · `/vipdel` | أكواد قسم VIP |
| `/codes` | آخر الأكواد وحالتها |
| `/revoke الكود` | يلغي كود |
| `/requests` | طلبات الأكواد والتجديد |

الناس بتفتح البوت → «🎟️ اطلب كود» → تختار الخطة → الطلب بيوصل لصاحب التطبيق،
وبيوصلها رد إن طلبها وصل. ولو حبّت تدفع، بتبعت صورة التحويل والبوت بيحوّلها لصاحب التطبيق.

## المسارات اللي التطبيق بينادي عليها

| المسار | الوظيفة |
| --- | --- |
| `POST /api/verify` | تفعيل كود (`{code,name,renew}`) |
| `POST /api/progress` · `/api/progress/save` | قراءة/حفظ تقدّم الطالب |
| `POST /api/cert/save` · `/api/cert/check` | تسجيل شهادة والتحقق منها |
| `POST /api/vip` | فتح قسم VIP بكود |
| `POST /api/state/get` · `/api/state/set` | حالة محمية بـ `STATE_SECRET` |
| `POST /hook` | ويبهوك تيليجرام |
| `GET /setup?key=<BOT_TOKEN>` | ربط الويبهوك مرة واحدة |
