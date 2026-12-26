"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db, DISCIPLINES, FORUM_CATEGORIES, nextManuscriptCode, findUsernameClaim } from "@/lib/db";
import {
  hashPassword,
  verifyPassword,
  sessionTokenDigest,
  createSession,
  destroySession,
  setSessionCookie,
  clearSessionCookie,
  getSessionUser,
  destroyAllSessions,
  isLocked,
  captchaRequired,
  CAPTCHA_FAILS,
  clientIp,
  recordFailedAttempt,
  clearFailedAttempts,
} from "@/lib/auth";
import { logAudit, consumeInvite, createInviteCode, safeEnvInvite } from "@/lib/governance";
import { CONTENT_KEYS } from "@/lib/content";
import { sendSystemMessage } from "@/lib/messages";
import { notifyThreadReply, notifyPaperTip } from "@/lib/notifications";
import { aiConfigured, parseSummon, resolvePaper, consumeAiQuota } from "@/lib/ai";
import { notifyWeakPassword } from "@/lib/email";
import { passwordStrength } from "@/lib/password-strength";
import { isMutuallyCertified, pmQuotaUsed, pmDailyLimit } from "@/lib/certification";
import { consumeFixedWindow, resetFixedWindow, peekFixedWindow, rateLimitFingerprint } from "@/lib/rate-limit";
import { verifyCaptcha } from "@/lib/captcha";
import {
  AttachmentError,
  countAttachments,
  getAttachment,
  inspectUploadBatch,
  isRealUpload,
  listPaperAttachmentStoredNames,
  listUserAttachmentStoredNames,
  removeAttachmentRow,
  storeInspected,
  storeUpload,
  unlinkStoredFiles,
  type InspectedUpload,
} from "@/lib/attachments";
import { USERNAME_RE } from "@/lib/username";
import { claimDaily, tipPaper, coinBalance, type CoinResult } from "@/lib/coins";

/** Location 头不能含非 ASCII 字符：用户名/查询值可能是中文，redirect 前必须百分号编码，
 *  个人页 safeDecodeSegment 会解码（含手机 WebView 双重编码场景）。 */
const enc = (s: string) => encodeURIComponent(s);

/**
 * 名册页的缓存失效。用户名可能是中文，**必须先编码**再交给 revalidatePath：
 * Next 会把路径当作缓存标签（`_N_T_/users/<名>`）写进内部转发请求的
 * `x-next-revalidated-tags` 头，而 fetch 的头值只收 ByteString，原始中文会让它
 * 直接抛错 → 整个表单动作返回 500。
 *
 * 症状有迷惑性：客户端仍会照 `x-action-redirect` 跳转，动作的写库也确实生效，
 * 只是退化成整页刷新，页面上看不出异常——只有服务端日志和网络面板里才有那记 500。
 */
function revalidateUser(username: string) {
  revalidatePath(`/users/${enc(username)}`);
}

/** 只放行站内绝对路径：协议相对（`//evil.com`）、反斜杠变体、含换行的一律退回默认页，
 *  杜绝把 redirect 目标交给请求方指定后变成开放重定向。 */
function safeBackPath(raw: unknown, fallback: string): string {
  const s = String(raw ?? "").trim();
  if (!s.startsWith("/") || s.startsWith("//") || s.includes("\\") || /[\r\n\t]/.test(s)) {
    return fallback;
  }
  return s;
}

/** 在路径上追加查询提示参数，保留其原有 query。 */
function withQuery(path: string, params: Record<string, string>): string {
  const qs = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  return `${path}${path.includes("?") ? "&" : "?"}${qs}`;
}

/** 办完事回来源页（讯息页检索结果/申请栏传回），没传来源就按老路径回名册页。 */
function backWith(dest: string, fallbackPath: string, key: "e" | "ok", value: string): never {
  redirect(withQuery(dest || fallbackPath, { [key]: value }));
}

function fail(message: string): never {
  throw new Error(message);
}

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

// 登录限流参数（与 lib/auth.ts 的单 IP 桶互补）：
// - 设备桶：同一真实 IP 累计错误 10 次 → 锁该设备 15 分钟（锁"设备"不锁"账号"）；
// - 用户名全局桶：全站同一用户名累计 15 次失败 → 每次尝试递增等待而非锁死账号。
const LOGIN_WINDOW_MS = 15 * 60_000;
const IP_DEVICE_FAILS = 10;
const USER_GLOBAL_FAILS = 15;
/** 时序抹平：查无此人时也对哑哈希跑一遍 scrypt，使两种登录失败耗时一致，防止枚举用户名。 */
const DUMMY_PASSWORD_HASH = hashPassword("schola-timing-equalizer");

function accountAgeMs(createdAt: string): number {
  const normalized = createdAt.endsWith("Z") ? createdAt : `${createdAt}Z`;
  const joinedAt = new Date(normalized).getTime();
  return Number.isFinite(joinedAt) ? Math.max(0, Date.now() - joinedAt) : 0;
}

function isNewAccount(user: { created_at: string }): boolean {
  return accountAgeMs(user.created_at) < DAY_MS;
}

function limitAccountAction(key: string, limit: number, windowMs: number): boolean {
  return consumeFixedWindow(key, limit, windowMs).limited;
}

export async function requireLogin() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (user.status !== "active") redirect("/login");
  return user;
}

export async function requireAdmin() {
  const user = await requireLogin();
  if (user.role !== "admin") redirect("/");
  return user;
}

// ==================== 注册 / 登录 ====================

export async function registerUser(formData: FormData) {
  const username = String(formData.get("username") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const displayName = String(formData.get("display_name") ?? "").trim().slice(0, 24) || username;
  const motto = String(formData.get("motto") ?? "").trim().slice(0, 80);
  const email = String(formData.get("email") ?? "").trim().toLowerCase().slice(0, 120);
  const role = String(formData.get("role") ?? "scholar") as "admin" | "scholar";
  const invite = String(formData.get("invite") ?? "").trim();
  const captchaId = String(formData.get("captcha_id") ?? "").trim();
  const captchaAnswer = String(formData.get("captcha_answer") ?? "").trim();
  const roleTab = role === "admin" ? "&tab=admin" : "";

  if (!USERNAME_RE.test(username)) redirect(`/register?e=user${roleTab}`);
  // 口令首尾禁止空格（含全角空格等所有首尾空白）：避免"复制粘贴带空格"导致日后登录对不上
  if (password !== password.trim()) redirect(`/register?e=passspace${roleTab}`);
  if (password.length < 8 || password.length > 256 || /^\d+$/.test(password)) {
    redirect(`/register?e=pass${roleTab}`);
  }
  // 邮箱：格式粗校验（不收邮件时不强求，但填了就必须是合法格式）；用于接收口令安全提醒等系统邮件。
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) redirect(`/register?e=email${roleTab}`);
  if (role !== "admin" && role !== "scholar") redirect("/register?e=user");

  // 蜜罐（呆脚本过滤器）：人类看不见的隐藏字段被填了 = 机器在操作，
  // 走"验证码错误"流程即可（真人永不触发，触发者也不被记仇/封禁）。
  if (String(formData.get("website") ?? "").trim() !== "") {
    redirect(`/register?e=captcha${roleTab}`);
  }

  // 验证码（真人校验）：注册页每次渲染出一道算式，机器人无法预取囤积。
  if (!verifyCaptcha(captchaId, "register", captchaAnswer)) {
    redirect(`/register?e=captcha${roleTab}`);
  }

  // 防恶意批量注册：全局兜底（挡多IP僵尸网络）+ 单IP（挡单点猛刷）。
  // SQLite 持久化（重启不清零）；小众学术站正常注册极少，
  // 每 10 分钟全局 8 个、单 IP 3 个足够，不会误伤真人。
  const ip = await clientIp();
  if (limitAccountAction("reg:global", 8, 600_000)) redirect(`/register?e=regrate${roleTab}`);
  if (limitAccountAction(`reg:${rateLimitFingerprint(ip)}`, 3, 600_000)) {
    redirect(`/register?e=regrate${roleTab}`);
  }

  // 同名检测包含曾用名：旧名永久归原账号，避免他人重新注册后冒名或截断旧链接。
  if (findUsernameClaim(username)) redirect(`/register?e=taken${roleTab}`);

  if (role === "admin") {
    const valid =
      consumeInvite(invite, "admin") ||
      safeEnvInvite(invite, process.env.ADMIN_INVITE);
    if (!valid) redirect(`/register?e=invite${roleTab}`);
    logAudit(null, "admin.register", username, "凭邀请函注册管理者");
  }

  // INSERT OR IGNORE：并发抢注同一名的竞态由数据库唯一索引兜底
  // （changes = 0 即撞名被拒），避免两个同时请求都通过预检后一方报 500。
  const info = db
    .prepare(
      "INSERT OR IGNORE INTO users (username, display_name, password_hash, role, motto, email, root) VALUES (?, ?, ?, ?, ?, ?, 0)",
    )
    .run(username, displayName, hashPassword(password), role, motto, email);
  if (info.changes === 0) redirect(`/register?e=taken${roleTab}`);

  if (role === "scholar") {
    logAudit(info.lastInsertRowid as number, "user.register", username, "公开入学");
  }

  sendSystemMessage(
    info.lastInsertRowid as number,
    "欢迎入学 Schola Häagen-Dazs！此间为学派同侪论学、刊文、互证之所。若有疑义或建言，可赴『讯息』向管理者陈情。",
  );

  // 弱口令提醒：注册时即设了弱口令的用户，双通道（站内消息 + 真邮件）提示其加强。
  const newId = info.lastInsertRowid as number;
  if (passwordStrength(password).level === "weak") {
    await notifyWeakPassword({ userId: newId, email, username });
  }

  redirect(`/login?registered=${encodeURIComponent(username)}`);
}

