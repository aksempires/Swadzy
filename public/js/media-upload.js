import { workerApi } from './staff-auth.js';

/**
 * Compresses an uploaded image file in-browser via HTML5 Canvas to stay well under
 * the 260 KB Worker upload limit (works seamlessly on mobile cameras & Free Spark Plan).
 */
export async function compressImageFileToDataUrl(file, { maxDim = 900, quality = 0.78 } = {}) {
  if (!file || !file.type || !/^image\/(jpeg|png|webp)$/i.test(file.type)) {
    throw new Error('Please choose a JPEG, PNG, or WebP image file.');
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return dataUrl;
  }

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Invalid or corrupted image file.'));
    el.src = dataUrl;
  });

  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (w > maxDim || h > maxDim) {
    if (w >= h) { h = Math.round((h * maxDim) / w); w = maxDim; }
    else { w = Math.round((w * maxDim) / h); h = maxDim; }
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  // Prefer WebP with JPEG fallback for maximum compatibility & minimal size
  let out = canvas.toDataURL('image/webp', quality);
  if (!out.startsWith('data:image/webp')) {
    out = canvas.toDataURL('image/jpeg', quality);
  }
  if (out.length > 330000) {
    out = canvas.toDataURL('image/jpeg', 0.62);
  }
  return out;
}

export async function uploadCompressedImage(file, purpose = 'general') {
  const dataUrl = await compressImageFileToDataUrl(file);
  const res = await workerApi('/api/media/upload', { dataUrl, purpose });
  return res.url;
}
