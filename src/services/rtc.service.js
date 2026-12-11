import { COLLECTIONS, store } from "../database/firestore.js";
import { notifyLiveSessionRecipients } from "./portal.service.js";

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
  async join(sessionId, user, peerId) {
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
    const users = await store.list(COLLECTIONS.USERS);
    if (user.role === "admin") {
      const session = await store.get(COLLECTIONS.LIVE_SESSIONS, sessionId);
      if (session) {
        await notifyLiveSessionRecipients(session, {
          mode: "started",
          coachName: user.name || "Coach",
          createdBy: user.id,
        });
        const recipients = await store.whereEq(
          COLLECTIONS.LIVE_SESSION_RECIPIENTS,
          "session_id",
          sessionId,
        );
        const recipientIds = new Set(recipients.map((r) => r.user_id));
        const members = session.category_id
          ? await store.whereEq(
              COLLECTIONS.DIET_MEMBERS,
              "category_id",
              session.category_id,
            )
          : [];
        const catMemberIds = new Set(members.map((m) => m.user_id));

        expectedClients = users
          .filter(
            (u) =>
              u.role === "client" &&
              Number(u.active) === 1 &&
              (recipientIds.has(u.id) ||
                u.id === session.client_id ||
                (session.category_id && catMemberIds.has(u.id))),
          )
          .map((u) => ({ id: u.id, name: u.name, email: u.email }))
          .sort((a, b) => a.name.localeCompare(b.name));
      }
      if (!expectedClients.length) {
        expectedClients = users
          .filter(
            (u) =>
              u.role === "client" &&
              Number(u.active) === 1 &&
              Number(u.enrolled ?? 1) === 1,
          )
          .map((u) => ({ id: u.id, name: u.name, email: u.email }))
          .sort((a, b) => a.name.localeCompare(b.name));
      }
    }

    const coachRow = users.find(
      (u) => u.role === "admin" && Number(u.active) === 1,
    );
    const coach = coachRow
      ? { id: coachRow.id, name: coachRow.name, email: coachRow.email }
      : { id: "coach", name: "Sujitha C.", email: "sujitha@gmail.com" };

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
