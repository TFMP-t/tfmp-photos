/**
 * نص برمجي واحد ينفّذ ثلاث مهام متتالية:
 * 0) يسجّل الدخول تلقائيًا إلى نظام TFMP باستخدام اسم مستخدم وكلمة مرور، ويحصل على
 *    رمز جلسة (token) جديد في كل تشغيل (لم يعد هناك حاجة لجلب ملف تعريف ارتباط يدويًا وتحديثه شهريًا)
 * 1) يسحب أي أمر شغل جديد (بنفس طريقة server.js تمامًا) — بجميع الحقول المتاحة في التقرير
 * 2) يبني الموقع الثابت داخل مجلد docs/ ليتمكن GitHub Pages من عرضه
 *
 * يعمل هذا النص البرمجي تلقائيًا دون أي تدخل بشري، عبر GitHub Actions مرة كل يوم،
 * ولا يحتاج إلى أي خادم يعمل باستمرار، وهو مجاني بنسبة 100%
 */
const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');
const sharp = require('sharp');

// نتتبّع أسماء الصور الجديدة فقط (التي تم تنزيلها منذ آخر رفع تدريجي)، حتى يقوم
// أمر "git add" بإضافتها بالاسم بدلًا من فحص مجلد docs/photos بالكامل في كل مرة.
// هذا المجلد يكبر يومًا بعد يوم، فإذا استمررنا في إضافته بالكامل كل دقيقة، فإن
// زمن العملية سيتزايد تدريجيًا إلى أن يُبطئ التشغيل بأكمله (وهذا سبب شائع لمشكلات
// مثل "lost communication with the server" بعد ساعات من التشغيل الصامت).
let newPhotoRelPaths = [];

const LOGIN_URL = 'https://tfmp.meem-edgenta.tech/api/v1/auth/login';
const REAL_LIST_URL = 'https://tfmp.meem-edgenta.tech/api/v1/admin/work-orders';
const REAL_REPORT_BASE = 'https://tfmp.meem-edgenta.tech/api/v1/admin/work-orders';

// اسم المستخدم وكلمة المرور يأتيان من GitHub Secrets ولا يُكتبان هنا حفاظًا على الأمان.
// اترك هذين المتغيّرين فارغَين دائمًا في الكود، وضع القيم في GitHub Secrets فقط:
//   TFMP_USERNAME  → على سبيل المثال mh.othman
//   TFMP_PASSWORD  → كلمة المرور الجديدة (بعد تغييرها)
const TFMP_USERNAME = process.env.TFMP_USERNAME || '';
const TFMP_PASSWORD = process.env.TFMP_PASSWORD || '';

// يُحفظ فيه رمز الجلسة بعد تسجيل الدخول التلقائي
let AUTH_HEADER = '';

const DELAY_MS = 250;
// مهلات لمنع التعليق للأبد: أي طلب شبكة يُلغى بعد دقيقة، وأي أمر git بعد 5 دقائق
const GIT_TIMEOUT_MS = 5 * 60 * 1000;
const fetchT = (u, o) => fetch(u, Object.assign({ timeout: 60000 }, o || {}));
// حارس: لو مرّت 12 دقيقة بلا أي تقدم (أمر شغل واحد يكتمل) يُنهى السحب بأمان ويُحفظ ما تم، بدل التعليق لساعات
let lastProgressAt = Date.now();
const WATCHDOG_IDLE_MS = 12 * 60 * 1000;
const CONCURRENCY = 6;
// عدد الصور التي تُنزَّل بالتوازي داخل أمر الشغل الواحد. رقم معتدل يوازن بين
// السرعة وعدم إغراق الخادم الذي يستضيف الصور بعدد ضخم من الطلبات في اللحظة نفسها
const PHOTO_CONCURRENCY = 6;
// إذا قلّت المساحة الفارغة على القرص في الـ runner عن هذا الحد، يتوقف النص البرمجي
// فورًا عن سحب أي بيانات جديدة، ويحفظ ويرفع كل ما تم سحبه حتى تلك اللحظة، بدلًا من
// الاستمرار حتى تتوقف بيئة التشغيل فجأة بسبب امتلاء القرص (وهذا سبب شائع لرسالة
// "lost communication with the server" عند ظهورها)
const MIN_FREE_DISK_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 جيجابايت هامش أمان

function hasEnoughDiskSpace() {
  try {
    const stats = fs.statfsSync(__dirname);
    const freeBytes = stats.bavail * stats.bsize;
    return freeBytes > MIN_FREE_DISK_BYTES;
  } catch (e) {
    // إذا تعذّر التحقق لأي سبب، لا نوقف السحب لمجرد الشك
    return true;
  }
}

// أول شهر يُسحب منه (بصيغة YYYY-MM). يمكن تغييره من متغير بيئة START_MONTH دون تعديل الكود.
// لو ظهرت مشكلة مساحة: اجعله شهرين أو شهرًا واحدًا فقط (مثلًا 2026-12)
// أقدم شهر مسموح بالرجوع إليه (حد أدنى فقط). السحب يبدأ من الأحدث ويرجع لورا قدر ما تسمح المساحة،
// وعند امتلاء المساحة يُحذف الأقدم تلقائيًا ليحل مكانه الأحدث (نافذة متحركة حسب المساحة لا حسب عدد الشهور)
// النافذة: من أول يوم في الشهر الماضي حتى اليوم (مثلًا في 1 ديسمبر: نوفمبر كاملًا + ديسمبر حتى اليوم).
// وتتحرك تلقائيًا كل شهر: الأقدم من النافذة يُحذف. وإذا امتلأت المساحة قبل ذلك يتوقف الرجوع لورا عند حد المساحة.
// يمكن تجاوز التاريخ يدويًا بمتغير START_DATE (YYYY-MM-DD).
function computeStartDate() {
  const now = new Date(Date.now() + 3 * 3600 * 1000); // توقيت السعودية
  let y = now.getUTCFullYear(), m = now.getUTCMonth(); // m = رقم الشهر الحالي (0-11) = الشهر الماضي بترقيم 1-12
  if (m < 1) { m = 12; y--; }
  return `${y}-${String(m).padStart(2, '0')}-01`;
}
const START_DATE = process.env.START_DATE || computeStartDate();
const START_MONTH = START_DATE.slice(0, 7);
// سدّ نقص صور المدارس: ندوّر للخلف حتى هذا العدد من الشهور قبل بداية النافذة (يمكن تغييره بـ FILL_MONTHS، و0 يعطّل الميزة)
const FILL_MONTHS = process.env.FILL_MONTHS !== undefined && process.env.FILL_MONTHS !== '' ? Math.max(0, parseInt(process.env.FILL_MONTHS, 10) || 0) : 3;
const FILL_START_MONTH = (() => {
  if (!FILL_MONTHS) return START_MONTH;
  let [y, m] = START_MONTH.split('-').map(Number);
  m -= FILL_MONTHS; while (m < 1) { m += 12; y--; }
  return `${y}-${String(m).padStart(2, '0')}`;
})();
let evictedRelPaths = [];
// حد أقصى لحجم مجلد docs (GitHub Pages لا ينشر موقعًا أكبر من 1 جيجا تقريبًا، ويفشل deploy عندها)
const MAX_DOCS_BYTES = 900 * 1024 * 1024; // حد صفحات GitHub Pages ≈ 1GB للموقع كله؛ نترك هامشًا للحساب التقريبي
let docsBytes = 0;
function dirSizeBytes(dir) {
  try { return parseInt(execSync(`du -sb "${dir}"`, { encoding: 'utf8' }).split(/\s+/)[0], 10) || 0; }
  catch (e) { return 0; }
}

const DATA_DIR = path.join(__dirname, 'data');
const DOCS_DIR = path.join(__dirname, 'docs');
// أصبحت الصور تُحفظ الآن مباشرة داخل docs/photos بدلًا من حفظها في مجلد منفصل
// ثم نسخها مرة أخرى داخل docs/ — بهذا نخزّن نسخة واحدة فقط بدلًا من نسختين،
// وهذا يقلّل تقريبًا مساحة القرص المستخدمة على الـ runner إلى النصف
const PHOTOS_DIR = path.join(DOCS_DIR, 'photos');
const PROCESSED_FILE = path.join(DATA_DIR, 'processed.json');
const SCHOOLS_FILE = path.join(DATA_DIR, 'schools.json');
const PROGRESS_FILE = path.join(DOCS_DIR, 'progress.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PHOTOS_DIR, { recursive: true });
fs.mkdirSync(DOCS_DIR, { recursive: true });
// يجب كتابة هذا الملف منذ اللحظة الأولى، حتى لا تحاول GitHub Pages معالجة الموقع
// بواسطة محرك Jekyll أثناء عملية السحب (قبل بناء ملف index.html الكامل في النهاية)
fs.writeFileSync(path.join(DOCS_DIR, '.nojekyll'), '');

// قائمة "آخر المدارس التي تم سحبها"، تُحدَّث وتُرفع أولًا بأول أثناء السحب
let progressLog = loadJsonSafe(PROGRESS_FILE, []);

function loadJsonSafe(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {}
  return fallback;
}

function writeProgressPage() {
  fs.writeFileSync(path.join(DOCS_DIR, 'progress.html'), `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>متابعة السحب لحظة بلحظة</title>
<style>
  body{font-family:Tahoma,'Segoe UI',sans-serif;background:#f6f4ee;color:#1c2321;margin:0;padding:20px}
  h1{font-size:1.3rem}
  #count{color:#7a7568;margin-bottom:14px}
  .row{background:#fff;border:1px solid #dcd7c9;border-radius:6px;padding:10px 14px;margin-bottom:6px;display:flex;justify-content:space-between}
  .row .time{color:#7a7568;font-size:.8rem}
</style>
</head>
<body>
<h1>سجل السحب — آخر المدارس التي تم سحبها</h1>
<div id="count">يتحدَّث تلقائيًا كل 10 ثوانٍ...</div>
<div id="list"></div>
<script>
async function load(){
  try{
    const res = await fetch('progress.json?t=' + Date.now());
    const data = await res.json();
    document.getElementById('count').textContent = 'عدد أوامر الشغل التي تم سحبها حتى الآن: ' + data.length;
    const list = document.getElementById('list');
    list.innerHTML = '';
    data.slice().reverse().slice(0, 200).forEach(item=>{
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<span>' + item.name + ' — ' + item.wo + '</span><span class="time">' + item.time + '</span>';
      list.appendChild(row);
    });
  }catch(e){}
}
load();
setInterval(load, 10000);
</script>
</body>
</html>`);
}

// يرفع أولًا بأول (كل دقيقة تقريبًا) أي صور جديدة تم تنزيلها بالإضافة إلى ملفات المتابعة والبيانات.
// وهذا هو أهم تعديل: فبدلًا من تجميع آلاف الصور ورفعها دفعة واحدة في نهاية التشغيل
// (وهو ما كان يتسبب في استغراق عملية الرفع نصف ساعة إلى ساعة، وقد يؤدي إلى توقف الـ runner
// بسبب نفاد الذاكرة أو المساحة)، يقوم النص البرمجي الآن كل دقيقة بعملية commit+push
// للصور الجديدة فقط التي تم تنزيلها منذ آخر مرة. وبذلك إذا حدث أي عطل في منتصف التشغيل،
// تبقى الصور التي تم سحبها فعليًا محفوظة على GitHub بالفعل.
function pushProgress() {
  try {
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify(progressLog, null, 2));
    writeProgressPage();
    if (!fs.existsSync(path.join(DOCS_DIR, '.nojekyll'))) {
      fs.writeFileSync(path.join(DOCS_DIR, '.nojekyll'), '');
    }
    // نحفظ أيضًا نسخة محدَّثة من البيانات حتى لا تُفقد البيانات المسحوبة في حال حدوث عطل
    saveJson(PROCESSED_FILE, processed);
    saveJson(SCHOOLS_FILE, schools);

    // الملفات الصغيرة الثابتة (التي لا يكبر حجمها مع الوقت) تُضاف بالاسم كما هي
    const fixedFiles = [
      'docs/progress.json', 'docs/progress.html', 'docs/.nojekyll',
      'data/processed.json', 'data/schools.json'
    ];
    execFileSync('git', ['add', '--', ...fixedFiles], { cwd: __dirname, timeout: GIT_TIMEOUT_MS });

    // الصور الجديدة فقط تُضاف بالاسم (وليس مجلد docs/photos بالكامل) —
    // وهذا ما يمنع تكرار فحص آلاف الصور القديمة كل دقيقة. تُقسَّم إلى
    // دفعات صغيرة احتياطًا في حال تراكم عدد كبير جدًا خلال الدقيقة نفسها.
    const photosToAdd = newPhotoRelPaths.map(p => path.join('docs', p));
    const CHUNK = 300;
    for (let i = 0; i < photosToAdd.length; i += CHUNK) {
      const chunk = photosToAdd.slice(i, i + CHUNK);
      execFileSync('git', ['add', '--', ...chunk], { cwd: __dirname, timeout: GIT_TIMEOUT_MS });
    }

    // تسجيل الحذف (الصور المحذوفة لإفساح المساحة)
    for (let i = 0; i < evictedRelPaths.length; i += 300) {
      // rm --cached مع --ignore-unmatch: يسجّل حذف الملفات المتتبَّعة ويتجاهل غير المتتبَّعة بلا خطأ
      execFileSync('git', ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...evictedRelPaths.slice(i, i + 300)], { cwd: __dirname, timeout: GIT_TIMEOUT_MS });
    }

    // إذا لم يوجد أي تغيير فعلي (مثلًا لا صور جديدة بعد)، لا يُنشأ commit فارغ —
    // لكن يُحاول الرفع (push) دائمًا حتى لو لم يوجد شيء جديد الآن، لأنه قد يكون
    // هناك commit سابق تم إنشاؤه لكن فشل رفعه في المرة الماضية (مثلاً بسبب انقطاع
    // شبكة مؤقت)؛ فلو اكتفينا بالخروج هنا مباشرة، سيظل ذلك الـ commit عالقًا محليًا
    // بلا رفع إلى الأبد (لأن git diff --staged يكون فارغًا وهو بالفعل مُثبَّت في commit سابق)
    let hasChanges = true;
    try {
      execSync('git diff --staged --quiet', { cwd: __dirname, timeout: GIT_TIMEOUT_MS });
      hasChanges = false;
    } catch (e) {
      hasChanges = true;
    }
    if (hasChanges) {
      execSync('git commit -m "تحديث تلقائي: صور وبيانات جديدة" -q', { cwd: __dirname, stdio: 'ignore', timeout: GIT_TIMEOUT_MS });
    }

    // محاولة الرفع حتى 3 مرات في حال حدوث عطل شبكة أو تعارض مؤقت. لا ضرر من
    // تنفيذ "git push" حتى لو لم يوجد شيء جديد فعلًا — فهو عندها لا يفعل شيئًا وينجح فورًا
    let pushed = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        execSync('git push -q', { cwd: __dirname, stdio: 'ignore', timeout: GIT_TIMEOUT_MS });
        pushed = true;
        break;
      } catch (pushErr) {
        if (attempt === 3) {
          // لا نرمي الخطأ هنا؛ نكتفي بتسجيله، حتى لا تتوقف عملية السحب نفسها
          // بسبب فشل مؤقت في الرفع — ستُعاد المحاولة في الدفعة القادمة أو في نهاية التشغيل
          console.error('⚠ فشلت كل محاولات الرفع (ستُعاد المحاولة لاحقًا):', pushErr.message);
          break;
        }
        try {
          execSync('git pull --rebase -q', { cwd: __dirname, stdio: 'ignore', timeout: GIT_TIMEOUT_MS });
        } catch (pullErr) {
          // فشل الـ pull/rebase لا يجب أن يوقف عملية السحب أيضًا؛ يُعاد المحاولة في الدورة القادمة
          console.error('⚠ فشل git pull --rebase أثناء محاولة الرفع:', pullErr.message);
        }
      }
    }
    // تُفرَّغ القائمة فقط بعد التأكد من أن هذه الصور قد تم فعليًا عمل commit+push لها بنجاح،
    // حتى إذا فشل الرفع، تحاول الدفعة التالية إضافتها مجددًا بدلًا من أن تُفقد
    if (pushed) { newPhotoRelPaths = []; evictedRelPaths = []; }
  } catch (e) {
    // لا يوقف هذا عملية السحب — إذا فشل الرفع التدريجي مرة، سيُعاد المحاولة في الدفعة التالية
    // أو في النهاية ضمن خطوة "حفظ ورفع النتيجة" في ملف الـ workflow
    console.error('⚠ فشل الرفع التدريجي (ستُعاد المحاولة في الدفعة التالية):', e.message);
  }
}

function loadJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) { console.error('فشل في قراءة', file, e.message); }
  return fallback;
}
function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data)); // مضغوط (بلا مسافات) لأن الملف كبير ويُكتب كثيرًا
}

// تصفير كامل (يُفعَّل يدويًا فقط من زر Run workflow): يمسح كل الصور والبيانات القديمة ويبدأ من الصفر
if (process.env.RESET_ALL === 'true') {
  console.log('🧨 تصفير كامل: حذف كل الصور والبيانات القديمة من المستودع...');
  try { execSync('git rm -r -q --ignore-unmatch docs/photos data', { cwd: __dirname, stdio: 'ignore' }); } catch (e) {}
  fs.rmSync(PHOTOS_DIR, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(PROGRESS_FILE, { force: true });
  fs.mkdirSync(PHOTOS_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  progressLog = [];
  try {
    // يجب ضبط هوية git قبل أي commit (كانت تُضبط لاحقًا فقط، فكان commit التصفير يفشل)
    execSync('git config user.name "tfmp-bot"', { cwd: __dirname });
    execSync('git config user.email "actions@github.com"', { cwd: __dirname });
    execSync('git add -A -- docs data', { cwd: __dirname, stdio: 'ignore' });
    execSync('git commit -q -m "تصفير كامل: حذف الصور والبيانات القديمة"', { cwd: __dirname, stdio: 'ignore' });
    execSync('git push -q', { cwd: __dirname, stdio: 'ignore' });
    console.log('✔ تم التصفير ورفعه');
  } catch (e) { console.error('⚠ تعذّر رفع التصفير الآن (سيُرفع مع أول رفعة تالية):', e.message); }
}

let processed = loadJson(PROCESSED_FILE, {});
let schools = loadJson(SCHOOLS_FILE, {});

// نسخة منطق الاستخراج. عند رفعها نُعيد فحص أوامر الشغل التي سُجِّلت سابقًا "بلا صور" مرة واحدة،
// لأن بعضها قد تكون صوره موجودة بشكل مختلف في تقرير النوع الجديد (FMA_IN) ولم تكن تُلتقط
const LOGIC_VERSION = 3;
if (processed.__logic_version !== LOGIC_VERSION) {
  let reset = 0;
  for (const k of Object.keys(processed)) if (processed[k] === 'no-photos') { delete processed[k]; reset++; }
  processed.__logic_version = LOGIC_VERSION;
  console.log(`ℹ إعادة فحص ${reset} أمر شغل كانت مسجَّلة بلا صور (مرة واحدة فقط)`);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// يستدعي واجهة برمجة تسجيل الدخول بنفسه، ويحصل على رمز جلسة جديد في كل مرة يعمل فيها النص البرمجي
async function loginAndGetToken() {
  if (!TFMP_USERNAME || !TFMP_PASSWORD) {
    throw new Error('يجب ضبط TFMP_USERNAME و TFMP_PASSWORD في GitHub Secrets');
  }
  const res = await fetchT(LOGIN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ user_name: TFMP_USERNAME, password: TFMP_PASSWORD })
  });
  if (!res.ok) throw new Error(`فشل تسجيل الدخول: HTTP ${res.status}`);
  const data = await res.json();
  if (!data.access_token) throw new Error('نجح تسجيل الدخول لكن لم يرد access_token في الاستجابة');
  AUTH_HEADER = `Bearer ${data.access_token}`;
  console.log('✔ تم تسجيل الدخول بنجاح، الرمز الجديد جاهز');
}

