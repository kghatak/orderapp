/** Daily head-member WhatsApp report: phones, template params, and button replies. */

export const DEFAULT_HEAD_PHONES = [
  '6363124639',
  '7022277193',
  '9653530327',
  '9812712739',
];

export const DAILY_HEAD_REPORT_TEMPLATE = 'daily_head_status_v1';

export const TEMPLATE_BODY = [
  'Daily Status Report',
  'Date: {{report_date}}',
  '',
  'Yesterday vs last 7-day average',
  '',
  'Delivered orders: {{delivered_count}} ({{delivered_count_vs}})',
  'Delivered amount: {{delivered_amount}} ({{delivered_amount_vs}})',
  'Returns: {{return_count}} orders, {{return_amount}} ({{return_vs}})',
  'Payments collected: {{payment_collected}} ({{payment_vs}})',
  'Cash: {{cash_amount}} | Bank/UPI: {{bank_amount}} | Cheque: {{cheque_amount}}',
  'Pending orders: {{pending_orders}}',
  'Outstanding: {{outstanding_amount}}',
  '',
  'Overall: {{overall_status}}',
  '',
  "Please review yesterday's numbers and choose an action.",
].join('\n');

export const TEMPLATE_EXAMPLES = {
  report_date: '21 Dec 2026',
  delivered_count: '42',
  delivered_count_vs: '7-day avg 38, +11%',
  delivered_amount: 'Rs 1,24,500',
  delivered_amount_vs: '7-day avg Rs 1,12,000, +11%',
  return_count: '3',
  return_amount: 'Rs 4,200',
  return_vs: '7-day avg Rs 3,100, +35%',
  payment_collected: 'Rs 98,000',
  payment_vs: '7-day avg Rs 1,05,000, -7%',
  cash_amount: 'Rs 32,000',
  bank_amount: 'Rs 61,000',
  cheque_amount: 'Rs 5,000',
  pending_orders: '6',
  outstanding_amount: 'Rs 2,18,400',
  overall_status: 'Needs attention - returns up, collections down',
};

const APPROVED_REPLIES = new Set(['approved', 'approve']);
const TAKE_ACTION_REPLIES = new Set(['take action', 'takeaction', 'action']);

export function dailyHeadReportPhones() {
  const raw = process.env.DAILY_HEAD_REPORT_PHONES;
  if (!raw || !String(raw).trim()) return [...DEFAULT_HEAD_PHONES];
  const phones = String(raw)
    .split(/[,;\s]+/)
    .map((value) => value.replace(/\D/g, '').slice(-10))
    .filter((value) => value.length === 10);
  return phones.length ? [...new Set(phones)] : [...DEFAULT_HEAD_PHONES];
}

export function dailyHeadReportTemplate() {
  return String(process.env.DAILY_HEAD_REPORT_TEMPLATE || DAILY_HEAD_REPORT_TEMPLATE).trim();
}

export function phoneLast10(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

export function isHeadMemberPhone(phone) {
  const last10 = phoneLast10(phone);
  return last10.length === 10 && dailyHeadReportPhones().includes(last10);
}

export function headReplyAction(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (APPROVED_REPLIES.has(value)) return 'approved';
  if (TAKE_ACTION_REPLIES.has(value)) return 'take_action';
  return '';
}

export function formatInr(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return 'Rs 0';
  const formatted = new Intl.NumberFormat('en-IN', {
    maximumFractionDigits: 2,
    minimumFractionDigits: 0,
  }).format(amount);
  return `Rs ${formatted}`;
}

export function formatCount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '0';
  return amount.toLocaleString('en-IN', { maximumFractionDigits: 1 });
}

export function formatReportDate(dateKey) {
  const [year, month, day] = String(dateKey || '').split('-').map(Number);
  if (!year || !month || !day) return String(dateKey || '—');
  const noonUtc = new Date(Date.UTC(year, month - 1, day, 6, 30, 0));
  return noonUtc.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function percentChange(current, average) {
  const now = Number(current) || 0;
  const base = Number(average) || 0;
  if (base === 0) return now > 0 ? 100 : 0;
  return Math.round(((now - base) / base) * 100);
}

export function formatVs(current, average, { money = false } = {}) {
  const avgText = money ? formatInr(average) : formatCount(average);
  const pct = percentChange(current, average);
  const sign = pct > 0 ? '+' : '';
  return `7-day avg ${avgText}, ${sign}${pct}%`;
}

export function overallStatus({
  deliveredAmount,
  avgDeliveredAmount,
  returnAmount,
  avgReturnAmount,
  paymentCollected,
  avgPaymentCollected,
  pendingOrders,
}) {
  const flags = [];
  if ((Number(returnAmount) || 0) > 0 && (Number(returnAmount) || 0) > (Number(avgReturnAmount) || 0) * 1.25) {
    flags.push('returns up');
  }
  if ((Number(avgPaymentCollected) || 0) > 0 && (Number(paymentCollected) || 0) < (Number(avgPaymentCollected) || 0) * 0.85) {
    flags.push('collections down');
  }
  if ((Number(avgDeliveredAmount) || 0) > 0 && (Number(deliveredAmount) || 0) < (Number(avgDeliveredAmount) || 0) * 0.85) {
    flags.push('sales down');
  }
  if ((Number(pendingOrders) || 0) >= 10) {
    flags.push('pending orders high');
  }
  return flags.length ? `Needs attention - ${flags.join(', ')}` : 'On track';
}

export function buildDailyHeadReportParams(metrics) {
  return {
    report_date: formatReportDate(metrics.reportDate),
    delivered_count: formatCount(metrics.deliveredCount),
    delivered_count_vs: formatVs(metrics.deliveredCount, metrics.avgDeliveredCount),
    delivered_amount: formatInr(metrics.deliveredAmount),
    delivered_amount_vs: formatVs(metrics.deliveredAmount, metrics.avgDeliveredAmount, { money: true }),
    return_count: formatCount(metrics.returnCount),
    return_amount: formatInr(metrics.returnAmount),
    return_vs: formatVs(metrics.returnAmount, metrics.avgReturnAmount, { money: true }),
    payment_collected: formatInr(metrics.paymentCollected),
    payment_vs: formatVs(metrics.paymentCollected, metrics.avgPaymentCollected, { money: true }),
    cash_amount: formatInr(metrics.cashAmount),
    bank_amount: formatInr(metrics.bankAmount),
    cheque_amount: formatInr(metrics.chequeAmount),
    pending_orders: formatCount(metrics.pendingOrders),
    outstanding_amount: formatInr(metrics.outstandingAmount),
    overall_status: metrics.overallStatus || overallStatus(metrics),
  };
}

export function dailyHeadReportMessage(metrics) {
  return {
    template: dailyHeadReportTemplate(),
    phones: dailyHeadReportPhones(),
    params: buildDailyHeadReportParams(metrics),
  };
}

export function confirmationText(action, reportDateLabel) {
  if (action === 'approved') {
    return `Approved. Yesterday's report for ${reportDateLabel} is marked as reviewed.`;
  }
  if (action === 'take_action') {
    return `Take Action recorded for ${reportDateLabel}. Please reply with the outlet or issue that needs attention.`;
  }
  return `Details saved for the ${reportDateLabel} report.`;
}
