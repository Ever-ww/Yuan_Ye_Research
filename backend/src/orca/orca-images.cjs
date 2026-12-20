'use strict'

const { isAbsolute } = require('node:path')

const maxImages = 4
const maxBytes = 4 * 1024 * 1024
// Orca's uploadAppend takes a byte offset and at most 384 KiB before encoding.
const chunkChars = (384 * 1024 / 3) * 4
const formats = {
  'image/png': { suffix: '.png', matches: b => b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' },
  'image/jpeg': { suffix: '.jpg', matches: b => b.subarray(0, 3).toString('hex') === 'ffd8ff' },
  'image/gif': { suffix: '.gif', matches: b => /^GIF8[79]a$/.test(b.toString('latin1', 0, 6)) },
  'image/webp': { suffix: '.webp', matches: b => b.toString('latin1', 0, 4) === 'RIFF' &&
    b.toString('latin1', 8, 12) === 'WEBP' },
}

// No filesystem paths, URLs or native attachment handles are accepted from a client.
function validateImages(images = []) {
  if (!Array.isArray(images) || images.length > maxImages) throw Error('images')
  let total = 0
  for (const image of images) {
    if (!image || typeof image !== 'object' || Object.keys(image).length !== 3) throw Error('images')
    const { name, mimeType, data } = image
    if (typeof name !== 'string' || name.length > 512 || !name.isWellFormed() ||
        !name.trim().replaceAll('.', '') || /[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/.test(name) ||
        typeof mimeType !== 'string' || !Object.hasOwn(formats, mimeType) ||
        typeof data !== 'string' || data.length > 4 * Math.ceil((maxBytes - total) / 3)) throw Error('images')
    const bytes = Buffer.from(data, 'base64')
    total += bytes.length
    if (total > maxBytes || bytes.toString('base64') !== data ||
        !formats[mimeType].matches(bytes)) throw Error('images')
  }
  return images
}

function filename(image) {
  const { suffix } = formats[image.mimeType]
  const name = image.name.trim()
  return name.toLowerCase().endsWith(suffix) || (suffix === '.jpg' && /\.jpeg$/i.test(name))
    ? name : name + suffix
}

// Use the native attachment store for this chat. A failed upload is never
// downgraded to a text send. Committed but unsent uploads expire in Orca.
async function uploadImages(transport, sessionId, images, signal) {
  const paths = []
  for (const image of images) {
    let uploadId
    const byteLength = Buffer.byteLength(image.data, 'base64')
    try {
      signal?.throwIfAborted()
      const start = await transport.call('agentSessionAttachment.uploadStart',
        { sessionId, name: filename(image), byteLength })
      if (typeof start?.uploadId !== 'string' || !/^[\w-]{1,128}$/.test(start.uploadId)) throw Error('upload')
      uploadId = start.uploadId
      for (let i = 0; i < image.data.length; i += chunkChars) {
        signal?.throwIfAborted()
        const offset = i / 4 * 3
        const contentBase64 = image.data.slice(i, i + chunkChars)
        const ack = await transport.call('agentSessionAttachment.uploadAppend', { uploadId, offset, contentBase64 })
        if (ack?.receivedBytes !== offset + Buffer.byteLength(contentBase64, 'base64')) throw Error('upload')
      }
      signal?.throwIfAborted()
      const stored = await transport.call('agentSessionAttachment.uploadCommit', { uploadId })
      const parts = stored?.path?.split(/[\\/]/)
      if (stored?.byteLength !== byteLength || !parts || !isAbsolute(stored.path) ||
          stored.path.length > 4096 || parts.at(-3) !== 'agent-session-attachments' ||
          parts.at(-2) !== uploadId || parts.at(-1) !== stored.name ||
          !stored.name || stored.name === '.' || stored.name === '..' || paths.includes(stored.path)) throw Error('upload')
      paths.push(stored.path)
    } catch {
      if (uploadId) await transport.call('agentSessionAttachment.uploadAbort', { uploadId }).catch(() => {})
      signal?.throwIfAborted()
      throw Error('upload')
    }
  }
  return paths
}

// agent.read projects one placeholder per image. Keep that exact projection
// for previous-turn hashes, but bind live replies and approvals to the real
// ordered attachment paths in the submitted journal message as well.
const projectedPrompt = (text, count) => text + '\n[image]'.repeat(count)

function imageMessage(row) {
  const body = row?.body
  if (body?.kind !== 'message' || body.role !== 'user' || row.shortened || row.textAppend ||
      !Array.isArray(body.blocks) || body.blocks.length < 2 || body.blocks.length > maxImages + 1) return
  const [first, ...refs] = body.blocks
  if (first?.type !== 'text' || typeof first.text !== 'string' || !first.text.trim() ||
      !refs.every(b => b?.type === 'image-ref' && typeof b.path === 'string' && b.path &&
        !Object.hasOwn(b, 'url'))) return
  return { text: projectedPrompt(first.text, refs.length), paths: refs.map(b => b.path) }
}

module.exports = { validateImages, uploadImages, imageMessage, projectedPrompt }
