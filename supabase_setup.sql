-- Supabase Database Schema for Music API
-- Run this in Supabase SQL Editor

-- 1. Songs Table
CREATE TABLE IF NOT EXISTS public.songs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL,
    artist TEXT DEFAULT 'Unknown Artist',
    album TEXT DEFAULT 'Single',
    duration INTEGER DEFAULT 0,
    audio_url TEXT NOT NULL,
    thumbnail_url TEXT,
    youtube_id TEXT UNIQUE,
    status TEXT DEFAULT 'published' CHECK (status IN ('published', 'draft', 'pending')),
    source TEXT DEFAULT 'manual',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 2. Indexes
CREATE INDEX IF NOT EXISTS idx_songs_title ON public.songs USING gin (to_tsvector('english', title));
CREATE INDEX IF NOT EXISTS idx_songs_artist ON public.songs (artist);
CREATE INDEX IF NOT EXISTS idx_songs_youtube_id ON public.songs (youtube_id);

-- 3. YouTube Tracked Channels / Playlists Table
CREATE TABLE IF NOT EXISTS public.tracked_sources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('channel', 'playlist')),
    source_id TEXT NOT NULL UNIQUE,
    auto_download BOOLEAN DEFAULT true,
    last_checked_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 4. Storage Buckets (Public)
INSERT INTO storage.buckets (id, name, public) 
VALUES ('music-audio', 'music-audio', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO storage.buckets (id, name, public) 
VALUES ('music-covers', 'music-covers', true)
ON CONFLICT (id) DO NOTHING;

-- 5. Row Level Security Policies
ALTER TABLE public.songs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tracked_sources ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Public Songs Read" ON public.songs FOR SELECT USING (true);
CREATE POLICY "Public Read Tracked" ON public.tracked_sources FOR SELECT USING (true);
CREATE POLICY "Service Role Full Songs" ON public.songs FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Service Role Full Sources" ON public.tracked_sources FOR ALL USING (true) WITH CHECK (true);
