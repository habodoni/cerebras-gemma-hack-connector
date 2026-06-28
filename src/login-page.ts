/** Minimal sign-in + landing HTML for the Cerebras connector. */

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, system-ui, sans-serif; background: #0b0c10;
         color: #e8e8ea; display: grid; place-items: center; min-height: 100vh; margin: 0; }
  .card { background: #16181d; border: 1px solid #2a2d35; border-radius: 14px;
          padding: 28px 30px; width: min(92vw, 380px); box-shadow: 0 10px 40px rgba(0,0,0,.4); }
  h1 { font-size: 18px; margin: 0 0 4px; }
  p { color: #9aa0aa; font-size: 13px; margin: 0 0 18px; line-height: 1.5; }
  label { display: block; font-size: 12px; color: #9aa0aa; margin-bottom: 6px; }
  input { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 9px;
          border: 1px solid #2a2d35; background: #0e1014; color: #e8e8ea; font-size: 14px; }
  button { margin-top: 16px; width: 100%; padding: 11px; border: 0; border-radius: 9px;
           background: #e44c2a; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:hover { background: #d03e1e; }
  .err { background: #2a1416; border: 1px solid #5a2327; color: #ffb4b4; font-size: 13px;
         padding: 9px 11px; border-radius: 8px; margin-bottom: 14px; }
  .brand { font-size: 12px; color: #6b7280; margin-top: 18px; text-align: center; }
  .speed { color: #e44c2a; font-weight: 600; }
`;

export function loginPage(encodedState: string, error: string | null): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cerebras Connector — sign in</title><style>${STYLE}</style></head>
<body><form class="card" method="POST" action="/authorize">
  <h1>Cerebras Connector</h1>
  <p>Connect your AI assistant to <span class="speed">Gemma 4 31B</span> running on Cerebras ultra-fast inference.
     Enter your connector password to allow access.</p>
  ${error ? `<div class="err">${esc(error)}</div>` : ""}
  <label for="password">Connector password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
  <input type="hidden" name="state" value="${esc(encodedState)}">
  <button type="submit">Connect</button>
  <div class="brand">Cerebras Connector · Gemma 4 · Ultra-fast inference</div>
</form></body></html>`;
}

export function landingPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cerebras Connector</title><style>${STYLE}</style></head>
<body><div class="card">
  <h1>Cerebras Connector</h1>
  <p>An MCP connector that gives your AI assistant access to <span class="speed">Gemma 4 31B</span>
     on Cerebras ultra-fast inference — with web search, vision, reasoning, and tool calling.
     Add it in Claude or ChatGPT as a custom MCP server using this URL with <code>/sse</code> appended.</p>
  <div class="brand">Cerebras Connector · Gemma 4 · Ultra-fast inference</div>
</div></body></html>`;
}
