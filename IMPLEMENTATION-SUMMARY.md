# Wild Atlas - Scout Pipeline Implementation Summary

## 🎯 Current Status: ACTIVE

The Scout pipeline is now fully implemented with **Firecrawl as the primary signal source**, with official APIs as optional fallbacks.

---

## 📸 Location Media Discovery (Instagram / Facebook / YouTube)

A separate, public discovery layer turns live social posts into map tags. It is
independent of the Scout triage queue: Scout signals can become *new* places,
while media spots are links from existing posts to a coordinate.

### Flow

```
User point + radius
  → Nominatim reverse geocode (cached in geocode_cache)
  → reviewed catalog anchors from Postgres/PostGIS inside the radius
  → Firecrawl v2 search per platform using those dynamic place terms
  → optional Firecrawl scrape for caption/thumbnail detail
  → radius filter + label extraction from captions
  → cluster posts into media_spot tags (or create a Scout candidate)
  → persist media_asset + media_spot + media_spot_link
```

No static gazetteer is used. Search terms come from the geocoded locality and
the reviewed `place` table, so the backend follows the chosen location rather
than only Coimbatore city names.

### API contract

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/media/discover?lat=&lon=&radiusM=&q=&platform=instagram` | GET | Discover live media around a point. `force=1` bypasses the cache. |
| `/api/media/discover` | POST | Same, JSON body: `{ lat, lon, radiusM, q?, platforms?, force? }` |
| `/api/media/spots/{uuid-or-slug}` | GET | Spot detail with all linked posts, thumbnails and source links. |
| `/api/places/{slug}/media` | GET | All media spots and posts linked to a reviewed place. |
| `/api/media/crawl` | POST | Authenticated crawl for a specific spot (cron/admin). |
| `/api/integrations/instagram/status` | GET | Meta/Firecrawl credential and OAuth status. |
| `/api/integrations/instagram/start` | GET | Start Meta OAuth (`format=json` returns the URL). |
| `/api/integrations/instagram/callback` | GET | HTTPS OAuth callback; stores page/business credentials when `META_APP_SECRET` is set. |
| `/api/social/recommend` | GET/POST | Live place, Instagram, Facebook and YouTube recommendations for the search survey-record stream. |
| `/api/media/thumbnail?url=…` | GET | Allowlisted same-origin proxy for Instagram/Facebook cover images. |

Provider modes are returned per platform (`graph`, `firecrawl`,
`firecrawl (cached)`, `unavailable`). Instagram/Facebook use the official Graph
APIs when credentials exist and fall back to Firecrawl. YouTube uses the Data
API when `YOUTUBE_API_KEY` is set, otherwise Firecrawl search plus oEmbed.

The search page (`/search?q=…`) now merges verified dossiers, extra place
recommendations and live Instagram/Facebook/YouTube finds into the same
**Sort Survey Records** list instead of rendering platform-specific sections.
Facebook results without a Graph token are search-index records only; richer
captions and thumbnails wait for a Page token.

Social-only clusters become `Scout` candidates and are **never auto-published**
as places. A spot linked to a reviewed place keeps that place's access status
(green/yellow/orange/red/gray) on the map.

---

## 📡 Signal Sources Configuration

### Firecrawl (ALWAYS ACTIVE - ✅)
- **API Key**: set as `FIRECRAWL_API_KEY` in `.env.local`
- **Always runs first** in the harvest pipeline
- Uses the v2 API only: `/v2/search` and `/v2/scrape`
- Covers: Reddit, Instagram, Facebook, general open-web discovery

### Official APIs (RUN IF CONFIGURED)
- **YouTube Data API** (`YOUTUBE_API_KEY`): Optional - falls back to Firecrawl
- **Reddit API** (`REDDIT_CLIENT_ID/SECRET`): Optional - falls back to Firecrawl
- **Geoapify Places + Geocoding** (`GEOAPIFY_API_KEY`): Nearby discovery, trending, and place photos (replaces the paid Google Places API)
- **RSS Feeds** (`NEWS_RSS_FEEDS`): Always active - The Hindu, TOI, DT Next, New Indian Express
- **OSM Notes**: Always active - OpenStreetMap notes
- **Wikimedia**: For documentation scoring

---

## 🔄 Harvest Pipeline Flow

```
POST /api/scout/harvest
    ↓
