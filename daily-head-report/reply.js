import { sendWhatsAppText } from '../util/whatsapp.js';
import {
  confirmationText,
  formatReportDate,
  headReplyAction,
  isHeadMemberPhone,
  phoneLast10,
} from './messages.js';
import { getYesterdayDateKey } from './metrics.js';
import { appendDailyHeadReportReply, getDailyHeadReport, getLatestDailyHeadReport } from './store.js';

async function reportForReply() {
  const yesterday = await getDailyHeadReport(getYesterdayDateKey());
  if (yesterday?.status === 'sent') return yesterday;
  const latest = await getLatestDailyHeadReport();
  return latest?.status === 'sent' ? latest : yesterday || latest;
}

function lastReplyFromPhone(report, phone) {
  const last10 = phoneLast10(phone);
  const replies = Array.isArray(report?.replies) ? report.replies : [];
  for (let i = replies.length - 1; i >= 0; i -= 1) {
    if (phoneLast10(replies[i].phone) === last10) return replies[i];
  }
  return null;
}

export async function handleDailyHeadReportReply({ phone, message, messageUuid, receivedAt }) {
  if (!isHeadMemberPhone(phone)) return { matched: false };

  const report = await reportForReply();
  if (!report?.reportDate) return { matched: false, reason: 'no_report' };

  const action = headReplyAction(message);
  const previous = lastReplyFromPhone(report, phone);
  const isFollowUp = !action && previous?.action === 'take_action' && String(message || '').trim();
  if (!action && !isFollowUp) return { matched: false };

  const saved = await appendDailyHeadReportReply(report.reportDate, {
    phone: phoneLast10(phone),
    action: action || 'take_action_note',
    message: String(message || '').trim(),
    messageUuid: messageUuid || '',
    receivedAt: receivedAt || new Date(),
  });
  if (!saved) return { matched: false, reason: 'missing_report' };
  if (saved.duplicate) return { matched: true, duplicate: true, reportDate: report.reportDate };

  const label = formatReportDate(report.reportDate);
  const replyText = action
    ? confirmationText(action, label)
    : confirmationText('note', label);
  await sendWhatsAppText(phone, replyText);

  console.log(`[Daily head report] ${phoneLast10(phone)} replied ${action || 'take_action_note'} for ${report.reportDate}`);
  return {
    matched: true,
    duplicate: false,
    reportDate: report.reportDate,
    action: action || 'take_action_note',
  };
}
