import { buildApp } from "./server.js";

function parsePort(value: string | undefined): number {
  if (value === undefined || value === "") {
    return 3000;
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${value}": must be an integer between 1 and 65535`);
  }
  return port;
}

const port = parsePort(process.env.PORT);
const app = buildApp();

app
  .listen({ port, host: "0.0.0.0" })
  .then(() => {
    app.log.info(`Server listening on 0.0.0.0:${port}`);
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
