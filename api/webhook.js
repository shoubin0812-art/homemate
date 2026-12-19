import { createHmac, timingSafeEqual } from "node:crypto";

// LINE sends the exact request bytes used to calculate x-line-signature.
// Disable Vercel's body parser so the signature is checked against raw bytes.
export const config = {
  api: { bodyParser: false },
};

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function isValidLineSignature(rawBody, signature, channelSecret) {
  if (typeof signature !== "string" || !signature || !channelSecret) return false;

  const expected = createHmac("sha256", channelSecret).update(rawBody).digest();
  const supplied = Buffer.from(signature, "base64");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function isTaskManagerEvent(event, groupId) {
  if (!event || !event.source || event.source.type !== "group") return false;
  if (event.source.groupId !== groupId) return false;

  // GAS currently handles text commands and Flex-message postbacks only.
  return (
    (event.type === "message" && event.message && event.message.type === "text") ||
    (event.type === "postback" && !!event.postback)
  );
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).send("Method Not Allowed");
  }

  const channelSecret = process.env.LINE_CHANNEL_SECRET;
  const groupId = process.env.LINE_TO_GROUP_ID;
  const gasUrl = process.env.LINE_GAS_WEB_APP_URL;
  const bridgeToken = process.env.LINE_GAS_BRIDGE_TOKEN;

  if (!channelSecret || !groupId || !gasUrl || !bridgeToken) {
    return res.status(500).json({ ok: false, error: "Webhook environment is incomplete" });
  }

  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res.status(400).json({ ok: false, error: "Unable to read request body" });
  }

  const signature = req.headers["x-line-signature"];
  const signatureValid = isValidLineSignature(rawBody, signature, channelSecret);

  if (!signatureValid) {
    // Safe diagnostics only: never log the secret, signature, body, or tokens.
    console.error("LINE_SIGNATURE_DIAGNOSTIC", {
      vercelEnv: process.env.VERCEL_ENV || "unknown",
      gitCommitRef: process.env.VERCEL_GIT_COMMIT_REF || "unknown",
      hasChannelSecret: Boolean(channelSecret),
      channelSecretLength: channelSecret ? channelSecret.length : 0,
      channelSecretHasOuterWhitespace: channelSecret
        ? channelSecret !== channelSecret.trim()
        : false,
      hasSignature: typeof signature === "string" && signature.length > 0,
      signatureLength: typeof signature === "string" ? signature.length : 0,
      rawBodyLength: rawBody.length,
      expectedSignatureLength: 32,
    });

    return res.status(401).json({ ok: false, error: "Invalid signature" });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ ok: false, error: "Invalid JSON" });
  }

  if (!payload || !Array.isArray(payload.events)) {
    return res.status(400).json({ ok: false, error: "Invalid LINE webhook payload" });
  }

  // Ignore non-group, other-group, and unsupported event types at the Vercel edge.
  // This keeps private chats and unrelated LINE events out of the task manager.
  const taskEvents = payload.events.filter((event) => isTaskManagerEvent(event, groupId));
  if (taskEvents.length === 0) {
    return res.status(200).json({ ok: true, processed: 0, ignored: payload.events.length });
  }

  try {
    const upstream = await fetch(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bridgeToken,
        allowedGroupId: groupId,
        events: taskEvents,
      }),
      signal: AbortSignal.timeout(9000),
    });

    if (!upstream.ok) {
      return res.status(502).json({ ok: false, error: "Apps Script bridge returned an error" });
    }

    const resultText = await upstream.text();
    let result;
    try {
      result = JSON.parse(resultText);
    } catch {
      return res.status(502).json({ ok: false, error: "Apps Script returned an unreadable response" });
    }

    // GAS returns ok:false only when it could not safely claim/accept the event batch.
    // Per-event processing failures are recorded in WebhookEvents for manual audit.
    if (!result || result.ok !== true) {
      return res.status(502).json({ ok: false, error: "Apps Script did not accept the event" });
    }

    return res.status(200).json({ ok: true, processed: result.processed || 0, skipped: result.skipped || 0 });
  } catch {
    return res.status(502).json({ ok: false, error: "Unable to reach Apps Script" });
  }
}
