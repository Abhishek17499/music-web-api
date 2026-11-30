const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const { supabase } = require('./supabase');
const { uploadFile } = require('./storage');

const YT_BIN = process.platform === 'win32' ? 'python -m yt_dlp' : 'yt-dlp';

const TEMP_DIR = path.join(__dirname, '..', 'temp');
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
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

  // Check storage mode: STREAM mode (0 MB Storage) vs DOWNLOAD mode
  const isStreamMode = process.env.STORAGE_MODE !== 'download';

  if (isStreamMode) {
    console.log(`[Downloader] Adding song in 0 MB Direct Stream Mode: "${title}"`);
    const { data: newSong, error: dbError } = await supabase
      .from('songs')
      .insert([
        {
          title,
          artist: artist || 'Unknown Artist',
          album: 'YouTube Stream',
          duration: duration || 0,
          audio_url: `/api/stream/direct`,
          thumbnail_url: rawThumbnailUrl || '',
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

    // Set audio_url to this song's streaming endpoint
    await supabase
      .from('songs')
      .update({ audio_url: `/api/stream/${newSong.id}` })
      .eq('id', newSong.id);

    newSong.audio_url = `/api/stream/${newSong.id}`;
    console.log(`[Downloader] Successfully saved (0 MB used): ${title}`);
    return { status: 'success', song: newSong };
  }

  // 1. Download MP3 (If STORAGE_MODE=download is explicitly set)
  const audioFilePath = path.join(TEMP_DIR, `${videoId}.mp3`);
  const downloadAudioCmd = `${YT_BIN} -x --audio-format mp3 --audio-quality 0 -o "${path.join(TEMP_DIR, `${videoId}.%(ext)s`)}" --no-playlist "https://www.youtube.com/watch?v=${videoId}"`;
  console.log(`[Downloader] Downloading audio for ${videoId}...`);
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

  console.log(`[Downloader] Successfully completed: ${title}`);
  return { status: 'success', song: newSong };
}

/**
 * Download YouTube song OR playlist, upload to Storage, save to DB
 */
async function processYoutubeSong(youtubeUrl, source = 'manual') {
  console.log(`[Downloader] Starting process for: ${youtubeUrl}`);
  
  // Check if it's a playlist URL
  const isPlaylist = youtubeUrl.includes('/playlist') || (youtubeUrl.includes('list=') && !youtubeUrl.includes('watch?v='));

  if (isPlaylist) {
    console.log(`[Downloader] Detected Playlist! Extracting playlist items...`);
    const cmd = `${YT_BIN} --flat-playlist --dump-single-json "${youtubeUrl}"`;
    const output = await runCommand(cmd);
    const playlistData = JSON.parse(output);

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

  // Single video download
  const infoJsonCmd = `${YT_BIN} --dump-json --no-playlist "${youtubeUrl}"`;
  const infoOutput = await runCommand(infoJsonCmd);
  const info = JSON.parse(infoOutput);

  return await processSingleVideo(
    info.id,
    info.title,
    info.artist || info.creator || info.uploader || 'Unknown Artist',
    Math.round(info.duration || 0),
    info.thumbnail,
    source
  );
}

module.exports = { processYoutubeSong };
