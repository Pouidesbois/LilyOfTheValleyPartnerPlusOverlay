const express = require('express');
const puppeteer = require('puppeteer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
async function closeBrowser() {
  if (browserInstance) {
    try {
      await browserInstance.close();
    } catch (e) {
      console.log('⚠️ Error while closing browser:', e.message);
    }
    browserInstance = null;
  }

  if (idleCheckInterval) {
    clearInterval(idleCheckInterval);
    idleCheckInterval = null;
  }
}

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
// PERSISTENT BROWSER INSTANCE with auto-cleanup
// ============================================
let browserInstance = null;
let cachedGoalData = { current: 0, total: 0, percentage: 0, lastUpdated: null };
let lastBrowserUsage = Date.now();
let idleCheckInterval = null;

async function getBrowser() {
  if (browserInstance) {
    try {
      // Test if browser is still alive
      await browserInstance.version();
      lastBrowserUsage = Date.now(); // Update last usage time
      return browserInstance;
    } catch (e) {
      console.log('⚠️  Browser connection lost, relaunching...');
      browserInstance = null;
    }
  }
  
  try {
    console.log('🚀 Launching persistent browser instance...');
    browserInstance = await puppeteer.launch({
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
    
    console.log('✅ Browser instance ready');
    console.log('⏰ Browser will auto-close after 2 minutes of inactivity');
    lastBrowserUsage = Date.now();
    
    // Start idle check if not already running
    if (!idleCheckInterval) {
      startIdleCheck();
    }
    
    return browserInstance;
  } catch (error) {
    console.error('❌ Failed to launch browser:', error.message);
    browserInstance = null;
    throw error;
  }
}

// Auto-close browser if idle for 2 minutes
function startIdleCheck() {
  idleCheckInterval = setInterval(async () => {
    if (browserInstance) {
      const idleTime = Date.now() - lastBrowserUsage;
      const twoMinutes = 2 * 60 * 1000;
      
      if (idleTime > twoMinutes) {
        console.log('⏰ Browser idle for 2 minutes, closing to free memory...');
        try {
          await browserInstance.close();
        } catch (e) {}
        browserInstance = null;
        console.log('✅ Browser closed and memory freed');
      }
    }
  }, 30000); // Check every 30 seconds
}

// Scrape Twitch channel goal
async function scrapeGoal(channelName) {
  let page;
  try {
    console.log(`📍 Starting scrape for channel: ${channelName}`);
    
    const browser = await getBrowser();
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
        return text.includes('Objectif Plus') || text.includes('Concernant');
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
      
      // Strategy 1: Find "Objectif Plus" section
      const objectifIndex = allText.indexOf('Objectif Plus');
      
      if (objectifIndex !== -1) {
        console.log('✅ Found "Objectif Plus" section');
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
      
      // Strategy 2: Look for "accumuler des points" text
      const aideIndex = allText.indexOf('accumuler des points');
      if (aideIndex !== -1) {
        console.log('✅ Found "accumuler des points" section');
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

    console.log(`📊 Scrape result:`, goalData);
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
    console.error('❌ Scraping error:', error.message);
	throw error;
	} finally {
    if (page) {
      try {
        await page.close();
      } catch (e) {}
    }
    await closeBrowser();
  }
}

// Test endpoint
app.get('/api/test/:channel', verifyToken, async (req, res) => {
  const channelName = req.params.channel;
  let page;
  
  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    await page.goto(`https://www.twitch.tv/${channelName}`, { waitUntil: 'domcontentloaded', timeout: 40000 });
    await page.waitForTimeout(2000);

    const content = await page.evaluate(() => {
      const allText = document.body.innerText;
      return {
        hasObjectifPlus: allText.includes('Objectif Plus'),
        goalMatches: allText.match(/(\d+)\s*\/\s*(\d+)/g),
        textPreview: allText.substring(0, 1000)
      };
    });

    await page.close();
    res.json(content);
  } catch (error) {
    if (page) await page.close().catch(() => {});
    res.status(500).json({ error: error.message });
  }
});

// API endpoint
app.get('/api/goal/:channel', verifyToken, async (req, res) => {
  const channelName = req.params.channel;

  try {
    const goalData = await scrapeGoal(channelName);
    cachedGoalData = goalData;
    res.json(goalData);
  } catch (error) {
    console.error(`Error scraping ${channelName}:`, error);
    
    if (cachedGoalData.lastUpdated) {
      return res.json({
        ...cachedGoalData,
        cached: true,
        error: 'Using cached data'
      });
    }

    res.status(500).json({
      error: 'Failed to fetch goal data',
      details: error.message
    });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', browser: browserInstance ? 'running' : 'stopped' });
});

// Start server
app.listen(PORT, HOST, () => {
  console.log(`🎮 Twitch Goal Scraper running on http://${HOST}:${PORT}`);
  console.log(`📊 Browser instance: PERSISTENT (stays open)`);
  console.log(`🔐 API Token protection: ENABLED`);
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('Shutting down gracefully...');
  if (idleCheckInterval) {
    clearInterval(idleCheckInterval);
  }
  if (browserInstance) {
    await browserInstance.close();
  }
  process.exit(0);
});