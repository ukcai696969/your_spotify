import { createTheme, useMediaQuery } from "@mui/material";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSelector } from "react-redux";

import { selectDarkMode } from "./redux/modules/user/selector";

/**
 * Theme variants (Cai's extras).
 *
 * The upstream light / dark / follow choice is persisted server-side as the
 * user's `darkMode` setting, and the server only accepts those three values
 * (see the settings schema in apps/server). "Midnight" is therefore layered
 * on top of that choice instead of replacing it: it is a rich dark variant
 * persisted in localStorage, so it never sends an invalid value to the
 * server and turning it off returns exactly to the previous light/dark/follow
 * behaviour. If the server enum is ever extended with "midnight", a stored
 * server value of "midnight" is honoured here too.
 *
 * Toggling: a small "Midnight" pill is rendered bottom-right (see
 * `ensureMidnightToggle` below) because the Settings scene is owned
 * elsewhere. A future Settings menu item can use `useThemeVariant()` /
 * `setThemeVariant()` from this module and the pill can then be removed.
 */
export type ThemeVariant = "default" | "midnight";

export const MIDNIGHT_THEME_STORAGE_KEY = "your-spotify:theme-variant";
const THEME_VARIANT_EVENT = "your-spotify:theme-variant-change";

/** Fallback accent when no usable artwork colour is available. */
export const MIDNIGHT_DEFAULT_ACCENT = "#a78bfa";
/** Warm gold paired with the (possibly artwork-derived) accent. */
export const MIDNIGHT_SECONDARY = "#e8b15a";

export function getThemeVariant(): ThemeVariant {
  try {
    return window.localStorage.getItem(MIDNIGHT_THEME_STORAGE_KEY) ===
      "midnight"
      ? "midnight"
      : "default";
  } catch {
    return "default";
  }
}

export function setThemeVariant(variant: ThemeVariant) {
  try {
    if (variant === "midnight") {
      window.localStorage.setItem(MIDNIGHT_THEME_STORAGE_KEY, "midnight");
    } else {
      window.localStorage.removeItem(MIDNIGHT_THEME_STORAGE_KEY);
    }
  } catch {
    // Private-mode / storage-disabled browsers: the in-memory event below
    // still applies the variant for this session.
  }
  window.dispatchEvent(
    new CustomEvent<ThemeVariant>(THEME_VARIANT_EVENT, { detail: variant }),
  );
}

export function toggleMidnightTheme() {
  setThemeVariant(getThemeVariant() === "midnight" ? "default" : "midnight");
}

/** React hook for the current variant, for a future Settings control. */
export function useThemeVariant(): [
  ThemeVariant,
  (variant: ThemeVariant) => void,
] {
  const [variant, setVariant] = useState<ThemeVariant>(getThemeVariant);

  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<ThemeVariant>).detail;
      setVariant(detail === "midnight" ? "midnight" : "default");
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === MIDNIGHT_THEME_STORAGE_KEY) {
        setVariant(getThemeVariant());
      }
    };
    window.addEventListener(THEME_VARIANT_EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(THEME_VARIANT_EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return [variant, setThemeVariant];
}

/* ------------------------------------------------------------------ */
/* Album-art-derived accent                                            */
/* ------------------------------------------------------------------ */

function rgbToHsl(r: number, g: number, b: number) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const lightness = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) {
    return { h: 0, s: 0, l: lightness };
  }
  const saturation =
    lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let hue: number;
  if (max === rn) {
    hue = ((gn - bn) / delta) % 6;
  } else if (max === gn) {
    hue = (bn - rn) / delta + 2;
  } else {
    hue = (rn - gn) / delta + 4;
  }
  return { h: (hue * 60 + 360) % 360, s: saturation, l: lightness };
}

