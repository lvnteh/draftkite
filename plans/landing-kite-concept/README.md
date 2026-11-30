# Landing concept — "Kite" (Colorfigures design language)

**Status:** Prototype / exploration · hero only
**Date:** 2026-11-30
**Author:** Levente + Claude

## The idea

The current DraftKite landing (`src/views/landing.html`, "Version G — Journey")
is clean, flat, SAP-Fiori/Horizon cobalt. This concept explores a different
visual language: the **Colorfigures** look — hand-inked, flat-shaded isometric
objects on warm paper — with a **live, draggable kite as the hero centrepiece.**

Why a kite fits DraftKite specifically:

- The product is literally *DraftKite*. A kite is the obvious mascot.
- The Colorfigures kite *flies*: **launch → climb → fly steady → reel in.** That
  rhymes exactly with the page's existing promise — "turn ideas into forward
  motion", "feedback moves the work forward." The toy *is* the metaphor.
- It's interactive and inviting: drag to turn it all the way round, press
  Launch to watch it climb, let out line, toggle the tail, flip on See-through
  to look inside the spars and bridle. Visitors *play* instead of reading.

## Decisions (locked with the user)

| Decision | Choice |
|---|---|
| Kite embed | **Live interactive `<iframe>`** of the built `kite-out.html` — real 3D camera + see-through, zero re-implementation |
| Scope | **Hero-only exploration** — a focused concept piece, not the whole page yet |
| Palette | **Warm Colorfigures paper + hand-inked feel, cobalt kept as the brand accent** (buttons, links, logo) so it still reads as DraftKite |

## Three takes in this folder

Open any in a browser.

### ★ C) Living scene (current direction) — `hero-field.html`

The vision that stuck: a **hand-inked kite flying over a round grassy field**
under a gentle breeze — **one continuous animated scene that _is_ the page**, no
bordered box. This deliberately steps outside the strict Colorfigures skill
(keeps its *flavour* — inked edges, flat warm fills, the tomato/mustard sail —
but drops the frame, controls and engine).

- **Full-bleed sky**: the sky gradient is the page `background` and bleeds to the
  window edges. Copy + CTAs sit over it; the round knoll anchors the bottom, the
  kite flies high with its line running down to a little winder peg in the grass.
- **Warm day sky** palette (pale cyan → warm haze), mint-green field, cobalt kept
  as the brand accent (buttons, links, kite tip-caps). Dark mode = indigo dusk
  with the sun-glow reading as a moon.
- **Ambient, always-on motion**, all CSS `@keyframes`: the kite bobs & sways on
  its line, the three tail segments wave out of phase, clouds drift across on
  three timelines, grass tufts ripple. **Respects `prefers-reduced-motion`**
  (everything freezes to a still scene).
- Everything is **hand-authored inline SVG** grouped so each piece animates
  independently — kite, spars, tail segments, line, field, clouds, blades. No
  iframe, no JS beyond the theme toggle. The kite diamond is built the
  Colorfigures way (sail split into 4 triangles along spine + spreader, heavy
  silhouette ink, finer inner lines, tip caps, centre boss).
- Two SVG layers with different `preserveAspectRatio` (clouds `xMidYMid`, field
  `xMidYMax slice`) so the composition holds across wide and short viewports.

Renders: `shot-field.png` (light), `shot-field-dark.png` (dark).

### B) Static scene — `hero-static.html`

A purpose-made **static kite scene**, inlined as SVG — no iframe, no JS engine,
no controls — it loads instantly and is themeable. An earlier take, before the
living-scene direction.

- The scene is the full story asked for: **kite → flying line → winder → ground
  board** (with cast shadow), in the Colorfigures hand-inked, flat-shaded
  isometric look.
- `kite-scene.svg` — the extracted scene (48 KB). It was generated *by* the real
  Colorfigures engine (so the projection, flat light/mid/dark shading, ink
  silhouette and shadow are authentic), then frozen: we rendered the kite page
  headless at `?high=1&yaw=28&pitch=14`, pulled the rendered `<svg id="fig">`
  out of the DOM, and **stripped the 584 KB hand-drawn noise `<filter>`** (the
  embedded PNG grain) — dropping the file from 632 KB to 48 KB. The hero
  supplies its own warm-paper texture in CSS instead.
