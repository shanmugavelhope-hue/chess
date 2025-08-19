// This is the backend server for the real-time multiplayer chess app.
// It uses Express for routing, Socket.IO for real-time communication,
// and the chess.js library to manage game state.
const express = require("express");
const http = require("http");
const path = require("path");
const cors = require("cors");
const { Server } = require("socket.io");
const bodyParser = require("body-parser");
const { Chess } = require("chess.js");

const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(cors());
app.use(bodyParser.json());
// Serves all static files (HTML, CSS, JS) from the 'public' directory.
app.use(express.static(path.join(__dirname, "public")));

/* ----------------- Simple auth (in-memory) ----------------- */
// Note: This is a non-persistent, in-memory user store for demonstration purposes.
const users = []; // { username, password }

// Endpoint for user registration.
app.post("/api/auth/signup", (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password)
    return res.status(400).json({ error: "Missing fields" });
  if (users.find((u) => u.username === username)) {
    return res.status(400).json({ error: "User already exists" });
  }
  users.push({ username, password });
  return res.json({ ok: true, username });
});

// Endpoint for user login.
app.post("/api/auth/login", (req, res) => {
  const { username, password } = req.body || {};
  const u = users.find(
    (x) => x.username === username && x.password === password
  );
  if (!u) return res.status(401).json({ error: "Invalid credentials" });
  return res.json({ ok: true, username });
});

/* ----------------- Chess / matchmaking ----------------- */
const rooms = new Map(); // roomId -> { chess, white, black, createdAt }
let waiting = null; // { socketId, username }

// Generates a unique room ID and initializes a new chess game.
function createRoom() {
  const id = Math.random().toString(36).slice(2, 8).toUpperCase();
  rooms.set(id, {
    chess: new Chess(),
    white: null,
    black: null,
    createdAt: Date.now(),
  });
  return id;
}

io.on("connection", (socket) => {
  // Attach username (from client localStorage) to the socket.
  socket.on("auth", ({ username }) => {
    socket.data.username = username || `Guest-${socket.id.slice(0, 4)}`;
  });

  /* Friend room create (optional helper) */
  socket.on("create_friend_room", (cb) => {
    const roomId = createRoom();
    cb && cb({ roomId });
  });

  /* Join friend room */
  socket.on("join_room", ({ roomId }, cb) => {
    const state = rooms.get(roomId);
    if (!state) return cb && cb({ error: "Room not found" });

    let color = null;
    if (!state.white) {
      state.white = socket.id;
      color = "w";
    } else if (!state.black) {
      state.black = socket.id;
      color = "b";
    } else return cb && cb({ error: "Room full" });

    socket.join(roomId);

    cb && cb({ ok: true, color, fen: state.chess.fen(), roomId });

    // Emit room updates to all players in the room.
    io.to(roomId).emit("room:updated", {
      roomId,
      players: {
        white: state.white
          ? {
              id: state.white,
              name: io.sockets.sockets.get(state.white)?.data.username,
            }
          : null,
        black: state.black
          ? {
              id: state.black,
              name: io.sockets.sockets.get(state.black)?.data.username,
            }
          : null,
      },
    });

    // If both players have joined, start the game for both.
    if (state.white && state.black) {
      // Corrected event name to match the client: "started" instead of "game:start"
      io.to(state.white).emit("started", {
        fen: state.chess.fen(),
        turn: state.chess.turn(),
        roomId,
        color: "w",
      });
      io.to(state.black).emit("started", {
        fen: state.chess.fen(),
        turn: state.chess.turn(),
        roomId,
        color: "b",
      });
    }
  });

  /* Random matchmaking */
  socket.on("queue_random", (cb) => {
    if (waiting && waiting.socketId !== socket.id) {
      const roomId = createRoom();
      const state = rooms.get(roomId);
      state.white = waiting.socketId;
      state.black = socket.id;

      const whiteSock = io.sockets.sockets.get(state.white);
      const blackSock = io.sockets.sockets.get(state.black);
      whiteSock?.join(roomId);
      blackSock?.join(roomId);

      // Corrected event name to match the client: "started" instead of "game:start"
      whiteSock?.emit("started", {
        fen: state.chess.fen(),
        turn: state.chess.turn(),
        roomId,
        color: "w",
      });
      blackSock?.emit("started", {
        fen: state.chess.fen(),
        turn: state.chess.turn(),
        roomId,
        color: "b",
      });

      io.to(roomId).emit("room:updated", {
        roomId,
        players: {
          white: { id: state.white, name: whiteSock?.data.username },
          black: { id: state.black, name: blackSock?.data.username },
        },
      });

      waiting = null;
      cb && cb({ matched: true, roomId, color: "b" });
    } else {
      waiting = { socketId: socket.id, username: socket.data.username };
      cb && cb({ queued: true });
    }
  });

  /* Handle moves */
  socket.on("move", ({ roomId, from, to, promotion }, cb) => {
    const state = rooms.get(roomId);
    if (!state) return cb && cb({ error: "Room not found" });

    const color =
      state.white === socket.id ? "w" : state.black === socket.id ? "b" : null;
    if (!color) return cb && cb({ error: "Not in room" });
    if (state.chess.turn() !== color)
      return cb && cb({ error: "Not your turn" });

    const mv = state.chess.move({ from, to, promotion: promotion || "q" });
    if (!mv) return cb && cb({ error: "Illegal move" });

    // Corrected event name to match the client: "moved" instead of "move"
    io.to(roomId).emit("moved", {
      from,
      to,
      fen: state.chess.fen(),
      turn: state.chess.turn(),
    });

    if (state.chess.isGameOver()) {
      let result = "draw";
      if (state.chess.isCheckmate())
        result = state.chess.turn() === "w" ? "black" : "white";
      // Corrected event name to match the client: "game_over" instead of "game:over"
      io.to(roomId).emit("game_over", { result, fen: state.chess.fen() });
    }

    cb && cb({ ok: true });
  });

  // Handle a player resigning.
  socket.on("resign", ({ roomId }) => {
    const state = rooms.get(roomId);
    if (!state) return;
    const winner = state.white === socket.id ? "black" : "white";
    // Corrected event name to match the client: "game_over" instead of "game:over"
    io.to(roomId).emit("game_over", { result: winner, resign: true });
  });

  // Handle a player disconnecting.
  socket.on("disconnect", () => {
    if (waiting && waiting.socketId === socket.id) waiting = null;
    // Remove the room and notify the opponent if a player leaves.
    for (const [roomId, state] of rooms.entries()) {
      if (state.white === socket.id || state.black === socket.id) {
        // Corrected event name to match the client: "opponent_left" instead of "game:opponent_left"
        io.to(roomId).emit("opponent_left");
        rooms.delete(roomId);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
