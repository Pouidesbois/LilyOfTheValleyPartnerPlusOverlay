const express = require('express');
const puppeteer = require('puppeteer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';

// ============================================
// SECURITY: Token Configuration
// ============================================
const API_TOKEN = process.env.API_TOKEN || 'your-secret-token-here-change-me';

console.log('🔐 Security enabled. API Token:', API_TOKEN);

// Middleware to verify token
const verifyToken = (req, res, next) => {
  const token = req.query.token || req.headers['x-api-token'];
  
  if (!token) {
    return res.status(401).json({ 
      error: 'Unauthorized',
      message: 'Missing API token. Add ?token=YOUR_TOKEN to the URL'
    });
  }
  
  if (token !== API_TOKEN) {
    return res.status(403).json({ 
      error: 'Forbidden',
      message: 'Invalid API token'
    });
  }
  
  next();
};

// CORS configuration
app.use(cors());
app.use(express.static(__dirname));

// Serve simple overlay
app.get('/overlay-simple.html', (req, res) => {
  const overlayPath = path.join(__dirname, 'overlay-simple.html');
  if (fs.existsSync(overlayPath)) {
    res.sendFile(overlayPath);
  } else {
    res.status(404).json({ error: 'overlay-simple.html not found' });
  }
});

// ============================================
// POSTGRES STORAGE (Railway provides DATABASE_URL)
// ============================================
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://localhost:5432/twitch_goals';
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || '300000', 10); // default 5 minutes

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL.includes('railway') || DATABASE_URL.includes('localhost')
    ? undefined
    : { rejectUnauthorized: false }
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS channel_goals (
      channel      TEXT PRIMARY KEY,
      current_goal INTEGER NOT NULL,
      max_goal     INTEGER NOT NULL,
      percentage   INTEGER NOT NULL,
      last_updated TIMESTAMPTZ NOT NULL
    )
  `);
  console.log('✅ Postgres ready (channel_goals table ensured)');
}

async function getGoalFromDb(channelName) {
  const { rows } = await pool.query(
    'SELECT current_goal, max_goal, percentage, last_updated FROM channel_goals WHERE channel = $1',
    [channelName]
  );
  return rows[0] || null;
}

async function upsertGoal(channelName, data) {
  await pool.query(
    `INSERT INTO channel_goals (channel, current_goal, max_goal, percentage, last_updated)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (channel) DO UPDATE SET
       current_goal = EXCLUDED.current_goal,
       max_goal     = EXCLUDED.max_goal,
       percentage   = EXCLUDED.percentage,
       last_updated = EXCLUDED.last_updated`,
    [channelName, data.current, data.total, data.percentage, new Date(data.lastUpdated)]
  );
}

// Ensures a placeholder row exists for the channel (0 / 0, never scraped).
// Used so every requested channel always has an entry, even before the
// first successful scrape.
async function ensureGoalRow(channelName) {
  await pool.query(
    `INSERT INTO channel_goals (channel, current_goal, max_goal, percentage, last_updated)
     VALUES ($1, 0, 0, 0, $2)
     ON CONFLICT (channel) DO NOTHING`,
    [channelName, new Date(0).toISOString()]
  );
}

function isFresh(lastUpdated) {
  if (!lastUpdated) return false;
  return (Date.now() - new Date(lastUpdated).getTime()) < CACHE_TTL_MS;
}

// ============================================
// FRESH BROWSER PER REQUEST (no shared instance)
// ============================================

async function launchBrowser() {
  return puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--autoplay-policy=document-user-activation-required',
      '--disable-features=UseOzonePlatform'
    ]
  });
}

// Resource types that we never need for scraping the goal text.
// Blocking them dramatically reduces RAM/CPU.
// NOTE: 'stylesheet' must NOT be blocked - innerText only reflects
// rendered text, so without CSS the panel content may not appear.
const BLOCKED_RESOURCE_TYPES = new Set([
  'image',      // thumbnails, profile pics, emotes
  'font',
  'texttrack'
]);

// HLS video segments arrive as fetch/xhr requests, so resource-type
// blocking alone can't stop the stream feed. Match them by URL instead.
const STREAM_URL_PATTERN = /\.m3u8(?:$|\?)|\.ts(?:$|\?)|video-weaver|ttvnw\.net\/.*segment|googlevideo\.com/i;
async function configurePage(page) {
  await page.setViewport({ width: 1280, height: 1024 });
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (BLOCKED_RESOURCE_TYPES.has(req.resourceType()) || STREAM_URL_PATTERN.test(req.url())) {
      req.abort();
    } else {
      req.continue();
    }
  });
}

// ============================================
// METRICS - memory & timing tracking
// ============================================
const metrics = {
  scrapes: { total: 0, success: 0, failed: 0, goalFound: 0 },
  timings: { lastMs: 0, totalMs: 0, minMs: null, maxMs: 0 },
  memory: { lastNodeRssMB: 0, lastChromeRssMB: 0, peakChromeRssMB: 0, peakNodeRssMB: 0 }
};

// Sums the working-set (physical RAM) of the Chromium process tree that
// hangs off the given root PID - i.e. ONLY the browser Puppeteer launched,
// not every chrome.exe on the machine.
// Works on Windows (powershell) and Linux (ps, for Railway).
function getProcessTreeRssMB(rootPid) {
  try {
    if (process.platform === 'win32') {
      const out = execSync(
        'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress"',
        { encoding: 'utf8', windowsHide: true }
      ).trim();
      const procs = JSON.parse(out);
      const byPid = new Map();
      for (const p of procs) byPid.set(p.ProcessId, { ppid: p.ParentProcessId, rss: p.WorkingSetSize });

      // Walk the tree upward to find the true top ancestor, then sum all
      // descendants reachable from rootPid (skipping unrelated chrome.exe).
      let total = 0;
      const stack = [rootPid];
      const visited = new Set();
      while (stack.length > 0) {
        const pid = stack.pop();
        if (visited.has(pid)) continue;
        visited.add(pid);
        const proc = byPid.get(pid);
        if (proc) {
          total += proc.rss;
          // Push children (any process whose parent is this pid)
          for (const [childPid, child] of byPid) {
            if (child.ppid === pid) stack.push(childPid);
          }
        }
      }
      return Math.round(total / 1024 / 1024);
    }
    const out = execSync('ps -eo pid,ppid,rss --no-headers', { encoding: 'utf8' });
    const byPid = new Map();
    for (const line of out.split('\n')) {
      const [pid, ppid, rss] = line.trim().split(/\s+/).map(Number);
      if (pid) byPid.set(pid, { ppid, rss });
    }
    let totalKB = 0;
    const stack = [rootPid];
    const visited = new Set();
    while (stack.length > 0) {
      const pid = stack.pop();
      if (visited.has(pid)) continue;
      visited.add(pid);
      const proc = byPid.get(pid);
      if (proc) {
        totalKB += proc.rss;
        for (const [childPid, child] of byPid) {
          if (child.ppid === pid) stack.push(childPid);
        }
      }
    }
    return Math.round(totalKB / 1024);
  } catch (e) {
    return 0;
  }
}

function recordScrapeMetric(success, goalFound, startMs, chromeRssMB) {
  const nodeRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
  const chromeRss = chromeRssMB;
  const elapsed = Date.now() - startMs;

  metrics.scrapes.total++;
  if (success) metrics.scrapes.success++; else metrics.scrapes.failed++;
  if (goalFound) metrics.scrapes.goalFound++;

  metrics.timings.lastMs = elapsed;
  metrics.timings.totalMs += elapsed;
  metrics.timings.minMs = metrics.timings.minMs === null ? elapsed : Math.min(metrics.timings.minMs, elapsed);
  metrics.timings.maxMs = Math.max(metrics.timings.maxMs, elapsed);

  metrics.memory.lastNodeRssMB = nodeRss;
  metrics.memory.lastChromeRssMB = chromeRss;
  metrics.memory.peakNodeRssMB = Math.max(metrics.memory.peakNodeRssMB, nodeRss);
  metrics.memory.peakChromeRssMB = Math.max(metrics.memory.peakChromeRssMB, chromeRss);

  console.log('===============================');
  console.log('📊 SCRAPE METRICS');
  console.log('-------------------------------');
  console.log(`  Result      : ${success ? '✅ success' : '❌ failed'} | goal ${goalFound ? 'found' : 'not found'}`);
  console.log(`  Total runs  : ${metrics.scrapes.total} (success ${metrics.scrapes.success} / failed ${metrics.scrapes.failed})`);
  console.log(`  Goal found  : ${metrics.scrapes.goalFound} / ${metrics.scrapes.total}`);
  console.log('  Timings     :');
  console.log(`    last      : ${elapsed} ms`);
  console.log(`    min       : ${metrics.timings.minMs} ms`);
  console.log(`    max       : ${metrics.timings.maxMs} ms`);
  console.log(`    avg       : ${metrics.scrapes.total > 0 ? Math.round(metrics.timings.totalMs / metrics.scrapes.total) : 0} ms`);
  console.log('  Memory (RSS):');
  console.log(`    node      : ${nodeRss} MB (peak ${metrics.memory.peakNodeRssMB} MB)`);
  console.log(`    chrome    : ${chromeRss} MB (peak ${metrics.memory.peakChromeRssMB} MB)`);
  console.log('===============================');
}

// Closes a browser instance, falling back to killing the underlying
// process if close() hangs or throws (prevents orphaned chrome processes).
async function closeBrowserSafely(browser) {
  if (!browser) return;
  try {
    await browser.close();
  } catch (e) {
    console.log('⚠️  browser.close() failed, force-killing process:', e.message);
    try {
      const proc = browser.process();
      if (proc) proc.kill('SIGKILL');
    } catch (killErr) {
      console.log('⚠️  Failed to force-kill browser process:', killErr.message);
    }
  }
}

// ============================================
// PARALLEL SCRAPES + SHARED BROWSER + CONCURRENCY LIMIT
// Scrapes run with bounded parallelism (MAX_CONCURRENT_SCRAPES at once).
// They share a single browser instance. The browser is closed only when
// there are no pending scrapes left (queued or running).
// ============================================
const MAX_CONCURRENT_SCRAPES = parseInt(process.env.MAX_CONCURRENT_SCRAPES || '2', 10);

let sharedBrowser = null;
let browserLaunchPromise = null;
let activeScrapes = 0;
let pendingScrapes = 0;      // queued + running (browser lifetime refcount)
const waitQueue = [];

// Gets (or launches once) the shared browser. Does NOT touch the refcount.
async function getSharedBrowser() {
  if (!sharedBrowser) {
    if (!browserLaunchPromise) {
      console.log('🚀 Launching shared browser');
      browserLaunchPromise = launchBrowser().then(
        (b) => {
          sharedBrowser = b;
          browserLaunchPromise = null;
          return b;
        },
        (e) => {
          browserLaunchPromise = null;
          throw e;
        }
      );
    }
    sharedBrowser = await browserLaunchPromise;
  }
  return sharedBrowser;
}

// Semaphore: allow at most MAX_CONCURRENT_SCRAPES scrapes to run at once.
function acquireSlot() {
  return new Promise((resolve) => {
    const tryAcquire = () => {
      if (activeScrapes < MAX_CONCURRENT_SCRAPES) {
        activeScrapes++;
        resolve();
      } else {
        waitQueue.push(tryAcquire);
      }
    };
    tryAcquire();
  });
}

function releaseSlot() {
  activeScrapes--;
  if (waitQueue.length > 0) {
    waitQueue.shift()();
  }
}

// Wraps a scrape task with slot acquisition + browser refcount management.
async function withScrapeSlot(task) {
  pendingScrapes++;
  try {
    await acquireSlot();
    return await task();
  } finally {
    releaseSlot();
    pendingScrapes--;
    if (pendingScrapes <= 0 && sharedBrowser) {
      console.log('🛑 No pending scrapes, closing browser');
      await closeBrowserSafely(sharedBrowser);
      sharedBrowser = null;
    }
  }
}

// Scrape Twitch channel goal - runs in parallel with other scrapes (bounded)
async function scrapeGoal(channelName) {
  return withScrapeSlot(() => scrapeGoalNow(channelName));
}

async function scrapeGoalNow(channelName) {
  const startMs = Date.now();
  let browser;
  let page;
  let success = false;
  let goalFound = false;
  try {
    console.log(`📍 Starting scrape for channel: ${channelName}`);

    browser = await getSharedBrowser();
    page = await browser.newPage();
    
    await configurePage(page);

    // Navigate to channel
    console.log(`🌐 Loading https://www.twitch.tv/${channelName}/about...`);
    await page.goto(`https://www.twitch.tv/${channelName}/about`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });

    console.log(`⏳ Waiting for main content to load...`);
    
    // Wait for the channel panel to load
    try {
      await page.waitForFunction(() => {
        const text = document.body.innerText;
        return text.includes('Objectif Plus') || text.includes('Plus Goal') || text.includes('Concernant');
      }, { timeout: 15000 });
      console.log(`✅ Found channel info panel`);
    } catch (e) {
      console.log(`⚠️  Channel panel not found, scrolling page...`);
      // Try scrolling to trigger lazy loading
      await page.evaluate(() => {
        window.scrollBy(0, window.innerHeight);
      });
      await page.waitForTimeout(2000);
    }

    // More aggressive wait with multiple scrolls
    await page.evaluate(() => {
      // Scroll right side panel
      const rightPanel = document.querySelector('[class*="Channel"]') || document.body;
      if (rightPanel.scrollHeight > rightPanel.clientHeight) {
        rightPanel.scrollTop = rightPanel.scrollHeight;
      }
    });

    await page.waitForTimeout(3000);

    // Try to find goal data
    let goalData = await page.evaluate(() => {
      const allText = document.body.innerText;
      
      console.log('📋 Searching for goal...');
      console.log('   All number patterns found:', allText.match(/(\d+)\s*\/\s*(\d+)/g));
      
      // Strategy 1: Find "Objectif Plus" (FR) or "Plus Goal" (EN) section
      const objectifIndex = allText.indexOf('Objectif Plus') !== -1
        ? allText.indexOf('Objectif Plus')
        : allText.indexOf('Plus Goal');
      
      if (objectifIndex !== -1) {
        console.log('✅ Found "Objectif Plus" / "Plus Goal" section');
        const textAfterObjectif = allText.substring(objectifIndex, objectifIndex + 500);
        const matches = textAfterObjectif.match(/(\d+)\s*\/\s*(\d+)/g);
        
        if (matches && matches.length > 0) {
          const firstMatch = matches[0];
          const parts = firstMatch.match(/(\d+)\s*\/\s*(\d+)/);
          
          if (parts) {
            return {
              current: parseInt(parts[1]),
              total: parseInt(parts[2]),
              found: true,
              method: 'objectif-plus-section',
              rawMatch: firstMatch
            };
          }
        }
      }
      
      // Strategy 2: Look for "accumuler des points" (FR) or "Help me earn points to reach" (EN)
      const aideIndex = allText.indexOf('accumuler des points') !== -1
        ? allText.indexOf('accumuler des points')
        : allText.indexOf('Help me earn points to reach');
      if (aideIndex !== -1) {
        console.log('✅ Found "accumuler des points" / "Help me earn points to reach" section');
        const textAfter = allText.substring(aideIndex, aideIndex + 300);
        const matches = textAfter.match(/(\d+)\s*\/\s*(\d+)/g);
        
        if (matches && matches.length > 0) {
          const parts = matches[0].match(/(\d+)\s*\/\s*(\d+)/);
          if (parts) {
            return {
              current: parseInt(parts[1]),
              total: parseInt(parts[2]),
              found: true,
              method: 'accumuler-section',
              rawMatch: matches[0]
            };
          }
        }
      }
      
      // Strategy 3: Look through all divs for exact matches
      const allDivs = document.querySelectorAll('div');
      for (const div of allDivs) {
        const text = (div.textContent || '').trim();
        
        // Look for patterns like "25 / 100"
        if (text.match(/^\d+\s*\/\s*\d+$/) && text.length < 20) {
          const parts = text.match(/(\d+)\s*\/\s*(\d+)/);
          if (parts) {
            const current = parseInt(parts[1]);
            const total = parseInt(parts[2]);
            
            // Make sure it looks like a goal (not 60/40 partnership)
            if (current < total && total >= 100) {
              console.log('✅ Found exact match in div');
              return {
                current: current,
                total: total,
                found: true,
                method: 'div-exact-match',
                rawMatch: text
              };
            }
          }
        }
      }

      return { found: false, method: 'none' };
    });

    console.log(`📊 Scrape result for ${channelName}:`, goalData);
    await page.close();

    if (goalData.found) {
      success = true;
      goalFound = true;
      const percentage = Math.round((goalData.current / goalData.total) * 100);
      console.log(`✨ Found goal: ${goalData.current} / ${goalData.total} (${percentage}%) using ${goalData.method}`);
      return {
        current: goalData.current,
        total: goalData.total,
        percentage: percentage,
        lastUpdated: new Date().toISOString()
      };
    } else {
      success = true;
      console.log(`⚠️  No goal found for ${channelName}, returning null`);
      return null;
    }

  } catch (error) {
    console.error(`❌ Scraping error for ${channelName}:`, error.message);
    throw error;
  } finally {
    // Capture Chrome's memory while the browser is still alive
    const chromeRssMB = browser ? getProcessTreeRssMB(browser.process().pid) : 0;
    if (page) {
      try {
        await page.close();
      } catch (e) {}
    }
    // NOTE: refcount/close is handled by withScrapeSlot()
    recordScrapeMetric(success, goalFound, startMs, chromeRssMB);
  }
}

