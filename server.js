const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

const { supabase } = require('./services/supabase');
const { processYoutubeSong, YT_BIN, getYtExtraArgs, ensureCookiesInitialized, parseYtDlpJson } = require('./services/downloader');
const { syncAllSources, startSyncScheduler, getSyncStatus } = require('./services/syncWorker');
const { uploadFile, deleteFile, b2Client, isB2Configured, isR2Configured, getActiveStorageProvider } = require('./services/storage');
const { GetObjectCommand } = require('@aws-sdk/client-s3');

const app = express();
const PORT = process.env.PORT || 5000;

// Middlewares
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Multer for manual file uploads
const upload = multer({
  dest: path.join(__dirname, 'temp', 'uploads'),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB max
});

// Ensure temp upload dir exists
const uploadDir = path.join(__dirname, 'temp', 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

/* ==========================================================================
   PUBLIC MUSIC API ENDPOINTS (For Mobile App / Web Player)
   ========================================================================== */

// Debug Status Endpoint
app.get('/api/debug-status', (req, res) => {
  const cookiesPath = path.join(__dirname, 'temp', 'cookies.txt');
  const cookiesEnv = process.env.YOUTUBE_COOKIES || '';
  res.json({
    success: true,
    has_cookies_env: Boolean(cookiesEnv),
    cookies_env_length: cookiesEnv.length,
    cookies_file_exists: fs.existsSync(cookiesPath),
    cookies_file_size: fs.existsSync(cookiesPath) ? fs.statSync(cookiesPath).size : 0,
    storage_provider: getActiveStorageProvider(),
    b2_configured: isB2Configured
  });
});

// 1. GET /api/songs - List all songs (with pagination & sorting)
app.get('/api/songs', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const start = (page - 1) * limit;
    const end = start + limit - 1;

    const { data, count, error } = await supabase
      .from('songs')
      .select('*', { count: 'exact' })
      .eq('status', 'published')
      .order('created_at', { ascending: false })
      .range(start, end);

    if (error) throw error;

    res.json({
      success: true,
      page,
      limit,
      total: count,
      storage_provider: getActiveStorageProvider(),
      data
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. GET /api/songs/search?q=query - Search songs by title or artist
app.get('/api/songs/search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query) {
      return res.status(400).json({ success: false, error: 'Query parameter "q" is required' });
    }

    const { data, error } = await supabase
      .from('songs')
      .select('*')
      .or(`title.ilike.%${query}%,artist.ilike.%${query}%`)
      .order('created_at', { ascending: false })
      .limit(30);

    if (error) throw error;

    res.json({ success: true, count: data.length, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. GET /api/songs/:id - Get single song details
app.get('/api/songs/:id', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('songs')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (error || !data) {
      return res.status(404).json({ success: false, error: 'Song not found' });
    }

    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. GET /api/b2-stream/:category/:fileName - Stream audio or covers from Backblaze B2 Private Storage (Supports HTTP 206 Range for seamless seeking)
app.get('/api/b2-stream/:category/:fileName', async (req, res) => {
  try {
    if (!isB2Configured || !b2Client) {
      return res.status(503).json({ success: false, error: 'Backblaze B2 storage is not configured' });
    }

    const { category, fileName } = req.params;
    const key = `${category}/${fileName}`;
    const range = req.headers.range;

    const commandParams = {
      Bucket: process.env.B2_BUCKET_NAME,
      Key: key
    };

    if (range) {
      commandParams.Range = range;
    }

    const command = new GetObjectCommand(commandParams);
    const data = await b2Client.send(command);

    const defaultContentType = category === 'audio'
      ? (fileName.endsWith('.m4a') ? 'audio/mp4' : 'audio/mpeg')
      : 'image/jpeg';
    const headers = {
      'Content-Type': data.ContentType || defaultContentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=31536000, immutable'
    };

    if (data.ContentLength) {
      headers['Content-Length'] = data.ContentLength;
    }
    if (data.ContentRange) {
      headers['Content-Range'] = data.ContentRange;
    }

    const statusCode = range ? 206 : 200;
    res.writeHead(statusCode, headers);
    data.Body.pipe(res);
  } catch (err) {
    if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
      return res.status(404).json({ success: false, error: 'File not found in Backblaze B2 storage' });
    }
    console.error('[B2 Stream Error]:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Streaming error: ' + err.message });
    }
  }
});

/* ==========================================================================
   ON-DEMAND YOUTUBE LIVE SEARCH & AD-FREE PLAYBACK
   ========================================================================== */

const ytSearchCache = new Map();

// GET /api/youtube/search?q=query - Search ANY song in the world on YouTube
app.get('/api/youtube/search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query) {
      return res.status(400).json({ success: false, error: 'Query parameter "q" is required' });
    }

    const limit = Math.min(parseInt(req.query.limit) || 6, 15);
    const cacheKey = `${query.trim().toLowerCase()}::${limit}`;
    const cached = ytSearchCache.get(cacheKey);
    let results;

    if (cached && Date.now() - cached.timestamp < 10 * 60 * 1000) {
      results = cached.results;
    } else {
      const cmd = `${YT_BIN} --js-runtimes node "ytsearch${limit}:${query.replace(/"/g, '')}" --flat-playlist --dump-single-json`;
      const stdout = await new Promise((resolve, reject) => {
        exec(cmd, { maxBuffer: 1024 * 1024 * 10 }, (err, out) => {
          if (err) return reject(err);
          resolve(out);
        });
      });

      const parsed = parseYtDlpJson(stdout);
      results = (parsed.entries || []).map(entry => {
        const thumb = entry.thumbnails && entry.thumbnails.length
          ? entry.thumbnails[entry.thumbnails.length - 1].url
          : `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`;

        return {
          id: entry.id,
          title: entry.title || 'Untitled',
          artist: entry.uploader || entry.channel || 'Unknown Artist',
          duration: Math.round(entry.duration || 0),
          thumbnail: thumb,
          url: `https://www.youtube.com/watch?v=${entry.id}`
        };
      }).filter(item => item.id);

      ytSearchCache.set(cacheKey, { results, timestamp: Date.now() });
      if (ytSearchCache.size > 100) {
        const oldestKey = ytSearchCache.keys().next().value;
        ytSearchCache.delete(oldestKey);
      }
    }

    // Annotate results that are already cached in DB for instant playback
    const ids = results.map(r => r.id);
    let cachedMap = {};
    if (ids.length > 0) {
      const { data: existingRows } = await supabase
        .from('songs')
        .select('*')
        .in('youtube_id', ids);
      (existingRows || []).forEach(row => {
        cachedMap[row.youtube_id] = row;
      });
    }

    const enriched = results.map(r => ({
      ...r,
      is_cached: Boolean(cachedMap[r.id]),
      cached_song: cachedMap[r.id] || null
    }));

    res.json({ success: true, count: enriched.length, query, results: enriched });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/youtube/play - On-Demand Play (Auto-caches song into DB & returns ad-free stream)
app.post('/api/youtube/play', async (req, res) => {
  try {
    const videoId = req.body.videoId || req.body.id;
    const { title, artist, duration, thumbnail } = req.body;
    if (!videoId) {
      return res.status(400).json({ success: false, error: 'videoId or id is required in request body' });
    }

    // 1. Check if already in DB
    const { data: existing } = await supabase
      .from('songs')
      .select('*')
      .eq('youtube_id', videoId)
      .single();

    if (existing) {
      return res.json({ success: true, is_cached: true, song: existing });
    }

    // 2. Ensure cloud cookies are loaded before downloading
    await ensureCookiesInitialized();

    // 3. Auto-process into Storage (fast native M4A without FFmpeg re-encode)
    const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const dlResult = await processYoutubeSong(youtubeUrl, 'on_demand_search', {
      videoId,
      title,
      artist,
      duration,
      thumbnail
    });

    if (dlResult.song) {
      return res.json({
        success: true,
        is_cached: dlResult.status === 'already_exists',
        song: dlResult.song
      });
    }

    res.status(500).json({ success: false, error: 'Could not process audio' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Live direct YouTube audio stream cache (0 MB storage mode)
const liveStreamCache = {};

function getLiveAudioStreamUrl(youtubeId) {
  return new Promise((resolve) => {
    const cached = liveStreamCache[youtubeId];
    if (cached && cached.expiresAt > Date.now()) {
      return resolve(cached.url);
    }

    const cmd = `${YT_BIN} ${YT_EXTRA_ARGS} -g -f bestaudio "https://www.youtube.com/watch?v=${youtubeId}"`;
    exec(cmd, { timeout: 15000 }, (err, stdout) => {
      if (!err && stdout && stdout.trim().startsWith('http')) {
        const streamUrl = stdout.trim().split('\n')[0].trim();
        // Cache for 4 hours
        liveStreamCache[youtubeId] = {
          url: streamUrl,
          expiresAt: Date.now() + 4 * 60 * 60 * 1000
        };
        console.log(`[Stream] Generated live ad-free audio stream for ${youtubeId}`);
        return resolve(streamUrl);
      }
      console.warn(`[Stream] Could not get live stream for ${youtubeId}:`, err ? err.message : 'no url');
      resolve(null);
    });
  });
}

// 4. GET /api/stream/:id - Stream audio (from Supabase/Cloudflare OR live YouTube direct stream)
app.get('/api/stream/:id', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('songs')
      .select('audio_url, youtube_id')
      .eq('id', req.params.id)
      .single();

    if (error || !data) {
      return res.status(404).json({ success: false, error: 'Song not found' });
    }

    // 1. If stored in Supabase/Cloudflare storage, redirect directly
    if (data.audio_url && (data.audio_url.startsWith('http://') || data.audio_url.startsWith('https://')) && !data.audio_url.includes('/api/stream')) {
      return res.redirect(data.audio_url);
    }

    // 2. Direct 0 MB YouTube live audio stream
    if (data.youtube_id) {
      const liveUrl = await getLiveAudioStreamUrl(data.youtube_id);
      if (liveUrl) {
        return res.redirect(liveUrl);
      }
    }

    res.status(404).json({ success: false, error: 'Audio stream unavailable' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ==========================================================================
   ADMIN PANEL ENDPOINTS
   ========================================================================== */

// 5. POST /api/admin/songs/youtube - Download & Add single YouTube song
app.post('/api/admin/songs/youtube', async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) {
      return res.status(400).json({ success: false, error: 'YouTube URL is required' });
    }

    console.log(`[Admin] Manual YouTube request: ${url}`);
    const result = await processYoutubeSong(url, 'manual');
    res.json({ success: true, result });
  } catch (err) {
    console.error('[Admin] YouTube download error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6. POST /api/admin/songs/upload - Manual Audio File & Cover Upload
app.post('/api/admin/songs/upload', upload.fields([
  { name: 'audio', maxCount: 1 },
  { name: 'cover', maxCount: 1 }
]), async (req, res) => {
  try {
    const { title, artist, album } = req.body;
    const audioFile = req.files['audio'] ? req.files['audio'][0] : null;
    const coverFile = req.files['cover'] ? req.files['cover'][0] : null;

    if (!title || !audioFile) {
      return res.status(400).json({ success: false, error: 'Title and audio file are required' });
    }

    const fileExt = path.extname(audioFile.originalname) || '.mp3';
    const uniqueId = `manual_${Date.now()}`;
    const audioFileName = `${uniqueId}${fileExt}`;

    // Upload audio to Storage (Cloudflare R2 or Supabase)
    const audioBuffer = fs.readFileSync(audioFile.path);
    const audioResult = await uploadFile(audioFileName, audioBuffer, audioFile.mimetype || 'audio/mpeg', 'audio');
    fs.unlinkSync(audioFile.path);

    // Upload cover if provided
    let coverUrl = '';
    if (coverFile) {
      const coverExt = path.extname(coverFile.originalname) || '.jpg';
      const coverFileName = `${uniqueId}${coverExt}`;
      const coverBuffer = fs.readFileSync(coverFile.path);
      const coverResult = await uploadFile(coverFileName, coverBuffer, coverFile.mimetype || 'image/jpeg', 'covers');
      fs.unlinkSync(coverFile.path);
      coverUrl = coverResult.url;
    }

    // Insert to DB
    const { data: newSong, error: dbErr } = await supabase
      .from('songs')
      .insert([
        {
          title,
          artist: artist || 'Unknown Artist',
          album: album || 'Single',
          audio_url: audioResult.url,
          thumbnail_url: coverUrl,
          source: 'manual',
          status: 'published'
        }
      ])
      .select()
      .single();

    if (dbErr) throw dbErr;

    res.json({ success: true, song: newSong });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7. DELETE /api/admin/songs/:id - Delete Song
app.delete('/api/admin/songs/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const { data: song } = await supabase
      .from('songs')
      .select('audio_url, thumbnail_url, youtube_id')
      .eq('id', id)
      .single();

    if (song && song.audio_url) {
      const parts = song.audio_url.split('/');
      const fileName = parts.pop();
      const category = parts.pop() || 'audio';
      const key = `${category}/${fileName}`;
      const provider = song.audio_url.includes('b2-stream')
        ? 'backblaze_b2'
        : (song.audio_url.includes('r2') ? 'cloudflare_r2' : 'supabase');
      await deleteFile(key, category, provider);
    }

    const { error } = await supabase.from('songs').delete().eq('id', id);
    if (error) throw error;

    res.json({ success: true, message: 'Song deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7.1 POST /api/admin/cookies - Upload cookies.txt directly from browser without editing Render env!
app.post('/api/admin/cookies', upload.single('cookieFile'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No cookie file uploaded' });
    }

    const cookiesContent = fs.readFileSync(req.file.path, 'utf8');
    const targetPath = path.join(__dirname, 'temp', 'cookies.txt');
    fs.writeFileSync(targetPath, cookiesContent, 'utf8');
    fs.unlinkSync(req.file.path);

    // Also persist to Storage (Backblaze B2 / Supabase)
    try {
      await uploadFile('cookies.txt', Buffer.from(cookiesContent), 'text/plain', 'config');
    } catch (storageErr) {
      console.warn('[Cookies] Warning persisting cookies to cloud storage:', storageErr.message);
    }

    console.log(`[Cookies] Successfully uploaded new cookies.txt (Size: ${cookiesContent.length} bytes)`);
    res.json({
      success: true,
      message: 'cookies.txt uploaded successfully!',
      size: cookiesContent.length
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// In-memory cache for playlist video counts and per-playlist video IDs
const sourceInfoCache = {};
const inFlightMeta = {};
const { exec } = require('child_process');

function fetchSourceMetaInBackground(sourceType, sourceId) {
  if (sourceType !== 'playlist') return;
  if (inFlightMeta[sourceId]) return;
  if (sourceInfoCache[sourceId] && (Date.now() - sourceInfoCache[sourceId].timestamp < 1000 * 60 * 30)) {
    return; // Cached for 30 minutes
  }

  inFlightMeta[sourceId] = true;
  const cmd = `${YT_BIN} ${getYtExtraArgs()} --flat-playlist --dump-single-json "https://www.youtube.com/playlist?list=${sourceId}"`;
  exec(cmd, { maxBuffer: 1024 * 1024 * 20 }, (err, stdout) => {
    inFlightMeta[sourceId] = false;
    if (err) {
      console.warn(`[Meta] Error fetching info for ${sourceId}:`, err.message);
      return;
    }
    if (stdout) {
      try {
        const parsed = parseYtDlpJson(stdout);
        const videoIds = (parsed.entries || []).map(e => e && e.id).filter(Boolean);
        const count = parsed.playlist_count !== undefined ? parsed.playlist_count : videoIds.length;
        sourceInfoCache[sourceId] = { count, title: parsed.title, videoIds, timestamp: Date.now() };
        console.log(`[Meta] Fetched info for ${sourceId}: ${count} videos (${videoIds.length} IDs), title: ${parsed.title}`);
      } catch (e) {}
    }
  });
}

// 8. GET /api/admin/sources - Get tracked YouTube channels / playlists
app.get('/api/admin/sources', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('tracked_sources')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;

    // Load all downloaded youtube_ids once so each playlist gets its OWN accurate downloaded count
    const { data: songRows } = await supabase
      .from('songs')
      .select('youtube_id');
    const downloadedIdSet = new Set((songRows || []).map(r => r.youtube_id).filter(Boolean));

    const sourcesWithMeta = data.map((s) => {
      // Trigger background update if not cached
      fetchSourceMetaInBackground(s.source_type, s.source_id);

      const cached = sourceInfoCache[s.source_id];
      let sourceDownloadedCount = null;
      if (cached && Array.isArray(cached.videoIds)) {
        sourceDownloadedCount = cached.videoIds.filter(id => downloadedIdSet.has(id)).length;
      }

      return {
        ...s,
        total_videos: cached ? cached.count : null,
        downloaded_count: sourceDownloadedCount,
        playlist_title: cached ? cached.title : null
      };
    });

    res.json({ success: true, sync_status: getSyncStatus(), data: sourcesWithMeta });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9. POST /api/admin/sources - Add tracked YouTube channel / playlist
app.post('/api/admin/sources', async (req, res) => {
  try {
    let { name, source_type, source_id, auto_download } = req.body;
    if (!source_id) {
      return res.status(400).json({
        success: false,
        error: 'source_id is required'
      });
    }

    // Auto-clean source_id if full URL was pasted
    source_id = source_id.trim();
    if (source_id.includes('list=')) {
      source_id = source_id.split('list=')[1].split('&')[0];
      source_type = 'playlist';
    } else if (source_id.includes('channel/')) {
      source_id = source_id.split('channel/')[1].split('/')[0].split('?')[0];
      source_type = 'channel';
    }

    if (!name || name.startsWith('http')) {
      name = source_type === 'playlist' ? `Playlist (${source_id.substring(0, 8)}...)` : `Channel (${source_id.substring(0, 8)}...)`;
    }

    const { data, error } = await supabase
      .from('tracked_sources')
      .insert([
        {
          name,
          source_type,
          source_id,
          auto_download: auto_download !== undefined ? auto_download : true
        }
      ])
      .select()
      .single();

    if (error) throw error;

    // Immediately load metadata and kick off sync in background
    fetchSourceMetaInBackground(data.source_type, data.source_id);
    if (data.auto_download) {
      syncAllSources().catch(err => console.error('[Sources] Auto-sync trigger error:', err.message));
    }

    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 10. DELETE /api/admin/sources/:id - Delete tracked source
app.delete('/api/admin/sources/:id', async (req, res) => {
  try {
    const { error } = await supabase
      .from('tracked_sources')
      .delete()
      .eq('id', req.params.id);

    if (error) throw error;
    res.json({ success: true, message: 'Tracked source removed' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 11. POST /api/admin/sync - Manually trigger YouTube check
app.post('/api/admin/sync', async (req, res) => {
  try {
    syncAllSources()
      .then(result => console.log('[Admin] Manual sync completed:', result))
      .catch(err => console.error('[Admin] Manual sync error:', err));

    res.json({ success: true, message: 'YouTube sync started in background' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Start Server
app.listen(PORT, () => {
  console.log(`===============================================`);
  console.log(`🎵 Music API & Admin Server running on port ${PORT}`);
  console.log(`📡 Admin Panel: http://localhost:${PORT}`);
  console.log(`🚀 REST API:   http://localhost:${PORT}/api/songs`);
  console.log(`☁️ Storage Provider: ${getActiveStorageProvider()}`);
  console.log(`===============================================`);

  const syncInterval = parseInt(process.env.SYNC_INTERVAL_MINUTES) || 60;
  startSyncScheduler(syncInterval);
});
