/* The setup codes page (views/admin-setup-codes.ejs; release plan S3.10): its Print button. */
(function () {
  "use strict";
  document.addEventListener("click", (e) => {
    const button = e.target.closest ? e.target.closest('[data-action="codes-print"]') : null;
    if (button) window.print();
  });
})();
