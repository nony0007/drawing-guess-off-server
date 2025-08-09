import express from "express";
import http from "http";
import { Server } from "socket.io";
import cors from "cors";
import fs from "fs";

const PORT = process.env.PORT || 3000;
const app = express();
app.use(cors());
app.get("/", (_req, res) => {
  res.send("Drawing Guess-Off server is running ✅");
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// -------------- Game State ---------------
const rooms = new Map(); // roomCode -> { players: Map(socketId, player), hostId, phase, round, turnIndex, drawerId, word, guessedSet, lines: [] }
const MAX_ROUNDS = 2;
const ROUND_SECONDS = 90;

function initRoomIfNeeded(code) {
  if (!rooms.has(code)) {
    rooms.set(code, {
      players: new Map(),
      hostId: null,
      phase: "lobby", // lobby | playing | ended
      round: 0,
      turnIndex: 0,
      drawerId: null,
      word: null,
      guessedSet: new Set(),
      lines: []
    });
  }
  return rooms.get(code);
}

function pickWord() {
  const words = JSON.parse(fs.readFileSync(new URL("./words.json", import.meta.url)));
  return words[Math.floor(Math.random() * words.length)];
}

function getPlayersArray(room) {
  return Array.from(room.players.values()).map(p => ({
    id: p.id,
    name: p.name,
    score: p.score,
    isHost: p.id === room.hostId
  }));
}

function maskWord(word, revealLetters = []) {
  return word.split("").map(ch => (ch === " " ? " " : (revealLetters.includes(ch.toLowerCase()) ? ch : "_"))).join("");
}

function broadcastRoomState(code) {
  const room = rooms.get(code);
  if (!room) return;
  io.to(code).emit("room:update", {
    phase: room.phase,
    round: room.round,
    turnIndex: room.turnIndex,
    drawerId: room.drawerId,
    players: getPlayersArray(room),
    wordMask: room.word ? maskWord(room.word) : null
  });
}

function nextTurn(code) {
  const room = rooms.get(code);
  if (!room) return;
  const playerIds = Array.from(room.players.keys());
  if (playerIds.length < 2) {
    room.phase = "lobby";
    broadcastRoomState(code);
    return;
  }

  if (room.turnIndex >= playerIds.length) {
    // next round
    room.turnIndex = 0;
    room.round += 1;
    if (room.round > MAX_ROUNDS) {
      room.phase = "ended";
      io.to(code).emit("game:ended", { players: getPlayersArray(room) });
      broadcastRoomState(code);
      return;
    }
  }

  const drawerSocketId = playerIds[room.turnIndex];
  room.drawerId = drawerSocketId;
  room.word = pickWord();
  room.guessedSet = new Set();
  room.lines = [];
  io.to(code).emit("canvas:clear");
  io.to(drawerSocketId).emit("word:reveal", room.word);
  io.to(code).emit("round:begin", {
    round: room.round,
    drawerId: room.drawerId,
    duration: ROUND_SECONDS,
    wordMask: maskWord(room.word)
  });
  broadcastRoomState(code);

  // Timer
  let secondsLeft = ROUND_SECONDS;
  const timerId = setInterval(() => {
    secondsLeft -= 1;
    io.to(code).emit("round:tick", { secondsLeft });
    if (secondsLeft <= 0) {
      clearInterval(timerId);
      io.to(code).emit("round:end", { word: room.word });
      room.turnIndex += 1;
      setTimeout(() => nextTurn(code), 1500);
    }
  }, 1000);

  // Attach current timer to room so we can clear on room end
  room._timerId && clearInterval(room._timerId);
  room._timerId = timerId;
}

io.on("connection", (socket) => {
  // Join room
  socket.on("room:join", ({ roomCode, name }) => {
    roomCode = (roomCode || "").toUpperCase().trim();
    name = (name || "Player").trim().slice(0, 16) || "Player";
    if (!roomCode) return;

    const room = initRoomIfNeeded(roomCode);
    socket.join(roomCode);

    room.players.set(socket.id, { id: socket.id, name, score: 0 });
    if (!room.hostId) room.hostId = socket.id;

    socket.data.roomCode = roomCode;
    socket.data.name = name;

    io.to(roomCode).emit("chat:system", `${name} joined the room.`);
    broadcastRoomState(roomCode);

    // Send existing canvas lines to late joiners
    room.lines.forEach(line => socket.emit("canvas:draw", line));
  });

  socket.on("game:start", () => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room || room.hostId !== socket.id) return;

    if (room.players.size < 2) {
      io.to(socket.id).emit("chat:system", "Need at least 2 players to start.");
      return;
    }
    room.phase = "playing";
    room.round = 1;
    room.turnIndex = 0;
    nextTurn(code);
  });

  // Drawing events (only drawer can draw)
  socket.on("canvas:draw", (line) => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room || room.drawerId !== socket.id) return;
    // keep and broadcast
    room.lines.push(line);
    io.to(code).emit("canvas:draw", line);
  });

  socket.on("canvas:clear", () => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room || room.drawerId !== socket.id) return;
    room.lines = [];
    io.to(code).emit("canvas:clear");
  });

  // Chat / Guessing
  socket.on("chat:message", (text) => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const player = room.players.get(socket.id);
    if (!player) return;

    const msg = (text || "").slice(0, 140).trim();
    if (!msg) return;

    // If phase is playing, treat as guess
    if (room.phase === "playing" && room.word && socket.id !== room.drawerId) {
      if (msg.toLowerCase() === room.word.toLowerCase()) {
        if (!room.guessedSet.has(socket.id)) {
          room.guessedSet.add(socket.id);
          // scoring: drawer + guesser
          player.score += 10;
          const drawer = room.players.get(room.drawerId);
          if (drawer) drawer.score += 5;
          io.to(code).emit("chat:system", `${player.name} guessed the word!`);
          io.to(code).emit("score:update", getPlayersArray(room));
          // reveal progressively if many guesses
          if (room.guessedSet.size >= Math.max(1, Math.floor((room.players.size - 1) / 2))) {
            // reveal a letter
            const letters = Array.from(new Set(room.word.toLowerCase().replace(/[^a-z]/g, "").split("")));
            const reveal = letters.slice(0, Math.min(letters.length, room.guessedSet.size));
            io.to(code).emit("word:mask", { mask: maskWord(room.word, reveal) });
          }
          // if everyone but drawer guessed, end early
          if (room.guessedSet.size >= room.players.size - 1) {
            io.to(code).emit("round:end", { word: room.word });
            clearInterval(room._timerId);
            room.turnIndex += 1;
            setTimeout(() => nextTurn(code), 1200);
          }
          return;
        }
      }
    }

    io.to(code).emit("chat:message", { from: player.name, text: msg });
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    const name = socket.data.name;
    if (!code || !rooms.has(code)) return;
    const room = rooms.get(code);
    room.players.delete(socket.id);
    if (room.hostId === socket.id) {
      // reassign host
      const first = room.players.keys().next().value || null;
      room.hostId = first;
    }
    io.to(code).emit("chat:system", `${name || "Player"} left.`);

    // If drawer left, end turn early
    if (room.drawerId === socket.id && room.phase === "playing") {
      io.to(code).emit("chat:system", "Drawer left — skipping turn.");
      clearInterval(room._timerId);
      room.turnIndex += 1;
      setTimeout(() => nextTurn(code), 800);
    }

    // cleanup empty rooms
    if (room.players.size === 0) {
      clearInterval(room._timerId);
      rooms.delete(code);
    } else {
      broadcastRoomState(code);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
