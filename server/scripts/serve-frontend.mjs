import express from "express";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const target = new URL(process.env.API_PROXY_TARGET ?? "");
if (!["http:", "https:"].includes(target.protocol) ||
    target.username || target.password || target.pathname !== "/" ||
    target.search || target.hash) {
  throw new Error("API_PROXY_TARGET deve ser a origem HTTP(S) privada do backend.");
}
const transport = target.protocol === "https:" ? https : http;
const port = Number(process.env.PORT ?? 8080);
const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
const app = express();
app.disable("x-powered-by");

const hopByHop = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];
function endToEndHeaders(headers) {
  const excluded = new Set([
    ...hopByHop,
    ...String(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim()),
  ]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name)));
}

function proxy(req, res) {
  const upstream = transport.request(target, {
    method: req.method,
    path: req.originalUrl,
    headers: { ...endToEndHeaders(req.headers), host: target.host },
    timeout: 60_000,
  });
  upstream.on("response", (response) => {
    res.writeHead(response.statusCode ?? 502, endToEndHeaders(response.headers));
    response.on("error", () => res.destroy());
    response.pipe(res);
  });
  upstream.on("timeout", () => upstream.destroy(new Error("Timeout do backend")));
  upstream.on("error", () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(502).json({ error: "Backend temporariamente indisponível." });
  });
  res.once("close", () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.pipe(upstream);
}

app.use("/api", proxy);
app.get("/health", proxy);
app.get("/ready", proxy);
app.use(express.static(dist));
app.get(["/", "/certificados"], (req, res) => {
  if (req.accepts("html")) res.sendFile(join(dist, "index.html"));
  else res.sendStatus(404);
});
app.use((_req, res) => res.sendStatus(404));
const server = app.listen(port, port === 0 ? "127.0.0.1" : "0.0.0.0", () => console.log("Frontend MIL ouvindo na porta", server.address().port));
