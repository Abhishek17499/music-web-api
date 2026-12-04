const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const { supabase } = require('./supabase');
const { uploadFile, downloadConfigFile } = require('./storage');

const YT_BIN = process.platform === 'win32' ? 'python -m yt_dlp' : 'yt-dlp';

const TEMP_DIR = path.join(__dirname, '..', 'temp');
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

// Write cookies to temp file if configured in environment variables or cloud storage
const COOKIES_PATH = path.join(TEMP_DIR, 'cookies.txt');

function parseYtDlpJson(raw) {
  const cleaned = String(raw || '').replace(/^\uFEFF/, '').trim();
  return JSON.parse(cleaned);
}

async function initCookies() {
  if (process.env.YOUTUBE_COOKIES_BASE64) {
    try {
      const decoded = Buffer.from(process.env.YOUTUBE_COOKIES_BASE64.trim(), 'base64').toString('utf8');
      fs.writeFileSync(COOKIES_PATH, decoded, 'utf8');
      console.log('[Downloader] Successfully loaded Base64 YouTube cookies! Size:', decoded.length);
      return;
    } catch (e) {
      console.warn('[Downloader] Warning decoding YOUTUBE_COOKIES_BASE64:', e.message);
    }
  }

  // Prefer persistent Cloud Storage cookies uploaded via Dashboard over raw env var
  if (downloadConfigFile) {
    try {
      const stored = await downloadConfigFile('cookies.txt');
      if (stored && stored.length > 50) {
        fs.writeFileSync(COOKIES_PATH, stored, 'utf8');
        console.log('[Downloader] Successfully restored cookies from cloud storage! Size:', stored.length);
        return;
      }
    } catch (e) {}
  }

  if (process.env.YOUTUBE_COOKIES) {
    try {
      let cleanCookies = process.env.YOUTUBE_COOKIES;
      if (cleanCookies.includes('\\n')) {
        cleanCookies = cleanCookies.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
      }
      fs.writeFileSync(COOKIES_PATH, cleanCookies, 'utf8');
      console.log('[Downloader] Initialized cookies from env fallback, size:', cleanCookies.length);
      return;
    } catch (e) {
      console.warn('[Downloader] Warning writing cookies.txt:', e.message);
    }
  }
}

const cookiesReadyPromise = initCookies();

async function ensureCookiesInitialized() {
  await cookiesReadyPromise;
}

function getYtExtraArgs() {
  let args = '--js-runtimes node --remote-components ejs:github';
  if (fs.existsSync(COOKIES_PATH)) {
    args += ` --cookies "${COOKIES_PATH}"`;
  }
  args += ' --extractor-args "youtube:player_client=tv_samsung,visionos,web_embedded,web"';
  return args;
}

function runCommand(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { maxBuffer: 1024 * 1024 * 50 }, (error, stdout, stderr) => {
      if (error) {
        return reject(new Error(stderr || stdout || error.message));
      }
      resolve(stdout);
    });
  });
}

/**
 * Process a single video
 */
async function processSingleVideo(videoId, title, artist, duration, rawThumbnailUrl, source = 'manual') {
  // Check if song already exists in DB
  const { data: existing } = await supabase
    .from('songs')
    .select('id')
    .eq('youtube_id', videoId)
    .single();

  if (existing) {
    console.log(`[Downloader] Song already exists: ${videoId} (${title})`);
    return { status: 'already_exists', id: existing.id, title };
  }

  // Skip long jukeboxes / full movies (more than 12 minutes) to prevent storage waste
  if (duration > 720) {
    console.log(`[Downloader] Skipping long mix/jukebox (>12 mins): "${title}" (${duration}s)`);
    return { status: 'skipped', reason: 'Duration exceeds 12 minutes', title };
  }

  // 1. Download Optimized MP3 (128kbps - only ~2.5 MB per song!)
  const audioFilePath = path.join(TEMP_DIR, `${videoId}.mp3`);
  const downloadAudioCmd = `${YT_BIN} ${getYtExtraArgs()} -f "ba/b" -x --audio-format mp3 --audio-quality 5 -o "${path.join(TEMP_DIR, `${videoId}.%(ext)s`)}" --no-playlist "https://www.youtube.com/watch?v=${videoId}"`;
  console.log(`[Downloader] Downloading optimized audio for ${videoId}...`);
  await runCommand(downloadAudioCmd);

  // 2. Download Thumbnail
  const coverFilePath = path.join(TEMP_DIR, `${videoId}_cover.jpg`);
  if (rawThumbnailUrl) {
    try {
      const res = await fetch(rawThumbnailUrl);
      const buffer = await res.arrayBuffer();
      fs.writeFileSync(coverFilePath, Buffer.from(buffer));
    } catch (err) {
      console.warn(`[Downloader] Thumbnail download failed: ${err.message}`);
    }
  }

  // 3. Upload Audio to Storage (Supabase or Cloudflare)
  console.log(`[Downloader] Uploading audio to Storage...`);
  const audioBuffer = fs.readFileSync(audioFilePath);
  const audioResult = await uploadFile(`${videoId}.mp3`, audioBuffer, 'audio/mpeg', 'audio');

  // 4. Upload Cover to Storage
  let thumbnailPublicUrl = rawThumbnailUrl || '';
  if (fs.existsSync(coverFilePath)) {
    try {
      const coverBuffer = fs.readFileSync(coverFilePath);
      const coverResult = await uploadFile(`${videoId}.jpg`, coverBuffer, 'image/jpeg', 'covers');
      thumbnailPublicUrl = coverResult.url;
    } catch (e) {
      console.warn(`[Downloader] Cover upload warning: ${e.message}`);
    }
  }

  // 5. Insert record into Supabase Database
  console.log(`[Downloader] Inserting song into Supabase DB...`);
  const { data: newSong, error: dbError } = await supabase
    .from('songs')
    .insert([
      {
        title,
        artist: artist || 'Unknown Artist',
        album: 'YouTube Track',
        duration: duration || 0,
        audio_url: audioResult.url,
        thumbnail_url: thumbnailPublicUrl,
        youtube_id: videoId,
        source: source,
        status: 'published'
      }
    ])
    .select()
    .single();

  if (dbError) {
    throw new Error(`DB Insert failed: ${dbError.message}`);
  }

  // Cleanup temp files
  try {
    if (fs.existsSync(audioFilePath)) fs.unlinkSync(audioFilePath);
    if (fs.existsSync(coverFilePath)) fs.unlinkSync(coverFilePath);
  } catch (cleanErr) {}

  console.log(`[Downloader] Successfully completed & saved: ${title}`);
  return { status: 'success', song: newSong };
}

