const xml2js = require('xml2js');
const { exec } = require('child_process');
const { supabase } = require('./supabase');
const {
  processYoutubeSong,
  YT_BIN,
  getYtExtraArgs,
  ensureCookiesInitialized,
  parseYtDlpJson
} = require('./downloader');

const parser = new xml2js.Parser();

let isSyncRunning = false;
let syncStatus = {
  running: false,
  processed: 0,
  skipped: 0,
  failed: 0,
  lastError: null,
  lastRunAt: null
};

function getSyncStatus() {
  return { ...syncStatus };
}

/**
 * Fetch ALL videos from a YouTube Playlist using yt-dlp
 */
function fetchPlaylistAllVideos(playlistId) {
  return new Promise((resolve) => {
    const cmd = `${YT_BIN} ${getYtExtraArgs()} --flat-playlist --dump-single-json "https://www.youtube.com/playlist?list=${playlistId}"`;
    console.log(`[SyncWorker] Scanning ALL items in playlist ${playlistId}...`);
    exec(cmd, { maxBuffer: 1024 * 1024 * 20 }, (err, stdout) => {
      if (err || !stdout) {
        console.warn(`[SyncWorker] yt-dlp playlist scan failed, falling back to RSS:`, err ? err.message : 'empty');
        return resolve(null);
      }
      try {
        const data = parseYtDlpJson(stdout);
        const entries = (data.entries || []).map(entry => {
          const thumb = entry.thumbnails && entry.thumbnails.length
            ? entry.thumbnails[entry.thumbnails.length - 1].url
            : `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`;
          return {
            videoId: entry.id,
            title: entry.title || 'Untitled',
            artist: entry.uploader || entry.channel || data.title || 'Unknown Artist',
            duration: Math.round(entry.duration || 0),
            thumbnail: thumb,
            published: entry.upload_date || ''
          };
        }).filter(v => v.videoId);
        console.log(`[SyncWorker] Successfully extracted ${entries.length} videos from playlist!`);
        resolve(entries);
      } catch (parseErr) {
        console.warn('[SyncWorker] Error parsing playlist json:', parseErr.message);
        resolve(null);
      }
    });
  });
}

/**
 * Fetch latest video IDs from YouTube Channel / Playlist
 */
async function fetchLatestVideosFromSource(source) {
  // If source is a playlist, use yt-dlp to get ALL videos (bypassing the 15-item RSS limit)
  if (source.source_type === 'playlist') {
    const allPlaylistVideos = await fetchPlaylistAllVideos(source.source_id);
    if (allPlaylistVideos && allPlaylistVideos.length > 0) {
      return allPlaylistVideos;
    }
  }

  // Fallback to RSS Feed (standard for channels, or if yt-dlp failed)
  let feedUrl = '';
  if (source.source_type === 'channel') {
    feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${source.source_id}`;
  } else if (source.source_type === 'playlist') {
    feedUrl = `https://www.youtube.com/feeds/videos.xml?playlist_id=${source.source_id}`;
  } else {
    return [];
  }

  try {
    const res = await fetch(feedUrl);
    if (!res.ok) {
      console.warn(`[SyncWorker] RSS fetch failed for ${source.name}: ${res.statusText}`);
      return [];
    }
    const xml = await res.text();
    const result = await parser.parseStringPromise(xml);
    
    if (!result.feed || !result.feed.entry) {
      return [];
    }

    const videos = result.feed.entry.map(entry => {
      const videoId = entry['yt:videoId'] ? entry['yt:videoId'][0] : null;
      const title = entry.title ? entry.title[0] : '';
      const published = entry.published ? entry.published[0] : '';
      return { videoId, title, published };
    }).filter(v => v.videoId);

    return videos;
  } catch (err) {
    console.error(`[SyncWorker] Error parsing RSS for ${source.name}:`, err.message);
    return [];
  }
}

/**
 * Check all active tracked sources in Supabase and process new music
 */
