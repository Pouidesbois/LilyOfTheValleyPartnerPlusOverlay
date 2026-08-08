// Stress test: hits /api/goal/:channel in parallel bursts to observe
// behavior under load.
//
// Usage:
//   node --env-file=.env stress-test.js channel1 channel2 [channel3 ...]
//
// Env vars:
//   CONCURRENT   copies of each channel request per tick (default 1 = no burst)
//   INTERVAL_MS  cooldown between ticks in ms (default 30000 = 30s)
//   DURATION_MS  total run time in ms (default 600000 = 10 min)
//
// Each tick fires CONCURRENT × channels requests in parallel, then waits
// INTERVAL_MS before the next tick.

const INTERVAL_MS = parseInt(process.env.INTERVAL_MS || '30000', 10);   // 30s cooldown
const DURATION_MS = parseInt(process.env.DURATION_MS || '600000', 10);  // run for 10 min
const CONCURRENT = parseInt(process.env.CONCURRENT || '1', 10);         // no burst by default
const SERVER = process.env.SERVER_URL || 'http://127.0.0.1:3000';
const TOKEN = process.env.API_TOKEN || '';

const channels = process.argv.slice(2);
if (channels.length === 0) {
  console.log('Usage: node --env-file=.env stress-test.js channel1 channel2 [channel3 ...]');
  process.exit(1);
}

function getUrl(channel) {
  const qs = TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : '';
  return `${SERVER}/api/goal/${channel}${qs}`;
}

async function request(channel, tag) {
  const start = Date.now();
  const url = getUrl(channel);
  try {
    const res = await fetch(url);
    const ms = Date.now() - start;
    const data = await res.json().catch(() => ({}));
    const src = data.source || '?';
    const cached = data.cached ? ' (CACHED FALLBACK)' : '';
    const goal = data.current !== undefined ? `${data.current}/${data.total} ${data.percentage}%` : 'no-goal';
    const status = res.ok ? '✅' : `❌ ${res.status}`;
    console.log(`[${new Date().toISOString()}] ${channel.padEnd(12)} #${String(tag).padEnd(2)} ${status} ${String(ms).padStart(6)}ms  src=${src.padEnd(8)}${cached}  ${goal}`);
  } catch (e) {
    const ms = Date.now() - start;
    console.log(`[${new Date().toISOString()}] ${channel.padEnd(12)} #${String(tag).padEnd(2)} 💥 ${String(ms).padStart(6)}ms  ${e.message}`);
  }
}

const startTime = Date.now();
let tick = 0;

async function runTick() {
  tick++;
  const elapsed = Math.round((Date.now() - startTime) / 1000);
  console.log(`=== tick ${tick} (${elapsed}s) | ${channels.length} channels × ${CONCURRENT} = ${channels.length * CONCURRENT} parallel requests ===`);

  // All requests fire in parallel - no awaiting between them
  const jobs = [];
  for (const channel of channels) {
    for (let i = 1; i <= CONCURRENT; i++) {
      jobs.push(request(channel, i));
    }
  }
  await Promise.all(jobs);
}

(async () => {
  console.log(`🧪 Stress test (parallel ticks)`);
  console.log(`   Channels  : ${channels.join(', ')}`);
  console.log(`   Concurrency: ${CONCURRENT} request(s) per channel per tick`);
  console.log(`   Cooldown  : ${INTERVAL_MS}ms between ticks`);
  console.log(`   Duration  : ${DURATION_MS}ms`);
  console.log(`   Server    : ${SERVER} | token: ${TOKEN ? 'yes' : 'NO (will fail)'}`);
  console.log('');

  while (Date.now() - startTime < DURATION_MS) {
    await runTick();
    if (INTERVAL_MS > 0 && Date.now() - startTime < DURATION_MS) {
      await new Promise(r => setTimeout(r, INTERVAL_MS));
    }
  }

  console.log(`\n🏁 Done after ${tick} ticks. Check server logs for SCRAPE METRICS.`);
  process.exit(0);
})();
