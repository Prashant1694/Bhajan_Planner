/* "We have moved" (views/moved.ejs), at an address the app had before. The button is a plain link and works without
   this script. With it: the old app's worker on this phone gives way at once (public/moved-sw.js), and going to the new
   address ends the reminders that come through the old one, or each would come twice once they are on there too. */
(function () {
  "use strict";

  var link = document.querySelector("[data-moved-open]");
  var workers = navigator.serviceWorker;
  if (!link || !workers || !workers.getRegistrations) return;

  function quiet() {}

  function each(act) {
    return workers.getRegistrations().then(function (all) {
      return Promise.all(
        all.map(function (reg) {
          return Promise.resolve(act(reg)).catch(quiet);
        })
      );
    });
  }

  each(function (reg) {
    return reg.update();
  }).catch(quiet);

  function endOldReminders() {
    return each(function (reg) {
      var push = reg.pushManager ? reg.pushManager.getSubscription() : Promise.resolve(null);
      return push
        .then(function (sub) {
          return sub ? sub.unsubscribe() : null;
        })
        .catch(quiet)
        .then(function () {
          return reg.unregister();
        });
    });
  }

  link.addEventListener("click", function (e) {
    var newTab = e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
    if (newTab) {
      endOldReminders().catch(quiet);
      return;
    }
    e.preventDefault();
    var gone = false;
    function go() {
      if (gone) return;
      gone = true;
      window.location.href = link.href;
    }
    // Never held up: a phone that does not answer goes on after a moment.
    window.setTimeout(go, 1500);
    endOldReminders().then(go, go);
  });
})();
