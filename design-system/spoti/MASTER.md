# Design System Master File

> **LOGIC:** When building a specific page, first check `design-system/pages/[page-name].md`.
> If that file exists, its rules **override** this Master file.
> If not, strictly follow the rules below.

---

**Project:** Spoti
**Updated:** 2026-12-02
**Category:** Minimalist Audio Player & Music Streamer

---

## Global Rules

### Color Palette (OLED Monochrome + Restrained Signal)

| Role | Value | CSS Variable |
|------|-------|--------------|
| Canvas | `#000000` | `--bg-canvas` |
| Elevated Surface | `#0E0E10` | `--bg-elevated` |
| Surface | `#141417` | `--bg-surface` |
| Surface Hover | `#1C1C20` | `--bg-surface-hover` |
| Primary Text | `#F4F4F5` | `--text-primary` |
| Secondary Text | `#A1A1AA` | `--text-secondary` |
| Muted Text | `#8E8E93` | `--text-muted` |
| Primary CTA | `#FFFFFF` | `--accent-cta` |
| On Primary CTA | `#000000` | `--accent-cta-ink` |
| Signal Accent | `#1DB954` | `--accent-signal` |
| Hairline Border | `rgba(255, 255, 255, 0.08)` | `--border-hairline` |
| Destructive | `#EF4444` | `--accent-destructive` |
| Like / Favorite | `#F43F5E` | `--accent-like` |

### Typography
- **UI & Display:** Native System Grotesk (`-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", sans-serif`)
- **Numeric / Ranks / Timecodes:** Monospace with `tabular-nums` (`ui-monospace, "SF Mono", Menlo, monospace`)

### Anti-Patterns (Strictly Forbidden)
- Indigo/purple gradients, floating glow blobs, or neon `box-shadow` halos
- Wrapping every list item in `.glass-card` boxes with `backdrop-filter`
- Rainbow pastel icon boxes (`bg-amber-500/15`, `bg-cyan-500/15`, etc.)
- Unmotivated hero banners explaining the app's tech stack
- Overlaying rank/new badges on top of album thumbnails
- Emojis as structural UI icons
- Overwriting `className` in JS in ways that strip `touch-target` (`>=44px`) or contrast classes
