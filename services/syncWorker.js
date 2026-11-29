const xml2js = require('xml2js');
const { supabase } = require('./supabase');
const { processYoutubeSong } = require('./downloader');

const parser = new xml2js.Parser();

/**
 * Fetch latest video IDs from YouTube Channel / Playlist RSS feed
 */
async function fetchLatestVideosFromSource(source) {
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
  console.log(`[SyncWorker] Starting YouTube sync check...`);
  
  try {
    const { data: sources, error } = await supabase
      .from('tracked_sources')
      .select('*')
      .eq('auto_download', true);

    if (error) {
      console.error('[SyncWorker] Could not fetch tracked sources:', error.message);
      return { success: false, error: error.message };
    }

    if (!sources || sources.length === 0) {
      console.log('[SyncWorker] No tracked sources found.');
      return { success: true, processed: 0, message: 'No tracked sources' };
    }

    let totalProcessed = 0;

    for (const source of sources) {
      console.log(`[SyncWorker] Checking source: ${source.name} (${source.source_id})`);
      const videos = await fetchLatestVideosFromSource(source);

      // Check each video against DB
      for (const video of videos) {
        const { data: exists } = await supabase
          .from('songs')
          .select('id')
          .eq('youtube_id', video.videoId)
          .single();

        if (!exists) {
          console.log(`[SyncWorker] New song detected: "${video.title}" (ID: ${video.videoId})`);
          try {
            await processYoutubeSong(`https://www.youtube.com/watch?v=${video.videoId}`, 'youtube_auto');
            totalProcessed++;
          } catch (dlErr) {
            console.error(`[SyncWorker] Failed to download ${video.videoId}:`, dlErr.message);
          }
        }
      }

      // Update last_checked_at
      await supabase
        .from('tracked_sources')
        .update({ last_checked_at: new Date().toISOString() })
        .eq('id', source.id);
    }

    console.log(`[SyncWorker] Sync complete. Processed ${totalProcessed} new songs.`);
    return { success: true, processed: totalProcessed };
  } catch (err) {
    console.error('[SyncWorker] Sync failed with exception:', err.message);
    return { success: false, error: err.message };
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

module.exports = { syncAllSources, startSyncScheduler };
