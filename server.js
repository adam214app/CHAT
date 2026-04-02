const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_EVENT_HISTORY = 400;
const ROOM_TTL_MS = 1000 * 60 * 60 * 6;

const rooms = new Map();

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon"
};

function json(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function text(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function randomId(length = 6) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let result = "";
  for (let index = 0; index < length; index += 1) {
    result += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return result;
}

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      id: roomId,
      participants: new Map(),
      events: [],
      nextEventId: 1,
      createdAt: Date.now(),
      touchedAt: Date.now()
    });
  }

  return rooms.get(roomId);
}

function getRoom(roomId) {
  return rooms.get(roomId);
}

function touchRoom(room) {
  room.touchedAt = Date.now();
}

function publishEvent(room, event) {
  room.events.push({
    id: room.nextEventId,
    createdAt: Date.now(),
    ...event
  });
  room.nextEventId += 1;
  if (room.events.length > MAX_EVENT_HISTORY) {
    room.events.splice(0, room.events.length - MAX_EVENT_HISTORY);
  }
  touchRoom(room);
}

function participantView(participant) {
  return {
    peerId: participant.peerId,
    name: participant.name,
    muted: participant.muted,
    joinedAt: participant.joinedAt
  };
}

function parseRoomId(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 10);

  return normalized || null;
}

function cleanupRooms() {
  const cutoff = Date.now() - ROOM_TTL_MS;
  for (const [roomId, room] of rooms.entries()) {
    if (room.participants.size === 0 && room.touchedAt < cutoff) {
      rooms.delete(roomId);
    }
  }
}

function serveFile(reqPath, res) {
  const safePath = reqPath === "/" ? "/index.html" : reqPath;
  const resolvedPath = path.normalize(path.join(PUBLIC_DIR, safePath));

  if (!resolvedPath.startsWith(PUBLIC_DIR)) {
    text(res, 403, "Forbidden");
    return;
  }

  fs.readFile(resolvedPath, (error, buffer) => {
    if (error) {
      text(res, 404, "Not found");
      return;
    }

    const extension = path.extname(resolvedPath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[extension] || "application/octet-stream",
      "Cache-Control": extension === ".html" ? "no-store" : "public, max-age=300"
    });
    res.end(buffer);
  });
}

async function handleApi(req, res, url) {
  const pathParts = url.pathname.split("/").filter(Boolean);

  if (req.method === "POST" && url.pathname === "/api/rooms") {
    const roomId = randomId();
    const room = getOrCreateRoom(roomId);
    touchRoom(room);
    json(res, 201, { roomId });
    return;
  }

  if (pathParts[0] !== "api" || pathParts[1] !== "rooms" || !pathParts[2]) {
    text(res, 404, "Not found");
    return;
  }

  const roomId = parseRoomId(pathParts[2]);
  if (!roomId) {
    json(res, 400, { error: "Invalid room id" });
    return;
  }

  const room = getRoom(roomId);

  if (req.method === "GET" && pathParts.length === 3) {
    if (!room) {
      json(res, 404, { error: "Room not found" });
      return;
    }

    json(res, 200, {
      roomId,
      participants: [...room.participants.values()].map(participantView)
    });
    return;
  }

  if (!room && pathParts[3] !== "join") {
    json(res, 404, { error: "Room not found" });
    return;
  }

  if (req.method === "POST" && pathParts[3] === "join") {
    const payload = await readBody(req).catch((error) => ({ error }));
    if (payload.error) {
      json(res, 400, { error: payload.error.message });
      return;
    }

    const name = String(payload.name || "").trim().slice(0, 24);
    const peerId = String(payload.peerId || "").trim().slice(0, 64);
    if (!name || !peerId) {
      json(res, 400, { error: "Missing participant data" });
      return;
    }

    const targetRoom = getOrCreateRoom(roomId);
    const participant = {
      peerId,
      name,
      muted: false,
      joinedAt: Date.now()
    };

    targetRoom.participants.set(peerId, participant);
    publishEvent(targetRoom, {
      type: "peer-joined",
      peer: participantView(participant),
      actorId: peerId
    });

    json(res, 200, {
      roomId,
      self: participantView(participant),
      participants: [...targetRoom.participants.values()]
        .filter((item) => item.peerId !== peerId)
        .map(participantView),
      latestEventId: targetRoom.nextEventId - 1
    });
    return;
  }

  if (req.method === "POST" && pathParts[3] === "leave") {
    const payload = await readBody(req).catch((error) => ({ error }));
    if (payload.error) {
      json(res, 400, { error: payload.error.message });
      return;
    }

    const peerId = String(payload.peerId || "").trim().slice(0, 64);
    const participant = room.participants.get(peerId);
    if (!participant) {
      json(res, 200, { ok: true });
      return;
    }

    room.participants.delete(peerId);
    publishEvent(room, {
      type: "peer-left",
      actorId: peerId
    });
    cleanupRooms();
    json(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && pathParts[3] === "events") {
    const since = Number.parseInt(url.searchParams.get("since") || "0", 10);
    const peerId = String(url.searchParams.get("peerId") || "").trim();
    const events = room.events.filter((event) => {
      if (event.id <= since || event.actorId === peerId) {
        return false;
      }

      if (event.type === "signal") {
        return event.targetId === peerId;
      }

      return true;
    });

    touchRoom(room);
    json(res, 200, {
      events,
      latestEventId: room.nextEventId - 1
    });
    return;
  }

  if (req.method === "POST" && pathParts[3] === "signal") {
    const payload = await readBody(req).catch((error) => ({ error }));
    if (payload.error) {
      json(res, 400, { error: payload.error.message });
      return;
    }

    const from = String(payload.from || "").trim().slice(0, 64);
    const to = String(payload.to || "").trim().slice(0, 64);
    const signal = payload.signal;

    if (!from || !to || !signal || !room.participants.has(from) || !room.participants.has(to)) {
      json(res, 400, { error: "Invalid signal payload" });
      return;
    }

    publishEvent(room, {
      type: "signal",
      actorId: from,
      targetId: to,
      signal
    });
    json(res, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && pathParts[3] === "state") {
    const payload = await readBody(req).catch((error) => ({ error }));
    if (payload.error) {
      json(res, 400, { error: payload.error.message });
      return;
    }

    const peerId = String(payload.peerId || "").trim().slice(0, 64);
    const muted = Boolean(payload.muted);
    const participant = room.participants.get(peerId);

    if (!participant) {
      json(res, 404, { error: "Participant not found" });
      return;
    }

    participant.muted = muted;
    publishEvent(room, {
      type: "peer-state",
      actorId: peerId,
      peer: participantView(participant)
    });
    json(res, 200, { ok: true });
    return;
  }

  text(res, 404, "Not found");
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }

    if (req.method !== "GET") {
      text(res, 405, "Method not allowed");
      return;
    }

    serveFile(url.pathname, res);
  } catch (error) {
    json(res, 500, { error: error.message || "Server error" });
  }
});

setInterval(cleanupRooms, 1000 * 60 * 30).unref();

server.listen(PORT, () => {
  console.log(`Voice chat app running on http://localhost:${PORT}`);
});
