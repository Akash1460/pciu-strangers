# PCIU Strangers

Anonymous random 1-to-1 text chat (Node.js + Express + Socket.io).

## Run locally
    npm install
    ADMIN_PASSWORD=yourpassword npm start      # Windows PowerShell: $env:ADMIN_PASSWORD="yourpassword"; npm start
Open http://localhost:3000  ·  Moderation panel: http://localhost:3000/admin (any username, your password)

## Deploy
Needs a host that keeps a Node process running (WebSockets): VPS, Render, Railway, Fly.io.
Set env vars: PORT (usually automatic), ADMIN_PASSWORD. Put it behind HTTPS (nginx/Caddy or the host's SSL).
Run only ONE instance (matching queue is in memory). reports/bans are saved in data.json.

## Notes
- Chats are never stored on the server; only the last 30 messages of a reported chat are kept for review.
- 3 reports in 24h => automatic 24h ban (device id + IP). Admin can ban 24h / 7 days manually.
- Edit interests list in public/index.html (PRESETS) and departments in the <select id="dept">.
