# E15: a draw nobody has to be present for

**Question.** The app's first draw needed every member's browser after sign-ups close, up to five of them taking turns, all inside 24 hours. Can it finish with every browser closed, without the backend learning who makes for whom?

**Answer.** Yes, in this test. Each person's app shuffles the locked list once, while they're joining. When sign-ups close, the backend fixes the draw on its own. The backend can't trace anyone with everything it was sent, as long as it doesn't have the invite link. The app has used this draw for new circles since 2026-12-13 (`packages/crypto/src/draw.ts`, which the scripts here now run); circles already going then finish on the old one.

Run on 2026-12-13.

## How it works

1. **Two locks.** The list is locked by a key in the invite link, which the backend never has, and by a key the backend holds. Both are needed to read it. Anyone can re-lock and reorder it without reading it.
2. **Joining.** The app adds its own locked seat and locked wish card, shuffles and re-locks the whole list, proves it changed nothing else, and signs the result. Two people joining at once: the second shuffles again.
3. **Closing.** The backend takes its lock off and fixes the record. Nobody is needed.
4. **The next visit, whenever it is.** The first person back checks every step, then takes off the other lock and posts the seats with a proof. Everyone else just finds their own seat. You make for the next seat along.
5. **Someone misses.** Any member's app can work out which seat was waiting. The waiting person doesn't have to come back for it.

## What held

`closed-browsers.ts` runs the backend and every visit as separate programs. Each visit does one thing and exits, with 8 and with 20 people.

- Half joined one at a time and half at the same moment. One person left before the draw.
- Sign-ups closed and the draw was fixed with no member running.
- People came back one at a time. It was always one loop, nobody had themselves, and each read the right wish.
- When someone missed, another member's app found who was waiting before that person had come back.

`attacks.ts` plays the backend and the members. Attacks that should fail have a working control wherever one was possible.

| Attack | Result |
|---|---|
| Backend unlocks with its own key, 240 people in 40 circles | never right |
| Control: the same with the invite link's key | right every time |
| Backend guesses from the order people joined | 15.0%; a blind guess is 16.7% |
| Backend matches entries to the finished seats | no matches |
| Backend opens a wish card | never |
| Evenness, 1,500 further draws | even |
| Backend picks a lock that cancels the members' one | works without the check; apps refuse it |
| Backend adds a fake member tied to someone's seat | works if apps check only signatures; caught by the full check |
| Backend reorders the list, cuts someone out, signs for an invented person | noticed |
| Member drops, doubles, swaps or changes an entry; copies someone's | refused |
| Member reads the list before it closes, or someone else's card | can't |

The two "works without the check" rows were holes in the first version of this design. Both are fixed here.

## Time

In the desktop app's browser on a laptop. Not tried on a phone, which will be slower.

| People | Join | Backend checks a join | First person back | Everyone after |
|---|---|---|---|---|
| 5 | 0.1 s | 0.1 s | 0.3 s | under 0.1 s |
| 12 | 0.1 s | 0.2 s | 0.8 s | 0.1 s |
| 25 | 0.2 s | 0.4 s | 2.1 s | 0.1 s |
| 50 | 0.2 s | 0.7 s | 5.0 s | 0.1 s |

The first person back downloads about 1.1 MB at 50 people. That work should run off the page's main thread.

## What it doesn't do

- **The backend plus one member can trace everyone.** So can a backend that gets the invite link, for example if someone pastes it somewhere public. The old draw needed every shuffler to work with the backend, so this is weaker on that one point.
- **You need the invite link to join.** A plain join button on a public page can't work for sealed circles.
- **A lying backend can accuse someone of missing** and learn that person's seat. Their own app can see the accusation.
- **A backend can drop the last people to join.** They notice; the others can't.
- **If many people join in the same second**, each has to shuffle again until theirs lands. With 10 at once, the last one shuffled 10 times.
- **The maths hasn't been reviewed.** The shuffle proof follows a published method (Terelius and Wikström, as written out by Haenni, Locher, Koenig and Dubuis, 2017), but this code is new. Passing attacks I thought of isn't a security proof.

## Run it

```bash
node experiments/e15/closed-browsers.ts 8
node experiments/e15/attacks.ts
node experiments/e15/browser.ts
```

The last one takes a minute or two to prepare, then prints an address to open.
