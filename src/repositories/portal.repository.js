export { COLLECTIONS, store } from "../database/firestore.js";

export const publicUser = (u) =>
  u && {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    goal: u.goal,
    active: u.active,
    avatar: String(u.avatar || ""),
    gender: String(u.gender || ""),
  };