async function apiGet(url, attempt = 1, loginRetries = 0) {
  let res;
  try {
    res = await fetchT(url, {
      headers: {
        'Accept': 'application/json',
        'Authorization': AUTH_HEADER,
        'Cookie': `tfmp_session=${AUTH_HEADER.replace('Bearer ', '')}`
      }
    });
  } catch (networkErr) {
    // عطل شبكة مؤقت (لا توجد استجابة من الخادم إطلاقًا) — تُعاد المحاولة
    if (attempt < 3) {
      await sleep(1000 * attempt);
      return apiGet(url, attempt + 1, loginRetries);
    }
    throw networkErr;
  }
  // إذا انتهت صلاحية التصريح أثناء السحب (عملية سحب طويلة)، يُسجَّل الدخول تلقائيًا من جديد ويُستكمل العمل.
  // يُحدَّد عدد محاولات إعادة تسجيل الدخول المتتالية حتى لا يدخل البرنامج في حلقة لا نهائية
  // إذا ظل الخادم يرفض الطلب لسبب آخر غير انتهاء صلاحية الرمز (مثل مشكلة صلاحيات دائمة)
  if (res.status === 401 || res.status === 403) {
    if (loginRetries >= 3) {
      throw new Error(`استمر الخادم في رفض التصريح (HTTP ${res.status}) حتى بعد إعادة تسجيل الدخول عدة مرات عند ${url}`);
    }
    console.log('↻ انتهت صلاحية التصريح، جارٍ تسجيل الدخول من جديد...');
    await loginAndGetToken();
    return apiGet(url, attempt, loginRetries + 1);
  }
  // أعطال مؤقتة من الخادم (ازدحام أو صيانة لحظية)
  if (res.status === 429 || res.status >= 500) {
    if (attempt < 3) {
      await sleep(2000 * attempt);
      return apiGet(url, attempt + 1);
    }
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} عند الوصول إلى ${url}`);
  return res.json();
}

// الحد الأقصى لعرض الصورة بعد الضغط — كافٍ تمامًا للعرض في المتصفح
// (الصور الأصلية من الهاتف المحمول عادة ما تكون أكبر بكثير من اللازم للعرض على الشاشة)
const MAX_IMAGE_WIDTH = 900;
const JPEG_QUALITY = 62;
// الصيغة الأساسية AVIF: أصغر بحوالي 2-3 أضعاف من JPEG بنفس الوضوح تقريبًا، وتدعمها كل المتصفحات الحديثة.
// لو لم تتوفر في بيئة التشغيل يُحوَّل تلقائيًا إلى WebP ثم JPEG.
const AVIF_QUALITY = 40;
const WEBP_QUALITY = 55;
let IMG_FORMAT = 'avif';
async function detectImageFormat() {
  const sharpLib = require('sharp');
  const tiny = await sharpLib({ create: { width: 16, height: 16, channels: 3, background: { r: 120, g: 120, b: 120 } } }).png().toBuffer();
  for (const fmt of ['avif', 'webp']) {
    try { await sharpLib(tiny)[fmt]({ quality: 50 }).toBuffer(); IMG_FORMAT = fmt; return; } catch (e) {}
  }
  IMG_FORMAT = 'jpeg';
}
const IMG_EXT = () => (IMG_FORMAT === 'jpeg' ? 'jpg' : IMG_FORMAT);

async function downloadFile(url, savePath, attempt = 1) {
  try {
    const res = await fetchT(url);
    if (!res.ok) throw new Error(`فشل تنزيل الصورة: ${res.status}`);
    const buffer = await res.buffer();
    // تُضغط الصورة وتُصغَّر أبعادها قبل الحفظ — وهذا يقلّل الحجم بنسبة كبيرة جدًا
    // (غالبًا 70-90%) دون أن تتأثر الجودة بشكل ملحوظ عند العرض في المتصفح، وهو ما
    // يجعل عملية git push بعد ذلك أسرع بكثير ويمنع تضخّم مساحة القرص والمستودع.
    // تُحفظ جميع الملفات بامتداد ‎.jpg‎ موحّد، فإذا فشل الضغط (أي تعذّر تحويل
    // الملف إلى JPEG فعلي) يُعتبر التنزيل فاشلًا بدلًا من حفظ ملف باسم ‎.jpg‎
    // بمحتوى ليس JPEG فعليًا (وهو ما قد يسبب مشكلات في العرض في بعض المتصفحات)
    let pipeline = sharp(buffer)
      .rotate() // يحافظ على الاتجاه الصحيح وفق بيانات EXIF قبل حذفها
      .resize({ width: MAX_IMAGE_WIDTH, withoutEnlargement: true });
    if (IMG_FORMAT === 'avif') pipeline = pipeline.avif({ quality: AVIF_QUALITY, effort: 3 });
    else if (IMG_FORMAT === 'webp') pipeline = pipeline.webp({ quality: WEBP_QUALITY, effort: 4 });
    else pipeline = pipeline.jpeg({ quality: JPEG_QUALITY, mozjpeg: true });
    const compressed = await pipeline.toBuffer();
    fs.mkdirSync(path.dirname(savePath), { recursive: true });
    fs.writeFileSync(savePath, compressed);
    docsBytes += compressed.length;
  } catch (err) {
    // إذا كانت المشكلة عطل شبكة مؤقتًا أو خللًا عابرًا في الضغط، تُعاد المحاولة حتى 3 مرات
    if (attempt < 3) {
      await sleep(1000 * attempt);
      return downloadFile(url, savePath, attempt + 1);
    }
    throw err;
  }
}

const diagLogged = {};
const failedPhotoUrls = new Set();
let diagCount = 0;
// إحصاءات للملخص النهائي (كم أمر شغل فيه صور وكم بلا صور، حسب نوع الفحص)
const photoStats = { withPhotos: {}, noPhotos: {}, deepScan: {} };

// تعليق بسيط على الصورة: أول حقل نصي قصير اسمه comment/note/remark/caption/description...
function extractComment(node) {
  if (!node || typeof node !== 'object') return '';
  for (const [k, v] of Object.entries(node)) {
    if (!/comment|note|remark|caption|description|label|ملاحظ|تعليق/i.test(k)) continue;
    let t = v;
    if (t && typeof t === 'object' && !Array.isArray(t)) t = t.text || t.comment || t.value || t.ar || t.en || '';
    if (typeof t !== 'string') continue;
    t = t.replace(/\s+/g, ' ').trim();
    if (t && !/^https?:/.test(t) && t.length <= 400) return t.length > 200 ? t.slice(0, 197) + '...' : t;
  }
  return '';
}
const photoFieldsLogged = {};
// سقف الصور لكل أمر شغل: يُحسب تلقائيًا من عدد المدارس والمساحة المتاحة حتى تحصل كل مدرسة على صور
// (بدل أن تستهلك مدارس قليلة كل المساحة بـ65 صورة لكل فحص). 65 = بلا تقليل فعليًا.
let PER_WO_PHOTO_CAP = 65;
const AVG_PHOTO_BYTES = 30000; // المتوسط الفعلي المقاس في التشغيل السابق ≈ 29 KB للصورة (AVIF 900/40)
// يختار صورًا موزعة بالتساوي على الفحص كله، مع إعطاء أولوية للصور التي عليها تعليق
function samplePhotos(photosSource, cap) {
  const flat = [];
  for (const [area, list] of Object.entries(photosSource)) list.forEach((ph, i) => flat.push({ area, ph, i: flat.length }));
  if (flat.length <= cap) return photosSource;
  const hasC = f => !!(f.ph.comment || extractComment(f.ph));
  const chosen = new Set();
  flat.filter(hasC).slice(0, Math.ceil(cap / 2)).forEach(f => chosen.add(f.i));
  const rest = flat.filter(f => !chosen.has(f.i));
  const need = cap - chosen.size;
  for (let k = 0; k < need && rest.length; k++) chosen.add(rest[Math.floor((k + 0.5) * rest.length / need)].i);
  const out = {};
  flat.filter(f => chosen.has(f.i)).forEach(f => { (out[f.area] = out[f.area] || []).push(f.ph); });
  return out;
}

// يبحث في أي هيكل JSON عن كائنات فيها signed_url (رابط صورة) ويرجعها بصيغة موحدة
function deepFindPhotos(node, ctx = {}, out = [], seen = new Set(), depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return out;
  if (Array.isArray(node)) { node.forEach(n => deepFindPhotos(n, ctx, out, seen, depth + 1)); return out; }
  const area = node.service_area_code || node.area_code || ctx.area;
  const url = node.signed_url || node.photo_url || node.image_url;
  if (typeof url === 'string' && /^https?:/.test(url) && !seen.has(url)) {
    seen.add(url);
    out.push({
      signed_url: url,
      filename: node.filename || node.file_name || null,
      captured_at: node.captured_at || node.created_at || null,
      comment: extractComment(node),
      area: area || null
    });
  }
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object') deepFindPhotos(v, { area: area || (/^[A-Za-z0-9_\-]+$/.test(k) && isNaN(k) ? k : ctx.area) }, out, seen, depth + 1);
  }
  return out;
}

// وصف مختصر لهيكل JSON (بدون قيم حساسة) للتشخيص فقط
function describeShape(node, depth) {
  const pad = '  '.repeat(depth + 1);
  if (depth > 3 || node === null || typeof node !== 'object') return '';
  if (Array.isArray(node)) return `${pad}[array × ${node.length}]\n` + (node.length ? describeShape(node[0], depth + 1) : '');
  return Object.entries(node).map(([k, v]) => {
    const t = v === null ? 'null' : Array.isArray(v) ? `array×${v.length}` : typeof v;
    return `${pad}${k}: ${t}\n` + (v && typeof v === 'object' ? describeShape(v, depth + 1) : '');
  }).join('');
}
function batch0CompletionDate(item) { return (item && item.completion_date) || ''; }

// بعض أنواع الفحص (FMA_IN / PRE_RAIN) قد تحتفظ بصورها في مسار آخر غير تقرير الفحص.
// نجرّب مسارات محتملة على أول عدة أوامر شغل من كل نوع، فإذا نجح أحدها نستخدمه لبقية النوع نفسه.
const EXTRA_SUFFIXES = ['captures', 'photos', 'images', 'attachments', 'media'];
const extraState = {}; // لكل نوع: { suffix, tries }
async function softGet(url) {
  // طلب استكشافي: لا يُعيد تسجيل الدخول ولا يُعيد المحاولة (المسار قد لا يكون موجودًا أصلًا)
  try {
    const res = await fetchT(url, { headers: { 'Accept': 'application/json', 'Authorization': AUTH_HEADER, 'Cookie': `tfmp_session=${AUTH_HEADER.replace('Bearer ', '')}` } });
    if (!res.ok) return { __error: `HTTP ${res.status}` };
    return await res.json();
  } catch (e) { return { __error: String(e.message || e) }; }
}
async function findExtraPhotos(woNumber, tpl) {
  const st = extraState[tpl] = extraState[tpl] || { suffix: null, tries: 0 };
  const suffixes = st.suffix ? [st.suffix] : (st.tries < 24 ? EXTRA_SUFFIXES : []);
  if (!st.suffix && suffixes.length) st.tries++;
  for (const suf of suffixes) {
    const data = await softGet(`${REAL_REPORT_BASE}/${woNumber}/${suf}`);
    if (!data || data.__error) {
      if (st.tries <= 2) console.log(`ℹ [${tpl}] مسار /${suf}: ${data && data.__error ? data.__error : 'فارغ'}`);
      continue;
    }
    const found = deepFindPhotos(data);
    if (st.tries <= 2) console.log(`ℹ [${tpl}] مسار /${suf}: استجابة ناجحة، عدد روابط الصور: ${found.length}. الهيكل:\n` + describeShape(data, 0));
    if (found.length) { st.suffix = suf; console.log(`✔ [${tpl}] الصور موجودة في المسار /${suf}`); return found; }
  }
  return [];
}

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function processWorkOrder(item, opts = {}) {
  const woNumber = item.work_order_number;
  { const pv = processed[woNumber]; if (pv && !/^fail[12]$/.test(String(pv))) return; } // حماية إضافية من المعالجة المزدوجة
  const code = item.location_code || item.primary_school_name;

  const report = await apiGet(`${REAL_REPORT_BASE}/${woNumber}/inspection-report`);
  // بعض أنواع الفحص قد لا يحتوي تقريرها على work_order؛ نعتمد حينها على بيانات القائمة
  const wo = report.work_order || {};

  // تفاصيل كل قسم/مجال بالكامل، وليست الملاحظة النصية فقط
  const sectionsMap = {};
  Object.values(report.sections || {}).flat().forEach(s => {
    sectionsMap[s.service_area_code] = {
      section: s.section,
      name_en: s.service_area_en,
      name_ar: (report.area_ar && report.area_ar[s.service_area_en]) || '',
      inspection_focus: s.inspection_focus || [],
      findings: s.findings || '',
      finding_ar: (report.option_ar && s.findings && report.option_ar[s.findings]) || '',
      root_cause: s.root_cause || '',
      root_cause_ar: (report.option_ar && s.root_cause && report.option_ar[s.root_cause]) || '',
      overall_remarks: s.overall_remarks || '',
      availability: s.availability || ''
    };
  });

  // كل صور أمر الشغل الواحد تُنزَّل الآن بالتوازي (بحد أقصى PHOTO_CONCURRENCY في آن واحد)
  // بدلًا من التتابع صورة بعد صورة — وهذا هو التعديل الأهم لتسريع عملية السحب،
  // لأن التنزيل التتابعي مع تأخير ثابت بعد كل صورة كان يجعل أمر الشغل الواحد (لو فيه
  // عشرات الصور) يستغرق وقتًا طويلًا دون داعٍ حقيقي. الصور تُنزَّل من رابط تخزين موقّع
  // (signed_url) وليس من واجهة TFMP نفسها، فلا حاجة لنفس درجة التأنّي المطلوبة مع طلبات الـ API
  const localPhotosByArea = {};
  const downloadTasks = [];
  // بعض أنواع الفحص الجديدة (مثل FMA_IN) قد يختلف شكل تقريرها؛ نبحث عن الصور في الأماكن المحتملة
  let photosSource = report.photos_by_area || {};
  if (Object.keys(photosSource).length === 0 && Array.isArray(report.photos) && report.photos.length) {
    photosSource = { general: report.photos };
  }
  // شبكة أمان لأنواع فحص تختلف في شكل تقريرها (مثل FMA_IN): نبحث في التقرير كله عن أي كائن فيه
  // رابط صورة موقَّع (signed_url) ونجمعه حسب القسم/المجال إن وُجد
  if (Object.keys(photosSource).length === 0) {
    const found = deepFindPhotos(report);
    if (found.length) {
      photosSource = {};
      found.forEach((ph, idx) => {
        const area = ph.area || 'general';
        (photosSource[area] = photosSource[area] || []).push(ph);
      });
      photoStats.deepScan[item.work_order_template] = (photoStats.deepScan[item.work_order_template] || 0) + 1;
    }
  }
  if (Object.keys(photosSource).length === 0) {
    const extra = await findExtraPhotos(woNumber, item.work_order_template || '?');
    if (extra.length) {
      photosSource = {};
      extra.forEach(ph => { const a = ph.area || 'general'; (photosSource[a] = photosSource[a] || []).push(ph); });
      photoStats.deepScan[item.work_order_template] = (photoStats.deepScan[item.work_order_template] || 0) + 1;
    }
  }
  if (Object.keys(photosSource).length === 0 && diagCount < 4) {
    diagCount++;
    console.log(`ℹ تشخيص: لا صور في تقرير ${woNumber} (${item.work_order_template}). هيكل التقرير:`);
    console.log(describeShape(report, 0));
    try { fs.writeFileSync(path.join(DATA_DIR, `sample-report-${woNumber}.json`), JSON.stringify(report, null, 2).slice(0, 200000)); } catch (e) {}
  }
  photosSource = samplePhotos(photosSource, opts.maxPhotos || PER_WO_PHOTO_CAP);
  for (const [areaCode, photos] of Object.entries(photosSource)) {
    localPhotosByArea[areaCode] = [];
    for (const p of photos) {
      // أصبحت جميع الصور تُحفظ بصيغة JPEG بعد الضغط، لذا يوحَّد الامتداد إلى ‎.jpg‎
      // بغض النظر عن امتداد الملف الأصلي (png/jpeg/webp/إلخ)
      const fname = p.filename || `photo_${(p.signed_url || '').split('?')[0].split('/').pop() || Math.random().toString(36).slice(2)}`;
      p.filename = fname;
      { const tk = item.work_order_template || '?'; if (!photoFieldsLogged[tk]) { photoFieldsLogged[tk] = 1; console.log(`ℹ [${tk}] حقول الصورة: ${Object.keys(p).join(', ')}`); } }
      const baseName = fname.replace(/\.[a-zA-Z0-9]+$/, '');
      const localRelPath = `${code}/${woNumber}_${baseName}.${IMG_EXT()}`;
      const localFullPath = path.join(PHOTOS_DIR, localRelPath);
      localPhotosByArea[areaCode].push({
        filename: p.filename,
        // مسار نسبي (بدون شرطة مائلة في البداية) حتى يعمل الموقع بشكل صحيح
        // سواء استُضيف على جذر النطاق أو داخل مسار فرعي لصفحات GitHub Pages
        url: `photos/${localRelPath}`,
        captured_at: p.captured_at,
        comment: (p.comment !== undefined ? p.comment : extractComment(p)) || undefined
      });
      if (!fs.existsSync(localFullPath)) {
        downloadTasks.push({ url: p.signed_url, savePath: localFullPath, relPath: localRelPath });
      }
    }
  }
  for (let i = 0; i < downloadTasks.length; i += PHOTO_CONCURRENCY) {
    const batch = downloadTasks.slice(i, i + PHOTO_CONCURRENCY);
    await Promise.all(batch.map(async (task) => {
      try {
        await downloadFile(task.url, task.savePath);
        // يُسجَّل المسار النسبي للصورة (من داخل docs/) لإضافتها بالاسم فقط
        // في الرفع التدريجي التالي، بدلًا من فحص مجلد الصور بالكامل
        newPhotoRelPaths.push(path.join('photos', task.relPath));
      } catch (e) {
        // فشل صورة واحدة (رابط منتهٍ مثلًا) لا يُفشل أمر الشغل كله — نتخطاها فقط
        failedPhotoUrls.add('photos/' + task.relPath);
        console.error(`⚠ تعذّر تنزيل صورة من ${woNumber}: ${e.message}`);
      }
    }));
  }
  if (failedPhotoUrls.size) {
    for (const area of Object.keys(localPhotosByArea)) {
      localPhotosByArea[area] = localPhotosByArea[area].filter(p => !failedPhotoUrls.has(p.url));
      if (!localPhotosByArea[area].length) delete localPhotosByArea[area];
    }
    failedPhotoUrls.clear();
  }

  const totalPhotos = Object.values(localPhotosByArea).reduce((n, l) => n + l.length, 0);
  // لا نعرض إلا الفحوصات التي فيها صور فعلًا
  const tpl = item.work_order_template || '?';
  if (totalPhotos === 0) {
    photoStats.noPhotos[tpl] = (photoStats.noPhotos[tpl] || 0) + 1;
    processed[woNumber] = 'no-photos';
    return;
  }
  photoStats.withPhotos[tpl] = (photoStats.withPhotos[tpl] || 0) + 1;

  // البيانات الأساسية للمدرسة — تُحدَّث دائمًا إذا كان الحقل فارغًا في السجل القديم
  if (!schools[code]) {
    schools[code] = {
      name: wo.school_name || item.primary_school_name || item.location_name,
      site: wo.site || item.site || '',
      neighbourhood: wo.neighbourhood || item.neighbourhood || '',
      ministry_id: item.primary_ministry_id || wo.primary_ministry_id || wo.ministry_id || '',
      geo: {
        latitude: wo.school_geo_latitude || null,
        longitude: wo.school_geo_longitude || null
      },
      workOrders: {}
    };
  } else {
    const s = schools[code];
    if (!s.ministry_id) s.ministry_id = item.primary_ministry_id || wo.primary_ministry_id || wo.ministry_id || '';
    if (!s.site) s.site = wo.site || item.site || '';
    if (!s.neighbourhood) s.neighbourhood = wo.neighbourhood || item.neighbourhood || '';
    if (!s.geo || (!s.geo.latitude && wo.school_geo_latitude)) {
      s.geo = { latitude: wo.school_geo_latitude || null, longitude: wo.school_geo_longitude || null };
    }
  }

  schools[code].workOrders[woNumber] = {
    fill: opts.fill ? true : undefined, // فحص قديم أُضيف فقط ليكون للمدرسة صور (خارج النافذة)
    template: item.work_order_template || null,
    template_name_ar: item.template_name_ar || null,
    template_name_en: item.template_name_en || null,
    status: wo.status || item.status,
    assignment_month: item.assignment_month,
    inspection_cycle: wo.inspection_cycle || null,
    start_date: wo.start_date || item.start_date || null,
    completion_date: wo.completion_date || item.completion_date || null,
    total_work_time_min: wo.total_work_time_min || item.total_work_time_min || null,
    inspector_username: wo.assigned_user_name || item.assigned_user_name || '',
    inspector_fullname: wo.assigned_fullname || item.assigned_fullname || '',
    risk_score: wo.risk_score || item.risk_score || null,
    overall_rating: (report.overall_rating && report.overall_rating.overall_rating) || null,
    overall_rating_remarks: (report.overall_rating && report.overall_rating.remarks) || null,
    performance_ratings: (report.overall_rating && report.overall_rating.performance_ratings) || null,
    photos_by_area: localPhotosByArea,
    // يحتوي الحقل sections على كل التفاصيل؛ أما findingsMap فقد أُبقي عليه للتوافق مع النسخة القديمة من الموقع
    sections: sectionsMap,
    findingsMap: Object.fromEntries(
      Object.entries(sectionsMap).map(([k, v]) => [k, { en: v.name_en, finding: v.finding_ar || v.findings }])
    )
  };

  processed[woNumber] = true;
}

async function runSync(scope) {
  const limit = 100;
  let lastPushTime = 0;

  // المرحلة 1: نجمع قائمة أوامر الشغل المؤهَّلة كلها (طلبات قائمة خفيفة، بلا صور)
  const eligible = [];
  const olderPool = [];
  const allCodes = new Set(); // كل مدارس القائمة (للتأكد أن لكل مدرسة صورًا)
  let olderResumePage = 0;
  let page = 1;
  outer: while (true) {
    const url = `${REAL_LIST_URL}?page=${page}&limit=${limit}&order_by=assignment_month&order_dir=desc`;
    const listRes = await apiGet(url);
    const items = listRes.data || [];
    if (items.length === 0) break;
    for (const item of items) {
      if (item.assignment_month && item.assignment_month < START_MONTH) { olderResumePage = page; break outer; }
      { const c0 = item.location_code || item.primary_school_name; if (c0) allCodes.add(c0); }
      if (item.status !== 'COMPLETED') continue;
      // الحد الأدنى بالتاريخ الدقيق (اليوم)
      const done = (item.completion_date || '').slice(0, 10);
      if ((item.assignment_month && item.assignment_month < START_MONTH) || (done && done < START_DATE)) {
        // خارج النافذة: لا نعالجه ضمن السحب الأساسي، لكن نحفظه كمرشّح لسدّ نقص صور المدارس (المرحلة 3)
        { const pv = processed[item.work_order_number]; if (!(pv && !/^fail[12]$/.test(String(pv)))) olderPool.push(item); }
        continue;
      }
      // أي نوع فحص مقبول (IN و FMA_IN وغيرهما) — والعرض يقتصر على ما فيه صور فقط
      { const pv = processed[item.work_order_number]; if (pv && !/^fail[12]$/.test(String(pv))) continue; }
      eligible.push(item);
    }
    if (items.length < limit) break;
    page++;
    await sleep(DELAY_MS);
  }
  // إزالة التكرار: ترتيب القائمة حسب assignment_month فقط (والكثير من الأوامر في نفس الشهر) قد يجعل
  // ترقيم الصفحات في الخادم غير مستقر، فيظهر الأمر نفسه في أكثر من صفحة (وقد يغيب غيره).
  // بدون إزالة التكرار كان الأمر الواحد يُعالَج عدة مرات في الوقت نفسه ويتضخّم حساب المساحة.
  // الأوامر التي غابت بسبب عدم الاستقرار يلتقطها التشغيل التالي تلقائيًا (لأنها لم تُسجَّل كمعالَجة).
  {
    const seenWO = new Set(); const unique = [];
    for (const it of eligible) {
      if (seenWO.has(it.work_order_number)) continue;
      seenWO.add(it.work_order_number); unique.push(it);
    }
    console.log(`ℹ أُزيل ${eligible.length - unique.length} تكرار من القائمة (${eligible.length} → ${unique.length})`);
    eligible.length = 0; unique.forEach(it => eligible.push(it));
  }

  // ترتيب الأولويات: الأنواع الأكثر صورًا أولًا. عدد الصور الفعلي لا يظهر إلا بعد فتح التقرير،
  // لذا نستخدم مؤشرًا من القائمة نفسها (captures_count + wo_photo_count) ونحسب متوسطه لكل نوع.
  // داخل النوع الواحد: الأحدث إنجازًا أولًا (نبدأ من اليوم ونرجع لورا).
  const scoreOf = it => (Number(it.captures_count) || 0) + (Number(it.wo_photo_count) || 0);
  const tplAgg = {};
  eligible.forEach(it => {
    const t = it.work_order_template || '?';
    const a = tplAgg[t] = tplAgg[t] || { sum: 0, n: 0 };
    a.sum += scoreOf(it); a.n++;
  });
  const tplAvg = t => tplAgg[t] ? tplAgg[t].sum / tplAgg[t].n : 0;
  const baseCmp = (x, y) => {
    const tx = x.work_order_template || '?', ty = y.work_order_template || '?';
    if (tx !== ty) return tplAvg(ty) - tplAvg(tx);
    return (y.completion_date || '').localeCompare(x.completion_date || '');
  };
  eligible.sort(baseCmp);
  // توزيع عادل على المدارس: الفحص الأول لكل مدرسة (الأفضل بالأولوية) يُسحب قبل أي فحص ثانٍ لأي مدرسة، وهكذا.
  // بدون هذا كانت المساحة كلها تذهب لعدد قليل من المدارس (كل واحدة بعدة فحوص ثقيلة).
  {
    const seenPerSchool = {};
    eligible.forEach(it => {
      const c = it.location_code || it.primary_school_name;
      const stored = (schools[c] && Object.values(schools[c].workOrders || {}).filter(d => !d.fill).length) || 0;
      it.__rank = stored + (seenPerSchool[c] = (seenPerSchool[c] || 0) + 1) - 1;
    });
    const origIdx = new Map(eligible.map((it, i) => [it, i]));
    eligible.sort((x, y) => (x.__rank - y.__rank) || (origIdx.get(x) - origIdx.get(y)));
    const nSchools = Math.max(1, Object.keys(seenPerSchool).length);
    // المدارس التي لا صور لها بعد هي التي تتقاسم المساحة المتبقية (بعد خصم ما استُهلك فعلًا)
    const newSchools = Math.max(1, Object.keys(seenPerSchool).filter(c => !(schools[c] && Object.values(schools[c].workOrders || {}).some(d => !d.fill))).length);
    const budget = Math.max(0, MAX_DOCS_BYTES * 0.88 - docsBytes);
    PER_WO_PHOTO_CAP = Math.max(5, Math.min(65, Math.floor((budget / newSchools) / AVG_PHOTO_BYTES)));
    console.log(`ℹ عدد المدارس في القائمة: ${nSchools} — الفحص الأول لكل مدرسة يُسحب أولًا، وسقف الصور لكل فحص: ${PER_WO_PHOTO_CAP} (يُحسب من المساحة المتبقية وعدد المدارس التي ما زالت بلا صور)`);
    console.log(`ℹ مدارس بلا صور بعد: ${newSchools}`);
  }
  console.log(`ℹ عدد أوامر الشغل المنجَزة الجديدة المطلوب فحصها: ${eligible.length}`);
  console.log('ℹ ترتيب أولوية الأنواع (متوسط captures لكل أمر):',
    JSON.stringify(Object.keys(tplAgg).sort((x, y) => tplAvg(y) - tplAvg(x)).map(t => `${t}: ${tplAvg(t).toFixed(1)} (${tplAgg[t].n})`)));

  // المرحلة 2: المعالجة حسب الأولوية
  let idx = 0, consecutiveSkips = 0, spaceFull = false, diskLow = false;
  while (idx < eligible.length) {
    const batch = [];
    while (idx < eligible.length && batch.length < CONCURRENCY) {
      const item = eligible[idx];
      if (docsBytes > MAX_DOCS_BYTES) {
        // المساحة ممتلئة: نحذف أقدم المخزَّن إن كان أقدم من هذا الأمر، وإلا نتخطى هذا الأمر
        // لا نحذف أبدًا آخر فحص لمدرسة (حتى تبقى لها صور)؛ نحذف من المدارس التي لها أكثر من فحص فقط.
        // الفحص الأول لمدرسة جديدة يمكنه أخذ مكان أقدم فحص إضافي؛ أما الفحوص الإضافية فلا تحذف شيئًا.
        if ((item.__rank || 0) === 0) {
          while (docsBytes > MAX_DOCS_BYTES * 0.97 && oldestStored(false, true)) { const ov = oldestStored(false, true); evictWorkOrder(ov.code, ov.wo, ov.key); }
        }
        if (docsBytes > MAX_DOCS_BYTES) {
          idx++; consecutiveSkips++; spaceFull = true;
          if (consecutiveSkips >= 150) { idx = eligible.length; console.log('ℹ المساحة ممتلئة ولا يوجد ما هو أحق بها - يتوقف السحب، ويُرفع ما تم حتى الآن'); }
          continue;
        }
      }
      consecutiveSkips = 0;
      batch.push(item); idx++;
    }
    if (!batch.length) continue;
    if (!hasEnoughDiskSpace()) {
      console.error('⚠ مساحة القرص أوشكت على النفاد - يتوقف السحب، ويُحفظ ويُرفع ما تم حتى الآن');
      diskLow = true;
      break;
    }
    await Promise.all(batch.map(async (item) => {
      try {
        await processWorkOrder(item, { maxPhotos: (item.__rank || 0) > 0 ? Math.max(PER_WO_PHOTO_CAP, 20) : PER_WO_PHOTO_CAP });
        console.log(`✔ ${item.work_order_number} [${item.work_order_template}]`);
        progressLog.push({
          name: item.primary_school_name || item.location_name || item.work_order_number,
          wo: item.work_order_number,
          time: new Date().toLocaleString('ar-EG')
        });
      } catch (err) {
        console.error(`❌ فشل ${item.work_order_number}:`, err.message);
        // نعدّ المحاولات الفاشلة: بعد 3 محاولات (في 3 تشغيلات) نتوقف عن إعادة المحاولة حتى لا يتكرر نفس الفشل للأبد
        const pv = String(processed[item.work_order_number] || '');
        const n = /^fail(\d)$/.test(pv) ? parseInt(pv.slice(4), 10) : 0;
        processed[item.work_order_number] = 'fail' + Math.min(n + 1, 3);
      }
    }));
    lastProgressAt = Date.now();
    saveJson(PROCESSED_FILE, processed);
    saveJson(SCHOOLS_FILE, schools);
    // رفع تدريجي كل 60 ثانية (وليس بعد كل دفعة) لتجنّب حدّ الطلبات في GitHub
    const now = Date.now();
    if (now - lastPushTime > 120000) {
      pushProgress();
      lastPushTime = now;
    }
    await sleep(DELAY_MS);
  }

  // المرحلة 3: لكل مدرسة بلا أي صور، نبحث عن أقرب فحص لها (الأحدث) فيه صور، حتى لو أقدم من النافذة.
  // لا تعمل إلا لو بقيت مساحة، ولا تحذف أي شيء من أجلها؛ وتُحذف هذه الفحوص تلقائيًا أولًا عند ضيق المساحة.
  try {
    if (FILL_MONTHS && !spaceFull && !diskLow) await fillMissingSchools(olderPool, scoreOf, allCodes, olderResumePage, limit);
  } catch (e) { console.error('⚠ تعذّر سدّ نقص صور المدارس:', e.message); }
  pushProgress();
}

async function fillMissingSchools(olderPool, scoreOf, allCodes, resumePage, limit) {
  // أولًا: فحص قديم (fill) لمدرسة صار لها صور داخل النافذة لم يعد له لزوم
  for (const [code, sc] of Object.entries(schools)) {
    const wos = Object.entries(sc.workOrders || {});
    if (wos.some(([, d]) => !d.fill) && wos.some(([, d]) => d.fill)) {
      wos.filter(([, d]) => d.fill).forEach(([wo]) => evictWorkOrder(code, wo));
    }
  }
  const FILL_LIMIT = MAX_DOCS_BYTES * 0.9;
  // المدارس التي ما زال ينقصها صور
  const missing = new Set([...allCodes].filter(c => !schools[c]));
  if (!missing.size) { console.log('ℹ كل المدارس لها صور — لا حاجة لسدّ النقص'); return; }
  console.log(`ℹ مدارس بلا أي صور حتى الآن: ${missing.size} — جارٍ البحث في الشهور الأقدم (حتى ${FILL_START_MONTH})`);
  const have = {};
  const addCand = it => {
    const c = it.location_code || it.primary_school_name;
    if (missing.has(c)) have[c] = (have[c] || 0) + 1;
  };
  olderPool.forEach(addCand);
  // نكمل قراءة القائمة من حيث توقفنا (الأحدث أولًا) ونتوقف بمجرد أن يصير لكل مدرسة ناقصة مرشّحان على الأقل،
  // أو عند الوصول لحد الرجوع للخلف، حتى لا نقرأ شهورًا كاملة بلا داعٍ (قراءة القائمة بطيئة)
  if (resumePage > 0) {
    let pg = resumePage, listed = 0; const t0 = Date.now();
    older: while (true) {
      const url = `${REAL_LIST_URL}?page=${pg}&limit=${limit}&order_by=assignment_month&order_dir=desc`;
      let listRes;
      try { listRes = await apiGet(url); } catch (e) { console.error('⚠ تعذّرت قراءة صفحة قديمة:', e.message); break; }
      const items = listRes.data || [];
      if (!items.length) break;
      for (const it of items) {
        if (it.assignment_month && it.assignment_month < START_MONTH) {
          if (it.assignment_month < FILL_START_MONTH) break older;
          if (it.status !== 'COMPLETED') continue;
          const c = it.location_code || it.primary_school_name;
          if (!missing.has(c)) continue;
          const pv = processed[it.work_order_number];
          if (pv && !/^fail[12]$/.test(String(pv))) continue;
          olderPool.push(it); addCand(it);
        }
      }
      listed += items.length;
      if ([...missing].every(c => (have[c] || 0) >= 2)) break;
      if (items.length < limit) break;
      if (Date.now() - t0 > 20 * 60 * 1000) { console.log('ℹ انتهت مهلة القراءة الخلفية (20 دقيقة)'); break; }
      pg++;
      await sleep(DELAY_MS);
    }
    console.log(`ℹ قُرئ ${listed} أمر قديم، ومرشّحون لـ ${Object.keys(have).length} من ${missing.size} مدرسة ناقصة`);
  }
  const byCode = {};
  const seen = new Set();
  for (const it of olderPool) {
    const code = it.location_code || it.primary_school_name;
    if (!code || schools[code] || seen.has(it.work_order_number)) continue;
    seen.add(it.work_order_number);
    (byCode[code] = byCode[code] || []).push(it);
  }
  const codes = Object.keys(byCode);
  if (!codes.length) { console.log('ℹ كل المدارس المعروفة لها صور — لا حاجة لسدّ النقص'); return; }
  console.log(`ℹ مدارس بلا صور في النافذة ولها فحوص أقدم: ${codes.length} — جارٍ البحث عن أقرب فحص فيه صور`);
  // داخل المدرسة: الأعلى مؤشرًا للصور أولًا (الأنواع الصفرية آخرًا)، ثم الأحدث
  codes.forEach(c => byCode[c].sort((a, b) => {
    const sa = scoreOf(a) > 0 ? 1 : 0, sb = scoreOf(b) > 0 ? 1 : 0;
    if (sa !== sb) return sb - sa;
    return (b.completion_date || '').localeCompare(a.completion_date || '');
  }));
  let filled = 0, tried = 0, ci = 0;
  while (ci < codes.length) {
    if (docsBytes > FILL_LIMIT) { console.log('ℹ المساحة وصلت 90% — يتوقف سدّ النقص'); break; }
    if (!hasEnoughDiskSpace()) break;
    const group = codes.slice(ci, ci + CONCURRENCY); ci += group.length;
    await Promise.all(group.map(async code => {
      for (const item of byCode[code].slice(0, 3)) {
        tried++;
        try {
          await processWorkOrder(item, { fill: true, maxPhotos: PER_WO_PHOTO_CAP });
          if (schools[code]) { filled++; console.log(`✔ [سدّ نقص] ${item.work_order_number} [${item.work_order_template}] ${(item.completion_date || '').slice(0, 10)}`); return; }
        } catch (err) {
          console.error(`❌ فشل ${item.work_order_number}:`, err.message);
        }
      }
    }));
    saveJson(PROCESSED_FILE, processed);
    saveJson(SCHOOLS_FILE, schools);
    await sleep(DELAY_MS);
  }
  console.log(`ℹ سدّ النقص: وُجدت صور لـ ${filled} مدرسة (محاولات: ${tried})`);
}

// يحذف أقدم أمر شغل مخزَّن (بياناته وصوره) لإفساح المساحة. يرجع تاريخ إنجازه، أو null إن لم يوجد شيء
function oldestStored(skipFill, multiOnly) {
  let best = null;
  for (const [code, school] of Object.entries(schools)) {
    if (multiOnly && Object.keys(school.workOrders || {}).length < 2) continue;
    for (const [wo, d] of Object.entries(school.workOrders || {})) {
      if (skipFill && d.fill) continue;
      const key = d.completion_date || '';
      if (!best || key < best.key) best = { code, wo, key };
    }
  }
  return best;
}
function evictOldest() {
  const o = oldestStored();
  if (!o) return false;
  return evictWorkOrder(o.code, o.wo, o.key);
}
function evictWorkOrder(code, woNum, key) {
  const o = { code, wo: woNum, key: key || ((schools[code] && schools[code].workOrders[woNum] && schools[code].workOrders[woNum].completion_date) || '') };
  const school = schools[o.code];
  const data = school.workOrders[o.wo];
  Object.values(data.photos_by_area || {}).forEach(list => list.forEach(p => {
    const full = path.join(DOCS_DIR, p.url);
    try {
      const sz = fs.statSync(full).size;
      fs.rmSync(full, { force: true });
      docsBytes -= sz;
      evictedRelPaths.push(path.join('docs', p.url));
      // لو كانت الصورة لم تُرفع بعد (مضافة في هذا التشغيل) نشطبها من قائمة الإضافة حتى لا يفشل git add
      const ix = newPhotoRelPaths.indexOf(p.url);
      if (ix !== -1) newPhotoRelPaths.splice(ix, 1);
    } catch (e) {}
  }));
  delete school.workOrders[o.wo];
  if (Object.keys(school.workOrders).length === 0) delete schools[o.code];
  console.log(`🧹 حُذف الأقدم لإفساح المساحة: ${o.wo} (${o.key.slice(0, 10)})`);
  return true;
}

// يحذف أي ملف صورة موجود في docs/photos وغير مرتبط بأي أمر شغل باقٍ في schools.json
// (بقايا الشهور القديمة أو تشغيلات سابقة) حتى لا يبقى شيء قديم يحتل المساحة
function removeOrphanPhotos() {
  const referenced = new Set();
  Object.values(schools).forEach(sc => Object.values(sc.workOrders || {}).forEach(d =>
    Object.values(d.photos_by_area || {}).forEach(l => l.forEach(p => referenced.add(p.url)))));
  let removed = 0;
  if (!fs.existsSync(PHOTOS_DIR)) return;
  for (const dirent of fs.readdirSync(PHOTOS_DIR, { withFileTypes: true })) {
    const full = path.join(PHOTOS_DIR, dirent.name);
    if (!dirent.isDirectory()) continue;
    for (const f of fs.readdirSync(full)) {
      const rel = `photos/${dirent.name}/${f}`;
      if (!referenced.has(rel)) {
        try { fs.rmSync(path.join(full, f), { force: true }); evictedRelPaths.push(path.join('docs', rel)); removed++; } catch (e) {}
      }
    }
    try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch (e) {}
  }
  console.log(`🧹 حُذفت ${removed} صورة قديمة غير مرتبطة بأي أمر شغل`);
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function buildStaticViewer() {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>سجل صور تفتيش المدارس</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;500;600;700;800&family=Fira+Code:wght@500;600&display=swap" rel="stylesheet">
<style>
:root{
  --bg:#eef3f7; --surface:#ffffff; --surface-2:#f7fafc; --line:#dbe7ee; --line-soft:#e6eef3;
  --fg:#0c2330; --muted:#2c5468; --faint:#6d8794;
  --accent:#0d849c; --accent-soft:#e2f3f6;
  --good:#066a52; --good-soft:#edfaf5; --warn:#c07a14; --warn-soft:#fdf6ec; --bad:#7d1f2c; --bad-soft:#fdf0f2;
  --brass:#b08a4e; --brass-soft:#f8f1e6;
  --shadow-sm:0 1px 2px rgba(8,35,48,.04);
  --shadow-md:0 1px 2px rgba(8,35,48,.04), 0 8px 24px -8px rgba(8,35,48,.10);
  --shadow-hover:0 4px 10px rgba(8,35,48,.08), 0 16px 32px -8px rgba(8,35,48,.16);
  --radius-lg:18px; --radius-md:12px; --radius-sm:8px;
  --ease:cubic-bezier(.4,0,.2,1);
  --navy:#0d2f40; --teal:#0d849c; --teal-2:#16a4bf;
  --grad-nav: linear-gradient(135deg, #0d2f40, #0d849c 70%, #16a4bf);
}
*{box-sizing:border-box}
html,body{margin:0}
body{background:
  radial-gradient(1000px 500px at 95% -8%, rgba(13,132,156,.07), transparent 50%),
  radial-gradient(800px 450px at -5% 105%, rgba(176,138,78,.06), transparent 48%),
  var(--bg);
  color:var(--fg);font-family:"IBM Plex Sans Arabic","Segoe UI",system-ui,sans-serif;font-size:15px;line-height:1.6;-webkit-font-smoothing:antialiased}
.mono{font-family:"Fira Code",ui-monospace,monospace;font-feature-settings:"tnum";direction:ltr;unicode-bidi:isolate}

.topbar{display:flex;align-items:stretch;gap:0;padding:0;background:var(--grad-nav);
  box-shadow:0 4px 18px rgba(8,35,48,.18);position:sticky;top:0;z-index:100;flex-wrap:wrap;min-height:58px}
.tb-ls{min-width:170px;display:flex;align-items:center;gap:10px;padding:0 18px;
  background:linear-gradient(135deg, rgba(13,132,156,.14), rgba(13,132,156,.04));
  border-left:1px solid rgba(13,132,156,.14)}
.tb-tbc{display:flex;align-items:center;gap:14px;padding:0 18px}
.tb-logo,.tb-tbc img{height:22px;width:auto;filter:brightness(0) invert(1) drop-shadow(0 1px 3px rgba(0,0,0,.28));opacity:.92}
.tb-divider{width:1px;align-self:center;height:22px;background:linear-gradient(180deg,transparent,rgba(255,255,255,.22) 25%,rgba(255,255,255,.22) 75%,transparent);flex-shrink:0}
.tb-title-wrap{flex:1;display:flex;align-items:center;gap:14px;padding:0 18px}
.tb-title{color:#fff;font-weight:800;font-size:16px}
.tb-sub{color:rgba(255,255,255,.65);font-size:11px;font-weight:500}
@media (max-width:640px){ .tb-ls{min-width:auto;padding:0 10px} .tb-tbc,.tb-title-wrap{padding:0 10px;gap:8px} }

header{position:sticky;top:58px;z-index:30;background:rgba(238,243,247,.88);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-bottom:1px solid var(--line)}
.head-inner{max-width:1320px;margin:0 auto;padding:18px 24px 16px}

.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.kpi{background:var(--surface);border:1px solid var(--line-soft);border-radius:var(--radius-md);padding:12px 14px;box-shadow:var(--shadow-sm);position:relative;overflow:hidden;display:flex;align-items:center;gap:11px;transition:box-shadow .2s var(--ease), transform .2s var(--ease)}
.kpi:hover{box-shadow:var(--shadow-md);transform:translateY(-1px)}
.kpi::before{content:"";position:absolute;inset-inline-start:0;top:0;bottom:0;width:4px;background:var(--kpi-color,var(--teal))}
.kpi-critical{background:linear-gradient(135deg,#7d1f2c,#a8342f 60%,#c0501f);border-color:transparent;animation:kpiCardPulse 2.4s ease-in-out infinite}
.kpi-critical::before{background:rgba(255,255,255,.55)}
.kpi-critical .kpi-icon{background:rgba(255,255,255,.18);color:#fff;animation:kpiPulse 1.8s ease-in-out infinite}
.kpi-critical .val{color:#fff}
.kpi-critical .lbl{color:rgba(255,255,255,.85)}
@keyframes kpiPulse{0%,100%{box-shadow:0 0 0 0 rgba(255,255,255,.35)}50%{box-shadow:0 0 0 6px rgba(255,255,255,0)}}
@keyframes kpiCardPulse{0%,100%{box-shadow:0 4px 14px rgba(125,31,44,.35)}50%{box-shadow:0 4px 22px rgba(125,31,44,.6)}}
.kpi-icon{width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;font-size:15px;flex-shrink:0;background:var(--kpi-color-soft,var(--accent-soft));color:var(--kpi-color,var(--teal))}
.kpi-text{min-width:0}
.kpi .val{font-size:19px;font-weight:800;line-height:1.15;letter-spacing:-.01em;color:var(--navy)}
.kpi .lbl{color:var(--muted);font-size:10.5px;margin-top:2px;font-weight:600;white-space:nowrap}

.filters{display:flex;flex-wrap:wrap;gap:9px;margin-top:14px}
.field{position:relative;display:flex;align-items:center}
.field svg{position:absolute;right:11px;width:15px;height:15px;color:var(--faint);pointer-events:none}
select,.search input{background:var(--surface);color:var(--fg);border:1.5px solid var(--line);border-radius:10px;
  padding:10px 34px 10px 13px;font-size:13.5px;font-family:inherit;appearance:none;cursor:pointer;transition:all .15s var(--ease);box-shadow:var(--shadow-sm)}
select:hover,.search input:hover{border-color:#9fb7c4}
select:focus,.search input:focus{outline:none;border-color:var(--teal);box-shadow:0 0 0 3px var(--accent-soft)}
.search{flex:1;min-width:240px}
.search input{width:100%;cursor:text}
.clear-btn{background:var(--surface);border:1.5px solid var(--line);border-radius:10px;padding:10px 16px;font-size:13px;font-weight:700;color:var(--muted);cursor:pointer;font-family:inherit}
.clear-btn:hover{border-color:var(--bad);color:var(--bad)}
.updated-note{color:var(--faint);font-size:11px;margin-top:10px}

main{max-width:1320px;margin:22px auto 60px;padding:0 24px}
.result-count{color:var(--muted);font-size:12.5px;margin-bottom:16px;font-weight:500}
.result-count .mono{color:var(--fg);font-weight:700}

.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
@keyframes cardIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
.school-card:nth-child(1){animation-delay:.02s}
.school-card:nth-child(2){animation-delay:.05s}
.school-card:nth-child(3){animation-delay:.08s}
.school-card:nth-child(4){animation-delay:.11s}
.school-card:nth-child(5){animation-delay:.14s}
.school-card:nth-child(6){animation-delay:.17s}
.school-card:nth-child(7){animation-delay:.2s}
.school-card:nth-child(8){animation-delay:.23s}
.school-card:nth-child(9){animation-delay:.26s}
.school-card:nth-child(n+10){animation-delay:.28s}
.school-card{background:var(--surface);border:1px solid var(--line-soft);border-radius:var(--radius-lg);box-shadow:var(--shadow-md);transition:box-shadow .2s var(--ease), transform .2s var(--ease), border-color .2s var(--ease);cursor:pointer;overflow:hidden;position:relative;padding:16px 18px;display:flex;flex-direction:column;gap:12px;animation:cardIn .28s var(--ease) both}
.school-card::before{content:"";position:absolute;inset-inline-start:0;top:0;bottom:0;width:4px;background:var(--card-accent,var(--grad-nav))}
.school-card.ok::before{background:linear-gradient(180deg,#04543f,#0d849c)}
.school-card.warn::before{background:linear-gradient(180deg,#8a4a12,#7d1f2c)}
.school-card.neutral::before{background:linear-gradient(180deg,#3a4f5c,#6d8794)}
.school-card:hover{box-shadow:var(--shadow-hover);transform:translateY(-3px);border-color:rgba(13,132,156,.35)}

.sc-top{display:flex;align-items:flex-start;gap:12px;margin-inline-start:4px}
.school-icon{width:42px;height:42px;border-radius:12px;color:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-weight:800;font-size:19px;box-shadow:0 3px 10px rgba(13,132,156,.30)}
.school-icon.ok{background:linear-gradient(135deg,#04543f,#0d849c)}
.school-icon.warn{background:linear-gradient(135deg,#8a4a12,#7d1f2c);box-shadow:0 3px 10px rgba(125,31,44,.30)}
.school-icon.neutral{background:linear-gradient(135deg,#3a4f5c,#6d8794);box-shadow:0 3px 10px rgba(58,79,92,.25)}
.sc-text{min-width:0;flex:1}
.school-name{font-weight:700;font-size:14.5px;letter-spacing:-.005em;line-height:1.35}
.school-code{font-size:.72rem;color:var(--faint);margin-top:3px}
.school-code .mono{color:var(--accent);font-weight:600}

.sc-loc{display:flex;align-items:center;gap:5px;font-size:.76rem;color:var(--muted);margin-inline-start:4px}
.sc-loc svg{width:13px;height:13px;color:var(--faint);flex-shrink:0}

.sc-stats{display:flex;gap:8px;flex-wrap:wrap;margin-inline-start:4px}
.stat-chip{display:flex;align-items:center;gap:5px;font-size:.71rem;font-weight:600;padding:4px 10px;border-radius:20px;background:var(--surface-2);border:1px solid var(--line-soft);color:var(--muted);transition:transform .15s var(--ease)}
.stat-chip.flag{background:var(--bad-soft);color:var(--bad);border-color:rgba(125,31,44,.2)}
.stat-chip.ok{background:var(--good-soft);color:var(--good);border-color:rgba(6,106,82,.2)}

.sc-types{display:flex;gap:6px;flex-wrap:wrap;margin-inline-start:4px}
.type-chip{font-size:.7rem;font-weight:800;padding:3px 11px;border-radius:20px;color:#fff;letter-spacing:.01em}
.type-IN{background:#0d849c}
.type-FMA_IN{background:#0d2f40}
.type-PRE_RAIN{background:#2f8f4e}
.type-OTHER{background:#6d8794}
.sc-foot{display:flex;justify-content:flex-end;align-items:center;margin-inline-start:4px;padding-top:10px;border-top:1px dashed var(--line)}
.sc-date{font-size:.72rem;color:var(--faint);font-weight:600}

.no-results{text-align:center;color:var(--muted);padding:60px 0;font-size:14px;grid-column:1/-1}

.overlay{position:fixed;inset:0;background:rgba(8,20,28,.55);display:none;align-items:flex-start;justify-content:center;padding:40px 16px;z-index:200;overflow-y:auto}
.overlay.open{display:flex;animation:overlayIn .18s var(--ease)}
@keyframes overlayIn{from{opacity:0}to{opacity:1}}
.overlay.open .modal{animation:modalIn .22s var(--ease)}
@keyframes modalIn{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:translateY(0) scale(1)}}
.modal{background:var(--surface);border-radius:var(--radius-lg);max-width:680px;width:100%;box-shadow:0 20px 60px rgba(8,35,48,.3);overflow:hidden}
.modal-head{background:var(--grad-nav);padding:20px 24px;position:relative}
.modal-head h2{color:#fff;margin:0;font-size:17px;font-weight:800}
.modal-head .sub{color:rgba(255,255,255,.7);font-size:12px;margin-top:4px}
.modal-close{position:absolute;top:16px;left:16px;background:rgba(255,255,255,.15);border:1px solid rgba(255,255,255,.3);color:#fff;width:30px;height:30px;border-radius:8px;cursor:pointer;font-size:15px;line-height:1}
.modal-body{padding:20px 24px;max-height:70vh;overflow-y:auto}
.wo-block{margin-bottom:14px;padding:14px 16px;border:1px solid var(--line-soft);border-radius:var(--radius-md);background:var(--surface-2)}
.wo-block:last-child{margin-bottom:0}
.wo-title{font-size:.8rem;color:var(--muted);margin-bottom:2px;font-weight:600}
.wo-title .mono{color:var(--fg);font-weight:700}
.wo-meta{font-size:.73rem;color:var(--faint);margin-bottom:12px}
.area-block{margin-bottom:10px;padding:13px 14px;background:var(--surface);border:1px solid var(--line-soft);border-radius:10px}
.area-block:last-child{margin-bottom:0}
.area-head{display:flex;align-items:center;gap:8px;margin-bottom:7px;flex-wrap:wrap}
.area-name{font-size:.85rem;font-weight:700}
.area-tag{font-size:.68rem;font-weight:700;padding:3px 9px;border-radius:20px;background:var(--accent-soft);border:1px solid currentColor;opacity:.95}
.area-finding{font-size:.79rem;color:var(--fg);margin-bottom:8px;background:var(--warn-soft);border:1px solid #f2dfae;padding:8px 11px;border-radius:8px;line-height:1.55}
.area-remarks{font-size:.78rem;color:var(--muted);margin-bottom:9px;white-space:pre-line;line-height:1.6}
.thumbs{display:flex;flex-wrap:wrap;gap:8px}
.thumb-wrap{width:96px}
.thumb-wrap .thumb{width:96px;height:96px}
.thumb-note{font-size:.66rem;line-height:1.35;color:var(--muted);margin-top:3px;text-align:center;word-break:break-word}
.thumb-badge{position:absolute;top:2px;left:2px;font-size:.7rem;background:rgba(0,0,0,.45);border-radius:6px;padding:0 3px}
.lightbox-caption{white-space:pre-line}
.thumb{position:relative;width:78px;height:78px;border-radius:10px;overflow:hidden;border:1px solid var(--line);cursor:pointer;background:var(--surface-2);box-shadow:var(--shadow-sm);transition:transform .18s var(--ease), box-shadow .18s var(--ease), border-color .18s var(--ease)}
.thumb:hover{box-shadow:var(--shadow-hover);transform:translateY(-3px);border-color:var(--teal)}
.thumb img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .35s var(--ease)}
.thumb:hover img{transform:scale(1.12)}

.lightbox{position:fixed;inset:0;background:rgba(0,0,0,.92);display:none;align-items:center;justify-content:center;flex-direction:column;gap:14px;padding:20px;z-index:300}
.lightbox.open{display:flex}
.lightbox.open img{animation:lbIn .18s var(--ease)}
@keyframes lbIn{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:scale(1)}}
.lightbox img{max-width:92vw;max-height:78vh;border-radius:6px}
.lightbox-caption{color:#f0efe8;text-align:center;max-width:640px;font-size:.9rem;line-height:1.5}
.lightbox-close{position:absolute;top:18px;left:18px;color:#fff;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.2);border-radius:8px;width:36px;height:36px;cursor:pointer;font-size:18px}
@media (max-width:640px){ .head-inner,main{padding-left:14px;padding-right:14px} .kpis{grid-template-columns:repeat(2,1fr)} .kpi .val{font-size:17px} }
</style>
</head>
<body>

<div class="topbar">
  <div class="tb-ls">
    <img class="tb-logo" src="https://landsterling.sa/wp-content/uploads/2024/08/LS-Logo-White-English.png" alt="Land Sterling">
  </div>
  <div class="tb-divider"></div>
  <div class="tb-tbc">
    <img src="https://tbc.sa/Portals/0/tbcnew-01.svg?ver=2019-08-07-114519-183" alt="TBC">
    <div class="tb-divider"></div>
  </div>
  <div class="tb-title-wrap">
    <div>
      <div class="tb-title">🏫 سجل صور تفتيش المدارس</div>
      <div class="tb-sub">Inspection Photo Log</div>
    </div>
  </div>
</div>

<header>
  <div class="head-inner">
    <div class="kpis" id="kpis"></div>
    <div class="filters">
      <div class="field search">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
        <input id="search" placeholder="ابحث باسم المدرسة، أو الرقم الوزاري، أو الموقع، أو الحي...">
      </div>
      <div class="field"><select id="regionFilter"><option value="">جميع المناطق</option></select></div>
      <div class="field"><select id="typeFilter"><option value="">جميع أنواع الفحص</option></select></div>
      <div class="field"><select id="ratingFilter"><option value="">جميع التقييمات</option></select></div>
      <div class="field"><select id="sortSelect">
        <option value="date_desc">الأحدث إنجازًا أولًا</option>
        <option value="date_asc">الأقدم إنجازًا أولًا</option>
        <option value="needs_attention_first">الأكثر احتياجًا للمتابعة أولًا</option>
        <option value="photos_desc">الأكثر صورًا أولًا</option>
        <option value="name_asc">الاسم (أ – ي)</option>
      </select></div>
      <button class="clear-btn" id="clearBtn" type="button">✕ مسح الفلاتر</button>
    </div>
    <div class="updated-note" id="updatedNote"></div>
  </div>
</header>

<main>
  <div class="result-count" id="resultCount"></div>
  <div class="grid" id="listRoot"><div class="no-results">جارٍ تحميل بيانات المدارس…</div></div>
</main>

<div class="overlay" id="detailOverlay">
  <div class="modal">
    <div class="modal-head">
      <button class="modal-close" id="modalClose" type="button">✕</button>
      <h2 id="mName"></h2>
      <div class="sub" id="mSub"></div>
    </div>
    <div class="modal-body" id="mBody"></div>
  </div>
</div>

<div class="lightbox" id="lightbox">
  <button class="lightbox-close" id="lightboxClose">✕</button>
  <img id="lightboxImg" src="">
  <div class="lightbox-caption" id="lightboxCaption"></div>
</div>

<script>
let schools = {};
const AREA_COLORS = ['#0d849c','#8b4fe0','#c07a14','#0b6b7e','#c23670','#3f9d33','#b08a4e'];
const areaColorMap = {};
function colorFor(areaKey){
  if(!areaColorMap[areaKey]) areaColorMap[areaKey] = AREA_COLORS[Object.keys(areaColorMap).length % AREA_COLORS.length];
  return areaColorMap[areaKey];
}

function fmtDate(iso){
  if(!iso) return '';
  try{ return new Date(iso).toLocaleDateString('ar-SA-u-nu-latn',{year:'numeric',month:'long',day:'numeric'}); }catch(e){ return String(iso).slice(0,10); }
}
function fmtNum(n){
  try{ return Number(n).toLocaleString('en-US'); }catch(e){ return String(n); }
}

// كلمات دالّة على تقييم سلبي أو إيجابي داخل نص التقييم العام (overall_rating)، لتصنيف
// حالة المدرسة تصنيفًا حقيقيًا بدل الاعتماد على مجرد وجود نص ملاحظة (فكل فحص يتضمَّن
// ملاحظات عادةً، فهذا وحده لا يميّز مدرسة عن أخرى). تشمل القائمة الكلمات العربية
// والإنجليزية معًا، لأن نظام TFMP قد يسجّل التقييم بأي من اللغتين (مثل "Poor")
const NEGATIVE_RATING_WORDS = [
  'ضعيف', 'سيئ', 'سيء', 'غير مطابق', 'مرفوض', 'يحتاج تحسين', 'غير مقبول',
  'poor', 'bad', 'unsatisfactory', 'fail', 'critical'
];
const POSITIVE_RATING_WORDS = [
  'ممتاز', 'جيد جدًا', 'جيد جدا', 'جيد', 'مطابق', 'مقبول',
  'excellent', 'very good', 'good', 'satisfactory', 'pass'
];

function ratingTone(ratingText){
  if(!ratingText) return 'neutral';
  const t = String(ratingText).toLowerCase();
  if(NEGATIVE_RATING_WORDS.some(w => t.includes(w.toLowerCase()))) return 'bad';
  if(POSITIVE_RATING_WORDS.some(w => t.includes(w.toLowerCase()))) return 'good';
  return 'neutral';
}

// أسماء المناطق والتقييمات تصل من نظام TFMP بالإنجليزية؛ هذان القاموسان للعرض
// فقط، أما الفلترة والمقارنة الداخلية فتظل تعتمد على القيمة الأصلية كما وصلت من
// النظام (site / overall_rating) حتى تبقى مطابقة تمامًا لبيانات TFMP الحقيقية
const SITE_AR = {
  ALTAIF: 'الطائف', ALULA: 'العلا', JEDDAH: 'جدة', MADINAH: 'المدينة المنورة',
  MAHD: 'المهد', MAKKAH: 'مكة المكرمة', QNFUDAH: 'القنفذة', YANBU: 'ينبع'
};
const RATING_AR = { Excellent: 'ممتاز', Good: 'جيد', Fair: 'متوسط', Poor: 'حرج' };

function siteLabel(site){
  if(!site) return site;
  return SITE_AR[String(site).toUpperCase()] || site;
}
function ratingLabel(rating){
  if(!rating) return rating;
  return RATING_AR[rating] || rating;
}

// يحسب كل الإحصاءات اللازمة لعرض مدرسة واحدة: عدد أوامر العمل، عدد الصور،
// تاريخ آخر إنجاز، كل التقييمات العامة المسجَّلة لها، وأسوأ تصنيف من بينها
// (يُستخدم في تحديد المدارس التي تحتاج متابعة فعليًا)
// أسماء أنواع الفحص كما تظهر في TFMP: نستخدم الاسم المحفوظ مع كل أمر شغل (عربي ثم إنجليزي)،
// وهذه القائمة احتياطية فقط للبيانات القديمة التي لم يُحفظ فيها اسم النوع
const TEMPLATE_FALLBACK = {
  IN: 'فحص دوري (Inspection)', FMA_IN: 'فحص المشرف الميداني (FMA Inspection)',
  PRE_RAIN: 'فحص ما قبل موسم الأمطار (Pre_Rain)', CA: 'تقييم الحالة (Condition Assessment)',
  SA: 'SA', FMMA_FS: 'قائمة فحص المشرف الميداني FMMA (FMMA Field Supervisor Checklist)',
  IR: 'مراجعة الفحص (Inspection Review)'
};
const TEMPLATE_COLORS = ['#0d849c','#0d2f40','#2f8f4e','#b08a4e','#8b4fe0','#c23670','#c07a14','#3a4f5c'];
const typeNames = {}; // رمز النوع -> الاسم المعروض (يُملأ من البيانات)
function tplKey(data){ return (data && data.template) || 'IN'; }
function tplName(data){
  var k = tplKey(data);
  var ar = data && data.template_name_ar, en = data && data.template_name_en;
  if (ar && en) return ar + ' (' + en + ')';
  return ar || en || TEMPLATE_FALLBACK[k] || k;
}
function tplLabel(data){ return tplName(data); }
function tplColor(k){
  var h = 0; for (var i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) >>> 0;
  return TEMPLATE_COLORS[h % TEMPLATE_COLORS.length];
}

function schoolStats(school){
  const orders = Object.entries(school.workOrders || {});
  let photoCount = 0, lastDate = null;
  const ratings = new Set();
  let worstTone = null; // null = لا يوجد تقييم مسجَّل بعد
  const toneRank = { bad: 2, neutral: 1, good: 0 };
  const types = {};
  orders.forEach(([wo, data])=>{
    var tk = tplKey(data); types[tk] = (types[tk] || 0) + 1; typeNames[tk] = tplName(data);
    Object.values(data.photos_by_area || {}).forEach(list=>{ photoCount += list.length; });
    if(data.completion_date && (!lastDate || data.completion_date > lastDate)) lastDate = data.completion_date;
    if(data.overall_rating){
      ratings.add(data.overall_rating);
      const tone = ratingTone(data.overall_rating);
      if(worstTone === null || toneRank[tone] > toneRank[worstTone]) worstTone = tone;
    }
  });
  return { woCount: orders.length, photoCount, lastDate, ratings, worstTone, types };
}

Promise.all([
  fetch('schools-data.json').then(r=>{
    if(!r.ok) throw new Error('تعذّر الوصول إلى ملف بيانات المدارس (HTTP ' + r.status + ')');
    return r.json();
  }),
  fetch('progress.json?t=' + Date.now()).then(r=>r.ok?r.json():[]).catch(()=>[])
]).then(([data, progress])=>{
  schools = data;
  buildFilters();
  const last = progress && progress.length ? progress[progress.length-1] : null;
  document.getElementById('updatedNote').textContent = last ? ('آخر تحديث: ' + last.time) : '';
  render();
}).catch(err=>{
  console.error('فشل تحميل بيانات المدارس:', err);
  document.getElementById('kpis').innerHTML = '';
  document.getElementById('resultCount').textContent = '';
  document.getElementById('listRoot').innerHTML =
    '<div class="no-results">تعذّر تحميل بيانات المدارس. يُرجى تحديث الصفحة، فإذا استمرت المشكلة تحقَّق من وجود ملف schools-data.json داخل مجلد docs.<br><span class="mono" style="font-size:.7rem;color:var(--faint)">' +
    String(err.message || err).replace(/</g,'&lt;') + '</span></div>';
});

function buildFilters(){
  const regions = new Set(), ratings = new Set();
  Object.values(schools).forEach(s=>{
    if(s.site) regions.add(s.site);
    schoolStats(s).ratings.forEach(r => ratings.add(r));
  });
  const regionSel = document.getElementById('regionFilter');
  [...regions].sort((a,b)=> siteLabel(a).localeCompare(siteLabel(b),'ar')).forEach(r=>{
    const o = document.createElement('option'); o.value = r; o.textContent = siteLabel(r); regionSel.appendChild(o);
  });
  const ratingSel = document.getElementById('ratingFilter');
  [...ratings].sort((a,b)=> ratingLabel(a).localeCompare(ratingLabel(b),'ar')).forEach(r=>{
    const o = document.createElement('option'); o.value = r; o.textContent = ratingLabel(r); ratingSel.appendChild(o);
  });
  const typeSel = document.getElementById('typeFilter');
  const typeKeys = new Set();
  Object.values(schools).forEach(s => Object.values(s.workOrders || {}).forEach(d => typeKeys.add(tplKey(d))));
  Object.values(schools).forEach(s => schoolStats(s));
  [...typeKeys].forEach(k => {
    const o = document.createElement('option'); o.value = k; o.textContent = typeNames[k] || TEMPLATE_FALLBACK[k] || k; typeSel.appendChild(o);
  });
  typeSel.addEventListener('change', render);
  regionSel.addEventListener('change', render);
  ratingSel.addEventListener('change', render);
  document.getElementById('sortSelect').addEventListener('change', render);
}

function filteredEntries(){
  const q = document.getElementById('search').value.trim().toLowerCase();
  const regionFilter = document.getElementById('regionFilter').value;
  const ratingFilter = document.getElementById('ratingFilter').value;
  const typeFilter = document.getElementById('typeFilter').value;

  return Object.entries(schools).filter(([code, school])=>{
    if(regionFilter && school.site !== regionFilter) return false;
    if(typeFilter && !(typeFilter in schoolStats(school).types)) return false;
    if(ratingFilter && !schoolStats(school).ratings.has(ratingFilter)) return false;
    if(q){
      const hit = (school.name||'').toLowerCase().includes(q)
        || String(code).toLowerCase().includes(q)
        || String(school.ministry_id||'').toLowerCase().includes(q)
        || String(school.site||'').toLowerCase().includes(q)
        || siteLabel(school.site).toLowerCase().includes(q)
        || String(school.neighbourhood||'').toLowerCase().includes(q);
      if(!hit) return false;
    }
    return true;
  });
}

// يرتب المدارس المعروضة حسب اختيار المستخدم من قائمة "ترتيب النتائج"
function sortEntries(entries){
  const mode = document.getElementById('sortSelect').value;
  const toneRank = { bad: 2, neutral: 1, good: 0 };
  const rankOf = tone => tone === null ? -1 : toneRank[tone];
  const withStats = entries.map(e => [e[0], e[1], schoolStats(e[1])]);

  withStats.sort((a, b) => {
    const [, schoolA, statsA] = a;
    const [, schoolB, statsB] = b;
    switch(mode){
      case 'date_asc':
        return (statsA.lastDate || '').localeCompare(statsB.lastDate || '');
      case 'needs_attention_first':
        return rankOf(statsB.worstTone) - rankOf(statsA.worstTone);
      case 'photos_desc':
        return statsB.photoCount - statsA.photoCount;
      case 'name_asc':
        return (schoolA.name || '').localeCompare(schoolB.name || '', 'ar');
      case 'date_desc':
      default:
        return (statsB.lastDate || '').localeCompare(statsA.lastDate || '');
    }
  });

  return withStats.map(([code, school]) => [code, school]);
}

function renderKpis(entries){
  let photoCount = 0, criticalCount = 0, woCount = 0;
  entries.forEach(([code, school])=>{
    const stats = schoolStats(school);
    photoCount += stats.photoCount;
    woCount += stats.woCount;
    if(stats.worstTone === 'bad') criticalCount++;
  });
  const kpis = [
    ['🏫', 'عدد المدارس', entries.length, '#0d849c', '#e2f3f6', false],
    ['📄', 'أوامر العمل', woCount, '#0d2f40', '#e5edf0', false],
    ['📷', 'عدد الصور', photoCount, '#b08a4e', '#f8f1e6', false],
    ['⚠', 'المدارس الحرجة', criticalCount, '#7d1f2c', '#fdf0f2', true]
  ];
  document.getElementById('kpis').innerHTML = kpis.map(([icon,lbl,val,color,colorSoft,critical])=>
    '<div class="kpi' + (critical && val > 0 ? ' kpi-critical' : '') + '" style="--kpi-color:' + color + ';--kpi-color-soft:' + colorSoft + '">' +
      '<div class="kpi-icon">' + icon + '</div>' +
      '<div class="kpi-text"><div class="val mono">' + fmtNum(val) + '</div><div class="lbl">' + lbl + '</div></div>' +
    '</div>'
  ).join('');
}

function render(){
  const root = document.getElementById('listRoot');
  const resultCount = document.getElementById('resultCount');
  const entries = sortEntries(filteredEntries());
  const totalSchools = Object.keys(schools).length;


  resultCount.innerHTML = 'عدد النتائج: <span class="mono">' + fmtNum(entries.length) + '</span> من إجمالي <span class="mono">' + fmtNum(totalSchools) + '</span> مدرسة';
  renderKpis(entries);

  if(entries.length === 0){
    root.innerHTML = '<div class="no-results">لا توجد مدارس مطابقة لمعايير البحث الحالية</div>';
    return;
  }

  root.innerHTML = entries.map(([code, school])=>{
    const stats = schoolStats(school);
    const locLine = [siteLabel(school.site), school.neighbourhood].filter(Boolean).join(' — ') || 'الموقع غير محدَّد';

    // شارة التقييم: تعرض آخر تقييم عام حقيقي مسجَّل للمدرسة (إن وُجد)، ملوَّنة
    // حسب دلالته، بدل الاعتماد على مجرد وجود نص ملاحظة (فذلك متوقَّع في كل فحص)
    const latestRating = [...stats.ratings].pop();
    let ratingChip;
    if(latestRating){
      const cls = stats.worstTone === 'bad' ? 'flag' : (stats.worstTone === 'good' ? 'ok' : '');
      ratingChip = '<span class="stat-chip ' + cls + '">🏷 التقييم: ' + ratingLabel(latestRating) + '</span>';
    } else {
      ratingChip = '<span class="stat-chip">🏷 لم يُسجَّل تقييم بعد</span>';
    }

    // أيقونة الحالة: مؤشر بصري سريع مبني على أسوأ تقييم عام حقيقي للمدرسة،
    // بدلًا من عرض حرفين من اسم المدرسة (مكرَّر مع الاسم المكتوب بجانبه أصلًا)
    const statusIcon = stats.worstTone === 'bad' ? '⚠' : (stats.worstTone === 'good' ? '✓' : '🏫');
    const statusClass = stats.worstTone === 'bad' ? 'warn' : (stats.worstTone === 'good' ? 'ok' : 'neutral');
    return (
      '<div class="school-card ' + statusClass + '" data-code="' + code.replace(/"/g,'&quot;') + '">' +
        '<div class="sc-types">' + Object.entries(stats.types).map(function(e){
          return '<span class="type-chip" style="background:' + tplColor(e[0]) + '">' + (typeNames[e[0]] || TEMPLATE_FALLBACK[e[0]] || e[0]) + (e[1] > 1 ? ' × ' + e[1] : '') + '</span>';
        }).join('') + '</div>' +
        '<div class="sc-top">' +
          '<div class="school-icon ' + statusClass + '">' + statusIcon + '</div>' +
          '<div class="sc-text">' +
            '<div class="school-name">' + (school.name || 'بلا اسم') + '</div>' +
            '<div class="school-code">الرقم الوزاري: <span class="mono">' + (school.ministry_id || '—') + '</span></div>' +
          '</div>' +
        '</div>' +
        '<div class="sc-loc">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21s7-6.5 7-12a7 7 0 10-14 0c0 5.5 7 12 7 12z"/><circle cx="12" cy="9" r="2.5"/></svg>' +
          locLine +
        '</div>' +
        '<div class="sc-stats">' +
          '<span class="stat-chip">📄 <span class="mono">' + fmtNum(stats.woCount) + '</span> أمر عمل</span>' +
          '<span class="stat-chip">📷 <span class="mono">' + fmtNum(stats.photoCount) + '</span> صورة</span>' +
          ratingChip +
        '</div>' +
        '<div class="sc-foot">' +
          '<span class="sc-date mono">' + (stats.lastDate ? fmtDate(stats.lastDate) : '—') + '</span>' +
        '</div>' +
      '</div>'
    );
  }).join('');

  root.querySelectorAll('.school-card').forEach(card=>{
    card.addEventListener('click', ()=> openModal(card.dataset.code));
  });
}

function openModal(code){
  const school = schools[code];
  if(!school) return;
  document.getElementById('mName').textContent = school.name || 'بلا اسم';
  document.getElementById('mSub').textContent =
    [siteLabel(school.site), school.neighbourhood].filter(Boolean).join(' — ') +
    (school.ministry_id ? ' · الرقم الوزاري ' + school.ministry_id : '') +
    ' · رمز الموقع ' + code;

  const body = document.getElementById('mBody');
  const orders = Object.entries(school.workOrders || {});
  if(orders.length === 0){
    body.innerHTML = '<div style="text-align:center;color:var(--muted);padding:30px 0">لا توجد بيانات تفصيلية لهذه المدرسة بعد</div>';
  } else {
    body.innerHTML = orders.map(([wo, data])=>{
      const metaParts = [];
      if (data.inspector_fullname) metaParts.push('المفتش: ' + data.inspector_fullname);
      if (data.completion_date) metaParts.push('تاريخ الإنجاز: ' + fmtDate(data.completion_date));
      if (data.overall_rating) metaParts.push('التقييم العام: ' + ratingLabel(data.overall_rating));

      const areasHtml = Object.entries(data.photos_by_area || {}).map(([area, photos])=>{
        const info = (data.sections && data.sections[area]) || (data.findingsMap && data.findingsMap[area]) || {};
        const areaLabel = info.name_ar || info.name_en || info.en || area;
        const color = colorFor(area);
        const findingText = info.finding_ar || info.findings || info.finding;
        return (
          '<div class="area-block">' +
            '<div class="area-head">' +
              '<span class="area-name">' + areaLabel + '</span>' +
              '<span class="area-tag" style="color:' + color + '">' + fmtNum(photos.length) + ' صورة</span>' +
            '</div>' +
            (findingText ? '<div class="area-finding">📝 ' + findingText + '</div>' : '') +
            (info.overall_remarks ? '<div class="area-remarks">' + info.overall_remarks + '</div>' : '') +
            '<div class="thumbs">' +
              photos.map(p =>
                '<div class="thumb-wrap"><div class="thumb" data-src="' + p.url + '" data-caption="' +
                (areaLabel + (findingText ? ' — ' + findingText : '') + (p.captured_at ? ' — ' + fmtDate(p.captured_at) : '')).replace(/"/g,'&quot;') + '" data-comment="' +
                (p.comment || '').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;') +
                '"><img loading="lazy" src="' + p.url + '">' + (p.comment ? '<span class="thumb-badge">💬</span>' : '') + '</div>' +
                (p.comment ? '<div class="thumb-note">' + p.comment.replace(/&/g,'&amp;').replace(/</g,'&lt;') + '</div>' : '') + '</div>'
              ).join('') +
            '</div>' +
          '</div>'
        );
      }).join('');

      return (
        '<div class="wo-block">' +
          '<div class="wo-title"><span class="type-chip" style="background:' + tplColor(tplKey(data)) + '">' + tplLabel(data) + '</span> أمر العمل: <span class="mono">' + wo + '</span>' + (data.assignment_month ? ' — ' + data.assignment_month : '') + '</div>' +
          '<div class="wo-meta">' + metaParts.join(' — ') + '</div>' +
          areasHtml +
        '</div>'
      );
    }).join('');
  }

  document.getElementById('detailOverlay').classList.add('open');

  body.querySelectorAll('.thumb').forEach(t=>{
    t.addEventListener('click', ()=>{
      document.getElementById('lightboxImg').src = t.dataset.src;
      document.getElementById('lightboxCaption').textContent = t.dataset.caption + (t.dataset.comment ? '\\n💬 ' + t.dataset.comment : '');
      document.getElementById('lightbox').classList.add('open');
    });
  });
}

document.getElementById('modalClose').addEventListener('click', ()=> document.getElementById('detailOverlay').classList.remove('open'));
document.getElementById('detailOverlay').addEventListener('click', e=>{
  if(e.target.id === 'detailOverlay') e.currentTarget.classList.remove('open');
});
document.getElementById('lightbox').addEventListener('click', e=>{
  if(e.target.id === 'lightbox' || e.target.id === 'lightboxClose') document.getElementById('lightbox').classList.remove('open');
});
document.addEventListener('keydown', e=>{
  if(e.key !== 'Escape') return;
  const lb = document.getElementById('lightbox');
  const md = document.getElementById('detailOverlay');
  if(lb.classList.contains('open')) lb.classList.remove('open');
  else if(md.classList.contains('open')) md.classList.remove('open');
});

document.getElementById('search').addEventListener('input', render);
document.getElementById('clearBtn').addEventListener('click', ()=>{
  document.getElementById('search').value = '';
  document.getElementById('regionFilter').value = '';
  document.getElementById('ratingFilter').value = '';
  document.getElementById('typeFilter').value = '';
  document.getElementById('sortSelect').value = 'date_desc';
  render();
});
</script>
</body>
</html>`;
}

