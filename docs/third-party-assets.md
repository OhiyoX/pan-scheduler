# Third-party browser assets

Assets vendored into `app/core/src/web/assets/` and served from the app's own origin (CSP `script-src 'self'`; no CDN).

| File | Upstream | Version | License | Purpose |
| --- | --- | --- | --- | --- |
| `app/core/src/web/assets/gsap.min.js` | `dist/gsap.min.js` from [greensock/GSAP](https://github.com/greensock/GSAP) | 3.15.1 | GreenSock Standard License (`https://gsap.com/standard-license`); original header retained in file | Optional page-content stagger entrance enhancement; app remains usable without it or with reduced motion |

## Updating GSAP

1. Copy `dist/gsap.min.js` from the pinned ref checkout over `app/core/src/web/assets/gsap.min.js` without editing its header.
2. Record the new version here.
3. Run `node --test` in `app/core`, including `test/integration/release-identity.test.mjs` (asset URL hash changes with bytes).
