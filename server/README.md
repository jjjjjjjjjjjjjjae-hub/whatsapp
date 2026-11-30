# WhatsApp realtime server

This Cloudflare Worker gives every browser a persistent server number (`WA-100001`, ...), keeps the user directory in a SQLite-backed Durable Object, and relays direct messages over a hibernatable WebSocket.

Run locally with `npm install` and `cf dev`. Deploy with `cf deploy` after authenticating with Cloudflare. The frontend uses the Worker URL in `index.html` (`CHAT_API_BASE`).
