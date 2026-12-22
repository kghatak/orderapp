import cron from 'node-cron';
import { sendDailyHeadReport } from '../send.js';

let cronTask = null;

const istHour = (now = new Date()) =>
  Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now),
  );

export async function runDailyHeadReportJob(options = {}) {
  return sendDailyHeadReport(options);
}

async function catchUpIfNeeded() {
  if (istHour() < 8) return;
  try {
    const result = await runDailyHeadReportJob();
    if (result?.skipped) {
      console.log(`[Daily head report] ${result.reportDate} already sent`);
    }
  } catch (err) {
    console.error('[Daily head report] Startup catch-up failed:', err);
  }
}

export function startDailyHeadReportCron() {
  if (process.env.DAILY_HEAD_REPORT_CRON_ENABLED === 'false') {
    console.log('Daily head report cron disabled (DAILY_HEAD_REPORT_CRON_ENABLED=false)');
    return;
  }

  const schedule = process.env.DAILY_HEAD_REPORT_CRON || '0 8 * * *';
  cronTask = cron.schedule(
    schedule,
    async () => {
      try {
        await runDailyHeadReportJob();
      } catch (err) {
        console.error('[Daily head report] Cron failed:', err);
      }
    },
    { timezone: 'Asia/Kolkata' },
  );

  console.log(`Daily head report cron scheduled (${schedule}, Asia/Kolkata)`);
  catchUpIfNeeded();
}

export const stopDailyHeadReportCron = () => {
  if (cronTask) {
    cronTask.stop();
    cronTask = null;
  }
};