/**
 * Download YouTube song OR playlist, upload to Storage, save to DB
 */
async function processYoutubeSong(youtubeUrl, source = 'manual', meta = null) {
  console.log(`[Downloader] Starting process for: ${youtubeUrl}`);

  // If metadata is already provided (e.g. from On-Demand search), skip downloading webpage JSON!
  if (meta && meta.title) {
    let videoId = meta.videoId;
    if (!videoId && youtubeUrl.includes('v=')) {
      videoId = youtubeUrl.split('v=')[1].split('&')[0];
    }
    if (videoId) {
      console.log(`[Downloader] Using provided metadata for ${videoId} ("${meta.title}"), bypassing webpage scrape!`);
      return await processSingleVideo(
        videoId,
        meta.title,
        meta.artist || 'Unknown Artist',
        Math.round(meta.duration || 0),
        meta.thumbnail,
        source
      );
    }
  }
  
  // Check if it's a playlist URL
  const isPlaylist = youtubeUrl.includes('/playlist') || (youtubeUrl.includes('list=') && !youtubeUrl.includes('watch?v='));

  if (isPlaylist) {
    console.log(`[Downloader] Detected Playlist! Extracting playlist items...`);
    const cmd = `${YT_BIN} ${getYtExtraArgs()} --flat-playlist --dump-single-json "${youtubeUrl}"`;
    const output = await runCommand(cmd);
    const playlistData = parseYtDlpJson(output);

    const entries = playlistData.entries || [];
    console.log(`[Downloader] Found ${entries.length} songs in playlist: "${playlistData.title}"`);

    const results = [];
    for (const item of entries) {
      if (!item || !item.id) continue;
      try {
        const thumb = item.thumbnails && item.thumbnails.length ? item.thumbnails[item.thumbnails.length - 1].url : null;
        const res = await processSingleVideo(
          item.id,
          item.title || 'Untitled',
          item.uploader || item.channel || playlistData.title || 'Unknown',
          Math.round(item.duration || 0),
          thumb,
          source
        );
        results.push(res);
      } catch (err) {
        console.error(`[Downloader] Error processing item ${item.id}:`, err.message);
        results.push({ status: 'error', id: item.id, error: err.message });
      }
    }

    return {
      status: 'playlist_processed',
      playlistTitle: playlistData.title,
      totalSongs: entries.length,
      results
    };
  }

  // Single video download with fallback (using fast single-json API)
  const infoJsonCmd = `${YT_BIN} ${getYtExtraArgs()} --flat-playlist --dump-single-json "${youtubeUrl}"`;
  const infoOutput = await runCommand(infoJsonCmd);
  const info = parseYtDlpJson(infoOutput);

  return await processSingleVideo(
    info.id,
    info.title,
    info.artist || info.creator || info.uploader || info.channel || 'Unknown Artist',
    Math.round(info.duration || 0),
    info.thumbnail || (info.thumbnails && info.thumbnails.length ? info.thumbnails[info.thumbnails.length - 1].url : null),
    source
  );
}

module.exports = {
  processYoutubeSong,
  YT_BIN,
  getYtExtraArgs,
  ensureCookiesInitialized,
  parseYtDlpJson
};
