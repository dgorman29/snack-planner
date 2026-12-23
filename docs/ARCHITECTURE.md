# Architecture

```
Browser (GitHub Pages)
  ├─ supabase-js ──HTTPS──> Supabase REST ──> Postgres: households, household_members,
  │                                              household_invites, household_data
  └─ fetch ───────HTTPS──> Edge Function snack-ai ──> Anthropic API
```

## Pieces
| Piece | Where | Role |
|---|---|---|
| Frontend | `snack-planner/` (Vite + React + Tailwind) | The whole app is `src/SnackPlanner.jsx` |
| Database | Supabase project `oobnfidfqihesilvhoxv` | Households (migration `0003_households.sql`); app data in `household_data(household_id, key, value jsonb, updated_at)` |
| AI proxy | `supabase/functions/snack-ai/index.ts` | Checks the caller is a signed-in user (`/auth/v1/user`), then calls `claim_ai_call` with the caller's own token, which refuses anyone without a household (403) and caps calls per person per rolling 24 hours at 10 imports and 5 idea requests (429); both return `{ error }` with a sentence the frontend shows as is. The function picks the kind: `import` when the call sends `images` or `search: true`, `sort` when the app sends `kind: "sort"` (ingredient sorting, uncapped, and limited to 1000 output tokens so it can't stand in for an idea request), otherwise `ideas`. Holds `ANTHROPIC_API_KEY`, forwards prompts plus optional `images` (up to 4 base64 JPEG/PNG/WebP/GIF, sent before the prompt text) |
| Hosting | GitHub Pages | Built and deployed by `.github/workflows/deploy.yml` on push to `main` |

