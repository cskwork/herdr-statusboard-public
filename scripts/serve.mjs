/* 저장소를 GitHub Pages와 같은 주소 모양으로 보여 주는 작은 서버.
   실행: npm run serve  →  http://127.0.0.1:4500/herdr-statusboard-public/ */

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = "/herdr-statusboard-public/";
const PORT = Number(process.env.PORT ?? 4500);
const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml",
};

async function load(path) {
  const file = normalize(join(ROOT, path || "index.html"));
  if (!file.startsWith(ROOT) || file.slice(ROOT.length).split(sep).some((part) => part.startsWith("."))) throw new Error("not public");
  return { body: await readFile(file), type: TYPES[extname(file)] ?? "application/octet-stream" };
}

createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  if (!path.startsWith(BASE)) return response.writeHead(302, { location: BASE }).end();
  try {
    const { body, type } = await load(path.slice(BASE.length));
    response.writeHead(200, { "content-type": type, "cache-control": "no-store" }).end(body);
  } catch {
    const { body, type } = await load("404.html").catch(() => ({ body: "404", type: "text/plain" }));
    response.writeHead(404, { "content-type": type }).end(body);
  }
}).listen(PORT, "127.0.0.1", () => console.log(`http://127.0.0.1:${PORT}${BASE}`));
