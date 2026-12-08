import pino from "pino";

const isProduction = process.env.NODE_ENV === "production";

export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  transport: isProduction
    ? undefined
    : {
        target: "pino-pretty",
        options: {
          colorize: true,
          ignore: "pid,hostname",
          translateTime: "SYS:standard",
        },
      },
  base: {
    env: process.env.NODE_ENV,
  },
  // Defence in depth: OAuth secrets must never reach the logs even if an object holding them is logged by mistake.
  redact: {
    paths: [
      "accessToken", "refreshToken", "access_token", "refresh_token", "id_token", "client_secret", "code_verifier",
      "*.accessToken", "*.refreshToken", "*.access_token", "*.refresh_token", "*.id_token", "*.client_secret", "*.code_verifier",
      "req.headers.authorization", "headers.authorization",
    ],
    censor: "[redacted]",
  },
});
