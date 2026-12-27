const { Payment, TiffinEntry, TiffinCenter, User, sequelize } = require('../models')
const { sendNotification } = require('./notification.service')
const { uploadReceiptImage } = require('./storage.service')
const ServiceError = require('../utils/ServiceError')
const { Op, QueryTypes } = require('sequelize')

const roundMoney = (val) => Math.round((parseFloat(val) || 0) * 100) / 100

const sumConfirmedAmount = (transactions = []) => {
    return (transactions || [])
        .filter((tx) => !tx.status || tx.status === 'confirmed')
        .reduce((sum, tx) => sum + parseFloat(tx.amount || 0), 0)
}

const sumPendingAmount = (transactions = []) => {
    return (transactions || [])
        .filter((tx) => tx.status === 'pending')
        .reduce((sum, tx) => sum + parseFloat(tx.amount || 0), 0)
}

const mapTransactionDisplayStatus = (status) => {
    if (!status || status === 'confirmed' || status === 'paid') return 'paid'
    if (status === 'pending') return 'verifying'
    if (status === 'rejected') return 'rejected'
    return status
}

const deriveBillStatus = (totalDue, amountPaid) => {
    const due = parseFloat(totalDue || 0)
    const paid = parseFloat(amountPaid || 0)
    const balance = Math.max(0, due - paid)
    if (due > 0 && balance <= 0) return 'paid'
    if (paid > 0) return 'partial'
    return 'unpaid'
}

const formatTransaction = (tx = {}) => ({
    ...tx,
    id: tx.id || '',
    amount: roundMoney(tx.amount),
    method: tx.method || '',
    app: tx.app || '',
    reference: tx.reference || '',
    proofUrl: tx.proofUrl || '',
    status: tx.status || 'confirmed',
    submittedAt: tx.submittedAt || tx.paidAt || '',
    paidAt: tx.paidAt || tx.submittedAt || '',
    note: tx.note || '',
    recordedBy: tx.recordedBy ?? 0,
    recordedByName: tx.recordedByName || '',
    reviewedBy: tx.reviewedBy || '',
    reviewedAt: tx.reviewedAt || '',
    rejectReason: tx.rejectReason || '',
})

const formatSubmission = (tx, payment) => ({
    id: tx.id || '',
    paymentId: payment.id ?? 0,
    userId: Number(payment.userId) || 0,
    userName: payment.user?.name || 'Customer',
    userAvatar: payment.user?.avatar || '👤',
    centerId: Number(payment.centerId) || 0,
    periodMonth: Number(payment.periodMonth) || 0,
    periodYear: Number(payment.periodYear) || 0,
    amount: roundMoney(tx.amount),
    utr: tx.reference || '',
    app: tx.app || (tx.method ? tx.method.toUpperCase() : 'UPI'),
    proofUrl: tx.proofUrl || '',
    status: tx.status || 'confirmed',
    createdAt: tx.submittedAt || tx.paidAt || '',
    note: tx.note || '',
    rejectReason: tx.rejectReason || '',
    reviewedAt: tx.reviewedAt || '',
    reviewedBy: tx.reviewedBy || '',
})

