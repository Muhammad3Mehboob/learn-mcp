import { describe, expect, it } from "vitest";
import { isValidWhsecSecret, validateWebhookUrl } from "../src/event-outbox";

describe("webhook secrets and URL validation", () => {
  it("accepts a valid whsec_ secret", () => {
    // 32 random bytes base64
    const secret = "whsec_" + btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
    expect(isValidWhsecSecret(secret)).toBe(true);
  });

  it("rejects invalid secrets", () => {
    expect(isValidWhsecSecret("")).toBe(false);
    expect(isValidWhsecSecret("plainsecret")).toBe(false);
    expect(isValidWhsecSecret("whsec_")).toBe(false);
    expect(isValidWhsecSecret("whsec_not-base64!!")).toBe(false);
  });

  it("blocks private/local webhook targets", () => {
    expect(validateWebhookUrl("https://127.0.0.1/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://localhost/hook").ok).toBe(false);
    expect(validateWebhookUrl("http://example.com/hook").ok).toBe(false);
  });
});
