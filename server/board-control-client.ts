import { createHash } from "node:crypto";
import { request } from "node:http";
import path from "node:path";

export function boardControlAddress(dataDir: string): string {
  if (process.platform === "win32") {
    const hash = createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 24);
    return `\\\\.\\pipe\\teacup-board-${hash}`;
  }
  return path.join(dataDir, "config", "board.sock");
}

export async function boardControlRequest(dataDir: string, input: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: boardControlAddress(dataDir),
      path: "/",
      method: "POST",
      headers: { "Content-Type": "application/json" },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const result: unknown = JSON.parse(body);
          if (res.statusCode !== 200) {
            reject(new Error(typeof result === "object" && result !== null && "error" in result
              ? String(result.error) : "Board control request failed"));
          } else resolve(result);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    try { req.end(JSON.stringify(input)); }
    catch (error) { req.destroy(); reject(error); }
  });
}
