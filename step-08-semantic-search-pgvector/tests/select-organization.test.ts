import { describe, it, expect } from "vitest";
import worker, { SELECT_ORG_HTML } from "../src/index";

// A company picker that works on localhost can loop once deployed. The page
// must resume OAuth through the plugin's postLogin continuation endpoint, not
// by navigating back to /oauth2/authorize: the latter re-runs
// postLogin.shouldRedirect and sends a two-company user straight back here.

describe("post-login company picker", () => {
  it("continues OAuth with postLogin:true and the signed query", () => {
    expect(SELECT_ORG_HTML).toContain("/api/auth/oauth2/continue");
    expect(SELECT_ORG_HTML).toContain("postLogin: true");
    expect(SELECT_ORG_HTML).toContain("oauth_query: oauthQuery");
    expect(SELECT_ORG_HTML).toContain("contData.redirect !== true || !contData.url");
  });

  it("does not send the user back to the authorize endpoint", () => {
    expect(SELECT_ORG_HTML).not.toContain(
      "'/api/auth/oauth2/authorize?' + oauthQuery"
    );
  });

  it("keeps the signed query from the redirect and reports continuation failures", () => {
    expect(SELECT_ORG_HTML).toContain("const oauthQuery = location.search.slice(1)");
    expect(SELECT_ORG_HTML).toContain("!oauthQuery");
    expect(SELECT_ORG_HTML).toContain("Could not continue");
  });

  it("serves the picker with no-store so a deployed fix is not cached", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/select-organization"),
      {} as Env,
      {} as ExecutionContext
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
