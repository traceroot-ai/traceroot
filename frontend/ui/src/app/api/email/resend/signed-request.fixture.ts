import { randomUUID } from "node:crypto";
import { Webhook } from "svix";

export const secret =
  "whsec_" + Buffer.from("test signing key for local requests only").toString("base64");

export function signedRequest(event: unknown, when = new Date()) {
  const id = "msg_" + randomUUID();
  const body = JSON.stringify(event, null, 2);
  return new Request("https://app.example.test/api/email/resend", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": String(Math.floor(when.getTime() / 1000)),
      "svix-signature": new Webhook(secret).sign(id, when, body),
    },
    body,
  });
}
