# QuickShare ⚡

A fast, solid monochrome black & white file-sharing web application built with **React (Vite)** on the frontend and **Node.js (Express)** on the backend.

---

## 🚀 Quick Setup & Run Instructions

Open **two terminal windows**:

### 1. Backend Server (Port 5001)
```bash
cd backend
npm install
npm run dev
```
> Server runs at: **http://localhost:5001** (Handles unlimited 5GB+ streaming direct to disk with 24h auto-expiry)

### 2. Frontend Client (Port 5173)
```bash
cd frontend
npm install
npm run dev
```
> Web app opens at: **http://localhost:5173**

---

## ⚡ Key Features

1. **Direct P2P Mode (5GB+ Free — Zero Server Disk)**:
   - Streams files directly browser-to-browser using **WebRTC DataChannels** + **WebSocket signaling** (`/ws/p2p`).
   - Uses **0 MB of server storage**, works seamlessly on free cloud tiers like Render for 5GB+ transfers, and uses Disk/OPFS streaming on the receiver side to avoid RAM exhaustion.

2. **Cloud Link (24h Auto-Expiry & Chunked Uploads)**:
   - Uploads files > 20 MB in 10 MB binary chunks to disk (`backend/uploads/`) so reverse proxies don't time out.
   - Supports optional "Burn after 1st download" and automatic 24-hour cleanup.

3. **Solid Black & White Monochrome UI**:
   - Clean, high-contrast aesthetic in pure `#000000` and `#ffffff`.

4. **Instant Shareable Links, QR Codes & 6-Digit Quick Codes**:
   - **Shareable Link**: Click **"Copy Link"** to copy `/?download=<transferId>`.
   - **QR Code**: Automatically generated SVG QR code for instant phone camera scanning.
   - **Quick Code**: 6-digit numeric PIN for fast cross-device entry on the Receive tab.

5. **Dedicated Download Page**:
   - Shows file name, size, type, live streaming progress (for P2P), and clear error states for invalid or expired links.

---

## 🌐 GitHub Pages Live Demo
When deployed to GitHub Pages:
- **URL**: `https://jainilpatel301208.github.io/Quickshare/`
- Supports offline in-browser storage (IndexedDB) for client-side demo sharing, plus full connection to your local backend for 5GB+ transfers!
