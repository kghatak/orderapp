import { getFirestoreDB } from '../util/firebase.js';

const COLLECTION = 'daily_head_reports';

const reportRef = (reportDate) => getFirestoreDB().collection(COLLECTION).doc(reportDate);

export async function getDailyHeadReport(reportDate) {
  const snap = await reportRef(reportDate).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

export async function getLatestDailyHeadReport() {
  const snap = await getFirestoreDB()
    .collection(COLLECTION)
    .orderBy('reportDate', 'desc')
    .limit(1)
    .get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { id: doc.id, ...doc.data() };
}

export async function saveDailyHeadReportSend({ reportDate, phones, params, metrics, result }) {
  const now = new Date();
  const existing = await getDailyHeadReport(reportDate);
  await reportRef(reportDate).set(
    {
      reportDate,
      phones,
      params,
      metrics,
      status: result?.ok ? 'sent' : 'failed',
      error: result?.ok ? '' : String(result?.error?.message || result?.error || 'WhatsApp was not sent.'),
      providerMessageId: String(result?.data?.request_id || result?.data?.requestId || ''),
      sentAt: result?.ok ? now : existing?.sentAt || null,
      updatedAt: now,
      replies: Array.isArray(existing?.replies) ? existing.replies : [],
    },
    { merge: true },
  );
}

export async function appendDailyHeadReportReply(reportDate, reply) {
  const ref = reportRef(reportDate);
  const snap = await ref.get();
  if (!snap.exists) return null;
  const current = snap.data() || {};
  const replies = Array.isArray(current.replies) ? current.replies : [];
  if (reply.messageUuid && replies.some((row) => row.messageUuid === reply.messageUuid)) {
    return { duplicate: true, report: { id: snap.id, ...current } };
  }
  const nextReplies = [...replies, reply].slice(-50);
  await ref.set({ replies: nextReplies, updatedAt: new Date() }, { merge: true });
  return { duplicate: false, report: { id: snap.id, ...current, replies: nextReplies } };
}
