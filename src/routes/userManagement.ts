import { ServerRoute } from "@hapi/hapi";
import { User } from "../models/User";
import { ErrorReport } from "../models/ErrorReport";
import { authCheck } from "../utils/jwt";
import { hashPassword } from "../utils/password";
import { sendUserApprovedEmail, sendUserInvitationEmail, sendIssueResolvedEmail } from "@/utils/email";

export const userManagementRoutes: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/admin/users",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload || userPayload.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }

      try {
        const users = await User.findAll({
          order: [["createdAt", "DESC"]]
        });
        return users.map((u) => {
          const json: any = u.toJSON();
          return {
            ...json,
            lastActiveAt: json.preferences?.lastActiveAt || null,
          };
        });
      } catch (error: any) {
        console.error("Error listing users:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/admin/users",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload || userPayload.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }

      try {
        const payload = request.payload as any;
        const { email, name, role, isActive, password, allowAdult, sendInvite } = payload;

        if (!email || !name) {
          return h.response({ error: "Email and Name are required" }).code(400);
        }

        const normalizedEmail = email.toLowerCase().trim();

        const existing = await User.findOne({ where: { email: normalizedEmail } });
        if (existing) {
          return h.response({ error: "User with this email already exists" }).code(400);
        }

        let passwordFields = {};
        if (password && password.trim().length >= 6) {
          const { hash, salt } = hashPassword(password);
          passwordFields = { passwordHash: hash, salt };
        } else if (password) {
          return h.response({ error: "Password must be at least 6 characters" }).code(400);
        }

        const newUser = await User.create({
          email: normalizedEmail,
          name: name.trim(),
          role: role || "user",
          isActive: isActive !== undefined ? !!isActive : true,
          preferences: {
            preferredContentType: "movie",
            favorites: [],
            recentChannels: [],
            videoFitMode: "contain",
            allowAdult: allowAdult !== undefined ? !!allowAdult : false,
          },
          ...passwordFields
        });

        // If admin opted to send an invitation email
        if (sendInvite) {
          const proto = request.headers["x-forwarded-proto"] || "http";
          const host = request.info.host || "stalker.sanpot.in";
          const portalUrl = `${proto}://${host}`;

          sendUserInvitationEmail(
            newUser.name,
            newUser.email,
            portalUrl,
            password ? password.trim() : undefined
          ).catch(err => {
            console.error("Failed to send user invitation email:", err);
          });
        }

        // Don't return credentials fields in response
        const resUser = newUser.toJSON() as any;
        delete resUser.passwordHash;
        delete resUser.salt;
        return resUser;
      } catch (error: any) {
        console.error("Error creating user:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "PUT",
    path: "/api/admin/users/{id}",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload || userPayload.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }

      try {
        const id = request.params.id;
        const payload = request.payload as any;
        const { name, role, isActive, password, allowAdult } = payload;

        const user = await User.findByPk(id);
        if (!user) {
          return h.response({ error: "User not found" }).code(404);
        }

        if (Number(user.id) === Number(userPayload.userId)) {
          if (isActive === false) {
            return h.response({ error: "You cannot disable your own account" }).code(400);
          }
          if (role && role !== "admin") {
            return h.response({ error: "You cannot change your own admin role" }).code(400);
          }
        }

        // Check if the user is being newly approved
        const wasInactive = !user.isActive;
        const isBeingActivated = isActive === true;
        const isNewlyApproved = wasInactive && isBeingActivated;

        if (name !== undefined) user.name = name.trim();
        if (role !== undefined) user.role = role;
        if (isActive !== undefined) user.isActive = !!isActive;

        if (allowAdult !== undefined) {
          user.preferences = {
            ...user.preferences,
            allowAdult: !!allowAdult,
          };
          user.changed("preferences", true);
        }

        if (password) {
          if (password.trim().length < 6) {
            return h.response({ error: "Password must be at least 6 characters" }).code(400);
          }
          const { hash, salt } = hashPassword(password);
          user.passwordHash = hash;
          user.salt = salt;
        }

        await user.save();

        // Trigger the approval email if the status changed from inactive to active
        if (isNewlyApproved) {
          sendUserApprovedEmail(user.name, user.email).catch(err => {
            console.error("Failed to send user approval email after admin update:", err);
          });
        }

        const resUser = user.toJSON() as any;
        delete resUser.passwordHash;
        delete resUser.salt;
        return resUser;
      } catch (error: any) {
        console.error("Error updating user:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/admin/users/{id}",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload || userPayload.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }

      try {
        const id = request.params.id;

        const user = await User.findByPk(id);
        if (!user) {
          return h.response({ error: "User not found" }).code(404);
        }

        // Prevent admin from deleting themselves
        if (Number(user.id) === Number(userPayload.userId)) {
          return h.response({ error: "You cannot delete your own account" }).code(400);
        }

        await user.destroy();
        return { success: true, message: "User deleted successfully" };
      } catch (error: any) {
        console.error("Error deleting user:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/admin/users/{id}/invite",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload || userPayload.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }

      try {
        const id = request.params.id;
        const user = await User.findByPk(id);
        if (!user) {
          return h.response({ error: "User not found" }).code(404);
        }

        const proto = request.headers["x-forwarded-proto"] || "http";
        const host = request.info.host || "stalker.sanpot.in";
        const portalUrl = `${proto}://${host}`;

        const sent = await sendUserInvitationEmail(user.name, user.email, portalUrl);
        if (!sent) {
          return h.response({ error: "Failed to send invitation email. Check mail server configuration." }).code(500);
        }

        return { success: true, message: `Invitation sent to ${user.email}` };
      } catch (error: any) {
        console.error("Error sending invitation:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/admin/error-reports",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload || userPayload.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }

      try {
        const reports = await ErrorReport.findAll({
          order: [["createdAt", "DESC"]],
          limit: 100,
        });
        return reports;
      } catch (error: any) {
        console.error("Error listing error reports:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "PATCH",
    path: "/api/admin/error-reports/{id}",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload || userPayload.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }

      try {
        const id = request.params.id;
        const report = await ErrorReport.findByPk(id);
        if (!report) {
          return h.response({ error: "Report not found" }).code(404);
        }

        const payload = (request.payload || {}) as any;
        const { status, resolutionNotes, sendEmail } = payload;

        if (status) report.status = status;
        if (resolutionNotes !== undefined) report.resolutionNotes = resolutionNotes;
        if (status === "resolved") report.resolvedAt = new Date();

        await report.save();

        let emailSent = false;
        // If marked as resolved and sendEmail flag is true (or user has email), notify user
        if (status === "resolved" && sendEmail !== false && report.userEmail) {
          emailSent = await sendIssueResolvedEmail({
            userEmail: report.userEmail,
            userName: report.userName,
            errorTitle: report.errorTitle,
            mediaTitle: report.mediaInfo?.title,
            resolutionNotes: report.resolutionNotes,
          });
        }

        return {
          success: true,
          report,
          emailSent,
          message: emailSent
            ? `Report marked as ${status} and resolution email sent to ${report.userEmail}.`
            : `Report updated to ${status}.`,
        };
      } catch (error: any) {
        console.error("Error updating error report:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/admin/error-reports/{id}",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload || userPayload.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }

      try {
        const id = request.params.id;
        const report = await ErrorReport.findByPk(id);
        if (!report) {
          return h.response({ error: "Report not found" }).code(404);
        }

        await report.destroy();
        return { success: true, message: "Report deleted successfully" };
      } catch (error: any) {
        console.error("Error deleting error report:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
];
