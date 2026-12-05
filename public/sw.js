// Roundtable service worker: phone notifications, and opening the app when one is tapped.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = { title: "Roundtable", body: e.data && e.data.text() };
  }
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      // Don't buzz if the chat is open and on screen.
      if (wins.some((w) => w.visibilityState === "visible")) return;
      return self.registration.showNotification(d.title || "Roundtable", {
        body: d.body || "",
        tag: d.tag || "roundtable",
        renotify: true,
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        data: { url: d.url || "/" },
      });
    })
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      const w = wins.find((x) => new URL(x.url).origin === self.location.origin);
      return w ? w.focus() : self.clients.openWindow(e.notification.data?.url || "/");
    })
  );
});

// Network only (chat must be live), but having a fetch handler lets browsers offer "Install".
self.addEventListener("fetch", () => {});
