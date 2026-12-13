// What the page's wallet needs from the CKB and JoyID packages, bundled into one file
// (the packages use Node-style imports a browser can't follow). Loaded only once someone
// connects a wallet.
export { ccc } from "@ckb-ccc/core";
export { CkbSigner } from "@ckb-ccc/joy-id/barrel";
export { buildJoyIDURL, getRedirectResponse } from "@joyid/common";
