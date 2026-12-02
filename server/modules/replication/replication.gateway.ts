// server/modules/replication/replication.gateway.ts

import { WebSocketServer, WebSocket } from "ws";
import { IncomingMessage, Server as HttpServer } from "http";
import { Duplex } from "stream";
import url from "url";
import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import { prisma } from "../../database/prisma.js";
import { AuthorizationService } from "../../services/rbac/authorization.service.js";
import { ReplicationSubscriber } from "./replication.subscriber.js";
import { ReplicationEvent, ClientConnectionInfo } from "./replication.types.js";
import { getJwtSecret } from "../../security/jwtSecrets.js";

// ---------------------------------------------------------------------------
// الإعدادات (Config)
// ---------------------------------------------------------------------------

const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_PAYLOAD_BYTES = 64 * 1024;        // 64 كيلو — حماية من DoS بالرسائل الكبيرة
const MAX_BUFFERED_BYTES = 1_000_000;       // لو العميل بطيء نقفله بدل ما نكدّس
const RATE_LIMIT_WINDOW_MS = 1_000;
const RATE_LIMIT_MAX_MESSAGES = 50;




// ---------------------------------------------------------------------------
// الأنواع
// ---------------------------------------------------------------------------

interface JwtPayload {
  userId?: string;
  role?: string;
  branchId?: string;
  tenantId?: string;
  exp?: number;
  iat?: number;
  [key: string]: unknown;
}

interface CustomWebSocket extends WebSocket {
  isAlive?: boolean;
  session?: ClientConnectionInfo;
  rateLimit?: { windowStart: number; count: number };
}

// ---------------------------------------------------------------------------
// الـ Gateway
// ---------------------------------------------------------------------------

export class ReplicationGateway {
  private static wss: WebSocketServer | null = null;
  private static heartbeatInterval: NodeJS.Timeout | null = null;
  private static activeSockets = new Map<string, CustomWebSocket>();
  private static sessionsByUser = new Map<string, Set<string>>();
  private static replicationMessageHandler: ((channel: string, event: ReplicationEvent) => void) | null = null;

