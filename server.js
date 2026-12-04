require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.get("/health", (_req, res) => res.json({ ok: true, service: "google-hunt" }));
app.get("/", (_req, res) => res.type("text").send("GOOGLE HUNT backend is running."));
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" }, pingInterval: 25000, pingTimeout: 20000 });

const rooms = new Map();
const pin = () => String(Math.floor(100000 + Math.random() * 900000));
const clean = (v, max = 24) => String(v ?? "").trim().slice(0, max);
const roomFor = (socket) => [...rooms.values()].find(r => r.players.has(socket.id));
function publicRoom(r) {
  return { pin: r.pin, hostId: r.hostId, status: r.status, mode: r.mode, players: [...r.players.values()], round: r.round, challenge: r.challenge, history: r.history };
}
function emitRoom(r) { io.to(r.pin).emit("room:update", publicRoom(r)); io.to(r.pin).emit("room:state", publicRoom(r)); }
function addPlayer(r, socket, name) {
  const player = { id: socket.id, name: clean(name, 20) || "Player", ready: false, score: 0, connected: true };
  r.players.set(socket.id, player); socket.join(r.pin); socket.data.roomPin = r.pin;
  return player;
}
io.on("connection", socket => {
  socket.emit("server:ready", { ok: true });
  socket.on("room:create", (payload = {}, ack) => {
    let code; do { code = pin(); } while (rooms.has(code));
    const r = { pin: code, hostId: socket.id, status: "lobby", mode: "classic", players: new Map(), round: 0, challenge: "", history: [], timer: null };
    rooms.set(code, r); addPlayer(r, socket, payload.name || payload.nickname || "Host");
    emitRoom(r); if (typeof ack === "function") ack({ ok: true, pin: code, room: publicRoom(r) });
    socket.emit("room:created", { pin: code, room: publicRoom(r) });
  });
  socket.on("room:join", (payload = {}, ack) => {
    const code = clean(payload.pin || payload.code || payload.roomPin, 6);
    const r = rooms.get(code);
    if (!r) { const e = { ok: false, error: "Room not found." }; if (ack) ack(e); else socket.emit("room:error", e); return; }
    if (r.status !== "lobby") { const e = { ok: false, error: "Game already started." }; if (ack) ack(e); else socket.emit("room:error", e); return; }
    addPlayer(r, socket, payload.name || payload.nickname); emitRoom(r);
    if (ack) ack({ ok: true, room: publicRoom(r) });
    socket.emit("room:joined", { room: publicRoom(r) });
  });
  socket.on("room:reconnect", (payload = {}, ack) => {
    const r = rooms.get(clean(payload.pin, 6));
    const name = clean(payload.name || payload.nickname);
    if (!r) { if (ack) ack({ ok: false, error: "Room not found." }); return; }
    const old = [...r.players.values()].find(p => p.name === name && !p.connected);
    if (old) r.players.delete(old.id);
    addPlayer(r, socket, name); emitRoom(r); if (ack) ack({ ok: true, room: publicRoom(r) });
  });
  socket.on("player:ready", (payload = {}) => {
    const r = rooms.get(socket.data.roomPin); const p = r?.players.get(socket.id); if (!p) return;
    p.ready = typeof payload === "boolean" ? payload : payload.ready !== false; emitRoom(r);
  });
  socket.on("game:start", (payload = {}) => {
    const r = rooms.get(socket.data.roomPin); if (!r || r.hostId !== socket.id) return;
    r.status = "playing"; r.mode = clean(payload.mode || "classic", 20); r.round = 0; emitRoom(r);
    io.to(r.pin).emit("game:started", publicRoom(r));
  });
  socket.on("round:begin", (payload = {}) => {
    const r = rooms.get(socket.data.roomPin); if (!r || r.hostId !== socket.id) return;
    r.round++; r.challenge = clean(payload.challenge || payload.prompt || payload.text, 300);
    r.hunterId = payload.hunterId || socket.id; r.status = "playing";
    emitRoom(r); io.to(r.pin).emit("round:started", { round: r.round, challenge: r.challenge, hunterId: r.hunterId });
  });
  socket.on("submission:add", async (payload = {}, ack) => {
    const r = rooms.get(socket.data.roomPin); const p = r?.players.get(socket.id);
    if (!r || !p) return;
    if (socket.id === r.hunterId) { if (ack) ack({ ok: false, error: "The hunter cannot submit this round." }); return; }
    const url = clean(payload.url || payload.link, 2000);
    if (!/^https?:\/\//i.test(url)) { if (ack) ack({ ok: false, error: "Enter a valid webpage URL." }); return; }
    const result = await judge(url, r.challenge);
    if (result.status === "MATCH") p.score += 100;
    const item = { player: p.name, url, ...result, points: result.status === "MATCH" ? 100 : 0, at: Date.now() };
    r.history.push(item); io.to(r.pin).emit("submission:result", item); emitRoom(r);
    if (ack) ack({ ok: true, result: item });
  });
  socket.on("round:next", () => {
    const r = rooms.get(socket.data.roomPin); if (!r || r.hostId !== socket.id) return;
    const players = [...r.players.values()]; if (players.length) r.hunterId = players[r.round % players.length].id;
    r.challenge = ""; emitRoom(r); io.to(r.pin).emit("round:next", { hunterId: r.hunterId });
  });
  socket.on("host:skip", () => { const r = rooms.get(socket.data.roomPin); if (r?.hostId === socket.id) io.to(r.pin).emit("round:skipped"); });
  socket.on("host:end", () => { const r = rooms.get(socket.data.roomPin); if (r?.hostId === socket.id) { r.status = "ended"; emitRoom(r); io.to(r.pin).emit("game:ended", publicRoom(r)); } });
  socket.on("host:restart", () => { const r = rooms.get(socket.data.roomPin); if (r?.hostId === socket.id) { r.status = "lobby"; r.round = 0; r.history = []; for (const p of r.players.values()) { p.score = 0; p.ready = false; } emitRoom(r); } });
  socket.on("host:override", (payload = {}) => {
    const r = rooms.get(socket.data.roomPin); if (!r || r.hostId !== socket.id) return;
    const target = [...r.players.values()].find(p => p.id === payload.playerId || p.name === payload.player || p.name === payload.name);
    if (target) { target.score += Number(payload.points ?? 100); emitRoom(r); }
  });
  socket.on("disconnect", () => {
    const r = rooms.get(socket.data.roomPin); const p = r?.players.get(socket.id);
    if (p) { p.connected = false; emitRoom(r); setTimeout(() => { const current = rooms.get(r.pin); if (current?.players.get(socket.id)?.connected === false) { current.players.delete(socket.id); emitRoom(current); } }, 120000); }
  });
});

async function judge(url, challenge) {
  if (!process.env.OPENAI_API_KEY) return { status: "UNVERIFIED", explanation: "AI judging is not configured on the server.", confidence: 0 };
  try {
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 9000);
    const page = await fetch(url, { signal: controller.signal, headers: { "User-Agent": "GoogleHuntBot/1.0" }, redirect: "follow" });
    clearTimeout(timeout);
    if (!page.ok) return { status: "UNVERIFIED", explanation: "The webpage could not be accessed.", confidence: 0 };
    const type = page.headers.get("content-type") || "";
    if (!type.includes("text/html")) return { status: "UNVERIFIED", explanation: "The URL did not return an HTML webpage.", confidence: 0 };
    const html = (await page.text()).slice(0, 50000).replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").slice(0, 12000);
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST", headers: { "Authorization": "Bearer " + process.env.OPENAI_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0, messages: [
        { role: "system", content: "Judge whether the webpage content satisfies the challenge. Be conservative. Return only JSON with status MATCH, NO MATCH, or UNVERIFIED, explanation, and confidence from 0 to 1. If content is insufficient, choose UNVERIFIED." },
        { role: "user", content: "Challenge: " + challenge + "\nURL: " + url + "\nPage text: " + html }
      ] })
    });
    const data = await response.json(); const raw = data.choices?.[0]?.message?.content || "";
    const parsed = JSON.parse(raw.replace(/```json|\```/g, "").trim());
    const status = ["MATCH", "NO MATCH", "UNVERIFIED"].includes(parsed.status) ? parsed.status : "UNVERIFIED";
    return { status, explanation: clean(parsed.explanation, 500), confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)) };
  } catch (_e) { return { status: "UNVERIFIED", explanation: "The page or AI judge could not verify this submission.", confidence: 0 }; }
}
const port = Number(process.env.PORT || 3000);
server.listen(port, "0.0.0.0", () => console.log("GOOGLE HUNT listening on " + port));
