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

function getFastYtExtraArgs() {
  let args = '--js-runtimes node --remote-components ejs:github';
  if (fs.existsSync(COOKIES_PATH)) {
    args += ` --cookies "${COOKIES_PATH}"`;
  }
  args += ' --extractor-args "youtube:player_client=tv_samsung"';
  return args;
}

function getYtExtraArgs() {
  let args = '--js-runtimes node --remote-components ejs:github';
  if (fs.existsSync(COOKIES_PATH)) {
    args += ` --cookies "${COOKIES_PATH}"`;
  }
  args += ' --extractor-args "youtube:player_client=tv_samsung,visionos,web_embedded,web"';
  return args;
}

const inFlightDownloads = new Map();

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

async function downloadCoverBuffer(rawThumbnailUrl) {
  if (!rawThumbnailUrl) return null;
  try {
    const res = await fetch(rawThumbnailUrl);
    if (!res.ok) return null;
    const buffer = await res.arrayBuffer();
    return Buffer.from(buffer);
  } catch (err) {
    console.warn(`[Downloader] Thumbnail download failed: ${err.message}`);
    return null;
  }
}

/**
 * Download native M4A (0s FFmpeg CPU conversion) using single fast client first,
 * falling back to multi-client MP3 transcode only if needed.
 */
async function downloadFastAudio(videoId) {
  const m4aPath = path.join(TEMP_DIR, `${videoId}.m4a`);
  const mp3Path = path.join(TEMP_DIR, `${videoId}.mp3`);
  const outTemplate = path.join(TEMP_DIR, `${videoId}.%(ext)s`);

  const fastCmd = `${YT_BIN} ${getFastYtExtraArgs()} -f "140/ba[ext=m4a]" -o "${outTemplate}" --no-playlist "https://www.youtube.com/watch?v=${videoId}"`;
  try {
    console.log(`[Downloader] Fast M4A download for ${videoId}...`);
    await runCommand(fastCmd);
    if (fs.existsSync(m4aPath)) {
      return { filePath: m4aPath, fileName: `${videoId}.m4a`, contentType: 'audio/mp4' };
    }
  } catch (fastErr) {
    console.warn(`[Downloader] Fast M4A path fell back for ${videoId}: ${fastErr.message.split('\n')[0]}`);
  }

  const fallbackCmd = `${YT_BIN} ${getYtExtraArgs()} -f "ba/b" -x --audio-format mp3 --audio-quality 5 -o "${outTemplate}" --no-playlist "https://www.youtube.com/watch?v=${videoId}"`;
  console.log(`[Downloader] Fallback MP3 download for ${videoId}...`);
  await runCommand(fallbackCmd);
  return { filePath: mp3Path, fileName: `${videoId}.mp3`, contentType: 'audio/mpeg' };
}

/**
 * Process a single video (deduplicated per videoId)
 */
async function processSingleVideo(videoId, title, artist, duration, rawThumbnailUrl, source = 'manual') {
  if (inFlightDownloads.has(videoId)) {
    console.log(`[Downloader] Joining existing in-flight download for ${videoId}...`);
    return inFlightDownloads.get(videoId);
  }

  const jobPromise = (async () => {
    // Check if song already exists in DB
    const { data: existing } = await supabase
      .from('songs')
      .select('*')
      .eq('youtube_id', videoId)
      .single();

    if (existing) {
      console.log(`[Downloader] Song already exists: ${videoId} (${title})`);
      return { status: 'already_exists', id: existing.id, title, song: existing };
    }

    // Skip long jukeboxes / full movies (more than 12 minutes) to prevent storage waste
    if (duration > 720) {
      console.log(`[Downloader] Skipping long mix/jukebox (>12 mins): "${title}" (${duration}s)`);
      return { status: 'skipped', reason: 'Duration exceeds 12 minutes', title };
    }

    const isOnDemand = source === 'on_demand_search';

    // 1. Download audio (and cover in parallel when needed synchronously)
    const [audioMeta, coverBuffer] = await Promise.all([
      downloadFastAudio(videoId),
      isOnDemand ? Promise.resolve(null) : downloadCoverBuffer(rawThumbnailUrl)
    ]);

    // 2. Upload Audio (and Cover in parallel when present)
    console.log(`[Downloader] Uploading ${audioMeta.fileName} to Storage...`);
    const audioBuffer = fs.readFileSync(audioMeta.filePath);

    let audioResult;
    let thumbnailPublicUrl = rawThumbnailUrl || '';

    if (coverBuffer) {
      const [aRes, cRes] = await Promise.all([
        uploadFile(audioMeta.fileName, audioBuffer, audioMeta.contentType, 'audio'),
        uploadFile(`${videoId}.jpg`, coverBuffer, 'image/jpeg', 'covers').catch(e => {
          console.warn(`[Downloader] Cover upload warning: ${e.message}`);
          return null;
        })
      ]);
      audioResult = aRes;
      if (cRes && cRes.url) thumbnailPublicUrl = cRes.url;
    } else {
      audioResult = await uploadFile(audioMeta.fileName, audioBuffer, audioMeta.contentType, 'audio');
    }

    // 3. Insert record into Supabase Database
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

    // Cleanup temp audio file immediately
    try {
      if (fs.existsSync(audioMeta.filePath)) fs.unlinkSync(audioMeta.filePath);
    } catch (cleanErr) {}

    // For on-demand requests, upload cover in background and update DB row asynchronously
    if (isOnDemand && rawThumbnailUrl && newSong) {
      downloadCoverBuffer(rawThumbnailUrl)
        .then(buf => buf ? uploadFile(`${videoId}.jpg`, buf, 'image/jpeg', 'covers') : null)
        .then(cRes => {
          if (cRes && cRes.url) {
            return supabase.from('songs').update({ thumbnail_url: cRes.url }).eq('id', newSong.id);
          }
        })
        .catch(e => console.warn(`[Downloader] Background cover warning: ${e.message}`));
    }

    console.log(`[Downloader] Successfully completed & saved: ${title}`);
    return { status: 'success', song: newSong };
  })().finally(() => {
    inFlightDownloads.delete(videoId);
  });

  inFlightDownloads.set(videoId, jobPromise);
  return jobPromise;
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
