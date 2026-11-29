import { SupplierWhatsAppReply } from '../../milk/models/SupplierWhatsAppReply.js';
import { connectEventOrderMongo, isEventOrderMongoConnected } from '../config/eventOrderDb.js';
import { getEventOrderModel } from '../models/EventOrder.js';
import { computeReminder, orderReminderDate, reminderSettingsFor } from '../eventOrderMath.js';
import { customerReplyAction, eventOrderStaffPhones, statusForCustomerReply } from './messages.js';
import { sendStaffForCustomerReply } from './sendEventOrderWhatsApp.js';

function phoneLast10(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

function pushAudit(order, detail) {
  order.audit.push({
    action: 'whatsapp',
    at: new Date(),
    userId: 'whatsapp',
    name: 'Customer',
    detail,
  });
  if (order.audit.length > 100) order.audit.splice(0, order.audit.length - 100);
}

function reminderAfterReply(order, status, now) {
  const reminder = computeReminder({
    eventDate: orderReminderDate(order),
    orderStatus: status,
    previous: typeof order.whatsappReminder?.toObject === 'function'
      ? order.whatsappReminder.toObject()
      : order.whatsappReminder,
    now,
    settings: reminderSettingsFor(order.reminderTime),
  });
  if (reminder.status !== 'sent') reminder.recipient = eventOrderStaffPhones().join(', ');
  return reminder;
}

async function findOpenOrder({ phone, requestId, receivedAt }) {
  const Model = getEventOrderModel();
  if (requestId) {
    const byRequest = await Model.findOne({
      'whatsappCustomer.providerMessageId': String(requestId),
      status: { $ne: 'Completed' },
    });
    if (byRequest) return byRequest;
  }

  const last10 = phoneLast10(phone);
  if (last10.length !== 10) return null;
  const orders = await Model
    .find({
      'customer.phone': { $regex: `${last10}$` },
      status: { $ne: 'Completed' },
    })
    .sort({ createdAt: -1 })
    .limit(8);
  if (!orders.length) return null;
  if (!receivedAt) return orders[0];

  const at = new Date(receivedAt);
  const sentBeforeClick = orders.filter((order) => {
    const sentAt = order.whatsappCustomer?.sentAt;
    return sentAt && new Date(sentAt) <= at;
  });
  if (!sentBeforeClick.length) return orders[0];
  sentBeforeClick.sort((a, b) => new Date(b.whatsappCustomer.sentAt) - new Date(a.whatsappCustomer.sentAt));
  return sentBeforeClick[0];
}

export async function handleEventOrderCustomerReply({ phone, message, messageUuid, requestId, receivedAt }) {
  const action = customerReplyAction(message);
  if (!action) return { matched: false };
  if (!isEventOrderMongoConnected()) await connectEventOrderMongo();
  if (!isEventOrderMongoConnected()) return { matched: false, reason: 'database' };

  const order = await findOpenOrder({ phone, requestId, receivedAt });
  if (!order) {
    console.warn(`Event order reply "${message}" did not match an open order.`);
    return { matched: false, reason: 'order' };
  }

  if (messageUuid) {
    const claimed = await getEventOrderModel().updateOne(
      { _id: order._id, 'whatsappCustomer.replyMessageId': { $ne: messageUuid } },
      { $set: { 'whatsappCustomer.replyMessageId': messageUuid } },
    );
    if (!claimed.modifiedCount) {
      return { matched: true, duplicate: true, orderId: order.orderId };
    }
  }

  const nextStatus = statusForCustomerReply(action);

  const now = new Date();
  const previousStatus = order.status;
  order.status = nextStatus;
  order.whatsappCustomer = {
    ...(typeof order.whatsappCustomer?.toObject === 'function'
      ? order.whatsappCustomer.toObject()
      : order.whatsappCustomer || {}),
    reply: action,
    repliedAt: now,
    replyMessageId: messageUuid || '',
  };
  order.markModified('whatsappCustomer');
  order.whatsappReminder = reminderAfterReply(order, nextStatus, now);
  order.markModified('whatsappReminder');
  order.updatedBy = { userId: 'whatsapp', name: 'Customer' };
  pushAudit(order, previousStatus === nextStatus
    ? `Customer chose ${action}. Status remains ${nextStatus}.`
    : `Customer chose ${action}. Status changed from ${previousStatus} to ${nextStatus}.`);
  await order.save();

  const staff = await sendStaffForCustomerReply(action, order);
  const staffError = typeof staff.error === 'string' ? staff.error : JSON.stringify(staff.error || '');
  if (!staff.ok) {
    console.error(`Event order ${order.orderId} staff ${action} WhatsApp was not sent: ${staffError || 'unknown error'}`);
    pushAudit(order, `Staff WhatsApp was not sent. ${staffError || ''}`.trim());
  } else {
    console.log(`Event order ${order.orderId} staff ${action} WhatsApp sent.`);
    pushAudit(order, `Staff were told the customer chose ${action}.`);
  }
  await order.save();
  return { matched: true, orderId: order.orderId, status: nextStatus, staffSent: staff.ok };
}

export async function applyStoredCustomerReplies() {
  if (!isEventOrderMongoConnected()) await connectEventOrderMongo();
  if (!isEventOrderMongoConnected()) return { applied: 0 };

  const since = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const rows = await SupplierWhatsAppReply.find({
    receivedAt: { $gte: since },
    message: { $ne: '' },
  }).sort({ receivedAt: -1 }).limit(100).lean();

  const seenPhones = new Set();
  let applied = 0;
  for (const row of rows) {
    if (!customerReplyAction(row.message)) continue;
    const phone = phoneLast10(row.phone);
    if (!phone || seenPhones.has(phone)) continue;
    seenPhones.add(phone);
    const result = await handleEventOrderCustomerReply({
      phone: row.phone,
      message: row.message,
      messageUuid: row.messageUuid,
      requestId: row.raw?.requestId || row.raw?.request_id || '',
      receivedAt: row.receivedAt,
    });
    if (result.matched && !result.duplicate) applied += 1;
  }
  return { applied };
}

let replyPoller = null;

export function startEventOrderReplyPoller() {
  if (replyPoller) return;
  const run = () => {
    applyStoredCustomerReplies()
      .then((result) => {
        if (result.applied) console.log(`Event order button replies applied: ${result.applied}`);
      })
      .catch((err) => console.error('Event order reply poll failed:', err));
  };
  replyPoller = setInterval(run, 20000);
  if (typeof replyPoller.unref === 'function') replyPoller.unref();
  run();
}
