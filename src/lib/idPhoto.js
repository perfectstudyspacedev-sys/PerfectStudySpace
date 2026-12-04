// Aadhaar (ID proof) photos: shrink a picked photo in the browser before it is sent.
// A phone photo is 3-8 MB; the server takes at most 1 MB per side (migration 056). The longest
// side is cut to 1600 px and saved as JPEG, which keeps the card's small print readable and
// usually comes to 200-400 KB. Nothing extra is downloaded: the browser's own canvas does it.

export const ID_PHOTO_MAX_BYTES = 1024 * 1024
const LONG_EDGE = 1600

// Bytes held by a base64 data URL.
export function dataUrlBytes(dataUrl) {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.floor((b64.length * 3) / 4) - pad
}

export function formatBytes(n) {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

async function decode(file) {
  // createImageBitmap applies the photo's rotation (EXIF) so the card is upright.
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }) } catch { /* fall back to <img> */ }
  }
  // A data: URL, not a blob: one: the site's Content-Security-Policy (public/_headers) allows
  // data: images only, so a blob: URL would fail to load on the live site.
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('unreadable'))
    reader.readAsDataURL(file)
  })
  return await new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('unreadable'))
    img.src = url
  })
}

// File -> JPEG data URL of at most 1 MB. Throws an Error with a message for the person.
export async function shrinkIdPhoto(file) {
  if (!file) throw new Error('Choose a photo')
  if (file.type && !file.type.startsWith('image/')) throw new Error('Choose a photo (an image file), not a PDF or document')
  let source
  try {
    source = await decode(file)
  } catch {
    throw new Error('This photo could not be opened. Take the photo again with the camera, or choose a JPEG or PNG.')
  }
  const w0 = source.width || source.naturalWidth
  const h0 = source.height || source.naturalHeight
  if (!w0 || !h0) throw new Error('This photo could not be opened. Take the photo again.')
  let scale = Math.min(1, LONG_EDGE / Math.max(w0, h0))
  try {
    for (let round = 0; round < 6; round++) {
      const w = Math.max(1, Math.round(w0 * scale))
      const h = Math.max(1, Math.round(h0 * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#fff' // a transparent PNG would otherwise turn black in JPEG
      ctx.fillRect(0, 0, w, h)
      ctx.drawImage(source, 0, 0, w, h)
      for (const quality of [0.82, 0.7, 0.6]) {
        const url = canvas.toDataURL('image/jpeg', quality)
        if (url.startsWith('data:image/jpeg') && dataUrlBytes(url) <= ID_PHOTO_MAX_BYTES) return url
      }
      scale *= 0.75
    }
  } finally {
    source.close?.()
  }
  throw new Error('This photo is too large even after shrinking it. Take the photo again.')
}
