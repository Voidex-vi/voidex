"use strict";

const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
// chess.js 0.13 is an ES module, including on Node 18.
let Chess;
const RECONNECT_MS = 20000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  connectionStateRecovery: { maxDisconnectionDuration: RECONNECT_MS },
  pingInterval: 25000,
  pingTimeout: 60000,
  maxHttpBufferSize: 50000
});

const VERSION = "13.2.0";
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");

const GAME_NAMES = [
  "دوز", "سنگ کاغذ قیچی", "مسابقه کلیک", "حدس عدد",
  "حافظه", "ریاضی", "دانستنی", "سرعت واکنش",
  "چهار در یک خط", "تاس", "شطرنج", "تخته نرد",
  "ایرهاکی", "پینگ پنگ", "دوز پیشرفته", "مار",
  "پازل اعداد", "2048", "مین روب", "سودوکو",
  "حدس کلمه", "کلمه سازی", "تایپ سریع", "رنگ شناسی",
  "هدف گیری", "شکار ستاره", "فرار از مانع", "پرش",
  "هزارتو", "تفاوت", "پرچم کشورها", "جغرافیا",
  "فوتبال", "پنالتی", "بسکتبال", "بولینگ",
  "مسابقه ماشین", "پارک ماشین", "پازل تصویری", "نبرد ربات‌ها"
];

const rooms = new Map();
const users = new Map();
const chatHistory = [];
const startedAt = Date.now();

app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use(express.static(PUBLIC, {index:false}));

app.get("/", (req, res) => {
  res.sendFile(path.join(PUBLIC, "index.html"), err => { if(err && !res.headersSent) res.status(500).send("KAIRO: public/index.html is missing"); });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    project: "KAIRO GAME",
    version: VERSION,
    games: GAME_NAMES.length,
    online: io.of('/').sockets.size,
    rooms: rooms.size,
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    storage: "memory",
    socket: "enabled"
  });
});

app.get("/api/games", (req, res) => {
  res.json(GAME_NAMES.map((name, id) => ({
    id, name
  })));
});

app.get("/vendor/chess.js", (req, res) => {
  res.sendFile(
    path.join(ROOT, "node_modules", "chess.js", "chess.js")
  );
});

app.use((req, res) => {
  res.status(404).json({
    status: "error",
    message: "Not Found"
  });
});

function safeText(value, length = 40) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, length);
}

function randomInt(max) {
  return crypto.randomInt(0, max);
}

function generateCode() {
  let code;
  do {
    code = crypto.randomBytes(4)
      .toString("hex")
      .toUpperCase();
  } while (rooms.has(code));
  return code;
}

function userName(id) {
  return users.get(id)?.name || "بازیکن";
}

function roomList() {
  return Array.from(rooms.values())
    .filter(r => !r.private)
    .map(r => ({
      id: r.id,
      name: r.name,
      game: r.game,
      count: r.players.length,
      max: r.max,
      status: r.status,
      host: userName(r.host)
    }));
}

function playerList() {
  return Array.from(users.values()).filter(u => !u.away).map(u => ({
    id: u.id,
    name: u.name
  }));
}

function sendStats() {
  const online = playerList();
  io.emit("stats", {
    online: online.length,
    rooms: rooms.size,
    games: GAME_NAMES.length
  });
  io.emit("rooms", roomList());
  io.emit("users", online);
}

function visibleRoom(room) {
  return {
    id: room.id,
    name: room.name,
    game: room.game,
    host: room.host,
    max: room.max,
    status: room.status,
    private: room.private,
    engine: engineSnapshot(room.engine),
    players: room.players.map(id => ({
      id,
      name: userName(id),
      away: !!users.get(id)?.away
    })),
    scores: room.scores
  };
}

function emitRoom(room) {
  io.to(room.id).emit("roomState", visibleRoom(room));
}

function leaveRoom(socket, notify = true) {
  const user = users.get(socket.id);
  if (!user?.room) return;

  const room = rooms.get(user.room);
  user.room = null;

  if (!room) return;

  socket.leave(room.id);
  room.players = room.players.filter(id => id !== socket.id);
  delete room.scores[socket.id];
  room.finished.delete(socket.id);

  if (room.players.length === 0) {
    rooms.delete(room.id);
  } else {
    if (room.host === socket.id) {
      room.host = room.players[0];
      io.to(room.id).emit(
        "notice",
        "میزبان جدید: " + userName(room.host)
      );
    }

    if (room.status === "playing") {
      room.status = "waiting";
      room.engine = null;
      room.finished.clear();
      io.to(room.id).emit(
        "gameCancelled",
        "یکی از بازیکنان خارج شد. بازی متوقف شد."
      );
    }

    emitRoom(room);
  }

  if (notify) socket.emit("leftRoom");
  sendStats();
}