const calculateTotalDue = async (userId, centerId, month, year) => {
    const y = parseInt(year, 10)
    const m = parseInt(month, 10)
    const start = `${y}-${String(m).padStart(2, '0')}-01`
    const lastDay = new Date(y, m, 0).getDate()
    const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`

    const result = await TiffinEntry.sum('amount', {
        where: {
            userId,
            centerId,
            entryDate: { [Op.between]: [start, end] },
            status: 'approved',
            isNoTiffin: false,
            isDeleted: false,
        },
    })

    return parseFloat(result || 0)
}

const formatBill = (payment, fallback = {}) => {
    if (!payment) {
        const totalDue = roundMoney(fallback.totalDue)
        return {
            id: 0,
            userId: Number(fallback.userId) || 0,
            centerId: Number(fallback.centerId) || 0,
            periodMonth: Number(fallback.month) || 0,
            periodYear: Number(fallback.year) || 0,
            totalDue,
            amountPaid: 0,
            balanceDue: totalDue,
            status: 'unpaid',
            paymentMethod: '',
            paymentReference: '',
            paidAt: '',
            transactions: [],
        }
    }

    const totalDue = roundMoney(payment.totalDue)
    const amountPaid = roundMoney(payment.amountPaid)
    return {
        id: payment.id ?? 0,
        userId: Number(payment.userId) || 0,
        centerId: Number(payment.centerId) || 0,
        periodMonth: Number(payment.periodMonth) || 0,
        periodYear: Number(payment.periodYear) || 0,
        totalDue,
        amountPaid,
        balanceDue: roundMoney(Math.max(0, totalDue - amountPaid)),
        status: payment.status || 'unpaid',
        paymentMethod: payment.paymentMethod || '',
        paymentReference: payment.paymentReference || '',
        paidAt: payment.paidAt || '',
        transactions: (payment.transactions || []).map(formatTransaction),
    }
}

const getBillInfo = async ({ userId, centerId, requester }) => {
    let targetUserId = userId
    let targetCenterId = centerId

    if (requester?.role === 'user') {
        targetUserId = requester.id
        targetCenterId = requester.centerId || targetCenterId
    } else if (requester?.role === 'center') {
        targetCenterId = requester.centerId
    }

    if (!targetUserId || !targetCenterId) {
        throw new ServiceError('VALIDATION_ERROR', 'userId and centerId are required', 400)
    }

    const [tiffinTotals, payments, center] = await Promise.all([
        sequelize.query(
            `SELECT
                EXTRACT(YEAR FROM entry_date)::int AS year,
                EXTRACT(MONTH FROM entry_date)::int AS month,
                COALESCE(SUM(amount), 0) AS total_due
             FROM tiffin_entries
             WHERE user_id = :userId
               AND center_id = :centerId
               AND status = 'approved'
               AND is_no_tiffin = false
               AND is_deleted = false
             GROUP BY year, month`,
            {
                replacements: { userId: targetUserId, centerId: targetCenterId },
                type: QueryTypes.SELECT,
            }
        ),
        Payment.findAll({
            where: {
                userId: targetUserId,
                centerId: targetCenterId,
                isDeleted: false,
            },
            attributes: ['periodMonth', 'periodYear', 'transactions'],
        }),
        TiffinCenter.findOne({
            where: { id: targetCenterId, isDeleted: false },
            attributes: ['id', 'name', 'upiId', 'upiPayeeName', 'phone', 'paymentMode'],
        }),
    ])

    const monthMap = new Map()

    for (const row of tiffinTotals) {
        const year = Number(row.year)
        const month = Number(row.month)
        const key = `${year}-${month}`
        monthMap.set(key, {
            year,
            month,
            totalDue: roundMoney(row.total_due),
            amountPaid: 0,
        })
    }

    for (const payment of payments) {
        const year = Number(payment.periodYear)
        const month = Number(payment.periodMonth)
        const key = `${year}-${month}`
        const paid = roundMoney(sumConfirmedAmount(payment.transactions))
        if (monthMap.has(key)) {
            monthMap.get(key).amountPaid = roundMoney(monthMap.get(key).amountPaid + paid)
        } else {
            monthMap.set(key, { year, month, totalDue: 0, amountPaid: paid })
        }
    }

    const months = Array.from(monthMap.values())
        .map(({ year, month, totalDue, amountPaid }) => {
            const pendingAmount = roundMoney(Math.max(0, totalDue - amountPaid))
            const label = new Date(year, month - 1, 1).toLocaleString('en-IN', {
                month: 'long',
                year: 'numeric',
            })
            return {
                month: Number(month) || 0,
                year: Number(year) || 0,
                label: label || '',
                total_due: roundMoney(totalDue),
                amount_paid: roundMoney(amountPaid),
                pending_amount: roundMoney(pendingAmount),
            }
        })
        .filter((item) => item.pending_amount > 0)
        .sort((a, b) => (b.year - a.year) || (b.month - a.month))

    const totalPendingAmount = roundMoney(
        months.reduce((sum, item) => sum + item.pending_amount, 0)
    )

    return {
        total_pending_amount: totalPendingAmount,
        months,
        center: center
            ? {
                centerId: String(center.id ?? ''),
                centerName: center.name || '',
                upiId: center.upiId || '',
                payeeName: center.upiPayeeName || center.name || '',
                phone: center.phone || '',
                paymentMode: center.paymentMode || 'upi_direct',
            }
            : {
                centerId: '',
                centerName: '',
                upiId: '',
                payeeName: '',
                phone: '',
                paymentMode: '',
            },
    }
}

const formatMonthShort = (year, month) => (
    new Date(year, month - 1, 1).toLocaleString('en-IN', { month: 'short', year: 'numeric' })
)

const computeFifoAllocations = (months, amount) => {
    let remaining = roundMoney(amount)
    const allocations = []

    for (const item of months) {
        if (remaining <= 0) break
        if (item.pendingAmount <= 0) continue

        const applyAmount = roundMoney(Math.min(remaining, item.pendingAmount))
        if (applyAmount > 0) {
            allocations.push({
                year: item.year,
                month: item.month,
                amount: applyAmount,
            })
            remaining = roundMoney(remaining - applyAmount)
        }
    }

    return { allocations, remaining }
}

const getPendingMonthsFifo = async ({ userId, centerId, transaction, lock = false, existingRow = null }) => {
    const [tiffinTotals, paymentRows] = await Promise.all([
        sequelize.query(
            `SELECT
                EXTRACT(YEAR FROM entry_date)::int AS year,
                EXTRACT(MONTH FROM entry_date)::int AS month,
                COALESCE(SUM(amount), 0) AS total_due
             FROM tiffin_entries
             WHERE user_id = :userId
               AND center_id = :centerId
               AND status = 'approved'
               AND is_no_tiffin = false
               AND is_deleted = false
             GROUP BY year, month
             ORDER BY year ASC, month ASC`,
            {
                replacements: { userId, centerId },
                type: QueryTypes.SELECT,
                transaction,
            }
        ),
        Payment.findAll({
            where: {
                userId,
                centerId,
                isDeleted: false,
            },
            order: [['periodYear', 'ASC'], ['periodMonth', 'ASC']],
            transaction,
            lock: transaction && lock ? transaction.LOCK.UPDATE : undefined,
        }),
    ])

    const monthMap = new Map()

    for (const row of tiffinTotals) {
        const year = Number(row.year)
        const month = Number(row.month)
        const key = `${year}-${month}`
        monthMap.set(key, {
            year,
            month,
            totalDue: roundMoney(row.total_due),
            amountPaid: 0,
            payment: null,
        })
    }

    for (const row of paymentRows) {
        const year = Number(row.periodYear)
        const month = Number(row.periodMonth)
        const key = `${year}-${month}`
        const resolvedRow = (existingRow && String(existingRow.id) === String(row.id)) ? existingRow : row
        const paid = roundMoney(sumConfirmedAmount(resolvedRow.transactions))
        if (monthMap.has(key)) {
            const entry = monthMap.get(key)
            entry.amountPaid = roundMoney(entry.amountPaid + paid)
            entry.payment = resolvedRow
        } else {
            monthMap.set(key, {
                year,
                month,
                totalDue: 0,
                amountPaid: paid,
                payment: resolvedRow,
            })
        }
    }

    const months = Array.from(monthMap.values())
        .map((entry) => ({
            ...entry,
            pendingAmount: roundMoney(Math.max(0, entry.totalDue - entry.amountPaid)),
        }))
        .filter((entry) => entry.pendingAmount > 0)
        .sort((a, b) => (a.year - b.year) || (a.month - b.month))

    const totalPending = roundMoney(months.reduce((sum, item) => sum + item.pendingAmount, 0))
    return { months, totalPending }
}

const getPayment = async ({ userId, centerId, month, year, requester }) => {
    let targetUserId = userId
    let targetCenterId = centerId

    if (requester?.role === 'user') {
        targetUserId = requester.id
        targetCenterId = requester.centerId || targetCenterId
    } else if (requester?.role === 'center') {
        targetCenterId = requester.centerId
    }

    if (!targetUserId || !targetCenterId || !month || !year) {
        throw new ServiceError('VALIDATION_ERROR', 'userId, centerId, month, year are required', 400)
    }

    const parsedMonth = parseInt(month, 10)
    const parsedYear = parseInt(year, 10)

    const [totalDue, payment] = await Promise.all([
        calculateTotalDue(targetUserId, targetCenterId, parsedMonth, parsedYear),
        Payment.findOne({
            where: {
                userId: targetUserId,
                centerId: targetCenterId,
                periodMonth: parsedMonth,
                periodYear: parsedYear,
                isDeleted: false,
            },
        }),
    ])

    // Keep bill totalDue & status synced with latest approved tiffins & confirmed transactions
    if (payment) {
        const confirmedPaid = sumConfirmedAmount(payment.transactions)
        const nextStatus = deriveBillStatus(totalDue, confirmedPaid)
        if (
            parseFloat(payment.totalDue) !== totalDue ||
            parseFloat(payment.amountPaid) !== confirmedPaid ||
            payment.status !== nextStatus
        ) {
            payment.totalDue = totalDue
            payment.amountPaid = confirmedPaid
            payment.status = nextStatus
            await payment.save()
        }
    }

    return formatBill(payment, {
        userId: targetUserId,
        centerId: targetCenterId,
        month: parsedMonth,
        year: parsedYear,
        totalDue,
    })
}

const submitPayment = async ({
    userId,
    centerId,
    month,
    year,
    amount,
    utr,
    app,
    note,
    proofImage,
    baseUrl = '',
    requester,
}) => {
    let targetUserId = userId
    let targetCenterId = centerId

    if (requester?.role === 'user') {
        targetUserId = requester.id
        targetCenterId = requester.centerId || targetCenterId
    } else if (requester?.role === 'center') {
        targetCenterId = requester.centerId
    }

    const parsedAmount = roundMoney(amount)
    const trimmedUtr = (utr || '').trim()

    if (!targetUserId || !targetCenterId || !parsedAmount || !trimmedUtr) {
        throw new ServiceError('VALIDATION_ERROR', 'userId, centerId, amount and utr are required', 400)
    }
    if (month !== undefined && month !== null && month !== '') {
        const parsedMonthCheck = parseInt(month, 10)
        if (!parsedMonthCheck || parsedMonthCheck < 1 || parsedMonthCheck > 12) {
            throw new ServiceError('VALIDATION_ERROR', 'month must be between 1 and 12', 400)
        }
    }
    if (parsedAmount <= 0) {
        throw new ServiceError('VALIDATION_ERROR', 'Amount must be greater than 0', 400)
    }
    if (trimmedUtr.length < 10 || trimmedUtr.length > 50) {
        throw new ServiceError('VALIDATION_ERROR', 'UTR / UPI reference must be between 10 and 50 characters', 400)
    }

    // Run all pre-upload checks & reads in parallel
    const [customer, center, preFifo, duplicateRows] = await Promise.all([
        User.findOne({
            where: { id: targetUserId, isDeleted: false },
            attributes: ['id', 'name', 'avatar', 'centerId'],
        }),
        TiffinCenter.findOne({
            where: { id: targetCenterId, isDeleted: false },
            attributes: ['id', 'ownerId'],
        }),
        getPendingMonthsFifo({ userId: targetUserId, centerId: targetCenterId }),
        sequelize.query(
            `SELECT 1
             FROM payments
             WHERE center_id = :centerId
               AND is_deleted = false
               AND EXISTS (
                   SELECT 1
                   FROM jsonb_array_elements(COALESCE(transactions, '[]'::jsonb)) AS tx
                   WHERE LOWER(TRIM(COALESCE(tx->>'reference', ''))) = LOWER(:utr)
                     AND COALESCE(tx->>'status', 'confirmed') <> 'rejected'
               )
             LIMIT 1`,
            {
                replacements: { centerId: targetCenterId, utr: trimmedUtr },
                type: QueryTypes.SELECT,
            }
        ),
    ])

    if (!customer) throw new ServiceError('NOT_FOUND', 'Customer not found', 404)
    if (!center) throw new ServiceError('NOT_FOUND', 'Tiffin center not found', 404)
    if (duplicateRows.length > 0) {
        throw new ServiceError('DUPLICATE_UTR', 'This UTR / Transaction Reference has already been submitted.', 409)
    }

    // Validate against TOTAL pending balance across all months BEFORE uploading image
    if (preFifo.totalPending <= 0) {
        throw new ServiceError('NO_PENDING_BALANCE', 'No pending balance found for this customer', 400)
    }
    if (parsedAmount > preFifo.totalPending) {
        throw new ServiceError(
            'AMOUNT_EXCEEDS_BALANCE',
            `Amount exceeds total pending balance of ₹${preFifo.totalPending}`,
            400
        )
    }

    const preOldest = preFifo.months[0]
    const txnId = `txn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`

    // Upload proof screenshot if provided
    let proofUrl = null
    if (proofImage) {
        proofUrl = await uploadReceiptImage({
            base64Data: proofImage,
            centerId: targetCenterId,
            year: preOldest.year,
            month: preOldest.month,
            userId: targetUserId,
            txnId,
            baseUrl,
        })
    }

    const nowIso = new Date().toISOString()

    const { payment, newTxn } = await sequelize.transaction(async (t) => {
        const fifo = await getPendingMonthsFifo({
            userId: targetUserId,
            centerId: targetCenterId,
            transaction: t,
            lock: true,
        })

        if (fifo.totalPending <= 0) {
            throw new ServiceError('NO_PENDING_BALANCE', 'No pending balance found for this customer', 400)
        }
        if (parsedAmount > fifo.totalPending) {
            throw new ServiceError(
                'AMOUNT_EXCEEDS_BALANCE',
                `Amount exceeds total pending balance of ₹${fifo.totalPending}`,
                400
            )
        }

        // Always anchor submission on the OLDEST pending month (FIFO)
        const targetEntry = fifo.months[0]
        const { allocations } = computeFifoAllocations(fifo.months, parsedAmount)

        const txnEntry = {
            id: txnId,
            amount: parsedAmount,
            method: 'upi',
            app: app || 'UPI',
            reference: trimmedUtr,
            proofUrl,
            status: 'pending',
            submittedAt: nowIso,
            paidAt: nowIso,
            note: (note || '').trim(),
            allocations,
            recordedBy: null,
            recordedByName: null,
            reviewedBy: null,
            reviewedAt: null,
            rejectReason: null,
        }

        let payRow = targetEntry.payment
        if (payRow) {
            payRow.totalDue = targetEntry.totalDue
            payRow.transactions = [...(payRow.transactions || []), txnEntry]
            payRow.modifiedBy = requester?.id || targetUserId
            payRow.changed('transactions', true)
            await payRow.save({ transaction: t })
        } else {
            payRow = await Payment.create(
                {
                    userId: targetUserId,
                    centerId: targetCenterId,
                    periodMonth: targetEntry.month,
                    periodYear: targetEntry.year,
                    totalDue: targetEntry.totalDue,
                    amountPaid: 0,
                    status: 'unpaid',
                    transactions: [txnEntry],
                    createdBy: requester?.id || targetUserId,
                },
                { transaction: t }
            )
        }

        return { payment: payRow, newTxn: txnEntry }
    })

    if (center.ownerId) {
        sendNotification({
            userId: center.ownerId,
            type: 'payment_submitted',
            title: 'New Payment Submitted 💳',
            body: `${customer.name} submitted ₹${parsedAmount} via ${app || 'UPI'} (UTR: ${trimmedUtr})`,
            centerId: center.id,
            data: {
                type: 'PAYMENT_SUBMITTED',
                paymentId: payment.id,
                txnId,
                userId: customer.id,
                amount: parsedAmount,
            },
        }).catch((err) => console.error('Failed to send payment submission notification:', err))
    }

    payment.user = customer
    return formatSubmission(newTxn, payment)
}

const getSubmissions = async ({ centerId, userId, month, year, status, requester }) => {
    if (requester?.role && !['admin', 'center'].includes(requester.role)) {
        throw new ServiceError('FORBIDDEN', 'Only admin and center accounts can view submissions', 403)
    }

    let targetCenterId = centerId
    const targetUserId = userId

    if (requester?.role === 'center') {
        targetCenterId = requester.centerId
    }

    const where = { isDeleted: false }
    if (targetCenterId) where.centerId = parseInt(targetCenterId, 10)
    if (targetUserId) where.userId = parseInt(targetUserId, 10)
    if (month) where.periodMonth = parseInt(month, 10)
    if (year) where.periodYear = parseInt(year, 10)

    const payments = await Payment.findAll({
        where,
        include: [{ model: User, as: 'user', attributes: ['id', 'name', 'avatar', 'phone'] }],
    })

    const submissions = []
    for (const payment of payments) {
        const txns = payment.transactions || []
        for (const tx of txns) {
            // Include customer-submitted transactions (all UPI submissions or any tx with submittedAt/pending/rejected status)
            const isSubmission = tx.method === 'upi' || Boolean(tx.submittedAt) || tx.status === 'pending' || tx.status === 'rejected'
            if (!isSubmission) continue

            const formatted = formatSubmission(tx, payment)
            if (status && formatted.status !== status) continue
            submissions.push(formatted)
        }
    }

    submissions.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    return submissions
}

const findPaymentWithTxn = async ({ paymentId, txnId, transaction }) => {
    // Lock ONLY the Payment row (PostgreSQL forbids FOR UPDATE on LEFT OUTER JOIN)
    const payment = paymentId
        ? await Payment.findOne({
            where: { id: paymentId, isDeleted: false },
            transaction,
            lock: transaction ? transaction.LOCK.UPDATE : undefined,
        })
        : await Payment.findOne({
            where: {
                isDeleted: false,
                transactions: { [Op.contains]: [{ id: txnId }] },
            },
            transaction,
            lock: transaction ? transaction.LOCK.UPDATE : undefined,
        })

    if (!payment) {
        throw new ServiceError(
            'NOT_FOUND',
            paymentId ? 'Payment record not found' : 'Payment submission not found',
            404
        )
    }

    payment.user = await User.findByPk(payment.userId, {
        attributes: ['id', 'name', 'avatar'],
        transaction,
    })

    return payment
}

const confirmTransaction = async ({ paymentId, txnId, requester }) => {
    const reviewerName = requester?.name || requester?.username || 'Center Admin'
    const nowIso = new Date().toISOString()

    const { payment, updatedTxn, allocations, submittedAmount } = await sequelize.transaction(async (t) => {
        const payRow = await findPaymentWithTxn({ paymentId, txnId, transaction: t })

        if (requester?.role === 'center' && Number(payRow.centerId) !== Number(requester.centerId)) {
            throw new ServiceError('FORBIDDEN', 'You can only confirm payments for your own center', 403)
        }

        const originalTxns = [...(payRow.transactions || [])]
        const idx = originalTxns.findIndex((item) => String(item.id) === String(txnId))
        if (idx === -1) {
            throw new ServiceError('NOT_FOUND', 'Payment transaction not found', 404)
        }
        if (originalTxns[idx].status !== 'pending') {
            throw new ServiceError('CONFLICT', 'This payment submission has already been reviewed', 409)
        }

        const pendingTxn = originalTxns[idx]
        const totalSubmitted = roundMoney(pendingTxn.amount)

        // Re-compute FIFO allocation against LIVE balances across all pending months (oldest first)
        const fifo = await getPendingMonthsFifo({
            userId: payRow.userId,
            centerId: payRow.centerId,
            transaction: t,
            lock: true,
            existingRow: payRow,
        })

        const { allocations: fifoAllocations, remaining } = computeFifoAllocations(fifo.months, totalSubmitted)
        const payRowKey = `${Number(payRow.periodYear)}-${Number(payRow.periodMonth)}`

        // Map month entries by key so we can apply allocations cleanly
        const fifoByKey = new Map(
            fifo.months.map((item) => [`${item.year}-${item.month}`, item])
        )

        const appliedAllocations = [...fifoAllocations]
        if (remaining > 0) {
            // Preserve any unallocated remainder on the original payment row so no money is lost
            const existingOrig = appliedAllocations.find(
                (a) => `${a.year}-${a.month}` === payRowKey
            )
            if (existingOrig) {
                existingOrig.amount = roundMoney(existingOrig.amount + remaining)
            } else {
                appliedAllocations.push({
                    year: Number(payRow.periodYear),
                    month: Number(payRow.periodMonth),
                    amount: remaining,
                })
            }
        }

        const origAlloc = appliedAllocations.find((a) => `${a.year}-${a.month}` === payRowKey)
        let primaryUpdatedTxn = null
        let primaryPayment = payRow

        // Update original payment row first
        if (origAlloc) {
            primaryUpdatedTxn = {
                ...pendingTxn,
                amount: origAlloc.amount,
                submittedAmount: appliedAllocations.length > 1 ? totalSubmitted : undefined,
                allocations: appliedAllocations,
                status: 'confirmed',
                reviewedAt: nowIso,
                reviewedBy: reviewerName,
                recordedBy: requester.id,
                recordedByName: reviewerName,
                paidAt: nowIso,
            }
            originalTxns[idx] = primaryUpdatedTxn
        } else {
            // Original month was already settled before confirmation — remove the pending stub
            originalTxns.splice(idx, 1)
        }

        const origTotalDue = await calculateTotalDue(
            payRow.userId,
            payRow.centerId,
            payRow.periodMonth,
            payRow.periodYear
        )
        const origAmountPaid = roundMoney(sumConfirmedAmount(originalTxns))
        payRow.totalDue = origTotalDue
        payRow.amountPaid = origAmountPaid
        payRow.status = deriveBillStatus(origTotalDue, origAmountPaid)
        if (primaryUpdatedTxn) {
            payRow.paymentMethod = primaryUpdatedTxn.method || 'upi'
            payRow.paymentReference = primaryUpdatedTxn.reference || ''
            payRow.paidAt = nowIso
        }
        payRow.transactions = originalTxns
        payRow.modifiedBy = requester.id
        payRow.changed('transactions', true)
        await payRow.save({ transaction: t })

        // Apply remaining FIFO allocations to subsequent pending months
        for (const alloc of appliedAllocations) {
            const key = `${alloc.year}-${alloc.month}`
            if (key === payRowKey) continue

            const monthEntry = fifoByKey.get(key)
            const allocTxn = {
                id: `${pendingTxn.id}_alloc_${alloc.year}_${String(alloc.month).padStart(2, '0')}`,
                parentTxnId: pendingTxn.id,
                amount: alloc.amount,
                submittedAmount: totalSubmitted,
                method: pendingTxn.method || 'upi',
                app: pendingTxn.app || 'UPI',
                reference: pendingTxn.reference || '',
                proofUrl: pendingTxn.proofUrl || null,
                status: 'confirmed',
                submittedAt: pendingTxn.submittedAt || nowIso,
                paidAt: nowIso,
                reviewedAt: nowIso,
                reviewedBy: reviewerName,
                recordedBy: requester.id,
                recordedByName: reviewerName,
                note: pendingTxn.note || '',
            }

            let targetRow = monthEntry?.payment
            if (targetRow) {
                const nextTxns = [...(targetRow.transactions || []), allocTxn]
                const nextPaid = roundMoney(sumConfirmedAmount(nextTxns))
                const totalDue = monthEntry.totalDue
                targetRow.totalDue = totalDue
                targetRow.amountPaid = nextPaid
                targetRow.status = deriveBillStatus(totalDue, nextPaid)
                targetRow.paymentMethod = allocTxn.method
                targetRow.paymentReference = allocTxn.reference
                targetRow.paidAt = nowIso
                targetRow.transactions = nextTxns
                targetRow.modifiedBy = requester.id
                targetRow.changed('transactions', true)
                await targetRow.save({ transaction: t })
            } else {
                const totalDue = monthEntry?.totalDue ?? await calculateTotalDue(
                    payRow.userId,
                    payRow.centerId,
                    alloc.month,
                    alloc.year
                )
                targetRow = await Payment.create(
                    {
                        userId: payRow.userId,
                        centerId: payRow.centerId,
                        periodMonth: alloc.month,
                        periodYear: alloc.year,
                        totalDue,
                        amountPaid: alloc.amount,
                        status: deriveBillStatus(totalDue, alloc.amount),
                        paymentMethod: allocTxn.method,
                        paymentReference: allocTxn.reference,
                        paidAt: nowIso,
                        transactions: [allocTxn],
                        createdBy: requester.id,
                    },
                    { transaction: t }
                )
            }

            if (!primaryUpdatedTxn) {
                primaryUpdatedTxn = allocTxn
                primaryPayment = targetRow
                primaryPayment.user = payRow.user
            }
        }

        return {
            payment: primaryPayment,
            updatedTxn: primaryUpdatedTxn,
            allocations: appliedAllocations,
            submittedAmount: totalSubmitted,
        }
    })

    const allocationSummary = allocations
        .map((a) => `${formatMonthShort(a.year, a.month)}: ₹${a.amount}`)
        .join(', ')

    sendNotification({
        userId: payment.userId,
        type: 'payment_confirmed',
        title: 'Payment Confirmed ✅',
        body: allocations.length > 1
            ? `Your ₹${submittedAmount} payment (UTR: ${updatedTxn.reference}) has been verified (${allocationSummary}).`
            : `Your ₹${submittedAmount} payment (UTR: ${updatedTxn.reference}) has been verified.`,
        centerId: payment.centerId,
        data: {
            type: 'PAYMENT_CONFIRMED',
            paymentId: payment.id,
            txnId: updatedTxn.id,
            amount: submittedAmount,
            allocations,
        },
    }).catch((err) => console.error('Failed to send confirmation notification:', err))

    return {
        submission: {
            ...formatSubmission(updatedTxn, payment),
            amount: submittedAmount,
            allocations,
        },
        updatedBill: formatBill(payment),
        allocations,
    }
}

const rejectTransaction = async ({ paymentId, txnId, reason, requester }) => {
    const reviewerName = requester?.name || requester?.username || 'Center Admin'
    const nowIso = new Date().toISOString()
    const rejectReason = (reason || '').trim() || 'UTR reference not verified in bank records.'

    const { payment, updatedTxn } = await sequelize.transaction(async (t) => {
        const payRow = await findPaymentWithTxn({ paymentId, txnId, transaction: t })

        if (requester?.role === 'center' && Number(payRow.centerId) !== Number(requester.centerId)) {
            throw new ServiceError('FORBIDDEN', 'You can only reject payments for your own center', 403)
        }

        const txns = [...(payRow.transactions || [])]
        const idx = txns.findIndex((item) => String(item.id) === String(txnId))
        if (idx === -1) {
            throw new ServiceError('NOT_FOUND', 'Payment transaction not found', 404)
        }
        if (txns[idx].status !== 'pending') {
            throw new ServiceError('CONFLICT', 'This payment submission has already been reviewed', 409)
        }

        const updated = {
            ...txns[idx],
            status: 'rejected',
            rejectReason,
            reviewedAt: nowIso,
            reviewedBy: reviewerName,
        }
        txns[idx] = updated

        payRow.transactions = txns
        payRow.modifiedBy = requester.id
        payRow.changed('transactions', true)

        await payRow.save({ transaction: t })
        return { payment: payRow, updatedTxn: updated }
    })

    sendNotification({
        userId: payment.userId,
        type: 'payment_rejected',
        title: 'Payment Rejected ❌',
        body: `Your ₹${updatedTxn.amount} payment (UTR: ${updatedTxn.reference}) was rejected: ${rejectReason}`,
        centerId: payment.centerId,
        data: {
            type: 'PAYMENT_REJECTED',
            paymentId: payment.id,
            txnId: updatedTxn.id,
            reason: rejectReason,
        },
    }).catch((err) => console.error('Failed to send rejection notification:', err))

    return formatSubmission(updatedTxn, payment)
}

const getPaymentsByCenter = async ({ centerId, requester }) => {
    const targetCenterId = requester?.role === 'center' ? requester.centerId : centerId

    if (!targetCenterId) {
        throw new ServiceError('VALIDATION_ERROR', 'centerId is required', 400)
    }

    const [customers, tiffinTotals, payments] = await Promise.all([
        User.findAll({
            where: { centerId: targetCenterId, role: 'user', isDeleted: false },
            attributes: ['id', 'name', 'avatar', 'phone'],
            order: [['name', 'ASC']],
        }),
        sequelize.query(
            `SELECT user_id, COALESCE(SUM(amount), 0) AS total_due
             FROM tiffin_entries
             WHERE center_id = :centerId
               AND status = 'approved'
               AND is_no_tiffin = false
               AND is_deleted = false
             GROUP BY user_id`,
            {
                replacements: { centerId: targetCenterId },
                type: QueryTypes.SELECT,
            }
        ),
        Payment.findAll({
            where: { centerId: targetCenterId, isDeleted: false },
            attributes: ['userId', 'transactions'],
        }),
    ])

    const dueByUser = new Map()
    for (const row of tiffinTotals) {
        dueByUser.set(String(row.user_id), roundMoney(row.total_due))
    }

    const paidByUser = new Map()
    for (const payment of payments) {
        const key = String(payment.userId)
        const paid = roundMoney(sumConfirmedAmount(payment.transactions))
        paidByUser.set(key, roundMoney((paidByUser.get(key) || 0) + paid))
    }

    return customers.map((customer) => {
        const key = String(customer.id)
        const totalDue = dueByUser.get(key) || 0
        const amountPaid = paidByUser.get(key) || 0
        const balanceDue = roundMoney(Math.max(0, totalDue - amountPaid))
        const status = deriveBillStatus(totalDue, amountPaid)

        return {
            userId: customer.id ?? 0,
            userName: customer.name || '',
            avatar: customer.avatar || '',
            phone: customer.phone || '',
            totalDue,
            amountPaid,
            balanceDue,
            status: status || 'unpaid',
        }
    })
}

const recordPayment = async ({ userId, centerId, month, year, amount, method, reference, note, requester }) => {
    const targetCenterId = requester?.role === 'center' ? requester.centerId : centerId
    const parsedAmount = parseFloat(amount)
    const parsedMonth = parseInt(month, 10)
    const parsedYear = parseInt(year, 10)

    if (!userId || !targetCenterId || !parsedMonth || !parsedYear || !parsedAmount || !method) {
        throw new ServiceError('VALIDATION_ERROR', 'userId, centerId, month, year, amount, method are required', 400)
    }
    if (parsedAmount <= 0) {
        throw new ServiceError('VALIDATION_ERROR', 'Amount must be greater than 0', 400)
    }

    const totalDue = await calculateTotalDue(userId, targetCenterId, parsedMonth, parsedYear)
    const nowIso = new Date().toISOString()
    const reviewerName = requester.name || requester.username

    const payment = await sequelize.transaction(async (t) => {
        let payRow = await Payment.findOne({
            where: {
                userId,
                centerId: targetCenterId,
                periodMonth: parsedMonth,
                periodYear: parsedYear,
                isDeleted: false,
            },
            transaction: t,
            lock: t.LOCK.UPDATE,
        })

        const currentPaid = payRow ? sumConfirmedAmount(payRow.transactions) : 0
        const currentBalance = Math.max(0, totalDue - currentPaid)

        if (parsedAmount > currentBalance) {
            throw new ServiceError('AMOUNT_EXCEEDS_BALANCE', `Amount exceeds balance due ₹${currentBalance}`, 400)
        }

        const transaction = {
            id: `txn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            amount: parsedAmount,
            method,
            reference: reference || '',
            proofUrl: null,
            status: 'confirmed',
            submittedAt: nowIso,
            paidAt: nowIso,
            reviewedAt: nowIso,
            reviewedBy: reviewerName,
            note: note || '',
            recordedBy: requester.id,
            recordedByName: reviewerName,
        }

        const nextTxns = [...(payRow?.transactions || []), transaction]
        const newAmountPaid = sumConfirmedAmount(nextTxns)
        const newStatus = deriveBillStatus(totalDue, newAmountPaid)

        if (payRow) {
            payRow.totalDue = totalDue
            payRow.amountPaid = newAmountPaid
            payRow.status = newStatus
            payRow.paymentMethod = method
            payRow.paymentReference = reference || ''
            payRow.paidAt = nowIso
            payRow.transactions = nextTxns
            payRow.modifiedBy = requester.id
            payRow.changed('transactions', true)
            await payRow.save({ transaction: t })
        } else {
            payRow = await Payment.create(
                {
                    userId,
                    centerId: targetCenterId,
                    periodMonth: parsedMonth,
                    periodYear: parsedYear,
                    totalDue,
                    amountPaid: newAmountPaid,
                    status: newStatus,
                    paymentMethod: method,
                    paymentReference: reference || '',
                    paidAt: nowIso,
                    notes: note || '',
                    transactions: nextTxns,
                    createdBy: requester.id,
                },
                { transaction: t }
            )
        }

        return payRow
    })

    return formatBill(payment)
}