function buildDocs() {
  // ⚠️ مهم جدًا: لا يُحذف مجلد docs بالكامل هنا — يجب أن تبقى فيه صور المدارس
  // التي تم رفعها في التشغيلات السابقة.
  // ملحوظة: أصبحت الصور تُحفظ مباشرة داخل docs/photos منذ لحظة التنزيل (في downloadFile)
  // لذا لم نعد بحاجة لنسخها مرة أخرى هنا كما كان سابقًا — وهو ما كان يضاعف مساحة القرص المستخدمة دون داعٍ
  fs.mkdirSync(DOCS_DIR, { recursive: true });
  fs.writeFileSync(path.join(DOCS_DIR, 'schools-data.json'), JSON.stringify(schools));
  fs.writeFileSync(path.join(DOCS_DIR, 'index.html'), buildStaticViewer());
  // تحتاج GitHub Pages إلى هذا الملف حتى تعرض المجلد الذي يحمل اسمًا مثل مجلد الصور دون مشكلات
  fs.writeFileSync(path.join(DOCS_DIR, '.nojekyll'), '');
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(progressLog, null, 2));
  writeProgressPage();
}

async function main() {
  try {
    execSync('git config user.name "tfmp-bot"', { cwd: __dirname });
    execSync('git config user.email "actions@github.com"', { cwd: __dirname });
  } catch (e) {}

  try {
    await detectImageFormat();
    console.log(`ℹ صيغة حفظ الصور: ${IMG_FORMAT.toUpperCase()}`);
    console.log('↻ جارٍ تسجيل الدخول تلقائيًا...');
    await loginAndGetToken();
    // حذف كل ما هو أقدم من بداية النافذة (النافذة تتحرك مع الشهور)
    let o;
    while ((o = oldestStored(true)) && o.key && o.key.slice(0, 10) < START_DATE) evictWorkOrder(o.code, o.wo, o.key);
    // لو المساحة متجاوزة الحد أصلًا (مثلًا بعد تشغيل سابق ضخم)، نحذف الأقدم حتى نعود تحت الحد،
    // حتى لا يفشل نشر GitHub Pages
    removeOrphanPhotos();
    docsBytes = dirSizeBytes(DOCS_DIR);
    while (docsBytes > MAX_DOCS_BYTES * 0.97) { const ov = oldestStored(false, true) || oldestStored(); if (!ov) break; evictWorkOrder(ov.code, ov.wo, ov.key); }
    console.log(`↻ حجم docs الحالي: ${(docsBytes/1048576).toFixed(0)} MB — السحب من شهر ${START_MONTH}`);
    console.log('↻ جارٍ سحب أي أمر شغل جديد...');
    lastProgressAt = Date.now();
    const wd = setInterval(() => {
      if (Date.now() - lastProgressAt > WATCHDOG_IDLE_MS) {
        console.error('⚠ لا تقدم منذ 12 دقيقة (على الأرجح تعليق في الشبكة) — يُحفظ ما تم ويُنهى التشغيل؛ التشغيل القادم يكمل');
        try { saveJson(PROCESSED_FILE, processed); saveJson(SCHOOLS_FILE, schools); buildDocs(); } catch (e) {}
        process.exit(0);
      }
    }, 30000);
    wd.unref();
    await runSync('current');
  } catch (err) {
    // إذا حدثت مشكلة كبيرة أوقفت السحب بالكامل، لا يتوقف البرنامج بشكل مفاجئ —
    // بل يُبنى الموقع بأي بيانات تم سحبها حتى الآن، حتى لا يضيع العمل المُنجز
    console.error('⚠ توقف السحب بسبب مشكلة:', err.message);
    console.error('↻ سيُبنى الموقع بأي بيانات تم سحبها حتى الآن');
  }

  console.log('↻ جارٍ بناء الموقع...');
  buildDocs();
  console.log('📊 ملخص هذا التشغيل — أوامر شغل فيها صور:', JSON.stringify(photoStats.withPhotos),
              '| بلا صور:', JSON.stringify(photoStats.noPhotos),
              '| وُجدت صورها بالبحث العميق:', JSON.stringify(photoStats.deepScan));
  console.log(`📦 حجم docs التقريبي: ${(docsBytes / 1048576).toFixed(0)} MB من أصل ${(MAX_DOCS_BYTES / 1048576).toFixed(0)} MB`);
  console.log('✔ اكتمل العمل. عدد المدارس:', Object.keys(schools).length);
}

main();
