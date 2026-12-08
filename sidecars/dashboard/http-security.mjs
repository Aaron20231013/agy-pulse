import crypto from "node:crypto";

export const MAX_BODY_BYTES = 64 * 1024;

export function isAllowedLoopbackHost(hostHeader, expectedPort = 0) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const m = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i.exec(hostHeader.trim());
  if (!m) return false;
  if (expectedPort > 0 && m[2] && Number(m[2]) !== expectedPort) return false;
  return true;
}

export function isAllowedOrigin(originHeader, expectedPort = 0) {
  if (!originHeader) return true;
  const m = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i.exec(originHeader.trim());
  if (!m) return false;
  if (expectedPort > 0 && Number(m[2] || 0) !== expectedPort) return false;
  return true;
}

export function isAllowedSecFetchSite(headerVal) {
  const s = String(headerVal || "").trim().toLowerCase();
  return !s || s === "same-origin" || s === "none";
}

export function constantTimeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function parseBoolFlag(v) {
  if (typeof v === "boolean") return v;
  const s = String(v ?? "").trim().toLowerCase();
  return s === "true" || s === "1" || s === "yes" || s === "on";
}

export function isJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  return ct.startsWith("application/json");
}

export function sendJson(res, statusCode, payload, { noStore = false } = {}) {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  if (noStore) headers["Cache-Control"] = "no-store";
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

export function validateLoopbackRequest(req, res, expectedPort = 0) {
  if (!isAllowedLoopbackHost(req.headers.host, expectedPort)) {
    sendJson(res, 403, { error: "forbidden_host" });
    return false;
  }
  if (!isAllowedSecFetchSite(req.headers["sec-fetch-site"])) {
    sendJson(res, 403, { error: "cross_site_blocked" });
    return false;
  }
  if (!isAllowedOrigin(req.headers.origin, expectedPort)) {
    sendJson(res, 403, { error: "forbidden_origin" });
    return false;
  }
  return true;
}

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentLen = Number(req.headers["content-length"] || 0);
    if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
      req.resume();
      const err = new Error("Payload Too Large");
      err.statusCode = 413;
      reject(err);
      return;
    }
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (buf) => {
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(buf);
    });
    req.on("end", () => {
      if (tooLarge) {
        const err = new Error("Payload Too Large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}
