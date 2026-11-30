# 🖨️ Self-Service Printing Kiosk

A cloud-backed, self-service printing kiosk. Users upload a document or snap a photo from their phone or PC, choose print preferences, pay online, and the kiosk prints it automatically. Optional **6-digit secure PIN release** ensures a document is only printed when the owner is physically at the machine.

> 🧱 **Stack:** ☁️ Cloudflare Workers · 📦 Cloudflare R2 · 🗄️ Cloudflare D1 (SQLite) · 💳 Razorpay · 🟢 Node.js

---

## ✨ Features

- 📤 **Upload from anywhere**: mobile or PC; pick an existing PDF, image or Word file, or capture a photo with the camera
- 🎛️ **Print preferences**: copies, colour / black & white, single / double-sided, page range, paper size, orientation
- 🔒 **Secure printing**: optional 6-digit PIN that must be entered at the kiosk before the job is released
- 💰 **Instant price calculation**: page count is computed by an API and the final amount is shown before payment
- 💳 **Online payments** via Razorpay (UPI, cards, net banking, wallets)
- 🤖 **Automatic printing**: a Node.js listener picks up paid jobs and sends them to the printer with the chosen settings
- ☁️ **Serverless frontend and storage**: UI on Cloudflare Workers, files in R2, metadata in D1; no servers to manage on the cloud side

---

## 🏗️ Architecture

```mermaid
flowchart LR
    U[User - Mobile / PC] -->|1. Open UI| W[Cloudflare Worker<br/>UI + API]
    W -->|2. Upload file| R2[(Cloudflare R2<br/>File storage)]
    W -->|3. Save job record| D1[(Cloudflare D1<br/>SQLite)]
    W -->|4. Count pages / price| API[Page Count API]
    U -->|5. Pay| RZP[Razorpay]
    RZP -->|6. Payment status| W
    W -->|Update status = PAID| D1
    L[Node.js Print Listener<br/>on kiosk machine] -->|7. Poll for PAID jobs| D1
    L -->|8. Download file| R2
    L -->|9. Send with preferences| P[Printer]
    K[Kiosk PIN screen] -.->|Secure jobs: enter 6-digit PIN| L
```

### 🔄 Job lifecycle

| Status | Meaning |
|---|---|
| 🆕 `CREATED` | File uploaded, price calculated, awaiting payment |
| ✅ `PAID` | Razorpay payment confirmed, ready for the listener |
| 🔢 `AWAITING_PIN` | Secure job downloaded, waiting for PIN entry at the kiosk |
| 🖨️ `PRINTING` | Job sent to the printer |
| 🎉 `COMPLETED` | Printed successfully |
| ❌ `FAILED` | Printing or processing error |

---

## ⚙️ How it works

1. 📱 **Select and configure**: the user opens the kiosk UI (e.g. by scanning the QR code on the machine), uploads a file or takes a photo, and sets print preferences, including whether the job is secure.
2. ➡️ **Continue**: the file is uploaded to **R2**, a job record is written to **D1**, and an API counts the pages and returns the final price.
3. 💳 **Pay**: clicking *Pay* creates a Razorpay order; the user completes the payment and the payment is verified server-side (signature check / webhook). The job is marked `PAID`.
4. 👂 **Listen**: the Node.js listener on the kiosk machine continuously checks for new jobs with `PAID` status.
5. 🖨️ **Print**: it downloads the file from R2 and sends it to the printer with the saved preferences.
6. 🔑 **Secure release** *(optional)*: if secure printing was chosen, the user enters their 6-digit PIN at the kiosk and only then is the job released to the printer.

---

## 🧰 Tech stack

| Layer | Technology |
|---|---|
| 🌐 Frontend / API | Cloudflare Workers |
| 📦 File storage | Cloudflare R2 |
| 🗄️ Database | Cloudflare D1 (SQLite) |
| 💳 Payments | Razorpay |
| 🟢 Print listener | Node.js |
| 🖨️ Printing | Native OS printing (CUPS / Windows spooler) via a Node print library |

---

## 🗄️ Database schema (D1)

<!-- Example: align with your real schema -->

