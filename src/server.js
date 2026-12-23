import cluster from "node:cluster";
import os from "node:os";
import { config } from "./configuration/index.js";
import { store } from "./database/firestore.js";

if (cluster.isPrimary) {
  if (store.isLiveFirestore) {
    console.log(
      `[DB] Firebase Firestore enabled for project: ${config.firebase.projectId}`,
    );
  } else {
    console.warn(
      "[DB] WARNING: FIREBASE_PROJECT_ID / service account not configured; running with ephemeral in-memory store.",
    );
  }
}

const requested = Number(process.env.CLUSTER_WORKERS || 0);
const workerCount =
  requested > 0
    ? requested
    : config.production
      ? Math.min(4, Math.max(1, os.availableParallelism()))
      : 1;

if (workerCount > 1 && cluster.isPrimary) {
  const { ensureFirestoreBootstrap } = await import(
    "./database/bootstrap-firestore.js"
  );
  await ensureFirestoreBootstrap();
  cluster.schedulingPolicy = cluster.SCHED_RR;
  console.log(
    `ChatHeal load balancer primary ${process.pid} starting ${workerCount} workers on port ${config.port}`,
  );
  for (let i = 0; i < workerCount; i++) {
    cluster.fork();
  }
  cluster.on("exit", (worker, code, signal) => {
    console.error(
      `Worker ${worker.process.pid} exited (${signal || code}); respawning...`,
    );
    cluster.fork();
  });
} else {
  if (!cluster.worker) {
    const { ensureFirestoreBootstrap } = await import(
      "./database/bootstrap-firestore.js"
    );
    await ensureFirestoreBootstrap();
  }
  const { app } = await import("./app.js");
  const { startGarbageCollector } = await import("./services/gc.service.js");
  if (!cluster.worker || cluster.worker.id === 1) {
    startGarbageCollector(15 * 60 * 1000);
  }
  app.listen(config.port, () =>
    console.log(`ChatHeal API worker ${process.pid} on port ${config.port}`),
  );
}
