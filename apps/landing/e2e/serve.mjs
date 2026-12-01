// Local static file server for manual preview (npm run preview) and the link check.
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

export function serveStatic(root, port = 0, host = "127.0.0.1") {
  const server = createServer((req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    } catch {
      res.writeHead(400).end("bad request");
      return;
    }
    let filePath = normalize(join(root, urlPath));
    if (!filePath.startsWith(root)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    if (urlPath.endsWith("/") || !extname(urlPath)) {
      filePath = join(filePath, "index.html");
    }
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[extname(filePath)] || "application/octet-stream",
    });
    createReadStream(filePath).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => resolve(server));
  });
}

// Run standalone: node e2e/serve.mjs [dist] [port]
if (process.argv[1] && process.argv[1].endsWith("serve.mjs")) {
  // Default build output is apps/landing/dist (one level up from e2e/).
  // An explicit directory is resolved from the invocation directory.
  const root = process.argv[2]
    ? resolve(process.argv[2])
    : join(fileURLToPath(new URL(".", import.meta.url)), "..", "dist");
  const port = Number(process.argv[3] || 4173);
  const server = await serveStatic(root, port);
  const addr = server.address();
  console.log(`serving ${root} at http://127.0.0.1:${addr.port}/ (ctrl+c to stop)`);
}