  static init(server: HttpServer): void {
    if (this.wss) {
      console.log("[REPLICATION_GATEWAY] Already initialized; skipping.");
      return;
    }

    console.log("[REPLICATION_GATEWAY] Initializing...");

    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

    this.replicationMessageHandler = (channel, event) => {
      void this.routeEventToClients(event, channel);
    };
    ReplicationSubscriber.addMessageHandler(this.replicationMessageHandler);

    server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleUpgrade(request, socket, head);
    });

    this.wss.on("connection", (ws: CustomWebSocket, session: ClientConnectionInfo) => {
      this.handleConnection(ws, session);
    });

    this.heartbeatInterval = setInterval(() => this.sweepHeartbeat(), HEARTBEAT_INTERVAL_MS);

    console.log("[REPLICATION_GATEWAY] WebSocket replication server initialized: listening on /ws");
  }

  static close(): void {
    if (this.replicationMessageHandler) {
      ReplicationSubscriber.removeMessageHandler(this.replicationMessageHandler);
      this.replicationMessageHandler = null;
    }
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    this.activeSockets.forEach((ws) => {
      try { ws.close(1001, "Server shutting down"); } catch { /* noop */ }
    });
    this.activeSockets.clear();
    this.sessionsByUser.clear();
    this.wss?.close();
    this.wss = null;
    console.log("[REPLICATION_GATEWAY] Closed.");
  }

  // -------------------------------------------------------------------------
  // Upgrade + JWT Auth
  // -------------------------------------------------------------------------

  private static async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    try {
      const parsedUrl = url.parse(request.url || "", true);
      if (parsedUrl.pathname !== "/ws") return;

      const token =
        (parsedUrl.query.token as string | undefined) ||
        this.extractTokenFromCookies(request.headers.cookie);
      if (!token) {
        this.rejectUpgrade(socket, 401, "Unauthorized", "Missing credentials");
        return;
      }

      let decoded: JwtPayload;
      try {
        decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as JwtPayload;
      } catch (err: any) {
        this.rejectUpgrade(socket, 403, "Forbidden", `Invalid JWT: ${err?.message ?? "unknown"}`);
        return;
      }

      if (typeof decoded.exp !== "number" || decoded.exp * 1000 <= Date.now()) {
        this.rejectUpgrade(socket, 403, "Forbidden", "JWT expired or missing exp claim");
        return;
      }
      if (typeof decoded.userId !== "string" || !decoded.userId || typeof decoded.tenantId !== "string" || !decoded.tenantId) {
        this.rejectUpgrade(socket, 403, "Forbidden", "JWT missing trusted identity claims");
        return;
      }

      // JWT role/permission claims are deliberately ignored. Resolve the current
      // database identity, tenant membership and branch membership instead.
      const authorization = await this.resolveSessionAuthorization(
        decoded.userId,
        decoded.tenantId,
        typeof decoded.branchId === "string" && decoded.branchId ? decoded.branchId : null
      );
      if (!authorization) {
        this.rejectUpgrade(socket, 403, "Forbidden", "Current database authorization denied WebSocket access");
        return;
      }

      const session: ClientConnectionInfo = {
        sessionId: randomUUID(),
        userId: decoded.userId,
        tenantId: decoded.tenantId,
        branchId: typeof decoded.branchId === "string" && decoded.branchId ? decoded.branchId : null,
        role: authorization.role,
        canViewAllBranches: authorization.canViewAllBranches,
        authorizationCheckedAt: Date.now(),
        connectedAt: new Date().toISOString(),
      };

      this.wss?.handleUpgrade(request, socket, head, (ws: CustomWebSocket) => {
        this.wss?.emit("connection", ws, session);
      });
    } catch (err: any) {
      console.error("[REPLICATION_GATEWAY] Upgrade authorization failed closed:", err?.message ?? err);
      this.rejectUpgrade(socket, 503, "Service Unavailable", "Authorization service unavailable");
    }
  }

  private static async resolveSessionAuthorization(
    userId: string,
    tenantId: string,
    branchId: string | null
  ): Promise<{ role: string; canViewAllBranches: boolean } | null> {
    const user = await prisma.user.findFirst({
      where: { id: userId, isActive: true },
      select: { role: true },
    });
    if (!user) return null;

    const isPlatformOwner = String(user.role).toUpperCase() === "PLATFORM_OWNER";
    let effectiveRole = String(user.role).toUpperCase();

    const membership = await prisma.tenantUser.findFirst({
      where: { tenantId, userId, user: { isActive: true } },
      select: { role: true },
    });
    if (!membership) return null;

    effectiveRole = String(membership.role || "").toUpperCase();
    if (effectiveRole === "STAFF") {
      const membershipCount = await prisma.tenantUser.count({
        where: { userId, user: { isActive: true } },
      });
      if (membershipCount === 1 && !isPlatformOwner) effectiveRole = String(user.role).toUpperCase();
    }

    const userContext = { userId, tenantId, role: effectiveRole };
    const hasAllBranchScope = await AuthorizationService.can(
      userContext,
      "sync.all_branches",
      { tenantId, bypassCache: true }
    );
    const canViewTenantSync = await AuthorizationService.can(
      userContext,
      "sync.view",
      { tenantId, bypassCache: true }
    );
    const canViewAllBranches = hasAllBranchScope && canViewTenantSync;

    if (branchId) {
      const branch = await prisma.branch.findFirst({
        where: { id: branchId, tenantId, isActive: true },
        select: { id: true },
      });
      if (!branch) return null;

      const branchMembership = await prisma.branchUser.findFirst({
        where: { tenantId, userId, branchId },
        select: { id: true },
      });
      if (!branchMembership && !hasAllBranchScope) return null;

      const canViewBranch = await AuthorizationService.can(userContext, "sync.view", {
        tenantId, branchId, allowCrossBranchSync: true, bypassCache: true,
      });
      if (!canViewBranch) return null;
    } else if (!canViewAllBranches) {
      return null;
    }
    return { role: effectiveRole, canViewAllBranches };
  }

  private static async revalidateSession(ws: CustomWebSocket): Promise<boolean> {
    const session = ws.session;
    if (!session) return false;
    try {
      const authorization = await this.resolveSessionAuthorization(
        session.userId,
        session.tenantId,
        session.branchId
      );
      if (!authorization) {
        try { ws.close(4403, "Authorization revoked"); } catch { try { ws.terminate(); } catch { /* noop */ } }
        return false;
      }
      session.role = authorization.role;
      session.canViewAllBranches = authorization.canViewAllBranches;
      session.authorizationCheckedAt = Date.now();
      return true;
    } catch (error: any) {
      console.error("[REPLICATION_GATEWAY] Session revalidation failed closed:", error?.message ?? error);
      try { ws.close(1011, "Authorization unavailable"); } catch { try { ws.terminate(); } catch { /* noop */ } }
      return false;
    }
  }

  private static rejectUpgrade(socket: Duplex, status: number, reason: string, detail: string): void {
    console.warn(`[REPLICATION_GATEWAY] Upgrade rejected (${status} ${reason}): ${detail}`);
    try { socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`); } catch { /* noop */ }
    try { socket.destroy(); } catch { /* noop */ }
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  private static handleConnection(ws: CustomWebSocket, session: ClientConnectionInfo): void {
    ws.isAlive = true;
    ws.session = session;
    ws.rateLimit = { windowStart: Date.now(), count: 0 };

    this.activeSockets.set(session.sessionId, ws);
    const userSessions = this.sessionsByUser.get(session.userId) ?? new Set<string>();
    userSessions.add(session.sessionId);
    this.sessionsByUser.set(session.userId, userSessions);

    console.log(`🔌 [REPLICATION_GATEWAY] Client connected: user=${session.userId}, tenant=${session.tenantId}, role=${session.role}, branch=${session.branchId || "none"}`);

    try {
      ws.send(JSON.stringify({
        type: "HandshakeAck",
        message: "Successfully connected to PharmaFlow Pro real-time replication gateway.",
        session,
      }));
    } catch { /* noop */ }

    ws.on("pong", () => { ws.isAlive = true; });
    ws.on("message", (raw) => this.handleMessage(ws, raw));

    ws.on("close", () => {
      this.activeSockets.delete(session.sessionId);
      const set = this.sessionsByUser.get(session.userId);
      if (set) {
        set.delete(session.sessionId);
        if (set.size === 0) this.sessionsByUser.delete(session.userId);
      }
    });

    ws.on("error", (err) => {
      console.error(`[REPLICATION_GATEWAY] Socket error:`, err?.message ?? err);
      try { ws.terminate(); } catch { /* noop */ }
    });
  }

  private static handleMessage(ws: CustomWebSocket, raw: WebSocket.RawData): void {
    const session = ws.session;
    if (!session) return;

    const now = Date.now();
    const rl = ws.rateLimit ?? { windowStart: now, count: 0 };
    if (now - rl.windowStart > RATE_LIMIT_WINDOW_MS) { rl.windowStart = now; rl.count = 0; }
    rl.count += 1;
    ws.rateLimit = rl;
    if (rl.count > RATE_LIMIT_MAX_MESSAGES) {
      try { ws.close(1008, "Rate limit exceeded"); } catch { /* noop */ }
      return;
    }

    let text: string;
    try {
      if (typeof raw === "string") text = raw;
      else if (Buffer.isBuffer(raw)) text = raw.toString("utf8");
      else if (Array.isArray(raw)) text = Buffer.concat(raw).toString("utf8");
      else text = Buffer.from(raw as ArrayBuffer).toString("utf8");
    } catch { return; }

    let msg: any;
    try { msg = JSON.parse(text); } catch { return; }

    switch (msg?.type) {
      case "Heartbeat":
        void this.revalidateSession(ws).then((valid) => {
          if (valid) {
            try { ws.send(JSON.stringify({ type: "HeartbeatAck", timestamp: Date.now() })); } catch { /* noop */ }
          }
        });
        return;
      case "ChangeBranch": {
        const targetBranch = typeof msg.branchId === "string" ? msg.branchId.trim() : null;
        if (!targetBranch) return;

        void (async () => {
          try {
            const authorization = await this.resolveSessionAuthorization(
              session.userId,
              session.tenantId,
              targetBranch
            );
            if (!authorization) {
              try { ws.send(JSON.stringify({ type: "Error", message: "Branch access denied" })); } catch { /* noop */ }
              return;
            }
            session.branchId = targetBranch;
            session.role = authorization.role;
            session.canViewAllBranches = authorization.canViewAllBranches;
            session.authorizationCheckedAt = Date.now();
            try { ws.send(JSON.stringify({ type: "BranchChanged", branchId: targetBranch })); } catch { /* noop */ }
          } catch {
            try { ws.send(JSON.stringify({ type: "Error", message: "Branch authorization unavailable" })); } catch { /* noop */ }
          }
        })();
        return;
      }
      default: return;
    }
  }

  private static sweepHeartbeat(): void {
    this.wss?.clients.forEach((ws: CustomWebSocket) => {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch { /* noop */ }
        return;
      }
      ws.isAlive = false;
      void this.revalidateSession(ws).then((valid) => {
        if (valid && ws.readyState === WebSocket.OPEN) {
          try { ws.ping(); } catch { /* noop */ }
        }
      });
    });
  }

  // -------------------------------------------------------------------------
  // توجيه الأحداث — مع عزل الـ tenant + anti-loopback + scope
  // -------------------------------------------------------------------------

  private static async routeEventToClients(event: ReplicationEvent, channel: string): Promise<void> {
    if (!event || !event.id || !event.tenantId || !event.branchId) {
      console.error("[REPLICATION_GATEWAY] Dropped replication event with missing identity/scope.");
      return;
    }

    const originSessionId = event.originSessionId;
    const scope = event.scope;

    await Promise.all(Array.from(this.activeSockets.values()).map(async (ws) => {
      try {
        if (!ws.session || ws.readyState !== WebSocket.OPEN) return;

        // Membership revocation must take effect before the next event is delivered.
        // Do not rely on a time-based authorization cache for outbound tenant data.
        const valid = await this.revalidateSession(ws);
        if (!valid || ws.readyState !== WebSocket.OPEN || !ws.session) return;

        if (ws.session.tenantId !== event.tenantId) return;
        if (originSessionId && ws.session.sessionId === originSessionId) return;

        if (channel.startsWith("branch:")) {
          const targetBranchId = channel.slice("branch:".length);
          if (!targetBranchId) return;
          if (ws.session.branchId !== targetBranchId) {
            if (!ws.session.canViewAllBranches) return;
            const canViewTargetBranch = await AuthorizationService.can(
              { userId: ws.session.userId, tenantId: ws.session.tenantId, role: ws.session.role },
              "sync.view",
              { tenantId: ws.session.tenantId, branchId: targetBranchId, allowCrossBranchSync: true, bypassCache: true }
            );
            if (!canViewTargetBranch) return;
          }
        } else if (channel === "group:all") {
          if (scope === "SAME_BRANCH") {
            if (ws.session.branchId !== event.branchId) {
              if (!ws.session.canViewAllBranches) return;
              const canViewOriginBranch = await AuthorizationService.can(
                { userId: ws.session.userId, tenantId: ws.session.tenantId, role: ws.session.role },
                "sync.view",
                { tenantId: ws.session.tenantId, branchId: event.branchId, allowCrossBranchSync: true, bypassCache: true }
              );
              if (!canViewOriginBranch) return;
            }
          } else if (!ws.session.canViewAllBranches) {
            return;
          }
        } else {
          return;
        }

        if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
          try { ws.terminate(); } catch { /* noop */ }
          return;
        }

        try { ws.send(JSON.stringify({ type: "ReplicationEvent", event })); } catch { /* noop */ }
      } catch (error: any) {
        console.error("[REPLICATION_GATEWAY] Event authorization failed closed:", error?.message ?? error);
      }
    }));
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  static getActiveSessions(
    tenantId: string,
    branchId: string | null,
    includeAllBranches = false,
  ): ClientConnectionInfo[] {
    if (!tenantId) return [];
    return Array.from(this.activeSockets.values())
      .filter((ws) => {
        const session = ws.session;
        if (!session || session.tenantId !== tenantId) return false;
        if (includeAllBranches) return true;
        return Boolean(branchId && session.branchId === branchId);
      })
      .map((ws) => ({ ...ws.session! }));
  }

  static getSessionsForUser(userId: string): ClientConnectionInfo[] {
    const ids = this.sessionsByUser.get(userId);
    if (!ids) return [];
    return Array.from(ids).map(sid => this.activeSockets.get(sid)?.session).filter(Boolean) as ClientConnectionInfo[];
  }

  static disconnectUser(userId: string, code = 1000, reason = "Logged out"): number {
    const ids = this.sessionsByUser.get(userId);
    if (!ids) return 0;
    let closed = 0;
    ids.forEach((sid) => {
      const ws = this.activeSockets.get(sid);
      if (ws) { try { ws.close(code, reason); closed += 1; } catch { /* noop */ } }
    });
    return closed;
  }

  private static extractTokenFromCookies(cookieString?: string): string | null {
    if (!cookieString) return null;
    for (const raw of cookieString.split(";")) {
      const cookie = raw.trim();
      const eqIdx = cookie.indexOf("=");
      if (eqIdx === -1) continue;
      if (cookie.slice(0, eqIdx).trim() !== "token") continue;
      const value = cookie.slice(eqIdx + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
    return null;
  }
        }