export async function loginAction(formData: FormData) {
  const username = String(formData.get("username") ?? "").trim().slice(0, 20);
  const password = String(formData.get("password") ?? "").slice(0, 256);
  const captchaId = String(formData.get("captcha_id") ?? "").trim();
  const captchaAnswer = String(formData.get("captcha_answer") ?? "").trim();
  const ip = await clientIp();
  const ipKey = `login:ip:${rateLimitFingerprint(ip)}`;

  // 设备锁（锁"设备"而非"账号"）：同一设备（真实 IP，不可伪造）累计错误 10 次 →
  // 锁该设备 15 分钟。不影响他人、不锁他人账号；换设备即可正常登录。
  if (peekFixedWindow(ipKey).count >= IP_DEVICE_FAILS) {
    redirect("/login?e=locked");
  }

  // 验证码（真人校验）：同一 (IP, 用户名) 失败达 3 次后，继续尝试必须答对算式。
  // 只拦"正在狂试的那一方"——受害者的设备没有失败记录，从不受此门影响。
  if (captchaRequired(ip, username)) {
    const ok = verifyCaptcha(captchaId, username, captchaAnswer);
    if (!ok) redirect(`/login?e=captcha&u=${encodeURIComponent(username)}`);
  }

  if (isLocked(ip, username)) {
    redirect("/login?e=locked");
  }

  // 用户名全局桶（V1 纵深，防多设备/换 IP 分布式爆破）：全站同一用户名累计 15 次
  // 失败后不再"锁死账号"（否则任何人可拿他人用户名错试 15 次将其锁 15 分钟），
  // 改为每次尝试递增等待 30s/1m/2m/4m/1m（封顶 60s）——正常用户永远能登录，
  // 攻击者爆破速度上限约 60 次/小时；成功登录即清零。
  const userBucket = peekFixedWindow(`login:user:${username}`);
  if (userBucket.count >= USER_GLOBAL_FAILS) {
    const waitMs = Math.min(30_000 * 2 ** (userBucket.count - USER_GLOBAL_FAILS), 60_000);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as any;
  if (!row) verifyPassword(password, DUMMY_PASSWORD_HASH);
  if (!row || !verifyPassword(password, row.password_hash)) {
    consumeFixedWindow(ipKey, IP_DEVICE_FAILS, LOGIN_WINDOW_MS);
    consumeFixedWindow(`login:user:${username}`, USER_GLOBAL_FAILS, LOGIN_WINDOW_MS);
    const fails = recordFailedAttempt(ip, username);
    redirect(
      fails >= CAPTCHA_FAILS
        ? `/login?e=captcha&u=${encodeURIComponent(username)}`
        : "/login?e=bad",
    );
  }
  resetFixedWindow(ipKey);
  resetFixedWindow(`login:user:${username}`);
  clearFailedAttempts(ip, username);

  if (row.status !== "active") {
    redirect("/login?e=banned");
  }

  const token = createSession(row.id);
  await setSessionCookie(token);
  logAudit(row.id, "user.login", username, "登学");
  redirect(row.role === "admin" ? "/admin" : "/");
}

export async function logoutAction() {
  const user = await getSessionUser();
  if (user) {
    const store = (await import("next/headers")).cookies;
    const token = (await store()).get("schola_session")?.value;
    if (token) destroySession(token);
    logAudit(user.id, "user.logout", user.username, "退学");
  }
  await clearSessionCookie();
  redirect("/");
}

// ==================== 论坛 ====================

export async function createThreadAction(formData: FormData) {
  const user = await requireLogin();
  const title = String(formData.get("title") ?? "").trim();
  const content = String(formData.get("content") ?? "").trim();
  const category = String(formData.get("category") ?? "学术交流");

  if (title.length < 4 || title.length > 80) redirect("/forum?e=title");
  if (content.length < 10 || content.length > 20_000) redirect("/forum?e=body");
  if (!FORUM_CATEGORIES.includes(category as any)) redirect("/forum?e=body");
  // 仅按账号限流，写入 SQLite；重启或重新部署不会清空计数。
  const threadLimit = isNewAccount(user) ? 2 : 10;
  if (limitAccountAction(`thread:${user.id}`, threadLimit, HOUR_MS)) redirect("/forum?e=rate");

  const info = db
    .prepare("INSERT INTO threads (author_id, title, content, category) VALUES (?, ?, ?, ?)")
    .run(user.id, title, content, category);
  revalidatePath("/forum");
  redirect(`/forum/thread/${info.lastInsertRowid}`);
}

export async function replyAction(formData: FormData) {
  const user = await requireLogin();
  const threadId = Number(formData.get("thread_id"));
  const content = String(formData.get("content") ?? "").trim();
  if (!Number.isInteger(threadId)) redirect("/forum");
  if (content.length < 2 || content.length > 10_000) redirect(`/forum/thread/${threadId}?e=short`);
  const replyLimit = isNewAccount(user) ? 8 : 30;
  if (limitAccountAction(`reply:${user.id}`, replyLimit, HOUR_MS)) {
    redirect(`/forum/thread/${threadId}?e=rate`);
  }

  const info = db
    .prepare("INSERT INTO replies (thread_id, author_id, content) VALUES (?, ?, ?)")
    .run(threadId, user.id, content);

  // 提醒论题作者（自己回自己的帖子不打扰）：同一帖未读期间合并为一条。
  const owner = db.prepare("SELECT author_id FROM threads WHERE id = ?").get(threadId) as
    | { author_id: number }
    | undefined;
  if (owner && owner.author_id !== user.id) {
    notifyThreadReply({
      threadId,
      ownerId: owner.author_id,
      actorId: user.id,
      actorName: user.display_name,
      replyId: Number(info.lastInsertRowid),
      content,
    });
  }

  // 召唤学正（AI）：回复里写 @学正，即请他点评所引论著、或就本帖作答；
  // 同一帖再召唤一次就是追问——帖子本身就是上下文，不必另做聊天界面。
  // 真正的模型调用不在这里做（一次要 20–40 秒，会顶到 Cloudflare 隧道上限），
  // 只落一条 pending 的任务，由帖子页的客户端小件触发 /api/ai/run 领取执行。
  const summon = parseSummon(content);
  if (summon.asked) {
    // 召唤文本里点名了论著：找不到、或是他人未刊之稿，当场回话（不占额度、不落任务）
    const named = resolvePaper(user.id, summon.question);
    if (named && !named.ok) redirect(`/forum/thread/${threadId}?e=${named.code}`);
    const paperId = named?.ok ? named.paper.id : paperHintFromThread(threadId, user.id);
    if (!summon.question && !paperId) redirect(`/forum/thread/${threadId}?e=ai_ask`);

    const quota = consumeAiQuota(user);
    if (!quota.ok) {
      logAudit(
        user.id,
        "security.ai_blocked",
        `thread#${threadId}`,
        quota.code === "ai_global" ? "全站额度已尽" : "个人额度已尽",
      );
      redirect(`/forum/thread/${threadId}?e=${quota.code}`);
    }
    // 记下是哪条回复召唤的（留痕）：审计里只写编号与长度，不抄用户原文
    const sourceReplyId = Number(info.lastInsertRowid);
    db.prepare(
      `INSERT INTO ai_calls (thread_id, source_reply_id, requester_id, paper_id, question)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(threadId, sourceReplyId, user.id, paperId, summon.question.slice(0, 2000));
    logAudit(
      user.id,
      "ai.summon",
      `thread#${threadId}`,
      `应 reply#${sourceReplyId} 之请 · ${paperId ? `论著#${paperId}` : "无引文"} · 问题 ${summon.question.length} 字`,
    );
  }

  revalidatePath(`/forum/thread/${threadId}`);
  redirect(`/forum/thread/${threadId}`);
}

/**
 * 从召唤文本之外找论著引用（主帖与最近三条回复）。
 * 这一路**只当作线索**：找不到、或是别人未刊的稿子，都算「没有引用」而不是出错——
 * 免得帖子里恰好挂过一篇未刊稿，就把后来人一句不相干的讲解请求也一并挡掉。
 */
function paperHintFromThread(threadId: number, requesterId: number): number | null {
  const t = db.prepare("SELECT title, content FROM threads WHERE id = ?").get(threadId) as
    | { title: string; content: string }
    | undefined;
  if (!t) return null;
  const recent = db
    .prepare("SELECT content FROM replies WHERE thread_id = ? ORDER BY id DESC LIMIT 3")
    .all(threadId) as { content: string }[];
  const resolved = resolvePaper(requesterId, [t.title, t.content, ...recent.map((r) => r.content)].join("\n"));
  return resolved?.ok ? resolved.paper.id : null;
}

export async function deleteThreadAction(threadId: number) {
  const user = await requireLogin();
  if (!Number.isInteger(threadId) || threadId <= 0) fail("论题编号无效");
  const thread = db.prepare("SELECT author_id FROM threads WHERE id = ?").get(threadId) as
    | { author_id: number }
    | undefined;
  if (!thread) fail("论题不存在");
  if (user.role !== "admin" && user.id !== thread.author_id) fail("无权删除");
  db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
  logAudit(user.id, "thread.delete", `thread#${threadId}`, "删除论题");
  revalidatePath("/forum");
  redirect("/forum");
}

export async function deleteReplyAction(replyId: number) {
  const user = await requireLogin();
  if (!Number.isInteger(replyId) || replyId <= 0) fail("回复编号无效");
  const row = db.prepare("SELECT thread_id, author_id FROM replies WHERE id = ?").get(replyId) as
    | { thread_id: number; author_id: number }
    | undefined;
  if (!row) fail("回复不存在");
  if (user.role !== "admin" && user.id !== row.author_id) fail("无权删除");
  db.prepare("DELETE FROM replies WHERE id = ?").run(replyId);
  logAudit(user.id, "reply.delete", `reply#${replyId}`, "删除辩答");
  revalidatePath(`/forum/thread/${row.thread_id}`);
}

/**
 * 重试一次失败的学正点评。
 * 只把任务打回 pending，真正的模型调用仍由帖子页的小件去领 —— 表单动作里不做慢活。
 * 重试算一次新的额度（失败时已退过一次），额度不够就照实回话。
 */
export async function retryAiCallAction(callId: number) {
  const user = await requireLogin();
  if (!Number.isInteger(callId) || callId <= 0) fail("任务编号无效");
  const call = db.prepare("SELECT id, thread_id, requester_id, status FROM ai_calls WHERE id = ?").get(callId) as
    | { id: number; thread_id: number; requester_id: number; status: string }
    | undefined;
  if (!call) fail("任务不存在");
  if (user.role !== "admin" && user.id !== call.requester_id) fail("无权重试");
  // 只有失败态可重试：还在跑的、已完成的，点了也只是回原地
  if (call.status !== "failed") redirect(`/forum/thread/${call.thread_id}`);

  const quota = consumeAiQuota(user);
  if (!quota.ok) {
    logAudit(user.id, "security.ai_blocked", `call#${callId}`, quota.code === "ai_global" ? "全站额度已尽" : "个人额度已尽");
    redirect(`/forum/thread/${call.thread_id}?e=${quota.code}`);
  }
  db.prepare("UPDATE ai_calls SET status='pending', error='', updated_at=datetime('now') WHERE id=?").run(callId);
  logAudit(user.id, "ai.retry", `call#${callId}`, "");
  revalidatePath(`/forum/thread/${call.thread_id}`);
  redirect(`/forum/thread/${call.thread_id}`);
}

// ==================== 论文 / 掌门认证（专业期刊流水线） ====================

const configuredCoolDownHours = Number(process.env.COOL_DOWN_HOURS ?? "24");
const COOL_DOWN_HOURS = Number.isFinite(configuredCoolDownHours)
  ? Math.max(0, configuredCoolDownHours)
  : 24;

interface RawAuthor {
  display_name: string;
  affiliation?: string;
  email?: string;
  orcid?: string;
  is_corresponding?: boolean;
}

function parseAuthors(json: string, fallback: RawAuthor): RawAuthor[] {
  let arr: any[] = [];
  try {
    arr = JSON.parse(json);
  } catch {
    arr = [];
  }
  if (!Array.isArray(arr)) arr = [];
  const clean = arr
    .slice(0, 50)
    .map((a) => ({
      display_name: String(a?.display_name ?? "").trim().slice(0, 60),
      affiliation: String(a?.affiliation ?? "").trim().slice(0, 160),
      email: String(a?.email ?? "").trim().slice(0, 120),
      orcid: String(a?.orcid ?? "").trim().slice(0, 40),
      is_corresponding: a?.is_corresponding === true,
    }))
    .filter((a) => a.display_name.length > 0);
  if (clean.length === 0)
    clean.push({
      display_name: fallback.display_name,
      affiliation: fallback.affiliation ?? "",
      email: "",
      orcid: "",
      is_corresponding: true,
    });
  // 至少保证有一位通信作者
  if (!clean.some((a) => a.is_corresponding)) clean[0].is_corresponding = true;
  return clean;
}

function recordEvent(paperId: number, from: string | null, to: string | null, note: string, actorId: number | null) {
  db.prepare(
    "INSERT INTO review_events (paper_id, from_status, to_status, note, actor_id) VALUES (?, ?, ?, ?, ?)",
  ).run(paperId, from, to, note || "", actorId);
}

export async function createPaperAction(formData: FormData) {
  const user = await requireLogin();
  const title = String(formData.get("title") ?? "").trim();
  const short_title = String(formData.get("short_title") ?? "").trim().slice(0, 80);
  const discipline = String(formData.get("discipline") ?? "乳脂哲学");
  const abstract = String(formData.get("abstract") ?? "").trim();
  const keywords = String(formData.get("keywords") ?? "").trim().slice(0, 200);
  const content = String(formData.get("content") ?? "").trim();
  const funding = String(formData.get("funding") ?? "").trim().slice(0, 600);
  const cover_letter = String(formData.get("cover_letter") ?? "").trim().slice(0, 1000);
  const authorsJson = String(formData.get("authors_json") ?? "[]");
  // 是否随稿（此处只判有无，魔数/配额等真校验仍在下方 inspectUploadBatch）。
  // 须在判「正文是否为空」之前拿到：正文与手稿文件是同一件东西的两种载体，至少其一即可。
  const picked = formData.getAll("files").filter(isRealUpload);

  if (title.length < 4 || title.length > 120) redirect("/papers/new?e=title");
  if (!DISCIPLINES.includes(discipline as any)) redirect("/papers/new?e=title");
  if (abstract.length > 600) redirect("/papers/new?e=abstract");
  if (content.length > 200_000) redirect("/papers/new?e=body");
  if (content.length > 0 && content.length < 30) redirect("/papers/new?e=body");
  // 正文可留空，前提是有手稿文件兜底；两者俱无则整稿打回。
  // 注意：正文为空但选了文件时不可就此放行——文件合不合格由下方 inspectUploadBatch 说了算，
  // 不合格照报附件错误（投稿人本意是拿附件顶正文，报附件问题才对得上）。
  if (content.length === 0 && picked.length === 0) redirect("/papers/new?e=nobody");

  const joined = new Date(user.created_at.endsWith("Z") ? user.created_at : user.created_at + "Z").getTime();
  if (Date.now() - joined < COOL_DOWN_HOURS * 3600_000 && !user.endorsed) {
    redirect("/papers/new?e=cooldown");
  }
  if (limitAccountAction(`paper:${user.id}`, 5, HOUR_MS)) redirect("/papers/new?e=rate");

  // 随稿附件：先全面校验（扩展名白名单 + 魔数 + 配额），不合格者整单打回，
  // 不产生半截稿件。文件本体待论文行落库后写入，写盘失败则回滚稿件。
  let inspected: InspectedUpload[] = [];
  if (picked.length > 0) {
    try {
      inspected = await inspectUploadBatch(picked);
    } catch (e) {
      if (e instanceof AttachmentError) redirect(`/papers/new?e=${e.code}`);
      throw e;
    }
  }

  // 认证学者免分诊，投稿即直送审；余者进「已收稿」待掌门分诊
  const status = user.endorsed ? "in_review" : "submitted";
  const year = new Date().getFullYear();
  const code = nextManuscriptCode(year);
  const authors = parseAuthors(authorsJson, { display_name: user.display_name });

  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO papers
          (author_id, title, discipline, abstract, content, status, manuscript_code,
           short_title, keywords, funding, cover_letter, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
      )
      .run(user.id, title, discipline, abstract, content, status, code, short_title, keywords, funding, cover_letter);
    const id = Number(info.lastInsertRowid);
    const ins = db.prepare(
      "INSERT INTO paper_authors (paper_id, display_name, affiliation, email, orcid, is_corresponding, author_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    authors.forEach((a, i) => ins.run(id, a.display_name, a.affiliation, a.email, a.orcid, a.is_corresponding ? 1 : 0, i));
    recordEvent(
      id,
      null,
      status,
      user.endorsed ? "认证学者投稿，免分诊直送审" : "文稿收讫，待掌门分诊",
      user.id,
    );
    return id;
  });
  const id = tx();

  // 落盘随稿附件；任一件失败即回滚整稿（删稿级联清附件行，再回收已写文件）
  if (inspected.length > 0) {
    const written: { id: number; stored_name: string }[] = [];
    try {
      for (const ins of inspected) {
        const att = await storeInspected(id, user.id, ins);
        written.push({ id: att.id, stored_name: att.stored_name });
      }
    } catch (e) {
      for (const w of written) {
        try {
          removeAttachmentRow(w);
        } catch {
          /* 回收尽力而为 */
        }
      }
      db.prepare("DELETE FROM papers WHERE id = ?").run(id);
      if (e instanceof AttachmentError) redirect(`/papers/new?e=${e.code}`);
      throw e;
    }
  }

  logAudit(
    user.id,
    "paper.submit",
    `paper#${id}`,
    `${title}（${code} · ${status === "in_review" ? "直送审" : "已收稿"}）`,
  );
  if (inspected.length > 0) {
    logAudit(
      user.id,
      "paper.attachment.upload",
      `paper#${id}`,
      `随稿上传：${inspected.map((i) => i.file_name).join("、")}`,
    );
  }
  revalidatePath("/papers");
  revalidatePath("/ranking");
  revalidateUser(user.username);
  redirect(`/papers/${id}`);
}

