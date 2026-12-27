const express = require('express')
const path = require('path')
const cors = require('cors')
const helmet = require('helmet')
const morgan = require('morgan')
const corsOptions = require('./cors')
const { decryptRequest, encryptResponse } = require('../middleware/encryption.middleware')

const createApp = () => {
    const app = express()

    app.use(helmet({
        crossOriginResourcePolicy: { policy: 'cross-origin' },
    }))
    app.use(cors(corsOptions))   // handles both preflight + actual requests
    app.use(morgan('dev'))
    app.use(express.json({ limit: '5mb' }))
    app.use(express.urlencoded({ extended: true, limit: '5mb' }))

    // Serve local fallback uploaded receipt images if Firebase Storage is unavailable in dev
    app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')))

    app.use(decryptRequest)
    app.use(encryptResponse)

    return app
}

module.exports = createApp