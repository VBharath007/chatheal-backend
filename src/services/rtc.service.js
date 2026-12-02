import { repo } from "../repositories/portal.repository.js";

const rooms = new Map();
let seqCounter = 0;

function getRoom(sessionId) {
  let room = rooms.get(sessionId);
  if (!room) {
    room = { peers: new Map(), signals: [] };
    rooms.set(sessionId, room);
  }
  return room;
}

function pruneRoom(room) {
  const now = Date.now();
  for (const [pid, p] of room.peers.entries()) {
    if (now - p.lastSeen > 15000) {
      room.peers.delete(pid);
    }
  }
  room.signals = room.signals
    .filter((s) => now - s.ts < 60000)
    .slice(-200);
}

export const rtcService = {
  join(sessionId, user, peerId) {
    const room = getRoom(sessionId);
    pruneRoom(room);
    room.peers.set(peerId, {
      peerId,
      userId: user.id,
      name: user.name,
      role: user.role,
      lastSeen: Date.now(),
    });

    let expectedClients = [];
    if (user.role === "admin") {
      const session = repo.one(
        "SELECT client_id, category_id FROM live_sessions WHERE id=?",
        sessionId,
      );
      if (session) {
        expectedClients = repo.all(
          `SELECT DISTINCT u.id, u.name, u.email
           FROM users u
           LEFT JOIN live_session_recipients r ON r.user_id = u.id AND r.session_id = ?
           LEFT JOIN diet_members dm ON dm.user_id = u.id AND dm.category_id = ?
           WHERE u.role = 'client' AND u.active = 1
             AND (r.session_id IS NOT NULL OR u.id = ? OR (? != '' AND dm.category_id IS NOT NULL))
           ORDER BY u.name`,
          sessionId,
          session.category_id || "",
          session.client_id || "",
          session.category_id || "",
        );
      }
      if (!expectedClients.length) {
        expectedClients = repo.all(
          "SELECT id, name, email FROM users WHERE role='client' AND active=1 AND enrolled=1 ORDER BY name",
        );
      }
    }

    const coach = repo.one(
      "SELECT id, name, email FROM users WHERE role='admin' AND active=1 LIMIT 1",
    ) || { id: "admin", name: "Dr. Ananya Rao", email: "coach@chatheal.local" };

    return {
      peers: Array.from(room.peers.values()),
      expectedClients,
      coach,
      seq: seqCounter,
    };
  },

  signal(sessionId, { from, to, type, payload }) {
    const room = getRoom(sessionId);
    pruneRoom(room);
    const peer = room.peers.get(from);
    if (peer) peer.lastSeen = Date.now();
    const entry = {
      seq: ++seqCounter,
      from,
      to: to || "*",
      type,
      payload: payload || {},
      ts: Date.now(),
    };
    room.signals.push(entry);
    return { ok: true, seq: entry.seq };
  },

  poll(sessionId, peerId, sinceSeq = 0) {
    const room = getRoom(sessionId);
    const peer = room.peers.get(peerId);
    if (peer) peer.lastSeen = Date.now();
    pruneRoom(room);
    const signals = room.signals.filter(
      (s) =>
        s.seq > sinceSeq &&
        (s.to === peerId || s.to === "*") &&
        s.from !== peerId,
    );
    return {
      peers: Array.from(room.peers.values()),
      signals,
      seq: seqCounter,
    };
  },

  leave(sessionId, peerId) {
    const room = getRoom(sessionId);
    room.peers.delete(peerId);
    room.signals.push({
      seq: ++seqCounter,
      from: peerId,
      to: "*",
      type: "bye",
      payload: {},
      ts: Date.now(),
    });
    pruneRoom(room);
    return { ok: true };
  },
};