const getTransactions = async ({ paymentId, requester }) => {
    const payment = await Payment.findOne({ where: { id: paymentId, isDeleted: false } })
    if (!payment) {
        throw new ServiceError('NOT_FOUND', 'Payment record not found', 404)
    }
    if (requester?.role === 'user' && Number(payment.userId) !== Number(requester.id)) {
        throw new ServiceError('FORBIDDEN', 'You can only view your own transactions', 403)
    }
    if (requester?.role === 'center' && Number(payment.centerId) !== Number(requester.centerId)) {
        throw new ServiceError('FORBIDDEN', 'You can only view your center transactions', 403)
    }
    return [...(payment.transactions || [])]
        .sort((a, b) => new Date(b.paidAt || b.submittedAt || 0) - new Date(a.paidAt || a.submittedAt || 0))
        .map(formatTransaction)
}

const countPayments = async ({ userId, centerId, month }) => {
    const paymentWhere = { isDeleted: false }
    const tiffinWhere = { isDeleted: false, status: 'approved', isNoTiffin: false }

    if (userId) {
        paymentWhere.userId = userId
        tiffinWhere.userId = userId
    }
    if (centerId) {
        paymentWhere.centerId = centerId
        tiffinWhere.centerId = centerId
    }
    if (month) {
        const [y, m] = month.split('-')
        const parsedY = parseInt(y, 10)
        const parsedM = parseInt(m, 10)
        paymentWhere.periodYear = parsedY
        paymentWhere.periodMonth = parsedM

        const start = `${parsedY}-${String(parsedM).padStart(2, '0')}-01`
        const lastDay = new Date(parsedY, parsedM, 0).getDate()
        const end = `${parsedY}-${String(parsedM).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
        tiffinWhere.entryDate = { [Op.between]: [start, end] }
    }

    const [count, totalPaid, totalBilled, payments] = await Promise.all([
        Payment.count({ where: paymentWhere }),
        Payment.sum('amount_paid', { where: paymentWhere }),
        TiffinEntry.sum('amount', { where: tiffinWhere }),
        Payment.findAll({ where: paymentWhere, attributes: ['transactions'] }),
    ])

    const verifyingAmount = roundMoney(
        payments.reduce((sum, payment) => sum + sumPendingAmount(payment.transactions), 0)
    )
    const parsedPaid = roundMoney(totalPaid)
    const parsedBilled = roundMoney(totalBilled)

    return {
        count: Number(count) || 0,
        totalBilled: parsedBilled,
        totalPaid: parsedPaid,
        verifyingAmount,
        totalBalance: roundMoney(parsedBilled - parsedPaid),
    }
}

const listPayments = async ({ userId, centerId, month, page = 1, limit = 10 }) => {
    const where = { isDeleted: false }
    if (userId) where.userId = userId
    if (centerId) where.centerId = centerId
    if (month) {
        const [y, m] = month.split('-')
        where.periodYear = parseInt(y, 10)
        where.periodMonth = parseInt(m, 10)
    }

    const offset = (page - 1) * limit
    const rows = await Payment.findAll({
        where,
        order: [['periodYear', 'DESC'], ['periodMonth', 'DESC']],
        limit: parseInt(limit, 10),
        offset: parseInt(offset, 10),
    })

    return rows.map((payment) => {
        const bill = formatBill(payment)
        const transactions = (bill.transactions || []).map((tx) => ({
            ...tx,
            status: mapTransactionDisplayStatus(tx.status),
        }))
        return {
            ...bill,
            verifyingAmount: roundMoney(sumPendingAmount(bill.transactions)),
            transactions,
        }
    })
}

module.exports = {
    calculateTotalDue,
    getBillInfo,
    getPayment,
    submitPayment,
    getSubmissions,
    confirmTransaction,
    rejectTransaction,
    getPaymentsByCenter,
    recordPayment,
    getTransactions,
    countPayments,
    listPayments,
}
