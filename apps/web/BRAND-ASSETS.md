# Poros homepage assets

The Poros arch, server stack and particle contours are original artwork.
The app icons are rendered from [the arch](app/icon0.svg). The reusable
component also supports a monochrome stroke. The two variable fonts in
`app/fonts` come from [Vercel's Geist distribution](https://github.com/vercel/geist-font/tree/main/packages/next/dist/fonts)
under the [SIL Open Font License](app/fonts/OFL.txt).

## Integration marks

All paths below are relative to `public/logos/`. The table records how each
mark was identified. Source code licenses do not grant trademark rights.
These marks identify third-party products in a compatibility directory.
They do not imply endorsement. For official site icons with no separate
asset license identified, the original owner retains all rights.

| Product        | Local file          | Source and verification                                                                                                                                                                                                                       | License or usage reference                                                          |
| -------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| ChatGPT        | openai.svg          | [Lobe Icons, OpenAI Blossom](https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/openai.svg)                                                                                                                | [MIT](public/logos/lobe-license.txt), [brand guidelines](https://openai.com/brand/) |
| Claude         | claude-color.svg    | [Lobe Icons, Claude](https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/claude-color.svg)                                                                                                                  | [MIT](public/logos/lobe-license.txt)                                                |
| Grok Bot       | grokbot.svg         | [Lobe Icons, Grok Bot](https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/grokbot.svg), white character with dark eyes, matching the [App Store icon](https://apps.apple.com/us/app/grok-bot/id6794501026) | [MIT](public/logos/lobe-license.txt)                                                |
| Grok Build     | grok-build.svg      | [Lobe Icons, Cursor cube](https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/cursor.svg), the mark Grok Build still uses                                                                                   | [MIT](public/logos/lobe-license.txt)                                                |
| Muse           | muse-color.svg      | [Lobe Icons, Muse (Meta)](https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/muse-color.svg)                                                                                                               | [MIT](public/logos/lobe-license.txt)                                                |
| Gemini         | gemini-color.svg    | [Lobe Icons, Gemini](https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/gemini-color.svg)                                                                                                                  | [MIT](public/logos/lobe-license.txt)                                                |
| Firecrawl      | firecrawl-color.svg | [Lobe Icons, Firecrawl](https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/firecrawl-color.svg)                                                                                                            | [MIT](public/logos/lobe-license.txt)                                                |
| Exa            | exa-color.svg       | [Lobe Icons, Exa](https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/exa-color.svg)                                                                                                                        | [MIT](public/logos/lobe-license.txt)                                                |
| SerpApi        | serpapi.svg         | [Official site icon](https://serpapi.com/favicon.svg)                                                                                                                                                                                         | [SerpApi](https://serpapi.com/), proprietary                                        |
| Headcount Labs | headcount.svg       | [Official site icon](https://headcountlabs.com/favicon.svg), light palette only                                                                                                                                                               | [Headcount Labs](https://headcountlabs.com/), proprietary                           |
| Jobo           | jobo.svg            | [Official site icon](https://jobo.world/favicon.svg)                                                                                                                                                                                          | [Jobo](https://jobo.world/), proprietary                                            |
| JobPostings    | jobpostings.svg     | [Official site icon](https://jobpostingsapi.com/icon.svg)                                                                                                                                                                                     | [JobPostings](https://jobpostingsapi.com/), proprietary                             |
| JobsPipe       | jobspipe.svg        | [Official static glyph](https://jobspipe.dev/brand/glyph/mark.svg)                                                                                                                                                                            | [JobsPipe](https://jobspipe.dev/), proprietary                                      |
| TheirStack     | theirstack.png      | [Official standalone icon](https://theirstack.com/static/generated/favicon-32x32.png)                                                                                                                                                         | [TheirStack](https://theirstack.com/en), proprietary                                |
| Greenhouse     | greenhouse.svg      | [Official navigation mark](https://cdn.prod.website-files.com/6668a687e71e2722fccb8357/6ab58463eea7aaecab5537cc_nav_2_0_logomark_green900.svg), preserve aspect ratio                                                                         | [Greenhouse](https://www.greenhouse.com/), proprietary                              |

The repository link reuses `public/images/github.svg` from the existing app
([GitHub logo guidance](https://github.com/logos)). SVGs are served as
local image files. Review replacements for active content, external
references and theme overrides before adding them.

## Compatibility sources

The [client matrix](../../docs/agents/README.md), [ChatGPT report](../../docs/agents/chatgpt.md),
[Claude setup](../../docs/agents/claude-code.md), [Grok setup](../../docs/agents/grok-bot.md),
[Muse setup](../../docs/agents/muse.md)
and [OAuth observations](../../docs/oauth.md#verify-an-existing-oauth-deployment)
describe the scope of each check. Keep the directory manually curated.
All example positions and employers are fictional.