function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let rgb: [number, number, number];
  if (h < 60) rgb = [c, x, 0];
  else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x];
  else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return `#${rgb
    .map((v) =>
      Math.round((v + m) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/**
 * Extract a usable accent colour from artwork: a saturation-weighted
 * average of its pixels, normalised to a lightness that stays readable on
 * the Midnight background. Returns null for greyscale artwork, load
 * failures, or CORS-tainted canvases (callers fall back to the default
 * violet/gold palette).
 */
export function extractDominantColour(
  imageUrl: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      try {
        const size = 32;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) {
          resolve(null);
          return;
        }
        context.drawImage(image, 0, 0, size, size);
        const { data } = context.getImageData(0, 0, size, size);
        let rTotal = 0;
        let gTotal = 0;
        let bTotal = 0;
        let weightTotal = 0;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i] ?? 0;
          const g = data[i + 1] ?? 0;
          const b = data[i + 2] ?? 0;
          const a = data[i + 3] ?? 0;
          if (a < 128) continue;
          const { s, l } = rgbToHsl(r, g, b);
          if (l < 0.08 || l > 0.95) continue;
          // Favour vivid, mid-tone pixels over muddy background tones.
          const weight = 0.05 + s * s * (1 - Math.abs(l - 0.5));
          rTotal += r * weight;
          gTotal += g * weight;
          bTotal += b * weight;
          weightTotal += weight;
        }
        if (weightTotal === 0) {
          resolve(null);
          return;
        }
        const { h, s } = rgbToHsl(
          rTotal / weightTotal,
          gTotal / weightTotal,
          bTotal / weightTotal,
        );
        if (s < 0.18) {
          // Essentially greyscale artwork: keep the signature palette.
          resolve(null);
          return;
        }
        resolve(hslToHex(h, Math.min(Math.max(s, 0.45), 0.85), 0.68));
      } catch {
        resolve(null);
      }
    };
    image.onerror = () => resolve(null);
    image.src = imageUrl;
  });
}

/**
 * There is no now-playing / top-artwork hook in the client yet, so the
 * accent is derived from the largest artwork image currently on the page
 * (album/artist covers are served from Spotify's CDN). Pages without
 * artwork simply keep the default accent.
 */
function findArtworkUrl(): string | null {
  const images = Array.from(document.images).filter(
    (img) =>
      img.src.startsWith("http") &&
      (img.src.includes("scdn.co") || img.naturalWidth >= 160),
  );
  // Measure each distinct artwork once; lists repeat the same cover a lot,
  // and clientWidth/clientHeight reads force synchronous layout.
  const measured = new Set<string>();
  const candidates: { src: string; area: number }[] = [];
  images.forEach((img) => {
    if (measured.has(img.src)) return;
    measured.add(img.src);
    candidates.push({ src: img.src, area: img.clientWidth * img.clientHeight });
  });
  return (
    candidates
      .filter((candidate) => candidate.area >= 64 * 64)
      .sort((a, b) => b.area - a.area)[0]?.src ?? null
  );
}

/* ------------------------------------------------------------------ */
/* Toggle pill (until a Settings menu item exists)                     */
/* ------------------------------------------------------------------ */

const TOGGLE_ID = "midnight-theme-toggle";

function ensureMidnightToggle(midnight: boolean) {
  let button = document.getElementById(TOGGLE_ID) as HTMLButtonElement | null;
  if (!button) {
    button = document.createElement("button");
    button.id = TOGGLE_ID;
    button.type = "button";
    button.className = "midnight-theme-toggle";
    button.title = "Toggle the Midnight theme";
    button.addEventListener("click", toggleMidnightTheme);
    document.body.appendChild(button);
  }
  button.textContent = midnight ? "Midnight: on" : "Midnight";
  button.setAttribute("aria-pressed", String(midnight));
  button.setAttribute(
    "aria-label",
    midnight ? "Turn off the Midnight theme" : "Turn on the Midnight theme",
  );
}

/* ------------------------------------------------------------------ */
/* Main theme hook                                                     */
/* ------------------------------------------------------------------ */

export const useTheme = () => {
  const dark = useSelector(selectDarkMode);
  const prefersDarkMode = useMediaQuery("(prefers-color-scheme: dark)");
  const [variant] = useThemeVariant();
  const [accent, setAccent] = useState(MIDNIGHT_DEFAULT_ACCENT);
  const artworkSrcRef = useRef<string | null>(null);

  // Honour a future server-side "midnight" value as well as the local one.
  const midnight = variant === "midnight" || (dark as string) === "midnight";
  const isDark =
    midnight || dark === "dark" || (dark === "follow" && prefersDarkMode);

  // Body class + toggle pill. App.tsx owns the light/dark body class and
  // rewrites it wholesale, so re-assert `midnight-vars` whenever it is
  // clobbered while Midnight is on (and remove it when it is off).
  useEffect(() => {
    const apply = () => {
      if (midnight) {
        if (!document.body.classList.contains("midnight-vars")) {
          document.body.classList.add("midnight-vars");
        }
      } else if (document.body.classList.contains("midnight-vars")) {
        document.body.classList.remove("midnight-vars");
      }
    };
    apply();
    ensureMidnightToggle(midnight);
    const observer = new MutationObserver(apply);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, [midnight]);

  // Remove the pill only when the whole app unmounts.
  useEffect(
    () => () => {
      document.getElementById(TOGGLE_ID)?.remove();
    },
    [],
  );

  // Album-art accent, refreshed (debounced) as page content changes.
  useEffect(() => {
    if (!midnight) {
      artworkSrcRef.current = null;
      setAccent(MIDNIGHT_DEFAULT_ACCENT);
      document.documentElement.style.removeProperty("--midnight-accent");
      return undefined;
    }
    let cancelled = false;
    let timer: number | undefined;
    const scan = () => {
      const src = findArtworkUrl();
      if (!src || src === artworkSrcRef.current) return;
      artworkSrcRef.current = src;
      extractDominantColour(src).then((colour) => {
        if (!cancelled && colour) {
          setAccent(colour);
        }
      });
    };
    scan();
    // Only artwork changes can change the accent. Observing every DOM
    // mutation (chart SVG, skeletons, text) and rescanning all images
    // after each burst was wasted work on every page while Midnight is on.
    const observer = new MutationObserver((records) => {
      const artworkChanged = records.some(
        (record) =>
          (record.type === "attributes" &&
            record.target instanceof HTMLImageElement) ||
          Array.from(record.addedNodes).some(
            (node) =>
              node instanceof HTMLImageElement ||
              (node instanceof Element && node.querySelector("img") !== null),
          ),
      );
      if (!artworkChanged) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(scan, 600);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [midnight]);

  useEffect(() => {
    if (midnight) {
      document.documentElement.style.setProperty("--midnight-accent", accent);
    }
  }, [midnight, accent]);

  const theme = useMemo(
    () =>
      createTheme({
        palette: midnight
          ? {
              mode: "dark",
              primary: { main: accent, contrastText: "#0b0b14" },
              secondary: { main: MIDNIGHT_SECONDARY, contrastText: "#171106" },
              background: { default: "#141424", paper: "#23233a" },
              text: {
                primary: "#f4f1ff",
                secondary: "rgba(232, 228, 255, 0.88)",
                disabled: "rgba(232, 228, 255, 0.55)",
              },
              divider: "rgba(196, 181, 253, 0.32)",
              action: {
                hover: "rgba(196, 181, 253, 0.16)",
                selected: "rgba(196, 181, 253, 0.28)",
              },
            }
          : {
              mode: isDark ? "dark" : "light",
              primary: { main: isDark ? "#ffffff" : "#000000" },
            },
        components: {
          MuiTab: {
            defaultProps: {
              disableRipple: true,
              focusRipple: false,
              disableFocusRipple: true,
              disableTouchRipple: true,
            },
            ...(midnight
              ? {
                  styleOverrides: {
                    root: { "&.Mui-selected": { color: accent } },
                  },
                }
              : {}),
          },
          MuiTabs: {
            styleOverrides: {
              root: { backgroundColor: "var(--content-background)" },
              ...(midnight ? { indicator: { backgroundColor: accent } } : {}),
            },
          },
          MuiPaper: { styleOverrides: { root: { backgroundImage: "unset" } } },
          MuiCheckbox: {
            styleOverrides: { root: { color: "var(--primary) !important" } },
          },
          MuiSkeleton: {
            styleOverrides: { rectangular: { borderRadius: "6px" } },
          },
          ...(midnight
            ? {
                MuiButton: {
                  styleOverrides: {
                    root: {
                      "&.MuiButton-containedPrimary": {
                        backgroundImage: `linear-gradient(120deg, ${accent}, ${MIDNIGHT_SECONDARY})`,
                        color: "#0b0b14",
                        fontWeight: 600,
                      },
                    },
                  },
                },
                MuiLink: { styleOverrides: { root: { color: accent } } },
              }
            : {}),
        },
        shape: { borderRadius: midnight ? 10 : 6 },
      }),
    [accent, isDark, midnight],
  );
  return theme;
};
