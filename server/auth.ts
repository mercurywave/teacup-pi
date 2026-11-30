import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage } from "node:http";

const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
const cookieName = "teacup_session";
interface Session { hash: string; expires: number }
interface AuthState { code: string; sessions: Session[] }

function secret() {
  return randomBytes(24).toString("base64url");
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function validState(value: unknown): value is AuthState {
  if (typeof value !== "object" || value === null || !("code" in value) || !("sessions" in value)) return false;
  return typeof value.code === "string" && /^[\w-]{32}$/.test(value.code)
    && Array.isArray(value.sessions) && value.sessions.every((session: unknown) =>
      typeof session === "object" && session !== null && "hash" in session && "expires" in session
      && typeof session.hash === "string" && /^[a-f0-9]{64}$/.test(session.hash)
      && typeof session.expires === "number" && Number.isSafeInteger(session.expires));
}

export class Auth {
  private readonly file: string;
  private state: AuthState;
  private failures = 0;
  private retryAfter = 0;

  constructor(dataDir: string) {
    const dir = path.join(dataDir, "config");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, "auth.json");
    try {
      const state: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!validState(state)) throw new Error("Invalid authentication state");
      this.state = state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.state = { code: secret(), sessions: [] };
      this.save(this.state);
    }
    this.printCode();
  }

  private save(state: AuthState) {
    const temporary = `${this.file}.${randomBytes(8).toString("hex")}.tmp`;
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    renameSync(temporary, this.file);
    this.state = state;
  }

  private printCode() {
    console.log(`Teacup one-time pairing code: ${this.state.code}`);
  }

  pair(code: unknown): { token: string; expires: number } | "invalid" | "limited" {
    const now = Date.now();
    if (now < this.retryAfter) return "limited";
    if (typeof code !== "string" || !/^[\w-]{32}$/.test(code)
      || !timingSafeEqual(Buffer.from(code), Buffer.from(this.state.code))) {
      if (++this.failures >= 10) {
        this.failures = 0;
        this.retryAfter = now + 60_000;
      }
      return "invalid";
    }
    const token = secret();
    const expires = now + sessionLifetime;
    this.save({
      code: secret(),
      sessions: [...this.state.sessions.filter((session) => session.expires > now), { hash: hash(token), expires }],
    });
    this.failures = 0;
    this.printCode();
    return { token, expires };
  }

  session(req: IncomingMessage): Session | undefined {
    const cookies = (req.headers.cookie ?? "").split(";").map((part) => part.trim());
    const tokens = cookies.filter((part) => part.startsWith(`${cookieName}=`));
    if (tokens.length !== 1) return undefined;
    const token = tokens[0].slice(cookieName.length + 1);
    if (!/^[\w-]{32}$/.test(token)) return undefined;
    const digest = hash(token);
    return this.state.sessions.find((session) => session.hash === digest && session.expires > Date.now());
  }

  revoke(session: Session) {
    this.save({ ...this.state, sessions: this.state.sessions.filter((item) => item.hash !== session.hash) });
  }

  cookie(token: string, expires: number, secure: boolean) {
    return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Expires=${new Date(expires).toUTCString()}${secure ? "; Secure" : ""}`;
  }
}