```sql
CREATE TABLE print_jobs (
  job_id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  original_name TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  billable_pages INTEGER NOT NULL,
  colour TEXT NOT NULL,
  sides TEXT NOT NULL,
  copies INTEGER NOT NULL,
  total_price REAL NOT NULL,
  currency TEXT NOT NULL,
  access_code INTEGER,
  order_id text,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME, 
  payment_id TEXT, 
  STATUS TEXT DEFAULT 'PENDING')
```

---

## 🚀 Getting started

### 📋 Prerequisites

- Node.js 18+
- A Cloudflare account (Workers, R2, D1)
- A Razorpay account (test mode keys are fine for development)
- A printer installed on the kiosk machine

### 1️⃣ Clone

```bash
git clone https://github.com/<your-username>/<your-repo>.git
cd <your-repo>
```

### 2️⃣ Cloudflare Worker ☁️

```bash
cd worker
npm install

# Create resources
npx wrangler r2 bucket create print-files
npx wrangler d1 create print-kiosk-db
npx wrangler d1 execute print-kiosk-db --file=./schema.sql

# Secrets
npx wrangler secret put RAZORPAY_KEY_ID
npx wrangler secret put RAZORPAY_KEY_SECRET
npx wrangler secret put RAZORPAY_WEBHOOK_SECRET

# Develop / deploy
npx wrangler dev
npx wrangler deploy
```

Bind the R2 bucket and D1 database in `wrangler.toml`:

```toml
name = "print-kiosk"
main = "src/index.js"
compatibility_date = "2024-01-01"

[[r2_buckets]]
binding = "FILES"
bucket_name = "print-files"

[[d1_databases]]
binding = "DB"
database_name = "print-kiosk-db"
database_id = "<your-d1-database-id>"
```

### 3️⃣ Print listener (kiosk machine) 🖨️

```bash
cd listener
npm install
cp .env.example .env   # fill in values
npm start
```

Example `.env`:

```env
CF_ACCOUNT_ID=
CF_API_TOKEN=
D1_DATABASE_ID=
R2_BUCKET=print-files
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
PRINTER_NAME=
POLL_INTERVAL_MS=3000
```

> 💡 For production, run the listener as a service (e.g. `pm2`, `systemd`, or a Windows service) so it restarts automatically.

---

## 🔐 Environment variables and secrets

| Variable | Used by | Description |
|---|---|---|
| `RAZORPAY_KEY_ID` | Worker | Razorpay public key |
| `RAZORPAY_KEY_SECRET` | Worker | Razorpay secret key |
| `RAZORPAY_WEBHOOK_SECRET` | Worker | Verifies webhook signatures |
| `CF_ACCOUNT_ID` / `CF_API_TOKEN` | Listener | Access to D1 |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | Listener | Access to R2 (S3-compatible API) |
| `PRINTER_NAME` | Listener | Target printer |
| `POLL_INTERVAL_MS` | Listener | How often to check for paid jobs |

⚠️ **Never commit real keys.** `.env` is git-ignored; use `.env.example` as the template.

---

## 🛡️ Security considerations

- 💳 Payment is confirmed **server-side** (signature verification / webhook), never trusted from the client
- 🔢 Secure-print PINs are stored **hashed** and verified at the kiosk, with limited attempts
- 🔒 Uploaded files are kept in a **private** R2 bucket; the listener uses scoped credentials
- 🗑️ Files can be **deleted from R2 after printing** (or after a retention window) to protect user privacy
- 📏 File type and size validation on upload

---

## 🗺️ Roadmap

- [ ] Admin dashboard (jobs, revenue, printer status)
- [ ] Automatic file cleanup / retention policy
- [ ] Printer status and low-paper/ink alerts
- [ ] Refunds for failed print jobs
- [ ] Multi-kiosk support
- [ ] Support for additional file formats

---

## 📸 Screenshots

<!-- Add screenshots of the upload screen, preferences, payment, and kiosk PIN screen -->

| Upload | Preferences | Payment |
|---|---|---|
| _screenshot_ | _screenshot_ | _screenshot_ |

---

## 👤 Author

**Nand Kumar Sahu**
Data Engineer · Oslo, Norway

## 📄 License

MIT, see [LICENSE](LICENSE).