function joinRoom(socket, code) {
  const user = users.get(socket.id);
  const room = rooms.get(safeText(code, 12).toUpperCase());

  if (!user || !room) {
    socket.emit("notice", "اتاق پیدا نشد.");
    return;
  }

  if (user.room === room.id) {
    socket.emit("joined", visibleRoom(room));
    return;
  }

  if (room.status !== "waiting") {
    socket.emit("notice", "بازی این اتاق در حال اجراست.");
    return;
  }

  if (room.players.length >= room.max) {
    socket.emit("notice", "اتاق پر است.");
    return;
  }

  leaveRoom(socket, false);

  user.room = room.id;
  room.players.push(socket.id);
  room.scores[socket.id] = 0;
  socket.join(room.id);

  socket.emit("joined", visibleRoom(room));
  emitRoom(room);
  sendStats();
}

function checkRate(socket, key, delay) {
  socket.data.rates ||= {};
  const now = Date.now();
  if (now - (socket.data.rates[key] || 0) < delay) {
    return false;
  }
  socket.data.rates[key] = now;
  return true;
}

/* -------------------------
   موتور بازی‌های سمت سرور
------------------------- */

function makeBoard(n) {
  return Array(n * n).fill("");
}

function winner(board, rows, cols, needed) {
  const directions = [
    [1, 0], [0, 1], [1, 1], [1, -1]
  ];

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const value = board[y * cols + x];
      if (!value) continue;

      for (const [dx, dy] of directions) {
        let count = 0;

        for (let k = 0; k < needed; k++) {
          const nx = x + dx * k;
          const ny = y + dy * k;

          if (
            nx < 0 || ny < 0 ||
            nx >= cols || ny >= rows ||
            board[ny * cols + nx] !== value
          ) break;

          count++;
        }

        if (count === needed) return value;
      }
    }
  }

  return "";
}

function rollDice() {
  const a = randomInt(6) + 1;
  const b = randomInt(6) + 1;
  return a === b ? [a, a, a, a] : [a, b];
}

function initialBackgammon() {
  const points = Array(24).fill(0);

  points[0] = 2;
  points[11] = 5;
  points[16] = 3;
  points[18] = 5;

  points[23] = -2;
  points[12] = -5;
  points[7] = -3;
  points[5] = -5;

  return {
    points,
    bar: [0, 0],
    off: [0, 0],
    dice: rollDice(),
    turn: 0
  };
}

function bgMoves(state, player) {
  const result = [];
  const sign = player === 0 ? 1 : -1;
  const direction = sign;

  const allHome = state.bar[player] === 0 &&
    state.points.every((n, i) => {
      if (Math.sign(n) !== sign) return true;
      return player === 0 ? i >= 18 : i <= 5;
    });

  for (const die of [...new Set(state.dice)]) {
    if (state.bar[player] > 0) {
      const target = player === 0 ? die - 1 : 24 - die;
      const occupant = state.points[target];

      if (Math.sign(occupant) === sign || Math.abs(occupant) < 2) {
        result.push({ from: -1, to: target, die });
      }
      continue;
    }

    for (let from = 0; from < 24; from++) {
      if (Math.sign(state.points[from]) !== sign) continue;

      const to = from + direction * die;

      if (to >= 0 && to < 24) {
        const occupant = state.points[to];

        if (Math.sign(occupant) === sign || Math.abs(occupant) < 2) {
          result.push({ from, to, die });
        }
      } else if (allHome) {
        const distance = player === 0 ? 24 - from : from + 1;

        const fartherExists = state.points.some((n, i) => {
          if (Math.sign(n) !== sign) return false;
          return player === 0 ? i < from : i > from;
        });

        if (die === distance || (die > distance && !fartherExists)) {
          result.push({ from, to: 24, die });
        }
      }
    }
  }

  return result;
}

