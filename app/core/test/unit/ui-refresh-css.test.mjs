import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 2026-12-24 UI refresh (2026-12-25 Clean Slate follow-up): the stylesheet is
// checked for the current tokens, WCAG contrast of the critical text/CTA pairs,
// and the layout, dialog, motion and touch rules. The older css-tokens /
// ui-redesign tests keep the previous hard contracts; this file pins the
// refresh on top of them.

const cssPath = join(dirname(fileURLToPath(import.meta.url)), "../../src/web/assets/app.css");
const css = readFileSync(cssPath, "utf8");

function blockAt(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${marker} exists`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`unterminated block for ${marker}`);
}

function mediaBlocks(predicate) {
  const out = [];
  let at = 0;
  while ((at = css.indexOf("@media", at)) !== -1) {
    const open = css.indexOf("{", at);
    const head = css.slice(at, open);
    if (!(typeof predicate === "function" ? predicate(head) : predicate.test(head))) {
      at = open + 1;
      continue;
    }
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          out.push(css.slice(open + 1, i));
          at = i + 1;
          break;
        }
      }
    }
  }
  return out;
}

function parseTokens(inner) {
  const map = {};
  for (const match of inner.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}]+)/g)) {
    map[match[1]] = match[2].trim();
  }
  return map;
}

const darkTokens = parseTokens(blockAt(css, ":root,[data-theme=dark]{"));
const lightTokens = parseTokens(blockAt(css, "[data-theme=light]{"));
const prefersLightTokens = parseTokens(
  blockAt(css.slice(css.indexOf("@media (prefers-color-scheme:light)")), ":root:not([data-theme]){"),
);
const rootTokens = parseTokens(blockAt(css, ":root{"));

const DARK = {
  "--bg": "#101318", "--side": "#101318", "--pane": "#14171d", "--elev": "#1b1f27",
  "--field": "#191c23", "--line": "#23272f", "--line2": "#2e333d",
  "--hover": "rgba(255,255,255,.035)", "--sel": "rgba(255,255,255,.065)",
  "--tx": "#e6e8eb", "--tx2": "#a0a6b0", "--tx3": "#8b95a3", "--tx4": "#5c646f",
  "--accent": "#3a84ee", "--accent-tx": "#82c4ff", "--accent-bg": "rgba(58,132,238,.14)",
  "--accent-fill": "#2f6fe4", "--accent-fill-hover": "#255fd0", "--focus": "#82c4ff",
  "--ok": "#4cc38a", "--ok-bg": "rgba(76,195,138,.12)",
  "--amber": "#ffb454", "--amber-bg": "rgba(255,180,84,.12)",
  "--danger": "#f07070", "--danger-bg": "rgba(240,112,112,.10)", "--danger-fill": "#c93b3b",
  "--scrim": "rgba(0,0,0,.55)",
};

const LIGHT = {
  "--bg": "#f7f7f8", "--side": "#f7f7f8", "--pane": "#ffffff", "--elev": "#ffffff",
  "--field": "#f4f4f5", "--line": "#ececee", "--line2": "#dfdfe3",
  "--hover": "rgba(0,0,0,.03)", "--sel": "rgba(0,0,0,.055)",
  "--tx": "#17181b", "--tx2": "#5c6068", "--tx3": "#68707d", "--tx4": "#b9bdc5",
  "--accent": "#2f74e0", "--accent-tx": "#1d5fc9", "--accent-bg": "rgba(47,116,224,.10)",
  "--accent-fill": "#2f6fe4", "--accent-fill-hover": "#255fd0", "--focus": "#2f6fe4",
  "--ok": "#0f7b63", "--ok-bg": "rgba(15,123,99,.10)",
  "--amber": "#9a5800", "--amber-bg": "rgba(180,110,5,.11)",
  "--danger": "#b42323", "--danger-bg": "rgba(180,35,35,.07)", "--danger-fill": "#b42323",
  "--scrim": "rgba(20,20,25,.32)",
};

function parseHex(value) {
  let hex = value.trim().replace(/^#/, "");
  if (hex.length === 3) hex = [...hex].map((c) => c + c).join("");
  assert.equal(hex.length, 6, `${value} is a hex colour`);
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
}
function luminance(value) {
  const [r, g, b] = parseHex(value).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test("dark/light palettes define the exact 2026-12-25 Clean Slate tokens", () => {
  for (const [name, tokens, expected] of [
    ["dark", darkTokens, DARK],
    ["light", lightTokens, LIGHT],
    ["prefers-color-scheme:light", prefersLightTokens, LIGHT],
  ]) {
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(tokens[key], value, `${name} ${key}`);
    }
  }
  // The OS-preference block and the explicit light block cannot drift apart.
  for (const key of Object.keys(LIGHT)) {
    assert.equal(prefersLightTokens[key], lightTokens[key], `${key} matches between light blocks`);
  }
  // Shadows stay neutral (no colour glow) and exist in both themes.
  for (const [name, tokens] of [["dark", darkTokens], ["light", lightTokens]]) {
    assert.match(tokens["--shadow"], /rgba\(/, `${name} --shadow defined`);
    assert.match(tokens["--shadow-sm"], /rgba\(/, `${name} --shadow-sm defined`);
    assert.doesNotMatch(tokens["--shadow"], /var\(--(accent|ok|amber|danger)\)/, `${name} shadow has no colour glow`);
  }
});

test("shape and motion tokens keep density and replace the old easing", () => {
  assert.equal(rootTokens["--hh"], "52px");
  assert.equal(rootTokens["--item"], "32px");
  assert.equal(rootTokens["--r"], "8px");
  assert.equal(rootTokens["--r2"], "12px");
  assert.equal(rootTokens["--r3"], "16px");
  assert.equal(rootTokens["--dur-1"], "120ms");
  assert.equal(rootTokens["--dur-2"], "180ms");
  assert.equal(rootTokens["--dur-3"], "240ms");
  assert.equal(rootTokens["--dur-4"], "320ms");
  assert.equal(rootTokens["--ease"], "cubic-bezier(.22,.8,.28,1)");
  assert.equal(rootTokens["--ease-out"], "cubic-bezier(.16,1,.3,1)");
  assert.equal(rootTokens["--ease-in-out"], "cubic-bezier(.65,0,.35,1)");
});

test("critical text, status, CTA and focus pairs meet WCAG contrast", () => {
  for (const [name, tokens] of [["dark", darkTokens], ["light", lightTokens]]) {
    for (const ink of ["--tx", "--tx2", "--tx3", "--accent-tx", "--ok", "--amber", "--danger"]) {
      for (const surface of ["--bg", "--pane", "--field"]) {
        const ratio = contrast(tokens[ink], tokens[surface]);
        assert.ok(ratio >= 4.5, `${name} ${ink} on ${surface} is ${ratio.toFixed(2)}:1 (need 4.5)`);
      }
    }
    for (const fill of ["--accent-fill", "--danger-fill"]) {
      const ratio = contrast("#ffffff", tokens[fill]);
      assert.ok(ratio >= 4.5, `${name} white on ${fill} is ${ratio.toFixed(2)}:1 (need 4.5)`);
    }
    for (const surface of ["--bg", "--pane", "--field"]) {
      const ratio = contrast(tokens["--focus"], tokens[surface]);
      assert.ok(ratio >= 3, `${name} --focus on ${surface} is ${ratio.toFixed(2)}:1 (need 3)`);
    }
  }
});

test("no transition animates every property", () => {
  assert.doesNotMatch(css, /transition\s*:[^;}]*\ball\b/);
});

test("main uses the canvas surface and panels, tables, cards and lists use pane", () => {
  assert.match(css, /\.main\{[^}]*background:var\(--bg\)/);
  assert.match(css, /\.bar\{[^}]*background:var\(--pane\)/);
  assert.match(css, /\.tw\{[^}]*background:var\(--pane\)/);
  assert.match(css, /\.list\{[^}]*background:var\(--pane\)/);
  assert.match(css, /\.drawer\{[^}]*background:var\(--pane\)/);
  assert.match(css, /\.dbody\{[^}]*overscroll-behavior:contain/);
  assert.match(css, /\.empty \.ic\{[^}]*border-radius:var\(--r2\)/);
});

test("primary and danger buttons use fill tokens without brightness filters", () => {
  assert.match(css, /\.btn\.primary\{[^}]*background:var\(--accent-fill\)[^}]*color:#fff/);
  assert.match(css, /\.btn\.primary:hover\{[^}]*background:var\(--accent-fill-hover\)/);
  assert.match(css, /\.btn\.danger\{[^}]*background:var\(--danger-fill\)[^}]*color:#fff/);
  assert.doesNotMatch(css, /filter\s*:\s*brightness/);
  assert.match(css, /@media \(prefers-reduced-motion:no-preference\)\{/);
});

test("focus ring uses --focus and inputs get a visible focus ring", () => {
  assert.match(css, /:focus-visible\{[^}]*outline:2px solid var\(--focus\);outline-offset:2px/);
  assert.match(css, /\.inp:focus,\.sel:focus\{[^}]*border-color:var\(--accent\)/);
  assert.match(css, /\.inp::placeholder\{[^}]*color:var\(--tx3\)/);
});

test("focus never reshapes an element and table rows use a clean inset ring", () => {
  const focusRule = css.match(/:focus-visible\{([^}]*)\}/)?.[1] ?? "";
  assert.match(focusRule, /outline:2px solid var\(--focus\);outline-offset:2px/);
  assert.doesNotMatch(focusRule, /border-radius/, "the generic focus ring does not invent rounded corners");
  assert.match(css, /\[data-quiet-focus\]:focus-visible\{outline:none\}/);
  assert.match(css, /\.tbl tbody tr:focus-visible\{outline:none;border-radius:0\}/);
  assert.match(css, /\.tbl tbody tr:focus-visible:not\(\[data-quiet-focus\]\) td\{box-shadow:inset 0 2px 0 var\(--focus\),inset 0 -2px 0 var\(--focus\)\}/);
  assert.match(css, /\.tbl tbody tr:focus-visible:not\(\[data-quiet-focus\]\) td:first-child\{box-shadow:inset 2px 0 0 var\(--focus\),inset 0 2px 0 var\(--focus\),inset 0 -2px 0 var\(--focus\)\}/);
  assert.match(css, /\.tbl tbody tr:focus-visible:not\(\[data-quiet-focus\]\) td:last-child\{box-shadow:inset -2px 0 0 var\(--focus\),inset 0 2px 0 var\(--focus\),inset 0 -2px 0 var\(--focus\)\}/);
});

test("sticky cells show one exact row tint over an opaque pane", () => {
  assert.match(css, /@property --row-tint\{syntax:"<color>";inherits:true;initial-value:transparent\}/,
    "registering the tint lets the transition interpolate for the row and its sticky cell together");
  assert.match(css, /\.tbl tbody tr\{background-color:var\(--row-tint,transparent\);transition:--row-tint \.1s\}/);
  assert.doesNotMatch(css, /\.tbl tbody tr\{[^}]*transition:background-color/,
    "the row background must not animate separately from the inherited tint");
  assert.match(css, /\.tbl tbody tr:hover\{--row-tint:var\(--hover\)\}/);
  assert.match(css, /\.tbl tbody tr\.cur\{--row-tint:var\(--sel\)\}/);
  assert.match(css, /\.tbl tbody tr\.fail\{--row-tint:var\(--danger-bg\)\}/);
  assert.match(css, /\.tbl \.stick\{position:sticky;z-index:2;background-color:var\(--pane\);background-image:linear-gradient\(var\(--row-tint,transparent\),var\(--row-tint,transparent\)\)\}/);
  assert.doesNotMatch(css, /--row-bg/, "sticky cells no longer stack a second translucent fill");
  assert.match(css, /@keyframes row-hit-stick\{[^}]*background-color:/);
});

test("stats lift on hover and segmented choices sit on elev with shadow", () => {
  assert.match(css, /\.stat\{[^}]*box-shadow:var\(--shadow-sm\)/);
  assert.match(css, /\.stat:hover\{[^}]*transform:translateY\(-1px\)/);
  assert.match(css, /\.seg button\.on,\.seg a\.on\{[^}]*background:var\(--elev\)[^}]*box-shadow:var\(--shadow-sm\)/);
  assert.match(css, /\.tbl tbody tr\.click:hover td:first-child\{[^}]*box-shadow:inset 2px 0 0 var\(--accent\)/);
  assert.match(css, /\.side \.ni\.on::before\{[^}]*background:var\(--accent\)/);
});

test("mobile bar stays one compact 52px row aligned to page padding", () => {
  assert.match(css, /\.bar-actions\{[^}]*display:flex[^}]*margin-left:auto/);
  const mobile = mediaBlocks((head) => /max-width:\s*720px/.test(head)).join("\n");
  assert.match(mobile, /\.main > \.bar\{[^}]*height:var\(--hh\)[^}]*min-height:var\(--hh\)[^}]*flex-wrap:nowrap[^}]*padding:0 var\(--s4\)/);
  assert.match(mobile, /\.main > \.bar h1\{[^}]*flex:1 1 auto[^}]*min-width:0/);
  assert.match(mobile, /\.main > \.bar h1 \.crumbp\{display:none\}/);
  assert.match(mobile, /\.main > \.bar \[data-ctx-slot\]\{display:flex;flex:none/);
  assert.match(mobile, /\.bar-actions\{[^}]*flex:none[^}]*margin-left:0[^}]*justify-content:flex-end[^}]*flex-wrap:nowrap/);
  const narrow = mediaBlocks((head) => /max-width:\s*360px/.test(head)).join("\n");
  assert.doesNotMatch(narrow, /\.main > \.bar\{[^}]*padding:/, "narrow phones keep the same 16px edge alignment");
  assert.match(narrow, /\.main > \.bar \.ctx-switch\{gap:var\(--s1\);padding:0 var\(--s1\)\}/);
  assert.match(narrow, /\.main > \.bar \.ctx-switch \.i:first-child\{display:none\}/);
});

test("label-only busy buttons put the spinner inline and keep the button box", () => {
  assert.match(css, /\.btn\.is-busy:not\(:has\(>\.i\)\)\{gap:4px;padding:0 6px\}/);
  assert.match(css, /\.btn\.sm\.is-busy:not\(:has\(>\.i\)\)\{gap:2px;padding:0 4px\}/);
  assert.match(css, /\.btn\.is-busy:not\(:has\(>\.i\)\)::before\{[^}]*position:static;width:8px;height:8px;margin:0[^}]*flex:none/);
  assert.match(css, /\.btn\.sm\.is-busy:not\(:has\(>\.i\)\)::before\{[^}]*width:6px;height:6px;margin:0[^}]*flex:none/);
  assert.doesNotMatch(css, /\.btn\.is-busy:not\(:has\(>\.i\)\)::before\{[^}]*left:/);
  assert.match(css, /\.bar h1 \.ttl\{min-width:0\}/);
  assert.match(css, /\.bar h1 \.cnt\{flex:none\}/);
});

test("sortable headers use a full-width button and geometric aria-sort arrows", () => {
  assert.match(css, /th\.sortable\{[^}]*cursor:default/);
  assert.doesNotMatch(css, /[↕↑↓]/);
  assert.match(css, /button\.sorth\{[^}]*width:100%[^}]*height:36px[^}]*font:inherit/);
  assert.match(css, /button\.sorth::after\{[^}]*content:""[^}]*border-/);
  assert.match(css, /th\[aria-sort="ascending"\] button\.sorth::after\{[^}]*opacity:1/);
  assert.match(css, /th\[aria-sort="descending"\] button\.sorth::after\{[^}]*transform:rotate\(180deg\)/);
  assert.match(css, /button\.sorth:focus-visible\{[^}]*outline:2px solid var\(--focus\)/);
});

test("the confirm modal is a native dialog with a scrim backdrop", () => {
  assert.match(css, /dialog\.modal\[open\]\{[^}]*position:fixed[^}]*background:var\(--elev\)[^}]*border-radius:var\(--r3\)[^}]*box-shadow:var\(--shadow\)/);
  assert.match(css, /dialog\.modal::backdrop\{[^}]*background:var\(--scrim\)/);
  assert.match(css, /dialog\.modal\[open\]::backdrop\{[^}]*opacity:1/);
  assert.match(css, /@starting-style\{/);
  assert.match(css, /allow-discrete/);
  assert.doesNotMatch(css, /\/\*[^*]*\*\/[^{]*\.modal\.on/); // no stale class toggle rule in comments either
  assert.doesNotMatch(css, /(^|\})\.modal\.on\{/m);
  assert.doesNotMatch(css, /#mscrim/);
  const mobile = mediaBlocks((head) => /max-width:\s*720px/.test(head)).join("\n");
  assert.match(mobile, /\.modal\{top:auto;bottom:calc\(16px \+ env\(safe-area-inset-bottom\)\)\}/);
});

test("menus enter with a transform/opacity transition and transform-origin", () => {
  const menuBase = css.match(/\.menu\{([^}]*)\}/)?.[1] ?? "";
  const dialogBase = css.match(/dialog\.modal\{([^}]*)\}/)?.[1] ?? "";
  assert.match(menuBase, /transform-origin:top left/);
  assert.doesNotMatch(menuBase, /transition:/, "closing is instant, never an empty fading shell");
  assert.doesNotMatch(dialogBase, /transition:/, "closed dialog never flashes an empty box");
  assert.match(css, /\.menu\.on\{[^}]*opacity:1[^}]*transform:none[^}]*transition:/);
  assert.match(css, /dialog\.modal\[open\]\{[^}]*transition:/);
  assert.match(css, /@starting-style\{[\s\S]*\.menu\.on\{[^}]*opacity:0/);
});

test("toast lifts above the mobile bar, busy buttons spin, copied state shows ok", () => {
  const mobile = mediaBlocks((head) => /max-width:\s*720px/.test(head)).join("\n");
  assert.match(mobile, /\.toast\{[^}]*bottom:calc\(56px \+ env\(safe-area-inset-bottom\) \+ 12px\)/);
  assert.match(mobile, /\.drawer\{[^}]*border-radius:var\(--r3\) var\(--r3\) 0 0/);
  assert.match(mobile, /\.sheet-handle\{display:flex/);
  assert.match(mobile, /\.sheet-handle>span\{[^}]*width:36px;height:4px/);
  assert.match(css, /\.is-busy>\.i\{[^}]*visibility:hidden/);
  assert.match(css, /\.is-busy::before\{[^}]*animation:spin/);
  assert.match(css, /@keyframes spin\{/);
  assert.match(css, /\[data-copied="1"\]\{[^}]*color:var\(--ok\)/);
  assert.match(css, /\.menu \.mi\[data-copied="1"\] \.i\{[^}]*color:var\(--ok\)/);
});

test("busy buttons stay opaque and loading hides wrapped bar actions", () => {
  assert.match(css, /\.btn\.is-busy:disabled,?\.btn\.is-busy\.is-disabled\{[^}]*opacity:1/);
  assert.match(css, /\.main > \.bar\.is-loading > \.bar-actions\{[^}]*display:none/);
});

test("view transitions fade the root and content under no-preference", () => {
  const noPref = mediaBlocks((head) => /prefers-reduced-motion:\s*no-preference/.test(head)).join("\n");
  assert.match(noPref, /::view-transition-old\(root\)[^{]*\{[^}]*var\(--dur-/);
  assert.match(noPref, /::view-transition-new\(content\)[^{]*\{[^}]*animation:vtIn/);
  assert.match(css, /@keyframes vtIn\{/);
});

test("reduced motion turns off the new spatial, spinner and transition effects", () => {
  const reduce = mediaBlocks((head) => /prefers-reduced-motion:\s*reduce/.test(head)).join("\n");
  assert.match(reduce, /\.menu\.on[^{]*\{[^}]*animation:none/);
  assert.match(reduce, /\.is-busy::before[^{]*\{[^}]*animation:none/);
  assert.match(reduce, /::view-transition-old\(root\)[^{]*\{[^}]*animation:none/);
  assert.match(reduce, /transform:none/);
  assert.match(reduce, /\.mc\.hit-flash\{[^}]*animation:none/);
  assert.match(reduce, /\.drawer:not\(\.on\)/);
  assert.match(reduce, /\.scrim/);
  assert.match(reduce, /dialog\.modal/);
  assert.match(reduce, /\.menu\.on/);
});

test("coarse pointers get 44px icon-button hit areas and control heights", () => {
  const coarse = mediaBlocks((head) => /pointer:\s*coarse/.test(head)).join("\n");
  assert.match(coarse, /\.ibtn::after\{[^}]*width:44px;height:44px/);
  assert.match(coarse, /\.btn,\.inp,\.sel,\.search,\.pick-btn[^{]*\{[^}]*min-height:44px/);
  assert.match(coarse, /\.ctx-switch[^{]*\{[^}]*min-height:44px/);
  assert.match(coarse, /\.menu \.mi[^{]*\{[^}]*min-height:44px/);
});
