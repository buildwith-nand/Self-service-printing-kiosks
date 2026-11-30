const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { print } = require('pdf-to-printer');

const app = express();
const PORT = 3000;
const WORKER_URL_PIN = 'https://my-node-api.selfseva7.workers.dev/api/verify-pin'; // Replace with your Worker URL
const WORKER_URL_STATUS = 'https://my-node-api.selfseva7.workers.dev/api/update-status';
const PRINTER_NAME = ''; // Leave empty '' to use Windows Default Printer, or put exact printer name

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Helper: Update job status in Cloudflare Worker D1 via PIN
async function updateJobStatus(pin, status) {
  try {
    const response = await fetch(`${WORKER_URL_STATUS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin, status }),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      console.error(`Failed to update status to ${status}:`, errData.error || response.statusText);
    }
  } catch (err) {
    console.error(`Network error while updating status to ${status}:`, err.message);
  }
}

app.post('/print-by-pin', async (req, res) => {
  const { pin } = req.body;
  let tempFilePath = null;
  let pinVerified = false;
  try {
    // 1. Verify PIN and fetch job + Base64 file from Cloudflare Worker
    const workerRes = await fetch(`${WORKER_URL_PIN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    
    pinVerified = true;
    const data = await workerRes.json();

    if (!workerRes.ok || !data.success) {
      return res.status(workerRes.status || 400).json({
        success: false,
        error: data.error || 'Invalid PIN',
      });
    }

    const { job } = data;

    // 2. Decode Base64 file and write to Windows Temp folder
    const fileBuffer = Buffer.from(job.fileData, 'base64');
    const safeExt = path.extname(job.fileName) || '.pdf';
    tempFilePath = path.join(os.tmpdir(), `kiosk-${job.jobId}${safeExt}`);
    fs.writeFileSync(tempFilePath, fileBuffer);

    // 3. Map Worker job settings to pdf-to-printer options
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

   // 5. Mark job as PRINTED in Cloudflare D1
    await updateJobStatus(pin, 'PRINTED');

    // 5. Clean up temp file immediately after spooling
    if (fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }

    return res.json({
      success: true,
      message: `Printing ${job.fileName} (${job.copies} copies)...`,
    });

  } catch (err) {
    // Ensure temp file is deleted even if printing fails
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }
    // If PIN was verified/claimed by Worker before local printing failed, revert to PAID (or set 'FAILED')
    if (pinVerified) {
      await updateJobStatus(pin, 'PRINT_FAIL');
    }

    return res.status(500).json({
      success: false,
      error: 'Kiosk print error: ' + err.message,
    });
  }
});

app.listen(PORT, () => {
  console.log(`Kiosk print server running at http://localhost:${PORT}`);
});
