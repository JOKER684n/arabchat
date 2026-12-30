// مشرف العمليات: التطبيق أولًا ودائمًا، والبوت في عملية مستقلة تحته.
//
// البوت ما بيبدأش غير لما يكون فيه songbot/env.json جوه فولدر البيانات
// (بيتكتب من راوت المالك /api/songbot/config)، أو لو فيه start.flag.
// لو البوت وقع، بيتعاد تشغيله لوحده — والتطبيق ما بيتأثرش بأي حال.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const BOT_DIR = path.join(__dirname, 'songbot');
const BOT_DATA = path.join(DATA_DIR, 'songbot');
const LOG = path.join(BOT_DATA, 'bot.log');
const ENV_FILE = path.join(BOT_DATA, 'env.json');
// نسخة احتياطية داخل الصورة: نفس الملفين من غير أي أسرار، عشان البوت يبدأ
// حتى لو الفوليوم لسه مفيهوش env.json.
const ENV_FILE_IMAGE = path.join(BOT_DIR, 'env.json');
const FLAG = path.join(BOT_DATA, 'start.flag');

try {
  fs.mkdirSync(path.join(BOT_DATA, 'session'), { recursive: true });
} catch (e) {
  console.error('[supervise] مش قادر أعمل فولدر البوت:', e && e.message);
}

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}\n`;
  process.stdout.write(text);
  try {
    fs.appendFileSync(LOG, text);
    const st = fs.statSync(LOG);
    if (st.size > 400 * 1024) {
      const keep = fs.readFileSync(LOG, 'utf8').slice(-200 * 1024);
      fs.writeFileSync(LOG, keep);
    }
  } catch (_) {}
}

// ---- كود البوت اللي بيتشغل فعلاً ----
// البوت بيشتغل من نسخة الصورة (BOT_DIR = /app/songbot) ودي اللي بتتحدّث مع كل deploy.
// لو فيه نسخة كود قديمة على الفوليوم (/app/data/songbot) من تصميم قديم، بنستبدل
// كودها بكود الصورة لما الـBUILD يختلف — من غير ما نلمس الجلسة ولا الكوكيز
// ولا اللوج ولا قاعدة البيانات. كده مستحيل حد يشغّل كود قديم بالغلط.
const IMAGE_BUILD = (function () {
  try { return fs.readFileSync(path.join(BOT_DIR, 'BUILD'), 'utf8').trim(); } catch (_) { return ''; }
})();
const BUILD_STAMP = path.join(BOT_DATA, 'BUILD.image');
const KEEP_ON_VOLUME = new Set([
  'session', 'SubBot', 'cookies.txt', 'bot.log', 'env.json', 'start.flag',
  'database.json', 'node_modules', 'tmp', 'BUILD.image',
]);

function syncVolumeCopy() {
  try {
    if (!fs.existsSync(path.join(BOT_DATA, 'index.js'))) return; // مفيش نسخة كود على الفوليوم
    let stamp = '';
    try { stamp = fs.readFileSync(BUILD_STAMP, 'utf8').trim(); } catch (_) {}
    if (stamp && stamp === IMAGE_BUILD) return; // نفس البناء
    let copied = 0;
    for (const name of fs.readdirSync(BOT_DIR)) {
      if (KEEP_ON_VOLUME.has(name)) continue;
      try {
        fs.cpSync(path.join(BOT_DIR, name), path.join(BOT_DATA, name), { recursive: true, force: true });
        copied++;
      } catch (_) {}
    }
    try { fs.writeFileSync(BUILD_STAMP, IMAGE_BUILD + '\n'); } catch (_) {}
    log(`[supervise] حدّثت نسخة الفوليوم من كود الصورة (${copied} عنصر)`);
  } catch (e) {
    log(`[supervise] مش قادر أحدّث نسخة الفوليوم: ${e && e.message}`);
  }
}

function activeEnvFile() {
  // الفوليوم أولًا (إعدادات وقت التشغيل)، وبعده نسخة الصورة.
  try { if (fs.existsSync(ENV_FILE)) return ENV_FILE; } catch (_) {}
  try { if (fs.existsSync(ENV_FILE_IMAGE)) return ENV_FILE_IMAGE; } catch (_) {}
  return '';
}

function botEnv() {
  const env = Object.assign({}, process.env, {
    SESSION_DIR: path.join(BOT_DATA, 'session'),
    SUBBOT_SESSION_DIR: path.join(BOT_DATA, 'SubBot'),
    DB_PATH: path.join(BOT_DATA, 'database.json'),
    NODE_OPTIONS: '--max-old-space-size=320',
    TZ: process.env.TZ || 'Africa/Cairo',
  });
  try {
    const file = activeEnvFile();
    if (file) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const k of ['PAIR_PHONE', 'OWNER_NUMBER']) {
        if (j && j[k]) env[k] = String(j[k]);
      }
    }
  } catch (_) {}
  return env;
}

function configured() {
  // يا إما الإعدادات مكتوبة في ملف (من راوت المالك)، يا إما متغيرات بيئة
  // متظبطة على الخدمة، يا إما فيه جلسة متواصلة أصلاً على الفوليوم.
  if (process.env.PAIR_PHONE) return true;
  if (activeEnvFile() || fs.existsSync(FLAG)) return true;
  try {
    return fs.existsSync(path.join(BOT_DATA, 'session', 'creds.json'));
  } catch (_) {
    return false;
  }
}

let bot = null;
let tries = 0;
let stopping = false;

function startBot() {
  if (bot || stopping) return;
  if (!fs.existsSync(path.join(BOT_DIR, 'index.js'))) {
    log('[supervise] مفيش songbot/index.js — مفيش تشغيل');
    return;
  }
  log('[supervise] تشغيل البوت');
  try {
    bot = spawn(process.execPath, [path.join(BOT_DIR, 'index.js')], {
      cwd: BOT_DIR,
      env: botEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pipe = (chunk) => {
      const text = chunk.toString();
      process.stdout.write(text);
      try { fs.appendFileSync(LOG, text); } catch (_) {}
    };
    bot.stdout.on('data', pipe);
    bot.stderr.on('data', pipe);
    bot.on('error', (e) => log(`[supervise] خطأ في تشغيل البوت: ${e && e.message}`));
    bot.on('exit', (code, sig) => {
      bot = null;
      log(`[supervise] البوت وقف (${code == null ? sig : code})`);
      if (stopping) return;
      // تباعد طويل: لو الكود نفسه بيكراش، مفيش فايدة من محاولة كل ٤ ثواني —
      // كانت بتاكل CPU على الفاضي. بنجرّب ٥ مرات بس بتباعد متزايد، وبعدها
      // البوت يستنى deploy جديد أو start.flag جديد.
      const waits = [5000, 15000, 60000, 300000, 900000];
      if (tries >= waits.length) {
        log('[supervise] البوت كراش ٥ مرات — وقفت المحاولات لحد deploy جديد');
        return;
      }
      const wait = waits[tries++];
      log(`[supervise] إعادة تشغيل بعد ${Math.round(wait / 1000)} ثانية (محاولة ${tries}/${waits.length})`);
      setTimeout(startBot, wait);
    });
    // أول ٩٠ ثانية من غير كراش = المشكلة مش مستمرة، نصّفر العدّاد.
    setTimeout(() => { tries = 0; }, 90000);
  } catch (e) {
    log(`[supervise] مش قادر أشغّل البوت: ${e && e.message}`);
  }
}

// كود الربط بيتكتب في session/pairing.txt — بنطلعه في اللوج (stdout + bot.log)
// عشان صاحب البوت يشوفه من غير داشبورد. مش بنحطه في راوت عام: أي حد يشوفه
// يقدر يربط جهاز على الرقم.
const PAIRING_FILE = path.join(BOT_DATA, 'session', 'pairing.txt');
let lastPairing = '';
function watchPairing() {
  try {
    const text = fs.readFileSync(PAIRING_FILE, 'utf8').trim();
    if (!text || text === lastPairing) return;
    lastPairing = text;
    const parts = text.split('\n');
    if (String(parts[0]).indexOf('PAIRED') === 0) log('[supervise] الجلسة متواصلة (PAIRED)');
    else log(`[PAIRING-CODE] ${parts[0]} · الرقم ${parts[1] || ''}`);
  } catch (_) {}
}

// التطبيق: العملية الأساسية. لو وقع، الكونتينر كله يقع وRailway يعيد التشغيل.
const app = spawn(process.execPath, ['server.js'], { cwd: __dirname, stdio: 'inherit' });
app.on('exit', (code) => {
  log(`[supervise] التطبيق وقف (${code}) — بنقفل`);
  stopping = true;
  if (bot) { try { bot.kill('SIGTERM'); } catch (_) {} }
  process.exit(code == null ? 1 : code);
});

log(`[supervise] كود البوت من الصورة: ${BOT_DIR} · BUILD: ${IMAGE_BUILD || 'مش معروف'}`);
log(`[supervise] إعدادات البوت من: ${activeEnvFile() || 'مفيش'}`);
syncVolumeCopy();
watchPairing();
setInterval(watchPairing, 5000);
if (configured()) startBot();
setInterval(() => { if (!bot && configured()) startBot(); }, 5000);

process.on('SIGTERM', () => {
  stopping = true;
  if (bot) { try { bot.kill('SIGTERM'); } catch (_) {} }
  try { app.kill('SIGTERM'); } catch (_) {}
  setTimeout(() => process.exit(0), 3000);
});