export async function editPaperAction(paperId: number, formData: FormData) {
  const user = await requireLogin();
  const paper = db.prepare("SELECT author_id, status FROM papers WHERE id = ?").get(paperId) as any;
  if (!paper || paper.author_id !== user.id) fail("这不是你的文稿");
  if (!["submitted", "revision"].includes(paper.status)) fail("此稿已进入审稿流程，不可再改");

  const title = String(formData.get("title") ?? "").trim();
  const short_title = String(formData.get("short_title") ?? "").trim().slice(0, 80);
  const discipline = String(formData.get("discipline") ?? "乳脂哲学");
  const abstract = String(formData.get("abstract") ?? "").trim();
  const keywords = String(formData.get("keywords") ?? "").trim().slice(0, 200);
  const content = String(formData.get("content") ?? "").trim();
  const funding = String(formData.get("funding") ?? "").trim().slice(0, 600);
  const cover_letter = String(formData.get("cover_letter") ?? "").trim().slice(0, 1000);
  const authorsJson = String(formData.get("authors_json") ?? "[]");

  if (title.length < 4 || title.length > 120) fail("论著标题须在 4–120 字之间。");
  if (!DISCIPLINES.includes(discipline as any)) fail("学科门类无效。");
  if (abstract.length > 600) fail("提要过长（限 600 字）。");
  if (content.length > 200_000) fail("正文过长（限 200000 字）。");
  if (content.length > 0 && content.length < 30) fail("正文须在 30–200000 字之间。");
  // 与投稿同一条规矩：正文与手稿文件至少其一。附件在文稿页「著者案头」增删，此处只看本稿现有附件。
  if (content.length === 0 && countAttachments(paperId) === 0) {
    fail("正文与手稿文件至少其一：请填写正文；或先回文稿页「著者案头」上传手稿文件，此处正文便可留空。");
  }

  const authors = parseAuthors(authorsJson, { display_name: user.display_name });
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE papers SET title=?, discipline=?, abstract=?, content=?, short_title=?,
        keywords=?, funding=?, cover_letter=?, updated_at=datetime('now') WHERE id=?`,
    ).run(title, discipline, abstract, content, short_title, keywords, funding, cover_letter, paperId);
    db.prepare("DELETE FROM paper_authors WHERE paper_id = ?").run(paperId);
    const ins = db.prepare(
      "INSERT INTO paper_authors (paper_id, display_name, affiliation, email, orcid, is_corresponding, author_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    authors.forEach((a, i) => ins.run(paperId, a.display_name, a.affiliation, a.email, a.orcid, a.is_corresponding ? 1 : 0, i));
  });
  tx();
  logAudit(user.id, "paper.edit", `paper#${paperId}`, "作者修订文稿");
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/papers");
  redirect(`/papers/${paperId}`);
}

