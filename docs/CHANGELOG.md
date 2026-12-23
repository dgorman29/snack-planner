# Changelog

Newest first. Add an entry for every user-visible or infrastructure change.

## 2026-12-23
- Fixed ingredient amounts that aren't numbers ("a pinch", "to taste") going missing from the cooking view, recipe cards and the Edit form's ingredient lines; they showed only on the shopping list. Scaled up in the cooking view they read "a pinch ×2".
- Plan a recipe as a double or triple batch: 1× / 2× / 3× on the Tonight card, the "Dinner for <day>" sheet, selected snack cards and the Library's "Which day?" picker. The shopping list multiplies that recipe's quantities and names it in the summary line ("Chili ×2"), cards and tiles show a ×2/×3 badge, and the cooking view opens at the planned size. Stored as a `scale` map on each week; no migration needed.

## 2026-12-07
- Shopping list: "have it" and ticks now cover only the recipes planned when you tapped them, so adding a recipe that needs the same ingredient brings the row back ("needed again for <recipe>"). "have it" no longer saves to the household pantry, which had been hiding those ingredients in every later week; `snackplan:pantry:v1` is no longer used. Old `true` marks are converted on load.

## 2026-11-24
- Staples on the List tab: a household-wide list of things bought most weeks. Save or remove staples, change a staple's section, and put one ("Add") or all ("Add all") on the shopping list as hand-added items; "On list" takes one back off, and "In recipes" marks staples a planned recipe already covers. Stored in a new `snackplan:staples:v1` key; no migration needed.

## 2026-11-22
- Shopping list: drag items between sections by a grip handle (pointer events, so it works with touch on iPad/iPhone; arrow keys on the handle too). Moving a recipe ingredient updates its section in every library recipe with that name and in the remembered sections; hand-added items move on their own.

## 2026-11-21
- The cooking view keeps the screen on (Screen Wake Lock API, re-taken when the app comes back to the front). New "Keep screen on while cooking" switch in the Household panel, on by default, per device in `snackplan:awake:v1`.
- The installed app picks up new deploys: when it comes back to the front, it checks a `version.json` written by each build and reloads if a newer version is live (not while a recipe form is open). Fixes the Home Screen app on iPad staying on an old version.
- Cooking view: 1× / 2× / 3× buttons above the ingredients scale their quantities for a double or triple batch. The method text, shopping list and saved recipe are unchanged.
- "Show other households' libraries" is back in the Household panel. With it on, the Library tab lists other households' shared recipes alongside ours by default, and the "Other households" pill narrows the list to just theirs (copied ones say "In our library"). With it off, the pill is hidden and only our recipes show.
- Library tab: the Ours / Other households pills and the Household panel's "Show other households' libraries" switch are replaced by one "Other households" pill, off by default, that mixes shared recipes into our list with a "From <household>" credit instead of a section per household. All / Weekday dinner / Snacks became two pills, Dinners and Snacks, all showing when both are off; the three pills fit on one row on a 360px-wide phone. Search also matches the household a recipe came from.
- Fixed past weeks showing twice on the History tab. Rating a recipe already recorded its week, and the Monday rollover then added it again. Weeks are now merged by date, and existing duplicates are folded together (and saved) the next time the app loads.
- New households start with an empty library instead of 14 built-in snacks, and deleting every recipe no longer brings the built-in ones back on the next load. Existing libraries are unchanged.

## 2026-11-13
- New Fridge tab for leftovers: dinners and Weekend batch snacks go in when marked cooked, sorted oldest first, yellow after 48 hours and red after 72, with "Eaten" and "Tossed" (recorded for later waste stats). The Log gets a "Leftovers in the fridge" box per cooked recipe. Ticked dinners are dated by their planned day. Stored in a new `snackplan:fridge:v1` key and a `cooked` map on the week; no migration needed.
- Snack filters fit on one line: "Chosen (N)" moved up beside the This week / Next week pills, and the three tier filters share the row below. The shopping list's filters and section picker wrap instead of scrolling sideways if a screen is too narrow for them.
- Theme picker in the Household panel with five light themes (Peach Jam, Mint Garden, Blueberry, Lemon, Lilac). Switching is instant and remembered per device in `localStorage` (`snackplan:theme:v1`). Palette colors are now CSS variables set from the new `src/themes.js`.

## 2026-11-11
- Fixed the "Deploy Supabase functions" workflow failing without deploying: the latest Supabase CLI needs `--yes` to deploy from CI.
- Renamed the app from Snack Planner to Morsel (manifest name, page title, sign-in screen) and replaced the placeholder cookie icons with a new plate-and-sprig icon (`public/icon.svg` plus re-rendered PNGs). The repo name and `/snack-planner/` URL path are unchanged, so installed copies keep working.
- Sign-up with approval: the sign-in card can create an account (email confirmation). New accounts can join a household with an invite code, but need `profiles.approved` ticked in Supabase to start one. Migration `0004_approval_limits_removal.sql` approves every existing account.
- AI features now require being in a household, and recipe imports (link, photo, "Load the full recipe") are capped at 10 per person per 24 hours, enforced in the `snack-ai` function.
- A household's creator can remove other members from the Household panel; if the creator leaves, the longest-standing member takes over. Renaming and the sharing switch now go through a database function so members can't change who the creator is (migration `0005_idea_cap_creator_removal.sql`).
- AI snack ideas are capped at 5 requests per person per 24 hours; ingredient sorting stays uncapped.
- Households: each login now belongs to one household with its own library, plans, shopping list and history. New accounts create a household or join one with a 7-day invite code; the Household panel (tap the household name by the week label) renames, invites, leaves and signs out. Migration `0003_households.sql` moves the existing shared data into one household holding every current account, and moves the library out of the core blob into `snackplan:library:v1`.
- Library sharing: a household can share its library ("Share our library"), and each person can turn on "Show other households' libraries" to browse them live (cook times and full recipes included, ratings hidden) and copy recipes into their own library.

