import nodemailer from "nodemailer";

/**
 * Sends an email notification to the ADMIN_EMAIL when a new user registers and is pending approval.
 */
export async function sendAdminApprovalRequest(name: string, email: string): Promise<void> {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) {
    console.warn("SMTP Warning: ADMIN_EMAIL is not configured. Approval email skipped.");
    return;
  }

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Stalker Portal" <${user}>`;

  if (!host || !user || !pass) {
    console.warn("SMTP Warning: Mail server host/user/pass is not configured. Approval email skipped.");
    return;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465, // true for 465, false for other ports
    auth: {
      user,
      pass,
    },
  });

  const mailOptions = {
    from,
    to: adminEmail,
    subject: `Approval Request: New User - ${name}`,
    text: `A new user has registered and is pending approval:\n\nName: ${name}\nEmail: ${email}\n\nPlease sign in to the Admin Panel and activate their profile.`,
    html: `<div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 500px; border: 1px solid #e2e8f0; border-radius: 12px;">
      <h2 style="color: #4f46e5; margin-top: 0;">Access Request Pending</h2>
      <p>A new user has signed up and is waiting for your authorization:</p>
      <div style="background-color: #f8fafc; padding: 16px; border-radius: 8px; margin: 16px 0;">
        <p style="margin: 0 0 8px 0;"><strong>Name:</strong> ${name}</p>
        <p style="margin: 0;"><strong>Email:</strong> ${email}</p>
      </div>
      <p style="font-size: 14px; color: #64748b; line-height: 1.5;">
        Please log in to the portal as an administrator, go to <strong>Admin Panel -> Users</strong>, and toggle their status to <strong>Active</strong> to approve their access.
      </p>
    </div>`,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Approval request email sent to admin: ${adminEmail}`);
  } catch (error) {
    console.error("Failed to send approval request email:", error);
  }
};

export interface FeedbackReport {
  user?: { id?: number; name?: string; email?: string } | null;
  type: "feedback" | "idea" | "rating";
  rating?: number;
  subject?: string;
  message: string;
  deviceInfo?: {
    userAgent?: string;
    platform?: string;
    isTizen?: boolean;
    appUrl?: string;
  };
}

/**
 * Sends user feedback, feature ideas, and ratings to ADMIN_EMAIL.
 */
export async function sendFeedbackEmail(feedback: FeedbackReport): Promise<boolean> {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) {
    console.warn("SMTP Warning: ADMIN_EMAIL is not configured. Feedback email skipped.");
    return false;
  }

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Stalker Portal" <${user}>`;

  if (!host || !user || !pass) {
    console.warn("SMTP Warning: Mail server not configured. Feedback email skipped.");
    return false;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  const typeLabels: Record<string, string> = {
    feedback: "💬 User Feedback",
    idea: "💡 Feature Idea / Suggestion",
    rating: "⭐ App Rating & Review",
  };

  const badgeColor = feedback.type === "idea" ? "#8b5cf6" : feedback.type === "rating" ? "#eab308" : "#3b82f6";
  const userIdentifier = feedback.user?.email || feedback.user?.name || "Anonymous User";
  const stars = feedback.rating ? "★".repeat(feedback.rating) + "☆".repeat(5 - feedback.rating) : "";

  const mailOptions = {
    from,
    to: adminEmail,
    subject: `[Portal ${typeLabels[feedback.type] || "Feedback"}] from ${feedback.user?.name || userIdentifier}`,
    text: `Type: ${feedback.type}\nUser: ${userIdentifier}\nRating: ${feedback.rating || "N/A"}/5\nSubject: ${feedback.subject || "No subject"}\n\nMessage:\n${feedback.message}\n\nDevice: ${feedback.deviceInfo?.userAgent || "Unknown"}`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 24px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
        <div style="display: flex; align-items: center; margin-bottom: 20px;">
          <span style="background-color: ${badgeColor}; color: white; padding: 4px 12px; border-radius: 9999px; font-size: 12px; font-weight: bold; text-transform: uppercase; letter-spacing: 0.5px;">
            ${typeLabels[feedback.type] || "Feedback"}
          </span>
        </div>

        <h2 style="color: #0f172a; margin-top: 0; margin-bottom: 8px; font-size: 20px;">
          ${escapeHtml(feedback.subject || "New Feedback Received")}
        </h2>

        ${feedback.rating ? `
        <div style="background-color: #fefce8; border: 1px solid #fef08a; border-radius: 10px; padding: 12px 16px; margin-bottom: 16px;">
          <span style="font-size: 18px; color: #ca8a04; font-weight: bold;">${stars}</span>
          <span style="margin-left: 8px; font-size: 14px; font-weight: 600; color: #854d0e;">(${feedback.rating} / 5 Stars)</span>
        </div>` : ""}

        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; margin-bottom: 20px;">
          <h3 style="font-size: 13px; text-transform: uppercase; letter-spacing: 0.5px; color: #64748b; margin-top: 0; margin-bottom: 8px;">User Message</h3>
          <p style="margin: 0; font-size: 15px; line-height: 1.6; color: #1e293b; white-space: pre-wrap;">${escapeHtml(feedback.message)}</p>
        </div>

        <div style="background-color: #f1f5f9; border-radius: 10px; padding: 12px 16px; font-size: 13px; color: #475569;">
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 4px 0; width: 100px; color: #64748b;"><strong>Submitted by:</strong></td>
              <td style="padding: 4px 0; color: #0f172a; font-weight: 600;">${escapeHtml(userIdentifier)}</td>
            </tr>
            <tr>
              <td style="padding: 4px 0; color: #64748b;"><strong>Device:</strong></td>
              <td style="padding: 4px 0; color: #0f172a;">${escapeHtml(feedback.deviceInfo?.userAgent || "Unknown")}</td>
            </tr>
            ${feedback.deviceInfo?.isTizen ? `
            <tr>
              <td style="padding: 4px 0; color: #64748b;"><strong>Smart TV:</strong></td>
              <td style="padding: 4px 0; color: #16a34a; font-weight: bold;">Tizen TV</td>
            </tr>` : ""}
            <tr>
              <td style="padding: 4px 0; color: #64748b;"><strong>Timestamp:</strong></td>
              <td style="padding: 4px 0; color: #64748b;">${new Date().toLocaleString()}</td>
            </tr>
          </table>
        </div>

        <p style="font-size: 12px; color: #94a3b8; margin-top: 20px; text-align: center; border-top: 1px solid #f1f5f9; padding-top: 12px;">
          Stalker Portal • User Voice & Feedback Notification
        </p>
      </div>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Feedback email successfully sent to admin: ${adminEmail}`);
    return true;
  } catch (error) {
    console.error("Failed to send SMTP feedback email:", error);
    return false;
  }
}

export async function sendUserApprovedEmail(name: string, email: string, portalUrl?: string): Promise<void> {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Stalker Portal" <${user}>`;

  if (!host || !user || !pass) {
    console.warn("SMTP Warning: Mail server host/user/pass is not configured. User approval email skipped.");
    return;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465, // true for 465, false for other ports
    auth: {
      user,
      pass,
    },
  });

  const loginUrl = portalUrl || process.env.APP_URL || "https://stalker.sanpot.in";

  const mailOptions = {
    from,
    to: email,
    subject: `Stalker VOD - Your Account is Approved!`,
    text: `Hello ${name},\n\nGreat news! Your account request for the Stalker VOD Portal has been approved by the administrator.\n\nYou can now log in at ${loginUrl} using your email or Google Sign-In.\n\nEnjoy streaming!\n- Stalker Team`,
    html: `<div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 500px; border: 1px solid #e2e8f0; border-radius: 12px;">
      <h2 style="color: #10b981; margin-top: 0;">Account Approved!</h2>
      <p>Hello ${name},</p>
      <p>Great news! Your account request for the <strong>Stalker VOD Portal</strong> has been officially approved by the administrator.</p>
      <div style="background-color: #f8fafc; padding: 16px; border-radius: 8px; margin: 16px 0;">
        <p style="margin: 0 0 12px 0; color: #334155;">
          You can now log in using your registered email credentials or via Google Sign-In to access the platform.
        </p>
        <div style="text-align: center; margin-top: 16px;">
          <a href="${loginUrl}" style="background-color: #3b82f6; color: white; padding: 10px 20px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">
            Open Stalker Portal
          </a>
        </div>
      </div>
      <p style="font-size: 14px; color: #64748b; line-height: 1.5;">
        Get ready to explore the new visual theme and advanced playback engine. Your ultimate streaming experience starts here!
      </p>
      <p style="margin-top: 24px; font-size: 14px; font-weight: bold; color: #333;">
        Enjoy streaming,<br/>Stalker Team
      </p>
    </div>`,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Approval email successfully sent to user: ${email}`);
  } catch (error) {
    console.error("Failed to send SMTP user approval email:", error);
  }
}

/**
 * Sends an invitation email to a newly added user from the admin panel.
 */
export async function sendUserInvitationEmail(name: string, email: string, portalUrl?: string, temporaryPassword?: string): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Stalker Portal" <${user}>`;

  if (!host || !user || !pass) {
    console.warn("SMTP Warning: Mail server host/user/pass is not configured. Invitation email skipped.");
    return false;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: {
      user,
      pass,
    },
  });

  const loginUrl = portalUrl || process.env.APP_URL || "https://stalker.sanpot.in";

  const mailOptions = {
    from,
    to: email,
    subject: `You're invited to join Stalker VOD Portal!`,
    text: `Hello ${name},\n\nYou have been invited to join the Stalker VOD Portal.\n\nPortal URL: ${loginUrl}\nEmail: ${email}${temporaryPassword ? `\nTemporary Password: ${temporaryPassword}` : "\nYou can sign in using Google Sign-In or your password."}\n\nEnjoy streaming!\n- Stalker Team`,
    html: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 24px; color: #1e293b; max-width: 550px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
      <div style="text-align: center; margin-bottom: 24px;">
        <span style="background-color: #3b82f6; color: white; padding: 6px 14px; border-radius: 9999px; font-size: 13px; font-weight: bold; text-transform: uppercase; letter-spacing: 0.5px;">
          Exclusive Invitation
        </span>
        <h2 style="color: #0f172a; margin-top: 16px; margin-bottom: 8px; font-size: 24px; font-weight: 800;">
          Welcome to Stalker VOD
        </h2>
        <p style="color: #64748b; margin: 0; font-size: 15px;">
          You've been authorized access to the private streaming network.
        </p>
      </div>

      <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 24px;">
        <p style="margin: 0 0 12px 0; font-size: 15px; color: #334155;">
          Hello <strong>${escapeHtml(name)}</strong>,
        </p>
        <p style="margin: 0 0 16px 0; font-size: 14px; color: #475569; line-height: 1.5;">
          An administrator has created an active account for you. You can start streaming movies, series, and live TV channels right away.
        </p>

        <div style="background-color: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px 16px; margin-bottom: 16px;">
          <p style="margin: 0 0 6px 0; font-size: 13px; color: #64748b;"><strong>Registered Email:</strong> <span style="color: #0f172a; font-weight: 600;">${escapeHtml(email)}</span></p>
          ${temporaryPassword ? `
          <p style="margin: 0; font-size: 13px; color: #64748b;"><strong>Temporary Password:</strong> <code style="background-color: #f1f5f9; padding: 2px 6px; border-radius: 4px; font-weight: bold; color: #0f172a;">${escapeHtml(temporaryPassword)}</code></p>
          ` : `
          <p style="margin: 0; font-size: 13px; color: #64748b;"><strong>Sign-In Method:</strong> <span style="color: #0f172a;">Google Sign-In or email credentials</span></p>
          `}
        </div>

        <div style="text-align: center; margin-top: 20px;">
          <a href="${loginUrl}" style="background-color: #2563eb; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 10px; font-weight: bold; font-size: 15px; display: inline-block; box-shadow: 0 4px 6px -1px rgba(37, 99, 235, 0.2);">
            Sign In to Portal
          </a>
        </div>
      </div>

      <p style="font-size: 13px; color: #64748b; line-height: 1.5; margin-bottom: 16px;">
        💡 <em>Tip: You can also easily link your Smart TV using the QR code displayed on the TV login screen after signing in on your phone or computer.</em>
      </p>

      <p style="font-size: 12px; color: #94a3b8; margin: 0; text-align: center; border-top: 1px solid #f1f5f9; padding-top: 16px;">
        Stalker VOD Portal • If you were not expecting this invitation, please contact the administrator.
      </p>
    </div>`,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Invitation email successfully sent to user: ${email}`);
    return true;
  } catch (error) {
    console.error("Failed to send SMTP user invitation email:", error);
    return false;
  }
}

