# Email verification · [#2847](https://github.com/traceroot-ai/traceroot/pull/2847)

Chromium captured two local builds using separate PostgreSQL databases and synthetic accounts. Both builds used the same mail settings. A local test double accepted outgoing requests. No message reached an inbox.

| Action | Before · `b1b128599` | After · `cfa7ac3ac` |
| --- | --- | --- |
| Submit a new email and password | Enter workspace onboarding with a session. | See **Check your inbox**. No session starts. |
| Sign in with the correct password before verification | Enter workspace onboarding. | Stay on the sign-in page. The server returns `403 EMAIL_NOT_VERIFIED` and requests another verification email. |

## Recordings

[Before · 11 s](before.webm) · [After · 11 s](after.webm) · WebM, 1280 × 720. Each video has four chapters covering the sign-up form, the result, the sign-in form and the result. For the baseline, we cleared the browser session before signing in again.

## Verification email

**Subject** · Verify your email for TraceRoot

The offline fixture uses the verification sender and a sample URL. The dark preview simulates a mail client that changes colors. Actual clients may differ.

| Light | Simulated dark |
| --- | --- |
| ![Verification message in light mode](mail/verify-390-light.png) | ![Verification message in simulated dark mode](mail/verify-390-dark.png) |

[Wider preview in light mode](mail/verify-680-light.png) · [Wider preview in simulated dark mode](mail/verify-680-dark.png)

## Browser comparison

Both pages had **0 px of horizontal overflow** in each theme at all four widths. The red overlays show which pixels changed between the two outcomes of the same action.

### After sign-up

| Before | After |
| --- | --- |
| ![After sign-up, before, light](shots/before/signup-1440-light.png) | ![After sign-up, after, light](shots/after/signup-1440-light.png) |
| ![After sign-up, before, dark](shots/before/signup-1440-dark.png) | ![After sign-up, after, dark](shots/after/signup-1440-dark.png) |

| Viewport | Theme | Main | PR | Changed pixels |
| --- | --- | --- | --- | --- |
| 1440 × 900 | light | [Before](shots/before/signup-1440-light.png) | [After](shots/after/signup-1440-light.png) | [Diff · 3.6%](shots/diff-after/signup-1440-light.png) |
| 1440 × 900 | dark | [Before](shots/before/signup-1440-dark.png) | [After](shots/after/signup-1440-dark.png) | [Diff · 3.5%](shots/diff-after/signup-1440-dark.png) |
| 1024 × 900 | light | [Before](shots/before/signup-1024-light.png) | [After](shots/after/signup-1024-light.png) | [Diff · 2.8%](shots/diff-after/signup-1024-light.png) |
| 1024 × 900 | dark | [Before](shots/before/signup-1024-dark.png) | [After](shots/after/signup-1024-dark.png) | [Diff · 2.8%](shots/diff-after/signup-1024-dark.png) |
| 768 × 1024 | light | [Before](shots/before/signup-768-light.png) | [After](shots/after/signup-768-light.png) | [Diff · 3.3%](shots/diff-after/signup-768-light.png) |
| 768 × 1024 | dark | [Before](shots/before/signup-768-dark.png) | [After](shots/after/signup-768-dark.png) | [Diff · 3.3%](shots/diff-after/signup-768-dark.png) |
| 390 × 960 | light | [Before](shots/before/signup-390-light.png) | [After](shots/after/signup-390-light.png) | [Diff · 4.5%](shots/diff-after/signup-390-light.png) |
| 390 × 960 | dark | [Before](shots/before/signup-390-dark.png) | [After](shots/after/signup-390-dark.png) | [Diff · 4.4%](shots/diff-after/signup-390-dark.png) |

### Sign-in before verification

| Before | After |
| --- | --- |
| ![Sign-in before verification, before, light](shots/before/signin-1440-light.png) | ![Sign-in before verification, after, light](shots/after/signin-1440-light.png) |
| ![Sign-in before verification, before, dark](shots/before/signin-1440-dark.png) | ![Sign-in before verification, after, dark](shots/after/signin-1440-dark.png) |

| Viewport | Theme | Main | PR | Changed pixels |
| --- | --- | --- | --- | --- |
| 1440 × 900 | light | [Before](shots/before/signin-1440-light.png) | [After](shots/after/signin-1440-light.png) | [Diff · 5.1%](shots/diff-after/signin-1440-light.png) |
| 1440 × 900 | dark | [Before](shots/before/signin-1440-dark.png) | [After](shots/after/signin-1440-dark.png) | [Diff · 5.0%](shots/diff-after/signin-1440-dark.png) |
| 1024 × 900 | light | [Before](shots/before/signin-1024-light.png) | [After](shots/after/signin-1024-light.png) | [Diff · 5.0%](shots/diff-after/signin-1024-light.png) |
| 1024 × 900 | dark | [Before](shots/before/signin-1024-dark.png) | [After](shots/after/signin-1024-dark.png) | [Diff · 5.0%](shots/diff-after/signin-1024-dark.png) |
| 768 × 1024 | light | [Before](shots/before/signin-768-light.png) | [After](shots/after/signin-768-light.png) | [Diff · 5.9%](shots/diff-after/signin-768-light.png) |
| 768 × 1024 | dark | [Before](shots/before/signin-768-dark.png) | [After](shots/after/signin-768-dark.png) | [Diff · 5.9%](shots/diff-after/signin-768-dark.png) |
| 390 × 960 | light | [Before](shots/before/signin-390-light.png) | [After](shots/after/signin-390-light.png) | [Diff · 9.8%](shots/diff-after/signin-390-light.png) |
| 390 × 960 | dark | [Before](shots/before/signin-390-dark.png) | [After](shots/after/signin-390-dark.png) | [Diff · 9.7%](shots/diff-after/signin-390-dark.png) |

## Contrast

The Sign in link uses the computed colors from Chromium. Other rows use the app’s CSS tokens. The thresholds are 4.5 to 1 for text and 3 to 1 for the focus ring.

| Pair | Light | Dark |
| --- | --- | --- |
| foreground on background | 19.19 | 17.18 |
| muted-foreground on background | 6.70 | 8.01 |
| Inbox Sign in link (browser colors) | 5.04 | 10.01 |
| danger on danger-soft | 6.61 | 5.97 |
| ring on background | 5.04 | 7.74 |
