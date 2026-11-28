import { app } from "./app.js";
import { config } from "./configuration/index.js";
app.listen(config.port, () =>
  console.log("ChatHeal API on port " + config.port),
);
