import express from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import pg from "pg";
import { Server } from "socket.io";
import { createServer } from "node:http";
import { randomBytes, createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import { parse as parseCookie, serialize as serializeCookie } from "cookie";
import { createClient } from "redis";
import { createAdapter } from "@socket.io/redis-adapter";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { serveClient: true, maxHttpBufferSize: 1e5, cors: { origin: process.env.ALLOWED_ORIGIN || true, credentials: true } });
const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false, max: 10 });
const PORT = Number(process.env.PORT || 3000);
const COOKIE = "teddy_session";
const SESSION_HOURS = 24 * 7;
const INVITE_SECONDS = 60;
const online = new Map();
let redis = null;

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || true, credentials: true }));
app.use(express.json({ limit: "16kb" }));
app.use("/api", rateLimit({ windowMs: 60_000, limit: 80, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(root, { index: "index.html" }));

const sha = value => createHash("sha256").update(value).digest("hex");
const cookieOptions = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: SESSION_HOURS * 3600 };
const tokenFrom = (headers, bearerToken) => {
  const authorization = headers?.authorization || headers?.Authorization || "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  return bearerToken || bearer || parseCookie(headers?.cookie || "")[COOKIE];
};
async function playerForToken(token) {
  if (!token) return null;
  const q = await pool.query("SELECT p.id,p.friend_code,p.display_name FROM player_sessions s JOIN players p ON p.id=s.player_id WHERE s.token_hash=$1 AND s.expires_at>NOW()", [sha(token)]);
  if (!q.rowCount) return null;
  await pool.query("UPDATE player_sessions SET last_seen_at=NOW(),expires_at=NOW()+INTERVAL '7 days' WHERE token_hash=$1", [sha(token)]);
  await pool.query("UPDATE players SET last_seen_at=NOW() WHERE id=$1", [q.rows[0].id]);
  return q.rows[0];
}
async function ensurePlayer(req,res,next) {
  try {
    let token = tokenFrom(req.headers);
    let player = await playerForToken(token);
    if (!player) {
      token = randomBytes(32).toString("base64url");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        let created = null;
        const ipDigest = createHmac("sha256", process.env.ID_SECRET).update(String(req.ip || "unknown")).digest("hex");
        for (let attempt=0; attempt<100; attempt++) {
          const material = createHmac("sha256", process.env.ID_SECRET).update(String(req.ip || "unknown")+":"+token+":"+attempt).digest();
          const code = String(material.readUInt32BE(0)%100000).padStart(5,"0");
          const insert = await client.query("INSERT INTO players(friend_code,ip_hash) VALUES($1,$2) ON CONFLICT(friend_code) DO NOTHING RETURNING id,friend_code,display_name", [code,ipDigest]);
          if (insert.rowCount) { created=insert.rows[0]; break; }
        }
        if (!created) throw new Error("PLAYER_ID_POOL_FULL");
        await client.query("INSERT INTO player_sessions(token_hash,player_id,expires_at,last_seen_at) VALUES($1,$2,NOW()+INTERVAL '7 days',NOW())", [sha(token),created.id]);
        await client.query("COMMIT");
        player=created;
      } catch(error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    }
    req.player=player; req.sessionToken=token; next();
  } catch(error) {
    if (error.message==="PLAYER_ID_POOL_FULL") return res.status(503).json({error:"No temporary player IDs are currently available"});
    res.status(500).json({error:"Unable to create player session"});
  }
}
async function requirePlayer(req,res,next) {
  try { const player=await playerForToken(tokenFrom(req.headers)); if(!player) return res.status(401).json({error:"Session expired. Refresh the page."}); req.player=player; next(); }
  catch { res.status(500).json({error:"Session validation failed"}); }
}
async function stateOf(roomId) {
  const q=await pool.query("SELECT r.id,r.room_code,r.status,r.player_limit,r.board_size,r.board,r.turn_index,r.winner_player_id,r.host_player_id,r.beer_side_mode,COALESCE(json_agg(json_build_object('playerId',p.id,'friendCode',p.friend_code,'name',p.display_name,'seat',rp.seat_index,'mark',rp.mark) ORDER BY rp.seat_index) FILTER(WHERE p.id IS NOT NULL),'[]') AS players FROM game_rooms r LEFT JOIN room_players rp ON rp.room_id=r.id LEFT JOIN players p ON p.id=rp.player_id WHERE r.id=$1 GROUP BY r.id",[roomId]);
  return q.rows[0] || null;
}
async function joinRoom(roomId,playerId) {
  const c=await pool.connect();
  try {
    await c.query("BEGIN");
    const q=await c.query("SELECT * FROM game_rooms WHERE id=$1 FOR UPDATE",[roomId]);
    if(!q.rowCount || q.rows[0].status!=="waiting") throw new Error("Room is not accepting players");
    const exists=await c.query("SELECT 1 FROM room_players WHERE room_id=$1 AND player_id=$2",[roomId,playerId]);
    if(!exists.rowCount) {
      const count=await c.query("SELECT COUNT(*)::int AS n FROM room_players WHERE room_id=$1",[roomId]);
      if(count.rows[0].n>=q.rows[0].player_limit) throw new Error("Room is full");
      const marks=["X","O","△","□","◇","☆"];
      const seat=count.rows[0].n;
      await c.query("INSERT INTO room_players(room_id,player_id,seat_index,mark) VALUES($1,$2,$3,$4)",[roomId,playerId,seat,marks[seat]]);
      if(seat+1===q.rows[0].player_limit) await c.query("UPDATE game_rooms SET status='playing',updated_at=NOW() WHERE id=$1",[roomId]);
    }
    await c.query("COMMIT");
    return {ok:true,state:await stateOf(roomId)};
  } catch(e) { await c.query("ROLLBACK"); return {ok:false,error:e.message}; }
  finally { c.release(); }
}
function winningLine(board,n,mark) {
  const lines=[];
  for(let r=0;r<n;r++) lines.push(Array.from({length:n},(_,c)=>r*n+c));
  for(let c=0;c<n;c++) lines.push(Array.from({length:n},(_,r)=>r*n+c));
  lines.push(Array.from({length:n},(_,i)=>i*n+i),Array.from({length:n},(_,i)=>i*n+(n-1-i)));
  return lines.find(line=>line.every(i=>board[i]===mark))||null;
}
app.get("/health",async(_req,res)=>{try{await pool.query("SELECT 1");res.json({ok:true,redis:!!redis})}catch{res.status(503).json({ok:false})}});
app.get("/api/me",ensurePlayer,(req,res)=>{
  res.append("Set-Cookie",serializeCookie(COOKIE,req.sessionToken,cookieOptions));
  res.set("Cache-Control","no-store");
  res.json({id:req.player.id,friendCode:req.player.friend_code,displayName:req.player.display_name,sessionToken:req.sessionToken});
});
app.post("/api/session/refresh",requirePlayer,(req,res)=>{
  const token=tokenFrom(req.headers);
  res.append("Set-Cookie",serializeCookie(COOKIE,token,cookieOptions));
  res.json({ok:true,id:req.player.id,friendCode:req.player.friend_code});
});
app.post("/api/rooms",requirePlayer,async(req,res)=>{
  const playerLimit=Math.max(2,Math.min(6,Number(req.body.playerLimit)||2)),size=playerLimit+1,id=randomUUID(),board=Array(size*size).fill(null);
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    let roomCode;
    for(let i=0;i<30;i++){const code=randomBytes(4).toString("hex").slice(0,6).toUpperCase();const check=await client.query("SELECT 1 FROM game_rooms WHERE room_code=$1",[code]);if(!check.rowCount){roomCode=code;break}}
    if(!roomCode) throw new Error("Unable to allocate room code");
    await client.query("INSERT INTO game_rooms(id,host_player_id,room_code,player_limit,board_size,board) VALUES($1,$2,$3,$4,$5,$6)",[id,req.player.id,roomCode,playerLimit,size,JSON.stringify(board)]);
    await client.query("INSERT INTO room_players(room_id,player_id,seat_index,mark) VALUES($1,$2,0,'X')",[id,req.player.id]);
    await client.query("INSERT INTO room_settings(room_id) VALUES($1)",[id]);
    await client.query("COMMIT");
    res.status(201).json({roomId:id,roomCode,playerLimit,boardSize:size});
  } catch(e){await client.query("ROLLBACK");res.status(500).json({error:e.message})} finally{client.release()}
});
app.post("/api/invites",requirePlayer,async(req,res)=>{
  const code=String(req.body.friendCode||"").trim();
  if(!/^\d{5}$/.test(code)||code===req.player.friend_code) return res.status(400).json({error:"Enter a valid 5-digit friend ID"});
  const target=await pool.query("SELECT id,friend_code FROM players WHERE friend_code=$1",[code]);
  if(!target.rowCount) return res.status(404).json({error:"Player not found"});
  const targetId=String(target.rows[0].id),socketId=(redis ? await redis.get("player:"+targetId+":socket") : null) || online.get(targetId);
  if(!socketId) return res.status(404).json({error:"This player is not currently online."});
  const roomId=req.body.roomId;
  if(!roomId) return res.status(400).json({error:"Create a room first"});
  const room=await pool.query("SELECT id,status,host_player_id FROM game_rooms WHERE id=$1",[roomId]);
  if(!room.rowCount||String(room.rows[0].host_player_id)!==String(req.player.id)||room.rows[0].status!=="waiting") return res.status(403).json({error:"Only the host can invite players to a waiting room"});
  const pending=await pool.query("SELECT 1 FROM friend_invites WHERE sender_player_id=$1 AND recipient_player_id=$2 AND room_id=$3 AND status='pending' AND expires_at>NOW()",[req.player.id,targetId,roomId]);
  if(pending.rowCount) return res.status(409).json({error:"An invitation is already pending"});
  const inviteId=randomUUID();
  await pool.query("INSERT INTO friend_invites(id,sender_player_id,recipient_player_id,room_id,expires_at) VALUES($1,$2,$3,$4,NOW()+INTERVAL '60 seconds')",[inviteId,req.player.id,targetId,roomId]);
  io.to(socketId).emit("friend:invite",{inviteId,senderCode:req.player.friend_code,roomId,message:"You want to accept the request?"});
  res.status(201).json({inviteId,expiresIn:60});
});
app.post("/api/invites/:id/respond",requirePlayer,async(req,res)=>{
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const invite=await c.query("UPDATE friend_invites SET status=$1,responded_at=NOW() WHERE id=$2 AND recipient_player_id=$3 AND status='pending' AND expires_at>NOW() RETURNING sender_player_id,room_id",[req.body.accept===true?"accepted":"declined",req.params.id,req.player.id]);
    if(!invite.rowCount) throw new Error("Invitation expired or unavailable");
    await c.query("COMMIT");
    if(req.body.accept===true){
      const joined=await joinRoom(invite.rows[0].room_id,req.player.id);
      if(!joined.ok) return res.status(409).json({error:joined.error});
      io.to("room:"+invite.rows[0].room_id).emit("room:state",joined.state);
      io.to("player:"+invite.rows[0].sender_player_id).emit("friend:accepted",{roomId:invite.rows[0].room_id});
      return res.json({accepted:true,room:joined.state});
    }
    io.to("player:"+invite.rows[0].sender_player_id).emit("friend:declined",{});
    res.json({accepted:false});
  }catch(e){await c.query("ROLLBACK");res.status(409).json({error:e.message})}finally{c.release()}
});
app.get("/api/rooms/:id",requirePlayer,async(req,res)=>{
  const state=await stateOf(req.params.id);
  if(!state||!state.players.some(p=>String(p.playerId)===String(req.player.id))) return res.status(404).json({error:"Room not found"});
  res.json(state);
});
app.post("/api/rooms/:id/beer-side",requirePlayer,async(req,res)=>{
  const room=await pool.query("SELECT host_player_id FROM game_rooms WHERE id=$1",[req.params.id]);
  if(!room.rowCount||String(room.rows[0].host_player_id)!==String(req.player.id)) return res.status(403).json({error:"Only the host can change Beer-side mode"});
  const enabled=req.body.enabled===true;
  await pool.query("UPDATE game_rooms SET beer_side_mode=$1 WHERE id=$2",[enabled,req.params.id]);
  await pool.query("UPDATE room_settings SET beer_side_mode=$1 WHERE room_id=$2",[enabled,req.params.id]);
  io.to("room:"+req.params.id).emit("room:settings",{beerSideMode:enabled});
  res.json({beerSideMode:enabled});
});
io.use(async(socket,next)=>{try{const player=await playerForToken(tokenFrom(socket.handshake.headers,socket.handshake.auth?.token));if(!player)return next(new Error("Session required"));socket.data.player=player;next()}catch{next(new Error("Authentication failed"))}});
io.on("connection",socket=>{
  const player=socket.data.player,pid=String(player.id);
  online.set(pid,socket.id);
  if(redis) Promise.all([redis.set("player:"+pid+":presence","online",{EX:300}),redis.set("player:"+pid+":socket",socket.id,{EX:300})]).catch(()=>{});
  socket.join("player:"+pid);
  socket.emit("presence:self",{friendCode:player.friend_code});
  socket.on("presence:heartbeat",()=>{pool.query("UPDATE player_sessions SET last_seen_at=NOW(),expires_at=NOW()+INTERVAL '7 days' WHERE player_id=$1",[player.id]).catch(()=>{});if(redis)Promise.all([redis.expire("player:"+pid+":presence",300),redis.expire("player:"+pid+":socket",300)]).catch(()=>{});});
  socket.on("room:watch",async roomId=>{
    const state=await stateOf(roomId);
    if(state?.players.some(p=>String(p.playerId)===pid)){socket.join("room:"+roomId);socket.emit("room:state",state)}
  });
  socket.on("room:move",async({roomId,cellIndex}={},ack=()=>{})=>{
    const c=await pool.connect();
    try{
      await c.query("BEGIN");
      const room=await c.query("SELECT * FROM game_rooms WHERE id=$1 FOR UPDATE",[roomId]);
      if(!room.rowCount||room.rows[0].status!=="playing")throw new Error("Game is not active");
      const players=await c.query("SELECT player_id,seat_index,mark FROM room_players WHERE room_id=$1 ORDER BY seat_index",[roomId]);
      const seat=players.rows.findIndex(p=>String(p.player_id)===pid);
      if(seat<0||seat!==room.rows[0].turn_index)throw new Error("Not your turn");
      const board=room.rows[0].board;
      if(!Number.isInteger(cellIndex)||cellIndex<0||cellIndex>=board.length||board[cellIndex]!==null)throw new Error("Invalid square");
      const mark=players.rows[seat].mark;
      board[cellIndex]=mark;
      const moveNumber=(await c.query("SELECT COUNT(*)::int AS n FROM game_moves WHERE room_id=$1",[roomId])).rows[0].n+1;
      await c.query("INSERT INTO game_moves(room_id,player_id,move_number,cell_index,mark) VALUES($1,$2,$3,$4,$5)",[roomId,player.id,moveNumber,cellIndex,mark]);
      const won=!!winningLine(board,room.rows[0].board_size,mark),draw=!won&&board.every(Boolean);
      const next=(seat+1)%players.rows.length;
      await c.query("UPDATE game_rooms SET board=$1,turn_index=$2,status=$3,winner_player_id=$4,updated_at=NOW() WHERE id=$5",[JSON.stringify(board),next,won||draw?"finished":"playing",won?player.id:null,roomId]);
      await c.query("COMMIT");
      io.to("room:"+roomId).emit("room:state",await stateOf(roomId));
      ack({ok:true});
    }catch(e){await c.query("ROLLBACK");ack({ok:false,error:e.message})}finally{c.release()}
  });
  socket.on("commentary:send",async({roomId,message}={})=>{
    const text=String(message||"").trim().slice(0,100);if(!text)return;
    const room=await pool.query("SELECT host_player_id,beer_side_mode FROM game_rooms WHERE id=$1",[roomId]);
    if(!room.rowCount||String(room.rows[0].host_player_id)!==pid)return;
    const recent=await pool.query("SELECT 1 FROM host_messages WHERE room_id=$1 AND created_at>NOW()-INTERVAL '2 seconds'",[roomId]);
    if(recent.rowCount)return;
    await pool.query("INSERT INTO host_messages(room_id,player_id,message) VALUES($1,$2,$3)",[roomId,player.id,text]);
    io.to("room:"+roomId).emit("commentary:message",{senderId:player.friend_code,message:text,duration:room.rows[0].beer_side_mode?3000:0,beerSideMode:room.rows[0].beer_side_mode});
  });
  socket.on("disconnect",async()=>{
    if(online.get(pid)===socket.id)online.delete(pid);
    if(redis){
      try{
        const activeSocket=await redis.get("player:"+pid+":socket");
        if(activeSocket===socket.id)await Promise.all([redis.del("player:"+pid+":presence"),redis.del("player:"+pid+":socket")]);
      }catch(error){process.stderr.write("Presence cleanup: "+error.message+"\\n")}
    }
  });
});
async function start(){
 const schema=await readFile(path.join(root,"db","schema.sql"),"utf8");
 await pool.query(schema);
 if(process.env.REDIS_URL){
  redis=createClient({url:process.env.REDIS_URL});
  redis.on("error",err=>process.stderr.write("Redis: "+err.message+"\n"));
  await redis.connect();
  const pub=redis.duplicate(),sub=redis.duplicate();
  await Promise.all([pub.connect(),sub.connect()]);
  io.adapter(createAdapter(pub,sub));
 }
 httpServer.listen(PORT,"0.0.0.0",()=>process.stdout.write("Little Teddy multiplayer listening on "+PORT+"\n"));
}
start().catch(error=>{process.stderr.write(String(error)+"\n");process.exit(1)});
