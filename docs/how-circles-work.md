# How circles work

A circle is a group where everyone secretly makes something for someone. Each piece is
sealed on the maker's phone, and everything opens together at a set time. This page
explains it in the words the app uses.

> Draft, 2026-12-13. Written alongside the web app; it describes what is built on testnet,
> not a live service.

## Kinds of circle

| Template | Who makes for whom | What's asked | Promise | If someone misses | Names |
|---|---|---|---|---|---|
| Creative exchange | each for the next, in a hidden loop | their request card | 50 CKB | a backup maker steps in | shown when it opens |
| Gift draw | hidden loop | their request card | 20 CKB | a backup maker steps in | shown |
| Feedback round | hidden loop | the host's prompt | 20 CKB | it goes to the group pot | never shown |
| Letters for someone | everyone for one person | the host's prompt | none | — | shown |
| Make your own | any of the above | | none, 10, 20, 50 or your own amount | | |

A loop needs at least 3 people; letters need the person plus one writer. The most is 50.

## A circle, start to finish

1. **Sign-ups.** The host shares the invite link. Everyone who joins picks a name and, in
   most circles, fills in a request card: what they'd love, what to avoid, formats they
   like. Only the person who draws you ever reads it. Your phone also shuffles the hat as
   you join, and that's its whole part in the draw.
2. **The draw.** When sign-ups close, the draw is done. Nobody has to be there. Next time
   you open the circle, your phone checks that everyone shuffled fairly and learns who your
   person is. Nobody else does: not the other members, not the host, not our server. The locked hat's record goes on CKB testnet, and
   "Check the hat" on the circle page lets anyone confirm it never changed. Letters have no
   draw.
3. **Making.** You make your piece (writing, a picture or file up to 10 MB, or a link) and
   seal it. You can add a short hint to the envelope. Your person sees "Something's
   waiting for you" as soon as it arrives, but can't open it yet.
4. **Sealing closes.** Anyone who sealed in time gets their promise back. Anyone who
   didn't keeps it in play (see below).
5. **The opening.** At the set time everyone breaks the seal together. Each person opens
   the piece made for them and, unless the circle keeps names hidden, sees who made it.
   The ring draws the whole loop.
6. **After.** The circle rests rather than ends. You can say thank you to whoever made for
   you, put what you got on the circle's shelf, and the host can run it again. A circle
   is also where a group starts letters for someone's birthday or farewell.

The app enforces the dates. A promise can be held for at most about 9 days, so sign-ups
open at most 9 days before sealing closes. Sealing closes at least an hour after sign-ups. When a backup maker might be needed, sealing
closes at least a day before the opening, so they have time.

## Promises

Some circles ask you to put down a promise when you join, for example 20 CKB. It keeps
people from signing up and dropping out.

- **If your piece is sealed in time, the promise comes back by itself when sealing
  closes.** You don't ask for it, and nobody has to approve it.
- **If it isn't, the promise is kept**, and goes where the circle said when you joined:
  - to a **backup maker** who makes a piece for the person left waiting, paid the moment
    their piece arrives;
  - if nobody takes the backup in time, to **the person left waiting**;
  - in a feedback round, to **the group pot**, which the group decides what to do with.
- **A kept promise never goes to the other members as a prize.** Nobody wins anything
  when someone else misses. It pays for the missing piece, or goes to the person who went
  without one, or to the pot the group chose.
- **We take nothing from a kept promise.** It goes on whole, and we pay the cost of
  sending it.
- **A good record lowers it.** Makers who've finished enough circles on time carry a
  record of it. A host can let them put down half, or nothing.

## Backups

When sealing closes and someone's piece is missing, a backup card appears with that
person's request card (or the prompt) and no name. Any member whose own piece is sealed,
the host, and makers the host put on call can take it. The card goes up when any
member next opens the circle, so the person left waiting doesn't have to be around. The
maker makes the piece and is paid from the missed promise the moment it's delivered. It opens at the opening with
everything else.

## Extras

- **Hint on the envelope.** A few words your person sees before the opening.
- **Chip in for a gift** (letters circles). The host picks a maker's group offer.
  Everyone can chip in. The maker is paid only when the gift is delivered, and it opens
  for the person with their letters. If the goal isn't reached or the gift isn't made,
  every pledge comes back by itself. The host's note is sealed twice, for the circle and
  for the maker, so the maker can read what to make and our server can't.
- **Commission your piece** (loop circles). If you can't make yours, ask a maker. You
  write what to make; the maker never learns the circle or who it's for. You pay only
  when it's delivered, then seal it for your person. It must be due at least 12 hours
  before sealing closes, because your promise depends on your own sealing.
- **Makers on call.** The host can list makers who'll see backup cards and can take them.
  They see the card, never the members or the loop.
- **Proof you showed up.** After sealing closes, you can download a statement that your
  piece was sealed on time, to show the next exchange's organiser.

## What we can and can't see

Our server is the thing the design protects you from.

| | Our server | Other members | CKB |
|---|---|---|---|
| Who's in the circle | yes | yes | only a count |
| Who drew whom | **no** | only their own person | no |
| Request cards and pieces | **no**, they're sealed | only your own, and pieces only at the opening | no |
| Who sealed on time | yes | yes | no |
| Promise amounts and what happened to them | yes | yes | no |
| That the draw was locked and never changed | | yes, checkable | the record |

What we tell you plainly, on the circle page under "How the secret is kept":

- **Our server together with any one member could trace the loop.** So could our server
  alone, if it got the invite link. Neither half is enough without the other.
- **If someone misses,** the circle works out which place in the loop was theirs, and our
  server learns it. When the person left waiting comes back, it learns theirs too. Other
  members learn nothing, and nothing changes for anyone whose piece arrived.
- **Our server could wrongly say someone missed,** and learn their place if another
  member's phone believed it. Phones refuse when it contradicts what the circle page shows
  them, but a server that lies in both places could get past that.
- **The shuffle is new code that no expert has reviewed.** It follows a published method
  and passes our own attack tests, which isn't the same thing.
- **Names never shown** means we never learn who wrote what, but we still know who
  sealed on time.
- **Anyone with the invite link** can read the circle's shared parts, such as request
  cards waiting for a backup. Share it only with the group.
- **We hold one half of the opening key until the opening.** We can't open any piece with
  it. If we released it early, each member could open only their own piece early.

## Fees

Circles are free: up to 12 people, every template, promises, the shelf, notes, running
again and records. We earn 10% of paid work delivered through the app: commissions and
chip-in gifts, taken when the work is delivered. If it isn't delivered, the money comes
back and nothing is charged. We never earn when someone misses.
