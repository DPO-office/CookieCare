import { Router } from "express";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { authenticateToken, isAdmin } from "../../../middleware/auth.js";
import { logger } from "../../../utils/logger.js";
import { connectorsConfig } from "../config.js";
import { ConnectorError, isConnectorError } from "../core/errors.js";
import type { Connection } from "../core/types.js";
import { connectors, mcpAdmin } from "../index.js";
import type { ConnectorId } from "../core/types.js";
import type { McpAdmin } from "../mcp/admin.js";
import type { ConnectorGateway } from "../runtime/gateway.js";
import { renderCallbackPage } from "./callback-page.js";

/**
 * /api/connectors
 *   GET    /                                          catalog + my connections
 *   POST   /:connectorId/connect                      { loginHint? } → { authorizationUrl, expiresAt } | { connected, connection }
 *   GET    /:connectorId/callback                     OAuth redirect target (no app login; the one-time state identifies the user)
 *   DELETE /connections/:connectionId                 revoke at the provider + delete stored credential
 *   GET    /connections/:connectionId/picker-session  short-lived settings for the provider's file picker
 *   GET    /connections/:connectionId/tools           the app's allowed tools (MCP apps)
 *
 * Administrators (approved MCP apps):
 *   GET    /admin/mcp-servers                         list
 *   POST   /admin/mcp-servers                         { name, url, auth, description?, scopes?, clientId?, clientSecret?, trustReadOnlyHints? }
 *   PATCH  /admin/mcp-servers/:id                     { name?, description?, scopes?, allowedTools?, trustReadOnlyHints?, enabled? }
 *   DELETE /admin/mcp-servers/:id
 *   GET    /admin/mcp-servers/:id/tools               every tool with whether it is allowed (uses the admin's own connection)
 */
export function connectorRoutes(getGateway: () => Promise<ConnectorGateway> = connectors,
  getAdmin: () => Promise<McpAdmin | null> = mcpAdmin): Router {
  const router = Router();
  const startLimiter = perUserLimiter({ max: 10, windowMs: 60_000 });

  router.get("/:connectorId/callback", async (req, res) => {
    const connectorId = String(req.params.connectorId);
    const appOrigin = connectorsConfig().appOrigin ?? `${req.protocol}://${req.get("host")}`;
    let outcome: Parameters<typeof renderCallbackPage>[0];
    try {
      const gateway = await getGateway();
      if (!await gateway.isKnownConnector(connectorId)) throw new ConnectorError("unknown_connector", "Unknown connector.");
      const browserBinding = readCookie(req, bindingCookieName(connectorId));
      clearBindingCookie(req, res, connectorId);
      const { connection } = await gateway.completeConnect(connectorId as ConnectorId, {
        state: queryString(req.query.state), code: queryString(req.query.code), error: queryString(req.query.error), browserBinding,
      });
      outcome = { status: "connected", connectorId, connectionId: connection.id, accountLabel: connection.accountLabel };
    } catch (error) {
      logFailure(error, "callback", { connectorId });
      outcome = { status: "error", connectorId, code: isConnectorError(error) ? error.code : "internal",
        message: isConnectorError(error) ? error.message : "Something went wrong while connecting. Please try again." };
    }
    const { html, nonce } = renderCallbackPage(outcome, appOrigin);
    res.status(outcome.status === "connected" ? 200 : 400)
      .set({
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      })
      .send(html);
  });

  router.use(authenticateToken);

  router.get("/", handle(async (req, res) => {
    const gateway = await getGateway();
    const connections = await gateway.forActor(actor(req)).list();
    res.json({ enabled: gateway.enabled, connectors: await gateway.catalog(), connections: connections.map(view) });
  }));

  router.post("/:connectorId/connect", startLimiter, handle(async (req, res) => {
    const body = z.object({ loginHint: z.string().email().max(320).optional() }).parse(req.body ?? {});
    const gateway = await getGateway();
    const connectorId = String(req.params.connectorId);
    const started = await gateway.forActor(actor(req)).startConnect(connectorId, { loginHint: body.loginHint });
    if (started.kind === "connected") {
      res.json({ connected: true, connection: view(started.connection) });
      return;
    }
    // Ties the sign-in to this browser: the callback must present the same value (see ConnectFlow.start).
    res.cookie(bindingCookieName(connectorId), started.browserBinding, {
      ...bindingCookieOptions(req, connectorId), maxAge: Math.max(0, started.expiresAt.getTime() - Date.now()),
    });
    res.set("Cache-Control", "no-store").json({ authorizationUrl: started.authorizationUrl, expiresAt: started.expiresAt.toISOString() });
  }));

  router.get("/connections/:connectionId/tools", handle(async (req, res) => {
    const gateway = await getGateway();
    const tools = await (await gateway.forActor(actor(req)).tools(connectionIdParam(req))).list();
    res.json({ tools: tools.map(({ name, title, description, readOnly }) => ({ name, title, description, readOnly })) });
  }));

  // ---- administrators: the approved MCP apps ----
  const admin = Router();
  admin.use(isAdmin);
  const requireAdmin = async () => {
    const service = await getAdmin();
    if (!service) throw new ConnectorError("connectors_disabled", "Connections are not set up on this server.");
    return service;
  };
  const serverIdParam = (req: Request) => z.string().regex(/^mcp-[a-z0-9-]{1,60}$/).parse(req.params.id);
  const ServerInput = z.object({
    name: z.string().min(1).max(120),
    url: z.string().min(8).max(2048),
    description: z.string().max(500).optional(),
    auth: z.enum(["oauth", "none"]),
    scopes: z.array(z.string().max(200)).max(20).optional(),
    clientId: z.string().max(512).nullish(),
    clientSecret: z.string().max(2048).nullish(),
    trustReadOnlyHints: z.boolean().optional(),
  });
  const ServerPatch = z.object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(500).optional(),
    scopes: z.array(z.string().max(200)).max(20).optional(),
    allowedTools: z.array(z.string().max(200)).max(200).optional(),
    trustReadOnlyHints: z.boolean().optional(),
    enabled: z.boolean().optional(),
  });

  admin.get("/mcp-servers", handle(async (_req, res) => {
    res.json({ servers: await (await requireAdmin()).list() });
  }));
  admin.post("/mcp-servers", handle(async (req, res) => {
    res.status(201).json({ server: await (await requireAdmin()).create(ServerInput.parse(req.body ?? {}), req.user!.id) });
  }));
  admin.patch("/mcp-servers/:id", handle(async (req, res) => {
    res.json({ server: await (await requireAdmin()).update(serverIdParam(req), ServerPatch.parse(req.body ?? {})) });
  }));
  admin.delete("/mcp-servers/:id", handle(async (req, res) => {
    await (await requireAdmin()).remove(serverIdParam(req));
    res.json({ success: true });
  }));
  admin.get("/mcp-servers/:id/tools", handle(async (req, res) => {
    const gateway = await getGateway();
    const tools = await gateway.forActor({ ...actor(req), module: "connectors-admin" }).reviewTools(serverIdParam(req));
    res.json({ tools });
  }));
  router.use("/admin", admin);

  router.delete("/connections/:connectionId", handle(async (req, res) => {
    const gateway = await getGateway();
    await gateway.forActor(actor(req)).disconnect(connectionIdParam(req));
    res.json({ success: true });
  }));

  router.get("/connections/:connectionId/picker-session", handle(async (req, res) => {
    const gateway = await getGateway();
    const session = await gateway.forActor(actor(req)).pickerSession(connectionIdParam(req));
    // Carries a short-lived access token: never cache it anywhere.
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" }).json({ ...session, expiresAt: new Date(session.expiresAt).toISOString() });
  }));

  return router;
}

