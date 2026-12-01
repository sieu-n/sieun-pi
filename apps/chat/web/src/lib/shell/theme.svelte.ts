export type ColorMode = "light" | "dark" | "system";

const KEY = "chat.colorMode";

class Theme {
  mode = $state<ColorMode>(read());

  constructor() {
    if (typeof window === "undefined") return;
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.apply());
    this.apply();
  }

  set(mode: ColorMode): void {
    this.mode = mode;
    try {
      if (mode === "system") localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, mode);
    } catch {}
    this.apply();
  }

  private apply(): void {
    const dark = this.mode === "dark" || (this.mode === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.dataset.colorMode = dark ? "dark" : "light";
    // The installed app's title bar takes the page's theme color, so it matches the top bar in either mode.
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", getComputedStyle(document.documentElement).getPropertyValue("--bg-app").trim());
  }
}

function read(): ColorMode {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

export const theme = new Theme();
