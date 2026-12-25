import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage } from "node:http";

const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
const cookieName = "teacup_session";
interface Session { hash: string; expires: number }
interface AuthState { code: string; sessions: Session[] }
interface PairRequest {
  id: string;
  pin: string;
  secret: string;
  label: string;
  status: "pending" | "approved";
  created: number;
  expires: number;
}
export interface PendingPairRequest {
  id: string;
  pin: string;
  label: string;
  created: number;
  expires: number;
}

function secret() {
  return randomBytes(24).toString("base64url");
}

function cryptoNumber(maxExclusive: number) {
  const limit = 0x100000000 - (0x100000000 % maxExclusive);
  let value: number;
  do {
    value = randomBytes(4).readUInt32BE(0);
  } while (value >= limit);
  return value % maxExclusive;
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
  private readonly pairRequests = new Map<string, PairRequest>();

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

  createPairRequest(label: unknown): { id: string; pin: string; secret: string; expires: number } {
    const now = Date.now();
    this.cleanPairRequests(now);
    const usedPins = new Set([...this.pairRequests.values()].map((request) => request.pin));
    let pin = "";
    do {
      pin = String(cryptoNumber(100_000)).padStart(5, "0");
    } while (usedPins.has(pin));
    const request: PairRequest = {
      id: secret(),
      pin,
      secret: secret(),
      label: typeof label === "string" ? label.trim().slice(0, 80) || "New device" : "New device",
      status: "pending",
      created: now,
      expires: now + 90_000,
    };
    this.pairRequests.set(request.id, request);
    return { id: request.id, pin: request.pin, secret: request.secret, expires: request.expires };
  }

  pendingPairRequests(): PendingPairRequest[] {
    this.cleanPairRequests(Date.now());
    return [...this.pairRequests.values()]
      .filter((request) => request.status === "pending")
      .sort((left, right) => left.created - right.created)
      .map(({ id, pin, label, created, expires }) => ({ id, pin, label, created, expires }));
  }

  approvePairRequest(id: unknown): "approved" | "invalid" {
    if (typeof id !== "string") return "invalid";
    const request = this.pairRequests.get(id);
    if (!request || request.expires <= Date.now()) {
      if (request) this.pairRequests.delete(id);
      return "invalid";
    }
    if (request.status !== "pending") return "invalid";
    request.status = "approved";
    return "approved";
  }

  rejectPairRequest(id: unknown): "rejected" | "invalid" {
    if (typeof id !== "string" || !this.pairRequests.has(id)) return "invalid";
    this.pairRequests.delete(id);
    return "rejected";
  }

  pairRequestStatus(id: unknown, secretValue: unknown): "pending" | "expired" | "invalid" | { token: string; expires: number } {
    if (typeof id !== "string" || typeof secretValue !== "string") return "invalid";
    const request = this.pairRequests.get(id);
    if (!request) return "expired";
    if (request.expires <= Date.now()) {
      this.pairRequests.delete(id);
      return "expired";
    }
    if (secretValue.length !== request.secret.length
      || !timingSafeEqual(Buffer.from(secretValue), Buffer.from(request.secret))) return "invalid";
    if (request.status === "pending") return "pending";
    this.pairRequests.delete(id);
    const token = secret();
    const expires = Date.now() + sessionLifetime;
    this.save({
      ...this.state,
      sessions: [...this.state.sessions.filter((session) => session.expires > Date.now()), { hash: hash(token), expires }],
    });
    return { token, expires };
  }

  private cleanPairRequests(now: number) {
    for (const [id, request] of this.pairRequests) {
      if (request.expires <= now) this.pairRequests.delete(id);
    }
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