Firecrawl sources run FIRST (Reddit + Instagram + Facebook + Google)
    ↓
Official APIs run IF configured (YouTube + Reddit if keys set)
    ↓
Results merged: total signals found/new counted
    ↓
Response: { sourcesRun, signalsFound, signalsNew, errors }
```

---

## 🌐 Firecrawl Capabilities

### Reddit discovery (`REDDIT`)
- Runs `site:reddit.com` searches through Firecrawl v2
- Search terms include reviewed place names plus generic region phrases
- Stores with source: `REDDIT`

### Instagram discovery (`INSTAGRAM_HASHTAG`)
- Runs `site:instagram.com/reel` searches through Firecrawl v2
- Extracts the shortcode and stores the public post URL
- MedIA discovery additionally scrapes captions and cover images
- Stores with source: `INSTAGRAM_HASHTAG`

### Facebook discovery (`FACEBOOK_GROUP`)
- Runs `site:facebook.com` searches through Firecrawl v2
- Stores public post/video URLs with source: `FACEBOOK_GROUP`

### Open-web discovery (`WEB_SEARCH`)
- Runs dynamic place queries and filters for Coimbatore region content
- Stores with source: `WEB_SEARCH`

---

## 🏗️ Full Pipeline Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/scout/harvest` | POST | Run harvest (Firecrawl + official APIs) |
| `/api/scout/harvest` | GET | Info: available sources |
| `/api/scout/process` | POST | Full pipeline: extract → cluster → novelty → score |
| `/api/scout/triage` | GET | Get candidates ready for human review |
| `/api/scout/triage` | POST | Take action: VERIFY / QUARANTINE / REJECT |
| `/api/scout/verify` | POST | Complete verification: VERIFIED / QUARANTINED / REJECTED |
| `/api/cron/scout` | GET | Daily cron job (10 min) - full pipeline |

---

## 📊 Scout Pipeline Stages

```
HARVEST (Firecrawl primary) 
    ↓
EXTRACT (Tamil NER, geo-hints, facets) 
    ↓
CLUSTER (entity resolution, dedup) 
    ↓
NOVELTY (Google Places + OSM + Wikidata + Wikipedia) 
    ↓
SCORE (emergence = velocity × decay / (1 + documentation)) 
    ↓
TRIAGE (human review: VERIFY / QUARANTINE / REJECT) 
    ↓
VERIFY (field checklist → publish as place dossier)
```

---

## 🔑 Environment Configuration

```env
# Firecrawl (ALWAYS runs)
FIRECRAWL_API_KEY=your_firecrawl_key
FIRECRAWL_API_BASE=https://api.firecrawl.dev/v2

# OPTIONAL - run only if set
GEOAPIFY_API_KEY=
GOOGLE_PLACES_API_KEY= # legacy photo-ref proxy only
YOUTUBE_API_KEY=
REDDIT_CLIENT_ID=
REDDIT_CLIENT_SECRET=

# Meta Graph / Instagram OAuth
META_APP_ID=2133308093945557
META_APP_SECRET=
META_REDIRECT_URI=https://your-domain.example/api/integrations/instagram/callback

# Media discovery (safe defaults shown)
MEDIA_DISCOVERY_CACHE_MINUTES=20
MEDIA_DISCOVERY_MAX_TERMS=4
MEDIA_DISCOVERY_MAX_ITEMS=60
MEDIA_DISCOVERY_MAX_SCRAPES=3

# OPTIONAL - RSS always active
NEWS_RSS_FEEDS=https://www.thehindu.com/...

# Region config
REGION_BBOX=75.8,10.2,77.8,11.8
DEFAULT_LANG=ta
```