export async function submitRevisionAction(paperId: number) {
  const user = await requireLogin();
  const paper = db.prepare("SELECT author_id, status FROM papers WHERE id = ?").get(paperId) as any;
  if (!paper || paper.author_id !== user.id) fail("这不是你的文稿");
  if (paper.status !== "revision") fail("此稿不在退修状态");
  db.prepare("UPDATE papers SET status = 'in_review', updated_at = datetime('now') WHERE id = ?").run(paperId);
  recordEvent(paperId, "revision", "in_review", "作者提交修改稿，重回送审", user.id);
  logAudit(user.id, "paper.revision.submit", `paper#${paperId}`, "提交修改稿");
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/papers");
  redirect(`/papers/${paperId}`);
}

export async function deletePaperAction(paperId: number) {
  const user = await requireLogin();
  if (!Number.isInteger(paperId) || paperId <= 0) fail("论文编号无效");
  const row = db.prepare("SELECT author_id, status FROM papers WHERE id = ?").get(paperId) as
    | { author_id: number; status: string }
    | undefined;
  if (!row) fail("论文不存在");
  if (user.role !== "admin" && user.id !== row.author_id) fail("无权撤稿");
  if (row.status !== "published") fail("未刊文稿不须撤取，可在个人名册中处置");
  // 先取存储名、删库行（级联清附件行）、成功后再回收文件：中途失败两侧俱全、可重试
  const storedNames = listPaperAttachmentStoredNames(paperId);
  db.prepare("DELETE FROM papers WHERE id = ?").run(paperId);
  unlinkStoredFiles(storedNames);
  logAudit(user.id, "paper.delete", `paper#${paperId}`, "撤稿");
  revalidatePath("/papers");
  revalidatePath("/ranking");
}

export async function discardPaperAction(paperId: number) {
  const user = await requireLogin();
  const row = db.prepare("SELECT author_id, status FROM papers WHERE id = ?").get(paperId) as any;
  if (!row || row.author_id !== user.id) throw new Error("无权处置");
  if (!["submitted", "revision", "rejected"].includes(row.status)) fail("此稿已在刊印流程中，不可弃");
  const storedNames = listPaperAttachmentStoredNames(paperId);
  db.prepare("DELETE FROM papers WHERE id = ?").run(paperId);
  unlinkStoredFiles(storedNames);
  logAudit(user.id, "paper.discard", `paper#${paperId}`, "作者弃稿");
  revalidateUser(user.username);
}

export async function resubmitPaperAction(paperId: number) {
  const user = await requireLogin();
  const paper = db.prepare("SELECT author_id, status FROM papers WHERE id = ?").get(paperId) as any;
  if (!paper || paper.author_id !== user.id) fail("这不是你的文稿");
  if (paper.status !== "rejected") fail("此稿不在驳回状态");
  db.prepare("UPDATE papers SET status = 'submitted', reject_reason = '', updated_at = datetime('now') WHERE id = ?").run(paperId);
  recordEvent(paperId, "rejected", "submitted", "作者改稿重投", user.id);
  logAudit(user.id, "paper.resubmit", `paper#${paperId}`, "改稿重投");
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/papers");
  redirect(`/papers/${paperId}`);
}

// ---- 论文附件（多格式：PDF/Office/图片/压缩包等，扩展名白名单 + 魔数双校验） ----

/** 作者在「著者案头」为未刊稿增传一件附件。 */
export async function uploadAttachmentAction(paperId: number, formData: FormData) {
  const user = await requireLogin();
  const paper = db.prepare("SELECT author_id, status FROM papers WHERE id = ?").get(paperId) as any;
  if (!paper || paper.author_id !== user.id) fail("这不是你的文稿");
  if (!["submitted", "revision"].includes(paper.status)) {
    fail("此稿已进入审稿流程，附件不可再增删");
  }

  const file = formData.get("file");
  if (!isRealUpload(file)) redirect(`/papers/${paperId}?e=attnone`);
  // 案头增传限流：与投稿（5 次/时）同源按账号计，防囤稿后并发打满附件写入
  if (limitAccountAction(`att:${user.id}`, 30, HOUR_MS)) {
    redirect(`/papers/${paperId}?e=attrate`);
  }
  try {
    const att = await storeUpload(paperId, user.id, file);
    logAudit(user.id, "paper.attachment.upload", `paper#${paperId}`, att.file_name);
  } catch (e) {
    if (e instanceof AttachmentError) redirect(`/papers/${paperId}?e=${e.code}`);
    throw e;
  }
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/admin");
  redirect(`/papers/${paperId}?ok=att`);
}

/** 删除单件附件：作者限修订窗口内可删；掌门随时可删（如处置违规文件）。 */
export async function deleteAttachmentAction(attId: number) {
  const user = await requireLogin();
  if (!Number.isInteger(attId) || attId <= 0) fail("附件编号无效");
  const att = getAttachment(attId);
  if (!att) fail("附件不存在");
  const paper = db.prepare("SELECT author_id, status FROM papers WHERE id = ?").get(att.paper_id) as any;
  if (!paper) fail("附件所属论文不存在");
  const isOwner = paper.author_id === user.id;
  if (!isOwner && user.role !== "admin") fail("无权删除此附件");
  if (isOwner && !["submitted", "revision"].includes(paper.status)) {
    fail("此稿已进入审稿流程，附件不可再增删");
  }
  removeAttachmentRow(att);
  logAudit(user.id, "paper.attachment.delete", `paper#${att.paper_id}`, att.file_name);
  revalidatePath(`/papers/${att.paper_id}`);
  revalidatePath("/admin");
}

// ---- 掌门编辑部流水线（不重定向，交由前端 router.refresh） ----
export async function sendToReviewAction(paperId: number) {
  const me = await requireAdmin();
  const p = db.prepare("SELECT status FROM papers WHERE id = ?").get(paperId) as any;
  if (!p) fail("查无此文");
  if (!["submitted", "rejected"].includes(p.status)) fail("此稿当前状态不可送审");
  db.prepare("UPDATE papers SET status = 'in_review', updated_at = datetime('now') WHERE id = ?").run(paperId);
  recordEvent(paperId, p.status, "in_review", "掌门收稿，分诊送审", me.id);
  logAudit(me.id, "paper.review", `paper#${paperId}`, "收稿送审");
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/papers");
  revalidatePath("/admin");
}

export async function requestRevisionAction(paperId: number, note: string) {
  const me = await requireAdmin();
  const p = db.prepare("SELECT status FROM papers WHERE id = ?").get(paperId) as any;
  if (!p) fail("查无此文");
  if (!["in_review", "revision", "accepted"].includes(p.status)) fail("此稿当前状态不可退修");
  if (note.trim().length < 4) fail("退修须附审稿意见（至少 4 字）");
  db.prepare("UPDATE papers SET status = 'revision', decision_note = ?, updated_at = datetime('now') WHERE id = ?").run(
    note.trim().slice(0, 600),
    paperId,
  );
  recordEvent(paperId, p.status, "revision", note.trim().slice(0, 600), me.id);
  logAudit(me.id, "paper.revision", `paper#${paperId}`, "退修");
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/papers");
  revalidatePath("/admin");
}

