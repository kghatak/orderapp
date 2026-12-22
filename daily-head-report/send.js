import { sendWhatsAppTemplateBulk } from '../util/whatsapp.js';
import { dailyHeadReportMessage } from './messages.js';
import { buildDailyHeadReportMetrics, getYesterdayDateKey } from './metrics.js';
import { getDailyHeadReport, saveDailyHeadReportSend } from './store.js';

export async function sendDailyHeadReport({ reportDate, force = false } = {}) {
  const dateKey = reportDate || getYesterdayDateKey();
  const existing = await getDailyHeadReport(dateKey);
  if (!force && existing?.status === 'sent') {
    return { ok: true, skipped: true, reason: 'already_sent', reportDate: dateKey };
  }

  const metrics = await buildDailyHeadReportMetrics(dateKey);
  const message = dailyHeadReportMessage(metrics);
  const result = await sendWhatsAppTemplateBulk(message.phones, message.template, message.params, 'en');
  await saveDailyHeadReportSend({
    reportDate: dateKey,
    phones: message.phones,
    params: message.params,
    metrics,
    result,
  });

  if (!result?.ok) {
    console.error(`[Daily head report] WhatsApp send failed for ${dateKey}:`, result?.error || 'unknown error');
    return { ok: false, reportDate: dateKey, metrics, params: message.params, error: result?.error };
  }

  console.log(`[Daily head report] Sent ${dateKey} to ${message.phones.length} head member(s)`);
  return { ok: true, reportDate: dateKey, metrics, params: message.params, phones: message.phones };
}
