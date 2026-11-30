/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */
import { PDFDocument } from 'pdf-lib';

const ALLOWED_ORIGIN = '*'; // Replace with your exact source URL (no trailing slash)

const corsHeaders = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400', // Caches preflight response for 24 hours
};

// Adjust pricing to your local currency (e.g., NOK)
const PRICING = {
  currency: 'INR',
  bwPerPage: 2.00,
  colourPerPage: 5.00,
  duplexDiscountMultiplier: 0.9 // Optional 10% discount for double-sided
};

// Helper: Verify Razorpay HMAC SHA256 Signature using Web Crypto API
async function verifyRazorpaySignature(orderId, paymentId, signature, secret) {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(secret);
  const messageData = encoder.encode(`${orderId}|${paymentId}`);

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signatureBuffer = await crypto.subtle.sign('HMAC', cryptoKey, messageData);
  
  // Convert ArrayBuffer to Hex string
  const generatedSignature = Array.from(new Uint8Array(signatureBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return generatedSignature === signature;
}

// Helper: Verify Razorpay Webhook Signature using raw request body
async function verifyWebhookSignature(rawBody, signature, webhookSecret) {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(webhookSecret);
  const messageData = encoder.encode(rawBody);

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signatureBuffer = await crypto.subtle.sign('HMAC', cryptoKey, messageData);

  const generatedSignature = Array.from(new Uint8Array(signatureBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return generatedSignature === signature;
}

// Helper: Generate a cryptographically secure 6-digit PIN (100000 - 999999)
function generateSixDigitPin() {
  const array = new Uint32Array(1);
  crypto.getRandomValues(array);
  const pin = 100000 + (array[0] % 900000);
  return String(pin);
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

	if (request.method === 'POST' && url.pathname === '/api/process-print') {
      try {
        const formData = await request.formData();
        const file = formData.get('file');

        if (!file || typeof file === 'string') {
          return Response.json({ error: 'No valid file uploaded.' }, { status: 400 ,headers: corsHeaders,});
        }

        // Enforce 25 MB limit
        if (file.size > 25 * 1024 * 1024) {
          return Response.json({ error: 'File exceeds 25 MB limit.' }, { status: 400 ,headers: corsHeaders,});
        }

        const arrayBuffer = await file.arrayBuffer();
        const mimeType = file.type;
        let totalDocumentPages = 1;

        // 1. Parse actual page count
        if (mimeType === 'application/pdf') {
          const pdfDoc = await PDFDocument.load(arrayBuffer, { ignoreEncryption: true });
          totalDocumentPages = pdfDoc.getPageCount();
        } else if (mimeType.startsWith('image/')) {
          totalDocumentPages = 1;
        } else {
          // For .docx / .txt, either reject or convert via external microservice first
          return Response.json(
            { error: 'Please upload a PDF or image for exact page counting.' },
            { status: 415 ,headers: corsHeaders,}
          );
        }

        // Enforce 200-page limit
        if (totalDocumentPages > 200) {
          return Response.json({ error: 'Document exceeds 200-page limit.' }, { status: 400 ,headers: corsHeaders,});
        }

        // 2. Upload file to Cloudflare R2
        const jobId = crypto.randomUUID();
        const r2Key = `pending/${jobId}-${file.name}`;
        
        await env.PRINT_BUCKET.put(r2Key, arrayBuffer, {
          httpMetadata: { contentType: mimeType },
          customMetadata: {
            originalName: file.name,
            pageCount: String(totalDocumentPages)
          }
        });
        

        // 3. Calculate final payment amount
        const colour = formData.get('colour') || 'bw';
        const sides = formData.get('sides') || 'one';
        const copies = Math.max(1, parseInt(formData.get('copies') || '1', 10));

        const rate = colour === 'colour' ? PRICING.colourPerPage : PRICING.bwPerPage;
        const sideMultiplier = sides === 'both' ? PRICING.duplexDiscountMultiplier : 1.0;

        const billablePages = totalDocumentPages * copies;
        const totalPrice = (billablePages * rate * sideMultiplier).toFixed(2);

        const rawValue = formData.get('isPinEnabled');
        const isPinEnabled = rawValue === 'true' || rawValue === 'on';
        const generatedPin = isPinEnabled ? generateSixDigitPin() : null;

        // 4. Insert record into Cloudflare D1
        await env.DB.prepare(
          `INSERT INTO print_jobs (
            job_id, r2_key, original_name, page_count, billable_pages,
            colour, sides, copies, total_price, currency, access_code
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            jobId,
            r2Key,
            file.name,
            totalDocumentPages,
            billablePages,
            colour,
            sides,
            copies,
            parseFloat(totalPrice),
            PRICING.currency,
            generatedPin
          )
          .run();

          // 5. Create Razorpay Payment Order
        const amountInSubunits = Math.round(parseFloat(totalPrice) * 100); // Converts NOK to øre (smallest unit)
        const basicAuth = btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);

        const razorpayResponse = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            'Authorization': `Basic ${basicAuth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: amountInSubunits,
            currency: PRICING.currency,
            receipt: jobId, // Max 40 chars; UUID is 36 chars
            notes: {
              job_id: jobId,
              r2_key: r2Key,
              billable_pages: String(billablePages),
            },
          }),
        });

        const razorpayOrder = await razorpayResponse.json();

        if (!razorpayResponse.ok) {
          throw new Error(razorpayOrder.error?.description || 'Failed to create Razorpay order');
        }

        const orderId = razorpayOrder.id;
        // Save razorpayOrder.id back to your D1 table if you have a column for it
        await env.DB.prepare('UPDATE print_jobs SET order_id = ? , updated_at = CURRENT_TIMESTAMP  WHERE job_id = ?')
           .bind(razorpayOrder.id, jobId)
           .run();

        return Response.json({
          jobId,
          orderId,
          totalDocumentPages,
          billablePages,
          totalPrice,
          currency: PRICING.currency,
          access_code: generatedPin,
          isPinEnabled: isPinEnabled,
        },
		{status:200 ,headers: corsHeaders,});

      } catch (err) {
        return Response.json({ error: 'Failed to parse file: ' + err.message }, { status: 500 ,headers: corsHeaders,});
      }
    }

    // ROUTE 2: Verify Razorpay Payment
    // ==========================================
    if (request.method === 'POST' && url.pathname === '/api/verify-payment') {
      try {
        const body = await request.json();
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature, jobId } = body;

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
          return Response.json(
            { error: 'Missing required payment verification parameters.' },
            { status: 400, headers: corsHeaders }
          );
        }

        // 1. Verify the cryptographic signature
        const isValid = await verifyRazorpaySignature(
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature,
          env.RAZORPAY_KEY_SECRET
        );

        if (!isValid) {
          return Response.json(
            { success: false, error: 'Invalid payment signature. Verification failed.' },
            { status: 400, headers: corsHeaders }
          );
        }

        // 1. Check current job status first
        const existingJob = await env.DB.prepare(
          `SELECT status, access_code FROM print_jobs WHERE order_id = ?`
        )
          .bind(razorpay_order_id)
          .first();

        if (!existingJob) {
          return Response.json(
            { success: false, error: 'Order not found' },
            { status: 404, headers: corsHeaders }
          );
        }

        const alreadyProcessedStatuses = ['PAID', 'PRINTING', 'PRINTED', 'FAILED','PRINT_FAIL'];
        let accessCode = existingJob.access_code;

        // 2. Only update to 'PAID' if the webhook hasn't already processed it
        if (!alreadyProcessedStatuses.includes(existingJob.status)) {
          const dbResult = await env.DB.prepare(
            `UPDATE print_jobs 
            SET payment_id = ?, status = 'PAID', updated_at = CURRENT_TIMESTAMP 
            WHERE order_id = ? AND status = 'PENDING'
            RETURNING access_code`
          )
            .bind(razorpay_payment_id, razorpay_order_id)
            .first();

          if (dbResult) {
            accessCode = dbResult.access_code;
          }
        }

        return Response.json(
          {
            success: true,
            message: 'Payment verified successfully.',
            jobId,
            orderId: razorpay_order_id,
            paymentId: razorpay_payment_id,
            access_code: accessCode
          },
          { status: 200, headers: corsHeaders }
        );

      } catch (err) {
        return Response.json(
          { error: 'Payment verification error: ' + err.message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // ==========================================
    // ROUTE 3: Razorpay Webhook (Backup Verification)
    // ==========================================
    if (request.method === 'POST' && url.pathname === '/api/razorpay-webhook') {
      try {
        // 1. Read the raw body as text (REQUIRED for signature verification)
        const rawBody = await request.text();
        const webhookSignature = request.headers.get('x-razorpay-signature');

        if (!webhookSignature) {
          return Response.json({ error: 'Missing webhook signature.' }, { status: 400 });
        }

        // 2. Verify signature using your Webhook Secret
        const isValid = await verifyWebhookSignature(
          rawBody,
          webhookSignature,
          env.RAZORPAY_WEBHOOK_SECRET
        );

        if (!isValid) {
          return Response.json({ error: 'Invalid webhook signature.' }, { status: 401 });
        }

        // 3. Parse the verified JSON payload
        const event = JSON.parse(rawBody);

        // 4. Handle successful payment capture
        if (event.event === 'payment.captured') {
          const paymentEntity = event.payload.payment.entity;
          const orderId = paymentEntity.order_id;
          const paymentId = paymentEntity.id;

          // Update D1 only if it hasn't already been marked PAID by the frontend
          await env.DB.prepare(
            `UPDATE print_jobs 
             SET payment_id = ?, 
                 status = 'PAID',
                 updated_at = CURRENT_TIMESTAMP 
             WHERE order_id = ? AND status = 'PENDING'`
          )
            .bind(paymentId, orderId)
            .run();
        }

        // Always return 200 OK quickly so Razorpay doesn't retry the webhook
        return Response.json({ status: 'ok' }, { status: 200 });

      } catch (err) {
        return Response.json(
          { error: 'Webhook processing error: ' + err.message },
          { status: 500 }
        );
      }
    }

    // ==========================================
    // ROUTE 4: Verify 6-Digit PIN at Print Kiosk
    // ==========================================
    if (request.method === 'POST' && url.pathname === '/api/verify-pin') {
      try {
        const body = await request.json();
        const { pin } = body;

        // 1. Validate PIN format (must be a 6-digit string/number)
        const cleanPin = String(pin || '').trim();
        if (!/^\d{6}$/.test(cleanPin)) {
          return Response.json(
            { success: false, error: 'Invalid PIN format. Please enter a 6-digit code.' },
            { status: 400, headers: corsHeaders }
          );
        }

        // 2. Look up the paid, unprinted job matching the access_code
        const job = await env.DB.prepare(
          `SELECT job_id, r2_key, original_name, page_count, colour, sides, copies, status
           FROM print_jobs 
           WHERE access_code = ? AND status in ('PAID', 'PRINTING','PRINT_FAIL')
           LIMIT 1`
        )
          .bind(cleanPin)
          .first();

        if (!job) {
          return Response.json(
            { success: false, error: 'Invalid, expired, or already used PIN.' },
            { status: 404, headers: corsHeaders }
          );
        }

        // 3. Fetch the file from Cloudflare R2
        const r2Object = await env.PRINT_BUCKET.get(job.r2_key);
        if (!r2Object) {
          return Response.json(
            { success: false, error: 'Print file not found in storage.' },
            { status: 404, headers: corsHeaders }
          );
        }

        // 4. Convert file ArrayBuffer to Base64 safely in chunks (handles up to 25MB files)
        const arrayBuffer = await r2Object.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        const chunkSize = 0x8000; // 32KB chunks to prevent Maximum Call Stack Size Exceeded
        let binary = '';
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        const fileBase64 = btoa(binary);
        const contentType = r2Object.httpMetadata?.contentType || 'application/octet-stream';


        // 3. Mark job as PRINTED (or 'CLAIMED') so the PIN cannot be reused
        await env.DB.prepare(
          `UPDATE print_jobs 
           SET status = 'PRINTING', updated_at = CURRENT_TIMESTAMP 
           WHERE job_id = ?`
        )
          .bind(job.job_id)
          .run();

        // 4. Return job metadata so the kiosk/client can fetch & print the file
        return Response.json(
          {
            success: true,
            message: 'PIN verified successfully.',
            job: {
              jobId: job.job_id,
              r2Key: job.r2_key,
              fileName: job.original_name,
              contentType: contentType,
              pageCount: job.page_count,
              colour: job.colour,
              sides: job.sides,
              copies: job.copies,
              fileData: fileBase64, // Base64 string of the PDF/Image
            },
          },
          { status: 200, headers: corsHeaders }
        );

      } catch (err) {
        return Response.json(
          { success: false, error: 'PIN verification error: ' + err.message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

        // ==========================================
    // ROUTE 5: Update Print Job Status via Access Code (PIN)
    // ==========================================
    if (request.method === 'POST' && url.pathname === '/api/update-status') {
      try {
        const body = await request.json();
        const { pin, status } = body;

        // 1. Validate 6-digit PIN format
        const cleanPin = String(pin || '').trim();
        if (!/^\d{6}$/.test(cleanPin)) {
          return Response.json(
            { success: false, error: 'Invalid PIN format. Must be a 6-digit code.' },
            { status: 400, headers: corsHeaders }
          );
        }

        // 2. Whitelist allowed status transitions for security
        const allowedStatuses = ['PAID', 'PRINTING', 'PRINTED', 'PRINT_FAIL'];
        const cleanStatus = String(status || '').trim().toUpperCase();

        if (!allowedStatuses.includes(cleanStatus)) {
          return Response.json(
            {
              success: false,
              error: `Invalid status. Allowed values: ${allowedStatuses.join(', ')}`,
            },
            { status: 400, headers: corsHeaders }
          );
        }

        // 3. Update status in D1 using access_code
        const dbResult = await env.DB.prepare(
          `UPDATE print_jobs 
           SET status = ?, updated_at = CURRENT_TIMESTAMP 
           WHERE access_code = ?
           RETURNING job_id, access_code, status, updated_at`
        )
          .bind(cleanStatus, cleanPin)
          .run();

        if (!dbResult.results || dbResult.results.length === 0) {
          return Response.json(
            { success: false, error: 'No print job found matching this PIN.' },
            { status: 404, headers: corsHeaders }
          );
        }

        return Response.json(
          {
            success: true,
            message: `Job status updated to ${cleanStatus}.`,
            job: dbResult.results[0],
          },
          { status: 200, headers: corsHeaders }
        );

      } catch (err) {
        return Response.json(
          { success: false, error: 'Failed to update status: ' + err.message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

        // ==========================================
    // ROUTE 4: Claim Next Paid Print Job (Auto-Print Mode)
    // ==========================================
    if (request.method === 'POST' && url.pathname === '/api/claim-next-job') {
      try {
        // 1. Atomically find the oldest PAID job and mark it PRINTING
        const job = await env.DB.prepare(
          `UPDATE print_jobs
           SET status = 'PRINTING', updated_at = CURRENT_TIMESTAMP
           WHERE job_id = (
             SELECT job_id FROM print_jobs
             WHERE status = 'PAID'
             AND access_code IS NULL
             ORDER BY updated_at ASC
             LIMIT 1
           )
           RETURNING job_id, r2_key, original_name, page_count, colour, sides, copies`
        ).first();

        // No paid jobs waiting in queue
        if (!job) {
          return Response.json(
            { success: true, hasJob: false },
            { status: 200, headers: corsHeaders }
          );
        }

        // 2. Fetch the file from Cloudflare R2
        const r2Object = await env.PRINT_BUCKET.get(job.r2_key);
        if (!r2Object) {
          // Mark FAILED so it doesn't block the queue forever
          await env.DB.prepare(
            `UPDATE print_jobs SET status = 'FAILED', updated_at = CURRENT_TIMESTAMP WHERE job_id = ?`
          )
            .bind(job.job_id)
            .run();

          return Response.json(
            { success: false, error: 'Print file missing from R2 storage.' },
            { status: 404, headers: corsHeaders }
          );
        }

        // 3. Convert file ArrayBuffer to Base64 safely in chunks
        const arrayBuffer = await r2Object.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        const chunkSize = 0x8000;
        let binary = '';
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        const fileBase64 = btoa(binary);
        const contentType = r2Object.httpMetadata?.contentType || 'application/octet-stream';

        return Response.json(
          {
            success: true,
            hasJob: true,
            job: {
              jobId: job.job_id,
              r2Key: job.r2_key,
              fileName: job.original_name,
              contentType: contentType,
              pageCount: job.page_count,
              colour: job.colour,
              sides: job.sides,
              copies: job.copies,
              fileData: fileBase64,
            },
          },
          { status: 200, headers: corsHeaders }
        );
      } catch (err) {
        return Response.json(
          { success: false, error: 'Queue claim error: ' + err.message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // ==========================================
    // ROUTE 5: Update Print Job Status via jobId
    // ==========================================
    if (request.method === 'POST' && url.pathname === '/api/update-status-by-job-id') {
      try {
        const body = await request.json();
        const { jobId, status } = body;

        if (!jobId) {
          return Response.json(
            { success: false, error: 'Missing jobId.' },
            { status: 400, headers: corsHeaders }
          );
        }

        const allowedStatuses = ['PAID', 'PRINTING', 'PRINTED', 'FAILED'];
        const cleanStatus = String(status || '').trim().toUpperCase();

        if (!allowedStatuses.includes(cleanStatus)) {
          return Response.json(
            { success: false, error: `Invalid status. Allowed: ${allowedStatuses.join(', ')}` },
            { status: 400, headers: corsHeaders }
          );
        }

        const dbResult = await env.DB.prepare(
          `UPDATE print_jobs
           SET status = ?, updated_at = CURRENT_TIMESTAMP
           WHERE job_id = ?
           RETURNING job_id, status, updated_at`
        )
          .bind(cleanStatus, jobId)
          .run();

        if (!dbResult.results || dbResult.results.length === 0) {
          return Response.json(
            { success: false, error: 'Print job not found.' },
            { status: 404, headers: corsHeaders }
          );
        }

        return Response.json(
          { success: true, job: dbResult.results[0] },
          { status: 200, headers: corsHeaders }
        );
      } catch (err) {
        return Response.json(
          { success: false, error: 'Failed to update status: ' + err.message },
          { status: 500, headers: corsHeaders }
        );
      }
    }


	return Response.json({ error: 'No resource.' }, { status: 404 ,headers: corsHeaders,});

	},
};