export async function acceptPaperAction(paperId: number, note: string) {
  const me = await requireAdmin();
  const p = db.prepare("SELECT status FROM papers WHERE id = ?").get(paperId) as any;
  if (!p) fail("查无此文");
  if (!["in_review", "revision", "rejected"].includes(p.status)) fail("此稿当前状态不可录用");
  db.prepare(
    "UPDATE papers SET status = 'accepted', accepted_at = datetime('now'), decision_note = ?, updated_at = datetime('now') WHERE id = ?",
  ).run(note.trim().slice(0, 600), paperId);
  recordEvent(paperId, p.status, "accepted", note.trim().slice(0, 600) || "掌门录用", me.id);
  logAudit(me.id, "paper.accept", `paper#${paperId}`, "录用待刊");
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/papers");
  revalidatePath("/admin");
}

export async function publishPaperAction(paperId: number) {
  const me = await requireAdmin();
  const p = db.prepare("SELECT id, author_id, title, status FROM papers WHERE id = ?").get(paperId) as any;
  if (!p) fail("查无此文");
  if (p.status !== "accepted") fail("须先录用，方可刊印");
  db.prepare("UPDATE papers SET status = 'published', published_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(paperId);
  db.prepare("UPDATE users SET endorsed = 1 WHERE id = ?").run(p.author_id);
  recordEvent(paperId, "accepted", "published", "刊印成典，作者获『认证学者』之印", me.id);
  logAudit(me.id, "paper.publish", `paper#${paperId}`, "刊印；作者获认证学者印");
  sendSystemMessage(p.author_id, `你的论文《${p.title}》已刊印成典，并获『认证学者』之印。可赴论文库查看。`);
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/papers");
  revalidatePath("/ranking");
  revalidatePath("/admin");
}

export async function rejectPaperAction(paperId: number, reason: string) {
  const me = await requireAdmin();
  if (reason.trim().length < 4) fail("驳回须告理由（至少 4 字）");
  const p = db.prepare("SELECT status FROM papers WHERE id = ?").get(paperId) as any;
  if (!p) fail("查无此文");
  db.prepare("UPDATE papers SET status = 'rejected', reject_reason = ?, updated_at = datetime('now') WHERE id = ?").run(
    reason.trim().slice(0, 200),
    paperId,
  );
  recordEvent(paperId, p.status, "rejected", reason.trim().slice(0, 200), me.id);
  logAudit(me.id, "paper.reject", `paper#${paperId}`, reason.trim().slice(0, 100));
  revalidatePath(`/papers/${paperId}`);
  revalidatePath("/papers");
  revalidatePath("/admin");
}

// 阅读量自增已迁出 Server Action：见 app/api/papers/[id]/view/route.ts。
// 原 incrementViewsAction 写库成功后调 revalidatePath，会让 Next.js 重渲染当前路由，
// 长文页上表现为「读者滚到一半整页闪一下」。阅读量无实时性需求，改由 Route Handler 只写库。

// ==================== 成员处置 ====================

/** 创始人 = 当前 root 成员中 id 最小者（即最早注册的那位，rector）。创始人永不可被封/删/降级。 */
function founderId(): number | null {
  const r = db.prepare("SELECT MIN(id) AS id FROM users WHERE root = 1").get() as { id: number | null } | undefined;
  return r && r.id != null ? r.id : null;
}
/** 当前 root 成员数量（用于防止把最后一位创始人也处置掉，导致全站无主）。 */
function rootCount(): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM users WHERE root = 1").get() as { c: number }).c;
}

export async function setUserStatusAction(userId: number, status: "active" | "banned" | "retired", reason: string) {
  const actor = await requireAdmin();
  const target = db.prepare("SELECT username, role, root FROM users WHERE id = ?").get(userId) as any;
  if (!target) redirect("/admin?tab=members&e=missing");
  if (userId === actor.id && status !== "active") redirect("/admin?tab=members&e=self");
  // 允许处置 root 成员，但保护创始人本人、且不可令全站失去最后一位创始人。
  if (target.root && userId === founderId()) redirect("/admin?tab=members&e=founder");
  if (target.root && status !== "active" && rootCount() <= 1) redirect("/admin?tab=members&e=last-root");
  const reasonCleaned = reason.trim().slice(0, 200);
  if (status !== "active" && reasonCleaned.length < 2) redirect("/admin?tab=members&e=reason");

  db.prepare("UPDATE users SET status = ?, banned_reason = ? WHERE id = ?").run(
    status,
    status === "active" ? "" : reasonCleaned,
    userId,
  );
  if (status !== "active") destroyAllSessions(userId);
  logAudit(actor.id, `user.${status}`, `@${target.username}`, reasonCleaned || "恢复在籍");
  revalidatePath("/admin");
}

export async function setUserRoleAction(userId: number, role: "admin" | "scholar") {
  const actor = await requireAdmin();
  if (role !== "admin" && role !== "scholar") redirect("/admin?tab=members&e=role");
  const target = db.prepare("SELECT username, role, root FROM users WHERE id = ?").get(userId) as any;
  if (!target) redirect("/admin?tab=members&e=missing");
  if (target.root && userId === founderId()) redirect("/admin?tab=members&e=founder");
  if (target.root && role === "scholar" && rootCount() <= 1) redirect("/admin?tab=members&e=last-root");
  if (target.role === "admin" && role === "scholar") {
    const admins = (db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND status='active'").get() as any).c;
    if (admins <= 1) redirect("/admin?tab=members&e=last-admin");
  }
  db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, userId);
  logAudit(actor.id, `role.${role}`, `@${target.username}`, `身阶变动 → ${role}`);
  if (role === "admin") {
    sendSystemMessage(userId, "你已被任命为学派管理者，自此可入燕京阁调度学务。");
  } else {
    sendSystemMessage(userId, "你的管理者身阶已被收回，复为学者。");
  }
  revalidatePath("/admin");
}

// ==================== 凭邀请函就任管理者（学者自助渠道） ====================
// 学者在个人页填入管理者邀请函（R-xxxx），校验通过后将自己的身份升为管理者。
// 与注册时管理者就任共用同一套邀请函校验逻辑。
export async function claimAdminAction(formData: FormData) {
  const me = await requireLogin();
  if (me.role === "admin") redirect(`/users/${enc(me.username)}`);
  if (me.status !== "active") redirect(`/users/${enc(me.username)}`);

  const rawInvite = String(formData.get("invite") ?? "").trim();
  const code = rawInvite.toUpperCase();
  // 只允许 R- 开头的管理者邀请函；开放 ADMIN_INVITE 环境变量时也可作为通用凭据
  const valid =
    consumeInvite(code, "admin") ||
    safeEnvInvite(rawInvite, process.env.ADMIN_INVITE) ||
    safeEnvInvite(code, process.env.ADMIN_INVITE);
  if (!valid) redirect(`/users/${enc(me.username)}?e=invite`);

  db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(me.id);
  logAudit(me.id, "admin.claim", `@${me.username}`, "凭邀请函就任管理者");
  sendSystemMessage(me.id, "你已凭邀请函就任学派管理者，自此可入燕京阁调度学务。");
  revalidateUser(me.username);
  redirect(`/users/${enc(me.username)}?ok=${enc("就任")}`);
}

/** 自助改密码：仅本人可改，需先验证旧密码，再会话续期。 */
export async function changePasswordAction(formData: FormData) {
  const me = await requireLogin();
  const current = String(formData.get("current") ?? "");
  const next = String(formData.get("next") ?? "");

  const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(me.id) as any;
  if (!row || !verifyPassword(current, row.password_hash)) {
    redirect(`/users/${enc(me.username)}?e=pwd`);
  }
  if (next !== next.trim()) redirect(`/users/${enc(me.username)}?e=pwdspace`);
  if (next.length < 8 || next.length > 256 || /^\d+$/.test(next)) {
    redirect(`/users/${enc(me.username)}?e=pwdlen`);
  }
  if (next === current) redirect(`/users/${enc(me.username)}?e=pwdsame`);

  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(next), me.id);
  // 改密后吊销其他设备的会话，只保留当前会话，防止被盗用
  const store = (await import("next/headers")).cookies;
  const token = (await store()).get("schola_session")?.value;
  const keepDigest = token ? sessionTokenDigest(token) : "__none__";
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND token IS NOT ?").run(me.id, keepDigest);
  logAudit(me.id, "account.password", `@${me.username}`, "自助修改口令（其余会话已吊销）");

  // 弱口令提醒：若新口令仍为「弱」等级，双通道（站内消息 + 真邮件）提示其加强。
  if (passwordStrength(next).level === "weak") {
    const u = db.prepare("SELECT email FROM users WHERE id = ?").get(me.id) as { email: string } | undefined;
    await notifyWeakPassword({ userId: me.id, email: u?.email ?? "", username: me.username });
  }

  revalidateUser(me.username);
  redirect(`/users/${enc(me.username)}?ok=pwd`);
}

