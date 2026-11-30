/**
 * Pushes are sent after the request that caused them is answered (audit P3.8): publishing a bulletin
 * or sending a notification used to wait for every device's push service, so one slow service held the
 * admin's page for minutes and a second click published twice. Jobs run one at a time, in order; each
 * send inside a job has its own timeout (notificationService.js).
 *
 * The queue lives in memory: pushes still waiting when the app restarts are not sent (the notification
 * itself is saved and every device sees it in the app).
 */
const logger = require("./logger");

const jobs = [];
let draining = null;

async function drain() {
  while (jobs.length) {
    const job = jobs.shift();
    try {
      await job.run();
    } catch (err) {
      logger.error({ err, job: job.label }, "A queued push job failed");
    }
  }
}

/** Adds a job (an async function); returns how many jobs are waiting, this one included. */
function enqueuePush(label, run) {
  jobs.push({ label, run });
  if (!draining) {
    draining = drain().finally(() => {
      draining = null;
    });
  }
  return jobs.length;
}

/** Resolves when every queued job has run (tests; a shutdown that wants to finish them). */
function whenIdle() {
  return draining ? draining.then(whenIdle) : Promise.resolve();
}

function waiting() {
  return jobs.length;
}

module.exports = { enqueuePush, whenIdle, waiting };
