import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HEAD_PHONES,
  buildDailyHeadReportParams,
  dailyHeadReportMessage,
  dailyHeadReportPhones,
  formatVs,
  headReplyAction,
  isHeadMemberPhone,
  overallStatus,
} from './messages.js';
import { shiftDateKey } from './metrics.js';

test('head member phones default to the four report numbers', () => {
  assert.deepEqual(dailyHeadReportPhones(), DEFAULT_HEAD_PHONES);
  assert.equal(isHeadMemberPhone('916363124639'), true);
  assert.equal(isHeadMemberPhone('7022277193'), true);
  assert.equal(isHeadMemberPhone('9999999999'), false);
});

test('Approved and Take Action buttons map to report actions', () => {
  assert.equal(headReplyAction('Approved'), 'approved');
  assert.equal(headReplyAction(' take action '), 'take_action');
  assert.equal(headReplyAction('Take Action'), 'take_action');
  assert.equal(headReplyAction('hello'), '');
});

test('yesterday is compared with the previous 7-day average', () => {
  assert.equal(formatVs(42, 38), '7-day avg 38, +11%');
  assert.equal(formatVs(98000, 105000, { money: true }), '7-day avg Rs 1,05,000, -7%');
  assert.equal(shiftDateKey('2026-12-21', -1), '2026-12-20');
  assert.equal(shiftDateKey('2026-12-01', -1), '2026-11-30');
});

test('overall status flags weak collections, high returns, and pending orders', () => {
  assert.equal(
    overallStatus({
      deliveredAmount: 124500,
      avgDeliveredAmount: 112000,
      returnAmount: 4200,
      avgReturnAmount: 3100,
      paymentCollected: 98000,
      avgPaymentCollected: 105000,
      pendingOrders: 6,
    }),
    'Needs attention - returns up',
  );
  assert.equal(
    overallStatus({
      deliveredAmount: 90000,
      avgDeliveredAmount: 112000,
      returnAmount: 2000,
      avgReturnAmount: 3100,
      paymentCollected: 80000,
      avgPaymentCollected: 105000,
      pendingOrders: 12,
    }),
    'Needs attention - collections down, sales down, pending orders high',
  );
  assert.equal(
    overallStatus({
      deliveredAmount: 112000,
      avgDeliveredAmount: 112000,
      returnAmount: 3000,
      avgReturnAmount: 3100,
      paymentCollected: 105000,
      avgPaymentCollected: 105000,
      pendingOrders: 4,
    }),
    'On track',
  );
});

test('template params fill every daily head report variable', () => {
  const params = buildDailyHeadReportParams({
    reportDate: '2026-12-21',
    deliveredCount: 42,
    avgDeliveredCount: 38,
    deliveredAmount: 124500,
    avgDeliveredAmount: 112000,
    returnCount: 3,
    returnAmount: 4200,
    avgReturnAmount: 3100,
    paymentCollected: 98000,
    avgPaymentCollected: 105000,
    cashAmount: 32000,
    bankAmount: 61000,
    chequeAmount: 5000,
    pendingOrders: 6,
    outstandingAmount: 218400,
  });

  assert.equal(params.report_date.includes('2026'), true);
  assert.equal(params.delivered_count, '42');
  assert.equal(params.delivered_count_vs, '7-day avg 38, +11%');
  assert.equal(params.return_vs, '7-day avg Rs 3,100, +35%');
  assert.equal(params.payment_vs, '7-day avg Rs 1,05,000, -7%');
  assert.equal(params.overall_status, 'Needs attention - returns up');

  const message = dailyHeadReportMessage({
    reportDate: '2026-12-21',
    deliveredCount: 42,
    avgDeliveredCount: 38,
    deliveredAmount: 124500,
    avgDeliveredAmount: 112000,
    returnCount: 3,
    returnAmount: 4200,
    avgReturnAmount: 3100,
    paymentCollected: 98000,
    avgPaymentCollected: 105000,
    cashAmount: 32000,
    bankAmount: 61000,
    chequeAmount: 5000,
    pendingOrders: 6,
    outstandingAmount: 218400,
  });
  assert.equal(message.template, 'daily_head_status_v1');
  assert.deepEqual(message.phones, DEFAULT_HEAD_PHONES);
});
