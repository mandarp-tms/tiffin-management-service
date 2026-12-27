const router = require('express').Router()
const {
    getBillInfo,
    getPayment,
    submitPayment,
    getSubmissions,
    confirmTransaction,
    rejectTransaction,
    getPaymentsByCenter,
    recordPayment,
    getTransactions,
    listPayments,
    countPayments,
} = require('../controllers/payment.controller')
const authenticate = require('../middleware/auth.middleware')
const authorize = require('../middleware/role.middleware')

router.get('/list', authenticate, listPayments)
router.get('/count', authenticate, countPayments)
router.get('/bill-info', authenticate, getBillInfo)
router.get('/submissions', authenticate, authorize('admin', 'center'), getSubmissions)
router.post('/submit', authenticate, submitPayment)
router.post('/submissions/:txnId/confirm', authenticate, authorize('admin', 'center'), confirmTransaction)
router.post('/submissions/:txnId/reject', authenticate, authorize('admin', 'center'), rejectTransaction)
router.post('/:paymentId/transactions/:txnId/confirm', authenticate, authorize('admin', 'center'), confirmTransaction)
router.post('/:paymentId/transactions/:txnId/reject', authenticate, authorize('admin', 'center'), rejectTransaction)
router.get('/', authenticate, getPayment)
router.get('/center/:centerId', authenticate, authorize('admin', 'center'), getPaymentsByCenter)
router.post('/', authenticate, authorize('center'), recordPayment)
router.get('/:id/transactions', authenticate, getTransactions)

module.exports = router