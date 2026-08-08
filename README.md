# 🎮 Twitch Goal Scraper + OBS Overlay

A complete solution to scrape Twitch channel goals and display them in OBS as a real-time overlay.

## 📋 What It Does

- **Scrapes** the actual "X / Y" goal value from your Twitch channel page
- **Serves** the data via a simple API endpoint
- **Displays** it in a beautiful OBS-compatible overlay
- **Auto-updates** every 30 seconds (configurable)

---

## 🚀 Setup Instructions

### Step 1: Install Node.js
Download and install Node.js from https://nodejs.org/ (LTS version recommended)

### Step 2: Install Dependencies
```bash
npm install
```

This installs:
- **express** - Web server
- **puppeteer** - Scrapes the Twitch page
- **cors** - Allows the overlay to communicate with the server
- **pg** - Postgres client for caching goal data

### Step 3: Set Up Postgres
Goal data is cached in a Postgres database so the scraper only runs when the
cache is stale (default: 5 minutes). On **Railway**, a Postgres service
automatically provides a `DATABASE_URL` env var — no setup needed.

For local development, point `DATABASE_URL` at your own instance:

```bash
export DATABASE_URL=postgres://user:password@localhost:5432/twitch_goals
```

The `channel_goals` table is created automatically on startup.

### Step 4: Start the Server
```bash
npm start
```

You should see:
```
🎮 Twitch Goal Scraper running on http://localhost:3000
📊 Get goal data: http://localhost:3000/api/goal/krankhaus
```

### Step 5: Add to OBS
1. Open OBS
2. Create a new **Browser Source** (+ icon → Browser)
3. Set the URL to:
   ```
   file:///path/to/overlay.html?channel=krankhaus&server=http://localhost:3000
   ```
   Or if you're running this on the same PC:
   ```
   http://localhost:3000/overlay.html?channel=krankhaus
   ```

4. Set dimensions: **1920×1080** (or your stream resolution)
5. Check "Shutdown source when not visible" (optional, saves resources)

---

## 📝 URL Parameters

Customize the overlay with query parameters:

```
overlay.html?channel=krankhaus&server=http://localhost:3000&refresh=30000
```

| Parameter | Default | Example | Description |
|-----------|---------|---------|-------------|
| `channel` | krankhaus | mychannel | Twitch channel to scrape |
| `server` | http://localhost:3000 | http://192.168.1.100:3000 | Server URL |
| `refresh` | 30000 | 60000 | Refresh interval in milliseconds (30s = 30000) |

---

## 🔧 Troubleshooting

### "Cannot connect to scraper" error
- Make sure the Node.js server is running (`npm start`)
- Check that the server URL in the overlay matches your setup
- If running on a different PC, use that computer's IP instead of localhost

### Goal value not updating
- Twitch page loads dynamically - first scrape may take 5-10 seconds
- Check browser console for errors (F12 in OBS browser source)
- Make sure you're on the correct Twitch channel

### Server crashes
- Puppeteer requires Chrome/Chromium to be installed
- On Linux, you may need: `sudo apt-get install -y chromium-browser`
- Increase timeout if pages load slowly: Edit `server.js` line 33

### "Could not initialize Postgres" on startup
- Make sure the `DATABASE_URL` env var is set (Railway sets it automatically)
- If the server still starts, it will log DB errors but keep serving scraped data

### Cache freshness
- By default, data is considered fresh for **5 minutes** (`CACHE_TTL_MS`)
- Set `CACHE_TTL_MS=60000` for 1-minute freshness, or `CACHE_TTL_MS=600000` for 10 minutes

---

## 💻 API Endpoint

### Get Goal Data
```
GET /api/goal/:channel
```

**Response:**
```json
{
  "current": 25,
  "total": 100,
  "percentage": 25,
  "lastUpdated": "2024-01-15T14:30:00.000Z"
}
```

### Health Check
```
GET /health
```

---

## 🎨 Customize the Overlay

Edit `overlay.html` to change:

**Colors:**
- Line 28: `background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);`
  - Change hex codes to your preferred colors

**Position:**
- Line 49: `justify-content: flex-end;` 
  - Change to `flex-start`, `center`, etc.

**Refresh Rate:**
- Add `&refresh=60000` to the URL for 60-second updates

**Font Size:**
- Line 92: `font-size: 56px;` - Main goal number
- Adjust pixel values to your preference

---

## 📦 File Structure

```
.
├── server.js          # Node.js scraper server
├── overlay.html       # OBS browser source
├── package.json       # Dependencies
└── README.md          # This file
```

---

## 🌐 Hosting Options

**Local (Easiest):**
- Run `npm start` on your PC
- Use `http://localhost:3000` in OBS

**Remote Server:**
1. Upload files to a VPS/hosting
2. Install Node.js on the server
3. Run `npm install && npm start`
4. Use your server's IP in OBS URL

**Docker (Advanced):**
```dockerfile
FROM node:18-slim
WORKDIR /app
COPY . .
RUN npm install
EXPOSE 3000
CMD ["npm", "start"]
```

---

## ⚠️ Important Notes

- The scraper uses **Puppeteer**, which loads the full Twitch page in headless Chrome
- First scrape takes 5-10 seconds while the page loads
- Results are cached in **Postgres**; rescraping only happens when the cache is older than 5 minutes
- The overlay is transparent - it layers over your game/content
- Works with OBS, Streamlabs, and any streaming software with browser source support

---

## 🔐 Security

- No API keys needed
- Server runs locally on your machine
- Goal data is scraped publicly from Twitch (no authentication required)
- Only the goal value is extracted

---

## 📞 Support

If the overlay stops working:
1. Check that Twitch hasn't changed the page structure
2. Try refreshing the browser source in OBS
3. Restart the Node.js server
4. Check the browser console for error messages

---

**Enjoy your custom Twitch goal overlay! 🎉**
