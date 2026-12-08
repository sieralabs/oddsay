import path from "node:path";
import { open, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import type { NextRequest } from "next/server";

export const runtime = "nodejs";

const VIDEO_PATH = path.join(process.cwd(), "public", "demo", "oddsay-demo-en.mp4");

async function videoFileSize(): Promise<number | null> {
  try {
    return (await stat(VIDEO_PATH)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function openStreamResponse(start: number, end: number, fileSize: number, status: 200 | 206) {
  const chunkSize = end - start + 1;
  const file = await open(VIDEO_PATH, "r");
  let nodeStream;
  try {
    nodeStream = file.createReadStream({ start, end });
  } catch (error) {
    // An invalid range (e.g. an empty asset) must not leak the descriptor.
    void file.close().catch(() => {});
    throw error;
  }
  let fileClosed = false;
  const closeFile = () => {
    if (!fileClosed) {
      fileClosed = true;
      void file.close().catch(() => {});
    }
  };
  nodeStream.once("close", closeFile);
  nodeStream.once("error", closeFile);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

  const headers: Record<string, string> = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": String(chunkSize),
    "Cache-Control": "public, max-age=3600",
  };
  if (status === 206) {
    headers["Content-Range"] = `bytes ${start}-${end}/${fileSize}`;
  }
  return new Response(webStream, { status, headers });
}

export async function HEAD() {
  const fileSize = await videoFileSize();
  if (fileSize === null) return new Response("Not found", { status: 404 });
  return new Response(null, {
    status: 200,
    headers: {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Content-Length": String(fileSize),
      "Cache-Control": "public, max-age=3600",
    },
  });
}

export async function GET(req: NextRequest) {
  const fileSize = await videoFileSize();
  if (fileSize === null) return new Response("Not found", { status: 404 });
  const rangeHeader = req.headers.get("range");

  if (!rangeHeader) {
    return openStreamResponse(0, fileSize - 1, fileSize, 200);
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) {
    return new Response("Invalid Range header", {
      status: 416,
      headers: { "Content-Range": `bytes */${fileSize}` },
    });
  }

  const startStr = match[1];
  const endStr = match[2];
  let start = startStr ? Number(startStr) : 0;
  let end = endStr ? Number(endStr) : fileSize - 1;

  if (!startStr && endStr) {
    const suffix = Number(endStr);
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end >= fileSize ||
    start > end
  ) {
    return new Response("Requested Range Not Satisfiable", {
      status: 416,
      headers: { "Content-Range": `bytes */${fileSize}` },
    });
  }

  return openStreamResponse(start, end, fileSize, 206);
}
