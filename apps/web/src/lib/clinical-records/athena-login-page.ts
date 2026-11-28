// Use the vendor's standard button assets with a normal link so PKCE stays server-owned.
// Mirrored from the public login-with-athenahealth sample so the member’s browser
// contacts the vendor only after the member chooses its login button.
const button = "/athena-login";
const headers = {
  "Cache-Control": "no-store",
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": `default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function renderAthenaLoginPage(destination: string | null): Response {
  if (!destination) return new Response("Return to Medical Records to start a new connection.", { headers, status: 400 });
  return new Response(athenaLoginHtml(destination), { headers });
}

export function athenaLoginHtml(destination: string): string {
  const href = destination.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect your athenahealth records</title><link rel="stylesheet" href="${button}/button.css">
<style>body{margin:0;padding:2rem 1.5rem;font:1rem system-ui,sans-serif;color:#142126}main{max-width:30rem;margin:12vh auto}h1{font-size:1.65rem}</style>
</head><body><main><h1>Connect your athenahealth records</h1><p>Sign in with your patient portal account to choose what to share with Murph.</p>
<a href="${href}" class="btn athenahealthsignin logo_white"><span class="ah_login_left_div">Log in with</span>
<span class="ah_login_right_div"><img class="logo" alt="athenahealth" src="${button}/logo.svg"></span></a>
</main></body></html>`;
}
