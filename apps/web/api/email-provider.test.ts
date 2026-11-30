/**
 * Unit tests for the Relay email builders (`apps/web/api/email-provider.ts`).
 *
 * The builders are still dead code (notifications are not wired until the
 * sender-domain decision lands), but the HTML they produce must already
 * be safe: file names, addresses and event text are attacker-controllable.
 */
import { describe, expect, it } from "vitest";
import {
  buildRelayDocumentReceivedEmail,
  buildRelaySecurityEmail,
  buildVerificationEmail,
  escapeHtml,
} from "./email-provider";

describe("email HTML escaping", () => {
  it("escapes the five HTML-significant characters", () => {
    expect(escapeHtml(`<a href="x" title='y'>&`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;",
    );
    expect(escapeHtml("plain text")).toBe("plain text");
  });

  it("escapes attacker-controlled values in the document-received email", () => {
    const evilFile = `"><script>alert(1)</script>.pdf`;
    const message = buildRelayDocumentReceivedEmail({
      email: "bob@example.com",
      docId: `doc-"1"`,
      senderAddress: `0xalice<script>`,
      fileName: evilFile,
      expiresAt: "2026-12-01T00:00:00.000Z",
      appBaseUrl: "https://vaultora-relay.vercel.app",
    });
    expect(message.html).not.toContain("<script>");
    expect(message.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(message.html).toContain("doc-&quot;1&quot;");
    expect(message.html).toContain("0xalice&lt;script&gt;");
    // The plain-text body keeps the raw values (no HTML to escape into).
    expect(message.text).toContain(evilFile);
    expect(message.text).toContain(`0xalice<script>`);
  });

  it("escapes event and detail in the security email", () => {
    const message = buildRelaySecurityEmail({
      email: "bob@example.com",
      event: `Unlock <img src=x onerror=alert(1)>`,
      detail: `Detail with "quotes" & <tags>.`,
      appBaseUrl: "https://vaultora-relay.vercel.app",
    });
    expect(message.html).not.toContain("<img");
    expect(message.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(message.html).toContain("Detail with &quot;quotes&quot; &amp; &lt;tags&gt;.");
    expect(message.text).toContain(`Unlock <img src=x onerror=alert(1)>`);
  });

  it("escapes the wallet id in the verification email", () => {
    const message = buildVerificationEmail("bob@example.com", "123456", "CAAA<script>");
    expect(message.html).not.toContain("<script>");
    expect(message.html).toContain("CAAA&lt;script&gt;");
  });
});
