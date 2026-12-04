# GOOGLE HUNT backend

Node.js + Express + Socket.IO server for the GOOGLE HUNT browser game.

## Render settings
- Runtime: Node
- Root Directory: leave blank
- Build Command: `npm install`
- Start Command: `npm start`

## Environment variables
- `OPENAI_API_KEY`: secret API key (set in Render, never commit it)
- `OPENAI_MODEL`: `gpt-4o-mini`
- Do not set `PORT` manually; Render provides it.

## Notes
- Rooms are held in memory and reset when the server restarts.
- This is an initial multiplayer backend. The frontend must use the Socket.IO event names implemented in `server.js`.
- Webpage judging is conservative and returns UNVERIFIED when a page cannot be safely read.
