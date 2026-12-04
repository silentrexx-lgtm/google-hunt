require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
app.get("/health", (_req, res) => res.json({ ok: true, service: "google-hunt" }));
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
    const result = await judge(url, r.challenge);
    const item = { id: String(Date.now()) + socket.id, playerId: socket.id, playerName: p.name, url, verdict: result.status, status: result.status === "UNVERIFIED" ? "unverified" : "checked", explanation: result.explanation, confidence: Math.round(result.confidence * 100), points: result.status === "MATCH" ? 100 : 0 };
    if (item.points) p.score += item.points;
    r.submissions.push(item); sendRoom(r);
    reply(ack, { ok: true, result: item });
  });
  socket.on("round:next", (_payload, ack) => {
    const r = roomFor(socket);
    if (!r || r.hostId !== socket.id) return reply(ack, { ok: false, error: "Only the host can advance." });
    const players = [...r.players.values()];
    const current = players.findIndex(p => p.id === r.hunterId);
    r.hunterId = players[(current + 1) % players.length]?.id || r.hostId;
    r.round++; r.challenge = ""; r.phase = "challenge"; r.submissions = [];
    sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("host:skip", (_payload, ack) => {
    const r = roomFor(socket);
    if (!r || r.hostId !== socket.id) return reply(ack, { ok: false, error: "Only the host can skip." });
    r.phase = "between"; sendRoom(r); reply(ack, { ok: true });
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
    if (p) p.score = Math.max(0, p.score + (payload.verdict === "MATCH" ? 100 : item.verdict === "MATCH" ? -100 : 0));
    item.verdict = payload.verdict; item.points = payload.verdict === "MATCH" ? 100 : 0; item.overridden = true;
    sendRoom(r); reply(ack, { ok: true });
  });
  socket.on("disconnect", () => {
    const r = roomFor(socket), p = r?.players.get(socket.id);
    if (p) { p.connected = false; sendRoom(r); }
  });
});
async function judge(url, challenge) {
  if (!process.env.OPENAI_API_KEY) return { status: "UNVERIFIED", explanation: "AI judging is not configured on the server.", confidence: 0 };
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 9000);
    const page = await fetch(url, { signal: controller.signal, headers: { "User-Agent": "GoogleHuntBot/1.0" }, redirect: "follow" });
    clearTimeout(timeout);
    if (!page.ok || !(page.headers.get("content-type") || "").includes("text/html")) return { status: "UNVERIFIED", explanation: "The webpage could not be read.", confidence: 0 };
    const html = (await page.text()).slice(0, 40000).replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 9000);
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer " + process.env.OPENAI_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0, messages: [
        { role: "system", content: "Judge whether webpage text satisfies the challenge. Return only JSON: status (MATCH, NO MATCH, or UNVERIFIED), explanation, confidence (0 to 1). Be conservative." },
        { role: "user", content: "Challenge: " + challenge + "\nURL: " + url + "\nPage text: " + html }
      ] })
    });
    const data = await response.json();
    const raw = data.choices?.[0]?.message?.content || "";
    const parsed = JSON.parse(raw.replace(/```json|\```/g, "").trim());
    const status = ["MATCH", "NO MATCH", "UNVERIFIED"].includes(parsed.status) ? parsed.status : "UNVERIFIED";
    return { status, explanation: clean(parsed.explanation, 500), confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)) };
  } catch (_e) {
    return { status: "UNVERIFIED", explanation: "The page or AI judge could not verify this submission.", confidence: 0 };
  }
}
const port = Number(process.env.PORT || 3000);
server.listen(port, "0.0.0.0", () => console.log("GOOGLE HUNT listening on " + port));
