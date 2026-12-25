/* The service worker of an address the app had before: that address answers /sw.js with this file
   (middleware/movedAddress.js), so a phone that has the old app installed takes it as the app's next version.
   - The pages and files the old app kept on the phone go: every page comes from the server, which says where the app is.
   - Reminders this phone still gets through the old address are shown, and open at the new one. They end when the
     "We have moved" page's button is pressed (public/js/moved.js). */
"use strict";

const NEW_ADDRESS = "https://bhajanplanner.ssssogandhinagar.org";
const ICON = "/images/icons/icon-192x192.png";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) await caches.delete(key);
      await self.clients.claim();
    })()
  );
});

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = (event.data && event.data.json()) || {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || "Bhajan Planner", {
      body: data.body || "",
      icon: ICON,
      badge: ICON,
      tag: data.tag || `bhajan-planner-${Date.now()}`,
      data: { url: data.url || "/" }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let target = NEW_ADDRESS + "/";
  try {
    const url = new URL((event.notification.data && event.notification.data.url) || "/", NEW_ADDRESS);
    // A reminder's link is a page of the app, wherever it was sent from.
    target = NEW_ADDRESS + url.pathname + url.search + url.hash;
  } catch {
    // not an address: Home
  }
  event.waitUntil(self.clients.openWindow(target));
});