## 2026-11-01
- The shopping list is one combined list again: the This week / Next week pills now filter which weeks feed it, instead of showing each week as its own part. Ticks and hand-added items are still kept per week.
- Shopping list header is shorter: "Copy as text" is now a "Copy" button beside the title, leaving one row of filter pills. Removed the "Planning ahead" note from the Next week view.
- Fixed last week sometimes missing from History: the Monday rollover now saves the archived week immediately instead of waiting for the next library or rating change.
- Next week can be planned ahead: "This week" / "Next week" pills on the Week tab, with the Library's add buttons following the choice. Next week is planning only (no cooking or rating) and becomes this week on Monday. New `snackplan:nextweek:v1` key (no migration needed).
- The shopping list shows this week and next week as separate parts, with filter pills to choose the visible weeks and hide bought items (remembered per device in `localStorage`). "Copy as text" covers the visible weeks.
- The "Weekday dinner" toggle on Library cards now shows only when a card is expanded.

## 2026-10-31
- Library cards have a "Cook Now" button that opens the cooking screen for any recipe, planned or not. Finishing an off-plan cook records the time and marks it cooked for the week; the Log now also lists recipes cooked this way so they can be rated.

## 2026-10-30
- Dinners can now be planned for Saturday and Sunday as well (seven days, Monday to Sunday). Existing plans are unaffected (no migration needed). The "Weekday dinner" tag keeps its name.
- Added a cooking screen. "Start Cooking" replaces "Mark cooked" on the Tonight card and "Mark as prepped" on selected snack cards; it opens a full-screen view with a timer, the ingredients, and the full method. Finished marks the recipe cooked and records the time; Cook Later discards it. A recipe's shown time is now the average of its recorded cook times. URL and photo imports now keep the complete method (new `method` and `cookTimes` recipe fields; no migration needed), older ones can load it from the cooking screen, and the Library Edit form has a "Full recipe" field.

## 2026-10-29
- Added a GitHub Actions workflow that deploys the `snack-ai` function when it changes on `main` (needs a `SUPABASE_ACCESS_TOKEN` secret).
- Add a recipe from a photo (up to 4): Claude transcribes it. `snack-ai` now accepts an `images` array and must be redeployed.
- Hand-typed ingredients are sorted into shopping-list sections by Claude (once per name, remembered in `snackplan:core:v1` as `sections`), fixing keyword misfires like "butternut squash" landing in dairy.

## 2026-10-27
- Adding a recipe by hand now has a recipe link field and the description ("how to make it") field; Edit also lets you change the link. Dinners no longer need a snack timing tag (optional for dinners, still required for snacks). Popups now open centered instead of sliding up from the bottom.
- Dinners view has a "Clear week" button (with a confirm step) that empties all planned dinners.
- Snacks view has a "Chosen (N)" filter that lists every snack chosen for the current week.
- Added weekday dinner planning. The Week tab now has a Dinners / Snacks toggle: Dinners shows a "Tonight" card plus a tile per weekday (Mon-Fri) with swap, clear, "Mark cooked" and "Fill empty days from my library". Recipes tagged Weekday dinner are dinners and are kept out of snack suggestions. Library has All / Weekday dinner / Snacks filters, "Add to a day" for dinners, and a dinner option when adding by URL. The shopping list and Log now cover dinners too. Week data gains a `dinners` map (no migration needed).
- Reskinned the app as "Peach Jam": blush background, cocoa outlines with flat offset shadows on cards ("stickers"), Fredoka headings and Nunito body text, a floating dark nav bar, and a berry accent. Colors live in `tailwind.config.js`; shared styles in `src/index.css`. No behavior or data changes. Week tab title is now "Our week".
- Library edit form can now change the ingredients list. Fixed hand-entered ingredients starting with "g" (e.g. "2 garlic") being misread as grams.
- Library snacks now expand to show description, ingredients and recipe link, and can be edited (name, description, prep time).

## 2026-10-26
- Added a "Weekday dinner" tag (toggle in the Library, filter pill on Library and Week tabs, option when adding by hand) and an "Add to this week" button on library snacks.
- Added a web app manifest and placeholder cookie icons so Chrome can install Snack Planner as its own app (own `id`/`scope` of `/snack-planner/`, so it no longer clashes with other apps on the same github.io origin).
- Added login: Supabase Auth email/password, invite-only. `kv_store` is now readable/writable only by signed-in users (migration `0002_auth.sql`), and `snack-ai` rejects requests without a valid user session.
- Idea generation errors now show the underlying reason in the banner and console.
- `snack-ai` function `max_tokens` raised from 1000 to 2500 so larger idea batches aren't truncated.
- Deploy to GitHub Pages via GitHub Actions; Vite `base` set to `/snack-planner/`.
- Added `docs/` and `CLAUDE.md`.

## 2026-09-16
- Initial port of the Claude Artifact (`snack-planner.jsx`) to a standalone Vite/React app.
- Storage moved from `window.storage` to Supabase (`kv_store`).
- Direct browser calls to the Anthropic API replaced by the `snack-ai` Supabase Edge Function.
