
# Drawing Guess-Off — Server

Node.js + Socket.io real-time server.

## Run locally

```bash
cd server
npm install
npm start
```
Server runs on http://localhost:3000

## Deploy (Render)

1) Push this repo to GitHub.
2) Create a new **Render > Web Service**:
   - Build Command: `npm install`
   - Start Command: `node index.js`
3) After it deploys, copy the URL (e.g., https://your-app.onrender.com).
4) Put that URL into `client/config.js` as `SERVER_URL` and redeploy the client to GitHub Pages.
