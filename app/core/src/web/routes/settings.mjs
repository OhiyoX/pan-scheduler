import { layout } from "../views/layout.mjs";
import { settingsPage } from "../views/settings.mjs";
import { sendHtml } from "./common.mjs";

export function createSettingsRoutes() {
  return [
    {
      method: "GET",
      match: (path) => path === "/settings",
      handler: ({ res, csrf, db }) => {
        sendHtml(res, 200, layout({
          title: "设置",
          csrf,
          current: "/settings",
          db,
          body: settingsPage(),
        }));
      },
    },
  ];
}
