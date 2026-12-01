const firebaseConfig = {
  apiKey: "AIzaSyDw6gEB35kN91drrtVXJ8jjytroccAUkyU",
  authDomain: "web-push-f72d9.firebaseapp.com",
  projectId: "web-push-f72d9",
  storageBucket: "web-push-f72d9.firebasestorage.app",
  messagingSenderId: "1060896211183",
  appId: "1:1060896211183:web:aa547b2d2a47b727dddb1a",
  measurementId: "G-W5HXFWJV8R",
};
console.log("config from firebase messaging sw", self.firebaseConfig);

if (!firebase.apps.length) {
  firebase.initializeApp(firebaseConfig);
}

// Function to send message to the page from the SW
async function sendMessage(msg) {
  var allClients = await clients.matchAll({ includeUncontrolled: true });

  return Promise.all(
    allClients.map(function clientMsg(client) {
      // Make a new message channel for each client that we are talking to
      var chan = new MessageChannel(); // This creates two port one for the sw and one for the page
      //chan.port1.onmessage = onMessage; // Listen for messages and route it to the onMessage handler
      return client.postMessage(msg, [chan.port2]);
    }),
  );
}

// 2. Notification click handler, registered before firebase's own handler to override it
self.addEventListener("notificationclick", (event) => {
  event.stopImmediatePropagation();
  event.notification.close();

  const rawData = event.notification.data || {};
  const payloadData = rawData.FCM_MSG?.data || rawData;
  const targetUrl = payloadData.actionUrl || payloadData.url || "/";
  // event.waitUntil guarantees that the Service Worker will stay alive until the entire .then() block finishes
  // This prevents premature termination
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientsArr) => {
        console.log("This is the clientsArr", clientsArr);
        console.log("Origin of clientsArr", self.location.origin);
        // If a window is already open on this origin, focus it and navigate
        const fullUrl = new URL(targetUrl, self.location.origin).href;
        console.log("This is the fllurl", fullUrl);
        for (const client of clientsArr) {
          if (client.url.startsWith(self.location.origin)) {
            client.postMessage({
              type: "FCM_ACTION",
              payload: payloadData,
            });
            if ("navigate" in client) {
              return client
                .navigate(fullUrl)
                .then((navigatedClient) => (navigatedClient || client).focus());
            }
            return client.focus();
          }
        }
        // Otherwise open a new window to the target URL
        return self.clients.openWindow(fullUrl);
      }),
  );
});

const messaging = firebase.messaging();

// 1. Custom Push event handler
self.addEventListener("push", (event) => {
  console.log("[SW] Push event received");

  if (!event.data) return;
  // Send message back to the page
  const notifyClientsPromise = sendMessage({ newPushMessageArrival: true });

  let payload;
  try {
    payload = event.data.json();
    // To prevent multiple notifications return if notification
    if (payload?.notification) return;
  } catch (error) {
    console.error("Failed to parse push data", error);
    return;
  }

  // Extract safely from both blocks
  const notification = payload.notification || {};
  const data = payload.data || {};

  const title = notification.title || data.title || "New notification";
  const body = notification.body || data.body || "";
  const icon = notification.icon || data.icon || "/favicon.ico";

  // Merge data so actionUrl is guaranteed to be available on click
  const clickData = {
    ...data,
    ...notification,
    actionUrl: data.actionUrl || data.url || notification.click_action || "/",
  };

  const options = {
    body: body,
    icon: icon,
    badge: notification.badge || data.badge || "/favicon.ico",
    data: clickData,
  };

  event.waitUntil(
    Promise.all([
      notifyClientsPromise,
      self.registration.showNotification(title, options),
    ]),
  );
});

/*
1. self.clients - In a service worker, self refers to the ServiceWorkerGlobalScope
self.clients is a built in browser API that provides access to all execution contexts (browser tabs, standalone PWA windows, iframes) on your website's origin
matchAll({type: "window", includeUncontrolled: true}) - queries the browser for all running tabs/windows belonging to your domain

type: "window" means filter the results to only actual browser tabs or PWA app windows and ignore other background execution contexts like web workers or iframes
includeUncontrolled: true - By default matchAll() finds tabs that are actively controlled by this exact service worker. If a user refreshed the page with ctrl + F5, or opened
the page before the serivce worker finished activating, that tab is considered "uncontrolled". Setting this to true ensures that any tab on your domain is found, even if it has not officially connected to this service worker yet

clientsArr is an array of WindowClient objects representing each open tab
*/
