import cluster from "node:cluster";
import os from "node:os";
import { config } from "./configuration/index.js";
import { ensureDatabaseStorage } from "./database/bootstrap.js";

if (cluster.isPrimary) {
  ensureDatabaseStorage();
  if (config.isPersistentStorage) {
    console.log(`[DB] Using persistent SQLite database: ${config.database}`);
  } else if (config.production) {
    console.warn(
      `[DB] WARNING: Production is using ephemeral storage (${config.database}). Attach a Railway Volume (mount path e.g. /data) or set DATABASE_PATH so client data persists across redeploys.`,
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
  const { app } = await import("./app.js");
  const { startGarbageCollector } = await import("./services/gc.service.js");
  if (!cluster.worker || cluster.worker.id === 1) {
    startGarbageCollector(60 * 1000);
  }
  app.listen(config.port, () =>
    console.log(`ChatHeal API worker ${process.pid} on port ${config.port}`),
  );
}
