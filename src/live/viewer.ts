export function liveViewHtml(token: string, takeover: boolean): string {
  const safeToken = token.replace(/[^a-f0-9]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Sofia live view</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: #0b1220; color: #e5e7eb; }
    header { padding: 12px 16px; display: flex; justify-content: space-between; gap: 12px; background: #111827; }
    img { display: block; width: 100%; height: auto; background: #000; cursor: ${takeover ? "crosshair" : "default"}; }
    .hint { opacity: .75; font-size: 14px; }
  </style>
</head>
<body>
  <header>
    <strong>Sofia live computer use</strong>
    <span class="hint">${takeover ? "Takeover: click and type on the screen." : "Watch only. Use /takeover in chat to control."}</span>
  </header>
  <img id="screen" alt="Live screen" src="/live/${safeToken}/stream"/>
  <script>
    const takeover = ${takeover ? "true" : "false"};
    const token = ${JSON.stringify(safeToken)};
    const screen = document.getElementById("screen");
    if (takeover && screen) {
      screen.addEventListener("click", async (event) => {
        const rect = screen.getBoundingClientRect();
        const x = Math.round((event.clientX - rect.left) * (screen.naturalWidth / rect.width));
        const y = Math.round((event.clientY - rect.top) * (screen.naturalHeight / rect.height));
        await fetch("/live/" + token + "/input", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "click", x, y }),
        });
      });
      window.addEventListener("keydown", async (event) => {
        if (event.key === "F5") return;
        event.preventDefault();
        const payload = event.key.length === 1
          ? { type: "type", text: event.key }
          : { type: "key", key: event.key };
        await fetch("/live/" + token + "/input", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      });
    }
  </script>
</body>
</html>`;
}
