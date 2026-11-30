import { DurableObject } from "cloudflare:workers";

type User = {
  id: string;
  number: number;
  label: string;
  displayName?: string;
  phone?: string;
  createdAt: number;
  isOnline?: boolean;
};

type UserRow = {
  id: string;
  number: number;
  label: string;
  display_name: string | null;
  phone: string | null;
  created_at: number;
};

type RegistrationProfile = {
  displayName?: string;
  phone?: string;
};

type ChatMessage = {
  id: string;
  from: string;
  to: string;
  kind: "text" | "image";
  text: string;
  mediaData?: string;
  mediaName?: string;
  mediaType?: string;
  createdAt: number;
};

type SocketAttachment = { userId: string };

interface Env {
  CHAT_ROOM: DurableObjectNamespace<ChatRoom>;
}

const jsonHeaders = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type",
  "cache-control": "no-store",
};

function json(data: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { ...jsonHeaders, ...(init.headers || {}) },
  });
}

function room(env: Env) {
  return env.CHAT_ROOM.getByName("whatsapp-lobby");
}

function tokenFrom(request: Request) {
  return request.headers.get("x-device-token")?.trim() || "";
}

const SMOKING_WORD_PATTERN = /(?:темек|шылым|сигарет|сигар|вейп|vape|кальян|никотин|табак|tobacco|smok|курить|курю|курит|курил)\p{L}*/giu;

function sanitizeMessageText(text: string) {
  return text.replace(SMOKING_WORD_PATTERN, "sm");
}

