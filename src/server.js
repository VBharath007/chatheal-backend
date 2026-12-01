import cluster from "node:cluster";
import os from "node:os";
import { app } from "./app.js";
import { config } from "./configuration/index.js";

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
  app.listen(config.port, () =>
    console.log(`ChatHeal API worker ${process.pid} on port ${config.port}`),
  );
}
