# 🎵 Music Hub API & Admin Dashboard with YouTube Auto-Sync

A complete Music API, Admin Panel, and automated YouTube music downloader backed by **Supabase Database & Storage**.

## 🌟 Features
1. **Automated YouTube Sync**: Monitors specified YouTube channels/playlists via RSS feeds (100% free, no YouTube API key needed) and downloads new songs as MP3s directly to Supabase.
2. **Admin Panel**:
   - 📥 **YouTube Instant Downloader**: Paste any YouTube video URL to auto-extract, convert to MP3, upload to Supabase, and save metadata.
   - 📤 **Manual Upload**: Upload custom MP3 audio files and cover art.
   - 📺 **Channel Manager**: Add or remove YouTube channels/playlists for automated background sync.
   - 🎧 **Music Player**: Play and preview songs directly in the dashboard.
3. **Public REST API**:
   - `GET /api/songs` - List all songs with pagination & duration.
   - `GET /api/songs/search?q=query` - Search songs by title or artist.
   - `GET /api/songs/:id` - Get specific song details.
   - `GET /api/stream/:id` - Direct audio stream.

---

## 🚀 How to Run

1. **Step 1: Run SQL in Supabase**
   - Open Supabase Dashboard -> **SQL Editor** (`>_`).
   - Open `supabase_setup.sql` in this folder, copy all contents, and click **Run**.

2. **Step 2: Start the Server**
   ```bash
   npm start
   ```

3. **Step 3: Open Admin Dashboard**
   - Open your browser at: [http://localhost:5000](http://localhost:5000)
