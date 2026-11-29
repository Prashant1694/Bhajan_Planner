/**
 * Sri Sathya Sai Seva Organisation • Gandhinagar Samiti
 * Welcome screen (once per browser session, e.g. after the admin sign-in): it stays only while
 * the page is really loading, then fades out. No timed progress bar: the page underneath is
 * already rendered, so a fixed delay only made the app feel slow.
 */
(function () {
  const loader = document.getElementById("loader-overlay");
  if (!loader) return;

  function removeNow() {
    document.body.classList.remove("loading-lock");
    if (loader.parentNode) loader.parentNode.removeChild(loader);
  }

  // Never inside an embedded tab iframe.
  if (window.self !== window.top) {
    removeNow();
    return;
  }

  // Once per session.
  try {
    if (sessionStorage.getItem("mandir_splash_seen") === "1") {
      removeNow();
      return;
    }
    sessionStorage.setItem("mandir_splash_seen", "1");
  } catch (e) {}

  const quotes = [
    "Love All • Serve All — Help Ever • Hurt Never",
    "Life is a Song • Sing It to Bhagawan",
    "Bhajans purify the mind and cleanse the atmosphere",
    "Where there is Faith, there is Love; Where there is Love, there is Peace",
    "Start the Day with Love • Fill the Day with Love • End the Day with Love",
    "Let the heart sing, not merely the lips"
  ];
  const quoteText = document.getElementById("loader-quote-text");
  if (quoteText) quoteText.textContent = quotes[Math.floor(Math.random() * quotes.length)];

  document.body.classList.add("loading-lock");

  let isDismissed = false;
  function dismissLoader() {
    if (isDismissed) return;
    isDismissed = true;
    loader.classList.add("dismissing");
    document.body.classList.remove("loading-lock");
    setTimeout(() => {
      if (loader.parentNode) loader.parentNode.removeChild(loader);
    }, 650);
  }

  const skipBtn = document.getElementById("loader-skip-btn");
  if (skipBtn) {
    skipBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      dismissLoader();
    });
  }

  if (document.readyState === "complete") dismissLoader();
  else window.addEventListener("load", dismissLoader, { once: true });
  // Safety: never longer than two seconds, and never after Back/Forward.
  setTimeout(dismissLoader, 2000);
  window.addEventListener("pageshow", dismissLoader);
  window.addEventListener("popstate", dismissLoader);
})();
