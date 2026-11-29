import express from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import pg from "pg";
import { Server } from "socket.io";
import { createServer } from "node:http";
import { randomBytes, createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import { parse as parseCookie, serialize as serializeCookie } from "cookie";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: process.env.ALLOWED_ORIGIN || true, credentials: true } });
const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false, max: 10 });
const PORT = Number(process.env.PORT || 3000);
const COOKIE = "teddy_session";
const TTL_DAYS = Number(process.env.SESSION_TTL_DAYS || 30);
const INVITE_TTL = Number(process.env.INVITE_TTL_SECONDS || 90);
const online = new Map();

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN, credentials: true }));
app.use(express.json({ limit: "32kb" }));
app.use("/api", rateLimit({ windowMs: 60_000, limit: 100, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(__dirname, { index: "index.html" }));

const hash = value => createHash("sha256").update(value).digest("hex");
const sessionCookie = token => serializeCookie(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: process.env.NODE_ENV === "production" ? "none" : "lax", path: "/", maxAge: TTL_DAYS * 86400 });
const getToken = req => parseCookie(req.headers.cookie || "")[COOKIE];
async function playerForToken(token) {
  if (!token) return null;
  const result = await pool.query(
    "SELECT p.id, p.friend_code, p.display_name FROM player_sessions s JOIN players p ON p.id=s.player_id WHERE s.token_hash=$1 AND s.expires_at>NOW()",
    [hash(token)]
  );
  return result.rows[0] || null;
}
async function requirePlayer(req, res, next) {
  try {
    const player = await playerForToken(getToken(req));
    if (!player) return res.status(401).json({ error: "Session expired" });
    req.player = player;
    pool.query("UPDATE players SET last_seen_at=NOW() WHERE id=$1", [player.id]).catch(() => {});
    next();
  } catch { res.status(500).json({ error: "Database error" }); }
}
async function allocateFriendCode(client, ipAddress, sessionToken) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const digest = createHmac("sha256", process.env.ID_SECRET || "local-development-only")
      .update(String(ipAddress) + "|" + sessionToken + "|" + attempt)
      .digest("hex");
    const code = String(parseInt(digest.slice(0, 12), 16) % 100000).padStart(5, "0");
    const result = await client.query(
      "INSERT INTO players(friend_code) VALUES($1) ON CONFLICT(friend_code) DO NOTHING RETURNING id, friend_code, display_name",
      [code]
    );
    if (result.rowCount) return result.rows[0];
  }
  throw new Error("Unable to allocate friend code");
}
async function ensureSession(req, res, next) {
  try {
    let player = await playerForToken(getToken(req));
    if (!player) {
      const client = await pool.connect();
      let token;
      try {
        await client.query("BEGIN");
        token = randomBytes(32).toString("base64url");
        player = await allocateFriendCode(client, req.ip, token);
        await client.query("INSERT INTO player_sessions(token_hash,player_id,expires_at) VALUES($1,$2,NOW()+($3 * INTERVAL '1 day'))", [hash(token), player.id, TTL_DAYS]);
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
      res.setHeader("Set-Cookie", sessionCookie(token));
    }
    req.player = player;
    next();
  } catch { res.status(500).json({ error: "Unable to create player session" }); }
}
app.get("/health", async (_req, res) => {
  try { await pool.query("SELECT 1"); res.json({ ok: true }); }
  catch { res.status(503).json({ ok: false }); }
});
app.get("/api/me", ensureSession, (req, res) => res.json({
  id: req.player.id, friendCode: req.player.friend_code, displayName: req.player.display_name,
  online: true
}));
app.patch("/api/me", requirePlayer, async (req, res) => {
  const name = String(req.body.displayName || "").trim().slice(0, 24);
  if (!name) return res.status(400).json({ error: "Display name required" });
  const result = await pool.query("UPDATE players SET display_name=$1 WHERE id=$2 RETURNING display_name", [name, req.player.id]);
  res.json({ displayName: result.rows[0].display_name });
});
app.get("/api/friends/:code", requirePlayer, async (req, res) => {
  const code = String(req.params.code).replace(/\D/g, "").padStart(5, "0");
  if (!/^\d{5}$/.test(code) || code === req.player.friend_code) return res.status(400).json({ error: "Enter a valid friend's 5-digit ID" });
  const result = await pool.query("SELECT id, friend_code, display_name FROM players WHERE friend_code=$1", [code]);
  if (!result.rowCount) return res.status(404).json({ error: "Player not found" });
  res.json({ id: result.rows[0].id, friendCode: result.rows[0].friend_code, displayName: result.rows[0].display_name, online: online.has(String(result.rows[0].id)) });
});
app.post("/api/rooms", requirePlayer, async (req, res) => {
  const playerLimit = Math.max(2, Math.min(8, Number(req.body.playerLimit) || 2));
  const roomId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let roomCode;
    for (let i = 0; i < 20; i++) {
      roomCode = randomBytes(4).toString("hex").slice(0, 6).toUpperCase();
      const exists = await client.query("SELECT 1 FROM game_rooms WHERE room_code=$1", [roomCode]);
      if (!exists.rowCount) break;
    }
    await client.query("INSERT INTO game_rooms(id,host_player_id,room_code,player_limit,board_size,board) VALUES($1,$2,$3,$4,$5,$6)", [roomId, req.player.id, roomCode, playerLimit, playerLimit + 1, JSON.stringify(Array((playerLimit + 1) ** 2).fill(null))]);
    await client.query("INSERT INTO room_players(room_id,player_id,seat_index,mark) VALUES($1,$2,0,'X')", [roomId, req.player.id]);
    await client.query("INSERT INTO room_settings(room_id) VALUES($1)", [roomId]);
    await client.query("COMMIT");
    res.status(201).json({ roomId, roomCode, playerLimit, boardSize: playerLimit + 1 });
  } catch (error) { await client.query("ROLLBACK"); res.status(500).json({ error: "Unable to create room" }); }
  finally { client.release(); }
});
app.post("/api/invites", requirePlayer, async (req, res) => {
  const recipientCode = String(req.body.friendCode || "").replace(/\D/g, "");
  if (!/^\d{5}$/.test(recipientCode) || recipientCode === req.player.friend_code) return res.status(400).json({ error: "Invalid friend ID" });
  const recipient = await pool.query("SELECT id,friend_code,display_name FROM players WHERE friend_code=$1", [recipientCode]);
  if (!recipient.rowCount) return res.status(404).json({ error: "Friend ID not found" });
  const target = recipient.rows[0], socketId = online.get(String(target.id));
  if (!socketId) return res.status(409).json({ error: "Friend is offline. Invitations appear only while the recipient has the game open." });
  const room = req.body.roomId ? await pool.query("SELECT id,status FROM game_rooms WHERE id=$1 AND host_player_id=$2", [req.body.roomId, req.player.id]) : null;
  if (req.body.roomId && (!room?.rowCount || room.rows[0].status !== "waiting")) return res.status(400).json({ error: "Room unavailable" });
  const inviteId = randomUUID();
  await pool.query("INSERT INTO friend_invites(id,sender_player_id,recipient_player_id,room_id,expires_at) VALUES($1,$2,$3,$4,NOW()+($5 * INTERVAL '1 second'))", [inviteId, req.player.id, target.id, req.body.roomId || null, INVITE_TTL]);
  io.to(socketId).emit("friend:invite", { inviteId, senderCode: req.player.friend_code, senderName: req.player.display_name, roomId: req.body.roomId || null, message: "You want to accept the request?" });
  res.status(201).json({ inviteId, expiresIn: INVITE_TTL });
});
app.post("/api/invites/:id/respond", requirePlayer, async (req, res) => {
  const accept = req.body.accept === true;
  const result = await pool.query(
    "UPDATE friend_invites SET status=$1,responded_at=NOW() WHERE id=$2 AND recipient_player_id=$3 AND status='pending' AND expires_at>NOW() RETURNING sender_player_id,room_id",
    [accept ? "accepted" : "declined", req.params.id, req.player.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: "Invitation expired or unavailable" });
  if (accept && result.rows[0].room_id) {
    const joined = await joinRoom(result.rows[0].room_id, req.player.id);
    if (!joined.ok) return res.status(409).json({ error: joined.error });
    io.to("player:" + result.rows[0].sender_player_id).emit("friend:accepted", { roomId: result.rows[0].room_id, player: req.player.friend_code });
    io.to("room:" + result.rows[0].room_id).emit("room:state", joined.state);
    return res.json({ accepted: true, room: joined.state });
  }
  res.json({ accepted: accept });
});
async function roomState(roomId) {
  const result = await pool.query(
    "SELECT r.id,r.room_code,r.status,r.player_limit,r.board_size,r.board,r.turn_index,r.winner_player_id, COALESCE(json_agg(json_build_object('playerId',p.id,'friendCode',p.friend_code,'name',p.display_name,'seat',rp.seat_index,'mark',rp.mark) ORDER BY rp.seat_index) FILTER (WHERE p.id IS NOT NULL),'[]') AS players FROM game_rooms r LEFT JOIN room_players rp ON rp.room_id=r.id LEFT JOIN players p ON p.id=rp.player_id WHERE r.id=$1 GROUP BY r.id",
    [roomId]
  );
  return result.rows[0] || null;
}
async function joinRoom(roomId, playerId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const room = await client.query("SELECT * FROM game_rooms WHERE id=$1 FOR UPDATE", [roomId]);
    if (!room.rowCount || room.rows[0].status !== "waiting") { await client.query("ROLLBACK"); return { ok: false, error: "Room is not accepting players" }; }
    const existing = await client.query("SELECT 1 FROM room_players WHERE room_id=$1 AND player_id=$2", [roomId, playerId]);
    if (!existing.rowCount) {
      const count = await client.query("SELECT COUNT(*)::int AS n FROM room_players WHERE room_id=$1", [roomId]);
      if (count.rows[0].n >= room.rows[0].player_limit) { await client.query("ROLLBACK"); return { ok: false, error: "Room is full" }; }
      const seat = count.rows[0].n;
      const marks = ["X","O","△","□","◇","☆","+","●"];
      await client.query("INSERT INTO room_players(room_id,player_id,seat_index,mark) VALUES($1,$2,$3,$4)", [roomId, playerId, seat, marks[seat]]);
      if (seat + 1 === room.rows[0].player_limit) await client.query("UPDATE game_rooms SET status='playing',updated_at=NOW() WHERE id=$1", [roomId]);
    }
    await client.query("COMMIT");
    return { ok: true, state: await roomState(roomId) };
  } catch (error) { await client.query("ROLLBACK"); return { ok: false, error: "Unable to join room" }; }
  finally { client.release(); }
}
app.post("/api/rooms/:id/join", requirePlayer, async (req, res) => {
  const joined = await joinRoom(req.params.id, req.player.id);
  if (!joined.ok) return res.status(409).json({ error: joined.error });
  io.to("room:" + req.params.id).emit("room:state", joined.state);
  res.json(joined.state);
});
app.get("/api/rooms/:id", requirePlayer, async (req, res) => {
  const state = await roomState(req.params.id);
  if (!state || !state.players.some(p => String(p.playerId) === String(req.player.id))) return res.status(404).json({ error: "Room not found" });
  res.json(state);
});
function findWinner(board, n, mark) {
  const lines = [];
  for (let r=0;r<n;r++) lines.push(Array.from({length:n},(_,c)=>r*n+c));
  for (let c=0;c<n;c++) lines.push(Array.from({length:n},(_,r)=>r*n+c));
  lines.push(Array.from({length:n},(_,i)=>i*n+i),Array.from({length:n},(_,i)=>i*n+(n-1-i)));
  return lines.find(line => line.every(i => board[i] === mark)) || null;
}
io.use(async (socket, next) => {
  try {
    const token = parseCookie(socket.handshake.headers.cookie || "")[COOKIE];
    const player = await playerForToken(token);
    if (!player) return next(new Error("Session required"));
    socket.data.player = player;
    next();
  } catch { next(new Error("Authentication failed")); }
});
io.on("connection", socket => {
  const player = socket.data.player;
  const pid = String(player.id);
  online.set(pid, socket.id);
  socket.join("player:" + pid);
  socket.emit("presence:self", { friendCode: player.friend_code });
  socket.on("room:watch", async roomId => {
    const state = await roomState(roomId);
    if (state?.players.some(p => String(p.playerId) === pid)) {
      socket.join("room:" + roomId);
      socket.emit("room:state", state);
    }
  });
  socket.on("room:move", async ({ roomId, cellIndex } = {}, ack = () => {}) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const room = await client.query("SELECT * FROM game_rooms WHERE id=$1 FOR UPDATE", [roomId]);
      if (!room.rowCount || room.rows[0].status !== "playing") throw new Error("Game is not active");
      const members = await client.query("SELECT player_id,seat_index,mark FROM room_players WHERE room_id=$1 ORDER BY seat_index", [roomId]);
      const seat = members.rows.findIndex(p => String(p.player_id) === pid);
      if (seat < 0 || seat !== room.rows[0].turn_index) throw new Error("Not your turn");
      const board = room.rows[0].board;
      if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex >= board.length || board[cellIndex] !== null) throw new Error("Invalid square");
      const mark = members.rows[seat].mark;
      board[cellIndex] = mark;
      const moveNumber = (await client.query("SELECT COUNT(*)::int AS n FROM game_moves WHERE room_id=$1", [roomId])).rows[0].n + 1;
      await client.query("INSERT INTO game_moves(room_id,player_id,move_number,cell_index,mark) VALUES($1,$2,$3,$4,$5)", [roomId, player.id, moveNumber, cellIndex, mark]);
      const win = findWinner(board, room.rows[0].board_size, mark);
      const draw = !win && board.every(Boolean);
      const nextTurn = (seat + 1) % members.rows.length;
      await client.query("UPDATE game_rooms SET board=$1,turn_index=$2,status=$3,winner_player_id=$4,updated_at=NOW() WHERE id=$5", [JSON.stringify(board), nextTurn, win || draw ? "finished" : "playing", win ? player.id : null, roomId]);
      await client.query("COMMIT");
      const state = await roomState(roomId);
      io.to("room:" + roomId).emit("room:state", state);
      ack({ ok: true });
    } catch (error) { await client.query("ROLLBACK"); ack({ ok: false, error: error.message || "Move rejected" }); }
    finally { client.release(); }
  });
  socket.on("room:message", async ({ roomId, message } = {}) => {
    const text = String(message || "").trim().slice(0, 240);
    if (!text) return;
    const member = await pool.query("SELECT 1 FROM room_players WHERE room_id=$1 AND player_id=$2", [roomId, player.id]);
    if (!member.rowCount) return;
    await pool.query("INSERT INTO host_messages(room_id,player_id,message) VALUES($1,$2,$3)", [roomId, player.id, text]);
    io.to("room:" + roomId).emit("room:message", { friendCode: player.friend_code, name: player.display_name, message: text });
  });
  socket.on("disconnect", () => { if (online.get(pid) === socket.id) online.delete(pid); });
});

async function bootstrap() {
  const schema = await readFile(path.join(__dirname, "db", "schema.sql"), "utf8");
  await pool.query(schema);
  httpServer.listen(PORT, "0.0.0.0", () => process.stdout.write("Little Teddy multiplayer listening on " + PORT + "
"));
}
bootstrap().catch(error => { process.stderr.write(String(error) + "
"); process.exit(1); });
