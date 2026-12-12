// Light or dark, remembered on this device. Light is the app's own look, so it's the default.
// index.html sets a saved choice before the first paint.
const KEY = "handover.theme";
const BAR = { light: "#F7E6E2", dark: "#1C0B11" };
export type Theme = keyof typeof BAR;
export const theme = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
export function setTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem(KEY, t);
  paintBar();
}
export const paintBar = () => document.querySelector('meta[name="theme-color"]')?.setAttribute("content", BAR[theme()]);