- Framing is pure CSS: the SVG is scaled ~128% and nudged so the kite is large
  and the board anchors the bottom of the frame.

To regenerate the SVG after changing the view (needs headless Chrome):
```bash
G="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"$G" --headless=new --user-data-dir="$(mktemp -d)" --virtual-time-budget=4000 \
  --dump-dom "file://$PWD/kite.html?high=1&yaw=28&pitch=14" > dom-dump.html
# then extract <svg id="fig">…</svg>, delete <defs id="fdefs">…</defs>,
# strip filter="url(#hand)", and inline into hero-static.html
```

### A) Interactive embed (first take) — `hero.html`

The first exploration: the **live** `kite.html` in an `<iframe>` — drag to turn,
Launch, Let out line, Reel in, Toggle tail, See-through. Kept for comparison.
Heavier (second document + its own animation loop) and the crop that hides the
figure's settings chrome is fragile. See risks below.

---

## Shared build (both versions)

- **Left column** — the current hero copy, restyled: Space Grotesk display, warm
  paper ground with faint ruled-paper grain, a mustard hand-inked underline sweep
  under the accent words, inked-edge buttons (offset drop shadow = "sticker on
  paper"), and three swatch chips that preview what the kite does.
- **Right column** — `kite.html` in an `<iframe>`, loaded at
  `?high=1&yaw=28&pitch=14` (kite already climbed to ~74 m for a dramatic
  composition). The frame is `overflow:hidden` and the iframe is rendered tall
  with a small negative offset, so the **crop shows the figure + its play
  buttons + Height/Line-out stats**, and hides the deep settings panel (wobble
  slider, colour swatches, zoom, footer) below. The frame background is set to
  the Colorfigures paper colour so the iframe blends in seamlessly.
- Tokens, button shapes and the theme toggle mirror the live landing, so the
  two concepts are directly comparable. Dark mode is wired (paper → dark
  cardboard, cobalt brightens); the embedded kite has its own dark paper.

## Open questions / risks before this could ship

1. **Iframe weight.** `kite-out.html` is ~86 KB of inlined JS/SVG engine. Fine
   for a hero, but it's a second document + its own paint/animation loop. Would
   want `loading`/visibility gating and a reduced-motion fallback (static
   snapshot) so it isn't janky on weak devices.
2. **Cropping is fragile.** We're hiding the kite page's settings chrome by
   over-sizing the iframe and clipping. If Colorfigures' layout changes, the
   crop breaks. A cleaner path: a "widget/embed" mode on the figure that hides
   the settings strip natively (a `?chrome=min` param), or lifting the figure's
   `scene` + engine into our own minimal page.
3. **Theme coupling.** The iframe can't read the parent's dark class. We'd post
   a message or pass `?dark=1` so the kite follows the page theme.
4. **Palette coherence.** Cobalt-as-accent reads as DraftKite, but the kite's
   own tomato/mustard sail is the loudest thing on the page. Need to decide if
   that's the hero's star (good) or competes with the CTA (watch the colour
   balance — currently the cobalt "Start sharing" still wins the eye).
5. **Mobile header** overflows at 430 px (the live landing has the same stacked
   treatment to port over). Kite renders large on mobile — nice, but tall.

## Suggested next steps (not yet started)

- [ ] Get a read on the concept vs. the current hero (side-by-side).
- [ ] If pursued: decide embed strategy (iframe vs. native widget mode) — see risk #2.
- [ ] Extend to the full page (loop / surfaces / CTA sections) in the same
      language, OR keep the warm-paper kite as a hero-only signature over the
      existing page.
- [ ] Wire iframe ↔ parent theme sync.
- [ ] Only then: port into `src/views/landing.html` behind a variant flag.

## Provenance

The kite figure is built with the **Colorfigures** skill/engine
(`/Users/i525473/claudecode/colorfigures`, `kite.html` → `kite-out.html` via
`scripts/build.py`). MIT-licensed; keep the credit line (already in the hero
footer) if this ships. Built on ISO-GLOW by April Zhu.