function applyBG(state, player, move) {
  const legal = bgMoves(state, player).find(
    m => m.from === move.from &&
         m.to === move.to &&
         m.die === move.die
  );

  if (!legal) return false;

  const sign = player === 0 ? 1 : -1;

  if (move.from === -1) {
    state.bar[player]--;
  } else {
    state.points[move.from] -= sign;
  }

  if (move.to === 24) {
    state.off[player]++;
  } else {
    if (state.points[move.to] === -sign) {
      state.points[move.to] = 0;
      state.bar[1 - player]++;
    }

    state.points[move.to] += sign;
  }

  state.dice.splice(state.dice.indexOf(move.die), 1);

  if (state.off[player] === 15) {
    return "win";
  }

  if (!state.dice.length || !bgMoves(state, player).length) {
    state.turn = 1 - player;
    state.dice = rollDice();

    let guard = 0;

    while (!bgMoves(state, state.turn).length && guard++ < 20) {
      state.turn = 1 - state.turn;
      state.dice = rollDice();
    }
  }

  return true;
}

function createEngine(room) {
  const id = room.game;

  if (id === 0 || id === 14) {
    const n = id === 0 ? 3 : 5;
    return {
      type: "board",
      n,
      need: id === 0 ? 3 : 4,
      board: makeBoard(n),
      turn: 0
    };
  }

  if (id === 8) {
    return {
      type: "connect4",
      board: Array(42).fill(""),
      turn: 0
    };
  }

  if (id === 1) {
    return {
      type: "rps",
      round: 1,
      choices: {},
      wins: [0, 0]
    };
  }

  if (id === 9) {
    return {
      type: "dice",
      turn: 0,
      rounds: 0,
      totals: [0, 0]
    };
  }

  if (id === 10) {
    return {
      type: "chess",
      chess: new Chess(),
      turn: 0
    };
  }

  if (id === 11) {
    return {
      type: "backgammon",
      state: initialBackgammon()
    };
  }

  return {
    type: "score",
    seed: crypto.randomBytes(4).readUInt32LE()
  };
}

function engineSnapshot(engine) {
  if (!engine) return null;

  if (engine.type === "chess") {
    return {
      type: "chess",
      fen: engine.chess.fen(),
      turn: engine.turn
    };
  }

  if (engine.type === "rps") {
    return {
      type: "rps",
      round: engine.round,
      wins: engine.wins
    };
  }

  return JSON.parse(JSON.stringify(engine));
}

function endRoomGame(room, winnerId, reason) {
  io.to(room.id).emit("engineState", engineSnapshot(room.engine));
  room.status = "waiting";
  room.engine = null;

  io.to(room.id).emit("matchEnd", {
    winner: winnerId,
    scores: room.scores,
    reason
  });

  emitRoom(room);
  sendStats();
}

