const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const ServiceError = require('../utils/ServiceError')
const env = process.env.NODE_ENV || 'development'
const config = require('../config/config.json')[env] || {}

const ALLOWED_MIME_TYPES = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
}

const MAX_RECEIPT_BYTES = 2 * 1024 * 1024 // 2 MB after client-side compression

/**
 * Parse a base64 image data URI and return { dataUri, buffer, contentType, ext }.
 */
const parseBase64Image = (dataUri) => {
    if (typeof dataUri !== 'string' || !dataUri.trim()) {
        throw new ServiceError('VALIDATION_ERROR', 'Invalid proof image payload', 400)
    }

    const match = dataUri.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i)
    if (!match) {
        throw new ServiceError(
            'VALIDATION_ERROR',
            'Proof image must be a valid JPEG, PNG, or WebP base64 image',
            400
        )
    }

    const contentType = match[1].toLowerCase()
    const ext = ALLOWED_MIME_TYPES[contentType]
    const cleanBase64 = match[2].replace(/\s/g, '')
    const buffer = Buffer.from(cleanBase64, 'base64')

    if (!buffer.length) {
        throw new ServiceError('VALIDATION_ERROR', 'Uploaded proof image is empty', 400)
    }
    if (buffer.length > MAX_RECEIPT_BYTES) {
        throw new ServiceError(
            'FILE_TOO_LARGE',
            'Receipt image exceeds 2 MB limit. Please upload a smaller or compressed screenshot.',
            400
        )
    }

    return {
        dataUri: `data:${contentType};base64,${cleanBase64}`,
        buffer,
        contentType,
        ext,
    }
}

/**
 * Upload receipt image to Cloudinary using signed REST upload (no external SDK required).
 * Uses binary Blob instead of base64 text to cut upload payload size by ~33%.
 */
const uploadToCloudinary = async ({ buffer, contentType, ext, folder, publicId }) => {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME
    const apiKey = process.env.CLOUDINARY_API_KEY
    const apiSecret = process.env.CLOUDINARY_API_SECRET

    const timestamp = Math.floor(Date.now() / 1000)

    // Cloudinary signature: alphabetical params joined by '&' + apiSecret, then SHA-1
    const paramsToSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}`
    const signature = crypto
        .createHash('sha1')
        .update(paramsToSign + apiSecret)
        .digest('hex')

    const formData = new FormData()
    formData.append('file', new Blob([buffer], { type: contentType }), `${publicId}.${ext}`)
    formData.append('api_key', apiKey)
    formData.append('timestamp', String(timestamp))
    formData.append('folder', folder)
    formData.append('public_id', publicId)
    formData.append('signature', signature)

    const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
        method: 'POST',
        body: formData,
    })

    const result = await response.json()
    if (!response.ok || !result.secure_url) {
        const message = result?.error?.message || `Cloudinary upload failed (${response.status})`
        console.error('❌ Cloudinary upload error:', response.status, result)
        throw new ServiceError('UPLOAD_FAILED', message, 502)
    }

    return result.secure_url
}

/**
 * Local disk fallback for development when Cloudinary credentials are not set yet.
 */
const uploadToLocalDisk = async ({ objectPath, buffer, baseUrl }) => {
    const fullPath = path.join(process.cwd(), 'uploads', objectPath)
    await fs.promises.mkdir(path.dirname(fullPath), { recursive: true })
    await fs.promises.writeFile(fullPath, buffer)

    const cleanBase = baseUrl ? baseUrl.replace(/\/$/, '') : ''
    return `${cleanBase}/uploads/${objectPath}`
}

/**
 * Upload a payment receipt image organized by center, month/year, user, and transaction ID.
 * Cloudinary folder: [CLOUDINARY_FOLDER_PREFIX/]{centerId}/{year}_{month}/u_{userId}
 * Public ID: {txnId}_{randomHex} (unguessable CDN URL)
 */
const uploadReceiptImage = async ({ base64Data, centerId, year, month, userId, txnId, baseUrl = '' }) => {
    const { buffer, contentType, ext } = parseBase64Image(base64Data)
    const paddedMonth = String(month).padStart(2, '0')
    const rawPrefix = process.env.CLOUDINARY_FOLDER_PREFIX ?? config.CLOUDINARY_FOLDER_PREFIX ?? ''
    const folderPrefix = String(rawPrefix).trim().replace(/^\/+|\/+$/g, '')
    const subFolder = `${centerId}/${year}_${paddedMonth}/u_${userId}`
    const folder = folderPrefix ? `${folderPrefix}/${subFolder}` : subFolder
    const publicId = `${txnId}_${crypto.randomBytes(4).toString('hex')}`

    const hasCloudinaryConfig =
        Boolean(process.env.CLOUDINARY_CLOUD_NAME) &&
        Boolean(process.env.CLOUDINARY_API_KEY) &&
        Boolean(process.env.CLOUDINARY_API_SECRET)

    if (hasCloudinaryConfig) {
        return uploadToCloudinary({ buffer, contentType, ext, folder, publicId })
    }

    if (process.env.NODE_ENV === 'production') {
        throw new ServiceError(
            'STORAGE_NOT_CONFIGURED',
            'Receipt storage (Cloudinary) is not configured on the server.',
            500
        )
    }

    console.warn('⚠️ Cloudinary env vars not found in .env. Falling back to local uploads folder.')
    const objectPath = `receipts/${centerId}/${year}_${paddedMonth}/user_${userId}/${txnId}.${ext}`
    return uploadToLocalDisk({ objectPath, buffer, baseUrl })
}

module.exports = {
    uploadReceiptImage,
}
