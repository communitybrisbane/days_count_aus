import * as admin from "firebase-admin";
import { onDocumentCreated, onDocumentUpdated, onDocumentWritten } from "firebase-functions/v2/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import * as nodemailer from "nodemailer";

const gmailUser = defineSecret("GMAIL_USER");
const gmailPass = defineSecret("GMAIL_PASS");
const adminEmail = defineSecret("ADMIN_EMAIL");

admin.initializeApp();
const db = admin.firestore();

// ─── Banned words list (fallback; can be overridden from Firestore moderation_config/main) ───
const DEFAULT_BANNED_WORDS: string[] = [
  // Managed via Firestore moderation_config/main.bannedWords
];

/**
 * Fetch banned words from Firestore (allows admin to update via console)
 * Falls back to default list if not configured
 */
async function getBannedWords(): Promise<string[]> {
  try {
    const snap = await db.doc("moderation_config/main").get();
    if (snap.exists) {
      const data = snap.data();
      if (data?.bannedWords && Array.isArray(data.bannedWords)) {
        return data.bannedWords as string[];
      }
    }
  } catch (e) {
    console.error("Failed to fetch moderation config:", e);
  }
  return DEFAULT_BANNED_WORDS;
}

/**
 * Check text against banned words list
 * Returns matched words or empty array
 */
