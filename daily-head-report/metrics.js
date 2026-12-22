import { getFirestoreDB } from '../util/firebase.js';
import { getIstBoundariesForCalendarDate } from '../util/istDateBoundaries.js';
import { belongsToTenant, TENANTS } from '../util/tenantMiddleware.js';
import { getOutletOutstanding } from '../order/controllers/outletPaymentTransferController.js';
import { overallStatus } from './messages.js';

const TZ = 'Asia/Kolkata';
const OPEN_ORDER_STATUSES = ['pending', 'accepted', 'processing', 'dispatched'];
const PAYMENT_MODES = [
  { key: 'cash', modes: ['cash'] },
  { key: 'bank', modes: ['transfer by bank', 'bank', 'net banking', 'upi'] },
  { key: 'cheque', modes: ['cheque', 'check'] },
];

export const roundMoney = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const formatDateKey = (date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(date);

export const getYesterdayDateKey = (now = new Date()) => {
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return formatDateKey(yesterday);
};

export const shiftDateKey = (dateKey, days) => {
  const [year, month, day] = String(dateKey).split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export const reportTenantId = () =>
  String(process.env.DAILY_HEAD_REPORT_TENANT || TENANTS.NAANU_MILK).trim() || TENANTS.NAANU_MILK;

const firestoreRowMatchesTenant = (data, tenantId, tenantOutletIds) => {
  if (!tenantId) return true;
  if (belongsToTenant(data?.tenantId, tenantId)) return true;
  const outletId = data?.outletId || data?.OutletID || '';
  return Boolean(tenantOutletIds && outletId && tenantOutletIds.has(outletId));
};

const collectTenantOutletIds = (outletsSnap, tenantId) => {
  const ids = new Set();
  outletsSnap.forEach((doc) => {
    if (belongsToTenant(doc.data()?.tenantId, tenantId)) ids.add(doc.id);
  });
  return ids;
};

const mapPaymentMode = (paymentMode) => {
  const normalized = String(paymentMode || '').trim().toLowerCase();
  for (const item of PAYMENT_MODES) {
    if (item.modes.some((mode) => normalized === mode || normalized.includes(mode))) {
      return item.key;
    }
  }
  return '';
};

const average = (values) => {
  if (!values.length) return 0;
  return roundMoney(values.reduce((sum, value) => sum + (Number(value) || 0), 0) / values.length);
};

async function loadTenantContext(tenantId) {
  const db = getFirestoreDB();
  const outletsSnap = await db.collection('outlets').get();
  return {
    db,
    outletsSnap,
    tenantOutletIds: collectTenantOutletIds(outletsSnap, tenantId),
  };
}

export async function summarizeDay(businessDate, tenantId, context) {
  const { db, tenantOutletIds } = context;
  const { dayStartTimestamp, dayEndTimestamp } = getIstBoundariesForCalendarDate(businessDate);

  const [deliveredSnap, returnsSnap, paymentsSnap] = await Promise.all([
    db
      .collection('orders')
      .where('status', '==', 'delivered')
      .where('deliveredDate', '>=', dayStartTimestamp)
      .where('deliveredDate', '<=', dayEndTimestamp)
      .get(),
    db
      .collection('returns')
      .where('status', '==', 'collected')
      .where('collectedDate', '>=', dayStartTimestamp)
      .where('collectedDate', '<=', dayEndTimestamp)
      .get(),
    db
      .collection('payments')
      .where('status', '==', 'approved')
      .where('paymentDate', '>=', dayStartTimestamp)
      .where('paymentDate', '<=', dayEndTimestamp)
      .get(),
  ]);

  let deliveredCount = 0;
  let deliveredAmount = 0;
  deliveredSnap.forEach((doc) => {
    const data = doc.data() || {};
    if (!firestoreRowMatchesTenant(data, tenantId, tenantOutletIds)) return;
    deliveredCount += 1;
    deliveredAmount += parseFloat(data['total amount'] || data.totalAmount || 0);
  });

  let returnCount = 0;
  let returnAmount = 0;
  returnsSnap.forEach((doc) => {
    const data = doc.data() || {};
    if (!firestoreRowMatchesTenant(data, tenantId, tenantOutletIds)) return;
    returnCount += 1;
    returnAmount += parseFloat(data.totalAmount || 0);
  });

  const payments = { cash: 0, bank: 0, cheque: 0 };
  const countedIds = new Set();
  paymentsSnap.forEach((doc) => {
    if (countedIds.has(doc.id)) return;
    const data = doc.data() || {};
    if (data.paymentType === 'opening_balance') return;
    if (String(data.status || '').toLowerCase() !== 'approved') return;
    if (!firestoreRowMatchesTenant(data, tenantId, tenantOutletIds)) return;
    countedIds.add(doc.id);
    const mode = mapPaymentMode(data.paymentMode);
    if (!mode) return;
    payments[mode] += parseFloat(data.amount || 0);
  });

  const cashAmount = roundMoney(payments.cash);
  const bankAmount = roundMoney(payments.bank);
  const chequeAmount = roundMoney(payments.cheque);

  return {
    businessDate,
    deliveredCount,
    deliveredAmount: roundMoney(deliveredAmount),
    returnCount,
    returnAmount: roundMoney(returnAmount),
    cashAmount,
    bankAmount,
    chequeAmount,
    paymentCollected: roundMoney(cashAmount + bankAmount + chequeAmount),
  };
}

async function currentPendingOrders(db, tenantId, tenantOutletIds) {
  const snaps = await Promise.all(
    OPEN_ORDER_STATUSES.map((status) => db.collection('orders').where('status', '==', status).get()),
  );
  let count = 0;
  for (const snap of snaps) {
    snap.forEach((doc) => {
      const data = doc.data() || {};
      if (!firestoreRowMatchesTenant(data, tenantId, tenantOutletIds)) return;
      count += 1;
    });
  }
  return count;
}

async function currentOutstanding(db, tenantId, tenantOutletIds, outletsSnap) {
  const snap = await db.collection('outlet_payments').get();
  const outletDataById = {};
  outletsSnap.forEach((doc) => {
    outletDataById[doc.id] = doc.data() || {};
  });

  const amounts = await Promise.all(
    snap.docs.map(async (doc) => {
      const data = doc.data() || {};
      const matches = firestoreRowMatchesTenant({ ...data, outletId: doc.id }, tenantId, tenantOutletIds);
      if (!matches) return 0;
      const outstanding = await getOutletOutstanding(
        db,
        doc.id,
        data,
        outletDataById[doc.id] || null,
      );
      return Number.isFinite(outstanding) && outstanding > 0 ? outstanding : 0;
    }),
  );

  return roundMoney(amounts.reduce((sum, value) => sum + value, 0));
}

export async function buildDailyHeadReportMetrics(reportDate = getYesterdayDateKey()) {
  const tenantId = reportTenantId();
  const context = await loadTenantContext(tenantId);
  const previousDates = Array.from({ length: 7 }, (_, index) => shiftDateKey(reportDate, -(index + 1)));

  const [yesterday, ...previousDays] = await Promise.all([
    summarizeDay(reportDate, tenantId, context),
    ...previousDates.map((dateKey) => summarizeDay(dateKey, tenantId, context)),
  ]);

  const [pendingOrders, outstandingAmount] = await Promise.all([
    currentPendingOrders(context.db, tenantId, context.tenantOutletIds),
    currentOutstanding(context.db, tenantId, context.tenantOutletIds, context.outletsSnap),
  ]);

  const metrics = {
    reportDate,
    tenantId,
    deliveredCount: yesterday.deliveredCount,
    deliveredAmount: yesterday.deliveredAmount,
    returnCount: yesterday.returnCount,
    returnAmount: yesterday.returnAmount,
    cashAmount: yesterday.cashAmount,
    bankAmount: yesterday.bankAmount,
    chequeAmount: yesterday.chequeAmount,
    paymentCollected: yesterday.paymentCollected,
    pendingOrders,
    outstandingAmount,
    avgDeliveredCount: average(previousDays.map((day) => day.deliveredCount)),
    avgDeliveredAmount: average(previousDays.map((day) => day.deliveredAmount)),
    avgReturnAmount: average(previousDays.map((day) => day.returnAmount)),
    avgPaymentCollected: average(previousDays.map((day) => day.paymentCollected)),
    previousDates,
  };
  metrics.overallStatus = overallStatus(metrics);
  return metrics;
}