## Households
| Table | Holds |
|---|---|
| `households` | `id`, `name`, `share_library` (off by default), `created_by` (the only member who can remove others; passes to the longest-standing member if they leave) |
| `household_members` | One row per login (`user_id` is the primary key, so one household each): `household_id`, `email` (copied at join time for the member list), `show_shared` (this person's "Show other households' libraries" switch: on mixes shared recipes into the Library tab and shows its Other households pill) |
| `household_invites` | `code` (8 uppercase hex characters), `household_id`, `expires_at` (7 days). Reusable until it expires |
| `household_data` | The app's JSON blobs, primary key `(household_id, key)` |
| `profiles` | One row per account, made by the `on_auth_user_created` trigger on `auth.users`: `email`, `approved` (default false; migration 0004 approved every account that existed then). Members can read only their own row; approve by editing the row in the Table Editor |
| `ai_calls` | One row per AI call: `user_id`, `kind` (`import`, `ideas`, `sort`; `other` for rows from before 0005), `created_at`. Rows older than 2 days are pruned on each call. No policies |

Row-level security: members can read their household and its member list, and read, insert and update its `household_data`. They can't update `households` directly (that would let anyone set `created_by`); renaming and the sharing switch go through `update_household`. `household_invites` has no policies. Everything else goes through `security definer` functions, callable only by the `authenticated` role:
- `my_household_id()`: the caller's household; the policies use it (it avoids policies on `household_members` querying themselves).
- `create_household(household_name)`, `join_household(invite_code)`: fail with a readable message if the caller already has a household or the code is wrong/expired, and `create_household` also if the caller's profile isn't approved. The frontend shows these messages as they are.
- `update_household(new_name, share)`: either argument may be null to leave it unchanged.
- `remove_household_member(member_id)`: creator only; removes another member of the caller's household.
- `claim_ai_call(call_kind)`: see AI proxy below.
- `create_household_invite()`: new code for the caller's household; also clears expired codes.
- `leave_household()`: removes the caller; the last member out deletes the household (its data cascades).
- `set_show_shared(show)`.
- `shared_libraries()`: `(household_id, household_name, recipes)` for every other household with `share_library` on. Each recipe has `ratings` and `lastMadeWeek` removed. This is the only way to read another household's data.

The frontend (`SnackPlanner` at the bottom of `SnackPlanner.jsx`) loads the session, then the household (`loadHousehold`), then mounts `SnackPlannerApp` keyed by household id. No household shows `HouseholdSetup`. The Household panel calls `onHouseholdChange` after each change to reload it.

## Storage model
Six keys, each a JSON blob in `household_data` for the household (originally `window.storage` in the Claude Artifact version). `loadKey`/`saveKey` take the household id:
- `snackplan:core:v1`: archived weeks (one record per week id; `mergeWeeks` folds any duplicates together on load and at rollover, and the cleaned list is saved), exposure counts and `sections`. Libraries saved before migration 0003 were also in here; the migration moved them out, and the loader still falls back to `core.library` if there is no library key.
- `snackplan:library:v1`: the recipe array, kept apart from history so it can be shared. Library snacks may carry `tags: ["weekday-dinner"]`; snacks saved before tags existed simply have no `tags` field. They may also carry `method` (the full recipe text, one step per line; `steps` stays the short card summary) and `cookTimes` (seconds, one per finished cooking session; the displayed time is their average, see `cookMinutes`). Older snacks have neither field. Copies from another household carry `copiedFrom: { householdId, householdName, id }` (used to hide their original from the mixed list and to credit "From <household name>" on our copy) and `source: "shared"`. In core, `sections` maps a lowercased ingredient name to the shopping-list section Claude chose for it (absent in older saves). A hand-typed ingredient carries `guessed: true` until it has been sorted.
- `snackplan:week:v1`: the current week (suggestions, picks, prepped, ratings, list state, and `dinners`: a map of day index, Monday = 0 to Sunday = 6, to a library recipe id). A planned dinner is always also in `selected`, which is what the shopping list and Log read. Weeks saved before dinners existed have no `dinners` field and load as empty. `cooked` maps a recipe id to `{ at, byDay }`: when it was marked cooked (ms), and whether that time came from its dinner day (6pm that day, see `dinnerDayCookedAt`); `redateDinners` moves `byDay` times when a dinner changes day. Weeks from before the fridge have no `cooked` field.
- `snackplan:nextweek:v1`: next week's plan, same shape as `snackplan:week:v1` with next Monday as its `id`. On load, if the stored current week is out of date it is archived as before, and a stored next week whose `id` is now this Monday becomes the current week. A next week with any other `id` is replaced by an empty one. Next week's `prepped` and `logs` stay empty because cooking and rating only apply to the current week.
- Shopping list state in both week keys: `checked` and `have` map a list row key (`<normName>|<unit>`) to the ids of the recipes the tick or "have it" covered when it was made; a row counts as ticked or had in a week only while every recipe that week needs it for is in that list (`covers`). Weeks saved before this stored `true`; `upgradeMarks` turns those into the recipes planned at load time, and `false` entries are dropped. The old `snackplan:pantry:v1` key (ingredients marked "have it", hidden in every later week by name) is no longer read or written; existing rows are left in `household_data` unused.
- Batch sizes in both week keys: `scale` maps a recipe id to 2 or 3 (missing means 1×). `withScale` attaches it to each chosen recipe as `_scale` for the shopping list, where `buildList` multiplies quantities by it; `CookingScreen` starts at this week's value. `withoutRecipe`, unselecting, clearing or swapping a dinner (`dropScale`) remove the entry. Weeks saved before this have no `scale` and load as all 1×.
- `snackplan:staples:v1`: the household's staples, `[{ id, name, section }]`. Adding one to the shopping list copies it into the first shown week's `manual` items with an extra `staple` field (the staple's id); whether a staple shows "On list" is worked out by matching `normName` against the shown weeks' manual items, so a hand-typed item of the same name counts too. Households from before staples simply have no key and load as empty.
- `snackplan:fridge:v1`: `{ items, gone }`. `items` are leftovers in the fridge: `{ id, recipeId, weekId, title, vegetable, dinner, cookedAt }`. The title is copied, so an entry outlives renames, deletes and the Monday rollover. `gone` holds eaten/tossed entries (newest first, capped at 200) with `outcome` (`eaten` or `tossed`) and `goneAt`, kept for future waste stats. An effect keeps this week's entries in step with the week: an entry whose recipe is no longer in `prepped` is dropped, and `cookedAt` follows `week.cooked`. Ages and colors (48 h yellow, 72 h red) are worked out at render from a `now` that ticks every 5 minutes.

Four more keys live in the browser's `localStorage`, not Supabase, all per device on purpose:
- `snackplan:cooking:v1`: the in-progress cooking session `{ id, startedAt }`, removed on Finished or Cook Later.
- `snackplan:listview:v1`: the shopping list filters `{ show: ["this", "next"], hideBought, staplesOpen }` (`staplesOpen` defaults to true when missing).
- `snackplan:theme:v1`: the chosen color theme id (`peach`, `mint`, `blueberry`, `lemon`, `lilac`).
- `snackplan:awake:v1`: `"off"` when "Keep screen on while cooking" is turned off (anything else, or missing, means on). `CookingScreen` holds a Screen Wake Lock through `useWakeLock`, taking it again on `visibilitychange` because the browser drops it whenever the page is hidden.

Users sign in with Supabase Auth email/password. Sign-up is controlled in the dashboard (Authentication > Sign In / Providers > "Allow new users to sign up"; keep "Confirm email" on). The sign-up form sends `emailRedirectTo` as the site's own URL, so that URL must be in Authentication > URL Configuration (Site URL or Redirect URLs). The old `kv_store` table is kept as a backup from before households, but 0003 dropped its policies so the app can't reach it; drop it in a later migration once nothing needs it.

Migration 0003 put every existing account into one household named "Our household" with the old `kv_store` data. Accounts that should have their own household leave it from the Household panel and create a new one.

## Styling
- Tailwind with a custom palette and fonts in `snack-planner/tailwind.config.js` (`blush`, `ink`, `peach`, `butter`, `mint`, `berry`, etc.; `font-display` is Fredoka, the default sans is Nunito). The palette entries are CSS variables (`rgb(var(--ink) / <alpha-value>)`), so opacity modifiers like `bg-ink/50` still work. The sticker shadows and focus outline use the same variables.
- Color themes live in `src/themes.js`. Each theme sets `blush`, `ink`, `muted`, `line`, `dim` and `berry`; the pastels (`peach`, `butter`, `mint`, `mintink`, `ice`, `lilac`) are shared, because the hard-coded rating text colors (`VERDICTS[].tone`) are tuned to them. `tomato` (the Fridge's "going bad" red) is shared too, so it reads as red in every theme. `applyTheme` writes the variables onto `<html>` and updates the `theme-color` meta tag; `main.jsx` calls it before the first render so there is no flash. To add a theme, add an entry to `THEMES` and keep muted text and the accent at 4.5:1 contrast or better against `blush` and white. To change a color, edit `themes.js`, not the Tailwind config.
- `src/index.css` defines the shared component classes: `.sticker` (outlined card with offset shadow), `.btn` / `.btn-primary` / `.btn-plain`, `.field` (inputs) and `.chip`.
- Fonts load from Google Fonts via a `<link>` in `index.html`, so the app needs a network connection for its typefaces (it already needs one for data).
- Vegetable dot colors (`VEG_PALETTE`) and rating text colors (`VERDICTS[].tone`) in `SnackPlanner.jsx` are set in JS and stay the same in every theme.

## PWA install
- The app is called Morsel (manifest `name`/`short_name`, `index.html` title, sign-in screen). The repo, folder and `/snack-planner/` path keep the old name on purpose, because the path is the installed app's identity.
- `snack-planner/public/manifest.webmanifest` plus `icon-192.png`, `icon-512.png`, `apple-touch-icon.png`, linked from `index.html` via `%BASE_URL%`. No service worker.
- Update check (`src/updateCheck.js`, started from `main.jsx`): an installed app resumes instead of reloading, so it would keep running an old build. Each build gets an id (`vite.config.js`), baked into the bundle as `__BUILD_ID__` and written to `dist/version.json`. When the app comes back to the front (at most once a minute), it fetches `version.json` uncached and, if the id differs, refreshes the cached `index.html` and reloads. It skips the reload while a dialog has a text field (a recipe being added or edited) and tries again next time. Production builds only. `icon.svg` is the source artwork (also the browser-tab icon and the sign-in screen mark).
- The manifest `id`, `start_url` and `scope` are all `/snack-planner/`. Chrome identifies installed apps by these, and other apps on the same `github.io` origin would otherwise be mistaken for this one. Keep them in sync with the Vite `base`.
- `theme_color` and `background_color` are the blush page color `#FFF0EA`; keep them in sync with the Peach Jam `blush` in `src/themes.js`. The installed app's splash screen always uses this color; the browser bar follows the chosen theme.
- The PNG icons are rendered from `icon.svg` (full-bleed blush square, plate and sprig inside the central 80% so Android can mask it). To change the look, edit `icon.svg` and re-render the three PNGs at 192, 512 and 180 px, for example by screenshotting the SVG in headless Edge at each size.

## Environment variables
Set in `snack-planner/.env.local` for local dev, and as GitHub Actions secrets for the deployed build:
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `VITE_SNACK_AI_URL`

Function secrets (Supabase, not in the repo): `ANTHROPIC_API_KEY`, optional `ALLOWED_ORIGIN`.

## Deploying
- **Frontend:** push to `main`. The workflow builds `snack-planner/` and publishes `dist`. Vite `base` is `/snack-planner/`.
- **Function:** push a change under `supabase/functions/` to `main` and `.github/workflows/deploy-functions.yml` deploys `snack-ai` (also runnable by hand from the Actions tab). It needs a `SUPABASE_ACCESS_TOKEN` repository secret (Supabase dashboard > Account > Access Tokens) and reads the project ref from the `VITE_SUPABASE_URL` secret. By hand: `supabase functions deploy snack-ai --no-verify-jwt` from the repo root.
- **Migration before function:** `snack-ai` needs `claim_ai_call(call_kind)` (migrations 0004 and 0005). Deploying the function before the migration makes every AI call fail with "Couldn't check your AI allowance".
- **Schema:** add a new file under `supabase/migrations/` and run `supabase db push` from the repo root. Apply a migration before pushing the frontend that needs it: the households frontend can't load anything until 0003 is applied.

## Gotchas
- The functions workflow passes `--yes`: Supabase CLI releases from November 2026 refuse to deploy without confirmation when not run in a terminal ("Re-run with --yes to confirm"), and nothing is deployed.
- `supabase db push` needs a direct Postgres connection (ports 5432/6543). Some networks block this; the Supabase SQL Editor works over HTTPS as a fallback. Migration `0001` was applied that way, so it may need `supabase migration repair --status applied 0001` before a future `db push`.
- Supabase CLI commands run from the repo root; npm commands run from `snack-planner/`.
- The anon key is public by design (it ships in the built JS). Never put the service_role key or the Anthropic key in the frontend.