/** 自助更新联系邮箱（仅本人，用于接收口令安全提醒等系统邮件）。留空即清除。 */
export async function updateEmailAction(formData: FormData) {
  const me = await requireLogin();
  let email = String(formData.get("email") ?? "").trim().toLowerCase().slice(0, 120);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    redirect(`/users/${enc(me.username)}?e=emailfmt`);
  }
  db.prepare("UPDATE users SET email = ? WHERE id = ?").run(email, me.id);
  logAudit(me.id, "account.email", `@${me.username}`, email ? "更新联系邮箱" : "清除联系邮箱");
  revalidateUser(me.username);
  redirect(`/users/${enc(me.username)}?ok=email`);
}

// ==================== 用户名改名（申请 + 掌门审核） ====================
// 用户提交改名申请 → 掌门在燕京阁应允/婉拒 → 应允后立即执行改名，
// 旧名记入 username_history，个人页查不到原名时按曾用名 302 重定向到新名册。
const RENAME_COOLDOWN_DAYS = 7;
const RENAME_COOLDOWN_MS = RENAME_COOLDOWN_DAYS * 24 * 3600_000;

/** 最近一次改名申请的提交时间（无论结果），无则 null。 */
function lastRenameRequestAt(userId: number): number | null {
  const row = db
    .prepare("SELECT MAX(created_at) AS at FROM username_changes WHERE requester_id = ?")
    .get(userId) as { at: string } | undefined;
  if (!row?.at) return null;
  const t = new Date(row.at.endsWith("Z") ? row.at : `${row.at}Z`).getTime();
  return Number.isFinite(t) ? t : null;
}

/** 本人提交改名申请。 */
export async function requestRenameAction(formData: FormData) {
  const me = await requireLogin();
  if (me.status !== "active") redirect(`/users/${enc(me.username)}`);
  const newUsername = String(formData.get("new_username") ?? "").trim();
  const reason = String(formData.get("reason") ?? "").trim().slice(0, 120);

  if (!USERNAME_RE.test(newUsername)) redirect(`/users/${enc(me.username)}?e=renamefmt`);
  if (newUsername.toLowerCase() === me.username.toLowerCase()) {
    redirect(`/users/${enc(me.username)}?e=renamesame`);
  }
  // 创始掌门名保留：不得改名为 rector，防止日后有人抢注该名，破坏启动时的创始人修复逻辑
  if (newUsername.toLowerCase() === "rector") redirect(`/users/${enc(me.username)}?e=renamereserved`);

  // 现用名和曾用名都受保护；本人可申请改回自己的曾用名。
  const claim = findUsernameClaim(newUsername);
  if (claim && claim.userId !== me.id) redirect(`/users/${enc(me.username)}?e=renametaken`);

  const pending = db
    .prepare("SELECT 1 FROM username_changes WHERE requester_id = ? AND status = 'pending' LIMIT 1")
    .get(me.id);
  if (pending) redirect(`/users/${enc(me.username)}?e=renamepending`);

  const last = lastRenameRequestAt(me.id);
  if (last !== null && Date.now() - last < RENAME_COOLDOWN_MS) {
    redirect(`/users/${enc(me.username)}?e=renamecooldown`);
  }

  // 单条写语句完成“无待审申请才新增”，多个并发请求也只能成功一个。
  const inserted = db.prepare(
    `INSERT INTO username_changes (requester_id, old_username, new_username, reason)
     SELECT ?, ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM username_changes WHERE requester_id = ? AND status = 'pending'
     )`,
  ).run(me.id, me.username, newUsername, reason, me.id);
  if (inserted.changes !== 1) redirect(`/users/${enc(me.username)}?e=renamepending`);
  logAudit(me.id, "rename.request", `@${me.username}`, `申请改名 → @${newUsername}${reason ? `（${reason}）` : ""}`);
  revalidateUser(me.username);
  redirect(`/users/${enc(me.username)}?ok=rename`);
}

/** 掌门审核改名申请。approve=true 应允并立即执行改名；false 婉拒（备注可告申请人）。 */
export async function respondRenameAction(requestId: number, approve: boolean, note: string) {
  const me = await requireAdmin();
  if (!Number.isInteger(requestId) || requestId <= 0) fail("改名申请编号无效");
  if (typeof approve !== "boolean") fail("改名审核动作无效");
  const req = db
    .prepare("SELECT * FROM username_changes WHERE id = ? AND status = 'pending'")
    .get(requestId) as any;
  if (!req) fail("该改名申请不存在或已处置");
  const target = db.prepare("SELECT id, username, status FROM users WHERE id = ?").get(req.requester_id) as any;
  if (!target) fail("申请人已不在册");
  const noteCleaned = String(note ?? "").trim().slice(0, 200);

  if (approve) {
    if (target.status !== "active") fail("申请人当前不在正常学籍状态，请暂勿应允改名");
    // 二次校验：等待期间新名可能已被他人注册（注册走大小写不敏感唯一）
    if (!USERNAME_RE.test(req.new_username)) fail("新名已不符合命名规则，请婉拒并让其重新申请");
    if (target.username.toLowerCase() === req.new_username.toLowerCase()) {
      fail("该用户已是此名，无需改名");
    }
    const claim = findUsernameClaim(req.new_username);
    if (claim && claim.userId !== target.id) {
      fail("该名已被他人使用或保留，请婉拒并告知申请人另择新名。");
    }

    const tx = db.transaction(() => {
      // 先原子认领这份待审记录，防止两位管理员同时处置。
      const decided = db.prepare(
        `UPDATE username_changes
         SET status = 'approved', responded_by = ?, responded_at = datetime('now'), response_note = ?
         WHERE id = ? AND status = 'pending'`,
      ).run(me.id, noteCleaned, requestId);
      if (decided.changes !== 1) fail("该改名申请已被其他管理者处置");

      // 同一旧名只保留最早的归属，兼容修复前可能存在的历史冲突。
      db.prepare(
        `INSERT INTO username_history (user_id, old_username)
         SELECT ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM username_history WHERE lower(old_username) = lower(?)
         )`,
      ).run(target.id, target.username, target.username);
      db.prepare("UPDATE users SET username = ? WHERE id = ?").run(req.new_username, target.id);
    });
    tx();
    logAudit(me.id, "rename.approve", `@${req.old_username}`, `应允改名 → @${req.new_username}`);
    sendSystemMessage(
      target.id,
      `你的改名申请已蒙掌门应允：@${req.old_username} 今更名 @${req.new_username}。旧名保留重定向，他人所留旧链接仍可抵达。`,
    );
    revalidateUser(req.old_username);
    revalidateUser(req.new_username);
    revalidatePath("/admin");
    revalidatePath("/ranking");
    revalidatePath("/");
    redirect(`/admin?tab=renames&ok=${encodeURIComponent(`已应允：@${req.new_username}`)}`);
  }

  const declined = db.prepare(
    `UPDATE username_changes
     SET status='declined', responded_by = ?, responded_at = datetime('now'), response_note = ?
     WHERE id = ? AND status = 'pending'`,
  ).run(me.id, noteCleaned, requestId);
  if (declined.changes !== 1) fail("该改名申请已被其他管理者处置");
  logAudit(me.id, "rename.decline", `@${req.old_username}`, `婉拒改名 → @${req.new_username}${noteCleaned ? `（${noteCleaned}）` : ""}`);
  sendSystemMessage(
    target.id,
    `你的改名申请（→ @${req.new_username}）被掌门婉拒${noteCleaned ? `：${noteCleaned}` : ""}。7 天后可再次提交。`,
  );
  revalidateUser(target.username);
  redirect(`/admin?tab=renames&ok=${encodeURIComponent("已婉拒并致函申请人")}`);
}

// ==================== 雅名修改（display_name） ====================
// 雅名即对外展示之名，与登录用户名（@username）区分。允许本人直接修改，无需掌门审核，
// 但需限流防刷、记录审计。与「用户名改名（需审核）」并列于个人名册页。
export async function updateDisplayNameAction(formData: FormData) {
  const me = await requireLogin();
  if (me.status !== "active") redirect(`/users/${enc(me.username)}`);
  let newName = String(formData.get("new_display_name") ?? "").trim();
  // 与注册时一致：最多 24 字，前后空格已去，空则不允许
  if (newName.length === 0) redirect(`/users/${enc(me.username)}?e=displayfmt`);
  newName = newName.slice(0, 24);
  if (newName.length < 1 || newName.length > 24) redirect(`/users/${enc(me.username)}?e=displayfmt`);
  if (newName === me.display_name) redirect(`/users/${enc(me.username)}?e=displaysame`);
  if (limitAccountAction(`display:${me.id}`, 5, HOUR_MS)) {
    redirect(`/users/${enc(me.username)}?e=displayrate`);
  }
  db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(newName, me.id);
  logAudit(me.id, "account.display_name", `@${me.username}`, `雅名更易：${me.display_name} → ${newName}`);
  revalidateUser(me.username);
  revalidatePath("/ranking");
  revalidatePath("/");
  revalidatePath("/admin");
  redirect(`/users/${enc(me.username)}?ok=display`);
}

export async function setUserEndorsedAction(userId: number, endorsed: 0 | 1) {
  const actor = await requireAdmin();
  const target = db.prepare("SELECT username, status FROM users WHERE id = ?").get(userId) as any;
  if (!target) redirect("/admin?tab=members&e=missing");
  db.prepare("UPDATE users SET endorsed = ? WHERE id = ?").run(endorsed || 0, userId);
  logAudit(actor.id, `endorse.${endorsed ? "grant" : "revoke"}`, `@${target.username}`, endorsed ? "授认证学者印" : "收回认证印");
  revalidatePath("/admin");
  revalidateUser(target.username);
}

