const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { supabase, supabaseUrl } = require('./supabase');
require('dotenv').config();

// Check if Cloudflare R2 is configured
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
} else {
  console.log('[Storage] Cloudflare R2 not configured. Falling back to Supabase Storage.');
}

/**
 * Upload file to Storage (Cloudflare R2 if available, else Supabase)
 * @param {string} fileName - File name with extension (e.g. video123.mp3)
 * @param {Buffer} buffer - File data
 * @param {string} contentType - MIME type (e.g. audio/mpeg, image/jpeg)
 * @param {string} category - 'audio' or 'covers'
 */
async function uploadFile(fileName, buffer, contentType, category = 'audio') {
  if (isR2Configured && r2Client) {
    // 1. Upload to Cloudflare R2
    const key = `${category}/${fileName}`;
    const uploadParams = {
      Bucket: process.env.R2_BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentType: contentType
    };

    await r2Client.send(new PutObjectCommand(uploadParams));

    // Public URL on Cloudflare (e.g. https://pub-xxxx.r2.dev or https://cdn.yourdomain.com)
    const publicDomain = (process.env.R2_PUBLIC_DOMAIN || '').replace(/\/$/, '');
    if (!publicDomain) {
      console.warn('[Storage] Warning: R2_PUBLIC_DOMAIN is not set in .env');
    }
    const publicUrl = `${publicDomain}/${key}`;
    console.log(`[Storage] Uploaded to Cloudflare R2: ${publicUrl}`);
    return { url: publicUrl, provider: 'cloudflare_r2', key };
  } else {
    // 2. Fallback to Supabase Storage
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
}

/**
 * Delete file from Storage
 */
async function deleteFile(fileKey, category = 'audio', provider = 'cloudflare_r2') {
  try {
    if (provider === 'cloudflare_r2' && isR2Configured && r2Client) {
      await r2Client.send(new DeleteObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: fileKey
      }));
      console.log(`[Storage] Deleted from Cloudflare R2: ${fileKey}`);
    } else {
      const bucket = category === 'audio' ? 'music-audio' : 'music-covers';
      await supabase.storage.from(bucket).remove([fileKey]);
      console.log(`[Storage] Deleted from Supabase Storage: ${fileKey}`);
    }
  } catch (err) {
    console.warn(`[Storage] Delete warning for ${fileKey}:`, err.message);
  }
}

module.exports = {
  uploadFile,
  deleteFile,
  isR2Configured
};