function handleTurn(room, socket, data) {
  const e = room.engine;
  const player = room.players.indexOf(socket.id);

  if (!e || e.type === 'score' || player < 0 || player > 1) return;
  if (Object.values(data).some(v => typeof v !== 'string' && typeof v !== 'number')) return;

  if (e.type === "board") {
    if (e.turn !== player) return;

    const i = Number(data.index);
    if (!Number.isInteger(i) || i < 0 || i >= e.board.length) return;
    if (e.board[i]) return;

    const symbol = player === 0 ? "X" : "O";
    e.board[i] = symbol;

    const win = winner(e.board, e.n, e.n, e.need);

    if (win) {
      room.scores[socket.id] += 20;
      endRoomGame(room, socket.id, "برد در بازی");
      return;
    }

    if (e.board.every(Boolean)) {
      endRoomGame(room, null, "مساوی");
      return;
    }

    e.turn = 1 - player;
  }

  if (e.type === "connect4") {
    if (e.turn !== player) return;

    const col = Number(data.col);
    if (!Number.isInteger(col) || col < 0 || col > 6) return;

    let placed = false;

    for (let row = 5; row >= 0; row--) {
      const index = row * 7 + col;

      if (!e.board[index]) {
        e.board[index] = player === 0 ? "🔴" : "🟡";
        placed = true;
        break;
      }
    }

    if (!placed) return;

    const win = winner(e.board, 6, 7, 4);

    if (win) {
      room.scores[socket.id] += 20;
      endRoomGame(room, socket.id, "چهار مهره متصل شد");
      return;
    }

    if (e.board.every(Boolean)) {
      endRoomGame(room, null, "مساوی");
      return;
    }

    e.turn = 1 - player;
  }

  if (e.type === "rps") {
    const choice = Number(data.choice);

    if (![0, 1, 2].includes(choice)) return;
    if (e.choices[socket.id] !== undefined) return;

    e.choices[socket.id] = choice;

    socket.emit("choiceAccepted");

    if (Object.keys(e.choices).length === 2) {
      const a = e.choices[room.players[0]];
      const b = e.choices[room.players[1]];
      const result = (a - b + 3) % 3;

      if (result === 1) e.wins[0]++;
      if (result === 2) e.wins[1]++;

      io.to(room.id).emit("rpsRound", {
        a, b, wins: e.wins
      });

      room.players.forEach((id, i) => { room.scores[id] = e.wins[i] * 5; });
      e.choices = {};
      e.round++;

      if (e.round > 5) {
        const winnerId =
          e.wins[0] === e.wins[1]
            ? null
            : room.players[e.wins[0] > e.wins[1] ? 0 : 1];

        endRoomGame(room, winnerId, "پایان پنج دور");
        return;
      }
    }
  }

  if (e.type === "dice") {
    if (e.turn !== player) return;

    const value = randomInt(6) + 1;
    e.totals[player] += value;
    room.scores[socket.id] = e.totals[player];
    e.rounds++;

    io.to(room.id).emit("diceRoll", {
      player,
      value,
      totals: e.totals
    });

    if (e.rounds >= 10) {
      const winnerId =
        e.totals[0] === e.totals[1]
          ? null
          : room.players[e.totals[0] > e.totals[1] ? 0 : 1];

      endRoomGame(room, winnerId, "پایان پرتاب تاس");
      return;
    }

    e.turn = 1 - player;
  }

  if (e.type === "chess") {
    if (e.turn !== player) return;

    try {
      const move = e.chess.move({
        from: String(data.from),
        to: String(data.to),
        promotion: String(data.promotion || "q")
      });

      if (!move) return;

      e.turn = 1 - player;

      if (e.chess.in_checkmate()) {
        room.scores[socket.id] += 30;
        endRoomGame(room, socket.id, "کیش و مات");
        return;
      }

      if (e.chess.in_draw() || e.chess.in_stalemate()) {
        endRoomGame(room, null, "مساوی شطرنج");
        return;
      }
    } catch {
      return;
    }
  }

  if (e.type === "backgammon") {
    if (e.state.turn !== player) return;

    const result = applyBG(e.state, player, {
      from: Number(data.from),
      to: Number(data.to),
      die: Number(data.die)
    });

    if (!result) return;

    if (result === "win") {
      room.scores[socket.id] += 30;
      endRoomGame(room, socket.id, "تمام مهره‌ها خارج شدند");
      return;
    }
  }

  io.to(room.id).emit("engineState", engineSnapshot(e));
  emitRoom(room);
}

/* -------------------------
   اتصال Socket.IO
------------------------- */

