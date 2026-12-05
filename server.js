require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
app.get("/health", (_req, res) => res.json({ ok: true, service: "google-hunt", aiConfigured: Boolean(process.env.OPENAI_API_KEY) }));
app.get("/", (_req, res) => res.type("text").send("GOOGLE HUNT backend is running."));
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" }, pingInterval: 25000, pingTimeout: 20000 });
const rooms = new Map();
const makePin = () => String(Math.floor(100000 + Math.random() * 900000));
const clean = (v, max = 300) => String(v ?? "").trim().slice(0, max);
const roomFor = socket => rooms.get(socket.data.roomPin);
function publicRoom(r) {
  return {
    pin: r.pin, hostId: r.hostId, mode: r.mode, phase: r.phase, round: r.round,
    challenge: r.challenge, hunterId: r.hunterId, winnerId: r.winnerId || null,
    players: [...r.players.values()], submissions: r.submissions, history: r.history
  };
}
function sendRoom(r) { io.to(r.pin).emit("room:update", publicRoom(r)); }
function advanceRound(r) {
  const players = [...r.players.values()];
  if (!players.length) return;
  const current = players.findIndex(p => p.id === r.hunterId);
  r.hunterId = players[(current + 1) % players.length]?.id || r.hostId;
  r.round++;
  r.challenge = "";
  r.phase = "challenge";
  r.submissions = [];
}
function reply(ack, value) { if (typeof ack === "function") ack(value); }
function addPlayer(r, socket, name) {
  const player = { id: socket.id, name: clean(name, 18) || "Player", ready: false, score: 0, connected: true, isHost: socket.id === r.hostId, color: "#b6ff4a" };
  r.players.set(socket.id, player);
  socket.join(r.pin);
  socket.data.roomPin = r.pin;
}
io.on("connection", socket => {
  socket.on("room:create", (payload = {}, ack) => {
    let code;
    do { code = makePin(); } while (rooms.has(code));
    const r = { pin: code, hostId: socket.id, mode: clean(payload.mode || "classic", 20), phase: "lobby", round: 0, challenge: "", hunterId: socket.id, players: new Map(), submissions: [], history: [], winnerId: null };
    rooms.set(code, r);
    addPlayer(r, socket, payload.name || payload.nickname);
    sendRoom(r);
    reply(ack, { ok: true, pin: code, playerId: socket.id, state: publicRoom(r) });
  });
  socket.on("room:join", (payload = {}, ack) => {
    const r = rooms.get(clean(payload.pin || payload.code || payload.roomPin, 6));
    if (!r) return reply(ack, { ok: false, error: "Room not found." });
    if (r.phase !== "lobby") return reply(ack, { ok: false, error: "Game already started." });
    if (r.players.size >= 12) return reply(ack, { ok: false, error: "Room is full." });
    addPlayer(r, socket, payload.name || payload.nickname);
    sendRoom(r);
    reply(ack, { ok: true, pin: r.pin, playerId: socket.id, state: publicRoom(r) });
  });
  socket.on("room:reconnect", (payload = {}, ack) => {
    const r = rooms.get(clean(payload.pin, 6));
    if (!r) return reply(ack, { ok: false, error: "Room not found." });
    const old = r.players.get(payload.playerId);
    const name = clean(payload.name || old?.name || "Player", 18);
    addPlayer(r, socket, name);
    reply(ack, { ok: true, pin: r.pin, playerId: socket.id, state: publicRoom(r) });
    sendRoom(r);
  });
  socket.on("player:ready", (value, ack) => {
    const r = roomFor(socket), p = r?.players.get(socket.id);
    if (!p) return reply(ack, { ok: false, error: "You are not in a room." });
    p.ready = typeof value === "boolean" ? value : !!value?.ready;
    sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("game:start", (_payload = {}, ack) => {
    const r = roomFor(socket);
    if (!r || r.hostId !== socket.id) return reply(ack, { ok: false, error: "Only the host can start." });
    if (r.players.size < 2) return reply(ack, { ok: false, error: "You need at least 2 players." });
    if ([...r.players.values()].some(p => !p.ready)) return reply(ack, { ok: false, error: "Everyone must be ready first." });
    r.phase = "challenge"; r.round = 1; r.hunterId = r.hostId; r.challenge = ""; r.submissions = [];
    sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("round:begin", (payload = {}, ack) => {
    const r = roomFor(socket);
    if (!r || socket.id !== r.hunterId) return reply(ack, { ok: false, error: "Only the current hunter can set the challenge." });
    const challenge = clean(payload.challenge || payload.prompt || payload.text);
    if (!challenge) return reply(ack, { ok: false, error: "Enter a challenge first." });
    r.challenge = challenge; r.phase = "playing"; r.submissions = [];
    sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("submission:add", async (payload = {}, ack) => {
    const r = roomFor(socket), p = r?.players.get(socket.id);
    if (!r || !p || r.phase !== "playing") return reply(ack, { ok: false, error: "The hunt is not accepting submissions." });
    if (socket.id === r.hunterId) return reply(ack, { ok: false, error: "The hunter cannot submit this round." });
    if (r.submissions.some(s => s.playerId === socket.id)) return reply(ack, { ok: false, error: "You already submitted this round." });
    const url = clean(payload.url || payload.link, 2000);
    if (!/^https?:\/\//i.test(url)) return reply(ack, { ok: false, error: "Enter a valid webpage URL." });
    const item = { id: String(Date.now()) + socket.id, playerId: p.id, playerName: p.name, url, verdict: "PENDING", status: "pending", explanation: "Waiting for the host to review this evidence.", confidence: 0, points: 0 };
    r.submissions.push(item); sendRoom(r);
    reply(ack, { ok: true, result: item });
  });
  socket.on("round:next", (_payload, ack) => {
    const r = roomFor(socket);
    if (!r || r.hostId !== socket.id) return reply(ack, { ok: false, error: "Only the host can advance." });
    advanceRound(r);
    sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("host:skip", (_payload, ack) => {
    const r = roomFor(socket);
    if (!r || r.hostId !== socket.id) return reply(ack, { ok: false, error: "Only the host can skip." });
    advanceRound(r);
    sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("host:end", (_payload, ack) => {
    const r = roomFor(socket);
    if (!r || r.hostId !== socket.id) return reply(ack, { ok: false, error: "Only the host can end the game." });
    r.phase = "finished";
    const winner = [...r.players.values()].sort((a,b) => b.score-a.score)[0];
    r.winnerId = winner?.id || null; sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("host:restart", (_payload, ack) => {
    const r = roomFor(socket);
    if (!r || r.hostId !== socket.id) return reply(ack, { ok: false, error: "Only the host can restart." });
    r.phase = "lobby"; r.round = 0; r.challenge = ""; r.winnerId = null; r.submissions = []; r.history = [];
    for (const p of r.players.values()) { p.score = 0; p.ready = false; }
    sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("host:override", (payload = {}, ack) => {
    const r = roomFor(socket);
    if (!r || r.hostId !== socket.id) return reply(ack, { ok: false, error: "Only the host can review submissions." });
    const item = r.submissions.find(s => s.id === payload.submissionId);
    if (!item) return reply(ack, { ok: false, error: "Submission not found." });
    const p = r.players.get(item.playerId);
    const previousPoints = Number(item.points) || 0;
    const nextPoints = payload.verdict === "MATCH" ? 100 : 0;
    if (p) p.score = Math.max(0, p.score - previousPoints + nextPoints);
    item.verdict = payload.verdict; item.status = "reviewed"; item.points = nextPoints;
    item.explanation = payload.verdict === "MATCH" ? "Approved by the host." : "Rejected by the host.";
    item.overridden = true;
    const eligiblePlayers = [...r.players.values()].filter(player => player.id !== r.hunterId);
    const everyoneSubmitted = eligiblePlayers.length > 0 && eligiblePlayers.every(player => r.submissions.some(submission => submission.playerId === player.id));
    const everyoneReviewed = everyoneSubmitted && eligiblePlayers.every(player => r.submissions.some(submission => submission.playerId === player.id && submission.status === "reviewed"));
    if (everyoneReviewed) advanceRound(r);
    sendRoom(r); reply(ack, { ok: true, advanced: everyoneReviewed });
  });
  socket.on("disconnect", () => {
    const r = roomFor(socket), p = r?.players.get(socket.id);
    if (p) { p.connected = false; sendRoom(r); }
  });
});
async function judge(url, challenge) {
  if (!process.env.OPENAI_API_KEY) return { status: "UNVERIFIED", explanation: "AI judging is not configured. Add OPENAI_API_KEY in Render Environment.", confidence: 0 };
  const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
  try {
    let sourceText = "";
    let userContent;
    const parsedUrl = new URL(url);
    const isYouTube = /(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(parsedUrl.hostname);
    const isImage = /\.(png|jpe?g|gif|webp|avif)(\?|#|$)/i.test(parsedUrl.pathname);

    if (isYouTube) {
      const oembed = "https://www.youtube.com/oembed?url=" + encodeURIComponent(url) + "&format=json";
      const metaRes = await fetch(oembed, { signal: AbortSignal.timeout(9000) });
      if (!metaRes.ok) return { status: "UNVERIFIED", explanation: "YouTube did not provide video details for this link.", confidence: 0 };
      const meta = await metaRes.json();
      sourceText = "YouTube video title: " + (meta.title || "") + ". Channel: " + (meta.author_name || "") + ".";
      userContent = "Challenge: " + challenge + "\nURL: " + url + "\n" + sourceText + "\nJudge based on available video title and channel metadata only. If the challenge depends on what happens inside the video and the title does not prove it, choose UNVERIFIED.";
    } else if (isImage) {
      userContent = [
        { type: "text", text: "Challenge: " + challenge + "\nImage URL: " + url + "\nDoes this image visibly satisfy the challenge? Return UNVERIFIED if the image cannot be inspected." },
        { type: "image_url", image_url: { url, detail: "high" } }
      ];
    } else {
      const page = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { "User-Agent": "Mozilla/5.0 (compatible; GoogleHunt/1.0)" }, redirect: "follow" });
      if (!page.ok) return { status: "UNVERIFIED", explanation: "The website blocked access or returned an error.", confidence: 0 };
      const type = page.headers.get("content-type") || "";
      if (!type.includes("text/html")) return { status: "UNVERIFIED", explanation: "This link is not an HTML page. Submit a direct image link or YouTube link instead.", confidence: 0 };
      const html = (await page.text()).slice(0, 70000);
      const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const description = (html.match(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']*)["']/i)?.[1] || "");
      const body = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").slice(0, 10000);
      sourceText = "Page title: " + title + "\nDescription: " + description + "\nPage text: " + body;
      userContent = "Challenge: " + challenge + "\nURL: " + url + "\n" + sourceText;
    }

    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer " + process.env.OPENAI_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        model, temperature: 0, response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "You are the evidence judge for a friendly web scavenger-hunt game. Decide whether the submitted evidence satisfies the challenge. A page whose title and content clearly identify the requested subject is a MATCH. Do not demand exact wording if the meaning clearly matches. Use NO MATCH only when evidence clearly does not match. Use UNVERIFIED when evidence is inaccessible or insufficient. Return JSON with status (MATCH, NO MATCH, or UNVERIFIED), explanation, and confidence from 0 to 1." },
          { role: "user", content: userContent }
        ]
      })
    });
    const data = await response.json();
    if (!response.ok) return { status: "UNVERIFIED", explanation: "AI service error: " + clean(data.error?.message || ("HTTP " + response.status), 240), confidence: 0 };
    const raw = data.choices?.[0]?.message?.content || "";
    const parsed = JSON.parse(raw);
    const status = ["MATCH", "NO MATCH", "UNVERIFIED"].includes(parsed.status) ? parsed.status : "UNVERIFIED";
    let explanation = clean(parsed.explanation, 500);
    if (isYouTube) explanation += " (Judged from YouTube title/channel details, not the full video.)";
    return { status, explanation, confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)) };
  } catch (e) {
    return { status: "UNVERIFIED", explanation: "Could not inspect this link or complete AI judging: " + clean(e.message, 180), confidence: 0 };
  }
}
const port = Number(process.env.PORT || 3000);
server.listen(port, "0.0.0.0", () => console.log("GOOGLE HUNT listening on " + port));
