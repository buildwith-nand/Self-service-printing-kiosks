const fs = require('fs');
const path = require('path');
const os = require('os');
const { print } = require('pdf-to-printer');

const WORKER_URL_CLAIM_NEXT_JOB = 'https://my-node-api.selfseva7.workers.dev/api/claim-next-job'; // Replace with your Worker URL
const WORKER_URL_UPDATE_JOB = 'https://my-node-api.selfseva7.workers.dev/api/update-status-by-job-id'; // Replace with your Worker URL

const PRINTER_NAME = ''; // Leave empty '' for Windows Default Printer, or set exact printer name
const POLL_INTERVAL_MS = 4000; // Check every 4 seconds

const extFromMime = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
};

async function updateJobStatus(jobId, status) {
  try {
    const res = await fetch(`${WORKER_URL_UPDATE_JOB}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, status }),
    });
    if (!res.ok) {
      console.error(`[${jobId}] Failed to update status to ${status}`);
    }
  } catch (err) {
    console.error(`[${jobId}] Network error updating status:`, err.message);
  }
}

async function processNextJob() {
  let tempFilePath = null;
  let activeJobId = null;

  try {
    // 1. Poll Worker for next PAID job
    const res = await fetch(`${WORKER_URL_CLAIM_NEXT_JOB}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    const data = await res.json();
    if (!res.ok || !data.success) {
      console.error('Worker error:', data.error || res.statusText);
      return false;
    }

    // Queue is empty
    if (!data.hasJob) {
      return false;
    }

    const { job } = data;
    activeJobId = job.jobId;
    console.log(`[${activeJobId}] Claimed job: ${job.fileName} (${job.copies} copies, ${job.colour}, ${job.sides})`);

    // 2. Decode Base64 file and write to Windows Temp folder
    const fileBuffer = Buffer.from(job.fileData, 'base64');
    const safeExt = path.extname(job.fileName) || extFromMime[job.contentType] || '.pdf';
    tempFilePath = path.join(os.tmpdir(), `kiosk-${job.jobId}${safeExt}`);
    fs.writeFileSync(tempFilePath, fileBuffer);

    // 3. Configure print options
    const printOptions = {
      copies: job.copies || 1,
      monochrome: job.colour === 'bw',
      side: job.sides === 'both' ? 'duplex' : 'simplex',
    };

    if (PRINTER_NAME) {
      printOptions.printer = PRINTER_NAME;
    }

    // 4. Send silently to Windows Print Spooler
    await print(tempFilePath, printOptions);
    console.log(`[${activeJobId}] Sent to printer successfully.`);

    // 5. Mark job as PRINTED
    await updateJobStatus(activeJobId, 'PRINTED');

    // 6. Clean up temp file
    if (fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }

    return true; // Return true to immediately check for another queued job

  } catch (err) {
    console.error(`[${activeJobId || 'POLL'}] Error:`, err.message);

    if (tempFilePath && fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }

    // Mark FAILED so a broken file doesn't loop infinitely (or change to 'PAID' to auto-retry)
    if (activeJobId) {
      await updateJobStatus(activeJobId, 'FAILED');
    }

    return false;
  }
}

async function startPollingLoop() {
  console.log(`Auto-print kiosk client started. Polling ${WORKER_URL_CLAIM_NEXT_JOB} every ${POLL_INTERVAL_MS / 1000}s...`);

  while (true) {
    const printedAJob = await processNextJob();
    // If a job just printed, check immediately for back-to-back jobs; otherwise wait 4s
    if (!printedAJob) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }
}

startPollingLoop();
