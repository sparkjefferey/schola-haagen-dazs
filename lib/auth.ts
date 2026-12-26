import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { db, toSafeUser, userMapper, type SafeUser } from "./db";

const SESSION_COOKIE = "schola_session";
const SESSION_DAYS = 7;
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
/** 同一 (IP, 用户名) 连续失败达到此数后，后续尝试必须先答对验证码（真人校验）。 */
export const CAPTCHA_FAILS = 3;

// ---------------- 口令 ----------------

/** 可信客户端 IP（middleware 已注入 x-client-ip，直连不可伪造）。 */
export async function clientIp(): Promise<string> {
  const h = await headers();
  return (
    h.get("x-client-ip") ||
    h.get("x-forwarded-for")?.split(",").pop()?.trim() ||
    h.get("x-real-ip") ||
    "local"
  );
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

// ---------------- 登录限流 ----------------

export function isLocked(ip: string, username: string): boolean {
  const row = db
    .prepare("SELECT count, window_end FROM login_attempts WHERE ip = ? AND username = ?")
    .get(ip, username) as { count: number; window_end: string } | undefined;
  if (!row) return false;
  if (row.window_end < new Date().toISOString()) {
    db.prepare("DELETE FROM login_attempts WHERE ip = ? AND username = ?").run(ip, username);
    return false;
  }
  return row.count >= MAX_FAILS;
}

/** 验证码门槛：同一 (IP, 用户名) 失败达 CAPTCHA_FAILS 次后，继续尝试须先答对算式。 */
export function captchaRequired(ip: string, username: string): boolean {
  const row = db
    .prepare("SELECT count, window_end FROM login_attempts WHERE ip = ? AND username = ?")
    .get(ip, username) as { count: number; window_end: string } | undefined;
  if (!row) return false;
  if (row.window_end < new Date().toISOString()) return false;
  return row.count >= CAPTCHA_FAILS;
}

export function recordFailedAttempt(ip: string, username: string): number {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + LOCK_MINUTES * 60_000).toISOString();
  db.prepare(
    `INSERT INTO login_attempts (ip, username, count, window_end) VALUES (?, ?, 1, ?)
     ON CONFLICT(ip, username) DO UPDATE SET count = count + 1, window_end = ?`,
  ).run(ip, username, windowEnd, windowEnd);
  const row = db
    .prepare("SELECT count FROM login_attempts WHERE ip = ? AND username = ?")
    .get(ip, username) as { count: number };
  return row.count;
}

export function clearFailedAttempts(ip: string, username: string) {
  db.prepare("DELETE FROM login_attempts WHERE ip = ? AND username = ?").run(ip, username);
}

// ---------------- 会话 ----------------

function expireAt(days: number): string {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
}

/** 会话小票在库中只存 SHA-256 摘要：库文件或备份泄漏时不直接等同于有效会话。 */
export function sessionTokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function createSession(userId: number): string {
  const token = randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions (user_id, token, expires_at) VALUES (?, ?, ?)").run(
    userId,
    sessionTokenDigest(token),
    expireAt(SESSION_DAYS),
  );
  return token;
}

export function destroySession(token: string) {
  db.prepare("DELETE FROM sessions WHERE token = ? OR token = ?").run(
    sessionTokenDigest(token),
    token,
  );
}

/** 吊销某成员的全部会话（封禁/除籍时调用） */
export function destroyAllSessions(userId: number) {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

const lookupUserSql = "SELECT * FROM users WHERE id = ?";

function lookupUser(id: number): SafeUser | null {
  const row = db.prepare(lookupUserSql).get(id);
  return row ? userMapper(row) : null;
}

export async function getSessionUser(): Promise<SafeUser | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const now = new Date().toISOString();
  const digest = sessionTokenDigest(token);
  let session = db
    .prepare("SELECT user_id FROM sessions WHERE token = ? AND expires_at > ?")
    .get(digest, now) as { user_id: number } | undefined;
  if (!session) {
    // 懒迁移：升级前按明文存的旧小票，命中后顺手转为摘要（幂等、无需停机）
    session = db
      .prepare("SELECT user_id FROM sessions WHERE token = ? AND expires_at > ?")
      .get(token, now) as { user_id: number } | undefined;
    if (session) {
      try {
        db.prepare("UPDATE sessions SET token = ? WHERE token = ?").run(digest, token);
      } catch {
        // 并发请求已迁移同一旧小票时忽略冲突
      }
    }
  }
  if (!session) return null;
  return lookupUser(session.user_id);
}

/** 状态拦截：封禁/除籍者一律视为未登录，并清除其会话。 */
export async function requireUser(): Promise<SafeUser> {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (user.status !== "active") {
    destroySessionByCookie();
    redirect(`/banned?u=${encodeURIComponent(user.username)}`);
  }
  return user;
}

export async function requireAdmin(): Promise<SafeUser> {
  const user = await requireUser();
  if (user.role !== "admin") redirect("/");
  return user;
}

async function destroySessionByCookie() {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (token) destroySession(token);
}

export async function setSessionCookie(token: string) {
  const store = await cookies();
  // 只在真正通过 HTTPS 访问时才给会话 cookie 打 Secure 标记。
  // 直接走明文 HTTP（如 http://IP:3000 尚未配 HTTPS 时）不能打 Secure，
  // 否则浏览器会拒绝发送该会话 cookie，导致"登录成功却马上被踢回登录页"。
  const h = await headers();
  const isHttps = h.get("x-forwarded-proto") === "https";
  store.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: SESSION_DAYS * 24 * 3600,
  });
}

export async function clearSessionCookie() {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
}