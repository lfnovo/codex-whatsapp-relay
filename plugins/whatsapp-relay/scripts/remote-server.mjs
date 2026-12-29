import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { createReader } from "./remote-reader.mjs";

import { readSendEndpoint, sendFields, submitToDaemon } from "./remote-send.mjs";

const scope = "whatsapp.read";
const sendScope = "whatsapp.send";
const version = createRequire(import.meta.url)("../../../package.json").version;

function https(value, label) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`Expected a clean HTTPS URL for ${label}`);
  }
  return url;
}

export function readConfig(env) {
  const resource = https(env.RELAY_RESOURCE_URL, "RELAY_RESOURCE_URL");
  if (resource.pathname !== "/mcp") throw new Error("RELAY_RESOURCE_URL must end in /mcp");
  https(env.RELAY_OAUTH_ISSUER, "RELAY_OAUTH_ISSUER");
  const jwks = https(env.RELAY_OAUTH_JWKS_URL, "RELAY_OAUTH_JWKS_URL");
  const subject = env.RELAY_OAUTH_SUBJECT?.trim();
  if (!subject) throw new Error("Configure the owner's RELAY_OAUTH_SUBJECT");
  const port = Number(env.RELAY_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid RELAY_PORT");
  const sendEnabled = env.RELAY_ENABLE_SEND === "true";
  const sendEndpoint = sendEnabled ? readSendEndpoint(env) : undefined;
  return { resource, issuer: env.RELAY_OAUTH_ISSUER, jwks, subject, port, sendEnabled, sendEndpoint };
}

function toolServer(reader, send) {
  const server = new McpServer({ name: "whatsapp-relay-remote", version });
  const register = (name, description, inputSchema, read) => server.registerTool(name, {
    description, inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async args => {
    try {
      const result = await read(args);
      return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] };
    } catch {
      return { isError: true, content: [{ type: "text", text: "Local cache, policy, or status is unavailable." }] };
    }
  });
  const limit = z.number().int().min(1).max(100).default(20);
  register("whatsapp_list_chats", "List recent permitted cached chats. Use a returned chatId to read messages.",
    { limit, query: z.string().max(256).optional(), unreadOnly: z.boolean().optional() }, reader.chats);
  register("whatsapp_read_messages", "Read the latest cached messages from one listed chat in chronological order. Timestamps are Unix seconds.",
    { chatId: z.string().min(1).max(256), limit }, reader.messages);
  register("whatsapp_sync_status", "Read sync-only connectivity and cache freshness.", {}, reader.status);
  if (send) {
    server.registerTool("whatsapp_send_message", {
      description: "Send the exact authorized text to a listed chat. Confirm the intended recipient and text with the user if ambiguous. Reuse the same requestId when retrying. An unconfirmed result must not be retried with a new ID.",
      inputSchema: sendFields,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
    }, async args => {
      const result = await send(args).catch(() => ({ status: "unconfirmed" }));
      return { isError: result.status !== "submitted", content: [{
        type: "text", text: JSON.stringify({ requestId: args.requestId, status: result.status })
      }] };
    });
  }
  return server;
}

export function createRemoteApp(config, reader = createReader(), keys = createRemoteJWKSet(config.jwks),
  send = args => submitToDaemon(args, config.sendEndpoint)) {
  const { resource, issuer, subject } = config;
  const metadataPath = "/.well-known/oauth-protected-resource/mcp";
  const app = createMcpExpressApp({ allowedHosts: ["127.0.0.1", "localhost", resource.hostname] });
  app.disable("x-powered-by");
  app.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  app.get([metadataPath, "/.well-known/oauth-protected-resource"], (_req, res) => res.json({
    resource: resource.href, authorization_servers: [issuer], scopes_supported: config.sendEnabled ? [scope, sendScope] : [scope],
    bearer_methods_supported: ["header"]
  }));
  app.use("/mcp", (req, res, next) => {
    if (req.headers.origin && req.headers.origin !== resource.origin) return res.sendStatus(403);
    next();
  }, requireBearerAuth({
    requiredScopes: [scope], resourceMetadataUrl: resource.origin + metadataPath,
    verifier: { async verifyAccessToken(token) {
      try {
        const { payload } = await jwtVerify(token, keys, {
          algorithms: ["RS256"], issuer, audience: resource.href, subject, requiredClaims: ["exp"]
        });
        return { token, clientId: payload.client_id ?? payload.azp ?? subject,
          expiresAt: payload.exp, scopes: typeof payload.scope === "string" ? payload.scope.split(" ") : [] };
      } catch { throw new InvalidTokenError("Invalid access token"); }
    } }
  }));
  app.post("/mcp", async (req, res) => {
    const authorizedSend = config.sendEnabled && req.auth.scopes.includes(sendScope);
    const server = toolServer(reader, authorizedSend ? send : null);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.sendStatus(500);
    }
  });
  app.all("/mcp", (_req, res) => res.set("Allow", "POST").sendStatus(405));
  app.use((_err, _req, res, _next) => res.sendStatus(400));
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = readConfig(process.env);
  const http = createRemoteApp(config).listen(config.port, "127.0.0.1", () => {
    console.log(`Remote MCP listening on 127.0.0.1:${config.port}/mcp`);
  });
  http.on("error", () => { console.error("Could not listen on the configured port"); process.exitCode = 1; });
}
