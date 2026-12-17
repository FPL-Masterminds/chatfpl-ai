# Restore: dev landing page, 17 Dec 2026

The page at https://www.chatfpl.ai/devlandingpage as it stood before any Elite Insights redesign.

Git tag: `restore/devlandingpage-2026-12-17`

That tag is commit `1f732b5`. The production homepage and this dev page were both unchanged at that commit.

## Put the dev page back

```text
git checkout restore/devlandingpage-2026-12-17 -- app/devlandingpage/page.tsx components/dev-header.tsx components/dev-hero-video-bg.tsx components/chat-showcase.tsx components/chat-showcase-ipad-preview.tsx components/player-carousel.tsx components/query-carousel.tsx components/why-chatfpl.tsx components/pricing-slider.tsx components/deadline-cta.tsx
```

Do not check out `app/page.tsx` from this tag unless the production homepage was changed in the same experiment. The two pages share those components. A shared-component edit changes https://www.chatfpl.ai as well as the dev page.

## What the page was

Owner-only. Anyone else is sent to login. Black page, video hero, green and cyan glow, then the chat showcase, player carousel, query carousel, why ChatFPL, pricing slider and deadline call to action.