export async function deleteUserAction(userId: number) {
  const actor = await requireAdmin();
  if (actor.id === userId) redirect("/admin?tab=members&e=self");
  const target = db.prepare("SELECT username, root, role FROM users WHERE id = ?").get(userId) as any;
  if (!target) redirect("/admin?tab=members&e=missing");
  if (target.root && userId === founderId()) redirect("/admin?tab=members&e=founder");
  if (target.root && rootCount() <= 1) redirect("/admin?tab=members&e=last-root");
  if (target.role === "admin") {
    const admins = (db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get() as any).c;
    if (admins <= 1) redirect("/admin?tab=members&e=last-admin");
  }
  // 论文与附件行随外键级联删除；文件本体在行删成功后再回收，失败两侧俱全可重试
  const attStoredNames = listUserAttachmentStoredNames(userId);
  db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  unlinkStoredFiles(attStoredNames);
  logAudit(actor.id, "user.delete", `@${target.username}`, "除籍永去");
  revalidatePath("/admin");
}

// ==================== 徽章司（邀请码） ====================

export async function createInviteAction(formData: FormData) {
  const actor = await requireAdmin();
  const kind = String(formData.get("kind") ?? "admin");
  const uses = Math.min(Math.max(Number(formData.get("uses")) || 1, 1), 20);
  const days = String(formData.get("days") ?? "");
  const note = String(formData.get("note") ?? "").trim().slice(0, 60);
  if (kind !== "admin" && kind !== "scholar") fail("非法邀请类型");

  const expires = days ? Math.min(Math.max(Number(days), 1), 365) : null;
  const code = createInviteCode(kind, uses, note, actor.id, expires);
  logAudit(actor.id, "invite.create", kind, `${code} ×${uses}${expires ? ` ${expires}日` : " 永久"}`);
  redirect(`/admin?tab=invites&ok=${encodeURIComponent(`新字${code}已铸`)}`);
}

export async function revokeInviteAction(code: string) {
  const actor = await requireAdmin();
  db.prepare("UPDATE invites SET revoked = 1 WHERE code = ?").run(code);
  logAudit(actor.id, "invite.revoke", code, "作废邀请函");
  redirect(`/admin?tab=invites&ok=${encodeURIComponent("已作废")}`);
}

// ==================== 文宣司（可编辑文案） ====================
// 后台一次性提交全部文案字段；库里 upsert，留空则回退默认（由读取侧处理）。
// ==================== 站内讯息（私聊 + 系统消息） ====================

// 站内私信共享校验与写入核心，消除 sendMessageAction / sendMessageInline 重复
type SendMessageError = { ok: false; error: string; code: string };
type SendMessageSuccess = { ok: true; target: any; body: string; mutuallyCertified: boolean };
function prepareSendMessage(
  me: { id: number; role: string; endorsed: number | boolean },
  receiverId: number,
  bodyRaw: string,
): SendMessageSuccess | SendMessageError {
  if (!receiverId || !Number.isFinite(receiverId)) return { ok: false, error: "接收者无效。", code: "nouser" };
  let body = String(bodyRaw ?? "").trim();
  if (body.length === 0) return { ok: false, error: "私信内容不可为空。", code: "empty" };
  if (body.length > 2000) body = body.slice(0, 2000);
  if (receiverId === me.id) return { ok: false, error: "不能给自己发私信。", code: "self" };
  const target = db.prepare("SELECT id, username, role, status FROM users WHERE id = ?").get(receiverId) as any;
  if (!target || target.status !== "active") return { ok: false, error: "该用户不存在或已离馆。", code: "nouser" };

  const mutuallyCertified = isMutuallyCertified(me.id, receiverId);

  if (me.role !== "admin" && target.role === "admin") {
    const adminOpenedConversation = !!db
      .prepare("SELECT 1 FROM messages WHERE kind='pm' AND sender_id=? AND receiver_id=? LIMIT 1")
      .get(receiverId, me.id);
    if (!me.endorsed && !mutuallyCertified && !adminOpenedConversation) {
      logAudit(me.id, "security.pm_blocked", `@${target.username}`, "未获认证账号主动联系管理员");
      return { ok: false, error: "为保护管理者收件箱，未获认证或互证的账号不能主动私信管理者。", code: "admin_gate" };
    }
    // 两个桶均为有状态 consume，必须都执行再判断，否则 || 短路会漏计 daily
    const hourLimited = limitAccountAction(`pm-admin-hour:${me.id}:${receiverId}`, 2, HOUR_MS);
    const dayLimited = limitAccountAction(`pm-admin-day:${me.id}:${receiverId}`, 5, DAY_MS);
    if (hourLimited || dayLimited) {
      logAudit(me.id, "security.pm_rate_blocked", `@${target.username}`, "管理员私信个人额度已满");
      return { ok: false, error: "你向该管理者发送私信的个人额度已满，请稍后再试。", code: "admin_limit" };
    }
  }
  if (me.role !== "admin" && !mutuallyCertified && pmQuotaUsed(me.id) >= pmDailyLimit()) {
    return { ok: false, error: `今日未互证私信已达限额（${pmDailyLimit()} 条）。`, code: "limit" };
  }
  return { ok: true, target, body, mutuallyCertified };
}

export async function sendMessageAction(formData: FormData) {
  const me = await requireLogin();
  const receiverId = Number(formData.get("receiver_id"));
  const bodyRaw = String(formData.get("body") ?? "");
  const prep = prepareSendMessage(me, receiverId, bodyRaw);
  if (!prep.ok) {
    // 保留原有 ?e=code 的重定向语义以兼容无 JS 回退
    const code = prep.code;
    if (code === "nouser" && (!receiverId || !Number.isFinite(receiverId))) redirect("/messages");
    if (code === "self") redirect("/messages?e=self");
    if (code === "nouser") redirect("/messages?e=nouser");
    redirect(`/messages?with=${receiverId}&e=${code}`);
  }
  db.prepare("INSERT INTO messages (sender_id, receiver_id, body, kind) VALUES (?, ?, ?, 'pm')").run(
    me.id,
    receiverId,
    prep.body,
  );
  logAudit(me.id, "message.send", `@${prep.target.username}`, `普通私信 ${prep.body.length} 字`);
  revalidatePath("/messages");
  redirect(`/messages?with=${receiverId}&sent=1`);
}

/** 供客户端聊天面板调用的免刷新版本：不 redirect，直接返回结果，避免全页闪烁。 */
export async function sendMessageInline(receiverId: number, bodyRaw: string): Promise<
  | { ok: true; message: { id: number; body: string; created_at: string; sender_id: number; receiver_id: number } }
  | { ok: false; error: string; code?: string }
> {
  const me = await requireLogin();
  const prep = prepareSendMessage(me, receiverId, bodyRaw);
  if (!prep.ok) return prep;
  const info = db
    .prepare("INSERT INTO messages (sender_id, receiver_id, body, kind) VALUES (?, ?, ?, 'pm')")
    .run(me.id, receiverId, prep.body);
  logAudit(me.id, "message.send", `@${prep.target.username}`, `普通私信 ${prep.body.length} 字`);
  revalidatePath("/messages");
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(info.lastInsertRowid as number) as any;
  return {
    ok: true,
    message: {
      id: row.id,
      body: row.body,
      created_at: row.created_at,
      sender_id: row.sender_id,
      receiver_id: row.receiver_id,
    },
  };
}

// ==================== 同侪互证（互相关注式） ====================
// 互证即「学友」关系：互证双方可无限私聊。申请入口除名册页外，还有讯息页的
// 学友检索——两者共用本组动作，`back` 参数决定办完回哪个页面（为空则回名册页）。
// 管理者同样在这套关系里：原先把管理者排除在外，结果是馆长账号上整块学友功能
// 一处入口都看不见（申请按钮、申请栏、名册页互证区全被跳过）；而「与管理者互证」
// 本就是对抗报告里「私信管理员防线」的三条通路之一（endorsed / 互证 / 管理者先发），
// 排除等于把这条通路堵死。故不再区分管理者。

/**
 * 发起互证申请。讯息页的表单会附一个 `back` 字段（如 `/messages?find=张三`），
 * 办完回到原处，免得从检索结果点一下就被甩到对方名册页、还得自己找回来；
 * 名册页不附此字段，仍按老规矩回名册页。
 */
