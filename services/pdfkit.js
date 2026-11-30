// pdfkit is loaded as an ES module, with import(). pdfkit 0.21 uses fontkit 3, which is published only as an ES
// module, and pdfkit's CommonJS build loads it with require(): that needs Node 22.12 or later, and Railway's build
// does not pin the minor version. Every Node 22 supports import().
let pdfkitReady = null;

function loadPdfKit() {
  pdfkitReady ??= import("pdfkit").then((mod) => mod.default);
  return pdfkitReady;
}

module.exports = { loadPdfKit };