---

## 🚀 To Test the System

### 1. Start the development server
```powershell
cd D:\travelseek
npm run dev
```

### 2. Open the app
```
http://localhost:3001
```

### 3. Test the harvest endpoint
```powershell
# With auth token
curl -X POST http://localhost:3001/api/scout/harvest \
  -H "Authorization: Bearer dev-cron-secret-change-in-production-min-16-chars"

# Without auth - returns info
curl http://localhost:3001/api/scout/harvest
```

### 4. Expected output
```json
{
  "success": true,
  "summary": {
    "sourcesRun": 6,  // Firecrawl + whatever official APIs are configured
    "signalsFound": 150,  // Depends on Firecrawl results
    "signalsNew": 42,     // New signals discovered
    "errors": 2           // Any errors encountered
  },
  "results": [
    {
      "source": "WEB_SEARCH",
      "signalsFound": 100,
      "signalsNew": 35,
      "errors": []
    },
    // ... other sources
  ]
}
```

---

## 🎫 Trending Places Feature

Google Places is currently disabled/unavailable, so this layer intentionally returns an empty state.
When enabled later:
1. Fetches from `/api/places/trending`
2. Uses Google Places API
3. Searches near candidate centroids (from Scout pipeline)
4. Shows purple pins with photo counts and review counts
5. **Graceful fallback**: If the key is invalid/expired, shows empty state (no errors)

---

## 📈 Next Steps

### Immediate (This Session)
- [x] Set Firecrawl API key ✅
- [x] Refactor all harvesters to Firecrawl v2 ✅
- [x] Implement Reddit/Instagram/Facebook harvesting ✅
- [x] Full pipeline routes ✅
- [x] Run first harvest: `/api/scout/harvest` ✅

### This Week
- [x] Run `npm run db:seed:scout` to insert test signals ✅
- [x] Run full pipeline: `/api/scout/process` ✅
- [x] Review triage queue at `/api/scout/triage` ✅
- [ ] Connect the media-spot API to the map UI (frontend pending)

### Next Sprint
- [ ] Build the social media frontend against `/api/media/*`
- [ ] Add Graph APIs when Meta app review and credentials are complete
- [ ] Build admin UI for triage queue
- [ ] Migrate from Protomaps to R2 self-hosted tiles
- [ ] Implement place dossier publishing flow

---

## 🛠️ Technical Details

### Signal Sources in Database
Source values written by the harvest pipeline:
- `WEB_SEARCH` - General open-web discovery via Firecrawl
- `REDDIT` - Reddit posts via Firecrawl
- `INSTAGRAM_HASHTAG` - Instagram reels via Firecrawl
- `FACEBOOK_GROUP` - Facebook posts/videos via Firecrawl
- `YOUTUBE` - Official YouTube API (if key configured)
- `NEWS_RSS` - RSS feeds (always)
- `OSM_NOTES` - OpenStreetMap notes (always)
- `WIKIMEDIA` - Wikipedia/Wikidata (always)

### Pipeline Integration
The existing extract → cluster → novelty → score → triage pipeline works unchanged with the new Firecrawl-sourced signals. The extraction layer (Tamil NER, geo-hint refinement) and clustering logic automatically handle the new source types.

### Error Handling
- **Firecrawl failures**: Logged as errors, pipeline continues with other sources
- **Official API missing keys**: Skipped gracefully, Firecrawl fills the gap
- **Coordinate validation**: All signals filtered for Coimbatore region (8≤lat≤14, 74≤lon≤80)
- **Duplicate detection**: SourceId + source composite uniqueness check

---

## 💡 Design Philosophy

1. **Firecrawl first, APIs second** - Ensures data always flows, no "dead" sources
2. **Graceful degradation** - If one source fails, others continue
3. **Region filtering** - All content filtered for Coimbatore + 60km radius
4. **Tamil language support** - NER and transliteration throughout
5. **Human-in-the-loop** - Triage queue for verification before publishing

---