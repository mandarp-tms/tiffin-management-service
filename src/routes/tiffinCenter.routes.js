const router = require('express').Router()
const {
    getCenters, getCenter, getCenterCustomers, createCenter, updateCenter, getUpiConfig, updateUpiConfig,
} = require('../controllers/tiffinCenter.controller')
const authenticate = require('../middleware/auth.middleware')
const authorize = require('../middleware/role.middleware')

router.get('/', authenticate, authorize('admin'), getCenters)
router.get('/:id', authenticate, getCenter)
router.get('/:id/customers', authenticate, authorize('admin', 'center'), getCenterCustomers)
router.get('/:id/upi-config', authenticate, getUpiConfig)
router.put('/:id/upi-config', authenticate, authorize('admin', 'center'), updateUpiConfig)
router.post('/', authenticate, authorize('admin'), createCenter)
router.patch('/:id', authenticate, authorize('admin'), updateCenter)

module.exports = router