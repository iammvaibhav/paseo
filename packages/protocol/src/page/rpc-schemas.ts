import { z } from "zod";

/**
 * Asks the daemon to expose a port on its own loopback to this client, so a `show_page`
 * URL such as `http://localhost:5173` renders on the reader's device. Direct connections
 * only: the proxy listens on the daemon's address and admits the requesting client's IP.
 */
export const PageProxyOpenRequestSchema = z.object({
  type: z.literal("page.proxy.open.request"),
  requestId: z.string(),
  port: z.number().int().min(1).max(65535),
});

export const PageProxyOpenResponseSchema = z.object({
  type: z.literal("page.proxy.open.response"),
  payload: z.object({
    requestId: z.string(),
    /** Port on the daemon's listen address that forwards to the requested port. */
    proxyPort: z.number().int().positive().nullable(),
    error: z.string().nullable(),
  }),
});

export type PageProxyOpenRequest = z.infer<typeof PageProxyOpenRequestSchema>;
export type PageProxyOpenResponse = z.infer<typeof PageProxyOpenResponseSchema>;

/**
 * Reads a page an agent published from a file (`show_page` with `path`). A page can be tens of
 * megabytes, and one message holds up every other to that client, so a client asks for it in
 * parts: `offset` 0, then each `nextOffset` until there is none.
 */
export const PageContentGetRequestSchema = z.object({
  type: z.literal("page.content.get.request"),
  requestId: z.string(),
  pageId: z.string(),
  /** Bytes into the page. Absent asks for the whole page in one message. */
  offset: z.number().int().nonnegative().optional(),
});

export const PageContentGetResponseSchema = z.object({
  type: z.literal("page.content.get.response"),
  payload: z.object({
    requestId: z.string(),
    /** The page, or the part of it from `offset`. */
    html: z.string().nullable(),
    /** Where the next part starts; absent or null when `html` goes to the end of the page. */
    nextOffset: z.number().int().positive().nullable().optional(),
    error: z.string().nullable(),
  }),
});
