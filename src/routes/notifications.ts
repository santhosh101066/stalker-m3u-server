import { ServerRoute } from "@hapi/hapi";
import { notificationService } from "@/services/NotificationService";

export const notificationRoutes: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/notifications",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user;
        if (!user?.userId) return h.response({ error: "Unauthorized" }).code(401);
        const data = await notificationService.listForUser(user.userId);
        return h.response({ success: true, ...data });
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed to load notifications" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/notifications/{id}/read",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user;
        if (!user?.userId) return h.response({ error: "Unauthorized" }).code(401);
        const id = parseInt(request.params.id, 10);
        if (Number.isNaN(id)) return h.response({ error: "Invalid ID" }).code(400);
        const ok = await notificationService.markRead(id, user.userId);
        return h.response({ success: ok });
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/notifications/read-all",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user;
        if (!user?.userId) return h.response({ error: "Unauthorized" }).code(401);
        await notificationService.markAllRead(user.userId);
        return h.response({ success: true });
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed" }).code(500);
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/notifications/{id}",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user;
        if (!user?.userId) return h.response({ error: "Unauthorized" }).code(401);
        const id = parseInt(request.params.id, 10);
        if (Number.isNaN(id)) return h.response({ error: "Invalid ID" }).code(400);
        const ok = await notificationService.dismiss(id, user.userId);
        return h.response({ success: ok });
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed to dismiss notification" }).code(500);
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/notifications",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user;
        if (!user?.userId) return h.response({ error: "Unauthorized" }).code(401);
        await notificationService.clearAll(user.userId);
        return h.response({ success: true });
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed to clear notifications" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/admin/notifications",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user;
        if (!user || user.role !== "admin") {
          return h.response({ error: "Forbidden" }).code(403);
        }
        const body = (request.payload as any) || {};
        const title = String(body.title || "").trim();
        const message = String(body.message || "").trim();
        if (!title || !message) {
          return h.response({ error: "Title and message are required" }).code(400);
        }
        const created = await notificationService.create({
          userId: body.userId ?? null,
          type: body.type || "info",
          title,
          message,
        });
        return h.response({ success: true, notification: created });
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed to send notification" }).code(500);
      }
    },
  },
];