export async function requestCertificationAction(targetId: number, formData?: FormData) {
  const me = await requireLogin();
  const dest = safeBackPath(formData?.get("back"), "");
  if (targetId === me.id) backWith(dest, `/users/${enc(me.username)}`, "e", "cert_self");

  const target = db
    .prepare("SELECT id, username, display_name, role, status FROM users WHERE id = ?")
    .get(targetId) as any;
  if (!target || target.status !== "active") backWith(dest, `/users/${enc(me.username)}`, "e", "cert_nouser");
  if (limitAccountAction(`cert:${me.id}`, 5, HOUR_MS)) {
    backWith(dest, `/users/${enc(target.username)}`, "e", "cert_rate");
  }

  const meName = me.display_name;
  const targetName = target.display_name;
  const tx = db.transaction(() => {
    // 对方已先向我发起互证 → 自动互认（反向 pending）
    const reverse = db
      .prepare("SELECT id FROM certifications WHERE requester_id=? AND responder_id=? AND status='pending'")
      .get(targetId, me.id) as any;
    if (reverse) {
      db.prepare("UPDATE certifications SET status='accepted', responded_at=datetime('now') WHERE id=?").run(reverse.id);
      sendSystemMessage(me.id, `${targetName} 已先向你发起互证，你们现已互相应允，可无限私信。`);
      sendSystemMessage(targetId, `你向 ${meName} 发起的互证请求已被应允，你们可无限私信。`);
      return "mutual";
    }
    // 我发出的既有记录：按状态处置
    const mine = db
      .prepare("SELECT id, status FROM certifications WHERE requester_id=? AND responder_id=?")
      .get(me.id, targetId) as any;
    if (mine) {
      if (mine.status === "accepted") return "already";
      if (mine.status === "pending") return "pending";
      db.prepare("UPDATE certifications SET status='pending', responded_at=NULL, created_at=datetime('now') WHERE id=?").run(mine.id);
      return "sent";
    }
    // 申请本身不发系统消息：它在讯息页「学友申请」栏里带着红点等对方回应，
    // 比混在系统通知里更显眼，也应允得了（不必再跑一趟对方名册页）。
    db.prepare("INSERT INTO certifications (requester_id, responder_id, status) VALUES (?, ?, 'pending')").run(
      me.id,
      targetId,
    );
    return "sent";
  });
  const outcome = tx();

  logAudit(me.id, "cert.request", `@${target.username}`, outcome);
  revalidatePath("/messages");
  revalidateUser(me.username);
  revalidateUser(target.username);
  backWith(
    dest,
    `/users/${enc(target.username)}`,
    "ok",
    outcome === "mutual" ? "cert_mutual" : "cert_sent",
  );
}

/** 应允或婉拒互证申请。`back` 同 requestCertificationAction：讯息页「学友申请」栏
 *  可就地应允，不必跳名册页。 */
export async function respondCertificationAction(targetId: number, accept: boolean, formData?: FormData) {
  const me = await requireLogin();
  const dest = safeBackPath(formData?.get("back"), "");
  const row = db
    .prepare("SELECT id FROM certifications WHERE requester_id=? AND responder_id=? AND status='pending'")
    .get(targetId, me.id) as any;
  if (!row) backWith(dest, `/users/${enc(me.username)}`, "e", "cert_none");
  const target = db.prepare("SELECT username, display_name FROM users WHERE id = ?").get(targetId) as any;
  if (!target) backWith(dest, `/users/${enc(me.username)}`, "e", "cert_none");

  const meName = me.display_name;
  const tx = db.transaction(() => {
    if (accept) {
      db.prepare("UPDATE certifications SET status='accepted', responded_at=datetime('now') WHERE id=?").run(row.id);
      // 反向 pending（我也发过）一并置为互认，保证对称
      const reverse = db
        .prepare("SELECT id FROM certifications WHERE requester_id=? AND responder_id=? AND status='pending'")
        .get(me.id, targetId) as any;
      if (reverse) db.prepare("UPDATE certifications SET status='accepted', responded_at=datetime('now') WHERE id=?").run(reverse.id);
      sendSystemMessage(targetId, `${meName} 已应允与你同侪互证，你们现可无限私信。`);
    } else {
      db.prepare("UPDATE certifications SET status='declined', responded_at=datetime('now') WHERE id=?").run(row.id);
      sendSystemMessage(targetId, `${meName} 婉拒了你的互证请求。`);
    }
  });
  tx();

  logAudit(me.id, accept ? "cert.accept" : "cert.decline", `@${target.username}`, "");
  revalidatePath("/messages");
  revalidateUser(me.username);
  revalidateUser(target.username);
  backWith(dest, `/users/${enc(target.username)}`, "ok", accept ? "cert_accepted" : "cert_declined");
}

export async function setContentAction(formData: FormData) {
  const actor = await requireAdmin();
  for (const k of CONTENT_KEYS) {
    const v = String(formData.get(k.key) ?? "").slice(0, 5000);
    db.prepare(
      `INSERT INTO site_content (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    ).run(k.key, v);
  }
  logAudit(actor.id, "content.edit", "site_content", `编修文案 ${CONTENT_KEYS.length} 项`);
  revalidatePath("/");
  revalidatePath("/about");
  revalidatePath("/forum");
  redirect(`/admin?tab=content&ok=${encodeURIComponent("文案已存")}`);
}

// ==================== 检举 ====================

export async function createReportAction(kind: "thread" | "reply" | "paper", targetId: number, reason: string) {
  const user = await requireLogin();
  const targetTables = { thread: "threads", reply: "replies", paper: "papers" } as const;
  const table = targetTables[kind];
  if (!table || !Number.isInteger(targetId) || targetId <= 0) fail("检举目标无效");
  const target = db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(targetId);
  if (!target) fail("检举目标不存在");
  const reasonCleaned = (reason || "").trim().slice(0, 200);
  if (!reasonCleaned) fail("检举须附理由");
  // 新账号更严格，但完全按账号计算，不会因为别人滥用而让全站用户都无法检举。
  const reportLimit = isNewAccount(user) ? 1 : 5;
  if (limitAccountAction(`report:${user.id}`, reportLimit, DAY_MS)) {
    fail("今日检举次数已达个人上限，请稍后再试");
  }
  const exists = db
    .prepare("SELECT 1 FROM reports WHERE kind = ? AND target_id = ? AND status = 'open' AND reporter_id = ?")
    .get(kind, targetId, user.id);
  if (exists) return;
  db.prepare(
    "INSERT INTO reports (kind, target_id, reporter_id, reason) VALUES (?, ?, ?, ?)",
  ).run(kind, targetId, user.id, reasonCleaned);
  // 不把攻击者可控原文复制进通用审计流；完整理由只留在带安全警告的检举详情区。
  logAudit(
    user.id,
    "report.open",
    `${kind}#${targetId}`,
    `收到用户检举（理由 ${reasonCleaned.length} 字，原文见检举信箱）`,
  );
  revalidatePath(`/forum/*`);
}

export async function resolveReportAction(reportId: number, action: "resolve" | "dismiss") {
  const actor = await requireAdmin();
  if (!Number.isInteger(reportId) || reportId <= 0) fail("检举编号无效");
  if (action !== "resolve" && action !== "dismiss") fail("处置方式无效");
  const result = db.prepare(
    "UPDATE reports SET status = 'resolved', resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'open'",
  ).run(actor.id, new Date().toISOString(), reportId);
  if (result.changes === 0) fail("检举不存在或已经处置");
  logAudit(actor.id, `report.${action}`, `report#${reportId}`, action === "dismiss" ? "驳回其检举" : "检举已了");
  redirect("/admin?tab=reports&ok=检举已处");
}

// ==================== 墨银 ====================

/**
 * 每日领取墨银。
 *
 * **刻意不调 revalidatePath**：Server Action 里一 revalidate，Next 就会重渲染当前
 * 路由——而领币按钮挂在全站顶栏，等于在用户正读到一半的长文页上整页闪一下
 * （阅读量自增当初就是为此改走 Route Handler 的）。余额由客户端拿返回值直接改写。
 * 「点开即变」的交互不该依赖服务端重渲染，这是本站踩过坑的通则。
 * 至于别处页面上的余额，本来就是服务端渲染的，站内跳转时自然是最新值。
 */
export async function claimDailyCoinAction(): Promise<CoinResult> {
  const user = await getSessionUser();
  if (!user) return { ok: false, reason: "inactive", balance: 0 };
  return claimDaily(user);
}

/** 投一枚墨银给某篇论著。理由同上：不 revalidate，热度与余额都由客户端即时改写。 */
export async function tipPaperAction(paperId: number): Promise<CoinResult> {
  const user = await getSessionUser();
  if (!user) return { ok: false, reason: "inactive", balance: 0 };
  if (!Number.isInteger(paperId) || paperId <= 0) {
    return { ok: false, reason: "gone", balance: coinBalance(user.id) };
  }
  const result = tipPaper(user, paperId);
  if (result.ok) {
    // 知会作者：他的论著收到了一枚墨银。
    // 刻意放在事务之外——通知失败不该把已经投出的币退回去（币按「焚毁」设计，
    // 真要回滚就得再造一套补偿逻辑），所以宁可漏一条提醒，不可乱了账。
    const owner = db
      .prepare("SELECT author_id FROM papers WHERE id = ?")
      .get(paperId) as { author_id: number } | undefined;
    if (owner) {
      notifyPaperTip({
        paperId,
        ownerId: owner.author_id,
        actorId: user.id,
        actorName: user.display_name,
        tips: result.tips ?? 0,
      });
    }
  }
  return result;
}

// ==================== 谕令（公告） ====================

export async function createAnnouncementAction(formData: FormData) {
  const actor = await requireAdmin();
  const title = String(formData.get("title") ?? "").trim();
  const content = String(formData.get("content") ?? "").trim();
  if (title.length < 2 || title.length > 60) fail("谕令标题须在 2–60 字");
  if (content.length < 4) fail("谕令正文至少 4 字");
  db.prepare("INSERT INTO announcements (title, content, created_by) VALUES (?, ?, ?)").run(
    title,
    content.slice(0, 400),
    actor.id,
  );
  logAudit(actor.id, "announcement.create", title, content.slice(0, 60));
  redirect(`/admin?tab=announcements&ok=${encodeURIComponent("谕令已颁")}`);
}

export async function setAnnouncementAction(id: number, active: boolean) {
  const actor = await requireAdmin();
  db.prepare("UPDATE announcements SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
  logAudit(actor.id, active ? "announcement.publish" : "announcement.withdraw", `announcement#${id}`, "");
  redirect(`/admin?tab=announcements&ok=${encodeURIComponent("谕令已改")}`);
}
