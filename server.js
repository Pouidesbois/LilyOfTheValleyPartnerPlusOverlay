const express = require('express');
const puppeteer = require('puppeteer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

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
// FRESH BROWSER PER REQUEST (no shared instance)
// ============================================
// Per-channel cache: channelName -> { current, total, percentage, lastUpdated }
const cachedGoalDataByChannel = new Map();

function getCachedGoal(channelName) {
  return cachedGoalDataByChannel.get(channelName) || { current: 0, total: 0, percentage: 0, lastUpdated: null };
}

function setCachedGoal(channelName, data) {
  cachedGoalDataByChannel.set(channelName, data);
}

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
      '--disable-extensions'
    ]
  });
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
// SCRAPE QUEUE - ensures only ONE browser is ever
// open at a time, no matter how many overlays/clients
// are polling concurrently. Prevents N simultaneous
// Chrome processes from piling up RAM.
// ============================================
let scrapeQueueTail = Promise.resolve();

function enqueueScrape(task) {
  const result = scrapeQueueTail.then(task, task);
  // Swallow errors here so one failed scrape doesn't jam the queue forever;
  // the actual error still propagates to the caller via `result`.
  scrapeQueueTail = result.catch(() => {});
  return result;
}

// Scrape Twitch channel goal - launches its own browser scoped to this call only
async function scrapeGoal(channelName) {
  return enqueueScrape(() => scrapeGoalNow(channelName));
}

async function scrapeGoalNow(channelName) {
  let browser;
  let page;
  try {
    console.log(`📍 Starting scrape for channel: ${channelName}`);

    browser = await launchBrowser();
    page = await browser.newPage();
    
    // Set viewport and user agent
    await page.setViewport({ width: 1280, height: 1024 });
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    // Navigate to channel
    console.log(`🌐 Loading https://www.twitch.tv/${channelName}...`);
    await page.goto(`https://www.twitch.tv/${channelName}`, {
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
      
      // Strategy 4: Fallback to first X/Y pattern found
      const allMatches = allText.match(/(\d+)\s*\/\s*(\d+)/g);
      if (allMatches && allMatches.length > 0) {
        const parts = allMatches[0].match(/(\d+)\s*\/\s*(\d+)/);
        if (parts) {
          const current = parseInt(parts[1]);
          const total = parseInt(parts[2]);
          
          if (current < total && total >= 100) {
            console.log('✅ Found as first pattern match');
            return {
              current: current,
              total: total,
              found: true,
              method: 'first-pattern-match',
              rawMatch: allMatches[0]
            };
          }
        }
      }

      return { found: false, method: 'none' };
    });

    console.log(`📊 Scrape result for ${channelName}:`, goalData);
    await page.close();

    if (goalData.found) {
      const percentage = Math.round((goalData.current / goalData.total) * 100);
      console.log(`✨ Found goal: ${goalData.current} / ${goalData.total} (${percentage}%) using ${goalData.method}`);
      return {
        current: goalData.current,
        total: goalData.total,
        percentage: percentage,
        lastUpdated: new Date().toISOString()
      };
    } else {
      throw new Error('Goal data not found on page - selectors may have changed');
    }

  } catch (error) {
    console.error(`❌ Scraping error for ${channelName}:`, error.message);
    throw error;
  } finally {
    if (page) {
      try {
        await page.close();
      } catch (e) {}
    }
    await closeBrowserSafely(browser);
  }
}

// Test endpoint
app.get('/api/test/:channel', verifyToken, async (req, res) => {
  const channelName = req.params.channel;

  try {
    const content = await enqueueScrape(async () => {
      let browser;
      let page;
      try {
        browser = await launchBrowser();
        page = await browser.newPage();
        await page.goto(`https://www.twitch.tv/${channelName}`, { waitUntil: 'domcontentloaded', timeout: 40000 });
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
        await closeBrowserSafely(browser);
      }
    });

    res.json(content);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API endpoint - supports any channel, cached independently per channel
app.get('/api/goal/:channel', verifyToken, async (req, res) => {
  const channelName = req.params.channel;

  try {
    const goalData = await scrapeGoal(channelName);
    setCachedGoal(channelName, goalData);
    res.json({ channel: channelName, ...goalData });
  } catch (error) {
    console.error(`Error scraping ${channelName}:`, error);

    const cached = getCachedGoal(channelName);
    if (cached.lastUpdated) {
      return res.json({
        channel: channelName,
        ...cached,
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

// List all cached channels at once (handy for a multi-channel overlay/dashboard)
app.get('/api/goals', verifyToken, (req, res) => {
  const result = {};
  for (const [channel, data] of cachedGoalDataByChannel.entries()) {
    result[channel] = data;
  }
  res.json(result);
});

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    browserMode: 'fresh-per-request',
    cachedChannels: Array.from(cachedGoalDataByChannel.keys())
  });
});

// Start server
app.listen(PORT, HOST, () => {
  console.log(`🎮 Twitch Goal Scraper running on http://${HOST}:${PORT}`);
  console.log(`📊 Browser mode: fresh instance per request (no shared state)`);
  console.log(`🔐 API Token protection: ENABLED`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('Shutting down gracefully...');
  process.exit(0);
});