function checkBannedWords(text: string, bannedWords: string[]): string[] {
  const lower = text.toLowerCase();
  return bannedWords.filter((word) => {
    const w = word.toLowerCase().trim();
    if (!w) return false;
    // Word-boundary match so e.g. "class" doesn't trip on "ass"
    const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`).test(lower);
  });
}

/**
 * Simple toxicity heuristic: excessive caps, repeated chars, slur patterns
 * Returns a score 0-1
 */
function calculateToxicityScore(text: string): number {
  let score = 0;

  // Excessive caps (>60% uppercase in text longer than 5 chars)
  if (text.length > 5) {
    const upperRatio = (text.match(/[A-Z]/g)?.length || 0) / text.length;
    if (upperRatio > 0.6) score += 0.2;
  }

  // Repeated characters (e.g., "fuuuuck")
  if (/(.)\1{4,}/i.test(text)) score += 0.15;

  // Excessive exclamation/question marks
  if ((text.match(/[!?]{3,}/g)?.length || 0) > 0) score += 0.1;

  return Math.min(score, 1);
}

// ─── Cloud Function: Auto-moderate new posts ───
export const moderatePost = onDocumentCreated(
  "posts/{postId}",
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const data = snap.data();
    const content: string = data.content || "";
    const postId = event.params.postId;

    // Skip if already hidden
    if (data.status === "hidden") return;

    const bannedWords = await getBannedWords();
    const matched = checkBannedWords(content, bannedWords);
    const toxicityScore = calculateToxicityScore(content);

    const shouldHide = matched.length > 0 || toxicityScore >= 0.5;

    if (shouldHide) {
      console.log(
        `[MODERATION] Hiding post ${postId}: matchCount=${matched.length}, toxicity=${toxicityScore}`
      );

      await db.doc(`posts/${postId}`).update({ status: "hidden" });

      // Log moderation action
      await db.collection("moderation_logs").add({
        postId,
        userId: data.userId,
        action: "auto_hidden",
        reason: matched.length > 0 ? `Banned words: ${matched.join(", ")}` : `Toxicity score: ${toxicityScore}`,
        content: content.slice(0, 200),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
  }
);

// ─── Email helper ───
async function sendReportEmail(subject: string, body: string) {
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: gmailUser.value(),
      pass: gmailPass.value(),
    },
  });

  await transporter.sendMail({
    from: `"Days Count" <${gmailUser.value()}>`,
    to: adminEmail.value(),
    subject,
    text: body,
  });
}

// ─── Cloud Function: Auto-hide posts with high report count ───
export const checkReportThreshold = onDocumentCreated(
  {
    document: "posts/{postId}/reports/{reporterId}",
    secrets: [gmailUser, gmailPass, adminEmail],
  },
  async (event) => {
    const postId = event.params.postId;
    const reporterId = event.params.reporterId;
    const reportData = event.data?.data();

    const postRef = db.doc(`posts/${postId}`);
    const postSnap = await postRef.get();

    if (!postSnap.exists) {
      console.log("[REPORT] Post not found:", postId);
      return;
    }
    const data = postSnap.data()!;

    // Count reports
    const reportsSnap = await db.collection(`posts/${postId}/reports`).count().get();
    const reportCount = reportsSnap.data().count;

    // Send email notification on 1st, 2nd, and 3rd report
    if (reportCount <= 3) {
      try {
        const reporterSnap = await db.doc(`users/${reporterId}`).get();
        const reporterName = reporterSnap.exists ? (reporterSnap.data()!.displayName || reporterId) : reporterId;

        await sendReportEmail(
          reportCount >= 3
            ? `[Report] Post AUTO-HIDDEN (${reportCount} reports)`
            : `[Report] Post reported (${reportCount} of 3)`,
          `Post ID: ${postId}\n` +
          `Reporter: ${reporterName}\n` +
          `Reason: ${reportData?.reason || "N/A"}\n` +
          `Report count: ${reportCount}/3\n` +
          `Post content: ${(data.content || "").slice(0, 200)}\n` +
          `Post author: ${data.userId}\n` +
          `${reportCount >= 3 ? ">>> AUTO-HIDDEN <<<" : ""}`
        );
      } catch (e) {
        console.error("[REPORT_EMAIL] Failed to send:", e);
      }
    }

    // reportCount is server-only (clients cannot write it)
    await postRef.update({ reportCount });

    // Already restricted
    if (data.status === "hidden" || data.reportRestricted === true) return;

    // Auto-restrict at 3 reports: switch to private so only the author can see it
    if (reportCount >= 3) {
      console.log(`[MODERATION] Auto-restricting post ${postId}: ${reportCount} reports → private`);

      await postRef.update({
        visibility: "private",
        reportRestricted: true,
      });

      await db.collection("moderation_logs").add({
        postId,
        userId: data.userId,
        action: "report_restricted",
        reason: `${reportCount} user reports — switched to private`,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
  }
);

// ─── Cloud Function: Like notification ───
// In-memory cooldown to prevent notification flooding (per Cloud Function instance)
const likeNotifCooldown = new Map<string, number>();
const LIKE_NOTIF_COOLDOWN_MS = 60_000; // 1 min cooldown per author

export const onLikeCreated = onDocumentCreated(
  "posts/{postId}/likes/{likerId}",
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const { postId, likerId } = event.params;

    // Get post to find author
    const postSnap = await db.doc(`posts/${postId}`).get();
    if (!postSnap.exists) return;
    const postData = postSnap.data()!;
    const authorId = postData.userId as string;

    // Don't notify if user liked their own post
    if (authorId === likerId) return;

    // Receiver XP: +5 per like, capped per day. Granted server-side so the
    // cap can't be bypassed and clients no longer write other users' XP.
    const LIKE_RECEIVE_XP = 5;
    const LIKE_RECEIVE_DAILY_MAX = 10;
    const today = new Date().toISOString().slice(0, 10);
    try {
      await db.runTransaction(async (tx) => {
        const userRef = db.doc(`users/${authorId}`);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) return;
        const u = userSnap.data()!;
        const count = u.lastLikeReceivedDate === today ? (u.dailyLikeReceivedCount || 0) : 0;
        if (count >= LIKE_RECEIVE_DAILY_MAX) return;
        tx.update(userRef, {
          totalXP: admin.firestore.FieldValue.increment(LIKE_RECEIVE_XP),
          dailyLikeReceivedCount: count + 1,
          lastLikeReceivedDate: today,
        });
      });
    } catch (e) {
      console.error(`Failed to grant receive-like XP to ${authorId}:`, e);
    }

    // Sender XP: +3 per like, capped at 5/day (server-authoritative)
    const LIKE_SEND_XP = 3;
    const LIKE_SEND_DAILY_MAX = 5;
    try {
      await db.runTransaction(async (tx) => {
        const senderRef = db.doc(`users/${likerId}`);
        const senderSnap = await tx.get(senderRef);
        if (!senderSnap.exists) return;
        const u = senderSnap.data()!;
        const count = u.lastLikeDate === today ? (u.dailyLikeCount || 0) : 0;
        if (count >= LIKE_SEND_DAILY_MAX) return;
        tx.update(senderRef, {
          totalXP: admin.firestore.FieldValue.increment(LIKE_SEND_XP),
          dailyLikeCount: count + 1,
          lastLikeDate: today,
        });
      });
    } catch (e) {
      console.error(`Failed to grant send-like XP to ${likerId}:`, e);
    }

    // Rate-limit notifications per author (prevent rapid like spam from multiple users)
    const now = Date.now();
    const lastNotif = likeNotifCooldown.get(authorId) || 0;
    if (now - lastNotif < LIKE_NOTIF_COOLDOWN_MS) return;
    likeNotifCooldown.set(authorId, now);
    setTimeout(() => likeNotifCooldown.delete(authorId), LIKE_NOTIF_COOLDOWN_MS);

    // Get liker's display name
    const likerSnap = await db.doc(`users/${likerId}`).get();
    const likerName = likerSnap.exists ? (likerSnap.data()!.displayName || "Someone") : "Someone";

    // Get author's FCM token and notification prefs
    const privSnap = await db.doc(`users/${authorId}/private/config`).get();
    const privData = privSnap.exists ? privSnap.data() : null;
    if (privData?.notificationPrefs?.likes === false) return;
    const fcmToken = privData?.fcmToken || "";

    if (!fcmToken) return;

    try {
      await admin.messaging().send({
        token: fcmToken,
        data: {
          type: "like",
          title: `🦘 ${likerName} 🦘`,
          body: "liked your post!",
          link: "/mypage",
        },
      });
    } catch (e) {
      console.error(`FCM like notification failed for ${authorId}:`, e);
      // Clear invalid token
      await db.doc(`users/${authorId}/private/config`).update({ fcmToken: "" });
    }
  }
);

// Helper: send streak warning FCM to a user.
// "skipped" (opted out / no token) still advances the warning level so the hourly
// job doesn't re-read and re-attempt the same user all evening; only transient
// send failures ("failed") leave the level untouched for a retry next run.
type StreakWarningResult = "sent" | "skipped" | "failed";
async function sendStreakWarning(
  userDoc: admin.firestore.QueryDocumentSnapshot,
  title: string,
  body: string,
): Promise<StreakWarningResult> {
  const privSnap = await db.doc(`users/${userDoc.id}/private/config`).get();
  const privData = privSnap.exists ? privSnap.data() : null;
  if (privData?.notificationPrefs?.streakWarning === false) return "skipped";
  const fcmToken = privData?.fcmToken || "";
  if (!fcmToken) return "skipped";
  try {
    await admin.messaging().send({
      token: fcmToken,
      data: { type: "streak", title, body, link: "/post" },
    });
    return "sent";
  } catch (e) {
    console.error(`FCM send failed for ${userDoc.id}:`, e);
    await db.doc(`users/${userDoc.id}/private/config`).update({ fcmToken: "" });
    return "failed";
  }
}

// ─── Region → Timezone mapping ───
const REGION_TZ: Record<string, string> = {
  "Sydney": "Australia/Sydney",
  "Melbourne": "Australia/Melbourne",
  "Hobart": "Australia/Hobart",
  "Canberra": "Australia/Sydney",
  "Brisbane": "Australia/Brisbane",
  "Gold Coast": "Australia/Brisbane",
  "Cairns": "Australia/Brisbane",
  "Adelaide": "Australia/Adelaide",
  "Darwin": "Australia/Darwin",
  "Perth": "Australia/Perth",
  "Japan": "Asia/Tokyo",
};
const DEFAULT_TZ = "Australia/Sydney";

function getUserTz(region?: string): string {
  return (region && REGION_TZ[region]) || DEFAULT_TZ;
}

// ─── Scheduled: Streak warning & reset (per-user local time) ───
// Warning 1: user's local 20:00 (evening nudge)
// Warning 2: user's local 23:00 (final urgent — 1h before midnight)
export const checkStreaks = onSchedule(
  { schedule: "every 1 hours", timeZone: "Australia/Sydney" },
  async () => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const toDateStr = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    const toLocal = (date: Date, tz: string) =>
      new Date(date.toLocaleString("en-US", { timeZone: tz }));

    // Get users with active streaks
    const usersSnap = await db
      .collection("users")
      .where("currentStreak", ">", 0)
      .get();

    let warned = 0;
    let reset = 0;

    for (const userDoc of usersSnap.docs) {
      const data = userDoc.data();
      if (!data.lastPostAt) continue;

      const tz = getUserTz(data.region);
      const localNow = toLocal(now, tz);
      const localHour = localNow.getHours();
      const todayStr = toDateStr(localNow);
      const yesterdayLocal = new Date(localNow);
      yesterdayLocal.setDate(yesterdayLocal.getDate() - 1);
      const yesterdayStr = toDateStr(yesterdayLocal);

      const lastPostLocal = toLocal(new Date(data.lastPostAt), tz);
      const lastPostDateStr = toDateStr(lastPostLocal);

      if (lastPostDateStr === todayStr) {
        // Posted today — streak is safe
        continue;
      }

      if (lastPostDateStr < yesterdayStr) {
        // Last post is 2+ days ago — reset streak
        await userDoc.ref.update({ currentStreak: 0, streakWarningSent: 0 });
        reset++;
      } else if (lastPostDateStr === yesterdayStr) {
        // Posted yesterday but not today — check if we need to warn
        const warnLevel = data.streakWarningSent || 0;

        // Final warning: local 23:00+ (1h left)
        if (localHour >= 23 && warnLevel < 2) {
          const result = await sendStreakWarning(userDoc, "🦘 Hey, only 1 hour left!? 🦘", "Please… I'm about to cry 🥺");
          if (result !== "failed") {
            await userDoc.ref.update({ streakWarningSent: 2 });
            if (result === "sent") warned++;
          }
        // First warning: local 20:00+ (4h left)
        } else if (localHour >= 20 && warnLevel < 1) {
          const result = await sendStreakWarning(userDoc, "🦘 No post today…? 🦘", "I'm lonely… post something! 🥹");
          if (result !== "failed") {
            await userDoc.ref.update({ streakWarningSent: 1 });
            if (result === "sent") warned++;
          }
        }
      }
    }

    // Reset streakWarningSent for users who posted today
    const recentSnap = await db
      .collection("users")
      .where("streakWarningSent", ">", 0)
      .get();
    for (const userDoc of recentSnap.docs) {
      const data = userDoc.data();
      if (!data.lastPostAt) continue;
      const tz = getUserTz(data.region);
      const localNow = toLocal(now, tz);
      const todayStr = toDateStr(localNow);
      const lastPostDateStr = toDateStr(toLocal(new Date(data.lastPostAt), tz));
      if (lastPostDateStr === todayStr) {
        await userDoc.ref.update({ streakWarningSent: 0 });
      }
    }

    console.log(`[STREAK] Warned: ${warned}, Reset: ${reset}`);
  }
);

// ─── Scheduled: Daily cleanup of old hidden posts (optional) ───
export const cleanupHiddenPosts = onSchedule(
  { schedule: "every day 03:00", timeZone: "Australia/Sydney" },
  async () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const snap = await db
      .collection("posts")
      .where("status", "==", "hidden")
      .where("createdAt", "<", admin.firestore.Timestamp.fromDate(thirtyDaysAgo))
      .limit(100)
      .get();

    const batch = db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();

    console.log(`[CLEANUP] Deleted ${snap.size} old hidden posts`);
  }
);

// ─── Cloud Function: Group message notification ───
// Per-group notification cooldown to prevent message spam flooding
const groupNotifCooldown = new Map<string, number>();
const GROUP_NOTIF_COOLDOWN_MS = 10_000; // 10 sec cooldown per group

export const onGroupMessageCreated = onDocumentCreated(
  "groups/{groupId}/messages/{messageId}",
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const { groupId } = event.params;
    const msgData = snap.data();
    const senderId = msgData.senderId as string;
    const text = (msgData.text as string) || "";

    // Skip system messages (join/leave notifications)
    if (senderId === "system") return;

    // Rate-limit notifications per group (prevent rapid message spam)
    const now = Date.now();
    const lastNotif = groupNotifCooldown.get(groupId) || 0;
    if (now - lastNotif < GROUP_NOTIF_COOLDOWN_MS) return;
    groupNotifCooldown.set(groupId, now);
    setTimeout(() => groupNotifCooldown.delete(groupId), GROUP_NOTIF_COOLDOWN_MS);

    // Get group info
    const groupSnap = await db.doc(`groups/${groupId}`).get();
    if (!groupSnap.exists) return;
    const groupData = groupSnap.data()!;
    const groupName = (groupData.groupName as string) || "Group";
    const groupIcon = (groupData.iconUrl as string) || "";
    const memberIds: string[] = groupData.memberIds || [];

    // Get sender's display name
    const senderSnap = await db.doc(`users/${senderId}`).get();
    const senderName = senderSnap.exists ? (senderSnap.data()!.displayName || "Someone") : "Someone";

    // Send to all members except sender
    const recipients = memberIds.filter((uid) => uid !== senderId);
    if (recipients.length === 0) return;

    // Read FCM tokens and mute preferences in parallel
    const [privSnaps, lastReadSnaps] = await Promise.all([
      Promise.all(recipients.map((uid) => db.doc(`users/${uid}/private/config`).get())),
      Promise.all(recipients.map((uid) => db.doc(`groups/${groupId}/lastRead/${uid}`).get())),
    ]);

    const messages: admin.messaging.TokenMessage[] = [];
    const invalidTokenUsers: string[] = [];

    for (let i = 0; i < recipients.length; i++) {
      // Skip muted users
      const lastReadData = lastReadSnaps[i].exists ? lastReadSnaps[i].data() : null;
      if (lastReadData?.muted) continue;

      const privData = privSnaps[i].exists ? privSnaps[i].data() : null;
      if (privData?.notificationPrefs?.groupMessage === false) continue;
      const fcmToken = privData?.fcmToken || "";
      if (!fcmToken) continue;

      const msgPreview = text.length > 80 ? text.slice(0, 80) + "…" : text;
      messages.push({
        token: fcmToken,
        data: {
          type: "group_message",
          title: groupName,
          body: `${senderName}: ${msgPreview}`,
          link: `/groups/${groupId}`,
          icon: groupIcon,
          senderName,
        },
      });
    }

    if (messages.length === 0) return;

    // Send all notifications
    const results = await admin.messaging().sendEach(messages);

    // Clear invalid tokens
    results.responses.forEach((resp, idx) => {
      if (!resp.success && resp.error?.code === "messaging/registration-token-not-registered") {
        // Find which user this was for
        const tokenToFind = messages[idx].token;
        for (let i = 0; i < recipients.length; i++) {
          const privData = privSnaps[i].exists ? privSnaps[i].data() : null;
          if (privData?.fcmToken === tokenToFind) {
            invalidTokenUsers.push(recipients[i]);
            break;
          }
        }
      }
    });

    for (const uid of invalidTokenUsers) {
      await db.doc(`users/${uid}/private/config`).update({ fcmToken: "" });
    }

    console.log(`[GROUP_MSG] Sent ${results.successCount}/${messages.length} notifications for group ${groupId}`);
  }
);

// ─── Cloud Function: User report email notification ───
export const onUserReportCreated = onDocumentCreated(
  {
    document: "reports/{reportId}",
    secrets: [gmailUser, gmailPass, adminEmail],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const data = snap.data();
    const reporterId = data.reporterId as string;
    const targetUserId = data.targetUserId as string;
    const reason = (data.reason as string) || "N/A";
    const imageUrl = (data.imageUrl as string) || "";

    const [reporterSnap, targetSnap] = await Promise.all([
      db.doc(`users/${reporterId}`).get(),
      db.doc(`users/${targetUserId}`).get(),
    ]);
    const reporterName = reporterSnap.exists ? (reporterSnap.data()!.displayName || reporterId) : reporterId;
    const targetName = targetSnap.exists ? (targetSnap.data()!.displayName || targetUserId) : targetUserId;

    const reportsSnap = await db
      .collection("reports")
      .where("targetUserId", "==", targetUserId)
      .where("resolved", "==", false)
      .count()
      .get();
    const reportCount = reportsSnap.data().count;

    // Auto-restrict account at 10 unresolved reports
    const alreadyRestricted = targetSnap.exists && targetSnap.data()!.restricted === true;
    if (reportCount >= 10 && !alreadyRestricted) {
      try {
        await db.doc(`users/${targetUserId}`).update({ restricted: true });
        console.log(`[MODERATION] Account restricted: ${targetUserId} (${reportCount} reports)`);
      } catch (e) {
        console.error(`[MODERATION] Failed to restrict ${targetUserId}:`, e);
      }
    }

    try {
      await sendReportEmail(
        reportCount >= 10
          ? `[User Report] ${targetName} ACCOUNT RESTRICTED (${reportCount} reports)`
          : `[User Report] ${targetName} reported (${reportCount} total)`,
        `Report ID: ${event.params.reportId}\n` +
        `Reporter: ${reporterName} (${reporterId})\n` +
        `Target: ${targetName} (${targetUserId})\n` +
        `Reason: ${reason}\n` +
        (imageUrl ? `Screenshot: ${imageUrl}\n` : "") +
        `Unresolved reports against this user: ${reportCount}\n` +
        `${reportCount >= 10 ? ">>> ACCOUNT RESTRICTED <<<" : ""}`
      );
    } catch (e) {
      console.error("[USER_REPORT_EMAIL] Failed to send:", e);
    }
  }
);

// ─── Cloud Function: Sync groupIds when members are removed (kick/leave) ───
export const syncGroupMembership = onDocumentUpdated(
  "groups/{groupId}",
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;

    const groupId = event.params.groupId;
    const oldMembers: string[] = before.memberIds || [];
    const newMembers: string[] = after.memberIds || [];

    // Find removed members
    const removedMembers = oldMembers.filter((uid) => !newMembers.includes(uid));
    const kickedUserIds: string[] = after.kickedUserIds || [];
    const oldKickedUserIds: string[] = before.kickedUserIds || [];
    const groupName = after.groupName || "";

    for (const uid of removedMembers) {
      try {
        await db.doc(`users/${uid}`).update({
          groupIds: admin.firestore.FieldValue.arrayRemove(groupId),
        });
        console.log(`[GROUP_SYNC] Removed groupId ${groupId} from user ${uid}`);

        // If user was kicked (newly added to kickedUserIds), write notification
        if (kickedUserIds.includes(uid) && !oldKickedUserIds.includes(uid)) {
          await db.doc(`users/${uid}/private/config`).set({
            kickedFrom: admin.firestore.FieldValue.arrayUnion({
              groupId, groupName, at: new Date().toISOString(),
            }),
          }, { merge: true });
          console.log(`[GROUP_SYNC] Wrote kickedFrom for user ${uid} from group ${groupId}`);
        }
      } catch (e) {
        console.error(`[GROUP_SYNC] Failed to update user ${uid}:`, e);
      }
    }
  }
);

// ─── Cloud Function: Auto-resolve reports when restriction is lifted ───
export const onRestrictionLifted = onDocumentUpdated(
  "users/{userId}",
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;

    // Only trigger when restricted changes from true to false
    if (before.restricted !== true || after.restricted !== false) return;

    const userId = event.params.userId;
    const reportsSnap = await db
      .collection("reports")
      .where("targetUserId", "==", userId)
      .where("resolved", "==", false)
      .get();

    if (reportsSnap.empty) return;

    const batch = db.batch();
    reportsSnap.docs.forEach((doc) => batch.update(doc.ref, { resolved: true }));
    await batch.commit();

    console.log(`[MODERATION] Restriction lifted for ${userId}: resolved ${reportsSnap.size} reports`);
  }
);

// ─── Cloud Function: Block sync (unfollow reverse + blockedBy) ───
export const onBlockListChanged = onDocumentWritten(
  "users/{userId}/private/config",
  async (event) => {
    const userId = event.params.userId;
    const beforeData = event.data?.before.data();
    const afterData = event.data?.after.data();

    const oldBlocked: string[] = beforeData?.blockedUsers || [];
    const newBlocked: string[] = afterData?.blockedUsers || [];

    // Newly blocked users
    const added = newBlocked.filter((uid) => !oldBlocked.includes(uid));
    // Unblocked users
    const removed = oldBlocked.filter((uid) => !newBlocked.includes(uid));

    for (const targetUid of added) {
      // Remove reverse follow (target was following blocker)
      try {
        await db.doc(`users/${targetUid}/following/${userId}`).delete();
        console.log(`[BLOCK] Removed follow ${targetUid} → ${userId}`);
      } catch {}

      // Write blockedBy marker so the blocked user knows they can't view this profile
      try {
        await db.doc(`users/${targetUid}/blockedBy/${userId}`).set({
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } catch (e) {
        console.error(`[BLOCK] Failed to write blockedBy for ${targetUid}:`, e);
      }
    }

    for (const targetUid of removed) {
      // Remove blockedBy marker on unblock
      try {
        await db.doc(`users/${targetUid}/blockedBy/${userId}`).delete();
        console.log(`[BLOCK] Removed blockedBy ${userId} from ${targetUid}`);
      } catch {}
    }
  }
);

// ─── Live Meetings ───
// Anyone who knows the staff password can host/end a live meeting.
// Password lives in the MEETING_PASSWORD secret — never in client code or Firestore.
const meetingPassword = defineSecret("MEETING_PASSWORD");

export const manageMeeting = onCall(
  { region: "us-central1", secrets: [meetingPassword] },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in required.");

    const { action, password } = request.data as { action: string; password: string };
    if (password !== meetingPassword.value()) {
      throw new HttpsError("permission-denied", "Wrong password.");
    }

    // Password-only check so the client can gate the host form behind the pass
    if (action === "verify") {
      return { ok: true };
    }

    if (action === "create") {
      const { title, mode, url, joinType, expiresAtMillis, startsAtMillis } = request.data as {
        title: string; mode: string; url: string; joinType: string; expiresAtMillis: number; startsAtMillis: number;
      };
      if (!title || typeof title !== "string" || title.trim().length === 0 || title.length > 30) {
        throw new HttpsError("invalid-argument", "Title must be 1-30 characters.");
      }
      if (!["english", "skill", "challenge"].includes(mode)) {
        throw new HttpsError("invalid-argument", "Invalid mode.");
      }
      if (typeof url !== "string" || !url.startsWith("https://") || url.length > 500) {
        throw new HttpsError("invalid-argument", "URL must start with https://");
      }
      if (!["open", "friends"].includes(joinType)) {
        throw new HttpsError("invalid-argument", "Invalid join type.");
      }
      // Times are client-local round hours; server only sanity-checks the ranges
      if (typeof expiresAtMillis !== "number" || expiresAtMillis <= Date.now() || expiresAtMillis > Date.now() + 24 * 3600_000) {
        throw new HttpsError("invalid-argument", "End time must be within the next 24 hours.");
      }
      if (typeof startsAtMillis !== "number" || startsAtMillis < Date.now() - 3600_000 || startsAtMillis >= expiresAtMillis) {
        throw new HttpsError("invalid-argument", "Start time must be before the end time.");
      }
      // One live meeting per account: block if this host already has an active, unexpired one
      const existing = await db.collection("meetings")
        .where("hostUid", "==", uid)
        .where("active", "==", true)
        .get();
      const nowMs = Date.now();
      const hasLive = existing.docs.some((d) => {
        const exp = d.data().expiresAt;
        return !exp || exp.toMillis() > nowMs;
      });
      if (hasLive) {
        throw new HttpsError("failed-precondition", "You already have a live meeting. End it first.");
      }

      // Host name is always the account display name (not editable)
      const userSnap = await db.doc(`users/${uid}`).get();
      const hostName = userSnap.data()?.displayName || "Host";
      const hostPhotoURL = userSnap.data()?.photoURL || "";

      const ref = await db.collection("meetings").add({
        title: title.trim(),
        hostName,
        hostPhotoURL,
        hostUid: uid,
        mode,
        url,
        joinType,
        active: true,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        // Card shows from 15 min before startsAt and auto-hides at expiresAt;
        // the actual call ends whenever the host ends it externally
        startsAt: admin.firestore.Timestamp.fromMillis(startsAtMillis),
        expiresAt: admin.firestore.Timestamp.fromMillis(expiresAtMillis),
      });
      return { ok: true, meetingId: ref.id };
    }

    if (action === "end") {
      const { meetingId } = request.data as { meetingId: string };
      if (!meetingId || typeof meetingId !== "string") {
        throw new HttpsError("invalid-argument", "meetingId required.");
      }
      // Any password holder may end any meeting (staff moderation)
      await db.doc(`meetings/${meetingId}`).update({ active: false });
      return { ok: true };
    }

    throw new HttpsError("invalid-argument", "Unknown action.");
  }
);

// ─── Server-authoritative post XP & streaks ───
// Mirrors the client's display math exactly (UTC day semantics), but the
// authoritative write happens here so XP/streaks can't be forged.
const POST_XP = 10;
const POST_XP_DAILY_MAX = 3;
const WEEKLY_XP = [10, 12, 15, 20, 30, 40, 60];
const WEEK_STREAK_THRESHOLD = 5;
const WEEK_STREAK_BONUS = 5;
const WEEK_STREAK_MAX = 10;

function currentTuesdayUTC(now: Date): Date {
  const day = now.getUTCDay();
  const daysSinceTuesday = (day + 5) % 7;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysSinceTuesday));
}

const POSTS_PER_HOUR_MAX = 5;

export const onPostCreatedXP = onDocumentCreated("posts/{postId}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const post = snap.data();
  const uid = post.userId as string;
  if (!uid) return;

  // Rate limit: hide posts beyond POSTS_PER_HOUR_MAX in the last hour (spam guard)
  const hourAgo = admin.firestore.Timestamp.fromMillis(Date.now() - 3600_000);
  const recentSnap = await db.collection("posts")
    .where("userId", "==", uid)
    .where("createdAt", ">=", hourAgo)
    .limit(POSTS_PER_HOUR_MAX + 1)
    .get();
  if (recentSnap.size > POSTS_PER_HOUR_MAX) {
    console.log(`[RATE_LIMIT] Hiding post ${event.params.postId}: ${recentSnap.size} posts in the last hour by ${uid}`);
    await db.doc(`posts/${event.params.postId}`).update({
      status: "hidden",
      xpProcessed: true, // no XP for rate-limited posts
    });
    await db.collection("moderation_logs").add({
      postId: event.params.postId,
      userId: uid,
      action: "rate_limited",
      reason: `More than ${POSTS_PER_HOUR_MAX} posts in one hour`,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return;
  }

  await db.runTransaction(async (tx) => {
    // Idempotency: retried triggers must not double-grant
    const postRef = db.doc(`posts/${event.params.postId}`);
    const postSnap = await tx.get(postRef);
    if (!postSnap.exists || postSnap.data()!.xpProcessed) return;

    const userRef = db.doc(`users/${uid}`);
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) return;
    const user = userSnap.data()!;

    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const alreadyPostedToday =
      !!user.lastPostAt && new Date(user.lastPostAt).toISOString().slice(0, 10) === todayStr;

    // Daily post count (including this post) — UTC day
    const todayStart = new Date(`${todayStr}T00:00:00Z`);
    const dailySnap = await tx.get(
      db.collection("posts")
        .where("userId", "==", uid)
        .where("createdAt", ">=", admin.firestore.Timestamp.fromDate(todayStart))
        .limit(10)
    );
    let xp = 0;
    if (dailySnap.size <= POST_XP_DAILY_MAX) xp += POST_XP;

    let newStreak = user.currentStreak ?? 1;
    const updates: Record<string, unknown> = {};

    if (!alreadyPostedToday) {
      // Distinct posting days this week (Tue start), before this post
      const tuesdayStart = currentTuesdayUTC(now);
      const weekSnap = await tx.get(
        db.collection("posts")
          .where("userId", "==", uid)
          .where("status", "==", "active")
          .orderBy("createdAt", "desc")
          .limit(10)
      );
      const daysSet = new Set<string>();
      weekSnap.docs.forEach((d) => {
        const ca = d.data().createdAt;
        if (ca?.toDate && ca.toDate() >= tuesdayStart) daysSet.add(ca.toDate().toISOString().slice(0, 10));
      });
      const weeklyBefore = daysSet.size - (daysSet.has(todayStr) ? 1 : 0);

      const streakWeeks = Math.min(user.weekStreak || 0, WEEK_STREAK_MAX);
      if (weeklyBefore < 7) {
        xp += WEEKLY_XP[weeklyBefore] + streakWeeks * WEEK_STREAK_BONUS;
      }

      // Daily streak (UTC day comparison, same as legacy client logic)
      newStreak = 1;
      if (user.lastPostAt) {
        const yesterday = new Date(now);
        yesterday.setUTCDate(yesterday.getUTCDate() - 1);
        if (new Date(user.lastPostAt).toISOString().slice(0, 10) === yesterday.toISOString().slice(0, 10)) {
          newStreak = (user.currentStreak ?? 0) + 1;
        }
      }

      // Weekly challenge completion → advance week streak
      if (weeklyBefore === WEEK_STREAK_THRESHOLD - 1) {
        const currentTuesdayStr = tuesdayStart.toISOString().slice(0, 10);
        const prevTuesday = new Date(tuesdayStart);
        prevTuesday.setUTCDate(prevTuesday.getUTCDate() - 7);
        const consecutive = user.lastCompletedWeekStart === prevTuesday.toISOString().slice(0, 10);
        updates.weekStreak = consecutive ? (user.weekStreak || 0) + 1 : 1;
        updates.lastCompletedWeekStart = currentTuesdayStr;
      }
    }

    tx.update(userRef, {
      ...updates,
      totalXP: admin.firestore.FieldValue.increment(xp),
      currentStreak: newStreak,
      lastPostAt: now.toISOString(),
    });
    tx.update(postRef, { xpProcessed: true });
  });
});
