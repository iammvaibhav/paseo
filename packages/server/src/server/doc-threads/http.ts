import express, { type RequestHandler, type Router } from "express";
import type { Logger } from "pino";
import { z } from "zod";
import { DOC_THREADS_INBOUND_SCHEMAS } from "@getpaseo/protocol/doc-threads/rpc-schemas";
import type { SessionOutboundMessage } from "../messages.js";
import type { DocThreadsService } from "./service.js";
import { DocThreadsSession } from "./session.js";

const RequestSchema = z.discriminatedUnion("type", DOC_THREADS_INBOUND_SCHEMAS);
/** A list request carries the text of the file it places threads in. */
const MAX_BODY = "4mb";
const KEEPALIVE_MS = 25_000;

/**
 * The doc_threads.* RPCs for the VS Code extension, which runs on this host and
 * reaches the daemon through the owner socket without a password:
 *
 * - `POST /rpc` takes any `doc_threads.*.request` and answers its response.
 * - `GET /events` streams `doc_threads.changed`, one JSON object per line.
 *
 * Mounted behind the daemon's bearer check, which the owner socket passes.
 */
export function createDocThreadsRouter(service: DocThreadsService, logger: Logger): Router {
  const router = express.Router();
  router.post("/rpc", handleRpc(service, logger));
  router.get("/events", (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    res.write("\n");
    const unsubscribe = service.onChange((change) => {
      res.write(`${JSON.stringify({ type: "doc_threads.changed", ...change })}\n`);
    });
    const keepalive = setInterval(() => res.write("\n"), KEEPALIVE_MS);
    keepalive.unref();
    res.on("close", () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  });
  return router;
}

/** Goes before the global JSON parser, whose smaller limit would refuse a file's text. */
export function createDocThreadsJsonParser(): RequestHandler {
  return express.json({ limit: MAX_BODY });
}

function handleRpc(service: DocThreadsService, logger: Logger): RequestHandler {
  return (req, res) => {
    const request = RequestSchema.safeParse(req.body);
    if (!request.success) {
      res.status(400).json({ error: z.prettifyError(request.error) });
      return;
    }
    const session = new DocThreadsSession({
      service,
      logger,
      emit: (message: SessionOutboundMessage) => res.json(message),
    });
    void session.handle(request.data);
  };
}
