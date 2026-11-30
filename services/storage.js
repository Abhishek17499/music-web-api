const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { supabase, supabaseUrl } = require('./supabase');
require('dotenv').config();

// 1. Backblaze B2 Configuration
const isB2Configured = Boolean(
  process.env.B2_KEY_ID &&
  process.env.B2_APPLICATION_KEY &&
  process.env.B2_BUCKET_NAME
);

let b2Client = null;
if (isB2Configured) {
  const endpoint = process.env.B2_ENDPOINT || 's3.us-east-005.backblazeb2.com';
  const region = process.env.B2_REGION || 'us-east-005';
  b2Client = new S3Client({
    region: region,
    endpoint: `https://${endpoint}`,
    credentials: {
      accessKeyId: process.env.B2_KEY_ID,
      secretAccessKey: process.env.B2_APPLICATION_KEY
    }
  });
  console.log('[Storage] Backblaze B2 (10 GB Free) initialized successfully!');
}

// 2. Cloudflare R2 Configuration
const isR2Configured = Boolean(
  process.env.R2_ACCOUNT_ID &&
  process.env.R2_ACCESS_KEY_ID &&
  process.env.R2_SECRET_ACCESS_KEY &&
  process.env.R2_BUCKET_NAME
);

let r2Client = null;
if (isR2Configured) {
  r2Client = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
    }
  });
  console.log('[Storage] Cloudflare R2 initialized successfully!');
}

function getActiveStorageProvider() {
  if (isB2Configured) return 'backblaze_b2';
  if (isR2Configured) return 'cloudflare_r2';
  return 'supabase';
}

console.log(`[Storage] Active primary storage provider: ${getActiveStorageProvider()}`);

/**
 * Upload file to Storage (Backblaze B2 -> Cloudflare R2 -> Supabase)
 * @param {string} fileName - File name with extension (e.g. video123.mp3)
 * @param {Buffer} buffer - File data
 * @param {string} contentType - MIME type (e.g. audio/mpeg, image/jpeg)
 * @param {string} category - 'audio' or 'covers'
 */
async function uploadFile(fileName, buffer, contentType, category = 'audio') {
  const key = `${category}/${fileName}`;

  // 1. Backblaze B2 (Priority 1 if configured)
  if (isB2Configured && b2Client) {
    const uploadParams = {
      Bucket: process.env.B2_BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentType: contentType
    };

    await b2Client.send(new PutObjectCommand(uploadParams));

    const baseUrl = (process.env.SERVER_URL || 'https://music-web-api-1.onrender.com').replace(/\/$/, '');
    const streamUrl = `${baseUrl}/api/b2-stream/${category}/${fileName}`;
    console.log(`[Storage] Uploaded to Backblaze B2: ${streamUrl}`);
    return { url: streamUrl, provider: 'backblaze_b2', key };
  }

  // 2. Cloudflare R2 (Priority 2 if configured)
  if (isR2Configured && r2Client) {
    const uploadParams = {
      Bucket: process.env.R2_BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentType: contentType
    };

    await r2Client.send(new PutObjectCommand(uploadParams));

    const publicDomain = (process.env.R2_PUBLIC_DOMAIN || '').replace(/\/$/, '');
    const publicUrl = `${publicDomain}/${key}`;
    console.log(`[Storage] Uploaded to Cloudflare R2: ${publicUrl}`);
    return { url: publicUrl, provider: 'cloudflare_r2', key };
  }

  // 3. Fallback to Supabase Storage
  const bucket = category === 'audio' ? 'music-audio' : 'music-covers';
  const { error } = await supabase.storage
    .from(bucket)
    .upload(fileName, buffer, {
      contentType,
      upsert: true
    });

  if (error) throw error;

  const publicUrl = `${supabaseUrl}/storage/v1/object/public/${bucket}/${fileName}`;
  console.log(`[Storage] Uploaded to Supabase Storage: ${publicUrl}`);
  return { url: publicUrl, provider: 'supabase', key: fileName };
}

/**
 * Delete file from Storage
 */
async function deleteFile(fileKey, category = 'audio', provider = null) {
  try {
    const targetProvider = provider || getActiveStorageProvider();

    if (targetProvider === 'backblaze_b2' && isB2Configured && b2Client) {
      const fullKey = fileKey.includes('/') ? fileKey : `${category}/${fileKey}`;
      await b2Client.send(new DeleteObjectCommand({
        Bucket: process.env.B2_BUCKET_NAME,
        Key: fullKey
      }));
      console.log(`[Storage] Deleted from Backblaze B2: ${fullKey}`);
      return;
    }

    if (targetProvider === 'cloudflare_r2' && isR2Configured && r2Client) {
      await r2Client.send(new DeleteObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: fileKey
      }));
      console.log(`[Storage] Deleted from Cloudflare R2: ${fileKey}`);
      return;
    }

    // Default Supabase
    const bucket = category === 'audio' ? 'music-audio' : 'music-covers';
    const cleanKey = fileKey.replace(/^(audio|covers)\//, '');
    await supabase.storage.from(bucket).remove([cleanKey]);
    console.log(`[Storage] Deleted from Supabase Storage: ${cleanKey}`);
  } catch (err) {
    console.warn(`[Storage] Delete warning for ${fileKey}:`, err.message);
  }
}

/**
 * Download text configuration file from cloud storage (e.g. config/cookies.txt)
 */
async function downloadConfigFile(fileName) {
  try {
    if (isB2Configured && b2Client) {
      const res = await b2Client.send(new GetObjectCommand({
        Bucket: process.env.B2_BUCKET_NAME,
        Key: `config/${fileName}`
      }));
      return await res.Body.transformToString();
    } else {
      const { data, error } = await supabase.storage.from('music-audio').download(`config/${fileName}`);
      if (error || !data) return null;
      return await data.text();
    }
  } catch (err) {
    return null;
  }
}

module.exports = {
  uploadFile,
  deleteFile,
  downloadConfigFile,
  b2Client,
  isB2Configured,
  isR2Configured,
  getActiveStorageProvider
};