// Channel names are case-insensitive on Twitch, so normalize to lowercase
// to avoid duplicate DB entries (e.g. "Phoenyx" and "phoenyx").
const normalizeChannel = (name) => name.toLowerCase();

// Test endpoint
app.get('/api/test/:channel', verifyToken, async (req, res) => {
  const channelName = normalizeChannel(req.params.channel);

  try {
    const content = await withScrapeSlot(async () => {
      let browser;
      let page;
      try {
        browser = await getSharedBrowser();
        page = await browser.newPage();
        await configurePage(page);
        await page.goto(`https://www.twitch.tv/${channelName}/about`, { waitUntil: 'domcontentloaded', timeout: 40000 });
        await page.waitForTimeout(2000);

        return page.evaluate(() => {
          const allText = document.body.innerText;
          return {
            hasObjectifPlus: allText.includes('Objectif Plus'),
            hasPlusGoal: allText.includes('Plus Goal'),
            hasAccumulerPoints: allText.includes('accumuler des points'),
            hasEarnPoints: allText.includes('Help me earn points to reach'),
            goalMatches: allText.match(/(\d+)\s*\/\s*(\d+)/g),
            textPreview: allText.substring(0, 1000)
          };
        });
      } finally {
        if (page) {
          try {
            await page.close();
          } catch (e) {}
        }
      }
    });

    res.json(content);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API endpoint - checks DB first, scrapes only if stale/missing
app.get('/api/goal/:channel', verifyToken, async (req, res) => {
  const channelName = normalizeChannel(req.params.channel);

  try {
    // 1. Check the database first
    let cached = await getGoalFromDb(channelName);

    // 2. No entry yet -> create a placeholder row so the channel is tracked
    if (!cached) {
      await ensureGoalRow(channelName);
      cached = await getGoalFromDb(channelName);
    }

    if (cached && isFresh(cached.last_updated)) {
      return res.json({
        channel: channelName,
        current: cached.current_goal,
        total: cached.max_goal,
        percentage: cached.percentage,
        lastUpdated: cached.last_updated,
        source: 'database'
      });
    }

    // 3. Stale or never-scraped -> scrape fresh value
    const goalData = await scrapeGoal(channelName);

    // If the goal wasn't found on the page, fall back to the DB value
    if (!goalData) {
      const fallback = await getGoalFromDb(channelName);
      if (fallback) {
        return res.json({
          channel: channelName,
          current: fallback.current_goal,
          total: fallback.max_goal,
          percentage: fallback.percentage,
          lastUpdated: fallback.last_updated,
          source: 'database',
          cached: true,
          error: 'Goal not found, using cached data'
        });
      }
      return res.status(404).json({
        channel: channelName,
        error: 'Goal not found on page and no cached data available'
      });
    }

    await upsertGoal(channelName, goalData);
    res.json({ channel: channelName, ...goalData, source: 'scrape' });
  } catch (error) {
    console.error(`Error scraping ${channelName}:`, error);

    // 4. Fall back to whatever we have in the DB
    const cached = await getGoalFromDb(channelName).catch(() => null);
    if (cached) {
      return res.json({
        channel: channelName,
        current: cached.current_goal,
        total: cached.max_goal,
        percentage: cached.percentage,
        lastUpdated: cached.last_updated,
        source: 'database',
        cached: true,
        error: 'Using cached data'
      });
    }

    res.status(500).json({
      channel: channelName,
      error: 'Failed to fetch goal data',
      details: error.message
    });
  }
});

// List all stored channels at once (handy for a multi-channel overlay/dashboard)
app.get('/api/goals', verifyToken, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT channel, current_goal, max_goal, percentage, last_updated FROM channel_goals'
    );
    const result = {};
    for (const row of rows) {
      result[row.channel] = {
        current: row.current_goal,
        total: row.max_goal,
        percentage: row.percentage,
        lastUpdated: row.last_updated
      };
    }
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Health check
app.get('/health', async (req, res) => {
  let dbStatus = 'ok';
  try {
    await pool.query('SELECT 1');
  } catch (e) {
    dbStatus = 'unreachable';
  }
  res.json({
    status: 'ok',
    db: dbStatus,
    cacheTtlMs: CACHE_TTL_MS,
    browserMode: 'shared-browser-concurrency-limited',
    maxConcurrentScrapes: MAX_CONCURRENT_SCRAPES,
    activeScrapes,
    pendingScrapes
  });
});

// Metrics - token-protected so it's not publicly exposed
app.get('/api/metrics', verifyToken, async (req, res) => {
  const avgMs = metrics.scrapes.total > 0
    ? Math.round(metrics.timings.totalMs / metrics.scrapes.total)
    : 0;
  res.json({
    ...metrics,
    timings: { ...metrics.timings, avgMs },
    process: {
      platform: process.platform,
      arch: process.arch,
      uptimeSec: Math.round(process.uptime())
    }
  });
});

// Start server
app.listen(PORT, HOST, async () => {
  console.log(`🎮 Twitch Goal Scraper running on http://${HOST}:${PORT}`);
  console.log(`📊 Browser mode: fresh instance per request (no shared state)`);
  console.log(`🔐 API Token protection: ENABLED`);
  try {
    await initDb();
  } catch (e) {
    console.error('❌ Could not initialize Postgres:', e.message);
    console.error('   Set DATABASE_URL env var (Railway provides it automatically).');
  }
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('Shutting down gracefully...');
  await pool.end().catch(() => {});
  process.exit(0);
});
