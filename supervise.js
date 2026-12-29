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

function botEnv() {
  const env = Object.assign({}, process.env, {
    SESSION_DIR: path.join(BOT_DATA, 'session'),
    SUBBOT_SESSION_DIR: path.join(BOT_DATA, 'SubBot'),
    DB_PATH: path.join(BOT_DATA, 'database.json'),
    NODE_OPTIONS: '--max-old-space-size=320',
    TZ: process.env.TZ || 'Africa/Cairo',
  });
  try {
    const j = JSON.parse(fs.readFileSync(ENV_FILE, 'utf8'));
    for (const k of ['PAIR_PHONE', 'OWNER_NUMBER']) {
      if (j && j[k]) env[k] = String(j[k]);
    }
  } catch (_) {}
  return env;
}

function configured() {
  // يا إما الإعدادات مكتوبة في ملف (من راوت المالك)، يا إما متغيرات بيئة
  // متظبطة على الخدمة، يا إما فيه جلسة متواصلة أصلاً على الفوليوم.
  if (process.env.PAIR_PHONE) return true;
  if (fs.existsSync(ENV_FILE) || fs.existsSync(FLAG)) return true;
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

// التطبيق: العملية الأساسية. لو وقع، الكونتينر كله يقع وRailway يعيد التشغيل.
const app = spawn(process.execPath, ['server.js'], { cwd: __dirname, stdio: 'inherit' });
app.on('exit', (code) => {
  log(`[supervise] التطبيق وقف (${code}) — بنقفل`);
  stopping = true;
  if (bot) { try { bot.kill('SIGTERM'); } catch (_) {} }
  process.exit(code == null ? 1 : code);
});

if (configured()) startBot();
setInterval(() => { if (!bot && configured()) startBot(); }, 5000);

process.on('SIGTERM', () => {
  stopping = true;
  if (bot) { try { bot.kill('SIGTERM'); } catch (_) {} }
  try { app.kill('SIGTERM'); } catch (_) {}
  setTimeout(() => process.exit(0), 3000);
});
