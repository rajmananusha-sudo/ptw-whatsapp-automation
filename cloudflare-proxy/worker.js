const ORIGIN = "https://ptw-whatsapp-automation.onrender.com";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildReconnectHtml(targetUrl) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="refresh" content="3" />
  <title>Indus Africa PTW — Reconnecting</title>
  <style>
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#0b1220; color:#f1f5f9; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px; }
    .box { max-width:440px; width:100%; background:#121c2f; border:1px solid #263656; border-radius:16px; padding:24px; text-align:center; }
    h1 { font-size:18px; margin:0 0 8px; }
    p { font-size:13.5px; color:#94a3b8; margin:0 0 18px; line-height:1.5; }
    a { display:inline-block; background:#16a34a; color:#fff; text-decoration:none; padding:11px 18px; border-radius:10px; font-weight:700; font-size:14px; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Indus Africa PTW is Waking Up</h1>
    <p>Server is restarting or waking up from idle. This page will automatically reconnect in 3 seconds...</p>
    <a href="${targetUrl.replace(/"/g, "&quot;")}">Retry Now</a>
  </div>
  <script>setTimeout(function(){ window.location.reload(); }, 3000);</script>
</body>
</html>`;
}

export default {
  async fetch(request) {
    const incomingUrl = new URL(request.url);
    const upstreamUrl = new URL(incomingUrl.pathname + incomingUrl.search, ORIGIN);

    const headers = new Headers(request.headers);
    headers.set("Host", "ptw-whatsapp-automation.onrender.com");
    headers.set("X-Forwarded-Host", incomingUrl.host);
    headers.set("X-Forwarded-Proto", "https");

    const isIdempotent = request.method === "GET" || request.method === "HEAD";
    const retryDelays = isIdempotent ? [1200, 2200] : [];
    let lastResponse = null;

    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        const res = await fetch(upstreamUrl.toString(), {
          method: request.method,
          headers,
          body: isIdempotent ? undefined : request.body,
          redirect: "manual"
        });
        lastResponse = res;
        if (res.status < 502 || res.status > 504 || attempt === retryDelays.length) {
          if (
            res.status >= 502 &&
            res.status <= 504 &&
            isIdempotent &&
            (request.headers.get("accept") || "").includes("text/html")
          ) {
            return new Response(buildReconnectHtml(incomingUrl.toString()), {
              status: 503,
              headers: {
                "Content-Type": "text/html; charset=utf-8",
                "Retry-After": "3",
                "Cache-Control": "no-store"
              }
            });
          }
          return res;
        }
      } catch {
        if (attempt === retryDelays.length) {
          if (isIdempotent && (request.headers.get("accept") || "").includes("text/html")) {
            return new Response(buildReconnectHtml(incomingUrl.toString()), {
              status: 503,
              headers: {
                "Content-Type": "text/html; charset=utf-8",
                "Retry-After": "3",
                "Cache-Control": "no-store"
              }
            });
          }
          return new Response("Upstream unavailable", { status: 502 });
        }
      }
      await sleep(retryDelays[attempt]);
    }

    return lastResponse || new Response("Upstream unavailable", { status: 502 });
  }
};
