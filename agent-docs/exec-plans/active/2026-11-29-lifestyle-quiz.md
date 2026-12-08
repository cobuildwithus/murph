# Lifestyle quiz: one Lifestyle number and a quiz that saves to the vault

Status: in progress (2026-11-29). ReviewGPT waived by the owner. The server quiz view shipped in #5487. The iOS quiz merged to main in murph-ios #827 after build 132. No TestFlight build includes it yet. The R25 freeze and local server port are complete. Deployment is pending.
Owner ask (2026-11-29): lifestyle answers should show as one Lifestyle section with one cumulative age, not one row per answer. Answers come from a quiz that saves to the vault. Design: Paper file "Murph · First visit (Nov 29)", page "Lifestyle quiz", boards 2 (flow), 6 (every question with easier answers) and 7 (fun quiz: icons, part colours, per-part progress, part-done screens). The owner accepted the round 4 calls: per-part results stay, and green/red marks younger/older.

## Today

- The app asks one habit question a day. `dailyQuestions` (`apps/web/src/lib/health-you/questions.ts`) returns nothing once any answer is dated today, and only asks keys in `habitOrder` whose scoring age window covers the member.
- Answers go through `saveAnswer` (`check-ins/service.ts`) as `you-answer` assessments, so they already land in the vault. The stored value is the option label.
- `habitQuestionsV1` (`packages/contracts/src/member-action.ts`) is generated from the research model's `evidence_inputs.QUESTIONS` by `apps/web/scripts/health-you/reference.py`. The research scorer and the hosted scorer share this closed vocabulary.
- Each scored habit becomes its own factor row. `featureFactors` puts up to 3 in "aging you" and 3 in "keeping you young", mixed with measured factors.
- The quiz and daily card can offer chewing change, widespread pain, fried chicken and fried seafood within their scoring windows.
- Habit answers expire after their study's recall window (`factors[k].days`): 90 days for 22 habits, 28 or 30 days for 10, 14 days for one and 365 for one. Board 4's "answers never expire" does not match the code, and the expiry is correct because each study asked about a recent period.
- In R24 the quiz at exact age 25 offers 28 questions to women and 27 to men on an empty record. Both the quiz and the daily question read the model’s scoring windows.

## Design

### 1. R25 vocabulary and server port complete, 2026-11-30

The frozen form catalog has 35 visible questions and four retired keys that older builds can still submit. Every R24 label retains its stored code. Seven historical null labels gain a source-backed scoring interpretation. Replay covers all 161 labels in six scenarios per label.

Moving asks sitting hours and exercise separately. People asks how often the member visits friends or family and whether they live alone. Smoking and drinks has one other-tobacco history. Food and drink asks women ages 50 through 79 about menopause before the two fried foods. Menopause persists until edited. Each part sums its scored factors and selects its strongest favorable and adverse rows from those factors alone.

The scorer resolves disease, menopause and tobacco eligibility at the scoring date. Members can edit a historical answer using the current choices. Skip saves nothing. The quit-date endpoint preserves either a four-digit year or a full date, and the current app keeps its month wheel.

### 2. Server (Codex lane, after R25)

- **Quiz view.** Add `lifestyle` to the health bundle. An expired answer shows as unanswered, and the card offers to update those answers. It holds the six parts in quiz order (Moving, Food and drink, Sleep, People, Smoking and drinks, Body). Each part lists every question the member is eligible for with its options and current answer, the part's total years, and its biggest keeping-young and aging factors. A member who answers nothing sees the same list. The existing one-a-day card keeps using `dailyQuestions`.
- **Several answers a day.** The quiz saves through the existing `saveAnswer`. The one-a-day limit stays in `dailyQuestions` only, so the quiz is not blocked by it.
- **One Lifestyle number on Health.** Factors from quiz answers carry `lifestyle: true` and contribute to `lifestyle.years`. A confirmed quit date refines the smoking factor. The new app selects up to three factors per side from those outside Lifestyle. Health history answers (self-rated health, disease, diabetes) stay in their existing groups.
- **habitOrder.** Add the four never-asked keys.
- Old app builds ignore the added Lifestyle fields and continue to show the same featured rows and one-a-day card. Deployment uses the existing database and replica generation.
- Freshness: `saveAnswer` confirms mailbox admission, not publication, and there is no pending-answer overlay. A read straight after an answer can show the previous result. The quiz reads again with bounded backoff until its part's answers appear, and says the answers are still counting if the wait runs out.

### 3. iOS (Opus)

- Icons: the 13 custom SVGs in `~/startup1/paper-assets/lq/icons-src/` become template vector assets. Everything else uses SF Symbols.
- The quiz is full screen, like age setup. Each part has its colour and a progress bar for that part only. Each question has a hero icon, answer cards with icons, number grids for counts, and the drinks stepper. Tapping an answer saves it and moves on. Skip and back are always there.
- After each part, a done screen shows the part icon, the part's years (green when younger, red when older), one keeping-young line and one aging line, then "Next: <part>" or "See my Lifestyle". "Finish later" closes the quiz.
- Health gets a Lifestyle card under the aging and keeping-young sections. Tapping it opens a Settings-style sheet listing the six parts, and each part lists its answers, each tappable to change.
- Copy follows the owner's rules: titles only, no em dashes, no "about" before numbers.

## Order

1. R24 research froze and the local web port passed parity. The [age plan](2026-11-29-age-r23-remaining-misses.md#r24-decision-and-web-port) records the owner’s revised tolerance and the question counts.
2. R25 research froze and its server port passed the local history and form replays.
3. Server quiz view and Lifestyle total shipped in #5487.
4. iOS quiz and Lifestyle card merged to murph-ios main in #827 and await their first TestFlight build.

The quiz renders server-provided options. The hosted runtime must accept the R25 action vocabulary before Web serves new options. Build 132 continues to receive its daily card.

## Risks

- Hiding the quiz factors from the featured lists could hide a large aging factor (for example smoking). The Lifestyle card shows the total and the biggest aging line, so it stays visible.
- A long quiz may still bore people. The parts, done screens and "Finish later" are the mitigation. Partial progress is kept until each answer's window ends.
- Expiry means the Lifestyle number fades if members never update. The card shows how many answers need updating.
- Old labels must keep working forever, because stored answers and old builds use them.

## ReviewGPT outcomes

The owner waived ReviewGPT on 2026-11-29 ("no need for reviewgpt"). Both browser lanes were signed out of ChatGPT. A Codex bug check replaces it before merging.