async function syncAllSources() {
  if (isSyncRunning) {
    console.log('[SyncWorker] Sync already in progress, skipping duplicate trigger.');
    return { success: true, alreadyRunning: true, ...syncStatus };
  }

  isSyncRunning = true;
  syncStatus = {
    running: true,
    processed: 0,
    skipped: 0,
    failed: 0,
    lastError: null,
    lastRunAt: new Date().toISOString()
  };

  console.log(`[SyncWorker] Starting YouTube sync check...`);

  try {
    await ensureCookiesInitialized();

    const { data: sources, error } = await supabase
      .from('tracked_sources')
      .select('*')
      .eq('auto_download', true);

    if (error) {
      console.error('[SyncWorker] Could not fetch tracked sources:', error.message);
      syncStatus.lastError = error.message;
      return { success: false, error: error.message };
    }

    if (!sources || sources.length === 0) {
      console.log('[SyncWorker] No tracked sources found.');
      return { success: true, processed: 0, message: 'No tracked sources' };
    }

    // Load all existing youtube_ids once to skip already-downloaded songs quickly
    const { data: existingRows } = await supabase
      .from('songs')
      .select('youtube_id');
    const existingSet = new Set((existingRows || []).map(r => r.youtube_id).filter(Boolean));

    for (const source of sources) {
      console.log(`[SyncWorker] Checking source: ${source.name} (${source.source_id})`);
      const videos = await fetchLatestVideosFromSource(source);

      for (const video of videos) {
        if (existingSet.has(video.videoId)) continue;

        console.log(`[SyncWorker] New song detected: "${video.title}" (ID: ${video.videoId})`);
        try {
          const meta = video.title
            ? {
                videoId: video.videoId,
                title: video.title,
                artist: video.artist,
                duration: video.duration,
                thumbnail: video.thumbnail
              }
            : null;

          const dlRes = await processYoutubeSong(
            `https://www.youtube.com/watch?v=${video.videoId}`,
            'youtube_auto',
            meta
          );

          if (dlRes && dlRes.status === 'skipped') {
            syncStatus.skipped++;
          } else {
            syncStatus.processed++;
            existingSet.add(video.videoId);
          }
        } catch (dlErr) {
          syncStatus.failed++;
          syncStatus.lastError = dlErr.message;
          console.error(`[SyncWorker] Failed to download ${video.videoId}:`, dlErr.message);

          // Stop hammering YouTube in a 50-song loop if YouTube explicitly blocks this IP/cookies as a bot
          if (dlErr.message && dlErr.message.includes('Sign in to confirm')) {
            console.error('[SyncWorker] Aborting remaining downloads for this run: YouTube requires fresh valid cookies on this server IP.');
            break;
          }
        }
      }

      // Update last_checked_at
      await supabase
        .from('tracked_sources')
        .update({ last_checked_at: new Date().toISOString() })
        .eq('id', source.id);
    }

    console.log(`[SyncWorker] Sync complete. Processed: ${syncStatus.processed}, Skipped: ${syncStatus.skipped}, Failed: ${syncStatus.failed}`);
    return { success: true, ...syncStatus };
  } catch (err) {
    console.error('[SyncWorker] Sync failed with exception:', err.message);
    syncStatus.lastError = err.message;
    return { success: false, error: err.message };
  } finally {
    syncStatus.running = false;
    isSyncRunning = false;
  }
}

function startSyncScheduler(intervalMinutes = 60) {
  console.log(`[SyncWorker] Scheduler initialized. Runs every ${intervalMinutes} minutes.`);
  // Initial run after 10 seconds
  setTimeout(() => {
    syncAllSources().catch(console.error);
  }, 10000);

  // Periodic interval
  setInterval(() => {
    syncAllSources().catch(console.error);
  }, intervalMinutes * 60 * 1000);
}

module.exports = { syncAllSources, startSyncScheduler, getSyncStatus };
