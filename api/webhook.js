import { createHmac, timingSafeEqual } from "node:crypto";

// LINE webhook: verify the raw request body before parsing or forwarding it.
export const config = {
  api: { bodyParser: false },
};

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function isValidLineSignature(rawBody, signature, channelSecret) {
  if (!signature || !channelSecret) return false;
  const expected = createHmac("sha256", channelSecret).update(rawBody).digest();
  let supplied;
  try {
    supplied = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).send("Method Not Allowed");
  }

  const channelSecret = process.env.LINE_CHANNEL_SECRET;
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const groupId = process.env.LINE_TO_GROUP_ID;
  const gasUrl = process.env.LINE_GAS_WEB_APP_URL;
  const bridgeToken = process.env.LINE_GAS_BRIDGE_TOKEN;

  if (!channelSecret || !accessToken || !groupId || !gasUrl || !bridgeToken) {
    return res.status(500).json({ ok: false, error: "Webhook environment is incomplete" });
  }

  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res.status(400).json({ ok: false, error: "Unable to read request body" });
  }

  const signature = req.headers["x-line-signature"];
  if (!isValidLineSignature(rawBody, signature, channelSecret)) {
    return res.status(401).json({ ok: false, error: "Invalid signature" });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ ok: false, error: "Invalid JSON" });
  }

  if (!Array.isArray(payload.events)) {
    return res.status(400).json({ ok: false, error: "Invalid LINE webhook payload" });
  }

  // Forward only the configured group ID. Apps Script checks event.source.groupId
  // against this value before processing any command.
  try {
    const upstream = await fetch(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bridgeToken,
        allowedGroupId: groupId,
        events: payload.events,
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

    if (!result || result.ok !== true) {
      return res.status(502).json({ ok: false, error: "Apps Script did not accept the event" });
    }

    return res.status(200).json({ ok: true });
  } catch {
    return res.status(502).json({ ok: false, error: "Unable to reach Apps Script" });
  }
}
