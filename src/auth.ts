/**
 * OAuth handler (the OAuthProvider `defaultHandler`).
 * Single-tenant password mode: shared secret unlocks the connector for a user.
 */

import type { Env } from "./types";
import { base64ToBytes, loadArtifact } from "./artifacts";
import { loginPage, landingPage } from "./login-page";

type OAuthReq = Awaited<ReturnType<Env["OAUTH_PROVIDER"]["parseAuthRequest"]>>;

function html(body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...extraHeaders },
  });
}
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const AuthHandler = {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/artifact/") && request.method === "GET") {
      const id = url.pathname.slice("/artifact/".length);
      const artifact = await loadArtifact(env, id);
      if (!artifact) return new Response("Artifact not found or expired.", { status: 404 });
      const body = artifact.encoding === "base64" ? base64ToBytes(artifact.content) : artifact.content;
      return new Response(body, {
        headers: {
          "content-type": artifact.mime_type,
          "content-disposition": `attachment; filename="${artifact.filename.replace(/"/g, "")}"`,
          "cache-control": "private, max-age=300",
        },
      });
    }

    if (url.pathname === "/authorize" && request.method === "GET") {
      let oauthReqInfo: OAuthReq;
      try {
        oauthReqInfo = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      } catch (e) {
        return html(`Invalid authorization request: ${msg(e)}`, 400);
      }
      if (!oauthReqInfo.clientId) return html("Invalid authorization request.", 400);
      return html(loginPage(btoa(JSON.stringify(oauthReqInfo)), null));
    }

    if (url.pathname === "/authorize" && request.method === "POST") {
      const form = await request.formData();
      const password = String(form.get("password") ?? "");
      const stateRaw = String(form.get("state") ?? "");
      let oauthReqInfo: OAuthReq;
      try {
        oauthReqInfo = JSON.parse(atob(stateRaw));
      } catch {
        return html("Malformed authorization state. Please restart the connection.", 400);
      }
      if (!env.LOGIN_PASSWORD) {
        return html(loginPage(stateRaw, "Server has no LOGIN_PASSWORD configured."), 500);
      }
      if (!safeEqual(password, env.LOGIN_PASSWORD)) {
        return html(loginPage(stateRaw, "Incorrect password. Try again."), 401);
      }
      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: oauthReqInfo,
        userId: "owner",
        metadata: { label: "cerebras-connector owner" },
        scope: oauthReqInfo.scope ?? [],
        props: { user: "owner" },
      });
      return Response.redirect(redirectTo, 302);
    }

    return html(landingPage());
  },
};