io.on("connection", socket => {
  const previous = socket.recovered && users.get(socket.id);
  if (previous) {
    clearTimeout(previous.away);
    previous.away = null;
    const room = rooms.get(previous.room);
    if (room) emitRoom(room);
  } else {
    users.set(socket.id, {
      id: socket.id,
      name: "Player-" + socket.id.slice(0, 5),
      room: null
    });
  }

  socket.emit("welcome", {
    id: socket.id,
    version: VERSION,
    messages: chatHistory.slice(-40)
  });

  socket.on("clientPing", (value, callback) => {
    if (typeof callback === "function") {
      callback(value);
    }
  });

  socket.on("profile", value => {
    const user = users.get(socket.id);
    if (!user) return;

    const name = safeText(value, 24);
    if (name) user.name = name;

    if (user.room && rooms.has(user.room)) {
      emitRoom(rooms.get(user.room));
    }

    sendStats();
  });

  socket.on("createRoom", data => {
    if (!checkRate(socket, "room", 800)) return;

    const user = users.get(socket.id);
    const game = Number(safeText(data?.game) || NaN);

    if (!user || !Number.isInteger(game) ||
        game < 0 || game >= GAME_NAMES.length) {
      socket.emit("notice", "بازی نامعتبر است.");
      return;
    }

    leaveRoom(socket, false);

    const room = {
      id: generateCode(),
      name: safeText(data?.name, 40) || "اتاق " + user.name,
      game,
      host: socket.id,
      max: [0,1,8,9,10,11,14].includes(game) ? 2 :
        Math.min(4, Math.max(2, Math.floor(Number(safeText(data?.max))) || 2)),
      private: Boolean(data?.private),
      status: "waiting",
      players: [socket.id],
      scores: { [socket.id]: 0 },
      engine: null,
      finished: new Set()
    };

    rooms.set(room.id, room);
    user.room = room.id;
    socket.join(room.id);

    socket.emit("joined", visibleRoom(room));
    emitRoom(room);
    sendStats();
  });

  socket.on("joinRoom", code => {
    if (!checkRate(socket, "join", 500)) return;
    joinRoom(socket, code);
  });

  socket.on("leaveRoom", () => {
    leaveRoom(socket);
  });

  socket.on("startGame", () => {
    const user = users.get(socket.id);
    const room = user && rooms.get(user.room);

    if (!room || room.host !== socket.id) {
      socket.emit("notice", "فقط میزبان می‌تواند بازی را شروع کند.");
      return;
    }

    if (room.status !== "waiting") return;

    if (room.players.length < 2) {
      socket.emit("notice", "حداقل دو بازیکن لازم است.");
      return;
    }

    if (room.players.some(id => users.get(id)?.away)) {
      socket.emit('notice', 'منتظر اتصال مجدد بازیکن بمانید.');
      return;
    }
    room.engine = createEngine(room);

    if (room.engine.type !== "score" && room.players.length !== 2) {
      socket.emit(
        "notice",
        "این بازی نوبتی دقیقاً دو بازیکن می‌خواهد."
      );
      room.engine = null;
      return;
    }

    room.status = "playing";
    room.finished.clear();
    for (const id of room.players) room.scores[id] = 0;

    io.to(room.id).emit("gameStart", {
      game: room.game,
      players: room.players,
      engine: engineSnapshot(room.engine)
    });

    emitRoom(room);
    sendStats();
  });

  socket.on("turnAction", data => {
    if (!checkRate(socket, "turn", 80)) return;

    const user = users.get(socket.id);
    const room = user && rooms.get(user.room);

    if (!room || room.status !== "playing") return;
    if (!data || typeof data !== "object") return;

    handleTurn(room, socket, data);
  });

  socket.on("finishGame", data => {
    const user = users.get(socket.id);
    const room = user && rooms.get(user.room);

    if (!room || room.status !== "playing") return;
    if (room.engine?.type !== "score") return;
    if (room.finished.has(socket.id)) return;

    const score = Math.max(
      0,
      Math.min(100000, Math.floor(Number(safeText(data?.score)) || 0))
    );

    room.finished.add(socket.id);
    room.scores[socket.id] += score;

    io.to(room.id).emit("playerFinished", {
      id: socket.id,
      name: user.name,
      score
    });

    if (room.players.every(id => room.finished.has(id))) {
      const ranking = room.players
        .map(id => ({
          id,
          score: room.scores[id]
        }))
        .sort((a, b) => b.score - a.score);

      const winnerId =
        ranking.length > 1 &&
        ranking[0].score === ranking[1].score
          ? null
          : ranking[0].id;

      endRoomGame(room, winnerId, "تمام بازیکنان بازی را تمام کردند.");
    }
  });

  socket.on("chat", value => {
    if (!checkRate(socket, "chat", 600)) return;

    const user = users.get(socket.id);
    const text = safeText(value, 250);

    if (!user || !text) return;

    const msg = {
      name: user.name,
      text,
      time: Date.now()
    };

    chatHistory.push(msg);
    if (chatHistory.length > 100) chatHistory.shift();

    io.emit("chat", msg);
  });

  socket.on("gameAction", data => { socket.emit("notice","این حرکت از مسیر قدیمی پشتیبانی نمی‌شود."); });

  socket.on("disconnect", reason => {
    const user = users.get(socket.id);
    const room = rooms.get(user?.room);
    const release = () => {
      if (users.get(socket.id) !== user) return;
      leaveRoom(socket, false);
      users.delete(socket.id);
      sendStats();
    };
    // Keep the seat and game state for Socket.IO transport recovery only.
    if (room && ['transport close', 'transport error', 'ping timeout'].includes(reason)) {
      user.away = setTimeout(release, RECONNECT_MS);
      emitRoom(room);
      sendStats();
    } else {
      release();
    }
  });

  sendStats();
});

import('chess.js').then(module => {
  Chess = module.Chess;
  server.listen(PORT, '0.0.0.0', () => {
    console.log('KAIRO GAME V' + VERSION, 'Games:', GAME_NAMES.length, 'Port:', PORT);
  });
}).catch(error => {
  console.error('KAIRO startup failed:', error);
  process.exitCode = 1;
});
