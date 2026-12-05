import { Op } from "sequelize";
import { Notification, type NotificationType } from "@/models/Notification";
import { socketService } from "@/services/SocketService";
import { logger } from "@/utils/logger";

export interface CreateNotificationInput {
  userId?: number | null;
  type?: NotificationType;
  title: string;
  message: string;
  meta?: Record<string, any> | null;
}

class NotificationService {
  public async create(input: CreateNotificationInput) {
    const record = await Notification.create({
      userId: input.userId ?? null,
      type: input.type || "info",
      title: input.title,
      message: input.message,
      meta: input.meta ?? null,
      readBy: [],
      dismissedBy: [],
    });

    const payload = {
      id: record.id,
      userId: record.userId,
      type: record.type,
      title: record.title,
      message: record.message,
      meta: record.meta,
      createdAt: record.createdAt,
    };

    socketService.broadcastNotification(payload);
    logger.info(`[Notification] Emitted "${record.title}" (type=${record.type}, userId=${record.userId ?? "all"})`);
    return payload;
  }

  public async listForUser(userId: number, limit = 30) {
    const rows = await Notification.findAll({
      where: {
        [Op.or]: [{ userId: null }, { userId }],
      },
      order: [["createdAt", "DESC"]],
      limit: Math.max(limit * 3, 100),
    });

    const userKey = String(userId);
    const items = rows
      .filter((row) => {
        const dismissedBy = Array.isArray(row.dismissedBy) ? row.dismissedBy : [];
        return !dismissedBy.includes(userKey);
      })
      .slice(0, limit)
      .map((row) => {
        const readBy = Array.isArray(row.readBy) ? row.readBy : [];
        return {
          id: row.id,
          userId: row.userId,
          type: row.type,
          title: row.title,
          message: row.message,
          meta: row.meta,
          isRead: readBy.includes(userKey),
          createdAt: row.createdAt,
        };
      });

    const unreadCount = items.filter((i) => !i.isRead).length;
    return { items, unreadCount };
  }

  public async markRead(id: number, userId: number) {
    const row = await Notification.findByPk(id);
    if (!row) return false;
    if (row.userId !== null && row.userId !== userId) return false;

    const userKey = String(userId);
    const readBy = Array.isArray(row.readBy) ? [...row.readBy] : [];
    if (!readBy.includes(userKey)) {
      readBy.push(userKey);
      row.readBy = readBy;
      await row.save();
    }
    return true;
  }

  public async markAllRead(userId: number) {
    const rows = await Notification.findAll({
      where: {
        [Op.or]: [{ userId: null }, { userId }],
      },
    });
    const userKey = String(userId);
    for (const row of rows) {
      const readBy = Array.isArray(row.readBy) ? [...row.readBy] : [];
      if (!readBy.includes(userKey)) {
        readBy.push(userKey);
        row.readBy = readBy;
        await row.save();
      }
    }
  }

  public async dismiss(id: number, userId: number) {
    const row = await Notification.findByPk(id);
    if (!row) return false;
    if (row.userId !== null && row.userId !== userId) return false;

    const userKey = String(userId);
    const dismissedBy = Array.isArray(row.dismissedBy) ? [...row.dismissedBy] : [];
    const readBy = Array.isArray(row.readBy) ? [...row.readBy] : [];
    let changed = false;

    if (!dismissedBy.includes(userKey)) {
      dismissedBy.push(userKey);
      row.dismissedBy = dismissedBy;
      changed = true;
    }
    if (!readBy.includes(userKey)) {
      readBy.push(userKey);
      row.readBy = readBy;
      changed = true;
    }
    if (changed) {
      await row.save();
    }
    return true;
  }

  public async clearAll(userId: number) {
    const rows = await Notification.findAll({
      where: {
        [Op.or]: [{ userId: null }, { userId }],
      },
    });
    const userKey = String(userId);
    for (const row of rows) {
      const dismissedBy = Array.isArray(row.dismissedBy) ? [...row.dismissedBy] : [];
      const readBy = Array.isArray(row.readBy) ? [...row.readBy] : [];
      let changed = false;
      if (!dismissedBy.includes(userKey)) {
        dismissedBy.push(userKey);
        row.dismissedBy = dismissedBy;
        changed = true;
      }
      if (!readBy.includes(userKey)) {
        readBy.push(userKey);
        row.readBy = readBy;
        changed = true;
      }
      if (changed) {
        await row.save();
      }
    }
  }
}

export const notificationService = new NotificationService();
