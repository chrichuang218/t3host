// HTML shell of the standalone dashboard. Design tokens mirror T3 Code's default light/dark
// themes (MIT, (c) T3 Tools Inc.) so the shared React UI looks the same outside the app.

const TOKENS = `
:root{color-scheme:light;--radius:.5rem;--background:oklch(99.2% 0 0);--foreground:#18181b;--card:#fff;--card-foreground:#18181b;
--popover:#fff;--popover-foreground:#18181b;--primary:oklch(.488 .217 264);--primary-foreground:#fff;--secondary:#fafafa;
--secondary-foreground:#27272a;--muted:#fafafa;--muted-foreground:#71717a;--accent:#f4f4f5;--accent-foreground:#18181b;
--border:#e4e4e7;--input:#d4d4d8;--ring:var(--primary);--destructive:#ef4444;--destructive-foreground:#b91c1c;
--info:#3b82f6;--info-foreground:#1d4ed8;--success:#10b981;--success-foreground:#047857;--warning:#f59e0b;
--warning-foreground:#b45309;--glass-opacity:80%;--glass-blur:12px;--glass-saturation:1.14;
--font-sans:-apple-system,BlinkMacSystemFont,"Inter Variable","Segoe UI",system-ui,sans-serif}
html.dark{color-scheme:dark;--background:#000;--foreground:#f5f5f5;--card:color-mix(in srgb,#0a0a0a 97%,#fff);
--card-foreground:#f5f5f5;--popover:color-mix(in srgb,#0a0a0a 97%,#fff);--popover-foreground:#f5f5f5;--primary:oklch(.571 .21 264);
--secondary:rgb(255 255 255/3%);--secondary-foreground:#f5f5f5;--muted:rgb(255 255 255/3%);--muted-foreground:#a3a3a3;
--accent:rgb(255 255 255/4%);--accent-foreground:#f5f5f5;--border:rgb(255 255 255/8%);--input:rgb(255 255 255/11%);
--destructive:color-mix(in srgb,#ef4444 90%,#fff);--destructive-foreground:#f87171;--info-foreground:#60a5fa;
--success-foreground:#34d399;--warning-foreground:#fbbf24;--glass-blur:16px;--glass-saturation:1.08}
html,body{margin:0;background:var(--background);color:var(--foreground);font-family:var(--font-sans)}
`;

export function dashboardHtml({
  token,
  nonce,
  lang,
}: {
  token: string;
  nonce: string;
  lang: string;
}): string {
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>T3Host</title>
<style>${TOKENS}</style>
<script nonce="${nonce}">
(function(){var m=matchMedia("(prefers-color-scheme: dark)");function s(){document.documentElement.classList.toggle("dark",m.matches)}s();m.addEventListener("change",s)})();
</script>
</head>
<body>
<div id="app"></div>
<script src="/app.js"></script>
<script nonce="${nonce}">
(function(){
  var token = ${JSON.stringify(token)};
  function rpc(method, params){
    return fetch("/rpc",{method:"POST",headers:{"content-type":"application/json","x-t3host-token":token},body:JSON.stringify({method:method,params:params||{}})})
      .then(function(r){return r.json()})
      .then(function(j){if(!j.ok) throw new Error(j.error||"Request failed"); return j.data});
  }
  window.__t3hostApp.mountPage(document.getElementById("app"), { rpc: rpc });
})();
</script>
</body>
</html>`;
}