const actor = (req: Request) => ({ userId: req.user!.id, module: "connectors", correlationId: req.get("x-request-id") ?? null });

const connectionIdParam = (req: Request) => z.string().regex(/^conn_[A-Za-z0-9-]{1,60}$/).parse(req.params.connectionId);

const queryString = (value: unknown) => typeof value === "string" && value.length <= 2048 ? value : undefined;

const bindingCookieName = (connectorId: string) => `lora_oauth_${connectorId.replace(/[^a-z0-9-]/gi, "")}`;

/** HttpOnly, sent only to this connector's callback path, Lax so it survives the top-level redirect back from the provider. */
function bindingCookieOptions(req: Request, connectorId: string) {
  const origin = connectorsConfig().appOrigin;
  const secure = origin ? origin.startsWith("https:") : req.secure;
  return { httpOnly: true, secure, sameSite: "lax" as const, path: `/api/connectors/${encodeURIComponent(connectorId)}/callback` };
}

function clearBindingCookie(req: Request, res: Response, connectorId: string) {
  res.clearCookie(bindingCookieName(connectorId), bindingCookieOptions(req, connectorId));
}

/** Reads one cookie without a cookie-parser dependency. */
function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}

/** The API view of a connection: no provider account id, never a token. */
export function view(connection: Connection) {
  return {
    id: connection.id,
    connectorId: connection.connectorId,
    accountLabel: connection.accountLabel,
    status: connection.status,
    grantedScopes: connection.grantedScopes,
    createdAt: connection.createdAt.toISOString(),
    lastUsedAt: connection.lastUsedAt?.toISOString() ?? null,
    lastError: connection.lastError,
  };
}

/** Translates connector errors to their HTTP status and user-safe message; anything else goes to the app's error handler. */
export function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(error => {
      if (isConnectorError(error)) {
        logFailure(error, req.path, { user: req.user?.id });
        res.status(error.httpStatus).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: "Invalid request", code: "invalid_request", details: error.flatten() });
        return;
      }
      next(error);
    });
  };
}

function logFailure(error: unknown, where: string, context: Record<string, unknown>) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined;
  if (isConnectorError(error) && error.httpStatus < 500 && !cause) {
    logger.info({ ...context, code: error.code }, `[connectors] ${where} refused`);
    return;
  }
  logger.warn({ ...context, code: isConnectorError(error) ? error.code : "internal",
    err: error instanceof Error ? error.message : String(error), cause }, `[connectors] ${where} failed`);
}

/** A small fixed-window limiter for sign-in starts; enough to stop a script from filling the state table. */
function perUserLimiter(options: { max: number; windowMs: number }): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const key = req.user?.id ?? req.ip ?? "anonymous";
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + options.windowMs });
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
      next();
      return;
    }
    if (++entry.count > options.max) {
      res.status(429).set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)))
        .json({ error: "Too many connection attempts. Please wait a minute and try again.", code: "rate_limited" });
      return;
    }
    next();
  };
}
