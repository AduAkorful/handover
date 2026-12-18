// About: what Handover is, how a circle goes, what happens to promises, what we can and can't see, what it costs, and how finished it is.
import { h } from "../dom.ts";
import type { Page } from "../main.ts";

const block = (title: string, ...kids: (Node | string)[]) => h("section", { class: "about" }, h("h2", null, title), ...kids);
const p = (...kids: (Node | string)[]) => h("p", null, ...kids);
const list = (...items: (Node | string)[][]) => h("ul", { class: "plainlist" }, ...items.map((i) => h("li", null, ...i)));
const steps = (...items: (Node | string)[][]) => h("ol", { class: "plainlist" }, ...items.map((i) => h("li", null, ...i)));
const b = (t: string) => h("b", null, t);

export const about: Page = async () => [
  h("div", { class: "page-head about-head" }, h("div", null,
    h("h1", null, "About Handover"),
    p("Secret exchanges where everyone gets something."))),

  block("What it is",
    p("A group makes things for each other in secret. Each person makes one piece for one other person, seals it, and everything opens together on a set day. Use it for a gift draw, a writing or art exchange, feedback on each other's work, or letters for someone's birthday or farewell."),
    p("Two things usually go wrong with these. Somebody has to know who drew whom, and somebody forgets to send theirs. Handover deals with both.")),

  block("The draw stays hidden",
    p("Each phone shuffles the hat once, as its owner joins, and learns only its own person. Not the other members, not the host, and not us. Nobody has to come back on the day for the draw to happen."),
    p("When sign-ups close, the hat is locked and its record goes on CKB testnet. \"Check the hat\" on a circle's page lets anyone confirm it never changed.")),

  block("How a circle goes",
    steps(
      [b("Sign-ups. "), "The host shares an invite link or QR code. Everyone picks a name and, in most circles, fills in a request card: what they'd love, what to avoid. Only the person who draws you reads it."],
      [b("The draw. "), "When sign-ups close, it's done. Next time you open the circle, your phone learns who you make for."],
      [b("Making. "), "Write something, add a picture or a file up to 10 MB, or share a link, then seal it. Your person sees that something is waiting but can't open it yet."],
      [b("Sealing closes. "), "Anyone who sealed in time gets their promise back."],
      [b("The opening. "), "At the set time everyone breaks the seal together and opens what was made for them."],
      [b("After. "), "Say thank you, put what you got on the circle's shelf, or run the circle again."])),

  block("Promises",
    p("Some circles ask for a small promise when you join, for example 20 CKB. It keeps people from signing up and dropping out. The money is set aside, not paid to anyone."),
    list(
      [b("Seal your piece on time "), "and the promise comes back by itself. You don't ask for it and nobody approves it."],
      [b("Miss, "), "and it pays a backup maker the moment they deliver a piece for the person left waiting. If nobody takes the backup, it goes to the person left waiting. In a feedback round it goes to the group's pot."],
      [b("Nobody wins when someone misses. "), "A kept promise pays for the missing piece or goes to the person who went without. It never goes to the other members."],
      [b("We take nothing from it."), " A kept promise goes on whole."]),
    p("Some circles ask for no promise at all.")),

  block("What we can and can't see",
    list(
      [b("We can't see "), "who drew whom, or what anyone made. Request cards and pieces are sealed on the maker's phone."],
      [b("We can see "), "who is in a circle, who sealed on time, and the promise amounts."],
      [b("Anyone with the invite link "), "can read a circle's shared parts, so share it only with the group."],
      [b("If someone misses, "), "we learn which place in the loop was theirs, so the backup can be made. Other members learn nothing."]),
    p("The shuffle is new code that no outside expert has reviewed. It follows a published method and passes our own attack tests, which isn't the same thing. Each circle's page explains more under \"How the secret is kept\".")),

  block("What it costs",
    p("Circles are free: up to 12 people, every kind of circle, promises, the shelf and running one again."),
    p("We earn 10% of paid work delivered through the app, such as a maker's commission or a gift the group chips in for. It's taken when the work is delivered. If it isn't delivered, the money comes back and nothing is charged. We never earn when someone misses.")),

  block("Makers",
    p("Makers take commissions, fill backup cards, and can be put on call by a host. A maker sees the card or the request, never the members or who it's for. A good record of finished circles can lower a promise to half or nothing.")),

  block("Where it stands",
    list(
      ["Handover is a working prototype on CKB testnet. It uses test money only. ", b("Don't use real money.")],
      ["It's built on Fiber, CKB's payment channel network. Promises and payouts move over Fiber, and the draw's record is on CKB."],
      ["Wallets are JoyID, which opens with your fingerprint or face. You don't run anything yourself."],
      ["It hasn't had a security audit yet."],
      ["Circles run on their dates without anyone's browser open. Your money is different: it sits in a wallet inside your browser, which only moves while Handover is open. A returned promise reaches you the next time you open it."],
      ["Your keys are kept in your browser, unprotected. Save a backup file in Settings so a new browser can open your circles."]),
    p("All rights reserved.")),

  h("div", { class: "row about-go" },
    h("a", { class: "btn", href: "#/new" }, "Start a circle"),
    h("a", { class: "btn plain", href: "#/" }, "See your circles")),
];