export class ChatRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          number INTEGER UNIQUE NOT NULL,
          label TEXT NOT NULL,
          display_name TEXT,
          phone TEXT,
          created_at INTEGER NOT NULL
        )
      `);
      for (const statement of [
        "ALTER TABLE users ADD COLUMN display_name TEXT",
        "ALTER TABLE users ADD COLUMN phone TEXT",
      ]) {
        try { this.ctx.storage.sql.exec(statement); } catch { /* column already exists */ }
      }
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          sender_id TEXT NOT NULL,
          recipient_id TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )
      `);
      for (const statement of [
        "ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'",
        "ALTER TABLE messages ADD COLUMN media_data TEXT",
        "ALTER TABLE messages ADD COLUMN media_name TEXT",
        "ALTER TABLE messages ADD COLUMN media_type TEXT",
      ]) {
        try { this.ctx.storage.sql.exec(statement); } catch { /* column already exists */ }
      }
      this.ctx.storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS messages_pair ON messages(sender_id, recipient_id, created_at)",
      );
    });
  }

  register(deviceToken: string, profile: RegistrationProfile = {}): User {
    const token = deviceToken.trim();
    if (!token || token.length > 160) throw new Error("Құрылғы кілті жарамсыз");

    const existing = this.ctx.storage.sql
      .exec<UserRow>(
        "SELECT id, number, label, display_name, phone, created_at FROM users WHERE id = ?",
        token,
      )
      .toArray()[0];

    if (existing) {
      const displayName = profile.displayName?.trim().slice(0, 80) || existing.display_name || null;
      const phone = profile.phone?.trim().slice(0, 24) || existing.phone || null;
      if (displayName !== existing.display_name || phone !== existing.phone) {
        this.ctx.storage.sql.exec(
          "UPDATE users SET display_name = ?, phone = ? WHERE id = ?",
          displayName,
          phone,
          token,
        );
        return this.toUser({ ...existing, display_name: displayName, phone });
      }
      return this.toUser(existing);
    }

    const maxNumber = this.ctx.storage.sql
      .exec<{ max_number: number | null }>("SELECT MAX(number) AS max_number FROM users")
      .one().max_number;
    const number = Math.max(100000, maxNumber ?? 99999) + 1;
    const label = `WA-${number}`;
    const createdAt = Date.now();

    this.ctx.storage.sql.exec(
      "INSERT INTO users (id, number, label, display_name, phone, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      token,
      number,
      label,
      profile.displayName?.trim().slice(0, 80) || null,
      profile.phone?.trim().slice(0, 24) || null,
      createdAt,
    );

    return {
      id: token,
      number,
      label,
      displayName: profile.displayName?.trim().slice(0, 80) || undefined,
      phone: profile.phone?.trim().slice(0, 24) || undefined,
      createdAt,
      isOnline: false,
    };
  }

  listUsers(): User[] {
    const online = new Set(
      this.ctx
        .getWebSockets()
        .map((socket) => (socket.deserializeAttachment() as SocketAttachment | null)?.userId)
        .filter((id): id is string => Boolean(id)),
    );
    const rows = this.ctx.storage.sql
      .exec<UserRow>(
        "SELECT id, number, label, display_name, phone, created_at FROM users ORDER BY number ASC",
      )
      .toArray();
    return rows.map((row) => ({ ...this.toUser(row), isOnline: online.has(row.id) }));
  }

  history(userId: string, peerId: string): ChatMessage[] {
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        sender_id: string;
        recipient_id: string;
        kind: string | null;
        text: string;
        media_data: string | null;
        media_name: string | null;
        media_type: string | null;
        created_at: number;
      }>(
        `SELECT id, sender_id, recipient_id, kind, text, media_data, media_name, media_type, created_at
         FROM messages
         WHERE (sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)
         ORDER BY created_at ASC LIMIT 100`,
        userId,
        peerId,
        peerId,
        userId,
      )
      .toArray();
    return rows.map((row) => this.toMessage(row));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket қосылымы қажет" }, { status: 426 });
    }

    const userId = new URL(request.url).searchParams.get("user")?.trim() || "";
    if (!userId || !this.userExists(userId)) {
      return json({ error: "Пайдаланушы табылмады" }, { status: 401 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment({ userId } satisfies SocketAttachment);
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "ready", user: this.userById(userId), users: this.listUsers() }));
    this.broadcastUsers();

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer) {
    const attachment = socket.deserializeAttachment() as SocketAttachment | null;
    const userId = attachment?.userId;
    if (!userId) return;

    let payload: { type?: string; to?: string; text?: string; data?: string; name?: string; mimeType?: string };
    try {
      payload = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      socket.send(JSON.stringify({ type: "error", message: "Хабар форматы жарамсыз" }));
      return;
    }

    if (payload.type === "users") {
      socket.send(JSON.stringify({ type: "users", users: this.listUsers() }));
      return;
    }
    if (payload.type === "history" && payload.to) {
      socket.send(JSON.stringify({ type: "history", with: payload.to, messages: this.history(userId, payload.to) }));
      return;
    }
    const isTextMessage = payload.type === "message";
    const isImageMessage = payload.type === "image";
    if (!payload.to || (!isTextMessage && !isImageMessage)) return;
    if (isTextMessage && !payload.text?.trim()) return;

    const recipient = this.userById(payload.to);
    if (!recipient) {
      socket.send(JSON.stringify({ type: "error", message: "Бұл нөмір енді жоқ" }));
      return;
    }

    const imageData = payload.data?.trim() || "";
    if (isImageMessage && (!/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(imageData) || imageData.length > 1200000)) {
      socket.send(JSON.stringify({ type: "error", message: "Фото тым үлкен немесе жарамсыз" }));
      return;
    }
    const text = isImageMessage ? "Фото" : sanitizeMessageText(payload.text?.trim() || "").slice(0, 2000);
    const message: ChatMessage = {
      id: crypto.randomUUID(),
      from: userId,
      to: recipient.id,
      kind: isImageMessage ? "image" : "text",
      text,
      mediaData: isImageMessage ? imageData : undefined,
      mediaName: isImageMessage ? (payload.name?.trim().slice(0, 120) || "Фото") : undefined,
      mediaType: isImageMessage ? (payload.mimeType?.trim() || "image/jpeg") : undefined,
      createdAt: Date.now(),
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO messages (id, sender_id, recipient_id, kind, text, media_data, media_name, media_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      message.id,
      message.from,
      message.to,
      message.kind,
      message.text,
      message.mediaData ?? null,
      message.mediaName ?? null,
      message.mediaType ?? null,
      message.createdAt,
    );
    this.sendToUsers([message.from, message.to], { type: "message", message });
  }

  webSocketClose() {
    this.broadcastUsers();
  }

  webSocketError() {
    this.broadcastUsers();
  }

  private userExists(id: string) {
    return Boolean(this.userById(id));
  }

  private userById(id: string): User | null {
    const row = this.ctx.storage.sql
      .exec<UserRow>(
        "SELECT id, number, label, display_name, phone, created_at FROM users WHERE id = ?",
        id,
      )
      .toArray()[0];
    return row ? this.toUser(row) : null;
  }

  private toUser(row: UserRow): User {
    return {
      id: row.id,
      number: row.number,
      label: row.label,
      displayName: row.display_name || undefined,
      phone: row.phone || undefined,
      createdAt: row.created_at,
    };
  }

  private toMessage(row: {
    id: string;
    sender_id: string;
    recipient_id: string;
    kind: string | null;
    text: string;
    media_data: string | null;
    media_name: string | null;
    media_type: string | null;
    created_at: number;
  }): ChatMessage {
    return {
      id: row.id,
      from: row.sender_id,
      to: row.recipient_id,
      kind: row.kind === "image" ? "image" : "text",
      text: sanitizeMessageText(row.text),
      mediaData: row.media_data || undefined,
      mediaName: row.media_name || undefined,
      mediaType: row.media_type || undefined,
      createdAt: row.created_at,
    };
  }

  private sendToUsers(userIds: string[], payload: unknown) {
    const allowed = new Set(userIds);
    const encoded = JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets()) {
      const userId = (socket.deserializeAttachment() as SocketAttachment | null)?.userId;
      if (userId && allowed.has(userId)) socket.send(encoded);
    }
  }

  private broadcastUsers() {
    const encoded = JSON.stringify({ type: "users", users: this.listUsers() });
    for (const socket of this.ctx.getWebSockets()) socket.send(encoded);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: jsonHeaders });
    if (url.pathname === "/api/health") return json({ ok: true, service: "whatsapp-chat-api" });

    const stub = room(env);
    if (url.pathname === "/api/register" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        deviceToken?: string;
        displayName?: string;
        phone?: string;
      };
      try {
        const user = await stub.register(body.deviceToken || tokenFrom(request), {
          displayName: body.displayName,
          phone: body.phone,
        });
        return json({ user });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : "Тіркелу сәтсіз аяқталды" }, { status: 400 });
      }
    }
    if (url.pathname === "/api/users" && request.method === "GET") {
      return json({ users: await stub.listUsers() });
    }
    if (url.pathname === "/ws") return stub.fetch(request);
    return json({ error: "Маршрут табылмады" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