export async function sendPasswordResetEmail(name: string, email: string, resetLink: string): Promise<void> {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Stalker Portal" <${user}>`;

  if (!host || !user || !pass) {
    console.warn("SMTP Warning: Mail server host/user/pass is not configured. Password reset email skipped.");
    return;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: {
      user,
      pass,
    },
  });

  const mailOptions = {
    from,
    to: email,
    subject: "Stalker VOD - Reset Your Password",
    text: `Hello ${name},\n\nYou requested a password reset for your Stalker VOD Portal account.\n\nPlease use the following link to reset your password:\n\n${resetLink}\n\nThis link will expire in 1 hour.\n\nIf you did not request this, you can safely ignore this email.\n\nBest regards,\nStalker Team`,
    html: `<div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 500px; border: 1px solid #e2e8f0; border-radius: 12px;">
      <h2 style="color: #4f46e5; margin-top: 0;">Reset Your Password</h2>
      <p>Hello ${name},</p>
      <p>We received a request to reset the password for your account on the <strong>Stalker VOD Portal</strong>.</p>
      <p>Click the button below to choose a new password. This link is valid for 1 hour:</p>
      <div style="text-align: center; margin: 24px 0;">
        <a href="${resetLink}" style="background-color: #4f46e5; color: #fff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold; display: inline-block;">Reset Password</a>
      </div>
      <p style="font-size: 12px; color: #64748b; line-height: 1.5;">
        If you're having trouble clicking the button, copy and paste the URL below into your web browser:<br/>
        <a href="${resetLink}" style="color: #4f46e5;">${resetLink}</a>
      </p>
      <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
      <p style="font-size: 12px; color: #64748b;">
        If you did not request this password reset, please ignore this email. Your password will remain unchanged.
      </p>
    </div>`,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Password reset email successfully sent to: ${email}`);
  } catch (error) {
    console.error("Failed to send SMTP password reset email:", error);
  }
}

export interface ErrorReportData {
  user?: {
    id?: number;
    name?: string;
    email?: string;
  } | null;
  errorTitle?: string;
  errorMessage?: string;
  userComments?: string;
  mediaInfo?: {
    title?: string;
    type?: string;
    id?: string | number;
    streamUrl?: string;
    category?: string;
    provider?: string;
  };
  deviceInfo?: {
    userAgent?: string;
    platform?: string;
    isTizen?: boolean;
    appUrl?: string;
  };
}

export async function sendErrorReportEmail(report: ErrorReportData): Promise<boolean> {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) {
    console.warn("SMTP Warning: ADMIN_EMAIL is not configured. Error report email skipped.");
    return false;
  }

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Stalker Portal" <${user}>`;

  if (!host || !user || !pass) {
    console.warn("SMTP Warning: Mail server host/user/pass is not configured. Error report email skipped.");
    return false;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: {
      user,
      pass,
    },
  });

  const mediaTitle = report.mediaInfo?.title || "Unknown Media";
  const errorHeading = report.errorTitle || "Playback / System Error";
  const userIdentifier = report.user?.email
    ? `${report.user.name || 'User'} (${report.user.email})`
    : "Anonymous / Guest User";

  const mailOptions = {
    from,
    to: adminEmail,
    subject: `🚨 [Error Report] ${errorHeading} - ${mediaTitle}`,
    text: `User Error Report Received:\n\n` +
      `User: ${userIdentifier}\n` +
      `Media: ${mediaTitle} (${report.mediaInfo?.type || 'N/A'})\n` +
      `Error: ${report.errorMessage || 'N/A'}\n` +
      `Comments: ${report.userComments || 'No comments provided'}\n` +
      `Stream URL: ${report.mediaInfo?.streamUrl || 'N/A'}\n` +
      `Device / UA: ${report.deviceInfo?.userAgent || 'N/A'}\n` +
      `Timestamp: ${new Date().toISOString()}`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 24px; color: #1e293b; max-width: 650px; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; margin: 0 auto;">
        <div style="display: flex; align-items: center; border-bottom: 2px solid #fee2e2; padding-bottom: 16px; margin-bottom: 20px;">
          <h2 style="color: #dc2626; margin: 0; font-size: 20px;">🚨 Playback & System Error Report</h2>
        </div>

        <p style="font-size: 15px; line-height: 1.5; color: #334155; margin-bottom: 16px;">
          A user encountered an issue while streaming and submitted a report for investigation:
        </p>

        <!-- User Comments -->
        ${report.userComments ? `
          <div style="background-color: #fef2f2; border-left: 4px solid #ef4444; padding: 14px 18px; border-radius: 6px; margin-bottom: 20px;">
            <div style="font-size: 12px; font-weight: bold; text-transform: uppercase; color: #991b1b; margin-bottom: 4px;">User Comments / Issue Description:</div>
            <div style="font-size: 15px; color: #7f1d1d; font-weight: 500; white-space: pre-wrap;">${escapeHtml(report.userComments)}</div>
          </div>
        ` : ''}

        <!-- Error Details -->
        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
          <h3 style="font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px; color: #475569; margin-top: 0; margin-bottom: 12px;">Error Information</h3>
          <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
            <tr>
              <td style="padding: 6px 0; color: #64748b; width: 120px; vertical-align: top;"><strong>Error Type:</strong></td>
              <td style="padding: 6px 0; color: #dc2626; font-weight: bold;">${escapeHtml(errorHeading)}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #64748b; vertical-align: top;"><strong>Message:</strong></td>
              <td style="padding: 6px 0; color: #0f172a; font-family: monospace; font-size: 13px; background: #f1f5f9; padding: 6px 8px; border-radius: 4px;">${escapeHtml(report.errorMessage || 'No specific error message.')}</td>
            </tr>
          </table>
        </div>

        <!-- Media Details -->
        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
          <h3 style="font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px; color: #475569; margin-top: 0; margin-bottom: 12px;">Media Details</h3>
          <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
            <tr>
              <td style="padding: 6px 0; color: #64748b; width: 120px;"><strong>Title:</strong></td>
              <td style="padding: 6px 0; color: #0f172a; font-weight: 600;">${escapeHtml(mediaTitle)}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #64748b;"><strong>Content Type:</strong></td>
              <td style="padding: 6px 0; color: #0f172a; text-transform: capitalize;">${escapeHtml(report.mediaInfo?.type || 'Unknown')}</td>
            </tr>
            ${report.mediaInfo?.category ? `
            <tr>
              <td style="padding: 6px 0; color: #64748b;"><strong>Category:</strong></td>
              <td style="padding: 6px 0; color: #0f172a;">${escapeHtml(report.mediaInfo.category)}</td>
            </tr>` : ''}
            ${report.mediaInfo?.id ? `
            <tr>
              <td style="padding: 6px 0; color: #64748b;"><strong>Media ID:</strong></td>
              <td style="padding: 6px 0; color: #0f172a;">${escapeHtml(String(report.mediaInfo.id))}</td>
            </tr>` : ''}
            ${report.mediaInfo?.streamUrl ? `
            <tr>
              <td style="padding: 6px 0; color: #64748b; vertical-align: top;"><strong>Stream URL:</strong></td>
              <td style="padding: 6px 0; word-break: break-all; font-family: monospace; font-size: 12px; color: #2563eb;">${escapeHtml(report.mediaInfo.streamUrl)}</td>
            </tr>` : ''}
          </table>
        </div>

        <!-- User & Client Details -->
        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
          <h3 style="font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px; color: #475569; margin-top: 0; margin-bottom: 12px;">Reporter & Client Info</h3>
          <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
            <tr>
              <td style="padding: 6px 0; color: #64748b; width: 120px;"><strong>User:</strong></td>
              <td style="padding: 6px 0; color: #0f172a;">${escapeHtml(userIdentifier)}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #64748b;"><strong>Device / OS:</strong></td>
              <td style="padding: 6px 0; color: #0f172a; word-break: break-word; font-size: 13px;">${escapeHtml(report.deviceInfo?.userAgent || 'Unknown')}</td>
            </tr>
            ${report.deviceInfo?.isTizen ? `
            <tr>
              <td style="padding: 6px 0; color: #64748b;"><strong>Tizen Smart TV:</strong></td>
              <td style="padding: 6px 0; color: #16a34a; font-weight: bold;">Yes</td>
            </tr>` : ''}
            <tr>
              <td style="padding: 6px 0; color: #64748b;"><strong>Report Time:</strong></td>
              <td style="padding: 6px 0; color: #64748b;">${new Date().toLocaleString()}</td>
            </tr>
          </table>
        </div>

        <p style="font-size: 13px; color: #94a3b8; margin-top: 24px; text-align: center; border-top: 1px solid #f1f5f9; padding-top: 16px;">
          Sent automatically from Stalker M3U Server • Diagnostic Report
        </p>
      </div>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Error report email successfully sent to admin: ${adminEmail}`);
    return true;
  } catch (error) {
    console.error("Failed to send SMTP error report email:", error);
    return false;
  }
}

export interface IssueResolvedData {
  userEmail: string;
  userName?: string;
  errorTitle?: string;
  mediaTitle?: string;
  resolutionNotes?: string;
}

export async function sendIssueResolvedEmail(data: IssueResolvedData): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Stalker Portal Support" <${user}>`;

  if (!host || !user || !pass) {
    console.warn("SMTP Warning: Mail server host/user/pass is not configured. Resolution email skipped.");
    return false;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: {
      user,
      pass,
    },
  });

  const mediaTitle = data.mediaTitle || "Reported Media";
  const userGreeting = data.userName ? `Hello ${data.userName},` : "Hello,";

  const mailOptions = {
    from,
    to: data.userEmail,
    subject: `✅ Issue Resolved: ${data.errorTitle || 'Playback Issue'} - ${mediaTitle}`,
    text: `${userGreeting}\n\n` +
      `Great news! The issue you reported regarding "${mediaTitle}" has been resolved by our team.\n\n` +
      (data.resolutionNotes ? `Resolution Notes: ${data.resolutionNotes}\n\n` : '') +
      `You can now resume streaming. Thank you for reporting this issue and helping us improve our service!\n\n` +
      `Best regards,\nStalker Portal Support`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 24px; color: #1e293b; max-width: 600px; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; margin: 0 auto;">
        <div style="display: flex; align-items: center; border-bottom: 2px solid #dcfce7; padding-bottom: 16px; margin-bottom: 20px;">
          <h2 style="color: #16a34a; margin: 0; font-size: 20px;">✅ Issue Resolved!</h2>
        </div>

        <p style="font-size: 15px; line-height: 1.5; color: #334155;">
          ${escapeHtml(userGreeting)}
        </p>

        <p style="font-size: 15px; line-height: 1.5; color: #334155;">
          Great news! The issue you previously reported regarding <strong>${escapeHtml(mediaTitle)}</strong> has been investigated and marked as <strong>resolved</strong>.
        </p>

        ${data.resolutionNotes ? `
          <div style="background-color: #f0fdf4; border-left: 4px solid #22c55e; padding: 14px 18px; border-radius: 6px; margin: 20px 0;">
            <div style="font-size: 12px; font-weight: bold; text-transform: uppercase; color: #15803d; margin-bottom: 4px;">Admin Resolution Notes:</div>
            <div style="font-size: 14px; color: #166534; white-space: pre-wrap;">${escapeHtml(data.resolutionNotes)}</div>
          </div>
        ` : ''}

        <p style="font-size: 15px; line-height: 1.5; color: #334155; margin-top: 20px;">
          You can now return to the app and enjoy your stream without issues. If you still encounter problems, please feel free to submit another report.
        </p>

        <p style="font-size: 15px; line-height: 1.5; color: #334155; margin-top: 24px;">
          Thank you for helping us keep the streams running smoothly!
        </p>

        <p style="font-size: 13px; color: #94a3b8; margin-top: 32px; text-align: center; border-top: 1px solid #f1f5f9; padding-top: 16px;">
          Stalker Portal Team • Automated Notification
        </p>
      </div>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Resolution email sent successfully to ${data.userEmail}`);
    return true;
  } catch (error) {
    console.error(`Failed to send resolution email to ${data.userEmail}:`, error);
    return false;
  }
}

export interface DownloadReadyEmailData {
  to: string;
  title: string;
  fileName: string;
  fileSize?: number | null;
  downloadUrl: string;
  expiresAt?: Date | null;
}

export async function sendDownloadReadyEmail(data: DownloadReadyEmailData): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Stalker Portal" <${user}>`;

  if (!host || !user || !pass || !data.to) {
    console.warn("SMTP Warning: Mail server or recipient is not configured. Download ready email skipped.");
    return false;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  const formatBytes = (bytes?: number | null) => {
    if (!bytes || bytes <= 0) return "Unknown size";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
  };

  const sizeLabel = formatBytes(data.fileSize);
  const expiryLabel = data.expiresAt
    ? `${data.expiresAt.toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        dateStyle: "medium",
        timeStyle: "short",
      })} IST`
    : "36 hours";

  const mailOptions = {
    from,
    to: data.to,
    subject: `Download Ready: ${data.title}`,
    text: `Your download "${data.title}" (${sizeLabel}) is ready.\n\nFile: ${data.fileName}\nDownload Link: ${data.downloadUrl}\nExpires: ${expiryLabel}`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 24px; color: #1e293b; max-width: 560px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff;">
        <h2 style="color: #059669; margin-top: 0; font-size: 20px;">Your Download is Ready</h2>
        <p style="font-size: 15px; line-height: 1.5; color: #334155;">
          <strong>${escapeHtml(data.title)}</strong> has finished downloading and remuxing.
        </p>
        <div style="background-color: #f8fafc; padding: 14px 16px; border-radius: 10px; border: 1px solid #e2e8f0; margin: 18px 0; font-size: 13px; color: #475569;">
          <p style="margin: 0 0 6px 0;"><strong>File:</strong> ${escapeHtml(data.fileName)}</p>
          <p style="margin: 0 0 6px 0;"><strong>Size:</strong> ${escapeHtml(sizeLabel)}</p>
          <p style="margin: 0;"><strong>Link Expires:</strong> ${escapeHtml(expiryLabel)}</p>
        </div>
        <div style="margin: 24px 0;">
          <a href="${escapeHtml(data.downloadUrl)}" style="display: inline-block; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 12px 22px; border-radius: 10px;">
            Download File
          </a>
        </div>
        <p style="font-size: 12px; color: #64748b; word-break: break-all;">
          Direct link: <a href="${escapeHtml(data.downloadUrl)}" style="color: #2563eb;">${escapeHtml(data.downloadUrl)}</a>
        </p>
      </div>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Download ready email sent to ${data.to} for "${data.title}"`);
    return true;
  } catch (error) {
    console.error(`Failed to send download ready email to ${data.to}:`, error);
    return false;
  }
}

function escapeHtml(text: string): string {
  if (!text) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

