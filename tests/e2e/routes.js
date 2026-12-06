// Every page the browser checks visit, by who visits it (redesign R0.7: the smoke test's crawl and the visual kit
// use this one list, so a page added to one is added to both). `data` is what server.seed() returns.
// An entry is a path, or { route, expect, name }: expect for a page that answers another status; name for a page
// whose path holds a date or an id, so its screenshots keep one name from run to run (the seeded dates move).
function routes(data) {
  const { dates } = data;
  return {
    public: [
      "/", "/submit-form", "/plan-view", { route: `/plan-view?date=${dates.previous[0]}`, name: "plan-view-past" },
      "/master-bank", { route: `/bhajan/${data.bhajanId}`, name: "bhajan" }, "/bulletins",
      { route: `/bulletins/${data.bulletinId}`, name: "bulletin" }, "/singer/login",
      "/notification-settings", "/my-reports", "/my-activity", "/database", "/admin-login", "/forgot-password",
      "/about", "/privacy",
      { route: "/this-page-does-not-exist", expect: 404 }
    ],
    singer: ["/singer/hub", "/my-hub", "/submit-form", "/plan-view", "/my-activity"],
    admin: [
      "/admin", { route: `/admin/date/${dates.next}`, name: "admin-session-next" },
      { route: `/admin/date/${dates.previous[0]}`, name: "admin-session-past" }, "/admin/edit/1", "/admin/missing-bhajans",
      "/admin/activity-logs", "/admin/rules", "/admin/import-sessions", "/admin/admin-users", "/admin/admin-users/new",
      "/admin/analytics", "/admin/singers", "/admin/singer-dictionary", "/admin/bulletins", "/admin/bulletins/new",
      { route: `/admin/bulletins/${data.bulletinId}/edit`, name: "admin-bulletin-edit" }, "/admin/notifications",
      "/admin/reports", "/admin/archived-master-bhajans", "/admin/languages",
      "/admin/diwali", "/admin/diwali/entry", "/admin/diwali/import", "/admin/diwali/sequence/editor", "/admin/design"
    ],
    // The studio connects to the local audio bridge: visited only when no real bridge is running.
    studio: "/admin/live-stream"
  };
}

module.exports = { routes };
