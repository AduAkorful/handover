// The small page where a JoyID payment is approved. It stands apart from the app because the
// app's page can't hear back from JoyID's popup (wallet.ts). The wallet doesn't run here.
import { action, ckb, h, message } from "./dom.ts";
import { waitingApproval } from "./wallet.ts";

const app = document.getElementById("app")!;
const back = () => location.replace("index.html#/money");
const page = (title: string, ...rest: (Node | null)[]) => app.replaceChildren(
  h("div", { class: "card pad", style: "max-width:480px;margin:40px auto;display:grid;gap:14px" }, h("h1", { style: "font-size:30px" }, title), ...rest));
const goBack = (label: string) => h("a", { class: "btn plain", href: "index.html#/money" }, label);

page("Getting this ready…", h("p", { class: "muted", style: "margin:0" }, "The network can take a few seconds."));
try {
  const a = await waitingApproval();
  if (!a) back();
  else {
    const err = h("p", { class: "err", role: "alert" });
    page(`Approve ${ckb(a.total)}`,
      h("p", { style: "margin:0" }, `JoyID opens in a small window for you to approve ${ckb(a.total)} leaving your wallet. ${a.amount > 0n ? `${ckb(a.amount)} is yours to use, and the rest comes` : "This gets your wallet ready to be paid, and it comes"} back when you disconnect, less small network fees.`),
      err,
      action("Open JoyID", async () => {
        try { await a.approve(); }
        catch (e) {
          console.error(e);
          throw /popup/i.test(`${(e as Error)?.name} ${(e as Error)?.message}`) ? new Error("JoyID was closed before you approved. No money moved.") : e;
        }
        back();
      }, { errEl: err }),
      goBack("Not now"));
  }
} catch (e) {
  console.error(e);
  page("That can't be approved yet", h("p", { style: "margin:0" }, message(e)), goBack("Back to Money"));
}
