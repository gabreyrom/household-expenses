// Shows notifications, and nothing else. There is deliberately no "fetch"
// handler and no cache, so no financial response can ever be stored here.

addEventListener("install", () => { skipWaiting(); });

addEventListener("push", (event) => {
  // Safari withdraws the permission if any message shows nothing, so an unreadable one still shows something.
  let message = {};
  try { message = event.data.json(); } catch { /* the default text below */ }
  const { title = "DuoExpenses", body = "Open the app to see what changed.", tag } = message ?? {};
  event.waitUntil(registration.showNotification(title, { body, tag, icon: "/icon-192.png" }));
});

// The application itself then checks the session and asks to sign in if needed.
addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true })
    .then(([open]) => (open ? open.focus() : clients.openWindow("/"))));
});
