# Lifestyle quiz: one Lifestyle number and a quiz that saves to the vault

Status: in progress (2026-11-29). ReviewGPT waived by the owner. The server quiz view ships first, built against today's vocabulary. The iOS quiz is on murph-ios branch `claude/lifestyle-quiz`; the owner asked for no new TestFlight build yet. R24 did not freeze and R25 has not started, so the plan stays active.
Owner ask (2026-11-29): lifestyle answers should show as one Lifestyle section with one cumulative age, not one row per answer. Answers come from a quiz that saves to the vault. Design: Paper file "Murph · First visit (Nov 29)", page "Lifestyle quiz", boards 2 (flow), 6 (every question with easier answers) and 7 (fun quiz: icons, part colours, per-part progress, part-done screens). The owner accepted the round 4 calls: per-part results stay, and green/red marks younger/older.

## Today

- The app asks one habit question a day. `nextQuestion` (`apps/web/src/lib/health-you/questions.ts`) returns nothing once any answer is dated today, and only asks keys in `habitOrder` whose study age window covers the member.
- Answers go through `saveAnswer` (`check-ins/service.ts`) as `you-answer` assessments, so they already land in the vault. The stored value is the option label.
- `habitQuestionsV1` (`packages/contracts/src/member-action.ts`) is generated from the research model's `evidence_inputs.QUESTIONS` by `apps/web/scripts/health-you/reference.py`. The research scorer and the hosted scorer share this closed vocabulary.
- Each answered habit becomes its own factor row. `featureFactors` puts up to 3 in "aging you" and 3 in "keeping you young", mixed with measured factors.
- `chewing_change`, `widespread_pain`, `fried_chicken` and `fried_seafood` have questions but are missing from `habitOrder`, so they are never asked.
- Habit answers expire after their study's recall window (`factors[k].days`): 90 days for 22 habits, 28 or 30 days for 10, 14 days for one and 365 for one. Board 4's "answers never expire" does not match the code, and the expiry is correct because each study asked about a recent period.
- Under-30s get 2 to 5 questions because habits only score inside their study's age window. Research round R24 (`~/startup1/health-score-research/age/work-r24-young/`) lowers those floors at reduced strength. The quiz's gating follows `factors[k].ages` automatically, so it needs no extra work for R24.

## Design

### 1. Vocabulary (research round R25, after R24 freezes)

Board 6's easier answers change the closed vocabulary, so they start in the research model, not in the app.
- Additive only. Every current label stays accepted as an alias that maps to the same code, so stored answers keep scoring and old app builds keep working.
- New options: commute (walk, a mix, work from home, not working), "only an indoor bike", "only yoga or pilates", stairs "more than 10", olive oil "less than half a tablespoon", juice "some, not every day", naps "no, or rarely", pain "some places", "I only vape", tea 10+, number grids for coffee, tea and TV. Options with no study meaning map to null and are still saved.
- "Skip" replaces "I'm not sure" in the app. Skipping saves nothing.
- Derived answers. Sitting becomes hours plus "exercise last week": under 4 hours and no exercise maps to low, over 8 and no exercise maps to high, anything else to null. Visits becomes a frequency question that combines with living alone. Volunteering is asked as hours a week. Quit date may be year only.
- A menopause question in Health history replaces "If you are past menopause" in the fried-food questions.
- Requirements that come from other answers. Olive oil, yogurt, nuts and sitting require `free_of_cvd_and_cancer`, but no question attests it, so these answers have never scored for members (found in the R23 bug check). The scorer derives it from the member's serious-disease answer in effect at the scoring date. The menopause answer supplies `postmenopausal` the same way.
- The R25 lane regenerates `habitQuestionsV1` and the reference histories, and proves that every R24 answer scores identically when given through its old label.

### 2. Server (Codex lane, after R25)

- **Quiz view.** Add `lifestyle` to the health bundle. An expired answer shows as unanswered, and the card offers to update those answers. It holds the six parts in quiz order (Moving, Food and drink, Sleep, People, Smoking and drinks, Body). Each part lists every question the member is eligible for with its options and current answer, the part's total years, and its biggest keeping-young and aging factors. A member who answers nothing sees the same list. The existing one-a-day card keeps using `nextQuestion`.
- **Several answers a day.** The quiz saves through the existing `saveAnswer`. The one-a-day limit stays in `nextQuestion` only, so the quiz is not blocked by it.
- **One Lifestyle number on Health.** Factors that come from quiz answers (the habit keys plus smoking, quit date, drinks and passive smoke) are summed into `lifestyle.years`. They are removed from the aging and keeping-young lists, so the featured three only show measured factors. Health history answers (self-rated health, disease, diabetes) are not part of Lifestyle.
- **habitOrder.** Add the four never-asked keys.
- Deploy is additive: old app builds ignore `lifestyle` and keep the one-a-day card. One visible change reaches them: quiz answers leave the featured three on each side and stay under See all, which is the owner's ask (answers should not pile up as rows). No migration, no replica generation change.
- Freshness: `saveAnswer` confirms mailbox admission, not publication, and there is no pending-answer overlay. A read straight after an answer can show the previous result. The quiz reads again with bounded backoff until its part's answers appear, and says the answers are still counting if the wait runs out.

### 3. iOS (Opus)

- Icons: the 13 custom SVGs in `~/startup1/paper-assets/lq/icons-src/` become template vector assets. Everything else uses SF Symbols.
- The quiz is full screen, like age setup. Each part has its colour and a progress bar for that part only. Each question has a hero icon, answer cards with icons, number grids for counts, and the drinks stepper. Tapping an answer saves it and moves on. Skip and back are always there.
- After each part, a done screen shows the part icon, the part's years (green when younger, red when older), one keeping-young line and one aging line, then "Next: <part>" or "See my Lifestyle". "Finish later" closes the quiz.
- Health gets a Lifestyle card under the aging and keeping-young sections. Tapping it opens a Settings-style sheet listing the six parts, and each part lists its answers, each tappable to change.
- Copy follows the owner's rules: titles only, no em dashes, no "about" before numbers.

## Order

1. R24 freezes and ports. Ran 2026-11-29 and did not freeze: Brier and O/E moved by about 4×10⁻¹⁰ against a zero-tolerance gate. Waiting on the owner.
2. R25 vocabulary round in research, then its port.
3. Server quiz view and Lifestyle total, deployed to Web (this change).
4. iOS quiz and Lifestyle card, merged to murph-ios main; it ships in whichever TestFlight build comes next.

Steps 3 and 4 can start against the current vocabulary while R25 runs. The new options then appear when R25 ports, with no app change, because the app renders whatever options the server sends.

## Risks

- Hiding the quiz factors from the featured lists could hide a large aging factor (for example smoking). The Lifestyle card shows the total and the biggest aging line, so it stays visible.
- A long quiz may still bore people. The parts, done screens and "Finish later" are the mitigation. Partial progress is kept until each answer's window ends.
- Expiry means the Lifestyle number fades if members never update. The card shows how many answers need updating.
- Old labels must keep working forever, because stored answers and old builds use them.

## ReviewGPT outcomes

The owner waived ReviewGPT on 2026-11-29 ("no need for reviewgpt"). Both browser lanes were signed out of ChatGPT. A Codex bug check replaces it before merging.
