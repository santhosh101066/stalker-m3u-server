import { ServerRoute } from "@hapi/hapi";
import { aiChatService, type ChatTurnMessage } from "@/services/AiChatService";

export const aiChatRoutes: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/ai/status",
    handler: async (_request, h) => {
      return h.response({
        success: true,
        configured: aiChatService.isConfigured(),
        model: aiChatService.getModel(),
      });
    },
  },
  {
    method: "POST",
    path: "/api/ai/chat",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user;
        if (!user?.userId) {
          return h.response({ error: "Unauthorized" }).code(401);
        }

        const body = (request.payload as any) || {};
        const messages: ChatTurnMessage[] = Array.isArray(body.messages)
          ? body.messages
          : [];

        if (messages.length === 0) {
          return h.response({ error: "messages array is required" }).code(400);
        }

        const result = await aiChatService.chat({
          userId: user.userId,
          role: user.role || "user",
          messages,
        });

        return h.response({
          success: true,
          ...result,
        });
      } catch (err: any) {
        const status = err?.response?.status;
        const msg =
          err?.response?.data?.detail ||
          err?.response?.data?.message ||
          err?.message ||
          "AI chat failed";
        return h
          .response({ error: msg })
          .code(status && status >= 400 && status < 500 ? status : 500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/ai/diagnose-issue",
    handler: async (request, h) => {
      try {
        const body = (request.payload as any) || {};
        const errorTitle = String(body.errorTitle || "").trim();
        const errorDescription = String(body.errorDescription || "").trim();
        if (!errorTitle && !errorDescription) {
          return h.response({ error: "errorTitle or errorDescription is required" }).code(400);
        }
        const diagnosis = await aiChatService.diagnoseIssue({
          errorTitle,
          errorDescription,
          mediaInfo: body.mediaInfo || null,
        });
        return h.response({ success: true, diagnosis });
      } catch (err: any) {
        return h.response({ error: err?.message || "Diagnosis failed" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/ai/chat/stream",
    handler: async (request, h) => {
      const user = (request.plugins as any).user;
      if (!user?.userId) {
        return h.response({ error: "Unauthorized" }).code(401);
      }

      const body = (request.payload as any) || {};
      const messages: ChatTurnMessage[] = Array.isArray(body.messages)
        ? body.messages
        : [];

      if (messages.length === 0) {
        return h.response({ error: "messages array is required" }).code(400);
      }

      const rawRes = request.raw.res;
      const origin = request.headers.origin || "*";
      rawRes.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        Vary: "Origin",
      });
      if (typeof (rawRes as any).flushHeaders === "function") {
        (rawRes as any).flushHeaders();
      }

      const sendSse = (event: string, data: any) => {
        if (!rawRes.writableEnded) {
          rawRes.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        }
      };

      aiChatService
        .chatStream({
          userId: user.userId,
          role: user.role || "user",
          messages,
          onEvent: sendSse,
        })
        .catch((err: any) => {
          sendSse("error", {
            message: err?.message || "AI streaming failed",
          });
        })
        .finally(() => {
          if (!rawRes.writableEnded) {
            rawRes.end();
          }
        });

      return h.abandon;
    },
  },
];
